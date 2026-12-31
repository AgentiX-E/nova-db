import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  createWorkbenchGateway,
  summarizeWorkbenchOverview,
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
  options: { readonly overview?: () => WorkbenchOverviewMetrics },
  pattern: string,
): Promise<{ reply: WorkbenchHttpReply; applied: number }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-overview-'));
  try {
    const gateway = createWorkbenchGateway({
      workbench: workbenchConfig(),
      dataDir,
      ...(options.overview === undefined ? {} : { overview: options.overview }),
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
