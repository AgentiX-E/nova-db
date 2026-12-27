import {
  PROMQL_LOOKBACK_MS,
  PROMQL_MAX_RANGE_POINTS,
  PROMQL_RANGE_FUNCTIONS,
  badPromql,
  selectorMatches,
  type PromqlAggregateExpr,
  type PromqlArithmeticOp,
  type PromqlAggregateOp,
  type PromqlAtModifier,
  type PromqlBinaryExpr,
  type PromqlBinaryOp,
  type PromqlCallExpr,
  type PromqlComparisonOp,
  type PromqlDateFunction,
  type PromqlExpr,
  type PromqlFunction,
  type PromqlGroupModifier,
  type PromqlGrouping,
  type PromqlLabelJoinExpr,
  type PromqlLabelReplaceExpr,
  type PromqlMatchingMode,
  type PromqlMathFunction,
  type PromqlRangeFunction,
  type PromqlSelectorExpr,
  type PromqlSetExpr,
  type PromqlSetMatching,
  type PromqlSetOp,
  type PromqlSubqueryExpr,
  type PromqlUnaryExpr,
  type PromqlVectorMatching,
} from './promql.ts';

/** Evaluation range bounds used by the `@ start()` and `@ end()` modifiers. */
export interface PromqlQueryBounds {
  readonly startMs: number;
  readonly endMs: number;
}

export type PromqlLabels = Readonly<Record<string, string>>;

export interface PromqlSample {
  readonly timestampMs: number;
  readonly value: number;
}

export interface PromqlSeries {
  readonly labels: PromqlLabels;
  readonly samples: readonly PromqlSample[];
}

export interface PromqlInstantSample {
  readonly labels: PromqlLabels;
  readonly value: number;
}

export type PromqlValue =
  | { readonly kind: 'scalar'; readonly value: number }
  | { readonly kind: 'vector'; readonly samples: readonly PromqlInstantSample[] }
  | {
      readonly kind: 'matrix';
      readonly series: readonly PromqlSeries[];
      readonly windowMs: number;
      readonly endMs: number;
    };

/** Return a copy of the label map with keys in lexicographic order. */
export function sortLabels(labels: Readonly<Record<string, string>>): PromqlLabels {
  const out: Record<string, string> = {};
  for (const key of Object.keys(labels).sort()) out[key] = labels[key]!;
  return out;
}

/** Canonical identity of a label set, independent of insertion order. */
export function labelsKey(labels: PromqlLabels): string {
  const entries = Object.keys(labels)
    .sort()
    .map((key): readonly [string, string] => [key, labels[key]!]);
  return JSON.stringify(entries);
}

export function dropName(labels: PromqlLabels): PromqlLabels {
  const out: Record<string, string> = {};
  for (const key of Object.keys(labels)) {
    if (key === '__name__') continue;
    out[key] = labels[key]!;
  }
  return out;
}

/** Upper bound and cumulative count of one classic histogram bucket. */
export interface PromqlHistogramBucket {
  readonly upperBound: number;
  readonly count: number;
}

/**
 * Parse a classic histogram `le` label into its numeric bound. Infinity bounds
 * accept the Go spellings (`+Inf`, `Inf`, `Infinity`, `-Inf`, `-Infinity`),
 * finite bounds must be plain decimal numbers; anything else returns `null` so
 * the sample is ignored as a bucket.
 */
export function parseHistogramBucketBound(raw: string): number | null {
  const lower = raw.toLowerCase();
  if (lower === '+inf' || lower === 'inf' || lower === '+infinity' || lower === 'infinity') {
    return Number.POSITIVE_INFINITY;
  }
  if (lower === '-inf' || lower === '-infinity') return Number.NEGATIVE_INFINITY;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * Quantile of one classic histogram from cumulative bucket counts, following
 * Prometheus' bucket interpolation: sort and coalesce duplicate upper bounds,
 * force monotonic counts, require a `+Inf` bucket and linearly interpolate
 * inside the bucket that holds `quantile * observations`. A NaN quantile is
 * NaN, `quantile < 0` is `-Inf` and `quantile > 1` is `+Inf`; missing, empty,
 * non-finite or non-monotonic-only inputs without observations return NaN.
 */
export function histogramBucketQuantile(
  quantile: number,
  buckets: readonly PromqlHistogramBucket[],
): number {
  if (Number.isNaN(quantile)) return NaN;
  if (quantile < 0) return Number.NEGATIVE_INFINITY;
  if (quantile > 1) return Number.POSITIVE_INFINITY;
  if (buckets.length === 0) return NaN;
  for (const bucket of buckets) {
    if (Number.isNaN(bucket.upperBound) || !Number.isFinite(bucket.count)) return NaN;
  }
  const sorted = [...buckets].sort((left, right) => left.upperBound - right.upperBound);
  const bounds: number[] = [];
  const counts: number[] = [];
  for (const bucket of sorted) {
    const last = bounds.length - 1;
    if (last >= 0 && bounds[last] === bucket.upperBound) {
      counts[last] = counts[last]! + bucket.count;
      continue;
    }
    bounds.push(bucket.upperBound);
    counts.push(bucket.count);
  }
  if (bounds[bounds.length - 1] !== Number.POSITIVE_INFINITY) return NaN;
  if (bounds.length < 2) return NaN;
  let previous = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < counts.length; index += 1) {
    if (counts[index]! < previous) counts[index] = previous;
    previous = counts[index]!;
  }
  const observations = counts[counts.length - 1]!;
  if (observations <= 0) return NaN;
  let rank = quantile * observations;
  let index = 0;
  while (index < counts.length - 1 && counts[index]! < rank) index += 1;
  if (index === counts.length - 1) return bounds[bounds.length - 2]!;
  if (index === 0 && bounds[0]! <= 0) return bounds[0]!;
  let bucketStart = 0;
  let bucketCount = counts[0]!;
  if (index > 0) {
    bucketStart = bounds[index - 1]!;
    bucketCount = counts[index]! - counts[index - 1]!;
    rank -= counts[index - 1]!;
  }
  if (bucketCount <= 0) return NaN;
  return bucketStart + (bounds[index]! - bucketStart) * (rank / bucketCount);
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const nanos = BigInt(value);
  if (nanos > 9_223_372_036_854_775_807n) return null;
  return Number(nanos / 1_000_000n);
}

function sampleValue(raw: unknown): number | null | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return undefined;
  if (raw === 'NaN') return Number.NaN;
  if (raw === '+Inf') return Number.POSITIVE_INFINITY;
  if (raw === '-Inf') return Number.NEGATIVE_INFINITY;
  if (raw === 'StaleNaN') return null;
  return undefined;
}

function attributeLabelValue(raw: unknown): string | null {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : null;
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  return null;
}

/** Canonical identity and sample decoded from one `obs_metrics` row. */
export interface PromqlRowEntry {
  readonly key: string;
  readonly labels: PromqlLabels;
  readonly timestampMs: number;
  readonly value: number;
}

/**
 * Decode a single `obs_metrics` row (name, value, nanosecond timestamp,
 * attributes) into its canonical series identity and sample. Malformed rows
 * return null so row-based and incremental index paths agree exactly.
 */
export function promqlRowEntry(row: Readonly<Record<string, unknown>>): PromqlRowEntry | null {
  const name = row['name'];
  if (typeof name !== 'string' || name.length === 0) return null;
  const value = sampleValue(row['value']);
  if (value === null || value === undefined) return null;
  const timestampMs = parseTimestampMs(row['timestamp']);
  if (timestampMs === null) return null;
  const pairs: Array<readonly [string, string]> = [['__name__', name]];
  const attributes = row['attributes'];
  if (typeof attributes === 'object' && attributes !== null && !Array.isArray(attributes)) {
    for (const [key, raw] of Object.entries(attributes as Record<string, unknown>)) {
      if (key === '__name__' || key.length === 0) continue;
      const text = attributeLabelValue(raw);
      if (text === null) continue;
      pairs.push([key, text]);
    }
  }
  pairs.sort(([left], [right]) => compareText(left, right));
  const labels: Record<string, string> = {};
  for (const [key, text] of pairs) labels[key] = text;
  return { key: JSON.stringify(pairs), labels, timestampMs, value };
}

/**
 * Convert `obs_metrics` rows into queryable series. Malformed rows are skipped
 * instead of failing a query.
 */
export function rowsToPromqlSeries(
  rows: readonly Readonly<Record<string, unknown>>[],
): readonly PromqlSeries[] {
  const buckets = new Map<string, { labels: PromqlLabels; samples: PromqlSample[] }>();
  for (const row of rows) {
    const entry = promqlRowEntry(row);
    if (entry === null) continue;
    let bucket = buckets.get(entry.key);
    if (bucket === undefined) {
      bucket = { labels: entry.labels, samples: [] };
      buckets.set(entry.key, bucket);
    }
    bucket.samples.push({ timestampMs: entry.timestampMs, value: entry.value });
  }
  const ordered = [...buckets.entries()].sort(([left], [right]) => compareText(left, right));
  const out: PromqlSeries[] = [];
  for (const [, bucket] of ordered) {
    bucket.samples.sort((a, b) => a.timestampMs - b.timestampMs);
    out.push({ labels: bucket.labels, samples: bucket.samples });
  }
  return out;
}

export function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function atAnchorMs(
  at: PromqlAtModifier | null,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): number {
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

function evalSelector(
  expr: PromqlSelectorExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const anchorMs = atAnchorMs(expr.at, evalTimeMs, bounds);
  if (expr.rangeMs !== null) {
    const endMs = anchorMs - expr.offsetMs;
    const startMs = endMs - expr.rangeMs;
    const out: PromqlSeries[] = [];
    for (const entry of series) {
      if (!selectorMatches(expr, entry.labels)) continue;
      const samples = entry.samples.filter(
        (sample) => sample.timestampMs > startMs && sample.timestampMs <= endMs,
      );
      if (samples.length === 0) continue;
      out.push({ labels: entry.labels, samples });
    }
    return { kind: 'matrix', series: out, windowMs: expr.rangeMs, endMs };
  }
  const endMs = anchorMs - expr.offsetMs;
  const minMs = endMs - PROMQL_LOOKBACK_MS;
  const samples: PromqlInstantSample[] = [];
  for (const entry of series) {
    if (!selectorMatches(expr, entry.labels)) continue;
    let latest: PromqlSample | null = null;
    for (const sample of entry.samples) {
      if (sample.timestampMs <= endMs && sample.timestampMs > minMs) latest = sample;
    }
    if (latest !== null) samples.push({ labels: entry.labels, value: latest.value });
  }
  return { kind: 'vector', samples };
}

function evalSelectorTimestamps(
  selector: PromqlSelectorExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): readonly PromqlInstantSample[] {
  const anchorMs = atAnchorMs(selector.at, evalTimeMs, bounds);
  const endMs = anchorMs - selector.offsetMs;
  const minMs = endMs - PROMQL_LOOKBACK_MS;
  const samples: PromqlInstantSample[] = [];
  for (const entry of series) {
    if (!selectorMatches(selector, entry.labels)) continue;
    let latest: PromqlSample | null = null;
    for (const sample of entry.samples) {
      if (sample.timestampMs <= endMs && sample.timestampMs > minMs) latest = sample;
    }
    if (latest !== null) {
      samples.push({ labels: dropName(entry.labels), value: latest.timestampMs / 1000 });
    }
  }
  return sortInstantSamples(samples);
}

/** Sort instant vector samples by canonical label key, matching Prometheus output order. */
export function sortInstantSamples(samples: readonly PromqlInstantSample[]): readonly PromqlInstantSample[] {
  return [...samples].sort((a, b) => compareText(labelsKey(a.labels), labelsKey(b.labels)));
}

function dropNameSamples(samples: readonly PromqlInstantSample[]): readonly PromqlInstantSample[] {
  return sortInstantSamples(
    samples.map((sample) => ({ labels: dropName(sample.labels), value: sample.value })),
  );
}

export function isComparisonOp(op: PromqlBinaryOp): op is PromqlComparisonOp {
  return op === '==' || op === '!=' || op === '<' || op === '<=' || op === '>' || op === '>=';
}

export function applyArithmetic(op: PromqlArithmeticOp, lhs: number, rhs: number): number {
  switch (op) {
    case '+':
      return lhs + rhs;
    case '-':
      return lhs - rhs;
    case '*':
      return lhs * rhs;
    case '/':
      return lhs / rhs;
    case '%':
      return lhs % rhs;
    case '^':
      return lhs ** rhs;
  }
}

export function compareValues(op: PromqlComparisonOp, lhs: number, rhs: number): boolean {
  switch (op) {
    case '==':
      return lhs === rhs;
    case '!=':
      return lhs !== rhs;
    case '<':
      return lhs < rhs;
    case '<=':
      return lhs <= rhs;
    case '>':
      return lhs > rhs;
    case '>=':
      return lhs >= rhs;
  }
}

function evalUnary(
  expr: PromqlUnaryExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const operand = evaluateExpr(expr.operand, series, evalTimeMs, bounds);
  if (operand.kind === 'matrix') {
    throw badPromql(`unary operator "${expr.op}" expects a scalar or instant vector`);
  }
  if (expr.op === '+') return operand;
  if (operand.kind === 'scalar') return { kind: 'scalar', value: -operand.value };
  return {
    kind: 'vector',
    samples: operand.samples.map((sample) => ({
      labels: dropName(sample.labels),
      value: -sample.value,
    })),
  };
}

function applyScalarComparison(op: PromqlBinaryOp, lhs: number, rhs: number, bool: boolean): number {
  if (!isComparisonOp(op)) return applyArithmetic(op, lhs, rhs);
  if (!bool) throw badPromql('comparisons between scalars must use the bool modifier');
  return compareValues(op, lhs, rhs) ? 1 : 0;
}

function applyVectorScalar(
  op: PromqlBinaryOp,
  samples: readonly PromqlInstantSample[],
  scalar: number,
  bool: boolean,
  scalarFirst: boolean,
): PromqlValue {
  const out: PromqlInstantSample[] = [];
  for (const sample of samples) {
    const lhs = scalarFirst ? scalar : sample.value;
    const rhs = scalarFirst ? sample.value : scalar;
    if (isComparisonOp(op)) {
      const passed = compareValues(op, lhs, rhs);
      if (bool) out.push({ labels: dropName(sample.labels), value: passed ? 1 : 0 });
      else if (passed) out.push({ labels: sample.labels, value: sample.value });
    } else {
      out.push({ labels: dropName(sample.labels), value: applyArithmetic(op, lhs, rhs) });
    }
  }
  return { kind: 'vector', samples: sortInstantSamples(out) };
}

interface MatchingSpec {
  readonly mode: PromqlMatchingMode | null;
  readonly labels: readonly string[];
  readonly group: PromqlGroupModifier | null;
  readonly include: readonly string[];
}

function matchingSpec(matching: PromqlVectorMatching | PromqlSetMatching | null): MatchingSpec {
  if (matching === null) return { mode: null, labels: [], group: null, include: [] };
  if ('group' in matching) {
    return { mode: matching.mode, labels: matching.labels, group: matching.group, include: matching.include };
  }
  return { mode: matching.mode, labels: matching.labels, group: null, include: [] };
}

function signatureFor(labels: PromqlLabels, matching: MatchingSpec): string {
  const pairs: Array<readonly [string, string]> = [];
  if (matching.mode === 'on') {
    for (const name of [...matching.labels].sort()) pairs.push([name, labels[name] ?? '']);
  } else {
    const ignored = new Set(matching.labels);
    for (const name of Object.keys(labels).sort()) {
      if (name === '__name__' || ignored.has(name)) continue;
      pairs.push([name, labels[name]!]);
    }
  }
  return JSON.stringify(pairs);
}

function labelSetString(labels: PromqlLabels): string {
  const entries = Object.keys(labels)
    .sort()
    .map((key) => `${key}="${labels[key]!}"`);
  return `{${entries.join(', ')}}`;
}

function matchedLabelsString(labels: PromqlLabels, matching: MatchingSpec): string {
  if (matching.mode === 'on') {
    const entries: string[] = [];
    for (const name of [...matching.labels].sort()) {
      const value = labels[name];
      if (value !== undefined) entries.push(`${name}="${value}"`);
    }
    return `{${entries.join(', ')}}`;
  }
  const ignored = new Set(matching.labels);
  const entries: string[] = [];
  for (const name of Object.keys(labels).sort()) {
    if (name === '__name__' || ignored.has(name)) continue;
    entries.push(`${name}="${labels[name]!}"`);
  }
  return `{${entries.join(', ')}}`;
}

function duplicateOneSide(
  matched: PromqlInstantSample,
  duplicate: PromqlInstantSample,
  side: 'left' | 'right',
  matching: MatchingSpec,
): never {
  const formatted = [labelSetString(matched.labels), labelSetString(duplicate.labels)].sort();
  throw badPromql(
    `found duplicate series for the match group ${matchedLabelsString(matched.labels, matching)} on the ` +
      `${side} hand-side of the operation: [${formatted.join(', ')}];many-to-many matching not allowed: ` +
      'matching labels must be unique on one side',
  );
}

function binaryResultLabels(
  baseline: PromqlLabels,
  one: PromqlLabels,
  matching: MatchingSpec,
  op: PromqlBinaryOp,
  bool: boolean,
): PromqlLabels {
  const out: Record<string, string> = { ...baseline };
  if (bool || !isComparisonOp(op)) delete out['__name__'];
  if (matching.group === null) {
    if (matching.mode === 'on') {
      const keep = new Set(matching.labels);
      for (const name of Object.keys(out)) {
        if (!keep.has(name)) delete out[name];
      }
    } else {
      for (const name of matching.labels) delete out[name];
    }
  } else {
    for (const name of matching.include) {
      const value = one[name];
      if (value !== undefined && value !== '') out[name] = value;
      else delete out[name];
    }
  }
  return sortLabels(out);
}

/**
 * Apply a vector-vector binary operation with Prometheus matching semantics,
 * including `on`/`ignoring`, one-to-many group modifiers and duplicate errors.
 * Shared with the metrics index so pushed-down expressions match exactly.
 */
export function applyVectorVector(
  op: PromqlBinaryOp,
  lhsSamples: readonly PromqlInstantSample[],
  rhsSamples: readonly PromqlInstantSample[],
  bool: boolean,
  matchingDirective: PromqlVectorMatching | null,
): readonly PromqlInstantSample[] {
  if (lhsSamples.length === 0 || rhsSamples.length === 0) return [];
  const matching = matchingSpec(matchingDirective);
  const swapped = matching.group === 'right';
  const manySamples = swapped ? rhsSamples : lhsSamples;
  const oneSamples = swapped ? lhsSamples : rhsSamples;
  const oneSide = swapped ? 'left' : 'right';
  const oneBySignature = new Map<string, PromqlInstantSample>();
  for (const sample of oneSamples) {
    const key = signatureFor(sample.labels, matching);
    const existing = oneBySignature.get(key);
    if (existing !== undefined) duplicateOneSide(existing, sample, oneSide, matching);
    oneBySignature.set(key, sample);
  }
  const out: PromqlInstantSample[] = [];
  const matchedOneToOne = new Set<string>();
  const seenResults = new Set<string>();
  for (const baseline of manySamples) {
    const key = signatureFor(baseline.labels, matching);
    const one = oneBySignature.get(key);
    if (one === undefined) continue;
    if (matching.group === null) {
      if (matchedOneToOne.has(key)) {
        throw badPromql(
          'multiple matches for labels: many-to-one matching must be explicit (group_left/group_right)',
        );
      }
      matchedOneToOne.add(key);
    }
    const lhs = swapped ? one : baseline;
    const rhs = swapped ? baseline : one;
    const labels = binaryResultLabels(baseline.labels, one.labels, matching, op, bool);
    if (matching.group !== null) {
      const resultKey = labelsKey(labels);
      if (seenResults.has(resultKey)) {
        throw badPromql('multiple matches for labels: grouping labels must ensure unique matches');
      }
      seenResults.add(resultKey);
    }
    if (isComparisonOp(op)) {
      const passed = compareValues(op, lhs.value, rhs.value);
      if (bool) out.push({ labels, value: passed ? 1 : 0 });
      else if (passed) out.push({ labels, value: lhs.value });
    } else {
      out.push({ labels, value: applyArithmetic(op, lhs.value, rhs.value) });
    }
  }
  return sortInstantSamples(out);
}

function evalBinary(
  expr: PromqlBinaryExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const lhs = evaluateExpr(expr.lhs, series, evalTimeMs, bounds);
  const rhs = evaluateExpr(expr.rhs, series, evalTimeMs, bounds);
  if (lhs.kind === 'matrix' || rhs.kind === 'matrix') {
    throw badPromql(`binary operator "${expr.op}" expects scalar or instant vector operands`);
  }
  if (expr.matching !== null && (lhs.kind === 'scalar' || rhs.kind === 'scalar')) {
    throw badPromql('vector matching modifiers require instant vector operands');
  }
  if (lhs.kind === 'vector') {
    if (rhs.kind === 'scalar') {
      return applyVectorScalar(expr.op, lhs.samples, rhs.value, expr.bool, false);
    }
    return {
      kind: 'vector',
      samples: applyVectorVector(expr.op, lhs.samples, rhs.samples, expr.bool, expr.matching),
    };
  }
  if (rhs.kind === 'vector') {
    return applyVectorScalar(expr.op, rhs.samples, lhs.value, expr.bool, true);
  }
  return { kind: 'scalar', value: applyScalarComparison(expr.op, lhs.value, rhs.value, expr.bool) };
}

/**
 * Apply a set operator (`and`/`or`/`unless`) to two instant vectors with the
 * shared matching signatures and output ordering. Exported so the metrics
 * index evaluates pushed-down set expressions with identical membership rules.
 */
export function applyVectorSet(
  op: PromqlSetOp,
  lhsSamples: readonly PromqlInstantSample[],
  rhsSamples: readonly PromqlInstantSample[],
  matchingDirective: PromqlSetMatching | null,
): readonly PromqlInstantSample[] {
  const matching = matchingSpec(matchingDirective);
  const signatureOf = (sample: PromqlInstantSample): string => signatureFor(sample.labels, matching);
  const rightSignatures = new Set(rhsSamples.map(signatureOf));
  if (op === 'and') {
    return sortInstantSamples(
      lhsSamples.filter((sample) => rightSignatures.has(signatureOf(sample))),
    );
  }
  if (op === 'unless') {
    return sortInstantSamples(
      lhsSamples.filter((sample) => !rightSignatures.has(signatureOf(sample))),
    );
  }
  const leftSignatures = new Set(lhsSamples.map(signatureOf));
  const merged = [...lhsSamples];
  for (const sample of rhsSamples) {
    if (!leftSignatures.has(signatureOf(sample))) merged.push(sample);
  }
  return sortInstantSamples(merged);
}

function evalSet(
  expr: PromqlSetExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const lhs = evaluateExpr(expr.lhs, series, evalTimeMs, bounds);
  const rhs = evaluateExpr(expr.rhs, series, evalTimeMs, bounds);
  if (lhs.kind !== 'vector' || rhs.kind !== 'vector') {
    throw badPromql(`set operator "${expr.op}" requires instant vector operands`);
  }
  return {
    kind: 'vector',
    samples: applyVectorSet(expr.op, lhs.samples, rhs.samples, expr.matching),
  };
}

function evalSubquery(
  expr: PromqlSubqueryExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const anchorMs = atAnchorMs(expr.at, evalTimeMs, bounds) - expr.offsetMs;
  const rangeStartMs = anchorMs - expr.rangeMs;
  let firstMs = Math.trunc(rangeStartMs / expr.stepMs) * expr.stepMs;
  if (firstMs <= rangeStartMs) firstMs += expr.stepMs;
  const points = firstMs > anchorMs ? 0 : Math.floor((anchorMs - firstMs) / expr.stepMs) + 1;
  if (points > PROMQL_MAX_RANGE_POINTS) {
    throw badPromql(`subquery exceeds ${PROMQL_MAX_RANGE_POINTS} evaluation steps`);
  }
  const buckets = new Map<string, { labels: PromqlLabels; samples: PromqlSample[] }>();
  for (let index = 0; index < points; index += 1) {
    const timestampMs = firstMs + index * expr.stepMs;
    const value = evaluateExpr(expr.expr, series, timestampMs, bounds);
    if (value.kind === 'scalar') {
      throw badPromql('subquery is only allowed on instant vector, got scalar instead');
    }
    if (value.kind === 'matrix') {
      throw badPromql('subquery is only allowed on instant vector, got matrix instead');
    }
    for (const sample of value.samples) {
      const key = labelsKey(sample.labels);
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = { labels: sample.labels, samples: [] };
        buckets.set(key, bucket);
      }
      bucket.samples.push({ timestampMs, value: sample.value });
    }
  }
  const out = [...buckets.values()].sort((left, right) =>
    compareText(labelsKey(left.labels), labelsKey(right.labels)),
  );
  return { kind: 'matrix', series: out, windowMs: expr.rangeMs, endMs: anchorMs };
}

function valueTypeName(value: PromqlValue): 'scalar' | 'instant vector' | 'range vector' {
  if (value.kind === 'scalar') return 'scalar';
  return value.kind === 'vector' ? 'instant vector' : 'range vector';
}

function requireVectorValue(
  value: PromqlValue,
  name: string,
): readonly PromqlInstantSample[] {
  if (value.kind !== 'vector') {
    throw badPromql(`expected type instant vector in call to function "${name}", got ${valueTypeName(value)}`);
  }
  return value.samples;
}

function requireScalarValue(value: PromqlValue, name: string): number {
  if (value.kind !== 'scalar') {
    throw badPromql(`expected type scalar in call to function "${name}", got ${valueTypeName(value)}`);
  }
  return value.value;
}

function requireMatrixValue(
  value: PromqlValue,
  name: string,
): Extract<PromqlValue, { kind: 'matrix' }> {
  if (value.kind !== 'matrix') {
    throw badPromql(`expected type range vector in call to function "${name}", got ${valueTypeName(value)}`);
  }
  return value;
}

function checkLabelFunction(
  samples: readonly PromqlInstantSample[],
): readonly PromqlInstantSample[] {
  const seen = new Set<string>();
  for (const sample of samples) {
    const key = labelsKey(sample.labels);
    if (seen.has(key)) {
      throw badPromql('vector cannot contain metrics with the same labelset');
    }
    seen.add(key);
  }
  return sortInstantSamples(samples);
}

function isReplacementNameChar(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_';
}

function expandLabelReplacement(replacement: string, match: RegExpExecArray): string {
  let out = '';
  let index = 0;
  while (index < replacement.length) {
    const ch = replacement[index]!;
    if (ch !== '$') {
      out += ch;
      index += 1;
      continue;
    }
    if (replacement[index + 1] === '$') {
      out += '$';
      index += 2;
      continue;
    }
    let cursor = index + 1;
    let braced = false;
    if (replacement[cursor] === '{') {
      braced = true;
      cursor += 1;
    }
    let name = '';
    while (cursor < replacement.length && isReplacementNameChar(replacement[cursor]!)) {
      name += replacement[cursor];
      cursor += 1;
    }
    if (braced) {
      if (replacement[cursor] !== '}' || name.length === 0) {
        out += '$';
        index += 1;
        continue;
      }
      cursor += 1;
    }
    if (name.length === 0) {
      out += '$';
      index += 1;
      continue;
    }
    let value: string | undefined;
    if (/^\d+$/.test(name)) {
      const capture = Number(name);
      if (capture < match.length) value = match[capture];
    } else {
      value = match.groups?.[name];
    }
    out += value ?? '';
    index = cursor;
  }
  return out;
}

/**
 * Apply `label_replace` to an instant vector with the shared duplicate-label
 * check and ordering. Exported so the metrics index evaluates pushed-down
 * label rewrites identically to the shared evaluator.
 */
export function applyLabelReplace(
  expr: PromqlLabelReplaceExpr,
  samples: readonly PromqlInstantSample[],
): readonly PromqlInstantSample[] {
  const out: PromqlInstantSample[] = [];
  for (const sample of samples) {
    const raw = sample.labels[expr.src] ?? '';
    const match = expr.regex.exec(raw);
    if (match === null) {
      out.push({ labels: sample.labels, value: sample.value });
      continue;
    }
    const labels: Record<string, string> = { ...sample.labels };
    const expanded = expandLabelReplacement(expr.replacement, match);
    if (expanded.length > 0) labels[expr.dst] = expanded;
    else delete labels[expr.dst];
    out.push({ labels: sortLabels(labels), value: sample.value });
  }
  return checkLabelFunction(out);
}

/**
 * Apply `label_join` to an instant vector with the shared duplicate-label
 * check and ordering. Exported so the metrics index evaluates pushed-down
 * label rewrites identically to the shared evaluator.
 */
export function applyLabelJoin(
  expr: PromqlLabelJoinExpr,
  samples: readonly PromqlInstantSample[],
): readonly PromqlInstantSample[] {
  const out: PromqlInstantSample[] = [];
  for (const sample of samples) {
    let joined = '';
    for (let index = 0; index < expr.srcLabels.length; index += 1) {
      if (index > 0) joined += expr.separator;
      joined += sample.labels[expr.srcLabels[index]!] ?? '';
    }
    const labels: Record<string, string> = { ...sample.labels };
    if (joined.length > 0) labels[expr.dst] = joined;
    else delete labels[expr.dst];
    out.push({ labels: sortLabels(labels), value: sample.value });
  }
  return checkLabelFunction(out);
}

function evalLabelReplace(
  expr: PromqlLabelReplaceExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const samples = requireVectorValue(
    evaluateExpr(expr.metric, series, evalTimeMs, bounds),
    'label_replace',
  );
  return { kind: 'vector', samples: applyLabelReplace(expr, samples) };
}

function evalLabelJoin(
  expr: PromqlLabelJoinExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const samples = requireVectorValue(
    evaluateExpr(expr.metric, series, evalTimeMs, bounds),
    'label_join',
  );
  return { kind: 'vector', samples: applyLabelJoin(expr, samples) };
}

function extrapolatedRate(
  samples: readonly PromqlSample[],
  windowMs: number,
  endMs: number,
  isRate: boolean,
  isCounter: boolean,
): number | null {
  if (samples.length < 2) return null;
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  const sampledInterval = (last.timestampMs - first.timestampMs) / 1000;
  if (sampledInterval <= 0) return null;
  const rangeStartMs = endMs - windowMs;
  let durationToStart = (first.timestampMs - rangeStartMs) / 1000;
  let durationToEnd = (endMs - last.timestampMs) / 1000;
  const averageDurationBetweenSamples = sampledInterval / (samples.length - 1);
  let resultValue: number;
  if (isCounter) {
    resultValue = last.value - first.value;
    let previous = first.value;
    for (let index = 1; index < samples.length; index += 1) {
      const current = samples[index]!.value;
      if (current < previous) resultValue += previous;
      previous = current;
    }
  } else {
    resultValue = last.value - first.value;
  }
  const extrapolationThreshold = averageDurationBetweenSamples * 1.1;
  if (durationToStart >= extrapolationThreshold) {
    durationToStart = averageDurationBetweenSamples / 2;
  }
  if (isCounter && resultValue > 0 && first.value >= 0) {
    const durationToZero = sampledInterval * (first.value / resultValue);
    if (durationToZero < durationToStart) durationToStart = durationToZero;
  }
  if (durationToEnd >= extrapolationThreshold) {
    durationToEnd = averageDurationBetweenSamples / 2;
  }
  let factor = (sampledInterval + durationToStart + durationToEnd) / sampledInterval;
  if (isRate) factor /= windowMs / 1000;
  return resultValue * factor;
}

const MATH_FUNCTIONS: Readonly<Record<PromqlMathFunction, (value: number) => number>> = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  exp: Math.exp,
  ln: Math.log,
  log2: Math.log2,
  log10: Math.log10,
  sqrt: Math.sqrt,
  sgn: (value) => {
    if (value < 0) return -1;
    if (value > 0) return 1;
    return value;
  },
  deg: (value) => value * (180 / Math.PI),
  rad: (value) => value * (Math.PI / 180),
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  asinh: Math.asinh,
  acosh: Math.acosh,
  atanh: Math.atanh,
};

/** Range functions evaluated independently per series, excluding `absent_over_time`. */
export type PromqlPerSeriesRangeFunction = Exclude<PromqlRangeFunction, 'absent_over_time'>;

/** True when `func` is one of the PromQL range-vector functions. */
export function isRangeFunction(func: PromqlFunction): func is PromqlRangeFunction {
  return (PROMQL_RANGE_FUNCTIONS as readonly string[]).includes(func);
}

// Go's math.Max/min let an infinity win over NaN and handle signed zeros
// differently from ECMAScript Math.max/min; clamp functions rely on those edges.
export function goMax(x: number, y: number): number {
  if (x === Infinity || y === Infinity) return Infinity;
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  if (x === 0 && x === y) return Object.is(x, -0) ? y : x;
  return x > y ? x : y;
}

export function goMin(x: number, y: number): number {
  if (x === -Infinity || y === -Infinity) return -Infinity;
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  if (x === 0 && x === y) return Object.is(x, -0) ? x : y;
  return x < y ? x : y;
}

function instantDelta(samples: readonly PromqlSample[], isRate: boolean): number | null {
  if (samples.length < 2) return null;
  const last = samples[samples.length - 1]!;
  const previous = samples[samples.length - 2]!;
  const intervalMs = last.timestampMs - previous.timestampMs;
  if (intervalMs === 0) return null;
  let delta = last.value - previous.value;
  if (isRate && last.value < previous.value) delta = last.value;
  return isRate ? delta / (intervalMs / 1000) : delta;
}

function kahanInc(inc: number, sum: number, c: number): readonly [number, number] {
  const t = sum + inc;
  let nextC = c;
  if (Math.abs(t) === Infinity) nextC = 0;
  else if (Math.abs(sum) >= Math.abs(inc)) nextC += sum - t + inc;
  else nextC += inc - t + sum;
  return [t, nextC];
}

function timeVariance(samples: readonly PromqlSample[]): number {
  let count = 0;
  let mean = 0;
  let cMean = 0;
  let aux = 0;
  let cAux = 0;
  for (const sample of samples) {
    count += 1;
    const delta = sample.value - (mean + cMean);
    [mean, cMean] = kahanInc(delta / count, mean, cMean);
    [aux, cAux] = kahanInc(delta * (sample.value - (mean + cMean)), aux, cAux);
  }
  return (aux + cAux) / count;
}

interface LinearFit {
  readonly slope: number;
  readonly intercept: number;
}

function linearRegression(samples: readonly PromqlSample[], interceptTimeMs: number): LinearFit {
  let n = 0;
  let sumX = 0;
  let cX = 0;
  let sumY = 0;
  let cY = 0;
  let sumXY = 0;
  let cXY = 0;
  let sumX2 = 0;
  let cX2 = 0;
  const initY = samples[0]!.value;
  let constY = true;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    if (constY && index > 0 && sample.value !== initY) constY = false;
    n += 1;
    const x = (sample.timestampMs - interceptTimeMs) / 1e3;
    [sumX, cX] = kahanInc(x, sumX, cX);
    [sumY, cY] = kahanInc(sample.value, sumY, cY);
    [sumXY, cXY] = kahanInc(x * sample.value, sumXY, cXY);
    [sumX2, cX2] = kahanInc(x * x, sumX2, cX2);
  }
  if (constY) {
    if (Math.abs(initY) === Infinity) return { slope: NaN, intercept: NaN };
    return { slope: 0, intercept: initY };
  }
  sumX += cX;
  sumY += cY;
  sumXY += cXY;
  sumX2 += cX2;
  const covXY = sumXY - (sumX * sumY) / n;
  const varX = sumX2 - (sumX * sumX) / n;
  const slope = covXY / varX;
  const intercept = sumY / n - (slope * sumX) / n;
  return { slope, intercept };
}

function compareGoFloat(lhs: number, rhs: number): number {
  const lhsNaN = Number.isNaN(lhs);
  const rhsNaN = Number.isNaN(rhs);
  if (lhsNaN || rhsNaN) return lhsNaN === rhsNaN ? 0 : lhsNaN ? -1 : 1;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

export function quantileValue(q: number, values: readonly number[]): number {
  if (values.length === 0 || Number.isNaN(q)) return NaN;
  if (q < 0) return -Infinity;
  if (q > 1) return Infinity;
  const sorted = [...values].sort(compareGoFloat);
  const n = sorted.length;
  const rank = q * (n - 1);
  const lowerIndex = Math.max(0, Math.floor(rank));
  const upperIndex = Math.min(n - 1, lowerIndex + 1);
  const weight = rank - Math.floor(rank);
  if (weight === 0) return sorted[lowerIndex]!;
  const lower = sorted[lowerIndex]!;
  const upper = sorted[upperIndex]!;
  if (lower === upper && Object.is(lower, upper)) return lower;
  return lower * (1 - weight) + upper * weight;
}

interface UtcDateFields {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly dayOfWeek: number;
  readonly dayOfYear: number;
  readonly daysInMonth: number;
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(days: number): { readonly year: number; readonly month: number; readonly day: number } {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  return { year: y + (month <= 2 ? 1 : 0), month, day };
}

function utcDateFields(seconds: number): UtcDateFields {
  const days = Math.floor(seconds / 86400);
  const secondOfDay = seconds - days * 86400;
  const { year, month, day } = civilFromDays(days);
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  return {
    year,
    month,
    day,
    hour: Math.floor(secondOfDay / 3600),
    minute: Math.floor((secondOfDay % 3600) / 60),
    dayOfWeek: (((days + 4) % 7) + 7) % 7,
    dayOfYear: days - daysFromCivil(year, 1, 1) + 1,
    daysInMonth: daysFromCivil(nextYear, nextMonth, 1) - daysFromCivil(year, month, 1),
  };
}

const DATE_FIELD_SELECTORS: Readonly<Record<PromqlDateFunction, (fields: UtcDateFields) => number>> = {
  days_in_month: (fields) => fields.daysInMonth,
  day_of_month: (fields) => fields.day,
  day_of_week: (fields) => fields.dayOfWeek,
  day_of_year: (fields) => fields.dayOfYear,
  hour: (fields) => fields.hour,
  minute: (fields) => fields.minute,
  month: (fields) => fields.month,
  year: (fields) => fields.year,
};

/** Date field value for a sample value in seconds, shared by the evaluator and pushdown. */
export function dateFieldValue(func: PromqlDateFunction, seconds: number): number {
  return DATE_FIELD_SELECTORS[func](utcDateFields(seconds));
}

/** One-argument math function applied to a sample value, shared by the evaluator and pushdown. */
export function mathFunction(func: PromqlMathFunction, value: number): number {
  return MATH_FUNCTIONS[func](value);
}

/** Evaluate a per-series range function over one window of ordered samples. */
export function evalRangeFunction(
  func: PromqlPerSeriesRangeFunction,
  samples: readonly PromqlSample[],
  windowMs: number,
  endMs: number,
  quantileArg: number,
  durationArg: number,
  evalTimeMs: number,
): number | null {
  switch (func) {
    case 'sum_over_time':
    case 'avg_over_time':
    case 'min_over_time':
    case 'max_over_time':
    case 'count_over_time':
    case 'last_over_time': {
      const first = samples[0]!;
      let total = first.value;
      let minimum = first.value;
      let maximum = first.value;
      for (let index = 1; index < samples.length; index += 1) {
        const value = samples[index]!.value;
        total += value;
        if (value < minimum) minimum = value;
        if (value > maximum) maximum = value;
      }
      if (func === 'sum_over_time') return total;
      if (func === 'avg_over_time') return total / samples.length;
      if (func === 'min_over_time') return minimum;
      if (func === 'max_over_time') return maximum;
      if (func === 'count_over_time') return samples.length;
      return samples[samples.length - 1]!.value;
    }
    case 'rate':
      return extrapolatedRate(samples, windowMs, endMs, true, true);
    case 'increase':
      return extrapolatedRate(samples, windowMs, endMs, false, true);
    case 'delta':
      return extrapolatedRate(samples, windowMs, endMs, false, false);
    case 'changes': {
      let changes = 0;
      for (let index = 1; index < samples.length; index += 1) {
        const previous = samples[index - 1]!.value;
        const current = samples[index]!.value;
        if (current !== previous && !(Number.isNaN(current) && Number.isNaN(previous))) {
          changes += 1;
        }
      }
      return changes;
    }
    case 'resets': {
      let resets = 0;
      for (let index = 1; index < samples.length; index += 1) {
        if (samples[index]!.value < samples[index - 1]!.value) resets += 1;
      }
      return resets;
    }
    case 'irate':
      return instantDelta(samples, true);
    case 'idelta':
      return instantDelta(samples, false);
    case 'present_over_time':
      return 1;
    case 'stdvar_over_time':
      return timeVariance(samples);
    case 'stddev_over_time':
      return Math.sqrt(timeVariance(samples));
    case 'quantile_over_time':
      return quantileValue(
        quantileArg,
        samples.map((sample) => sample.value),
      );
    case 'deriv':
      if (samples.length < 2) return null;
      return linearRegression(samples, samples[0]!.timestampMs).slope;
    case 'predict_linear': {
      if (samples.length < 2) return null;
      const fit = linearRegression(samples, evalTimeMs);
      return fit.slope * durationArg + fit.intercept;
    }
  }
}

function mapVectorSamples(
  samples: readonly PromqlInstantSample[],
  transform: (value: number) => number,
): PromqlValue {
  const out = samples.map((sample) => ({
    labels: dropName(sample.labels),
    value: transform(sample.value),
  }));
  return { kind: 'vector', samples: sortInstantSamples(out) };
}

function compareSortValues(lhs: number, rhs: number, descending: boolean): number {
  const lhsNaN = Number.isNaN(lhs);
  const rhsNaN = Number.isNaN(rhs);
  if (lhsNaN || rhsNaN) return lhsNaN === rhsNaN ? 0 : lhsNaN ? 1 : -1;
  if (lhs === rhs) return 0;
  if (descending) return lhs > rhs ? -1 : 1;
  return lhs < rhs ? -1 : 1;
}

export function sortByValue(
  samples: readonly PromqlInstantSample[],
  descending: boolean,
): readonly PromqlInstantSample[] {
  return [...samples].sort(
    (lhs, rhs) =>
      compareSortValues(lhs.value, rhs.value, descending) ||
      compareText(labelsKey(lhs.labels), labelsKey(rhs.labels)),
  );
}

function absentLabels(arg: PromqlExpr): PromqlLabels {
  if (arg.kind !== 'selector') return {};
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const matcher of arg.matchers) {
    if (matcher.name === '__name__') continue;
    if (matcher.op === '=' && !seen.has(matcher.name)) {
      if (matcher.value.length > 0) out[matcher.name] = matcher.value;
      seen.add(matcher.name);
    } else {
      delete out[matcher.name];
    }
  }
  return sortLabels(out);
}

function evalRangeCall(
  func: PromqlRangeFunction,
  args: readonly PromqlExpr[],
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const evaluateArg = (index: number): PromqlValue =>
    evaluateExpr(args[index]!, series, evalTimeMs, bounds);
  let rangeArg = args[0]!;
  let quantileArg = 0;
  let durationArg = 0;
  if (func === 'quantile_over_time') {
    quantileArg = requireScalarValue(evaluateArg(0), func);
    rangeArg = args[1]!;
  } else if (func === 'predict_linear') {
    durationArg = requireScalarValue(evaluateArg(1), func);
  }
  const matrix = requireMatrixValue(evaluateExpr(rangeArg, series, evalTimeMs, bounds), func);
  if (func === 'absent_over_time') {
    if (matrix.series.length > 0) return { kind: 'vector', samples: [] };
    return { kind: 'vector', samples: [{ labels: absentLabels(rangeArg), value: 1 }] };
  }
  const samples: PromqlInstantSample[] = [];
  for (const entry of matrix.series) {
    const result = evalRangeFunction(
      func,
      entry.samples,
      matrix.windowMs,
      matrix.endMs,
      quantileArg,
      durationArg,
      evalTimeMs,
    );
    if (result === null) continue;
    samples.push({ labels: dropName(entry.labels), value: result });
  }
  return { kind: 'vector', samples: dropNameSamples(samples) };
}

function evalDateFunction(
  func: PromqlDateFunction,
  args: readonly PromqlExpr[],
  evaluateArg: (index: number) => PromqlValue,
  evalTimeMs: number,
): PromqlValue {
  if (args.length === 0) {
    return {
      kind: 'vector',
      samples: [
        {
          labels: {},
          value: DATE_FIELD_SELECTORS[func](utcDateFields(evalTimeMs / 1000)),
        },
      ],
    };
  }
  const samples = requireVectorValue(evaluateArg(0), func);
  return {
    kind: 'vector',
    samples: samples.map((sample) => ({
      labels: dropName(sample.labels),
      value: DATE_FIELD_SELECTORS[func](utcDateFields(Math.floor(sample.value))),
    })),
  };
}

function evalHistogramQuantile(
  args: readonly PromqlExpr[],
  evaluateArg: (index: number) => PromqlValue,
): PromqlValue {
  const quantile = requireScalarValue(evaluateArg(0), 'histogram_quantile');
  const samples = requireVectorValue(evaluateArg(1), 'histogram_quantile');
  const groups = new Map<
    string,
    { readonly labels: PromqlLabels; readonly buckets: PromqlHistogramBucket[] }
  >();
  for (const sample of samples) {
    const rawBound = sample.labels['le'];
    if (rawBound === undefined) continue;
    const upperBound = parseHistogramBucketBound(rawBound);
    if (upperBound === null) continue;
    const labels: Record<string, string> = {};
    for (const key of Object.keys(sample.labels)) {
      if (key === '__name__' || key === 'le') continue;
      labels[key] = sample.labels[key]!;
    }
    const key = labelsKey(labels);
    let group = groups.get(key);
    if (group === undefined) {
      group = { labels: sortLabels(labels), buckets: [] };
      groups.set(key, group);
    }
    group.buckets.push({ upperBound, count: sample.value });
  }
  const out: PromqlInstantSample[] = [];
  for (const group of groups.values()) {
    out.push({ labels: group.labels, value: histogramBucketQuantile(quantile, group.buckets) });
  }
  return { kind: 'vector', samples: sortInstantSamples(out) };
}

function evalCall(
  expr: PromqlCallExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const func = expr.func;
  const evaluateArg = (index: number): PromqlValue =>
    evaluateExpr(expr.args[index]!, series, evalTimeMs, bounds);
  switch (func) {
    case 'pi':
      return { kind: 'scalar', value: Math.PI };
    case 'time':
      return { kind: 'scalar', value: evalTimeMs / 1000 };
    case 'vector':
      return {
        kind: 'vector',
        samples: [{ labels: {}, value: requireScalarValue(evaluateArg(0), 'vector') }],
      };
    case 'scalar': {
      const samples = requireVectorValue(evaluateArg(0), 'scalar');
      return { kind: 'scalar', value: samples.length === 1 ? samples[0]!.value : NaN };
    }
    case 'absent': {
      const samples = requireVectorValue(evaluateArg(0), 'absent');
      if (samples.length > 0) return { kind: 'vector', samples: [] };
      return {
        kind: 'vector',
        samples: [{ labels: absentLabels(expr.args[0]!), value: 1 }],
      };
    }
    case 'timestamp': {
      const arg = expr.args[0]!;
      if (arg.kind === 'selector' && arg.rangeMs === null) {
        return { kind: 'vector', samples: evalSelectorTimestamps(arg, series, evalTimeMs, bounds) };
      }
      const samples = requireVectorValue(evaluateArg(0), 'timestamp');
      return {
        kind: 'vector',
        samples: sortInstantSamples(
          samples.map((sample) => ({
            labels: dropName(sample.labels),
            value: evalTimeMs / 1000,
          })),
        ),
      };
    }
    case 'sort':
    case 'sort_desc': {
      const samples = requireVectorValue(evaluateArg(0), func);
      return { kind: 'vector', samples: sortByValue(samples, func === 'sort_desc') };
    }
    case 'round': {
      const samples = requireVectorValue(evaluateArg(0), func);
      const toNearest =
        expr.args.length === 2 ? requireScalarValue(evaluateArg(1), func) : 1;
      const inverse = 1 / toNearest;
      return mapVectorSamples(samples, (value) => Math.floor(value * inverse + 0.5) / inverse);
    }
    case 'clamp': {
      const samples = requireVectorValue(evaluateArg(0), func);
      const minimum = requireScalarValue(evaluateArg(1), func);
      const maximum = requireScalarValue(evaluateArg(2), func);
      if (maximum < minimum) return { kind: 'vector', samples: [] };
      return mapVectorSamples(samples, (value) => goMax(minimum, goMin(maximum, value)));
    }
    case 'clamp_min': {
      const samples = requireVectorValue(evaluateArg(0), func);
      const minimum = requireScalarValue(evaluateArg(1), func);
      return mapVectorSamples(samples, (value) => goMax(value, minimum));
    }
    case 'clamp_max': {
      const samples = requireVectorValue(evaluateArg(0), func);
      const maximum = requireScalarValue(evaluateArg(1), func);
      return mapVectorSamples(samples, (value) => goMin(maximum, value));
    }
    case 'days_in_month':
    case 'day_of_month':
    case 'day_of_week':
    case 'day_of_year':
    case 'hour':
    case 'minute':
    case 'month':
    case 'year':
      return evalDateFunction(func, expr.args, evaluateArg, evalTimeMs);
    case 'histogram_quantile':
      return evalHistogramQuantile(expr.args, evaluateArg);
    default: {
      if (isRangeFunction(func)) {
        return evalRangeCall(func, expr.args, series, evalTimeMs, bounds);
      }
      return mapVectorSamples(
        requireVectorValue(evaluateArg(0), func),
        MATH_FUNCTIONS[func],
      );
    }
  }
}

/** Derive the grouping label set of one sample for an aggregation `by`/`without` clause. */
export function groupLabels(labels: PromqlLabels, grouping: PromqlGrouping | null): PromqlLabels {
  if (grouping === null) return {};
  const out: Record<string, string> = {};
  if (grouping.mode === 'by') {
    for (const name of grouping.labels) {
      const value = labels[name];
      if (value !== undefined) out[name] = value;
    }
  } else {
    const excluded = new Set(grouping.labels);
    for (const [name, value] of Object.entries(labels)) {
      if (name === '__name__' || excluded.has(name)) continue;
      out[name] = value;
    }
  }
  return sortLabels(out);
}

export function aggregateValue(
  op: PromqlGroupedAggregateOp,
  bucket: AggregateBucket,
  quantile: number,
): number {
  switch (op) {
    case 'sum':
      return bucket.sum;
    case 'avg':
      return bucket.sum / bucket.count;
    case 'min':
      return bucket.minimum;
    case 'max':
      return bucket.maximum;
    case 'count':
      return bucket.count;
    case 'group':
      return 1;
    case 'stddev':
      return Math.sqrt(bucket.m2 / bucket.count);
    case 'stdvar':
      return bucket.m2 / bucket.count;
    case 'quantile':
      return quantileValue(quantile, bucket.values);
  }
}

export interface AggregateBucket {
  readonly labels: PromqlLabels;
  sum: number;
  count: number;
  minimum: number;
  maximum: number;
  mean: number;
  m2: number;
  readonly values: number[];
}

export type PromqlGroupedAggregateOp = Exclude<PromqlAggregateOp, 'topk' | 'bottomk' | 'count_values'>;

const PROMQL_MAX_INT64_FLOAT = 9_223_372_036_854_775_808;

function formatGoFloatOverflow(value: number): string {
  return value === Infinity ? '+Inf' : value.toExponential();
}

export function formatGoFloatFixed(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  if (Object.is(value, -0)) return '-0';
  const text = String(value);
  const marker = text.indexOf('e');
  if (marker === -1) return text;
  const negative = text.startsWith('-');
  const digits = text.slice(negative ? 1 : 0, marker).replace('.', '');
  const exponent = Number(text.slice(marker + 1));
  if (exponent > 0) {
    return `${negative ? '-' : ''}${digits}${'0'.repeat(exponent - digits.length + 1)}`;
  }
  return `${negative ? '-' : ''}0.${'0'.repeat(-exponent - 1)}${digits}`;
}

export function createAggregateBucket(labels: PromqlLabels, value: number): AggregateBucket {
  return {
    labels,
    sum: value,
    count: 1,
    minimum: value,
    maximum: value,
    mean: value,
    m2: Number.isFinite(value) ? 0 : Number.NaN,
    values: [value],
  };
}

export function addToAggregateBucket(bucket: AggregateBucket, value: number): void {
  bucket.sum += value;
  bucket.count += 1;
  if (value < bucket.minimum) bucket.minimum = value;
  if (value > bucket.maximum) bucket.maximum = value;
  const delta = value - bucket.mean;
  bucket.mean += delta / bucket.count;
  bucket.m2 += delta * (value - bucket.mean);
  bucket.values.push(value);
}

function evaluateScalarParameter(
  expr: PromqlAggregateExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): number {
  const param = expr.param;
  if (param === null || param.kind !== 'scalar') {
    throw badPromql(`aggregation "${expr.op}" requires a scalar parameter`);
  }
  const value = evaluateExpr(param.expr, series, evalTimeMs, bounds);
  if (value.kind !== 'scalar') {
    throw badPromql(`expected type scalar in aggregation parameter, got ${valueTypeName(value)}`);
  }
  return value.value;
}

export function countValuesLabelName(expr: PromqlAggregateExpr): string {
  const param = expr.param;
  if (param === null || param.kind !== 'string') {
    throw badPromql('aggregation "count_values" requires a string label name');
  }
  if (param.value.length === 0) throw badPromql('invalid label name ""');
  return param.value;
}

export function topkLimit(param: number): number {
  if (Number.isNaN(param)) throw badPromql('Parameter value is NaN');
  if (param < 1) return 0;
  if (param >= PROMQL_MAX_INT64_FLOAT) {
    throw badPromql(`Scalar value ${formatGoFloatOverflow(param)} overflows int64`);
  }
  return Math.trunc(param);
}

function evalTopK(
  expr: PromqlAggregateExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const param = evaluateScalarParameter(expr, series, evalTimeMs, bounds);
  const maxCount = topkLimit(param);
  if (maxCount === 0) return { kind: 'vector', samples: [] };
  const value = evaluateExpr(expr.arg, series, evalTimeMs, bounds);
  if (value.kind !== 'vector') {
    throw badPromql(`aggregation "${expr.op}" expects an instant vector argument`);
  }
  const limit = Math.min(maxCount, value.samples.length);
  const buckets = new Map<string, PromqlInstantSample[]>();
  for (const sample of value.samples) {
    const key = labelsKey(groupLabels(sample.labels, expr.grouping));
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [sample]);
    else bucket.push(sample);
  }
  const descending = expr.op === 'topk';
  const out: PromqlInstantSample[] = [];
  for (const bucket of buckets.values()) {
    const ordered = sortByValue(bucket, descending);
    for (const sample of ordered.slice(0, limit)) out.push(sample);
  }
  return { kind: 'vector', samples: out };
}

export function countValuesLabels(
  metric: PromqlLabels,
  labelName: string,
  grouping: PromqlGrouping | null,
): PromqlLabels {
  if (grouping === null) return sortLabels({ [labelName]: metric[labelName]! });
  const labels = groupLabels(metric, grouping);
  if (grouping.mode === 'without') return labels;
  return sortLabels({ ...labels, [labelName]: metric[labelName]! });
}

function evalCountValues(
  expr: PromqlAggregateExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const labelName = countValuesLabelName(expr);
  const value = evaluateExpr(expr.arg, series, evalTimeMs, bounds);
  if (value.kind !== 'vector') {
    throw badPromql(`aggregation "${expr.op}" expects an instant vector argument`);
  }
  const buckets = new Map<string, { readonly labels: PromqlLabels; count: number }>();
  for (const sample of value.samples) {
    const metric: PromqlLabels = { ...sample.labels, [labelName]: formatGoFloatFixed(sample.value) };
    const labels = countValuesLabels(metric, labelName, expr.grouping);
    const key = labelsKey(labels);
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, { labels, count: 1 });
    else bucket.count += 1;
  }
  const out: PromqlInstantSample[] = [];
  for (const bucket of buckets.values()) {
    out.push({ labels: bucket.labels, value: bucket.count });
  }
  return { kind: 'vector', samples: sortInstantSamples(out) };
}

function evalAggregate(
  expr: PromqlAggregateExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  if (expr.op === 'topk' || expr.op === 'bottomk') {
    return evalTopK(expr, series, evalTimeMs, bounds);
  }
  if (expr.op === 'count_values') {
    return evalCountValues(expr, series, evalTimeMs, bounds);
  }
  const op = expr.op;
  const value = evaluateExpr(expr.arg, series, evalTimeMs, bounds);
  if (value.kind !== 'vector') {
    throw badPromql(`aggregation "${op}" expects an instant vector argument`);
  }
  const quantile = op === 'quantile' ? evaluateScalarParameter(expr, series, evalTimeMs, bounds) : 0;
  const buckets = new Map<string, AggregateBucket>();
  for (const sample of value.samples) {
    const labels = groupLabels(sample.labels, expr.grouping);
    const key = labelsKey(labels);
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, createAggregateBucket(labels, sample.value));
      continue;
    }
    addToAggregateBucket(bucket, sample.value);
  }
  const out: PromqlInstantSample[] = [];
  for (const bucket of buckets.values()) {
    out.push({ labels: bucket.labels, value: aggregateValue(op, bucket, quantile) });
  }
  return { kind: 'vector', samples: sortInstantSamples(out) };
}

/** Evaluate a parsed PromQL expression at the given evaluation timestamp (ms). */
export function evaluatePromql(
  expr: PromqlExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds?: PromqlQueryBounds,
): PromqlValue {
  return evaluateExpr(expr, series, evalTimeMs, bounds ?? { startMs: evalTimeMs, endMs: evalTimeMs });
}

function evaluateExpr(
  expr: PromqlExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  switch (expr.kind) {
    case 'number':
      return { kind: 'scalar', value: expr.value };
    case 'selector':
      return evalSelector(expr, series, evalTimeMs, bounds);
    case 'unary':
      return evalUnary(expr, series, evalTimeMs, bounds);
    case 'binary':
      return evalBinary(expr, series, evalTimeMs, bounds);
    case 'set':
      return evalSet(expr, series, evalTimeMs, bounds);
    case 'call':
      return evalCall(expr, series, evalTimeMs, bounds);
    case 'aggregate':
      return evalAggregate(expr, series, evalTimeMs, bounds);
    case 'subquery':
      return evalSubquery(expr, series, evalTimeMs, bounds);
    case 'label_replace':
      return evalLabelReplace(expr, series, evalTimeMs, bounds);
    case 'label_join':
      return evalLabelJoin(expr, series, evalTimeMs, bounds);
  }
}

/** Format a sample value using Prometheus API string conventions. */
export function formatPromqlValue(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  if (Object.is(value, -0)) return '-0';
  return String(value);
}

/** Format millisecond timestamps as JSON seconds with millisecond precision. */
export function promqlTimestampSeconds(timestampMs: number): number {
  return Math.round(timestampMs) / 1000;
}
