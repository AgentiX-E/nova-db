import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MetricsIndex,
  createMonitorGateway,
  runPromqlEndpoint,
  type MonitorGatewayHost,
  type MonitorHttpContext,
  type MonitorHttpReply,
  type PromqlEndpoint,
  type PromqlExpr,
} from '../src/index.ts';
import { parsePromql } from '../src/promql.ts';
import { evaluatePromql, rowsToPromqlSeries } from '../src/promql-eval.ts';

type Row = Readonly<Record<string, unknown>>;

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
  { name: 'malformed', value: 'nope', timestamp: '1700000000000000000', attributes: {} },
];

function exprOf(source: string): PromqlExpr {
  return parsePromql(source);
}

test('metrics index exposes canonical series, labels and postings', () => {
  const index = MetricsIndex.fromRows(ROWS);
  assert.equal(index.seriesCount, 3);
  assert.equal(index.sampleCount, 4);
  assert.deepEqual(index.labelNames(), ['__name__', 'job', 'method']);
  assert.deepEqual(index.labelValues('job'), ['api', 'db']);
  assert.deepEqual(index.labelValues('method'), ['GET']);
  assert.deepEqual(index.labelValues('missing'), []);
  assert.equal(index.allSeries().length, 3);
});

test('metrics index matches equality, missing labels, regex and universal name selectors', () => {
  const index = MetricsIndex.fromRows(ROWS);
  const matchSource = (source: string): readonly string[] =>
    index
      .candidates(exprOf(source))
      .map((entry) => `${entry.labels['__name__'] ?? ''}:${entry.labels['job'] ?? ''}`);

  assert.deepEqual(matchSource('up{job="api"}'), ['up:api']);
  assert.deepEqual(matchSource('up{job!="api"}'), ['up:db']);
  assert.deepEqual(matchSource('up{job=~"a.*"}'), ['up:api']);
  assert.deepEqual(matchSource('up{missing=""}'), ['up:api', 'up:db']);
  assert.deepEqual(matchSource('up{missing!=""}'), []);
  assert.deepEqual(matchSource('missing_metric'), []);
  assert.deepEqual(matchSource('{__name__=~".+"}'), [
    'http_requests_total:api',
    'up:api',
    'up:db',
  ]);
  assert.deepEqual(matchSource('{__name__=~".*", job!=""}'), [
    'http_requests_total:api',
    'up:api',
    'up:db',
  ]);
  assert.deepEqual(matchSource('http_requests_total{job="api"}[5m]'), ['http_requests_total:api']);
});

test('metrics index unions nested selectors and keeps deterministic order', () => {
  const index = MetricsIndex.fromRows(ROWS);
  const selectors = [
    exprOf('up{job="db"}'),
    exprOf('http_requests_total{method="GET"}'),
  ].map((expr) => {
    assert.equal(expr.kind, 'selector');
    return expr as Extract<PromqlExpr, { kind: 'selector' }>;
  });
  assert.deepEqual(
    index.matchAny(selectors).map((entry) => entry.labels['__name__']),
    ['http_requests_total', 'up'],
  );
  assert.equal(index.matchAny([]).length, 3);
  assert.deepEqual(
    index.candidates(exprOf('count(up{job="api"}) + sum(http_requests_total)')).map(
      (entry) => `${entry.labels['__name__'] ?? ''}:${entry.labels['job'] ?? ''}`,
    ),
    ['http_requests_total:api', 'up:api'],
  );
  assert.deepEqual(
    index.candidates(exprOf('clamp_max(up{job="api"}, 5)')).map((entry) => entry.labels['job']),
    ['api'],
  );
  const upSelector = exprOf('up') as Extract<PromqlExpr, { kind: 'selector' }>;
  assert.equal(index.match(upSelector).length, 2);
  const allSelector = exprOf('{__name__=~".+"}') as Extract<PromqlExpr, { kind: 'selector' }>;
  assert.equal(index.match(allSelector).length, 3);
});

test('query endpoints produce identical replies with and without an index', () => {
  const index = MetricsIndex.fromRows(ROWS);
  const nowMs = 1_700_000_020_000;
  const cases: ReadonlyArray<{
    endpoint: PromqlEndpoint;
    params: ReadonlyArray<readonly [string, string]>;
  }> = [
    { endpoint: { kind: 'query' }, params: [['query', 'up']] },
    { endpoint: { kind: 'query' }, params: [['query', 'count(up)']] },
    { endpoint: { kind: 'query' }, params: [['query', 'sum(http_requests_total)']] },
    { endpoint: { kind: 'query' }, params: [['query', 'count({__name__=~".+"})']] },
    { endpoint: { kind: 'query' }, params: [['query', 'http_requests_total[1m]']] },
    {
      endpoint: { kind: 'query_range' },
      params: [
        ['query', 'sum(up)'],
        ['start', '1700000000'],
        ['end', '1700000020'],
        ['step', '20'],
      ],
    },
    { endpoint: { kind: 'labels' }, params: [['match[]', 'http_requests_total']] },
    { endpoint: { kind: 'label_values', name: 'job' }, params: [] },
    { endpoint: { kind: 'series' }, params: [['match[]', 'up{job="api"}']] },
    { endpoint: { kind: 'series' }, params: [['match[]', '{__name__=~".+"}']] },
  ];
  for (const entry of cases) {
    const url = new URL('http://localhost/api/v1/query');
    for (const [name, value] of entry.params) url.searchParams.append(name, value);
    const fromRows = runPromqlEndpoint(entry.endpoint, url, undefined, () => ROWS, nowMs);
    const fromIndex = runPromqlEndpoint(entry.endpoint, url, undefined, () => ROWS, nowMs, () => index);
    const fromNullIndex = runPromqlEndpoint(
      entry.endpoint,
      url,
      undefined,
      () => ROWS,
      nowMs,
      () => null,
    );
    assert.equal(fromIndex.status, 200, JSON.stringify(entry));
    assert.deepEqual(fromIndex, fromRows, JSON.stringify(entry));
    assert.deepEqual(fromNullIndex, fromRows, JSON.stringify(entry));
  }
});

test('monitor gateway query routes use the host index when available', () => {
  const index = MetricsIndex.fromRows(ROWS);
  const routes = new Map<
    string,
    (params: Record<string, string>, ctx: MonitorHttpContext) => MonitorHttpReply
  >();
  const host: MonitorGatewayHost = {
    lsn: () => 1,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
    read() {
      throw new Error('rows must not be loaded when a host index exists');
    },
    readIndex() {
      return index;
    },
    commit() {
      throw new Error('commit is not expected in query tests');
    },
  };
  createMonitorGateway().register(host);
  const handler = routes.get('GET /api/v1/query')!;
  const reply = handler(
    {},
    {
      tenant: 'acme',
      principal: 'u:ada',
      body: undefined,
      url: new URL('http://localhost/api/v1/query?query=up&time=1700000020'),
      idempotencyKey: undefined,
    },
  );
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.raw, {
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({
      status: 'success',
      data: {
        resultType: 'vector',
        result: [
          { metric: { __name__: 'up', job: 'api' }, value: [1_700_000_020, '1'] },
          { metric: { __name__: 'up', job: 'db' }, value: [1_700_000_020, '0'] },
        ],
      },
    }),
  });
});


test('metrics index pushes ungrouped aggregations down to postings and samples', () => {
  const index = MetricsIndex.fromRows(ROWS);
  const rowsSeries = rowsToPromqlSeries(ROWS);
  const evalAt = (source: string, evalTimeMs: number): unknown =>
    index.query(exprOf(source), evalTimeMs);
  const rowAt = (source: string, evalTimeMs: number): unknown =>
    evaluatePromql(exprOf(source), rowsSeries, evalTimeMs);
  const evalTimeMs = 1_700_000_020_000;
  const expressions = [
    'count(up)',
    'count(http_requests_total)',
    'sum(up)',
    'sum(http_requests_total)',
    'avg(http_requests_total)',
    'min(up)',
    'max(up)',
    'group(up)',
    'stddev(http_requests_total)',
    'stdvar(http_requests_total)',
    'count({__name__=~".+"})',
    'sum(up{job="api"} offset 20s)',
    'count(up @ 1700000000)',
    'sum(up offset 1m)',
    'count(missing_metric)',
  ];
  for (const source of expressions) {
    assert.deepEqual(evalAt(source, evalTimeMs), rowAt(source, evalTimeMs), source);
  }
  assert.deepEqual(evalAt('count(missing_metric)', evalTimeMs), { kind: 'vector', samples: [] });
});

test('metrics index pushdown honours lookback boundaries and @ start/end anchors', () => {
  const rows: readonly Row[] = [
    { name: 'gauge', value: 4, timestamp: '1000000000', attributes: { job: 'a' } },
    { name: 'gauge', value: 9, timestamp: '1700000000000000000', attributes: { job: 'a' } },
    { name: 'gauge', value: 7, timestamp: '1700000280000000000', attributes: { job: 'a' } },
  ];
  const index = MetricsIndex.fromRows(rows);
  const rowsSeries = rowsToPromqlSeries(rows);
  const endMs = 1_700_000_300_000;
  const bounds = { startMs: 1_700_000_000_000, endMs: 1_700_000_280_000 };
  for (const source of [
    'sum(gauge)',
    'max(gauge)',
    'min(gauge)',
    'avg(gauge)',
    'stddev(gauge)',
    'stdvar(gauge)',
    'sum(gauge @ start())',
    'sum(gauge @ end())',
    'sum(gauge offset 20s)',
  ]) {
    assert.deepEqual(
      index.query(exprOf(source), endMs, bounds),
      evaluatePromql(exprOf(source), rowsSeries, endMs, bounds),
      source,
    );
  }
  // At the exact lookback lower edge the sample is excluded; one millisecond later it is visible.
  const boundary = 1_700_000_300_000;
  const probeRows: readonly Row[] = [
    { name: 'edge', value: 1, timestamp: '1700000000000000000', attributes: {} },
  ];
  const probe = MetricsIndex.fromRows(probeRows);
  assert.deepEqual(probe.query(exprOf('count(edge)'), 1_700_000_300_000), {
    kind: 'vector',
    samples: [],
  });
  assert.deepEqual(probe.query(exprOf('count(edge)'), boundary - 1), {
    kind: 'vector',
    samples: [{ labels: {}, value: 1 }],
  });
  assert.deepEqual(probe.query(exprOf('sum(edge)'), 1_699_999_999_999), {
    kind: 'vector',
    samples: [],
  });
  // Multi-sample series: no sample at or before the evaluation time, then a
  // rightmost sample older than the lookback window, then a NaN-first bucket.
  const multiRows: readonly Row[] = [
    { name: 'late', value: 2, timestamp: '2000000000000000000', attributes: {} },
    { name: 'late', value: 3, timestamp: '2100000000000000000', attributes: {} },
    { name: 'early', value: 2, timestamp: '1700000000000000000', attributes: {} },
    { name: 'early', value: 3, timestamp: '1700000900000000000', attributes: {} },
    { name: 'nan_first', value: 'NaN', timestamp: '1700000900000000000', attributes: {} },
    { name: 'nan_first', value: 5, timestamp: '1700000901000000000', attributes: {} },
    { name: 'asc', value: 2, timestamp: '1700000900000000000', attributes: { i: '1' } },
    { name: 'asc', value: 7, timestamp: '1700000900000000000', attributes: { i: '2' } },
  ];
  const multi = MetricsIndex.fromRows(multiRows);
  assert.deepEqual(multi.query(exprOf('count(late)'), 1_000_000_000_000), {
    kind: 'vector',
    samples: [],
  });
  assert.deepEqual(multi.query(exprOf('count(early)'), 1_700_001_200_000), {
    kind: 'vector',
    samples: [],
  });
  assert.deepEqual(
    multi.query(exprOf('sum(early)'), 1_700_000_901_000),
    evaluatePromql(exprOf('sum(early)'), rowsToPromqlSeries(multiRows), 1_700_000_901_000),
  );
  const nanSum = multi.query(exprOf('sum(nan_first)'), 1_700_000_900_000);
  assert.equal(nanSum.kind, 'vector');
  if (nanSum.kind === 'vector') assert.ok(Number.isNaN(nanSum.samples[0]!.value));
  assert.deepEqual(
    multi.query(exprOf('sum(asc)'), 1_700_000_900_000),
    evaluatePromql(exprOf('sum(asc)'), rowsToPromqlSeries(multiRows), 1_700_000_900_000),
  );
});

test('metrics index falls back to the shared evaluator for non-pushable expressions', () => {
  const index = MetricsIndex.fromRows(ROWS);
  const rowsSeries = rowsToPromqlSeries(ROWS);
  const evalTimeMs = 1_700_000_020_000;
  for (const source of [
    'up',
    'count by (job) (up)',
    'sum without (job) (http_requests_total)',
    'sum(up * 2)',
    'topk(1, up)',
    'quantile(0.5, up)',
    'count_values("value", up)',
  ]) {
    assert.deepEqual(
      index.query(exprOf(source), evalTimeMs),
      evaluatePromql(exprOf(source), rowsSeries, evalTimeMs),
      source,
    );
  }
});
