/**
 * Durable extension-slot lease checkpoint.
 *
 * The upstream `ExtensionRegistry` keeps its two-version lease in memory only.
 * After a restart the node forgets which version it handed over to, so an
 * idempotent upgrade replay reloads the already-active module, and a pending
 * retire or rollback cannot be completed. Every committed control operation
 * snapshots the active and retiring version per slot, together with the
 * observed activation and retirement timestamps, into one atomically
 * replaced JSON file. On startup the surface restores a checkpoint only when
 * the host configuration still names the checkpoint's active version, because
 * a configuration that moved on means the host is already running a different
 * release.
 *
 * Writes are best effort: a checkpoint that cannot be written is reported as
 * `false` and never fails the upgrade it describes.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';

/** File inside `dataDir` holding the extension-slot lease checkpoint. */
export const EXTENSION_UPGRADE_LEASE_FILE = 'extension-upgrade-leases.json';

/** Version string shape shared by checkpoint validation and upgrade requests. */
export const EXTENSION_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** Checkpoint schema version written to disk. Schemas 1 and 2 remain readable. */
export const EXTENSION_UPGRADE_LEASE_SCHEMA = 3;

/** Legacy schema version 2 still accepted when restoring leases. */
export const LEGACY_EXTENSION_UPGRADE_LEASE_SCHEMA_V2 = 2;

/** Oldest checkpoint schema still accepted when restoring leases. */
export const MIN_EXTENSION_UPGRADE_LEASE_SCHEMA = 1;

/** Why a version left the two-version lease and moved into history. */
export const EXTENSION_LEASE_HISTORY_OUTCOMES = Object.freeze(['replaced', 'retired'] as const);

export type ExtensionLeaseHistoryOutcome = (typeof EXTENSION_LEASE_HISTORY_OUTCOMES)[number];

/** Oldest history entries dropped once a slot keeps this many. */
export const MAX_EXTENSION_LEASE_HISTORY = 32;

/** Longest slot id accepted in a checkpoint. */
const MAX_LEASE_SLOT_ID_LENGTH = 64;

/** One version that previously held the slot lease, with the period it held it. */
export interface ExtensionLeaseHistoryEntry {
  /** Version that left the active/retiring pair. */
  readonly version: string;
  /** Why the version left the lease: replaced by a newer upgrade or retired. */
  readonly outcome: ExtensionLeaseHistoryOutcome;
  /** Epoch ms when the version took its lease, or `null` when never observed. */
  readonly since: number | null;
  /** Epoch ms when the version left the lease. */
  readonly until: number;
}

/** Two-version lease of one slot as persisted in the checkpoint. */
export interface ExtensionSlotLease {
  /** Version the slot is currently configured and active on. */
  readonly active: string;
  /** Older version still draining references, when one is retained. */
  readonly retiring?: string;
  /** Epoch ms when the active version took the lease, when observed. */
  readonly activeSince?: number;
  /** Epoch ms when the retiring version started draining, when observed. */
  readonly retiringSince?: number;
  /** Most recent versions that previously held the lease, oldest first. */
  readonly history?: readonly ExtensionLeaseHistoryEntry[];
}

export interface ExtensionLeaseCheckpoint {
  readonly schema: number;
  readonly slots: Readonly<Record<string, ExtensionSlotLease>>;
}

export interface ExtensionUpgradeLeaseStoreOptions {
  readonly file: string;
}

function validVersion(value: unknown): value is string {
  return typeof value === 'string' && EXTENSION_VERSION_PATTERN.test(value);
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validHistoryOutcome(value: unknown): value is ExtensionLeaseHistoryOutcome {
  return (
    typeof value === 'string' &&
    (EXTENSION_LEASE_HISTORY_OUTCOMES as readonly string[]).includes(value)
  );
}

/**
 * Validate the persisted lease history of one slot. An absent field means the
 * slot predates history and reads as an empty list; any malformed entry makes
 * the whole slot malformed so a damaged checkpoint is never half-restored.
 * Entries beyond the bounded window are dropped oldest-first.
 */
function parseLeaseHistory(value: unknown): readonly ExtensionLeaseHistoryEntry[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const entries: ExtensionLeaseHistoryEntry[] = [];
  for (const raw of value) {
    if (!isPlainObject(raw)) return undefined;
    const version = raw['version'];
    const outcome = raw['outcome'];
    const since = raw['since'];
    const until = raw['until'];
    if (!validVersion(version) || !validHistoryOutcome(outcome)) return undefined;
    if (since !== null && !validTimestamp(since)) return undefined;
    if (!validTimestamp(until)) return undefined;
    entries.push({ version, outcome, since, until });
  }
  return entries.slice(-MAX_EXTENSION_LEASE_HISTORY);
}

/**
 * Read and atomically replace the lease checkpoint file. Reading tolerates a
 * missing, truncated or malformed file (an empty lease map) and ignores
 * individual malformed slot entries; writing replaces the file through a
 * sibling temporary file so a crash cannot leave a half-written checkpoint.
 */
export class ExtensionUpgradeLeaseStore {
  readonly #file: string;

  constructor(options: ExtensionUpgradeLeaseStoreOptions) {
    if (options.file.length === 0) {
      throw new ConfigError('extensionUpgradeLeases.file', 'must be a non-empty string');
    }
    this.#file = options.file;
  }

  /**
   * Read the persisted leases. Missing or malformed files and entries answer
   * an empty map so a damaged checkpoint can never prevent startup.
   */
  read(): Readonly<Record<string, ExtensionSlotLease>> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8')) as unknown;
    } catch {
      return {};
    }
    if (!isPlainObject(parsed)) return {};
    const schema = parsed['schema'];
    if (
      schema !== MIN_EXTENSION_UPGRADE_LEASE_SCHEMA &&
      schema !== LEGACY_EXTENSION_UPGRADE_LEASE_SCHEMA_V2 &&
      schema !== EXTENSION_UPGRADE_LEASE_SCHEMA
    ) {
      return {};
    }
    const rawSlots = parsed['slots'];
    if (!isPlainObject(rawSlots)) return {};
    const slots: Record<string, ExtensionSlotLease> = {};
    for (const [slotId, rawLease] of Object.entries(rawSlots)) {
      if (slotId.length === 0 || slotId.length > MAX_LEASE_SLOT_ID_LENGTH) continue;
      if (!isPlainObject(rawLease)) continue;
      const active = rawLease['active'];
      if (!validVersion(active)) continue;
      const activeSince = rawLease['activeSince'];
      if (activeSince !== undefined && !validTimestamp(activeSince)) continue;
      const history = parseLeaseHistory(rawLease['history']);
      if (history === undefined) continue;
      const historyField = history.length === 0 ? {} : { history };
      const retiring = rawLease['retiring'];
      if (retiring === undefined) {
        slots[slotId] = {
          active,
          ...(activeSince === undefined ? {} : { activeSince }),
          ...historyField,
        };
        continue;
      }
      if (!validVersion(retiring) || retiring === active) continue;
      const retiringSince = rawLease['retiringSince'];
      if (retiringSince !== undefined && !validTimestamp(retiringSince)) continue;
      slots[slotId] = {
        active,
        retiring,
        ...(activeSince === undefined ? {} : { activeSince }),
        ...(retiringSince === undefined ? {} : { retiringSince }),
        ...historyField,
      };
    }
    return slots;
  }

  /**
   * Replace the checkpoint with `slots`. Returns `false` when the file could
   * not be written; callers treat a failed checkpoint as non-fatal.
   */
  write(slots: Readonly<Record<string, ExtensionSlotLease>>): boolean {
    const checkpoint: ExtensionLeaseCheckpoint = {
      schema: EXTENSION_UPGRADE_LEASE_SCHEMA,
      slots,
    };
    const temp = `${this.#file}.tmp`;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      writeFileSync(temp, `${JSON.stringify(checkpoint)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(temp, this.#file);
    } catch {
      try {
        unlinkSync(temp);
      } catch {
        // The temporary file may be absent or itself unusable; the write failed either way.
      }
      return false;
    }
    return true;
  }
}
