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
 * Events are process-local and are not persisted; the durable outbox keeps
 * delivery state, while the stream only carries live traffic and a bounded
 * recent replay tail.
 */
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
}

const STREAM_OPTION_KEYS: ReadonlySet<string> = new Set(['maxEvents', 'now']);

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
 * In-process alarm event stream with a bounded replay window and subscribers.
 *
 * `publish` assigns the next sequence number, appends to the replay window
 * (evicting the oldest event at capacity) and notifies every current
 * subscriber; a throwing subscriber is isolated so the remaining subscribers
 * and the caller still observe the event.
 */
export class ExtensionApprovalAlarmStream {
  readonly #maxEvents: number;
  readonly #now: () => number;
  readonly #events: ExtensionApprovalAlarmEvent[] = [];
  readonly #subscribers = new Set<(event: ExtensionApprovalAlarmEvent) => void>();
  #seq = 0;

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
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber(event);
      } catch {
        // A broken subscriber must never disturb alarm delivery or other subscribers.
      }
    }
    return event;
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

  /** Attach a listener for future events and answer an idempotent detach function. */
  subscribe(listener: (event: ExtensionApprovalAlarmEvent) => void): () => void {
    if (typeof listener !== 'function') {
      throw new ConfigError('extensionApprovalAlarmStream.listener', 'must be a function');
    }
    this.#subscribers.add(listener);
    return () => {
      this.#subscribers.delete(listener);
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
