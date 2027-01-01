import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  summarizeWorkbenchOverview,
  summarizeWorkbenchOverviewHistory,
  type WorkbenchOverview,
  type WorkbenchOverviewHistory,
  type WorkbenchOverviewHistoryQuery,
  type WorkbenchOverviewMetrics,
  type WorkbenchOverviewSample,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import { collectWorkbenchClusterHistory } from '../src/http/workbench-cluster-history.ts';
import type { WorkbenchClusterPeer } from '../src/http/workbench-cluster-overview.ts';

const EMPTY_METRICS: WorkbenchOverviewMetrics = {
  replication: null,
  storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
  http: { requests: [] },
  queries: { requests: [], rows: [] },
  extensions: null,
  runProgress: null,
};

function peerOverview(requests: number, queries: number, rows: number): WorkbenchOverview {
  return summarizeWorkbenchOverview({
    ...EMPTY_METRICS,
    http: { requests: requests === 0 ? [] : [{ route: '/queries', count: requests }] },
    queries: {
      requests: queries === 0 ? [] : [{ outcome: 'ok', count: queries }],
      rows: rows === 0 ? [] : [{ rows }],
    },
  });
}

function historyOf(
  samples: ReadonlyArray<readonly [at: number, requests: number, queries: number, rows: number]>,
): WorkbenchOverviewHistory {
  const entries: WorkbenchOverviewSample[] = samples.map(([at, requests, queries, rows]) => ({
    at,
    overview: peerOverview(requests, queries, rows),
  }));
  return summarizeWorkbenchOverviewHistory({
    samples: entries,
    total: entries.length,
    dropped: 0,
  });
}

interface RawPeer {
  readonly baseUrl: string;
  readonly requests: readonly string[];
  readonly headers: readonly (IncomingMessage['headers'] | undefined)[];
  close(): Promise<void>;
}

async function rawPeer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<RawPeer> {
  const requests: string[] = [];
  const headers: (IncomingMessage['headers'] | undefined)[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    headers.push(request.headers);
    handler(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('raw peer has no TCP address');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    headers,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    },
  };
}

test('collectWorkbenchClusterHistory returns a local-only cluster without configured peers', async () => {
  const local = historyOf([
    [1000, 2, 1, 1],
    [2000, 4, 3, 2],
  ]);
  const cluster = await collectWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [],
    timeoutMs: 1000,
    now: () => 500,
  });
  assert.equal(cluster.scope, 'cluster');
  assert.equal(cluster.nodeId, 'node-a');
  assert.deepEqual(cluster.nodes, [
    {
      peerId: 'node-a',
      scope: 'local',
      ok: true,
      points: 2,
      total: 2,
      dropped: 0,
      error: null,
      latencyMs: 0,
    },
  ]);
  assert.deepEqual(cluster.summary, {
    nodes: 1,
    reachable: 1,
    failed: 0,
    points: 2,
    matched: 2,
    dropped: 0,
    truncated: false,
    nextBefore: null,
  });
  assert.deepEqual(cluster.points, local.points);
});

test('collectWorkbenchClusterHistory isolates peer failures over real HTTP', async () => {
  const remote = historyOf([
    [1500, 3, 2, 1],
    [2500, 4, 3, 2],
  ]);
  const valid = await rawPeer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ results: remote, applied: 3 }));
  });
  const unavailable = await rawPeer((_request, response) => {
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ code: 'E_TEST_UNAVAILABLE' }));
  });
  const malformed = await rawPeer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('not-json');
  });
  const nullEnvelope = await rawPeer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('null');
  });
  const invalidSchema = await rawPeer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ results: { total: 1 } }));
  });
  const slow = await rawPeer(() => {
    // Intentionally never responds so the per-peer timeout fires.
  });
  const peers: WorkbenchClusterPeer[] = [
    {
      peerId: 'node-valid',
      baseUrl: valid.baseUrl,
      headers: { 'x-test-auth': 'peer-secret' },
    },
    { peerId: 'node-503', baseUrl: unavailable.baseUrl },
    { peerId: 'node-json', baseUrl: malformed.baseUrl },
    { peerId: 'node-null', baseUrl: nullEnvelope.baseUrl },
    { peerId: 'node-schema', baseUrl: invalidSchema.baseUrl },
    { peerId: 'node-slow', baseUrl: slow.baseUrl },
    { peerId: 'node-dead', baseUrl: 'http://127.0.0.1:1' },
  ];
  const local = historyOf([[1000, 2, 1, 1]]);
  try {
    const cluster = await collectWorkbenchClusterHistory({ nodeId: 'node-a', local, peers, timeoutMs: 150 });
    assert.deepEqual(
      cluster.nodes.map((node) => [node.peerId, node.scope, node.ok]),
      [
        ['node-a', 'local', true],
        ['node-valid', 'peer', true],
        ['node-503', 'peer', false],
        ['node-json', 'peer', false],
        ['node-null', 'peer', false],
        ['node-schema', 'peer', false],
        ['node-slow', 'peer', false],
        ['node-dead', 'peer', false],
      ],
    );
    assert.equal(cluster.nodes[1]?.points, 2);
    assert.equal(cluster.nodes[1]?.error, null);
    assert.equal(cluster.nodes[2]?.error, 'HTTP 503');
    assert.match(cluster.nodes[3]?.error ?? '', /^request failed:/);
    assert.equal(cluster.nodes[4]?.error, 'invalid history payload');
    assert.equal(cluster.nodes[5]?.error, 'invalid history payload');
    assert.match(cluster.nodes[6]?.error ?? '', /^request failed:/);
    assert.match(cluster.nodes[7]?.error ?? '', /^request failed:/);
    assert.equal(cluster.summary.nodes, 8);
    assert.equal(cluster.summary.reachable, 2);
    assert.equal(cluster.summary.failed, 6);
    assert.deepEqual(
      cluster.points.map((point) => [point.at, point.requests, point.queries, point.rows]),
      [
        [1000, 2, 1, 1],
        [1500, 5, 3, 2],
        [2500, 6, 4, 3],
      ],
    );
    assert.equal(valid.requests[0], '/workbench/overview/history?limit=500');
    assert.equal(valid.headers[0]?.['x-test-auth'], 'peer-secret');
    assert.equal(JSON.stringify(cluster).includes('peer-secret'), false);
    assert.equal(JSON.stringify(cluster).includes('127.0.0.1'), false);
  } finally {
    await Promise.all([
      valid.close(),
      unavailable.close(),
      malformed.close(),
      nullEnvelope.close(),
      invalidSchema.close(),
      slow.close(),
    ]);
  }
});

test('collectWorkbenchClusterHistory handles non-Error transport rejections', async () => {
  const local = historyOf([[1000, 1, 1, 1]]);
  const cluster = await collectWorkbenchClusterHistory({
    nodeId: 'node-a',
    local,
    peers: [{ peerId: 'node-weird', baseUrl: 'http://127.0.0.1:1' }],
    timeoutMs: 50,
    fetch: () => Promise.reject('socket failed'),
  });
  assert.equal(cluster.nodes[1]?.ok, false);
  assert.equal(cluster.nodes[1]?.error, 'request failed: socket failed');
  assert.equal(cluster.summary.reachable, 1);
  assert.equal(cluster.summary.failed, 1);
});

test('workbench cluster overview history route merges a live peer node', async () => {
  const baseMs = Date.parse('2026-12-31T00:00:00.000Z');
  const dirA = mkdtempSync(join(tmpdir(), 'novadb-cluster-history-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'novadb-cluster-history-b-'));
  const configB = parseUserConfig({
    dataDir: dirB,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const serverB = createNovaServer(configB);
  const listenB = await serverB.listen();
  const baseB = `http://${listenB.host}:${listenB.port}`;
  const configA = parseUserConfig({
    dataDir: dirA,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const serverA = createNovaServer(configA, {
    clusterClock: { nodeId: 'node-a', now: () => baseMs },
    clusterReplication: { capacity: 8, now: () => baseMs + 20 },
    clusterReplicationSync: {
      peers: [
        {
          peerId: 'node-b',
          baseUrl: baseB,
          headers: { authorization: 'Bearer cluster-secret' },
        },
      ],
      intervalMs: null,
      now: () => baseMs,
      timeoutMs: 1000,
      fetch: globalThis.fetch,
    },
  });
  const listenA = await serverA.listen();
  const baseA = `http://${listenA.host}:${listenA.port}`;
  try {
    const peerQueries = await fetch(`${baseB}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lang: 'sparql', text: 'SELECT (1 AS ?one) WHERE {}' }),
    });
    assert.equal(peerQueries.status, 200);
    await peerQueries.text();
    const peerOverviewRead = await fetch(`${baseB}/workbench/overview`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(peerOverviewRead.status, 200);
    await peerOverviewRead.text();

    const localQueries = await fetch(`${baseA}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lang: 'sparql', text: 'SELECT (1 AS ?one) WHERE {}' }),
    });
    assert.equal(localQueries.status, 200);
    await localQueries.text();
    for (let index = 0; index < 2; index += 1) {
      const localOverviewRead = await fetch(`${baseA}/workbench/overview`, {
        headers: { accept: 'application/json' },
      });
      assert.equal(localOverviewRead.status, 200);
      await localOverviewRead.text();
    }

    const response = await fetch(`${baseA}/workbench/overview/history/cluster`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes('cluster-secret'), false);
    assert.equal(text.includes('127.0.0.1'), false);
    const body = JSON.parse(text) as {
      results: {
        scope: string;
        nodeId: string | null;
        nodes: Array<{
          peerId: string;
          scope: string;
          ok: boolean;
          points: number;
          total: number;
          dropped: number;
          error: string | null;
          latencyMs: number;
        }>;
        summary: {
          nodes: number;
          reachable: number;
          failed: number;
          points: number;
          matched: number;
          dropped: number;
          truncated: boolean;
        };
        query: {
          limit: number;
          since: number | null;
          until: number | null;
          step: number | null;
          aggregate: string;
        };
        points: Array<{
          at: number;
          samples: number;
          requests: number;
          queries: number;
          rows: number;
          errors: number;
          pendingApprovals: number;
        }>;
      };
    };
    const cluster = body.results;
    assert.equal(cluster.scope, 'cluster');
    assert.equal(cluster.nodeId, 'node-a');
    assert.equal(cluster.nodes.length, 2);
    assert.equal(cluster.nodes[0]?.peerId, 'node-a');
    assert.equal(cluster.nodes[0]?.scope, 'local');
    assert.equal(cluster.nodes[0]?.ok, true);
    assert.ok((cluster.nodes[0]?.points ?? 0) >= 1);
    assert.equal(cluster.nodes[1]?.peerId, 'node-b');
    assert.equal(cluster.nodes[1]?.scope, 'peer');
    assert.equal(cluster.nodes[1]?.ok, true);
    assert.equal(cluster.nodes[1]?.error, null);
    assert.ok((cluster.nodes[1]?.points ?? 0) >= 1);
    assert.equal(cluster.summary.nodes, 2);
    assert.equal(cluster.summary.reachable, 2);
    assert.equal(cluster.summary.failed, 0);
    assert.equal(cluster.summary.dropped, 0);
    assert.equal(cluster.summary.truncated, false);
    assert.equal(cluster.summary.points, cluster.points.length);
    assert.deepEqual(cluster.query, {
      limit: 60,
      since: null,
      until: null,
      step: null,
      aggregate: 'last',
      quantiles: 'exact',
      before: null,
    });

    const localHistoryResponse = await fetch(`${baseA}/workbench/overview/history`, {
      headers: { accept: 'application/json' },
    });
    const peerHistoryResponse = await fetch(`${baseB}/workbench/overview/history`, {
      headers: { accept: 'application/json' },
    });
    const localHistory = ((await localHistoryResponse.json()) as {
      results: { points: Array<{ requests: number; queries: number; rows: number; errors: number; pendingApprovals: number }> };
    }).results;
    const peerHistory = ((await peerHistoryResponse.json()) as {
      results: { points: Array<{ requests: number; queries: number; rows: number; errors: number; pendingApprovals: number }> };
    }).results;
    const localLast = localHistory.points[localHistory.points.length - 1]!;
    const peerLast = peerHistory.points[peerHistory.points.length - 1]!;
    const mergedLast = cluster.points[cluster.points.length - 1]!;
    assert.equal(mergedLast.requests, localLast.requests + peerLast.requests);
    assert.equal(mergedLast.queries, localLast.queries + peerLast.queries);
    assert.equal(mergedLast.rows, localLast.rows + peerLast.rows);
    assert.equal(mergedLast.errors, localLast.errors + peerLast.errors);
    assert.equal(mergedLast.pendingApprovals, localLast.pendingApprovals + peerLast.pendingApprovals);

    const localOnlyResponse = await fetch(`${baseB}/workbench/overview/history/cluster`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(localOnlyResponse.status, 200);
    const localOnly = ((await localOnlyResponse.json()) as { results: typeof cluster }).results;
    assert.equal(localOnly.scope, 'cluster');
    assert.equal(localOnly.nodeId, null);
    assert.equal(localOnly.nodes.length, 1);
    assert.equal(localOnly.nodes[0]?.peerId, 'local');
    assert.equal(localOnly.nodes[0]?.scope, 'local');
    assert.equal(localOnly.summary.nodes, 1);
    assert.equal(localOnly.summary.reachable, 1);
    assert.equal(localOnly.summary.failed, 0);

    const aggregatedResponse = await fetch(
      `${baseA}/workbench/overview/history/cluster?limit=1&step=60000&aggregate=p95`,
      { headers: { accept: 'application/json' } },
    );
    assert.equal(aggregatedResponse.status, 200);
    const aggregated = ((await aggregatedResponse.json()) as { results: typeof cluster }).results;
    assert.deepEqual(aggregated.query, {
      limit: 1,
      since: null,
      until: null,
      step: 60000,
      aggregate: 'p95',
      quantiles: 'exact',
      before: null,
    });
    assert.equal(aggregated.points.length, 1);
    assert.equal(aggregated.summary.points, 1);

    for (const [url, status, code] of [
      ['/workbench/overview/history/cluster?limit=0', 422, 'E_VIEW_BAD_INPUT'],
      ['/workbench/overview/history/cluster?aggregate=median', 422, 'E_VIEW_BAD_INPUT'],
      ['/workbench/overview/history/cluster?since=2000&until=1000', 422, 'E_VIEW_BAD_INPUT'],
      ['/workbench/overview/history/cluster?foo=1', 400, 'E_VALIDATION_FAILED'],
    ] as const) {
      const invalid = await fetch(`${baseA}${url}`, { headers: { accept: 'application/json' } });
      assert.equal(invalid.status, status, url);
      const invalidBody = (await invalid.json()) as { code?: string };
      assert.equal(invalidBody.code, code, url);
    }
  } finally {
    await serverA.close();
    await serverB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

function entriesOf(
  samples: ReadonlyArray<readonly [at: number, requests: number, queries: number, rows: number]>,
): WorkbenchOverviewSample[] {
  return samples.map(([at, requests, queries, rows]) => ({
    at,
    overview: peerOverview(requests, queries, rows),
  }));
}

test('collectWorkbenchClusterHistory forwards time bounds and the before cursor to peers', async () => {
  const peerEntries = entriesOf([
    [1000, 1, 1, 1],
    [2000, 2, 2, 2],
    [3000, 3, 3, 3],
    [4000, 4, 4, 4],
  ]);
  const peerHistory = summarizeWorkbenchOverviewHistory({
    samples: peerEntries,
    total: peerEntries.length,
    dropped: 0,
    limit: 500,
    since: 500,
    until: 4000,
    before: 3000,
  });
  const peer = await rawPeer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ results: peerHistory }));
  });
  try {
    const localEntries = entriesOf([
      [1000, 1, 1, 1],
      [2000, 2, 2, 2],
      [3000, 3, 3, 3],
      [4000, 4, 4, 4],
    ]);
    const local = summarizeWorkbenchOverviewHistory({
      samples: localEntries,
      total: localEntries.length,
      dropped: 0,
      limit: 500,
      since: 500,
      until: 4000,
      before: 3000,
    });
    const cluster = await collectWorkbenchClusterHistory({
      nodeId: 'node-a',
      local,
      peers: [{ peerId: 'node-b', baseUrl: peer.baseUrl }],
      timeoutMs: 1000,
      query: { limit: 1, since: 500, until: 4000, before: 3000 },
    });
    assert.deepEqual(peer.requests, [
      '/workbench/overview/history?limit=500&since=500&until=4000&before=3000',
    ]);
    assert.deepEqual(cluster.points.map((point) => point.at), [2000]);
    assert.equal(cluster.summary.nextBefore, 2000);
    assert.equal(cluster.query.before, 3000);
    assert.equal(cluster.nodes[1]?.points, 2);
  } finally {
    await peer.close();
  }
});

test('collectWorkbenchClusterHistory pages past the per-node fetch window without losing local history', async () => {
  const localSamples: Array<[number, number, number, number]> = [];
  for (let at = 1; at <= 600; at += 1) localSamples.push([at, at, 1, 1]);
  const localEntries = entriesOf(localSamples);
  const peerEntries = entriesOf(
    Array.from({ length: 10 }, (_, index): [number, number, number, number] => [
      601 + index,
      1,
      1,
      index,
    ]),
  );
  const peer = await rawPeer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const before = url.searchParams.get('before');
    const history = summarizeWorkbenchOverviewHistory({
      samples: peerEntries,
      total: peerEntries.length,
      dropped: 0,
      limit: 500,
      ...(before === null ? {} : { before: Number(before) }),
    });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ results: history }));
  });
  try {
    const page = (query: WorkbenchOverviewHistoryQuery): WorkbenchOverviewHistory =>
      summarizeWorkbenchOverviewHistory({
        samples: localEntries,
        total: localEntries.length,
        dropped: 0,
        limit: 500,
        ...query,
      });
    const firstQuery = { limit: 500 } as const;
    const first = await collectWorkbenchClusterHistory({
      nodeId: 'node-a',
      local: page(firstQuery),
      peers: [{ peerId: 'node-b', baseUrl: peer.baseUrl }],
      timeoutMs: 1000,
      query: firstQuery,
    });
    assert.equal(first.points.length, 500);
    assert.equal(first.summary.nextBefore, 111);
    assert.equal(first.points[0]?.at, 111);

    const secondQuery = { limit: 500, before: 111 } as const;
    const second = await collectWorkbenchClusterHistory({
      nodeId: 'node-a',
      local: page(secondQuery),
      peers: [{ peerId: 'node-b', baseUrl: peer.baseUrl }],
      timeoutMs: 1000,
      query: secondQuery,
    });
    assert.equal(second.points.length, 110);
    assert.equal(second.points[0]?.at, 1);
    assert.equal(second.points[second.points.length - 1]?.at, 110);
    assert.equal(second.summary.nextBefore, null);
    assert.equal(peer.requests.length, 2);
    assert.ok(peer.requests[1]?.includes('before=111'));
  } finally {
    await peer.close();
  }
});
