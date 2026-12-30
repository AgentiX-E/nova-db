/**
 * Server-sent event stream over the cluster replication register and sync
 * status.
 *
 * The stream polls one bounded observation of the register entries, active
 * conflicts, resolution audit and synchronization health, and emits a full
 * `snapshot` frame only when the canonical digest of that observation changes.
 * Clients reconnect with `Last-Event-ID` set to the last delivered digest and
 * skip the initial frame while the observation is unchanged. Every frame uses
 * `id: <digest>` and `event: snapshot`; the stream ends with a `closed` frame
 * carrying `max_events`, `timeout` or `source_error`.
 */
import { createHash } from 'node:crypto';
import { NovaError } from '../errors.ts';
import {
  MAX_CLUSTER_REPLICATION_LIST_LIMIT,
  type ClusterReplicationConflictResult,
  type ClusterReplicationLedger,
  type ClusterReplicationListResult,
  type ClusterReplicationResolutionResult,
} from './cluster-replication.ts';
import type { ClusterReplicationSync, ClusterReplicationSyncStatus } from './cluster-replication-sync.ts';

/** Query parameters accepted by the replication stream endpoint. */
export const CLUSTER_REPLICATION_STREAM_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'intervalMs',
  'timeoutMs',
  'maxEvents',
  'heartbeatMs',
]);

/** Pattern of a resume marker; identical to a lowercase SHA-256 digest. */
export const CLUSTER_REPLICATION_STREAM_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** Closed reasons carried by the final `closed` frame. */
export const CLUSTER_REPLICATION_STREAM_CLOSE_REASONS = [
  'max_events',
  'timeout',
  'source_error',
] as const;

/** Reason reported by the final `closed` frame of one stream. */
export type ClusterReplicationStreamCloseReason =
  (typeof CLUSTER_REPLICATION_STREAM_CLOSE_REASONS)[number];

/** Default and bounded observation polling interval in milliseconds. */
export const DEFAULT_CLUSTER_REPLICATION_STREAM_INTERVAL_MS = 1_000;
export const MIN_CLUSTER_REPLICATION_STREAM_INTERVAL_MS = 100;
export const MAX_CLUSTER_REPLICATION_STREAM_INTERVAL_MS = 60_000;

/** Default and bounded stream lifetime in milliseconds. */
export const DEFAULT_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS = 30_000;
export const MIN_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS = 1;
export const MAX_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS = 120_000;

/** Default and bounded snapshot budget per stream. */
export const DEFAULT_CLUSTER_REPLICATION_STREAM_MAX_EVENTS = 10;
export const MIN_CLUSTER_REPLICATION_STREAM_MAX_EVENTS = 1;
export const MAX_CLUSTER_REPLICATION_STREAM_MAX_EVENTS = 100;

/** Default and bounded heartbeat interval in milliseconds. */
export const DEFAULT_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS = 15_000;
export const MIN_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS = 100;
export const MAX_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS = 600_000;

/** Default page size of the nested register, conflict and resolution lists. */
export const DEFAULT_CLUSTER_REPLICATION_STREAM_LIMIT = 100;

/** Point-in-time replication observation pushed as `overview`. */
export interface ClusterReplicationStreamOverview {
  readonly nodeId: string;
  readonly records: ClusterReplicationListResult;
  readonly conflicts: ClusterReplicationConflictResult;
  readonly resolutions: ClusterReplicationResolutionResult;
  readonly sync: ClusterReplicationSyncStatus | null;
}

/** One digested observation delivered in a `snapshot` frame. */
export interface ClusterReplicationStreamSnapshot {
  readonly digest: string;
  readonly overview: ClusterReplicationStreamOverview;
}

/** Snapshot provider polled once at open and once per interval. */
export interface ClusterReplicationStreamSource {
  snapshot(): ClusterReplicationStreamSnapshot;
}

/** Parsed query and optional resume marker of one stream request. */
export interface ClusterReplicationStreamRequest {
  readonly limit: number;
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly maxEvents: number;
  readonly heartbeatMs: number;
  readonly lastEventId: string | null;
}

/** Minimal response surface the replication stream writes SSE frames to. */
export interface ClusterReplicationStreamResponse {
  writeHead(status: number, headers: Readonly<Record<string, string>>): unknown;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', listener: () => void): unknown;
  flushHeaders?(): void;
}

/**
 * Render a value as canonical JSON: object keys are sorted recursively while
 * array order is preserved, so equal observations always hash identically.
 */
export function canonicalClusterReplicationJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalClusterReplicationJson(entry)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left < right ? -1 : 1,
    );
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalClusterReplicationJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Compute the observation digest carried as the frame id and resume marker. */
export function clusterReplicationStreamDigest(
  overview: ClusterReplicationStreamOverview,
): string {
  return createHash('sha256').update(canonicalClusterReplicationJson(overview)).digest('hex');
}

/** Read one bounded observation and digest it for the stream. */
export function readClusterReplicationStreamSnapshot(
  ledger: ClusterReplicationLedger,
  sync: ClusterReplicationSync | null,
  limit: number,
): ClusterReplicationStreamSnapshot {
  const overview: ClusterReplicationStreamOverview = Object.freeze({
    nodeId: ledger.nodeId,
    records: ledger.list({ target: null, prefix: null, limit }),
    conflicts: ledger.conflicts({ target: null, key: null, limit }),
    resolutions: ledger.resolutions({ target: null, key: null, limit }),
    sync: sync === null ? null : sync.status(),
  });
  return Object.freeze({ digest: clusterReplicationStreamDigest(overview), overview });
}

/** Render one observation as an SSE `snapshot` frame. */
export function formatClusterReplicationSnapshotFrame(
  snapshot: ClusterReplicationStreamSnapshot,
): string {
  return `id: ${snapshot.digest}\nevent: snapshot\ndata: ${JSON.stringify({
    digest: snapshot.digest,
    overview: snapshot.overview,
  })}\n\n`;
}

/** Render the final `closed` frame. */
export function formatClusterReplicationClosedFrame(
  reason: ClusterReplicationStreamCloseReason,
): string {
  return `event: closed\ndata: ${JSON.stringify({ reason })}\n\n`;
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
  if (!/^[0-9]+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query ${name} must be an integer in [${min}, ${max}]`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query ${name} must be an integer in [${min}, ${max}]`,
    );
  }
  return value;
}

/**
 * Parse the query and optional `Last-Event-ID` marker of one replication
 * stream request. An invalid marker is rejected before any stream starts.
 */
export function parseClusterReplicationStreamRequest(
  url: URL,
  lastEventId?: string,
): ClusterReplicationStreamRequest {
  for (const key of url.searchParams.keys()) {
    if (!CLUSTER_REPLICATION_STREAM_QUERY_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const limit = parseStreamInteger(
    url,
    'limit',
    DEFAULT_CLUSTER_REPLICATION_STREAM_LIMIT,
    1,
    MAX_CLUSTER_REPLICATION_LIST_LIMIT,
  );
  const intervalMs = parseStreamInteger(
    url,
    'intervalMs',
    DEFAULT_CLUSTER_REPLICATION_STREAM_INTERVAL_MS,
    MIN_CLUSTER_REPLICATION_STREAM_INTERVAL_MS,
    MAX_CLUSTER_REPLICATION_STREAM_INTERVAL_MS,
  );
  const timeoutMs = parseStreamInteger(
    url,
    'timeoutMs',
    DEFAULT_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS,
    MIN_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS,
    MAX_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS,
  );
  const maxEvents = parseStreamInteger(
    url,
    'maxEvents',
    DEFAULT_CLUSTER_REPLICATION_STREAM_MAX_EVENTS,
    MIN_CLUSTER_REPLICATION_STREAM_MAX_EVENTS,
    MAX_CLUSTER_REPLICATION_STREAM_MAX_EVENTS,
  );
  const heartbeatMs = parseStreamInteger(
    url,
    'heartbeatMs',
    DEFAULT_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS,
    MIN_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS,
    MAX_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS,
  );
  let resumeDigest: string | null = null;
  if (lastEventId !== undefined) {
    if (!CLUSTER_REPLICATION_STREAM_DIGEST_PATTERN.test(lastEventId)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `Last-Event-ID ${JSON.stringify(lastEventId)} is not a replication stream digest`,
        { lastEventId },
      );
    }
    resumeDigest = lastEventId;
  }
  return Object.freeze({
    limit,
    intervalMs,
    timeoutMs,
    maxEvents,
    heartbeatMs,
    lastEventId: resumeDigest,
  });
}

/**
 * Pipe one replication SSE connection: emit the current observation unless
 * the resume marker already matches it, poll for digest changes, keep the
 * connection alive with heartbeat comments and finish with `max_events`,
 * `timeout`, `source_error` or client disconnect.
 */
export function pipeClusterReplicationStream(
  source: ClusterReplicationStreamSource,
  request: ClusterReplicationStreamRequest,
  res: ClusterReplicationStreamResponse,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-nova-cluster-replication-stream': 'sse',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();
  let closed = false;
  let emitted = 0;
  let digest = request.lastEventId;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const stopTimers = (): void => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };
  const finish = (reason: ClusterReplicationStreamCloseReason | null): void => {
    if (closed) return;
    closed = true;
    stopTimers();
    if (reason !== null) res.write(formatClusterReplicationClosedFrame(reason));
    res.end();
  };
  let initial: ClusterReplicationStreamSnapshot;
  try {
    initial = source.snapshot();
  } catch {
    finish('source_error');
    return;
  }
  if (initial.digest !== digest) {
    digest = initial.digest;
    emitted = 1;
    res.write(formatClusterReplicationSnapshotFrame(initial));
    if (emitted >= request.maxEvents) {
      finish('max_events');
      return;
    }
  }
  res.on('close', () => finish(null));
  pollTimer = setInterval(() => {
    let snapshot: ClusterReplicationStreamSnapshot;
    try {
      snapshot = source.snapshot();
    } catch {
      finish('source_error');
      return;
    }
    if (snapshot.digest === digest) return;
    digest = snapshot.digest;
    emitted += 1;
    res.write(formatClusterReplicationSnapshotFrame(snapshot));
    if (emitted >= request.maxEvents) finish('max_events');
  }, request.intervalMs);
  heartbeatTimer = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, request.heartbeatMs);
  timeoutTimer = setTimeout(() => {
    finish('timeout');
  }, request.timeoutMs);
}
