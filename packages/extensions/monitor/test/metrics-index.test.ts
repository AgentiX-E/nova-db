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
