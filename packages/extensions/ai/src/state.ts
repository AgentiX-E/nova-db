import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';

export const AI_STATE_VERSION = 1;
export const AI_STATE_FILENAME = 'ai-state.json';
export const AI_STATE_LOCK_SUFFIX = '.lock';

const DEFAULT_LOCK_TIMEOUT_MS = 2000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_RETRY_MS = 5;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(LOCK_SLEEP, 0, 0, ms);
}

/** Persisted AI state: usage ledger, embedding cache and API registrations. */
export interface PersistedAiState {
  readonly version: typeof AI_STATE_VERSION;
  readonly ledger: unknown;
  readonly cache: unknown;
  /** Optional since semantic caching shipped after the initial state format. */
  readonly semanticCache?: unknown;
  readonly providers: {
    readonly llm: readonly unknown[];
    readonly embedding: readonly unknown[];
  };
}

export interface AiStateStoreOptions {
  readonly enabled: boolean;
  readonly path: string;
  readonly lockTimeoutMs?: number;
  readonly lockStaleMs?: number;
  readonly lockRetryMs?: number;
}

/** Merge callback invoked under the write lock with the persisted state and the caller's state. */
export type AiStateMerge = (current: PersistedAiState, incoming: PersistedAiState) => PersistedAiState;

export function stateCorrupt(detail: string): NovaError {
  return new NovaError('E_AI_STATE_CORRUPT', detail);
}

export function stateRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw stateCorrupt(`${field} must be an object`);
  return value;
}

export function stateCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw stateCorrupt(`${field} must be a non-negative integer`);
  }
  return value;
}

export function stateText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw stateCorrupt(`${field} must be a non-empty string`);
  }
  return value;
}

/**
 * Atomic JSON state file for the AI plane. Reads reject malformed state and
 * writes replace the target through a temporary file in the same directory.
 * Writes are serialized across processes by an exclusive lock file that records
 * the holder pid and acquisition time; locks older than the stale window are
 * reclaimed so a crashed holder cannot block persistence forever. When a merge
 * callback is supplied and a state file exists, the callback runs under the
 * lock so concurrent processes merge deltas instead of clobbering each other.
 */
export class AiStateStore {
  #observedSignature: string | null | undefined = undefined;
  readonly #enabled: boolean;
  readonly #path: string;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;
  readonly #lockRetryMs: number;

  constructor(options: AiStateStoreOptions) {
    this.#enabled = options.enabled;
    this.#path = options.path;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.#lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this.#lockRetryMs = options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get path(): string {
    return this.#path;
  }

  load(): PersistedAiState | null {
    if (!this.#enabled || !existsSync(this.#path)) {
      this.#observedSignature = null;
      return null;
    }
    let text: string;
    try {
      text = readFileSync(this.#path, 'utf8');
    } catch (error) {
      throw stateCorrupt(`state file cannot be read: ${String(error)}`);
    }
    const parsed = this.#parse(text);
    this.#observedSignature = this.#peekSignature();
    return parsed;
  }

  /**
   * Read the persisted state only when the state file changed on disk since
   * this store last read or wrote it. Long-lived planes call this before
   * serving requests so writes from other processes become visible without a
   * full parse when the file is unchanged.
   */
  snapshot(): PersistedAiState | null {
    if (!this.#enabled) return null;
    const signature = this.#peekSignature();
    if (signature === undefined || signature === this.#observedSignature) return null;
    if (signature === null) {
      this.#observedSignature = null;
      return null;
    }
    let text: string;
    try {
      text = readFileSync(this.#path, 'utf8');
    } catch (error) {
      throw stateCorrupt(`state file cannot be read: ${String(error)}`);
    }
    const parsed = this.#parse(text);
    this.#observedSignature = signature;
    return parsed;
  }

  #peekSignature(): string | null | undefined {
    try {
      const stat = statSync(this.#path);
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
    }
  }

  #parse(text: string): PersistedAiState {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw stateCorrupt('state file is not valid JSON');
    }
    if (!isPlainObject(parsed)) throw stateCorrupt('state must be a JSON object');
    for (const key of Object.keys(parsed)) {
      if (
        key !== 'version' &&
        key !== 'ledger' &&
        key !== 'cache' &&
        key !== 'semanticCache' &&
        key !== 'providers'
      ) {
        throw stateCorrupt(`unknown state key ${key}`);
      }
    }
    if (parsed.version !== AI_STATE_VERSION) {
      throw stateCorrupt('state version is not supported');
    }
    const providers = stateRecord(parsed.providers, 'state.providers');
    for (const key of Object.keys(providers)) {
      if (key !== 'llm' && key !== 'embedding') {
        throw stateCorrupt(`unknown state.providers key ${key}`);
      }
    }
    const llm = providers.llm;
    const embedding = providers.embedding;
    if (!Array.isArray(llm) || !Array.isArray(embedding)) {
      throw stateCorrupt('state.providers.llm and state.providers.embedding must be arrays');
    }
    return {
      version: AI_STATE_VERSION,
      ledger: parsed.ledger,
      cache: parsed.cache,
      ...(parsed.semanticCache === undefined ? {} : { semanticCache: parsed.semanticCache }),
      providers: { llm, embedding },
    };
  }

  /**
   * Write the state atomically under the cross-process lock. When a merge
   * callback is supplied and a state file already exists, the callback runs
   * while the lock is held and its result is written instead of the caller's
   * snapshot. Returns the state that was actually persisted.
   */
  save(state: PersistedAiState, merge?: AiStateMerge): PersistedAiState {
    if (!this.#enabled) return state;
    const temporary = `${this.#path}.tmp`;
    let release: (() => void) | undefined;
    let outcome = state;
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      release = this.#acquireLock();
      if (merge !== undefined) {
        let text: string | null = null;
        try {
          text = readFileSync(this.#path, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw stateCorrupt(`state file cannot be read: ${String(error)}`);
          }
        }
        if (text !== null) outcome = merge(this.#parse(text), state);
      }
      writeFileSync(temporary, `${JSON.stringify(outcome)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#path);
      this.#observedSignature = this.#peekSignature();
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary path may not exist or may itself be a directory.
      }
      if (error instanceof NovaError) throw error;
      throw new NovaError(
        'E_AI_STATE_PERSIST_FAILED',
        `unable to persist AI state: ${String(error)}`,
      );
    } finally {
      release?.();
    }
    return outcome;
  }

  #acquireLock(): () => void {
    const lockPath = `${this.#path}${AI_STATE_LOCK_SUFFIX}`;
    const deadline = Date.now() + this.#lockTimeoutMs;
    for (;;) {
      try {
        const fd = openSync(lockPath, 'wx', 0o600);
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
        } finally {
          closeSync(fd);
        }
        return () => {
          rmSync(lockPath, { force: true });
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new NovaError(
            'E_AI_STATE_PERSIST_FAILED',
            `unable to acquire AI state lock: ${String(error)}`,
          );
        }
        this.#reclaimStaleLock(lockPath);
        if (Date.now() >= deadline) {
          throw new NovaError(
            'E_AI_STATE_LOCKED',
            'ai state file is locked by another process',
          );
        }
        sleepSync(this.#lockRetryMs);
      }
    }
  }

  #reclaimStaleLock(lockPath: string): void {
    let raw: string;
    try {
      raw = readFileSync(lockPath, 'utf8');
    } catch {
      return;
    }
    let stale = true;
    try {
      const parsed: unknown = JSON.parse(raw);
      const at = isPlainObject(parsed) ? parsed.at : undefined;
      stale = typeof at !== 'number' || !Number.isFinite(at) || Date.now() - at > this.#lockStaleMs;
    } catch {
      // Malformed lock content is treated as stale.
    }
    if (!stale) return;
    rmSync(lockPath, { force: true });
  }
}
