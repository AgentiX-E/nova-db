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
    { endpoint: { kind: 'query' }, params: [['query', 'count by (job) (up)']] },
    { endpoint: { kind: 'query' }, params: [['query', 'sum without (job) (http_requests_total)']] },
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
    {
      endpoint: { kind: 'query_range' },
      params: [
        ['query', 'sum by (job) (http_requests_total)'],
        ['start', '1700000000'],
        ['end', '1700000020'],
        ['step', '20'],
      ],
    },
    {
      endpoint: { kind: 'query_range' },
      params: [
        ['query', 'sum(up * 2)'],
        ['start', '1700000000'],
        ['end', '1700000020'],
        ['step', '20'],
      ],
    },
    { endpoint: { kind: 'labels' }, params: [['match[]', 'http_requests_total']] },
    { endpoint: { kind: 'labels' }, params: [['start', '1700000010'], ['end', '1700000030']] },
    { endpoint: { kind: 'label_values', name: 'job' }, params: [] },
    {
      endpoint: { kind: 'label_values', name: 'job' },
      params: [['start', '1700000010'], ['end', '1700000030']],
    },
    { endpoint: { kind: 'series' }, params: [['match[]', 'up{job="api"}']] },
    { endpoint: { kind: 'series' }, params: [['match[]', '{__name__=~".+"}']] },
    {
      endpoint: { kind: 'series' },
      params: [['match[]', '{__name__=~".+"}'], ['start', '1700000010'], ['end', '1700000030']],
    },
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


test('metrics index pushes grouped aggregations down with shared grouping semantics', () => {
  const rows: readonly Row[] = [
    ...ROWS,
    {
      name: 'up',
      value: 5,
      timestamp: '1700000020000000000',
      attributes: { job: 'api', zone: 'a' },
    },
    { name: 'up', value: 'NaN', timestamp: '1700000020000000000', attributes: { job: 'db' } },
    { name: 'up', value: 2, timestamp: '1600000000000000000', attributes: { job: 'stale' } },
  ];
  const index = MetricsIndex.fromRows(rows);
  const rowsSeries = rowsToPromqlSeries(rows);
  const evalTimeMs = 1_700_000_020_000;
  const bounds = { startMs: 1_700_000_000_000, endMs: evalTimeMs };
  for (const source of [
    'count by (job) (up)',
    'sum by (job) (up)',
    'avg by (job) (http_requests_total)',
    'min by (job) (up)',
    'max by (job) (up)',
    'group by (job) (up)',
    'stddev by (job) (http_requests_total)',
    'stdvar without (job) (up)',
    'sum by (__name__) ({__name__=~".+"})',
    'count by (missing) (up)',
    'sum without (method) (http_requests_total)',
    'count by (job) (up offset 20s)',
    'sum by (job) (up @ 1700000000)',
    'sum by (job) (up @ start())',
    'sum by (job) (http_requests_total @ 1600000000)',
  ]) {
    assert.deepEqual(
      index.query(exprOf(source), evalTimeMs, bounds),
      evaluatePromql(exprOf(source), rowsSeries, evalTimeMs, bounds),
      source,
    );
  }
  const grouped = index.query(exprOf('sum by (job) (up)'), evalTimeMs, bounds);
  assert.deepEqual(grouped, {
    kind: 'vector',
    samples: [
      { labels: { job: 'api' }, value: 6 },
      { labels: { job: 'db' }, value: Number.NaN },
    ],
  });
});

test('metrics index applies incremental inserts identically to a rebuild', () => {
  const base = MetricsIndex.fromRows(ROWS);
  const delta: readonly Row[] = [
    { name: 'up', value: 4, timestamp: '1700000010000000000', attributes: { job: 'api' } },
    {
      name: 'up',
      value: 8,
      timestamp: '1700000020000000000',
      attributes: { job: 'api', aaa: 'first', extra: true },
    },
    {
      name: 'http_requests_total',
      value: 20,
      timestamp: '1700000010000000000',
      attributes: { job: 'api', method: 'GET' },
    },
    {
      name: 'http_requests_total',
      value: 40,
      timestamp: '1700000190000000000',
      attributes: { job: 'api', method: 'GET' },
    },
    { name: 'new_metric', value: 1, timestamp: '1700000020000000000', attributes: { job: 'worker' } },
    { name: 'malformed', value: 'nope', timestamp: '1700000000000000000', attributes: {} },
  ];
  base.insertRows(delta);
  const rebuilt = MetricsIndex.fromRows([...ROWS, ...delta]);
  assert.equal(base.seriesCount, rebuilt.seriesCount);
  assert.equal(base.sampleCount, rebuilt.sampleCount);
  assert.deepEqual(base.labelNames(), rebuilt.labelNames());
  assert.deepEqual(base.labelValues('aaa'), ['first']);
  assert.deepEqual(base.labelValues('job'), rebuilt.labelValues('job'));
  assert.deepEqual(base.allSeries(), rebuilt.allSeries());
  assert.deepEqual(base.allSeries(), base.allSeries());
  const evalTimeMs = 1_700_000_020_000;
  for (const source of [
    'up',
    'count(up)',
    'sum by (job) (up)',
    'http_requests_total',
    'sum(http_requests_total)',
    '{__name__=~".+"}',
    'count({__name__=~".+"})',
  ]) {
    assert.deepEqual(
      base.query(exprOf(source), evalTimeMs),
      rebuilt.query(exprOf(source), evalTimeMs),
      source,
    );
  }
  const selectors = [exprOf('up{job="api"}'), exprOf('new_metric')].map((expr) => {
    assert.equal(expr.kind, 'selector');
    return expr as Extract<PromqlExpr, { kind: 'selector' }>;
  });
  assert.deepEqual(
    base.matchAny(selectors).map((entry) => entry.labels),
    rebuilt.matchAny(selectors).map((entry) => entry.labels),
  );
  const rows: readonly Row[] = [...ROWS, ...delta];
  const endpointCases: ReadonlyArray<{
    endpoint: PromqlEndpoint;
    params: ReadonlyArray<readonly [string, string]>;
  }> = [
    { endpoint: { kind: 'query' }, params: [['query', 'sum by (job) (up)']] },
    { endpoint: { kind: 'labels' }, params: [] },
    { endpoint: { kind: 'label_values', name: 'aaa' }, params: [] },
    { endpoint: { kind: 'series' }, params: [['match[]', '{__name__=~".+"}']] },
  ];
  for (const entry of endpointCases) {
    const url = new URL('http://localhost/api/v1/query');
    for (const [name, value] of entry.params) url.searchParams.append(name, value);
    const fromRows = runPromqlEndpoint(entry.endpoint, url, undefined, () => rows, evalTimeMs);
    const fromIndex = runPromqlEndpoint(
      entry.endpoint,
      url,
      undefined,
      () => [],
      evalTimeMs,
      () => base,
    );
    assert.deepEqual(fromIndex, fromRows, JSON.stringify(entry));
  }
  assert.deepEqual(MetricsIndex.fromRows([]).labelNames(), []);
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
    { name: 'gap', value: 4, timestamp: '1600000000000000000', attributes: { job: 'gap' } },
    { name: 'gap', value: 5, timestamp: '1800000000000000000', attributes: { job: 'gap' } },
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
  assert.deepEqual(
    multi.query(exprOf('count(gap)'), 1_700_000_000_000),
    evaluatePromql(exprOf('count(gap)'), rowsToPromqlSeries(multiRows), 1_700_000_000_000),
  );
  assert.deepEqual(
    multi.query(exprOf('sum by (job) (gap)'), 1_700_000_000_000),
    evaluatePromql(exprOf('sum by (job) (gap)'), rowsToPromqlSeries(multiRows), 1_700_000_000_000),
  );
  assert.deepEqual(
    multi.query(exprOf('count by (job) (late)'), 1_000_000_000_000),
    evaluatePromql(exprOf('count by (job) (late)'), rowsToPromqlSeries(multiRows), 1_000_000_000_000),
  );
});

test('metrics index falls back to the shared evaluator for non-pushable expressions', () => {
  const index = MetricsIndex.fromRows(ROWS);
  const rowsSeries = rowsToPromqlSeries(ROWS);
  const evalTimeMs = 1_700_000_020_000;
  for (const source of [
    'up',
    'count by (job) (up * 2)',
    'quantile by (job) (0.5, up)',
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

test('metrics index prunes series by time range metadata', () => {
  const rows: readonly Row[] = [
    { name: 'gauge', value: 1, timestamp: '1000000000000000000', attributes: { job: 'early' } },
    { name: 'gauge', value: 2, timestamp: '2000000000000000000', attributes: { job: 'late' } },
    { name: 'gauge', value: 3, timestamp: '1500000000000000000', attributes: { job: 'span' } },
    { name: 'gauge', value: 4, timestamp: '2100000000000000000', attributes: { job: 'span' } },
  ];
  const index = MetricsIndex.fromRows(rows);
  const selector = exprOf('gauge') as Extract<PromqlExpr, { kind: 'selector' }>;
  const range = { startMs: 1_800_000_000_000, endMs: 2_000_000_000_000 };
  const jobs = (entries: readonly { readonly labels: Readonly<Record<string, string>> }[]): readonly string[] =>
    entries.map((entry) => entry.labels['job'] ?? '');
  assert.deepEqual(jobs(index.match(selector, range)), ['late', 'span']);
  assert.deepEqual(jobs(index.matchAny([], range)), ['late', 'span']);
  assert.deepEqual(jobs(index.matchAny([selector], range)), ['late', 'span']);
  assert.deepEqual(
    jobs(index.match(selector, { startMs: 1_000_000_000_000, endMs: 1_000_000_000_000 })),
    ['early'],
  );
  assert.deepEqual(
    jobs(index.matchAny([], { startMs: Number.NEGATIVE_INFINITY, endMs: Number.POSITIVE_INFINITY })),
    ['early', 'late', 'span'],
  );
  assert.deepEqual(jobs(index.match(selector, { startMs: 3_000_000_000_000, endMs: 4_000_000_000_000 })), []);

  const emptySeries = new MetricsIndex([{ labels: { __name__: 'empty' }, samples: [] }]);
  assert.equal(emptySeries.seriesCount, 1);
  assert.equal(emptySeries.sampleCount, 0);
  assert.equal(
    emptySeries.matchAny([], { startMs: Number.NEGATIVE_INFINITY, endMs: Number.POSITIVE_INFINITY }).length,
    1,
  );
  assert.equal(emptySeries.match(selector, range).length, 0);

  const incremental = MetricsIndex.fromRows([
    { name: 'gauge', value: 1, timestamp: '1500000000000000000', attributes: { job: 'g' } },
  ]);
  incremental.insertRows([
    { name: 'gauge', value: 2, timestamp: '1000000000000000000', attributes: { job: 'g' } },
    { name: 'gauge', value: 3, timestamp: '2000000000000000000', attributes: { job: 'g' } },
  ]);
  assert.deepEqual(
    jobs(incremental.match(selector, { startMs: 1_000_000_000_000, endMs: 1_000_000_000_000 })),
    ['g'],
  );
  assert.deepEqual(
    jobs(incremental.match(selector, { startMs: 2_000_000_000_000, endMs: 2_000_000_000_000 })),
    ['g'],
  );
});

test('metrics index accepts unsorted labels and empty series metadata', () => {
  const index = new MetricsIndex([
    {
      labels: { zone: 'b', __name__: 'unsorted' },
      samples: [{ timestampMs: 2, value: 2 }],
    },
    {
      labels: { __name__: 'unsorted', zone: 'a' },
      samples: [{ timestampMs: 1, value: 1 }],
    },
  ]);
  assert.deepEqual(index.labelNames(), ['__name__', 'zone']);
  assert.deepEqual(index.labelValues('zone'), ['a', 'b']);
  assert.deepEqual(
    index.allSeries().map((entry) => entry.labels['zone']),
    ['a', 'b'],
  );
});

const PUSH_ROWS: readonly Row[] = [
  { name: 'g_metric', value: 4, timestamp: '1700000020000000000', attributes: { job: 'api', zone: 'a' } },
  { name: 'g_metric', value: 99, timestamp: '1700000010000000000', attributes: { job: 'api', zone: 'a' } },
  { name: 'g_metric', value: 10, timestamp: '1700000020000000000', attributes: { job: 'api', zone: 'b' } },
  { name: 'g_metric', value: 7, timestamp: '1700000020000000000', attributes: { job: 'db' } },
  { name: 'g_metric', value: 'NaN', timestamp: '1700000020000000000', attributes: { job: 'nan' } },
  { name: 'g_metric', value: '+Inf', timestamp: '1700000020000000000', attributes: { job: 'inf' } },
  { name: 'g_metric', value: '-Inf', timestamp: '1700000020000000000', attributes: { job: 'ninf' } },
  { name: 'g_metric', value: 2, timestamp: '1600000000000000000', attributes: { job: 'stale' } },
  { name: 'g_metric', value: 3, timestamp: '1700000000000000000', attributes: {} },
  { name: 'g_metric', value: 6, timestamp: '1700000020000000000', attributes: {} },
  { name: 'h_metric', value: -2, timestamp: '1700000010000000000', attributes: { job: 'api' } },
  { name: 'h_metric', value: 0, timestamp: '1700000020000000000', attributes: { job: 'api' } },
  { name: 'h_metric', value: 0, timestamp: '1700000020000000000', attributes: { job: 'db' } },
  { name: 'h_metric', value: '-0', timestamp: '1700000020000000000', attributes: { job: 'zero' } },
];

function errorMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  assert.fail('expected an error');
}

test('metrics index pushes all aggregations and series-local expressions with evaluator parity', () => {
  const index = MetricsIndex.fromRows(PUSH_ROWS);
  const rowsSeries = rowsToPromqlSeries(PUSH_ROWS);
  const evalTimeMs = 1_700_000_020_000;
  const bounds = { startMs: 1_700_000_000_000, endMs: evalTimeMs };
  const pushed = [
    'count(g_metric)',
    'sum(g_metric)',
    'avg(g_metric)',
    'min(g_metric)',
    'max(g_metric)',
    'group(g_metric)',
    'stddev(g_metric)',
    'stdvar(g_metric)',
    'quantile(0, g_metric)',
    'quantile(0.25, g_metric)',
    'quantile(0.5, g_metric)',
    'quantile(1, g_metric)',
    'quantile(-0.5, g_metric)',
    'quantile(1.5, g_metric)',
    'quantile(0.5, g_metric{job=~"api|db"})',
    'quantile by (job) (0.5, g_metric)',
    'quantile(0.5, g_metric{job="missing"})',
    'topk(2, g_metric)',
    'bottomk(2, g_metric)',
    'topk(0.5, g_metric)',
    'topk(100, g_metric)',
    'topk(2.9, g_metric)',
    'topk by (job) (1, g_metric)',
    'bottomk without (zone) (1, g_metric)',
    'topk(2, {__name__=~".+"})',
    'count_values("value", g_metric)',
    'count_values("job", g_metric)',
    'count_values without (zone) ("v", g_metric)',
    'count_values by (job) ("v", g_metric)',
    'sum(abs(h_metric))',
    'sum(ceil(h_metric))',
    'sum(floor(h_metric))',
    'sum(exp(h_metric))',
    'sum(ln(abs(h_metric)))',
    'sum(log2(abs(h_metric)))',
    'sum(log10(abs(h_metric)))',
    'sum(sqrt(abs(h_metric)))',
    'sum(sgn(h_metric))',
    'sum(deg(h_metric))',
    'sum(rad(h_metric))',
    'sum(sin(h_metric))',
    'sum(cos(h_metric))',
    'sum(tan(h_metric))',
    'sum(asin(h_metric))',
    'sum(acos(h_metric))',
    'sum(atan(h_metric))',
    'sum(sinh(h_metric))',
    'sum(cosh(h_metric))',
    'sum(tanh(h_metric))',
    'sum(asinh(h_metric))',
    'sum(acosh(abs(h_metric) + 1))',
    'sum(atanh(h_metric / 2))',
    'sum(round(h_metric))',
    'sum(round(h_metric, 0.5))',
    'sum(clamp(h_metric, -1, 1))',
    'sum(clamp(h_metric, 2, 1))',
    'sum(clamp_min(h_metric, 0))',
    'sum(clamp_max(h_metric, 0))',
    'sum(timestamp(g_metric))',
    'sum(timestamp(h_metric * 2))',
    'sum(day_of_month(h_metric))',
    'sum(days_in_month(h_metric))',
    'sum(day_of_week(h_metric))',
    'sum(day_of_year(h_metric))',
    'sum(hour(h_metric))',
    'sum(minute(h_metric))',
    'sum(month(h_metric))',
    'sum(year(h_metric))',
    'sum(h_metric + 5)',
    'sum(5 + h_metric)',
    'sum(h_metric - 5)',
    'sum(5 - h_metric)',
    'sum(h_metric * 2)',
    'sum(2 * h_metric)',
    'sum(h_metric / 2)',
    'sum(2 / (h_metric + 10))',
    'sum(h_metric % 2)',
    'sum(2 % (h_metric + 10))',
    'sum(h_metric ^ 2)',
    'sum(2 ^ h_metric)',
    'sum(h_metric > 0)',
    'sum(h_metric == bool 0)',
    'sum(2 > h_metric)',
    'sum(2 <= bool h_metric)',
    'sum(+h_metric)',
    'sum(-h_metric)',
    'sum(-(h_metric * 2))',
    'count by (__name__) (g_metric * 2)',
    'sum by (job) (round(clamp(h_metric, 0, 10) * 2, 0.5) + 1)',
    'topk(2, abs(g_metric - 5))',
    'quantile(0.5, timestamp(g_metric))',
    'count_values by (job) ("v", round(h_metric * 2))',
    'sum(g_metric offset 20s)',
    'sum(g_metric @ 1700000000)',
    'topk(1, g_metric @ start())',
    'quantile(0.5, g_metric @ end())',
    'topk(2 * 1, g_metric)',
    'bottomk(-1, g_metric)',
    'sum((h_metric > 0) * 2)',
    'sum(h_metric > 0)',
    'sum by (job) (h_metric > 0)',
    'sum(timestamp(h_metric > 0))',
    'sum(round(h_metric > 0))',
    'sum(clamp(h_metric > 0, 0, 1))',
    'sum(abs(h_metric > 0))',
    'sum(day_of_month(h_metric > 0))',
    'sum(-(h_metric > 0))',
    'topk(1, h_metric > 0)',
    'quantile(0.5, h_metric > 0)',
    'quantile by (job) (0.5, h_metric > 0)',
    'count_values("v", h_metric > 0)',
  ];
  for (const source of pushed) {
    const expr = exprOf(source);
    assert.equal(index.canEvaluateDirectly(expr), true, source);
    assert.deepEqual(
      index.query(expr, evalTimeMs, bounds),
      evaluatePromql(expr, rowsSeries, evalTimeMs, bounds),
      source,
    );
  }
  assert.deepEqual(index.query(exprOf('quantile(0.5, g_metric)'), evalTimeMs, bounds), {
    kind: 'vector',
    samples: [{ labels: {}, value: 6 }],
  });
});

test('metrics index pushes vector-vector expressions with evaluator parity', () => {
  const index = MetricsIndex.fromRows(PUSH_ROWS);
  const rowsSeries = rowsToPromqlSeries(PUSH_ROWS);
  const evalTimeMs = 1_700_000_020_000;
  const bounds = { startMs: 1_700_000_000_000, endMs: evalTimeMs };
  const pushed = [
    'count(g_metric + h_metric)',
    'sum(g_metric + h_metric)',
    'avg(g_metric + h_metric)',
    'min(g_metric + h_metric)',
    'max(g_metric + h_metric)',
    'group(g_metric + h_metric)',
    'stddev(g_metric + h_metric)',
    'stdvar(g_metric + h_metric)',
    'quantile(0.5, g_metric + h_metric)',
    'topk(1, g_metric + h_metric)',
    'bottomk(1, g_metric + h_metric)',
    'topk(0, g_metric + h_metric)',
    'count_values("v", g_metric + h_metric)',
    'sum by (job) (g_metric + on(job) group_left() h_metric)',
    'avg without (zone) (g_metric + on(job) group_left() h_metric)',
    'quantile by (job) (0.5, g_metric + on(job) group_left() h_metric)',
    'topk by (job) (2, g_metric + on(job) group_left() h_metric)',
    'topk by (zone) (1, g_metric + on(job) group_left() h_metric)',
    'bottomk without (zone) (1, g_metric + on(job) group_left() h_metric)',
    'count_values without (zone) ("v", g_metric + on(job) group_left() h_metric)',
    'count_values without (zone) ("v", (g_metric + on(job) group_left() h_metric) > bool 3)',
    'count_values by (job) ("v", g_metric + on(job) group_left() h_metric)',
    'sum(g_metric + on(job) group_left() h_metric)',
    'sum(h_metric + on(job) group_right() g_metric)',
    'sum(g_metric + ignoring(zone) group_left(job) h_metric)',
    'sum(g_metric + ignoring(zone) group_left() h_metric)',
    'sum(g_metric * on(job) group_left() h_metric)',
    'sum(g_metric - on(job) group_left() h_metric)',
    'sum(g_metric / on(job) group_left() h_metric)',
    'sum(g_metric > h_metric)',
    'sum(g_metric >= h_metric)',
    'sum(g_metric < h_metric)',
    'sum(g_metric > bool h_metric)',
    'sum(g_metric != on(job) group_left() h_metric)',
    'sum(h_metric <= bool on(job) group_right() g_metric)',
    'sum((g_metric + h_metric) * g_metric)',
    'sum((g_metric + on(job) group_left() h_metric) + g_metric)',
    'sum((g_metric + h_metric) * 2)',
    'sum(2 * (g_metric + h_metric))',
    'sum((g_metric + h_metric) / 2)',
    'sum(2 / (g_metric + h_metric))',
    'sum((g_metric + h_metric) ^ 2)',
    'sum((g_metric + h_metric) % 3)',
    'sum((g_metric + h_metric) > 5)',
    'sum((g_metric + h_metric) >= bool 5)',
    'sum(5 < (g_metric + h_metric))',
    'sum((g_metric + h_metric) == bool 7)',
    'sum((g_metric + h_metric) == bool 99)',
    'sum((g_metric + h_metric) > 100)',
    'sum(round(g_metric + h_metric))',
    'sum(round(g_metric + h_metric, 0.5))',
    'sum(round(g_metric + h_metric, 2))',
    'sum(clamp(g_metric + h_metric, 0, 10))',
    'sum(clamp(g_metric + h_metric, 2, 1))',
    'sum(clamp_min(g_metric + h_metric, 8))',
    'sum(clamp_max(g_metric + h_metric, 8))',
    'sum(round(abs(g_metric + h_metric), 1))',
    'sum(abs(round(g_metric + h_metric)))',
    'sum(abs(g_metric - h_metric))',
    'sum(ceil((g_metric + h_metric) / 2))',
    'sum(floor((g_metric + h_metric) / 2))',
    'sum(sqrt(abs(g_metric + h_metric)))',
    'sum(ln(abs(g_metric + h_metric) + 1))',
    'sum(sgn(g_metric - h_metric))',
    'sum(day_of_month(g_metric + h_metric))',
    'sum(hour(g_metric + on(job) group_left() h_metric))',
    'sum(timestamp(g_metric + h_metric))',
    'sum(timestamp(rate(g_metric[1m]) + h_metric))',
    'sum(-(g_metric + h_metric))',
    'sum(+(g_metric + h_metric))',
    'sum(rate(g_metric[1m]) + h_metric)',
    'sum(g_metric - idelta(h_metric[1m]))',
    'sum(rate(g_metric[1m]) / on(job) group_left() h_metric)',
    'sum(rate(g_metric[1m]) > bool h_metric)',
    'sum(h_metric + on(job) group_right() increase(g_metric[1m]))',
    'sum(avg_over_time(g_metric[1m]) * on(job) group_left() h_metric + 1)',
    'sum(g_metric + h_metric offset 10s)',
    'sum(g_metric @ 1700000000 + h_metric)',
    'sum(g_metric @ start() + h_metric @ end())',
    'sum(rate(g_metric[1m] offset 5s) + h_metric)',
    'sum(g_metric{job="none"} + h_metric)',
    'topk(1, g_metric{job="none"} + h_metric)',
    'count_values("v", g_metric{job="none"} + h_metric)',
    'quantile(0.5, g_metric{job="none"} + h_metric)',
    'sum(g_metric{job="stale"} + h_metric{job="db"})',
    'sum(g_metric{job="db"} * 2)',
  ];
  for (const source of pushed) {
    const expr = exprOf(source);
    assert.equal(index.canEvaluateDirectly(expr), true, source);
    assert.deepEqual(
      index.query(expr, evalTimeMs, bounds),
      evaluatePromql(expr, rowsSeries, evalTimeMs, bounds),
      source,
    );
  }
  assert.deepEqual(index.query(exprOf('sum(g_metric + h_metric)'), evalTimeMs, bounds), {
    kind: 'vector',
    samples: [{ labels: {}, value: 7 }],
  });
  assert.deepEqual(
    index.query(exprOf('sum(g_metric + on(job) group_left() h_metric)'), evalTimeMs, bounds),
    { kind: 'vector', samples: [{ labels: {}, value: 21 }] },
  );
});

test('metrics index pushes set operators, label rewrites and sorts with evaluator parity', () => {
  const index = MetricsIndex.fromRows(PUSH_ROWS);
  const rowsSeries = rowsToPromqlSeries(PUSH_ROWS);
  const evalTimeMs = 1_700_000_020_000;
  const bounds = { startMs: 1_700_000_000_000, endMs: evalTimeMs };
  const pushed = [
    'sum(g_metric and h_metric)',
    'sum(g_metric or h_metric)',
    'sum(g_metric unless h_metric)',
    'count(g_metric and h_metric)',
    'avg(g_metric or h_metric)',
    'min(g_metric and on(job) h_metric)',
    'max(g_metric unless on(job) h_metric)',
    'group(g_metric or ignoring(zone) h_metric)',
    'stddev(g_metric and on(job) h_metric)',
    'stdvar(g_metric or h_metric)',
    'quantile(0.5, g_metric and on(job) h_metric)',
    'topk(2, g_metric or h_metric)',
    'bottomk(1, g_metric unless on(job) h_metric)',
    'count_values("v", g_metric and on(job) h_metric)',
    'topk(0, g_metric or h_metric)',
    'sum by (job) (g_metric and on(job) h_metric)',
    'count_values by (job) ("v", g_metric or h_metric)',
    'sum(g_metric and on(job) (h_metric * 2))',
    'sum((g_metric and on(job) h_metric) or h_metric)',
    'sum((g_metric or h_metric) unless on(job) h_metric)',
    'sum((g_metric or h_metric) * 2)',
    'sum(rate(g_metric[1m]) and on(job) h_metric)',
    'sum(g_metric unless on(job) rate(h_metric[1m]))',
    'sum(g_metric and on(job) (h_metric + 1))',
    'sum(g_metric + (h_metric or on(job) g_metric))',
    'sum(g_metric{job="none"} or h_metric)',
    'sum(g_metric{job="none"} and h_metric)',
    'topk(1, g_metric{job="none"} or h_metric)',
    'topk(1, g_metric{job="none"} and h_metric)',
    'sum(g_metric{job=~"api|db"} unless on(job) h_metric)',
    'sum(g_metric @ 1700000000 or h_metric)',
    'sum(g_metric offset 10s unless h_metric)',
    'sum(label_replace(g_metric, "team", "core", "job", "(.*)"))',
    'sum(label_replace(g_metric, "zone", "$1-x", "zone", "(.*)"))',
    'sum(label_replace(g_metric, "copy", "$0", "job", ".*"))',
    'sum(label_replace(g_metric{job="api", zone="a"}, "zone", "", "zone", ".*"))',
    'sum(label_replace(g_metric{job="api"}, "team", "core", "job", "api"))',
    'sum(label_replace(g_metric, "job", "renamed", "job", "api"))',
    'sum by (__name__) (label_replace(g_metric, "__name__", "renamed", "__name__", ".*"))',
    'sum(label_replace(g_metric, "dst", "$1", "job", "(.*)") * 2)',
    'sum(label_replace(g_metric + h_metric, "x", "y", "job", ".*"))',
    'sum(label_replace(rate(g_metric[1m]), "lane", "fast", "job", "api"))',
    'sum by (lane) (label_replace(rate(g_metric[1m]), "lane", "fast", "job", "api"))',
    'sum(label_replace(g_metric, "job", "renamed", "job", ""))',
    'sum(label_replace(g_metric, "k", "$1", "job", "(api)"))',
    'sum(label_replace(g_metric, "x", "y", "missing", ".*"))',
    'topk(1, label_replace(g_metric, "lane", "x", "job", ".*"))',
    'quantile(0.5, label_join(g_metric, "k", ",", "job", "zone"))',
    'count_values by (job) ("v", label_replace(h_metric, "job", "$1", "job", "(.*)"))',
    'sum(label_join(g_metric, "key", "-", "job", "zone"))',
    'sum by (key) (label_join(g_metric, "key", "-", "job", "zone"))',
    'sum(label_join(g_metric, "job", "", "job"))',
    'sum(label_join(g_metric, "x", "-", "missing"))',
    'sum(label_replace(label_join(g_metric, "key", "-", "job", "zone"), "job", "$1", "key", "(.*)"))',
    'sum(label_replace(g_metric, "x", "y", "job", ".*") * 2)',
    'sum(-(label_replace(g_metric + h_metric, "x", "y", "job", ".*")))',
    'sum(abs(label_replace(g_metric + h_metric, "x", "y", "job", ".*")))',
    'sum(timestamp(label_replace(g_metric + h_metric, "x", "y", "job", ".*")))',
    'sum(round(label_replace(g_metric + h_metric, "x", "y", "job", ".*")))',
    'sum(clamp(label_replace(g_metric + h_metric, "x", "y", "job", ".*"), 0, 1))',
    'sum(day_of_month(label_replace(g_metric + h_metric, "x", "y", "job", ".*")))',
    'sum(label_replace(g_metric + h_metric, "x", "y", "job", ".*") * 2)',
    'sum(sort(h_metric))',
    'sum(sort_desc(h_metric))',
    'topk(2, sort_desc(g_metric))',
    'bottomk(2, sort(g_metric))',
    'sum(sort(g_metric + h_metric))',
    'sum(sort(h_metric * 2))',
    'sum(sort_desc(rate(g_metric[1m])))',
    'quantile(0.5, sort(g_metric))',
    'sum(sort({__name__=~"g_metric|h_metric"}))',
    'sum(sort_desc(g_metric - h_metric))',
  ];
  for (const source of pushed) {
    const expr = exprOf(source);
    assert.equal(index.canEvaluateDirectly(expr), true, source);
    assert.deepEqual(
      index.query(expr, evalTimeMs, bounds),
      evaluatePromql(expr, rowsSeries, evalTimeMs, bounds),
      source,
    );
  }
  assert.deepEqual(index.query(exprOf('sum(g_metric and h_metric)'), evalTimeMs, bounds), {
    kind: 'vector',
    samples: [{ labels: {}, value: 7 }],
  });
  assert.deepEqual(index.query(exprOf('sum(g_metric and on(job) h_metric)'), evalTimeMs, bounds), {
    kind: 'vector',
    samples: [{ labels: {}, value: 21 }],
  });
  assert.deepEqual(
    index.query(exprOf('sum(g_metric{job=~"api|db"} unless on(job) h_metric)'), evalTimeMs, bounds),
    { kind: 'vector', samples: [] },
  );
});

test('metrics index pushes range-vector functions and range windows with evaluator parity', () => {
  const index = MetricsIndex.fromRows(PUSH_ROWS);
  const rowsSeries = rowsToPromqlSeries(PUSH_ROWS);
  const evalTimeMs = 1_700_000_020_000;
  const bounds = { startMs: 1_700_000_000_000, endMs: evalTimeMs };
  const pushed = [
    'sum(rate(g_metric[1m]))',
    'sum(increase(g_metric[1m]))',
    'sum(delta(h_metric[1m]))',
    'sum(delta(g_metric[1m]))',
    'sum(changes(g_metric[1m]))',
    'sum(resets(g_metric[1m]))',
    'sum(irate(g_metric[1m]))',
    'sum(idelta(g_metric[1m]))',
    'sum(present_over_time(g_metric[1m]))',
    'sum(stddev_over_time(g_metric[1m]))',
    'sum(stdvar_over_time(g_metric[1m]))',
    'sum(quantile_over_time(0.5, g_metric[1m]))',
    'sum(quantile_over_time(0.9, g_metric[1m]))',
    'sum(deriv(g_metric[1m]))',
    'sum(predict_linear(g_metric[1m], 60))',
    'sum(sum_over_time(g_metric[1m]))',
    'sum(avg_over_time(g_metric[1m]))',
    'sum(min_over_time(g_metric[1m]))',
    'sum(max_over_time(g_metric[1m]))',
    'sum(count_over_time(g_metric[1m]))',
    'sum(last_over_time(g_metric[1m]))',
    'sum(rate(g_metric[1m] offset 20s))',
    'sum(count_over_time(g_metric[1m] @ 1700000000))',
    'sum(max_over_time(g_metric[1m] @ start()))',
    'sum(last_over_time(g_metric[1m] @ end()))',
    'sum(rate(g_metric[1m]) * 2)',
    'sum(-increase(h_metric[1m]))',
    'sum(round(rate(g_metric[1m]), 0.5))',
    'sum(clamp(rate(g_metric[1m]), 0, 1))',
    'sum(abs(idelta(h_metric[1m])))',
    'sum(timestamp(rate(g_metric[1m])))',
    'sum(day_of_month(rate(g_metric[1m])))',
    'sum(rate(g_metric[1m]) > 0)',
    'sum(rate(g_metric[1m]) > bool 0)',
    'sum by (job) (rate(g_metric[1m]))',
    'topk(1, rate(g_metric[1m]))',
    'quantile(0.5, rate(g_metric[1m]))',
    'count_values("v", rate(g_metric[1m]))',
    'sum(last_over_time(h_metric[1m]))',
    'sum(count_over_time(g_metric[5m]))',
    'sum(count_over_time(g_metric[15s]))',
    'sum(last_over_time(g_metric[15s]))',
    'sum(count_over_time(g_metric[15s] offset 5s))',
  ];
  for (const source of pushed) {
    const expr = exprOf(source);
    assert.equal(index.canEvaluateDirectly(expr), true, source);
    assert.deepEqual(
      index.query(expr, evalTimeMs, bounds),
      evaluatePromql(expr, rowsSeries, evalTimeMs, bounds),
      source,
    );
  }
  assert.deepEqual(index.query(exprOf('sum(count_over_time(g_metric[1m] @ 1700000000))'), evalTimeMs, bounds), {
    kind: 'vector',
    samples: [{ labels: {}, value: 1 }],
  });
});

test('metrics index falls back to the shared evaluator for unsupported shapes', () => {
  const index = MetricsIndex.fromRows(PUSH_ROWS);
  const rowsSeries = rowsToPromqlSeries(PUSH_ROWS);
  const evalTimeMs = 1_700_000_020_000;
  const bounds = { startMs: 1_700_000_000_000, endMs: evalTimeMs };
  const fallbacks = [
    'sum(h_metric * scalar(g_metric))',
    'sum(clamp(g_metric, scalar(h_metric), 1))',
    'sum(round(h_metric, scalar(g_metric)))',
    'sum(clamp(h_metric, 0, scalar(g_metric)))',
    'quantile(scalar(g_metric), h_metric)',
    'sum(day_of_month())',
    'sum(absent_over_time(g_metric[1m]))',
    'sum(rate(g_metric[1m:20s]))',
    'sum(quantile_over_time(scalar(g_metric), g_metric[1m]))',
    'sum(predict_linear(g_metric[1m], scalar(g_metric)))',
    'rate(g_metric[1m])',
    'sum(round(rate(g_metric[1m]), scalar(h_metric)))',
    'h_metric * 2',
    'clamp(h_metric, -1, 1)',
    'sum(g_metric) + 3',
    'sum((g_metric + h_metric) * scalar(g_metric))',
    'sum(scalar(g_metric) / (g_metric + h_metric))',
    'sum(round(g_metric + h_metric, scalar(g_metric)))',
    'sum(clamp(g_metric + h_metric, scalar(g_metric), 1))',
    'sum(clamp(g_metric + h_metric, 0, scalar(g_metric)))',
    'sum(clamp_min(g_metric + h_metric, scalar(g_metric)))',
    'sum(label_replace(g_metric * scalar(h_metric), "x", "y", "job", ".*"))',
    'sum(label_join(g_metric * scalar(h_metric), "k", "-", "job"))',
    'sum(label_replace(absent_over_time(g_metric[1m]), "x", "y", "job", ".*"))',
    'sum(sort(rate(g_metric[1m:20s])))',
    'sum((g_metric or absent_over_time(g_metric[1m])) * 2)',
    'sum(label_replace(g_metric, "x", "y", "job", ".*") + scalar(h_metric))',
    'sum(sort(label_replace(g_metric, "x", "y", "job", ".*") * scalar(h_metric)))',
    'sum(timestamp(g_metric * scalar(h_metric)))',
    'sum(round(g_metric * scalar(h_metric)))',
    'sum(clamp(g_metric * scalar(h_metric), 0, 1))',
    'sum(abs(g_metric * scalar(h_metric)))',
    'sum(day_of_month(g_metric * scalar(h_metric)))',
    'sum(-(g_metric * scalar(h_metric)))',
    'sum(sort(g_metric * scalar(h_metric)))',
  ];
  for (const source of fallbacks) {
    const expr = exprOf(source);
    assert.equal(index.canEvaluateDirectly(expr), false, source);
    assert.deepEqual(
      index.query(expr, evalTimeMs, bounds),
      evaluatePromql(expr, rowsSeries, evalTimeMs, bounds),
      source,
    );
  }
});

test('metrics index pushdown matches evaluator errors for invalid parameters', () => {
  const index = MetricsIndex.fromRows(PUSH_ROWS);
  const rowsSeries = rowsToPromqlSeries(PUSH_ROWS);
  const evalTimeMs = 1_700_000_020_000;
  const bounds = { startMs: 1_700_000_000_000, endMs: evalTimeMs };
  for (const source of [
    'topk(NaN, g_metric)',
    'bottomk(1e20, g_metric)',
    'count_values("", g_metric)',
    'sum(h_metric * on(job) 2)',
    'sum((g_metric + h_metric) * on(job) 2)',
    'topk(scalar(g_metric), g_metric)',
    'sum(g_metric and 2)',
    'sum(g_metric or 2)',
    'sum(g_metric unless 2)',
  ]) {
    const expr = exprOf(source);
    const fromIndex = errorMessage(() => index.query(expr, evalTimeMs, bounds));
    const fromEvaluator = errorMessage(() => evaluatePromql(expr, rowsSeries, evalTimeMs, bounds));
    assert.equal(fromIndex, fromEvaluator, source);
  }
  for (const source of [
    'sum(g_metric + on(job) h_metric)',
    'sum(g_metric + on(job) group_left(zone) h_metric)',
    'sum(g_metric + on(zone) h_metric)',
    'sum(h_metric + on(zone) group_right() g_metric)',
    'sum(label_replace(g_metric, "job", "same", "job", ".*"))',
    'sum(label_join(g_metric, "zone", "", "job"))',
  ]) {
    const expr = exprOf(source);
    assert.equal(index.canEvaluateDirectly(expr), true, source);
    const fromIndex = errorMessage(() => index.query(expr, evalTimeMs, bounds));
    const fromEvaluator = errorMessage(() => evaluatePromql(expr, rowsSeries, evalTimeMs, bounds));
    assert.equal(fromIndex, fromEvaluator, source);
  }
  assert.throws(
    () => index.query(exprOf('sum(g_metric + on(job) h_metric)'), evalTimeMs, bounds),
    /many-to-one matching must be explicit/,
  );
  assert.throws(
    () => index.query(exprOf('sum(g_metric + on(job) group_left(zone) h_metric)'), evalTimeMs, bounds),
    /grouping labels must ensure unique matches/,
  );
  assert.throws(
    () => index.query(exprOf('sum(label_replace(g_metric, "job", "same", "job", ".*"))'), evalTimeMs, bounds),
    /same labelset/,
  );
  assert.throws(
    () => index.query(exprOf('sum(label_join(g_metric, "zone", "", "job"))'), evalTimeMs, bounds),
    /same labelset/,
  );
  assert.throws(() => index.query(exprOf('topk(NaN, g_metric)'), evalTimeMs, bounds), /Parameter value is NaN/);
  assert.throws(() => index.query(exprOf('count_values("", g_metric)'), evalTimeMs, bounds), /invalid label name ""/);
});

test('metrics index range queries evaluate pushed aggregations step by step', () => {
  const index = MetricsIndex.fromRows(PUSH_ROWS);
  const nowMs = 1_700_000_020_000;
  for (const source of [
    'topk(1, g_metric * 2)',
    'quantile(0.5, h_metric)',
    'count_values("v", round(h_metric))',
    'sum by (job) (timestamp(g_metric))',
    'bottomk(2, g_metric)',
    'sum(clamp(h_metric, 0, 1))',
    'sum(rate(g_metric[1m]))',
    'sum by (job) (increase(g_metric[1m]))',
    'topk(1, rate(g_metric[1m]))',
    'quantile(0.5, avg_over_time(g_metric[1m]))',
    'sum(g_metric + h_metric)',
    'sum by (job) (g_metric > bool h_metric)',
    'topk(1, rate(g_metric[1m]) + on(job) group_left() h_metric)',
    'count_values("v", (g_metric + h_metric) * 2)',
    'sum(g_metric and on(job) h_metric)',
    'sum by (job) (g_metric or h_metric)',
    'topk(1, g_metric unless on(job) h_metric)',
    'sum(label_replace(g_metric, "team", "core", "job", "api"))',
    'topk(1, label_join(g_metric, "key", "-", "job", "zone"))',
    'sum(sort_desc(g_metric))',
  ]) {
    assert.equal(index.canEvaluateDirectly(exprOf(source)), true, source);
    const url = new URL('http://localhost/api/v1/query_range');
    url.searchParams.set('query', source);
    url.searchParams.set('start', '1700000000');
    url.searchParams.set('end', '1700000020');
    url.searchParams.set('step', '20');
    const fromRows = runPromqlEndpoint(
      { kind: 'query_range' },
      url,
      undefined,
      () => PUSH_ROWS,
      nowMs,
    );
    const fromIndex = runPromqlEndpoint(
      { kind: 'query_range' },
      url,
      undefined,
      () => [],
      nowMs,
      () => index,
    );
    assert.equal(fromIndex.status, 200, source);
    assert.deepEqual(fromIndex, fromRows, source);
  }
});

test('metrics index pushdown rejects malformed AST shapes defensively', () => {
  const index = MetricsIndex.fromRows(PUSH_ROWS);
  const evalTimeMs = 1_700_000_020_000;
  const selector = exprOf('g_metric') as Extract<PromqlExpr, { kind: 'selector' }>;
  const number = { kind: 'number', value: 1 } as const;
  const cases: ReadonlyArray<readonly [PromqlExpr, boolean]> = [
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: { kind: 'scalar', expr: number },
        arg: selector,
        grouping: null,
      },
      false,
    ],
    [
      {
        kind: 'aggregate',
        op: 'count_values',
        param: { kind: 'scalar', expr: number },
        arg: selector,
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'topk',
        param: { kind: 'string', value: 'k' },
        arg: selector,
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        arg: { ...selector, rangeMs: 60_000 },
        param: null,
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'binary', op: '+', lhs: number, rhs: number, bool: false, matching: null },
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'topk',
        param: { kind: 'scalar', expr: { kind: 'call', func: 'vector', args: [number] } },
        arg: selector,
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'rate', args: [] },
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'quantile_over_time', args: [number] },
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'rate', args: [selector] },
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: {
          kind: 'call',
          func: 'rate',
          args: [{ ...selector, rangeMs: 60_000 }, number],
        },
        grouping: null,
      },
      false,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'abs', args: [exprOf('g_metric + h_metric'), number] },
        grouping: null,
      },
      false,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'round', args: [exprOf('g_metric + h_metric'), number, number] },
        grouping: null,
      },
      false,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'clamp', args: [exprOf('g_metric + h_metric'), number] },
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'clamp_min', args: [exprOf('g_metric + h_metric')] },
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'timestamp', args: [exprOf('g_metric + h_metric'), number] },
        grouping: null,
      },
      false,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'day_of_month', args: [exprOf('g_metric + h_metric'), number] },
        grouping: null,
      },
      false,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'call', func: 'sort', args: [selector, number] },
        grouping: null,
      },
      false,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: {
          kind: 'label_replace',
          metric: number,
          dst: 'x',
          replacement: 'y',
          src: 'job',
          regex: /.*/,
        },
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: {
          kind: 'label_join',
          metric: number,
          dst: 'x',
          separator: '-',
          srcLabels: ['job'],
        },
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'set', op: 'and', lhs: number, rhs: selector, matching: null },
        grouping: null,
      },
      true,
    ],
    [
      {
        kind: 'aggregate',
        op: 'sum',
        param: null,
        arg: { kind: 'set', op: 'or', lhs: selector, rhs: number, matching: null },
        grouping: null,
      },
      true,
    ],
  ];
  for (const [expr, throws] of cases) {
    assert.equal(index.canEvaluateDirectly(expr), false);
    if (throws) {
      assert.throws(() => index.query(expr, evalTimeMs));
    } else {
      assert.deepEqual(
        index.query(expr, evalTimeMs),
        evaluatePromql(expr, index.candidates(expr), evalTimeMs),
      );
    }
  }
});

test('metrics index keeps shared evaluator row order for mixed metric names and float sums', () => {
  const rows: readonly Row[] = [
    { name: 'm_a', value: 1e16, timestamp: '1700000020000000000', attributes: { x: '1' } },
    { name: 'm_b', value: 1, timestamp: '1700000020000000000', attributes: { z: '1' } },
    { name: 'm_c', value: -1e16, timestamp: '1700000020000000000', attributes: { y: '1' } },
  ];
  const index = MetricsIndex.fromRows(rows);
  const rowsSeries = rowsToPromqlSeries(rows);
  const evalTimeMs = 1_700_000_020_000;
  const bounds = { startMs: 1_700_000_000_000, endMs: evalTimeMs };
  for (const source of [
    'sum({__name__=~"m_a|m_b|m_c"})',
    'sum({__name__=~"m_a|m_b|m_c"} * 2)',
    'sum(round({__name__=~"m_a|m_b|m_c"}))',
    'sum(-{__name__=~"m_a|m_b|m_c"})',
    'count({__name__=~"m_a|m_b|m_c"} * 2)',
    'sum(g_metric)',
  ]) {
    const expr = exprOf(source);
    assert.equal(index.canEvaluateDirectly(expr), true, source);
    assert.deepEqual(
      index.query(expr, evalTimeMs, bounds),
      evaluatePromql(expr, rowsSeries, evalTimeMs, bounds),
      source,
    );
  }
  // Dropping `__name__` reorders the mixed-name rows, so the shared evaluator
  // accumulates (2e16, -2e16, 2) and gets 2 while the raw selector sums to 0.
  assert.deepEqual(index.query(exprOf('sum({__name__=~"m_a|m_b|m_c"})'), evalTimeMs, bounds), {
    kind: 'vector',
    samples: [{ labels: {}, value: 0 }],
  });
  assert.deepEqual(index.query(exprOf('sum({__name__=~"m_a|m_b|m_c"} * 2)'), evalTimeMs, bounds), {
    kind: 'vector',
    samples: [{ labels: {}, value: 2 }],
  });
});
