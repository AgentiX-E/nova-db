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
 * best effort: losing durability never blocks alarm delivery.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError, NovaError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';
import type { ExtensionApprovalAlarmKind } from './extension-approvals.ts';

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
   * Poll interval, in milliseconds, for following events that other processes
   * appended to the journal; omitted disables background following. Requires
   * `journalFile`.
   */
  readonly followIntervalMs?: number;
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
}

const STREAM_OPTION_KEYS: ReadonlySet<string> = new Set([
  'maxEvents',
  'now',
  'journalFile',
  'followIntervalMs',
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
  });
}

/**
 * Bounded JSON Lines journal for alarm stream events.
 *
 * `load` reads the journal tolerantly: a missing, unreadable or directory path
 * answers no events, a malformed or truncated line is skipped, duplicate
 * sequences keep the last line and only the newest `maxEvents` valid events
 * survive. `append` adds one line and, once the file holds twice `maxEvents`
 * lines, compacts it to the newest `maxEvents` lines through a sibling
 * temporary file and rename. Every failure path is swallowed so durability
 * never blocks alarm delivery.
 */
export class ExtensionApprovalAlarmJournal {
  readonly #file: string;
  readonly #maxEvents: number;
  #lines = 0;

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
    this.#file = file;
  }

  /** Absolute or relative path of the journal file. */
  get file(): string {
    return this.#file;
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
    const events = [...bySeq.values()]
      .sort((left, right) => left.seq - right.seq)
      .slice(-this.#maxEvents);
    return { events: Object.freeze(events), lines: lines.length };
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
      if (this.#lines >= this.#maxEvents * 2) this.#compact();
    } catch {
      // Losing journal durability never blocks alarm delivery.
    }
  }

  #compact(): void {
    try {
      const text = readFileSync(this.#file, 'utf8');
      const kept = text
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .slice(-this.#maxEvents);
      const temp = `${this.#file}.tmp-${process.pid}`;
      writeFileSync(temp, `${kept.join('\n')}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temp, this.#file);
      this.#lines = kept.length;
    } catch {
      // A failed compaction leaves the append-only journal in place.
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
  readonly #events: ExtensionApprovalAlarmEvent[] = [];
  readonly #subscribers = new Set<(event: ExtensionApprovalAlarmEvent) => void>();
  #seq = 0;
  #followTimer: ReturnType<typeof setInterval> | null = null;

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
    this.#journal =
      journalFile === undefined
        ? null
        : new ExtensionApprovalAlarmJournal({ file: journalFile, maxEvents: this.#maxEvents });
    if (this.#journal !== null) {
      const restored = this.#journal.load();
      for (const event of restored) this.#events.push(event);
      if (restored.length > 0) this.#seq = restored[restored.length - 1]!.seq;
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
  }

  /** Journal file backing the stream, or `null` when the stream is memory only. */
  get journalFile(): string | null {
    return this.#journal === null ? null : this.#journal.file;
  }

  /** Sequence number of the most recent event, or zero before the first one. */
  get latestSeq(): number {
    return this.#seq;
  }

  /** Sequence number of the oldest retained event, or `null` when the window is empty. */
  get oldestSeq(): number | null {
    return this.#events.length === 0 ? null : this.#events[0]!.seq;
  }

  /** Number of events currently retained for replay. */
  get size(): number {
    return this.#events.length;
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
    this.#seq += 1;
    const event: ExtensionApprovalAlarmEvent = Object.freeze({
      seq: this.#seq,
      type: valid.type,
      at: valid.at ?? this.#now(),
      approvalId: valid.approvalId,
      kind: valid.kind,
      deadlineAt: valid.deadlineAt,
      ...(valid.attempts === undefined ? {} : { attempts: valid.attempts }),
      ...(valid.retryAt === undefined ? {} : { retryAt: valid.retryAt }),
      ...(valid.snoozedUntil === undefined ? {} : { snoozedUntil: valid.snoozedUntil }),
      ...(valid.actor === undefined ? {} : { actor: valid.actor }),
    });
    this.#events.push(event);
    if (this.#events.length > this.#maxEvents) this.#events.shift();
    this.#journal?.append(event);
    this.#notify([event]);
    return event;
  }

  /**
   * Ingest events appended to the journal by another process and notify local
   * subscribers for each new event, in sequence order.
   *
   * Only events strictly above the highest sequence already known are
   * ingested, so a follower never duplicates events it published itself or
   * already synced; the newest `maxEvents` events stay retained. Answers the
   * frozen list of newly ingested events, or an empty list when the stream has
   * no journal or nothing changed.
   */
  syncFromJournal(): readonly ExtensionApprovalAlarmEvent[] {
    if (this.#journal === null) return Object.freeze([]);
    const fresh = this.#journal.read().filter((event) => event.seq > this.#seq);
    if (fresh.length === 0) return Object.freeze([]);
    const ingested: ExtensionApprovalAlarmEvent[] = [];
    for (const event of fresh) {
      this.#seq = event.seq;
      this.#events.push(event);
      if (this.#events.length > this.#maxEvents) this.#events.shift();
      ingested.push(event);
    }
    const frozen = Object.freeze(ingested);
    this.#notify(frozen);
    return frozen;
  }

  /** Stop following the journal; the stream stays usable for manual syncs. */
  dispose(): void {
    if (this.#followTimer !== null) {
      clearInterval(this.#followTimer);
      this.#followTimer = null;
    }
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

/** Minimal response shape the alarm SSE pipe writes to; `ServerResponse` satisfies it. */
export interface ExtensionApprovalAlarmStreamResponse {
  writeHead(statusCode: number, headers: Record<string, string>): unknown;
  write(chunk: string): unknown;
  end(): unknown;
  on(event: 'close', listener: () => void): unknown;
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
  let emitted = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;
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
  const writeEvent = (event: ExtensionApprovalAlarmEvent): void => {
    emitted += 1;
    res.write(`id: ${event.seq}\nevent: alarm\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const finish = (reason: string): void => {
    if (closed) return;
    closed = true;
    clearTimers();
    if (unsubscribe !== null) {
      unsubscribe();
      unsubscribe = null;
    }
    res.write(`event: closed\ndata: ${JSON.stringify({ reason })}\n\n`);
    res.end();
  };
  const onEvent = (event: ExtensionApprovalAlarmEvent): void => {
    if (closed) return;
    writeEvent(event);
    if (emitted >= options.maxEvents) finish('max_events');
  };
  res.on('close', () => {
    closed = true;
    clearTimers();
    if (unsubscribe !== null) {
      unsubscribe();
      unsubscribe = null;
    }
  });
  unsubscribe = stream.subscribe(onEvent);
  for (const event of stream.replay(options.resumeFrom)) {
    if (closed) break;
    writeEvent(event);
    if (emitted >= options.maxEvents) {
      finish('max_events');
      break;
    }
  }
  if (closed) return;
  timeoutTimer = setTimeout(() => {
    finish('timeout');
  }, options.timeoutMs);
  timeoutTimer.unref?.();
  heartbeatTimer = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, options.heartbeatMs);
  heartbeatTimer.unref?.();
}
