/**
 * Operator-managed release freeze windows shared across nodes.
 *
 * The release approval policy can declare freeze windows statically in the
 * server options, but operators also need to open, pause and remove change
 * freezes at runtime (for example an emergency month-end freeze or a one-off
 * maintenance blackout). A managed window is stored in an atomically replaced
 * JSON checkpoint scoped to the watched manifest path, guarded by the shared
 * cross-process ledger lock so concurrent control requests on several nodes
 * serialize instead of overwriting each other. Enabled managed windows are
 * merged with the policy and rule windows when the gate evaluates a change, so
 * they hold back manifest-driven application without blocking sign-offs.
 *
 * The control plane addresses a window by a caller-supplied identifier,
 * validates the window with the same parser the static policy uses, supports
 * enabling and disabling without losing the window definition, and deletes
 * windows outright. Reads are tolerant: a missing, malformed or foreign
 * checkpoint answers an empty list and malformed records are skipped.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError, NovaError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';
import {
  cloneExtensionReleaseGateFreezeWindow,
  parseExtensionReleaseGateFreezeWindow,
  type ExtensionReleaseGateFreezeWindow,
} from './release-gate.ts';

/** File inside `dataDir` holding operator-managed release freeze windows. */
export const EXTENSION_RELEASE_FREEZE_WINDOWS_FILE = 'extension-release-freeze-windows.json';

/** Checkpoint schema version written to disk. */
export const EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA = 1;

/** Newest managed freeze windows kept in memory and on disk. */
export const MAX_EXTENSION_RELEASE_FREEZE_WINDOWS = 64;

/** Longest managed freeze window identifier a control request may declare. */
export const MAX_EXTENSION_RELEASE_FREEZE_WINDOW_ID_LENGTH = 64;

/** Longest human-readable label attached to a managed freeze window. */
const MAX_FREEZE_WINDOW_LABEL_LENGTH = 128;

/** Longest actor identifier recorded on a managed freeze window. */
const MAX_FREEZE_WINDOW_ACTOR_LENGTH = 64;

/** Safe identifier grammar for managed freeze windows. */
const FREEZE_WINDOW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Default longest wait for a held cross-node freeze window ledger lock. */
export const DEFAULT_EXTENSION_RELEASE_FREEZE_WINDOW_LOCK_TIMEOUT_MS =
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;

/** Largest lock wait a freeze window store may configure. */
export const MAX_EXTENSION_RELEASE_FREEZE_WINDOW_LOCK_TIMEOUT_MS =
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;

/** Default age after which a leftover cross-node freeze window lock is reclaimed. */
export const DEFAULT_EXTENSION_RELEASE_FREEZE_WINDOW_LOCK_STALE_MS =
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS;

/** Oldest lock age a freeze window store may configure before reclaiming it. */
export const MAX_EXTENSION_RELEASE_FREEZE_WINDOW_LOCK_STALE_MS =
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS;

/** One managed change-freeze window persisted by the release control plane. */
export interface ExtensionReleaseFreezeWindowRecord {
  /** Operator-supplied identifier unique inside the manifest scope. */
  readonly id: string;
  /** Weekly (UTC or zoned) or one-off dated freeze window this record covers. */
  readonly window: ExtensionReleaseGateFreezeWindow;
  /** Whether the window currently participates in gate evaluations. */
  readonly enabled: boolean;
  /** Epoch ms when the window was created. */
  readonly createdAt: number;
  /** Optional human-readable label shown by the control plane and Workbench. */
  readonly label?: string;
  /** Actor that created the window, when named by the request. */
  readonly createdBy?: string;
  /** Epoch ms of the most recent enable/disable toggle, when toggled. */
  readonly updatedAt?: number;
  /** Actor that performed the most recent toggle, when named by the request. */
  readonly updatedBy?: string;
}

/** On-disk document persisting managed freeze windows of one manifest. */
export interface ExtensionReleaseFreezeWindowDocument {
  readonly schema: number;
  /** Manifest path the managed windows belong to. */
  readonly manifest: string;
  /** Managed freeze windows, oldest first. */
  readonly windows: readonly ExtensionReleaseFreezeWindowRecord[];
}

export interface ExtensionReleaseFreezeWindowStoreOptions {
  /** Path of the JSON checkpoint file. */
  readonly file: string;
  /** Longest wait for the cross-node ledger lock, in ms (default 2000). */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover ledger lock is reclaimed, in ms (default 10000). */
  readonly lockStaleMs?: number;
}

/** Outcome of one locked read-modify-write of the managed freeze window ledger. */
export interface ExtensionReleaseFreezeWindowStoreUpdate<T> {
  /** New windows, or `null` to leave the checkpoint unchanged. */
  readonly windows: readonly ExtensionReleaseFreezeWindowRecord[] | null;
  /** Value returned to the caller. */
  readonly result: T;
}

/** Validated body of `POST /control/extensions/releases/freeze-windows`. */
export interface ExtensionReleaseFreezeWindowCreateBody {
  readonly id: string;
  readonly window: ExtensionReleaseGateFreezeWindow;
  readonly label?: string;
  readonly createdBy?: string;
}

/** Validated body of `PATCH /control/extensions/releases/freeze-windows/{id}`. */
export interface ExtensionReleaseFreezeWindowToggleBody {
  readonly enabled: boolean;
  readonly updatedBy?: string;
}

const CREATE_BODY_KEYS = new Set(['id', 'window', 'label', 'createdBy']);
const TOGGLE_BODY_KEYS = new Set(['enabled', 'updatedBy']);
const STORED_RECORD_KEYS = new Set([
  'id',
  'window',
  'enabled',
  'createdAt',
  'label',
  'createdBy',
  'updatedAt',
  'updatedBy',
]);

let freezeWindowTemporarySequence = 0;

function invalid(message: string): never {
  throw new NovaError('E_VALIDATION_FAILED', message);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidWindowId(value: unknown): value is string {
  return typeof value === 'string' && FREEZE_WINDOW_ID_PATTERN.test(value);
}

function optionalLabel(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isNonEmptyString(value) || value.length > MAX_FREEZE_WINDOW_LABEL_LENGTH) {
    invalid(`${field} must be a non-empty string of at most ${MAX_FREEZE_WINDOW_LABEL_LENGTH} characters`);
  }
  return value;
}

function optionalActor(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isNonEmptyString(value) || value.length > MAX_FREEZE_WINDOW_ACTOR_LENGTH) {
    invalid(`${field} must be a non-empty string of at most ${MAX_FREEZE_WINDOW_ACTOR_LENGTH} characters`);
  }
  return value;
}

/** Deep-clone one managed freeze window record for callers and checkpoints. */
export function cloneExtensionReleaseFreezeWindowRecord(
  record: ExtensionReleaseFreezeWindowRecord,
): ExtensionReleaseFreezeWindowRecord {
  return {
    id: record.id,
    window: cloneExtensionReleaseGateFreezeWindow(record.window),
    enabled: record.enabled,
    createdAt: record.createdAt,
    ...(record.label === undefined ? {} : { label: record.label }),
    ...(record.createdBy === undefined ? {} : { createdBy: record.createdBy }),
    ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
    ...(record.updatedBy === undefined ? {} : { updatedBy: record.updatedBy }),
  };
}

function parseStoredFreezeWindowRecord(value: unknown): ExtensionReleaseFreezeWindowRecord | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!STORED_RECORD_KEYS.has(key)) return null;
  }
  const id = value['id'];
  const enabled = value['enabled'];
  const createdAt = value['createdAt'];
  const label = value['label'];
  const createdBy = value['createdBy'];
  const updatedAt = value['updatedAt'];
  const updatedBy = value['updatedBy'];
  if (!isValidWindowId(id) || typeof enabled !== 'boolean' || !isSafeNonNegativeInteger(createdAt)) {
    return null;
  }
  if (
    label !== undefined &&
    (!isNonEmptyString(label) || label.length > MAX_FREEZE_WINDOW_LABEL_LENGTH)
  ) {
    return null;
  }
  if (
    createdBy !== undefined &&
    (!isNonEmptyString(createdBy) || createdBy.length > MAX_FREEZE_WINDOW_ACTOR_LENGTH)
  ) {
    return null;
  }
  if (updatedAt !== undefined && (!isSafeNonNegativeInteger(updatedAt) || updatedAt < createdAt)) {
    return null;
  }
  if (
    updatedBy !== undefined &&
    (updatedAt === undefined ||
      !isNonEmptyString(updatedBy) ||
      updatedBy.length > MAX_FREEZE_WINDOW_ACTOR_LENGTH)
  ) {
    return null;
  }
  let window: ExtensionReleaseGateFreezeWindow;
  try {
    window = parseExtensionReleaseGateFreezeWindow(value['window'], 'window');
  } catch {
    return null;
  }
  return {
    id,
    window,
    enabled,
    createdAt,
    ...(label === undefined ? {} : { label }),
    ...(createdBy === undefined ? {} : { createdBy }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(updatedBy === undefined ? {} : { updatedBy }),
  };
}

/** Validate one `POST /control/extensions/releases/freeze-windows` body. */
export function parseExtensionReleaseFreezeWindowCreateBody(
  body: unknown,
): ExtensionReleaseFreezeWindowCreateBody {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!CREATE_BODY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const id = body['id'];
  if (!isValidWindowId(id)) {
    invalid(
      `body.id must match [A-Za-z0-9][A-Za-z0-9._:-]{0,${MAX_EXTENSION_RELEASE_FREEZE_WINDOW_ID_LENGTH - 1}}`,
    );
  }
  const label = optionalLabel(body['label'], 'body.label');
  const createdBy = optionalActor(body['createdBy'], 'body.createdBy');
  let window: ExtensionReleaseGateFreezeWindow;
  try {
    window = parseExtensionReleaseGateFreezeWindow(body['window'], 'body.window');
  } catch (error) {
    invalid((error as ConfigError).message);
  }
  return {
    id,
    window,
    ...(label === undefined ? {} : { label }),
    ...(createdBy === undefined ? {} : { createdBy }),
  };
}

/** Validate one `PATCH /control/extensions/releases/freeze-windows/{id}` body. */
export function parseExtensionReleaseFreezeWindowToggleBody(
  body: unknown,
): ExtensionReleaseFreezeWindowToggleBody {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!TOGGLE_BODY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const enabled = body['enabled'];
  if (typeof enabled !== 'boolean') invalid('body.enabled must be a boolean');
  const updatedBy = optionalActor(body['updatedBy'], 'body.updatedBy');
  return { enabled, ...(updatedBy === undefined ? {} : { updatedBy }) };
}

/** Durable shared ledger of operator-managed release freeze windows. */
export class ExtensionReleaseFreezeWindowStore {
  readonly #file: string;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;

  constructor(options: ExtensionReleaseFreezeWindowStoreOptions) {
    if (!isPlainObject(options) || !isNonEmptyString(options.file)) {
      throw new ConfigError(
        'extensionReleaseFreezeWindows.file',
        'must be a non-empty string',
      );
    }
    this.#file = options.file;
    this.#lockTimeoutMs = parseExtensionLedgerLockBudget(
      options.lockTimeoutMs,
      'extensionReleaseFreezeWindows.lockTimeoutMs',
      DEFAULT_EXTENSION_RELEASE_FREEZE_WINDOW_LOCK_TIMEOUT_MS,
      MAX_EXTENSION_RELEASE_FREEZE_WINDOW_LOCK_TIMEOUT_MS,
    );
    this.#lockStaleMs = parseExtensionLedgerLockBudget(
      options.lockStaleMs,
      'extensionReleaseFreezeWindows.lockStaleMs',
      DEFAULT_EXTENSION_RELEASE_FREEZE_WINDOW_LOCK_STALE_MS,
      MAX_EXTENSION_RELEASE_FREEZE_WINDOW_LOCK_STALE_MS,
    );
  }

  /**
   * Read managed freeze windows for one manifest path, oldest first. Returns
   * an empty list for a missing, malformed or foreign checkpoint.
   */
  read(manifest: string): readonly ExtensionReleaseFreezeWindowRecord[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      return [];
    }
    if (!isPlainObject(parsed)) return [];
    if (parsed['schema'] !== EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA) return [];
    if (parsed['manifest'] !== manifest) return [];
    const windows = parsed['windows'];
    if (!Array.isArray(windows)) return [];
    const kept: ExtensionReleaseFreezeWindowRecord[] = [];
    const seen = new Set<string>();
    for (const rawWindow of windows) {
      const record = parseStoredFreezeWindowRecord(rawWindow);
      if (record === null || seen.has(record.id)) continue;
      seen.add(record.id);
      kept.push(record);
    }
    return kept
      .slice(-MAX_EXTENSION_RELEASE_FREEZE_WINDOWS)
      .map(cloneExtensionReleaseFreezeWindowRecord);
  }

  /**
   * Atomically replace the checkpoint with the given windows, oldest first.
   * Returns `false` instead of throwing when the destination cannot be written.
   */
  write(manifest: string, windows: readonly ExtensionReleaseFreezeWindowRecord[]): boolean {
    const document: ExtensionReleaseFreezeWindowDocument = {
      schema: EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA,
      manifest,
      windows: windows
        .slice(-MAX_EXTENSION_RELEASE_FREEZE_WINDOWS)
        .map(cloneExtensionReleaseFreezeWindowRecord),
    };
    const directory = dirname(this.#file);
    freezeWindowTemporarySequence += 1;
    const temporary = `${this.#file}.${process.pid}.${freezeWindowTemporarySequence}.tmp`;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporary, this.#file);
      return true;
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created or already moved.
      }
      return false;
    }
  }

  /**
   * Run one read-modify-write cycle against the shared checkpoint under the
   * cross-process ledger lock. The callback sees the latest windows any node
   * wrote; returning `null` windows skips the write, otherwise the checkpoint
   * is atomically replaced before the result is returned. Lock or write
   * failures raise the retryable `E_EXTENSION_RELEASE_STORE_FAILED`.
   */
  update<T>(
    manifest: string,
    mutate: (
      windows: readonly ExtensionReleaseFreezeWindowRecord[],
    ) => ExtensionReleaseFreezeWindowStoreUpdate<T>,
  ): T {
    return withExtensionLedgerLock(
      {
        file: this.#file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: 'E_EXTENSION_RELEASE_STORE_FAILED',
        label: 'extension release freeze window ledger',
      },
      () => {
        const outcome = mutate(this.read(manifest));
        if (outcome.windows !== null && !this.write(manifest, outcome.windows)) {
          throw new NovaError(
            'E_EXTENSION_RELEASE_STORE_FAILED',
            `extension release freeze window ledger ${this.#file} could not be written`,
            { file: this.#file, manifest },
          );
        }
        return outcome.result;
      },
    );
  }
}
