import {
  appendFileSync,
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
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';

export const WORKBENCH_STATE_VERSION = 2;
export const WORKBENCH_STATE_FILENAME = 'workbench-state.json';
export const WORKBENCH_STATE_LOCK_SUFFIX = '.lock';
export const WORKBENCH_STATE_JOURNAL_SUFFIX = '.journal';

const DEFAULT_LOCK_TIMEOUT_MS = 2000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_RETRY_MS = 5;
const DEFAULT_JOURNAL_COMPACT_BYTES = 64 * 1024;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(LOCK_SLEEP, 0, 0, ms);
}

/**
 * Apply one delta record from the append-only journal onto the state
 * materialized so far. A `null` current state means the base snapshot does
 * not exist yet (the journal only ever has a base, so this is defensive for
 * direct store use). The callback validates the delta and throws
 * `E_WORKBENCH_STATE_CORRUPT` for malformed records.
 */
export type WorkbenchStateDeltaApply = (
  current: PersistedWorkbenchState | null,
  delta: unknown,
) => PersistedWorkbenchState;

export interface WorkbenchStateStoreOptions {
  readonly enabled: boolean;
  readonly path: string;
  readonly lockTimeoutMs?: number;
  readonly lockStaleMs?: number;
  readonly lockRetryMs?: number;
  /** Required for `append`: replays journal deltas onto a base snapshot. */
  readonly applyDelta?: WorkbenchStateDeltaApply;
  /** Journal size in bytes that triggers compaction into the base snapshot. */
  readonly journalCompactBytes?: number;
}

/** Persisted workbench state: per-tenant link buses, audit chains, views and cached result sets. */
export interface PersistedWorkbenchState {
  readonly version: typeof WORKBENCH_STATE_VERSION;
  readonly tenants: Readonly<Record<string, unknown>>;
}

const SUPPORTED_STATE_VERSIONS: ReadonlySet<unknown> = new Set<number>([1, WORKBENCH_STATE_VERSION]);

export function workbenchStateCorrupt(detail: string): NovaError {
  return new NovaError('E_WORKBENCH_STATE_CORRUPT', detail);
}

export function workbenchStateRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw workbenchStateCorrupt(`${field} must be an object`);
  return value;
}

export function workbenchStateCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw workbenchStateCorrupt(`${field} must be a non-negative integer`);
  }
  return value;
}

export function workbenchStateText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw workbenchStateCorrupt(`${field} must be a non-empty string`);
  }
  return value;
}

interface ParsedBase {
  readonly state: PersistedWorkbenchState;
  readonly journalId: string | null;
  readonly journalSeq: number;
}

interface JournalLine {
  readonly seq: number;
  readonly id: string;
  readonly delta: unknown;
}

interface ParsedJournal {
  readonly id: string | null;
  readonly lines: readonly JournalLine[];
  /** True when the file ends in an unterminated record left by a crashed writer. */
  readonly torn: boolean;
}

interface Materialized {
  readonly state: PersistedWorkbenchState | null;
  /** Lineage of the base snapshot, null when the base predates the journal format. */
  readonly journalId: string | null;
  readonly journalSeq: number;
  readonly journal: ParsedJournal;
  /** True when a journal exists but does not belong to the base lineage. */
  readonly staleJournal: boolean;
}

/** Merge callback invoked under the write lock with the persisted state and the caller's state. */
export type WorkbenchStateMerge = (
  current: PersistedWorkbenchState,
  incoming: PersistedWorkbenchState,
) => PersistedWorkbenchState;

function fileSignature(path: string): string | null | undefined {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
  }
}

function journalRecord(line: JournalLine): string {
  return JSON.stringify({ seq: line.seq, id: line.id, delta: line.delta });
}

/**
 * Atomic JSON state file for workbench session state with an append-only delta
 * journal. Reads serve the base snapshot with journal records replayed on top,
 * writes either replace the base through a bounded temporary file (`save`) or
 * append a single delta record to the journal (`append`) so frequent link,
 * audit and view updates no longer rewrite the whole state. Both paths run
 * under an exclusive lock file that records the holder pid and acquisition
 * time; locks older than the stale window are reclaimed so a crashed holder
 * cannot block persistence forever. The journal stays small: once it reaches
 * the compaction threshold it is folded into a fresh base snapshot and
 * removed. Base and journal share a lineage id, so an externally replaced
 * base never mixes with stale journal records.
 */
export class WorkbenchStateStore {
  #observedSignature: string | null | undefined = undefined;
  readonly #enabled: boolean;
  readonly #path: string;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;
  readonly #lockRetryMs: number;
  readonly #applyDelta: WorkbenchStateDeltaApply | undefined;
  readonly #journalCompactBytes: number;

  constructor(options: WorkbenchStateStoreOptions) {
    this.#enabled = options.enabled;
    this.#path = options.path;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.#lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this.#lockRetryMs = options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
    this.#applyDelta = options.applyDelta;
    this.#journalCompactBytes = options.journalCompactBytes ?? DEFAULT_JOURNAL_COMPACT_BYTES;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get path(): string {
    return this.#path;
  }

  #journalPath(): string {
    return `${this.#path}${WORKBENCH_STATE_JOURNAL_SUFFIX}`;
  }

  load(): PersistedWorkbenchState | null {
    if (!this.#enabled) {
      this.#observedSignature = null;
      return null;
    }
    if (!existsSync(this.#path) && !existsSync(this.#journalPath())) {
      this.#observedSignature = null;
      return null;
    }
    const signature = this.#peekSignature();
    const materialized = this.#materialize();
    this.#observedSignature = signature;
    return materialized.state;
  }

  /**
   * Read the persisted state only when the state file or its journal changed
   * on disk since this store last read or wrote it. Long-lived services call
   * this before serving requests so writes from other processes become visible
   * without a full parse when nothing changed.
   */
  snapshot(): PersistedWorkbenchState | null {
    if (!this.#enabled) return null;
    const signature = this.#peekSignature();
    if (signature === undefined || signature === this.#observedSignature) return null;
    if (signature === null) {
      this.#observedSignature = null;
      return null;
    }
    const materialized = this.#materialize();
    this.#observedSignature = signature;
    return materialized.state;
  }

  #peekSignature(): string | null | undefined {
    const base = fileSignature(this.#path);
    if (base === undefined) return undefined;
    const journal = fileSignature(this.#journalPath());
    if (journal === undefined) return undefined;
    if (base === null && journal === null) return null;
    return `b:${base ?? '-'};j:${journal ?? '-'}`;
  }

  #readBase(): ParsedBase | null {
    let text: string;
    try {
      text = readFileSync(this.#path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw workbenchStateCorrupt(`state file cannot be read: ${String(error)}`);
    }
    return this.#parseEnvelope(text);
  }

  #parseEnvelope(text: string): ParsedBase {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw workbenchStateCorrupt('state file is not valid JSON');
    }
    if (!isPlainObject(parsed)) throw workbenchStateCorrupt('state must be a JSON object');
    for (const key of Object.keys(parsed)) {
      if (key !== 'version' && key !== 'tenants' && key !== 'journal') {
        throw workbenchStateCorrupt(`unknown state key ${key}`);
      }
    }
    if (!SUPPORTED_STATE_VERSIONS.has(parsed.version)) {
      throw workbenchStateCorrupt('state version is not supported');
    }
    const tenants = workbenchStateRecord(parsed.tenants, 'state.tenants');
    let journalId: string | null = null;
    let journalSeq = 0;
    if (parsed.journal !== undefined) {
      const meta = workbenchStateRecord(parsed.journal, 'state.journal');
      for (const key of Object.keys(meta)) {
        if (key !== 'id' && key !== 'seq') {
          throw workbenchStateCorrupt(`unknown state.journal key ${key}`);
        }
      }
      journalId = workbenchStateText(meta.id, 'state.journal.id');
      journalSeq = workbenchStateCount(meta.seq, 'state.journal.seq');
    }
    return {
      state: { version: WORKBENCH_STATE_VERSION, tenants },
      journalId,
      journalSeq,
    };
  }

  #readJournal(): ParsedJournal {
    let text: string;
    try {
      text = readFileSync(this.#journalPath(), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { id: null, lines: [], torn: false };
      }
      throw workbenchStateCorrupt(`journal file cannot be read: ${String(error)}`);
    }
    const segments = text.split('\n');
    const last = segments.at(-1) as string;
    const torn = last !== '';
    segments.pop();
    const lines: JournalLine[] = [];
    let id: string | null = null;
    let previousSeq = 0;
    for (const [index, line] of segments.entries()) {
      const where = `journal line ${index + 1}`;
      if (line.length === 0) throw workbenchStateCorrupt(`${where} is empty`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw workbenchStateCorrupt(`${where} is not valid JSON`);
      }
      const record = workbenchStateRecord(parsed, where);
      for (const key of Object.keys(record)) {
        if (key !== 'seq' && key !== 'id' && key !== 'delta') {
          throw workbenchStateCorrupt(`unknown ${where} key ${key}`);
        }
      }
      const seq = workbenchStateCount(record.seq, `${where}.seq`);
      if (seq === 0) throw workbenchStateCorrupt(`${where}.seq must be positive`);
      const lineId = workbenchStateText(record.id, `${where}.id`);
      if (!('delta' in record)) throw workbenchStateCorrupt(`${where} is missing delta`);
      if (id === null) id = lineId;
      else if (id !== lineId) throw workbenchStateCorrupt('journal mixes lineages');
      if (seq <= previousSeq) throw workbenchStateCorrupt(`${where}.seq must increase`);
      previousSeq = seq;
      lines.push({ seq, id: lineId, delta: record.delta });
    }
    return { id, lines, torn };
  }

  #materialize(): Materialized {
    const base = this.#readBase();
    const journal = this.#readJournal();
    const journalId = base?.journalId ?? null;
    let state = base?.state ?? null;
    let journalSeq = base?.journalSeq ?? 0;
    const matched = journalId !== null && journal.id === journalId;
    const staleJournal = journal.id !== null && !matched;
    if (matched) {
      for (const [index, line] of journal.lines.entries()) {
        if (line.seq <= journalSeq) continue;
        if (line.seq !== journalSeq + 1) {
          throw workbenchStateCorrupt(
            `journal line ${index + 1} skips sequence ${journalSeq + 1}`,
          );
        }
        const apply = this.#applyDelta;
        if (apply === undefined) {
          throw workbenchStateCorrupt('journal replay requires a delta applier');
        }
        state = apply(state, line.delta);
        journalSeq = line.seq;
      }
    }
    return { state, journalId, journalSeq, journal, staleJournal };
  }

  #writeBase(
    state: PersistedWorkbenchState,
    journal?: { readonly id: string; readonly seq: number },
  ): void {
    const temporary = `${this.#path}.tmp`;
    const envelope = journal === undefined ? state : { ...state, journal };
    try {
      writeFileSync(temporary, `${JSON.stringify(envelope)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporary, this.#path);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary path may not exist or may itself be a directory.
      }
      throw error;
    }
  }

  /**
   * Append one delta record to the journal under the cross-process lock and
   * return the state materialized from the base snapshot plus every journal
   * record. The delta is durable once its record is in the journal; a failed
   * compaction leaves the journal in place so the next write retries it.
   */
  append(delta: unknown): PersistedWorkbenchState {
    if (!this.#enabled) {
      throw new NovaError(
        'E_WORKBENCH_STATE_PERSIST_FAILED',
        'workbench state persistence is disabled; journal deltas cannot be stored',
      );
    }
    const apply = this.#applyDelta;
    if (apply === undefined) {
      throw new NovaError(
        'E_WORKBENCH_STATE_PERSIST_FAILED',
        'workbench state journal requires a delta applier',
      );
    }
    let release: (() => void) | undefined;
    let next: PersistedWorkbenchState;
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      release = this.#acquireLock();
      const materialized = this.#materialize();
      next = apply(materialized.state, delta);
      if (materialized.state === null) {
        const id = materialized.journalId ?? randomUUID();
        this.#writeBase(next, { id, seq: materialized.journalSeq + 1 });
        rmSync(this.#journalPath(), { force: true });
      } else if (materialized.journalId === null) {
        this.#writeBase(next, { id: randomUUID(), seq: 1 });
        rmSync(this.#journalPath(), { force: true });
      } else {
        const id = materialized.journalId;
        const seq = materialized.journalSeq + 1;
        const line: JournalLine = { seq, id, delta };
        const journalPath = this.#journalPath();
        if (materialized.staleJournal || materialized.journal.torn) {
          const kept = materialized.staleJournal ? [] : materialized.journal.lines;
          const prefix = kept.map((entry) => `${journalRecord(entry)}\n`).join('');
          writeFileSync(journalPath, `${prefix}${journalRecord(line)}\n`, {
            encoding: 'utf8',
            mode: 0o600,
          });
        } else {
          appendFileSync(journalPath, `${journalRecord(line)}\n`, {
            encoding: 'utf8',
            mode: 0o600,
          });
        }
        if (statSync(journalPath).size >= this.#journalCompactBytes) {
          try {
            this.#writeBase(next, { id, seq });
            rmSync(journalPath, { force: true });
          } catch {
            // The journal already holds the durable record; compaction is
            // retried by a later write and readers replay the journal.
          }
        }
      }
      this.#observedSignature = this.#peekSignature();
    } catch (error) {
      if (error instanceof NovaError) throw error;
      throw new NovaError(
        'E_WORKBENCH_STATE_PERSIST_FAILED',
        `unable to persist workbench state: ${String(error)}`,
      );
    } finally {
      release?.();
    }
    return next;
  }

  /**
   * Write the state atomically under the cross-process lock. When a merge
   * callback is supplied and a state file already exists, the callback runs
   * while the lock is held and its result is written instead of the caller's
   * snapshot. Any journal records are replayed into the base first and the
   * journal is cleared once the new base snapshot lands. Returns the state
   * that was actually persisted.
   */
  save(state: PersistedWorkbenchState, merge?: WorkbenchStateMerge): PersistedWorkbenchState {
    if (!this.#enabled) return state;
    let release: (() => void) | undefined;
    let outcome = state;
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      release = this.#acquireLock();
      const materialized = this.#materialize();
      if (merge !== undefined && materialized.state !== null) {
        outcome = merge(materialized.state, state);
      }
      this.#writeBase(outcome);
      rmSync(this.#journalPath(), { force: true });
      this.#observedSignature = this.#peekSignature();
    } catch (error) {
      if (error instanceof NovaError) throw error;
      throw new NovaError(
        'E_WORKBENCH_STATE_PERSIST_FAILED',
        `unable to persist workbench state: ${String(error)}`,
      );
    } finally {
      release?.();
    }
    return outcome;
  }

  #acquireLock(): () => void {
    const lockPath = `${this.#path}${WORKBENCH_STATE_LOCK_SUFFIX}`;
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
            'E_WORKBENCH_STATE_PERSIST_FAILED',
            `unable to acquire workbench state lock: ${String(error)}`,
          );
        }
        this.#reclaimStaleLock(lockPath);
        if (Date.now() >= deadline) {
          throw new NovaError(
            'E_WORKBENCH_STATE_LOCKED',
            'workbench state file is locked by another process',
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
