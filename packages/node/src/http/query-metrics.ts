/**
 * In-process query execution metrics for the unified scrape endpoint.
 *
 * Every observed query increments a counter labelled by language and outcome
 * (`ok` or `error`), records its execution duration in one histogram per
 * language and adds the rows it returned to a per-language counter. Languages
 * are the bounded query languages the engine accepts plus `unknown` for a
 * request whose language could not be determined. Metrics live only in memory
 * for the lifetime of the server.
 */
import {
  DEFAULT_DURATION_BUCKETS_SECONDS,
  DurationHistogram,
  type DurationHistogramSnapshot,
} from './duration-histogram.ts';
import { escapePrometheusLabelValue } from './prometheus.ts';

/** Bucket upper bounds in seconds of the query duration histogram. */
export const QUERY_DURATION_BUCKETS_SECONDS: readonly number[] = DEFAULT_DURATION_BUCKETS_SECONDS;

/** Closed set of query outcomes counted per language. */
export const QUERY_OUTCOMES = ['ok', 'error'] as const;

export type QueryOutcome = (typeof QUERY_OUTCOMES)[number];

/** One query request counter series. */
export interface QueryCount {
  readonly lang: string;
  readonly outcome: QueryOutcome;
  readonly count: number;
}

/** One query duration histogram series. */
export interface QueryDuration extends DurationHistogramSnapshot {
  readonly lang: string;
}

/** Rows returned by successful queries of one language. */
export interface QueryRows {
  readonly lang: string;
  readonly rows: number;
}

/** Frozen snapshot of the in-process query metrics. */
export interface QueryMetricsSnapshot {
  readonly requests: readonly QueryCount[];
  readonly durations: readonly QueryDuration[];
  readonly rows: readonly QueryRows[];
}

/** Empty snapshot used before any query is observed. */
export const EMPTY_QUERY_METRICS: QueryMetricsSnapshot = Object.freeze({
  requests: Object.freeze([]),
  durations: Object.freeze([]),
  rows: Object.freeze([]),
});

interface MutableQueryCount {
  readonly lang: string;
  readonly outcome: QueryOutcome;
  count: number;
}

/** In-memory query counter, duration histogram and row counter store. */
export class QueryMetrics {
  readonly #buckets: readonly number[];
  readonly #requests = new Map<string, MutableQueryCount>();
  readonly #durations = new Map<string, DurationHistogram>();
  readonly #rows = new Map<string, number>();

  constructor(buckets: readonly number[] = QUERY_DURATION_BUCKETS_SECONDS) {
    this.#buckets = buckets;
  }

  /**
   * Record one observed query; `durationMs` is wall time in milliseconds and
   * `rows` is the number of rows returned by a successful query.
   */
  observe(lang: string, outcome: QueryOutcome, durationMs: number, rows = 0): void {
    const key = `${lang}\u0000${outcome}`;
    const existing = this.#requests.get(key);
    if (existing === undefined) {
      this.#requests.set(key, { lang, outcome, count: 1 });
    } else {
      existing.count += 1;
    }
    let histogram = this.#durations.get(lang);
    if (histogram === undefined) {
      histogram = new DurationHistogram(this.#buckets);
      this.#durations.set(lang, histogram);
    }
    histogram.observe(durationMs);
    if (outcome === 'ok') {
      this.#rows.set(lang, (this.#rows.get(lang) ?? 0) + rows);
    }
  }

  /** Frozen snapshot sorted by language and outcome. */
  snapshot(): QueryMetricsSnapshot {
    const requests = [...this.#requests.values()]
      .sort((left, right) => `${left.lang}\u0000${left.outcome}`.localeCompare(`${right.lang}\u0000${right.outcome}`))
      .map((entry) =>
        Object.freeze({ lang: entry.lang, outcome: entry.outcome, count: entry.count }),
      );
    const durations = [...this.#durations.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([lang, histogram]) => {
        const observed = histogram.snapshot();
        return Object.freeze({
          lang,
          count: observed.count,
          sumSeconds: observed.sumSeconds,
          buckets: observed.buckets,
        });
      });
    const rows = [...this.#rows.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([lang, count]) => Object.freeze({ lang, rows: count }));
    return Object.freeze({
      requests: Object.freeze(requests),
      durations: Object.freeze(durations),
      rows: Object.freeze(rows),
    });
  }
}

/**
 * Render a query metrics snapshot in the Prometheus text exposition format.
 * Every family emits its headers even when no query was observed; the
 * document ends with a newline as required by the format.
 */
export function formatQueryMetricsPrometheus(snapshot: QueryMetricsSnapshot): string {
  const lines = [
    '# HELP novadb_query_requests_total Total observed queries by query language and outcome.',
    '# TYPE novadb_query_requests_total counter',
  ];
  for (const entry of snapshot.requests) {
    lines.push(
      `novadb_query_requests_total{lang="${escapePrometheusLabelValue(entry.lang)}",outcome="${entry.outcome}"} ${entry.count}`,
    );
  }
  lines.push(
    '# HELP novadb_query_duration_seconds Query execution duration in seconds.',
    '# TYPE novadb_query_duration_seconds histogram',
  );
  for (const entry of snapshot.durations) {
    const labels = `lang="${escapePrometheusLabelValue(entry.lang)}"`;
    for (let index = 0; index < QUERY_DURATION_BUCKETS_SECONDS.length; index += 1) {
      lines.push(
        `novadb_query_duration_seconds_bucket{${labels},le="${QUERY_DURATION_BUCKETS_SECONDS[index]}"} ${entry.buckets[index]!}`,
      );
    }
    lines.push(
      `novadb_query_duration_seconds_bucket{${labels},le="+Inf"} ${entry.count}`,
      `novadb_query_duration_seconds_sum{${labels}} ${entry.sumSeconds}`,
      `novadb_query_duration_seconds_count{${labels}} ${entry.count}`,
    );
  }
  lines.push(
    '# HELP novadb_query_rows_total Total rows returned by successful queries.',
    '# TYPE novadb_query_rows_total counter',
  );
  for (const entry of snapshot.rows) {
    lines.push(
      `novadb_query_rows_total{lang="${escapePrometheusLabelValue(entry.lang)}"} ${entry.rows}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
