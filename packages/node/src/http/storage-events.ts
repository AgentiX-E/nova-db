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
 * paginated JSON page (backward `before` or forward `after` cursors) or as an
 * NDJSON download, and `GET /snapshots/events/export` streams every retained
 * matching record as a single NDJSON attachment. Optional `maxAgeMs`
 * retention prunes records once they leave the age window, an optional
 * global `maxBytes` budget evicts the oldest records across every tenant,
 * and an optional `pruneIntervalMs` background sweep applies the age bound
 * between appends. `metrics()` exposes stream lifetime counters.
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

/** Shortest configurable age bound for retained storage activity, in milliseconds. */
export const MIN_STORAGE_EVENT_MAX_AGE_MS = 1_000;

/** Longest configurable age bound for retained storage activity, in milliseconds. */
export const MAX_STORAGE_EVENT_MAX_AGE_MS = 31_536_000_000;

/** Default global byte budget for retained storage activity; `0` disables byte pruning. */
export const DEFAULT_STORAGE_EVENT_MAX_BYTES = 0;

/** Smallest configurable global byte budget for retained storage activity. */
export const MIN_STORAGE_EVENT_MAX_BYTES = 256;

/** Largest configurable global byte budget for retained storage activity. */
export const MAX_STORAGE_EVENT_MAX_BYTES = 1_073_741_824;

/** Default background retention sweep interval in milliseconds; `0` disables the timer. */
export const DEFAULT_STORAGE_EVENT_PRUNE_INTERVAL_MS = 0;

/** Shortest configurable background retention sweep interval in milliseconds. */
export const MIN_STORAGE_EVENT_PRUNE_INTERVAL_MS = 1_000;

/** Longest configurable background retention sweep interval in milliseconds. */
export const MAX_STORAGE_EVENT_PRUNE_INTERVAL_MS = 3_600_000;

/** Default maximum number of frames queued for a slow stream consumer. */
export const DEFAULT_STORAGE_EVENT_STREAM_QUEUE_LIMIT = 64;

/** Largest configurable slow-consumer frame queue per stream. */
export const MAX_STORAGE_EVENT_STREAM_QUEUE_LIMIT = 256;

/** Default byte bound of the slow-consumer frame queue; `0` keeps only the frame limit. */
export const DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES = 0;

/** Smallest enabled byte bound of the slow-consumer frame queue. */
export const MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES = 256;

/** Largest configurable byte bound of the slow-consumer frame queue. */
export const MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES = 4_194_304;

/** Longest accepted `subject` activity filter. */
export const MAX_STORAGE_EVENT_SUBJECT_LENGTH = 256;

/** Query parameters accepted by the storage activity stream endpoint. */
export const STORAGE_EVENT_STREAM_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'type',
  'subject',
  'subjectPattern',
  'subjectTopic',
  'from',
  'to',
  'heartbeatMs',
  'timeoutMs',
  'maxEvents',
  'queueLimit',
  'queueMaxBytes',
]);

/** Query parameters accepted by the storage activity history endpoint. */
export const STORAGE_EVENT_HISTORY_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'type',
  'subject',
  'subjectPattern',
  'subjectTopic',
  'before',
  'after',
  'from',
  'to',
  'format',
]);

/** Query parameters accepted by the streaming storage activity export endpoint. */
export const STORAGE_EVENT_EXPORT_QUERY_KEYS: ReadonlySet<string> = new Set([
  'type',
  'subject',
  'subjectPattern',
  'subjectTopic',
  'from',
  'to',
  'after',
  'before',
]);

/** Query parameters accepted by the storage activity metrics endpoint. */
export const STORAGE_EVENT_METRICS_QUERY_KEYS: ReadonlySet<string> = new Set(['format']);

/** Response formats served by the storage activity metrics endpoint. */
export const STORAGE_EVENT_METRICS_FORMATS = Object.freeze(['json', 'prometheus'] as const);

/** Number of NDJSON records written per streaming export chunk. */
export const STORAGE_EVENT_EXPORT_BATCH_SIZE = 64;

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
  'schedule.updated',
  'schedule.deleted',
  'schedule.ticked',
  'schedule.ran',
  'schedule.retry_cancelled',
  'schedule.paused',
  'schedule.resumed',
  'schedule.run_skipped',
  'schedule.run_replaced',
  'schedule.run_missed',
  'schedule.run_timed_out',
  'schedule.run_cancelled',
  'schedule.run_abandoned',
  'schedule.run_requeued',
  'schedule.runs_compacted',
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

/** Format of a storage activity metrics response. */
export type StorageEventMetricsFormat = (typeof STORAGE_EVENT_METRICS_FORMATS)[number];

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
  /** Optional per-tenant age bound in milliseconds; omitted keeps records by capacity only. */
  readonly maxAgeMs?: number;
  /** Optional byte budget across every tenant; omitted disables byte pruning. */
  readonly maxBytes?: number;
  /** Optional background sweep interval in milliseconds; requires `maxAgeMs`. */
  readonly pruneIntervalMs?: number;
  /** Clock returning an ISO-8601 timestamp, injectable for tests. */
  readonly now?: () => string;
  /** Optional JSON document path that makes the journal durable across restarts. */
  readonly file?: string;
}

/** Terminal state of one storage activity stream. */
export type StorageEventStreamCloseReason =
  | 'max_events'
  | 'timeout'
  | 'slow_consumer'
  | 'disconnect';

/** Lifetime counters for storage activity streams served by one journal. */
export interface StorageEventLogMetrics {
  /** Streams currently open. */
  readonly activeStreams: number;
  /** Streams opened since the journal was created. */
  readonly openedStreams: number;
  /** Streams closed after emitting their frame budget. */
  readonly maxEventsCloses: number;
  /** Streams closed after their bounded lifetime elapsed. */
  readonly timeoutCloses: number;
  /** Streams closed because a backpressured queue exceeded its bound. */
  readonly slowConsumerCloses: number;
  /** Streams closed by a client disconnect. */
  readonly disconnectCloses: number;
  /** Frames discarded because a consumer could not keep up or disconnected. */
  readonly droppedFrames: number;
  /** UTF-8 payload bytes of every discarded frame. */
  readonly droppedBytes: number;
}

/** Accounting handle returned by `StorageEventLog.beginStream`. */
export interface StorageEventStreamHandle {
  /** Record the terminal state of the stream; only the first call counts. */
  finish(reason: StorageEventStreamCloseReason, droppedFrames?: number, droppedBytes?: number): void;
}

/** Inclusive time bounds applied to storage activity records. */
export interface StorageEventTimeRange {
  /** Earliest accepted record timestamp in epoch milliseconds, or `null`. */
  readonly fromMs: number | null;
  /** Latest accepted record timestamp in epoch milliseconds, or `null`. */
  readonly toMs: number | null;
}

/** Node-level defaults applied when a stream request omits `queueMaxBytes`. */
export interface StorageEventStreamRequestDefaults {
  /** Default byte bound of the slow-consumer frame queue; `0` keeps only the frame limit. */
  readonly queueMaxBytes?: number | undefined;
}

/** Options of one storage activity SSE connection. */
export interface StorageEventStreamRequest {
  /** Number of recent records replayed when no resume marker is supplied. */
  readonly limit: number;
  /** Types to deliver, or `null` to deliver every activity type. */
  readonly types: readonly StorageEventType[] | null;
  /** Exact affected-resource identifier to deliver, or `null` for every subject. */
  readonly subject: string | null;
  /** Wildcard affected-resource pattern (`*` and `?`) to deliver, or `null` for every subject. */
  readonly subjectPattern: string | null;
  /** Dot-tokenized topic filter (`*` one token, trailing `>`) to deliver, or `null`. */
  readonly subjectTopic: string | null;
  /** Inclusive lower timestamp bound in epoch milliseconds, or `null`. */
  readonly fromMs: number | null;
  /** Inclusive upper timestamp bound in epoch milliseconds, or `null`. */
  readonly toMs: number | null;
  /** Heartbeat interval in milliseconds. */
  readonly heartbeatMs: number;
  /** Bounded lifetime in milliseconds; `0` keeps the stream open until closed. */
  readonly timeoutMs: number;
  /** Maximum number of event frames sent before the stream closes itself. */
  readonly maxEvents: number;
  /** Maximum number of frames queued while the response is backpressured. */
  readonly queueLimit: number;
  /** Maximum UTF-8 bytes of frames queued while backpressured; `0` disables the byte bound. */
  readonly queueMaxBytes: number;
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
  /** Exact affected-resource identifier to include, or `null` for every subject. */
  readonly subject: string | null;
  /** Wildcard affected-resource pattern (`*` and `?`) to include, or `null` for every subject. */
  readonly subjectPattern: string | null;
  /** Dot-tokenized topic filter (`*` one token, trailing `>`) to include, or `null`. */
  readonly subjectTopic: string | null;
  /** Exclusive upper sequence bound, or `null` for the newest records. */
  readonly beforeSequence: number | null;
  /** Exclusive lower sequence bound for forward paging, or `null`. */
  readonly afterSequence: number | null;
  /** Inclusive lower timestamp bound in epoch milliseconds, or `null`. */
  readonly fromMs: number | null;
  /** Inclusive upper timestamp bound in epoch milliseconds, or `null`. */
  readonly toMs: number | null;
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
  /** Event id to pass as `after` for the next newer page, or `null`. */
  readonly nextAfter: string | null;
}

/** Query of one streaming storage activity export. */
export interface StorageEventExportRequest {
  /** Types to include, or `null` for every activity type. */
  readonly types: readonly StorageEventType[] | null;
  /** Exact affected-resource identifier to include, or `null` for every subject. */
  readonly subject: string | null;
  /** Wildcard affected-resource pattern (`*` and `?`) to include, or `null` for every subject. */
  readonly subjectPattern: string | null;
  /** Dot-tokenized topic filter (`*` one token, trailing `>`) to include, or `null`. */
  readonly subjectTopic: string | null;
  /** Inclusive lower timestamp bound in epoch milliseconds, or `null`. */
  readonly fromMs: number | null;
  /** Inclusive upper timestamp bound in epoch milliseconds, or `null`. */
  readonly toMs: number | null;
  /** Exclusive lower sequence bound, or `null`. */
  readonly afterSequence: number | null;
  /** Exclusive upper sequence bound, or `null`. */
  readonly beforeSequence: number | null;
}

/** Minimal response surface used by the storage activity stream. */
export interface StorageEventStreamResponse {
  writeHead(status: number, headers: Readonly<Record<string, string>>): unknown;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', listener: () => void): unknown;
  once(event: 'drain', listener: () => void): unknown;
  flushHeaders?(): void;
}

/** Minimal response surface used by the streaming activity export. */
export interface StorageEventExportResponse {
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', listener: () => void): unknown;
  once(event: 'drain' | 'close', listener: () => void): unknown;
}

interface TenantEventState {
  events: StorageEvent[];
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

function parseStorageEventSubjectValue(
  raw: string | null,
  parameter: 'subject' | 'subjectPattern' | 'subjectTopic',
): string | null {
  if (raw === null) return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_STORAGE_EVENT_SUBJECT_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query ${parameter} must be 1..${MAX_STORAGE_EVENT_SUBJECT_LENGTH} characters without control characters`,
    );
  }
  return raw;
}

/**
 * Parse the exact `subject` filter. An absent filter matches every record;
 * an empty, over-long or control-character value is rejected.
 */
export function parseStorageEventSubjectFilter(raw: string | null): string | null {
  return parseStorageEventSubjectValue(raw, 'subject');
}

/**
 * Parse the wildcard `subjectPattern` filter. `*` matches any run of
 * characters (including separators, so `orders.*` also covers `orders.2026.01`)
 * and `?` matches exactly one character. Matching runs in linear time without
 * a regular expression, so user-supplied patterns cannot cause backtracking.
 * An absent pattern matches every record; empty, over-long or control-character
 * values are rejected.
 */
export function parseStorageEventSubjectPatternFilter(raw: string | null): string | null {
  return parseStorageEventSubjectValue(raw, 'subjectPattern');
}

/**
 * Parse the NATS-style dot-tokenized `subjectTopic` filter. Dots separate
 * tokens, `*` matches exactly one token and a trailing `>` matches one or more
 * trailing tokens (so `orders.>` covers `orders.created` and
 * `orders.created.v1`, while `orders.*` covers only `orders.created`). Tokens
 * mixing wildcards with literal text, empty tokens and a `>` outside the final
 * token are rejected with `E_VALIDATION_FAILED`, as are empty, over-long or
 * control-character values.
 */
export function parseStorageEventSubjectTopicFilter(raw: string | null): string | null {
  const topic = parseStorageEventSubjectValue(raw, 'subjectTopic');
  if (topic === null) return null;
  const tokens = topic.split('.');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.length === 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'query subjectTopic must not contain empty tokens',
      );
    }
    if (token === '*' || token === '>') {
      if (token === '>' && index !== tokens.length - 1) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'query subjectTopic may only use ">" as its final token',
        );
      }
      continue;
    }
    if (token.includes('*') || token.includes('>')) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'query subjectTopic wildcards must occupy a whole token',
      );
    }
  }
  return topic;
}

/**
 * Validate a configured default or explicit byte bound for backpressured
 * stream queues. `0` disables the byte bound; otherwise the value must be an
 * integer in [256, 4194304]. Invalid values raise `E_VALIDATION_FAILED`.
 */
export function validateStorageEventStreamQueueMaxBytes(
  value: number,
  label = 'queueMaxBytes',
): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES ||
    (value !== 0 && value < MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES)
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${label} must be 0 or an integer in [${MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES}, ${MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES}]`,
    );
  }
  return value;
}

/**
 * Parse the `format` query of the storage activity metrics endpoint. Absent
 * selects JSON; `prometheus` selects the Prometheus text exposition format
 * (version `0.0.4`); anything else is rejected with `E_VALIDATION_FAILED`.
 */
export function parseStorageEventMetricsFormat(raw: string | null): StorageEventMetricsFormat {
  if (raw === null || raw === 'json') return 'json';
  if (raw === 'prometheus') return 'prometheus';
  throw new NovaError(
    'E_VALIDATION_FAILED',
    'query format must be "json" or "prometheus"',
  );
}

/**
 * Render stream lifetime metrics in the Prometheus text exposition format.
 * Metric names are stable and documented in the user manual; every close
 * reason is always emitted so dashboards do not lose a series when its count
 * is zero. The document ends with a newline as required by the format.
 */
export function formatStorageEventMetricsPrometheus(metrics: StorageEventLogMetrics): string {
  const lines = [
    '# HELP novadb_storage_event_streams_opened_total Streams opened since the journal was created.',
    '# TYPE novadb_storage_event_streams_opened_total counter',
    `novadb_storage_event_streams_opened_total ${metrics.openedStreams}`,
    '# HELP novadb_storage_event_streams_active Streams currently open.',
    '# TYPE novadb_storage_event_streams_active gauge',
    `novadb_storage_event_streams_active ${metrics.activeStreams}`,
    '# HELP novadb_storage_event_streams_closed_total Streams closed, partitioned by close reason.',
    '# TYPE novadb_storage_event_streams_closed_total counter',
    `novadb_storage_event_streams_closed_total{reason="max_events"} ${metrics.maxEventsCloses}`,
    `novadb_storage_event_streams_closed_total{reason="timeout"} ${metrics.timeoutCloses}`,
    `novadb_storage_event_streams_closed_total{reason="slow_consumer"} ${metrics.slowConsumerCloses}`,
    `novadb_storage_event_streams_closed_total{reason="disconnect"} ${metrics.disconnectCloses}`,
    '# HELP novadb_storage_event_stream_dropped_frames_total Frames discarded because a consumer could not keep up or disconnected.',
    '# TYPE novadb_storage_event_stream_dropped_frames_total counter',
    `novadb_storage_event_stream_dropped_frames_total ${metrics.droppedFrames}`,
    '# HELP novadb_storage_event_stream_dropped_bytes_total UTF-8 payload bytes discarded from streams.',
    '# TYPE novadb_storage_event_stream_dropped_bytes_total counter',
    `novadb_storage_event_stream_dropped_bytes_total ${metrics.droppedBytes}`,
  ];
  return `${lines.join('\n')}\n`;
}

/** Linear-time wildcard match (`*` any run, `?` one character) over the whole value. */
function storageEventSubjectMatchesPattern(pattern: string, value: string): boolean {
  let patternIndex = 0;
  let valueIndex = 0;
  let starIndex = -1;
  let starValueIndex = 0;
  while (valueIndex < value.length) {
    if (
      patternIndex < pattern.length &&
      (pattern[patternIndex] === '?' || pattern[patternIndex] === value[valueIndex])
    ) {
      patternIndex += 1;
      valueIndex += 1;
    } else if (patternIndex < pattern.length && pattern[patternIndex] === '*') {
      starIndex = patternIndex;
      starValueIndex = valueIndex;
      patternIndex += 1;
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      starValueIndex += 1;
      valueIndex = starValueIndex;
    } else {
      return false;
    }
  }
  while (patternIndex < pattern.length && pattern[patternIndex] === '*') patternIndex += 1;
  return patternIndex === pattern.length;
}

/** Dot-tokenized topic match (`*` one token, trailing `>` one or more tokens). */
function storageEventSubjectMatchesTopic(pattern: string, value: string): boolean {
  const patternTokens = pattern.split('.');
  const valueTokens = value.split('.');
  const trailing = patternTokens[patternTokens.length - 1] === '>';
  if (
    trailing
      ? valueTokens.length < patternTokens.length
      : valueTokens.length !== patternTokens.length
  ) {
    return false;
  }
  const fixed = trailing ? patternTokens.length - 1 : patternTokens.length;
  for (let index = 0; index < fixed; index += 1) {
    const token = patternTokens[index]!;
    if (token !== '*' && token !== valueTokens[index]) return false;
  }
  return true;
}

function badQueryInteger(name: string, min: number, max: number): NovaError {
  return new NovaError(
    'E_VALIDATION_FAILED',
    `query ${name} must be an integer in [${min}, ${max}]`,
  );
}

const STORAGE_EVENT_TIME_BOUND_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Parse the inclusive `from`/`to` ISO-8601 bounds of a storage activity
 * request. Both bounds are optional; a malformed timestamp or a `from` later
 * than `to` is rejected with `E_VALIDATION_FAILED`.
 */
export function parseStorageEventTimeRange(url: URL): StorageEventTimeRange {
  const parseBound = (name: 'from' | 'to'): number | null => {
    const raw = url.searchParams.get(name);
    if (raw === null) return null;
    const value = STORAGE_EVENT_TIME_BOUND_PATTERN.test(raw) ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(value)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query ${name} must be an ISO-8601 timestamp`,
      );
    }
    return value;
  };
  const fromMs = parseBound('from');
  const toMs = parseBound('to');
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw new NovaError('E_VALIDATION_FAILED', 'query from must not be after query to');
  }
  return Object.freeze({ fromMs, toMs });
}

function timeRangeOf(
  fromMs: number | null,
  toMs: number | null,
): StorageEventTimeRange | null {
  return fromMs === null && toMs === null ? null : { fromMs, toMs };
}

function storageEventBytes(event: StorageEvent): number {
  return Buffer.byteLength(JSON.stringify(event), 'utf8');
}

function storageEventMatchesFilter(
  event: StorageEvent,
  types: readonly StorageEventType[] | null,
  range: StorageEventTimeRange | null,
  subject: string | null = null,
  subjectPattern: string | null = null,
  subjectTopic: string | null = null,
): boolean {
  if (types !== null && !types.includes(event.type)) return false;
  if (subject !== null && event.subjectId !== subject) return false;
  if (
    subjectPattern !== null &&
    (event.subjectId === null || !storageEventSubjectMatchesPattern(subjectPattern, event.subjectId))
  ) {
    return false;
  }
  if (
    subjectTopic !== null &&
    (event.subjectId === null || !storageEventSubjectMatchesTopic(subjectTopic, event.subjectId))
  ) {
    return false;
  }
  if (range === null) return true;
  if (range.fromMs === null && range.toMs === null) return true;
  const atMs = Date.parse(event.at);
  if (range.fromMs !== null && !(atMs >= range.fromMs)) return false;
  if (range.toMs !== null && !(atMs <= range.toMs)) return false;
  return true;
}

function parseQueryIntegerValue(raw: string, name: string, min: number, max: number): number {
  if (!/^[0-9]+$/.test(raw)) throw badQueryInteger(name, min, max);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw badQueryInteger(name, min, max);
  }
  return value;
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
  return parseQueryIntegerValue(raw, name, min, max);
}

/**
 * Parse the query and `Last-Event-ID` of one storage activity stream request.
 * Bounds mirror the advertised policy: `limit` replays recent history,
 * `maxEvents` bounds a connection's frame budget, `heartbeatMs` paces
 * keep-alive comments, `timeoutMs` is either `0` (stay open) or a bounded
 * lifetime, `queueLimit` caps queued frames, `queueMaxBytes` caps queued UTF-8
 * bytes, `from`/`to` bound record timestamps, `type` narrows replay and
 * live delivery to selected kinds and `subject`/`subjectPattern` narrow it to
 * one exact subject or a linear-time `*`/`?` wildcard pattern. A malformed resume marker is rejected
 * before the stream opens; a valid marker outside the retained window is
 * rejected during replay.
 */
export function parseStorageEventStreamRequest(
  url: URL,
  lastEventId: string | undefined,
  defaults: StorageEventStreamRequestDefaults = {},
): StorageEventStreamRequest {
  const limit = parseQueryInteger(
    url,
    'limit',
    DEFAULT_STORAGE_EVENT_REPLAY_LIMIT,
    1,
    MAX_STORAGE_EVENT_REPLAY_LIMIT,
  );
  const types = parseStorageEventTypeFilter(url.searchParams.get('type'));
  const subject = parseStorageEventSubjectFilter(url.searchParams.get('subject'));
  const subjectPattern = parseStorageEventSubjectPatternFilter(
    url.searchParams.get('subjectPattern'),
  );
  const subjectTopic = parseStorageEventSubjectTopicFilter(
    url.searchParams.get('subjectTopic'),
  );
  const { fromMs, toMs } = parseStorageEventTimeRange(url);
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
  const queueLimit = parseQueryInteger(
    url,
    'queueLimit',
    DEFAULT_STORAGE_EVENT_STREAM_QUEUE_LIMIT,
    1,
    MAX_STORAGE_EVENT_STREAM_QUEUE_LIMIT,
  );
  const queueMaxBytesRaw = url.searchParams.get('queueMaxBytes');
  const queueMaxBytesDefault = validateStorageEventStreamQueueMaxBytes(
    defaults.queueMaxBytes ?? DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
    'default queueMaxBytes',
  );
  const queueMaxBytes = queueMaxBytesRaw === null
    ? queueMaxBytesDefault
    : parseQueryIntegerValue(
        queueMaxBytesRaw,
        'queueMaxBytes',
        0,
        MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
      );
  if (queueMaxBytes !== 0 && queueMaxBytes < MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES) {
    throw badQueryInteger(
      'queueMaxBytes',
      MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
      MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
    );
  }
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
    subject,
    subjectPattern,
    subjectTopic,
    fromMs,
    toMs,
    heartbeatMs,
    timeoutMs,
    maxEvents,
    queueLimit,
    queueMaxBytes,
    lastSequence,
    lastEventId: lastEventId ?? null,
  });
}

/**
 * Parse the query of one storage activity history request. `limit` caps the
 * page, `type` filters activity kinds, `subject` and `subjectPattern` narrow
 * records to one exact subject or a `*`/`?` wildcard pattern, `before` and `after` are exclusive
 * `storage-<n>` cursors for older and newer pages (mutually exclusive),
 * `from`/`to` bound record timestamps and `format` selects JSON or NDJSON.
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
  const subject = parseStorageEventSubjectFilter(url.searchParams.get('subject'));
  const subjectPattern = parseStorageEventSubjectPatternFilter(
    url.searchParams.get('subjectPattern'),
  );
  const subjectTopic = parseStorageEventSubjectTopicFilter(
    url.searchParams.get('subjectTopic'),
  );
  const { fromMs, toMs } = parseStorageEventTimeRange(url);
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
  let afterSequence: number | null = null;
  const rawAfter = url.searchParams.get('after');
  if (rawAfter !== null) {
    afterSequence = parseStorageEventId(rawAfter);
    if (afterSequence === null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `after ${JSON.stringify(rawAfter)} is not a storage activity event id`,
        { after: rawAfter },
      );
    }
  }
  if (beforeSequence !== null && afterSequence !== null) {
    throw new NovaError('E_VALIDATION_FAILED', 'query before and after are mutually exclusive');
  }
  const format = url.searchParams.get('format') ?? 'json';
  if (format !== 'json' && format !== 'ndjson') {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query format must be one of ${STORAGE_EVENT_HISTORY_FORMATS.join(', ')}`,
    );
  }
  return Object.freeze({
    limit,
    types,
    subject,
    subjectPattern,
    subjectTopic,
    beforeSequence,
    afterSequence,
    fromMs,
    toMs,
    format,
  });
}

/**
 * Parse the query of one streaming storage activity export. `type` filters
 * activity kinds, `subject` and `subjectPattern` narrow records to one exact
 * subject or a `*`/`?` wildcard pattern, `from`/`to` bound record timestamps and `after`/`before`
 * are exclusive cursor bounds that may be combined to export a sequence range.
 */
export function parseStorageEventExportRequest(
  url: URL,
): StorageEventExportRequest {
  const types = parseStorageEventTypeFilter(url.searchParams.get('type'));
  const subject = parseStorageEventSubjectFilter(url.searchParams.get('subject'));
  const subjectPattern = parseStorageEventSubjectPatternFilter(
    url.searchParams.get('subjectPattern'),
  );
  const subjectTopic = parseStorageEventSubjectTopicFilter(
    url.searchParams.get('subjectTopic'),
  );
  const { fromMs, toMs } = parseStorageEventTimeRange(url);
  const parseCursor = (name: 'after' | 'before'): number | null => {
    const raw = url.searchParams.get(name);
    if (raw === null) return null;
    const sequence = parseStorageEventId(raw);
    if (sequence === null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `${name} ${JSON.stringify(raw)} is not a storage activity event id`,
        { [name]: raw },
      );
    }
    return sequence;
  };
  const afterSequence = parseCursor('after');
  const beforeSequence = parseCursor('before');
  return Object.freeze({
    types,
    subject,
    subjectPattern,
    subjectTopic,
    fromMs,
    toMs,
    afterSequence,
    beforeSequence,
  });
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

interface StoredStreamMetrics {
  openedStreams: number;
  maxEventsCloses: number;
  timeoutCloses: number;
  slowConsumerCloses: number;
  disconnectCloses: number;
  droppedFrames: number;
  droppedBytes: number;
}

const ZERO_STREAM_METRICS: StoredStreamMetrics = Object.freeze({
  openedStreams: 0,
  maxEventsCloses: 0,
  timeoutCloses: 0,
  slowConsumerCloses: 0,
  disconnectCloses: 0,
  droppedFrames: 0,
  droppedBytes: 0,
});

const STORED_STREAM_METRIC_KEYS = [
  'openedStreams',
  'maxEventsCloses',
  'timeoutCloses',
  'slowConsumerCloses',
  'disconnectCloses',
  'droppedFrames',
  'droppedBytes',
] as const;

function parseStoredStreamMetrics(raw: unknown): StoredStreamMetrics {
  if (!isPlainObject(raw)) throw corrupt('streamMetrics must be an object');
  const parsed: StoredStreamMetrics = {
    openedStreams: 0,
    maxEventsCloses: 0,
    timeoutCloses: 0,
    slowConsumerCloses: 0,
    disconnectCloses: 0,
    droppedFrames: 0,
    droppedBytes: 0,
  };
  for (const key of Object.keys(raw)) {
    if (!(STORED_STREAM_METRIC_KEYS as readonly string[]).includes(key)) {
      throw corrupt(`streamMetrics key ${JSON.stringify(key)} is unknown`);
    }
  }
  for (const key of STORED_STREAM_METRIC_KEYS) {
    const value = raw[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw corrupt(`streamMetrics ${key} must be a non-negative safe integer`);
    }
    parsed[key] = value;
  }
  return parsed;
}

interface StoredDocument {
  readonly tenants: Map<string, TenantEventState>;
  readonly streamMetrics: StoredStreamMetrics;
}

function parseStoredDocument(raw: unknown, capacity: number): StoredDocument {
  if (!isPlainObject(raw)) throw corrupt('document must be an object');
  if (raw.schema !== STORAGE_EVENT_LOG_SCHEMA) {
    throw corrupt(`schema must be ${STORAGE_EVENT_LOG_SCHEMA}`);
  }
  if (!isPlainObject(raw.tenants)) throw corrupt('tenants must be an object');
  const streamMetrics =
    raw.streamMetrics === undefined
      ? { ...ZERO_STREAM_METRICS }
      : parseStoredStreamMetrics(raw.streamMetrics);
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
  return { tenants, streamMetrics };
}

/**
 * Per-tenant bounded activity journal with optional persistence and live
 * fan-out.
 *
 * Every tenant keeps its own record window and its own monotonic sequence, so
 * an event id never discloses activity of another tenant and one busy tenant
 * cannot evict another tenant's history. Optional `maxAgeMs` retention drops
 * records older than the age bound from every tenant on append, on `prune()`,
 * on the optional background sweep and when a persisted journal is loaded; an
 * optional `maxBytes` budget evicts the oldest records across all tenants
 * (always keeping the newest record) and a failed sweep retries on the next
 * tick. Subscriber failures are isolated:
 * an event that was recorded is delivered to every remaining subscriber and
 * the owning storage operation still succeeds. When a `file` is configured,
 * every append is written atomically (a private temporary file renamed into
 * place) and a failed write rolls the in-memory append and any expired-record
 * pruning back before the error is raised, so memory and disk never diverge.
 * Cumulative stream counters are stored in the same document (without the
 * ephemeral active-stream gauge, which returns to zero on load); a failed
 * counter write never fails a stream and is retried by the next journal write.
 */
export class StorageEventLog {
  readonly #capacity: number;
  readonly #maxAgeMs: number | null;
  readonly #maxBytes: number | null;
  readonly #pruneIntervalMs: number | null;
  readonly #now: () => string;
  readonly #file: string | null;
  readonly #tenants = new Map<string, TenantEventState>();
  readonly #ordinals = new WeakMap<StorageEvent, number>();
  #nextOrdinal = 0;
  #pruneTimer: ReturnType<typeof setInterval> | null = null;
  readonly #streamMetrics = {
    activeStreams: 0,
    ...ZERO_STREAM_METRICS,
  };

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
    const maxAgeMs = options.maxAgeMs;
    if (
      maxAgeMs !== undefined &&
      (typeof maxAgeMs !== 'number' ||
        !Number.isInteger(maxAgeMs) ||
        maxAgeMs < MIN_STORAGE_EVENT_MAX_AGE_MS ||
        maxAgeMs > MAX_STORAGE_EVENT_MAX_AGE_MS)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `storage event max age must be an integer between ${MIN_STORAGE_EVENT_MAX_AGE_MS} and ${MAX_STORAGE_EVENT_MAX_AGE_MS}`,
      );
    }
    const maxBytes = options.maxBytes;
    if (
      maxBytes !== undefined &&
      (typeof maxBytes !== 'number' ||
        !Number.isInteger(maxBytes) ||
        maxBytes < MIN_STORAGE_EVENT_MAX_BYTES ||
        maxBytes > MAX_STORAGE_EVENT_MAX_BYTES)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `storage event byte budget must be an integer between ${MIN_STORAGE_EVENT_MAX_BYTES} and ${MAX_STORAGE_EVENT_MAX_BYTES}`,
      );
    }
    const pruneIntervalMs = options.pruneIntervalMs;
    if (
      pruneIntervalMs !== undefined &&
      (typeof pruneIntervalMs !== 'number' ||
        !Number.isInteger(pruneIntervalMs) ||
        pruneIntervalMs < MIN_STORAGE_EVENT_PRUNE_INTERVAL_MS ||
        pruneIntervalMs > MAX_STORAGE_EVENT_PRUNE_INTERVAL_MS)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `storage event prune interval must be an integer between ${MIN_STORAGE_EVENT_PRUNE_INTERVAL_MS} and ${MAX_STORAGE_EVENT_PRUNE_INTERVAL_MS}`,
      );
    }
    if (pruneIntervalMs !== undefined && maxAgeMs === undefined) {
      throw new NovaError('E_VALIDATION_FAILED', 'storage event prune interval requires maxAgeMs');
    }
    const file = options.file ?? null;
    if (file !== null && file.length === 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event journal file must be a non-empty path',
      );
    }
    this.#capacity = capacity;
    this.#maxAgeMs = maxAgeMs ?? null;
    this.#maxBytes = maxBytes ?? null;
    this.#pruneIntervalMs = pruneIntervalMs ?? null;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#file = file;
    this.#load();
    if (pruneIntervalMs !== undefined) {
      this.#pruneTimer = setInterval(() => {
        try {
          this.prune();
        } catch {
          // A failed sweep keeps the previous window; the next tick retries.
        }
      }, pruneIntervalMs);
      this.#pruneTimer.unref?.();
    }
  }

  /** Per-tenant retention window this journal enforces. */
  get capacity(): number {
    return this.#capacity;
  }

  /** Per-tenant age bound in milliseconds, or `null` when retention is capacity-only. */
  get maxAgeMs(): number | null {
    return this.#maxAgeMs;
  }

  /** Global byte budget across every tenant, or `null` when byte retention is disabled. */
  get maxBytes(): number | null {
    return this.#maxBytes;
  }

  /** Background sweep interval in milliseconds, or `null` when no timer runs. */
  get pruneIntervalMs(): number | null {
    return this.#pruneIntervalMs;
  }

  /** Persisted journal path, or `null` for an in-memory journal. */
  get file(): string | null {
    return this.#file;
  }

  /** Stop the background retention sweep timer; safe to call repeatedly. */
  close(): void {
    if (this.#pruneTimer !== null) {
      clearInterval(this.#pruneTimer);
      this.#pruneTimer = null;
    }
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
    const stored = parseStoredDocument(parsed, this.#capacity);
    Object.assign(this.#streamMetrics, stored.streamMetrics);
    const storedTenants = [...stored.tenants];
    const chronological = storedTenants
      .flatMap(([, state]) => state.events)
      .sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
    for (const event of chronological) {
      this.#ordinals.set(event, this.#nextOrdinal);
      this.#nextOrdinal += 1;
    }
    for (const [tenant, state] of storedTenants) {
      this.#tenants.set(tenant, state);
    }
    this.#pruneAll(Date.parse(this.#now()));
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
      const { activeStreams: _active, ...streamMetrics } = this.#streamMetrics;
      writeFileSync(
        temporary,
        `${JSON.stringify({ schema: STORAGE_EVENT_LOG_SCHEMA, tenants, streamMetrics })}\n`,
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

  #pruneAll(nowMs: number): Array<{ state: TenantEventState; previous: StorageEvent[] }> {
    const originals = new Map<TenantEventState, StorageEvent[]>();
    const replace = (state: TenantEventState, next: StorageEvent[]): void => {
      if (!originals.has(state)) originals.set(state, state.events);
      state.events = next;
    };
    if (this.#maxAgeMs !== null) {
      const cutoff = nowMs - this.#maxAgeMs;
      for (const state of this.#tenants.values()) {
        if (state.events.length === 0) continue;
        const kept = state.events.filter((event) => !(Date.parse(event.at) <= cutoff));
        if (kept.length !== state.events.length) replace(state, kept);
      }
    }
    if (this.#maxBytes !== null) {
      let total = 0;
      for (const state of this.#tenants.values()) {
        for (const event of state.events) total += storageEventBytes(event);
      }
      while (total > this.#maxBytes) {
        let count = 0;
        let oldest: { state: TenantEventState; ordinal: number } | null = null;
        for (const state of this.#tenants.values()) {
          count += state.events.length;
          const first = state.events[0];
          if (first === undefined) continue;
          const ordinal = this.#ordinals.get(first)!;
          if (oldest === null || ordinal < oldest.ordinal) {
            oldest = { state, ordinal };
          }
        }
        if (count <= 1) break;
        const removed = oldest!.state.events[0]!;
        total -= storageEventBytes(removed);
        replace(oldest!.state, oldest!.state.events.slice(1));
      }
    }
    const undo: Array<{ state: TenantEventState; previous: StorageEvent[] }> = [];
    for (const [state, previous] of originals) {
      undo.push({ state, previous });
    }
    return undo;
  }

  #resumeError(
    afterSequence: number,
    latestSequence: number,
    oldestSequence: number | null,
  ): NovaError {
    const lastEventId = formatStorageEventId(afterSequence);
    if (afterSequence > latestSequence) {
      return new NovaError(
        'E_RESUME_UNAVAILABLE',
        `resume marker ${lastEventId} is ahead of the storage activity log`,
        { lastEventId, latestSequence, oldestSequence },
      );
    }
    return new NovaError(
      'E_RESUME_UNAVAILABLE',
      `resume marker ${lastEventId} left the retained storage activity window`,
      { lastEventId, latestSequence, oldestSequence },
    );
  }

  /**
   * Drop records that fell out of the configured `maxAgeMs` window across
   * every tenant, then evict the oldest records across tenants until the
   * `maxBytes` budget holds, and persist the pruned journal. Returns the
   * number of records removed; a failed persist restores the previous
   * windows and raises `E_STORAGE_EVENT_LOG_FAILED`.
   */
  prune(): number {
    const undo = this.#pruneAll(Date.parse(this.#now()));
    if (undo.length === 0) return 0;
    try {
      this.#persist();
    } catch (error) {
      for (const entry of undo) entry.state.events = entry.previous;
      throw error;
    }
    let removed = 0;
    for (const entry of undo) removed += entry.previous.length - entry.state.events.length;
    return removed;
  }

  /** Append one activity record, prune expired records, persist and notify live subscribers. */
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
    const nowIso = this.#now();
    state.latest += 1;
    const event: StorageEvent = Object.freeze({
      eventId: formatStorageEventId(state.latest),
      sequence: state.latest,
      type: input.type,
      tenant: input.tenant,
      at: nowIso,
      subjectId: input.subjectId ?? null,
      summary: input.summary,
    });
    state.events.push(event);
    this.#ordinals.set(event, this.#nextOrdinal);
    this.#nextOrdinal += 1;
    const evicted = state.events.length > this.#capacity ? state.events.shift() : undefined;
    const pruned = this.#pruneAll(Date.parse(nowIso));
    try {
      this.#persist();
    } catch (error) {
      for (const entry of pruned) entry.state.events = entry.previous;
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
    range: StorageEventTimeRange | null = null,
    subject: string | null = null,
    subjectPattern: string | null = null,
    subjectTopic: string | null = null,
  ): readonly StorageEvent[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STORAGE_EVENT_REPLAY_LIMIT) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `storage event replay limit must be an integer in [1, ${MAX_STORAGE_EVENT_REPLAY_LIMIT}]`,
      );
    }
    const state = this.#tenants.get(tenant);
    if (state === undefined) return Object.freeze([]);
    const source = state.events.filter((event) =>
      storageEventMatchesFilter(event, types, range, subject, subjectPattern, subjectTopic),
    );
    return Object.freeze(source.slice(-limit));
  }

  /**
   * Retained records strictly after `afterSequence`, oldest first.
   *
   * Throws `E_RESUME_UNAVAILABLE` when the marker belongs to a future sequence
   * or when records between the marker and the retained window were already
   * evicted or expired, because a partial replay would silently drop activity.
   */
  after(
    tenant: string,
    afterSequence: number,
    types: readonly StorageEventType[] | null = null,
    range: StorageEventTimeRange | null = null,
    subject: string | null = null,
    subjectPattern: string | null = null,
    subjectTopic: string | null = null,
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
      throw this.#resumeError(afterSequence, latest, oldest);
    }
    if (state === undefined || latest === 0 || afterSequence === latest) {
      return Object.freeze([]);
    }
    if (oldest === null || afterSequence < oldest - 1) {
      throw this.#resumeError(afterSequence, latest, oldest);
    }
    const retained = state.events.filter(
      (event) =>
        event.sequence > afterSequence &&
        storageEventMatchesFilter(event, types, range, subject, subjectPattern, subjectTopic),
    );
    return Object.freeze(retained);
  }

  /**
   * One page of retained records, oldest first. With `afterSequence` the page
   * moves forward from an exclusive lower cursor and `nextAfter` names the
   * cursor for the next newer page; otherwise it moves backward from an
   * exclusive `beforeSequence` and `nextBefore` names the next older page.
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
    if (
      request.afterSequence !== null &&
      (!Number.isSafeInteger(request.afterSequence) || request.afterSequence < 0)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event history after sequence must be a non-negative safe integer',
      );
    }
    if (request.afterSequence !== null && request.beforeSequence !== null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event history before and after are mutually exclusive',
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
        nextAfter: null,
      });
    }
    const range = timeRangeOf(request.fromMs, request.toMs);
    if (request.afterSequence !== null) {
      if (request.afterSequence >= latestSequence) {
        return Object.freeze({
          events: Object.freeze([]),
          latestSequence,
          oldestSequence,
          nextBefore: null,
          nextAfter: null,
        });
      }
      if (oldestSequence === null || request.afterSequence < oldestSequence - 1) {
        throw this.#resumeError(request.afterSequence, latestSequence, oldestSequence);
      }
      const matching = state.events.filter(
        (event) =>
          event.sequence > request.afterSequence! &&
          storageEventMatchesFilter(
            event,
            request.types,
            range,
            request.subject,
            request.subjectPattern,
            request.subjectTopic,
          ),
      );
      const page = matching.slice(0, request.limit);
      const nextAfter = matching.length > page.length ? page[page.length - 1]!.eventId : null;
      return Object.freeze({
        events: Object.freeze(page),
        latestSequence,
        oldestSequence,
        nextBefore: null,
        nextAfter,
      });
    }
    const matching = state.events.filter(
      (event) =>
        (request.beforeSequence === null || event.sequence < request.beforeSequence) &&
        storageEventMatchesFilter(
          event,
          request.types,
          range,
          request.subject,
          request.subjectPattern,
          request.subjectTopic,
        ),
    );
    const page = matching.slice(-request.limit);
    const nextBefore = matching.length > page.length ? page[0]!.eventId : null;
    return Object.freeze({
      events: Object.freeze(page),
      latestSequence,
      oldestSequence,
      nextBefore,
      nextAfter: null,
    });
  }

  /**
   * Retained records matching an export request, oldest first. An `after`
   * cursor that fell behind the retained window is rejected with
   * `E_RESUME_UNAVAILABLE` instead of silently omitting activity.
   */
  matching(tenant: string, request: StorageEventExportRequest): readonly StorageEvent[] {
    if (
      request.afterSequence !== null &&
      (!Number.isSafeInteger(request.afterSequence) || request.afterSequence < 0)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event export after sequence must be a non-negative safe integer',
      );
    }
    if (
      request.beforeSequence !== null &&
      (!Number.isSafeInteger(request.beforeSequence) || request.beforeSequence < 0)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'storage event export before sequence must be a non-negative safe integer',
      );
    }
    const state = this.#tenants.get(tenant);
    if (state === undefined) return Object.freeze([]);
    const oldest = state.events[0]?.sequence ?? null;
    if (
      request.afterSequence !== null &&
      request.afterSequence < state.latest &&
      (oldest === null || request.afterSequence < oldest - 1)
    ) {
      throw this.#resumeError(request.afterSequence, state.latest, oldest);
    }
    const range = timeRangeOf(request.fromMs, request.toMs);
    const events = state.events.filter(
      (event) =>
        (request.afterSequence === null || event.sequence > request.afterSequence) &&
        (request.beforeSequence === null || event.sequence < request.beforeSequence) &&
        storageEventMatchesFilter(
          event,
          request.types,
          range,
          request.subject,
          request.subjectPattern,
          request.subjectTopic,
        ),
    );
    return Object.freeze(events);
  }

  /**
   * Start accounting for one SSE connection. The returned handle records the
   * terminal state of the stream, counting only its first `finish` call.
   */
  beginStream(): StorageEventStreamHandle {
    const metrics = this.#streamMetrics;
    metrics.openedStreams += 1;
    metrics.activeStreams += 1;
    this.#persistMetrics();
    let finished = false;
    return {
      finish: (reason, droppedFrames = 0, droppedBytes = 0) => {
        if (finished) return;
        finished = true;
        metrics.activeStreams -= 1;
        if (reason === 'max_events') metrics.maxEventsCloses += 1;
        else if (reason === 'timeout') metrics.timeoutCloses += 1;
        else if (reason === 'slow_consumer') metrics.slowConsumerCloses += 1;
        else metrics.disconnectCloses += 1;
        metrics.droppedFrames += droppedFrames;
        metrics.droppedBytes += droppedBytes;
        this.#persistMetrics();
      },
    };
  }

  /**
   * Write the current journal with stream counters. Accounting is
   * observational: a failed write never fails or closes a stream, and the next
   * successful journal write persists the full counter snapshot.
   */
  #persistMetrics(): void {
    if (this.#file === null) return;
    try {
      this.#persist();
    } catch {
      // The next successful journal write retries the full snapshot.
    }
  }

  /** Snapshot of stream lifetime counters for this journal. */
  metrics(): StorageEventLogMetrics {
    return Object.freeze({ ...this.#streamMetrics });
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
 * `Last-Event-ID`; configured `type` and `from`/`to` filters apply to replay
 * and live delivery alike. A backpressured queue is bounded by both the
 * queued-frame count and queued UTF-8 bytes: exceeding either closes the
 * stream as `slow_consumer` and records the discarded frames and bytes.
 */
export function pipeStorageEventStream(
  log: StorageEventLog,
  tenant: string,
  request: StorageEventStreamRequest,
  initial: readonly StorageEvent[],
  res: StorageEventStreamResponse,
): void {
  const stream = log.beginStream();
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
  let blocked = false;
  let queuedBytes = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;
  const queue: Array<{ readonly frame: string; readonly bytes: number }> = [];
  const range = timeRangeOf(request.fromMs, request.toMs);
  const matches = (event: StorageEvent): boolean =>
    storageEventMatchesFilter(
      event,
      request.types,
      range,
      request.subject,
      request.subjectPattern,
      request.subjectTopic,
    );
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
  const armDrain = (): void => {
    res.once('drain', () => {
      blocked = false;
      while (!closed && queue.length > 0) {
        const next = queue.shift()!;
        queuedBytes -= next.bytes;
        if (!res.write(next.frame)) {
          blocked = true;
          armDrain();
          return;
        }
      }
    });
  };
  const finish = (
    reason: Exclude<StorageEventStreamCloseReason, 'disconnect'>,
    droppedFrames = 0,
    droppedBytes = 0,
  ): void => {
    if (closed) return;
    closed = true;
    clearTimers();
    release();
    if (reason === 'slow_consumer') {
      queue.length = 0;
      queuedBytes = 0;
    } else {
      while (queue.length > 0) res.write(queue.shift()!.frame);
      queuedBytes = 0;
    }
    stream.finish(reason, droppedFrames, droppedBytes);
    res.write(`event: closed\ndata: ${JSON.stringify({ reason })}\n\n`);
    res.end();
  };
  const writeFrame = (frame: string): void => {
    if (blocked) {
      const bytes = Buffer.byteLength(frame, 'utf8');
      const byteLimit = request.queueMaxBytes;
      if (
        queue.length >= request.queueLimit ||
        (byteLimit > 0 && queuedBytes + bytes > byteLimit)
      ) {
        finish('slow_consumer', queue.length + 1, queuedBytes + bytes);
        return;
      }
      queue.push({ frame, bytes });
      queuedBytes += bytes;
      return;
    }
    if (!res.write(frame)) {
      blocked = true;
      armDrain();
    }
  };
  const writeEvent = (event: StorageEvent): void => {
    lastWritten = event.sequence;
    writeFrame(`id: ${event.eventId}\nevent: storage\ndata: ${JSON.stringify(event)}\n\n`);
    emitted += 1;
    if (emitted >= request.maxEvents) finish('max_events');
  };
  res.on('close', () => {
    if (closed) return;
    closed = true;
    const dropped = queue.length;
    const droppedBytes = queuedBytes;
    queue.length = 0;
    queuedBytes = 0;
    clearTimers();
    release();
    stream.finish('disconnect', dropped, droppedBytes);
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
    if (closed || blocked) return;
    if (!res.write(': heartbeat\n\n')) {
      blocked = true;
      armDrain();
    }
  }, request.heartbeatMs);
  heartbeatTimer.unref?.();
}

/**
 * Stream retained activity records as NDJSON in bounded chunks. Each chunk
 * holds up to `batchSize` records so a full export never builds one giant
 * string. When the response buffer is full the writer waits for `drain`, and
 * when the client disconnects it stops without calling `end()`.
 */
export async function pipeStorageEventExport(
  events: readonly StorageEvent[],
  res: StorageEventExportResponse,
  batchSize: number = STORAGE_EVENT_EXPORT_BATCH_SIZE,
): Promise<void> {
  let closed = false;
  res.on('close', () => {
    closed = true;
  });
  for (let index = 0; index < events.length; index += batchSize) {
    const chunk = `${events
      .slice(index, index + batchSize)
      .map((event) => JSON.stringify(event))
      .join('\n')}\n`;
    if (!res.write(chunk) && !closed) {
      await new Promise<void>((resolve) => {
        res.once('drain', resolve);
        res.once('close', resolve);
      });
    }
    if (closed) return;
  }
  res.end();
}
