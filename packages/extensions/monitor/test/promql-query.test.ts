import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError, runPromqlEndpoint } from '../src/index.ts';
import type { PromqlEndpoint } from '../src/index.ts';

type Row = Readonly<Record<string, unknown>>;

const NOW_MS = 1_700_000_020_000;

const ROWS: readonly Row[] = [
  { name: 'up', value: 1, timestamp: '1700000000000000000', attributes: { job: 'api' } },
  { name: 'up', value: 0, timestamp: '1700000000000000000', attributes: { job: 'db' } },
  {
    name: 'http_requests_total',
    value: 10,
    timestamp: '1700000000000000000',
    attributes: { job: 'api', method: 'GET' },
  },
  {
    name: 'http_requests_total',
    value: 30,
    timestamp: '1700000020000000000',
    attributes: { job: 'api', method: 'GET' },
  },
];

interface ApiBody {
  readonly status: string;
  readonly errorType?: string;
  readonly error?: string;
  readonly data?: unknown;
}

interface Reply {
  readonly status: number;
  readonly contentType: string;
  readonly body: ApiBody;
}

function request(
  endpoint: PromqlEndpoint,
  params: ReadonlyArray<readonly [string, string]> = [],
  body?: unknown,
  rows: readonly Row[] = ROWS,
): Reply {
  const url = new URL('http://localhost/api/v1/query');
  for (const [name, value] of params) url.searchParams.append(name, value);
  const reply = runPromqlEndpoint(endpoint, url, body, () => rows, NOW_MS);
  return {
    status: reply.status,
    contentType: reply.contentType,
    body: JSON.parse(reply.body) as ApiBody,
  };
}

function expectBad(reply: Reply, pattern: RegExp): void {
  assert.equal(reply.status, 400);
  assert.equal(reply.contentType, 'application/json; charset=utf-8');
  assert.equal(reply.body.status, 'error');
  assert.equal(reply.body.errorType, 'bad_data');
  assert.match(reply.body.error ?? '', pattern);
}

const QUERY: PromqlEndpoint = { kind: 'query' };
const RANGE: PromqlEndpoint = { kind: 'query_range' };
const LABELS: PromqlEndpoint = { kind: 'labels' };
const SERIES: PromqlEndpoint = { kind: 'series' };

function queryResult(reply: Reply): { resultType: string; result: unknown } {
  assert.equal(reply.status, 200);
  const data = reply.body.data as { resultType: string; result: unknown };
  return data;
}

test('instant query formats vectors, scalars and matrices', () => {
  const vector = queryResult(request(QUERY, [['query', 'up']]));
  assert.equal(vector.resultType, 'vector');
  assert.deepEqual(vector.result, [
    { metric: { __name__: 'up', job: 'api' }, value: [1_700_000_020, '1'] },
    { metric: { __name__: 'up', job: 'db' }, value: [1_700_000_020, '0'] },
  ]);

  const scalar = queryResult(request(QUERY, [['query', '1 + 1']]));
  assert.equal(scalar.resultType, 'scalar');
  assert.deepEqual(scalar.result, [1_700_000_020, '2']);

  const matrix = queryResult(request(QUERY, [['query', 'http_requests_total[1m]']]));
  assert.equal(matrix.resultType, 'matrix');
  assert.deepEqual(matrix.result, [
    {
      metric: { __name__: 'http_requests_total', job: 'api', method: 'GET' },
      values: [
        [1_700_000_000, '10'],
        [1_700_000_020, '30'],
      ],
    },
  ]);

  const numericTime = queryResult(request(QUERY, [['query', 'up'], ['time', '1700000000']]));
  assert.deepEqual(numericTime.result, [
    { metric: { __name__: 'up', job: 'api' }, value: [1_700_000_000, '1'] },
    { metric: { __name__: 'up', job: 'db' }, value: [1_700_000_000, '0'] },
  ]);

  const rfcTime = queryResult(
    request(QUERY, [['query', 'up'], ['time', '2023-11-14T22:13:20Z']]),
  );
  assert.deepEqual(rfcTime.result, numericTime.result);

  const timeout = queryResult(request(QUERY, [['query', 'up'], ['timeout', '5s']]));
  assert.equal((timeout.result as unknown[]).length, 2);

  const infinity = queryResult(request(QUERY, [['query', '1 / 0']]));
  assert.deepEqual(infinity.result, [1_700_000_020, '+Inf']);
  const nan = queryResult(request(QUERY, [['query', '0 / 0']]));
  assert.deepEqual(nan.result, [1_700_000_020, 'NaN']);
});

test('instant query rejects bad parameters with Prometheus error bodies', () => {
  expectBad(request(QUERY), /query parameter "query" is required/);
  expectBad(request(QUERY, [['query', 'up'], ['bogus', '1']]), /query parameter "bogus" is not supported/);
  expectBad(request(QUERY, [['query', '1 +']]), /expected/);
  expectBad(request(QUERY, [['query', 'rate(up)']]), /expected type range vector in call to function "rate", got instant vector/);
  expectBad(request(QUERY, [['query', 'up'], ['time', 'abc']]), /time must be an RFC3339 timestamp/);
  expectBad(
    request(QUERY, [['query', 'up'], ['time', '2024-13-40T00:00:00Z']]),
    /time must be an RFC3339 timestamp/,
  );
  expectBad(request(QUERY, [['query', 'up'], ['time', '1e306']]), /time is not a valid timestamp/);
  expectBad(request(QUERY, [['query', 'up'], ['timeout', '0s']]), /timeout must be greater than zero/);
  expectBad(request(QUERY, [['query', 'up'], ['timeout', 'bad']]), /duration "bad" is malformed/);
});

test('POST form bodies merge with URL parameters and reject non-string fields', () => {
  const posted = queryResult(request(QUERY, [], { query: 'up', time: '1700000000' }));
  assert.equal((posted.result as unknown[]).length, 2);
  const merged = queryResult(
    request(QUERY, [['time', '1700000000']], { query: 'up' }),
  );
  assert.equal((merged.result as unknown[]).length, 2);
  expectBad(request(QUERY, [], { query: 1 }), /POST field "query" must be a string/);
  expectBad(request(QUERY, [], 'query=up'), /POST body must be form fields/);
  expectBad(request(QUERY, [], ['query=up']), /POST body must be form fields/);
  expectBad(request(QUERY, [], new Uint8Array([1, 2])), /POST body must be form fields/);
});

test('range queries produce matrices across scalar and vector expressions', () => {
  const range = queryResult(
    request(RANGE, [
      ['query', 'http_requests_total'],
      ['start', '1700000000'],
      ['end', '1700000020'],
      ['step', '10'],
    ]),
  );
  assert.equal(range.resultType, 'matrix');
  assert.deepEqual(range.result, [
    {
      metric: { __name__: 'http_requests_total', job: 'api', method: 'GET' },
      values: [
        [1_700_000_000, '10'],
        [1_700_000_010, '10'],
        [1_700_000_020, '30'],
      ],
    },
  ]);

  const scalar = queryResult(
    request(RANGE, [
      ['query', '1'],
      ['start', '1700000000'],
      ['end', '1700000020'],
      ['step', '10'],
    ]),
  );
  assert.deepEqual(scalar.result, [
    { metric: {}, values: [[1_700_000_000, '1'], [1_700_000_010, '1'], [1_700_000_020, '1']] },
  ]);

  const single = queryResult(
    request(RANGE, [
      ['query', 'up'],
      ['start', '2023-11-14T22:13:20Z'],
      ['end', '2023-11-14T22:13:20Z'],
      ['step', '10s'],
    ]),
  );
  assert.deepEqual(single.result, [
    { metric: { __name__: 'up', job: 'api' }, values: [[1_700_000_000, '1']] },
    { metric: { __name__: 'up', job: 'db' }, values: [[1_700_000_000, '0']] },
  ]);

  const twoSeries = queryResult(
    request(RANGE, [
      ['query', 'up'],
      ['start', '1700000000'],
      ['end', '1700000010'],
      ['step', '10s'],
    ]),
  );
  assert.equal((twoSeries.result as unknown[]).length, 2);
});

test('range queries reject malformed windows, steps and expression types', () => {
  expectBad(
    request(RANGE, [['query', 'up'], ['start', '1700000000'], ['end', '1700000020']]),
    /query parameter "step" is required/,
  );
  expectBad(
    request(RANGE, [
      ['query', 'up'],
      ['start', '1700000020'],
      ['end', '1700000000'],
      ['step', '10'],
    ]),
    /end timestamp must not be before start time/,
  );
  expectBad(
    request(RANGE, [
      ['query', 'up'],
      ['start', '1700000000'],
      ['end', '1700000020'],
      ['step', '0'],
    ]),
    /step must be greater than zero/,
  );
  expectBad(
    request(RANGE, [
      ['query', 'up'],
      ['start', '1700000000'],
      ['end', '1700000020'],
      ['step', '1e306'],
    ]),
    /step is not a valid duration/,
  );
  expectBad(
    request(RANGE, [
      ['query', 'up'],
      ['start', '1700000000'],
      ['end', '1700000020'],
      ['step', 'nope'],
    ]),
    /duration "nope" is malformed/,
  );
  expectBad(
    request(RANGE, [
      ['query', 'up[5m]'],
      ['start', '1700000000'],
      ['end', '1700000020'],
      ['step', '10'],
    ]),
    /range query expression must be a scalar or instant vector/,
  );
  expectBad(
    request(RANGE, [
      ['query', 'up'],
      ['start', '0'],
      ['end', '11000'],
      ['step', '1'],
    ]),
    /exceeds 11000 evaluation steps/,
  );
  expectBad(
    request(RANGE, [
      ['query', 'up'],
      ['start', '-1e305'],
      ['end', '1e305'],
      ['step', '1'],
    ]),
    /exceeds 11000 evaluation steps/,
  );
});

test('label names respect time bounds and match selectors', () => {
  const all = request(LABELS);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.data, ['__name__', 'job', 'method']);

  const matched = request(LABELS, [['match[]', 'up']]);
  assert.deepEqual(matched.body.data, ['__name__', 'job']);

  const windowed = request(LABELS, [['start', '1700000010'], ['end', '1700000030']]);
  assert.deepEqual(windowed.body.data, ['__name__', 'job', 'method']);

  const empty = request(LABELS, [['start', '1700000010'], ['match[]', 'up']]);
  assert.deepEqual(empty.body.data, []);

  const unmatched = request(LABELS, [['match[]', 'missing_metric']]);
  assert.deepEqual(unmatched.body.data, []);

  const posted = request(LABELS, [], { 'match[]': 'up', start: '1700000000' });
  assert.deepEqual(posted.body.data, ['__name__', 'job']);

  expectBad(request(LABELS, [['match[]', '1']]), /match\[\] must be a plain vector selector/);
  expectBad(request(LABELS, [['match[]', 'up[5m]']]), /match\[\] must be a plain vector selector/);
  expectBad(request(LABELS, [['match[]', 'up offset 1m']]), /match\[\] must be a plain vector selector/);
  expectBad(request(LABELS, [['match[]', 'up @ 1700000000']]), /match\[\] must be a plain vector selector/);
  expectBad(request(LABELS, [['start', '1700000020'], ['end', '1700000000']]), /must not be before start time/);
  expectBad(request(LABELS, [['start', 'bad']]), /start must be an RFC3339 timestamp/);
  expectBad(request(LABELS, [['bogus', '1']]), /query parameter "bogus" is not supported/);
});

test('label values list sorted unique values and validate the label name', () => {
  const job = request({ kind: 'label_values', name: 'job' });
  assert.deepEqual(job.body.data, ['api', 'db']);
  const names = request({ kind: 'label_values', name: '__name__' });
  assert.deepEqual(names.body.data, ['http_requests_total', 'up']);
  const missing = request({ kind: 'label_values', name: 'region' });
  assert.deepEqual(missing.body.data, []);
  const filtered = request(
    { kind: 'label_values', name: 'job' },
    [['match[]', 'http_requests_total'], ['start', '1700000010']],
  );
  assert.deepEqual(filtered.body.data, ['api']);
  const posted = request({ kind: 'label_values', name: 'job' }, [], { start: '1700000010' });
  assert.deepEqual(posted.body.data, ['api']);
  expectBad(
    request({ kind: 'label_values', name: 'bad-name' }),
    /invalid label name "bad-name"/,
  );
  expectBad(
    request({ kind: 'label_values', name: 'job' }, [['bogus', '1']]),
    /query parameter "bogus" is not supported/,
  );
});

test('series endpoint requires match[], deduplicates and sorts label sets', () => {
  const up = request(SERIES, [['match[]', 'up']]);
  assert.equal(up.status, 200);
  assert.deepEqual(up.body.data, [
    { __name__: 'up', job: 'api' },
    { __name__: 'up', job: 'db' },
  ]);

  const union = request(SERIES, [
    ['match[]', 'up'],
    ['match[]', 'http_requests_total'],
    ['start', '1700000010'],
  ]);
  assert.deepEqual(union.body.data, [
    { __name__: 'http_requests_total', job: 'api', method: 'GET' },
  ]);

  const posted = request(SERIES, [], { 'match[]': 'up' });
  assert.deepEqual(posted.body.data, [
    { __name__: 'up', job: 'api' },
    { __name__: 'up', job: 'db' },
  ]);

  expectBad(request(SERIES), /no match\[\] parameter provided/);
  expectBad(request(SERIES, [['match[]', 'bad((']]), /function "bad" is not supported/);
  expectBad(request(SERIES, [['match[]', 'up'], ['bogus', '1']]), /is not supported/);
});

test('query API exposes @ modifiers, set operators and vector matching end to end', () => {
  const pinned = queryResult(request(QUERY, [['query', 'up @ 1700000000']]));
  assert.equal(pinned.resultType, 'vector');
  assert.deepEqual(pinned.result, [
    { metric: { __name__: 'up', job: 'api' }, value: [1_700_000_020, '1'] },
    { metric: { __name__: 'up', job: 'db' }, value: [1_700_000_020, '0'] },
  ]);

  const startPinned = queryResult(
    request(RANGE, [
      ['query', 'http_requests_total @ start()'],
      ['start', '1700000000'],
      ['end', '1700000020'],
      ['step', '10'],
    ]),
  );
  assert.equal(startPinned.resultType, 'matrix');
  assert.deepEqual(startPinned.result, [
    {
      metric: { __name__: 'http_requests_total', job: 'api', method: 'GET' },
      values: [
        [1_700_000_000, '10'],
        [1_700_000_010, '10'],
        [1_700_000_020, '10'],
      ],
    },
  ]);

  const endPinned = queryResult(
    request(RANGE, [
      ['query', 'http_requests_total @ end()'],
      ['start', '1700000000'],
      ['end', '1700000020'],
      ['step', '10'],
    ]),
  );
  assert.deepEqual(endPinned.result, [
    {
      metric: { __name__: 'http_requests_total', job: 'api', method: 'GET' },
      values: [
        [1_700_000_000, '30'],
        [1_700_000_010, '30'],
        [1_700_000_020, '30'],
      ],
    },
  ]);

  const set = queryResult(request(QUERY, [['query', 'up unless on(job) http_requests_total']]));
  assert.deepEqual(set.result, [
    { metric: { __name__: 'up', job: 'db' }, value: [1_700_000_020, '0'] },
  ]);

  const grouped = queryResult(request(QUERY, [['query', 'http_requests_total + on(job) group_left() up']]));
  assert.deepEqual(grouped.result, [
    { metric: { job: 'api', method: 'GET' }, value: [1_700_000_020, '31'] },
  ]);

  expectBad(request(QUERY, [['query', 'up and 1']]), /set operator "and" requires instant vector operands/);
  expectBad(
    request(QUERY, [['query', 'up + on(job) 1']]),
    /vector matching modifiers require instant vector operands/,
  );
});

test('query API exposes subqueries and label functions end to end', () => {
  const counted = queryResult(request(QUERY, [['query', 'count_over_time(up[20s:5s])']]));
  assert.equal(counted.resultType, 'vector');
  assert.deepEqual(counted.result, [
    { metric: { job: 'api' }, value: [1_700_000_020, '4'] },
    { metric: { job: 'db' }, value: [1_700_000_020, '4'] },
  ]);

  const subqueryMatrix = queryResult(request(QUERY, [['query', 'up[20s:5s]']]));
  assert.equal(subqueryMatrix.resultType, 'matrix');
  assert.deepEqual(subqueryMatrix.result, [
    {
      metric: { __name__: 'up', job: 'api' },
      values: [
        [1_700_000_005, '1'],
        [1_700_000_010, '1'],
        [1_700_000_015, '1'],
        [1_700_000_020, '1'],
      ],
    },
    {
      metric: { __name__: 'up', job: 'db' },
      values: [
        [1_700_000_005, '0'],
        [1_700_000_010, '0'],
        [1_700_000_015, '0'],
        [1_700_000_020, '0'],
      ],
    },
  ]);

  const replaced = queryResult(
    request(QUERY, [['query', 'label_replace(up, "host", "$1", "job", "(.*)")']]),
  );
  assert.deepEqual(replaced.result, [
    { metric: { __name__: 'up', host: 'api', job: 'api' }, value: [1_700_000_020, '1'] },
    { metric: { __name__: 'up', host: 'db', job: 'db' }, value: [1_700_000_020, '0'] },
  ]);

  const joined = queryResult(request(QUERY, [['query', 'label_join(up, "id", "-", "job", "missing")']]));
  assert.deepEqual(joined.result, [
    { metric: { __name__: 'up', id: 'api-', job: 'api' }, value: [1_700_000_020, '1'] },
    { metric: { __name__: 'up', id: 'db-', job: 'db' }, value: [1_700_000_020, '0'] },
  ]);

  const ranged = queryResult(
    request(RANGE, [
      ['query', 'max_over_time(http_requests_total[20s:10s])'],
      ['start', '1700000000'],
      ['end', '1700000020'],
      ['step', '10s'],
    ]),
  );
  assert.deepEqual(ranged.result, [
    {
      metric: { job: 'api', method: 'GET' },
      values: [
        [1_700_000_000, '10'],
        [1_700_000_010, '10'],
        [1_700_000_020, '30'],
      ],
    },
  ]);

  expectBad(
    request(QUERY, [['query', 'label_replace(up, "host", "$1", "job", "(")']]),
    /invalid regular expression in label_replace/,
  );
  expectBad(
    request(QUERY, [['query', '(1)[20s:5s]']]),
    /subquery is only allowed on instant vector, got scalar instead/,
  );
  expectBad(
    request(QUERY, [['query', 'label_replace(up, "job", "x", "job", ".*")']]),
    /same labelset/,
  );
});

test('query API exposes math, sort, presence and counter helper functions end to end', () => {
  const absolute = queryResult(request(QUERY, [['query', 'abs(up)']]));
  assert.deepEqual(absolute.result, [
    { metric: { job: 'api' }, value: [1_700_000_020, '1'] },
    { metric: { job: 'db' }, value: [1_700_000_020, '0'] },
  ]);

  const rounded = queryResult(request(QUERY, [['query', 'round(up, 2)']]));
  assert.deepEqual(rounded.result, [
    { metric: { job: 'api' }, value: [1_700_000_020, '2'] },
    { metric: { job: 'db' }, value: [1_700_000_020, '0'] },
  ]);

  const clamped = queryResult(request(QUERY, [['query', 'clamp(up, 0.5, 2)']]));
  assert.deepEqual(clamped.result, [
    { metric: { job: 'api' }, value: [1_700_000_020, '1'] },
    { metric: { job: 'db' }, value: [1_700_000_020, '0.5'] },
  ]);

  const sorted = queryResult(request(QUERY, [['query', 'sort(up)']]));
  assert.deepEqual(sorted.result, [
    { metric: { __name__: 'up', job: 'db' }, value: [1_700_000_020, '0'] },
    { metric: { __name__: 'up', job: 'api' }, value: [1_700_000_020, '1'] },
  ]);

  const now = queryResult(request(QUERY, [['query', 'vector(time())']]));
  assert.deepEqual(now.result, [{ metric: {}, value: [1_700_000_020, '1700000020'] }]);

  const changes = queryResult(
    request(QUERY, [['query', 'changes(http_requests_total[1m])']]),
  );
  assert.deepEqual(changes.result, [
    { metric: { job: 'api', method: 'GET' }, value: [1_700_000_020, '1'] },
  ]);

  const present = queryResult(request(QUERY, [['query', 'present_over_time(up[1m])']]));
  assert.deepEqual(present.result, [
    { metric: { job: 'api' }, value: [1_700_000_020, '1'] },
    { metric: { job: 'db' }, value: [1_700_000_020, '1'] },
  ]);

  const absent = queryResult(request(QUERY, [['query', 'absent(up{job="web"})']]));
  assert.deepEqual(absent.result, [{ metric: { job: 'web' }, value: [1_700_000_020, '1'] }]);

  expectBad(
    request(QUERY, [['query', 'abs(1)']]),
    /expected type instant vector in call to function "abs", got scalar/,
  );
  expectBad(
    request(QUERY, [['query', 'round(up, time(), 1)']]),
    /expected at most 2 argument\(s\) in call to "round", got 3/,
  );
  expectBad(
    request(QUERY, [['query', 'present_over_time(up)']]),
    /expected type range vector in call to function "present_over_time", got instant vector/,
  );
});

test('query API exposes statistical, prediction and date functions end to end', () => {
  const day = queryResult(request(QUERY, [['query', 'day_of_month(vector(1700000000))']]));
  assert.deepEqual(day.result, [{ metric: {}, value: [1_700_000_020, '14'] }]);

  const year = queryResult(request(QUERY, [['query', 'year(vector(1700000000))']]));
  assert.deepEqual(year.result, [{ metric: {}, value: [1_700_000_020, '2023'] }]);

  const implicit = queryResult(request(QUERY, [['query', 'day_of_month()']]));
  assert.deepEqual(implicit.result, [{ metric: {}, value: [1_700_000_020, '14'] }]);

  const stdvar = queryResult(
    request(QUERY, [['query', 'stdvar_over_time(http_requests_total[1m])']]),
  );
  assert.deepEqual(stdvar.result, [
    { metric: { job: 'api', method: 'GET' }, value: [1_700_000_020, '100'] },
  ]);

  const stddev = queryResult(
    request(QUERY, [['query', 'stddev_over_time(http_requests_total[1m])']]),
  );
  assert.deepEqual(stddev.result, [
    { metric: { job: 'api', method: 'GET' }, value: [1_700_000_020, '10'] },
  ]);

  const quantile = queryResult(
    request(QUERY, [['query', 'quantile_over_time(0.5, http_requests_total[1m])']]),
  );
  assert.deepEqual(quantile.result, [
    { metric: { job: 'api', method: 'GET' }, value: [1_700_000_020, '20'] },
  ]);

  const deriv = queryResult(request(QUERY, [['query', 'deriv(http_requests_total[1m])']]));
  assert.deepEqual(deriv.result, [
    { metric: { job: 'api', method: 'GET' }, value: [1_700_000_020, '1'] },
  ]);

  const predict = queryResult(
    request(QUERY, [['query', 'predict_linear(http_requests_total[1m], 20)']]),
  );
  assert.deepEqual(predict.result, [
    { metric: { job: 'api', method: 'GET' }, value: [1_700_000_020, '50'] },
  ]);

  expectBad(
    request(QUERY, [['query', 'deriv(up)']]),
    /expected type range vector in call to function "deriv", got instant vector/,
  );
  expectBad(
    request(QUERY, [['query', 'day_of_month(1)']]),
    /expected type instant vector in call to function "day_of_month", got scalar/,
  );
});

test('query API exposes aggregation operators and timestamp end to end', () => {
  const topk = queryResult(request(QUERY, [['query', 'topk(1, up)']]));
  assert.deepEqual(topk.result, [
    { metric: { __name__: 'up', job: 'api' }, value: [1_700_000_020, '1'] },
  ]);

  const bottomk = queryResult(request(QUERY, [['query', 'bottomk(2, up)']]));
  assert.deepEqual(bottomk.result, [
    { metric: { __name__: 'up', job: 'db' }, value: [1_700_000_020, '0'] },
    { metric: { __name__: 'up', job: 'api' }, value: [1_700_000_020, '1'] },
  ]);

  const stdvar = queryResult(request(QUERY, [['query', 'stdvar(up)']]));
  assert.deepEqual(stdvar.result, [{ metric: {}, value: [1_700_000_020, '0.25'] }]);

  const stddev = queryResult(request(QUERY, [['query', 'stddev(up)']]));
  assert.deepEqual(stddev.result, [{ metric: {}, value: [1_700_000_020, '0.5'] }]);

  const quantile = queryResult(request(QUERY, [['query', 'quantile(0.5, up)']]));
  assert.deepEqual(quantile.result, [{ metric: {}, value: [1_700_000_020, '0.5'] }]);

  const grouped = queryResult(request(QUERY, [['query', 'group by (job) (up)']]));
  assert.deepEqual(grouped.result, [
    { metric: { job: 'api' }, value: [1_700_000_020, '1'] },
    { metric: { job: 'db' }, value: [1_700_000_020, '1'] },
  ]);

  const counted = queryResult(request(QUERY, [['query', 'count_values("val", up)']]));
  assert.deepEqual(counted.result, [
    { metric: { val: '0' }, value: [1_700_000_020, '1'] },
    { metric: { val: '1' }, value: [1_700_000_020, '1'] },
  ]);

  const sampleTs = queryResult(request(QUERY, [['query', 'timestamp(up)']]));
  assert.deepEqual(sampleTs.result, [
    { metric: { job: 'api' }, value: [1_700_000_020, '1700000000'] },
    { metric: { job: 'db' }, value: [1_700_000_020, '1700000000'] },
  ]);

  const latestTs = queryResult(request(QUERY, [['query', 'timestamp(http_requests_total)']]));
  assert.deepEqual(latestTs.result, [
    { metric: { job: 'api', method: 'GET' }, value: [1_700_000_020, '1700000020'] },
  ]);

  const evalTs = queryResult(request(QUERY, [['query', 'timestamp((up))']]));
  assert.deepEqual(evalTs.result, [
    { metric: { job: 'api' }, value: [1_700_000_020, '1700000000'] },
    { metric: { job: 'db' }, value: [1_700_000_020, '1700000000'] },
  ]);

  expectBad(
    request(QUERY, [['query', 'topk("x", up)']]),
    /expected type scalar in aggregation parameter, got string/,
  );
  expectBad(request(QUERY, [['query', 'count_values("", up)']]), /invalid label name ""/);
  expectBad(request(QUERY, [['query', 'topk(NaN, up)']]), /Parameter value is NaN/);
});

test('unexpected failures from the row loader are rethrown unchanged', () => {
  const url = new URL('http://localhost/api/v1/query?query=up');
  assert.throws(
    () =>
      runPromqlEndpoint(
        QUERY,
        url,
        undefined,
        () => {
          throw new Error('storage unavailable');
        },
        NOW_MS,
      ),
    /storage unavailable/,
  );
  assert.throws(
    () =>
      runPromqlEndpoint(
        QUERY,
        url,
        undefined,
        () => {
          throw new NovaError('E_INTERNAL', 'storage unavailable');
        },
        NOW_MS,
      ),
    (error: unknown) => error instanceof NovaError && error.code === 'E_INTERNAL',
  );
});
