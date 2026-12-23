import {
  PROMQL_LOOKBACK_MS,
  PROMQL_MAX_RANGE_POINTS,
  badPromql,
  selectorMatches,
  type PromqlAggregateExpr,
  type PromqlAggregateOp,
  type PromqlAtModifier,
  type PromqlBinaryExpr,
  type PromqlBinaryOp,
  type PromqlCallExpr,
  type PromqlComparisonOp,
  type PromqlExpr,
  type PromqlFunction,
  type PromqlGroupModifier,
  type PromqlGrouping,
  type PromqlLabelFunction,
  type PromqlLabelJoinExpr,
  type PromqlLabelReplaceExpr,
  type PromqlMatchingMode,
  type PromqlSelectorExpr,
  type PromqlSetExpr,
  type PromqlSetMatching,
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
  if (bool || !isComparison(op)) delete out['__name__'];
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

function applyVectorVector(
  op: PromqlBinaryOp,
  lhsSamples: readonly PromqlInstantSample[],
  rhsSamples: readonly PromqlInstantSample[],
  bool: boolean,
  matchingDirective: PromqlVectorMatching | null,
): PromqlValue {
  if (lhsSamples.length === 0 || rhsSamples.length === 0) {
    return { kind: 'vector', samples: [] };
  }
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
    if (isComparison(op)) {
      const passed = compare(op, lhs.value, rhs.value);
      if (bool) out.push({ labels, value: passed ? 1 : 0 });
      else if (passed) out.push({ labels, value: lhs.value });
    } else {
      out.push({ labels, value: arithmetic(op, lhs.value, rhs.value) });
    }
  }
  return { kind: 'vector', samples: sortInstantSamples(out) };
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
    return applyVectorVector(expr.op, lhs.samples, rhs.samples, expr.bool, expr.matching);
  }
  if (rhs.kind === 'vector') {
    return applyVectorScalar(expr.op, rhs.samples, lhs.value, expr.bool, true);
  }
  return { kind: 'scalar', value: applyScalarComparison(expr.op, lhs.value, rhs.value, expr.bool) };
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
  const matching = matchingSpec(expr.matching);
  const signatureOf = (sample: PromqlInstantSample): string => signatureFor(sample.labels, matching);
  const rightSignatures = new Set(rhs.samples.map(signatureOf));
  if (expr.op === 'and') {
    return {
      kind: 'vector',
      samples: sortInstantSamples(lhs.samples.filter((sample) => rightSignatures.has(signatureOf(sample)))),
    };
  }
  if (expr.op === 'unless') {
    return {
      kind: 'vector',
      samples: sortInstantSamples(lhs.samples.filter((sample) => !rightSignatures.has(signatureOf(sample)))),
    };
  }
  const leftSignatures = new Set(lhs.samples.map(signatureOf));
  const merged = [...lhs.samples];
  for (const sample of rhs.samples) {
    if (!leftSignatures.has(signatureOf(sample))) merged.push(sample);
  }
  return { kind: 'vector', samples: sortInstantSamples(merged) };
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

function requireLabelFunctionVector(
  value: PromqlValue,
  name: PromqlLabelFunction,
): readonly PromqlInstantSample[] {
  if (value.kind === 'vector') return value.samples;
  const got = value.kind === 'scalar' ? 'scalar' : 'matrix';
  throw badPromql(`expected type instant vector in call to function "${name}", got ${got}`);
}

function finishLabelFunction(samples: readonly PromqlInstantSample[]): PromqlValue {
  const seen = new Set<string>();
  for (const sample of samples) {
    const key = labelsKey(sample.labels);
    if (seen.has(key)) {
      throw badPromql('vector cannot contain metrics with the same labelset');
    }
    seen.add(key);
  }
  return { kind: 'vector', samples: sortInstantSamples(samples) };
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

function evalLabelReplace(
  expr: PromqlLabelReplaceExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const samples = requireLabelFunctionVector(
    evaluateExpr(expr.metric, series, evalTimeMs, bounds),
    'label_replace',
  );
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
  return finishLabelFunction(out);
}

function evalLabelJoin(
  expr: PromqlLabelJoinExpr,
  series: readonly PromqlSeries[],
  evalTimeMs: number,
  bounds: PromqlQueryBounds,
): PromqlValue {
  const samples = requireLabelFunctionVector(
    evaluateExpr(expr.metric, series, evalTimeMs, bounds),
    'label_join',
  );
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
  return finishLabelFunction(out);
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
  bounds: PromqlQueryBounds,
): PromqlValue {
  const value = evaluateExpr(expr.arg, series, evalTimeMs, bounds);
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
  bounds: PromqlQueryBounds,
): PromqlValue {
  const value = evaluateExpr(expr.arg, series, evalTimeMs, bounds);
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
  return String(value);
}

/** Format millisecond timestamps as JSON seconds with millisecond precision. */
export function promqlTimestampSeconds(timestampMs: number): number {
  return Math.round(timestampMs) / 1000;
}
