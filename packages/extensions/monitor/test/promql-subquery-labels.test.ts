import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NovaError,
  evaluatePromql,
  labelsKey,
  parsePromql,
  rowsToPromqlSeries,
} from '../src/index.ts';
import type { PromqlSeries, PromqlValue } from '../src/index.ts';

type Row = Readonly<Record<string, unknown>>;

const BASE_MS = 1_700_000_000_000;

function ns(offsetSeconds: number): string {
  return String((BASE_MS + offsetSeconds * 1_000) * 1_000_000);
}

function row(
  name: string,
  value: number,
  offsetSeconds: number,
  attributes: Record<string, unknown>,
): Row {
  return { name, value, timestamp: ns(offsetSeconds), attributes };
}

const ROWS: readonly Row[] = [
  row('http_errors', 24, 20, { job: 'api', method: 'get', code: '500' }),
  row('http_errors', 30, 20, { job: 'api', method: 'get', code: '404' }),
  row('http_errors', 6, 20, { job: 'api', method: 'post', code: '500' }),
  row('http_errors', 21, 20, { job: 'api', method: 'post', code: '404' }),
  row('http_errors', 3, 20, { job: 'api', method: 'put', code: '501' }),
  row('http_requests', 600, 20, { job: 'api', method: 'get' }),
  row('http_requests', 120, 20, { job: 'api', method: 'post' }),
  row('http_requests', 34, 20, { job: 'api', method: 'del' }),
  row('info', 1, 20, { job: 'api', instance: 'a', version: '1.0' }),
  row('info', 1, 20, { job: 'api', instance: 'b', version: '2.0' }),
  row('node_cpu', 10, 20, { job: 'api', instance: 'a', mode: 'user' }),
  row('node_cpu', 2, 20, { job: 'api', instance: 'a', mode: 'system' }),
  row('node_cpu', 7, 20, { job: 'api', instance: 'b', mode: 'user' }),
  row('up', 1, 20, { job: 'api' }),
  row('up', 0, 20, { job: 'db' }),
  row('probe_success', 1, 20, { job: 'api' }),
  row('probe_success', 2, 20, { job: 'db' }),
  row('time_series', 1, 0, { job: 'api' }),
  row('time_series', 2, 10, { job: 'api' }),
  row('time_series', 3, 20, { job: 'api' }),
  row('time_series', 4, 30, { job: 'api' }),
  row('dup_metric', 1, 20, { job: 'api', instance: 'x', mode: 'a' }),
  row('dup_metric', 2, 20, { job: 'api', instance: 'x', mode: 'b' }),
  row('left_multi', 10, 20, { job: 'api', instance: 'a', x: '1' }),
  row('left_multi', 20, 20, { job: 'api', instance: 'a', x: '2' }),
  row('left_multi', 30, 20, { job: 'api', instance: 'b', x: '1' }),
  row('right_one', 5, 20, { job: 'api', instance: 'a', extra: 'yes' }),
  row('right_one', 7, 20, { job: 'api', instance: 'b', extra: 'no' }),
];

const SERIES: readonly PromqlSeries[] = rowsToPromqlSeries(ROWS);

interface Sample {
  readonly labels: Record<string, string>;
  readonly value: number;
}

interface EvalOptions {
  readonly atSeconds?: number;
  readonly startSeconds?: number;
  readonly endSeconds?: number;
}

function evaluate(query: string, options: EvalOptions = {}): PromqlValue {
  const atMs = BASE_MS + (options.atSeconds ?? 20) * 1_000;
  const bounds =
    options.startSeconds === undefined || options.endSeconds === undefined
      ? undefined
      : {
          startMs: BASE_MS + options.startSeconds * 1_000,
          endMs: BASE_MS + options.endSeconds * 1_000,
        };
  return bounds === undefined
    ? evaluatePromql(parsePromql(query), SERIES, atMs)
    : evaluatePromql(parsePromql(query), SERIES, atMs, bounds);
}

function sortSamples(samples: readonly Sample[]): readonly Sample[] {
  return [...samples].sort((left, right) => {
    const leftKey = labelsKey(left.labels);
    const rightKey = labelsKey(right.labels);
    if (leftKey < rightKey) return -1;
    if (leftKey > rightKey) return 1;
    return 0;
  });
}

function vectorSamples(value: PromqlValue): readonly Sample[] {
  assert.equal(value.kind, 'vector');
  return sortSamples((value as { readonly samples: readonly Sample[] }).samples);
}

function expectVector(query: string, expected: readonly Sample[], options: EvalOptions = {}): void {
  assert.deepEqual(vectorSamples(evaluate(query, options)), sortSamples(expected));
}

function expectBad(query: string, pattern: RegExp, options: EvalOptions = {}): void {
  assert.throws(
    () => evaluate(query, options),
    (error: unknown) => error instanceof NovaError && pattern.test(error.message),
  );
}

function expectParseBad(query: string, pattern: RegExp): void {
  assert.throws(
    () => parsePromql(query),
    (error: unknown) => error instanceof NovaError && pattern.test(error.message),
  );
}

interface ExpectedSeries {
  readonly labels: Record<string, string>;
  readonly samples: readonly (readonly [number, number])[];
}

function expectMatrix(query: string, expected: readonly ExpectedSeries[], options: EvalOptions = {}): void {
  const value = evaluate(query, options);
  assert.equal(value.kind, 'matrix');
  const matrix = value as {
    readonly series: readonly PromqlSeries[];
    readonly windowMs: number;
    readonly endMs: number;
  };
  const actual = matrix.series.map((entry) => ({
    labels: entry.labels,
    samples: entry.samples.map(
      (sample): readonly [number, number] => [sample.timestampMs, sample.value],
    ),
  }));
  const sorted = [...actual].sort((left, right) =>
    labelsKey(left.labels) < labelsKey(right.labels)
      ? -1
      : labelsKey(left.labels) > labelsKey(right.labels)
        ? 1
        : 0,
  );
  assert.deepEqual(sorted, expected);
}

function ms(seconds: number): number {
  return BASE_MS + seconds * 1_000;
}

test('subqueries align their evaluation grid to the step independently of the outer time', () => {
  expectVector('sum_over_time(time_series[20s:5s])', [{ labels: { job: 'api' }, value: 12 }], {
    atSeconds: 32,
  });
  expectVector('count_over_time(time_series[20s:5s])', [{ labels: { job: 'api' }, value: 4 }], {
    atSeconds: 32,
  });
  expectVector('max_over_time(time_series[20s:5s])', [{ labels: { job: 'api' }, value: 4 }], {
    atSeconds: 32,
  });
  expectVector('min_over_time(time_series[20s:5s])', [{ labels: { job: 'api' }, value: 2 }], {
    atSeconds: 32,
  });
  expectVector('avg_over_time(time_series[20s:5s])', [{ labels: { job: 'api' }, value: 3 }], {
    atSeconds: 32,
  });
  expectVector('sum_over_time(sum(time_series)[20s:5s])', [{ labels: {}, value: 12 }], {
    atSeconds: 32,
  });
  expectMatrix(
    'time_series[20s:5s]',
    [
      {
        labels: { __name__: 'time_series', job: 'api' },
        samples: [
          [ms(15), 2],
          [ms(20), 3],
          [ms(25), 3],
          [ms(30), 4],
        ],
      },
    ],
    { atSeconds: 32 },
  );
  const matrixValue = evaluate('time_series[20s:5s]', { atSeconds: 32 });
  assert.equal(matrixValue.kind, 'matrix');
  if (matrixValue.kind === 'matrix') {
    assert.equal(matrixValue.windowMs, 20_000);
    assert.equal(matrixValue.endMs, ms(32));
  }
});

test('subqueries support default steps, empty grids, multiple series and parenthesized inputs', () => {
  expectMatrix(
    'time_series[20s:]',
    [
      {
        labels: { __name__: 'time_series', job: 'api' },
        samples: [[ms(40), 4]],
      },
    ],
    { atSeconds: 50 },
  );
  expectVector('count_over_time(time_series[20s:])', [{ labels: { job: 'api' }, value: 1 }], {
    atSeconds: 50,
  });
  expectVector('count_over_time(time_series[1s:10s])', [], { atSeconds: 25 });
  expectMatrix(
    '(up)[20s:5s]',
    [
      {
        labels: { __name__: 'up', job: 'api' },
        samples: [
          [ms(20), 1],
          [ms(25), 1],
          [ms(30), 1],
        ],
      },
      {
        labels: { __name__: 'up', job: 'db' },
        samples: [
          [ms(20), 0],
          [ms(25), 0],
          [ms(30), 0],
        ],
      },
    ],
    { atSeconds: 32 },
  );
});

test('subqueries honor @, offset, range bounds and feed range functions', () => {
  expectVector(
    'sum_over_time(time_series[20s:5s] @ 1700000022)',
    [{ labels: { job: 'api' }, value: 8 }],
    { atSeconds: 32 },
  );
  expectVector('sum_over_time(time_series[20s:5s] offset 5s)', [{ labels: { job: 'api' }, value: 10 }], {
    atSeconds: 32,
  });
  expectVector(
    'max_over_time(rate(time_series[20s])[30s:10s])',
    [{ labels: { job: 'api' }, value: 0.1 }],
    { atSeconds: 40 },
  );
  expectVector(
    'sum_over_time(rate(time_series[20s])[30s:10s])',
    [{ labels: { job: 'api' }, value: 0.2 }],
    { atSeconds: 40 },
  );
  expectVector(
    'sum_over_time(time_series[20s:5s] @ start())',
    [{ labels: { job: 'api' }, value: 12 }],
    { atSeconds: 30, startSeconds: 30, endSeconds: 45 },
  );
  expectVector(
    'sum_over_time(time_series[20s:5s] @ start())',
    [{ labels: { job: 'api' }, value: 12 }],
    { atSeconds: 45, startSeconds: 30, endSeconds: 45 },
  );
  expectVector(
    'sum_over_time(time_series[20s:5s] @ end())',
    [{ labels: { job: 'api' }, value: 16 }],
    { atSeconds: 45, startSeconds: 30, endSeconds: 45 },
  );
  expectVector(
    'sum_over_time(time_series[20s:5s] offset 5s @ 1700000032)',
    [{ labels: { job: 'api' }, value: 10 }],
    { atSeconds: 5 },
  );
});

test('subqueries reject scalar and matrix operands and malformed modifiers', () => {
  expectBad('(1)[20s:5s]', /subquery is only allowed on instant vector, got scalar instead/);
  expectBad('time_series[20s:5s][20s:5s]', /subquery is only allowed on instant vector, got matrix instead/);
  expectBad('time_series[11001s:1s]', /subquery exceeds 11000 evaluation steps/);
  expectParseBad('time_series[20s:5s:1s]', /expected "\]" but found ":"/);
  expectParseBad('time_series[20s:0s]', /subquery step must be greater than zero/);
  expectParseBad('time_series[0s:5s]', /subquery range must be greater than zero/);
  expectParseBad('time_series[20s:1m', /expected "\]"/);
  expectParseBad('time_series[20s:five s]', /subquery step requires a duration/);
  expectParseBad('time_series[1:5s]', /subquery range requires a duration/);
  expectParseBad('time_series[20s:5s] @ 1700000010 @ 1700000020', /@ modifier may not be set multiple times/);
  expectParseBad(
    'time_series[20s:5s] offset 1m offset 2m',
    /offset modifier may not be set multiple times/,
  );
  expectParseBad('time_series[20s:5s] offset -1m', /negative offsets are not supported/);
  expectParseBad('time_series[20s:5s] offset 1', /offset requires a duration/);
  expectParseBad('time_series[20s:5s] @ start', /@ modifier requires "start\(\)" or "end\(\)"/);
  expectParseBad('time_series[20s:1m] trailing', /unexpected token "trailing"/);
  expectParseBad('time_series @ 1700000010[10s]', /no @ modifiers allowed before range/);
  expectParseBad('time_series offset 1m[10s]', /no offset modifiers allowed before range/);
  expectParseBad('(up)[5m]', /ranges only allowed for vector selectors/);
  expectParseBad('(up + up)[5m]', /ranges only allowed for vector selectors/);
});

test('label_replace rewrites destination labels using anchored regex captures', () => {
  expectVector('label_replace(up, "foo", "$1", "job", "(.*)")', [
    { labels: { __name__: 'up', foo: 'api', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', foo: 'db', job: 'db' }, value: 0 },
  ]);
  expectVector('label_replace(up, "foo", "x-$1", "job", "a(.*)")', [
    { labels: { __name__: 'up', foo: 'x-pi', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('label_replace(right_one, "extra", "kept", "job", "nomatch")', [
    { labels: { __name__: 'right_one', extra: 'yes', instance: 'a', job: 'api' }, value: 5 },
    { labels: { __name__: 'right_one', extra: 'no', instance: 'b', job: 'api' }, value: 7 },
  ]);
  expectVector('label_replace(up, "foo", "$1", "missing", "(.*)")', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('label_replace(right_one, "extra", "", "job", ".*")', [
    { labels: { __name__: 'right_one', instance: 'a', job: 'api' }, value: 5 },
    { labels: { __name__: 'right_one', instance: 'b', job: 'api' }, value: 7 },
  ]);
  expectVector('label_replace(right_one, "extra", "replaced", "job", "api")', [
    { labels: { __name__: 'right_one', extra: 'replaced', instance: 'a', job: 'api' }, value: 5 },
    { labels: { __name__: 'right_one', extra: 'replaced', instance: 'b', job: 'api' }, value: 7 },
  ]);
  expectVector('label_replace(up, "__name__", "renamed", "job", ".*")', [
    { labels: { __name__: 'renamed', job: 'api' }, value: 1 },
    { labels: { __name__: 'renamed', job: 'db' }, value: 0 },
  ]);
  expectVector('label_replace(up, "foo", "$1", "job", ".*") + 1', [
    { labels: { job: 'api' }, value: 2 },
    { labels: { job: 'db' }, value: 1 },
  ]);
});

test('label_replace expands positional, named and escaped replacement templates', () => {
  assert.deepEqual(vectorSamples(evaluate('label_replace(up, "foo", "pre-$1-$$-$2-${1}-$", "job", "(a)(pi)")', { atSeconds: 20 }))[0], {
    labels: { __name__: 'up', foo: 'pre-a-$-pi-a-$', job: 'api' },
    value: 1,
  });
  assert.deepEqual(
    vectorSamples(
      evaluate('label_replace(up, "foo", "$name", "job", "(?P<name>.*)")', { atSeconds: 20 }),
    )[0],
    { labels: { __name__: 'up', foo: 'api', job: 'api' }, value: 1 },
  );
  assert.deepEqual(
    vectorSamples(
      evaluate('label_replace(up, "foo", "${name}", "job", "(?<name>.*)")', { atSeconds: 20 }),
    )[0],
    { labels: { __name__: 'up', foo: 'api', job: 'api' }, value: 1 },
  );
  expectVector('label_replace(up, "foo", "${", "job", ".*")', [
    { labels: { __name__: 'up', foo: '${', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', foo: '${', job: 'db' }, value: 0 },
  ]);
  expectVector('label_replace(up, "foo", "${}", "job", ".*")', [
    { labels: { __name__: 'up', foo: '${}', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', foo: '${}', job: 'db' }, value: 0 },
  ]);
  expectVector('label_replace(up, "foo", "$-", "job", ".*")', [
    { labels: { __name__: 'up', foo: '$-', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', foo: '$-', job: 'db' }, value: 0 },
  ]);
  expectVector('label_replace(up, "foo", "$9", "job", ".*")', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('label_replace(up, "foo", "$missing", "job", ".*")', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('label_replace(up, "foo", "$other", "job", "(?P<name>.*)")', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
});

test('label_replace rejects collisions, bad arguments and non-vector inputs', () => {
  expectBad('label_replace(up, "job", "new", "job", ".*")', /same labelset/);
  expectParseBad('label_replace(up, "bad-name", "x", "job", ".*")', /invalid destination label name in label_replace\(\): bad-name/);
  expectParseBad('label_replace(up, "foo", "x", "job", "(")', /invalid regular expression in label_replace\(\): \(/);
  expectParseBad(
    `label_replace(up, "foo", "x", "job", "${'a'.repeat(257)}")`,
    /regular expression in label_replace\(\) exceeds 256 characters/,
  );
  expectParseBad('label_replace(up, "foo", "x", "job")', /expected 5 argument\(s\) in call to "label_replace", got 4/);
  expectParseBad('label_replace(up, "foo", "x", "job", ".*", "extra")', /expected 5 argument\(s\) in call to "label_replace", got 6/);
  expectParseBad('label_replace(up, 1, "x", "job", ".*")', /expected type string in call to function "label_replace", got scalar/);
  expectParseBad('label_replace(up, "foo", "x", "job", 1)', /expected type string in call to function "label_replace", got scalar/);
  expectParseBad('label_replace(up, "foo", "x", "job", up)', /expected type string in call to function "label_replace", got instant vector/);
  expectParseBad('label_replace(up, "foo", "x", "job", up[5m])', /expected type string in call to function "label_replace", got range vector/);
  expectParseBad('label_replace("abc", "foo", "x", "job", ".*")', /expected type instant vector in call to function "label_replace", got string/);
  expectBad('label_replace(-1, "foo", "x", "job", ".*")', /expected type instant vector in call to function "label_replace", got scalar/);
  expectParseBad('label_replace(up[5m], "foo", "x", "job", ".*")', /expected type instant vector in call to function "label_replace", got range vector/);
  expectParseBad('label_replace(1, "foo", "x", "job", ".*")', /expected type instant vector in call to function "label_replace", got scalar/);
  expectBad('label_replace(1 + 1, "foo", "x", "job", ".*")', /expected type instant vector in call to function "label_replace", got scalar/);
  expectBad('label_replace(time_series[20s:5s], "foo", "x", "job", ".*")', /expected type instant vector in call to function "label_replace", got range vector/);
});

test('label_join concatenates source labels in order and handles empty results', () => {
  expectVector('label_join(up, "foo", "-", "job", "missing")', [
    { labels: { __name__: 'up', foo: 'api-', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', foo: 'db-', job: 'db' }, value: 0 },
  ]);
  expectVector('label_join(right_one, "foo", "-", "job", "instance")', [
    { labels: { __name__: 'right_one', extra: 'no', foo: 'api-b', instance: 'b', job: 'api' }, value: 7 },
    { labels: { __name__: 'right_one', extra: 'yes', foo: 'api-a', instance: 'a', job: 'api' }, value: 5 },
  ]);
  expectVector('label_join(right_one, "foo", "", "job", "instance")', [
    { labels: { __name__: 'right_one', extra: 'no', foo: 'apib', instance: 'b', job: 'api' }, value: 7 },
    { labels: { __name__: 'right_one', extra: 'yes', foo: 'apia', instance: 'a', job: 'api' }, value: 5 },
  ]);
  expectVector('label_join(right_one, "extra", "-")', [
    { labels: { __name__: 'right_one', instance: 'a', job: 'api' }, value: 5 },
    { labels: { __name__: 'right_one', instance: 'b', job: 'api' }, value: 7 },
  ]);
  expectVector('label_join(up, "foo", "-")', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('label_join(up, "__name__", "-", "job", "job")', [
    { labels: { __name__: 'api-api', job: 'api' }, value: 1 },
    { labels: { __name__: 'db-db', job: 'db' }, value: 0 },
  ]);
});

test('label_join rejects collisions, bad arguments and non-vector inputs', () => {
  expectBad('label_join(up, "job", "-", "missing")', /same labelset/);
  expectParseBad('label_join(up, "foo")', /expected at least 3 argument\(s\) in call to "label_join", got 2/);
  expectParseBad('label_join()', /expected at least 3 argument\(s\) in call to "label_join", got 0/);
  expectParseBad('label_join(up, "bad-name", "-", "job")', /invalid destination label name in label_join\(\): bad-name/);
  expectParseBad('label_join(up, "foo", "-", "1bad")', /invalid source label name in label_join\(\): 1bad/);
  expectParseBad('label_join(up, "foo", "-", "bad-name")', /invalid source label name in label_join\(\): bad-name/);
  expectParseBad('label_join(up, "foo", 1, "job")', /expected type string in call to function "label_join", got scalar/);
  expectParseBad('label_join(up, "foo", "-", "job", 1)', /expected type string in call to function "label_join", got scalar/);
  expectParseBad('label_join("abc", "foo", "-", "job")', /expected type instant vector in call to function "label_join", got string/);
  expectParseBad('label_join(up[5m], "foo", "-", "job")', /expected type instant vector in call to function "label_join", got range vector/);
  expectBad('label_join(1 + 1, "foo", "-", "job")', /expected type instant vector in call to function "label_join", got scalar/);
  expectBad('label_join(time_series[20s:5s], "foo", "-", "job")', /expected type instant vector in call to function "label_join", got range vector/);
});

test('label functions compose with aggregates, range functions and subqueries', () => {
  expectVector(
    'count_over_time(label_replace(up, "foo", "x", "job", ".*")[20s:5s])',
    [
      { labels: { foo: 'x', job: 'api' }, value: 3 },
      { labels: { foo: 'x', job: 'db' }, value: 3 },
    ],
    { atSeconds: 32 },
  );
  expectVector(
    'sum(label_join(right_one, "foo", "-", "job", "instance"))',
    [{ labels: {}, value: 12 }],
    { atSeconds: 20 },
  );
  expectVector(
    'sum by (foo) (label_join(right_one, "foo", "-", "job", "instance"))',
    [
      { labels: { foo: 'api-a' }, value: 5 },
      { labels: { foo: 'api-b' }, value: 7 },
    ],
    { atSeconds: 20 },
  );
});

test('parenthesized set operators parse and evaluate inside binary expressions', () => {
  expectVector(
    'sum((up or probe_success) * 2)',
    [{ labels: {}, value: 2 }],
    { atSeconds: 20 },
  );
  expectVector(
    'sum((up and probe_success) + up)',
    [{ labels: {}, value: 2 }],
    { atSeconds: 20 },
  );
  expectVector(
    'sum((up unless probe_success) or probe_success)',
    [{ labels: {}, value: 3 }],
    { atSeconds: 20 },
  );
  expectVector(
    'sum(probe_success or (up and probe_success))',
    [{ labels: {}, value: 3 }],
    { atSeconds: 20 },
  );
  expectVector(
    'sum(((up or on(job) probe_success)) * 2)',
    [{ labels: {}, value: 2 }],
    { atSeconds: 20 },
  );
  expectVector(
    'count((up or probe_success) > bool 1)',
    [{ labels: {}, value: 2 }],
    { atSeconds: 20 },
  );
});
