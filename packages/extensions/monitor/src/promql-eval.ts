import {
  PROMQL_LOOKBACK_MS,
  badPromql,
  selectorMatches,
  type PromqlAggregateExpr,
  type PromqlAggregateOp,
  type PromqlBinaryExpr,
  type PromqlBinaryOp,
  type PromqlCallExpr,
  type PromqlComparisonOp,
  type PromqlExpr,
  type PromqlFunction,
  type PromqlGrouping,
  type PromqlSelectorExpr,
  type PromqlUnaryExpr,
} from './promql.ts';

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

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const nanos = BigInt(value);
  if (nanos > 9_223_372_036_854_775_807n) return null;
  return Number(nanos / 1_000_000n);
}

function attributeLabelValue(raw: unknown): string | null {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : null;
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  return null;
}

/**
 * Convert `obs_metrics` rows (name, value, nanosecond timestamp, attributes)
 * into queryable series. Malformed rows are skipped instead of failing a query.
 */
export function rowsToPromqlSeries(
  rows: readonly Readonly<Record<string, unknown>>[],
): readonly PromqlSeries[] {
  const buckets = new Map<string, { labels: PromqlLabels; samples: PromqlSample[] }>();
  for (const row of rows) {
    const name = row['name'];
    const value = row['value'];
    if (typeof name !== 'string' || name.length === 0) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const timestampMs = parseTimestampMs(row['timestamp']);
    if (timestampMs === null) continue;
    const rawLabels: Record<string, string> = { __name__: name };
    const attributes = row['attributes'];
    if (typeof attributes === 'object' && attributes !== null && !Array.isArray(attributes)) {
      for (const [key, raw] of Object.entries(attributes as Record<string, unknown>)) {
        if (key === '__name__' || key.length === 0) continue;
        const text = attributeLabelValue(raw);
        if (text === null) continue;
        rawLabels[key] = text;
      }
    }
    const labels = sortLabels(rawLabels);
    const key = labelsKey(labels);
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = { labels, samples: [] };
      buckets.set(key, bucket);
    }
    bucket.samples.push({ timestampMs, value });
  }
  const out: PromqlSeries[] = [];
  for (const bucket of buckets.values()) {
    bucket.samples.sort((a, b) => a.timestampMs - b.timestampMs);
    out.push({ labels: bucket.labels, samples: bucket.samples });
  }
  out.sort((a, b) => compareText(labelsKey(a.labels), labelsKey(b.labels)));
  return out;
}

export function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function evalSelector(
  expr: PromqlSelectorExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
): PromqlValue {
  if (expr.rangeMs !== null) {
    const endMs = evalTimeMs - expr.offsetMs;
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
  const endMs = evalTimeMs - expr.offsetMs;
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

function sortInstantSamples(samples: readonly PromqlInstantSample[]): readonly PromqlInstantSample[] {
  return [...samples].sort((a, b) => compareText(labelsKey(a.labels), labelsKey(b.labels)));
}

function dropNameSamples(samples: readonly PromqlInstantSample[]): readonly PromqlInstantSample[] {
  return sortInstantSamples(
    samples.map((sample) => ({ labels: dropName(sample.labels), value: sample.value })),
  );
}

function isComparison(op: PromqlBinaryOp): op is PromqlComparisonOp {
  return op === '==' || op === '!=' || op === '<' || op === '<=' || op === '>' || op === '>=';
}

type PromqlArithmeticOp = Exclude<PromqlBinaryOp, PromqlComparisonOp>;

function arithmetic(op: PromqlArithmeticOp, lhs: number, rhs: number): number {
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

function compare(op: PromqlComparisonOp, lhs: number, rhs: number): boolean {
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
): PromqlValue {
  const operand = evaluatePromql(expr.operand, series, evalTimeMs);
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
  if (!isComparison(op)) return arithmetic(op, lhs, rhs);
  if (!bool) throw badPromql('comparisons between scalars must use the bool modifier');
  return compare(op, lhs, rhs) ? 1 : 0;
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
    if (isComparison(op)) {
      const passed = compare(op, lhs, rhs);
      if (bool) out.push({ labels: dropName(sample.labels), value: passed ? 1 : 0 });
      else if (passed) out.push({ labels: sample.labels, value: sample.value });
    } else {
      out.push({ labels: dropName(sample.labels), value: arithmetic(op, lhs, rhs) });
    }
  }
  return { kind: 'vector', samples: sortInstantSamples(out) };
}

function applyVectorVector(
  op: PromqlBinaryOp,
  lhsSamples: readonly PromqlInstantSample[],
  rhsSamples: readonly PromqlInstantSample[],
  bool: boolean,
): PromqlValue {
  const rightByKey = new Map<string, PromqlInstantSample>();
  for (const sample of rhsSamples) rightByKey.set(labelsKey(dropName(sample.labels)), sample);
  const out: PromqlInstantSample[] = [];
  for (const lhsSample of lhsSamples) {
    const key = labelsKey(dropName(lhsSample.labels));
    const rhsSample = rightByKey.get(key);
    if (rhsSample === undefined) continue;
    if (isComparison(op)) {
      const passed = compare(op, lhsSample.value, rhsSample.value);
      if (bool) out.push({ labels: dropName(lhsSample.labels), value: passed ? 1 : 0 });
      else if (passed) out.push({ labels: lhsSample.labels, value: lhsSample.value });
    } else {
      out.push({
        labels: dropName(lhsSample.labels),
        value: arithmetic(op, lhsSample.value, rhsSample.value),
      });
    }
  }
  return { kind: 'vector', samples: sortInstantSamples(out) };
}

function evalBinary(
  expr: PromqlBinaryExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
): PromqlValue {
  const lhs = evaluatePromql(expr.lhs, series, evalTimeMs);
  const rhs = evaluatePromql(expr.rhs, series, evalTimeMs);
  if (lhs.kind === 'matrix' || rhs.kind === 'matrix') {
    throw badPromql(`binary operator "${expr.op}" expects scalar or instant vector operands`);
  }
  if (lhs.kind === 'vector') {
    if (rhs.kind === 'scalar') {
      return applyVectorScalar(expr.op, lhs.samples, rhs.value, expr.bool, false);
    }
    return applyVectorVector(expr.op, lhs.samples, rhs.samples, expr.bool);
  }
  if (rhs.kind === 'vector') {
    return applyVectorScalar(expr.op, rhs.samples, lhs.value, expr.bool, true);
  }
  return { kind: 'scalar', value: applyScalarComparison(expr.op, lhs.value, rhs.value, expr.bool) };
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
    if (resultValue > 0 && first.value >= 0) {
      const durationToZero = sampledInterval * (first.value / resultValue);
      if (durationToZero < durationToStart) durationToStart = durationToZero;
    }
  } else {
    resultValue = last.value - first.value;
  }
  const extrapolationThreshold = averageDurationBetweenSamples * 1.1;
  let extrapolateToInterval = sampledInterval;
  if (durationToStart >= extrapolationThreshold) durationToStart = averageDurationBetweenSamples / 2;
  extrapolateToInterval += durationToStart;
  if (durationToEnd >= extrapolationThreshold) durationToEnd = averageDurationBetweenSamples / 2;
  extrapolateToInterval += durationToEnd;
  let factor = extrapolateToInterval / sampledInterval;
  if (isRate) factor /= windowMs / 1000;
  return resultValue * factor;
}

function evalRangeFunction(
  func: PromqlFunction,
  samples: readonly PromqlSample[],
  windowMs: number,
  endMs: number,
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
  }
}

function evalCall(
  expr: PromqlCallExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
): PromqlValue {
  const value = evaluatePromql(expr.arg, series, evalTimeMs);
  if (value.kind !== 'matrix') {
    throw badPromql(`function "${expr.func}" expects a range vector argument`);
  }
  const samples: PromqlInstantSample[] = [];
  for (const entry of value.series) {
    const result = evalRangeFunction(expr.func, entry.samples, value.windowMs, value.endMs);
    if (result === null) continue;
    samples.push({ labels: dropName(entry.labels), value: result });
  }
  return { kind: 'vector', samples: dropNameSamples(samples) };
}

function groupLabels(labels: PromqlLabels, grouping: PromqlGrouping | null): PromqlLabels {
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

function aggregateValue(op: PromqlAggregateOp, bucket: {
  readonly sum: number;
  readonly count: number;
  readonly minimum: number;
  readonly maximum: number;
}): number {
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
  }
}

function evalAggregate(
  expr: PromqlAggregateExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
): PromqlValue {
  const value = evaluatePromql(expr.arg, series, evalTimeMs);
  if (value.kind !== 'vector') {
    throw badPromql(`aggregation "${expr.op}" expects an instant vector argument`);
  }
  const buckets = new Map<
    string,
    { labels: PromqlLabels; sum: number; count: number; minimum: number; maximum: number }
  >();
  for (const sample of value.samples) {
    const labels = groupLabels(sample.labels, expr.grouping);
    const key = labelsKey(labels);
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = { labels, sum: 0, count: 0, minimum: Infinity, maximum: -Infinity };
      buckets.set(key, bucket);
    }
    bucket.sum += sample.value;
    bucket.count += 1;
    if (sample.value < bucket.minimum) bucket.minimum = sample.value;
    if (sample.value > bucket.maximum) bucket.maximum = sample.value;
  }
  const out: PromqlInstantSample[] = [];
  for (const bucket of buckets.values()) {
    out.push({ labels: bucket.labels, value: aggregateValue(expr.op, bucket) });
  }
  return { kind: 'vector', samples: sortInstantSamples(out) };
}

/** Evaluate a parsed PromQL expression at the given evaluation timestamp (ms). */
export function evaluatePromql(
  expr: PromqlExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
): PromqlValue {
  switch (expr.kind) {
    case 'number':
      return { kind: 'scalar', value: expr.value };
    case 'selector':
      return evalSelector(expr, series, evalTimeMs);
    case 'unary':
      return evalUnary(expr, series, evalTimeMs);
    case 'binary':
      return evalBinary(expr, series, evalTimeMs);
    case 'call':
      return evalCall(expr, series, evalTimeMs);
    case 'aggregate':
      return evalAggregate(expr, series, evalTimeMs);
  }
}

/** Format a sample value using Prometheus API string conventions. */
export function formatPromqlValue(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  return String(value);
}

/** Format millisecond timestamps as JSON seconds with millisecond precision. */
export function promqlTimestampSeconds(timestampMs: number): number {
  return Math.round(timestampMs) / 1000;
}
