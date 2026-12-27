import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NovaError,
  PROMQL_FUNCTIONS,
  PROMQL_MAX_RANGE_POINTS,
  PROMQL_MAX_REGEX_LENGTH,
  compareText,
  evaluatePromql,
  formatPromqlValue,
  labelsKey,
  matcherAccepts,
  matcherMatchesEmpty,
  parsePromql,
  parsePromqlDuration,
  promqlTimestampSeconds,
  rowsToPromqlSeries,
  selectorMatches,
  sortLabels,
} from '../src/index.ts';
import type { PromqlExpr, PromqlValue } from '../src/index.ts';

type Row = Readonly<Record<string, unknown>>;

const BASE_MS = 1_700_000_000_000;
const SECOND_MS = 1_000;

function ns(offsetSeconds: number): string {
  return String((BASE_MS + offsetSeconds * SECOND_MS) * 1_000_000);
}

function row(
  name: string,
  value: number,
  offsetSeconds: number,
  attributes: Record<string, unknown> = {},
): Row {
  return { name, value, timestamp: ns(offsetSeconds), attributes };
}

const ROWS: readonly Row[] = [
  row('http_requests_total', 10, 0, { job: 'api', method: 'GET' }),
  row('http_requests_total', 20, 10, { job: 'api', method: 'GET' }),
  row('http_requests_total', 30, 20, { job: 'api', method: 'GET' }),
  row('http_requests_total', 1, 20, { job: 'api', method: 'POST' }),
  row('up', 1, 20, { job: 'api' }),
  row('up', 0, 20, { job: 'db' }),
  row('requests_total', 30, 20, { job: 'api' }),
  row('capacity', 5, 20, { job: 'api' }),
  row('temperature', 20, 0, { job: 'sensor' }),
  row('temperature', 10, 10, { job: 'sensor' }),
  row('temperature', 15, 20, { job: 'sensor' }),
  row('reset_total', 10, 0, { job: 'api' }),
  row('reset_total', 5, 10, { job: 'api' }),
  row('reset_total', 8, 20, { job: 'api' }),
  row('solo', 42, 20, { job: 'api' }),
];

function parse(query: string): PromqlExpr {
  return parsePromql(query);
}

function evaluate(query: string, atSeconds = 20, rows: readonly Row[] = ROWS): PromqlValue {
  const series = rowsToPromqlSeries(rows);
  return evaluatePromql(parse(query), series, BASE_MS + atSeconds * SECOND_MS);
}

function scalarOf(value: PromqlValue): number {
  assert.equal(value.kind, 'scalar');
  return (value as { readonly value: number }).value;
}

function vectorOf(value: PromqlValue): ReadonlyArray<{ labels: Record<string, string>; value: number }> {
  assert.equal(value.kind, 'vector');
  return (value as { readonly samples: ReadonlyArray<{ labels: Record<string, string>; value: number }> }).samples;
}

function expectBad(query: string, pattern: RegExp): void {
  assert.throws(
    () => parse(query),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_MONITOR_BAD_PROMQL');
      assert.match(error.message, pattern);
      return true;
    },
  );
}

test('durations parse Prometheus unit compositions and reject malformed text', () => {
  assert.equal(parsePromqlDuration('500ms'), 500);
  assert.equal(parsePromqlDuration('5m'), 300_000);
  assert.equal(parsePromqlDuration('1h30m'), 5_400_000);
  assert.equal(parsePromqlDuration('1d'), 86_400_000);
  assert.equal(parsePromqlDuration('1w'), 604_800_000);
  assert.equal(parsePromqlDuration('1y'), 31_536_000_000);
  for (const [raw, pattern] of [
    ['', /must not be empty/],
    ['5x', /malformed/],
    ['5mfoo', /malformed/],
    ['999999999999999999999y', /too large/],
  ] as const) {
    assert.throws(
      () => parsePromqlDuration(raw),
      (error: unknown) => error instanceof NovaError && pattern.test(error.message),
      raw,
    );
  }
});

test('label matcher helpers implement empty-match and anchored semantics', () => {
  const equals = parse('m{a="x"}');
  assert.equal(equals.kind, 'selector');
  if (equals.kind !== 'selector') return;
  const matcher = equals.matchers[1]!;
  assert.equal(matcher.op, '=');
  assert.equal(matcherMatchesEmpty(matcher), false);
  assert.equal(matcherAccepts(matcher, 'x'), true);
  assert.equal(matcherAccepts(matcher, 'y'), false);
  assert.equal(matcherAccepts(matcher, ''), false);
  assert.equal(selectorMatches(equals, { __name__: 'm', a: 'x' }), true);
  assert.equal(selectorMatches(equals, { __name__: 'other', a: 'x' }), false);
  assert.equal(selectorMatches(equals, { __name__: 'm' }), false);

  const regex = parse('m{a=~"foo.*"}');
  if (regex.kind !== 'selector') throw new Error('expected selector');
  const regexMatcher = regex.matchers[1]!;
  assert.equal(regexMatcher.op, '=~');
  assert.equal(matcherMatchesEmpty(regexMatcher), false);
  assert.equal(matcherAccepts(regexMatcher, 'foobar'), true);
  assert.equal(matcherAccepts(regexMatcher, 'xfoobar'), false);
  assert.equal(matcherAccepts(regexMatcher, ''), false);

  const notRegex = parse('m{a!~"foo.*"}');
  if (notRegex.kind !== 'selector') throw new Error('expected selector');
  const notRegexMatcher = notRegex.matchers[1]!;
  assert.equal(matcherMatchesEmpty(notRegexMatcher), true);
  assert.equal(matcherAccepts(notRegexMatcher, 'bar'), true);
  assert.equal(matcherAccepts(notRegexMatcher, 'foobar'), false);

  const notEquals = parse('m{a!="x"}');
  if (notEquals.kind !== 'selector') throw new Error('expected selector');
  assert.equal(matcherAccepts(notEquals.matchers[1]!, 'y'), true);
  assert.equal(matcherAccepts(notEquals.matchers[1]!, 'x'), false);
});

test('parser accepts the documented grammar with precedence and comments', () => {
  assert.equal(scalarOf(evaluate('1 + 2 * 3')), 7);
  assert.equal(scalarOf(evaluate('(1 + 2) * 3')), 9);
  assert.equal(scalarOf(evaluate('10 % 3')), 1);
  assert.equal(scalarOf(evaluate('2 ^ 3 ^ 2')), 512);
  assert.equal(scalarOf(evaluate('-2 ^ 2')), -4);
  assert.equal(scalarOf(evaluate('2 ^ -1')), 0.5);
  assert.equal(scalarOf(evaluate('+5')), 5);
  assert.equal(scalarOf(evaluate('10 - 2 - 3')), 5);
  assert.equal(scalarOf(evaluate('# comment\n1 + 1')), 2);
  assert.equal(scalarOf(evaluate('.5 + 5. + 1.5e2')), 155.5);
  const parsed = parse('  m{a="b"} [5m] offset 1m');
  assert.equal(parsed.kind, 'selector');
  if (parsed.kind === 'selector') {
    assert.equal(parsed.rangeMs, 300_000);
    assert.equal(parsed.offsetMs, 60_000);
  }
  const rawString = parse('m{a=`raw`}');
  if (rawString.kind !== 'selector') throw new Error('expected selector');
  assert.equal((rawString.matchers[1] as { value: string }).value, 'raw');
  const escaped = parse('m{a="x\\ny\\tz\\r\\\\\\"q", b=\'it\\\'s\'}');
  if (escaped.kind !== 'selector') throw new Error('expected selector');
  assert.equal((escaped.matchers[1] as { value: string }).value, 'x\ny\tz\r\\"q');
  assert.equal((escaped.matchers[2] as { value: string }).value, "it's");
  const colonName = parse('a:b:c');
  assert.equal(colonName.kind, 'selector');
  const emptyBlock = parse('up{}');
  assert.equal(emptyBlock.kind, 'selector');
  if (emptyBlock.kind === 'selector') assert.equal(emptyBlock.matchers.length, 1);
});

test('parser rejects malformed input with named PromQL errors', () => {
  expectBad('', /must not be empty/);
  expectBad('   ', /unexpected token end of input/);
  expectBad('a'.repeat(8193), /exceeds 8192/);
  expectBad('1e999', /out of range/);
  expectBad('1e', /malformed number/);
  expectBad('1e+', /malformed number/);
  expectBad('$', /unexpected character "\$"/);
  expectBad('"unterminated', /unterminated string/);
  expectBad('"x"', /string literals are not supported/);
  expectBad('"multi\nline"', /unterminated string/);
  expectBad('{a="\\x"}', /unsupported escape/);
  expectBad(')', /unexpected token "\)"/);
  expectBad('1 2', /unexpected token "2"/);
  expectBad('rate(up', /expected "\)"/);
  expectBad('(1 + 2', /expected "\)"/);
  expectBad('m{a="b"', /expected "," or "}" after label matcher/);
  expectBad('m{a}', /requires a matcher operator/);
  expectBad('m{1}', /invalid label name/);
  expectBad('m{a="b",}', /trailing comma/);
  expectBad('m{a=b}', /requires a quoted string/);
  expectBad('m{a="b" c="d"}', /expected "," or "}" after label matcher/);
  expectBad('m{a=~"("}', /is invalid/);
  expectBad(`m{a=~"${'x'.repeat(PROMQL_MAX_REGEX_LENGTH + 1)}"}`, /exceeds 256/);
  expectBad('{}', /at least one non-empty matcher/);
  expectBad('{a=""}', /at least one non-empty matcher/);
  expectBad('{a=~".*"}', /at least one non-empty matcher/);
  expectBad('{a!="x"}', /at least one non-empty matcher/);
  expectBad('m[0s]', /range duration must be greater than zero/);
  expectBad('m[bad]', /range selector requires a duration/);
  expectBad('m offset -1m', /negative offsets are not supported/);
  expectBad('m offset x', /offset requires a duration/);
  expectBad('m[5m:1m', /expected "\]"/);
  expectBad('1 + bool 2', /only valid on comparison operators/);
  expectBad('m{a=`raw}', /unterminated string/);
  expectBad('.', /unexpected character "\."/);
  expectBad('1 + ignoring 2', /expected "\("/);
  expectBad('up and group_left up', /grouping is not allowed for "and" operator/);
  expectBad('up + group_left up', /requires "on" or "ignoring"/);
  expectBad('foo(up)', /function "foo" is not supported/);
  expectBad('rate()', /expected 1 argument\(s\) in call to "rate", got 0/);
  expectBad('rate(up, 1)', /expected 1 argument\(s\) in call to "rate", got 2/);
  expectBad('sum()', /no arguments for aggregate expression provided/);
  expectBad('sum(1, 2)', /wrong number of arguments for aggregate expression provided, expected 1, got 2/);
  expectBad('sum by (a, a) (up)', /duplicate grouping label/);
  expectBad('sum by (1) (up)', /invalid grouping label/);
  expectBad('sum by (a) (up) by (b)', /more than one grouping clause/);
});

test('rowsToPromqlSeries converts attributes and skips malformed rows', () => {
  const rows: readonly Row[] = [
    row('m', 1, 0, { num: 7, flag: true, off: false, nan: Number.NaN, inf: Infinity, nil: null, nested: { a: 1 }, '__name__': 'bad', '': 'empty' }),
    row('m', 2, 1, { num: 7, flag: true, off: false, nan: Number.NaN, inf: Infinity, nil: null, nested: { a: 1 }, '__name__': 'bad', '': 'empty' }),
    { name: '', value: 1, timestamp: ns(0) },
    { name: 'm', value: 'x', timestamp: ns(0) },
    { name: 'm', value: Number.NaN, timestamp: ns(0) },
    { name: 'm', value: 1, timestamp: 123 },
    { name: 'm', value: 1, timestamp: '-1' },
    { name: 'm', value: 1, timestamp: '99999999999999999999' },
    { name: 'n', value: 1, timestamp: ns(0), attributes: null },
    { name: 'p', value: 1, timestamp: ns(0), attributes: [1, 2] },
    { name: 'q', value: 1, timestamp: ns(0), attributes: 'text' },
  ];
  const series = rowsToPromqlSeries(rows);
  assert.equal(series.length, 4);
  const first = series.find((entry) => entry.labels['__name__'] === 'm')!;
  assert.deepEqual(first.labels, {
    __name__: 'm',
    flag: 'true',
    num: '7',
    off: 'false',
  });
  assert.equal(first.samples.length, 2);
  assert.deepEqual(first.samples.map((sample) => sample.value), [1, 2]);
  for (const name of ['n', 'p', 'q']) {
    const entry = series.find((candidate) => candidate.labels['__name__'] === name)!;
    assert.deepEqual(entry.labels, { __name__: name });
  }
  assert.equal(labelsKey(sortLabels({ b: '2', a: '1' })), labelsKey(sortLabels({ a: '1', b: '2' })));
  assert.notEqual(labelsKey({ a: '1' }), labelsKey({ a: '2' }));
  assert.equal(promqlTimestampSeconds(BASE_MS + 123), 1_700_000_000.123);
});

test('instant selectors pick the latest sample inside the five-minute lookback', () => {
  const latest = vectorOf(evaluate('http_requests_total{job="api",method="GET"}', 20));
  assert.equal(latest.length, 1);
  assert.deepEqual(latest[0]!.labels, {
    __name__: 'http_requests_total',
    job: 'api',
    method: 'GET',
  });
  assert.equal(latest[0]!.value, 30);
  assert.equal(vectorOf(evaluate('http_requests_total{method="GET"}', 320)).length, 0);
  assert.equal(vectorOf(evaluate('http_requests_total{method="GET"}', 319.999)).length, 1);
  const offset = vectorOf(evaluate('http_requests_total{method="GET"} offset 10s', 20));
  assert.equal(offset[0]!.value, 20);
  const regex = vectorOf(evaluate('http_requests_total{method=~"G.*"}', 20));
  assert.equal(regex.length, 1);
  const anyName = vectorOf(evaluate('{__name__=~"up|solo",job="api"}', 20));
  assert.deepEqual(
    anyName.map((entry) => entry.value),
    [42, 1],
  );
  const absent = vectorOf(evaluate('solo{missing=""}', 20));
  assert.equal(absent.length, 1);
  assert.equal(vectorOf(evaluate('{__name__="solo",job!=""}', 20)).length, 1);
  assert.equal(vectorOf(evaluate('{__name__="solo",job!~".*"}', 20)).length, 0);
});

test('range selectors are left-open, right-closed and honour offsets', () => {
  const twenty = evaluate('http_requests_total{method="GET"}[20s]', 20);
  assert.equal(twenty.kind, 'matrix');
  if (twenty.kind !== 'matrix') return;
  assert.equal(twenty.windowMs, 20_000);
  assert.equal(twenty.endMs, BASE_MS + 20_000);
  assert.equal(twenty.series.length, 1);
  assert.deepEqual(twenty.series[0]!.samples.map((sample) => sample.value), [20, 30]);
  const wider = evaluate('http_requests_total{method="GET"}[21s]', 20);
  if (wider.kind !== 'matrix') throw new Error('expected matrix');
  assert.deepEqual(wider.series[0]!.samples.map((sample) => sample.value), [10, 20, 30]);
  const offset = evaluate('http_requests_total{method="GET"}[20s] offset 10s', 20);
  if (offset.kind !== 'matrix') throw new Error('expected matrix');
  assert.equal(offset.endMs, BASE_MS + 10_000);
  assert.deepEqual(offset.series[0]!.samples.map((sample) => sample.value), [10, 20]);
});

test('rate and increase extrapolate counters with resets and zero points', () => {
  const getRate = vectorOf(evaluate('rate(http_requests_total{method="GET"}[20s])', 20));
  assert.equal(getRate.length, 1);
  assert.equal(getRate[0]!.value, 1);
  assert.deepEqual(getRate[0]!.labels, { job: 'api', method: 'GET' });
  assert.equal(vectorOf(evaluate('increase(http_requests_total{method="GET"}[20s])', 20))[0]!.value, 20);

  const reset = vectorOf(evaluate('increase(reset_total[21s])', 20));
  assert.ok(Math.abs(reset[0]!.value - 8.4) < 1e-9);
  assert.ok(Math.abs(vectorOf(evaluate('rate(reset_total[21s])', 20))[0]!.value - 0.4) < 1e-9);
  assert.ok(Math.abs(vectorOf(evaluate('delta(reset_total[21s])', 20))[0]!.value + 2.1) < 1e-9);

  const single = vectorOf(evaluate('rate(solo[20s])', 20));
  assert.equal(single.length, 0);
  const stale = vectorOf(evaluate('rate(http_requests_total{method="GET"}[20s])', 100));
  assert.equal(stale.length, 0);

  const duplicateRows: readonly Row[] = [
    row('dup', 1, 20),
    row('dup', 2, 20),
  ];
  assert.equal(vectorOf(evaluate('rate(dup[20s])', 20, duplicateRows)).length, 0);
});

test('rate extrapolation clamps distant boundaries and counter zero points', () => {
  const zeroRows: readonly Row[] = [
    row('zero', 0, 5),
    row('zero', 10, 15),
  ];
  assert.equal(vectorOf(evaluate('increase(zero[20s])', 20, zeroRows))[0]!.value, 15);

  const lateStartRows: readonly Row[] = [
    row('late', 10, 18),
    row('late', 11, 20),
  ];
  assert.equal(vectorOf(evaluate('increase(late[20s])', 20, lateStartRows))[0]!.value, 1.5);
  assert.equal(vectorOf(evaluate('rate(late[20s])', 20, lateStartRows))[0]!.value, 0.075);

  const lateEndRows: readonly Row[] = [
    row('early', 10, 1),
    row('early', 20, 3),
  ];
  assert.equal(vectorOf(evaluate('increase(early[21s])', 20, lateEndRows))[0]!.value, 25);

  const boundedRows: readonly Row[] = [
    row('bounded', 10, 0),
    row('bounded', 20, 5),
  ];
  assert.equal(vectorOf(evaluate('increase(bounded[21s])', 20, boundedRows))[0]!.value, 17);
});

test('over-time functions reduce ranges and drop the metric name', () => {
  const expected: readonly [string, number][] = [
    ['sum_over_time', 60],
    ['avg_over_time', 20],
    ['min_over_time', 10],
    ['max_over_time', 30],
    ['count_over_time', 3],
    ['last_over_time', 30],
  ];
  for (const [func, value] of expected) {
    const result = vectorOf(evaluate(`${func}(http_requests_total{method="GET"}[21s])`, 20));
    assert.equal(result.length, 1, func);
    assert.equal(result[0]!.value, value, func);
    assert.deepEqual(result[0]!.labels, { job: 'api', method: 'GET' });
  }
  const falling = vectorOf(evaluate('min_over_time(temperature[21s])', 20));
  assert.equal(falling[0]!.value, 10);
  const capped = vectorOf(evaluate('max_over_time(temperature[21s])', 20));
  assert.equal(capped[0]!.value, 20);
  const rising = vectorOf(evaluate('max_over_time(http_requests_total{method="GET"}[21s])', 20));
  assert.equal(rising[0]!.value, 30);
});

test('aggregations group, reduce and drop the metric name', () => {
  assert.equal(vectorOf(evaluate('sum(http_requests_total)'))[0]!.value, 31);
  assert.equal(vectorOf(evaluate('avg(http_requests_total)'))[0]!.value, 15.5);
  assert.equal(vectorOf(evaluate('min(http_requests_total)'))[0]!.value, 1);
  assert.equal(vectorOf(evaluate('max(http_requests_total)'))[0]!.value, 30);
  assert.equal(vectorOf(evaluate('count(http_requests_total)'))[0]!.value, 2);
  assert.deepEqual(vectorOf(evaluate('sum(http_requests_total)'))[0]!.labels, {});

  const byJob = vectorOf(evaluate('sum by (job) (up)'));
  assert.deepEqual(byJob, [
    { labels: { job: 'api' }, value: 1 },
    { labels: { job: 'db' }, value: 0 },
  ]);

  const suffix = vectorOf(evaluate('avg(up) without (job)'));
  assert.deepEqual(suffix, [{ labels: {}, value: 0.5 }]);

  const withoutMethod = vectorOf(evaluate('sum(http_requests_total) without (method)'));
  assert.deepEqual(withoutMethod, [{ labels: { job: 'api' }, value: 31 }]);

  const missing = vectorOf(evaluate('sum by (region) (up)'));
  assert.deepEqual(missing, [{ labels: {}, value: 1 }]);

  const keepName = vectorOf(evaluate('sum by (__name__) (up)'));
  assert.deepEqual(keepName, [{ labels: { __name__: 'up' }, value: 1 }]);

  const emptyGrouping = vectorOf(evaluate('sum by () (up)'));
  assert.deepEqual(emptyGrouping, [{ labels: {}, value: 1 }]);
  const prefixWithout = vectorOf(evaluate('sum without (job) (up)'));
  assert.deepEqual(prefixWithout, [{ labels: {}, value: 1 }]);

  const prefixed = vectorOf(evaluate('sum by (job) (rate(http_requests_total[20s]))'));
  assert.deepEqual(prefixed, [{ labels: { job: 'api' }, value: 1 }]);
});

test('binary operators handle scalars, vectors and label matching', () => {
  assert.equal(scalarOf(evaluate('2 + 3')), 5);
  assert.equal(scalarOf(evaluate('2 - 3')), -1);
  assert.equal(scalarOf(evaluate('2 * 3')), 6);
  assert.equal(scalarOf(evaluate('3 / 2')), 1.5);
  assert.equal(scalarOf(evaluate('2 ^ 3')), 8);
  assert.equal(scalarOf(evaluate('1 < bool 2')), 1);
  assert.equal(scalarOf(evaluate('2 < bool 1')), 0);
  assert.equal(scalarOf(evaluate('1 == bool 1')), 1);
  assert.equal(scalarOf(evaluate('1 != bool 1')), 0);
  assert.equal(scalarOf(evaluate('2 >= bool 2')), 1);
  assert.equal(scalarOf(evaluate('1 <= bool 0')), 0);
  assert.equal(scalarOf(evaluate('2 > bool 1')), 1);
  assert.throws(
    () => evaluate('1 < 2'),
    (error: unknown) => error instanceof NovaError && /must use the bool modifier/.test(error.message),
  );

  const scaled = vectorOf(evaluate('http_requests_total{method="GET"} * 2'));
  assert.equal(scaled[0]!.value, 60);
  assert.deepEqual(scaled[0]!.labels, { job: 'api', method: 'GET' });
  assert.equal(vectorOf(evaluate('2 * http_requests_total{method="GET"}'))[0]!.value, 60);
  assert.equal(vectorOf(evaluate('10 - http_requests_total{method="GET"}'))[0]!.value, -20);
  assert.equal(vectorOf(evaluate('http_requests_total{method="GET"} / 4'))[0]!.value, 7.5);
  assert.equal(vectorOf(evaluate('http_requests_total{method="GET"} % 7'))[0]!.value, 2);
  assert.equal(vectorOf(evaluate('http_requests_total{method="GET"} ^ 2'))[0]!.value, 900);

  const filtered = vectorOf(evaluate('http_requests_total{method="GET"} > 20'));
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]!.value, 30);
  assert.equal(filtered[0]!.labels['__name__'], 'http_requests_total');
  assert.equal(vectorOf(evaluate('http_requests_total{method="GET"} < 20')).length, 0);
  const scalarLeft = vectorOf(evaluate('20 < http_requests_total{method="GET"}'));
  assert.equal(scalarLeft.length, 1);
  assert.equal(scalarLeft[0]!.value, 30);
  const boolCompare = vectorOf(evaluate('http_requests_total{method="GET"} > bool 20'));
  assert.equal(boolCompare[0]!.value, 1);
  assert.equal(boolCompare[0]!.labels['__name__'], undefined);
  assert.equal(vectorOf(evaluate('http_requests_total{method="GET"} < bool 20'))[0]!.value, 0);

  const sum = vectorOf(evaluate('requests_total + capacity'));
  assert.deepEqual(sum, [{ labels: { job: 'api' }, value: 35 }]);
  assert.deepEqual(vectorOf(evaluate('requests_total - capacity')), [{ labels: { job: 'api' }, value: 25 }]);
  assert.deepEqual(vectorOf(evaluate('requests_total * capacity')), [{ labels: { job: 'api' }, value: 150 }]);
  assert.deepEqual(vectorOf(evaluate('requests_total / capacity')), [{ labels: { job: 'api' }, value: 6 }]);
  assert.deepEqual(vectorOf(evaluate('requests_total % capacity')), [{ labels: { job: 'api' }, value: 0 }]);
  assert.deepEqual(vectorOf(evaluate('capacity ^ 2 + capacity')), [{ labels: { job: 'api' }, value: 30 }]);

  const lhsOnly = vectorOf(evaluate('requests_total > capacity'));
  assert.equal(lhsOnly.length, 1);
  assert.equal(lhsOnly[0]!.value, 30);
  assert.equal(lhsOnly[0]!.labels['__name__'], 'requests_total');
  assert.equal(vectorOf(evaluate('capacity > requests_total')).length, 0);
  const boolVectors = vectorOf(evaluate('requests_total >= bool capacity'));
  assert.deepEqual(boolVectors, [{ labels: { job: 'api' }, value: 1 }]);
  const boolFalse = vectorOf(evaluate('capacity >= bool requests_total'));
  assert.deepEqual(boolFalse, [{ labels: { job: 'api' }, value: 0 }]);
  const colliding = vectorOf(evaluate('{__name__=~"requests_total|capacity"} * 1'));
  assert.equal(colliding.length, 2);
  assert.deepEqual(colliding.map((entry) => entry.value), [5, 30]);
  const unmatched = vectorOf(evaluate('up + requests_total'));
  assert.deepEqual(unmatched, [{ labels: { job: 'api' }, value: 31 }]);

  const negative = vectorOf(evaluate('-http_requests_total{method="GET"}'));
  assert.equal(negative[0]!.value, -30);
  assert.deepEqual(negative[0]!.labels, { job: 'api', method: 'GET' });
  const positive = vectorOf(evaluate('+http_requests_total{method="GET"}'));
  assert.equal(positive[0]!.value, 30);
  assert.equal(positive[0]!.labels['__name__'], 'http_requests_total');
  assert.equal(scalarOf(evaluate('-5')), -5);

  const infinite = vectorOf(
    evaluate(
      'http_requests_total{method="GET"} / (http_requests_total{method="GET"} - 30)',
    ),
  );
  assert.equal(infinite[0]!.value, Infinity);
  assert.equal(scalarOf(evaluate('(1 - 1) / (1 - 1)')), Number.NaN);
  assert.equal(formatPromqlValue(Infinity), '+Inf');
  assert.equal(formatPromqlValue(-Infinity), '-Inf');
  assert.equal(formatPromqlValue(Number.NaN), 'NaN');
  assert.equal(formatPromqlValue(1.5), '1.5');
  assert.equal(formatPromqlValue(-0), '-0');
});

test('type errors identify invalid operator and function signatures', () => {
  const cases: readonly [string, RegExp][] = [
    ['rate(http_requests_total)', /expected type range vector in call to function "rate", got instant vector/],
    ['sum(1)', /expected type instant vector in aggregation expression, got scalar/],
    ['sum(http_requests_total[5m])', /expected type instant vector in aggregation expression, got range vector/],
    ['-http_requests_total[5m]', /unary operator "-" expects/],
    ['+http_requests_total[5m]', /unary operator "\+" expects/],
    ['http_requests_total[5m] + 1', /binary operator "\+" expects/],
    ['1 + http_requests_total[5m]', /binary operator "\+" expects/],
  ];
  for (const [query, pattern] of cases) {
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
});

test('lexicographic comparison orders keys deterministically', () => {
  assert.equal(compareText('a', 'b'), -1);
  assert.equal(compareText('b', 'a'), 1);
  assert.equal(compareText('a', 'a'), 0);
});

test('constant catalogues expose the closed function set and range limit', () => {
  assert.deepEqual([...PROMQL_FUNCTIONS].sort(), [
    'abs',
    'absent',
    'absent_over_time',
    'acos',
    'acosh',
    'asin',
    'asinh',
    'atan',
    'atanh',
    'avg_over_time',
    'ceil',
    'changes',
    'clamp',
    'clamp_max',
    'clamp_min',
    'cos',
    'cosh',
    'count_over_time',
    'day_of_month',
    'day_of_week',
    'day_of_year',
    'days_in_month',
    'deg',
    'delta',
    'deriv',
    'exp',
    'floor',
    'histogram_quantile',
    'hour',
    'idelta',
    'increase',
    'irate',
    'last_over_time',
    'ln',
    'log10',
    'log2',
    'max_over_time',
    'min_over_time',
    'minute',
    'month',
    'pi',
    'predict_linear',
    'present_over_time',
    'quantile_over_time',
    'rad',
    'rate',
    'resets',
    'round',
    'scalar',
    'sgn',
    'sin',
    'sinh',
    'sort',
    'sort_desc',
    'sqrt',
    'stddev_over_time',
    'stdvar_over_time',
    'sum_over_time',
    'tan',
    'tanh',
    'time',
    'timestamp',
    'vector',
    'year',
  ]);
  assert.equal(PROMQL_FUNCTIONS.length, 64);
  assert.equal(PROMQL_MAX_RANGE_POINTS, 11_000);
});

test('row decoding skips stale markers and non-finite numeric values', () => {
  const series = rowsToPromqlSeries([
    { name: 'm', value: 'StaleNaN', timestamp: '1700000010000000000' },
    { name: 'm', value: Number.NaN, timestamp: '1700000010000000000' },
    { name: 'm', value: Number.POSITIVE_INFINITY, timestamp: '1700000010000000000' },
    { name: 'm', value: null, timestamp: '1700000010000000000' },
    { name: 'm', value: 3, timestamp: '1700000010000000000' },
  ]);
  assert.equal(series.length, 1);
  assert.deepEqual(series[0]!.samples, [{ timestampMs: 1_700_000_010_000, value: 3 }]);
});
