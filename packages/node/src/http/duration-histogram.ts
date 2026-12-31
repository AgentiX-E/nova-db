/**
 * In-process duration histogram shared by the latency metrics.
 *
 * Buckets are cumulative: an observation is counted in every bucket whose
 * upper bound is at least the observed duration in seconds. The snapshot
 * rounds the sum to microseconds so repeated scrapes stay comparable.
 */

/** Default Prometheus histogram bucket upper bounds in seconds. */
export const DEFAULT_DURATION_BUCKETS_SECONDS: readonly number[] = Object.freeze([
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
]);

/** Frozen view of one observed duration histogram. */
export interface DurationHistogramSnapshot {
  /** Number of observations (`_count`). */
  readonly count: number;
  /** Sum of observed durations in seconds (`_sum`). */
  readonly sumSeconds: number;
  /** Cumulative counts per bucket boundary in configured order. */
  readonly buckets: readonly number[];
}

function roundSeconds(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** One cumulative duration histogram with fixed bucket boundaries. */
export class DurationHistogram {
  readonly #bounds: readonly number[];
  readonly #counts: number[];
  #count = 0;
  #sumSeconds = 0;

  constructor(bounds: readonly number[] = DEFAULT_DURATION_BUCKETS_SECONDS) {
    this.#bounds = bounds;
    this.#counts = bounds.map(() => 0);
  }

  /** Record one observation; `durationMs` is wall time in milliseconds. */
  observe(durationMs: number): void {
    const seconds = Math.max(0, durationMs) / 1000;
    this.#count += 1;
    this.#sumSeconds += seconds;
    for (let index = 0; index < this.#bounds.length; index += 1) {
      if (seconds <= this.#bounds[index]!) this.#counts[index] = this.#counts[index]! + 1;
    }
  }

  /** Frozen cumulative snapshot of every observation so far. */
  snapshot(): DurationHistogramSnapshot {
    return Object.freeze({
      count: this.#count,
      sumSeconds: roundSeconds(this.#sumSeconds),
      buckets: Object.freeze(this.#counts.slice()),
    });
  }
}
