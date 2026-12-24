import {
  PROMQL_LOOKBACK_MS,
  matcherAccepts,
  type PromqlAggregateOp,
  type PromqlExpr,
  type PromqlGrouping,
  type PromqlMatcher,
  type PromqlSelectorExpr,
} from './promql.ts';
import {
  compareText,
  evaluatePromql,
  groupLabels,
  labelsKey,
  promqlRowEntry,
  rowsToPromqlSeries,
  sortInstantSamples,
  type PromqlInstantSample,
  type PromqlLabels,
  type PromqlQueryBounds,
  type PromqlSample,
  type PromqlSeries,
  type PromqlValue,
} from './promql-eval.ts';

type PushableAggregation = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'group' | 'stddev' | 'stdvar';

const PUSHABLE_AGGREGATIONS = new Set<PromqlAggregateOp>([
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'group',
  'stddev',
  'stdvar',
]);

interface IndexedSeries {
  readonly key: string;
  readonly labels: PromqlLabels;
  readonly samples: PromqlSample[];
  minTimestampMs: number;
  maxTimestampMs: number;
  sortKey: string | null;
}

/** Inclusive timestamp interval used to prune series before scanning samples. */
export interface MetricTimeRange {
  readonly startMs: number;
  readonly endMs: number;
}

interface AggregateBucket {
  readonly labels: PromqlLabels;
  sum: number;
  count: number;
  minimum: number;
  maximum: number;
  mean: number;
  m2: number;
}

interface PushdownAggregate {
  readonly op: PushableAggregation;
  readonly selector: PromqlSelectorExpr;
  readonly grouping: PromqlGrouping | null;
}

function pushdownAggregate(expr: PromqlExpr): PushdownAggregate | null {
  if (
    expr.kind === 'aggregate' &&
    expr.param === null &&
    PUSHABLE_AGGREGATIONS.has(expr.op) &&
    expr.arg.kind === 'selector' &&
    expr.arg.rangeMs === null
  ) {
    return { op: expr.op as PushableAggregation, selector: expr.arg, grouping: expr.grouping };
  }
  return null;
}

/** Rightmost sample at or before `endMs`, or null when it falls outside the lookback window. */
function latestSampleInWindow(
  samples: readonly PromqlSample[],
  endMs: number,
  minMs: number,
): PromqlSample | null {
  // Callers prune series whose minimum timestamp is after `endMs`, so the
  // first sample is always at or before the evaluation time.
  let low = 0;
  let high = samples.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (samples[middle]!.timestampMs <= endMs) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  const sample = samples[found]!;
  return sample.timestampMs > minMs ? sample : null;
}

/** Value of the latest sample in the instant lookback window, or null when absent. */
function latestValue(
  samples: readonly PromqlSample[],
  endMs: number,
  minMs: number,
): number | null {
  if (samples.length === 1) return samples[0]!.value;
  const sample = latestSampleInWindow(samples, endMs, minMs);
  return sample === null ? null : sample.value;
}

/** Insert a sample keeping the series sorted by timestamp (stable for equal timestamps). */
function insertSample(samples: PromqlSample[], sample: PromqlSample): void {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples[middle]!.timestampMs <= sample.timestampMs) low = middle + 1;
    else high = middle;
  }
  if (low === samples.length) samples.push(sample);
  else samples.splice(low, 0, sample);
}

function createBucket(labels: PromqlLabels, value: number): AggregateBucket {
  return {
    labels,
    sum: value,
    count: 1,
    minimum: value,
    maximum: value,
    mean: value,
    m2: Number.isFinite(value) ? 0 : Number.NaN,
  };
}

function addToBucket(bucket: AggregateBucket, value: number): void {
  bucket.sum += value;
  bucket.count += 1;
  if (value < bucket.minimum) bucket.minimum = value;
  if (value > bucket.maximum) bucket.maximum = value;
  const delta = value - bucket.mean;
  bucket.mean += delta / bucket.count;
  bucket.m2 += delta * (value - bucket.mean);
}

function aggregateValue(op: PushableAggregation, bucket: AggregateBucket): number {
  switch (op) {
    case 'count':
      return bucket.count;
    case 'sum':
      return bucket.sum;
    case 'avg':
      return bucket.sum / bucket.count;
    case 'min':
      return bucket.minimum;
    case 'max':
      return bucket.maximum;
    case 'group':
      return 1;
    case 'stddev':
      return Math.sqrt(bucket.m2 / bucket.count);
    case 'stdvar':
      return bucket.m2 / bucket.count;
  }
}

function anchorMsFor(
  selector: PromqlSelectorExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): number {
  const at = selector.at;
  if (at === null) return evalTimeMs;
  switch (at.kind) {
    case 'timestamp':
      return at.timestampMs;
    case 'start':
      return bounds.startMs;
    case 'end':
      return bounds.endMs;
  }
}

function seriesIdentity(labels: PromqlLabels): string {
  const keys = Object.keys(labels);
  let sorted = true;
  for (let index = 1; index < keys.length; index += 1) {
    if (keys[index - 1]! > keys[index]!) {
      sorted = false;
      break;
    }
  }
  if (!sorted) keys.sort();
  let key = '';
  for (const name of keys) {
    const value = labels[name]!;
    key += `${name.length}:${name}=${value.length}:${value};`;
  }
  return key;
}

function postingCount(posting: number | readonly number[]): number {
  return typeof posting === 'number' ? 1 : posting.length;
}

function isUniversalNameMatcher(matcher: PromqlMatcher): boolean {
  return (
    matcher.name === '__name__' &&
    matcher.op === '=~' &&
    (matcher.value === '.+' || matcher.value === '.*')
  );
}

function collectSelectors(node: unknown, out: PromqlSelectorExpr[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectSelectors(item, out);
    return;
  }
  if (typeof node !== 'object' || node === null || node instanceof RegExp) return;
  const record = node as Record<string, unknown>;
  if (record['kind'] === 'selector') {
    out.push(record as unknown as PromqlSelectorExpr);
    return;
  }
  for (const value of Object.values(record)) collectSelectors(value, out);
}

/**
 * Inverted index over one tenant's `obs_metrics` rows. Series are grouped once
 * (sorted labels, sorted samples) and postings map every label value to the
 * series that carry it, so selector matching can start from the smallest
 * equality posting list instead of scanning the whole table. The index is a
 * single-writer cache: `insertRows` appends rows for series created after the
 * build, while overwrites and deletes require rebuilding a fresh index.
 */
export class MetricsIndex {
  readonly #series: IndexedSeries[] = [];
  readonly #seriesByKey = new Map<string, number>();
  readonly #postings = new Map<string, Map<string, number | number[]>>();
  readonly #labelNames: string[] = [];
  readonly #allIndices: number[] = [];
  #sorted: number[] | null = null;
  #sampleCount = 0;

  constructor(series: readonly PromqlSeries[]) {
    for (const entry of series) this.#addSeries(entry.labels, entry.samples);
  }

  static fromRows(rows: readonly Readonly<Record<string, unknown>>[]): MetricsIndex {
    return new MetricsIndex(rowsToPromqlSeries(rows));
  }

  /**
   * Append rows that were inserted after this index was built. Samples for an
   * existing series merge in timestamp order, so the observable result matches
   * rebuilding from all rows. Overwrites and deletes must use a fresh index.
   */
  insertRows(rows: readonly Readonly<Record<string, unknown>>[]): void {
    for (const row of rows) {
      const entry = promqlRowEntry(row);
      if (entry === null) continue;
      this.#addSeries(entry.labels, [{ timestampMs: entry.timestampMs, value: entry.value }]);
    }
  }

  #addSeries(labels: PromqlLabels, samples: readonly PromqlSample[]): void {
    const key = seriesIdentity(labels);
    const existing = this.#seriesByKey.get(key);
    if (existing === undefined) {
      const id = this.#series.length;
      const copy = [...samples].sort((left, right) => left.timestampMs - right.timestampMs);
      const minTimestampMs = copy.length === 0 ? Number.POSITIVE_INFINITY : copy[0]!.timestampMs;
      const maxTimestampMs = copy.length === 0 ? Number.NEGATIVE_INFINITY : copy[copy.length - 1]!.timestampMs;
      this.#series.push({
        key,
        labels,
        samples: copy,
        minTimestampMs,
        maxTimestampMs,
        sortKey: null,
      });
      this.#seriesByKey.set(key, id);
      this.#allIndices.push(id);
      this.#indexLabels(id, labels);
      this.#sorted = null;
      this.#sampleCount += copy.length;
      return;
    }
    const entry = this.#series[existing]!;
    for (const sample of samples) {
      insertSample(entry.samples, sample);
      if (sample.timestampMs < entry.minTimestampMs) entry.minTimestampMs = sample.timestampMs;
      if (sample.timestampMs > entry.maxTimestampMs) entry.maxTimestampMs = sample.timestampMs;
    }
    this.#sampleCount += samples.length;
  }

  #indexLabels(id: number, labels: PromqlLabels): void {
    for (const name of Object.keys(labels)) {
      let values = this.#postings.get(name);
      if (values === undefined) {
        values = new Map<string, number | number[]>();
        this.#postings.set(name, values);
        let at = this.#labelNames.length;
        while (at > 0 && compareText(this.#labelNames[at - 1]!, name) > 0) at -= 1;
        this.#labelNames.splice(at, 0, name);
      }
      const value = labels[name]!;
      const list = values.get(value);
      if (list === undefined) values.set(value, id);
      else if (typeof list === 'number') values.set(value, [list, id]);
      else list.push(id);
    }
  }

  get seriesCount(): number {
    return this.#series.length;
  }

  get sampleCount(): number {
    return this.#sampleCount;
  }

  #sortKey(entry: IndexedSeries): string {
    if (entry.sortKey === null) entry.sortKey = labelsKey(entry.labels);
    return entry.sortKey;
  }

  #sortedSeries(): readonly PromqlSeries[] {
    if (this.#sorted === null) {
      const sortKeys = new Array<string>(this.#series.length);
      for (let index = 0; index < this.#series.length; index += 1) {
        sortKeys[index] = this.#sortKey(this.#series[index]!);
      }
      this.#sorted = this.#allIndices
        .slice()
        .sort((left, right) => compareText(sortKeys[left]!, sortKeys[right]!));
    }
    return this.#sorted.map((index) => this.#series[index]!);
  }

  #orderedSeries(indices: readonly number[]): readonly PromqlSeries[] {
    if (indices.length === this.#series.length) return this.#sortedSeries();
    const sortKeys = new Map<number, string>();
    for (const index of indices) sortKeys.set(index, this.#sortKey(this.#series[index]!));
    return indices
      .slice()
      .sort((left, right) =>
        compareText(sortKeys.get(left)!, sortKeys.get(right)!),
      )
      .map((index) => this.#series[index]!);
  }

  allSeries(): readonly PromqlSeries[] {
    return this.#sortedSeries();
  }

  labelNames(): readonly string[] {
    return this.#labelNames;
  }

  labelValues(name: string): readonly string[] {
    const values = this.#postings.get(name);
    if (values === undefined) return [];
    return [...values.keys()].sort(compareText);
  }

  #matchIndices(selector: PromqlSelectorExpr): readonly number[] {
    let candidate: number | readonly number[] | null = null;
    let equalityCount = 0;
    let needsFiltering = false;
    for (const matcher of selector.matchers) {
      if (isUniversalNameMatcher(matcher)) continue;
      if (matcher.op === '=' && matcher.value !== '') {
        equalityCount += 1;
      } else {
        needsFiltering = true;
      }
      if (matcher.op !== '=' || matcher.value === '') continue;
      const list = this.#postings.get(matcher.name)?.get(matcher.value);
      if (list === undefined) return [];
      if (candidate === null || postingCount(list) < postingCount(candidate)) candidate = list;
    }
    if (!needsFiltering && equalityCount === 1) {
      // The single equality matcher resolved its posting list in the loop above.
      return typeof candidate === 'number' ? [candidate] : (candidate as readonly number[]);
    }
    const base: readonly number[] =
      candidate === null
        ? this.#allIndices
        : typeof candidate === 'number'
          ? [candidate]
          : candidate;
    const out: number[] = [];
    for (const index of base) {
      const labels = this.#series[index]!.labels;
      let accepted = true;
      for (const matcher of selector.matchers) {
        if (isUniversalNameMatcher(matcher)) continue;
        if (!matcherAccepts(matcher, labels[matcher.name] ?? '')) {
          accepted = false;
          break;
        }
      }
      if (accepted) out.push(index);
    }
    if (candidate === null && out.length === this.#series.length) return this.#allIndices;
    return out;
  }

  /** True when `query` can evaluate this expression without materializing series. */
  canEvaluateDirectly(expr: PromqlExpr): boolean {
    return pushdownAggregate(expr) !== null;
  }

  /**
   * Evaluate an ungrouped or `by`/`without` grouped scalar aggregation directly
   * over selector postings and per-series sample columns, and fall back to the
   * shared evaluator over candidate series for every other expression. The
   * pushdown skips building one labeled vector sample per series (and sorting
   * it) for common instant and range queries.
   */
  query(
    expr: PromqlExpr,
    evalTimeMs: number,
    bounds: PromqlQueryBounds = { startMs: evalTimeMs, endMs: evalTimeMs },
  ): PromqlValue {
    const pushdown = pushdownAggregate(expr);
    if (pushdown !== null) {
      return this.#evaluateAggregate(
        pushdown.op,
        pushdown.selector,
        pushdown.grouping,
        evalTimeMs,
        bounds,
      );
    }
    return evaluatePromql(expr, this.candidates(expr), evalTimeMs, bounds);
  }

  #evaluateAggregate(
    op: PushableAggregation,
    selector: PromqlSelectorExpr,
    grouping: PromqlGrouping | null,
    evalTimeMs: number,
    bounds: PromqlQueryBounds,
  ): PromqlValue {
    const endMs = anchorMsFor(selector, evalTimeMs, bounds) - selector.offsetMs;
    const minMs = endMs - PROMQL_LOOKBACK_MS;
    const indices = this.#matchIndices(selector);
    if (grouping === null) {
      let count = 0;
      let sum = 0;
      let minimum = 0;
      let maximum = 0;
      let mean = 0;
      let m2 = 0;
      for (const index of indices) {
        const entry = this.#series[index]!;
        if (entry.maxTimestampMs <= minMs || entry.minTimestampMs > endMs) continue;
        const samples = entry.samples;
        let value: number;
        if (samples.length === 1) {
          value = samples[0]!.value;
        } else {
          const sample = latestSampleInWindow(samples, endMs, minMs);
          if (sample === null) continue;
          value = sample.value;
        }
        if (count === 0) {
          sum = value;
          minimum = value;
          maximum = value;
          mean = value;
          m2 = Number.isFinite(value) ? 0 : Number.NaN;
          count = 1;
          continue;
        }
        sum += value;
        count += 1;
        if (value < minimum) minimum = value;
        if (value > maximum) maximum = value;
        const delta = value - mean;
        mean += delta / count;
        m2 += delta * (value - mean);
      }
      if (count === 0) return { kind: 'vector', samples: [] };
      const bucket: AggregateBucket = {
        labels: {},
        sum,
        count,
        minimum,
        maximum,
        mean,
        m2,
      };
      return {
        kind: 'vector',
        samples: [{ labels: bucket.labels, value: aggregateValue(op, bucket) }],
      };
    }
    const buckets = new Map<string, AggregateBucket>();
    for (const index of indices) {
      const entry = this.#series[index]!;
      if (entry.maxTimestampMs <= minMs || entry.minTimestampMs > endMs) continue;
      const value = latestValue(entry.samples, endMs, minMs);
      if (value === null) continue;
      const labels = groupLabels(entry.labels, grouping);
      const key = labelsKey(labels);
      const bucket = buckets.get(key);
      if (bucket === undefined) buckets.set(key, createBucket(labels, value));
      else addToBucket(bucket, value);
    }
    const samples: PromqlInstantSample[] = [];
    for (const bucket of buckets.values()) {
      samples.push({ labels: bucket.labels, value: aggregateValue(op, bucket) });
    }
    return { kind: 'vector', samples: sortInstantSamples(samples) };
  }

  /** Series matching one selector, in canonical series order. */
  match(selector: PromqlSelectorExpr, range?: MetricTimeRange): readonly PromqlSeries[] {
    return this.#orderedSeries(this.#withinTimeRange(this.#matchIndices(selector), range));
  }

  /**
   * Union of series matching any selector. An empty selector list means the
   * caller asked for the whole tenant, which keeps `labels` and `series`
   * endpoints consistent with the unfiltered row path.
   */
  matchAny(
    selectors: readonly PromqlSelectorExpr[],
    range?: MetricTimeRange,
  ): readonly PromqlSeries[] {
    if (selectors.length === 0) {
      if (range === undefined) return this.#sortedSeries();
      return this.#orderedSeries(this.#withinTimeRange(this.#allIndices, range));
    }
    const chosen = new Set<number>();
    for (const selector of selectors) {
      for (const index of this.#matchIndices(selector)) chosen.add(index);
    }
    return this.#orderedSeries(this.#withinTimeRange([...chosen], range));
  }

  #withinTimeRange(indices: readonly number[], range: MetricTimeRange | undefined): readonly number[] {
    if (range === undefined) return indices;
    const out: number[] = [];
    for (const index of indices) {
      const entry = this.#series[index]!;
      if (entry.maxTimestampMs >= range.startMs && entry.minTimestampMs <= range.endMs) {
        out.push(index);
      }
    }
    return out;
  }

  /** Narrow an expression to the union of every selector it contains. */
  candidates(expr: PromqlExpr): readonly PromqlSeries[] {
    const selectors: PromqlSelectorExpr[] = [];
    collectSelectors(expr, selectors);
    return this.matchAny(selectors);
  }
}
