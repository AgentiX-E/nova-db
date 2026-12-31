import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  createWorkbenchGateway,
  parseWorkbenchOverview,
  summarizeWorkbenchClusterOverview,
  summarizeWorkbenchOverview,
  type WorkbenchClusterOverview,
  type WorkbenchGatewayHost,
  type WorkbenchHttpReply,
  type WorkbenchOverviewMetrics,
} from '../src/index.ts';

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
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
  },
  pattern: string,
): Promise<{ reply: WorkbenchHttpReply; applied: number }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-overview-'));
  try {
    const gateway = createWorkbenchGateway({
      workbench: workbenchConfig(),
      dataDir,
      ...(options.overview === undefined ? {} : { overview: options.overview }),
      ...(options.clusterOverview === undefined ? {} : { clusterOverview: options.clusterOverview }),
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
    const reply = await route.handler({}, {} as never);
    return { reply, applied: 7 };
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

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
