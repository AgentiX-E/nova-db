/**
 * Bounded per-tenant storage activity log and Server-Sent Events transport.
 *
 * Storage operations (snapshots, retention, schedules, approvals, outbox
 * deliveries and uploads) append short, content-free activity records to this
 * log. The log keeps the most recent records per tenant under a monotonic
 * per-tenant sequence, fans new records out to live subscribers, and serves
 * `GET /snapshots/events` with replay by `Last-Event-ID`. Records never carry
 * table data, keys or secrets; they describe what happened and to which
 * identifier so Workbench can show a live activity timeline.
 */
import { NovaError } from '../errors.ts';

/** Prefix of every storage activity event id. */
export const STORAGE_EVENT_ID_PREFIX = 'storage-';

/** Shape of a storage activity event id (`storage-<positive integer>`). */
export const STORAGE_EVENT_ID_PATTERN = /^storage-([1-9][0-9]*)$/;

/** Default number of recent records retained per tenant. */
export const DEFAULT_STORAGE_EVENT_CAPACITY = 256;

/** Largest configurable per-tenant retention window. */
export const MAX_STORAGE_EVENT_CAPACITY = 4096;

/** Default number of records replayed to a client that reconnects without a marker. */
export const DEFAULT_STORAGE_EVENT_REPLAY_LIMIT = 50;

/** Largest number of records replayed to a client without a resume marker. */
export const MAX_STORAGE_EVENT_REPLAY_LIMIT = 200;

/** Default heartbeat interval of the event stream in milliseconds. */
export const DEFAULT_STORAGE_EVENT_HEARTBEAT_MS = 15_000;

/** Shortest heartbeat interval of the event stream in milliseconds. */
export const MIN_STORAGE_EVENT_HEARTBEAT_MS = 100;

/** Longest heartbeat interval of the event stream in milliseconds. */
export const MAX_STORAGE_EVENT_HEARTBEAT_MS = 60_000;

/** Default number of live frames a single stream may emit before it closes. */
export const DEFAULT_STORAGE_EVENT_MAX_EVENTS = 500;

/** Largest frame budget a single event stream may request. */
export const MAX_STORAGE_EVENT_MAX_EVENTS = 1000;

/** Shortest bounded lifetime an event stream may request, in milliseconds. */
export const MIN_STORAGE_EVENT_TIMEOUT_MS = 1000;

/** Longest bounded lifetime an event stream may request, in milliseconds. */
export const MAX_STORAGE_EVENT_TIMEOUT_MS = 600_000;

/** Query parameters accepted by the storage activity stream endpoint. */
export const STORAGE_EVENT_STREAM_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'heartbeatMs',
  'timeoutMs',
  'maxEvents',
]);

/** Closed set of storage activity kinds recorded by the node. */
export const STORAGE_EVENT_TYPES = Object.freeze([
  'snapshot.created',
  'snapshot.verified',
  'snapshot.locked',
  'snapshot.restored',
  'snapshot.deleted',
  'snapshot.recycled',
  'retention.applied',
  'schedule.created',
  'schedule.deleted',
  'schedule.ticked',
  'schedule.ran',
  'approval.requested',
  'approval.voted',
  'approval.approved',
  'approval.rejected',
  'approval.failed',
  'approval.swept',
  'outbox.flushed',
  'outbox.replayed',
  'upload.created',
  'upload.completed',
  'upload.aborted',
  'upload.recycled',
] as const);

/** Kind of one storage activity event. */
export type StorageEventType = (typeof STORAGE_EVENT_TYPES)[number];

/** One immutable storage activity event retained for a tenant. */
export interface StorageEvent {
  /** Resume token of the form `storage-<sequence>`. */
  readonly eventId: string;
  /** Per-tenant monotonic sequence starting at 1. */
  readonly sequence: number;
  /** Kind of activity. */
  readonly type: StorageEventType;
  /** Tenant that owns the affected storage resource. */
  readonly tenant: string;
  /** ISO-8601 timestamp when the activity was recorded. */
  readonly at: string;
  /** Identifier of the affected resource when the activity has one. */
  readonly subjectId: string | null;
  /** Short human-readable, content-free description of the activity. */
  readonly summary: string;
}

/** Input accepted when appending an activity event. */
export interface StorageEventRecordInput {
  /** Kind of activity. */
  readonly type: StorageEventType;
  /** Tenant that owns the affected storage resource. */
  readonly tenant: string;
  /** Identifier of the affected resource, when applicable. */
  readonly subjectId?: string;
  /** Short human-readable, content-free description of the activity. */
  readonly summary: string;
}

/** Options accepted by `StorageEventLog`. */
export interface StorageEventLogOptions {
  /** Per-tenant retention window; defaults to `DEFAULT_STORAGE_EVENT_CAPACITY`. */
  readonly capacity?: number;
  /** Clock returning an ISO-8601 timestamp, injectable for tests. */
  readonly now?: () => string;
}

/** Options of one storage activity SSE connection. */
export interface StorageEventStreamRequest {
  /** Number of recent records replayed when no resume marker is supplied. */
  readonly limit: number;
  /** Heartbeat interval in milliseconds. */
  readonly heartbeatMs: number;
  /** Bounded lifetime in milliseconds; `0` keeps the stream open until closed. */
  readonly timeoutMs: number;
  /** Maximum number of event frames sent before the stream closes itself. */
  readonly maxEvents: number;
  /** Resume sequence parsed from `Last-Event-ID`, or `null` for a fresh stream. */
  readonly lastSequence: number | null;
  /** Raw `Last-Event-ID` value that produced `lastSequence`, or `null`. */
  readonly lastEventId: string | null;
}

/** Minimal response surface used by the storage activity stream. */
export interface StorageEventStreamResponse {
  writeHead(status: number, headers: Readonly<Record<string, string>>): unknown;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', listener: () => void): unknown;
  flushHeaders?(): void;
}

interface TenantEventState {
  readonly events: StorageEvent[];
  latest: number;
  readonly listeners: Set<(event: StorageEvent) => void>;
}

/** Format the resume token of one per-tenant sequence. */
export function formatStorageEventId(sequence: number): string {
  return `${STORAGE_EVENT_ID_PREFIX}${sequence}`;
}

/** Parse a resume token into its sequence, or `null` when malformed. */
export function parseStorageEventId(value: string): number | null {
  const match = STORAGE_EVENT_ID_PATTERN.exec(value);
  if (match === null) return null;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) ? sequence : null;
}

function badQueryInteger(name: string, min: number, max: number): NovaError {
  return new NovaError(
    'E_VALIDATION_FAILED',
    `query ${name} must be an integer in [${min}, ${max}]`,
  );
}

function parseQueryInteger(
  url: URL,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^[0-9]+$/.test(raw)) throw badQueryInteger(name, min, max);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw badQueryInteger(name, min, max);
  }
  return value;
}

/**
 * Parse the query and `Last-Event-ID` of one storage activity stream request.
 * Bounds mirror the advertised policy: `limit` replays recent history,
 * `maxEvents` bounds a connection's frame budget, `heartbeatMs` paces
 * keep-alive comments and `timeoutMs` is either `0` (stay open) or a bounded
 * lifetime. A malformed resume marker is rejected before the stream opens;
 * a valid marker outside the retained window is rejected during replay.
 */
export function parseStorageEventStreamRequest(
  url: URL,
  lastEventId: string | undefined,
): StorageEventStreamRequest {
  const limit = parseQueryInteger(
    url,
    'limit',
    DEFAULT_STORAGE_EVENT_REPLAY_LIMIT,
    1,
    MAX_STORAGE_EVENT_REPLAY_LIMIT,
  );
  const heartbeatMs = parseQueryInteger(
    url,
    'heartbeatMs',
    DEFAULT_STORAGE_EVENT_HEARTBEAT_MS,
    MIN_STORAGE_EVENT_HEARTBEAT_MS,
    MAX_STORAGE_EVENT_HEARTBEAT_MS,
  );
  const timeoutMs = parseQueryInteger(
    url,
    'timeoutMs',
    0,
    0,
    MAX_STORAGE_EVENT_TIMEOUT_MS,
  );
  if (timeoutMs !== 0 && timeoutMs < MIN_STORAGE_EVENT_TIMEOUT_MS) {
    throw badQueryInteger('timeoutMs', MIN_STORAGE_EVENT_TIMEOUT_MS, MAX_STORAGE_EVENT_TIMEOUT_MS);
  }
  const maxEvents = parseQueryInteger(
    url,
    'maxEvents',
    DEFAULT_STORAGE_EVENT_MAX_EVENTS,
    1,
    MAX_STORAGE_EVENT_MAX_EVENTS,
  );
  let lastSequence: number | null = null;
  if (lastEventId !== undefined) {
    lastSequence = parseStorageEventId(lastEventId);
    if (lastSequence === null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `Last-Event-ID ${JSON.stringify(lastEventId)} is not a storage activity event id`,
        { lastEventId },
      );
    }
  }
  return Object.freeze({
    limit,
    heartbeatMs,
    timeoutMs,
    maxEvents,
    lastSequence,
    lastEventId: lastEventId ?? null,
  });
}

/**
 * Per-tenant bounded activity log with live fan-out.
 *
 * Every tenant keeps its own record window and its own monotonic sequence, so
 * an event id never discloses activity of another tenant and one busy tenant
 * cannot evict another tenant's history. Subscriber failures are isolated:
 * an event that was recorded is delivered to every remaining subscriber and
 * the owning storage operation still succeeds.
 */
export class StorageEventLog {
  readonly #capacity: number;
  readonly #now: () => string;
  readonly #tenants = new Map<string, TenantEventState>();

  constructor(options: StorageEventLogOptions = {}) {
    const capacity = options.capacity ?? DEFAULT_STORAGE_EVENT_CAPACITY;
    if (
      typeof capacity !== 'number' ||
      !Number.isInteger(capacity) ||
      capacity < 1 ||
      capacity > MAX_STORAGE_EVENT_CAPACITY
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `storage event capacity must be an integer between 1 and ${MAX_STORAGE_EVENT_CAPACITY}`,
      );
    }
    this.#capacity = capacity;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  /** Per-tenant retention window this log enforces. */
  get capacity(): number {
    return this.#capacity;
  }

  #state(tenant: string): TenantEventState {
    let state = this.#tenants.get(tenant);
    if (state === undefined) {
      state = { events: [], latest: 0, listeners: new Set() };
      this.#tenants.set(tenant, state);
    }
    return state;
  }

  /** Append one activity record and notify live subscribers. */
  record(input: StorageEventRecordInput): StorageEvent {
    if (typeof input.tenant !== 'string' || input.tenant.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'storage event tenant must be a non-empty string');
    }
    if (!(STORAGE_EVENT_TYPES as readonly string[]).includes(input.type)) {
      throw new NovaError('E_VALIDATION_FAILED', `unknown storage event type ${String(input.type)}`);
    }
    if (typeof input.summary !== 'string' || input.summary.length === 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event summary must be a non-empty string',
      );
    }
    const state = this.#state(input.tenant);
    state.latest += 1;
    const event: StorageEvent = Object.freeze({
      eventId: formatStorageEventId(state.latest),
      sequence: state.latest,
      type: input.type,
      tenant: input.tenant,
      at: this.#now(),
      subjectId: input.subjectId ?? null,
      summary: input.summary,
    });
    state.events.push(event);
    if (state.events.length > this.#capacity) state.events.shift();
    for (const listener of [...state.listeners]) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must never fail the storage operation it observes.
      }
    }
    return event;
  }

  /** Most recent records of a tenant, oldest first, capped at `limit`. */
  recent(tenant: string, limit: number): readonly StorageEvent[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STORAGE_EVENT_REPLAY_LIMIT) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `storage event replay limit must be an integer in [1, ${MAX_STORAGE_EVENT_REPLAY_LIMIT}]`,
      );
    }
    const state = this.#tenants.get(tenant);
    if (state === undefined) return Object.freeze([]);
    return Object.freeze(state.events.slice(-limit));
  }

  /**
   * Retained records strictly after `afterSequence`, oldest first.
   *
   * Throws `E_RESUME_UNAVAILABLE` when the marker belongs to a future sequence
   * or when records between the marker and the retained window were already
   * evicted, because a partial replay would silently drop activity.
   */
  after(tenant: string, afterSequence: number): readonly StorageEvent[] {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event resume sequence must be a non-negative safe integer',
      );
    }
    const state = this.#tenants.get(tenant);
    const latest = state?.latest ?? 0;
    const oldest = state?.events[0]?.sequence ?? null;
    if (afterSequence > latest) {
      throw new NovaError(
        'E_RESUME_UNAVAILABLE',
        `resume marker ${formatStorageEventId(afterSequence)} is ahead of the storage activity log`,
        {
          lastEventId: formatStorageEventId(afterSequence),
          latestSequence: latest,
          oldestSequence: oldest,
        },
      );
    }
    if (state === undefined || latest === 0) return Object.freeze([]);
    const oldestSequence = state.events[0]!.sequence;
    if (afterSequence < oldestSequence - 1) {
      throw new NovaError(
        'E_RESUME_UNAVAILABLE',
        `resume marker ${formatStorageEventId(afterSequence)} left the retained storage activity window`,
        {
          lastEventId: formatStorageEventId(afterSequence),
          latestSequence: latest,
          oldestSequence,
        },
      );
    }
    return Object.freeze(state.events.filter((event) => event.sequence > afterSequence));
  }

  /** Subscribe to live records of one tenant; returns the unsubscribe callback. */
  subscribe(tenant: string, listener: (event: StorageEvent) => void): () => void {
    if (typeof tenant !== 'string' || tenant.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'storage event tenant must be a non-empty string');
    }
    const state = this.#state(tenant);
    state.listeners.add(listener);
    return () => {
      state.listeners.delete(listener);
    };
  }
}

/**
 * Pipe one storage activity SSE connection: replay the initial records, keep
 * the connection open for live records until the frame budget, optional
 * lifetime or client disconnect ends it, and emit keep-alive comments between
 * events. Frames carry `id: storage-<n>` so clients resume with
 * `Last-Event-ID`.
 */
export function pipeStorageEventStream(
  log: StorageEventLog,
  tenant: string,
  request: StorageEventStreamRequest,
  initial: readonly StorageEvent[],
  res: StorageEventStreamResponse,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-nova-storage-stream': 'sse',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();
  let closed = false;
  let emitted = 0;
  let lastWritten = request.lastSequence ?? 0;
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
  const release = (): void => {
    if (unsubscribe !== null) {
      unsubscribe();
      unsubscribe = null;
    }
  };
  const finish = (reason: string): void => {
    closed = true;
    clearTimers();
    release();
    res.write(`event: closed\ndata: ${JSON.stringify({ reason })}\n\n`);
    res.end();
  };
  const writeEvent = (event: StorageEvent): void => {
    lastWritten = event.sequence;
    res.write(`id: ${event.eventId}\nevent: storage\ndata: ${JSON.stringify(event)}\n\n`);
    emitted += 1;
    if (emitted >= request.maxEvents) finish('max_events');
  };
  res.on('close', () => {
    closed = true;
    clearTimers();
    release();
  });
  unsubscribe = log.subscribe(tenant, writeEvent);
  for (const event of initial) {
    if (closed) break;
    if (event.sequence <= lastWritten) continue;
    writeEvent(event);
  }
  if (closed) return;
  if (request.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => finish('timeout'), request.timeoutMs);
    timeoutTimer.unref?.();
  }
  heartbeatTimer = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, request.heartbeatMs);
  heartbeatTimer.unref?.();
}
