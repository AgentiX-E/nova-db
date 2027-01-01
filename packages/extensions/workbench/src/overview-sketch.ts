/**
 * Bounded-memory streaming quantile sketch for Workbench overview history.
 *
 * A relative-error DDSketch (Masson, Rim & Lee, 2019) maps every positive
 * observation to an integer bucket `ceil(log_gamma(value))` with
 * `gamma = (1 + alpha) / (1 - alpha)`. Each bucket is represented by
 * `2 * gamma^k / (gamma + 1)`, whose relative error against any value in the
 * bucket is at most `alpha`. Zero is counted separately so gauges that drop to
 * zero stay exact. The sketch never retains raw samples: memory is bounded by
 * the number of occupied buckets in a fixed index range, merging two sketches
 * is a single linear pass over bucket counts, and a quantile is a rank scan in
 * ascending bucket order. The class is immutable from the caller's point of
 * view only in the sense that samples are folded in place; the persisted
 * document shape is validated strictly.
 */

/** Default relative accuracy guarantee of overview history sketches. */
export const WORKBENCH_OVERVIEW_SKETCH_ALPHA = 0.01;

/** Smallest accepted relative accuracy guarantee. */
export const MIN_WORKBENCH_OVERVIEW_SKETCH_ALPHA = 0.0001;

/** Largest accepted relative accuracy guarantee. */
export const MAX_WORKBENCH_OVERVIEW_SKETCH_ALPHA = 0.5;

/**
 * Absolute bucket index bound. The representable positive range at the
 * default alpha is roughly `[gamma^-4096, gamma^4096]`, far beyond any gauge
 * count a node can observe while keeping memory strictly bounded.
 */
export const MAX_WORKBENCH_OVERVIEW_SKETCH_BUCKET_INDEX = 4096;

/** Persisted form of one sketch. */
export interface WorkbenchOverviewSketchDocument {
  readonly alpha: number;
  readonly count: number;
  readonly zeroCount: number;
  readonly buckets: readonly (readonly [number, number])[];
}

function checkAlpha(alpha: number): number {
  if (
    !Number.isFinite(alpha) ||
    alpha < MIN_WORKBENCH_OVERVIEW_SKETCH_ALPHA ||
    alpha > MAX_WORKBENCH_OVERVIEW_SKETCH_ALPHA
  ) {
    throw new RangeError(
      `alpha must be a finite number between ${MIN_WORKBENCH_OVERVIEW_SKETCH_ALPHA} and ${MAX_WORKBENCH_OVERVIEW_SKETCH_ALPHA}`,
    );
  }
  return alpha;
}

function checkQuantile(quantile: number): number {
  if (!Number.isFinite(quantile) || quantile <= 0 || quantile > 1) {
    throw new RangeError('quantile must be greater than 0 and at most 1');
  }
  return quantile;
}

/** Streaming relative-error quantile sketch with bounded bucket memory. */
export class WorkbenchOverviewDDSketch {
  readonly alpha: number;
  readonly #gamma: number;
  readonly #logGamma: number;
  readonly #buckets: Map<number, number>;
  #count = 0;
  #zeroCount = 0;

  constructor(alpha: number = WORKBENCH_OVERVIEW_SKETCH_ALPHA) {
    this.alpha = checkAlpha(alpha);
    this.#gamma = (1 + this.alpha) / (1 - this.alpha);
    this.#logGamma = Math.log(this.#gamma);
    this.#buckets = new Map<number, number>();
  }

  /** Total number of folded observations, including zeros. */
  get count(): number {
    return this.#count;
  }

  /** Number of zero observations. */
  get zeroCount(): number {
    return this.#zeroCount;
  }

  /** Number of distinct occupied positive buckets. */
  get buckets(): number {
    return this.#buckets.size;
  }

  /** Fold one non-negative finite observation into the sketch. */
  add(value: number): this {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError('sketch values must be finite and non-negative');
    }
    if (value === 0) {
      this.#zeroCount += 1;
      this.#count += 1;
      return this;
    }
    const index = Math.ceil(Math.log(value) / this.#logGamma);
    if (Math.abs(index) > MAX_WORKBENCH_OVERVIEW_SKETCH_BUCKET_INDEX) {
      throw new RangeError('sketch value exceeds the bounded bucket range');
    }
    this.#buckets.set(index, (this.#buckets.get(index) ?? 0) + 1);
    this.#count += 1;
    return this;
  }

  /** Fold every observation of another sketch with the same alpha. */
  merge(other: WorkbenchOverviewDDSketch): this {
    if (other.alpha !== this.alpha) {
      throw new RangeError('sketch alpha mismatch');
    }
    this.#count += other.#count;
    this.#zeroCount += other.#zeroCount;
    for (const [index, count] of other.#buckets) {
      this.#buckets.set(index, (this.#buckets.get(index) ?? 0) + count);
    }
    return this;
  }

  /**
   * Approximate quantile with the same rank convention as the exact
   * nearest-rank percentile: rank `ceil(quantile * count) - 1` in ascending
   * sample order. Empty sketches yield `0`; quantiles outside `(0, 1]` raise
   * `RangeError`. Every non-zero result is within `alpha` relative error of the
   * exact value.
   */
  #representative(index: number): number {
    return (2 * this.#gamma ** index) / (this.#gamma + 1);
  }

  quantile(quantile: number): number {
    const q = checkQuantile(quantile);
    if (this.#count === 0) return 0;
    const rank = Math.ceil(q * this.#count) - 1;
    if (rank < this.#zeroCount) return 0;
    let remaining = rank - this.#zeroCount;
    const indexes = [...this.#buckets.keys()].sort((left, right) => left - right);
    let tail = 0;
    for (const index of indexes) {
      tail = this.#representative(index);
      const count = this.#buckets.get(index)!;
      if (remaining < count) break;
      remaining -= count;
    }
    return tail;
  }

  /** Snapshot as a strictly validated document; buckets are sorted ascending. */
  toDocument(): WorkbenchOverviewSketchDocument {
    const buckets: (readonly [number, number])[] = [...this.#buckets.entries()].sort(
      (left, right) => left[0] - right[0],
    );
    return Object.freeze({
      alpha: this.alpha,
      count: this.#count,
      zeroCount: this.#zeroCount,
      buckets: Object.freeze(buckets.map((entry) => Object.freeze([entry[0], entry[1]] as const))),
    });
  }

  /** Rebuild a sketch from an untrusted document; malformed input yields `null`. */
  static fromDocument(value: unknown): WorkbenchOverviewDDSketch | null {
    if (typeof value !== 'object' || value === null) return null;
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== 'alpha' && key !== 'count' && key !== 'zeroCount' && key !== 'buckets') {
        return null;
      }
    }
    const alpha = record['alpha'];
    const count = record['count'];
    const zeroCount = record['zeroCount'];
    const rawBuckets = record['buckets'];
    if (
      typeof alpha !== 'number' ||
      typeof count !== 'number' ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      typeof zeroCount !== 'number' ||
      !Number.isSafeInteger(zeroCount) ||
      zeroCount < 0 ||
      zeroCount > count ||
      !Array.isArray(rawBuckets) ||
      rawBuckets.length > (MAX_WORKBENCH_OVERVIEW_SKETCH_BUCKET_INDEX + 1) * 2
    ) {
      return null;
    }
    let sketch: WorkbenchOverviewDDSketch;
    try {
      sketch = new WorkbenchOverviewDDSketch(alpha);
    } catch {
      return null;
    }
    let previousIndex = Number.NEGATIVE_INFINITY;
    let stored = 0;
    for (const rawBucket of rawBuckets) {
      if (!Array.isArray(rawBucket) || rawBucket.length !== 2) return null;
      const index = rawBucket[0];
      const bucketCount = rawBucket[1];
      if (
        typeof index !== 'number' ||
        !Number.isSafeInteger(index) ||
        Math.abs(index) > MAX_WORKBENCH_OVERVIEW_SKETCH_BUCKET_INDEX ||
        index <= previousIndex ||
        typeof bucketCount !== 'number' ||
        !Number.isSafeInteger(bucketCount) ||
        bucketCount < 1
      ) {
        return null;
      }
      previousIndex = index;
      stored += bucketCount;
      if (stored + zeroCount > count) return null;
      sketch.#buckets.set(index, bucketCount);
    }
    if (stored + zeroCount !== count) return null;
    sketch.#count = count;
    sketch.#zeroCount = zeroCount;
    return sketch;
  }
}
