import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NovaError,
  evaluatePromql,
  formatPromqlValue,
  histogramBucketQuantile,
  labelsKey,
  parseHistogramBucketBound,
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

const VALS_VALUES: readonly (readonly [string, number])[] = [
  ['neg', -2.5],
  ['half', 2.5],
  ['zero', 0],
  ['small', 0.1],
  ['big', 100],
  ['inf', Infinity],
  ['ninf', -Infinity],
  ['nan', NaN],
];

const ORDER_VALUES: readonly (readonly [string, number])[] = [
  ['p0', 3],
  ['p1', -1],
  ['p2', NaN],
  ['p3', Infinity],
  ['p4', -Infinity],
  ['p5', 0],
];

const SERIES: readonly PromqlSeries[] = [
  ...VALS_VALUES.map(([id, value]) => series('vals', { job: 'a', id }, [[AT_SECONDS, value]])),
  series('single', { job: 'a' }, [[AT_SECONDS, 42]]),
  series('counter', { job: 'a' }, [
    [0, 10],
    [10, 20],
    [20, 5],
    [30, 7],
    [40, 9],
  ]),
  series('resetlast', { job: 'a' }, [
    [0, 1],
    [10, 10],
    [20, 4],
    [30, 12],
    [40, 2],
  ]),
  series('flat', { job: 'a' }, [
    [0, 5],
    [10, 5],
    [20, 5],
    [30, 5],
    [40, 5],
  ]),
  series('nanmix', { job: 'a' }, [
    [0, 1],
    [10, NaN],
    [20, NaN],
    [30, 3],
    [40, 3],
  ]),
  ...ORDER_VALUES.map(([id, value]) => series('order', { job: 'a', id }, [[AT_SECONDS, value]])),
  series('dupts', { job: 'a' }, [
    [AT_SECONDS, 1],
    [AT_SECONDS, 2],
  ]),
];

function evaluate(query: string, atSeconds = AT_SECONDS): PromqlValue {
  return evaluatePromql(parsePromql(query), SERIES, ms(atSeconds));
}

function vectorSamples(value: PromqlValue): readonly SampleView[] {
  assert.equal(value.kind, 'vector');
  return (value as { readonly samples: readonly SampleView[] }).samples;
}

function scalarValue(value: PromqlValue): number {
  assert.equal(value.kind, 'scalar');
  return (value as { readonly value: number }).value;
}

function sampleFor(samples: readonly SampleView[], id: string): SampleView {
  const found = samples.find((sample) => sample.labels['id'] === id);
  assert.ok(found, `missing sample id=${id}`);
  return found;
}

function assertClose(actual: number, expected: number, label: string): void {
  if (Number.isNaN(expected)) {
    assert.ok(Number.isNaN(actual), `${label}: expected NaN, got ${String(actual)}`);
    return;
  }
  if (!Number.isFinite(expected)) {
    assert.equal(actual, expected, label);
    return;
  }
  if (expected === 0) {
    assert.ok(actual === 0, `${label}: expected zero, got ${String(actual)}`);
    return;
  }
  const tolerance = Math.abs(expected) * 1e-12;
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${String(expected)}, got ${String(actual)}`,
  );
}

function expectVector(
  query: string,
  expected: readonly SampleView[],
  atSeconds = AT_SECONDS,
): void {
  const actual = vectorSamples(evaluate(query, atSeconds));
  const sortedActual = [...actual].sort((lhs, rhs) =>
    labelsKey(lhs.labels) < labelsKey(rhs.labels)
      ? -1
      : labelsKey(lhs.labels) > labelsKey(rhs.labels)
        ? 1
        : 0,
  );
  const sortedExpected = [...expected].sort((lhs, rhs) =>
    labelsKey(lhs.labels) < labelsKey(rhs.labels)
      ? -1
      : labelsKey(lhs.labels) > labelsKey(rhs.labels)
        ? 1
        : 0,
  );
  assert.deepEqual(sortedActual, sortedExpected, query);
}

function expectEmpty(query: string, atSeconds = AT_SECONDS): void {
  assert.deepEqual(vectorSamples(evaluate(query, atSeconds)), [], query);
}

function expectBad(query: string, pattern: RegExp): void {
  assert.throws(
    () => evaluate(query),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_MONITOR_BAD_PROMQL');
      assert.match(error.message, pattern);
      return true;
    },
    query,
  );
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

test('instant math and trigonometric functions match Prometheus reference values', () => {
  const cases: readonly (readonly [string, readonly (readonly [string, number])[]])[] = [
    ['abs', [['neg', 2.5], ['half', 2.5], ['inf', Infinity], ['ninf', Infinity], ['nan', NaN], ['zero', 0]]],
    ['ceil', [['neg', -2], ['half', 3], ['small', 1], ['zero', 0]]],
    ['floor', [['neg', -3], ['half', 2], ['small', 0]]],
    ['exp', [['zero', 1], ['neg', 0.0820849986238988], ['big', 2.6881171418161356e43], ['ninf', 0], ['inf', Infinity], ['nan', NaN]]],
    ['ln', [['zero', -Infinity], ['neg', NaN], ['big', 4.605170185988092], ['small', -2.3025850929940455]]],
    ['log2', [['big', 6.643856189774724], ['half', 1.3219280948873622], ['zero', -Infinity], ['neg', NaN]]],
    ['log10', [['big', 2], ['small', -0.9999999999999999], ['zero', -Infinity], ['neg', NaN]]],
    ['sqrt', [['half', 1.5811388300841898], ['big', 10], ['neg', NaN], ['ninf', NaN], ['zero', 0]]],
    ['sgn', [['neg', -1], ['half', 1], ['zero', 0], ['nan', NaN], ['inf', 1], ['ninf', -1]]],
    ['deg', [['half', 143.2394487827058], ['small', 5.729577951308233], ['neg', -143.2394487827058], ['inf', Infinity], ['nan', NaN]]],
    ['rad', [['big', 1.7453292519943295], ['small', 0.0017453292519943296], ['ninf', -Infinity], ['nan', NaN]]],
    ['sin', [['half', 0.5984721441039564], ['big', -0.5063656411097588], ['inf', NaN], ['zero', 0]]],
    ['cos', [['half', -0.8011436155469337], ['big', 0.8623188722876839], ['inf', NaN], ['zero', 1]]],
    ['tan', [['half', -0.7470222972386603], ['big', -0.587213915156929], ['inf', NaN], ['zero', 0]]],
    ['asin', [['small', 0.1001674211615598], ['half', NaN], ['zero', 0]]],
    ['acos', [['small', 1.4706289056333368], ['half', NaN], ['zero', 1.5707963267948966]]],
    ['atan', [['half', 1.1902899496825317], ['inf', 1.5707963267948966], ['ninf', -1.5707963267948966]]],
    ['sinh', [['half', 6.0502044810397875], ['neg', -6.0502044810397875], ['ninf', -Infinity], ['big', 1.3440585709080678e43]]],
    ['cosh', [['half', 6.132289479663686], ['neg', 6.132289479663686], ['ninf', Infinity]]],
    ['tanh', [['half', 0.9866142981514303], ['big', 1], ['neg', -0.9866142981514303], ['ninf', -1]]],
    ['asinh', [['half', 1.6472311463710958], ['inf', Infinity], ['neg', -1.6472311463710958]]],
    ['acosh', [['big', 5.298292365610484], ['half', 1.566799236972411], ['zero', NaN], ['ninf', NaN]]],
    ['atanh', [['small', 0.10033534773107558], ['half', NaN], ['zero', 0], ['inf', NaN]]],
  ];
  for (const [func, expectations] of cases) {
    const samples = vectorSamples(evaluate(`${func}(vals)`));
    assert.equal(samples.length, 8, func);
    for (const sample of samples) {
      assert.deepEqual(Object.keys(sample.labels).sort(), ['id', 'job'], func);
      assert.equal(sample.labels['job'], 'a', func);
    }
    for (const [id, expected] of expectations) {
      assertClose(sampleFor(samples, id).value, expected, `${func}(vals) id=${id}`);
    }
  }
  assert.equal(sampleFor(vectorSamples(evaluate('abs(-1 * vals)')), 'neg').value, 2.5);
  assert.equal(sampleFor(vectorSamples(evaluate('ceil(abs(vals))')), 'neg').value, 3);
});

test('round and clamp families reproduce Prometheus rounding and Go math edge cases', () => {
  const roundedDefault = vectorSamples(evaluate('round(vals)'));
  assertClose(sampleFor(roundedDefault, 'neg').value, -2, 'round neg');
  assertClose(sampleFor(roundedDefault, 'half').value, 3, 'round half');
  assertClose(sampleFor(roundedDefault, 'small').value, 0, 'round small');
  assertClose(sampleFor(roundedDefault, 'big').value, 100, 'round big');
  assert.equal(sampleFor(roundedDefault, 'inf').value, Infinity);
  assert.equal(sampleFor(roundedDefault, 'ninf').value, -Infinity);
  assert.ok(Number.isNaN(sampleFor(roundedDefault, 'nan').value));

  const roundedTwo = vectorSamples(evaluate('round(vals, 2)'));
  assertClose(sampleFor(roundedTwo, 'half').value, 2, 'round half 2');
  assertClose(sampleFor(roundedTwo, 'neg').value, -2, 'round neg 2');
  assertClose(sampleFor(roundedTwo, 'small').value, 0, 'round small 2');

  for (const sample of vectorSamples(evaluate('round(vals, 0)'))) {
    assert.ok(Number.isNaN(sample.value), `round zero step ${sample.labels['id']}`);
  }

  const roundedNeg = vectorSamples(evaluate('round(vals, -2)'));
  assert.ok(Object.is(sampleFor(roundedNeg, 'small').value, -0));
  assert.ok(Object.is(sampleFor(roundedNeg, 'zero').value, -0));
  assertClose(sampleFor(roundedNeg, 'big').value, 100, 'round big -2');
  assertClose(sampleFor(roundedNeg, 'half').value, 2, 'round half -2');

  const roundedTime = vectorSamples(evaluate('round(vals, time())'));
  for (const id of ['big', 'half', 'neg', 'small', 'zero']) {
    assertClose(sampleFor(roundedTime, id).value, 0, `round time ${id}`);
  }
  assert.equal(sampleFor(roundedTime, 'inf').value, Infinity);
  assert.equal(sampleFor(roundedTime, 'ninf').value, -Infinity);
  assert.ok(Number.isNaN(sampleFor(roundedTime, 'nan').value));

  expectVector('clamp(vals, -1, 50)', [
    { labels: { id: 'big', job: 'a' }, value: 50 },
    { labels: { id: 'half', job: 'a' }, value: 2.5 },
    { labels: { id: 'inf', job: 'a' }, value: 50 },
    { labels: { id: 'nan', job: 'a' }, value: NaN },
    { labels: { id: 'neg', job: 'a' }, value: -1 },
    { labels: { id: 'ninf', job: 'a' }, value: -1 },
    { labels: { id: 'small', job: 'a' }, value: 0.1 },
    { labels: { id: 'zero', job: 'a' }, value: 0 },
  ]);
  expectEmpty('clamp(vals, 50, -1)');
  for (const sample of vectorSamples(evaluate('clamp(vals, 0 / 0, 1)'))) {
    assert.ok(Number.isNaN(sample.value), `clamp NaN minimum ${sample.labels['id']}`);
  }
  expectVector('clamp_min(vals, 0)', [
    { labels: { id: 'big', job: 'a' }, value: 100 },
    { labels: { id: 'half', job: 'a' }, value: 2.5 },
    { labels: { id: 'inf', job: 'a' }, value: Infinity },
    { labels: { id: 'nan', job: 'a' }, value: NaN },
    { labels: { id: 'neg', job: 'a' }, value: 0 },
    { labels: { id: 'ninf', job: 'a' }, value: 0 },
    { labels: { id: 'small', job: 'a' }, value: 0.1 },
    { labels: { id: 'zero', job: 'a' }, value: 0 },
  ]);
  const clampMinNaN = vectorSamples(evaluate('clamp_min(vals, 0 / 0)'));
  assert.equal(sampleFor(clampMinNaN, 'inf').value, Infinity);
  for (const id of ['big', 'half', 'neg', 'ninf', 'small', 'zero', 'nan']) {
    assert.ok(Number.isNaN(sampleFor(clampMinNaN, id).value), `clamp_min NaN ${id}`);
  }
  for (const sample of vectorSamples(evaluate('clamp_min(vals, 1 / 0)'))) {
    assert.equal(sample.value, Infinity, `clamp_min +Inf ${sample.labels['id']}`);
  }
  expectVector('clamp_max(vals, 0)', [
    { labels: { id: 'big', job: 'a' }, value: 0 },
    { labels: { id: 'half', job: 'a' }, value: 0 },
    { labels: { id: 'inf', job: 'a' }, value: 0 },
    { labels: { id: 'nan', job: 'a' }, value: NaN },
    { labels: { id: 'neg', job: 'a' }, value: -2.5 },
    { labels: { id: 'ninf', job: 'a' }, value: -Infinity },
    { labels: { id: 'small', job: 'a' }, value: 0 },
    { labels: { id: 'zero', job: 'a' }, value: 0 },
  ]);
  const clampMaxNegZero = vectorSamples(evaluate('clamp_max(vals, -0)'));
  assert.ok(Object.is(sampleFor(clampMaxNegZero, 'zero').value, -0));
  assert.ok(Object.is(sampleFor(clampMaxNegZero, 'big').value, -0));
  assert.equal(sampleFor(clampMaxNegZero, 'neg').value, -2.5);
  const clampMaxNegInf = vectorSamples(evaluate('clamp_max(vals, -1 / 0)'));
  for (const sample of clampMaxNegInf) {
    if (sample.labels['id'] !== 'nan') assert.equal(sample.value, -Infinity);
  }
  const clampZeroRange = vectorSamples(evaluate('clamp(vals, -0, 0)'));
  assert.ok(Object.is(sampleFor(clampZeroRange, 'zero').value, 0));
  const clampTight = vectorSamples(evaluate('clamp(vals, 0, 0)'));
  assert.ok(Object.is(sampleFor(clampTight, 'zero').value, 0));
});

test('sort and sort_desc order by value with NaNs last and keep metric names', () => {
  const ascending = vectorSamples(evaluate('sort(order)'));
  assert.deepEqual(
    ascending.map((sample) => [sample.labels['id'], formatPromqlValue(sample.value)]),
    [
      ['p4', '-Inf'],
      ['p1', '-1'],
      ['p5', '0'],
      ['p0', '3'],
      ['p3', '+Inf'],
      ['p2', 'NaN'],
    ],
  );
  for (const sample of ascending) {
    assert.equal(sample.labels['__name__'], 'order');
    assert.equal(sample.labels['job'], 'a');
  }
  const descending = vectorSamples(evaluate('sort_desc(order)'));
  assert.deepEqual(
    descending.map((sample) => [sample.labels['id'], formatPromqlValue(sample.value)]),
    [
      ['p3', '+Inf'],
      ['p0', '3'],
      ['p5', '0'],
      ['p1', '-1'],
      ['p4', '-Inf'],
      ['p2', 'NaN'],
    ],
  );
  const ties = [
    series('ties', { id: 't1' }, [[AT_SECONDS, 1]]),
    series('ties', { id: 'n1' }, [[AT_SECONDS, NaN]]),
    series('ties', { id: 't2' }, [[AT_SECONDS, 1]]),
    series('ties', { id: 'n2' }, [[AT_SECONDS, NaN]]),
  ];
  for (const query of ['sort(ties)', 'sort_desc(ties)']) {
    const sorted = vectorSamples(evaluatePromql(parsePromql(query), ties, ms(AT_SECONDS)));
    assert.deepEqual(
      sorted.map((sample) => [sample.labels['id'], formatPromqlValue(sample.value)]),
      [
        ['t1', '1'],
        ['t2', '1'],
        ['n1', 'NaN'],
        ['n2', 'NaN'],
      ],
    );
  }
  const twoAscending = vectorSamples(
    evaluatePromql(
      parsePromql('sort(two)'),
      [
        series('two', { id: 'num' }, [[AT_SECONDS, 1]]),
        series('two', { id: 'nan' }, [[AT_SECONDS, NaN]]),
      ],
      ms(AT_SECONDS),
    ),
  );
  assert.deepEqual(twoAscending.map((sample) => sample.labels['id']), ['num', 'nan']);
  const twoReversed = vectorSamples(
    evaluatePromql(
      parsePromql('sort(two)'),
      [
        series('two', { id: 'nan' }, [[AT_SECONDS, NaN]]),
        series('two', { id: 'num' }, [[AT_SECONDS, 1]]),
      ],
      ms(AT_SECONDS),
    ),
  );
  assert.deepEqual(twoReversed.map((sample) => sample.labels['id']), ['num', 'nan']);
});

test('scalar, vector, pi and time return Prometheus scalar and vector shapes', () => {
  assert.equal(scalarValue(evaluate('scalar(single)')), 42);
  assert.ok(Number.isNaN(scalarValue(evaluate('scalar(vals)'))));
  assert.ok(Number.isNaN(scalarValue(evaluate('scalar(missing)'))));
  assert.ok(Number.isNaN(scalarValue(evaluate('scalar(single offset 5m)'))));
  assert.equal(scalarValue(evaluate('scalar(single @ 1700000040)')), 42);

  expectVector('vector(3)', [{ labels: {}, value: 3 }]);
  expectVector('vector(1 + 1)', [{ labels: {}, value: 2 }]);
  expectVector('vector(time())', [{ labels: {}, value: 1_700_000_040 }]);
  expectVector('vector(2) + vector(3)', [{ labels: {}, value: 5 }]);

  assert.equal(scalarValue(evaluate('pi()')), Math.PI);
  assert.equal(scalarValue(evaluate('time()')), 1_700_000_040);
  assert.equal(scalarValue(evaluate('time() + 1')), 1_700_000_041);
  assert.equal(scalarValue(evaluate('time()', 20)), 1_700_000_020);
});

test('absent derives labels from selector equality matchers and absent_over_time mirrors it', () => {
  expectVector('absent(missing)', [{ labels: {}, value: 1 }]);
  expectVector('absent(missing{job="x"})', [{ labels: { job: 'x' }, value: 1 }]);
  expectVector('absent(missing{job="x"} offset 5m)', [{ labels: { job: 'x' }, value: 1 }]);
  expectVector('absent(missing{job="x"} @ 1700000040)', [{ labels: { job: 'x' }, value: 1 }]);
  expectVector('absent({__name__="missing",job="x"})', [{ labels: { job: 'x' }, value: 1 }]);
  expectVector('absent(missing{job="x",job="y"})', [{ labels: {}, value: 1 }]);
  expectVector('absent(missing{job="x",job=~"y"})', [{ labels: {}, value: 1 }]);
  expectVector('absent(missing{job=~"y",job="x"})', [{ labels: { job: 'x' }, value: 1 }]);
  expectVector('absent(missing{job=""})', [{ labels: {}, value: 1 }]);
  expectVector('absent(missing{job="",job="x"})', [{ labels: {}, value: 1 }]);
  expectVector('absent(missing{foo=~"z",job="x"})', [{ labels: { job: 'x' }, value: 1 }]);
  expectEmpty('absent(vals)');
  expectEmpty('absent(vals{job="a"})');
  expectEmpty('absent(vector(1))');
  expectVector('absent(absent(vals))', [{ labels: {}, value: 1 }]);
  expectEmpty('absent(absent(missing{job="x"}))');

  expectVector('absent_over_time(missing{job="x"}[5m])', [{ labels: { job: 'x' }, value: 1 }]);
  expectVector('absent_over_time(missing{job="x"}[5m] offset 100y)', [
    { labels: { job: 'x' }, value: 1 },
  ]);
  expectVector('absent_over_time(missing{job="x"}[5m:1m])', [{ labels: {}, value: 1 }]);
  expectVector('absent_over_time(vals[5m] offset 100y)', [{ labels: {}, value: 1 }]);
  expectEmpty('absent_over_time(counter[5m])');
  expectEmpty('absent_over_time(counter[5m:1m])');
});

test('counter helpers changes, resets, irate, idelta and present_over_time match Prometheus', () => {
  expectVector('changes(counter[30s])', [{ labels: { job: 'a' }, value: 2 }]);
  expectVector('changes(counter[40s])', [{ labels: { job: 'a' }, value: 3 }]);
  expectVector('changes(counter[10s])', [{ labels: { job: 'a' }, value: 0 }]);
  expectVector('changes(nanmix[40s])', [{ labels: { job: 'a' }, value: 1 }]);
  expectVector('changes(flat[40s])', [{ labels: { job: 'a' }, value: 0 }]);

  expectVector('resets(counter[40s])', [{ labels: { job: 'a' }, value: 1 }]);
  expectVector('resets(counter[30s])', [{ labels: { job: 'a' }, value: 0 }]);
  expectVector('resets(nanmix[40s])', [{ labels: { job: 'a' }, value: 0 }]);
  expectVector('resets(resetlast[40s])', [{ labels: { job: 'a' }, value: 2 }]);

  const irateCounter = vectorSamples(evaluate('irate(counter[31s])'));
  assert.equal(irateCounter.length, 1);
  assert.deepEqual(irateCounter[0]!.labels, { job: 'a' });
  assertClose(irateCounter[0]!.value, 0.2, 'irate counter');
  assertClose(
    vectorSamples(evaluate('irate(resetlast[40s])'))[0]!.value,
    0.2,
    'irate counter reset',
  );
  assertClose(vectorSamples(evaluate('irate(flat[40s])'))[0]!.value, 0, 'irate flat');
  expectEmpty('irate(counter[10s])');
  expectEmpty('idelta(counter[10s])');
  expectEmpty('irate(dupts[5m])');

  expectVector('idelta(counter[31s])', [{ labels: { job: 'a' }, value: 2 }]);
  expectVector('idelta(resetlast[40s])', [{ labels: { job: 'a' }, value: -10 }]);

  expectVector('present_over_time(counter[30s])', [{ labels: { job: 'a' }, value: 1 }]);
  expectVector('present_over_time((counter)[31s:10s])', [{ labels: { job: 'a' }, value: 1 }]);
  expectEmpty('present_over_time(missing[5m])');
});

test('function arity and argument type validation mirrors Prometheus parser messages', () => {
  const arityCases: readonly (readonly [string, RegExp])[] = [
    ['abs()', /expected 1 argument\(s\) in call to "abs", got 0/],
    ['abs(vals, vals)', /expected 1 argument\(s\) in call to "abs", got 2/],
    ['round()', /expected at least 1 argument\(s\) in call to "round", got 0/],
    ['round(vals, 1, 2)', /expected at most 2 argument\(s\) in call to "round", got 3/],
    ['clamp(vals, 1)', /expected 3 argument\(s\) in call to "clamp", got 2/],
    ['clamp(vals, 1, 2, 3)', /expected 3 argument\(s\) in call to "clamp", got 4/],
    ['clamp_min(vals)', /expected 2 argument\(s\) in call to "clamp_min", got 1/],
    ['clamp_max(vals, 1, 2)', /expected 2 argument\(s\) in call to "clamp_max", got 3/],
    ['pi(1)', /expected 0 argument\(s\) in call to "pi", got 1/],
    ['time(1)', /expected 0 argument\(s\) in call to "time", got 1/],
    ['scalar()', /expected 1 argument\(s\) in call to "scalar", got 0/],
    ['vector()', /expected 1 argument\(s\) in call to "vector", got 0/],
    ['sort(vals, 1)', /expected 1 argument\(s\) in call to "sort", got 2/],
    ['absent(vals, 1)', /expected 1 argument\(s\) in call to "absent", got 2/],
    ['changes(counter[5m], 1)', /expected 1 argument\(s\) in call to "changes", got 2/],
    ['histogram_quantile(0.9)', /expected 2 argument\(s\) in call to "histogram_quantile", got 1/],
    [
      'histogram_quantile(0.9, vals, 1)',
      /expected 2 argument\(s\) in call to "histogram_quantile", got 3/,
    ],
  ];
  for (const [query, pattern] of arityCases) expectParseError(query, pattern);

  const typeCases: readonly (readonly [string, RegExp])[] = [
    ['abs(1)', /expected type instant vector in call to function "abs", got scalar/],
    ['abs(1 + 2)', /expected type instant vector in call to function "abs", got scalar/],
    ['abs(vals[5m])', /expected type instant vector in call to function "abs", got range vector/],
    ['abs(vals[5m:1m])', /expected type instant vector in call to function "abs", got range vector/],
    ['sort(1)', /expected type instant vector in call to function "sort", got scalar/],
    ['sort(vals[5m])', /expected type instant vector in call to function "sort", got range vector/],
    ['scalar(1)', /expected type instant vector in call to function "scalar", got scalar/],
    ['scalar(vals[5m])', /expected type instant vector in call to function "scalar", got range vector/],
    ['absent(1)', /expected type instant vector in call to function "absent", got scalar/],
    ['vector(vals)', /expected type scalar in call to function "vector", got instant vector/],
    ['vector(vals[5m])', /expected type scalar in call to function "vector", got range vector/],
    ['round(vals, vals)', /expected type scalar in call to function "round", got instant vector/],
    ['clamp(vals, vals, 2)', /expected type scalar in call to function "clamp", got instant vector/],
    ['clamp(vals, 1, vals)', /expected type scalar in call to function "clamp", got instant vector/],
    ['changes(vals)', /expected type range vector in call to function "changes", got instant vector/],
    ['changes(1)', /expected type range vector in call to function "changes", got scalar/],
    ['irate(vals)', /expected type range vector in call to function "irate", got instant vector/],
    ['idelta(vals)', /expected type range vector in call to function "idelta", got instant vector/],
    ['present_over_time(vals)', /expected type range vector in call to function "present_over_time", got instant vector/],
    ['absent_over_time(vals)', /expected type range vector in call to function "absent_over_time", got instant vector/],
    ['absent_over_time(1)', /expected type range vector in call to function "absent_over_time", got scalar/],
    ['rate(vals)', /expected type range vector in call to function "rate", got instant vector/],
    ['rate(1)', /expected type range vector in call to function "rate", got scalar/],
    [
      'histogram_quantile(vals, vals)',
      /expected type scalar in call to function "histogram_quantile", got instant vector/,
    ],
    [
      'histogram_quantile(0.9, 1)',
      /expected type instant vector in call to function "histogram_quantile", got scalar/,
    ],
    [
      'histogram_quantile(0.9, vals[5m])',
      /expected type instant vector in call to function "histogram_quantile", got range vector/,
    ],
  ];
  for (const [query, pattern] of typeCases) expectParseError(query, pattern);

  for (const query of [
    'round(vals,)',
    'abs(vals,)',
    'absent(missing{job="x"},)',
    'label_join(up, "foo", "-", "job",)',
    'label_replace(up, "foo", "x", "job", ".*",)',
  ]) {
    expectParseError(query, /trailing commas not allowed in function call args/);
  }
});

test('static type inference accepts derived value kinds and rejects scalar misuse', () => {
  assert.equal(sampleFor(vectorSamples(evaluate('abs(vals + 1)')), 'neg').value, 1.5);
  assert.equal(sampleFor(vectorSamples(evaluate('abs(1 + vals)')), 'neg').value, 1.5);
  assert.equal(sampleFor(vectorSamples(evaluate('abs(vals and vals)')), 'neg').value, 2.5);
  const summed = vectorSamples(evaluate('abs(sum(vals))'));
  assert.equal(summed.length, 1);
  assert.deepEqual(summed[0]!.labels, {});
  assert.ok(Number.isNaN(summed[0]!.value));
  assert.equal(
    sampleFor(vectorSamples(evaluate('abs(label_replace(vals, "foo", "x", "id", ".*"))')), 'half')
      .value,
    2.5,
  );
  assert.equal(
    sampleFor(vectorSamples(evaluate('abs(label_join(vals, "foo", "-", "id"))')), 'half').value,
    2.5,
  );
  assert.equal(sampleFor(vectorSamples(evaluate('abs(-vals)')), 'neg').value, 2.5);
  assert.equal(sampleFor(vectorSamples(evaluate('abs(abs(vals))')), 'neg').value, 2.5);
  expectBad('abs(-1)', /got scalar/);
  expectBad('abs(pi())', /expected type instant vector in call to function "abs", got scalar/);
  expectBad('abs(time())', /got scalar/);
  expectBad('abs(scalar(single))', /got scalar/);
});

test('evaluator rejects malformed AST call shapes defensively', () => {
  const rangeSelector: PromqlExpr = {
    kind: 'selector',
    matchers: [{ name: '__name__', op: '=', value: 'vals' }],
    rangeMs: 60_000,
    offsetMs: 0,
    at: null,
  };
  const instantSelector: PromqlExpr = {
    kind: 'selector',
    matchers: [{ name: '__name__', op: '=', value: 'vals' }],
    rangeMs: null,
    offsetMs: 0,
    at: null,
  };
  const call = (func: 'rate' | 'abs' | 'vector', arg: PromqlExpr): PromqlExpr => ({
    kind: 'call',
    func,
    args: [arg],
  });
  const number: PromqlExpr = { kind: 'number', value: 1 };
  const cases: readonly (readonly [PromqlExpr, RegExp])[] = [
    [call('rate', number), /expected type range vector in call to function "rate", got scalar/],
    [
      call('rate', instantSelector),
      /expected type range vector in call to function "rate", got instant vector/,
    ],
    [call('abs', number), /expected type instant vector in call to function "abs", got scalar/],
    [
      call('abs', rangeSelector),
      /expected type instant vector in call to function "abs", got range vector/,
    ],
    [call('vector', instantSelector), /expected type scalar in call to function "vector", got instant vector/],
    [call('vector', rangeSelector), /expected type scalar in call to function "vector", got range vector/],
    [
      {
        kind: 'label_replace',
        metric: number,
        dst: 'a',
        replacement: 'b',
        src: 'c',
        regex: /^(?:.*)$/s,
      },
      /expected type instant vector in call to function "label_replace", got scalar/,
    ],
    [
      {
        kind: 'label_join',
        metric: rangeSelector,
        dst: 'a',
        separator: '-',
        srcLabels: ['job'],
      },
      /expected type instant vector in call to function "label_join", got range vector/,
    ],
  ];
  for (const [expr, pattern] of cases) {
    assert.throws(
      () => evaluatePromql(expr, SERIES, ms(AT_SECONDS)),
      (error: unknown) => error instanceof NovaError && pattern.test(error.message),
    );
  }
});

test('API value formatting keeps Prometheus negative zero spelling', () => {
  assert.equal(formatPromqlValue(-0), '-0');
  assert.equal(formatPromqlValue(0), '0');
  assert.equal(formatPromqlValue(Number.NaN), 'NaN');
  assert.equal(formatPromqlValue(Infinity), '+Inf');
  assert.equal(formatPromqlValue(-Infinity), '-Inf');
});

test('histogram_quantile interpolates classic histogram bucket counts like Prometheus', () => {
  const buckets = (
    job: string,
    le: string,
    value: number,
  ): PromqlSeries => series('http_request_duration_seconds_bucket', { job, le }, [[AT_SECONDS, value]]);
  const simple: readonly PromqlSeries[] = [
    buckets('api', '0.1', 1),
    buckets('api', '0.5', 2),
    buckets('api', '1', 3),
    buckets('api', '+Inf', 4),
  ];
  const finer: readonly PromqlSeries[] = [
    buckets('api', '1', 2),
    buckets('api', '2', 4),
    buckets('api', '5', 9),
    buckets('api', '+Inf', 10),
  ];
  const at = (query: string, input: readonly PromqlSeries[]): readonly SampleView[] =>
    vectorSamples(evaluatePromql(parsePromql(query), input, ms(AT_SECONDS)));

  const median = at('histogram_quantile(0.5, http_request_duration_seconds_bucket)', simple);
  assert.equal(median.length, 1);
  assert.deepEqual(median[0]!.labels, { job: 'api' });
  assertClose(median[0]!.value, 0.5, 'p50');

  // p95 falls beyond every finite bucket: Prometheus returns the second-highest upper bound.
  assertClose(
    at('histogram_quantile(0.95, http_request_duration_seconds_bucket)', simple)[0]!.value,
    1,
    'p95',
  );
  assertClose(
    at('histogram_quantile(1, http_request_duration_seconds_bucket)', simple)[0]!.value,
    1,
    'p100',
  );
  assertClose(
    at('histogram_quantile(0, http_request_duration_seconds_bucket)', simple)[0]!.value,
    0,
    'p0',
  );
  assertClose(
    at('histogram_quantile(0.3, http_request_duration_seconds_bucket)', finer)[0]!.value,
    1.5,
    'p30',
  );
  assertClose(
    at('histogram_quantile(0.55, http_request_duration_seconds_bucket)', finer)[0]!.value,
    2.9,
    'p55',
  );

  // A non-monotonic bucket count is forced up to the previous count.
  const nonMonotonic: readonly PromqlSeries[] = [
    buckets('api', '1', 5),
    buckets('api', '2', 3),
    buckets('api', '+Inf', 4),
  ];
  assertClose(
    at('histogram_quantile(0.5, http_request_duration_seconds_bucket)', nonMonotonic)[0]!.value,
    0.5,
    'monotonic',
  );

  // Duplicate upper bounds coalesce by summing their counts.
  const duplicates: readonly PromqlSeries[] = [
    buckets('api', '1', 2),
    buckets('api', '1', 3),
    buckets('api', '+Inf', 10),
  ];
  assertClose(
    at('histogram_quantile(0.5, http_request_duration_seconds_bucket)', duplicates)[0]!.value,
    1,
    'coalesced',
  );

  // Negative bounds return the first bound before interpolating from zero.
  const negative: readonly PromqlSeries[] = [
    buckets('api', '-1', 1),
    buckets('api', '0', 2),
    buckets('api', '+Inf', 3),
  ];
  assertClose(
    at('histogram_quantile(0.1, http_request_duration_seconds_bucket)', negative)[0]!.value,
    -1,
    'negative first bound',
  );

  // Samples are honoured even when their name does not follow the `_bucket` convention.
  const unnamed: readonly PromqlSeries[] = [
    { labels: sortLabels({ le: '2' }), samples: [{ timestampMs: ms(AT_SECONDS), value: 1 }] },
    { labels: sortLabels({ le: '+Inf' }), samples: [{ timestampMs: ms(AT_SECONDS), value: 2 }] },
  ];
  const bare = at('histogram_quantile(0.5, {le=~".+"})', unnamed);
  assert.deepEqual(bare, [{ labels: {}, value: 2 }]);

  // Without a +Inf bucket, without observations or with only +Inf the result is NaN.
  for (const [label, input] of [
    [
      'missing +Inf',
      [buckets('api', '1', 1), buckets('api', '2', 2)],
    ],
    [
      'zero observations',
      [buckets('api', '1', 0), buckets('api', '+Inf', 0)],
    ],
    ['only +Inf', [buckets('api', '+Inf', 4)]],
    [
      'NaN count',
      [buckets('api', '1', NaN), buckets('api', '+Inf', 2)],
    ],
    [
      'infinite count',
      [buckets('api', '1', 1), buckets('api', '+Inf', Infinity)],
    ],
  ] as const) {
    const samples = at('histogram_quantile(0.5, http_request_duration_seconds_bucket)', input);
    assert.equal(samples.length, 1, label);
    assert.ok(Number.isNaN(samples[0]!.value), label);
  }

  // A zero-width first bucket with rank zero divides 0 by 0 and yields NaN.
  const emptyFirst: readonly PromqlSeries[] = [
    buckets('api', '1', 0),
    buckets('api', '+Inf', 1),
  ];
  assert.ok(
    Number.isNaN(at('histogram_quantile(0, http_request_duration_seconds_bucket)', emptyFirst)[0]!.value),
  );

  // No bucket samples at all yields an empty vector.
  assert.deepEqual(at('histogram_quantile(0.5, http_request_duration_seconds_bucket)', []), []);
});

test('histogram_quantile groups non-bucket labels, parses le bounds and guards edges', () => {
  const input: readonly PromqlSeries[] = [
    series('req_bucket', { job: 'api', route: '/a', le: '2' }, [[AT_SECONDS, 1]]),
    series('req_bucket', { job: 'api', route: '/a', le: 'Inf' }, [[AT_SECONDS, 3]]),
    series('req_bucket', { job: 'api', route: '/b', le: '0.5' }, [[AT_SECONDS, 4]]),
    series('req_bucket', { job: 'api', route: '/b', le: 'Infinity' }, [[AT_SECONDS, 8]]),
    series('req_bucket', { job: 'api', route: '/c', le: 'NaN' }, [[AT_SECONDS, 1]]),
    series('req_bucket', { job: 'api', route: '/c', le: ' 2' }, [[AT_SECONDS, 2]]),
    series('req_sum', { job: 'api' }, [[AT_SECONDS, 10]]),
  ];
  const samples = vectorSamples(
    evaluatePromql(
      parsePromql('histogram_quantile(0.5, {__name__=~"req_.*"})'),
      input,
      ms(AT_SECONDS),
    ),
  );
  assert.deepEqual(samples, [
    { labels: { job: 'api', route: '/a' }, value: 2 },
    { labels: { job: 'api', route: '/b' }, value: 0.5 },
  ]);

  // Quantile edges are NaN, -Inf and +Inf without touching the buckets.
  const run = (query: string): readonly SampleView[] =>
    vectorSamples(
      evaluatePromql(
        parsePromql(query),
        [series('req_bucket', { job: 'api', le: '1' }, [[AT_SECONDS, 1]]), series('req_bucket', { job: 'api', le: '+Inf' }, [[AT_SECONDS, 2]])],
        ms(AT_SECONDS),
      ),
    );
  assert.ok(Number.isNaN(run('histogram_quantile(0 / 0, req_bucket)')[0]!.value));
  assert.equal(run('histogram_quantile(-0.1, req_bucket)')[0]!.value, -Infinity);
  assert.equal(run('histogram_quantile(1.1, req_bucket)')[0]!.value, Infinity);

  const boundCases: readonly (readonly [string, number | null])[] = [
    ['+Inf', Infinity],
    ['Inf', Infinity],
    ['+Infinity', Infinity],
    ['infinity', Infinity],
    ['-Inf', -Infinity],
    ['-Infinity', -Infinity],
    ['0.5', 0.5],
    ['.25', 0.25],
    ['3.', 3],
    ['1e3', 1000],
    ['+2', 2],
    ['-0', -0],
    ['', null],
    [' 1', null],
    ['1 ', null],
    ['NaN', null],
    ['abc', null],
    ['0x10', null],
    ['1e999', null],
  ];
  for (const [raw, expected] of boundCases) {
    assert.equal(parseHistogramBucketBound(raw), expected, JSON.stringify(raw));
  }

  assert.ok(Number.isNaN(histogramBucketQuantile(NaN, [])));
  assert.equal(histogramBucketQuantile(-0.5, []), -Infinity);
  assert.equal(histogramBucketQuantile(1.5, []), Infinity);
  assert.ok(Number.isNaN(histogramBucketQuantile(0.5, [])));
  assert.ok(
    Number.isNaN(
      histogramBucketQuantile(0.5, [
        { upperBound: NaN, count: 1 },
        { upperBound: Infinity, count: 2 },
      ]),
    ),
  );
  assert.ok(
    Number.isNaN(
      histogramBucketQuantile(0.5, [
        { upperBound: 1, count: Infinity },
        { upperBound: Infinity, count: 2 },
      ]),
    ),
  );
});
