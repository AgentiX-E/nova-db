import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  createWorkbenchGateway,
  parseWorkbenchOverview,
  summarizeWorkbenchClusterHistory,
  summarizeWorkbenchClusterOverview,
  summarizeWorkbenchOverview,
  summarizeWorkbenchOverviewHistory,
  workbenchOverviewHistoryPercentile,
  WORKBENCH_OVERVIEW_HISTORY_PERCENTILES,
  type WorkbenchClusterHistory,
  type WorkbenchClusterOverview,
  type WorkbenchGatewayHost,
  type WorkbenchHttpReply,
  type WorkbenchOverviewHistory,
  type WorkbenchOverviewHistoryQuery,
  type WorkbenchOverviewMetrics,
  type WorkbenchOverviewSample,
} from '../src/index.ts';

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
    overview: { sampleIntervalMs: 0, maxSamples: 120, persistence: false },
    copy: { availableLocales: ['en'], defaultLocale: 'en', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: false,
  };
}

const EMPTY_INPUT: WorkbenchOverviewMetrics = {
  replication: null,
  storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
  http: { requests: [] },
  queries: { requests: [], rows: [] },
  extensions: null,
  runProgress: null,
};

test('summarizeWorkbenchOverview projects every metrics section and counts synchronizer states', () => {
  const input: WorkbenchOverviewMetrics = {
    replication: {
      nodeId: 'node-a',
      replication: { records: 2, bytes: 30, conflicts: 1 },
      sync: {
        peers: [
          { state: 'healthy' },
          { state: 'healthy' },
          { state: 'degraded' },
          { state: 'down' },
          { state: 'unknown' },
        ],
      },
      directory: { configured: 2, discovered: 5, stale: true },
    },
    storageEvents: { activeStreams: 1, openedStreams: 4, droppedFrames: 2 },
    http: {
      requests: [
        { route: '/queries', count: 3 },
        { route: '/metrics', count: 2 },
      ],
    },
    queries: {
      requests: [
        { outcome: 'ok', count: 4 },
        { outcome: 'error', count: 1 },
        { outcome: 'other', count: 2 },
      ],
      rows: [{ rows: 10 }, { rows: 5 }],
    },
    extensions: {
      slots: [{ slotId: 'a' }, { slotId: 'b' }],
      approvals: { total: 7, pending: 2 },
    },
    runProgress: {
      runs: { running: 1, succeeded: 2, failed: 3, cancelled: 4 },
      events: 12,
    },
  };
  const summary = summarizeWorkbenchOverview(input);
  assert.deepEqual(summary, {
    replication: {
      configured: true,
      nodeId: 'node-a',
      records: 2,
      bytes: 30,
      conflicts: 1,
      sync: { configured: true, peers: 5, healthy: 2, degraded: 1, down: 2 },
      directory: { configured: true, seeds: 2, discovered: 5, stale: true },
    },
    requests: { total: 5, routes: 2 },
    queries: { total: 7, ok: 4, error: 1, rows: 15 },
    extensions: { configured: true, slots: 2, approvalsTotal: 7, approvalsPending: 2 },
    storage: { activeStreams: 1, openedStreams: 4, droppedFrames: 2 },
    runs: { configured: true, running: 1, succeeded: 2, failed: 3, cancelled: 4, events: 12 },
  });
  assert.equal(Object.isFrozen(summary), true);
  assert.equal(Object.isFrozen(summary.replication), true);
  assert.equal(Object.isFrozen(summary.replication.sync), true);
  assert.equal(Object.isFrozen(summary.replication.directory), true);
  assert.equal(Object.isFrozen(summary.requests), true);
  assert.equal(Object.isFrozen(summary.queries), true);
  assert.equal(Object.isFrozen(summary.extensions), true);
  assert.equal(Object.isFrozen(summary.storage), true);
  assert.equal(Object.isFrozen(summary.runs), true);
});

test('summarizeWorkbenchOverview keeps unconfigured sections empty and not configured', () => {
  const summary = summarizeWorkbenchOverview(EMPTY_INPUT);
  assert.deepEqual(summary, {
    replication: {
      configured: false,
      nodeId: null,
      records: 0,
      bytes: 0,
      conflicts: 0,
      sync: { configured: false, peers: 0, healthy: 0, degraded: 0, down: 0 },
      directory: { configured: false, seeds: 0, discovered: 0, stale: false },
    },
    requests: { total: 0, routes: 0 },
    queries: { total: 0, ok: 0, error: 0, rows: 0 },
    extensions: { configured: false, slots: 0, approvalsTotal: 0, approvalsPending: 0 },
    storage: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
    runs: { configured: false, running: 0, succeeded: 0, failed: 0, cancelled: 0, events: 0 },
  });
  assert.equal(Object.isFrozen(summary), true);
  assert.equal(Object.isFrozen(summary.replication), true);
  assert.equal(Object.isFrozen(summary.replication.sync), true);
  assert.equal(Object.isFrozen(summary.replication.directory), true);
});

test('summarizeWorkbenchOverview reports missing synchronizer and fresh directory independently', () => {
  const summary = summarizeWorkbenchOverview({
    ...EMPTY_INPUT,
    replication: {
      nodeId: 'node-b',
      replication: { records: 1, bytes: 9, conflicts: 0 },
      sync: null,
      directory: { configured: 0, discovered: 0, stale: false },
    },
  });
  assert.deepEqual(summary.replication, {
    configured: true,
    nodeId: 'node-b',
    records: 1,
    bytes: 9,
    conflicts: 0,
    sync: { configured: false, peers: 0, healthy: 0, degraded: 0, down: 0 },
    directory: { configured: true, seeds: 0, discovered: 0, stale: false },
  });
});

async function routeReply(
  options: {
    readonly overview?: () => WorkbenchOverviewMetrics;
    readonly clusterOverview?: () => Promise<WorkbenchClusterOverview> | WorkbenchClusterOverview;
    readonly clusterHistory?: (
      query: WorkbenchOverviewHistoryQuery,
    ) => Promise<WorkbenchClusterHistory> | WorkbenchClusterHistory;
    readonly overviewHistory?: (query: WorkbenchOverviewHistoryQuery) => WorkbenchOverviewHistory;
  },
  pattern: string,
  url?: string,
): Promise<{ reply: WorkbenchHttpReply; applied: number }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-overview-'));
  try {
    const gateway = createWorkbenchGateway({
      workbench: workbenchConfig(),
      dataDir,
      ...(options.overview === undefined ? {} : { overview: options.overview }),
      ...(options.clusterOverview === undefined ? {} : { clusterOverview: options.clusterOverview }),
      ...(options.clusterHistory === undefined ? {} : { clusterHistory: options.clusterHistory }),
      ...(options.overviewHistory === undefined ? {} : { overviewHistory: options.overviewHistory }),
    });
    const routes: {
      pattern: string;
      handler: (params: Record<string, string>, ctx: never) => WorkbenchHttpReply | Promise<WorkbenchHttpReply>;
    }[] = [];
    const host: WorkbenchGatewayHost = {
      add(method, routePattern, handler) {
        routes.push({ pattern: routePattern, handler: handler as never });
      },
      addStaticAsset() {},
      engine: { query: () => ({ results: { rows: [] } }) },
      lsn: () => 7,
    };
    gateway.register(host);
    const route = routes.find((candidate) => candidate.pattern === pattern);
    assert.ok(route !== undefined, `missing route ${pattern}`);
    const ctx = url === undefined ? ({} as never) : ({ url: new URL(url, 'http://localhost') } as never);
    const reply = await route.handler({}, ctx);
    return { reply, applied: 7 };
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('Workbench cluster overview history route validates query bounds and awaits the source', async () => {
  const absent = await routeReply(
    {},
    '/workbench/overview/history/cluster',
    '/workbench/overview/history/cluster',
  );
  assert.equal(absent.reply.status, 200);
  assert.deepEqual(absent.reply, { status: 200, results: null, applied: 7 });

  const summaries = [sample(1000, 1, 0, 0), sample(2000, 3, 2, 5), sample(3000, 3, 3, 5)];
  const queries: WorkbenchOverviewHistoryQuery[] = [];
  const clusterHistory = (
    query: WorkbenchOverviewHistoryQuery,
  ): Promise<WorkbenchClusterHistory> => {
    queries.push(query);
    const local = summarizeWorkbenchOverviewHistory({
      samples: summaries,
      total: summaries.length,
      dropped: 0,
    });
    return Promise.resolve(
      summarizeWorkbenchClusterHistory({
        nodeId: 'node-a',
        local,
        peers: [
          Object.freeze({
            peerId: 'node-b',
            ok: false,
            history: null,
            error: 'HTTP 503',
            latencyMs: 2,
          }),
        ],
        query,
      }),
    );
  };
  const replied = await routeReply(
    { clusterHistory },
    '/workbench/overview/history/cluster',
    '/workbench/overview/history/cluster?limit=5&step=1000&aggregate=p95&since=1000&until=3000',
  );
  assert.equal(replied.reply.status, 200);
  assert.deepEqual(queries[0], {
    limit: 5,
    since: 1000,
    until: 3000,
    step: 1000,
    aggregate: 'p95',
    quantiles: 'exact',
    before: null,
  });
  const results = (replied.reply as { results: WorkbenchClusterHistory }).results;
  assert.equal(results.scope, 'cluster');
  assert.equal(results.nodeId, 'node-a');
  assert.equal(results.nodes.length, 2);
  assert.equal(results.summary.reachable, 1);
  assert.equal(results.summary.failed, 1);
  assert.equal(results.query.aggregate, 'p95');

  const paged = await routeReply(
    { clusterHistory },
    '/workbench/overview/history/cluster',
    '/workbench/overview/history/cluster?limit=1&before=2000',
  );
  assert.equal(paged.reply.status, 200);
  assert.equal(queries[1]?.before, 2000);
  const pagedResults = (paged.reply as { results: WorkbenchClusterHistory }).results;
  assert.deepEqual(pagedResults.points.map((point) => point.at), [1000]);
  assert.equal(pagedResults.summary.nextBefore, null);

  for (const [url, code] of [
    ['/workbench/overview/history/cluster?limit=0', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history/cluster?aggregate=median', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history/cluster?since=2000&until=1000', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history/cluster?before=abc', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history/cluster?foo=1', 'E_VALIDATION_FAILED'],
  ] as const) {
    await assert.rejects(
      () => routeReply({ clusterHistory }, '/workbench/overview/history/cluster', url),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, code);
        return true;
      },
    );
  }
});

test('Workbench overview route returns null without a metrics source', async () => {
  const { reply, applied } = await routeReply({}, '/workbench/overview');
  assert.equal(applied, 7);
  assert.deepEqual(reply, { status: 200, results: null, applied: 7 });
});

test('Workbench overview route projects the injected metrics source', async () => {
  const { reply } = await routeReply({ overview: () => EMPTY_INPUT }, '/workbench/overview');
  assert.equal(reply.status, 200);
  assert.deepEqual((reply as { results: unknown }).results, summarizeWorkbenchOverview(EMPTY_INPUT));
});

test('parseWorkbenchOverview round-trips a frozen overview and rejects malformed documents', () => {
  const input: WorkbenchOverviewMetrics = {
    replication: {
      nodeId: 'node-a',
      replication: { records: 2, bytes: 30, conflicts: 1 },
      sync: { peers: [{ state: 'healthy' }, { state: 'degraded' }] },
      directory: { configured: 1, discovered: 2, stale: false },
    },
    storageEvents: { activeStreams: 1, openedStreams: 4, droppedFrames: 2 },
    http: { requests: [{ route: '/queries', count: 3 }] },
    queries: { requests: [{ outcome: 'ok', count: 4 }], rows: [{ rows: 5 }] },
    extensions: { slots: [{ slotId: 'a' }], approvals: { total: 2, pending: 1 } },
    runProgress: { runs: { running: 1, succeeded: 2, failed: 0, cancelled: 1 }, events: 7 },
  };
  const summary = summarizeWorkbenchOverview(input);
  const parsed = parseWorkbenchOverview(JSON.parse(JSON.stringify(summary)) as unknown);
  assert.deepEqual(parsed, summary);
  assert.equal(parsed === null ? false : Object.isFrozen(parsed), true);
  assert.equal(parsed === null ? false : Object.isFrozen(parsed.replication), true);
  assert.equal(parsed === null ? false : Object.isFrozen(parsed.replication.sync), true);
  assert.equal(parsed === null ? false : Object.isFrozen(parsed.replication.directory), true);
  assert.equal(parsed === null ? false : Object.isFrozen(parsed.requests), true);
  assert.equal(parsed === null ? false : Object.isFrozen(parsed.queries), true);
  assert.equal(parsed === null ? false : Object.isFrozen(parsed.extensions), true);
  assert.equal(parsed === null ? false : Object.isFrozen(parsed.storage), true);
  assert.equal(parsed === null ? false : Object.isFrozen(parsed.runs), true);

  const parsedEmpty = parseWorkbenchOverview(JSON.parse(JSON.stringify(summarizeWorkbenchOverview(EMPTY_INPUT))) as unknown);
  assert.deepEqual(parsedEmpty, summarizeWorkbenchOverview(EMPTY_INPUT));

  for (const candidate of [null, [], 'overview', 42]) {
    assert.equal(parseWorkbenchOverview(candidate), null);
  }
  for (const candidate of [
    { ...summary, replication: null },
    { ...summary, replication: { ...summary.replication, configured: 'yes' } },
    { ...summary, replication: { ...summary.replication, nodeId: 9 } },
    { ...summary, replication: { ...summary.replication, records: -1 } },
    { ...summary, replication: { ...summary.replication, bytes: 1.5 } },
    { ...summary, replication: { ...summary.replication, sync: [] } },
    { ...summary, replication: { ...summary.replication, sync: { ...summary.replication.sync, peers: '2' } } },
    { ...summary, replication: { ...summary.replication, directory: null } },
    { ...summary, requests: { total: 1, routes: 1.5 } },
    { ...summary, queries: { total: 1, ok: 0, error: 0, rows: '5' } },
    { ...summary, extensions: { ...summary.extensions, approvalsPending: true } },
    { ...summary, storage: { ...summary.storage, droppedFrames: -1 } },
    { ...summary, runs: { ...summary.runs, configured: 1 } },
  ]) {
    assert.equal(parseWorkbenchOverview(candidate), null);
  }
});

test('summarizeWorkbenchClusterOverview sums reachable node-local counters and preserves failures', () => {
  const local = summarizeWorkbenchOverview({
    ...EMPTY_INPUT,
    replication: {
      nodeId: 'node-a',
      replication: { records: 2, bytes: 20, conflicts: 0 },
      sync: { peers: [{ state: 'healthy' }] },
      directory: null,
    },
    http: { requests: [{ route: '/queries', count: 2 }] },
    queries: { requests: [{ outcome: 'ok', count: 2 }], rows: [{ rows: 3 }] },
    storageEvents: { activeStreams: 1, openedStreams: 2, droppedFrames: 0 },
    extensions: { slots: [{ slotId: 'a' }], approvals: { total: 1, pending: 1 } },
    runProgress: { runs: { running: 1, succeeded: 1, failed: 0, cancelled: 0 }, events: 2 },
  });
  const peerOk = summarizeWorkbenchOverview({
    ...EMPTY_INPUT,
    http: { requests: [{ route: '/queries', count: 4 }, { route: '/metrics', count: 1 }] },
    queries: {
      requests: [{ outcome: 'ok', count: 5 }, { outcome: 'error', count: 1 }],
      rows: [{ rows: 7 }],
    },
    storageEvents: { activeStreams: 2, openedStreams: 3, droppedFrames: 1 },
    extensions: { slots: [{ slotId: 'a' }, { slotId: 'b' }], approvals: { total: 2, pending: 0 } },
    runProgress: { runs: { running: 0, succeeded: 2, failed: 1, cancelled: 2 }, events: 5 },
  });
  const peers = [
    { peerId: 'node-b', ok: true, overview: peerOk, error: null, latencyMs: 4 },
    { peerId: 'node-c', ok: false, overview: null, error: 'HTTP 503', latencyMs: 8 },
    { peerId: 'node-d', ok: true, overview: null, error: null, latencyMs: 2 },
  ];
  const cluster = summarizeWorkbenchClusterOverview(local, 'node-a', peers);
  assert.equal(cluster.scope, 'cluster');
  assert.equal(cluster.nodeId, 'node-a');
  assert.equal(cluster.local, local);
  assert.deepEqual(cluster.peers, peers);
  assert.deepEqual(cluster.summary, {
    nodes: 4,
    reachable: 2,
    requests: 7,
    queries: { total: 8, ok: 7, error: 1, rows: 10 },
    extensions: { slots: 3, approvalsTotal: 3, approvalsPending: 1 },
    storage: { activeStreams: 3, openedStreams: 5, droppedFrames: 1 },
    runs: { running: 1, succeeded: 3, failed: 1, cancelled: 2, events: 7 },
  });
  assert.equal(Object.isFrozen(cluster), true);
  assert.equal(Object.isFrozen(cluster.peers), true);
  assert.equal(Object.isFrozen(cluster.summary), true);
  assert.equal(Object.isFrozen(cluster.summary.queries), true);
  assert.equal(Object.isFrozen(cluster.summary.extensions), true);
  assert.equal(Object.isFrozen(cluster.summary.storage), true);
  assert.equal(Object.isFrozen(cluster.summary.runs), true);

  const single = summarizeWorkbenchClusterOverview(local, null, []);
  assert.equal(single.nodeId, null);
  assert.equal(single.summary.nodes, 1);
  assert.equal(single.summary.reachable, 1);
  assert.equal(single.summary.requests, 2);
  assert.deepEqual(single.peers, []);
});

test('Workbench cluster overview route returns null without a source and awaits an injected source', async () => {
  const absent = await routeReply({}, '/workbench/overview/cluster');
  assert.equal(absent.reply.status, 200);
  assert.deepEqual(absent.reply, { status: 200, results: null, applied: 7 });

  const local = summarizeWorkbenchOverview(EMPTY_INPUT);
  const expected = summarizeWorkbenchClusterOverview(local, 'node-a', []);
  const present = await routeReply(
    { clusterOverview: async () => expected },
    '/workbench/overview/cluster',
  );
  assert.equal(present.reply.status, 200);
  assert.deepEqual((present.reply as { results: unknown }).results, expected);
});


function overviewAt(requests: number, queries: number, rows: number, errors: number, pending: number) {
  return summarizeWorkbenchOverview({
    ...EMPTY_INPUT,
    http: { requests: requests === 0 ? [] : [{ route: '/queries', count: requests }] },
    queries: {
      requests:
        queries === 0 && errors === 0
          ? []
          : [
              { outcome: 'ok', count: queries },
              ...(errors === 0 ? [] : [{ outcome: 'error', count: errors }]),
            ],
      rows: rows === 0 ? [] : [{ rows }],
    },
    extensions: {
      slots: [],
      approvals: { total: pending, pending },
    },
  });
}

function sample(at: number, requests: number, queries: number, rows: number, errors = 0, pending = 0): WorkbenchOverviewSample {
  return { at, overview: overviewAt(requests, queries, rows, errors, pending) };
}

test('summarizeWorkbenchOverviewHistory filters, bounds and clamps deltas across counter resets', () => {
  const samples = [
    sample(1000, 10, 5, 1),
    sample(2000, 15, 7, 4, 1, 2),
    sample(3000, 12, 8, 4, 1, 3),
    sample(4000, 20, 9, 6, 2, 0),
  ];
  const full = summarizeWorkbenchOverviewHistory({ samples, total: 4, dropped: 0 });
  assert.equal(Object.isFrozen(full), true);
  assert.equal(Object.isFrozen(full.query), true);
  assert.equal(Object.isFrozen(full.points), true);
  assert.equal(full.total, 4);
  assert.equal(full.dropped, 0);
  assert.equal(full.matched, 4);
  assert.equal(full.truncated, false);
  assert.deepEqual(full.query, { limit: 60, since: null, until: null, step: null, aggregate: 'last', quantiles: 'exact', before: null });
  assert.deepEqual(
    full.points.map((point) => ({
      at: point.at,
      requests: point.requests,
      queries: point.queries,
      rows: point.rows,
      errors: point.errors,
      pendingApprovals: point.pendingApprovals,
      deltas: point.deltas,
    })),
    [
      { at: 1000, requests: 10, queries: 5, rows: 1, errors: 0, pendingApprovals: 0, deltas: { requests: 0, queries: 0, rows: 0 } },
      { at: 2000, requests: 15, queries: 8, rows: 4, errors: 1, pendingApprovals: 2, deltas: { requests: 5, queries: 3, rows: 3 } },
      { at: 3000, requests: 12, queries: 9, rows: 4, errors: 1, pendingApprovals: 3, deltas: { requests: 0, queries: 1, rows: 0 } },
      { at: 4000, requests: 20, queries: 11, rows: 6, errors: 2, pendingApprovals: 0, deltas: { requests: 8, queries: 2, rows: 2 } },
    ],
  );
  for (const point of full.points) {
    assert.equal(Object.isFrozen(point), true);
    assert.equal(Object.isFrozen(point.deltas), true);
  }

  const bounded = summarizeWorkbenchOverviewHistory({
    samples,
    total: 9,
    dropped: 5,
    limit: 1,
    since: 2000,
    until: 3000,
  });
  assert.equal(bounded.total, 9);
  assert.equal(bounded.dropped, 5);
  assert.equal(bounded.matched, 2);
  assert.equal(bounded.truncated, true);
  assert.deepEqual(bounded.query, { limit: 1, since: 2000, until: 3000, step: null, aggregate: 'last', quantiles: 'exact', before: null });
  assert.deepEqual(bounded.points.map((point) => point.at), [3000]);
  assert.deepEqual(bounded.points[0]?.deltas, { requests: 0, queries: 0, rows: 0 });

  const empty = summarizeWorkbenchOverviewHistory({
    samples,
    total: 4,
    dropped: 0,
    since: 5000,
    until: 6000,
  });
  assert.deepEqual(empty.points, []);
  assert.equal(empty.matched, 0);
  assert.equal(empty.truncated, true);
});

test('summarizeWorkbenchOverviewHistory aggregates points into fixed buckets when step is set', () => {
  const samples = [
    sample(1500, 10, 5, 1),
    sample(1900, 12, 7, 4),
    sample(2500, 15, 9, 5),
    sample(2600, 16, 10, 6),
    sample(3900, 20, 12, 6),
  ];
  const aggregated = summarizeWorkbenchOverviewHistory({
    samples,
    total: 5,
    dropped: 0,
    step: 1000,
  });
  assert.equal(Object.isFrozen(aggregated), true);
  assert.equal(Object.isFrozen(aggregated.points), true);
  assert.equal(Object.isFrozen(aggregated.query), true);
  assert.deepEqual(aggregated.query, { limit: 60, since: null, until: null, step: 1000, aggregate: 'last', quantiles: 'exact', before: null });
  assert.equal(aggregated.matched, 5);
  assert.equal(aggregated.truncated, false);
  assert.deepEqual(
    aggregated.points.map((point) => ({
      at: point.at,
      samples: point.samples,
      requests: point.requests,
      queries: point.queries,
      rows: point.rows,
      deltas: point.deltas,
    })),
    [
      { at: 1900, samples: 2, requests: 12, queries: 7, rows: 4, deltas: { requests: 2, queries: 2, rows: 3 } },
      { at: 2600, samples: 2, requests: 16, queries: 10, rows: 6, deltas: { requests: 4, queries: 3, rows: 2 } },
      { at: 3900, samples: 1, requests: 20, queries: 12, rows: 6, deltas: { requests: 4, queries: 2, rows: 0 } },
    ],
  );
  for (const point of aggregated.points) {
    assert.equal(Object.isFrozen(point), true);
    assert.equal(Object.isFrozen(point.deltas), true);
  }

  const edge = summarizeWorkbenchOverviewHistory({
    samples: [
      sample(1999, 1, 1, 1),
      sample(2000, 2, 2, 2),
      sample(2999, 3, 3, 3),
      sample(3000, 4, 4, 4),
    ],
    total: 4,
    dropped: 0,
    step: 1000,
  });
  assert.deepEqual(edge.points.map((point) => [point.at, point.samples]), [
    [1999, 1],
    [2999, 2],
    [3000, 1],
  ]);
  assert.deepEqual(edge.points.map((point) => point.deltas.requests), [0, 2, 1]);

  const limited = summarizeWorkbenchOverviewHistory({
    samples,
    total: 5,
    dropped: 0,
    limit: 4,
    step: 1000,
  });
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.points.map((point) => [point.at, point.samples]), [
    [1900, 1],
    [2600, 2],
    [3900, 1],
  ]);

  const empty = summarizeWorkbenchOverviewHistory({
    samples: [],
    total: 0,
    dropped: 0,
    step: 1000,
  });
  assert.deepEqual(empty.points, []);
  assert.equal(empty.truncated, false);

  for (const step of [0, -1, 1.5, Number.NaN, 86_400_001]) {
    assert.throws(
      () => summarizeWorkbenchOverviewHistory({ samples, total: 5, dropped: 0, step }),
      (error: unknown) => error instanceof RangeError,
    );
  }
});

test('summarizeWorkbenchOverviewHistory aggregates bucket gauges with avg, min and max', () => {
  const samples = [
    sample(1100, 10, 2, 1, 4, 0),
    sample(1500, 20, 4, 3, 2, 1),
    sample(1900, 30, 7, 5, 0, 2),
    sample(2100, 40, 1, 1, 6, 2),
  ];
  const base = { samples, total: 4, dropped: 0, step: 1000 } as const;
  const avg = summarizeWorkbenchOverviewHistory({ ...base, aggregate: 'avg' });
  assert.deepEqual(avg.query, { limit: 60, since: null, until: null, step: 1000, aggregate: 'avg', quantiles: 'exact', before: null });
  assert.deepEqual(
    avg.points.map((point) => [point.at, point.samples, point.requests, point.queries, point.rows, point.errors, point.pendingApprovals]),
    [
      [1900, 3, 20, 6.33, 3, 2, 1],
      [2100, 1, 40, 7, 1, 6, 2],
    ],
  );
  const min = summarizeWorkbenchOverviewHistory({ ...base, aggregate: 'min' });
  assert.deepEqual(
    min.points.map((point) => [point.at, point.requests, point.queries, point.rows, point.errors, point.pendingApprovals]),
    [
      [1900, 10, 6, 1, 0, 0],
      [2100, 40, 7, 1, 6, 2],
    ],
  );
  const max = summarizeWorkbenchOverviewHistory({ ...base, aggregate: 'max' });
  assert.deepEqual(
    max.points.map((point) => [point.at, point.requests, point.queries, point.rows, point.errors, point.pendingApprovals]),
    [
      [1900, 30, 7, 5, 4, 2],
      [2100, 40, 7, 1, 6, 2],
    ],
  );
  const rawWithAggregate = summarizeWorkbenchOverviewHistory({ samples, total: 4, dropped: 0, aggregate: 'avg' });
  assert.equal(rawWithAggregate.query.aggregate, 'avg');
  assert.deepEqual(rawWithAggregate.points.map((point) => point.requests), [10, 20, 30, 40]);
  assert.throws(
    () =>
      summarizeWorkbenchOverviewHistory({
        samples,
        total: 4,
        dropped: 0,
        aggregate: 'median' as never,
      }),
    (error: unknown) => error instanceof RangeError,
  );
});

test('workbenchOverviewHistoryPercentile picks nearest-rank values and validates quantiles', () => {
  assert.deepEqual(WORKBENCH_OVERVIEW_HISTORY_PERCENTILES, { p50: 0.5, p95: 0.95, p99: 0.99 });
  assert.equal(workbenchOverviewHistoryPercentile([], 0.5), 0);
  assert.equal(workbenchOverviewHistoryPercentile([7], 0.99), 7);
  assert.equal(workbenchOverviewHistoryPercentile([10, 20, 30, 40], 0.5), 20);
  assert.equal(workbenchOverviewHistoryPercentile([40, 10, 30, 20], 0.95), 40);
  assert.equal(workbenchOverviewHistoryPercentile([40, 10, 30, 20], 0.99), 40);
  assert.equal(workbenchOverviewHistoryPercentile([5, 1], 0.5), 1);
  assert.equal(workbenchOverviewHistoryPercentile([5, 1], 1), 5);
  for (const quantile of [0, -0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => workbenchOverviewHistoryPercentile([1], quantile),
      (error: unknown) => error instanceof RangeError,
    );
  }
});

test('summarizeWorkbenchOverviewHistory reports nearest-rank percentiles and per-second rates', () => {
  const samples = [
    sample(1000, 10, 5, 1),
    sample(2000, 20, 7, 3, 1, 1),
    sample(3000, 25, 9, 3, 1, 2),
    sample(4500, 30, 12, 6, 2, 0),
  ];
  const raw = summarizeWorkbenchOverviewHistory({ samples, total: 4, dropped: 0 });
  assert.deepEqual(
    raw.points.map((point) => point.rates),
    [
      { requests: 0, queries: 0, rows: 0 },
      { requests: 10, queries: 3, rows: 2 },
      { requests: 5, queries: 2, rows: 0 },
      { requests: 3.33, queries: 2.67, rows: 2 },
    ],
  );
  for (const point of raw.points) {
    assert.equal(Object.isFrozen(point.rates), true);
  }

  const sameTimestamp = summarizeWorkbenchOverviewHistory({
    samples: [sample(1000, 1, 1, 1), sample(1000, 5, 5, 5)],
    total: 2,
    dropped: 0,
  });
  assert.deepEqual(sameTimestamp.points.map((point) => point.rates), [
    { requests: 0, queries: 0, rows: 0 },
    { requests: 0, queries: 0, rows: 0 },
  ]);

  const pctSamples = [
    sample(1100, 10, 2, 1, 4, 0),
    sample(1500, 20, 4, 3, 2, 1),
    sample(1900, 30, 7, 5, 0, 2),
    sample(2100, 40, 1, 1, 6, 2),
  ];
  const base = { samples: pctSamples, total: 4, dropped: 0, step: 1000 } as const;
  const p50 = summarizeWorkbenchOverviewHistory({ ...base, aggregate: 'p50' });
  assert.equal(p50.query.aggregate, 'p50');
  assert.deepEqual(
    p50.points.map((point) => [point.at, point.requests, point.queries, point.rows, point.errors, point.pendingApprovals]),
    [
      [1900, 20, 6, 3, 2, 1],
      [2100, 40, 7, 1, 6, 2],
    ],
  );
  assert.deepEqual(p50.points.map((point) => point.rates), [
    { requests: 0, queries: 0, rows: 0 },
    { requests: 50, queries: 0, rows: 0 },
  ]);
  const p95 = summarizeWorkbenchOverviewHistory({ ...base, aggregate: 'p95' });
  assert.deepEqual(
    p95.points.map((point) => [point.requests, point.queries, point.rows, point.errors, point.pendingApprovals]),
    [
      [30, 7, 5, 4, 2],
      [40, 7, 1, 6, 2],
    ],
  );
  const p99 = summarizeWorkbenchOverviewHistory({ ...base, aggregate: 'p99' });
  assert.deepEqual(
    p99.points.map((point) => [point.requests, point.queries, point.rows]),
    [
      [30, 7, 5],
      [40, 7, 1],
    ],
  );
});

test('Workbench overview history route validates bounds and delegates to the history source', async () => {
  const absent = await routeReply({}, '/workbench/overview/history', '/workbench/overview/history');
  assert.equal(absent.reply.status, 200);
  assert.deepEqual(absent.reply, { status: 200, results: null, applied: 7 });

  const summaries = [
    sample(1000, 1, 0, 0),
    sample(2000, 3, 2, 5),
    sample(3000, 3, 3, 5),
  ];
  const queries: WorkbenchOverviewHistoryQuery[] = [];
  const history = (query: WorkbenchOverviewHistoryQuery): WorkbenchOverviewHistory => {
    queries.push(query);
    return summarizeWorkbenchOverviewHistory({
      samples: summaries,
      total: 3,
      dropped: 0,
      ...query,
    });
  };
  const defaulted = await routeReply(
    { overviewHistory: history },
    '/workbench/overview/history',
    '/workbench/overview/history',
  );
  assert.equal(defaulted.reply.status, 200);
  assert.deepEqual(queries[0], { limit: 60, since: null, until: null, step: null, aggregate: 'last', quantiles: 'exact', before: null });
  assert.equal((defaulted.reply as { results: WorkbenchOverviewHistory }).results.points.length, 3);

  const bounded = await routeReply(
    { overviewHistory: history },
    '/workbench/overview/history',
    '/workbench/overview/history?limit=1&since=1000&until=3000',
  );
  assert.deepEqual(queries[1], { limit: 1, since: 1000, until: 3000, step: null, aggregate: 'last', quantiles: 'exact', before: null });
  assert.deepEqual(
    (bounded.reply as { results: WorkbenchOverviewHistory }).results.points.map((point) => point.at),
    [3000],
  );

  const stepped = await routeReply(
    { overviewHistory: history },
    '/workbench/overview/history',
    '/workbench/overview/history?step=1000',
  );
  assert.deepEqual(queries[2], { limit: 60, since: null, until: null, step: 1000, aggregate: 'last', quantiles: 'exact', before: null });
  assert.equal((stepped.reply as { results: WorkbenchOverviewHistory }).results.query.step, 1000);
  assert.equal((stepped.reply as { results: WorkbenchOverviewHistory }).results.points.length, 3);

  const equalBounds = await routeReply(
    { overviewHistory: history },
    '/workbench/overview/history',
    '/workbench/overview/history?since=2000&until=2000',
  );
  assert.deepEqual(queries[3], { limit: 60, since: 2000, until: 2000, step: null, aggregate: 'last', quantiles: 'exact', before: null });
  assert.equal(
    (equalBounds.reply as { results: WorkbenchOverviewHistory }).results.points.length,
    1,
  );

  const averaged = await routeReply(
    { overviewHistory: history },
    '/workbench/overview/history',
    '/workbench/overview/history?step=1000&aggregate=avg',
  );
  assert.deepEqual(queries[4], { limit: 60, since: null, until: null, step: 1000, aggregate: 'avg', quantiles: 'exact', before: null });
  assert.equal(
    (averaged.reply as { results: WorkbenchOverviewHistory }).results.query.aggregate,
    'avg',
  );

  const percentile = await routeReply(
    { overviewHistory: history },
    '/workbench/overview/history',
    '/workbench/overview/history?step=1000&aggregate=p99',
  );
  assert.deepEqual(queries[5], { limit: 60, since: null, until: null, step: 1000, aggregate: 'p99', quantiles: 'exact', before: null });
  assert.equal(
    (percentile.reply as { results: WorkbenchOverviewHistory }).results.query.aggregate,
    'p99',
  );

  for (const [url, code] of [
    ['/workbench/overview/history?limit=0', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?limit=501', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?limit=abc', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?limit=1.5', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?since=-1', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?since=abc', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?until=abc', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?since=2000&until=1000', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?step=0', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?step=86400001', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?step=abc', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?step=1.5', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?aggregate=median', 'E_VIEW_BAD_INPUT'],
    ['/workbench/overview/history?foo=1', 'E_VALIDATION_FAILED'],
  ] as const) {
    await assert.rejects(
      () => routeReply({ overviewHistory: history }, '/workbench/overview/history', url),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, code);
        return true;
      },
    );
  }
});

test('summarizeWorkbenchOverviewHistory pages older samples with the exclusive before cursor', () => {
  const samples = [
    sample(1000, 10, 5, 1),
    sample(2000, 15, 7, 4),
    sample(3000, 18, 8, 4),
    sample(4000, 20, 9, 6),
    sample(5000, 25, 10, 8),
  ];
  const first = summarizeWorkbenchOverviewHistory({ samples, total: 5, dropped: 0, limit: 2 });
  assert.equal(first.matched, 5);
  assert.equal(first.nextBefore, 4000);
  assert.deepEqual(first.points.map((point) => point.at), [4000, 5000]);
  assert.equal(first.points[0]?.deltas.requests, 0);

  const second = summarizeWorkbenchOverviewHistory({
    samples,
    total: 5,
    dropped: 0,
    limit: 2,
    before: first.nextBefore,
  });
  assert.equal(second.matched, 5);
  assert.equal(second.query.before, 4000);
  assert.equal(second.nextBefore, 2000);
  assert.deepEqual(second.points.map((point) => point.at), [2000, 3000]);
  assert.deepEqual(second.points[0]?.deltas, { requests: 0, queries: 0, rows: 0 });
  assert.deepEqual(second.points[1]?.deltas, { requests: 3, queries: 1, rows: 0 });

  const third = summarizeWorkbenchOverviewHistory({
    samples,
    total: 5,
    dropped: 0,
    limit: 2,
    before: second.nextBefore,
  });
  assert.equal(third.nextBefore, null);
  assert.deepEqual(third.points.map((point) => point.at), [1000]);
  assert.equal(third.matched, 5);

  const exhausted = summarizeWorkbenchOverviewHistory({
    samples,
    total: 5,
    dropped: 0,
    limit: 2,
    before: 1000,
  });
  assert.deepEqual(exhausted.points, []);
  assert.equal(exhausted.nextBefore, null);
  assert.equal(exhausted.matched, 5);

  const bounded = summarizeWorkbenchOverviewHistory({
    samples,
    total: 5,
    dropped: 0,
    limit: 5,
    since: 2000,
    until: 4000,
    before: 4000,
  });
  assert.equal(bounded.matched, 3);
  assert.equal(bounded.nextBefore, null);
  assert.deepEqual(bounded.points.map((point) => point.at), [2000, 3000]);

  const single = summarizeWorkbenchOverviewHistory({
    samples,
    total: 5,
    dropped: 0,
    limit: 1,
    before: 3000,
  });
  assert.equal(single.matched, 5);
  assert.equal(single.nextBefore, 2000);
  assert.deepEqual(single.points.map((point) => point.at), [2000]);

  const stepped = summarizeWorkbenchOverviewHistory({
    samples,
    total: 5,
    dropped: 0,
    limit: 1,
    step: 1000,
    before: 3000,
  });
  assert.equal(stepped.matched, 5);
  assert.equal(stepped.nextBefore, 2000);
  assert.deepEqual(stepped.points.map((point) => [point.at, point.samples]), [[2000, 1]]);

  for (const before of [-1, 1.5, Number.NaN]) {
    assert.throws(
      () => summarizeWorkbenchOverviewHistory({ samples, total: 5, dropped: 0, before }),
      (error: unknown) => error instanceof RangeError,
    );
  }
});

test('Workbench overview history route forwards the before cursor and rejects malformed cursors', async () => {
  const summaries = [
    sample(1000, 1, 0, 0),
    sample(2000, 3, 2, 5),
    sample(3000, 3, 3, 5),
  ];
  const queries: WorkbenchOverviewHistoryQuery[] = [];
  const history = (query: WorkbenchOverviewHistoryQuery): WorkbenchOverviewHistory => {
    queries.push(query);
    return summarizeWorkbenchOverviewHistory({
      samples: summaries,
      total: 3,
      dropped: 0,
      ...query,
    });
  };
  const paged = await routeReply(
    { overviewHistory: history },
    '/workbench/overview/history',
    '/workbench/overview/history?limit=1&before=3000',
  );
  assert.equal(paged.reply.status, 200);
  assert.deepEqual(queries[0], {
    limit: 1,
    since: null,
    until: null,
    step: null,
    aggregate: 'last',
    quantiles: 'exact',
    before: 3000,
  });
  const results = (paged.reply as { results: WorkbenchOverviewHistory }).results;
  assert.deepEqual(results.points.map((point) => point.at), [2000]);
  assert.equal(results.nextBefore, 2000);
  assert.equal(results.matched, 3);

  for (const url of [
    '/workbench/overview/history?before=-1',
    '/workbench/overview/history?before=abc',
    '/workbench/overview/history?before=1.5',
  ]) {
    await assert.rejects(
      () => routeReply({ overviewHistory: history }, '/workbench/overview/history', url),
      (error: unknown) => (error as { code?: string }).code === 'E_VIEW_BAD_INPUT',
    );
  }
});

test('summarizeWorkbenchOverviewHistory bounds bucket percentiles with a DDSketch', () => {
  const samples = [
    sample(1100, 10, 2, 1, 0, 0),
    sample(1200, 20, 4, 3, 1, 1),
    sample(1300, 30, 9, 5, 2, 2),
    sample(1400, 40, 1, 7, 0, 3),
    sample(2100, 50, 5, 2, 1, 0),
  ];
  const base = { samples, total: samples.length, dropped: 0, step: 1000, aggregate: 'p95' } as const;
  const exact = summarizeWorkbenchOverviewHistory(base);
  const sketch = summarizeWorkbenchOverviewHistory({ ...base, quantiles: 'sketch' });
  assert.equal(sketch.query.quantiles, 'sketch');
  assert.equal(exact.points.length, sketch.points.length);
  for (let index = 0; index < exact.points.length; index += 1) {
    const expected = exact.points[index]!;
    const actual = sketch.points[index]!;
    assert.equal(actual.at, expected.at);
    assert.equal(actual.samples, expected.samples);
    for (const gauge of [
      'requests',
      'queries',
      'rows',
      'errors',
      'pendingApprovals',
    ] as const) {
      const estimate = actual[gauge];
      const reference = expected[gauge];
      if (reference === 0) {
        assert.equal(estimate, 0);
      } else {
        assert.ok(
          Math.abs(estimate - reference) / reference <= 0.01 + 1e-12,
          `${gauge} bucket ${index}: estimate ${estimate} reference ${reference}`,
        );
      }
      assert.ok(estimate > 0 || reference === 0);
    }
  }
});

test('summarizeWorkbenchOverviewHistory rejects unknown quantile strategies', () => {
  const samples = [sample(1000, 1, 0, 0)];
  assert.equal(
    summarizeWorkbenchOverviewHistory({ samples, total: 1, dropped: 0, quantiles: null as never })
      .query.quantiles,
    'exact',
  );
  for (const quantiles of ['median', 't-digest', 7]) {
    assert.throws(
      () =>
        summarizeWorkbenchOverviewHistory({
          samples,
          total: 1,
          dropped: 0,
          quantiles: quantiles as never,
        }),
      (error: unknown) => error instanceof RangeError,
    );
    assert.throws(
      () =>
        summarizeWorkbenchClusterHistory({
          nodeId: 'node-a',
          local: summarizeWorkbenchOverviewHistory({ samples, total: 1, dropped: 0 }),
          peers: [],
          query: { quantiles: quantiles as never },
        }),
      (error: unknown) => error instanceof RangeError,
    );
  }
});

test('Workbench overview history route forwards the quantile strategy and rejects unknown strategies', async () => {
  const samples = [
    sample(1100, 10, 2, 1, 0, 0),
    sample(1200, 30, 6, 4, 1, 1),
    sample(2100, 50, 5, 2, 1, 0),
  ];
  const queries: WorkbenchOverviewHistoryQuery[] = [];
  const history = (query: WorkbenchOverviewHistoryQuery): WorkbenchOverviewHistory => {
    queries.push(query);
    return summarizeWorkbenchOverviewHistory({
      samples,
      total: samples.length,
      dropped: 0,
      ...query,
    });
  };
  const replied = await routeReply(
    { overviewHistory: history },
    '/workbench/overview/history',
    '/workbench/overview/history?step=1000&aggregate=p95&quantiles=sketch',
  );
  assert.equal(replied.reply.status, 200);
  assert.deepEqual(queries[0], {
    limit: 60,
    since: null,
    until: null,
    step: 1000,
    aggregate: 'p95',
    quantiles: 'sketch',
    before: null,
  });
  assert.equal(
    (replied.reply as { results: WorkbenchOverviewHistory }).results.query.quantiles,
    'sketch',
  );
  for (const quantiles of ['median', 'exact-ish', '']) {
    await assert.rejects(
      () =>
        routeReply(
          { overviewHistory: history },
          '/workbench/overview/history',
          `/workbench/overview/history?quantiles=${encodeURIComponent(quantiles)}`,
        ),
      (error: unknown) => (error as { code?: string }).code === 'E_VIEW_BAD_INPUT',
    );
  }
});
