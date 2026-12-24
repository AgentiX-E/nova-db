import {
  PROMQL_LOOKBACK_MS,
  matcherAccepts,
  type PromqlAggregateOp,
  type PromqlExpr,
  type PromqlMatcher,
  type PromqlSelectorExpr,
} from './promql.ts';
import {
  compareText,
  evaluatePromql,
  rowsToPromqlSeries,
  type PromqlInstantSample,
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

/** Rightmost sample at or before `endMs`, or null when it falls outside the lookback window. */
function latestSampleInWindow(
  samples: readonly PromqlSample[],
  endMs: number,
  minMs: number,
): PromqlSample | null {
  let low = 0;
  let high = samples.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (samples[middle]!.timestampMs <= endMs) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (found < 0) return null;
  const sample = samples[found]!;
  return sample.timestampMs > minMs ? sample : null;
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
 * Immutable inverted index over one tenant's `obs_metrics` rows. Series are
 * grouped once (sorted labels, sorted samples) and postings map every label
 * value to the series that carry it, so selector matching can start from the
 * smallest equality posting list instead of scanning the whole table.
 */
export class MetricsIndex {
  readonly #series: readonly PromqlSeries[];
  readonly #postings: ReadonlyMap<string, ReadonlyMap<string, readonly number[]>>;
  readonly #labelNames: readonly string[];
  readonly #sampleCount: number;
  readonly #allIndices: readonly number[];

  constructor(series: readonly PromqlSeries[]) {
    this.#series = series;
    this.#sampleCount = series.reduce((total, entry) => total + entry.samples.length, 0);
    const postings = new Map<string, Map<string, number[]>>();
    const names = new Set<string>();
    for (let index = 0; index < series.length; index += 1) {
      const labels = series[index]!.labels;
      for (const [name, value] of Object.entries(labels)) {
        names.add(name);
        let values = postings.get(name);
        if (values === undefined) {
          values = new Map<string, number[]>();
          postings.set(name, values);
        }
        let list = values.get(value);
        if (list === undefined) {
          list = [];
          values.set(value, list);
        }
        list.push(index);
      }
    }
    this.#postings = postings;
    this.#labelNames = [...names].sort(compareText);
    this.#allIndices = series.map((_, index) => index);
  }

  static fromRows(rows: readonly Readonly<Record<string, unknown>>[]): MetricsIndex {
    return new MetricsIndex(rowsToPromqlSeries(rows));
  }

  get seriesCount(): number {
    return this.#series.length;
  }

  get sampleCount(): number {
    return this.#sampleCount;
  }

  allSeries(): readonly PromqlSeries[] {
    return this.#series;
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
    let candidate: readonly number[] | null = null;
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
      if (candidate === null || list.length < candidate.length) candidate = list;
    }
    if (!needsFiltering && equalityCount === 1) {
      // The single equality matcher resolved its posting list in the loop above.
      return candidate as readonly number[];
    }
    const base = candidate ?? this.#allIndices;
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

  /**
   * Evaluate an ungrouped scalar aggregation directly over selector postings
   * and per-series sample columns. This skips building one labeled vector
   * sample per series (and sorting them) for the common `count(selector)` or
   * `sum(selector)` instant query; every other expression falls back to the
   * shared evaluator over the candidate series.
   */
  query(
    expr: PromqlExpr,
    evalTimeMs: number,
    bounds: PromqlQueryBounds = { startMs: evalTimeMs, endMs: evalTimeMs },
  ): PromqlValue {
    if (
      expr.kind === 'aggregate' &&
      expr.grouping === null &&
      expr.param === null &&
      PUSHABLE_AGGREGATIONS.has(expr.op) &&
      expr.arg.kind === 'selector' &&
      expr.arg.rangeMs === null
    ) {
      return this.#evaluateAggregate(expr.op, expr.arg, evalTimeMs, bounds);
    }
    return evaluatePromql(expr, this.candidates(expr), evalTimeMs, bounds);
  }

  #evaluateAggregate(
    op: PromqlAggregateOp,
    selector: PromqlSelectorExpr,
    evalTimeMs: number,
    bounds: PromqlQueryBounds,
  ): PromqlValue {
    const endMs = anchorMsFor(selector, evalTimeMs, bounds) - selector.offsetMs;
    const minMs = endMs - PROMQL_LOOKBACK_MS;
    const indices = this.#matchIndices(selector);
    let count = 0;
    let sum = 0;
    let minimum = 0;
    let maximum = 0;
    let mean = 0;
    let m2 = 0;
    for (const index of indices) {
      const samples = this.#series[index]!.samples;
      let value: number;
      if (samples.length === 1) {
        const timestampMs = samples[0]!.timestampMs;
        if (timestampMs > endMs || timestampMs <= minMs) continue;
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
    const pushable = op as PushableAggregation;
    let aggregated: number;
    switch (pushable) {
      case 'count':
        aggregated = count;
        break;
      case 'sum':
        aggregated = sum;
        break;
      case 'avg':
        aggregated = sum / count;
        break;
      case 'min':
        aggregated = minimum;
        break;
      case 'max':
        aggregated = maximum;
        break;
      case 'group':
        aggregated = 1;
        break;
      case 'stddev':
        aggregated = Math.sqrt(m2 / count);
        break;
      case 'stdvar':
        aggregated = m2 / count;
        break;
    }
    const sample: PromqlInstantSample = { labels: {}, value: aggregated };
    return { kind: 'vector', samples: [sample] };
  }

  /** Series matching one selector, in canonical series order. */
  match(selector: PromqlSelectorExpr): readonly PromqlSeries[] {
    const indices = this.#matchIndices(selector);
    if (indices.length === this.#series.length) return this.#series;
    return indices.map((index) => this.#series[index]!);
  }

  /**
   * Union of series matching any selector. An empty selector list means the
   * caller asked for the whole tenant, which keeps `labels` and `series`
   * endpoints consistent with the unfiltered row path.
   */
  matchAny(selectors: readonly PromqlSelectorExpr[]): readonly PromqlSeries[] {
    if (selectors.length === 0) return this.#series;
    const chosen = new Set<number>();
    for (const selector of selectors) {
      for (const index of this.#matchIndices(selector)) chosen.add(index);
    }
    return [...chosen].sort((left, right) => left - right).map((index) => this.#series[index]!);
  }

  /** Narrow an expression to the union of every selector it contains. */
  candidates(expr: PromqlExpr): readonly PromqlSeries[] {
    const selectors: PromqlSelectorExpr[] = [];
    collectSelectors(expr, selectors);
    return this.matchAny(selectors);
  }
}
