/**
 * Durable per-tenant storage activity journal and Server-Sent Events transport.
 *
 * Storage operations (snapshots, retention, schedules, approvals, outbox
 * deliveries and uploads) append short, content-free activity records to this
 * journal. The journal keeps the most recent records per tenant under a
 * monotonic per-tenant sequence, optionally persists every record to a JSON
 * document under `dataDir` so a restart keeps sequences and replay windows
 * intact, and fans new records out to live subscribers. Records never carry
 * table data, keys or secrets; they describe what happened and to which
 * identifier so Workbench can show a live activity timeline.
 *
 * `GET /snapshots/events` streams filtered records over Server-Sent Events
 * with `Last-Event-ID` replay, heartbeats and bounded frame budgets.
 * `GET /snapshots/events/history` serves the same filtered records as a
 * paginated JSON page or as an NDJSON download for audit export.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';

/** Prefix of every storage activity event id. */
export const STORAGE_EVENT_ID_PREFIX = 'storage-';

/** Shape of a storage activity event id (`storage-<positive integer>`). */
export const STORAGE_EVENT_ID_PATTERN = /^storage-([1-9][0-9]*)$/;

/** Schema version written into every persisted activity journal document. */
export const STORAGE_EVENT_LOG_SCHEMA = 1;

/** File inside `dataDir` holding durable storage activity records. */
export const STORAGE_EVENTS_FILE = 'storage-events.json';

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
  'type',
  'heartbeatMs',
  'timeoutMs',
  'maxEvents',
]);

/** Query parameters accepted by the storage activity history endpoint. */
export const STORAGE_EVENT_HISTORY_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'type',
  'before',
  'format',
]);

/** Response formats served by the storage activity history endpoint. */
export const STORAGE_EVENT_HISTORY_FORMATS = Object.freeze(['json', 'ndjson'] as const);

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

/** Format of a storage activity history response. */
export type StorageEventHistoryFormat = (typeof STORAGE_EVENT_HISTORY_FORMATS)[number];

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
  /** Optional JSON document path that makes the journal durable across restarts. */
  readonly file?: string;
}

/** Options of one storage activity SSE connection. */
export interface StorageEventStreamRequest {
  /** Number of recent records replayed when no resume marker is supplied. */
  readonly limit: number;
  /** Types to deliver, or `null` to deliver every activity type. */
  readonly types: readonly StorageEventType[] | null;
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

/** Query and format of one storage activity history page. */
export interface StorageEventHistoryRequest {
  /** Maximum number of records in the returned page. */
  readonly limit: number;
  /** Types to include, or `null` for every activity type. */
  readonly types: readonly StorageEventType[] | null;
  /** Exclusive upper sequence bound, or `null` for the newest records. */
  readonly beforeSequence: number | null;
  /** Wire format of the response. */
  readonly format: StorageEventHistoryFormat;
}

/** One page of retained storage activity records, oldest first. */
export interface StorageEventHistoryPage {
  /** Matching records in ascending sequence order. */
  readonly events: readonly StorageEvent[];
  /** Latest per-tenant sequence, or `0` when the tenant has no activity. */
  readonly latestSequence: number;
  /** Oldest retained sequence, or `null` when the window is empty. */
  readonly oldestSequence: number | null;
  /** Event id to pass as `before` for the next older page, or `null`. */
  readonly nextBefore: string | null;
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

function corrupt(detail: string): NovaError {
  return new NovaError(
    'E_STORAGE_EVENT_LOG_CORRUPT',
    `storage activity journal is corrupt: ${detail}`,
  );
}

function isStorageEventType(value: unknown): value is StorageEventType {
  return (
    typeof value === 'string' &&
    (STORAGE_EVENT_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Parse the comma-separated `type` filter. An absent filter selects every
 * type; an empty filter, an empty segment or an unknown type is rejected.
 */
export function parseStorageEventTypeFilter(
  raw: string | null,
): readonly StorageEventType[] | null {
  if (raw === null) return null;
  if (raw.length === 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'query type must be a comma-separated list of storage activity types',
    );
  }
  const types: StorageEventType[] = [];
  for (const part of raw.split(',')) {
    if (!isStorageEventType(part)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `unknown storage event type ${JSON.stringify(part)}`,
      );
    }
    if (!types.includes(part)) types.push(part);
  }
  return Object.freeze(types);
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
 * keep-alive comments, `timeoutMs` is either `0` (stay open) or a bounded
 * lifetime and `type` narrows replay and live delivery to selected kinds. A
 * malformed resume marker is rejected before the stream opens; a valid marker
 * outside the retained window is rejected during replay.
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
  const types = parseStorageEventTypeFilter(url.searchParams.get('type'));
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
    types,
    heartbeatMs,
    timeoutMs,
    maxEvents,
    lastSequence,
    lastEventId: lastEventId ?? null,
  });
}

/**
 * Parse the query of one storage activity history request. `limit` caps the
 * page, `type` filters activity kinds, `before` is an exclusive `storage-<n>`
 * cursor pointing at older records and `format` selects JSON or NDJSON.
 */
export function parseStorageEventHistoryRequest(
  url: URL,
): StorageEventHistoryRequest {
  const limit = parseQueryInteger(
    url,
    'limit',
    DEFAULT_STORAGE_EVENT_REPLAY_LIMIT,
    1,
    MAX_STORAGE_EVENT_REPLAY_LIMIT,
  );
  const types = parseStorageEventTypeFilter(url.searchParams.get('type'));
  let beforeSequence: number | null = null;
  const rawBefore = url.searchParams.get('before');
  if (rawBefore !== null) {
    beforeSequence = parseStorageEventId(rawBefore);
    if (beforeSequence === null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `before ${JSON.stringify(rawBefore)} is not a storage activity event id`,
        { before: rawBefore },
      );
    }
  }
  const format = url.searchParams.get('format') ?? 'json';
  if (format !== 'json' && format !== 'ndjson') {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query format must be one of ${STORAGE_EVENT_HISTORY_FORMATS.join(', ')}`,
    );
  }
  return Object.freeze({ limit, types, beforeSequence, format });
}

function parseStoredEvent(raw: unknown, tenant: string): StorageEvent {
  if (!isPlainObject(raw)) throw corrupt('event must be an object');
  const { eventId, sequence, type, tenant: owner, at, subjectId, summary } = raw;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
    throw corrupt('event sequence must be a positive safe integer');
  }
  if (eventId !== formatStorageEventId(sequence)) {
    throw corrupt('event id does not match its sequence');
  }
  if (!isStorageEventType(type)) {
    throw corrupt(`event type ${JSON.stringify(type)} is unknown`);
  }
  if (owner !== tenant) throw corrupt('event tenant does not match its owner');
  if (typeof at !== 'string' || at.length === 0) {
    throw corrupt('event timestamp must be a non-empty string');
  }
  if (subjectId !== null && typeof subjectId !== 'string') {
    throw corrupt('event subject must be a string or null');
  }
  if (typeof summary !== 'string' || summary.length === 0) {
    throw corrupt('event summary must be a non-empty string');
  }
  return Object.freeze({ eventId, sequence, type, tenant, at, subjectId, summary });
}

function parseStoredDocument(
  raw: unknown,
  capacity: number,
): Map<string, TenantEventState> {
  if (!isPlainObject(raw)) throw corrupt('document must be an object');
  if (raw.schema !== STORAGE_EVENT_LOG_SCHEMA) {
    throw corrupt(`schema must be ${STORAGE_EVENT_LOG_SCHEMA}`);
  }
  if (!isPlainObject(raw.tenants)) throw corrupt('tenants must be an object');
  const tenants = new Map<string, TenantEventState>();
  for (const [tenant, value] of Object.entries(raw.tenants)) {
    if (tenant.length === 0) throw corrupt('tenant name must be non-empty');
    if (!isPlainObject(value)) throw corrupt(`tenant ${tenant} state must be an object`);
    const latest = value.latest;
    if (typeof latest !== 'number' || !Number.isSafeInteger(latest) || latest < 0) {
      throw corrupt(`tenant ${tenant} latest must be a non-negative safe integer`);
    }
    const events = value.events;
    if (!Array.isArray(events)) throw corrupt(`tenant ${tenant} events must be an array`);
    let previous = 0;
    const parsed: StorageEvent[] = [];
    for (const entry of events) {
      const event = parseStoredEvent(entry, tenant);
      if (event.sequence <= previous) {
        throw corrupt(`tenant ${tenant} events must be strictly ordered`);
      }
      previous = event.sequence;
      parsed.push(event);
    }
    const lastSequence = parsed.length === 0 ? 0 : parsed[parsed.length - 1]!.sequence;
    if (latest !== lastSequence) {
      throw corrupt(`tenant ${tenant} latest does not match its last event`);
    }
    tenants.set(tenant, {
      events: parsed.length > capacity ? parsed.slice(-capacity) : parsed,
      latest,
      listeners: new Set(),
    });
  }
  return tenants;
}

/**
 * Per-tenant bounded activity journal with optional persistence and live
 * fan-out.
 *
 * Every tenant keeps its own record window and its own monotonic sequence, so
 * an event id never discloses activity of another tenant and one busy tenant
 * cannot evict another tenant's history. Subscriber failures are isolated:
 * an event that was recorded is delivered to every remaining subscriber and
 * the owning storage operation still succeeds. When a `file` is configured,
 * every append is written atomically (a private temporary file renamed into
 * place) and a failed write rolls the in-memory append back before the error
 * is raised, so memory and disk never diverge.
 */
export class StorageEventLog {
  readonly #capacity: number;
  readonly #now: () => string;
  readonly #file: string | null;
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
    const file = options.file ?? null;
    if (file !== null && file.length === 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event journal file must be a non-empty path',
      );
    }
    this.#capacity = capacity;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#file = file;
    this.#load();
  }

  /** Per-tenant retention window this journal enforces. */
  get capacity(): number {
    return this.#capacity;
  }

  /** Persisted journal path, or `null` for an in-memory journal. */
  get file(): string | null {
    return this.#file;
  }

  #load(): void {
    if (this.#file === null) return;
    let raw: string;
    try {
      raw = readFileSync(this.#file, 'utf8');
    } catch (error) {
      if (isPlainObject(error) && error.code === 'ENOENT') return;
      throw new NovaError(
        'E_STORAGE_EVENT_LOG_FAILED',
        'storage activity journal could not be read',
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw corrupt('document is not valid JSON');
    }
    for (const [tenant, state] of parseStoredDocument(parsed, this.#capacity)) {
      this.#tenants.set(tenant, state);
    }
  }

  #persist(): void {
    if (this.#file === null) return;
    const temporary = `${this.#file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      const tenants: Record<string, { latest: number; events: readonly StorageEvent[] }> = {};
      for (const [tenant, state] of this.#tenants) {
        tenants[tenant] = { latest: state.latest, events: state.events };
      }
      writeFileSync(
        temporary,
        `${JSON.stringify({ schema: STORAGE_EVENT_LOG_SCHEMA, tenants })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      renameSync(temporary, this.#file);
    } catch {
      if (existsSync(temporary)) rmSync(temporary, { force: true, recursive: true });
      throw new NovaError(
        'E_STORAGE_EVENT_LOG_FAILED',
        'storage activity journal could not be persisted',
      );
    }
  }

  #state(tenant: string): TenantEventState {
    let state = this.#tenants.get(tenant);
    if (state === undefined) {
      state = { events: [], latest: 0, listeners: new Set() };
      this.#tenants.set(tenant, state);
    }
    return state;
  }

  /** Append one activity record, persist it and notify live subscribers. */
  record(input: StorageEventRecordInput): StorageEvent {
    if (typeof input.tenant !== 'string' || input.tenant.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'storage event tenant must be a non-empty string');
    }
    if (!isStorageEventType(input.type)) {
      throw new NovaError('E_VALIDATION_FAILED', `unknown storage event type ${String(input.type)}`);
    }
    if (typeof input.summary !== 'string' || input.summary.length === 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event summary must be a non-empty string',
      );
    }
    const state = this.#state(input.tenant);
    const previousLatest = state.latest;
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
    const evicted = state.events.length > this.#capacity ? state.events.shift() : undefined;
    try {
      this.#persist();
    } catch (error) {
      state.events.pop();
      if (evicted !== undefined) state.events.unshift(evicted);
      state.latest = previousLatest;
      throw error;
    }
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
  recent(
    tenant: string,
    limit: number,
    types: readonly StorageEventType[] | null = null,
  ): readonly StorageEvent[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STORAGE_EVENT_REPLAY_LIMIT) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `storage event replay limit must be an integer in [1, ${MAX_STORAGE_EVENT_REPLAY_LIMIT}]`,
      );
    }
    const state = this.#tenants.get(tenant);
    if (state === undefined) return Object.freeze([]);
    const source =
      types === null
        ? state.events
        : state.events.filter((event) => types.includes(event.type));
    return Object.freeze(source.slice(-limit));
  }

  /**
   * Retained records strictly after `afterSequence`, oldest first.
   *
   * Throws `E_RESUME_UNAVAILABLE` when the marker belongs to a future sequence
   * or when records between the marker and the retained window were already
   * evicted, because a partial replay would silently drop activity.
   */
  after(
    tenant: string,
    afterSequence: number,
    types: readonly StorageEventType[] | null = null,
  ): readonly StorageEvent[] {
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
    const retained = state.events.filter((event) => event.sequence > afterSequence);
    if (types === null) return Object.freeze(retained);
    return Object.freeze(retained.filter((event) => types.includes(event.type)));
  }

  /**
   * One page of retained records, oldest first, filtered by type and bounded
   * above by an exclusive `beforeSequence`. `nextBefore` is set when older
   * matching records remain so a client can paginate back in time.
   */
  history(
    tenant: string,
    request: StorageEventHistoryRequest,
  ): StorageEventHistoryPage {
    if (
      !Number.isInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > MAX_STORAGE_EVENT_REPLAY_LIMIT
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `storage event history limit must be an integer in [1, ${MAX_STORAGE_EVENT_REPLAY_LIMIT}]`,
      );
    }
    if (
      request.beforeSequence !== null &&
      (!Number.isSafeInteger(request.beforeSequence) || request.beforeSequence < 0)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event history before sequence must be a non-negative safe integer',
      );
    }
    const state = this.#tenants.get(tenant);
    const latestSequence = state?.latest ?? 0;
    const oldestSequence = state?.events[0]?.sequence ?? null;
    if (state === undefined) {
      return Object.freeze({
        events: Object.freeze([]),
        latestSequence,
        oldestSequence,
        nextBefore: null,
      });
    }
    const matching = state.events.filter(
      (event) =>
        (request.types === null || request.types.includes(event.type)) &&
        (request.beforeSequence === null || event.sequence < request.beforeSequence),
    );
    const page = matching.slice(-request.limit);
    const nextBefore = matching.length > page.length ? page[0]!.eventId : null;
    return Object.freeze({
      events: Object.freeze(page),
      latestSequence,
      oldestSequence,
      nextBefore,
    });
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
 * `Last-Event-ID`; a configured `type` filter applies to replay and live
 * delivery alike.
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
  const matches = (event: StorageEvent): boolean =>
    request.types === null || request.types.includes(event.type);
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
  unsubscribe = log.subscribe(tenant, (event) => {
    if (matches(event)) writeEvent(event);
  });
  for (const event of initial) {
    if (closed) break;
    if (event.sequence <= lastWritten) continue;
    if (!matches(event)) continue;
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
