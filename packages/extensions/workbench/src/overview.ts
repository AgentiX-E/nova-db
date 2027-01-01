/**
 * Workbench system overview summaries.
 *
 * The overview projects the node's unified metrics snapshot into a small,
 * bounded shape for the Workbench reference page. It only reads counters and
 * status fields from the injected source; it never contacts peers, never
 * mutates state and never fabricates a configured section that the node did
 * not provide.
 */
import { WorkbenchOverviewDDSketch } from './overview-sketch.ts';

/** Replication ledger, synchronizer and directory metrics read by the overview. */
export interface WorkbenchOverviewReplicationInput {
  readonly nodeId: string;
  readonly replication: {
    readonly records: number;
    readonly bytes: number;
    readonly conflicts: number;
  };
  readonly sync: {
    readonly peers: readonly { readonly state: string }[];
  } | null;
  readonly directory: {
    readonly configured: number;
    readonly discovered: number;
    readonly stale: boolean;
  } | null;
}

/** Unified metrics snapshot fields consumed by the overview summary. */
export interface WorkbenchOverviewMetrics {
  readonly replication: WorkbenchOverviewReplicationInput | null;
  readonly storageEvents: {
    readonly activeStreams: number;
    readonly openedStreams: number;
    readonly droppedFrames: number;
  };
  readonly http: {
    readonly requests: readonly { readonly route: string; readonly count: number }[];
  };
  readonly queries: {
    readonly requests: readonly { readonly outcome: string; readonly count: number }[];
    readonly rows: readonly { readonly rows: number }[];
  };
  readonly extensions: {
    readonly slots: readonly unknown[];
    readonly approvals: { readonly total: number; readonly pending: number };
  } | null;
  readonly runProgress: {
    readonly runs: {
      readonly running: number;
      readonly succeeded: number;
      readonly failed: number;
      readonly cancelled: number;
    };
    readonly events: number;
  } | null;
}

/** Replication summary shown on the Workbench overview. */
export interface WorkbenchOverviewReplication {
  readonly configured: boolean;
  readonly nodeId: string | null;
  readonly records: number;
  readonly bytes: number;
  readonly conflicts: number;
  readonly sync: {
    readonly configured: boolean;
    readonly peers: number;
    readonly healthy: number;
    readonly degraded: number;
    readonly down: number;
  };
  readonly directory: {
    readonly configured: boolean;
    readonly seeds: number;
    readonly discovered: number;
    readonly stale: boolean;
  };
}

/** Frozen projection of the node's unified metrics for the Workbench overview. */
export interface WorkbenchOverview {
  readonly replication: WorkbenchOverviewReplication;
  readonly requests: {
    readonly total: number;
    readonly routes: number;
  };
  readonly queries: {
    readonly total: number;
    readonly ok: number;
    readonly error: number;
    readonly rows: number;
  };
  readonly extensions: {
    readonly configured: boolean;
    readonly slots: number;
    readonly approvalsTotal: number;
    readonly approvalsPending: number;
  };
  readonly storage: {
    readonly activeStreams: number;
    readonly openedStreams: number;
    readonly droppedFrames: number;
  };
  readonly runs: {
    readonly configured: boolean;
    readonly running: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly events: number;
  };
}

function sumCounts(entries: readonly { readonly count: number }[]): number {
  let total = 0;
  for (const entry of entries) total += entry.count;
  return total;
}

function summarizeReplication(
  input: WorkbenchOverviewReplicationInput | null,
): WorkbenchOverviewReplication {
  if (input === null) {
    return Object.freeze({
      configured: false,
      nodeId: null,
      records: 0,
      bytes: 0,
      conflicts: 0,
      sync: Object.freeze({
        configured: false,
        peers: 0,
        healthy: 0,
        degraded: 0,
        down: 0,
      }),
      directory: Object.freeze({
        configured: false,
        seeds: 0,
        discovered: 0,
        stale: false,
      }),
    });
  }
  let healthy = 0;
  let degraded = 0;
  let down = 0;
  const peers = input.sync === null ? [] : input.sync.peers;
  for (const peer of peers) {
    if (peer.state === 'healthy') healthy += 1;
    else if (peer.state === 'degraded') degraded += 1;
    else down += 1;
  }
  const directory = input.directory === null ? null : input.directory;
  return Object.freeze({
    configured: true,
    nodeId: input.nodeId,
    records: input.replication.records,
    bytes: input.replication.bytes,
    conflicts: input.replication.conflicts,
    sync: Object.freeze({
      configured: input.sync !== null,
      peers: peers.length,
      healthy,
      degraded,
      down,
    }),
    directory: Object.freeze({
      configured: directory !== null,
      seeds: directory === null ? 0 : directory.configured,
      discovered: directory === null ? 0 : directory.discovered,
      stale: directory !== null && directory.stale,
    }),
  });
}

/** Project one unified metrics snapshot into the bounded Workbench overview. */
export function summarizeWorkbenchOverview(input: WorkbenchOverviewMetrics): WorkbenchOverview {
  const requests = input.http.requests;
  let ok = 0;
  let error = 0;
  for (const entry of input.queries.requests) {
    if (entry.outcome === 'ok') ok += entry.count;
    if (entry.outcome === 'error') error += entry.count;
  }
  let queryRows = 0;
  for (const entry of input.queries.rows) queryRows += entry.rows;
  const extensions = input.extensions;
  const runProgress = input.runProgress;
  return Object.freeze({
    replication: summarizeReplication(input.replication),
    requests: Object.freeze({
      total: sumCounts(requests),
      routes: requests.length,
    }),
    queries: Object.freeze({
      total: sumCounts(input.queries.requests),
      ok,
      error,
      rows: queryRows,
    }),
    extensions: Object.freeze({
      configured: extensions !== null,
      slots: extensions === null ? 0 : extensions.slots.length,
      approvalsTotal: extensions === null ? 0 : extensions.approvals.total,
      approvalsPending: extensions === null ? 0 : extensions.approvals.pending,
    }),
    storage: Object.freeze({
      activeStreams: input.storageEvents.activeStreams,
      openedStreams: input.storageEvents.openedStreams,
      droppedFrames: input.storageEvents.droppedFrames,
    }),
    runs: Object.freeze({
      configured: runProgress !== null,
      running: runProgress === null ? 0 : runProgress.runs.running,
      succeeded: runProgress === null ? 0 : runProgress.runs.succeeded,
      failed: runProgress === null ? 0 : runProgress.runs.failed,
      cancelled: runProgress === null ? 0 : runProgress.runs.cancelled,
      events: runProgress === null ? 0 : runProgress.events,
    }),
  });
}

/** One configured replication peer as observed by the cluster overview. */
export interface WorkbenchClusterPeerOverview {
  readonly peerId: string;
  readonly ok: boolean;
  readonly overview: WorkbenchOverview | null;
  readonly error: string | null;
  readonly latencyMs: number;
}

/** Aggregated node-local counters across the local node and reachable peers. */
export interface WorkbenchClusterSummary {
  readonly nodes: number;
  readonly reachable: number;
  readonly requests: number;
  readonly queries: {
    readonly total: number;
    readonly ok: number;
    readonly error: number;
    readonly rows: number;
  };
  readonly extensions: {
    readonly slots: number;
    readonly approvalsTotal: number;
    readonly approvalsPending: number;
  };
  readonly storage: {
    readonly activeStreams: number;
    readonly openedStreams: number;
    readonly droppedFrames: number;
  };
  readonly runs: {
    readonly running: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly events: number;
  };
}

/** Cluster-scoped Workbench overview served by `GET /workbench/overview/cluster`. */
export interface WorkbenchClusterOverview {
  readonly scope: 'cluster';
  readonly nodeId: string | null;
  readonly local: WorkbenchOverview;
  readonly peers: readonly WorkbenchClusterPeerOverview[];
  readonly summary: WorkbenchClusterSummary;
}

function isOverviewRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function overviewRecord(value: unknown): Record<string, unknown> {
  if (!isOverviewRecord(value)) throw new TypeError('expected object');
  return value;
}

function overviewBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new TypeError('expected boolean');
  return value;
}

function overviewCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('expected non-negative integer');
  }
  return value;
}

function overviewNullableString(value: unknown): string | null {
  if (value !== null && typeof value !== 'string') {
    throw new TypeError('expected string or null');
  }
  return value;
}

/**
 * Validate and copy one untrusted overview document received from a peer.
 * Extra fields are ignored so mixed-version peers can add fields; malformed or
 * missing required fields return `null` instead of fabricating counters.
 */
export function parseWorkbenchOverview(value: unknown): WorkbenchOverview | null {
  try {
    const root = overviewRecord(value);
    const replication = overviewRecord(root['replication']);
    const sync = overviewRecord(replication['sync']);
    const directory = overviewRecord(replication['directory']);
    const requests = overviewRecord(root['requests']);
    const queries = overviewRecord(root['queries']);
    const extensions = overviewRecord(root['extensions']);
    const storage = overviewRecord(root['storage']);
    const runs = overviewRecord(root['runs']);
    return Object.freeze({
      replication: Object.freeze({
        configured: overviewBoolean(replication['configured']),
        nodeId: overviewNullableString(replication['nodeId']),
        records: overviewCount(replication['records']),
        bytes: overviewCount(replication['bytes']),
        conflicts: overviewCount(replication['conflicts']),
        sync: Object.freeze({
          configured: overviewBoolean(sync['configured']),
          peers: overviewCount(sync['peers']),
          healthy: overviewCount(sync['healthy']),
          degraded: overviewCount(sync['degraded']),
          down: overviewCount(sync['down']),
        }),
        directory: Object.freeze({
          configured: overviewBoolean(directory['configured']),
          seeds: overviewCount(directory['seeds']),
          discovered: overviewCount(directory['discovered']),
          stale: overviewBoolean(directory['stale']),
        }),
      }),
      requests: Object.freeze({
        total: overviewCount(requests['total']),
        routes: overviewCount(requests['routes']),
      }),
      queries: Object.freeze({
        total: overviewCount(queries['total']),
        ok: overviewCount(queries['ok']),
        error: overviewCount(queries['error']),
        rows: overviewCount(queries['rows']),
      }),
      extensions: Object.freeze({
        configured: overviewBoolean(extensions['configured']),
        slots: overviewCount(extensions['slots']),
        approvalsTotal: overviewCount(extensions['approvalsTotal']),
        approvalsPending: overviewCount(extensions['approvalsPending']),
      }),
      storage: Object.freeze({
        activeStreams: overviewCount(storage['activeStreams']),
        openedStreams: overviewCount(storage['openedStreams']),
        droppedFrames: overviewCount(storage['droppedFrames']),
      }),
      runs: Object.freeze({
        configured: overviewBoolean(runs['configured']),
        running: overviewCount(runs['running']),
        succeeded: overviewCount(runs['succeeded']),
        failed: overviewCount(runs['failed']),
        cancelled: overviewCount(runs['cancelled']),
        events: overviewCount(runs['events']),
      }),
    });
  } catch {
    return null;
  }
}

/**
 * Combine the local overview with peer observations. Only peers that answered
 * with a valid overview contribute counters; failed peers remain in the result
 * with their error and are excluded from the aggregate. Replication register
 * counters stay per-node because synchronized registers duplicate entries.
 */
export function summarizeWorkbenchClusterOverview(
  local: WorkbenchOverview,
  nodeId: string | null,
  peers: readonly WorkbenchClusterPeerOverview[],
): WorkbenchClusterOverview {
  let reachable = 1;
  let requests = local.requests.total;
  const queries = {
    total: local.queries.total,
    ok: local.queries.ok,
    error: local.queries.error,
    rows: local.queries.rows,
  };
  const extensions = {
    slots: local.extensions.slots,
    approvalsTotal: local.extensions.approvalsTotal,
    approvalsPending: local.extensions.approvalsPending,
  };
  const storage = {
    activeStreams: local.storage.activeStreams,
    openedStreams: local.storage.openedStreams,
    droppedFrames: local.storage.droppedFrames,
  };
  const runs = {
    running: local.runs.running,
    succeeded: local.runs.succeeded,
    failed: local.runs.failed,
    cancelled: local.runs.cancelled,
    events: local.runs.events,
  };
  for (const peer of peers) {
    if (!peer.ok || peer.overview === null) continue;
    reachable += 1;
    requests += peer.overview.requests.total;
    queries.total += peer.overview.queries.total;
    queries.ok += peer.overview.queries.ok;
    queries.error += peer.overview.queries.error;
    queries.rows += peer.overview.queries.rows;
    extensions.slots += peer.overview.extensions.slots;
    extensions.approvalsTotal += peer.overview.extensions.approvalsTotal;
    extensions.approvalsPending += peer.overview.extensions.approvalsPending;
    storage.activeStreams += peer.overview.storage.activeStreams;
    storage.openedStreams += peer.overview.storage.openedStreams;
    storage.droppedFrames += peer.overview.storage.droppedFrames;
    runs.running += peer.overview.runs.running;
    runs.succeeded += peer.overview.runs.succeeded;
    runs.failed += peer.overview.runs.failed;
    runs.cancelled += peer.overview.runs.cancelled;
    runs.events += peer.overview.runs.events;
  }
  return Object.freeze({
    scope: 'cluster',
    nodeId,
    local,
    peers: Object.freeze([...peers]),
    summary: Object.freeze({
      nodes: 1 + peers.length,
      reachable,
      requests,
      queries: Object.freeze(queries),
      extensions: Object.freeze(extensions),
      storage: Object.freeze(storage),
      runs: Object.freeze(runs),
    }),
  });
}

/** Default number of history samples returned by `GET /workbench/overview/history`. */
export const DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT = 60;

/** Maximum number of history samples one request may return. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT = 500;

/** Minimum aggregation bucket width accepted by the history route. */
export const MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS = 1;

/** Maximum aggregation bucket width accepted by the history route. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS = 86_400_000;

/** Statistics supported for gauge fields inside one aggregated history bucket. */
export const WORKBENCH_OVERVIEW_HISTORY_AGGREGATES = Object.freeze([
  'last',
  'avg',
  'min',
  'max',
  'p50',
  'p95',
  'p99',
] as const);

/**
 * Nearest-rank quantiles for the percentile bucket statistics. `p50` is the
 * lower median for even sample counts and every percentile returns one of the
 * observed sample values.
 */
export const WORKBENCH_OVERVIEW_HISTORY_PERCENTILES = Object.freeze({
  p50: 0.5,
  p95: 0.95,
  p99: 0.99,
} as const);

/** Quantile evaluation strategies accepted by the history route. */
export const WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES = Object.freeze(['exact', 'sketch'] as const);

/**
 * Quantile strategy: `exact` sorts every bucket sample; `sketch` folds bucket
 * samples into bounded-memory relative-error DDSketch instances whose results
 * stay within `WORKBENCH_OVERVIEW_SKETCH_ALPHA` relative error.
 */
export type WorkbenchOverviewHistoryQuantileMode =
  (typeof WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES)[number];

/** Gauge statistic selected by `aggregate` for aggregated history buckets. */
export type WorkbenchOverviewHistoryAggregate =
  (typeof WORKBENCH_OVERVIEW_HISTORY_AGGREGATES)[number];

/**
 * Nearest-rank percentile of a non-empty sample set: sort ascending and pick
 * the value at `ceil(quantile * count) - 1`. An empty set yields `0`; a
 * quantile outside `(0, 1]` raises `RangeError`.
 */
export function workbenchOverviewHistoryPercentile(
  values: readonly number[],
  quantile: number,
): number {
  if (!Number.isFinite(quantile) || quantile <= 0 || quantile > 1) {
    throw new RangeError('quantile must be greater than 0 and at most 1');
  }
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil(quantile * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
}

/** Non-negative per-second growth rates derived from the point deltas. */
export interface WorkbenchOverviewHistoryRates {
  readonly requests: number;
  readonly queries: number;
  readonly rows: number;
}

/** One timestamped overview observation retained by the host history store. */
export interface WorkbenchOverviewSample {
  readonly at: number;
  readonly overview: WorkbenchOverview;
}

/** Validated query accepted by `GET /workbench/overview/history`. */
export interface WorkbenchOverviewHistoryQuery {
  readonly limit?: number;
  readonly since?: number | null;
  readonly until?: number | null;
  /** Optional bucket width in milliseconds used to aggregate points. */
  readonly step?: number | null;
  /** Gauge statistic inside each bucket; defaults to `last`. */
  readonly aggregate?: WorkbenchOverviewHistoryAggregate;
  /**
   * Quantile strategy used when `aggregate` is `p50`, `p95` or `p99`;
   * defaults to `exact`.
   */
  readonly quantiles?: WorkbenchOverviewHistoryQuantileMode;
  /**
   * Optional exclusive upper cursor in epoch milliseconds. When set only
   * samples strictly older than `before` are eligible, so clients walk the
   * series backwards one bounded page at a time using `nextBefore`.
   */
  readonly before?: number | null;
}

/** One point of the bounded overview history series. */
export interface WorkbenchOverviewHistoryPoint {
  readonly at: number;
  /** Number of retained samples folded into this point. */
  readonly samples: number;
  readonly requests: number;
  readonly queries: number;
  readonly rows: number;
  readonly errors: number;
  readonly pendingApprovals: number;
  /** Non-negative increments since the previous returned point. */
  readonly deltas: {
    readonly requests: number;
    readonly queries: number;
    readonly rows: number;
  };
  /**
   * Per-second rates of the three counters over the interval since the
   * previous returned point, rounded to two decimals. The first returned point
   * and points whose predecessor shares the same timestamp report zero.
   */
  readonly rates: WorkbenchOverviewHistoryRates;
}

/** Frozen history document served by `GET /workbench/overview/history`. */
export interface WorkbenchOverviewHistory {
  /** Samples recorded since the node started, including evicted ones. */
  readonly total: number;
  /** Samples evicted by the bounded ring before this response. */
  readonly dropped: number;
  /** Samples that matched the time bound before the limit was applied. */
  readonly matched: number;
  /** True when fewer points than recorded or matched samples are returned. */
  readonly truncated: boolean;
  /**
   * Exclusive cursor for the page of samples older than this one, or `null`
   * when no older sample exists. Pass it back as `before` to load older pages.
   */
  readonly nextBefore: number | null;
  readonly query: {
    readonly limit: number;
    readonly since: number | null;
    readonly until: number | null;
    readonly step: number | null;
    readonly aggregate: WorkbenchOverviewHistoryAggregate;
    readonly quantiles: WorkbenchOverviewHistoryQuantileMode;
    readonly before: number | null;
  };
  readonly points: readonly WorkbenchOverviewHistoryPoint[];
}

/** Inputs of one overview history summary. */
export interface WorkbenchOverviewHistoryInput extends WorkbenchOverviewHistoryQuery {
  readonly samples: readonly WorkbenchOverviewSample[];
  readonly total: number;
  readonly dropped: number;
}

function delta(current: number, previous: number | null): number {
  if (previous === null) return 0;
  return current >= previous ? current - previous : 0;
}

const OVERVIEW_HISTORY_GAUGES = [
  'requests',
  'queries',
  'rows',
  'errors',
  'pendingApprovals',
] as const;

type OverviewHistoryGauge = (typeof OVERVIEW_HISTORY_GAUGES)[number];

interface OverviewHistoryBucket {
  last: WorkbenchOverviewHistoryPoint;
  samples: number;
  deltaRequests: number;
  deltaQueries: number;
  deltaRows: number;
  sum: Record<OverviewHistoryGauge, number>;
  min: Record<OverviewHistoryGauge, number>;
  max: Record<OverviewHistoryGauge, number>;
  values: Record<OverviewHistoryGauge, number[]>;
  sketches: Record<OverviewHistoryGauge, WorkbenchOverviewDDSketch> | null;
}

function bucketGauge(
  bucket: OverviewHistoryBucket,
  aggregate: WorkbenchOverviewHistoryAggregate,
  gauge: OverviewHistoryGauge,
  quantiles: WorkbenchOverviewHistoryQuantileMode,
): number {
  if (aggregate === 'avg') {
    return Math.round((bucket.sum[gauge] / bucket.samples) * 100) / 100;
  }
  if (aggregate === 'min') return bucket.min[gauge];
  if (aggregate === 'max') return bucket.max[gauge];
  if (aggregate === 'p50' || aggregate === 'p95' || aggregate === 'p99') {
    const quantile = WORKBENCH_OVERVIEW_HISTORY_PERCENTILES[aggregate];
    if (bucket.sketches !== null) return bucket.sketches[gauge].quantile(quantile);
    return workbenchOverviewHistoryPercentile(bucket.values[gauge], quantile);
  }
  return bucket.last[gauge];
}

function overviewHistoryRate(deltaValue: number, elapsedMs: number): number {
  if (elapsedMs <= 0) return 0;
  return Math.round((deltaValue / (elapsedMs / 1000)) * 100) / 100;
}

function withOverviewHistoryRates(
  points: readonly WorkbenchOverviewHistoryPoint[],
): WorkbenchOverviewHistoryPoint[] {
  const rated: WorkbenchOverviewHistoryPoint[] = [];
  let previousAt: number | null = null;
  for (const point of points) {
    const elapsedMs = previousAt === null ? 0 : point.at - previousAt;
    rated.push(
      Object.freeze({
        ...point,
        rates: Object.freeze({
          requests: overviewHistoryRate(point.deltas.requests, elapsedMs),
          queries: overviewHistoryRate(point.deltas.queries, elapsedMs),
          rows: overviewHistoryRate(point.deltas.rows, elapsedMs),
        }),
      }),
    );
    previousAt = point.at;
  }
  return rated;
}

function finishBucket(
  bucket: OverviewHistoryBucket,
  aggregate: WorkbenchOverviewHistoryAggregate,
  quantiles: WorkbenchOverviewHistoryQuantileMode,
): WorkbenchOverviewHistoryPoint {
  return Object.freeze({
    at: bucket.last.at,
    samples: bucket.samples,
    requests: bucketGauge(bucket, aggregate, 'requests', quantiles),
    queries: bucketGauge(bucket, aggregate, 'queries', quantiles),
    rows: bucketGauge(bucket, aggregate, 'rows', quantiles),
    errors: bucketGauge(bucket, aggregate, 'errors', quantiles),
    pendingApprovals: bucketGauge(bucket, aggregate, 'pendingApprovals', quantiles),
    deltas: Object.freeze({
      requests: bucket.deltaRequests,
      queries: bucket.deltaQueries,
      rows: bucket.deltaRows,
    }),
    rates: Object.freeze({ requests: 0, queries: 0, rows: 0 }),
  });
}

function createHistoryBucket(
  point: WorkbenchOverviewHistoryPoint,
  quantiles: WorkbenchOverviewHistoryQuantileMode,
): OverviewHistoryBucket {
  const sum = {} as Record<OverviewHistoryGauge, number>;
  const min = {} as Record<OverviewHistoryGauge, number>;
  const max = {} as Record<OverviewHistoryGauge, number>;
  const values = {} as Record<OverviewHistoryGauge, number[]>;
  const sketches =
    quantiles === 'sketch' ? ({} as Record<OverviewHistoryGauge, WorkbenchOverviewDDSketch>) : null;
  for (const gauge of OVERVIEW_HISTORY_GAUGES) {
    sum[gauge] = point[gauge];
    min[gauge] = point[gauge];
    max[gauge] = point[gauge];
    if (sketches !== null) {
      sketches[gauge] = new WorkbenchOverviewDDSketch().add(point[gauge]);
      values[gauge] = [];
    } else {
      values[gauge] = [point[gauge]];
    }
  }
  return {
    last: point,
    samples: 1,
    deltaRequests: point.deltas.requests,
    deltaQueries: point.deltas.queries,
    deltaRows: point.deltas.rows,
    sum,
    min,
    max,
    values,
    sketches,
  };
}

function aggregateOverviewHistoryPoints(
  points: readonly WorkbenchOverviewHistoryPoint[],
  step: number,
  aggregate: WorkbenchOverviewHistoryAggregate,
  quantiles: WorkbenchOverviewHistoryQuantileMode,
): WorkbenchOverviewHistoryPoint[] {
  const aggregated: WorkbenchOverviewHistoryPoint[] = [];
  let bucketKey: number | null = null;
  let bucket: OverviewHistoryBucket | null = null;
  for (const point of points) {
    const key = Math.floor(point.at / step);
    if (bucket === null || key !== bucketKey) {
      if (bucket !== null) aggregated.push(finishBucket(bucket, aggregate, quantiles));
      bucketKey = key;
      bucket = createHistoryBucket(point, quantiles);
      continue;
    }
    bucket.last = point;
    bucket.samples += 1;
    bucket.deltaRequests += point.deltas.requests;
    bucket.deltaQueries += point.deltas.queries;
    bucket.deltaRows += point.deltas.rows;
    for (const gauge of OVERVIEW_HISTORY_GAUGES) {
      bucket.sum[gauge] += point[gauge];
      bucket.min[gauge] = Math.min(bucket.min[gauge], point[gauge]);
      bucket.max[gauge] = Math.max(bucket.max[gauge], point[gauge]);
      if (bucket.sketches !== null) bucket.sketches[gauge].add(point[gauge]);
      else bucket.values[gauge].push(point[gauge]);
    }
  }
  if (bucket !== null) aggregated.push(finishBucket(bucket, aggregate, quantiles));
  return aggregated;
}

/**
 * Summarize retained overview samples into a bounded, frozen series. Samples
 * outside the inclusive `since`/`until` bounds are excluded before the
 * optional exclusive `before` cursor and the most recent `limit` points are
 * kept, so a long-running node always returns its newest observations and
 * clients can walk older pages with `nextBefore`. `matched` counts the
 * `since`/`until` matches only and is unaffected by the cursor or limit.
 * Deltas are clamped at zero because a restarted node resets its in-process
 * counters; the first point of a page has zero deltas.
 */
export function summarizeWorkbenchOverviewHistory(
  input: WorkbenchOverviewHistoryInput,
): WorkbenchOverviewHistory {
  const limit = input.limit ?? DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT;
  const since = input.since ?? null;
  const until = input.until ?? null;
  const step = input.step ?? null;
  const before = input.before ?? null;
  if (before !== null && (!Number.isSafeInteger(before) || before < 0)) {
    throw new RangeError('before must be a non-negative integer epoch millisecond cursor');
  }
  if (
    step !== null &&
    (!Number.isSafeInteger(step) ||
      step < MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS ||
      step > MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS)
  ) {
    throw new RangeError(
      `step must be an integer between ${MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS} and ${MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS}`,
    );
  }
  const aggregate = input.aggregate ?? 'last';
  if (!(WORKBENCH_OVERVIEW_HISTORY_AGGREGATES as readonly string[]).includes(aggregate)) {
    throw new RangeError(
      `aggregate must be one of ${WORKBENCH_OVERVIEW_HISTORY_AGGREGATES.join(', ')}`,
    );
  }
  const quantiles = input.quantiles ?? 'exact';
  if (!(WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES as readonly string[]).includes(quantiles)) {
    throw new RangeError(
      `quantiles must be one of ${WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES.join(', ')}`,
    );
  }
  const filtered = input.samples.filter(
    (sample) =>
      (since === null || sample.at >= since) && (until === null || sample.at <= until),
  );
  const eligible =
    before === null ? filtered : filtered.filter((sample) => sample.at < before);
  const selected = eligible.slice(-limit);
  const nextBefore =
    selected.length > 0 && eligible.length > selected.length ? selected[0]!.at : null;
  const points: WorkbenchOverviewHistoryPoint[] = [];
  let previous: WorkbenchOverviewHistoryPoint | null = null;
  for (const sample of selected) {
    const overview = sample.overview;
    const point: WorkbenchOverviewHistoryPoint = Object.freeze({
      at: sample.at,
      samples: 1,
      requests: overview.requests.total,
      queries: overview.queries.total,
      rows: overview.queries.rows,
      errors: overview.queries.error,
      pendingApprovals: overview.extensions.approvalsPending,
      deltas: Object.freeze({
        requests: delta(overview.requests.total, previous === null ? null : previous.requests),
        queries: delta(overview.queries.total, previous === null ? null : previous.queries),
        rows: delta(overview.queries.rows, previous === null ? null : previous.rows),
      }),
      rates: Object.freeze({ requests: 0, queries: 0, rows: 0 }),
    });
    points.push(point);
    previous = point;
  }
  const output =
    step === null ? points : aggregateOverviewHistoryPoints(points, step, aggregate, quantiles);
  return Object.freeze({
    total: input.total,
    dropped: input.dropped,
    matched: filtered.length,
    truncated: selected.length < input.total,
    nextBefore,
    query: Object.freeze({ limit, since, until, step, aggregate, quantiles, before }),
    points: Object.freeze(withOverviewHistoryRates(output)),
  });
}

/** One configured peer's overview history collected for a cluster series. */
export interface WorkbenchClusterPeerHistory {
  readonly peerId: string;
  readonly ok: boolean;
  readonly history: WorkbenchOverviewHistory | null;
  readonly error: string | null;
  readonly latencyMs: number;
}

/** Per-node accounting row in a merged cluster overview history. */
export interface WorkbenchClusterHistoryNode {
  readonly peerId: string;
  readonly scope: 'local' | 'peer';
  readonly ok: boolean;
  readonly points: number;
  readonly total: number;
  readonly dropped: number;
  readonly error: string | null;
  readonly latencyMs: number;
}

/** Aggregate accounting of a merged cluster overview history. */
export interface WorkbenchClusterHistorySummary {
  readonly nodes: number;
  readonly reachable: number;
  readonly failed: number;
  /** Points returned after bounds, limit and optional bucketing. */
  readonly points: number;
  /** Merged in-bound timeline points before the point limit. */
  readonly matched: number;
  /** Retained samples evicted by reachable node rings. */
  readonly dropped: number;
  readonly truncated: boolean;
  /**
   * Exclusive cursor for merged points older than this page, or `null` when
   * no older merged point exists. Pass it back as `before` to load older pages.
   */
  readonly nextBefore: number | null;
}

/** Cluster-scoped merged overview history. */
export interface WorkbenchClusterHistory {
  readonly scope: 'cluster';
  readonly nodeId: string | null;
  readonly nodes: readonly WorkbenchClusterHistoryNode[];
  readonly summary: WorkbenchClusterHistorySummary;
  readonly query: WorkbenchOverviewHistory['query'];
  readonly points: readonly WorkbenchOverviewHistoryPoint[];
}

function historyGauge(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('expected non-negative number');
  }
  return value;
}

function historyNullableEpoch(value: unknown): number | null {
  if (value === null) return null;
  return overviewCount(value);
}

function historyNullableStep(value: unknown): number | null {
  if (value === null) return null;
  const step = overviewCount(value);
  if (
    step < MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS ||
    step > MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS
  ) {
    throw new TypeError('step out of range');
  }
  return step;
}

/**
 * Validate and freeze one untrusted history document received from a peer.
 * Extra fields are ignored so mixed-version peers can add fields; malformed
 * documents return `null` instead of fabricating a series.
 */
export function parseWorkbenchOverviewHistory(value: unknown): WorkbenchOverviewHistory | null {
  try {
    const root = overviewRecord(value);
    const total = overviewCount(root['total']);
    const dropped = overviewCount(root['dropped']);
    const matched = overviewCount(root['matched']);
    if (dropped > total || matched > total) return null;
    if (typeof root['truncated'] !== 'boolean') return null;
    const truncated = root['truncated'];
    const query = overviewRecord(root['query']);
    const limit = overviewCount(query['limit']);
    if (limit < 1 || limit > MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT) return null;
    const since = historyNullableEpoch(query['since']);
    const until = historyNullableEpoch(query['until']);
    if (since !== null && until !== null && since > until) return null;
    const before = query['before'] === undefined ? null : historyNullableEpoch(query['before']);
    const step = historyNullableStep(query['step']);
    const rawAggregate = query['aggregate'];
    if (
      typeof rawAggregate !== 'string' ||
      !(WORKBENCH_OVERVIEW_HISTORY_AGGREGATES as readonly string[]).includes(rawAggregate)
    ) {
      return null;
    }
    const aggregate = rawAggregate as WorkbenchOverviewHistoryAggregate;
    const rawQuantiles = query['quantiles'];
    if (
      rawQuantiles !== undefined &&
      (typeof rawQuantiles !== 'string' ||
        !(WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES as readonly string[]).includes(rawQuantiles))
    ) {
      return null;
    }
    const quantiles: WorkbenchOverviewHistoryQuantileMode =
      rawQuantiles === undefined ? 'exact' : (rawQuantiles as WorkbenchOverviewHistoryQuantileMode);
    const rawPoints = root['points'];
    if (!Array.isArray(rawPoints) || rawPoints.length > limit || rawPoints.length > matched) {
      return null;
    }
    const points: WorkbenchOverviewHistoryPoint[] = [];
    let previousAt = -1;
    for (const rawPoint of rawPoints) {
      const point = overviewRecord(rawPoint);
      const at = overviewCount(point['at']);
      if (at < previousAt) return null;
      previousAt = at;
      const samples = overviewCount(point['samples']);
      if (samples < 1) return null;
      const deltas = overviewRecord(point['deltas']);
      const rates = overviewRecord(point['rates']);
      points.push(
        Object.freeze({
          at,
          samples,
          requests: historyGauge(point['requests']),
          queries: historyGauge(point['queries']),
          rows: historyGauge(point['rows']),
          errors: historyGauge(point['errors']),
          pendingApprovals: historyGauge(point['pendingApprovals']),
          deltas: Object.freeze({
            requests: overviewCount(deltas['requests']),
            queries: overviewCount(deltas['queries']),
            rows: overviewCount(deltas['rows']),
          }),
          rates: Object.freeze({
            requests: historyGauge(rates['requests']),
            queries: historyGauge(rates['queries']),
            rows: historyGauge(rates['rows']),
          }),
        }),
      );
    }
    const nextBefore =
      root['nextBefore'] === undefined ? null : historyNullableEpoch(root['nextBefore']);
    if (nextBefore !== null) {
      if (points.length === 0) return null;
      if (nextBefore > points[0]!.at) return null;
    }
    return Object.freeze({
      total,
      dropped,
      matched,
      truncated,
      nextBefore,
      query: Object.freeze({ limit, since, until, step, aggregate, quantiles, before }),
      points: Object.freeze(points),
    });
  } catch {
    return null;
  }
}

function collapseHistoryPoints(
  points: readonly WorkbenchOverviewHistoryPoint[],
): ClusterTimelinePoint[] {
  const collapsed: ClusterTimelinePoint[] = [];
  for (const point of points) {
    const last = collapsed[collapsed.length - 1];
    if (last !== undefined && last.at === point.at) {
      collapsed[collapsed.length - 1] = {
        at: point.at,
        samples: last.samples + point.samples,
        requests: point.requests,
        queries: point.queries,
        rows: point.rows,
        errors: point.errors,
        pendingApprovals: point.pendingApprovals,
      };
    } else {
      collapsed.push({
        at: point.at,
        samples: point.samples,
        requests: point.requests,
        queries: point.queries,
        rows: point.rows,
        errors: point.errors,
        pendingApprovals: point.pendingApprovals,
      });
    }
  }
  return collapsed;
}

interface ClusterTimelinePoint {
  readonly at: number;
  readonly samples: number;
  readonly requests: number;
  readonly queries: number;
  readonly rows: number;
  readonly errors: number;
  readonly pendingApprovals: number;
}

/** Inputs of one cluster overview history merge. */
export interface WorkbenchClusterHistoryInput {
  readonly nodeId: string | null;
  readonly local: WorkbenchOverviewHistory;
  readonly peers: readonly WorkbenchClusterPeerHistory[];
  readonly query?: WorkbenchOverviewHistoryQuery;
}

/**
 * Merge the local overview history with reachable peers into one fleet series.
 * Retained points from every reachable node are unioned on their timestamps;
 * each timestamp carries forward the latest point of every node that has one
 * at or before it, so gauge sums describe the fleet at that instant. Deltas
 * are recomputed between returned points with the same clamping rule as the
 * local projection, and rates follow the same per-second normalization.
 * Failed peers stay listed as accounting rows and never contribute points.
 */
export function summarizeWorkbenchClusterHistory(
  input: WorkbenchClusterHistoryInput,
): WorkbenchClusterHistory {
  const query = input.query ?? {};
  const limit = query.limit ?? DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT) {
    throw new RangeError(
      `limit must be an integer between 1 and ${MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT}`,
    );
  }
  const since = query.since ?? null;
  const until = query.until ?? null;
  if (since !== null && until !== null && since > until) {
    throw new RangeError('since must not be greater than until');
  }
  const before = query.before ?? null;
  if (before !== null && (!Number.isSafeInteger(before) || before < 0)) {
    throw new RangeError('before must be a non-negative integer epoch millisecond cursor');
  }
  const step = query.step ?? null;
  if (
    step !== null &&
    (!Number.isSafeInteger(step) ||
      step < MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS ||
      step > MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS)
  ) {
    throw new RangeError(
      `step must be an integer between ${MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS} and ${MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS}`,
    );
  }
  const aggregate = query.aggregate ?? 'last';
  if (!(WORKBENCH_OVERVIEW_HISTORY_AGGREGATES as readonly string[]).includes(aggregate)) {
    throw new RangeError(
      `aggregate must be one of ${WORKBENCH_OVERVIEW_HISTORY_AGGREGATES.join(', ')}`,
    );
  }
  const quantiles = query.quantiles ?? 'exact';
  if (!(WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES as readonly string[]).includes(quantiles)) {
    throw new RangeError(
      `quantiles must be one of ${WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES.join(', ')}`,
    );
  }
  const inBounds = (at: number): boolean =>
    (since === null || at >= since) && (until === null || at <= until);
  const contributors: WorkbenchOverviewHistory[] = [input.local];
  const nodes: WorkbenchClusterHistoryNode[] = [];
  let reachable = 1;
  let failed = 0;
  let dropped = input.local.dropped;
  let sourceTruncated =
    input.local.nextBefore !== null ||
    (input.local.query.before === null && input.local.truncated);
  nodes.push(
    Object.freeze({
      peerId: input.nodeId ?? 'local',
      scope: 'local' as const,
      ok: true,
      points: input.local.points.filter((point) => inBounds(point.at)).length,
      total: input.local.total,
      dropped: input.local.dropped,
      error: null,
      latencyMs: 0,
    }),
  );
  for (const peer of input.peers) {
    const history = peer.ok && peer.history !== null ? peer.history : null;
    if (history !== null) {
      reachable += 1;
      dropped += history.dropped;
      sourceTruncated =
        sourceTruncated ||
        history.nextBefore !== null ||
        (history.query.before === null && history.truncated);
      contributors.push(history);
    } else {
      failed += 1;
    }
    nodes.push(
      Object.freeze({
        peerId: peer.peerId,
        scope: 'peer' as const,
        ok: history !== null,
        points:
          history === null
            ? 0
            : history.points.filter((point) => inBounds(point.at)).length,
        total: history === null ? 0 : history.total,
        dropped: history === null ? 0 : history.dropped,
        error: peer.error,
        latencyMs: peer.latencyMs,
      }),
    );
  }
  const series = contributors.map((history) =>
    collapseHistoryPoints(history.points.filter((point) => inBounds(point.at))),
  );
  const timestamps: number[] = [];
  for (const points of series) {
    for (const point of points) timestamps.push(point.at);
  }
  timestamps.sort((left, right) => left - right);
  const timeline: ClusterTimelinePoint[] = [];
  const cursors = series.map(() => 0);
  let previousAt: number | null = null;
  for (const at of timestamps) {
    if (previousAt === at) continue;
    previousAt = at;
    let samples = 0;
    let requests = 0;
    let queries = 0;
    let rows = 0;
    let errors = 0;
    let pendingApprovals = 0;
    for (let index = 0; index < series.length; index += 1) {
      const points = series[index]!;
      let cursor = cursors[index]!;
      while (cursor + 1 < points.length && points[cursor + 1]!.at <= at) cursor += 1;
      cursors[index] = cursor;
      const current = points[cursor];
      if (current === undefined || current.at > at) continue;
      if (current.at === at) samples += current.samples;
      requests += current.requests;
      queries += current.queries;
      rows += current.rows;
      errors += current.errors;
      pendingApprovals += current.pendingApprovals;
    }
    timeline.push({ at, samples, requests, queries, rows, errors, pendingApprovals });
  }
  const matched = timeline.length;
  const eligible =
    before === null ? timeline : timeline.filter((entry) => entry.at < before);
  const limited = eligible.slice(-limit);
  const nextBefore =
    limited.length > 0 && eligible.length > limited.length ? limited[0]!.at : null;
  const points: WorkbenchOverviewHistoryPoint[] = [];
  let previous: WorkbenchOverviewHistoryPoint | null = null;
  for (const entry of limited) {
    const point: WorkbenchOverviewHistoryPoint = Object.freeze({
      at: entry.at,
      samples: entry.samples,
      requests: entry.requests,
      queries: entry.queries,
      rows: entry.rows,
      errors: entry.errors,
      pendingApprovals: entry.pendingApprovals,
      deltas: Object.freeze({
        requests: delta(entry.requests, previous === null ? null : previous.requests),
        queries: delta(entry.queries, previous === null ? null : previous.queries),
        rows: delta(entry.rows, previous === null ? null : previous.rows),
      }),
      rates: Object.freeze({ requests: 0, queries: 0, rows: 0 }),
    });
    points.push(point);
    previous = point;
  }
  const output =
    step === null ? points : aggregateOverviewHistoryPoints(points, step, aggregate, quantiles);
  const rated = withOverviewHistoryRates(output);
  return Object.freeze({
    scope: 'cluster',
    nodeId: input.nodeId,
    nodes: Object.freeze(nodes),
    summary: Object.freeze({
      nodes: 1 + input.peers.length,
      reachable,
      failed,
      points: rated.length,
      matched,
      dropped,
      truncated: limited.length < matched || sourceTruncated,
      nextBefore,
    }),
    query: Object.freeze({ limit, since, until, step, aggregate, quantiles, before }),
    points: Object.freeze(rated),
  });
}
