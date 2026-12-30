/**
 * Cross-process conditional-write ledger for stored objects.
 *
 * Multipart uploads already check `If-Match` and `If-None-Match` against the
 * current object bytes, but every check and upload runs under an in-process
 * lock, so two processes sharing one bucket can both pass the check and
 * overwrite each other. This ledger closes that gap: every committed object
 * write owns a durable entry naming the object namespace (`target`), the key,
 * a monotonically increasing per-object `generation`, the content SHA-256 and
 * byte size, and the commit instant. Conditional writes compare the requested
 * preconditions against the ledger entry under a cross-process lock and
 * commit only when every precondition holds.
 *
 * Preconditions are the familiar object-store subset: `ifMatch` (quoted
 * lowercase SHA-256 ETag equality), `ifNoneMatch` (create-only) and
 * `expectedGeneration` (compare-and-swap on the generation counter, where an
 * absent object has generation 0). A commit carries one or more operations
 * that settle atomically: every precondition is checked against the current
 * document before any entry changes, so a batch either commits in full or
 * writes nothing. Conflicts answer `E_PRECONDITION_FAILED` with the key and
 * the condition that failed.
 *
 * The ledger document is bounded by capacity: entries sort by `target` and
 * `key` for identity and the stalest entries (oldest `updatedAt`, then
 * `target` and `key`) are evicted first. Every mutation reloads the document
 * under the shared cross-process ledger lock, applies the change and writes
 * it back atomically through a temporary sibling file and rename. Missing,
 * damaged or foreign documents load as an empty ledger; a write failure
 * answers `E_STORAGE_WRITE_LEDGER_STATE_FAILED` and leaves the stored
 * document untouched.
 */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { ConfigError, NovaError } from '../errors.ts';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';

/** Default file name of the write ledger under `dataDir`. */
export const STORAGE_WRITE_LEDGER_FILE = 'storage-write-ledger.json';

/** Schema version written to the write ledger document. */
export const STORAGE_WRITE_LEDGER_SCHEMA = 1;

/** Schema versions accepted when loading an existing write ledger document. */
export const STORAGE_WRITE_LEDGER_READABLE_SCHEMAS = Object.freeze([1] as const);

/** Options accepted by `storageWriteLedger`. */
export const STORAGE_WRITE_LEDGER_OPTION_KEYS = Object.freeze([
  'stateFile',
  'capacity',
  'now',
  'lockTimeoutMs',
  'lockStaleMs',
] as const);

/** Query parameters accepted by `GET /storage/object-ledger`. */
export const STORAGE_WRITE_LEDGER_LIST_QUERY_KEYS: ReadonlySet<string> = new Set([
  'target',
  'prefix',
  'limit',
]);

/** Query parameters accepted by `GET /storage/object-ledger/head`. */
export const STORAGE_WRITE_LEDGER_HEAD_QUERY_KEYS: ReadonlySet<string> = new Set(['target', 'key']);

/** Body keys accepted by `POST /storage/object-ledger/commit`. */
export const STORAGE_WRITE_LEDGER_COMMIT_BODY_KEYS: ReadonlySet<string> = new Set(['ops']);

/** Operation keys accepted inside `ops` of a commit request. */
export const STORAGE_WRITE_OPERATION_KEYS = Object.freeze([
  'target',
  'key',
  'sha256',
  'size',
  'ifMatch',
  'ifNoneMatch',
  'expectedGeneration',
] as const);

/** Smallest retained entry capacity accepted, in entries. */
export const MIN_STORAGE_WRITE_LEDGER_CAPACITY = 16;

/** Largest retained entry capacity accepted, in entries. */
export const MAX_STORAGE_WRITE_LEDGER_CAPACITY = 4096;

/** Default retained entry capacity, in entries. */
export const DEFAULT_STORAGE_WRITE_LEDGER_CAPACITY = 256;

/** Largest number of operations accepted in one atomic commit. */
export const MAX_STORAGE_WRITE_COMMIT_OPS = 64;

/** Default page size of `list`, in entries. */
export const DEFAULT_STORAGE_WRITE_LEDGER_LIST_LIMIT = 100;

/** Largest page size accepted by `list`, in entries. */
export const MAX_STORAGE_WRITE_LEDGER_LIST_LIMIT = 500;

/** Longest accepted object key, in characters. */
export const MAX_STORAGE_WRITE_KEY_LENGTH = 1024;

/** Object namespace identifier: lowercase or mixed alphanumeric slug. */
export const STORAGE_WRITE_TARGET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Quoted lowercase SHA-256 strong ETag. */
export const STORAGE_WRITE_ETAG_PATTERN = /^"[0-9a-f]{64}"$/;

/** Lowercase SHA-256 hex digest. */
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** ISO-8601 UTC instant with millisecond precision. */
const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

/** Characters rejected inside object keys. */
const UNSAFE_KEY_CHARACTERS = /[\u0000-\u001f\u007f\\]/;

const WRITE_LEDGER_ERROR_CODE = 'E_STORAGE_WRITE_LEDGER_STATE_FAILED';
const WRITE_LEDGER_LABEL = 'storage write ledger';
const ENTRY_ID_SEPARATOR = '\u0000';

let writeLedgerSequence = 0;

/** One committed object write as tracked by the ledger. */
export interface StorageWriteLedgerEntry {
  /** Object namespace the key belongs to. */
  readonly target: string;
  /** Object key inside the namespace. */
  readonly key: string;
  /** Monotonic per-object commit generation, starting at 1. */
  readonly generation: number;
  /** Lowercase SHA-256 hex digest of the committed bytes. */
  readonly sha256: string;
  /** Byte length of the committed object. */
  readonly size: number;
  /** Strong ETag of the committed bytes (`"<sha256>"`). */
  readonly etag: string;
  /** Commit instant as an ISO-8601 UTC timestamp. */
  readonly updatedAt: string;
}

/** Raw `storageWriteLedger` server option. */
export interface StorageWriteLedgerOptions {
  /** Persistent document path; defaults to `storage-write-ledger.json` under `dataDir`. */
  readonly stateFile?: string | null;
  readonly capacity?: number;
  readonly now?: (() => number) | null;
  readonly lockTimeoutMs?: number;
  readonly lockStaleMs?: number;
}

/** Resolved configuration of the write ledger. */
export interface ResolvedStorageWriteLedgerOptions {
  readonly stateFile: string | null;
  readonly capacity: number;
  readonly now: (() => number) | null;
  readonly lockTimeoutMs: number;
  readonly lockStaleMs: number;
}

/** One parsed conditional commit operation. */
export interface StorageWriteCommitOperation {
  readonly target: string;
  readonly key: string;
  readonly sha256: string;
  readonly size: number;
  /** Required current ETag, or `null` when the operation does not check it. */
  readonly ifMatch: string | null;
  /** When true the object must not exist yet. */
  readonly ifNoneMatch: boolean;
  /** Required current generation (absent object is generation 0), or `null`. */
  readonly expectedGeneration: number | null;
}

/** Outcome of one atomic commit. */
export interface StorageWriteCommitResult {
  /** Committed entries in operation order. */
  readonly committed: readonly StorageWriteLedgerEntry[];
  /** Total entries retained after the commit. */
  readonly entries: number;
}

/** Query of `GET /storage/object-ledger`. */
export interface StorageWriteLedgerListOptions {
  readonly target: string | null;
  readonly prefix: string | null;
  readonly limit: number;
}

/** One page of ledger entries sorted by `target` then `key`. */
export interface StorageWriteLedgerListResult {
  readonly entries: readonly StorageWriteLedgerEntry[];
  /** Number of entries matching the filter before the limit. */
  readonly total: number;
}

/** Options of `ObjectWriteLedger`. */
export interface ObjectWriteLedgerStoreOptions {
  /** Persistent document path; omit to keep the ledger in memory. */
  readonly file?: string | null;
  readonly capacity?: number;
  readonly now?: () => number;
  readonly lockTimeoutMs?: number;
  readonly lockStaleMs?: number;
}

interface WriteLedgerState {
  readonly entries: readonly StorageWriteLedgerEntry[];
}

const EMPTY_STATE: WriteLedgerState = Object.freeze({ entries: Object.freeze([]) });

/** Format the quoted strong ETag of a SHA-256 digest. */
export function formatStorageWriteEtag(sha256: string): string {
  return `"${sha256}"`;
}

function isValidWriteKey(key: string): boolean {
  return (
    key.length > 0 &&
    key.length <= MAX_STORAGE_WRITE_KEY_LENGTH &&
    !UNSAFE_KEY_CHARACTERS.test(key)
  );
}

function isValidIsoInstant(value: string): boolean {
  return ISO_INSTANT_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}

function isoTimestamp(ms: number, label: string): string {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${label} clock must be a finite non-negative millisecond value`,
    );
  }
  return new Date(Math.floor(ms)).toISOString();
}

function entryId(target: string, key: string): string {
  return `${target}${ENTRY_ID_SEPARATOR}${key}`;
}

/**
 * Total order of ledger entries by `target` then `key`; identical identities
 * compare equal so external callers can rank stored and candidate entries
 * with the same ordering the ledger uses.
 */
export function compareStorageWriteEntries(
  left: StorageWriteLedgerEntry,
  right: StorageWriteLedgerEntry,
): number {
  if (left.target !== right.target) return left.target < right.target ? -1 : 1;
  if (left.key !== right.key) return left.key < right.key ? -1 : 1;
  return 0;
}

function trimEntries(
  entries: readonly StorageWriteLedgerEntry[],
  capacity: number,
): readonly StorageWriteLedgerEntry[] {
  if (entries.length <= capacity) return Object.freeze(entries);
  const ranked = [...entries].sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) return left.updatedAt < right.updatedAt ? -1 : 1;
    return compareStorageWriteEntries(left, right);
  });
  const kept = ranked.slice(ranked.length - capacity);
  kept.sort(compareStorageWriteEntries);
  return Object.freeze(kept);
}

function serializeWriteLedgerDocument(state: WriteLedgerState): string {
  return canonicalJson({
    schema: STORAGE_WRITE_LEDGER_SCHEMA,
    entries: state.entries
      .slice()
      .sort(compareStorageWriteEntries)
      .map((entry) => ({
        target: entry.target,
        key: entry.key,
        generation: entry.generation,
        sha256: entry.sha256,
        size: entry.size,
        updatedAt: entry.updatedAt,
      })),
  });
}

function parseWriteLedgerDocument(parsed: unknown): WriteLedgerState | null {
  if (!isPlainObject(parsed)) return null;
  if (parsed['schema'] !== STORAGE_WRITE_LEDGER_SCHEMA) return null;
  const entries = parsed['entries'];
  if (!Array.isArray(entries)) return null;
  const seen = new Set<string>();
  const out: StorageWriteLedgerEntry[] = [];
  for (const raw of entries) {
    if (!isPlainObject(raw)) return null;
    const target = raw['target'];
    const key = raw['key'];
    const generation = raw['generation'];
    const sha256 = raw['sha256'];
    const size = raw['size'];
    const updatedAt = raw['updatedAt'];
    if (typeof target !== 'string' || !STORAGE_WRITE_TARGET_PATTERN.test(target)) return null;
    if (typeof key !== 'string' || !isValidWriteKey(key)) return null;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
      return null;
    }
    if (typeof sha256 !== 'string' || !SHA256_HEX_PATTERN.test(sha256)) return null;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
    if (typeof updatedAt !== 'string' || !isValidIsoInstant(updatedAt)) return null;
    const id = entryId(target, key);
    if (seen.has(id)) return null;
    seen.add(id);
    out.push(
      Object.freeze({
        target,
        key,
        generation,
        sha256,
        size,
        etag: formatStorageWriteEtag(sha256),
        updatedAt,
      }),
    );
  }
  out.sort(compareStorageWriteEntries);
  return Object.freeze({ entries: Object.freeze(out) });
}

/**
 * Validate the `storageWriteLedger` server option and resolve defaults.
 * `undefined` and `null` disable the feature and answer `null`.
 */
export function parseStorageWriteLedgerOptions(
  value: unknown,
): ResolvedStorageWriteLedgerOptions | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw new ConfigError('storageWriteLedger', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!(STORAGE_WRITE_LEDGER_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`storageWriteLedger.${key}`, 'is not a supported option');
    }
  }
  const rawStateFile = value['stateFile'];
  let stateFile: string | null = null;
  if (rawStateFile !== undefined && rawStateFile !== null) {
    if (typeof rawStateFile !== 'string' || rawStateFile.length === 0) {
      throw new ConfigError(
        'storageWriteLedger.stateFile',
        'must be a non-empty string or null',
      );
    }
    stateFile = rawStateFile;
  }
  let capacity = DEFAULT_STORAGE_WRITE_LEDGER_CAPACITY;
  const rawCapacity = value['capacity'];
  if (rawCapacity !== undefined) {
    if (
      typeof rawCapacity !== 'number' ||
      !Number.isInteger(rawCapacity) ||
      rawCapacity < MIN_STORAGE_WRITE_LEDGER_CAPACITY ||
      rawCapacity > MAX_STORAGE_WRITE_LEDGER_CAPACITY
    ) {
      throw new ConfigError(
        'storageWriteLedger.capacity',
        `must be an integer in [${MIN_STORAGE_WRITE_LEDGER_CAPACITY}, ${MAX_STORAGE_WRITE_LEDGER_CAPACITY}]`,
      );
    }
    capacity = rawCapacity;
  }
  let now: (() => number) | null = null;
  const rawNow = value['now'];
  if (rawNow !== undefined && rawNow !== null) {
    if (typeof rawNow !== 'function') {
      throw new ConfigError('storageWriteLedger.now', 'must be a function or null');
    }
    now = rawNow as () => number;
  }
  const lockTimeoutMs = parseExtensionLedgerLockBudget(
    value['lockTimeoutMs'],
    'storageWriteLedger.lockTimeoutMs',
    DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
    MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  );
  const lockStaleMs = parseExtensionLedgerLockBudget(
    value['lockStaleMs'],
    'storageWriteLedger.lockStaleMs',
    DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
    MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  );
  return Object.freeze({ stateFile, capacity, now, lockTimeoutMs, lockStaleMs });
}

/** Parse the query of `GET /storage/object-ledger`. */
export function parseStorageWriteLedgerListQuery(url: URL): StorageWriteLedgerListOptions {
  for (const key of url.searchParams.keys()) {
    if (!(STORAGE_WRITE_LEDGER_LIST_QUERY_KEYS as ReadonlySet<string>).has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawTarget = url.searchParams.get('target');
  let target: string | null = null;
  if (rawTarget !== null) {
    if (!STORAGE_WRITE_TARGET_PATTERN.test(rawTarget)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'query target must be an object namespace identifier',
      );
    }
    target = rawTarget;
  }
  const rawPrefix = url.searchParams.get('prefix');
  let prefix: string | null = null;
  if (rawPrefix !== null) {
    if (rawPrefix.length === 0 || rawPrefix.length > MAX_STORAGE_WRITE_KEY_LENGTH) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query prefix must be 1 to ${MAX_STORAGE_WRITE_KEY_LENGTH} characters`,
      );
    }
    if (UNSAFE_KEY_CHARACTERS.test(rawPrefix)) {
      throw new NovaError('E_VALIDATION_FAILED', 'query prefix contains a forbidden character');
    }
    prefix = rawPrefix;
  }
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_STORAGE_WRITE_LEDGER_LIST_LIMIT;
  if (rawLimit !== null) {
    const numeric = Number(rawLimit);
    if (
      !/^[0-9]+$/.test(rawLimit) ||
      !Number.isSafeInteger(numeric) ||
      numeric < 1 ||
      numeric > MAX_STORAGE_WRITE_LEDGER_LIST_LIMIT
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query limit must be an integer in [1, ${MAX_STORAGE_WRITE_LEDGER_LIST_LIMIT}]`,
      );
    }
    limit = numeric;
  }
  return Object.freeze({ target, prefix, limit });
}

/** Parse the query of `GET /storage/object-ledger/head`. */
export function parseStorageWriteLedgerHeadQuery(url: URL): { target: string; key: string } {
  for (const key of url.searchParams.keys()) {
    if (!(STORAGE_WRITE_LEDGER_HEAD_QUERY_KEYS as ReadonlySet<string>).has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const target = url.searchParams.get('target');
  if (target === null || !STORAGE_WRITE_TARGET_PATTERN.test(target)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'query target must be an object namespace identifier',
    );
  }
  const key = url.searchParams.get('key');
  if (key === null || !isValidWriteKey(key)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query key must be 1 to ${MAX_STORAGE_WRITE_KEY_LENGTH} characters without forbidden characters`,
    );
  }
  return Object.freeze({ target, key });
}

/** Parse the body of `POST /storage/object-ledger/commit`. */
export function parseStorageWriteCommitBody(body: unknown): readonly StorageWriteCommitOperation[] {
  const invalid = (detail: string): never => {
    throw new NovaError('E_VALIDATION_FAILED', detail);
  };
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(STORAGE_WRITE_LEDGER_COMMIT_BODY_KEYS as ReadonlySet<string>).has(key)) {
      invalid(`body.${key} is not supported here`);
    }
  }
  const rawOps = record['ops'];
  if (!Array.isArray(rawOps)) invalid('body.ops must be an array');
  const ops = rawOps as readonly unknown[];
  if (ops.length < 1 || ops.length > MAX_STORAGE_WRITE_COMMIT_OPS) {
    invalid(`body.ops must contain 1 to ${MAX_STORAGE_WRITE_COMMIT_OPS} operations`);
  }
  const seen = new Set<string>();
  const parsed: StorageWriteCommitOperation[] = [];
  ops.forEach((raw, index) => {
    const where = `body.ops[${index}]`;
    if (!isPlainObject(raw)) invalid(`${where} must be a JSON object`);
    const operation = raw as Record<string, unknown>;
    for (const key of Object.keys(operation)) {
      if (!(STORAGE_WRITE_OPERATION_KEYS as readonly string[]).includes(key)) {
        invalid(`${where}.${key} is not a supported field`);
      }
    }
    const target = operation['target'];
    if (typeof target !== 'string' || !STORAGE_WRITE_TARGET_PATTERN.test(target)) {
      invalid(`${where}.target must be an object namespace identifier`);
    }
    const key = operation['key'];
    if (typeof key !== 'string' || !isValidWriteKey(key)) {
      invalid(
        `${where}.key must be 1 to ${MAX_STORAGE_WRITE_KEY_LENGTH} characters without forbidden characters`,
      );
    }
    const sha256 = operation['sha256'];
    if (typeof sha256 !== 'string' || !SHA256_HEX_PATTERN.test(sha256)) {
      invalid(`${where}.sha256 must be a lowercase SHA-256 hex digest`);
    }
    const size = operation['size'];
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      invalid(`${where}.size must be a non-negative safe integer`);
    }
    const rawIfMatch = operation['ifMatch'];
    let ifMatch: string | null = null;
    if (rawIfMatch !== undefined && rawIfMatch !== null) {
      if (typeof rawIfMatch !== 'string' || !STORAGE_WRITE_ETAG_PATTERN.test(rawIfMatch)) {
        invalid(`${where}.ifMatch must be a quoted lowercase SHA-256 ETag`);
      }
      ifMatch = rawIfMatch as string;
    }
    const rawIfNoneMatch = operation['ifNoneMatch'];
    let ifNoneMatch = false;
    if (rawIfNoneMatch !== undefined) {
      if (typeof rawIfNoneMatch !== 'boolean') invalid(`${where}.ifNoneMatch must be a boolean`);
      ifNoneMatch = rawIfNoneMatch as boolean;
    }
    const rawGeneration = operation['expectedGeneration'];
    let expectedGeneration: number | null = null;
    if (rawGeneration !== undefined && rawGeneration !== null) {
      if (
        typeof rawGeneration !== 'number' ||
        !Number.isSafeInteger(rawGeneration) ||
        rawGeneration < 0
      ) {
        invalid(`${where}.expectedGeneration must be a non-negative safe integer`);
      }
      expectedGeneration = rawGeneration as number;
    }
    if (ifNoneMatch && (ifMatch !== null || expectedGeneration !== null)) {
      invalid(`${where} cannot combine ifNoneMatch with ifMatch or expectedGeneration`);
    }
    const id = entryId(target as string, key as string);
    if (seen.has(id)) invalid(`${where} duplicates ${target as string}/${key as string}`);
    seen.add(id);
    parsed.push(
      Object.freeze({
        target: target as string,
        key: key as string,
        sha256: sha256 as string,
        size: size as number,
        ifMatch,
        ifNoneMatch,
        expectedGeneration,
      }),
    );
  });
  return Object.freeze(parsed);
}

/**
 * Durable conditional-write ledger shared by every process pointing at the
 * same document. Reads reload the document from disk; mutations run under the
 * cross-process lock, validate every precondition, and commit atomically.
 */
export class ObjectWriteLedger {
  readonly #file: string | null;
  readonly #capacity: number;
  readonly #now: () => number;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;
  #memory: WriteLedgerState = EMPTY_STATE;

  constructor(options: ObjectWriteLedgerStoreOptions = {}) {
    this.#file = options.file ?? null;
    this.#capacity = options.capacity ?? DEFAULT_STORAGE_WRITE_LEDGER_CAPACITY;
    this.#now = options.now ?? Date.now;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;
    this.#lockStaleMs = options.lockStaleMs ?? DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS;
  }

  /** Return the current entry of `target`/`key`, or `null` when absent. */
  head(target: string, key: string): StorageWriteLedgerEntry | null {
    const state = this.#currentState();
    const id = entryId(target, key);
    for (const entry of state.entries) {
      if (entryId(entry.target, entry.key) === id) return entry;
    }
    return null;
  }

  /** List entries filtered by namespace and key prefix, sorted by identity. */
  list(options: StorageWriteLedgerListOptions): StorageWriteLedgerListResult {
    const state = this.#currentState();
    const matched = state.entries.filter((entry) => {
      if (options.target !== null && entry.target !== options.target) return false;
      if (options.prefix !== null && !entry.key.startsWith(options.prefix)) return false;
      return true;
    });
    const entries = Object.freeze(matched.slice(0, options.limit));
    return Object.freeze({ entries, total: matched.length });
  }

  /**
   * Validate every operation precondition against the current document and
   * commit the whole batch atomically. A precondition conflict throws
   * `E_PRECONDITION_FAILED` and writes nothing.
   */
  commit(
    operations: readonly StorageWriteCommitOperation[],
    nowMs?: number,
  ): StorageWriteCommitResult {
    return this.#mutate((state) => {
      const byId = new Map<string, StorageWriteLedgerEntry>();
      for (const entry of state.entries) byId.set(entryId(entry.target, entry.key), entry);
      for (const operation of operations) {
        const current = byId.get(entryId(operation.target, operation.key)) ?? null;
        const label = `${operation.target}/${operation.key}`;
        if (operation.ifNoneMatch && current !== null) {
          throw new NovaError(
            'E_PRECONDITION_FAILED',
            `precondition failed for ${label}: object already exists`,
          );
        }
        if (operation.ifMatch !== null && (current === null || current.etag !== operation.ifMatch)) {
          throw new NovaError(
            'E_PRECONDITION_FAILED',
            `precondition failed for ${label}: etag does not match`,
          );
        }
        if (operation.expectedGeneration !== null) {
          const generation = current === null ? 0 : current.generation;
          if (generation !== operation.expectedGeneration) {
            throw new NovaError(
              'E_PRECONDITION_FAILED',
              `precondition failed for ${label}: generation ${generation} does not match ${operation.expectedGeneration}`,
            );
          }
        }
      }
      const committedAt = isoTimestamp(nowMs ?? this.#now(), 'storage write ledger');
      const committed: StorageWriteLedgerEntry[] = [];
      const entries = [...state.entries];
      for (const operation of operations) {
        const id = entryId(operation.target, operation.key);
        const index = entries.findIndex((entry) => entryId(entry.target, entry.key) === id);
        const previous = index < 0 ? null : entries[index]!;
        const entry: StorageWriteLedgerEntry = Object.freeze({
          target: operation.target,
          key: operation.key,
          generation: previous === null ? 1 : previous.generation + 1,
          sha256: operation.sha256,
          size: operation.size,
          etag: formatStorageWriteEtag(operation.sha256),
          updatedAt: committedAt,
        });
        if (index < 0) entries.push(entry);
        else entries[index] = entry;
        committed.push(entry);
      }
      entries.sort(compareStorageWriteEntries);
      const next: WriteLedgerState = Object.freeze({
        entries: trimEntries(entries, this.#capacity),
      });
      return {
        next,
        result: Object.freeze({
          committed: Object.freeze(committed),
          entries: next.entries.length,
        }),
      };
    });
  }

  #currentState(): WriteLedgerState {
    const file = this.#file;
    if (file === null) return this.#memory;
    return this.#readState(file);
  }

  #readState(file: string): WriteLedgerState {
    if (!existsSync(file)) return EMPTY_STATE;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return EMPTY_STATE;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return EMPTY_STATE;
    }
    return parseWriteLedgerDocument(parsed) ?? EMPTY_STATE;
  }

  #writeState(file: string, state: WriteLedgerState): void {
    writeLedgerSequence += 1;
    const temporary = `${file}.${process.pid}.${writeLedgerSequence}.tmp`;
    const text = serializeWriteLedgerDocument(state);
    try {
      writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw new NovaError(
        WRITE_LEDGER_ERROR_CODE,
        `storage write ledger could not be persisted: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { file },
      );
    }
  }

  #mutate<T>(action: (state: WriteLedgerState) => { next: WriteLedgerState; result: T }): T {
    const file = this.#file;
    if (file === null) {
      const mutation = action(this.#memory);
      this.#memory = mutation.next;
      return mutation.result;
    }
    return withExtensionLedgerLock(
      {
        file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: WRITE_LEDGER_ERROR_CODE,
        label: WRITE_LEDGER_LABEL,
      },
      () => {
        const mutation = action(this.#readState(file));
        this.#writeState(file, mutation.next);
        return mutation.result;
      },
    );
  }
}
