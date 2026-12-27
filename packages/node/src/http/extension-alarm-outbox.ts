/**
 * Durable outbound queue for extension approval SLA alarms.
 *
 * The approval notifier writes one queue entry per deadline window before it
 * calls the gate, so a crash between queueing and marking the ledger cannot
 * lose the alarm: the next worker pass reloads the entry and delivers it.
 * Entries are keyed by `(approvalId, kind, deadlineAt)`, so enqueueing the
 * same window again is idempotent, and the bounded queue evicts the oldest
 * settled entry before refusing new work with `E_EXTENSION_APPROVAL_LIMIT`.
 *
 * Queue state is advisory next to the approval ledger: the ledger still owns
 * delivery markers, attempts, backoff and snooze windows, which keeps every
 * existing rule intact. A queue entry follows the window it was queued for:
 * `delivered` once the ledger marker is written, `dead` when the retry budget
 * is spent, and `cancelled` when the window moved, the record vanished, the
 * alarm kind was disabled or another worker already delivered it.
 *
 * When `file` is configured, every read reloads the document and every
 * mutation serializes through the shared ledger lock around reload, change
 * and atomic write-back, so processes pointing at the same file observe one
 * queue. A malformed or invalid document fails with
 * `E_EXTENSION_APPROVAL_STORE_CORRUPT` instead of silently forgetting queued
 * alarms, and an unreadable or unwritable file fails with
 * `E_EXTENSION_APPROVAL_STORE_FAILED`.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import type { ExtensionApprovalAlarmKind } from './extension-approvals.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';

/** Default file name of the durable alarm outbox under the data directory. */
export const EXTENSION_APPROVAL_ALARM_OUTBOX_FILE = 'extension-alarm-outbox.json';

/** Schema version of the alarm outbox document. */
export const EXTENSION_APPROVAL_ALARM_OUTBOX_SCHEMA = 1;

/** Default number of entries the outbox holds before evicting settled ones. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES = 200;

/** Smallest entry cap a deployment may configure. */
export const MIN_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES = 1;

/** Largest entry cap a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES = 1000;

/** Closed set of queue entry states. */
export const EXTENSION_APPROVAL_ALARM_OUTBOX_STATES = Object.freeze([
  'queued',
  'delivered',
  'dead',
  'cancelled',
] as const);

/** One outbox entry state. */
export type ExtensionApprovalAlarmOutboxState =
  (typeof EXTENSION_APPROVAL_ALARM_OUTBOX_STATES)[number];

const OUTBOX_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'id',
  'approvalId',
  'kind',
  'deadlineAt',
  'state',
  'attempts',
  'enqueuedAt',
  'nextAttemptAt',
  'lastAttemptAt',
  'settledAt',
]);

/** One durable alarm delivery job keyed by approval, kind and deadline window. */
export interface ExtensionApprovalAlarmOutboxEntry {
  /** Stable entry key: `<approvalId>:<kind>:<deadlineAt>`. */
  readonly id: string;
  /** Approval whose alarm the entry carries. */
  readonly approvalId: string;
  /** Alarm kind the window refers to. */
  readonly kind: ExtensionApprovalAlarmKind;
  /** Deadline window the entry belongs to. */
  readonly deadlineAt: number;
  /** Current queue state. */
  readonly state: ExtensionApprovalAlarmOutboxState;
  /** Failed delivery attempts recorded for this entry. */
  readonly attempts: number;
  /** Epoch ms when the entry was enqueued. */
  readonly enqueuedAt: number;
  /** Epoch ms before which the worker skips the entry. */
  readonly nextAttemptAt: number;
  /** Epoch ms of the most recent failed attempt, when one happened. */
  readonly lastAttemptAt?: number;
  /** Epoch ms when the entry reached a terminal state, when settled. */
  readonly settledAt?: number;
}

/** Queue counts per state. */
export interface ExtensionApprovalAlarmOutboxStats {
  readonly queued: number;
  readonly delivered: number;
  readonly dead: number;
  readonly cancelled: number;
}

/** Input for enqueueing one alarm window. */
export interface ExtensionApprovalAlarmEnqueueInput {
  readonly approvalId: string;
  readonly kind: ExtensionApprovalAlarmKind;
  readonly deadlineAt: number;
}

/** Result of one idempotent enqueue. */
export interface ExtensionApprovalAlarmEnqueueResult {
  readonly entry: ExtensionApprovalAlarmOutboxEntry;
  /** Whether this call created the entry or returned an existing one. */
  readonly created: boolean;
}

/** Options for one alarm outbox. */
export interface ExtensionApprovalAlarmOutboxOptions {
  /** Document that persists and shares the queue across processes; omitted keeps it in memory. */
  readonly file?: string;
  /** Entry cap; defaults to `DEFAULT_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES`. */
  readonly maxEntries?: number;
  /** Clock used to stamp entries; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Longest a durable mutation waits for the shared lock, in milliseconds. */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover shared lock is reclaimed, in milliseconds. */
  readonly lockStaleMs?: number;
}

/** Stable outbox entry key for one alarm window. */
export function extensionApprovalAlarmOutboxEntryId(
  approvalId: string,
  kind: ExtensionApprovalAlarmKind,
  deadlineAt: number,
): string {
  return `${approvalId}:${kind}:${deadlineAt}`;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', `${field} must be a non-empty string`);
  }
  return value;
}

function requireTimestamp(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${field} must be a non-negative integer timestamp`,
    );
  }
  return value;
}

function requireCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new NovaError('E_VALIDATION_FAILED', `${field} must be a non-negative integer`);
  }
  return value;
}

function requireAlarmKind(value: unknown): ExtensionApprovalAlarmKind {
  if (value !== 'near-due' && value !== 'expired') {
    throw new NovaError('E_VALIDATION_FAILED', "alarm kind must be 'near-due' or 'expired'", {
      kind: value,
    });
  }
  return value;
}

function isOutboxState(value: unknown): value is ExtensionApprovalAlarmOutboxState {
  return (
    typeof value === 'string' &&
    (EXTENSION_APPROVAL_ALARM_OUTBOX_STATES as readonly string[]).includes(value)
  );
}

function parseStoredOutboxEntry(value: unknown): ExtensionApprovalAlarmOutboxEntry | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!OUTBOX_ENTRY_KEYS.has(key)) return null;
  }
  const id = value['id'];
  const approvalId = value['approvalId'];
  const kind = value['kind'];
  const deadlineAt = value['deadlineAt'];
  const state = value['state'];
  const attempts = value['attempts'];
  const enqueuedAt = value['enqueuedAt'];
  const nextAttemptAt = value['nextAttemptAt'];
  const lastAttemptAt = value['lastAttemptAt'];
  const settledAt = value['settledAt'];
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof approvalId !== 'string' ||
    approvalId.length === 0 ||
    (kind !== 'near-due' && kind !== 'expired') ||
    typeof deadlineAt !== 'number' ||
    !Number.isInteger(deadlineAt) ||
    deadlineAt < 0 ||
    !isOutboxState(state) ||
    typeof attempts !== 'number' ||
    !Number.isInteger(attempts) ||
    attempts < 0 ||
    typeof enqueuedAt !== 'number' ||
    !Number.isInteger(enqueuedAt) ||
    enqueuedAt < 0 ||
    typeof nextAttemptAt !== 'number' ||
    !Number.isInteger(nextAttemptAt) ||
    nextAttemptAt < 0 ||
    (lastAttemptAt !== undefined &&
      (typeof lastAttemptAt !== 'number' || !Number.isInteger(lastAttemptAt) || lastAttemptAt < 0)) ||
    (settledAt !== undefined &&
      (typeof settledAt !== 'number' || !Number.isInteger(settledAt) || settledAt < 0)) ||
    id !== extensionApprovalAlarmOutboxEntryId(approvalId, kind, deadlineAt)
  ) {
    return null;
  }
  return Object.freeze({
    id,
    approvalId,
    kind,
    deadlineAt,
    state,
    attempts,
    enqueuedAt,
    nextAttemptAt,
    ...(lastAttemptAt === undefined ? {} : { lastAttemptAt }),
    ...(settledAt === undefined ? {} : { settledAt }),
  });
}

function readOutboxFile(file: string): readonly ExtensionApprovalAlarmOutboxEntry[] {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new NovaError(
      'E_EXTENSION_APPROVAL_STORE_FAILED',
      `extension alarm outbox ${file} could not be read`,
      { file },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new NovaError(
      'E_EXTENSION_APPROVAL_STORE_CORRUPT',
      `extension alarm outbox ${file} is not valid JSON`,
      { file },
    );
  }
  if (
    !isPlainObject(parsed) ||
    parsed['schema'] !== EXTENSION_APPROVAL_ALARM_OUTBOX_SCHEMA ||
    !Array.isArray(parsed['entries'])
  ) {
    throw new NovaError(
      'E_EXTENSION_APPROVAL_STORE_CORRUPT',
      `extension alarm outbox ${file} does not match schema ${EXTENSION_APPROVAL_ALARM_OUTBOX_SCHEMA}`,
      { file },
    );
  }
  const entries: ExtensionApprovalAlarmOutboxEntry[] = [];
  const seen = new Set<string>();
  for (const entry of parsed['entries']) {
    const parsedEntry = parseStoredOutboxEntry(entry);
    if (parsedEntry === null || seen.has(parsedEntry.id)) {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STORE_CORRUPT',
        `extension alarm outbox ${file} holds an invalid entry`,
        { file },
      );
    }
    seen.add(parsedEntry.id);
    entries.push(parsedEntry);
  }
  return entries;
}

function writeOutboxFile(
  file: string,
  entries: readonly ExtensionApprovalAlarmOutboxEntry[],
): void {
  const temp = `${file}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(
      temp,
      `${JSON.stringify({ schema: EXTENSION_APPROVAL_ALARM_OUTBOX_SCHEMA, entries })}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    renameSync(temp, file);
  } catch {
    try {
      unlinkSync(temp);
    } catch {
      // The temporary file may never have been created; the write failed either way.
    }
    throw new NovaError(
      'E_EXTENSION_APPROVAL_STORE_FAILED',
      `extension alarm outbox ${file} could not be written`,
      { file },
    );
  }
}

/**
 * Bounded durable outbound queue for approval SLA alarm deliveries.
 *
 * In-memory when constructed without `file`; otherwise every read reloads the
 * document and every mutation holds the shared ledger lock from reload through
 * atomic write-back. Transition methods require a `queued` entry and answer
 * `E_NOT_FOUND` for an unknown id and `E_EXTENSION_APPROVAL_STATE` for an entry
 * that already settled.
 */
export class ExtensionApprovalAlarmOutbox {
  readonly #file: string | null;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;
  #entries: readonly ExtensionApprovalAlarmOutboxEntry[] = [];

  constructor(options: ExtensionApprovalAlarmOutboxOptions = {}) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalAlarmOutbox', 'must be an object');
    }
    const fileValue = options.file;
    if (fileValue !== undefined && (typeof fileValue !== 'string' || fileValue.length === 0)) {
      throw new ConfigError('extensionApprovalAlarmOutbox.file', 'must be a non-empty path');
    }
    this.#file = fileValue ?? null;
    const maxValue = options.maxEntries;
    let maxEntries = DEFAULT_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES;
    if (maxValue !== undefined) {
      if (
        typeof maxValue !== 'number' ||
        !Number.isInteger(maxValue) ||
        maxValue < MIN_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES ||
        maxValue > MAX_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES
      ) {
        throw new ConfigError(
          'extensionApprovalAlarmOutbox.maxEntries',
          `must be an integer in [${MIN_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES}, ${MAX_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES}]`,
        );
      }
      maxEntries = maxValue;
    }
    this.#maxEntries = maxEntries;
    const nowValue = options.now;
    if (nowValue !== undefined && typeof nowValue !== 'function') {
      throw new ConfigError('extensionApprovalAlarmOutbox.now', 'must be a function');
    }
    this.#now = (nowValue as (() => number) | undefined) ?? Date.now;
    this.#lockTimeoutMs = parseExtensionLedgerLockBudget(
      options.lockTimeoutMs,
      'extensionApprovalAlarmOutbox.lockTimeoutMs',
      DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
      MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
    );
    this.#lockStaleMs = parseExtensionLedgerLockBudget(
      options.lockStaleMs,
      'extensionApprovalAlarmOutbox.lockStaleMs',
      DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
      MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
    );
    this.#reload();
  }

  /** Path of the durable outbox document, or `null` for an in-memory outbox. */
  get file(): string | null {
    return this.#file;
  }

  /** Entry cap before settled entries are evicted or enqueueing refuses. */
  get maxEntries(): number {
    return this.#maxEntries;
  }

  /** Every entry in insertion order, oldest first. */
  list(): readonly ExtensionApprovalAlarmOutboxEntry[] {
    this.#reload();
    return Object.freeze([...this.#entries]);
  }

  /** One entry by id, or `null` when the id is unknown. */
  get(id: string): ExtensionApprovalAlarmOutboxEntry | null {
    this.#reload();
    return this.#entries.find((entry) => entry.id === id) ?? null;
  }

  /** Counts per entry state, at the current document revision. */
  stats(): ExtensionApprovalAlarmOutboxStats {
    this.#reload();
    const stats = { queued: 0, delivered: 0, dead: 0, cancelled: 0 };
    for (const entry of this.#entries) stats[entry.state] += 1;
    return Object.freeze(stats);
  }

  /**
   * Queue one alarm window idempotently. An existing entry for the same
   * approval, kind and deadline windows is returned unchanged with
   * `created: false`. At capacity the oldest settled entry is evicted; a queue
   * of only queued entries refuses with `E_EXTENSION_APPROVAL_LIMIT`.
   */
  enqueue(input: ExtensionApprovalAlarmEnqueueInput): ExtensionApprovalAlarmEnqueueResult {
    if (!isPlainObject(input)) {
      throw new NovaError('E_VALIDATION_FAILED', 'alarm outbox enqueue input must be an object');
    }
    const approvalId = requireNonEmptyString(input.approvalId, 'approvalId');
    const kind = requireAlarmKind(input.kind);
    const deadlineAt = requireTimestamp(input.deadlineAt, 'deadlineAt');
    const id = extensionApprovalAlarmOutboxEntryId(approvalId, kind, deadlineAt);
    return this.#mutate(() => {
      const existing = this.#entries.find((entry) => entry.id === id);
      if (existing !== undefined) return { entry: existing, created: false };
      const entries = [...this.#entries];
      if (entries.length >= this.#maxEntries) {
        const settledIndex = entries.findIndex((entry) => entry.state !== 'queued');
        if (settledIndex === -1) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_LIMIT',
            'extension alarm outbox is full of queued alarms',
            { maxEntries: this.#maxEntries },
          );
        }
        entries.splice(settledIndex, 1);
      }
      const at = this.#now();
      const entry: ExtensionApprovalAlarmOutboxEntry = Object.freeze({
        id,
        approvalId,
        kind,
        deadlineAt,
        state: 'queued',
        attempts: 0,
        enqueuedAt: at,
        nextAttemptAt: at,
      });
      entries.push(entry);
      this.#write(entries);
      return { entry, created: true };
    });
  }

  /** Settle a queued entry as delivered at `at`. */
  markDelivered(id: string, at: number): ExtensionApprovalAlarmOutboxEntry {
    return this.#transition(id, at, (entry, settledAt) =>
      Object.freeze({ ...entry, state: 'delivered', settledAt }),
    );
  }

  /** Settle a queued entry as cancelled at `at`. */
  markCancelled(id: string, at: number): ExtensionApprovalAlarmOutboxEntry {
    return this.#transition(id, at, (entry, settledAt) =>
      Object.freeze({ ...entry, state: 'cancelled', settledAt }),
    );
  }

  /** Settle a queued entry as dead with the final attempt count at `at`. */
  markDead(id: string, at: number, attempts: number): ExtensionApprovalAlarmOutboxEntry {
    const finalAttempts = requireCount(attempts, 'attempts');
    return this.#transition(id, at, (entry, settledAt) =>
      Object.freeze({ ...entry, state: 'dead', attempts: finalAttempts, settledAt }),
    );
  }

  /**
   * Keep a queued entry queued after a failed attempt, recording the attempt
   * count, the failure instant and the earliest next attempt.
   */
  markRetry(
    id: string,
    at: number,
    nextAttemptAt: number,
    attempts: number,
  ): ExtensionApprovalAlarmOutboxEntry {
    const retryAt = requireTimestamp(nextAttemptAt, 'nextAttemptAt');
    const attemptCount = requireCount(attempts, 'attempts');
    return this.#transition(id, at, (entry) =>
      Object.freeze({
        ...entry,
        attempts: attemptCount,
        nextAttemptAt: retryAt,
        lastAttemptAt: at,
      }),
    );
  }

  #reload(): void {
    if (this.#file !== null) this.#entries = readOutboxFile(this.#file);
  }

  #mutate<T>(action: () => T): T {
    if (this.#file === null) return action();
    return withExtensionLedgerLock(
      {
        file: this.#file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: 'E_EXTENSION_APPROVAL_STORE_FAILED',
        label: 'extension alarm outbox',
      },
      () => {
        this.#reload();
        return action();
      },
    );
  }

  #write(entries: readonly ExtensionApprovalAlarmOutboxEntry[]): void {
    if (this.#file !== null) writeOutboxFile(this.#file, entries);
    this.#entries = entries;
  }

  #transition(
    idValue: unknown,
    atValue: unknown,
    build: (entry: ExtensionApprovalAlarmOutboxEntry, at: number) => ExtensionApprovalAlarmOutboxEntry,
  ): ExtensionApprovalAlarmOutboxEntry {
    const id = requireNonEmptyString(idValue, 'id');
    const at = requireTimestamp(atValue, 'at');
    return this.#mutate(() => {
      const index = this.#entries.findIndex((entry) => entry.id === id);
      if (index === -1) {
        throw new NovaError('E_NOT_FOUND', `extension alarm outbox entry ${id} is not known`, {
          id,
        });
      }
      const current = this.#entries[index]!;
      if (current.state !== 'queued') {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension alarm outbox entry ${id} is ${current.state}, not queued`,
          { id, state: current.state },
        );
      }
      const next = build(current, at);
      const entries = [...this.#entries];
      entries[index] = next;
      this.#write(entries);
      return next;
    });
  }
}
