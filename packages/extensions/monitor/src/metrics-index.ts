import {
  matcherAccepts,
  type PromqlExpr,
  type PromqlMatcher,
  type PromqlSelectorExpr,
} from './promql.ts';
import {
  compareText,
  rowsToPromqlSeries,
  type PromqlSeries,
} from './promql-eval.ts';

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
    for (const matcher of selector.matchers) {
      if (matcher.op !== '=' || matcher.value === '') continue;
      const list = this.#postings.get(matcher.name)?.get(matcher.value);
      if (list === undefined) return [];
      if (candidate === null || list.length < candidate.length) candidate = list;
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
    return out;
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
