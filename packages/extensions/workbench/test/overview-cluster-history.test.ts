import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseWorkbenchOverviewHistory,
  summarizeWorkbenchClusterHistory,
  summarizeWorkbenchOverview,
  summarizeWorkbenchOverviewHistory,
  type WorkbenchClusterPeerHistory,
  type WorkbenchOverviewHistory,
  type WorkbenchOverviewHistoryQuery,
  type WorkbenchOverviewMetrics,
  type WorkbenchOverviewSample,
} from '../src/index.ts';

const EMPTY_INPUT: WorkbenchOverviewMetrics = {
  replication: null,
  storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
  http: { requests: [] },
  queries: { requests: [], rows: [] },
  extensions: null,
  runProgress: null,
};

function overviewAt(requests: number, queries: number, rows: number) {
  return summarizeWorkbenchOverview({
    ...EMPTY_INPUT,
    http: { requests: requests === 0 ? [] : [{ route: '/queries', count: requests }] },
    queries: {
      requests: queries === 0 ? [] : [{ outcome: 'ok', count: queries }],
      rows: rows === 0 ? [] : [{ rows }],
    },
  });
}

function sample(at: number, requests: number, queries: number, rows: number): WorkbenchOverviewSample {
  return { at, overview: overviewAt(requests, queries, rows) };
}

function historyOf(
  samples: readonly WorkbenchOverviewSample[],
  total = samples.length,
  dropped = 0,
  query: WorkbenchOverviewHistoryQuery = {},
): WorkbenchOverviewHistory {
  return summarizeWorkbenchOverviewHistory({ samples, total, dropped, ...query });
}

function failedPeer(peerId: string, error: string | null = 'HTTP 503'): WorkbenchClusterPeerHistory {
  return Object.freeze({
    peerId,
    ok: false,
    history: null,
    error,
    latencyMs: 12,
  });
}

function okPeer(peerId: string, history: WorkbenchOverviewHistory | null): WorkbenchClusterPeerHistory {
  return Object.freeze({ peerId, ok: true, history, error: null, latencyMs: 4 });
}

test('summarizeWorkbenchClusterHistory mirrors the local projection for a single node', () => {
  const local = historyOf([
    sample(1000, 10, 5, 1),
    sample(2000, 20, 7, 3),
    sample(3000, 20, 8, 3),
  ]);
  const cluster = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [],
    query: { limit: 60, since: null, until: null, step: null, aggregate: 'last', quantiles: 'exact', before: null },
  });
  assert.equal(cluster.scope, 'cluster');
  assert.equal(cluster.nodeId, 'node-a');
  assert.deepEqual(cluster.nodes, [
    {
      peerId: 'node-a',
      scope: 'local',
      ok: true,
      points: 3,
      total: 3,
      dropped: 0,
      error: null,
      latencyMs: 0,
    },
  ]);
  assert.deepEqual(cluster.summary, {
    nodes: 1,
    reachable: 1,
    failed: 0,
    points: 3,
    matched: 3,
    dropped: 0,
    truncated: false,
    nextBefore: null,
  });
  assert.deepEqual(cluster.query, {
    limit: 60,
    since: null,
    until: null,
    step: null,
    aggregate: 'last',
    quantiles: 'exact',
    before: null,
  });
  assert.deepEqual(cluster.points, local.points);
  assert.equal(Object.isFrozen(cluster), true);
  assert.equal(Object.isFrozen(cluster.nodes), true);
  assert.equal(Object.isFrozen(cluster.nodes[0]), true);
  assert.equal(Object.isFrozen(cluster.summary), true);
  assert.equal(Object.isFrozen(cluster.query), true);
  assert.equal(Object.isFrozen(cluster.points), true);
  assert.equal(Object.isFrozen(cluster.points[0]), true);
  assert.equal(Object.isFrozen(cluster.points[0]!.deltas), true);
  assert.equal(Object.isFrozen(cluster.points[0]!.rates), true);

  const defaulted = summarizeWorkbenchClusterHistory({ nodeId: null, local, peers: [] });
  assert.equal(defaulted.nodeId, null);
  assert.equal(defaulted.nodes[0]?.peerId, 'local');
  assert.deepEqual(defaulted.query, {
    limit: 60,
    since: null,
    until: null,
    step: null,
    aggregate: 'last',
    quantiles: 'exact',
    before: null,
  });
});

test('summarizeWorkbenchClusterHistory merges peer timelines, collapses duplicate timestamps and excludes failures', () => {
  const local = historyOf(
    [
      sample(1000, 10, 5, 1),
      sample(2000, 20, 7, 3),
      sample(2000, 20, 8, 4),
    ],
    5,
    2,
  );
  const peer = historyOf([sample(1500, 5, 2, 1), sample(2500, 8, 3, 2)], 3, 1);
  const empty = historyOf([], 0, 0);
  const peers: WorkbenchClusterPeerHistory[] = [
    okPeer('node-b', peer),
    failedPeer('node-c', 'HTTP 503'),
    okPeer('node-d', null),
    okPeer('node-e', empty),
  ];
  const cluster = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers,
  });
  assert.deepEqual(
    cluster.nodes.map((node) => [node.peerId, node.scope, node.ok, node.points, node.total, node.dropped, node.error, node.latencyMs]),
    [
      ['node-a', 'local', true, 3, 5, 2, null, 0],
      ['node-b', 'peer', true, 2, 3, 1, null, 4],
      ['node-c', 'peer', false, 0, 0, 0, 'HTTP 503', 12],
      ['node-d', 'peer', false, 0, 0, 0, null, 4],
      ['node-e', 'peer', true, 0, 0, 0, null, 4],
    ],
  );
  assert.deepEqual(cluster.summary, {
    nodes: 5,
    reachable: 3,
    failed: 2,
    points: 4,
    matched: 4,
    dropped: 3,
    truncated: true,
    nextBefore: null,
  });
  assert.deepEqual(
    cluster.points.map((point) => [
      point.at,
      point.samples,
      point.requests,
      point.queries,
      point.rows,
      point.deltas.requests,
      point.deltas.queries,
      point.deltas.rows,
      point.rates.requests,
      point.rates.queries,
      point.rates.rows,
    ]),
    [
      [1000, 1, 10, 5, 1, 0, 0, 0, 0, 0, 0],
      [1500, 1, 15, 7, 2, 5, 2, 1, 10, 4, 2],
      [2000, 2, 25, 10, 5, 10, 3, 3, 20, 6, 6],
      [2500, 1, 28, 11, 6, 3, 1, 1, 6, 2, 2],
    ],
  );

  const limited = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [okPeer('node-b', peer), failedPeer('node-c')],
    query: { limit: 2 },
  });
  assert.equal(limited.summary.matched, 4);
  assert.equal(limited.summary.points, 2);
  assert.equal(limited.summary.truncated, true);
  assert.deepEqual(
    limited.points.map((point) => [
      point.at,
      point.requests,
      point.deltas.requests,
      point.rates.requests,
      point.rates.queries,
      point.rates.rows,
    ]),
    [
      [2000, 25, 0, 0, 0, 0],
      [2500, 28, 3, 6, 2, 2],
    ],
  );

  const bounded = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [okPeer('node-b', peer)],
    query: { since: 1500, until: 2000 },
  });
  assert.equal(bounded.summary.matched, 2);
  assert.equal(bounded.summary.truncated, true);
  assert.deepEqual(
    bounded.points.map((point) => point.at),
    [1500, 2000],
  );
  assert.equal(bounded.points[0]?.samples, 1);
  assert.equal(bounded.points[0]?.queries, 2);
  assert.equal(bounded.points[1]?.samples, 2);

  const averaged = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [okPeer('node-b', peer)],
    query: { step: 1000, aggregate: 'avg' },
  });
  assert.deepEqual(averaged.query, {
    limit: 60,
    since: null,
    until: null,
    step: 1000,
    aggregate: 'avg',
    quantiles: 'exact',
    before: null,
  });
  assert.deepEqual(
    averaged.points.map((point) => [
      point.at,
      point.samples,
      point.requests,
      point.queries,
      point.rows,
      point.deltas.requests,
    ]),
    [
      [1500, 2, 12.5, 6, 1.5, 5],
      [2500, 2, 26.5, 10.5, 5.5, 13],
    ],
  );
});

test('summarizeWorkbenchClusterHistory reports source truncation and validates the query', () => {
  const local = historyOf([sample(1000, 1, 1, 1)], 2, 1);
  const truncatedPeer = historyOf([sample(2000, 2, 2, 2)], 3, 1, { limit: 1 });
  assert.equal(truncatedPeer.truncated, true);
  const merged = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [okPeer('node-b', truncatedPeer)],
  });
  assert.equal(merged.summary.truncated, true);
  assert.equal(merged.summary.matched, 2);

  const plainLocal = historyOf([sample(1000, 1, 1, 1), sample(2000, 2, 2, 2)], 2, 0);
  const plain = summarizeWorkbenchClusterHistory({ nodeId: null, local: plainLocal, peers: [] });
  assert.equal(plain.summary.truncated, false);
  const cut = summarizeWorkbenchClusterHistory({
    nodeId: null,
    local: plainLocal,
    peers: [],
    query: { limit: 1 },
  });
  assert.equal(cut.summary.matched, 2);
  assert.equal(cut.summary.truncated, true);

  const sameA = historyOf([sample(1000, 1, 1, 1)]);
  const sameB = okPeer('node-b', historyOf([sample(1000, 2, 2, 2)]));
  const together = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local: sameA,
    peers: [sameB],
  });
  assert.equal(together.summary.matched, 1);
  assert.equal(together.points.length, 1);
  assert.equal(together.points[0]?.requests, 3);
  assert.equal(together.points[0]?.samples, 2);

  const cases: Array<[WorkbenchOverviewHistoryQuery, RegExp]> = [
    [{ limit: 0 }, /limit must be an integer between 1 and 500/],
    [{ limit: 501 }, /limit must be an integer between 1 and 500/],
    [{ limit: 1.5 }, /limit must be an integer between 1 and 500/],
    [{ since: 2000, until: 1000 }, /since must not be greater than until/],
    [{ step: 0 }, /step must be an integer between 1 and 86400000/],
    [{ step: 86_400_001 }, /step must be an integer between 1 and 86400000/],
    [{ step: 1.5 }, /step must be an integer between 1 and 86400000/],
    [{ aggregate: 'median' as never }, /aggregate must be one of/],
  ];
  for (const [query, pattern] of cases) {
    assert.throws(
      () => summarizeWorkbenchClusterHistory({ nodeId: null, local, peers: [], query }),
      (error: unknown) => error instanceof RangeError && pattern.test(error.message),
    );
  }
  const p95 = summarizeWorkbenchClusterHistory({
    nodeId: null,
    local,
    peers: [],
    query: { aggregate: 'p95', step: 1000 },
  });
  assert.equal(p95.query.aggregate, 'p95');
});

test('parseWorkbenchOverviewHistory validates, freezes and round-trips history documents', () => {
  const stepped = historyOf(
    [sample(1000, 10, 5, 1), sample(2000, 20, 7, 3), sample(2000, 20, 8, 4)],
    3,
    0,
    { limit: 5, since: 1000, until: 2000, step: 1000, aggregate: 'p95' },
  );
  assert.equal(stepped.points.length, 2);
  const parsed = parseWorkbenchOverviewHistory(stepped);
  assert.notEqual(parsed, null);
  assert.deepEqual(parsed, stepped);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed!.query), true);
  assert.equal(Object.isFrozen(parsed!.points), true);
  assert.equal(Object.isFrozen(parsed!.points[0]), true);
  assert.equal(Object.isFrozen(parsed!.points[0]!.deltas), true);
  assert.equal(Object.isFrozen(parsed!.points[0]!.rates), true);
  assert.deepEqual(parseWorkbenchOverviewHistory({ ...structuredClone(stepped), extra: 'ignored' }), stepped);

  const emptyDoc = historyOf([], 0, 0);
  assert.deepEqual(parseWorkbenchOverviewHistory(emptyDoc), emptyDoc);
  assert.equal(parseWorkbenchOverviewHistory({ ...emptyDoc, nextBefore: 1000 }), null);
  const pagedDoc = historyOf(
    [sample(1000, 1, 1, 1), sample(2000, 2, 2, 2), sample(3000, 3, 3, 3)],
    3,
    0,
    { limit: 1 },
  );
  assert.equal(pagedDoc.nextBefore, 3000);
  assert.deepEqual(parseWorkbenchOverviewHistory(pagedDoc), pagedDoc);
  const legacy = structuredClone(pagedDoc) as unknown as Record<string, unknown>;
  delete legacy['nextBefore'];
  delete (legacy['query'] as Record<string, unknown>)['before'];
  const parsedLegacy = parseWorkbenchOverviewHistory(legacy);
  assert.equal(parsedLegacy?.nextBefore, null);
  assert.equal(parsedLegacy?.query.before, null);
  const sinceOnly = historyOf([sample(1000, 1, 1, 1), sample(2000, 2, 2, 2)], 2, 0, {
    since: 1000,
  });
  assert.deepEqual(parseWorkbenchOverviewHistory(sinceOnly), sinceOnly);

  const rawBase = historyOf(
    [sample(1000, 10, 5, 1), sample(2000, 20, 7, 3), sample(3000, 20, 8, 4)],
    3,
    0,
    { limit: 5 },
  );
  assert.equal(rawBase.points.length, 3);
  const point = (doc: Record<string, unknown>, index: number): Record<string, unknown> =>
    (doc['points'] as Record<string, unknown>[])[index]!;
  const queryOf = (doc: Record<string, unknown>): Record<string, unknown> =>
    doc['query'] as Record<string, unknown>;
  const mutations: Array<(doc: Record<string, unknown>) => void> = [
    (doc) => {
      doc['total'] = 'x';
    },
    (doc) => {
      doc['total'] = -1;
    },
    (doc) => {
      doc['dropped'] = 1.5;
    },
    (doc) => {
      doc['dropped'] = 4;
    },
    (doc) => {
      doc['total'] = 2;
    },
    (doc) => {
      doc['matched'] = 2;
    },
    (doc) => {
      doc['truncated'] = 'no';
    },
    (doc) => {
      doc['query'] = null;
    },
    (doc) => {
      queryOf(doc)['limit'] = 0;
    },
    (doc) => {
      queryOf(doc)['limit'] = 501;
    },
    (doc) => {
      queryOf(doc)['since'] = 'bad';
    },
    (doc) => {
      queryOf(doc)['until'] = -1;
    },
    (doc) => {
      queryOf(doc)['since'] = 4000;
      queryOf(doc)['until'] = 2000;
    },
    (doc) => {
      queryOf(doc)['step'] = 0;
    },
    (doc) => {
      queryOf(doc)['step'] = 86_400_001;
    },
    (doc) => {
      queryOf(doc)['step'] = 1.5;
    },
    (doc) => {
      queryOf(doc)['aggregate'] = 'median';
    },
    (doc) => {
      queryOf(doc)['aggregate'] = 7;
    },
    (doc) => {
      doc['points'] = {};
    },
    (doc) => {
      queryOf(doc)['limit'] = 2;
    },
    (doc) => {
      doc['points'] = ['bad'];
    },
    (doc) => {
      point(doc, 0)['at'] = -1;
    },
    (doc) => {
      point(doc, 1)['at'] = 500;
    },
    (doc) => {
      point(doc, 0)['samples'] = 0;
    },
    (doc) => {
      point(doc, 0)['requests'] = 'x';
    },
    (doc) => {
      point(doc, 0)['queries'] = -1;
    },
    (doc) => {
      point(doc, 0)['rows'] = Number.NaN;
    },
    (doc) => {
      point(doc, 0)['errors'] = Number.POSITIVE_INFINITY;
    },
    (doc) => {
      point(doc, 0)['pendingApprovals'] = 'x';
    },
    (doc) => {
      point(doc, 0)['deltas'] = null;
    },
    (doc) => {
      (point(doc, 0)['deltas'] as Record<string, unknown>)['requests'] = -1;
    },
    (doc) => {
      (point(doc, 0)['deltas'] as Record<string, unknown>)['queries'] = 1.5;
    },
    (doc) => {
      (point(doc, 0)['deltas'] as Record<string, unknown>)['rows'] = 'x';
    },
    (doc) => {
      point(doc, 0)['rates'] = null;
    },
    (doc) => {
      (point(doc, 0)['rates'] as Record<string, unknown>)['requests'] = 'x';
    },
    (doc) => {
      (point(doc, 0)['rates'] as Record<string, unknown>)['queries'] = -1;
    },
    (doc) => {
      (point(doc, 0)['rates'] as Record<string, unknown>)['rows'] = Number.NaN;
    },
    (doc) => {
      doc['nextBefore'] = -1;
    },
    (doc) => {
      doc['nextBefore'] = 2500;
    },
    (doc) => {
      queryOf(doc)['before'] = 'bad';
    },
  ];
  for (const mutate of mutations) {
    const doc = structuredClone(rawBase) as unknown as Record<string, unknown>;
    mutate(doc);
    assert.equal(parseWorkbenchOverviewHistory(doc), null, mutate.toString());
  }
  assert.equal(parseWorkbenchOverviewHistory(null), null);
  assert.equal(parseWorkbenchOverviewHistory([]), null);
  assert.equal(parseWorkbenchOverviewHistory('x'), null);
});

test('summarizeWorkbenchClusterHistory pages merged points with before and reports nextBefore', () => {
  const local = historyOf(
    [
      sample(1000, 10, 5, 1),
      sample(2000, 20, 7, 3),
      sample(3000, 20, 8, 3),
      sample(4000, 25, 9, 4),
    ],
    4,
    0,
    { limit: 4 },
  );
  const peer = historyOf([sample(2500, 5, 1, 1)], 1, 0, { limit: 1 });
  const merged = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [okPeer('node-b', peer)],
    query: { limit: 2 },
  });
  assert.deepEqual(merged.points.map((point) => point.at), [3000, 4000]);
  assert.equal(merged.summary.matched, 5);
  assert.equal(merged.summary.nextBefore, 3000);
  assert.equal(merged.summary.truncated, true);

  const second = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [okPeer('node-b', peer)],
    query: { limit: 2, before: merged.summary.nextBefore! },
  });
  assert.deepEqual(second.points.map((point) => point.at), [2000, 2500]);
  assert.equal(second.summary.matched, 5);
  assert.equal(second.summary.nextBefore, 2000);
  assert.equal(second.query.before, 3000);

  const last = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [okPeer('node-b', peer)],
    query: { limit: 2, before: second.summary.nextBefore! },
  });
  assert.deepEqual(last.points.map((point) => point.at), [1000]);
  assert.equal(last.summary.nextBefore, null);

  assert.throws(
    () => summarizeWorkbenchClusterHistory({ nodeId: null, local, peers: [], query: { before: -1 } }),
    (error: unknown) => error instanceof RangeError,
  );
});

test('summarizeWorkbenchClusterHistory evaluates bucket percentiles through a DDSketch', () => {
  const local = historyOf([
    sample(1100, 10, 2, 1),
    sample(1200, 30, 6, 4),
    sample(2100, 50, 5, 2),
  ]);
  const peer = historyOf([
    sample(1300, 20, 4, 3),
    sample(1400, 40, 8, 6),
    sample(2200, 60, 7, 1),
  ]);
  const base = {
    nodeId: 'node-a',
    local,
    peers: [okPeer('node-b', peer)],
    query: { step: 1000, aggregate: 'p95' as const },
  };
  const exact = summarizeWorkbenchClusterHistory(base);
  const sketch = summarizeWorkbenchClusterHistory({
    ...base,
    query: { ...base.query, quantiles: 'sketch' },
  });
  assert.equal(sketch.query.quantiles, 'sketch');
  assert.equal(sketch.points.length, exact.points.length);
  for (let index = 0; index < exact.points.length; index += 1) {
    const expected = exact.points[index]!;
    const actual = sketch.points[index]!;
    assert.equal(actual.at, expected.at);
    for (const gauge of ['requests', 'queries', 'rows', 'errors', 'pendingApprovals'] as const) {
      const reference = expected[gauge];
      const estimate = actual[gauge];
      if (reference === 0) assert.equal(estimate, 0);
      else {
        assert.ok(
          Math.abs(estimate - reference) / reference <= 0.01 + 1e-12,
          `${gauge} bucket ${index}: estimate ${estimate} reference ${reference}`,
        );
      }
    }
  }
});

test('parseWorkbenchOverviewHistory defaults quantiles to exact and rejects unknown strategies', () => {
  const paged = historyOf(
    [sample(1000, 1, 1, 1), sample(2000, 2, 2, 2), sample(3000, 3, 3, 3)],
    3,
    0,
    { limit: 1 },
  );
  const legacy = structuredClone(paged) as unknown as Record<string, unknown>;
  delete (legacy['query'] as Record<string, unknown>)['quantiles'];
  const parsedLegacy = parseWorkbenchOverviewHistory(legacy);
  assert.equal(parsedLegacy?.query.quantiles, 'exact');
  assert.equal(parseWorkbenchOverviewHistory(paged)?.query.quantiles, 'exact');

  const sketched = historyOf(
    [sample(1100, 10, 2, 1), sample(1200, 30, 6, 4)],
    2,
    0,
    { step: 1000, aggregate: 'p95', quantiles: 'sketch' },
  );
  assert.equal(parseWorkbenchOverviewHistory(sketched)?.query.quantiles, 'sketch');

  for (const quantiles of ['median', 7, null]) {
    const malformed = structuredClone(sketched) as unknown as Record<string, unknown>;
    (malformed['query'] as Record<string, unknown>)['quantiles'] = quantiles;
    assert.equal(parseWorkbenchOverviewHistory(malformed), null);
  }
});

test('summarizeWorkbenchClusterHistory does not report truncation for a bounded before query', () => {
  const samples = [
    sample(1000, 1, 1, 1),
    sample(2000, 2, 2, 2),
    sample(3000, 3, 3, 3),
    sample(4000, 4, 4, 4),
  ];
  const local = historyOf(samples, 4, 0, { before: 3000, limit: 10 });
  assert.equal(local.truncated, true);
  assert.equal(local.nextBefore, null);
  const cluster = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [],
    query: { before: 3000, limit: 10 },
  });
  assert.equal(cluster.summary.matched, 2);
  assert.equal(cluster.summary.truncated, false);
  assert.equal(cluster.summary.nextBefore, null);

  const legacyPeer = {
    ...historyOf([sample(1000, 1, 1, 1)], 3, 2),
    truncated: true,
    nextBefore: null,
  } as WorkbenchOverviewHistory;
  const legacy = summarizeWorkbenchClusterHistory({
    nodeId: 'node-a',
    local: historyOf([sample(1000, 1, 1, 1)], 1, 0),
    peers: [okPeer('node-b', legacyPeer)],
  });
  assert.equal(legacy.summary.truncated, true);
});
