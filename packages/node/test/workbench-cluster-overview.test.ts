import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  summarizeWorkbenchOverview,
  type WorkbenchOverview,
  type WorkbenchOverviewMetrics,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  collectWorkbenchClusterOverview,
  type WorkbenchClusterPeer,
} from '../src/http/workbench-cluster-overview.ts';

const EMPTY_METRICS: WorkbenchOverviewMetrics = {
  replication: null,
  storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
  http: { requests: [] },
  queries: { requests: [], rows: [] },
  extensions: null,
  runProgress: null,
};

function peerOverview(requests: number, rows: number): WorkbenchOverview {
  return summarizeWorkbenchOverview({
    ...EMPTY_METRICS,
    http: { requests: [{ route: '/queries', count: requests }] },
    queries: { requests: [{ outcome: 'ok', count: 1 }], rows: [{ rows }] },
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

test('collectWorkbenchClusterOverview returns a local-only cluster without configured peers', async () => {
  const local = peerOverview(2, 4);
  const cluster = await collectWorkbenchClusterOverview({
    nodeId: 'node-a',
    local,
    peers: [],
    timeoutMs: 1000,
  });
  assert.equal(cluster.scope, 'cluster');
  assert.equal(cluster.nodeId, 'node-a');
  assert.equal(cluster.local, local);
  assert.deepEqual(cluster.peers, []);
  assert.deepEqual(cluster.summary, {
    nodes: 1,
    reachable: 1,
    requests: 2,
    queries: { total: 1, ok: 1, error: 0, rows: 4 },
    extensions: { slots: 0, approvalsTotal: 0, approvalsPending: 0 },
    storage: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
    runs: { running: 0, succeeded: 0, failed: 0, cancelled: 0, events: 0 },
  });
  assert.equal(Object.isFrozen(cluster), true);
  assert.equal(Object.isFrozen(cluster.peers), true);
});

test('collectWorkbenchClusterOverview isolates peer failures over real HTTP', async () => {
  const remote = peerOverview(5, 9);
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
    response.end(JSON.stringify({ results: { replication: null } }));
  });
  const slow = await rawPeer(() => {
    // Intentionally never responds so the per-peer timeout fires.
  });
  const deadPeer = await rawPeer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  await deadPeer.close();

  const peers: WorkbenchClusterPeer[] = [
    { peerId: 'node-valid', baseUrl: valid.baseUrl, headers: { 'x-test-auth': 'peer-secret' } },
    { peerId: 'node-503', baseUrl: unavailable.baseUrl },
    { peerId: 'node-json', baseUrl: malformed.baseUrl },
    { peerId: 'node-null', baseUrl: nullEnvelope.baseUrl },
    { peerId: 'node-schema', baseUrl: invalidSchema.baseUrl },
    { peerId: 'node-slow', baseUrl: slow.baseUrl },
    { peerId: 'node-dead', baseUrl: deadPeer.baseUrl },
  ];
  try {
    const local = peerOverview(1, 2);
    const cluster = await collectWorkbenchClusterOverview({
      nodeId: 'node-a',
      local,
      peers,
      timeoutMs: 150,
      now: () => 1000,
    });
    assert.equal(cluster.peers.length, 7);
    assert.deepEqual(
      cluster.peers.map((peer) => [peer.peerId, peer.ok]),
      [
        ['node-valid', true],
        ['node-503', false],
        ['node-json', false],
        ['node-null', false],
        ['node-schema', false],
        ['node-slow', false],
        ['node-dead', false],
      ],
    );
    assert.deepEqual(cluster.peers[0]?.overview, remote);
    assert.equal(cluster.peers[0]?.error, null);
    assert.notEqual(cluster.peers[0]?.latencyMs, undefined);
    assert.match(cluster.peers[1]?.error ?? '', /^HTTP 503$/);
    assert.match(cluster.peers[2]?.error ?? '', /^request failed:/);
    assert.match(cluster.peers[3]?.error ?? '', /^invalid overview payload$/);
    assert.match(cluster.peers[4]?.error ?? '', /^invalid overview payload$/);
    assert.match(cluster.peers[5]?.error ?? '', /^request failed:/);
    assert.match(cluster.peers[6]?.error ?? '', /^request failed:/);

    assert.equal(cluster.summary.nodes, 8);
    assert.equal(cluster.summary.reachable, 2);
    assert.equal(cluster.summary.requests, 6);
    assert.deepEqual(cluster.summary.queries, { total: 2, ok: 2, error: 0, rows: 11 });
    assert.equal(valid.requests[0], '/workbench/overview');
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

test('collectWorkbenchClusterOverview handles non-Error transport rejections', async () => {
  const local = peerOverview(0, 3);
  const cluster = await collectWorkbenchClusterOverview({
    nodeId: 'node-a',
    local,
    peers: [{ peerId: 'node-weird', baseUrl: 'http://127.0.0.1:1' }],
    timeoutMs: 50,
    fetch: () => Promise.reject('socket failed'),
  });
  assert.equal(cluster.peers[0]?.ok, false);
  assert.equal(cluster.peers[0]?.error, 'request failed: socket failed');
  assert.equal(cluster.summary.reachable, 1);
});

test('workbench cluster overview route aggregates a live peer node without changing the local route', async () => {
  const baseMs = Date.parse('2026-12-31T00:00:00.000Z');
  const dirA = mkdtempSync(join(tmpdir(), 'novadb-cluster-overview-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'novadb-cluster-overview-b-'));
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

    const capabilities = await fetch(`${baseA}/workbench/capabilities`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(capabilities.status, 200);
    await capabilities.text();

    const localResponse = await fetch(`${baseA}/workbench/overview`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(localResponse.status, 200);
    const localBody = (await localResponse.json()) as {
      results: { scope?: string; requests: { total: number } };
    };
    assert.equal(localBody.results.scope, undefined);
    assert.ok(localBody.results.requests.total >= 1);

    const clusterResponse = await fetch(`${baseA}/workbench/overview/cluster`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(clusterResponse.status, 200);
    const clusterText = await clusterResponse.text();
    assert.equal(clusterText.includes('cluster-secret'), false);
    const clusterBody = JSON.parse(clusterText) as {
      results: {
        scope: string;
        nodeId: string;
        local: WorkbenchOverview;
        peers: {
          peerId: string;
          ok: boolean;
          overview: WorkbenchOverview | null;
          error: string | null;
          latencyMs: number;
        }[];
        summary: {
          nodes: number;
          reachable: number;
          requests: number;
          queries: { total: number; ok: number; error: number; rows: number };
        };
      };
    };
    const cluster = clusterBody.results;
    assert.equal(cluster.scope, 'cluster');
    assert.equal(cluster.nodeId, 'node-a');
    assert.equal(cluster.peers.length, 1);
    assert.equal(cluster.peers[0]?.peerId, 'node-b');
    assert.equal(cluster.peers[0]?.ok, true);
    assert.equal(cluster.peers[0]?.error, null);
    assert.ok(cluster.peers[0]?.overview !== null);
    assert.ok((cluster.peers[0]?.overview.requests.total ?? 0) >= 1);
    assert.equal(cluster.peers[0]?.overview.queries.total, 1);
    assert.equal(cluster.peers[0]?.overview.queries.rows, 1);
    assert.equal(cluster.summary.nodes, 2);
    assert.equal(cluster.summary.reachable, 2);
    assert.equal(
      cluster.summary.requests,
      cluster.local.requests.total + (cluster.peers[0]?.overview.requests.total ?? 0),
    );
    assert.equal(cluster.summary.queries.total, cluster.local.queries.total + 1);
    assert.equal(cluster.summary.queries.rows, cluster.local.queries.rows + 1);
  } finally {
    await serverA.close();
    await serverB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});
