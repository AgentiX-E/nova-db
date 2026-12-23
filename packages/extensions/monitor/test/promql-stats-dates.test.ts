import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NovaError,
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

const SERIES: readonly PromqlSeries[] = [
  series('epoch', { job: 'api', instance: 'a' }, [[AT_SECONDS, 1_700_000_000]]),
  series('leap', { job: 'api', instance: 'a' }, [[AT_SECONDS, 1_709_164_800]]),
  series('jan1', { job: 'api', instance: 'a' }, [[AT_SECONDS, 1_704_067_200]]),
  series('neg', { job: 'api', instance: 'a' }, [[AT_SECONDS, -86_400]]),
  series('bare', { job: 'api', instance: 'a' }, [[AT_SECONDS, 0]]),
  series('spread', { job: 'api', instance: 'a' }, [
    [0, 1],
    [10, 2],
    [20, 3],
    [30, 4],
    [40, 10],
  ]),
  series('spread', { job: 'api', instance: 'b' }, [
    [0, 5],
    [10, 7],
    [20, 9],
    [30, 11],
    [40, 13],
  ]),
  series('linear', { job: 'api', instance: 'a' }, [
    [0, 100],
    [10, 102],
    [20, 104],
    [30, 106],
    [40, 108],
    [50, 110],
  ]),
  series('flat', { job: 'api', instance: 'a' }, [
    [0, 5],
    [10, 5],
    [20, 5],
  ]),
  series('dups', { job: 'api', instance: 'a' }, [
    [0, 2],
    [10, 2],
    [20, 2],
    [30, 2],
  ]),
  series('signed', { job: 'api', instance: 'a' }, [
    [0, -0],
    [10, 0],
  ]),
  series('nanvals', { job: 'api', instance: 'a' }, [
    [0, 3],
    [10, Number.NaN],
    [20, 1],
    [30, Number.NaN],
  ]),
  series('infmix', { job: 'api', instance: 'a' }, [
    [0, Infinity],
    [10, 1],
  ]),
  series('infconst', { job: 'api', instance: 'a' }, [
    [0, Infinity],
    [10, Infinity],
  ]),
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

function assertClose(actual: number, expected: number, label: string): void {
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

const API_LABELS = { instance: 'a', job: 'api' };

test('date functions derive UTC calendar fields from sample values and drop metric names', () => {
  expectExactVector('day_of_month(epoch)', [{ labels: API_LABELS, value: 14 }]);
  expectExactVector('day_of_week(epoch)', [{ labels: API_LABELS, value: 2 }]);
  expectExactVector('day_of_year(epoch)', [{ labels: API_LABELS, value: 318 }]);
  expectExactVector('days_in_month(epoch)', [{ labels: API_LABELS, value: 30 }]);
  expectExactVector('hour(epoch)', [{ labels: API_LABELS, value: 22 }]);
  expectExactVector('minute(epoch)', [{ labels: API_LABELS, value: 13 }]);
  expectExactVector('month(epoch)', [{ labels: API_LABELS, value: 11 }]);
  expectExactVector('year(epoch)', [{ labels: API_LABELS, value: 2023 }]);

  expectExactVector('day_of_month(leap)', [{ labels: API_LABELS, value: 29 }]);
  expectExactVector('days_in_month(leap)', [{ labels: API_LABELS, value: 29 }]);
  expectExactVector('day_of_week(leap)', [{ labels: API_LABELS, value: 4 }]);
  expectExactVector('day_of_year(leap)', [{ labels: API_LABELS, value: 60 }]);
  expectExactVector('hour(leap)', [{ labels: API_LABELS, value: 0 }]);
  expectExactVector('minute(leap)', [{ labels: API_LABELS, value: 0 }]);
  expectExactVector('month(leap)', [{ labels: API_LABELS, value: 2 }]);
  expectExactVector('year(leap)', [{ labels: API_LABELS, value: 2024 }]);

  expectExactVector('day_of_month(jan1)', [{ labels: API_LABELS, value: 1 }]);
  expectExactVector('day_of_week(jan1)', [{ labels: API_LABELS, value: 1 }]);
  expectExactVector('day_of_year(jan1)', [{ labels: API_LABELS, value: 1 }]);
  expectExactVector('days_in_month(jan1)', [{ labels: API_LABELS, value: 31 }]);
  expectExactVector('month(jan1)', [{ labels: API_LABELS, value: 1 }]);
  expectExactVector('year(jan1)', [{ labels: API_LABELS, value: 2024 }]);

  expectExactVector('day_of_month(neg)', [{ labels: API_LABELS, value: 31 }]);
  expectExactVector('day_of_week(neg)', [{ labels: API_LABELS, value: 3 }]);
  expectExactVector('month(neg)', [{ labels: API_LABELS, value: 12 }]);
  expectExactVector('year(neg)', [{ labels: API_LABELS, value: 1969 }]);
  expectExactVector('day_of_year(neg)', [{ labels: API_LABELS, value: 365 }]);

  expectExactVector('day_of_month(bare)', [{ labels: API_LABELS, value: 1 }]);
  expectExactVector('day_of_week(bare)', [{ labels: API_LABELS, value: 4 }]);
  expectExactVector('year(bare)', [{ labels: API_LABELS, value: 1970 }]);
});

test('date functions without arguments use the evaluation time and keep empty labels', () => {
  expectExactVector('day_of_month()', [{ labels: {}, value: 14 }]);
  expectExactVector('hour()', [{ labels: {}, value: 22 }]);
  expectExactVector('minute()', [{ labels: {}, value: 14 }]);
  expectExactVector('year()', [{ labels: {}, value: 2023 }]);
  expectExactVector('day_of_month(vector(1700000000))', [{ labels: {}, value: 14 }]);
  expectExactVector('day_of_week(vector(1709164800))', [{ labels: {}, value: 4 }]);
  expectExactVector('days_in_month(vector(1704067200))', [{ labels: {}, value: 31 }]);
  expectVector('month(spread)', [
    { labels: API_LABELS, value: 1 },
    { labels: { instance: 'b', job: 'api' }, value: 1 },
  ]);
});

test('stddev_over_time and stdvar_over_time match Prometheus variance and single-sample zero', () => {
  expectVector('stdvar_over_time(spread[1m])', [
    { labels: API_LABELS, value: 10 },
    { labels: { instance: 'b', job: 'api' }, value: 8 },
  ]);
  expectVector('stddev_over_time(spread[1m])', [
    { labels: API_LABELS, value: 3.1622776601683795 },
    { labels: { instance: 'b', job: 'api' }, value: 2.8284271247461903 },
  ]);
  expectExactVector('stdvar_over_time(epoch[1m])', [{ labels: API_LABELS, value: 0 }]);
  expectExactVector('stddev_over_time(epoch[1m])', [{ labels: API_LABELS, value: 0 }]);
});

test('quantile_over_time interpolates ranks and handles out-of-range and NaN quantiles', () => {
  expectVector('quantile_over_time(0, spread[1m])', [
    { labels: API_LABELS, value: 1 },
    { labels: { instance: 'b', job: 'api' }, value: 5 },
  ]);
  expectVector('quantile_over_time(0.5, spread[1m])', [
    { labels: API_LABELS, value: 3 },
    { labels: { instance: 'b', job: 'api' }, value: 9 },
  ]);
  expectExactVector('quantile_over_time(1, spread[1m])', [
    { labels: API_LABELS, value: 10 },
    { labels: { instance: 'b', job: 'api' }, value: 13 },
  ]);
  expectExactVector('quantile_over_time(0.3, spread[1m])', [
    { labels: API_LABELS, value: 2.2 },
    { labels: { instance: 'b', job: 'api' }, value: 7.4 },
  ]);
  expectExactVector('quantile_over_time(0.25, spread[1m])', [
    { labels: API_LABELS, value: 2 },
    { labels: { instance: 'b', job: 'api' }, value: 7 },
  ]);
  expectExactVector('quantile_over_time(0.75, spread[1m])', [
    { labels: API_LABELS, value: 4 },
    { labels: { instance: 'b', job: 'api' }, value: 11 },
  ]);
  expectExactVector('quantile_over_time(1/2, spread[1m])', [
    { labels: API_LABELS, value: 3 },
    { labels: { instance: 'b', job: 'api' }, value: 9 },
  ]);
  expectExactVector('quantile_over_time(-0.1, spread[1m])', [
    { labels: API_LABELS, value: -Infinity },
    { labels: { instance: 'b', job: 'api' }, value: -Infinity },
  ]);
  expectExactVector('quantile_over_time(1.5, spread[1m])', [
    { labels: API_LABELS, value: Infinity },
    { labels: { instance: 'b', job: 'api' }, value: Infinity },
  ]);
  expectVector('quantile_over_time(NaN, spread[1m])', [
    { labels: API_LABELS, value: Number.NaN },
    { labels: { instance: 'b', job: 'api' }, value: Number.NaN },
  ]);
});

test('statistical helpers cover duplicate values, signed zero, NaNs and infinities', () => {
  expectVector('quantile_over_time(0.5, dups[1m])', [{ labels: API_LABELS, value: 2 }]);
  expectExactVector('quantile_over_time(0.3, dups[1m])', [{ labels: API_LABELS, value: 2 }]);
  const signed = vectorSamples(evaluate('quantile_over_time(0.5, signed[1m])'));
  assert.equal(signed.length, 1);
  assert.ok(Object.is(signed[0]!.value, 0));

  expectVector('quantile_over_time(0.75, nanvals[1m])', [{ labels: API_LABELS, value: 1.5 }]);
  expectVector('quantile_over_time(0.5, nanvals[1m])', [{ labels: API_LABELS, value: Number.NaN }]);

  expectVector('stdvar_over_time(infmix[1m])', [{ labels: API_LABELS, value: Number.NaN }], 10);
  expectVector('stddev_over_time(infmix[1m])', [{ labels: API_LABELS, value: Number.NaN }], 10);
  expectVector('deriv(infconst[1m])', [{ labels: API_LABELS, value: Number.NaN }], 10);
  expectVector('predict_linear(infconst[1m], 10)', [{ labels: API_LABELS, value: Number.NaN }], 10);
});

test('deriv and predict_linear use least-squares slope with evaluation-time intercept', () => {
  expectVector('deriv(linear[1m])', [{ labels: API_LABELS, value: 0.2 }]);
  expectVector('predict_linear(linear[1m], 60)', [{ labels: API_LABELS, value: 120 }]);
  expectVector('predict_linear(linear[1m], 0)', [{ labels: API_LABELS, value: 108 }]);
  expectVector('predict_linear(linear[1m], -30)', [{ labels: API_LABELS, value: 102 }]);
  expectVector('deriv(flat[1m])', [{ labels: API_LABELS, value: 0 }], 20);
  expectVector('predict_linear(flat[1m], 10)', [{ labels: API_LABELS, value: 5 }], 20);
  expectEmpty('deriv(epoch[1m])');
  expectEmpty('predict_linear(epoch[1m], 10)');
});

test('parse-time validation rejects wrong arity and argument types for new functions', () => {
  expectParseError(
    'quantile_over_time(spread[1m], 0.5)',
    /expected type scalar in call to function "quantile_over_time", got range vector/,
  );
  expectParseError(
    'day_of_month(1)',
    /expected type instant vector in call to function "day_of_month", got scalar/,
  );
  expectParseError(
    'day_of_month(spread, 1)',
    /expected at most 1 argument\(s\) in call to "day_of_month", got 2/,
  );
  expectParseError(
    'deriv(linear)',
    /expected type range vector in call to function "deriv", got instant vector/,
  );
  expectParseError(
    'predict_linear(linear[1m])',
    /expected 2 argument\(s\) in call to "predict_linear", got 1/,
  );
  expectParseError(
    'predict_linear(linear[1m], 60, 2)',
    /expected 2 argument\(s\) in call to "predict_linear", got 3/,
  );
  expectParseError(
    'predict_linear(linear[1m], spread[1m])',
    /expected type scalar in call to function "predict_linear", got range vector/,
  );
  expectParseError(
    'stddev_over_time(spread)',
    /expected type range vector in call to function "stddev_over_time", got instant vector/,
  );
  expectParseError(
    'stdvar_over_time(spread, 1)',
    /expected 1 argument\(s\) in call to "stdvar_over_time", got 2/,
  );
  expectParseError(
    'quantile_over_time(0.5)',
    /expected 2 argument\(s\) in call to "quantile_over_time", got 1/,
  );
  expectParseError(
    'day_of_month(spread,)',
    /trailing commas not allowed in function call args/,
  );
  expectParseError(
    'quantile_over_time(0.5, spread[1m],)',
    /trailing commas not allowed in function call args/,
  );
});

test('experimental and unsupported PromQL functions stay rejected with named errors', () => {
  const queries = [
    'mad_over_time(spread[1m])',
    'sort_by_label(spread, "job")',
    'sort_by_label_desc(spread, "job")',
    'double_exponential_smoothing(spread[1m], 0.5, 0.5)',
    'first_over_time(spread[1m])',
    'limitk(2, spread)',
    'limit_ratio(0.5, spread)',
    'info(spread)',
  ];
  for (const query of queries) {
    const name = query.slice(0, query.indexOf('('));
    expectParseError(query, new RegExp(`function "${name}" is not supported`));
  }
});

test('evaluator rejects malformed AST shapes for statistical functions defensively', () => {
  const number: PromqlExpr = { kind: 'number', value: 1 };
  const rangeSelector: PromqlExpr = {
    kind: 'selector',
    matchers: [{ name: '__name__', op: '=', value: 'spread' }],
    rangeMs: 60_000,
    offsetMs: 0,
    at: null,
  };
  const cases: readonly (readonly [PromqlExpr, RegExp])[] = [
    [
      { kind: 'call', func: 'deriv', args: [number] },
      /expected type range vector in call to function "deriv", got scalar/,
    ],
    [
      { kind: 'call', func: 'stddev_over_time', args: [number] },
      /expected type range vector in call to function "stddev_over_time", got scalar/,
    ],
    [
      { kind: 'call', func: 'quantile_over_time', args: [rangeSelector, number] },
      /expected type scalar in call to function "quantile_over_time", got range vector/,
    ],
  ];
  for (const [expr, pattern] of cases) {
    assert.throws(
      () => evaluatePromql(expr, SERIES, ms(AT_SECONDS)),
      (error: unknown) => error instanceof NovaError && pattern.test(error.message),
    );
  }
});
