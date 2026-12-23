import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createNetServer } from 'node:net';
import type { FederationConfig } from '@agentix-e/novadb-specs';
import {
  ClusterNode,
  type ClusterNodeConfig,
  type RaftConfig,
} from '@agentix-e/novadb-cluster';
import { createFederationExtension } from '../src/index.ts';

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 1500,
  heartbeatIntervalMs: 100,
  leaseDurationMs: 900,
  rpcTimeoutMs: 500,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 20,
};

const GROUPS = 2;

interface SiteNode {
  readonly nodeId: string;
  readonly site: 'dc1' | 'dc2';
  readonly raftPort: number;
  readonly httpPort: number;
  readonly dataDir: string;
  readonly raftPeers: readonly { readonly nodeId: string; readonly host: string; readonly port: number }[];
  readonly gateway: boolean;
  node: ClusterNode | null;
}

function freePort(): Promise<number> {
  return nextPort();
}

let portCursor = 62200;
async function nextPort(): Promise<number> {
  for (;;) {
    const port = portCursor;
    portCursor += 1;
    if (port > 65000) throw new Error('no stable test port above the ephemeral range');
    const ok = await new Promise<boolean>((resolve) => {
      const server = createNetServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (ok) return port;
  }
}

async function waitFor<T>(probe: () => Promise<T | null>, label: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`timed out waiting for ${label}${lastError.length > 0 ? `: ${lastError}` : ''}`);
}

async function json(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>) };
}

function resultsOf(reply: { body: Record<string, unknown> | null }): Record<string, unknown> {
  assert.ok(reply.body !== null);
  return reply.body['results'] as Record<string, unknown>;
}

function federationConfig(
  clusterId: string,
  gatewayPeer: SiteNode | undefined,
  peerUrl: string | undefined,
  peerId: string,
): FederationConfig | undefined {
  if (gatewayPeer === undefined || peerUrl === undefined) return undefined;
  return {
    clusterId,
    authToken: 'multi-dc-secret',
    topology: 'active-active',
    acceptLocalWrites: true,
    peers: [{ clusterId: peerId, url: peerUrl, authToken: 'multi-dc-secret' }],
    allow: [peerId],
    buckets: 4,
    timeoutMs: 400,
    maxAttempts: 3,
    dispatchIntervalMs: 30,
    antiEntropyIntervalMs: 60,
    batchSize: 8,
  };
}

function nodeConfig(spec: SiteNode, federation: FederationConfig | undefined): ClusterNodeConfig {
  return {
    nodeId: spec.nodeId,
    host: '127.0.0.1',
    raftPort: spec.raftPort,
    httpPort: spec.httpPort,
    peers: [...spec.raftPeers],
    groups: GROUPS,
    dataDir: spec.dataDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 2000,
    ...(federation === undefined ? {} : { federation: createFederationExtension(federation) }),
  };
}

async function startNode(spec: SiteNode, federation: FederationConfig | undefined): Promise<void> {
  const node = new ClusterNode(nodeConfig(spec, federation));
  await node.start();
  spec.node = node;
}

async function stopNode(spec: SiteNode): Promise<void> {
  const node = spec.node;
  spec.node = null;
  if (node !== null) await node.close();
}

interface GroupState {
  readonly groupId: string;
  readonly leaderId: string | null;
  readonly term: number;
}

async function groupStates(spec: SiteNode): Promise<Map<string, GroupState>> {
  const reply = await json(spec.httpPort, 'GET', '/control/cluster/groups');
  if (reply.status !== 200) throw new Error(`groups answered ${reply.status}`);
  const groups = resultsOf(reply)['groups'] as Array<Record<string, unknown>>;
  const map = new Map<string, GroupState>();
  for (const group of groups) {
    map.set(String(group['groupId']), {
      groupId: String(group['groupId']),
      leaderId: typeof group['leaderId'] === 'string' ? group['leaderId'] : null,
      term: Number(group['term']),
    });
  }
  return map;
}

async function waitSiteLeaders(site: readonly SiteNode[]): Promise<Map<string, GroupState>> {
  return waitFor(async () => {
    const maps = await Promise.all(site.map((spec) => groupStates(spec)));
    const first = maps[0] as Map<string, GroupState>;
    if (first.size !== GROUPS) return null;
    for (const state of first.values()) {
      if (state.leaderId === null) return null;
      if (!site.some((spec) => spec.nodeId === state.leaderId)) return null;
      for (const other of maps.slice(1)) {
        if (other.get(state.groupId)?.leaderId !== state.leaderId) return null;
      }
    }
    return first;
  }, `leaders for site ${site[0]?.site ?? 'unknown'}`);
}

async function waitKv(
  spec: SiteNode,
  groupId: string,
  expected: Record<string, string>,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  await waitFor(async () => {
    const reply = await json(spec.httpPort, 'GET', `/kv/${groupId}`);
    if (reply.status !== 200) return null;
    const kv = (resultsOf(reply)['dump'] as Record<string, unknown>)['kv'] as Record<string, string>;
    for (const [key, value] of Object.entries(expected)) {
      if (kv[key] !== value) return null;
    }
    return true;
  }, label, timeoutMs);
}

async function writeKv(
  spec: SiteNode,
  groupId: string,
  key: string,
  value: string,
  timeoutMs = 10_000,
): Promise<void> {
  await waitFor(async () => {
    const reply = await json(spec.httpPort, 'POST', `/kv/${groupId}`, { op: 'SET', key, value });
    return reply.status === 200 ? true : null;
  }, `${spec.nodeId} write ${groupId}/${key}`, timeoutMs);
}

async function cdcWatermarks(spec: SiteNode): Promise<Array<Record<string, unknown>>> {
  const reply = await json(spec.httpPort, 'GET', '/federation/cdc', undefined, {
    authorization: 'Bearer multi-dc-secret',
    'x-novadb-federation': '1',
  });
  assert.equal(reply.status, 200);
  return resultsOf(reply)['watermarks'] as Array<Record<string, unknown>>;
}

test(
  'each DC keeps an independent three-replica Raft group set and federates through its gateway across leader loss',
  { timeout: 120_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'novadb-fed-multi-replica-'));
    const specs: SiteNode[] = [];
    try {
      const dc1: SiteNode[] = [];
      const dc2: SiteNode[] = [];
      for (const site of ['dc1', 'dc2'] as const) {
        const ids = site === 'dc1' ? ['a1', 'a2', 'a3'] : ['b1', 'b2', 'b3'];
        const ports = await Promise.all(ids.map(() => freePort()));
        const httpPorts = await Promise.all(ids.map(() => freePort()));
        const members: SiteNode[] = ids.map((nodeId, index) => ({
          nodeId,
          site,
          raftPort: ports[index] as number,
          httpPort: httpPorts[index] as number,
          dataDir: join(root, site, nodeId),
          raftPeers: ids
            .map((peerId, peerIndex) => ({
              nodeId: peerId,
              host: '127.0.0.1',
              port: ports[peerIndex] as number,
            }))
            .filter((peer) => peer.nodeId !== nodeId),
          gateway: index === 0,
          node: null,
        }));
        if (site === 'dc1') dc1.push(...members);
        else dc2.push(...members);
        specs.push(...members);
      }
      const a1 = dc1[0] as SiteNode;
      const b1 = dc2[0] as SiteNode;
      const a1Url = `http://127.0.0.1:${a1.httpPort}`;
      const b1Url = `http://127.0.0.1:${b1.httpPort}`;

      for (const spec of specs) {
        const federation = spec.gateway
          ? spec === a1
            ? federationConfig('dc1', spec, b1Url, 'dc2')
            : federationConfig('dc2', spec, a1Url, 'dc1')
          : undefined;
        await startNode(spec, federation);
      }

      const dc1Leaders = await waitSiteLeaders(dc1);
      const dc2Leaders = await waitSiteLeaders(dc2);
      assert.equal(dc1Leaders.size, GROUPS);
      assert.equal(dc2Leaders.size, GROUPS);
      for (const state of dc1Leaders.values()) {
        assert.ok(dc1.some((spec) => spec.nodeId === state.leaderId));
      }
      for (const state of dc2Leaders.values()) {
        assert.ok(dc2.some((spec) => spec.nodeId === state.leaderId));
      }

      await writeKv(a1, '1', 'alpha', 'one');
      await writeKv(dc1[1] as SiteNode, '2', 'beta', 'two');
      for (const spec of dc1) {
        await waitKv(spec, '1', { alpha: 'one' }, `${spec.nodeId} replica alpha`);
        await waitKv(spec, '2', { beta: 'two' }, `${spec.nodeId} replica beta`);
      }
      for (const spec of dc2) {
        await waitKv(spec, '1', { alpha: 'one' }, `${spec.nodeId} applied alpha through federation`);
        await waitKv(spec, '2', { beta: 'two' }, `${spec.nodeId} applied beta through federation`);
      }

      await writeKv(b1, '2', 'gamma', 'three');
      for (const spec of dc2) {
        await waitKv(spec, '2', { gamma: 'three' }, `${spec.nodeId} replica gamma`);
      }
      for (const spec of dc1) {
        await waitKv(spec, '2', { gamma: 'three' }, `${spec.nodeId} applied gamma through federation`);
      }

      const dc2Watermarks = await waitFor(async () => {
        const records = await cdcWatermarks(b1);
        const hasDc1Alpha = records.some(
          (record) =>
            record['dc'] === 'dc1' &&
            record['uri'] === 'novadb://1/alpha' &&
            typeof record['watermark'] === 'string' &&
            record['watermark'].length > 0,
        );
        const hasDc1Beta = records.some(
          (record) => record['dc'] === 'dc1' && record['uri'] === 'novadb://2/beta',
        );
        return hasDc1Alpha && hasDc1Beta ? records : null;
      }, 'dc2 gateway CDC ledger to record dc1 changes');
      assert.ok(dc2Watermarks.every((record) => typeof record['digest'] === 'string'));

      const dc2TermsBefore = await Promise.all(dc2.map((spec) => groupStates(spec)));
      const victim =
        dc1.find((spec) => !spec.gateway && dc1Leaders.get('1')?.leaderId === spec.nodeId) ??
        (dc1[1] as SiteNode);
      await stopNode(victim);

      const survivors = dc1.filter((spec) => spec !== victim);
      await waitSiteLeaders(survivors);
      await writeKv(a1, '1', 'delta', 'four');
      for (const spec of survivors) {
        await waitKv(spec, '1', { delta: 'four' }, `${spec.nodeId} committed delta with a majority`);
      }
      await waitKv(b1, '1', { delta: 'four' }, 'dc2 gateway received delta while dc1 lost a replica');

      await writeKv(b1, '1', 'epsilon', 'five');
      for (const spec of dc2) {
        await waitKv(spec, '1', { epsilon: 'five' }, `${spec.nodeId} committed epsilon in dc2`);
      }

      const dc2TermsAfter = await Promise.all(dc2.map((spec) => groupStates(spec)));
      for (let index = 0; index < dc2.length; index += 1) {
        const before = dc2TermsBefore[index] as Map<string, GroupState>;
        const after = dc2TermsAfter[index] as Map<string, GroupState>;
        for (const [groupId, state] of before) {
          assert.equal(after.get(groupId)?.term, state.term, `dc2 group ${groupId} term stayed independent`);
        }
      }

      await startNode(victim, undefined);
      await waitSiteLeaders(dc1);
      for (const spec of dc1) {
        await waitKv(spec, '1', { delta: 'four', epsilon: 'five' }, `${spec.nodeId} rejoined and caught up`);
      }
      await waitKv(b1, '1', { epsilon: 'five' }, 'dc2 gateway converged');

      const dc1Watermarks = await waitFor(async () => {
        const records = await cdcWatermarks(a1);
        const hasGamma = records.some((record) => record['dc'] === 'dc2' && record['uri'] === 'novadb://2/gamma');
        const hasEpsilon = records.some(
          (record) => record['dc'] === 'dc2' && record['uri'] === 'novadb://1/epsilon',
        );
        return hasGamma && hasEpsilon ? records : null;
      }, 'dc1 gateway CDC ledger to record dc2 changes');
      assert.ok(dc1Watermarks.length >= 2);
    } finally {
      await Promise.all(specs.map((spec) => stopNode(spec)));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
