import {
  PROMQL_DATE_FUNCTIONS,
  PROMQL_LOOKBACK_MS,
  PROMQL_MATH_FUNCTIONS,
  matcherAccepts,
  type PromqlAggregateExpr,
  type PromqlAggregateOp,
  type PromqlBinaryExpr,
  type PromqlBinaryOp,
  type PromqlCallExpr,
  type PromqlDateFunction,
  type PromqlExpr,
  type PromqlGrouping,
  type PromqlLabelJoinExpr,
  type PromqlLabelReplaceExpr,
  type PromqlMatcher,
  type PromqlMathFunction,
  type PromqlSelectorExpr,
  type PromqlSetExpr,
} from './promql.ts';
import {
  applyArithmetic,
  applyLabelJoin,
  applyLabelReplace,
  applyVectorSet,
  applyVectorVector,
  compareText,
  compareValues,
  countValuesLabelName,
  countValuesLabels,
  dateFieldValue,
  dropName,
  evalRangeFunction,
  evaluatePromql,
  formatGoFloatFixed,
  goMax,
  goMin,
  groupLabels,
  isComparisonOp,
  isRangeFunction,
  labelsKey,
  mathFunction,
  promqlRowEntry,
  quantileValue,
  rowsToPromqlSeries,
  sortByValue,
  sortInstantSamples,
  topkLimit,
  type PromqlInstantSample,
  type PromqlLabels,
  type PromqlPerSeriesRangeFunction,
  type PromqlQueryBounds,
  type PromqlSample,
  type PromqlSeries,
  type PromqlValue,
} from './promql-eval.ts';

export type ScalarAggregation = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'group' | 'stddev' | 'stdvar';

export const SCALAR_AGGREGATIONS = new Set<PromqlAggregateOp>([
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

/** Evaluates a range-vector function over one series window. */
type RangeSourceEvaluator = (
  samples: readonly PromqlSample[],
  windowMs: number,
  endMs: number,
) => number | null;

interface PushdownSource {
  readonly selector: PromqlSelectorExpr;
  readonly dropsName: boolean;
  readonly transform: ((value: number, timestampMs: number) => number | null) | null;
  readonly range: RangeSourceEvaluator | null;
  /** Rows are ordered by the final label key, matching the shared evaluator's sort. */
  readonly sortedByFinal: boolean;
}

/**
 * Compiled vector expression. A single-selector chain stays a `series` plan;
 * vector-vector operations become `binary` nodes evaluated through the shared
 * matching function; set operators become `set` nodes; scalar wrappers become
 * `map` nodes; label rewrites and value sorts keep their own node kinds.
 */
type PushdownPlan =
  | { readonly kind: 'series'; readonly source: PushdownSource }
  | {
      readonly kind: 'binary';
      readonly expr: PromqlBinaryExpr;
      readonly lhs: PushdownPlan;
      readonly rhs: PushdownPlan;
    }
  | {
      readonly kind: 'set';
      readonly expr: PromqlSetExpr;
      readonly lhs: PushdownPlan;
      readonly rhs: PushdownPlan;
    }
  | {
      readonly kind: 'label';
      readonly input: PushdownPlan;
      readonly apply: (samples: readonly PromqlInstantSample[]) => readonly PromqlInstantSample[];
    }
  | { readonly kind: 'sort'; readonly input: PushdownPlan; readonly descending: boolean }
  | {
      readonly kind: 'map';
      readonly input: PushdownPlan;
      readonly dropsName: boolean;
      readonly sorted: boolean;
      readonly transform: (value: number) => number | null;
    };

interface PushdownAggregate {
  readonly expr: PromqlAggregateExpr;
  readonly plan: PushdownPlan;
  readonly scalarParam: number | null;
}

function mapPlan(
  input: PushdownPlan,
  dropsName: boolean,
  sorted: boolean,
  transform: (value: number) => number | null,
): PushdownPlan {
  return { kind: 'map', input, dropsName, sorted, transform };
}

function applyTransform(source: PushdownSource, value: number, timestampMs: number): number | null {
  return source.transform === null ? value : source.transform(value, timestampMs);
}

function compileScalarValue(
  expr: PromqlExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): number | null {
  const selectors: PromqlSelectorExpr[] = [];
  collectSelectors(expr, selectors);
  if (selectors.length > 0) return null;
  const value = evaluatePromql(expr, [], evalTimeMs, bounds);
  return value.kind === 'scalar' ? value.value : null;
}

function compileBinarySource(
  expr: PromqlBinaryExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PushdownSource | null {
  if (expr.matching !== null) return null;
  const left = compileSource(expr.lhs, evalTimeMs, bounds);
  const right = compileSource(expr.rhs, evalTimeMs, bounds);
  if ((left === null) === (right === null)) return null;
  const operand = left ?? right!;
  const scalar = compileScalarValue(left === null ? expr.lhs : expr.rhs, evalTimeMs, bounds);
  if (scalar === null) return null;
  const scalarFirst = left === null;
  const op = expr.op;
  const preserve = isComparisonOp(op) && !expr.bool;
  return {
    selector: operand.selector,
    dropsName: preserve ? operand.dropsName : true,
    transform: (value, timestampMs) => {
      const inner = applyTransform(operand, value, timestampMs);
      if (inner === null) return null;
      const lhs = scalarFirst ? scalar : inner;
      const rhs = scalarFirst ? inner : scalar;
      if (isComparisonOp(op)) {
        const passed = compareValues(op, lhs, rhs);
        return preserve ? (passed ? inner : null) : passed ? 1 : 0;
      }
      return applyArithmetic(op, lhs, rhs);
    },
    range: operand.range,
    sortedByFinal: true,
  };
}

function compileCallSource(
  expr: PromqlCallExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PushdownSource | null {
  const func = expr.func;
  if (func === 'timestamp') {
    const arg = expr.args[0]!;
    if (arg.kind === 'selector' && arg.rangeMs === null) {
      return {
        selector: arg,
        dropsName: true,
        transform: (_value, timestampMs) => timestampMs / 1000,
        range: null,
        sortedByFinal: true,
      };
    }
    const inner = compileSource(arg, evalTimeMs, bounds);
    if (inner === null) return null;
    const seconds = evalTimeMs / 1000;
    return {
      selector: inner.selector,
      dropsName: true,
      transform: (value, timestampMs) =>
        applyTransform(inner, value, timestampMs) === null ? null : seconds,
      range: inner.range,
      sortedByFinal: true,
    };
  }
  if (func === 'round') {
    const inner = compileSource(expr.args[0]!, evalTimeMs, bounds);
    if (inner === null) return null;
    let toNearest = 1;
    if (expr.args.length === 2) {
      const bound = compileScalarValue(expr.args[1]!, evalTimeMs, bounds);
      if (bound === null) return null;
      toNearest = bound;
    }
    const inverse = 1 / toNearest;
    return {
      selector: inner.selector,
      dropsName: true,
      transform: (value, timestampMs) => {
        const current = applyTransform(inner, value, timestampMs);
        return current === null ? null : Math.floor(current * inverse + 0.5) / inverse;
      },
      range: inner.range,
      sortedByFinal: true,
    };
  }
  if (func === 'clamp' || func === 'clamp_min' || func === 'clamp_max') {
    const inner = compileSource(expr.args[0]!, evalTimeMs, bounds);
    if (inner === null) return null;
    const bound = compileScalarValue(expr.args[1]!, evalTimeMs, bounds);
    if (bound === null) return null;
    const upper = func === 'clamp' ? compileScalarValue(expr.args[2]!, evalTimeMs, bounds) : 0;
    if (upper === null) return null;
    return {
      selector: inner.selector,
      dropsName: true,
      transform: (value, timestampMs) => {
        const current = applyTransform(inner, value, timestampMs);
        if (current === null) return null;
        if (func === 'clamp') return upper < bound ? null : goMax(bound, goMin(upper, current));
        return func === 'clamp_min' ? goMax(current, bound) : goMin(bound, current);
      },
      range: inner.range,
      sortedByFinal: true,
    };
  }
  const args = expr.args;
  if (func !== 'absent_over_time' && isRangeFunction(func)) {
    const expected = func === 'quantile_over_time' || func === 'predict_linear' ? 2 : 1;
    if (args.length !== expected) return null;
    let matrixArg: PromqlExpr;
    let quantileArg = 0;
    let durationArg = 0;
    if (func === 'quantile_over_time') {
      const parsed = compileScalarValue(args[0]!, evalTimeMs, bounds);
      if (parsed === null) return null;
      quantileArg = parsed;
      matrixArg = args[1]!;
    } else if (func === 'predict_linear') {
      const parsed = compileScalarValue(args[1]!, evalTimeMs, bounds);
      if (parsed === null) return null;
      durationArg = parsed;
      matrixArg = args[0]!;
    } else {
      matrixArg = args[0]!;
    }
    if (matrixArg.kind !== 'selector' || matrixArg.rangeMs === null) return null;
    const rangeFunc = func as PromqlPerSeriesRangeFunction;
    return {
      selector: matrixArg,
      dropsName: true,
      transform: null,
      range: (samples, windowMs, endMs) =>
        evalRangeFunction(rangeFunc, samples, windowMs, endMs, quantileArg, durationArg, evalTimeMs),
      sortedByFinal: true,
    };
  }
  if ((PROMQL_MATH_FUNCTIONS as readonly string[]).includes(func)) {
    const inner = compileSource(args[0]!, evalTimeMs, bounds);
    if (inner === null) return null;
    return {
      selector: inner.selector,
      dropsName: true,
      transform: (value, timestampMs) => {
        const current = applyTransform(inner, value, timestampMs);
        return current === null ? null : mathFunction(func as PromqlMathFunction, current);
      },
      range: inner.range,
      sortedByFinal: true,
    };
  }
  if (args.length === 1 && (PROMQL_DATE_FUNCTIONS as readonly string[]).includes(func)) {
    const inner = compileSource(args[0]!, evalTimeMs, bounds);
    if (inner === null) return null;
    return {
      selector: inner.selector,
      dropsName: true,
      transform: (value, timestampMs) => {
        const current = applyTransform(inner, value, timestampMs);
        return current === null ? null : dateFieldValue(func as PromqlDateFunction, current);
      },
      range: inner.range,
      sortedByFinal: true,
    };
  }
  return null;
}

function compileSource(
  expr: PromqlExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PushdownSource | null {
  switch (expr.kind) {
    case 'selector':
      return expr.rangeMs === null
        ? { selector: expr, dropsName: false, transform: null, range: null, sortedByFinal: true }
        : null;
    case 'unary': {
      const operand = compileSource(expr.operand, evalTimeMs, bounds);
      if (operand === null) return null;
      if (expr.op === '+') return operand;
      return {
        selector: operand.selector,
        dropsName: true,
        transform: (value, timestampMs) => {
          const inner = applyTransform(operand, value, timestampMs);
          return inner === null ? null : -inner;
        },
        range: operand.range,
        sortedByFinal: operand.dropsName ? operand.sortedByFinal : false,
      };
    }
    case 'binary':
      return compileBinarySource(expr, evalTimeMs, bounds);
    case 'call':
      return compileCallSource(expr, evalTimeMs, bounds);
    default:
      return null;
  }
}

function scalarMapPlan(
  input: PushdownPlan,
  op: PromqlBinaryOp,
  bool: boolean,
  scalar: number,
  scalarFirst: boolean,
): PushdownPlan {
  const preserve = isComparisonOp(op) && !bool;
  return mapPlan(input, !preserve, true, (value) => {
    const lhs = scalarFirst ? scalar : value;
    const rhs = scalarFirst ? value : scalar;
    if (isComparisonOp(op)) {
      const passed = compareValues(op, lhs, rhs);
      if (preserve) return passed ? value : null;
      return passed ? 1 : 0;
    }
    return applyArithmetic(op, lhs, rhs);
  });
}

function compileBinaryPlan(
  expr: PromqlBinaryExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PushdownPlan | null {
  const lhs = compilePlan(expr.lhs, evalTimeMs, bounds);
  const rhs = compilePlan(expr.rhs, evalTimeMs, bounds);
  if (lhs !== null && rhs !== null) return { kind: 'binary', expr, lhs, rhs };
  // Vector matching with a scalar operand is invalid in PromQL; leave it to
  // the shared evaluator so the error message stays identical.
  if (expr.matching !== null) return null;
  if (lhs !== null) {
    const scalar = compileScalarValue(expr.rhs, evalTimeMs, bounds);
    return scalar === null ? null : scalarMapPlan(lhs, expr.op, expr.bool, scalar, false);
  }
  if (rhs !== null) {
    const scalar = compileScalarValue(expr.lhs, evalTimeMs, bounds);
    return scalar === null ? null : scalarMapPlan(rhs, expr.op, expr.bool, scalar, true);
  }
  return null;
}

function compileSetPlan(
  expr: PromqlSetExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PushdownPlan | null {
  const lhs = compilePlan(expr.lhs, evalTimeMs, bounds);
  if (lhs === null) return null;
  const rhs = compilePlan(expr.rhs, evalTimeMs, bounds);
  if (rhs === null) return null;
  return { kind: 'set', expr, lhs, rhs };
}

function compileLabelPlan(
  expr: PromqlLabelReplaceExpr | PromqlLabelJoinExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PushdownPlan | null {
  const input = compilePlan(expr.metric, evalTimeMs, bounds);
  if (input === null) return null;
  const apply =
    expr.kind === 'label_replace'
      ? (samples: readonly PromqlInstantSample[]) => applyLabelReplace(expr, samples)
      : (samples: readonly PromqlInstantSample[]) => applyLabelJoin(expr, samples);
  return { kind: 'label', input, apply };
}

function compileCallPlan(
  expr: PromqlCallExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PushdownPlan | null {
  const func = expr.func;
  const args = expr.args;
  if (func === 'sort' || func === 'sort_desc') {
    if (args.length !== 1) return null;
    const input = compilePlan(args[0]!, evalTimeMs, bounds);
    if (input === null) return null;
    return { kind: 'sort', input, descending: func === 'sort_desc' };
  }
  if (func === 'timestamp') {
    if (args.length !== 1) return null;
    const input = compilePlan(args[0]!, evalTimeMs, bounds);
    if (input === null) return null;
    const seconds = evalTimeMs / 1000;
    return mapPlan(input, true, true, () => seconds);
  }
  if (func === 'round') {
    if (args.length !== 1 && args.length !== 2) return null;
    const input = compilePlan(args[0]!, evalTimeMs, bounds);
    if (input === null) return null;
    let toNearest = 1;
    if (args.length === 2) {
      const parsed = compileScalarValue(args[1]!, evalTimeMs, bounds);
      if (parsed === null) return null;
      toNearest = parsed;
    }
    const inverse = 1 / toNearest;
    return mapPlan(input, true, true, (value) => Math.floor(value * inverse + 0.5) / inverse);
  }
  if (func === 'clamp' || func === 'clamp_min' || func === 'clamp_max') {
    const expected = func === 'clamp' ? 3 : 2;
    if (args.length !== expected) return null;
    const input = compilePlan(args[0]!, evalTimeMs, bounds);
    if (input === null) return null;
    const bound = compileScalarValue(args[1]!, evalTimeMs, bounds);
    if (bound === null) return null;
    let upper = 0;
    if (func === 'clamp') {
      const parsed = compileScalarValue(args[2]!, evalTimeMs, bounds);
      if (parsed === null) return null;
      upper = parsed;
    }
    return mapPlan(input, true, true, (value) => {
      if (func === 'clamp') return upper < bound ? null : goMax(bound, goMin(upper, value));
      return func === 'clamp_min' ? goMax(value, bound) : goMin(bound, value);
    });
  }
  if ((PROMQL_MATH_FUNCTIONS as readonly string[]).includes(func)) {
    if (args.length !== 1) return null;
    const input = compilePlan(args[0]!, evalTimeMs, bounds);
    if (input === null) return null;
    return mapPlan(input, true, true, (value) => mathFunction(func as PromqlMathFunction, value));
  }
  if ((PROMQL_DATE_FUNCTIONS as readonly string[]).includes(func)) {
    if (args.length !== 1) return null;
    const input = compilePlan(args[0]!, evalTimeMs, bounds);
    if (input === null) return null;
    return mapPlan(input, true, true, (value) => dateFieldValue(func as PromqlDateFunction, value));
  }
  return null;
}

/**
 * Compile any expression the index can evaluate without materializing series:
 * a single-selector chain first, then vector-vector binary expressions wrapped
 * in scalar functions or vector-scalar operations.
 */
function compilePlan(
  expr: PromqlExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PushdownPlan | null {
  const source = compileSource(expr, evalTimeMs, bounds);
  if (source !== null) return { kind: 'series', source };
  switch (expr.kind) {
    case 'unary': {
      const input = compilePlan(expr.operand, evalTimeMs, bounds);
      if (input === null) return null;
      if (expr.op === '+') return input;
      return mapPlan(input, true, false, (value) => -value);
    }
    case 'binary':
      return compileBinaryPlan(expr, evalTimeMs, bounds);
    case 'set':
      return compileSetPlan(expr, evalTimeMs, bounds);
    case 'call':
      return compileCallPlan(expr, evalTimeMs, bounds);
    case 'label_replace':
    case 'label_join':
      return compileLabelPlan(expr, evalTimeMs, bounds);
    default:
      return null;
  }
}

function compileAggregate(
  expr: PromqlExpr,
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PushdownAggregate | null {
  if (expr.kind !== 'aggregate') return null;
  const plan = compilePlan(expr.arg, evalTimeMs, bounds);
  if (plan === null) return null;
  const op = expr.op;
  if (SCALAR_AGGREGATIONS.has(op)) {
    return expr.param === null ? { expr, plan, scalarParam: null } : null;
  }
  if (op === 'count_values') {
    return expr.param?.kind === 'string' ? { expr, plan, scalarParam: null } : null;
  }
  if (expr.param?.kind !== 'scalar') return null;
  const scalarParam = compileScalarValue(expr.param.expr, evalTimeMs, bounds);
  return scalarParam === null ? null : { expr, plan, scalarParam };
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

/** Latest sample in the instant lookback window, or null when absent or pruned. */
function latestSeriesSample(
  entry: IndexedSeries,
  endMs: number,
  minMs: number,
): PromqlSample | null {
  if (entry.maxTimestampMs <= minMs || entry.minTimestampMs > endMs) return null;
  if (entry.samples.length === 1) return entry.samples[0]!;
  return latestSampleInWindow(entry.samples, endMs, minMs);
}

/** Samples in the half-open window `(startMs, endMs]` in timestamp order. */
function samplesInWindow(
  samples: readonly PromqlSample[],
  startMs: number,
  endMs: number,
): readonly PromqlSample[] {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples[middle]!.timestampMs <= startMs) low = middle + 1;
    else high = middle;
  }
  const first = low;
  high = samples.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples[middle]!.timestampMs <= endMs) low = middle + 1;
    else high = middle;
  }
  return samples.slice(first, low);
}

/** Read the source value for one series: latest sample or range window, then transform. */
function evaluateSourceValue(
  entry: IndexedSeries,
  source: PushdownSource,
  endMs: number,
  minMs: number,
): number | null {
  if (source.range !== null) {
    const windowMs = source.selector.rangeMs!;
    const startMs = endMs - windowMs;
    if (entry.maxTimestampMs <= startMs || entry.minTimestampMs > endMs) return null;
    const samples = samplesInWindow(entry.samples, startMs, endMs);
    if (samples.length === 0) return null;
    const value = source.range(samples, windowMs, endMs);
    return value === null ? null : applyTransform(source, value, endMs);
  }
  const sample = latestSeriesSample(entry, endMs, minMs);
  if (sample === null) return null;
  return applyTransform(source, sample.value, sample.timestampMs);
}

function groupedLabels(
  entry: IndexedSeries,
  source: PushdownSource,
  grouping: PromqlGrouping,
): PromqlLabels {
  if (!source.dropsName) return groupLabels(entry.labels, grouping);
  if (grouping.mode === 'by' && !grouping.labels.includes('__name__')) {
    return groupLabels(entry.labels, grouping);
  }
  return groupLabels(dropName(entry.labels), grouping);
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

function aggregateValue(op: ScalarAggregation, bucket: AggregateBucket): number {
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

export function seriesIdentity(labels: PromqlLabels): string {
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

export function isUniversalNameMatcher(matcher: PromqlMatcher): boolean {
  return (
    matcher.name === '__name__' &&
    matcher.op === '=~' &&
    (matcher.value === '.+' || matcher.value === '.*')
  );
}

export function collectSelectors(node: unknown, out: PromqlSelectorExpr[]): void {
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

  #sortedOrder(): readonly number[] {
    if (this.#sorted === null) {
      const sortKeys = new Array<string>(this.#series.length);
      for (let index = 0; index < this.#series.length; index += 1) {
        sortKeys[index] = this.#sortKey(this.#series[index]!);
      }
      this.#sorted = this.#allIndices
        .slice()
        .sort((left, right) => compareText(sortKeys[left]!, sortKeys[right]!));
    }
    return this.#sorted;
  }

  #sortedSeries(): readonly PromqlSeries[] {
    return this.#sortedOrder().map((index) => this.#series[index]!);
  }

  #orderedIndices(indices: readonly number[]): readonly number[] {
    if (indices.length === this.#series.length) return this.#sortedOrder();
    const sortKeys = new Map<number, string>();
    for (const index of indices) sortKeys.set(index, this.#sortKey(this.#series[index]!));
    return indices
      .slice()
      .sort((left, right) =>
        compareText(sortKeys.get(left)!, sortKeys.get(right)!),
      );
  }

  #orderedSeries(indices: readonly number[]): readonly PromqlSeries[] {
    return this.#orderedIndices(indices).map((index) => this.#series[index]!);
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
    return compileAggregate(expr, 0, { startMs: 0, endMs: 0 }) !== null;
  }

  /**
   * Evaluate an aggregation directly over selector postings and per-series
   * sample columns. All twelve aggregation operators are pushed down together
   * with scalar functions and vector-scalar binary expressions rooted at one
   * instant selector; every other expression falls back to the shared
   * evaluator over candidate series.
   */
  query(
    expr: PromqlExpr,
    evalTimeMs: number,
    bounds: PromqlQueryBounds = { startMs: evalTimeMs, endMs: evalTimeMs },
  ): PromqlValue {
    const pushdown = compileAggregate(expr, evalTimeMs, bounds);
    if (pushdown !== null) return this.#evaluateAggregate(pushdown, evalTimeMs, bounds);
    return evaluatePromql(expr, this.candidates(expr), evalTimeMs, bounds);
  }

  #evaluateAggregate(
    compiled: PushdownAggregate,
    evalTimeMs: number,
    bounds: PromqlQueryBounds,
  ): PromqlValue {
    const { expr, plan, scalarParam } = compiled;
    if (plan.kind !== 'series') return this.#evaluatePlanAggregate(compiled, evalTimeMs, bounds);
    const source = plan.source;
    const op = expr.op;
    const endMs = anchorMsFor(source.selector, evalTimeMs, bounds) - source.selector.offsetMs;
    const minMs = endMs - PROMQL_LOOKBACK_MS;
    if (op === 'topk' || op === 'bottomk') {
      return this.#evaluateTopK(compiled.expr, source, scalarParam!, endMs, minMs);
    }
    if (op === 'count_values') return this.#evaluateCountValues(compiled.expr, source, endMs, minMs);
    if (op === 'quantile') return this.#evaluateQuantile(compiled.expr, source, scalarParam!, endMs, minMs);
    const indices = this.#sourceIndices(source);
    const grouping = expr.grouping;
    if (grouping === null) {
      let count = 0;
      let sum = 0;
      let minimum = 0;
      let maximum = 0;
      let mean = 0;
      let m2 = 0;
      for (const index of indices) {
        const entry = this.#series[index]!;
        const value = evaluateSourceValue(entry, source, endMs, minMs);
        if (value === null) continue;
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
      const value = evaluateSourceValue(entry, source, endMs, minMs);
      if (value === null) continue;
      const labels = groupedLabels(entry, source, grouping);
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

  #evaluateTopK(
    expr: PromqlAggregateExpr,
    source: PushdownSource,
    param: number,
    endMs: number,
    minMs: number,
  ): PromqlValue {
    const limit = topkLimit(param);
    if (limit === 0) return { kind: 'vector', samples: [] };
    const descending = expr.op === 'topk';
    const indices = this.#sourceIndices(source);
    const buckets = new Map<string, PromqlInstantSample[]>();
    for (const index of indices) {
      const entry = this.#series[index]!;
      const value = evaluateSourceValue(entry, source, endMs, minMs);
      if (value === null) continue;
      const labels = source.dropsName ? dropName(entry.labels) : entry.labels;
      const key = labelsKey(groupLabels(labels, expr.grouping));
      const item: PromqlInstantSample = { labels, value };
      const bucket = buckets.get(key);
      if (bucket === undefined) buckets.set(key, [item]);
      else bucket.push(item);
    }
    const out: PromqlInstantSample[] = [];
    for (const bucket of buckets.values()) {
      for (const item of sortByValue(bucket, descending).slice(0, limit)) out.push(item);
    }
    return { kind: 'vector', samples: out };
  }

  #evaluateQuantile(
    expr: PromqlAggregateExpr,
    source: PushdownSource,
    param: number,
    endMs: number,
    minMs: number,
  ): PromqlValue {
    const indices = this.#sourceIndices(source);
    const grouping = expr.grouping;
    if (grouping === null) {
      const values: number[] = [];
      for (const index of indices) {
        const entry = this.#series[index]!;
        const value = evaluateSourceValue(entry, source, endMs, minMs);
        if (value !== null) values.push(value);
      }
      if (values.length === 0) return { kind: 'vector', samples: [] };
      return {
        kind: 'vector',
        samples: [{ labels: {}, value: quantileValue(param, values) }],
      };
    }
    const buckets = new Map<string, { readonly labels: PromqlLabels; readonly values: number[] }>();
    for (const index of indices) {
      const entry = this.#series[index]!;
      const value = evaluateSourceValue(entry, source, endMs, minMs);
      if (value === null) continue;
      const labels = groupedLabels(entry, source, grouping);
      const key = labelsKey(labels);
      const bucket = buckets.get(key);
      if (bucket === undefined) buckets.set(key, { labels, values: [value] });
      else bucket.values.push(value);
    }
    const samples: PromqlInstantSample[] = [];
    for (const bucket of buckets.values()) {
      samples.push({ labels: bucket.labels, value: quantileValue(param, bucket.values) });
    }
    return { kind: 'vector', samples: sortInstantSamples(samples) };
  }

  #evaluateCountValues(
    expr: PromqlAggregateExpr,
    source: PushdownSource,
    endMs: number,
    minMs: number,
  ): PromqlValue {
    const labelName = countValuesLabelName(expr);
    const indices = this.#sourceIndices(source);
    const buckets = new Map<string, { readonly labels: PromqlLabels; count: number }>();
    for (const index of indices) {
      const entry = this.#series[index]!;
      const value = evaluateSourceValue(entry, source, endMs, minMs);
      if (value === null) continue;
      const base = source.dropsName ? dropName(entry.labels) : entry.labels;
      const metric: PromqlLabels = { ...base, [labelName]: formatGoFloatFixed(value) };
      const labels = countValuesLabels(metric, labelName, expr.grouping);
      const key = labelsKey(labels);
      const bucket = buckets.get(key);
      if (bucket === undefined) buckets.set(key, { labels, count: 1 });
      else bucket.count += 1;
    }
    const samples: PromqlInstantSample[] = [];
    for (const bucket of buckets.values()) {
      samples.push({ labels: bucket.labels, value: bucket.count });
    }
    return { kind: 'vector', samples: sortInstantSamples(samples) };
  }

  /**
   * Indices in the order the shared evaluator emits the source's rows. The
   * canonical order already equals the sorted order unless a transform drops
   * `__name__` across several metric names.
   */
  #sourceIndices(source: PushdownSource): readonly number[] {
    const indices = this.#orderedIndices(this.#matchIndices(source.selector));
    if (!source.dropsName || !source.sortedByFinal || indices.length === 0) return indices;
    const firstName = this.#series[indices[0]!]!.labels['__name__'];
    for (let position = 1; position < indices.length; position += 1) {
      if (this.#series[indices[position]!]!.labels['__name__'] !== firstName) {
        return indices
          .slice()
          .sort((left, right) =>
            compareText(
              labelsKey(dropName(this.#series[left]!.labels)),
              labelsKey(dropName(this.#series[right]!.labels)),
            ),
          );
      }
    }
    return indices;
  }

  #evaluateSeriesSamples(
    source: PushdownSource,
    evalTimeMs: number,
    bounds: PromqlQueryBounds,
  ): PromqlInstantSample[] {
    const endMs = anchorMsFor(source.selector, evalTimeMs, bounds) - source.selector.offsetMs;
    const minMs = endMs - PROMQL_LOOKBACK_MS;
    const samples: PromqlInstantSample[] = [];
    for (const index of this.#sourceIndices(source)) {
      const entry = this.#series[index]!;
      const value = evaluateSourceValue(entry, source, endMs, minMs);
      if (value === null) continue;
      samples.push({ labels: source.dropsName ? dropName(entry.labels) : entry.labels, value });
    }
    return samples;
  }

  #evaluatePlan(
    plan: PushdownPlan,
    evalTimeMs: number,
    bounds: PromqlQueryBounds,
  ): readonly PromqlInstantSample[] {
    switch (plan.kind) {
      case 'series':
        return this.#evaluateSeriesSamples(plan.source, evalTimeMs, bounds);
      case 'binary': {
        const lhs = this.#evaluatePlan(plan.lhs, evalTimeMs, bounds);
        const rhs = this.#evaluatePlan(plan.rhs, evalTimeMs, bounds);
        return applyVectorVector(plan.expr.op, lhs, rhs, plan.expr.bool, plan.expr.matching);
      }
      case 'set': {
        const lhs = this.#evaluatePlan(plan.lhs, evalTimeMs, bounds);
        const rhs = this.#evaluatePlan(plan.rhs, evalTimeMs, bounds);
        return applyVectorSet(plan.expr.op, lhs, rhs, plan.expr.matching);
      }
      case 'label':
        return plan.apply(this.#evaluatePlan(plan.input, evalTimeMs, bounds));
      case 'sort':
        return sortByValue(this.#evaluatePlan(plan.input, evalTimeMs, bounds), plan.descending);
      case 'map': {
        const out: PromqlInstantSample[] = [];
        for (const sample of this.#evaluatePlan(plan.input, evalTimeMs, bounds)) {
          const value = plan.transform(sample.value);
          if (value === null) continue;
          out.push({ labels: plan.dropsName ? dropName(sample.labels) : sample.labels, value });
        }
        return plan.sorted ? sortInstantSamples(out) : out;
      }
    }
  }

  /** Aggregate a compiled plan that contains a vector-vector operation. */
  #evaluatePlanAggregate(
    compiled: PushdownAggregate,
    evalTimeMs: number,
    bounds: PromqlQueryBounds,
  ): PromqlValue {
    const { expr, plan, scalarParam } = compiled;
    const op = expr.op;
    if (op === 'topk' || op === 'bottomk') {
      const limit = topkLimit(scalarParam!);
      if (limit === 0) return { kind: 'vector', samples: [] };
      const samples = this.#evaluatePlan(plan, evalTimeMs, bounds);
      const maxCount = Math.min(limit, samples.length);
      const buckets = new Map<string, PromqlInstantSample[]>();
      for (const sample of samples) {
        const key = labelsKey(groupLabels(sample.labels, expr.grouping));
        const bucket = buckets.get(key);
        if (bucket === undefined) buckets.set(key, [sample]);
        else bucket.push(sample);
      }
      const descending = op === 'topk';
      const out: PromqlInstantSample[] = [];
      for (const bucket of buckets.values()) {
        for (const sample of sortByValue(bucket, descending).slice(0, maxCount)) out.push(sample);
      }
      return { kind: 'vector', samples: out };
    }
    if (op === 'count_values') {
      const labelName = countValuesLabelName(expr);
      const samples = this.#evaluatePlan(plan, evalTimeMs, bounds);
      const buckets = new Map<string, { readonly labels: PromqlLabels; count: number }>();
      for (const sample of samples) {
        const metric: PromqlLabels = { ...sample.labels, [labelName]: formatGoFloatFixed(sample.value) };
        const labels = countValuesLabels(metric, labelName, expr.grouping);
        const key = labelsKey(labels);
        const bucket = buckets.get(key);
        if (bucket === undefined) buckets.set(key, { labels, count: 1 });
        else bucket.count += 1;
      }
      const out: PromqlInstantSample[] = [];
      for (const bucket of buckets.values()) out.push({ labels: bucket.labels, value: bucket.count });
      return { kind: 'vector', samples: sortInstantSamples(out) };
    }
    const samples = this.#evaluatePlan(plan, evalTimeMs, bounds);
    if (op === 'quantile') {
      const buckets = new Map<string, { readonly labels: PromqlLabels; readonly values: number[] }>();
      for (const sample of samples) {
        const labels = groupLabels(sample.labels, expr.grouping);
        const key = labelsKey(labels);
        const bucket = buckets.get(key);
        if (bucket === undefined) buckets.set(key, { labels, values: [sample.value] });
        else bucket.values.push(sample.value);
      }
      const out: PromqlInstantSample[] = [];
      for (const bucket of buckets.values()) {
        out.push({ labels: bucket.labels, value: quantileValue(scalarParam!, bucket.values) });
      }
      return { kind: 'vector', samples: sortInstantSamples(out) };
    }
    const buckets = new Map<string, AggregateBucket>();
    for (const sample of samples) {
      const labels = groupLabels(sample.labels, expr.grouping);
      const key = labelsKey(labels);
      const bucket = buckets.get(key);
      if (bucket === undefined) buckets.set(key, createBucket(labels, sample.value));
      else addToBucket(bucket, sample.value);
    }
    const out: PromqlInstantSample[] = [];
    for (const bucket of buckets.values()) {
      out.push({ labels: bucket.labels, value: aggregateValue(op, bucket) });
    }
    return { kind: 'vector', samples: sortInstantSamples(out) };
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
