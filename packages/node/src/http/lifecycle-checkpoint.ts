/**
 * Durable extension-slot lifecycle checkpoint.
 *
 * The upstream `ExtensionLifecycleManager` keeps every slot snapshot and its
 * event trail in memory only. After a restart the node forgets which slots it
 * had installed, loaded or started and how they reached that state, so the
 * lifecycle history that explains the current deployment disappears. Every
 * lifecycle mutation snapshots the slot states and appends the manager's fresh
 * events into one atomically replaced JSON file. On startup the surface
 * restores those snapshots and events and marks restored slots with
 * `restored: true` so an observation never confuses a last-known state with
 * live process state.
 *
 * A missing, truncated or malformed file reads as `null` (nothing restored),
 * a malformed slot entry is skipped, a malformed event entry is dropped and
 * events beyond the bounded window are trimmed oldest-first. Writes are best
 * effort: a checkpoint that cannot be written never fails the lifecycle action
 * it describes.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';
import { EXTENSION_SLOT_IDS } from './extension-upgrades.ts';
import { EXTENSION_VERSION_PATTERN } from './upgrade-lease.ts';

/** File inside `dataDir` holding the extension lifecycle checkpoint. */
export const EXTENSION_LIFECYCLE_CHECKPOINT_FILE = 'extension-lifecycle.json';

/** Checkpoint schema version written to disk. */
export const EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA = 1;

/** Oldest checkpoint schema still accepted when restoring lifecycle state. */
export const MIN_EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA = 1;

/** Longest event trail a checkpoint keeps; older events are dropped first. */
export const MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS = 500;

/** Closed slot states a checkpoint may record. */
export const EXTENSION_LIFECYCLE_CHECKPOINT_STATES = Object.freeze([
  'absent',
  'installed',
  'loaded',
  'active',
] as const);

/** Coarse lifecycle state persisted for one slot. */
export type ExtensionLifecycleCheckpointState =
  (typeof EXTENSION_LIFECYCLE_CHECKPOINT_STATES)[number];

/** Closed lifecycle event types a checkpoint may record. */
export const EXTENSION_LIFECYCLE_CHECKPOINT_EVENT_TYPES = Object.freeze([
  'install_started',
  'installed',
  'install_failed',
  'load_started',
  'loaded',
  'load_failed',
  'start_started',
  'started',
  'start_failed',
  'stop_started',
  'stopped',
  'stop_failed',
  'unload_started',
  'unloaded',
  'unload_failed',
  'uninstall_started',
  'uninstalled',
  'uninstall_failed',
  'resource_release_failed',
  'rollout_opened',
  'rollout_reported',
  'rollout_promoted',
  'rollout_failed',
] as const);

/** Event type persisted in the lifecycle trail. */
export type ExtensionLifecycleCheckpointEventType =
  (typeof EXTENSION_LIFECYCLE_CHECKPOINT_EVENT_TYPES)[number];

/** Longest node id accepted in a checkpoint event. */
const MAX_CHECKPOINT_NODE_ID_LENGTH = 128;

/** Longest event version accepted in a checkpoint event. */
const MAX_CHECKPOINT_EVENT_VERSION_LENGTH = 64;

/** Last-known lifecycle state of one slot as persisted in the checkpoint. */
export interface ExtensionLifecycleSlotCheckpoint {
  readonly slotId: string;
  readonly state: ExtensionLifecycleCheckpointState;
  /** The version the state referred to when the snapshot was taken. */
  readonly version?: string;
  readonly activeVersion?: string;
  readonly standbyVersion?: string;
  readonly installedVersions: readonly string[];
  /** Epoch ms when this snapshot was recorded. */
  readonly updatedAt: number;
}

/** One lifecycle event as persisted in the checkpoint. */
export interface ExtensionLifecycleEventCheckpoint {
  readonly type: ExtensionLifecycleCheckpointEventType;
  readonly timestamp: number;
  readonly slotId: string;
  readonly nodeId: string;
  readonly version: string;
  readonly details: Readonly<Record<string, unknown>>;
}

/** The complete persisted lifecycle checkpoint. */
export interface ExtensionLifecycleCheckpoint {
  readonly schema: number;
  /** Epoch ms of the write that produced the file. */
  readonly savedAt: number;
  readonly slots: Readonly<Record<string, ExtensionLifecycleSlotCheckpoint>>;
  readonly events: readonly ExtensionLifecycleEventCheckpoint[];
}

/** What a writer hands to the store; the schema is added by the store. */
export interface ExtensionLifecycleCheckpointDraft {
  readonly savedAt: number;
  readonly slots: Readonly<Record<string, ExtensionLifecycleSlotCheckpoint>>;
  readonly events: readonly ExtensionLifecycleEventCheckpoint[];
}

export interface ExtensionLifecycleCheckpointStoreOptions {
  readonly file: string;
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validVersion(value: unknown): value is string {
  return typeof value === 'string' && EXTENSION_VERSION_PATTERN.test(value);
}

function validSlotId(value: unknown): value is string {
  return typeof value === 'string' && EXTENSION_SLOT_IDS.includes(value);
}

function validCheckpointState(value: unknown): value is ExtensionLifecycleCheckpointState {
  return (
    typeof value === 'string' &&
    (EXTENSION_LIFECYCLE_CHECKPOINT_STATES as readonly string[]).includes(value)
  );
}

function validEventType(value: unknown): value is ExtensionLifecycleCheckpointEventType {
  return (
    typeof value === 'string' &&
    (EXTENSION_LIFECYCLE_CHECKPOINT_EVENT_TYPES as readonly string[]).includes(value)
  );
}

function validInstalledVersions(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(validVersion);
}

/**
 * Validate one persisted slot snapshot. The stored key and the entry's own
 * `slotId` must agree; any missing or malformed field makes the entry null so
 * the slot is skipped instead of half-restored.
 */
function parseSlotCheckpoint(
  key: string,
  value: unknown,
): ExtensionLifecycleSlotCheckpoint | null {
  if (!isPlainObject(value)) return null;
  const slotId = value['slotId'];
  if (slotId !== key || !validSlotId(slotId)) return null;
  const state = value['state'];
  if (!validCheckpointState(state)) return null;
  const installedVersions = value['installedVersions'];
  if (!validInstalledVersions(installedVersions)) return null;
  const updatedAt = value['updatedAt'];
  if (!validTimestamp(updatedAt)) return null;
  const version = value['version'];
  if (version !== undefined && !validVersion(version)) return null;
  const activeVersion = value['activeVersion'];
  if (activeVersion !== undefined && !validVersion(activeVersion)) return null;
  const standbyVersion = value['standbyVersion'];
  if (standbyVersion !== undefined && !validVersion(standbyVersion)) return null;
  return {
    slotId,
    state,
    ...(version === undefined ? {} : { version }),
    ...(activeVersion === undefined ? {} : { activeVersion }),
    ...(standbyVersion === undefined ? {} : { standbyVersion }),
    installedVersions: [...installedVersions],
    updatedAt,
  };
}

function parseEventCheckpoint(value: unknown): ExtensionLifecycleEventCheckpoint | null {
  if (!isPlainObject(value)) return null;
  const type = value['type'];
  if (!validEventType(type)) return null;
  const timestamp = value['timestamp'];
  if (!validTimestamp(timestamp)) return null;
  const slotId = value['slotId'];
  if (!validSlotId(slotId)) return null;
  const nodeId = value['nodeId'];
  if (typeof nodeId !== 'string' || nodeId.length === 0 || nodeId.length > MAX_CHECKPOINT_NODE_ID_LENGTH) {
    return null;
  }
  const version = value['version'];
  if (
    typeof version !== 'string' ||
    version.length === 0 ||
    version.length > MAX_CHECKPOINT_EVENT_VERSION_LENGTH
  ) {
    return null;
  }
  const details = value['details'];
  if (!isPlainObject(details)) return null;
  return { type, timestamp, slotId, nodeId, version, details: { ...details } };
}

/**
 * Read and atomically replace the lifecycle checkpoint file. Reading tolerates
 * a missing, truncated or malformed file and answers `null`; malformed slots
 * and events are skipped individually and the newest events win.
 */
export class ExtensionLifecycleCheckpointStore {
  readonly #file: string;

  constructor(options: ExtensionLifecycleCheckpointStoreOptions) {
    if (options.file.length === 0) {
      throw new ConfigError('extensionLifecycleCheckpoint.file', 'must be a non-empty string');
    }
    this.#file = options.file;
  }

  read(): ExtensionLifecycleCheckpoint | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8')) as unknown;
    } catch {
      return null;
    }
    if (!isPlainObject(parsed)) return null;
    const schema = parsed['schema'];
    if (schema !== EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA) return null;
    const savedAt = parsed['savedAt'];
    if (!validTimestamp(savedAt)) return null;
    const rawSlots = parsed['slots'];
    if (!isPlainObject(rawSlots)) return null;
    const rawEvents = parsed['events'];
    if (!Array.isArray(rawEvents)) return null;
    const slots: Record<string, ExtensionLifecycleSlotCheckpoint> = {};
    for (const [key, rawSlot] of Object.entries(rawSlots)) {
      const slot = parseSlotCheckpoint(key, rawSlot);
      if (slot !== null) slots[key] = slot;
    }
    const events: ExtensionLifecycleEventCheckpoint[] = [];
    for (const rawEvent of rawEvents) {
      const event = parseEventCheckpoint(rawEvent);
      if (event !== null) events.push(event);
    }
    return {
      schema: EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA,
      savedAt,
      slots,
      events: events.slice(-MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS),
    };
  }

  /**
   * Replace the checkpoint with `draft`. Returns `false` when the file could
   * not be written; callers treat a failed checkpoint as non-fatal.
   */
  write(draft: ExtensionLifecycleCheckpointDraft): boolean {
    const checkpoint: ExtensionLifecycleCheckpoint = {
      schema: EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA,
      savedAt: draft.savedAt,
      slots: draft.slots,
      events: draft.events.slice(-MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS),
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
