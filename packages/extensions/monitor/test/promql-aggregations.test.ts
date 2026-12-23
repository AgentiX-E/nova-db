import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NovaError,
  PROMQL_AGGREGATIONS,
  evaluatePromql,
  labelsKey,
  parsePromql,
  sortLabels,
} from '../src/index.ts';
import type { PromqlExpr, PromqlSeries, PromqlValue } from '../src/index.ts';

const BASE_MS = 1_700_000_000_000;
const AT_SECONDS = 40;

interface SampleView {
  readonly labels: Record<string, string>;
  readonly value: number;
}

function ms(seconds: number): number {
  return BASE_MS + seconds * 1_000;
}

function series(
  name: string,
  attributes: Readonly<Record<string, string>>,
  points: readonly (readonly [number, number])[],
): PromqlSeries {
  return {
    labels: sortLabels({ __name__: name, ...attributes }),
    samples: points.map(([seconds, value]) => ({ timestampMs: ms(seconds), value })),
  };
}

function weirdLabels(id: string): Record<string, string> {
  return { __name__: 'weird', id, job: 'w' };
}

function scoreLabels(team: string, n: string): Record<string, string> {
  return { __name__: 'score', n, team };
}

// Series are ordered like deterministic ingestion (labelsKey order) so that
// group ordering matches Prometheus evaluation order.
const SERIES: readonly PromqlSeries[] = [
  series('cpu', { instance: 'a', job: 'api' }, [[0, 1], [10, 3], [20, 5]]),
  series('cpu', { instance: 'b', job: 'api' }, [[0, 2], [10, 4], [20, 6]]),
  series('cpu', { instance: 'c', job: 'db' }, [[0, 10], [10, 20], [20, 30]]),
  series('score', { n: '1', team: 'x' }, [[10, 10]]),
  series('score', { n: '1', team: 'y' }, [[10, 100]]),
  series('score', { n: '2', team: 'x' }, [[10, 20]]),
  series('score', { n: '2', team: 'y' }, [[10, 5]]),
  series('score', { n: '3', team: 'x' }, [[10, 30]]),
  series('score', { n: '4', team: 'x' }, [[10, 40]]),
  series('weird', { id: 'inf', job: 'w' }, [[10, Infinity]]),
  series('weird', { id: 'nan', job: 'w' }, [[10, Number.NaN]]),
  series('weird', { id: 'ninf', job: 'w' }, [[10, -Infinity]]),
  series('weird', { id: 'one', job: 'w' }, [[10, 1]]),
  series('weird', { id: 'two', job: 'w' }, [[10, 2]]),
  series('mixed', { id: 'a', job: 'm' }, [[10, 1e16]]),
  series('mixed', { id: 'b', job: 'm' }, [[10, 1]]),
  series('mixed', { id: 'c', job: 'm' }, [[10, -1e16]]),
  series('mixed', { id: 'd', job: 'm' }, [[10, 3]]),
  series('cv', { id: 'a', job: 'j' }, [[10, 1]]),
  series('cv', { id: 'b', job: 'j' }, [[10, 1]]),
  series('cv', { id: 'c', job: 'j' }, [[10, 1.5]]),
  series('cv', { id: 'd', job: 'j' }, [[10, 0.30000000000000004]]),
  series('cv', { id: 'e', job: 'j' }, [[10, 1e-7]]),
  series('cv', { id: 'f', job: 'j' }, [[10, 1e21]]),
  series('cv', { id: 'g', job: 'j' }, [[10, -2.5]]),
  series('cv', { id: 'h', job: 'j' }, [[10, Number.NaN]]),
  series('cv', { id: 'i', job: 'j' }, [[10, Infinity]]),
  series('cv', { id: 'j', job: 'j' }, [[10, -Infinity]]),
  series('cv', { id: 'k', job: 'j' }, [[10, -0]]),
  series('cv', { id: 'l', job: 'j' }, [[10, -1e-7]]),
  series('cv', { id: 'm', job: 'j' }, [[10, -1e21]]),
  series('cv', { id: 'z', job: 'k' }, [[10, 1]]),
  series('ts', { job: 't' }, [[0, 1], [10, 2]]),
  series('single', { job: 's' }, [[10, 7]]),
];

function evaluate(query: string, atSeconds = AT_SECONDS): PromqlValue {
  return evaluatePromql(parsePromql(query), SERIES, ms(atSeconds));
}

function vectorSamples(value: PromqlValue): SampleView[] {
  assert.equal(value.kind, 'vector');
  return (value as Extract<PromqlValue, { kind: 'vector' }>).samples.map((sample) => ({
    labels: { ...sample.labels },
    value: sample.value,
  }));
}

function rawVector(query: string, atSeconds = AT_SECONDS): SampleView[] {
  return vectorSamples(evaluate(query, atSeconds));
}

function assertClose(actual: number, expected: number, label: string): void {
  if (Number.isNaN(expected)) {
    assert.ok(Number.isNaN(actual), `${label}: expected NaN, got ${String(actual)}`);
    return;
  }
  const scale = Math.max(1, Math.abs(expected));
  assert.ok(
    Math.abs(actual - expected) <= 1e-12 * scale || Object.is(actual, expected),
    `${label}: expected ${String(expected)}, got ${String(actual)}`,
  );
}

function sortSamples(samples: readonly SampleView[]): SampleView[] {
  return [...samples].sort((lhs, rhs) => {
    const left = labelsKey(lhs.labels);
    const right = labelsKey(rhs.labels);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

function expectVector(
  query: string,
  expected: readonly SampleView[],
  atSeconds = AT_SECONDS,
): void {
  const actual = sortSamples(vectorSamples(evaluate(query, atSeconds)));
  assert.equal(actual.length, expected.length, query);
  const sortedExpected = sortSamples(expected);
  for (let index = 0; index < expected.length; index += 1) {
    const found = actual[index]!;
    const wanted = sortedExpected[index]!;
    assert.deepEqual(found.labels, wanted.labels, query);
    assertClose(found.value, wanted.value, query);
  }
}

function expectExactVector(
  query: string,
  expected: readonly SampleView[],
  atSeconds = AT_SECONDS,
): void {
  const actual = sortSamples(vectorSamples(evaluate(query, atSeconds)));
  const sortedExpected = sortSamples(expected);
  assert.deepEqual(actual, sortedExpected, query);
}

function expectEmpty(query: string, atSeconds = AT_SECONDS): void {
  assert.deepEqual(vectorSamples(evaluate(query, atSeconds)), [], query);
}

function expectParseError(query: string, pattern: RegExp): void {
  assert.throws(
    () => parsePromql(query),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_MONITOR_BAD_PROMQL');
      assert.match(error.message, pattern);
      return true;
    },
    query,
  );
}

function expectEvalError(queryOrExpr: string | PromqlExpr, pattern: RegExp): void {
  assert.throws(
    () => {
      const expr = typeof queryOrExpr === 'string' ? parsePromql(queryOrExpr) : queryOrExpr;
      return evaluatePromql(expr, SERIES, ms(AT_SECONDS));
    },
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_MONITOR_BAD_PROMQL');
      assert.match(error.message, pattern);
      return true;
    },
  );
}

test('aggregation catalogue and AST expose parameters and parenthesis markers', () => {
  assert.deepEqual([...PROMQL_AGGREGATIONS], [
    'sum',
    'avg',
    'min',
    'max',
    'count',
    'stddev',
    'stdvar',
    'topk',
    'bottomk',
    'quantile',
    'count_values',
    'group',
  ]);

  const topk = parsePromql('topk by (team) (2, score)');
  assert.ok(topk.kind === 'aggregate');
  assert.equal(topk.op, 'topk');
  assert.ok(topk.param !== null && topk.param.kind === 'scalar');
  assert.equal(topk.param.expr.kind, 'number');
  assert.equal(topk.arg.kind, 'selector');
  assert.deepEqual(topk.grouping, { mode: 'by', labels: ['team'] });

  const quantile = parsePromql('quantile(0.5 + 0.25, cpu)');
  assert.ok(quantile.kind === 'aggregate');
  assert.ok(quantile.param !== null && quantile.param.kind === 'scalar');
  assert.equal(quantile.param.expr.kind, 'binary');

  const countValues = parsePromql('count_values("val", cv)');
  assert.ok(countValues.kind === 'aggregate');
  assert.deepEqual(countValues.param, { kind: 'string', value: 'val' });

  const plain = parsePromql('sum(cpu)');
  assert.ok(plain.kind === 'aggregate');
  assert.equal(plain.param, null);
});

test('stddev, stdvar and group aggregate per group like Prometheus', () => {
  const values = [5, 6, 30];
  const mean = values.reduce((total, value) => total + value, 0) / values.length;
  const variance =
    values.reduce((total, value) => total + (value - mean) ** 2, 0) / values.length;
  expectVector('stdvar(cpu)', [{ labels: {}, value: variance }]);
  expectVector('stddev(cpu)', [{ labels: {}, value: Math.sqrt(variance) }]);

  expectExactVector('stdvar by (job) (cpu)', [
    { labels: { job: 'api' }, value: 0.25 },
    { labels: { job: 'db' }, value: 0 },
  ]);
  expectExactVector('stddev by (job) (cpu)', [
    { labels: { job: 'api' }, value: 0.5 },
    { labels: { job: 'db' }, value: 0 },
  ]);
  expectExactVector('stddev(single)', [{ labels: {}, value: 0 }]);
  expectExactVector('stdvar(single)', [{ labels: {}, value: 0 }]);
  expectExactVector('stdvar(weird)', [{ labels: {}, value: Number.NaN }]);
  expectExactVector('stddev(weird)', [{ labels: {}, value: Number.NaN }]);
  expectExactVector('stdvar(weird{id=~"one|two"})', [{ labels: {}, value: 0.25 }]);
  expectExactVector('stddev(weird{id=~"one|two"})', [{ labels: {}, value: 0.5 }]);
  expectExactVector('stdvar(weird{id=~"inf|two"})', [{ labels: {}, value: Number.NaN }]);
  expectExactVector('stddev(weird{id=~"inf|two"})', [{ labels: {}, value: Number.NaN }]);
  expectVector('stdvar(mixed)', [{ labels: {}, value: 4.999999999999999e31 }]);
  expectVector('stddev(mixed)', [{ labels: {}, value: 7071067811865475 }]);

  expectExactVector('group(cpu)', [{ labels: {}, value: 1 }]);
  expectExactVector('group by (job) (cpu)', [
    { labels: { job: 'api' }, value: 1 },
    { labels: { job: 'db' }, value: 1 },
  ]);
  expectExactVector('group without (instance) (cpu)', [
    { labels: { job: 'api' }, value: 1 },
    { labels: { job: 'db' }, value: 1 },
  ]);
  expectExactVector('group(single)', [{ labels: {}, value: 1 }]);
});

test('quantile aggregation interpolates ranks and handles edge quantiles', () => {
  expectExactVector('quantile(0.5, score)', [{ labels: {}, value: 25 }]);
  expectExactVector('quantile(0.25, score)', [{ labels: {}, value: 12.5 }]);
  expectExactVector('quantile(0, score)', [{ labels: {}, value: 5 }]);
  expectExactVector('quantile(1, score)', [{ labels: {}, value: 100 }]);
  expectExactVector('quantile(-0.1, score)', [{ labels: {}, value: -Infinity }]);
  expectExactVector('quantile(2, score)', [{ labels: {}, value: Infinity }]);
  expectExactVector('quantile(NaN, score)', [{ labels: {}, value: Number.NaN }]);
  expectExactVector('quantile(0.5, weird)', [{ labels: {}, value: 1 }]);
  expectExactVector('quantile(0.25, weird)', [{ labels: {}, value: -Infinity }]);
  expectExactVector('quantile(0.75, weird)', [{ labels: {}, value: 2 }]);
  expectExactVector('quantile by (job) (0.5, cpu)', [
    { labels: { job: 'api' }, value: 5.5 },
    { labels: { job: 'db' }, value: 30 },
  ]);
  expectExactVector('quantile by (team) (0.5, score)', [
    { labels: { team: 'x' }, value: 25 },
    { labels: { team: 'y' }, value: 52.5 },
  ]);
  expectExactVector('quantile(1/2, score)', [{ labels: {}, value: 25 }]);
  expectExactVector('quantile(0.75 / 3, score)', [{ labels: {}, value: 12.5 }]);
  expectExactVector('quantile(0.5, single)', [{ labels: {}, value: 7 }]);
  expectEmpty('quantile(0.5, cpu{job="missing"})');
});

test('topk and bottomk select, order and preserve original labels', () => {
  assert.deepEqual(rawVector('topk(2, score)'), [
    { labels: scoreLabels('y', '1'), value: 100 },
    { labels: scoreLabels('x', '4'), value: 40 },
  ]);
  assert.deepEqual(rawVector('bottomk(2, score)'), [
    { labels: scoreLabels('y', '2'), value: 5 },
    { labels: scoreLabels('x', '1'), value: 10 },
  ]);
  assert.deepEqual(rawVector('topk by (team) (1, score)'), [
    { labels: scoreLabels('x', '4'), value: 40 },
    { labels: scoreLabels('y', '1'), value: 100 },
  ]);
  assert.deepEqual(rawVector('topk(2, score) by (team)'), [
    { labels: scoreLabels('x', '4'), value: 40 },
    { labels: scoreLabels('x', '3'), value: 30 },
    { labels: scoreLabels('y', '1'), value: 100 },
    { labels: scoreLabels('y', '2'), value: 5 },
  ]);
  assert.deepEqual(rawVector('topk without (team) (1, score)'), [
    { labels: scoreLabels('y', '1'), value: 100 },
    { labels: scoreLabels('x', '2'), value: 20 },
    { labels: scoreLabels('x', '3'), value: 30 },
    { labels: scoreLabels('x', '4'), value: 40 },
  ]);
  assert.deepEqual(rawVector('topk(1.9, score)'), [
    { labels: scoreLabels('y', '1'), value: 100 },
  ]);
  assert.deepEqual(rawVector('topk(0, score)'), []);
  assert.deepEqual(rawVector('topk(-1, score)'), []);
  assert.deepEqual(rawVector('topk(2, single)'), [
    { labels: { __name__: 'single', job: 's' }, value: 7 },
  ]);
  assert.deepEqual(rawVector('topk(2, weird)'), [
    { labels: weirdLabels('inf'), value: Infinity },
    { labels: weirdLabels('two'), value: 2 },
  ]);
  assert.deepEqual(rawVector('bottomk(2, weird)'), [
    { labels: weirdLabels('ninf'), value: -Infinity },
    { labels: weirdLabels('one'), value: 1 },
  ]);
  assert.deepEqual(rawVector('topk(5, weird)'), [
    { labels: weirdLabels('inf'), value: Infinity },
    { labels: weirdLabels('two'), value: 2 },
    { labels: weirdLabels('one'), value: 1 },
    { labels: weirdLabels('ninf'), value: -Infinity },
    { labels: weirdLabels('nan'), value: Number.NaN },
  ]);
  assert.deepEqual(rawVector('bottomk(5, weird)'), [
    { labels: weirdLabels('ninf'), value: -Infinity },
    { labels: weirdLabels('one'), value: 1 },
    { labels: weirdLabels('two'), value: 2 },
    { labels: weirdLabels('inf'), value: Infinity },
    { labels: weirdLabels('nan'), value: Number.NaN },
  ]);
  assert.deepEqual(rawVector('topk(2, cpu{job="missing"})'), []);
});

test('topk and bottomk reject NaN and overflowing parameters with Go diagnostics', () => {
  expectEvalError('topk(NaN, score)', /Parameter value is NaN/);
  expectEvalError('bottomk(NaN, score)', /Parameter value is NaN/);
  expectEvalError('topk(Inf, score)', /Scalar value \+Inf overflows int64/);
  expectEvalError('topk(1e19, score)', /Scalar value 1e\+19 overflows int64/);
  expectEvalError('bottomk(1e308, score)', /Scalar value 1e\+308 overflows int64/);
  expectEvalError(
    'topk(9223372036854775808, score)',
    /Scalar value 9\.223372036854776e\+18 overflows int64/,
  );
  expectEvalError(
    'topk(12345678901234567890, score)',
    /Scalar value 1\.2345678901234567e\+19 overflows int64/,
  );
});

test('count_values formats values like Go and groups across labels', () => {
  const valueCounts: readonly SampleView[] = [
    { labels: { val: '1' }, value: 3 },
    { labels: { val: '1.5' }, value: 1 },
    { labels: { val: '0.30000000000000004' }, value: 1 },
    { labels: { val: '0.0000001' }, value: 1 },
    { labels: { val: '1000000000000000000000' }, value: 1 },
    { labels: { val: '-1000000000000000000000' }, value: 1 },
    { labels: { val: '-2.5' }, value: 1 },
    { labels: { val: 'NaN' }, value: 1 },
    { labels: { val: '+Inf' }, value: 1 },
    { labels: { val: '-Inf' }, value: 1 },
    { labels: { val: '-0' }, value: 1 },
    { labels: { val: '-0.0000001' }, value: 1 },
  ];
  expectExactVector('count_values("val", cv)', valueCounts);
  expectExactVector('count_values("job", cv)', [
    { labels: { job: '1' }, value: 3 },
    { labels: { job: '1.5' }, value: 1 },
    { labels: { job: '0.30000000000000004' }, value: 1 },
    { labels: { job: '0.0000001' }, value: 1 },
    { labels: { job: '1000000000000000000000' }, value: 1 },
    { labels: { job: '-1000000000000000000000' }, value: 1 },
    { labels: { job: '-2.5' }, value: 1 },
    { labels: { job: 'NaN' }, value: 1 },
    { labels: { job: '+Inf' }, value: 1 },
    { labels: { job: '-Inf' }, value: 1 },
    { labels: { job: '-0' }, value: 1 },
    { labels: { job: '-0.0000001' }, value: 1 },
  ]);
  expectExactVector('count_values by (job) ("val", cv)', [
    { labels: { job: 'j', val: '1' }, value: 2 },
    { labels: { job: 'k', val: '1' }, value: 1 },
    { labels: { job: 'j', val: '1.5' }, value: 1 },
    { labels: { job: 'j', val: '0.30000000000000004' }, value: 1 },
    { labels: { job: 'j', val: '0.0000001' }, value: 1 },
    { labels: { job: 'j', val: '1000000000000000000000' }, value: 1 },
    { labels: { job: 'j', val: '-1000000000000000000000' }, value: 1 },
    { labels: { job: 'j', val: '-2.5' }, value: 1 },
    { labels: { job: 'j', val: 'NaN' }, value: 1 },
    { labels: { job: 'j', val: '+Inf' }, value: 1 },
    { labels: { job: 'j', val: '-Inf' }, value: 1 },
    { labels: { job: 'j', val: '-0' }, value: 1 },
    { labels: { job: 'j', val: '-0.0000001' }, value: 1 },
  ]);
  expectExactVector('count_values without (id) ("val", cv)', [
    { labels: { job: 'j', val: '1' }, value: 2 },
    { labels: { job: 'k', val: '1' }, value: 1 },
    { labels: { job: 'j', val: '1.5' }, value: 1 },
    { labels: { job: 'j', val: '0.30000000000000004' }, value: 1 },
    { labels: { job: 'j', val: '0.0000001' }, value: 1 },
    { labels: { job: 'j', val: '1000000000000000000000' }, value: 1 },
    { labels: { job: 'j', val: '-1000000000000000000000' }, value: 1 },
    { labels: { job: 'j', val: '-2.5' }, value: 1 },
    { labels: { job: 'j', val: 'NaN' }, value: 1 },
    { labels: { job: 'j', val: '+Inf' }, value: 1 },
    { labels: { job: 'j', val: '-Inf' }, value: 1 },
    { labels: { job: 'j', val: '-0' }, value: 1 },
    { labels: { job: 'j', val: '-0.0000001' }, value: 1 },
  ]);
  expectExactVector('count_values("__name__", cv)', [
    { labels: { __name__: '1' }, value: 3 },
    { labels: { __name__: '1.5' }, value: 1 },
    { labels: { __name__: '0.30000000000000004' }, value: 1 },
    { labels: { __name__: '0.0000001' }, value: 1 },
    { labels: { __name__: '1000000000000000000000' }, value: 1 },
    { labels: { __name__: '-1000000000000000000000' }, value: 1 },
    { labels: { __name__: '-2.5' }, value: 1 },
    { labels: { __name__: 'NaN' }, value: 1 },
    { labels: { __name__: '+Inf' }, value: 1 },
    { labels: { __name__: '-Inf' }, value: 1 },
    { labels: { __name__: '-0' }, value: 1 },
    { labels: { __name__: '-0.0000001' }, value: 1 },
  ]);
  expectExactVector('count_values("a b", single)', [
    { labels: { 'a b': '7' }, value: 1 },
  ]);
  expectExactVector('count_values without (val) ("val", score)', [
    { labels: { n: '1', team: 'x' }, value: 1 },
    { labels: { n: '1', team: 'y' }, value: 1 },
    { labels: { n: '2', team: 'x' }, value: 1 },
    { labels: { n: '2', team: 'y' }, value: 1 },
    { labels: { n: '3', team: 'x' }, value: 1 },
    { labels: { n: '4', team: 'x' }, value: 1 },
  ]);
  expectEmpty('count_values("val", cpu{job="missing"})');
  expectEvalError('count_values("", cv)', /invalid label name ""/);
});

test('timestamp returns sample timestamps only for direct selectors', () => {
  expectExactVector('timestamp(ts)', [{ labels: { job: 't' }, value: 1_700_000_010 }]);
  expectExactVector('timestamp(ts offset 10s)', [{ labels: { job: 't' }, value: 1_700_000_010 }]);
  expectExactVector('timestamp(ts offset 31s)', [{ labels: { job: 't' }, value: 1_700_000_000 }]);
  expectExactVector('timestamp(ts @ 1700000000)', [{ labels: { job: 't' }, value: 1_700_000_000 }]);
  expectExactVector('timestamp(cpu)', [
    { labels: { instance: 'a', job: 'api' }, value: 1_700_000_020 },
    { labels: { instance: 'b', job: 'api' }, value: 1_700_000_020 },
    { labels: { instance: 'c', job: 'db' }, value: 1_700_000_020 },
  ]);
  expectExactVector('timestamp((cpu))', [
    { labels: { instance: 'a', job: 'api' }, value: 1_700_000_020 },
    { labels: { instance: 'b', job: 'api' }, value: 1_700_000_020 },
    { labels: { instance: 'c', job: 'db' }, value: 1_700_000_020 },
  ]);
  expectExactVector('timestamp(((cpu)))', [
    { labels: { instance: 'a', job: 'api' }, value: 1_700_000_020 },
    { labels: { instance: 'b', job: 'api' }, value: 1_700_000_020 },
    { labels: { instance: 'c', job: 'db' }, value: 1_700_000_020 },
  ]);
  expectExactVector('timestamp(cpu + 0)', [
    { labels: { instance: 'a', job: 'api' }, value: 1_700_000_040 },
    { labels: { instance: 'b', job: 'api' }, value: 1_700_000_040 },
    { labels: { instance: 'c', job: 'db' }, value: 1_700_000_040 },
  ]);
  expectExactVector('timestamp(absent(up))', [{ labels: {}, value: 1_700_000_040 }]);
  expectExactVector('timestamp(vector(1))', [{ labels: {}, value: 1_700_000_040 }]);
});

test('rate and increase clamp the boundary gap before counter zero-point extrapolation', () => {
  expectVector('rate(ts[1m])', [{ labels: { job: 't' }, value: 1 / 30 }]);
  expectVector('sum by (job) (rate(ts[1m]))', [{ labels: { job: 't' }, value: 1 / 30 }]);
  expectVector('increase(ts[1m])', [{ labels: { job: 't' }, value: 2 }]);
});

test('aggregation and timestamp parse diagnostics match Prometheus wording', () => {
  expectParseError('stddev()', /no arguments for aggregate expression provided/);
  expectParseError(
    'sum(cpu, cpu)',
    /wrong number of arguments for aggregate expression provided, expected 1, got 2/,
  );
  expectParseError(
    'topk(score)',
    /wrong number of arguments for aggregate expression provided, expected 2, got 1/,
  );
  expectParseError(
    'count_values("val", cv, 2)',
    /wrong number of arguments for aggregate expression provided, expected 2, got 3/,
  );
  expectParseError(
    'topk("x", score)',
    /expected type scalar in aggregation parameter, got string/,
  );
  expectParseError(
    'topk(cpu, score)',
    /expected type scalar in aggregation parameter, got instant vector/,
  );
  expectParseError(
    'bottomk(score, score)',
    /expected type scalar in aggregation parameter, got instant vector/,
  );
  expectParseError(
    'count_values(1, cv)',
    /expected type string in aggregation parameter, got scalar/,
  );
  expectParseError(
    'count_values(cpu, cv)',
    /expected type string in aggregation parameter, got instant vector/,
  );
  expectParseError(
    'stddev("x")',
    /expected type instant vector in aggregation expression, got string/,
  );
  expectParseError('stddev(1)', /expected type instant vector in aggregation expression, got scalar/);
  expectParseError(
    'stddev(cpu[1m])',
    /expected type instant vector in aggregation expression, got range vector/,
  );
  expectParseError('topk(1, 2)', /expected type instant vector in aggregation expression, got scalar/);
  expectParseError(
    'stddev(cpu, cpu)',
    /wrong number of arguments for aggregate expression provided, expected 1, got 2/,
  );
  expectParseError('topk(1, score,)', /trailing commas not allowed in function call args/);
  expectParseError('quantile(0.5, score,)', /trailing commas not allowed in function call args/);
  expectParseError('timestamp()', /expected 1 argument\(s\) in call to "timestamp", got 0/);
  expectParseError('timestamp(cpu, cpu)', /expected 1 argument\(s\) in call to "timestamp", got 2/);
  expectParseError(
    'timestamp(1)',
    /expected type instant vector in call to function "timestamp", got scalar/,
  );
  expectParseError(
    'timestamp(cpu[1m])',
    /expected type instant vector in call to function "timestamp", got range vector/,
  );
});

test('malformed aggregate and timestamp AST nodes fail with named errors', () => {
  const selector = parsePromql('cpu');
  const rangeSelector = parsePromql('cpu[1m]');
  const one = parsePromql('1');

  expectEvalError(
    { kind: 'aggregate', op: 'topk', param: null, arg: selector, grouping: null },
    /aggregation "topk" requires a scalar parameter/,
  );
  expectEvalError(
    {
      kind: 'aggregate',
      op: 'topk',
      param: { kind: 'string', value: 'x' },
      arg: selector,
      grouping: null,
    },
    /aggregation "topk" requires a scalar parameter/,
  );
  expectEvalError(
    {
      kind: 'aggregate',
      op: 'quantile',
      param: { kind: 'scalar', expr: selector },
      arg: selector,
      grouping: null,
    },
    /expected type scalar in aggregation parameter, got instant vector/,
  );
  expectEvalError(
    {
      kind: 'aggregate',
      op: 'topk',
      param: { kind: 'scalar', expr: one },
      arg: one,
      grouping: null,
    },
    /aggregation "topk" expects an instant vector argument/,
  );
  expectEvalError(
    {
      kind: 'aggregate',
      op: 'count_values',
      param: null,
      arg: selector,
      grouping: null,
    },
    /aggregation "count_values" requires a string label name/,
  );
  expectEvalError(
    {
      kind: 'aggregate',
      op: 'count_values',
      param: { kind: 'scalar', expr: one },
      arg: selector,
      grouping: null,
    },
    /aggregation "count_values" requires a string label name/,
  );
  expectEvalError(
    {
      kind: 'aggregate',
      op: 'count_values',
      param: { kind: 'string', value: 'v' },
      arg: one,
      grouping: null,
    },
    /aggregation "count_values" expects an instant vector argument/,
  );
  expectEvalError(
    { kind: 'aggregate', op: 'stddev', param: null, arg: one, grouping: null },
    /aggregation "stddev" expects an instant vector argument/,
  );
  expectEvalError(
    { kind: 'call', func: 'timestamp', args: [rangeSelector] },
    /expected type instant vector in call to function "timestamp", got range vector/,
  );
});
