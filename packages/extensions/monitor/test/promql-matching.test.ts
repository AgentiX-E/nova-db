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

test('set operators match on all labels except the metric name by default', () => {
  expectVector('up and probe_success', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('up or probe_success', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('probe_success or up', [
    { labels: { __name__: 'probe_success', job: 'api' }, value: 1 },
    { labels: { __name__: 'probe_success', job: 'db' }, value: 2 },
  ]);
  expectVector('up unless probe_success', []);
  expectVector('dup_metric or up', [
    { labels: { __name__: 'dup_metric', instance: 'x', job: 'api', mode: 'a' }, value: 1 },
    { labels: { __name__: 'dup_metric', instance: 'x', job: 'api', mode: 'b' }, value: 2 },
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('up or dup_metric', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
    { labels: { __name__: 'dup_metric', instance: 'x', job: 'api', mode: 'a' }, value: 1 },
    { labels: { __name__: 'dup_metric', instance: 'x', job: 'api', mode: 'b' }, value: 2 },
  ]);
});

test('set operators honour on and ignoring candidates and precedence', () => {
  expectVector('http_errors and on(method) http_requests', [
    { labels: { __name__: 'http_errors', code: '404', job: 'api', method: 'get' }, value: 30 },
    { labels: { __name__: 'http_errors', code: '404', job: 'api', method: 'post' }, value: 21 },
    { labels: { __name__: 'http_errors', code: '500', job: 'api', method: 'get' }, value: 24 },
    { labels: { __name__: 'http_errors', code: '500', job: 'api', method: 'post' }, value: 6 },
  ]);
  expectVector('http_errors and on(method) http_requests{method="get"}', [
    { labels: { __name__: 'http_errors', code: '404', job: 'api', method: 'get' }, value: 30 },
    { labels: { __name__: 'http_errors', code: '500', job: 'api', method: 'get' }, value: 24 },
  ]);
  expectVector('http_errors unless on(method) http_requests', [
    { labels: { __name__: 'http_errors', code: '501', job: 'api', method: 'put' }, value: 3 },
  ]);
  expectVector('up unless on(job) dup_metric', [
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('up unless ignoring(job) dup_metric', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('http_errors and on(method, code) http_requests', []);
  expectVector('up and ignoring(job) probe_success', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('up and on() probe_success', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('up and on(job, job) probe_success', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('up or probe_success and on(job) up{job="api"}', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('up == 1 and on(job) probe_success', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
  ]);
});

test('one-to-one vector matching with on and ignoring modifiers', () => {
  expectVector('http_errors{code="500"} / ignoring(code) http_requests', [
    { labels: { job: 'api', method: 'get' }, value: 0.04 },
    { labels: { job: 'api', method: 'post' }, value: 0.05 },
  ]);
  expectVector('http_errors{code="500"} / on(method) http_requests', [
    { labels: { method: 'get' }, value: 0.04 },
    { labels: { method: 'post' }, value: 0.05 },
  ]);
  expectVector('up + up', [
    { labels: { job: 'api' }, value: 2 },
    { labels: { job: 'db' }, value: 0 },
  ]);
  expectVector('up + on(job) up', [
    { labels: { job: 'api' }, value: 2 },
    { labels: { job: 'db' }, value: 0 },
  ]);
  expectVector('up == on(job) up', [
    { labels: { job: 'api' }, value: 1 },
    { labels: { job: 'db' }, value: 0 },
  ]);
  expectVector('up == on(__name__, job) up', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  expectVector('up == bool on(job) up', [
    { labels: { job: 'api' }, value: 1 },
    { labels: { job: 'db' }, value: 1 },
  ]);
  expectVector('up + on(__name__, job) up', [
    { labels: { job: 'api' }, value: 2 },
    { labels: { job: 'db' }, value: 0 },
  ]);
  expectVector('up + ignoring() up', [
    { labels: { job: 'api' }, value: 2 },
    { labels: { job: 'db' }, value: 0 },
  ]);
  expectVector('up + on(job,) up', [
    { labels: { job: 'api' }, value: 2 },
    { labels: { job: 'db' }, value: 0 },
  ]);
  expectVector('nonexistent + on(job) dup_metric', []);
  expectVector('dup_metric + on(job) nonexistent', []);
  expectVector('http_errors + on(method) http_requests{method="none"}', []);
  expectBad(
    'http_errors / ignoring(code) http_requests',
    /multiple matches for labels: many-to-one matching must be explicit \(group_left\/group_right\)/,
  );
  expectBad('dup_metric + on(job) up', /many-to-one matching must be explicit/);
  expectBad(
    'up + on(job) http_requests',
    /found duplicate series for the match group \{job="api"\} on the right hand-side of the operation/,
  );
  expectBad('up + on() up', /found duplicate series for the match group \{\} on the right hand-side/);
  expectBad('up + ignoring(job,) up', /found duplicate series for the match group \{\} on the right hand-side/);
  expectBad('up + on(job) 1', /vector matching modifiers require instant vector operands/);
  expectBad('1 + on(job) 2', /vector matching modifiers require instant vector operands/);
});

test('group_left and group_right support many-to-one and one-to-many matching', () => {
  const errors = [
    { labels: { code: '404', job: 'api', method: 'get' }, value: 0.05 },
    { labels: { code: '404', job: 'api', method: 'post' }, value: 0.175 },
    { labels: { code: '500', job: 'api', method: 'get' }, value: 0.04 },
    { labels: { code: '500', job: 'api', method: 'post' }, value: 0.05 },
  ];
  expectVector('http_errors / ignoring(code) group_left http_requests', errors);
  expectVector('http_errors / on(method) group_left(job) http_requests', errors);
  expectVector('http_errors / ignoring(code) group_left() http_requests', errors);
  expectVector('left_multi / on(instance) group_left(extra) right_one', [
    { labels: { extra: 'yes', instance: 'a', job: 'api', x: '1' }, value: 2 },
    { labels: { extra: 'yes', instance: 'a', job: 'api', x: '2' }, value: 4 },
    { labels: { extra: 'no', instance: 'b', job: 'api', x: '1' }, value: 30 / 7 },
  ]);
  expectVector('right_one / on(instance) group_right(extra) left_multi', [
    { labels: { extra: 'yes', instance: 'a', job: 'api', x: '1' }, value: 0.5 },
    { labels: { extra: 'yes', instance: 'a', job: 'api', x: '2' }, value: 0.25 },
    { labels: { extra: 'no', instance: 'b', job: 'api', x: '1' }, value: 7 / 30 },
  ]);
  expectVector('dup_metric + on(job) group_left up', [
    { labels: { instance: 'x', job: 'api', mode: 'a' }, value: 2 },
    { labels: { instance: 'x', job: 'api', mode: 'b' }, value: 3 },
  ]);
  expectVector('up + on(job) group_right dup_metric', [
    { labels: { instance: 'x', job: 'api', mode: 'a' }, value: 2 },
    { labels: { instance: 'x', job: 'api', mode: 'b' }, value: 3 },
  ]);
  expectVector('http_errors < ignoring(code) group_left http_requests', [
    { labels: { __name__: 'http_errors', code: '404', job: 'api', method: 'get' }, value: 30 },
    { labels: { __name__: 'http_errors', code: '404', job: 'api', method: 'post' }, value: 21 },
    { labels: { __name__: 'http_errors', code: '500', job: 'api', method: 'get' }, value: 24 },
    { labels: { __name__: 'http_errors', code: '500', job: 'api', method: 'post' }, value: 6 },
  ]);
  expectVector('http_errors < on(method) group_left(job) http_requests', [
    { labels: { __name__: 'http_errors', code: '404', job: 'api', method: 'get' }, value: 30 },
    { labels: { __name__: 'http_errors', code: '404', job: 'api', method: 'post' }, value: 21 },
    { labels: { __name__: 'http_errors', code: '500', job: 'api', method: 'get' }, value: 24 },
    { labels: { __name__: 'http_errors', code: '500', job: 'api', method: 'post' }, value: 6 },
  ]);
  expectVector('right_one < on(instance) group_right(extra) left_multi', [
    { labels: { __name__: 'left_multi', extra: 'yes', instance: 'a', job: 'api', x: '1' }, value: 5 },
    { labels: { __name__: 'left_multi', extra: 'yes', instance: 'a', job: 'api', x: '2' }, value: 5 },
    { labels: { __name__: 'left_multi', extra: 'no', instance: 'b', job: 'api', x: '1' }, value: 7 },
  ]);
  expectVector('right_one < bool on(instance) group_right(extra) left_multi', [
    { labels: { extra: 'yes', instance: 'a', job: 'api', x: '1' }, value: 1 },
    { labels: { extra: 'yes', instance: 'a', job: 'api', x: '2' }, value: 1 },
    { labels: { extra: 'no', instance: 'b', job: 'api', x: '1' }, value: 1 },
  ]);
  expectVector('http_errors > bool ignoring(code) group_left http_requests', [
    { labels: { code: '404', job: 'api', method: 'get' }, value: 0 },
    { labels: { code: '404', job: 'api', method: 'post' }, value: 0 },
    { labels: { code: '500', job: 'api', method: 'get' }, value: 0 },
    { labels: { code: '500', job: 'api', method: 'post' }, value: 0 },
  ]);
  expectBad(
    'up + on(job) group_left dup_metric',
    /found duplicate series for the match group \{job="api"\} on the right hand-side of the operation/,
  );
  expectBad(
    'up + ignoring(mode) group_left dup_metric',
    /found duplicate series for the match group \{instance="x", job="api"\} on the right hand-side of the operation/,
  );
  expectBad(
    'left_multi / on(instance) group_right(extra) right_one',
    /found duplicate series for the match group \{instance="a"\} on the left hand-side of the operation/,
  );
  expectBad(
    'http_errors / on(method) group_left(code) http_requests',
    /multiple matches for labels: grouping labels must ensure unique matches/,
  );
  expectBad(
    '{__name__=~"up|probe_success", job="api"} + on(job) group_left up{job="api"}',
    /multiple matches for labels: grouping labels must ensure unique matches/,
  );
});

test('the @ modifier pins evaluation time with timestamps and start/end bounds', () => {
  expectVector('time_series @ 1700000010', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 2 },
  ]);
  expectVector('time_series @ 1700000000', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 1 },
  ]);
  expectVector('time_series @ 1700000015', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 2 },
  ]);
  expectVector('time_series @ 1700000020.5', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 3 },
  ]);
  expectVector('time_series@1700000010', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 2 },
  ]);
  expectVector('time_series offset 10s @ 1700000020', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 2 },
  ]);
  expectVector('time_series @ 1700000020 offset 10s', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 2 },
  ]);
  expectVector('sum_over_time(time_series[20s] @ 1700000010)', [
    { labels: { job: 'api' }, value: 3 },
  ]);
  expectVector('rate(time_series[20s] @ 1700000020)', [{ labels: { job: 'api' }, value: 0.1 }]);
  expectVector('sum_over_time(time_series[10s] offset 10s @ 1700000020)', [
    { labels: { job: 'api' }, value: 2 },
  ]);
  expectVector('time_series @ -1', []);
  expectVector('time_series @ 1e9', []);
  expectVector('time_series @ start()', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 1 },
  ], { startSeconds: 0, endSeconds: 20 });
  expectVector('time_series @ end()', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 3 },
  ], { startSeconds: 0, endSeconds: 20 });
  expectVector('time_series @ start()', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 3 },
  ]);
  expectVector('time_series @ end()', [
    { labels: { __name__: 'time_series', job: 'api' }, value: 3 },
  ]);

  const matrix = evaluate('time_series[20s] @ 1700000010');
  assert.equal(matrix.kind, 'matrix');
  if (matrix.kind === 'matrix') {
    assert.equal(matrix.endMs, BASE_MS + 10_000);
    assert.equal(matrix.windowMs, 20_000);
    assert.deepEqual(
      matrix.series.map((entry) => ({
        labels: entry.labels,
        samples: entry.samples.map((sample) => [sample.timestampMs, sample.value]),
      })),
      [
        {
          labels: { __name__: 'time_series', job: 'api' },
          samples: [
            [BASE_MS, 1],
            [BASE_MS + 10_000, 2],
          ],
        },
      ],
    );
  }
  const parsedTimestamp = parsePromql('time_series[1m] offset 10s @ 1700000010');
  assert.equal(parsedTimestamp.kind, 'selector');
  if (parsedTimestamp.kind === 'selector') {
    assert.deepEqual(parsedTimestamp.at, { kind: 'timestamp', timestampMs: 1_700_000_010_000 });
    assert.equal(parsedTimestamp.offsetMs, 10_000);
    assert.equal(parsedTimestamp.rangeMs, 60_000);
  }
});

test('Inf and NaN literals parse case-insensitively without capturing metric names', () => {
  const scalar = (query: string): number => {
    const value = evaluate(query);
    assert.equal(value.kind, 'scalar');
    return (value as { readonly value: number }).value;
  };
  assert.equal(scalar('Inf'), Infinity);
  assert.equal(scalar('-Inf'), -Infinity);
  assert.equal(scalar('+Inf'), Infinity);
  assert.equal(scalar('inf'), Infinity);
  assert.equal(scalar('INF'), Infinity);
  assert.equal(Number.isNaN(scalar('NaN')), true);
  assert.equal(Number.isNaN(scalar('nan')), true);
  assert.equal(Number.isNaN(scalar('NAN')), true);
  assert.equal(Number.isNaN(scalar('-NaN')), true);
  assert.equal(scalar('Inf + 1'), Infinity);
  assert.equal(scalar('1 / 0'), Infinity);
  assert.equal(Number.isNaN(scalar('0 / 0')), true);
  assert.equal(scalar('NaN == bool NaN'), 0);
  assert.equal(Number.isNaN(scalar('Inf - Inf')), true);
  expectVector('up < Inf', [
    { labels: { __name__: 'up', job: 'api' }, value: 1 },
    { labels: { __name__: 'up', job: 'db' }, value: 0 },
  ]);
  const info = evaluate('info');
  assert.equal(info.kind, 'vector');
  assert.equal(vectorSamples(info).length, 2);
  expectVector('Infinity', []);
  expectBad('Inf{job="api"}', /unexpected token "\{"/);
});

test('parser rejects malformed matching modifiers, set grouping and @ clauses', () => {
  const parseBad = (query: string, pattern: RegExp): void => {
    assert.throws(
      () => parsePromql(query),
      (error: unknown) => error instanceof NovaError && pattern.test(error.message),
    );
  };
  parseBad('up and on(job) group_left up', /grouping is not allowed for "and" operator/);
  parseBad('up or ignoring(job) group_right up', /grouping is not allowed for "or" operator/);
  parseBad('up unless on(job) group_left up', /grouping is not allowed for "unless" operator/);
  parseBad('up and group_left up', /grouping is not allowed for "and" operator/);
  parseBad('up + group_left up', /vector matching modifier "group_left" requires "on" or "ignoring"/);
  parseBad('up + on(job) group_left(job) up', /label "job" must not occur in on and group clauses at once/);
  parseBad('up + on(job,) group_left(job) up', /label "job" must not occur in on and group clauses at once/);
  parseBad('up + on(1) up', /invalid label/);
  parseBad('up + on(job) group_left(1) up', /invalid label/);
  parseBad('up + on(job', /expected "\)"/);
  parseBad('up + ignoring up', /expected "\("/);
  parseBad('up + bool on(job) up', /only valid on comparison operators/);
  parseBad('up and bool up', /only valid on comparison operators/);
  parseBad('up == bool on(job) up extra', /unexpected token "extra"/);
  parseBad('up + on(job) ignoring(x) up', /not supported|unexpected token/);
  parseBad('up + ignoring(x) group_left(y) group_right up', /unexpected token "up"/);
  parseBad('time_series @ Inf', /timestamp out of bounds for @ modifier/);
  parseBad('time_series @ NaN', /timestamp out of bounds for @ modifier/);
  parseBad('time_series @ -Inf', /timestamp out of bounds for @ modifier/);
  parseBad('time_series @ 1e20', /timestamp out of bounds for @ modifier/);
  parseBad('time_series @ -1e20', /timestamp out of bounds for @ modifier/);
  parseBad('time_series @ 1 @ 2', /@ modifier may not be set multiple times/);
  parseBad('time_series @ start', /@ modifier requires/);
  parseBad('time_series @ start(1)', /expected "\)"/);
  parseBad('time_series @ infinity', /@ modifier requires/);
  parseBad('time_series @ +1', /@ modifier requires/);
  parseBad('time_series @ 1700000010[10s]', /no @ modifiers allowed before range/);
  parseBad('time_series offset 1m offset 2m', /offset modifier may not be set multiple times/);
  parseBad('time_series @ 1700000010 offset -1m', /negative offsets are not supported/);
});

test('evaluation rejects scalar operands and matrix operands with new operators', () => {
  expectBad('1 and 2', /set operator "and" requires instant vector operands/);
  expectBad('up and 1', /set operator "and" requires instant vector operands/);
  expectBad('1 or up', /set operator "or" requires instant vector operands/);
  expectBad('1 unless up', /set operator "unless" requires instant vector operands/);
  expectBad('time_series[10s] and up', /set operator "and" requires instant vector operands/);
  expectBad('up or time_series[10s]', /set operator "or" requires instant vector operands/);
  expectBad('time_series[10s] + on(job) up', /expects scalar or instant vector operands/);
  expectBad('up + on(job) time_series[10s]', /expects scalar or instant vector operands/);
  const parsedSet = parsePromql('up and on(job) probe_success');
  assert.equal(parsedSet.kind, 'set');
  if (parsedSet.kind === 'set') {
    assert.deepEqual(parsedSet.matching, { mode: 'on', labels: ['job'] });
  }
  const parsedDefault = parsePromql('up or probe_success');
  assert.equal(parsedDefault.kind, 'set');
  if (parsedDefault.kind === 'set') assert.equal(parsedDefault.matching, null);
});
