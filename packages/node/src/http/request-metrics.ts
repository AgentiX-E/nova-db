/**
 * In-process HTTP request metrics for the unified scrape endpoint.
 *
 * Every handled request increments a counter labelled by method, matched route
 * pattern and response status code, and records its duration in one histogram
 * labelled by method and matched route pattern. The route pattern comes from
 * the router (`GET /tables/:table`), so label cardinality stays bounded by the
 * route table instead of the request path. Metrics live only in memory for the
 * lifetime of the server; `GET /metrics` itself is not counted so repeated
 * scrapes stay comparable.
 */

/** Default Prometheus histogram buckets in seconds. */
export const HTTP_REQUEST_DURATION_BUCKETS_SECONDS: readonly number[] = Object.freeze([
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
]);

/** One request counter series. */
export interface HttpRequestCount {
  readonly method: string;
  readonly route: string;
  readonly status: string;
  readonly count: number;
}

/** One request duration histogram series. */
export interface HttpRequestDuration {
  readonly method: string;
  readonly route: string;
  /** Number of observations (`_count`). */
  readonly count: number;
  /** Sum of observed durations in seconds (`_sum`). */
  readonly sumSeconds: number;
  /** Cumulative counts per bucket boundary, in `HTTP_REQUEST_DURATION_BUCKETS_SECONDS` order. */
  readonly buckets: readonly number[];
}

/** Frozen snapshot of the in-process request metrics. */
export interface HttpRequestMetricsSnapshot {
  readonly requests: readonly HttpRequestCount[];
  readonly durations: readonly HttpRequestDuration[];
}

/** Empty snapshot used before any request is handled. */
export const EMPTY_HTTP_REQUEST_METRICS: HttpRequestMetricsSnapshot = Object.freeze({
  requests: Object.freeze([]),
  durations: Object.freeze([]),
});

interface MutableCount {
  readonly method: string;
  readonly route: string;
  readonly status: string;
  count: number;
}

interface MutableDuration {
  readonly method: string;
  readonly route: string;
  count: number;
  sumSeconds: number;
  readonly buckets: number[];
}

function escapeLabelValue(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n');
}

function roundSeconds(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function requestSeriesKey(entry: HttpRequestCount): string {
  return `${entry.method}\u0000${entry.route}\u0000${entry.status}`;
}

function durationSeriesKey(entry: { readonly method: string; readonly route: string }): string {
  return `${entry.method}\u0000${entry.route}`;
}

/** In-memory request counter and duration histogram store. */
export class HttpRequestMetrics {
  readonly #buckets: readonly number[];
  readonly #requests = new Map<string, MutableCount>();
  readonly #durations = new Map<string, MutableDuration>();

  constructor(buckets: readonly number[] = HTTP_REQUEST_DURATION_BUCKETS_SECONDS) {
    this.#buckets = buckets;
  }

  /** Record one handled request; `durationMs` is wall time in milliseconds. */
  observe(method: string, route: string, status: number, durationMs: number): void {
    const statusLabel = String(status);
    const countKey = `${method}\u0000${route}\u0000${statusLabel}`;
    const existingCount = this.#requests.get(countKey);
    if (existingCount === undefined) {
      this.#requests.set(countKey, { method, route, status: statusLabel, count: 1 });
    } else {
      existingCount.count += 1;
    }
    const seconds = Math.max(0, durationMs) / 1000;
    const durationKey = `${method}\u0000${route}`;
    let duration = this.#durations.get(durationKey);
    if (duration === undefined) {
      duration = {
        method,
        route,
        count: 0,
        sumSeconds: 0,
        buckets: this.#buckets.map(() => 0),
      };
      this.#durations.set(durationKey, duration);
    }
    duration.count += 1;
    duration.sumSeconds += seconds;
    for (let index = 0; index < this.#buckets.length; index += 1) {
      if (seconds <= this.#buckets[index]!) duration.buckets[index] = duration.buckets[index]! + 1;
    }
  }

  /** Frozen snapshot sorted by method, route and status. */
  snapshot(): HttpRequestMetricsSnapshot {
    const requests = [...this.#requests.values()]
      .sort((left, right) => requestSeriesKey(left).localeCompare(requestSeriesKey(right)))
      .map((entry) =>
        Object.freeze({
          method: entry.method,
          route: entry.route,
          status: entry.status,
          count: entry.count,
        }),
      );
    const durations = [...this.#durations.values()]
      .sort((left, right) => durationSeriesKey(left).localeCompare(durationSeriesKey(right)))
      .map((entry) =>
        Object.freeze({
          method: entry.method,
          route: entry.route,
          count: entry.count,
          sumSeconds: roundSeconds(entry.sumSeconds),
          buckets: Object.freeze(entry.buckets.slice()),
        }),
      );
    return Object.freeze({
      requests: Object.freeze(requests),
      durations: Object.freeze(durations),
    });
  }
}

/**
 * Render a request metrics snapshot in the Prometheus text exposition format.
 * Counters and histograms always emit their family headers; the document ends
 * with a newline as required by the format.
 */
export function formatHttpRequestMetricsPrometheus(
  snapshot: HttpRequestMetricsSnapshot,
): string {
  const lines = [
    '# HELP novadb_http_requests_total Total HTTP requests handled by method, matched route and status code.',
    '# TYPE novadb_http_requests_total counter',
  ];
  for (const entry of snapshot.requests) {
    lines.push(
      `novadb_http_requests_total{method="${escapeLabelValue(entry.method)}",route="${escapeLabelValue(entry.route)}",status="${escapeLabelValue(entry.status)}"} ${entry.count}`,
    );
  }
  lines.push(
    '# HELP novadb_http_request_duration_seconds HTTP request duration in seconds.',
    '# TYPE novadb_http_request_duration_seconds histogram',
  );
  for (const entry of snapshot.durations) {
    const labels = `method="${escapeLabelValue(entry.method)}",route="${escapeLabelValue(entry.route)}"`;
    for (let index = 0; index < HTTP_REQUEST_DURATION_BUCKETS_SECONDS.length; index += 1) {
      lines.push(
        `novadb_http_request_duration_seconds_bucket{${labels},le="${HTTP_REQUEST_DURATION_BUCKETS_SECONDS[index]}"} ${entry.buckets[index] ?? 0}`,
      );
    }
    lines.push(
      `novadb_http_request_duration_seconds_bucket{${labels},le="+Inf"} ${entry.count}`,
      `novadb_http_request_duration_seconds_sum{${labels}} ${entry.sumSeconds}`,
      `novadb_http_request_duration_seconds_count{${labels}} ${entry.count}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
