/**
 * Push channel for extension approval SLA alarm events.
 *
 * The approval notifier, the lifecycle surface and the alarm outbox emit
 * closed vocabulary events when an alarm is queued, delivered, failed, dead,
 * cancelled, acknowledged or snoozed. The stream keeps a bounded replay window
 * with monotonic sequence numbers and fans every new event out to subscribers
 * synchronously, so an operator dashboard can follow alarms over Server-Sent
 * Events, reconnect with `Last-Event-ID` and catch up on the retained window
 * without polling the approval ledger.
 *
 * A slow or broken subscriber never blocks alarm delivery: subscriber
 * callbacks are isolated, the oldest retained event is evicted once the replay
 * window is full, and a closed response detaches itself and clears its timers.
 * The durable outbox keeps delivery state, while the stream carries live
 * traffic and a bounded recent replay tail.
 *
 * When a journal file is configured, every retained event is also appended to
 * a bounded JSON Lines journal and reloaded on construction, so the sequence
 * counter and `Last-Event-ID` replay survive restarts and another process can
 * catch up through the cursor replay route. Journal writes and compaction are
 * best effort: losing durability never blocks alarm delivery. Journals and
 * streams can bound retained events by age with `retentionMs`, prune expired
 * events explicitly and export the retained window as CSV or NDJSON.
 *
 * Several writers can share one stream: an origin label tags every event with
 * its writer, a sequence allocator (such as the lock-protected sequence
 * ledger) hands out globally unique monotonic sequences, and `ingest` merges
 * events replicated from other nodes into the retained window by sequence.
 * Followers can either poll the journal (`followMode: 'poll'`) or watch its
 * directory with `fs.watch` (`followMode: 'watch'`), coalescing change bursts
 * into one debounced `syncFromJournal` so cross-process events arrive without
 * a polling interval. When a watcher cannot start or stops on an error, the
 * stream keeps the journal covered with a polling fallback and retries the
 * watcher on `watchRetryMs` until it is healthy again.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { basename, dirname } from 'node:path';
import { ConfigError, NovaError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';
import type { ExtensionApprovalAlarmKind } from './extension-approvals.ts';
import {
  EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN,
  type ExtensionApprovalAlarmSequenceAllocator,
} from './extension-alarm-sequence.ts';

/** Closed set of alarm lifecycle event types carried by the push channel. */
export const EXTENSION_APPROVAL_ALARM_EVENT_TYPES = Object.freeze([
  'alarm.enqueued',
  'alarm.delivered',
  'alarm.failed',
  'alarm.dead',
  'alarm.cancelled',
  'alarm.acknowledged',
  'alarm.snoozed',
] as const);

/** One alarm lifecycle event type. */
export type ExtensionApprovalAlarmEventType =
  (typeof EXTENSION_APPROVAL_ALARM_EVENT_TYPES)[number];

/** Default number of events kept for `Last-Event-ID` replay. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS = 256;

/** Smallest replay window a stream may keep. */
export const MIN_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS = 1;

/** Largest replay window a stream may keep. */
export const MAX_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS = 4096;

/** Default number of data frames one SSE connection emits before closing. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_MAX_EVENTS = 100;

/** Largest data-frame budget an SSE connection may request. */
export const MAX_EXTENSION_APPROVAL_ALARM_STREAM_MAX_EVENTS = 1000;

/** Default lifetime of one SSE connection, in milliseconds. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_TIMEOUT_MS = 30_000;

/** Shortest SSE lifetime a client may request, in milliseconds. */
export const MIN_EXTENSION_APPROVAL_ALARM_STREAM_TIMEOUT_MS = 1;

/** Longest SSE lifetime a client may request, in milliseconds. */
export const MAX_EXTENSION_APPROVAL_ALARM_STREAM_TIMEOUT_MS = 120_000;

/** Default idle interval before an SSE heartbeat comment, in milliseconds. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_HEARTBEAT_MS = 15_000;

/** Shortest heartbeat interval a client may request, in milliseconds. */
export const MIN_EXTENSION_APPROVAL_ALARM_STREAM_HEARTBEAT_MS = 50;

/** Longest heartbeat interval a client may request, in milliseconds. */
export const MAX_EXTENSION_APPROVAL_ALARM_STREAM_HEARTBEAT_MS = 60_000;

/** Query keys accepted by the alarm SSE control route. */
export const EXTENSION_APPROVAL_ALARM_STREAM_QUERY_KEYS: ReadonlySet<string> = new Set([
  'maxEvents',
  'timeoutMs',
  'heartbeatMs',
  'tenant',
  'subscriber',
  'epoch',
]);

/** File inside `dataDir` holding the durable alarm stream journal. */
export const EXTENSION_APPROVAL_ALARM_JOURNAL_FILE = 'extension-approval-alarms.jsonl';

/** Query keys accepted by the alarm replay control route. */
export const EXTENSION_APPROVAL_ALARM_REPLAY_QUERY_KEYS: ReadonlySet<string> = new Set([
  'after',
  'limit',
]);

/** Events returned by an alarm replay read when `limit` is omitted. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT = 100;

/** Largest page one alarm replay read may return. */
export const MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT = 1000;

/** Default interval between journal follow reads, in milliseconds. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS = 1000;

/** Shortest journal follow interval a stream may configure, in milliseconds. */
export const MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS = 20;

/** Longest journal follow interval a stream may configure, in milliseconds. */
export const MAX_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS = 60_000;

/** How a stream follows alarm events other processes append to its journal. */
export type ExtensionApprovalAlarmFollowMode = 'poll' | 'watch';

/** Default journal follow mode, used when no mode is configured. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_FOLLOW_MODE: ExtensionApprovalAlarmFollowMode =
  'poll';

/** Default debounce window, in milliseconds, coalescing journal watch events. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS = 10;

/** Shortest watch debounce window a stream may configure, in milliseconds. */
export const MIN_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS = 1;

/** Longest watch debounce window a stream may configure, in milliseconds. */
export const MAX_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS = 1_000;

/** Default delay before retrying a failed journal watcher, in milliseconds. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS = 1_000;

/** Shortest watcher retry delay a stream may configure, in milliseconds. */
export const MIN_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS = 20;

/** Longest watcher retry delay a stream may configure, in milliseconds. */
export const MAX_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS = 60_000;

/** Most alarm frames one backpressured SSE response may buffer before it closes. */
export const MAX_EXTENSION_APPROVAL_ALARM_STREAM_PENDING_FRAMES = 256;

/** Default maximum age of retained alarm events, in milliseconds (24 hours). */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_RETENTION_MS = 86_400_000;

/** Shortest alarm event retention a stream or journal may configure, in milliseconds. */
export const MIN_EXTENSION_APPROVAL_ALARM_RETENTION_MS = 1_000;

/** Longest alarm event retention a stream or journal may configure, in milliseconds. */
export const MAX_EXTENSION_APPROVAL_ALARM_RETENTION_MS = 2_592_000_000;

/** Query keys accepted by the alarm journal export control route. */
export const EXTENSION_APPROVAL_ALARM_EXPORT_QUERY_KEYS: ReadonlySet<string> = new Set([
  'format',
  'since',
  'until',
]);

/** One sequenced alarm lifecycle event. */
export interface ExtensionApprovalAlarmEvent {
  /** Monotonic sequence number assigned by the stream, starting at one. */
  readonly seq: number;
  /** Closed event type describing the transition. */
  readonly type: ExtensionApprovalAlarmEventType;
  /** Epoch ms when the event happened. */
  readonly at: number;
  /** Approval the alarm belongs to. */
  readonly approvalId: string;
  /** Alarm kind the event refers to. */
  readonly kind: ExtensionApprovalAlarmKind;
  /** Deadline window the event refers to. */
  readonly deadlineAt: number;
  /** Failed attempts recorded so far, on delivery lifecycle events. */
  readonly attempts?: number;
  /** Epoch ms of the next retry, on `alarm.failed` events. */
  readonly retryAt?: number;
  /** Epoch ms the alarm is suppressed until, on `alarm.snoozed` events. */
  readonly snoozedUntil?: number;
  /** Operator or system actor, on acknowledgement and snooze events. */
  readonly actor?: string;
  /** Writer origin that published the event, when the stream is origin-tagged. */
  readonly origin?: string;
}

/** Event input published to the stream before sequence assignment. */
export type ExtensionApprovalAlarmEventInput = Omit<
  ExtensionApprovalAlarmEvent,
  'seq' | 'at'
> & {
  /** Epoch ms when the event happened; defaults to the stream clock. */
  readonly at?: number;
};

/** Options for one alarm event stream. */
export interface ExtensionApprovalAlarmStreamOptions {
  /** Retained replay window; defaults to `DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS`. */
  readonly maxEvents?: number;
  /** Clock used to stamp events that omit `at`; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * JSON Lines journal that persists the replay window across restarts;
   * omitted keeps the stream in memory only.
   */
  readonly journalFile?: string;
  /**
   * Oldest age, in milliseconds, an event stays retained in the window and its
   * journal; omitted keeps events until `maxEvents` evicts the oldest.
   */
  readonly retentionMs?: number;
  /**
   * Poll interval, in milliseconds, for following events that other processes
   * appended to the journal; omitted disables background following. Requires
   * `journalFile`.
   */
  readonly followIntervalMs?: number;
  /**
   * How background following observes journal changes: `'poll'` reads on
   * `followIntervalMs`, `'watch'` watches the journal directory with
   * `fs.watch` and syncs on debounced change events. Defaults to `'poll'`;
   * `'watch'` requires `journalFile`.
   */
  readonly followMode?: ExtensionApprovalAlarmFollowMode;
  /**
   * Debounce window, in milliseconds, that coalesces journal watch events
   * into one `syncFromJournal`; defaults to 10 and requires `followMode:
   * 'watch'`.
   */
  readonly watchDebounceMs?: number;
  /**
   * Delay before retrying a journal watcher that failed to start or stopped
   * on an error while polling fallback covers following; defaults to 1000 and
   * requires `followMode: 'watch'`.
   */
  readonly watchRetryMs?: number;
  /**
   * Writer origin stamped on every event this stream publishes; must match
   * `[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}`.
   */
  readonly origin?: string;
  /**
   * Allocator handing out globally unique sequences for every publish; it
   * requires `origin` and replaces the local counter with `allocate(origin)`.
   */
  readonly sequenceAllocator?: ExtensionApprovalAlarmSequenceAllocator;
}

/** Options for one alarm stream subscription. */
export interface ExtensionApprovalAlarmSubscriptionOptions {
  /** Closed set of event types this subscriber accepts; omitted accepts all. */
  readonly types?: readonly ExtensionApprovalAlarmEventType[];
}

/** Options for one durable alarm journal. */
export interface ExtensionApprovalAlarmJournalOptions {
  /** JSON Lines file that appends every published alarm event. */
  readonly file: string;
  /** Number of newest valid events retained on load and after compaction. */
  readonly maxEvents?: number;
  /**
   * Oldest age, in milliseconds, an event stays retained; omitted keeps events
   * until `maxEvents` evicts the oldest.
   */
  readonly retentionMs?: number;
  /** Clock used for retention decisions; defaults to `Date.now`. */
  readonly now?: () => number;
}

const STREAM_OPTION_KEYS: ReadonlySet<string> = new Set([
  'maxEvents',
  'now',
  'journalFile',
  'retentionMs',
  'followIntervalMs',
  'followMode',
  'watchDebounceMs',
  'watchRetryMs',
  'origin',
  'sequenceAllocator',
]);

/** Closed set of keys carried by one persisted alarm event. */
const ALARM_EVENT_REQUIRED_KEYS: ReadonlySet<string> = new Set([
  'seq',
  'type',
  'at',
  'approvalId',
  'kind',
  'deadlineAt',
]);

const ALARM_EVENT_OPTIONAL_KEYS: ReadonlySet<string> = new Set([
  'attempts',
  'retryAt',
  'snoozedUntil',
  'actor',
  'origin',
]);

function positiveBoundedInteger(value: unknown, path: string, min: number, max: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new ConfigError(path, `must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function isAlarmSequenceAllocator(
  value: unknown,
): value is ExtensionApprovalAlarmSequenceAllocator {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly allocate?: unknown }).allocate === 'function'
  );
}

function validOptionalInteger(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

/** Validate one event input and answer it narrowed; malformed input throws `E_VALIDATION_FAILED`. */
export function validateExtensionApprovalAlarmEventInput(
  input: unknown,
): ExtensionApprovalAlarmEventInput {
  if (!isPlainObject(input)) {
    throw new NovaError('E_VALIDATION_FAILED', 'alarm event must be an object');
  }
  const type = input['type'];
  if (
    typeof type !== 'string' ||
    !(EXTENSION_APPROVAL_ALARM_EVENT_TYPES as readonly string[]).includes(type)
  ) {
    throw new NovaError('E_VALIDATION_FAILED', 'alarm event type is not supported', { type });
  }
  const kind = input['kind'];
  if (kind !== 'near-due' && kind !== 'expired') {
    throw new NovaError('E_VALIDATION_FAILED', "alarm event kind must be 'near-due' or 'expired'", {
      kind,
    });
  }
  const approvalId = input['approvalId'];
  if (typeof approvalId !== 'string' || approvalId.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'alarm event approvalId must be a non-empty string');
  }
  const deadlineAt = input['deadlineAt'];
  if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'alarm event deadlineAt must be a non-negative integer timestamp',
    );
  }
  for (const field of ['at', 'attempts', 'retryAt', 'snoozedUntil'] as const) {
    if (!validOptionalInteger(input[field])) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `alarm event ${field} must be a non-negative integer`,
        { field },
      );
    }
  }
  const actor = input['actor'];
  if (actor !== undefined && (typeof actor !== 'string' || actor.length === 0)) {
    throw new NovaError('E_VALIDATION_FAILED', 'alarm event actor must be a non-empty string');
  }
  const origin = input['origin'];
  if (
    origin !== undefined &&
    (typeof origin !== 'string' || !EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN.test(origin))
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'alarm event origin must match [A-Za-z0-9][A-Za-z0-9._:@-]{0,127}',
      { origin },
    );
  }
  return input as unknown as ExtensionApprovalAlarmEventInput;
}

/**
 * Validate one stored alarm event; malformed input answers `null`.
 *
 * The parser owns the full closed event shape: unknown keys, a missing or
 * non-positive `seq` and a missing or negative `at` are refused, then the
 * shared field rules decide the rest. Returned events are frozen copies with
 * only the declared fields, so a caller never sees extra keys from disk.
 */
export function parseExtensionApprovalAlarmEvent(
  value: unknown,
): ExtensionApprovalAlarmEvent | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!ALARM_EVENT_REQUIRED_KEYS.has(key) && !ALARM_EVENT_OPTIONAL_KEYS.has(key)) return null;
  }
  const seq = value['seq'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return null;
  const at = value['at'];
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return null;
  let valid: ExtensionApprovalAlarmEventInput;
  try {
    valid = validateExtensionApprovalAlarmEventInput(value);
  } catch {
    return null;
  }
  return Object.freeze({
    seq,
    type: valid.type,
    at,
    approvalId: valid.approvalId,
    kind: valid.kind,
    deadlineAt: valid.deadlineAt,
    ...(valid.attempts === undefined ? {} : { attempts: valid.attempts }),
    ...(valid.retryAt === undefined ? {} : { retryAt: valid.retryAt }),
    ...(valid.snoozedUntil === undefined ? {} : { snoozedUntil: valid.snoozedUntil }),
    ...(valid.actor === undefined ? {} : { actor: valid.actor }),
    ...(valid.origin === undefined ? {} : { origin: valid.origin }),
  });
}

/**
 * Bounded JSON Lines journal for alarm stream events.
 *
 * `load` reads the journal tolerantly: a missing, unreadable or directory path
 * answers no events, a malformed or truncated line is skipped, duplicate
 * sequences keep the last line and only the newest `maxEvents` valid events
 * survive. When `retentionMs` is set, events older than that many milliseconds
 * answer hidden from every read and `prune` rewrites the file without them.
 * `append` adds one line and, once the file holds twice `maxEvents` lines,
 * compacts it to the retained events through a sibling temporary file and
 * rename. Every failure path is swallowed so durability never blocks alarm
 * delivery.
 */
export class ExtensionApprovalAlarmJournal {
  readonly #file: string;
  readonly #maxEvents: number;
  readonly #retentionMs: number | null;
  readonly #now: () => number;
  #lines = 0;
  #latestSeq = 0;

  constructor(options: ExtensionApprovalAlarmJournalOptions) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalAlarmJournal', 'must be an object');
    }
    const file = options.file;
    if (typeof file !== 'string' || file.length === 0) {
      throw new ConfigError(
        'extensionApprovalAlarmJournal.file',
        'must be a non-empty string',
      );
    }
    const maxEventsValue = options.maxEvents;
    this.#maxEvents =
      maxEventsValue === undefined
        ? DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS
        : positiveBoundedInteger(
            maxEventsValue,
            'extensionApprovalAlarmJournal.maxEvents',
            MIN_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS,
            MAX_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS,
          );
    const nowValue = options.now;
    if (nowValue !== undefined && typeof nowValue !== 'function') {
      throw new ConfigError('extensionApprovalAlarmJournal.now', 'must be a function');
    }
    this.#now = (nowValue as (() => number) | undefined) ?? Date.now;
    const retentionValue = options.retentionMs;
    this.#retentionMs =
      retentionValue === undefined
        ? null
        : positiveBoundedInteger(
            retentionValue,
            'extensionApprovalAlarmJournal.retentionMs',
            MIN_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
            MAX_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
          );
    this.#file = file;
  }

  /** Absolute or relative path of the journal file. */
  get file(): string {
    return this.#file;
  }

  /** Configured retention window in milliseconds, or `null` when age is not bounded. */
  get retentionMs(): number | null {
    return this.#retentionMs;
  }

  /** Highest valid sequence observed in the journal, including expired events. */
  get latestSeq(): number {
    return this.#latestSeq;
  }

  /** Newest valid retained events, oldest first; a read-only journal snapshot. */
  read(): readonly ExtensionApprovalAlarmEvent[] {
    return this.#read().events;
  }

  /** Newest valid retained events and the append line count they came from. */
  load(): readonly ExtensionApprovalAlarmEvent[] {
    const snapshot = this.#read();
    this.#lines = snapshot.lines;
    return snapshot.events;
  }

  #read(): {
    readonly events: readonly ExtensionApprovalAlarmEvent[];
    readonly lines: number;
  } {
    let text: string;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch {
      return { events: Object.freeze([]), lines: 0 };
    }
    const snapshot = this.#parseText(text);
    return { events: snapshot.events, lines: snapshot.lines };
  }

  #parseText(text: string): {
    readonly events: readonly ExtensionApprovalAlarmEvent[];
    readonly lines: number;
  } {
    const collected = this.#collect(text);
    return {
      events: Object.freeze(this.#retained(collected.all)),
      lines: collected.lines,
    };
  }

  #collect(text: string): {
    readonly all: readonly ExtensionApprovalAlarmEvent[];
    readonly lines: number;
  } {
    const lines = text.split('\n').filter((line) => line.trim().length > 0);
    const bySeq = new Map<number, ExtensionApprovalAlarmEvent>();
    for (const line of lines) {
      try {
        const parsed: unknown = JSON.parse(line);
        const event = parseExtensionApprovalAlarmEvent(parsed);
        if (event !== null) bySeq.set(event.seq, event);
      } catch {
        // Malformed lines from a partial write are skipped while reading.
      }
    }
    for (const event of bySeq.values()) {
      if (event.seq > this.#latestSeq) this.#latestSeq = event.seq;
    }
    return {
      all: [...bySeq.values()].sort((left, right) => left.seq - right.seq),
      lines: lines.length,
    };
  }

  #retained(
    all: readonly ExtensionApprovalAlarmEvent[],
  ): ExtensionApprovalAlarmEvent[] {
    const now = this.#now();
    return all
      .filter((event) => this.#retentionMs === null || now - event.at <= this.#retentionMs)
      .slice(-this.#maxEvents);
  }

  /**
   * Valid events the next `prune` would drop because they aged out of the
   * retention window or fell outside the newest `maxEvents` window, oldest
   * first. A missing or unreadable journal answers none.
   */
  reclaimable(): readonly ExtensionApprovalAlarmEvent[] {
    let text: string;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch {
      return Object.freeze([]);
    }
    const all = this.#collect(text).all;
    const kept = new Set(this.#retained(all).map((event) => event.seq));
    return Object.freeze(all.filter((event) => !kept.has(event.seq)));
  }

  /**
   * Rewrite the journal with only the retained valid events, dropping expired
   * events, duplicate sequences and malformed lines. Answers the frozen kept
   * events; a missing or unwritable journal leaves the file untouched.
   */
  prune(): readonly ExtensionApprovalAlarmEvent[] {
    let text: string;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch {
      this.#lines = 0;
      return Object.freeze([]);
    }
    const snapshot = this.#parseText(text);
    this.#rewrite(snapshot.events);
    return snapshot.events;
  }

  /** Append one event and compact when the journal grew past twice the window. */
  append(event: ExtensionApprovalAlarmEvent): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      appendFileSync(this.#file, `${JSON.stringify(event)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      this.#lines += 1;
      if (event.seq > this.#latestSeq) this.#latestSeq = event.seq;
      if (this.#lines >= this.#maxEvents * 2) this.#compact();
    } catch {
      // Losing journal durability never blocks alarm delivery.
    }
  }

  #compact(): void {
    // Called from `append`, whose surrounding try swallows any read failure.
    this.#rewrite(this.#parseText(readFileSync(this.#file, 'utf8')).events);
  }

  #rewrite(events: readonly ExtensionApprovalAlarmEvent[]): void {
    try {
      const temp = `${this.#file}.tmp-${process.pid}`;
      const body = events.length === 0 ? '' : `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
      writeFileSync(temp, body, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temp, this.#file);
      this.#lines = events.length;
    } catch {
      // A failed rewrite leaves the append-only journal in place.
    }
  }
}

/**
 * In-process alarm event stream with a bounded replay window and subscribers.
 *
 * `publish` assigns the next sequence number, appends to the replay window
 * (evicting the oldest event at capacity) and notifies every current
 * subscriber; a throwing subscriber is isolated so the remaining subscribers
 * and the caller still observe the event. With a journal file, retained events
 * reload on construction and every publish is journaled best effort.
 */
export class ExtensionApprovalAlarmStream {
  readonly #maxEvents: number;
  readonly #now: () => number;
  readonly #journal: ExtensionApprovalAlarmJournal | null;
  readonly #retentionMs: number | null;
  readonly #origin: string | null;
  readonly #sequence: {
    readonly origin: string;
    readonly allocator: ExtensionApprovalAlarmSequenceAllocator;
  } | null;
  readonly #events: ExtensionApprovalAlarmEvent[] = [];
  readonly #subscribers = new Set<(event: ExtensionApprovalAlarmEvent) => void>();
  readonly #followMode: ExtensionApprovalAlarmFollowMode;
  readonly #watchDebounceMs: number;
  readonly #watchRetryMs: number;
  #seq = 0;
  #followTimer: ReturnType<typeof setInterval> | null = null;
  #fallbackTimer: ReturnType<typeof setInterval> | null = null;
  #watchRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #watchJournalFile: string | null = null;
  #watcher: FSWatcher | null = null;
  #watchTimer: ReturnType<typeof setTimeout> | null = null;
  #watchError: string | null = null;
  #watchRetries = 0;
  #disposed = false;

  constructor(options: ExtensionApprovalAlarmStreamOptions = {}) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalAlarmStream', 'must be an object');
    }
    for (const key of Object.keys(options)) {
      if (!STREAM_OPTION_KEYS.has(key)) {
        throw new ConfigError(
          `extensionApprovalAlarmStream.${key}`,
          'is not a supported field',
        );
      }
    }
    const maxEventsValue = options.maxEvents;
    this.#maxEvents =
      maxEventsValue === undefined
        ? DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS
        : positiveBoundedInteger(
            maxEventsValue,
            'extensionApprovalAlarmStream.maxEvents',
            MIN_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS,
            MAX_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS,
          );
    const nowValue = options.now;
    if (nowValue !== undefined && typeof nowValue !== 'function') {
      throw new ConfigError('extensionApprovalAlarmStream.now', 'must be a function');
    }
    this.#now = (nowValue as (() => number) | undefined) ?? Date.now;
    const journalFile = options.journalFile;
    if (
      journalFile !== undefined &&
      (typeof journalFile !== 'string' || journalFile.length === 0)
    ) {
      throw new ConfigError(
        'extensionApprovalAlarmStream.journalFile',
        'must be a non-empty string',
      );
    }
    const retentionValue = options.retentionMs;
    this.#retentionMs =
      retentionValue === undefined
        ? null
        : positiveBoundedInteger(
            retentionValue,
            'extensionApprovalAlarmStream.retentionMs',
            MIN_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
            MAX_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
          );
    const origin = options.origin;
    if (
      origin !== undefined &&
      (typeof origin !== 'string' || !EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN.test(origin))
    ) {
      throw new ConfigError(
        'extensionApprovalAlarmStream.origin',
        'must match [A-Za-z0-9][A-Za-z0-9._:@-]{0,127}',
      );
    }
    this.#origin = origin ?? null;
    const allocator = options.sequenceAllocator;
    if (allocator === undefined) {
      this.#sequence = null;
    } else if (!isAlarmSequenceAllocator(allocator)) {
      throw new ConfigError(
        'extensionApprovalAlarmStream.sequenceAllocator',
        'must provide an allocate function',
      );
    } else if (origin === undefined) {
      throw new ConfigError(
        'extensionApprovalAlarmStream.origin',
        'is required when sequenceAllocator is set',
      );
    } else {
      this.#sequence = Object.freeze({ origin, allocator });
    }
    this.#journal =
      journalFile === undefined
        ? null
        : new ExtensionApprovalAlarmJournal({
            file: journalFile,
            maxEvents: this.#maxEvents,
            now: this.#now,
            ...(this.#retentionMs === null ? {} : { retentionMs: this.#retentionMs }),
          });
    if (this.#journal !== null) {
      const restored = this.#journal.load();
      for (const event of restored) this.#events.push(event);
      if (restored.length > 0) this.#seq = restored[restored.length - 1]!.seq;
      if (this.#journal.latestSeq > this.#seq) this.#seq = this.#journal.latestSeq;
    }
    const followInterval = options.followIntervalMs;
    if (followInterval !== undefined) {
      if (journalFile === undefined) {
        throw new ConfigError(
          'extensionApprovalAlarmStream.followIntervalMs',
          'requires journalFile',
        );
      }
      const interval = positiveBoundedInteger(
        followInterval,
        'extensionApprovalAlarmStream.followIntervalMs',
        MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
        MAX_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
      );
      this.#followTimer = setInterval(() => {
        this.syncFromJournal();
      }, interval);
      this.#followTimer.unref();
    }
    const followModeValue = options.followMode;
    if (
      followModeValue !== undefined &&
      followModeValue !== 'poll' &&
      followModeValue !== 'watch'
    ) {
      throw new ConfigError(
        'extensionApprovalAlarmStream.followMode',
        "must be 'poll' or 'watch'",
      );
    }
    const followMode: ExtensionApprovalAlarmFollowMode =
      followModeValue ?? DEFAULT_EXTENSION_APPROVAL_ALARM_FOLLOW_MODE;
    let watchJournalFile: string | null = null;
    if (followMode === 'watch') {
      if (journalFile === undefined) {
        throw new ConfigError('extensionApprovalAlarmStream.followMode', 'requires journalFile');
      }
      watchJournalFile = journalFile;
    }
    this.#followMode = followMode;
    const debounceValue = options.watchDebounceMs;
    if (debounceValue !== undefined && followMode !== 'watch') {
      throw new ConfigError(
        'extensionApprovalAlarmStream.watchDebounceMs',
        "requires followMode 'watch'",
      );
    }
    this.#watchDebounceMs =
      debounceValue === undefined
        ? DEFAULT_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS
        : positiveBoundedInteger(
            debounceValue,
            'extensionApprovalAlarmStream.watchDebounceMs',
            MIN_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
            MAX_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS,
          );
    const retryValue = options.watchRetryMs;
    if (retryValue !== undefined && followMode !== 'watch') {
      throw new ConfigError(
        'extensionApprovalAlarmStream.watchRetryMs',
        "requires followMode 'watch'",
      );
    }
    this.#watchRetryMs =
      retryValue === undefined
        ? DEFAULT_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS
        : positiveBoundedInteger(
            retryValue,
            'extensionApprovalAlarmStream.watchRetryMs',
            MIN_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
            MAX_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS,
          );
    this.#watchJournalFile = watchJournalFile;
    if (watchJournalFile !== null) this.#startWatch(watchJournalFile);
  }

  /** Journal file backing the stream, or `null` when the stream is memory only. */
  get journalFile(): string | null {
    return this.#journal === null ? null : this.#journal.file;
  }

  /** Configured way of following journal appends, `'poll'` or `'watch'`. */
  get followMode(): ExtensionApprovalAlarmFollowMode {
    return this.#followMode;
  }

  /** Whether an active `fs.watch` watcher is following the journal directory. */
  get watching(): boolean {
    return this.#watcher !== null;
  }

  /** Why the journal watcher could not start or stopped, or `null` when healthy. */
  get watchError(): string | null {
    return this.#watchError;
  }

  /** Consecutive watcher restart attempts since the watcher was last healthy. */
  get watchRetries(): number {
    return this.#watchRetries;
  }

  /**
   * Whether polling currently covers journal following while the watcher is
   * unavailable: a dedicated fallback timer or a configured poll interval.
   */
  get fallbackPolling(): boolean {
    if (this.#followMode !== 'watch' || this.#watcher !== null || this.#journal === null) {
      return false;
    }
    return this.#followTimer !== null || this.#fallbackTimer !== null;
  }

  /** Start watching the journal directory and create it when missing. */
  #startWatch(journalFile: string): void {
    if (this.#disposed) return;
    const directory = dirname(journalFile);
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const name = basename(journalFile);
      const watcher = watch(directory, { persistent: false }, (_event, changed) => {
        if (changed !== null && changed !== name) return;
        this.#scheduleWatch();
      });
      watcher.on('error', (failure) => {
        this.#handleWatchFailure(failure);
      });
      this.#watcher = watcher;
      this.#watchError = null;
      this.#watchRetries = 0;
      this.#stopFallbackPolling();
    } catch (failure) {
      this.#handleWatchFailure(failure);
    }
  }

  /** Record a watcher failure, keep polling cover and schedule another attempt. */
  #handleWatchFailure(failure: unknown): void {
    this.#watchError = failure instanceof Error ? failure.message : String(failure);
    this.#stopWatch();
    if (this.#disposed) return;
    this.#ensureFallbackPolling();
    this.#scheduleWatchRetry();
  }

  /** Poll the journal on the follow interval while no watcher is active. */
  #ensureFallbackPolling(): void {
    if (this.#journal === null || this.#followTimer !== null || this.#fallbackTimer !== null) {
      return;
    }
    this.#fallbackTimer = setInterval(() => {
      this.syncFromJournal();
    }, DEFAULT_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS);
    this.#fallbackTimer.unref();
  }

  /** Stop the dedicated fallback poll timer once the watcher is healthy again. */
  #stopFallbackPolling(): void {
    if (this.#fallbackTimer !== null) {
      clearInterval(this.#fallbackTimer);
      this.#fallbackTimer = null;
    }
  }

  /** Retry creating the watcher after `watchRetryMs` while the stream is alive. */
  #scheduleWatchRetry(): void {
    if (this.#disposed || this.#watchJournalFile === null || this.#watchRetryTimer !== null) return;
    this.#watchRetryTimer = setTimeout(() => {
      this.#watchRetryTimer = null;
      this.#watchRetries += 1;
      if (this.#watchJournalFile !== null) this.#startWatch(this.#watchJournalFile);
    }, this.#watchRetryMs);
    this.#watchRetryTimer.unref();
  }

  /** Coalesce a burst of journal change events into one deferred sync. */
  #scheduleWatch(): void {
    if (this.#watchTimer !== null) return;
    this.#watchTimer = setTimeout(() => {
      this.#watchTimer = null;
      this.syncFromJournal();
    }, this.#watchDebounceMs);
    this.#watchTimer.unref();
  }

  /** Close the journal watcher and cancel any pending debounced sync. */
  #stopWatch(): void {
    if (this.#watchTimer !== null) {
      clearTimeout(this.#watchTimer);
      this.#watchTimer = null;
    }
    if (this.#watcher !== null) {
      const watcher = this.#watcher;
      this.#watcher = null;
      watcher.close();
    }
  }

  /** Configured retention window in milliseconds, or `null` when age is not bounded. */
  get retentionMs(): number | null {
    return this.#retentionMs;
  }

  /** Writer origin stamped on published events, or `null` when untagged. */
  get origin(): string | null {
    return this.#origin;
  }

  /** Sequence number of the most recent event, or zero before the first one. */
  get latestSeq(): number {
    return this.#seq;
  }

  /** Sequence number of the oldest retained event, or `null` when the window is empty. */
  get oldestSeq(): number | null {
    this.#evictExpired();
    return this.#events.length === 0 ? null : this.#events[0]!.seq;
  }

  /** Number of events currently retained for replay. */
  get size(): number {
    this.#evictExpired();
    return this.#events.length;
  }

  /** Drop retained events older than the configured `retentionMs`, if any. */
  #evictExpired(): void {
    if (this.#retentionMs === null) return;
    const now = this.#now();
    while (
      this.#events.length > 0 &&
      now - this.#events[0]!.at > this.#retentionMs
    ) {
      this.#events.shift();
    }
  }

  /** Number of live subscribers currently attached. */
  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  /**
   * Assign the next sequence number, retain the event and notify subscribers.
   * The oldest retained event is evicted when the replay window is full.
   */
  publish(input: ExtensionApprovalAlarmEventInput): ExtensionApprovalAlarmEvent {
    const valid = validateExtensionApprovalAlarmEventInput(input);
    if (this.#journal !== null) this.syncFromJournal();
    this.#evictExpired();
    const seq =
      this.#sequence === null
        ? this.#seq + 1
        : this.#sequence.allocator.allocate(this.#sequence.origin);
    this.#seq = Math.max(this.#seq, seq);
    const origin = this.#origin ?? valid.origin;
    const event: ExtensionApprovalAlarmEvent = Object.freeze({
      seq,
      type: valid.type,
      at: valid.at ?? this.#now(),
      approvalId: valid.approvalId,
      kind: valid.kind,
      deadlineAt: valid.deadlineAt,
      ...(valid.attempts === undefined ? {} : { attempts: valid.attempts }),
      ...(valid.retryAt === undefined ? {} : { retryAt: valid.retryAt }),
      ...(valid.snoozedUntil === undefined ? {} : { snoozedUntil: valid.snoozedUntil }),
      ...(valid.actor === undefined ? {} : { actor: valid.actor }),
      ...(origin === undefined ? {} : { origin }),
    });
    this.#events.push(event);
    if (this.#events.length > this.#maxEvents) this.#events.shift();
    this.#journal?.append(event);
    this.#notify([event]);
    return event;
  }

  /**
   * Merge alarm events replicated from other sources into the retained window
   * by sequence number and notify local subscribers for each new event.
   *
   * Every input is validated; a same-sequence event with a different payload
   * refuses the whole merge with `E_VALIDATION_FAILED` before the window
   * changes, while an identical duplicate is idempotent. New events persist to
   * the journal when one is configured. Answers the frozen sorted list of
   * newly ingested events.
   */
  ingest(events: readonly ExtensionApprovalAlarmEvent[]): readonly ExtensionApprovalAlarmEvent[] {
    return this.#merge(events, true);
  }

  /**
   * Ingest events appended to the journal by another process and notify local
   * subscribers for each new event, in sequence order.
   *
   * Events already retained locally are skipped, as are older events below
   * the oldest retained one once the window is full, so a follower catches up
   * on out-of-order writers without re-announcing evicted history; the newest
   * `maxEvents` events stay retained. Answers the frozen list of newly
   * ingested events, or an empty list when the stream has no journal or
   * nothing changed.
   */
  syncFromJournal(): readonly ExtensionApprovalAlarmEvent[] {
    if (this.#journal === null) return Object.freeze([]);
    const journal = this.#journal;
    const present = new Set(this.#events.map((event) => event.seq));
    const oldest = this.#events.length === 0 ? null : this.#events[0]!.seq;
    const candidates = journal.read().filter((event) => {
      if (present.has(event.seq)) return false;
      if (oldest !== null && present.size >= this.#maxEvents && event.seq < oldest) return false;
      return true;
    });
    const ingested =
      candidates.length === 0
        ? Object.freeze([] as readonly ExtensionApprovalAlarmEvent[])
        : this.#merge(candidates, false);
    // Expired or compacted events can advance the highest sequence without
    // leaving anything to ingest; keep the local counter monotonic anyway.
    this.#seq = Math.max(this.#seq, journal.latestSeq);
    return ingested;
  }

  /**
   * Valid journal events the next maintenance prune would drop because they
   * aged out or left the newest window, oldest first; answers none without a
   * journal.
   */
  reclaimableEvents(): readonly ExtensionApprovalAlarmEvent[] {
    return this.#journal === null ? Object.freeze([]) : this.#journal.reclaimable();
  }

  /**
   * Rewrite the journal without expired, capacity-evicted, duplicate or
   * malformed entries, drop expired events from the in-memory window and
   * answer the frozen retained journal events; answers none without a journal.
   */
  pruneJournal(): readonly ExtensionApprovalAlarmEvent[] {
    if (this.#journal === null) return Object.freeze([]);
    const retained = this.#journal.prune();
    this.#evictExpired();
    return retained;
  }

  #merge(
    events: readonly ExtensionApprovalAlarmEvent[],
    persist: boolean,
  ): readonly ExtensionApprovalAlarmEvent[] {
    if (!Array.isArray(events)) {
      throw new NovaError('E_VALIDATION_FAILED', 'ingested alarm events must be an array');
    }
    const incoming: ExtensionApprovalAlarmEvent[] = [];
    for (const raw of events) {
      const parsed = parseExtensionApprovalAlarmEvent(raw);
      if (parsed === null) {
        throw new NovaError('E_VALIDATION_FAILED', 'ingested alarm event is not valid');
      }
      incoming.push(parsed);
    }
    incoming.sort((left, right) => left.seq - right.seq);
    this.#evictExpired();
    const bySeq = new Map<number, ExtensionApprovalAlarmEvent>();
    for (const existing of this.#events) bySeq.set(existing.seq, existing);
    const fresh: ExtensionApprovalAlarmEvent[] = [];
    let maxSeq = this.#seq;
    for (const event of incoming) {
      if (event.seq > maxSeq) maxSeq = event.seq;
      const existing = bySeq.get(event.seq);
      if (existing !== undefined) {
        if (JSON.stringify(existing) !== JSON.stringify(event)) {
          throw new NovaError(
            'E_VALIDATION_FAILED',
            `alarm event sequence ${event.seq} conflicts with a different retained event`,
            { seq: event.seq },
          );
        }
        continue;
      }
      bySeq.set(event.seq, event);
      fresh.push(event);
    }
    this.#seq = maxSeq;
    if (fresh.length === 0) return Object.freeze([]);
    const merged = [...bySeq.values()]
      .sort((left, right) => left.seq - right.seq)
      .slice(-this.#maxEvents);
    this.#events.length = 0;
    this.#events.push(...merged);
    if (persist && this.#journal !== null) {
      for (const event of fresh) this.#journal.append(event);
    }
    this.#evictExpired();
    const frozen = Object.freeze(fresh);
    this.#notify(frozen);
    return frozen;
  }

  /** Stop following the journal; the stream stays usable for manual syncs. */
  dispose(): void {
    this.#disposed = true;
    if (this.#followTimer !== null) {
      clearInterval(this.#followTimer);
      this.#followTimer = null;
    }
    if (this.#watchRetryTimer !== null) {
      clearTimeout(this.#watchRetryTimer);
      this.#watchRetryTimer = null;
    }
    this.#stopFallbackPolling();
    this.#stopWatch();
  }

  #notify(events: readonly ExtensionApprovalAlarmEvent[]): void {
    for (const subscriber of [...this.#subscribers]) {
      for (const event of events) {
        try {
          subscriber(event);
        } catch {
          // A broken subscriber must never disturb alarm delivery or other subscribers.
        }
      }
    }
  }

  /**
   * Retained events with a sequence strictly above `afterSeq`, oldest first.
   * The default of zero replays the whole retained window.
   */
  replay(afterSeq = 0): readonly ExtensionApprovalAlarmEvent[] {
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'afterSeq must be a non-negative integer');
    }
    this.#evictExpired();
    return Object.freeze(this.#events.filter((event) => event.seq > afterSeq));
  }

  /**
   * Attach a listener for future events and answer an idempotent detach
   * function. An optional `types` filter narrows delivery to the listed event
   * types without affecting other subscribers.
   */
  subscribe(
    listener: (event: ExtensionApprovalAlarmEvent) => void,
    options: ExtensionApprovalAlarmSubscriptionOptions = {},
  ): () => void {
    if (typeof listener !== 'function') {
      throw new ConfigError('extensionApprovalAlarmStream.listener', 'must be a function');
    }
    if (!isPlainObject(options)) {
      throw new ConfigError(
        'extensionApprovalAlarmStream.subscription',
        'must be an object',
      );
    }
    for (const key of Object.keys(options)) {
      if (key !== 'types') {
        throw new ConfigError(
          `extensionApprovalAlarmStream.subscription.${key}`,
          'is not a supported field',
        );
      }
    }
    const requested = options.types;
    let types: ReadonlySet<ExtensionApprovalAlarmEventType> | null = null;
    if (requested !== undefined) {
      if (!Array.isArray(requested) || requested.length === 0) {
        throw new ConfigError(
          'extensionApprovalAlarmStream.subscription.types',
          'must be a non-empty array of alarm event types',
        );
      }
      for (const type of requested) {
        if (
          typeof type !== 'string' ||
          !(EXTENSION_APPROVAL_ALARM_EVENT_TYPES as readonly string[]).includes(type)
        ) {
          throw new ConfigError(
            'extensionApprovalAlarmStream.subscription.types',
            `unsupported alarm event type ${JSON.stringify(type)}`,
          );
        }
      }
      types = new Set(requested);
    }
    const subscriber: (event: ExtensionApprovalAlarmEvent) => void =
      types === null
        ? listener
        : (event) => {
            if (types.has(event.type)) listener(event);
          };
    this.#subscribers.add(subscriber);
    return () => {
      this.#subscribers.delete(subscriber);
    };
  }
}

/** Parsed query and resume state of one alarm SSE request. */
export interface ExtensionApprovalAlarmStreamRequestOptions {
  /** Most data frames this connection emits before closing with `max_events`. */
  readonly maxEvents: number;
  /** Lifetime of this connection in milliseconds before closing with `timeout`. */
  readonly timeoutMs: number;
  /** Idle interval before a heartbeat comment is written, in milliseconds. */
  readonly heartbeatMs: number;
  /** Last sequence already seen by the client; events above it replay first. */
  readonly resumeFrom: number;
  /** Closed set of event types this connection accepts; omitted accepts all. */
  readonly types?: readonly ExtensionApprovalAlarmEventType[];
  /**
   * Called after each alarm frame is written; a throwing callback closes the
   * connection with `commit_failed` instead of leaving the client behind.
   */
  readonly onDeliver?: (event: ExtensionApprovalAlarmEvent) => void;
}

function parseStreamInteger(
  url: URL,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be an integer in [${min}, ${max}]`,
      { [name]: raw },
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be an integer in [${min}, ${max}]`,
      { [name]: raw },
    );
  }
  return value;
}

/**
 * Parse the alarm SSE query keys and `Last-Event-ID` header.
 *
 * An absent header starts live from the current sequence; a header naming a
 * retained or evicted non-negative sequence replays everything above it, and
 * any other value (non-numeric, negative, or ahead of the stream) refuses with
 * `E_RESUME_UNAVAILABLE` before response headers are written.
 */
export function parseExtensionApprovalAlarmStreamOptions(
  url: URL,
  lastEventId: string | undefined,
  stream: ExtensionApprovalAlarmStream,
): ExtensionApprovalAlarmStreamRequestOptions {
  const maxEvents = parseStreamInteger(
    url,
    'maxEvents',
    DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_MAX_EVENTS,
    1,
    MAX_EXTENSION_APPROVAL_ALARM_STREAM_MAX_EVENTS,
  );
  const timeoutMs = parseStreamInteger(
    url,
    'timeoutMs',
    DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_TIMEOUT_MS,
    MIN_EXTENSION_APPROVAL_ALARM_STREAM_TIMEOUT_MS,
    MAX_EXTENSION_APPROVAL_ALARM_STREAM_TIMEOUT_MS,
  );
  const heartbeatMs = parseStreamInteger(
    url,
    'heartbeatMs',
    DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_HEARTBEAT_MS,
    MIN_EXTENSION_APPROVAL_ALARM_STREAM_HEARTBEAT_MS,
    MAX_EXTENSION_APPROVAL_ALARM_STREAM_HEARTBEAT_MS,
  );
  let resumeFrom = stream.latestSeq;
  if (lastEventId !== undefined) {
    const latestSeq = stream.latestSeq;
    let parsed: number | null = null;
    if (/^\d+$/.test(lastEventId)) {
      const value = Number(lastEventId);
      if (Number.isSafeInteger(value) && value <= latestSeq) parsed = value;
    }
    if (parsed === null) {
      throw new NovaError(
        'E_RESUME_UNAVAILABLE',
        `resume marker ${JSON.stringify(lastEventId)} is not a replayable alarm stream sequence`,
        { lastEventId, latestSeq },
      );
    }
    resumeFrom = parsed;
  }
  return Object.freeze({ maxEvents, timeoutMs, heartbeatMs, resumeFrom });
}

/** Cursor and page size of one alarm replay read. */
export interface ExtensionApprovalAlarmReplayQuery {
  /** Last sequence already seen; only events strictly above it are returned. */
  readonly after: number;
  /** Largest number of events this page may return. */
  readonly limit: number;
}

/** One cursor page over the retained alarm stream window. */
export interface ExtensionApprovalAlarmReplayPage {
  /** Retained events above `after`, oldest first, at most `limit`. */
  readonly events: readonly ExtensionApprovalAlarmEvent[];
  /** Number of events in this page. */
  readonly count: number;
  /** Cursor the page was read from. */
  readonly after: number;
  /** Cursor to pass as the next `after`; unchanged when the page is empty. */
  readonly nextAfter: number;
  /** Oldest sequence still retained, or `null` when the window is empty. */
  readonly earliestSeq: number | null;
  /** Most recent sequence published so far, or zero before the first event. */
  readonly latestSeq: number;
  /** Whether retained events above `nextAfter` were left out by `limit`. */
  readonly more: boolean;
}

/**
 * Parse `after` (default 0) and `limit` (default 100) for one replay read.
 * Both are decimal non-negative integers within the advertised bounds; any
 * other value is refused with `E_VALIDATION_FAILED`.
 */
export function parseExtensionApprovalAlarmReplayQuery(
  url: URL,
): ExtensionApprovalAlarmReplayQuery {
  const after = parseStreamInteger(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parseStreamInteger(
    url,
    'limit',
    DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
    1,
    MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  );
  return Object.freeze({ after, limit });
}

/**
 * Read one cursor page of retained alarm events.
 *
 * An `after` cursor ahead of the stream simply answers an empty page, so a
 * client that lost its cursor sees `latestSeq < after` and resynchronizes;
 * events already evicted from the window are skipped rather than invented.
 */
export function replayExtensionApprovalAlarmPage(
  stream: ExtensionApprovalAlarmStream,
  query: ExtensionApprovalAlarmReplayQuery,
): ExtensionApprovalAlarmReplayPage {
  const retained = stream.replay(query.after);
  const events = Object.freeze(retained.slice(0, query.limit));
  const last = events.length === 0 ? query.after : events[events.length - 1]!.seq;
  return Object.freeze({
    events,
    count: events.length,
    after: query.after,
    nextAfter: last,
    earliestSeq: stream.oldestSeq,
    latestSeq: stream.latestSeq,
    more: retained.length > events.length,
  });
}

/** Serialisation format of one alarm journal export. */
export type ExtensionApprovalAlarmExportFormat = 'csv' | 'ndjson';

/** Time filter and serialisation format of one alarm journal export. */
export interface ExtensionApprovalAlarmExportQuery {
  /** Serialisation format; defaults to `csv`. */
  readonly format: ExtensionApprovalAlarmExportFormat;
  /** Oldest event timestamp included, inclusive; omitted includes every age. */
  readonly since?: number;
  /** Newest event timestamp included, inclusive; omitted includes every age. */
  readonly until?: number;
}

function parseAlarmExportBound(url: URL, name: 'since' | 'until'): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be a non-negative integer timestamp`,
      { [name]: raw },
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be a non-negative integer timestamp`,
      { [name]: raw },
    );
  }
  return value;
}

/**
 * Parse `format` (default `csv`) and optional inclusive `since`/`until` epoch
 * millisecond bounds for one journal export. Unknown keys are rejected by the
 * HTTP router before this parser runs; any other invalid value refuses with
 * `E_VALIDATION_FAILED`.
 */
export function parseExtensionApprovalAlarmExportQuery(
  url: URL,
): ExtensionApprovalAlarmExportQuery {
  const formatRaw = url.searchParams.get('format') ?? 'csv';
  if (formatRaw !== 'csv' && formatRaw !== 'ndjson') {
    throw new NovaError('E_VALIDATION_FAILED', 'format must be csv or ndjson', {
      format: formatRaw,
    });
  }
  const since = parseAlarmExportBound(url, 'since');
  const until = parseAlarmExportBound(url, 'until');
  if (since !== undefined && until !== undefined && since > until) {
    throw new NovaError('E_VALIDATION_FAILED', 'since must not be after until', {
      since,
      until,
    });
  }
  return Object.freeze({
    format: formatRaw,
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
  });
}

/** Render one RFC 4180 CSV cell, quoting commas, quotes and line breaks. */
function alarmExportCsvCell(value: string | number | undefined): string {
  if (value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * Render retained alarm events as RFC 4180 CSV with a stable header row and
 * the given order; absent optional fields leave their columns empty.
 */
export function renderExtensionApprovalAlarmExportCsv(
  events: readonly ExtensionApprovalAlarmEvent[],
): string {
  const lines = [
    'seq,at,type,approvalId,kind,deadlineAt,attempts,retryAt,snoozedUntil,actor',
  ];
  for (const event of events) {
    lines.push(
      [
        alarmExportCsvCell(event.seq),
        alarmExportCsvCell(event.at),
        alarmExportCsvCell(event.type),
        alarmExportCsvCell(event.approvalId),
        alarmExportCsvCell(event.kind),
        alarmExportCsvCell(event.deadlineAt),
        alarmExportCsvCell(event.attempts),
        alarmExportCsvCell(event.retryAt),
        alarmExportCsvCell(event.snoozedUntil),
        alarmExportCsvCell(event.actor),
      ].join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** Render retained alarm events as newline-delimited JSON, oldest first. */
export function renderExtensionApprovalAlarmExportNdjson(
  events: readonly ExtensionApprovalAlarmEvent[],
): string {
  return events.length === 0 ? '' : `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
}

/** Render one alarm journal export in the requested serialisation format. */
export function renderExtensionApprovalAlarmExport(
  events: readonly ExtensionApprovalAlarmEvent[],
  format: ExtensionApprovalAlarmExportFormat,
): string {
  return format === 'csv'
    ? renderExtensionApprovalAlarmExportCsv(events)
    : renderExtensionApprovalAlarmExportNdjson(events);
}

/**
 * Export the retained window of a stream whose event timestamp falls inside
 * the inclusive `since`/`until` bounds, rendered in the requested format.
 */
export function exportExtensionApprovalAlarmEvents(
  stream: ExtensionApprovalAlarmStream,
  query: ExtensionApprovalAlarmExportQuery,
): string {
  const events = stream.replay(0).filter(
    (event) =>
      (query.since === undefined || event.at >= query.since) &&
      (query.until === undefined || event.at <= query.until),
  );
  return renderExtensionApprovalAlarmExport(Object.freeze(events), query.format);
}

/** Minimal response shape the alarm SSE pipe writes to; `ServerResponse` satisfies it. */
export interface ExtensionApprovalAlarmStreamResponse {
  writeHead(statusCode: number, headers: Record<string, string>): unknown;
  write(chunk: string): unknown;
  end(): unknown;
  on(event: 'close' | 'drain', listener: () => void): unknown;
  flushHeaders?(): void;
}

/**
 * Write retained events and live alarm events to one SSE response.
 *
 * The subscriber attaches before the replay so no event published after the
 * request was parsed can fall between replay and live traffic. The connection
 * closes with `max_events` once it emitted the requested number of alarm
 * frames, with `timeout` at its deadline, or silently when the client leaves;
 * idle connections receive `: heartbeat` comments. The `closed` frame carries
 * no `id`, so a reconnecting client resumes from the last alarm it saw.
 *
 * A slow client is handled with bounded backpressure: once `write` reports a
 * full buffer, further alarm frames queue up to
 * `MAX_EXTENSION_APPROVAL_ALARM_STREAM_PENDING_FRAMES` and `onDeliver` runs
 * only as frames are handed to the response; a `drain` event flushes the queue
 * in order, heartbeats pause while blocked, and a client that stays blocked
 * past the buffer bound is closed with the `backpressure` reason without
 * acknowledging the dropped frames.
 */
export function pipeExtensionApprovalAlarmStream(
  stream: ExtensionApprovalAlarmStream,
  options: ExtensionApprovalAlarmStreamRequestOptions,
  res: ExtensionApprovalAlarmStreamResponse,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();
  let closed = false;
  let blocked = false;
  let emitted = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;
  const pending: Array<{
    readonly frame: string;
    readonly event: ExtensionApprovalAlarmEvent;
  }> = [];
  const clearTimers = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };
  const accepts = (event: ExtensionApprovalAlarmEvent): boolean =>
    options.types === undefined || options.types.includes(event.type);
  function notifyDelivered(event: ExtensionApprovalAlarmEvent): boolean {
    if (options.onDeliver === undefined) return true;
    try {
      options.onDeliver(event);
      return true;
    } catch {
      finish('commit_failed');
      return false;
    }
  }
  function flushPendingOnFinish(): void {
    while (pending.length > 0) {
      const next = pending.shift()!;
      const ok = res.write(next.frame);
      if (!notifyDelivered(next.event)) return;
      if (ok === false) blocked = true;
    }
  }
  function resumeAfterDrain(): void {
    if (closed) return;
    blocked = false;
    while (pending.length > 0 && !blocked && !closed) {
      const next = pending.shift()!;
      const ok = res.write(next.frame);
      if (!notifyDelivered(next.event)) return;
      if (ok === false) blocked = true;
    }
  }
  function finish(reason: string): void {
    if (closed) return;
    closed = true;
    clearTimers();
    if (unsubscribe !== null) {
      unsubscribe();
      unsubscribe = null;
    }
    if (reason !== 'backpressure') flushPendingOnFinish();
    pending.length = 0;
    res.write(`event: closed\ndata: ${JSON.stringify({ reason })}\n\n`);
    res.end();
  }
  function sendEvent(event: ExtensionApprovalAlarmEvent): void {
    if (closed) return;
    const frame = `id: ${event.seq}\nevent: alarm\ndata: ${JSON.stringify(event)}\n\n`;
    emitted += 1;
    if (blocked) {
      if (pending.length >= MAX_EXTENSION_APPROVAL_ALARM_STREAM_PENDING_FRAMES) {
        finish('backpressure');
        return;
      }
      pending.push({ frame, event });
    } else {
      const ok = res.write(frame);
      if (!notifyDelivered(event)) return;
      if (ok === false) blocked = true;
    }
    if (emitted >= options.maxEvents) finish('max_events');
  }
  const onEvent = (event: ExtensionApprovalAlarmEvent): void => {
    if (closed) return;
    sendEvent(event);
  };
  res.on('close', () => {
    closed = true;
    clearTimers();
    pending.length = 0;
    if (unsubscribe !== null) {
      unsubscribe();
      unsubscribe = null;
    }
  });
  res.on('drain', () => {
    resumeAfterDrain();
  });
  unsubscribe =
    options.types === undefined
      ? stream.subscribe(onEvent)
      : stream.subscribe(onEvent, { types: options.types });
  for (const event of stream.replay(options.resumeFrom)) {
    if (!accepts(event)) continue;
    if (closed) break;
    sendEvent(event);
    if (closed) break;
  }
  if (closed) return;
  timeoutTimer = setTimeout(() => {
    finish('timeout');
  }, options.timeoutMs);
  timeoutTimer.unref?.();
  heartbeatTimer = setInterval(() => {
    if (closed || blocked) return;
    if (res.write(': heartbeat\n\n') === false) blocked = true;
  }, options.heartbeatMs);
  heartbeatTimer.unref?.();
}
