import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FederationConfig, FederationEnvelope } from '@agentix-e/novadb-specs';
import { makeHLC, hlcToKey } from '@agentix-e/db-federation';
import { NovaError } from '@agentix-e/novadb-node';
import {
  bucketDigests,
  collectBucketKeys,
  compareStamps,
  createEntryEnvelope,
  createRepairEnvelope,
  envelopeId,
  createFederationExtension,
  parseOutboxLinkState,
  valueDigest,
} from '../src/index.ts';
import {
  ClusterNode,
  type AppliedOutcome,
  type ClusterNodeConfig,
  type RaftConfig,
  type RaftKvLogEntry,
  type RaftLogEntry,
} from '@agentix-e/novadb-cluster';

type FedNodeConfig = Omit<ClusterNodeConfig, 'federation'> & { federation?: FederationConfig };

function createNode(config: FedNodeConfig): ClusterNode {
  const { federation, ...rest } = config;
  return new ClusterNode({
    ...rest,
    ...(federation === undefined ? {} : { federation: createFederationExtension(federation) }),
  });
}

interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown> | null;
}

interface RequestOptions {
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly headers?: Record<string, string>;
}

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 150,
  heartbeatIntervalMs: 30,
  leaseDurationMs: 100,
  rpcTimeoutMs: 300,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 10,
};

const FED_HEADER = { 'x-novadb-federation': '1' } as const;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
  });
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fedHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...FED_HEADER };
}

async function http(
  port: number,
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const payload =
    options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (payload !== undefined && headers['content-type'] === undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) parsed = JSON.parse(text) as unknown;
  return {
    status: response.status,
    headers: response.headers,
    body: parsed as Record<string, unknown> | null,
  };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  throw new Error('condition was not met before timeout');
}

function resultOf(reply: Reply): Record<string, unknown> {
  assert.ok(reply.body !== null);
  return reply.body['results'] as Record<string, unknown>;
}

function assertProblem(reply: Reply, code: string, status: number): void {
  assert.equal(reply.status, status);
  assert.ok(reply.body !== null);
  assert.equal(reply.body['type'], `urn:novadb:error:${code}`);
  assert.equal(reply.body['code'], code);
  assert.equal(reply.body['status'], status);
}

async function waitForLeaders(node: ClusterNode, port: number, groups: number, token?: string): Promise<void> {
  const headers = token === undefined ? undefined : { authorization: `Bearer ${token}` };
  for (let index = 1; index <= groups; index += 1) {
    await waitFor(async () => {
      const reply = await http(port, 'GET', `/control/cluster/groups/${index}/leader`, {
        ...(headers === undefined ? {} : { headers }),
      });
      if (reply.status !== 200) return false;
      const leader = resultOf(reply)['leader'] as Record<string, unknown>;
      return leader['leaderId'] === node.config.nodeId;
    });
  }
}

async function flushElectionNoops(port: number, token: string, groups: number): Promise<void> {
  for (let index = 1; index <= groups; index += 1) {
    await waitFor(async () => {
      const reply = await http(port, 'GET', `/kv/${index}`);
      if (reply.status !== 200) return false;
      const dump = resultOf(reply)['dump'] as Record<string, unknown>;
      return Number(dump['appliedIndex']) >= 1;
    });
  }
  await waitFor(async () => {
    const reply = await http(port, 'POST', '/federation/sync', {
      headers: fedHeaders(token),
      body: {},
    });
    if (reply.status !== 200) return false;
    const peer = (resultOf(reply)['peers'] as Array<Record<string, unknown>>)[0];
    return peer !== undefined && peer['pending'] === 0;
  });
}

interface PairOptions {
  readonly mirrorRaft?: Partial<RaftConfig>;
  readonly homeRaft?: Partial<RaftConfig>;
  readonly describe?: string;
}

async function startPair(options: PairOptions = {}): Promise<{
  home: ClusterNode;
  mirror: ClusterNode;
  homePort: number;
  mirrorPort: number;
  homeDir: string;
  mirrorDir: string;
  homeFed: string;
  mirrorFed: string;
  cleanup: () => Promise<void>;
}> {
  const mirrorDir = tempDir('novadb-fed-mirror-');
  const homeDir = tempDir('novadb-fed-home-');
  const homeFed = 'home-fed-secret';
  const mirrorFed = 'mirror-fed-secret';
  const mirror = createNode({
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 2,
    dataDir: mirrorDir,
    raft: options.mirrorRaft ?? FAST_RAFT,
    // Generous timeouts keep this convergence test deterministic under full-suite
    // CPU contention: a 400 ms propose or 600 ms federation timeout can expire
    // mid-replication and trigger a legitimate idempotent retry.
    operationTimeoutMs: 3000,
    authToken: 'mirror-node-secret',
    federation: {
      clusterId: 'm1',
      authToken: mirrorFed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 4,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const mirrorAddress = await mirror.start();
  const home = createNode({
    nodeId: 'h1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 2,
    dataDir: homeDir,
    raft: options.homeRaft ?? FAST_RAFT,
    operationTimeoutMs: 3000,
    federation: {
      clusterId: 'home',
      authToken: homeFed,
      topology: 'primary-standby',
      peers: [{ clusterId: 'm1', url: `http://127.0.0.1:${mirrorAddress.httpPort}`, authToken: mirrorFed }],
      buckets: 4,
      maxAttempts: 2,
      batchSize: 2,
      timeoutMs: 5000,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const homeAddress = await home.start();
  await waitForLeaders(mirror, mirrorAddress.httpPort, 2, 'mirror-node-secret');
  await waitForLeaders(home, homeAddress.httpPort, 2);
  await flushElectionNoops(homeAddress.httpPort, homeFed, 2);
  return {
    home,
    mirror,
    homePort: homeAddress.httpPort,
    mirrorPort: mirrorAddress.httpPort,
    homeDir,
    mirrorDir,
    homeFed,
    mirrorFed,
    cleanup: async () => {
      await home.close();
      await mirror.close();
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(mirrorDir, { recursive: true, force: true });
    },
  };
}

function stampAt(wall: number, logical = 0, node = 'home'): string {
  return hlcToKey(makeHLC(BigInt(wall), logical, node));
}

function makeEntryEnvelope(
  op: 'SET' | 'DELETE' | 'NOOP',
  index: number,
  term: number,
  key: string,
  value = 'v',
  stamp = stampAt(1000 + index),
): FederationEnvelope {
  const command: RaftKvLogEntry['command'] =
    op === 'SET'
      ? { op: 'SET', key, value }
      : op === 'DELETE'
        ? { op: 'DELETE', key }
        : { op: 'NOOP' };
  const outcome: AppliedOutcome = {
    ok: true,
    value: op === 'SET' ? value : null,
    previous: null,
    applied: index,
    term,
    duplicate: false,
  };
  return createEntryEnvelope('home', '1', { index, term, command }, outcome, stamp);
}

test('home replicates committed entries to a read-only mirror and converges without re-pushing', async () => {
  const pair = await startPair();
  const { home, mirror, homePort, mirrorPort, homeFed, mirrorFed } = pair;
  try {
    const mirrorNodeAuth = { authorization: 'Bearer mirror-node-secret' };
    const mirrorRead = await http(mirrorPort, 'GET', '/kv/1/k1', { headers: mirrorNodeAuth });
    assert.equal(mirrorRead.status, 200);
    assert.equal(resultOf(mirrorRead)['value'], null);

    const mirrorWrite = await http(mirrorPort, 'POST', '/kv/1', {
      headers: mirrorNodeAuth,
      body: { op: 'SET', key: 'k1', value: 'v1' },
    });
    assertProblem(mirrorWrite, 'E_FEDERATION_READ_ONLY', 409);
    assertProblem(
      await http(mirrorPort, 'POST', '/kv/1', {
        headers: mirrorNodeAuth,
        body: { op: 'DELETE', key: 'k1' },
      }),
      'E_FEDERATION_READ_ONLY',
      409,
    );
    assertProblem(
      await http(mirrorPort, 'POST', '/kv/1', {
        headers: mirrorNodeAuth,
        body: { op: 'CAS', key: 'k1', expected: null, value: 'x' },
      }),
      'E_FEDERATION_READ_ONLY',
      409,
    );

    const firstWrite = await http(homePort, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'k1', value: 'v1' },
    });
    assert.equal(firstWrite.status, 200);
    const statusAfterWrite = resultOf(
      await http(homePort, 'GET', '/federation/status', { headers: fedHeaders(homeFed) }),
    );
    assert.deepEqual(statusAfterWrite['peers'], [
      {
        clusterId: 'm1',
        url: `http://127.0.0.1:${mirrorPort}`,
        pending: 1,
        deadLetters: 0,
        delivered: 2,
        duplicates: 0,
        repaired: 0,
        rounds: 1,
        lastError: null,
      },
    ]);
    const mirrorStatusBefore = resultOf(
      await http(mirrorPort, 'GET', '/federation/status', { headers: fedHeaders(mirrorFed) }),
    );
    assert.deepEqual(mirrorStatusBefore['inbox'], { applied: 2, duplicates: 0, stale: 0 });
    assert.deepEqual(mirrorStatusBefore['peers'], []);
    assert.equal(mirrorStatusBefore['topology'], 'primary-standby');
    assert.equal(mirrorStatusBefore['acceptLocalWrites'], false);
    assert.deepEqual(mirrorStatusBefore['allow'], ['home']);

    const firstSync = resultOf(
      await http(homePort, 'POST', '/federation/sync', {
        headers: fedHeaders(homeFed),
        body: {},
      }),
    );
    assert.equal(firstSync['clusterId'], 'home');
    assert.equal(firstSync['topology'], 'primary-standby');
    assert.equal(firstSync['acceptLocalWrites'], true);
    assert.deepEqual(firstSync['peers'], [
      {
        clusterId: 'm1',
        dispatched: 1,
        delivered: 1,
        deadLettered: 0,
        pending: 0,
        deadLetters: 0,
        repairsPushed: 0,
        bucketsCompared: 8,
        bucketsDiffering: 0,
        converged: true,
        lastError: null,
      },
    ]);
    const mirrorReadAfter = await http(mirrorPort, 'GET', '/kv/1/k1', { headers: mirrorNodeAuth });
    assert.equal(resultOf(mirrorReadAfter)['value'], 'v1');

    const casOk = await http(homePort, 'POST', '/kv/1', {
      body: { op: 'CAS', key: 'k1', expected: 'v1', value: 'v2' },
    });
    assert.equal(casOk.status, 200);
    const casFail = await http(homePort, 'POST', '/kv/1', {
      body: { op: 'CAS', key: 'k1', expected: 'wrong', value: 'v3' },
    });
    assert.equal(casFail.status, 200);
    assert.equal((resultOf(casFail)['result'] as Record<string, unknown>)['ok'], false);
    const deleted = await http(homePort, 'POST', '/kv/1', { body: { op: 'DELETE', key: 'k1' } });
    assert.equal(deleted.status, 200);
    await home.propose('1', { op: 'NOOP' });
    const groupTwo = await http(homePort, 'POST', '/kv/2', {
      body: { op: 'SET', key: 'k2', value: 'g2' },
    });
    assert.equal(groupTwo.status, 200);

    let syncRounds = 0;
    await waitFor(async () => {
      const reply = await http(homePort, 'POST', '/federation/sync', {
        headers: fedHeaders(homeFed),
      });
      assert.equal(reply.status, 200);
      syncRounds += 1;
      const summary = resultOf(reply)['peers'] as Array<Record<string, unknown>>;
      return summary[0]?.['pending'] === 0;
    });
    assert.equal(syncRounds, 1);

    for (const groupId of [1, 2]) {
      const homeDump = resultOf(await http(homePort, 'GET', `/kv/${groupId}`))['dump'] as Record<
        string,
        unknown
      >;
      const mirrorDump = resultOf(
        await http(mirrorPort, 'GET', `/kv/${groupId}`, { headers: mirrorNodeAuth }),
      )['dump'] as Record<string, unknown>;
      assert.deepEqual(mirrorDump['kv'], homeDump['kv']);
      assert.equal(
        bucketDigests(mirrorDump['kv'] as Record<string, string>, 4).digest,
        bucketDigests(homeDump['kv'] as Record<string, string>, 4).digest,
      );
    }
    const mirrorFinal = resultOf(
      await http(mirrorPort, 'GET', '/federation/status', { headers: fedHeaders(mirrorFed) }),
    );
    assert.deepEqual(mirrorFinal['inbox'], { applied: 8, duplicates: 0, stale: 0 });
    const homeStatus = resultOf(
      await http(homePort, 'GET', '/federation/status', { headers: fedHeaders(homeFed) }),
    );
    const peerStatus = (homeStatus['peers'] as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >;
    assert.equal(peerStatus['pending'], 0);
    assert.equal(peerStatus['delivered'], 8);
    assert.equal(peerStatus['duplicates'], 0);
    assert.equal(peerStatus['repaired'], 0);
    assert.ok(Number(peerStatus['rounds']) >= 2);
    assert.equal(peerStatus['lastError'], null);

    for (let round = 0; round < 10; round += 1) {
      const reply = await http(homePort, 'POST', '/federation/sync', {
        headers: fedHeaders(homeFed),
        body: {},
      });
      assert.equal(reply.status, 200);
      const peer = (resultOf(reply)['peers'] as Array<Record<string, unknown>>)[0] as Record<
        string,
        unknown
      >;
      assert.equal(peer['dispatched'], 0);
      assert.equal(peer['delivered'], 0);
      assert.equal(peer['repairsPushed'], 0);
      assert.equal(peer['bucketsDiffering'], 0);
      assert.equal(peer['bucketsCompared'], 8);
      assert.equal(peer['converged'], true);
      assert.equal(peer['pending'], 0);
      assert.equal(peer['lastError'], null);
    }
    const mirrorAfterRounds = resultOf(
      await http(mirrorPort, 'GET', '/federation/status', { headers: fedHeaders(mirrorFed) }),
    );
    assert.deepEqual(mirrorAfterRounds['inbox'], { applied: 8, duplicates: 0, stale: 0 });

    const homeCluster = resultOf(
      await http(homePort, 'GET', '/cluster?include=federation'),
    )['cluster'] as Record<string, unknown>;
    assert.deepEqual(homeCluster['federation'], {
      allow: ['m1'],
      timeoutMs: 5000,
      quotaPerMinute: 1000,
      remoteKnowsLocalWatermark: false,
    });
    const mirrorCluster = resultOf(
      await http(mirrorPort, 'GET', '/cluster?include=federation', { headers: mirrorNodeAuth }),
    )['cluster'] as Record<string, unknown>;
    assert.deepEqual(mirrorCluster['federation'], {
      allow: ['home'],
      timeoutMs: 600,
      quotaPerMinute: 1000,
      remoteKnowsLocalWatermark: false,
    });

    const capabilities = resultOf(await http(homePort, 'GET', '/capabilities'));
    assert.deepEqual(capabilities['capabilities'], [
      'cluster',
      'multi-raft',
      'read-index',
      'lease-read',
      'snapshots',
      'fencing',
      'idempotency',
      'kv',
      'engine',
      'tables',
      'items',
      'views',
      'tenancy',
      'federation',
    ]);
    const mirrorCapabilities = resultOf(
      await http(mirrorPort, 'GET', '/capabilities', { headers: mirrorNodeAuth }),
    );
    assert.deepEqual(mirrorCapabilities['capabilities'], capabilities['capabilities']);

    const mirrorSync = await http(mirrorPort, 'POST', '/federation/sync', {
      headers: fedHeaders(mirrorFed),
    });
    assert.equal(mirrorSync.status, 200);
    assert.deepEqual(resultOf(mirrorSync), {
      clusterId: 'm1',
      topology: 'primary-standby',
      acceptLocalWrites: false,
      peers: [],
      subscriptions: [],
    });

    assertProblem(
      await http(mirrorPort, 'GET', '/capabilities'),
      'E_UNAUTHORIZED',
      401,
    );
    assertProblem(
      await http(mirrorPort, 'GET', '/federation/status', { headers: mirrorNodeAuth }),
      'E_UNAUTHORIZED',
      401,
    );
    assertProblem(await http(mirrorPort, 'GET', '/federation/status'), 'E_UNAUTHORIZED', 401);
    assertProblem(
      await http(mirrorPort, 'GET', '/federation/status', {
        headers: { authorization: 'Basic abc', ...FED_HEADER },
      }),
      'E_UNAUTHORIZED',
      401,
    );
    assertProblem(
      await http(mirrorPort, 'GET', '/federation/status', { headers: fedHeaders('wrong') }),
      'E_UNAUTHORIZED',
      401,
    );
    assertProblem(
      await http(mirrorPort, 'GET', '/federation/status', {
        headers: { authorization: `Bearer ${mirrorFed}` },
      }),
      'E_FEDERATION_PROTOCOL',
      400,
    );
    assertProblem(
      await http(mirrorPort, 'GET', '/federation/status', {
        headers: { authorization: `Bearer ${mirrorFed}`, 'x-novadb-federation': '2' },
      }),
      'E_FEDERATION_PROTOCOL',
      400,
    );
    assertProblem(
      await http(mirrorPort, 'GET', '/federation/envelopes', { headers: fedHeaders(mirrorFed) }),
      'E_METHOD_NOT_ALLOWED',
      405,
    );
    const unauthorizedRead = await http(mirrorPort, 'GET', '/kv/1');
    assertProblem(unauthorizedRead, 'E_UNAUTHORIZED', 401);
  } finally {
    await pair.cleanup();
  }
});

test('federation outbox and inbox survive restarts without replaying delivered entries', async () => {
  const mirrorDir = tempDir('novadb-fed-restart-mirror-');
  const homeDir = tempDir('novadb-fed-restart-home-');
  const homeFed = 'restart-home-fed';
  const mirrorFed = 'restart-mirror-fed';
  const mirrorConfig: FedNodeConfig = {
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: mirrorDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'm1',
      authToken: mirrorFed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 2,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  };
  const makeHome = (mirrorUrl: string): ClusterNode =>
    createNode({
      nodeId: 'h1',
      host: '127.0.0.1',
      raftPort: 0,
      httpPort: 0,
      peers: [],
      groups: 1,
      dataDir: homeDir,
      raft: FAST_RAFT,
      operationTimeoutMs: 400,
      federation: {
        clusterId: 'home',
        authToken: homeFed,
        topology: 'primary-standby',
        peers: [{ clusterId: 'm1', url: mirrorUrl, authToken: mirrorFed }],
        buckets: 2,
        dispatchIntervalMs: 600000,
        antiEntropyIntervalMs: 600000,
      },
    });
  let mirror: ClusterNode | null = null;
  let home: ClusterNode | null = null;
  try {
    mirror = createNode(mirrorConfig);
    const mirrorAddress = await mirror.start();
    home = makeHome(`http://127.0.0.1:${mirrorAddress.httpPort}`);
    const homeAddress = await home.start();
    await waitForLeaders(mirror, mirrorAddress.httpPort, 1);
    await waitForLeaders(home, homeAddress.httpPort, 1);

    assert.equal(
      (await http(homeAddress.httpPort, 'POST', '/kv/1', { body: { op: 'SET', key: 'k1', value: 'v1' } }))
        .status,
      200,
    );
    const outboxFile = join(homeDir, 'federation', 'm1.outbox.json');
    const beforeSync = parseOutboxLinkState(
      JSON.parse(readFileSync(outboxFile, 'utf8')) as unknown,
      'm1',
    );
    assert.equal(beforeSync.pending.length, 2);
    const firstEnvelope = beforeSync.pending[1] as FederationEnvelope;
    const sync = await http(homeAddress.httpPort, 'POST', '/federation/sync', {
      headers: fedHeaders(homeFed),
    });
    assert.equal(sync.status, 200);
    assert.equal(
      ((resultOf(sync)['peers'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>)[
        'delivered'
      ],
      2,
    );
    await home.close();
    await mirror.close();

    mirror = createNode(mirrorConfig);
    const mirrorRestart = await mirror.start();
    home = makeHome(`http://127.0.0.1:${mirrorRestart.httpPort}`);
    const homeRestart = await home.start();
    await waitForLeaders(mirror, mirrorRestart.httpPort, 1);
    await waitForLeaders(home, homeRestart.httpPort, 1);
    await waitFor(async () => {
      const dump = resultOf(await http(homeRestart.httpPort, 'GET', '/kv/1'))['dump'] as Record<
        string,
        unknown
      >;
      return Number(dump['appliedIndex']) >= 3;
    });

    const statusHome = resultOf(
      await http(homeRestart.httpPort, 'GET', '/federation/status', {
        headers: fedHeaders(homeFed),
      }),
    );
    const peer = (statusHome['peers'] as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >;
    assert.equal(peer['pending'], 1);
    assert.equal(peer['delivered'], 2);
    const statusMirror = resultOf(
      await http(mirrorRestart.httpPort, 'GET', '/federation/status', {
        headers: fedHeaders(mirrorFed),
      }),
    );
    assert.deepEqual(statusMirror['inbox'], { applied: 2, duplicates: 0, stale: 0 });

    const resend = await http(mirrorRestart.httpPort, 'POST', '/federation/envelopes', {
      headers: fedHeaders(mirrorFed),
      body: { origin: 'home', envelopes: [firstEnvelope] },
    });
    assert.equal(resend.status, 200);
    assert.deepEqual(resultOf(resend), {
      origin: 'home',
      applied: 0,
      duplicates: 1,
      stale: 0,
      results: [{ id: envelopeId(firstEnvelope), outcome: 'duplicate' }],
    });
    assert.equal(
      (
        await http(homeRestart.httpPort, 'POST', '/kv/1', {
          body: { op: 'SET', key: 'k2', value: 'v2' },
        })
      ).status,
      200,
    );
    const syncTwo = await http(homeRestart.httpPort, 'POST', '/federation/sync', {
      headers: fedHeaders(homeFed),
    });
    assert.equal(syncTwo.status, 200);
    const secondPeer = (resultOf(syncTwo)['peers'] as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >;
    assert.equal(secondPeer['delivered'], 2);
    assert.equal(secondPeer['pending'], 0);
    const mirrorDump = resultOf(await http(mirrorRestart.httpPort, 'GET', '/kv/1'))['dump'] as Record<
      string,
      unknown
    >;
    assert.deepEqual(mirrorDump['kv'], { k1: 'v1', k2: 'v2' });
    const inboxFile = join(mirrorDir, 'federation', 'inbox.json');
    const persistedInbox = JSON.parse(readFileSync(inboxFile, 'utf8')) as Record<string, unknown>;
    assert.equal(typeof persistedInbox['entries'], 'object');
  } finally {
    await home?.close();
    await mirror?.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(mirrorDir, { recursive: true, force: true });
  }
});

test('mirror resumes applying ledgers and treats cached request replays as duplicates', async () => {
  const mirrorDir = tempDir('novadb-fed-applying-');
  const mirrorFed = 'applying-fed';
  const config: FedNodeConfig = {
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: mirrorDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'm1',
      authToken: mirrorFed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 2,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  };
  const envelope = makeEntryEnvelope('SET', 1, 1, 'k', 'v');
  const id = envelopeId(envelope);
  const inboxPath = join(mirrorDir, 'federation', 'inbox.json');
  let mirror: ClusterNode | null = null;
  try {
    mirror = createNode(config);
    await mirror.close();
    const seeded = {
      formatVersion: 2,
      entries: { [id]: { digest: envelope.digest, status: 'applying' } },
      positions: {},
      keyWatermarks: {},
      clock: null,
      applied: 0,
      duplicates: 0,
      stale: 0,
    };
    writeFileSync(inboxPath, `${JSON.stringify(seeded)}\n`, 'utf8');

    mirror = createNode(config);
    const address = await mirror.start();
    await waitForLeaders(mirror, address.httpPort, 1);
    const applied = await http(address.httpPort, 'POST', '/federation/envelopes', {
      headers: fedHeaders(mirrorFed),
      body: { origin: 'home', envelopes: [envelope] },
    });
    assert.equal(applied.status, 200);
    assert.equal(resultOf(applied)['applied'], 1);
    const read = await http(address.httpPort, 'GET', '/kv/1/k');
    assert.equal(resultOf(read)['value'], 'v');
    await mirror.close();

    const persisted = JSON.parse(readFileSync(inboxPath, 'utf8')) as {
      entries: Record<string, { digest: string; status: string }>;
      applied: number;
    };
    assert.equal(persisted.entries[id]?.status, 'applied');
    persisted.entries[id] = { digest: envelope.digest, status: 'applying' };
    writeFileSync(inboxPath, `${JSON.stringify(persisted)}\n`, 'utf8');

    mirror = createNode(config);
    const replayAddress = await mirror.start();
    await waitForLeaders(mirror, replayAddress.httpPort, 1);
    const replay = await http(replayAddress.httpPort, 'POST', '/federation/envelopes', {
      headers: fedHeaders(mirrorFed),
      body: { origin: 'home', envelopes: [envelope] },
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(resultOf(replay), {
      origin: 'home',
      applied: 0,
      duplicates: 1,
      stale: 0,
      results: [{ id, outcome: 'duplicate' }],
    });
    const status = resultOf(
      await http(replayAddress.httpPort, 'GET', '/federation/status', {
        headers: fedHeaders(mirrorFed),
      }),
    );
    assert.deepEqual(status['inbox'], { applied: 1, duplicates: 1, stale: 0 });
  } finally {
    await mirror?.close();
    rmSync(mirrorDir, { recursive: true, force: true });
  }
});

test('mirror admission validates auth, protocol, allow list, envelopes, conflicts and idempotency', async () => {
  const dir = tempDir('novadb-fed-ingress-');
  const mirrorFed = 'ingress-fed';
  const mirror = createNode({
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'm1',
      authToken: mirrorFed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 4,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const address = await mirror.start();
  const port = address.httpPort;
  const headers = fedHeaders(mirrorFed);
  try {
    await waitForLeaders(mirror, port, 1);
    const base = makeEntryEnvelope('SET', 1, 1, 'k', 'v1');
    const post = (body: unknown, customHeaders: Record<string, string> = headers): Promise<Reply> =>
      http(port, 'POST', '/federation/envelopes', { headers: customHeaders, body });

    assertProblem(await post({ origin: 'home', envelopes: [base] }, {}), 'E_UNAUTHORIZED', 401);
    assertProblem(
      await post({ origin: 'home', envelopes: [base] }, { authorization: 'Bearer wrong', ...FED_HEADER }),
      'E_UNAUTHORIZED',
      401,
    );
    assertProblem(
      await post({ origin: 'home', envelopes: [base] }, { authorization: `Bearer ${mirrorFed}` }),
      'E_FEDERATION_PROTOCOL',
      400,
    );
    assertProblem(await post(null as unknown), 'E_FEDERATION_PROTOCOL', 400);
    assertProblem(await http(port, 'POST', '/federation/envelopes', { headers, rawBody: '[]' }), 'E_FEDERATION_PROTOCOL', 400);
    assertProblem(await post({ origin: 'home', envelopes: [base], extra: 1 }), 'E_FEDERATION_PROTOCOL', 400);
    assertProblem(await post({ origin: '-bad', envelopes: [] }), 'E_FEDERATION_PROTOCOL', 400);
    assertProblem(await post({ origin: 'evil', envelopes: [] }), 'E_FEDERATION_FORBIDDEN', 403);
    assertProblem(await post({ origin: 'home', envelopes: 'none' }), 'E_FEDERATION_PROTOCOL', 400);
    assertProblem(await post({ origin: 'home', envelopes: [] }), 'E_FEDERATION_PROTOCOL', 400);
    const tooMany = Array.from({ length: 257 }, () => base);
    assertProblem(await post({ origin: 'home', envelopes: tooMany }), 'E_FEDERATION_PROTOCOL', 400);
    const foreign = createEntryEnvelope(
      'other',
      '1',
      { index: 2, term: 1, command: { op: 'SET', key: 'x', value: 'y' } },
      { ok: true, value: 'y', previous: null, applied: 2, term: 1, duplicate: false },
      stampAt(1002, 0, 'other'),
    );
    assertProblem(await post({ origin: 'home', envelopes: [foreign] }), 'E_FEDERATION_PROTOCOL', 400);
    assertProblem(
      await post({ origin: 'home', envelopes: [{ ...base, value: 'tampered' }] }),
      'E_FEDERATION_ENVELOPE_INVALID',
      422,
    );
    const unknownGroup = createEntryEnvelope(
      'home',
      '9',
      { index: 3, term: 1, command: { op: 'SET', key: 'x', value: 'y' } },
      { ok: true, value: 'y', previous: null, applied: 3, term: 1, duplicate: false },
      stampAt(1003),
    );
    assertProblem(await post({ origin: 'home', envelopes: [unknownGroup] }), 'E_NOT_FOUND', 404);

    const applied = await post({ origin: 'home', envelopes: [base] });
    assert.equal(applied.status, 200);
    assert.deepEqual(resultOf(applied), {
      origin: 'home',
      applied: 1,
      duplicates: 0,
      stale: 0,
      results: [{ id: envelopeId(base), outcome: 'applied' }],
    });

    const conflict = makeEntryEnvelope('SET', 1, 1, 'k', 'other');
    assertProblem(await post({ origin: 'home', envelopes: [conflict] }), 'E_FEDERATION_ENVELOPE_CONFLICT', 409);
    const readAfterConflict = await http(port, 'GET', '/kv/1/k');
    assert.equal(resultOf(readAfterConflict)['value'], 'v1');

    const batchA = createEntryEnvelope(
      'home',
      '1',
      { index: 7, term: 1, command: { op: 'SET', key: 'kx', value: 'a' } },
      { ok: true, value: 'a', previous: null, applied: 7, term: 1, duplicate: false },
      stampAt(1007),
    );
    const batchB = createEntryEnvelope(
      'home',
      '1',
      { index: 7, term: 1, command: { op: 'SET', key: 'kx', value: 'b' } },
      { ok: true, value: 'b', previous: null, applied: 7, term: 1, duplicate: false },
      stampAt(1008),
    );
    assertProblem(await post({ origin: 'home', envelopes: [batchA, batchB] }), 'E_FEDERATION_ENVELOPE_CONFLICT', 409);
    const kx = await http(port, 'GET', '/kv/1/kx');
    assert.equal(resultOf(kx)['value'], null);

    const newer = makeEntryEnvelope('SET', 20, 1, 'k2', 'v20');
    const older = makeEntryEnvelope('SET', 10, 1, 'k2', 'v10');
    const mixed = await post({ origin: 'home', envelopes: [newer, newer, older] });
    assert.equal(mixed.status, 200);
    assert.deepEqual(resultOf(mixed), {
      origin: 'home',
      applied: 1,
      duplicates: 1,
      stale: 1,
      results: [
        { id: envelopeId(newer), outcome: 'applied' },
        { id: envelopeId(newer), outcome: 'duplicate' },
        { id: envelopeId(older), outcome: 'stale' },
      ],
    });
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/k2'))['value'], 'v20');

    const noop = makeEntryEnvelope('NOOP', 21, 1, '');
    const noopReply = await post({ origin: 'home', envelopes: [noop] });
    assert.equal(noopReply.status, 200);
    assert.equal((resultOf(noopReply)['results'] as Array<Record<string, unknown>>)[0]?.['outcome'], 'applied');

    const repairSameVersion = createRepairEnvelope('home', '1', 'SET', 'k2', 'v21', 20, 1, stampAt(1025));
    const equalVersion = await post({ origin: 'home', envelopes: [repairSameVersion] });
    assert.equal(equalVersion.status, 200);
    assert.equal((resultOf(equalVersion)['results'] as Array<Record<string, unknown>>)[0]?.['outcome'], 'applied');
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/k2'))['value'], 'v21');
    const repairDelete = createRepairEnvelope('home', '1', 'DELETE', 'k2', undefined, 21, 1, stampAt(1026));
    assert.equal((await post({ origin: 'home', envelopes: [repairDelete] })).status, 200);
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/k2'))['value'], null);
    const repairDuplicate = await post({ origin: 'home', envelopes: [repairDelete] });
    assert.equal(
      (resultOf(repairDuplicate)['results'] as Array<Record<string, unknown>>)[0]?.['outcome'],
      'duplicate',
    );
    const repairStale = createRepairEnvelope('home', '1', 'SET', 'k2', 'old', 5, 1, stampAt(1005));
    const staleReply = await post({ origin: 'home', envelopes: [repairStale] });
    assert.equal(
      (resultOf(staleReply)['results'] as Array<Record<string, unknown>>)[0]?.['outcome'],
      'stale',
    );
    const status = resultOf(await http(port, 'GET', '/federation/status', { headers }));
    assert.deepEqual(status['inbox'], { applied: 5, duplicates: 2, stale: 2 });
  } finally {
    await mirror.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('digest, bucket keys and quota admission follow the control-bridge contract', async () => {
  const dir = tempDir('novadb-fed-digest-');
  const mirrorFed = 'digest-fed';
  const mirror = createNode({
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 2,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'm1',
      authToken: mirrorFed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 4,
      quotaPerMinute: 100,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const address = await mirror.start();
  const port = address.httpPort;
  const headers = fedHeaders(mirrorFed);
  try {
    await waitForLeaders(mirror, port, 2);
    const envA = makeEntryEnvelope('SET', 1, 1, 'a', '1');
    const envB = makeEntryEnvelope('SET', 2, 1, 'b', '2');
    assert.equal(
      (
        await http(port, 'POST', '/federation/envelopes', {
          headers,
          body: { origin: 'home', envelopes: [envA, envB] },
        })
      ).status,
      200,
    );
    const dumpOne = resultOf(await http(port, 'GET', '/kv/1'))['dump'] as {
      kv: Record<string, string>;
      commitIndex: number;
      appliedIndex: number;
    };
    const expectedDigest = bucketDigests(dumpOne.kv, 4);

    const digestDefault = await http(port, 'POST', '/federation/digest', {
      headers,
      body: { origin: 'home' },
    });
    assert.equal(digestDefault.status, 200);
    const digestResults = resultOf(digestDefault);
    assert.equal(digestResults['origin'], 'm1');
    const groups = digestResults['groups'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      groups.map((group) => group['groupId']),
      ['1', '2'],
    );
    assert.equal(groups[0]?.['bucketCount'], 4);
    assert.equal(groups[0]?.['commitIndex'], dumpOne.commitIndex);
    assert.equal(groups[0]?.['appliedIndex'], dumpOne.appliedIndex);
    assert.deepEqual(groups[0]?.['buckets'], expectedDigest.buckets);
    assert.equal(groups[0]?.['digest'], expectedDigest.digest);
    assert.deepEqual(
      Object.keys(groups[0] as Record<string, unknown>).sort(),
      ['appliedIndex', 'bucketCount', 'buckets', 'commitIndex', 'digest', 'groupId'],
    );

    const digestSelected = await http(port, 'POST', '/federation/digest', {
      headers,
      body: { origin: 'home', groups: ['2'] },
    });
    assert.equal(
      ((resultOf(digestSelected)['groups'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>)[
        'groupId'
      ],
      '2',
    );

    const badDigestBodies: readonly (readonly [unknown, string, number])[] = [
      [null, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'home', extra: 1 }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: '-bad' }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'evil' }, 'E_FEDERATION_FORBIDDEN', 403],
      [{ origin: 'home', groups: '1' }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'home', groups: [] }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'home', groups: ['9'] }, 'E_NOT_FOUND', 404],
      [{ origin: 'home', groups: [5] }, 'E_NOT_FOUND', 404],
      [{ origin: 'home', groups: ['1', '1'] }, 'E_FEDERATION_PROTOCOL', 400],
    ];
    for (const [body, code, status] of badDigestBodies) {
      assertProblem(await http(port, 'POST', '/federation/digest', { headers, body }), code, status);
    }

    const selectedBucket = collectBucketKeys(dumpOne.kv, 4, [0, 1, 2, 3]).map((entry) => entry.key);
    const bucketReply = await http(port, 'POST', '/federation/bucket-keys', {
      headers,
      body: { origin: 'home', groupId: '1', buckets: [0, 1, 2, 3] },
    });
    assert.equal(bucketReply.status, 200);
    const bucketResults = resultOf(bucketReply);
    assert.equal(bucketResults['origin'], 'm1');
    assert.equal(bucketResults['groupId'], '1');
    assert.equal(bucketResults['bucketCount'], 4);
    assert.deepEqual(
      (bucketResults['keys'] as Array<Record<string, unknown>>).map((entry) => entry['key']),
      selectedBucket,
    );
    for (const entry of bucketResults['keys'] as Array<Record<string, unknown>>) {
      const key = entry['key'] as string;
      assert.equal(entry['digest'], valueDigest(dumpOne.kv[key] as string));
    }
    const emptyKeys = await http(port, 'POST', '/federation/bucket-keys', {
      headers,
      body: { origin: 'home', groupId: '2', buckets: [0, 1, 2, 3] },
    });
    assert.deepEqual(resultOf(emptyKeys)['keys'], []);

    const badBucketBodies: readonly (readonly [unknown, string, number])[] = [
      [null, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'home', groupId: '1', buckets: [0], extra: 1 }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: '-bad', groupId: '1', buckets: [0] }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'evil', groupId: '1', buckets: [0] }, 'E_FEDERATION_FORBIDDEN', 403],
      [{ origin: 'home', groupId: '9', buckets: [0] }, 'E_NOT_FOUND', 404],
      [{ origin: 'home', groupId: 5, buckets: [0] }, 'E_NOT_FOUND', 404],
      [{ origin: 'home', groupId: '1', buckets: '0' }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'home', groupId: '1', buckets: [] }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'home', groupId: '1', buckets: ['0'] }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'home', groupId: '1', buckets: [1.5] }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'home', groupId: '1', buckets: [-1] }, 'E_FEDERATION_PROTOCOL', 400],
      [{ origin: 'home', groupId: '1', buckets: [4] }, 'E_FEDERATION_PROTOCOL', 400],
    ];
    for (const [body, code, status] of badBucketBodies) {
      assertProblem(await http(port, 'POST', '/federation/bucket-keys', { headers, body }), code, status);
    }
  } finally {
    await mirror.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mirror quota exhaustion answers 429 with Retry-After', async () => {
  const dir = tempDir('novadb-fed-quota-');
  const mirrorFed = 'quota-fed';
  const mirror = createNode({
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'm1',
      authToken: mirrorFed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 2,
      quotaPerMinute: 1,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const address = await mirror.start();
  const headers = fedHeaders(mirrorFed);
  try {
    const first = await http(address.httpPort, 'POST', '/federation/digest', {
      headers,
      body: { origin: 'home' },
    });
    assert.equal(first.status, 200);
    const limited = await http(address.httpPort, 'POST', '/federation/digest', {
      headers,
      body: { origin: 'home' },
    });
    assertProblem(limited, 'E_FEDERATION_QUOTA_EXCEEDED', 429);
    assert.equal(limited.body?.['retryable'], true);
    const retryAfter = limited.headers.get('retry-after');
    assert.ok(retryAfter !== null && Number(retryAfter) >= 1);
  } finally {
    await mirror.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('federation timers replicate writes and repair drifted mirror state in the background', async () => {
  const mirrorDir = tempDir('novadb-fed-timer-mirror-');
  const homeDir = tempDir('novadb-fed-timer-home-');
  const homeFed = 'timer-home';
  const mirrorFed = 'timer-mirror';
  const mirror = createNode({
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: mirrorDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'm1',
      authToken: mirrorFed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 2,
      quotaPerMinute: 1_000_000,
      dispatchIntervalMs: 10,
      antiEntropyIntervalMs: 15,
    },
  });
  const mirrorAddress = await mirror.start();
  const home = createNode({
    nodeId: 'h1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: homeDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'home',
      authToken: homeFed,
      topology: 'primary-standby',
      peers: [{ clusterId: 'm1', url: `http://127.0.0.1:${mirrorAddress.httpPort}`, authToken: mirrorFed }],
      buckets: 2,
      dispatchIntervalMs: 10,
      antiEntropyIntervalMs: 15,
    },
  });
  const homeAddress = await home.start();
  try {
    await waitForLeaders(mirror, mirrorAddress.httpPort, 1);
    await waitForLeaders(home, homeAddress.httpPort, 1);
    assert.equal(
      (
        await http(homeAddress.httpPort, 'POST', '/kv/1', {
          body: { op: 'SET', key: 'k', value: 'home-value' },
        })
      ).status,
      200,
    );
    await waitFor(async () => {
      const read = await http(mirrorAddress.httpPort, 'GET', '/kv/1/k');
      return read.status === 200 && resultOf(read)['value'] === 'home-value';
    });

    await mirror.propose('1', { op: 'SET', key: 'drift', value: 'stray' });
    await mirror.propose('1', { op: 'SET', key: 'k', value: 'drifted' });
    await waitFor(async () => {
      const mirrorDump = resultOf(await http(mirrorAddress.httpPort, 'GET', '/kv/1'))['dump'] as Record<
        string,
        unknown
      >;
      return JSON.stringify(mirrorDump['kv']) === JSON.stringify({ k: 'home-value' });
    });
    await waitFor(async () => {
      const status = resultOf(
        await http(homeAddress.httpPort, 'GET', '/federation/status', { headers: fedHeaders(homeFed) }),
      );
      const peer = (status['peers'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
      return Number(peer['repaired']) >= 2 && Number(peer['rounds']) >= 2;
    });
  } finally {
    await home.close();
    await mirror.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(mirrorDir, { recursive: true, force: true });
  }
});

test('mirror reapplies repeated repairs after drift and rejects outdated repairs', async () => {
  const dir = tempDir('novadb-fed-repair-');
  const mirrorFed = 'repair-fed';
  const mirror = createNode({
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'm1',
      authToken: mirrorFed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 2,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const address = await mirror.start();
  const port = address.httpPort;
  const headers = fedHeaders(mirrorFed);
  try {
    await waitForLeaders(mirror, port, 1);
    const post = (envelope: FederationEnvelope): Promise<Reply> =>
      http(port, 'POST', '/federation/envelopes', {
        headers,
        body: { origin: 'home', envelopes: [envelope] },
      });
    const repair = createRepairEnvelope('home', '1', 'SET', 'k', 'v', 5, 1, stampAt(5000));
    const first = await post(repair);
    assert.equal(first.status, 200);
    assert.deepEqual(resultOf(first), {
      origin: 'home',
      applied: 1,
      duplicates: 0,
      stale: 0,
      results: [{ id: envelopeId(repair), outcome: 'applied' }],
    });
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/k'))['value'], 'v');

    const duplicate = await post(repair);
    assert.deepEqual(resultOf(duplicate), {
      origin: 'home',
      applied: 0,
      duplicates: 1,
      stale: 0,
      results: [{ id: envelopeId(repair), outcome: 'duplicate' }],
    });

    await mirror.propose('1', { op: 'SET', key: 'k', value: 'drifted' });
    const healed = await post(repair);
    assert.deepEqual(resultOf(healed), {
      origin: 'home',
      applied: 1,
      duplicates: 0,
      stale: 0,
      results: [{ id: envelopeId(repair), outcome: 'applied' }],
    });
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/k'))['value'], 'v');

    await mirror.propose('1', { op: 'SET', key: 'k', value: 'drifted-again' });
    const healedAgain = await post(repair);
    assert.equal(healedAgain.status, 200);
    assert.equal(resultOf(healedAgain)['applied'], 1);
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/k'))['value'], 'v');

    const outdated = createRepairEnvelope('home', '1', 'SET', 'k', 'obsolete', 4, 1, stampAt(4000));
    const stale = await post(outdated);
    assert.equal(stale.status, 200);
    assert.deepEqual(resultOf(stale), {
      origin: 'home',
      applied: 0,
      duplicates: 0,
      stale: 1,
      results: [{ id: envelopeId(outdated), outcome: 'stale' }],
    });
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/k'))['value'], 'v');

    const newer = createRepairEnvelope('home', '1', 'SET', 'k', 'w', 6, 1, stampAt(6000));
    const newerReply = await post(newer);
    assert.equal(newerReply.status, 200);
    assert.equal(resultOf(newerReply)['applied'], 1);
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/k'))['value'], 'w');
    const outdatedAgain = await post(repair);
    assert.deepEqual(resultOf(outdatedAgain), {
      origin: 'home',
      applied: 0,
      duplicates: 0,
      stale: 1,
      results: [{ id: envelopeId(repair), outcome: 'stale' }],
    });
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/k'))['value'], 'w');

    const genesis = createRepairEnvelope('home', '1', 'SET', 'zero', 'z', 0, 1, stampAt(1));
    const genesisFirst = await post(genesis);
    assert.equal(genesisFirst.status, 200);
    assert.equal(resultOf(genesisFirst)['applied'], 1);
    const genesisReplay = await post(genesis);
    assert.equal(genesisReplay.status, 200);
    assert.equal(resultOf(genesisReplay)['duplicates'], 1);
    assert.equal(resultOf(await http(port, 'GET', '/kv/1/zero'))['value'], 'z');

    const status = resultOf(await http(port, 'GET', '/federation/status', { headers }));
    assert.deepEqual(status['inbox'], { applied: 5, duplicates: 2, stale: 2 });
  } finally {
    await mirror.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('federation control routes validate bodies and requeue dead letters', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end('{"code":"E_FEDERATION_FORBIDDEN"}');
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  const dir = tempDir('novadb-fed-routes-');
  const homeFed = 'routes-fed';
  const home = createNode({
    nodeId: 'h1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'home',
      authToken: homeFed,
      topology: 'primary-standby',
      peers: [{ clusterId: 'm1', url: `http://127.0.0.1:${address.port}`, authToken: 'mf' }],
      buckets: 2,
      timeoutMs: 200,
      maxAttempts: 1,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const homeAddress = await home.start();
  const port = homeAddress.httpPort;
  const headers = fedHeaders(homeFed);
  try {
    await waitForLeaders(home, port, 1);
    assert.equal(
      (await http(port, 'POST', '/kv/1', { body: { op: 'SET', key: 'k', value: 'v' } })).status,
      200,
    );
    assertProblem(
      await http(port, 'POST', '/federation/sync', { headers, rawBody: '[]' }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/federation/sync', { headers, body: { extra: 1 } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/federation/retry', { headers, rawBody: '[]' }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/federation/retry', { headers, body: {} }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/federation/retry', { headers, body: { peer: 5 } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/federation/retry', { headers, body: { peer: '' } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/federation/retry', { headers, body: { peer: 'm1', extra: 1 } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/federation/retry', { headers, body: { peer: 'unknown' } }),
      'E_NOT_FOUND',
      404,
    );

    const sync = await http(port, 'POST', '/federation/sync', { headers, body: {} });
    assert.equal(sync.status, 200);
    const peer = (resultOf(sync)['peers'] as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >;
    assert.equal(peer['dispatched'], 2);
    assert.equal(peer['deadLettered'], 2);
    assert.equal(peer['pending'], 0);
    assert.equal(peer['deadLetters'], 2);
    assert.match(String(peer['lastError']), /^E_FEDERATION_FORBIDDEN: /);

    const retried = await http(port, 'POST', '/federation/retry', {
      headers,
      body: { peer: 'm1' },
    });
    assert.equal(retried.status, 200);
    assert.deepEqual(resultOf(retried), { peer: 'm1', requeued: 2 });
    const retriedAgain = await http(port, 'POST', '/federation/retry', {
      headers,
      body: { peer: 'm1' },
    });
    assert.equal(retriedAgain.status, 200);
    assert.deepEqual(resultOf(retriedAgain), { peer: 'm1', requeued: 0 });
    const status = resultOf(await http(port, 'GET', '/federation/status', { headers }));
    const statusPeer = (status['peers'] as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >;
    assert.equal(statusPeer['pending'], 2);
    assert.equal(statusPeer['deadLetters'], 0);
  } finally {
    await home.close();
    rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

test('nodes without federation authenticate before answering federation paths', async () => {
  const dir = tempDir('novadb-fed-off-');
  const node = createNode({
    nodeId: 's1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    authToken: 'node-secret',
  });
  const address = await node.start();
  try {
    assertProblem(
      await http(address.httpPort, 'GET', '/federation/status'),
      'E_UNAUTHORIZED',
      401,
    );
    assertProblem(
      await http(address.httpPort, 'GET', '/federation/status', {
        headers: { authorization: 'Bearer node-secret' },
      }),
      'E_NOT_FOUND',
      404,
    );
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('active-active nodes converge concurrent writes by HLC stamps without relay loops', async () => {
  const dirA = tempDir('novadb-fed-active-a-');
  const dirB = tempDir('novadb-fed-active-b-');
  const fedA = 'active-fed-a';
  const fedB = 'active-fed-b';
  const portA = await freePort();
  const portB = await freePort();
  const nodeA = createNode({
    nodeId: 'a1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: portA,
    peers: [],
    groups: 1,
    dataDir: dirA,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'site-a',
      authToken: fedA,
      topology: 'active-active',
      acceptLocalWrites: true,
      peers: [{ clusterId: 'site-b', url: `http://127.0.0.1:${portB}`, authToken: fedB }],
      allow: ['site-b'],
      buckets: 2,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const nodeB = createNode({
    nodeId: 'b1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: portB,
    peers: [],
    groups: 1,
    dataDir: dirB,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'site-b',
      authToken: fedB,
      topology: 'active-active',
      acceptLocalWrites: true,
      peers: [{ clusterId: 'site-a', url: `http://127.0.0.1:${portA}`, authToken: fedA }],
      allow: ['site-a'],
      buckets: 2,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  try {
    await nodeB.start();
    await nodeA.start();
    await waitForLeaders(nodeA, portA, 1);
    await waitForLeaders(nodeB, portB, 1);

    const syncBoth = async (): Promise<void> => {
      for (const [port, token] of [
        [portA, fedA],
        [portB, fedB],
      ] as const) {
        const reply = await http(port, 'POST', '/federation/sync', {
          headers: fedHeaders(token),
          body: {},
        });
        assert.equal(reply.status, 200);
      }
    };
    const peerOf = async (port: number, token: string): Promise<Record<string, unknown>> => {
      const status = resultOf(
        await http(port, 'GET', '/federation/status', { headers: fedHeaders(token) }),
      );
      return (status['peers'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    };
    const inboxOf = async (port: number, token: string): Promise<Record<string, unknown>> => {
      const status = resultOf(
        await http(port, 'GET', '/federation/status', { headers: fedHeaders(token) }),
      );
      return status['inbox'] as Record<string, unknown>;
    };
    const valueAt = async (port: number, key: string): Promise<unknown> => {
      const reply = await http(port, 'GET', `/kv/1/${key}`);
      assert.equal(reply.status, 200);
      return resultOf(reply)['value'];
    };

    await waitFor(async () => {
      await syncBoth();
      const a = await peerOf(portA, fedA);
      const b = await peerOf(portB, fedB);
      return a['pending'] === 0 && b['pending'] === 0 ? true : false;
    });

    assert.equal(
      (
        await http(portA, 'POST', '/kv/1', {
          body: { op: 'SET', key: 'k', value: 'from-a' },
        })
      ).status,
      200,
    );
    await waitFor(async () => {
      await syncBoth();
      return (await valueAt(portA, 'k')) === 'from-a' && (await valueAt(portB, 'k')) === 'from-a'
        ? true
        : false;
    });
    assert.equal(
      (
        await http(portB, 'POST', '/kv/1', {
          body: { op: 'SET', key: 'k', value: 'from-b' },
        })
      ).status,
      200,
    );
    await waitFor(async () => {
      await syncBoth();
      return (await valueAt(portA, 'k')) === 'from-b' && (await valueAt(portB, 'k')) === 'from-b'
        ? true
        : false;
    });

    assert.equal(
      (
        await http(portA, 'POST', '/kv/1', {
          body: { op: 'SET', key: 'shared', value: 'a-side' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await http(portB, 'POST', '/kv/1', {
          body: { op: 'SET', key: 'shared', value: 'b-side' },
        })
      ).status,
      200,
    );
    const outboxStamp = (dir: string, peerId: string, key: string): string => {
      const state = parseOutboxLinkState(
        JSON.parse(readFileSync(join(dir, 'federation', `${peerId}.outbox.json`), 'utf8')) as unknown,
        peerId,
      );
      const envelope = state.pending.find(
        (candidate) => candidate.kind === 'entry' && candidate.op === 'SET' && candidate.key === key,
      );
      assert.ok(envelope !== undefined);
      return envelope.stamp;
    };
    const stampA = outboxStamp(dirA, 'site-b', 'shared');
    const stampB = outboxStamp(dirB, 'site-a', 'shared');
    const expected = compareStamps(stampA, stampB) > 0 ? 'a-side' : 'b-side';
    await waitFor(async () => {
      await syncBoth();
      return (await valueAt(portA, 'shared')) === expected &&
        (await valueAt(portB, 'shared')) === expected
        ? true
        : false;
    });

    const settledInboxA = await inboxOf(portA, fedA);
    const settledInboxB = await inboxOf(portB, fedB);
    const settledPeerA = await peerOf(portA, fedA);
    const settledPeerB = await peerOf(portB, fedB);
    for (let round = 0; round < 10; round += 1) {
      for (const [port, token] of [
        [portA, fedA],
        [portB, fedB],
      ] as const) {
        const reply = await http(port, 'POST', '/federation/sync', {
          headers: fedHeaders(token),
          body: {},
        });
        const peer = ((resultOf(reply)['peers'] as Array<Record<string, unknown>>)[0] ??
          {}) as Record<string, unknown>;
        assert.equal(peer['dispatched'], 0);
        assert.equal(peer['delivered'], 0);
        assert.equal(peer['repairsPushed'], 0);
        assert.equal(peer['bucketsDiffering'], 0);
        assert.equal(peer['converged'], true);
        assert.equal(peer['lastError'], null);
      }
    }
    assert.deepEqual(await inboxOf(portA, fedA), settledInboxA);
    assert.deepEqual(await inboxOf(portB, fedB), settledInboxB);
    for (const [port, token, settled] of [
      [portA, fedA, settledPeerA],
      [portB, fedB, settledPeerB],
    ] as const) {
      const peer = await peerOf(port, token);
      for (const field of ['pending', 'deadLetters', 'delivered', 'duplicates', 'repaired']) {
        assert.equal(peer[field], settled[field]);
      }
      assert.equal(Number(peer['rounds']), Number(settled['rounds']) + 10);
      assert.equal(peer['lastError'], null);
    }

    for (const dir of [dirA, dirB]) {
      const persisted = JSON.parse(
        readFileSync(join(dir, 'federation', 'inbox.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal(persisted['formatVersion'], 2);
      assert.notEqual(persisted['clock'], null);
      assert.ok(Object.keys(persisted['positions'] as Record<string, unknown>).length > 0);
      const watermarks = persisted['keyWatermarks'] as Record<string, unknown>;
      assert.ok(watermarks[JSON.stringify(['1', 'shared'])] !== undefined);
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('equal-stamp repairs resolve by value digest and tombstones instead of arrival order', async () => {
  const dir = tempDir('novadb-fed-tie-');
  const fed = 'tie-fed';
  const node = createNode({
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'm1',
      authToken: fed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 2,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const address = await node.start();
  const port = address.httpPort;
  const headers = fedHeaders(fed);
  try {
    await waitForLeaders(node, port, 1);
    const post = (envelope: FederationEnvelope): Promise<Reply> =>
      http(port, 'POST', '/federation/envelopes', {
        headers,
        body: { origin: 'home', envelopes: [envelope] },
      });
    const valueAt = async (): Promise<unknown> =>
      resultOf(await http(port, 'GET', '/kv/1/k'))['value'];
    const stamp = stampAt(7000);
    const sorted = ['tie-a', 'tie-b', 'tie-c']
      .map((value) => ({ value, digest: valueDigest(value) }))
      .sort((left, right) => (left.digest < right.digest ? -1 : 1));
    const low = sorted[0] as { value: string; digest: string };
    const high = sorted[sorted.length - 1] as { value: string; digest: string };

    assert.equal(
      resultOf(await post(createRepairEnvelope('home', '1', 'SET', 'k', low.value, 5, 1, stamp)))['applied'],
      1,
    );
    assert.equal(await valueAt(), low.value);
    assert.equal(
      resultOf(await post(createRepairEnvelope('home', '1', 'SET', 'k', low.value, 5, 1, stamp)))['duplicates'],
      1,
    );
    assert.equal(
      resultOf(await post(createRepairEnvelope('home', '1', 'SET', 'k', high.value, 6, 1, stamp)))['applied'],
      1,
    );
    assert.equal(await valueAt(), high.value);
    assert.equal(
      resultOf(await post(createRepairEnvelope('home', '1', 'SET', 'k', low.value, 7, 1, stamp)))['stale'],
      1,
    );
    assert.equal(await valueAt(), high.value);
    assert.equal(
      resultOf(await post(createRepairEnvelope('home', '1', 'DELETE', 'k', undefined, 8, 1, stamp)))['stale'],
      1,
    );
    assert.equal(await valueAt(), high.value);

    const later = stampAt(8000);
    assert.equal(
      resultOf(await post(createRepairEnvelope('home', '1', 'DELETE', 'k', undefined, 9, 1, later)))['applied'],
      1,
    );
    assert.equal(await valueAt(), null);
    assert.equal(
      resultOf(await post(createRepairEnvelope('home', '1', 'SET', 'k', 'revived', 10, 1, later)))['applied'],
      1,
    );
    assert.equal(await valueAt(), 'revived');
    const persisted = JSON.parse(
      readFileSync(join(dir, 'federation', 'inbox.json'), 'utf8'),
    ) as Record<string, unknown>;
    const watermarks = persisted['keyWatermarks'] as Record<string, Record<string, unknown>>;
    assert.equal(watermarks[JSON.stringify(['1', 'k'])]?.['valueDigest'], valueDigest('revived'));
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh inbox after a committed entry dedups through command idempotency', async () => {
  const dir = tempDir('novadb-fed-fresh-inbox-');
  const fed = 'fresh-fed';
  const config: FedNodeConfig = {
    nodeId: 'm1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    federation: {
      clusterId: 'm1',
      authToken: fed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      allow: ['home'],
      buckets: 2,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  };
  const envelope = makeEntryEnvelope('SET', 1, 1, 'k', 'v');
  let node: ClusterNode | null = null;
  try {
    node = createNode(config);
    const first = await node.start();
    await waitForLeaders(node, first.httpPort, 1);
    const applied = await http(first.httpPort, 'POST', '/federation/envelopes', {
      headers: fedHeaders(fed),
      body: { origin: 'home', envelopes: [envelope] },
    });
    assert.equal(applied.status, 200);
    assert.equal(resultOf(applied)['applied'], 1);
    await node.close();
    node = null;
    rmSync(join(dir, 'federation', 'inbox.json'));

    node = createNode(config);
    const second = await node.start();
    await waitForLeaders(node, second.httpPort, 1);
    const replay = await http(second.httpPort, 'POST', '/federation/envelopes', {
      headers: fedHeaders(fed),
      body: { origin: 'home', envelopes: [envelope] },
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(resultOf(replay), {
      origin: 'home',
      applied: 0,
      duplicates: 1,
      stale: 0,
      results: [{ id: envelopeId(envelope), outcome: 'duplicate' }],
    });
    assert.equal(resultOf(await http(second.httpPort, 'GET', '/kv/1/k'))['value'], 'v');
    const status = resultOf(
      await http(second.httpPort, 'GET', '/federation/status', {
        headers: fedHeaders(fed),
      }),
    );
    assert.deepEqual(status['inbox'], { applied: 0, duplicates: 1, stale: 0 });
  } finally {
    await node?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read-only standby subscribes to primary watermarks and reports replication lag', async () => {
  const standbyDir = tempDir('novadb-fed-standby-');
  const primaryDir = tempDir('novadb-fed-primary-');
  const standbyFed = 'standby-fed-secret';
  const primaryFed = 'primary-fed-secret';
  const standbyPort = await freePort();
  const primaryPort = await freePort();
  const standbyUrl = `http://127.0.0.1:${standbyPort}`;
  const primaryUrl = `http://127.0.0.1:${primaryPort}`;
  const standby = createNode({
    nodeId: 's1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: standbyPort,
    peers: [],
    groups: 1,
    dataDir: standbyDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    authToken: 'standby-node-secret',
    federation: {
      clusterId: 'm1',
      authToken: standbyFed,
      topology: 'primary-standby',
      acceptLocalWrites: false,
      peers: [{ clusterId: 'home', url: primaryUrl, authToken: primaryFed }],
      allow: ['home'],
      buckets: 2,
      dispatchIntervalMs: 20,
      antiEntropyIntervalMs: 600000,
    },
  });
  const standbyAddress = await standby.start();
  const primary = createNode({
    nodeId: 'h1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: primaryPort,
    peers: [],
    groups: 1,
    dataDir: primaryDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    authToken: 'primary-node-secret',
    federation: {
      clusterId: 'home',
      authToken: primaryFed,
      topology: 'primary-standby',
      acceptLocalWrites: true,
      peers: [{ clusterId: 'm1', url: standbyUrl, authToken: standbyFed }],
      buckets: 2,
      batchSize: 4,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  });
  const primaryAddress = await primary.start();
  try {
    await waitForLeaders(standby, standbyAddress.httpPort, 1, 'standby-node-secret');
    await waitForLeaders(primary, primaryAddress.httpPort, 1, 'primary-node-secret');
    assert.equal(
      (
        await http(primaryAddress.httpPort, 'POST', '/kv/1', {
          headers: { authorization: 'Bearer primary-node-secret' },
          body: { op: 'SET', key: 'alpha', value: 'one' },
        })
      ).status,
      200,
    );
    await waitFor(async () => {
      const reply = await http(standbyAddress.httpPort, 'GET', '/federation/status', {
        headers: fedHeaders(standbyFed),
      });
      if (reply.status !== 200) return false;
      const results = resultOf(reply);
      const subscriptions = results['subscriptions'] as Array<Record<string, unknown>>;
      const subscription = subscriptions[0];
      return (
        subscription !== undefined &&
        Number(subscription['remoteApplied']) >= 2 &&
        subscription['lastError'] === null &&
        subscription['lag'] ===
          Math.max(0, Number(subscription['remoteApplied']) - Number(subscription['localApplied']))
      );
    });
    const statusReply = await http(standbyAddress.httpPort, 'GET', '/federation/status', {
      headers: fedHeaders(standbyFed),
    });
    assert.equal(statusReply.status, 200);
    const statusResults = resultOf(statusReply);
    assert.deepEqual(statusResults['peers'], []);
    const subscription = (statusResults['subscriptions'] as Array<Record<string, unknown>>)[0];
    assert.equal(subscription?.['clusterId'], 'home');
    assert.equal(subscription?.['url'], primaryUrl);
    assert.ok(Number(subscription?.['rounds']) >= 1);

    const rejected = await http(standbyAddress.httpPort, 'POST', '/kv/1', {
      headers: { authorization: 'Bearer standby-node-secret' },
      body: { op: 'SET', key: 'local', value: 'nope' },
    });
    assertProblem(rejected, 'E_FEDERATION_READ_ONLY', 409);

    assert.equal(
      (
        await http(primaryAddress.httpPort, 'POST', '/federation/sync', {
          headers: fedHeaders(primaryFed),
          body: {},
        })
      ).status,
      200,
    );
    await waitFor(async () => {
      const reply = await http(standbyAddress.httpPort, 'GET', '/federation/status', {
        headers: fedHeaders(standbyFed),
      });
      if (reply.status !== 200) return false;
      const subscriptions = resultOf(reply)['subscriptions'] as Array<Record<string, unknown>>;
      const state = subscriptions[0];
      return (
        state !== undefined &&
        Number(state['rounds']) >= 2 &&
        state['lastError'] === null &&
        Number(state['remoteApplied']) >= 2 &&
        state['lag'] === 0
      );
    });
    const afterSync = await http(standbyAddress.httpPort, 'GET', '/federation/status', {
      headers: fedHeaders(standbyFed),
    });
    const afterSyncState = (resultOf(afterSync)['subscriptions'] as Array<Record<string, unknown>>)[0];
    assert.equal(afterSyncState?.['lastError'], null);
    assert.equal(afterSyncState?.['lag'], 0);
    assert.equal(afterSyncState?.['localApplied'], afterSyncState?.['remoteApplied']);
  } finally {
    await primary.close();
    await standby.close();
    rmSync(primaryDir, { recursive: true, force: true });
    rmSync(standbyDir, { recursive: true, force: true });
  }
});
