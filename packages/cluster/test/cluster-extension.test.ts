import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '@agentix-e/novadb-node';
import {
  ClusterConfigError,
  ClusterNode,
  type ClusterFederationExtension,
  type ClusterFederationFactory,
  type ClusterFederationHost,
  type ClusterNodeConfig,
  type RaftConfig,
} from '../src/index.ts';

interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown> | null;
}

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 120,
  heartbeatIntervalMs: 25,
  leaseDurationMs: 80,
  rpcTimeoutMs: 200,
  snapshotThresholdEntries: 8,
  tickIntervalMs: 5,
};

async function http(
  port: number,
  method: string,
  path: string,
  options: { readonly body?: unknown; readonly headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (payload !== undefined && headers['content-type'] === undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  const body = text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>);
  return { status: response.status, headers: response.headers, body };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  throw new Error('condition was not met before timeout');
}

function resultsOf(reply: Reply): Record<string, unknown> {
  assert.ok(reply.body !== null);
  return reply.body['results'] as Record<string, unknown>;
}

function assertProblem(reply: Reply, code: string, status: number): void {
  assert.equal(reply.status, status);
  assert.ok(reply.body !== null);
  assert.equal(reply.body['code'], code);
  assert.equal(reply.body['status'], status);
}

interface FakeState {
  started: number;
  stopped: number;
  reloadCalls: unknown[];
  authorizeCalls: number;
  applied: Array<{ readonly groupId: string; readonly index: number }>;
  host: ClusterFederationHost | null;
}

function fakeExtension(
  acceptLocalWrites: boolean,
): { readonly state: FakeState; readonly factory: ClusterFederationFactory } {
  const state: FakeState = { started: 0, stopped: 0, reloadCalls: [], authorizeCalls: 0, applied: [], host: null };
  const factory: ClusterFederationFactory = (host) => {
    state.host = host;
    const extension: ClusterFederationExtension = {
      acceptLocalWrites,
      ownsPath: (pathname) => pathname.startsWith('/federation/'),
      authorize: (headers) => {
        state.authorizeCalls += 1;
        if (headers.authorization !== 'Bearer ext-secret') {
          throw new NovaError('E_UNAUTHORIZED', 'extension token is required');
        }
      },
      start: () => {
        state.started += 1;
      },
      stop: async () => {
        state.stopped += 1;
      },
      reloadTransportTls: async (input) => {
        state.reloadCalls.push(input);
        return { tlsReloads: state.reloadCalls.length };
      },
      onApplied: (groupId, entry) => {
        state.applied.push({ groupId, index: entry.index });
      },
      summary: () => ({
        allow: ['peer-a'],
        timeoutMs: 250,
        quotaPerMinute: 12,
        remoteKnowsLocalWatermark: false,
      }),
      registerRoutes: (registrar) => {
        registrar.get('/federation/probe', (context) => ({
          ok: true,
          header: context.headers['x-probe'] ?? null,
          applied: registrar.applied(),
        }));
        registrar.post('/federation/echo', async (context) => ({ echo: context.body }));
        registrar.get('/federation/boom', () => {
          throw new NovaError('E_VALIDATION_FAILED', 'extension refused the probe');
        });
        registrar.get('/federation/quota', () => {
          throw new NovaError('E_FEDERATION_QUOTA_EXCEEDED', 'extension quota exhausted', {
            retryAfterSeconds: 3,
          });
        });
      },
    };
    return extension;
  };
  return { state, factory };
}

async function waitForLeader(port: number, nodeId: string, token?: string): Promise<void> {
  const headers = token === undefined ? {} : { authorization: `Bearer ${token}` };
  await waitFor(async () => {
    const reply = await http(port, 'GET', '/control/cluster/groups/1/leader', { headers });
    if (reply.status !== 200) return false;
    const leader = resultsOf(reply)['leader'] as Record<string, unknown>;
    return leader['leaderId'] === nodeId;
  });
}

test('cluster node validates the federation factory and hosts an injected extension end to end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-ext-'));
  let node: ClusterNode | null = null;
  try {
    const invalid: ClusterNodeConfig = {
      nodeId: 'n1',
      host: '127.0.0.1',
      raftPort: 0,
      httpPort: 0,
      peers: [],
      groups: 1,
      dataDir: dir,
      raft: FAST_RAFT,
      federation: 'not-a-factory' as unknown as ClusterFederationFactory,
    };
    assert.throws(
      () => new ClusterNode(invalid),
      (error: unknown) =>
        error instanceof ClusterConfigError && /federation must be an extension factory function/.test(error.message),
    );

    const { state, factory } = fakeExtension(true);
    node = new ClusterNode({
      nodeId: 'n1',
      host: '127.0.0.1',
      raftPort: 0,
      httpPort: 0,
      peers: [],
      groups: 1,
      dataDir: dir,
      raft: FAST_RAFT,
      operationTimeoutMs: 300,
      authToken: 'node-secret',
      federation: factory,
    });
    assert.deepEqual(state.host?.groups, ['1']);
    assert.equal(state.host?.dataDir, dir);
    const address = await node.start();
    const port = address.httpPort;
    assert.equal(state.started, 1);
    await waitForLeader(port, 'n1', 'node-secret');

    const nodeAuth = { authorization: 'Bearer node-secret' };
    const unauthorized = await http(port, 'GET', '/capabilities');
    assertProblem(unauthorized, 'E_UNAUTHORIZED', 401);
    const capabilities = await http(port, 'GET', '/capabilities', { headers: nodeAuth });
    assert.equal(capabilities.status, 200);
    const capabilityList = resultsOf(capabilities)['capabilities'] as string[];
    assert.equal(capabilityList.includes('federation'), true);

    const clusterInfo = await http(port, 'GET', '/cluster?include=federation', { headers: nodeAuth });
    assert.equal(clusterInfo.status, 200);
    const cluster = resultsOf(clusterInfo)['cluster'] as Record<string, unknown>;
    assert.deepEqual(cluster['federation'], {
      allow: ['peer-a'],
      timeoutMs: 250,
      quotaPerMinute: 12,
      remoteKnowsLocalWatermark: false,
    });

    const denied = await http(port, 'GET', '/federation/probe');
    assertProblem(denied, 'E_UNAUTHORIZED', 401);
    assert.equal(state.authorizeCalls, 1);

    const probe = await http(port, 'GET', '/federation/probe', {
      headers: { authorization: 'Bearer ext-secret', 'x-probe': 'yes' },
    });
    assert.equal(probe.status, 200);
    assert.deepEqual(resultsOf(probe), { ok: true, header: 'yes', applied: 2 });

    const echo = await http(port, 'POST', '/federation/echo', {
      headers: { authorization: 'Bearer ext-secret' },
      body: { nested: [1, 2] },
    });
    assert.equal(echo.status, 200);
    assert.deepEqual(resultsOf(echo), { echo: { nested: [1, 2] } });

    const boom = await http(port, 'GET', '/federation/boom', {
      headers: { authorization: 'Bearer ext-secret' },
    });
    assertProblem(boom, 'E_VALIDATION_FAILED', 400);

    const quota = await http(port, 'GET', '/federation/quota', {
      headers: { authorization: 'Bearer ext-secret' },
    });
    assertProblem(quota, 'E_FEDERATION_QUOTA_EXCEEDED', 429);
    assert.equal(quota.headers.get('retry-after'), '3');

    const host = state.host as ClusterFederationHost;
    const dumpedBefore = host.dump('1');
    assert.equal(dumpedBefore.groupId, '1');
    const written = await host.propose('1', { op: 'SET', key: 'ext-key', value: 'ext-value' }, { requestId: 'ext-1' });
    assert.equal(written.applied >= 1, true);
    const writtenWithoutOptions = await host.propose('1', { op: 'SET', key: 'ext-key-2', value: 'ext-value-2' });
    assert.equal(writtenWithoutOptions.applied >= written.applied, true);
    assert.equal(host.dump('1').kv['ext-key'], 'ext-value');
    assert.equal(state.applied.length >= 1, true);
    assert.equal(state.applied[state.applied.length - 1]?.groupId, '1');

    const read = await http(port, 'GET', '/kv/1/ext-key', { headers: nodeAuth });
    assert.equal(read.status, 200);
    assert.equal(resultsOf(read)['value'], 'ext-value');

    await node.close();
    assert.equal(state.stopped, 1);
  } finally {
    if (node !== null) await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a read-only federation extension switches the cluster gateway into read-only writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-ext-mirror-'));
  let node: ClusterNode | null = null;
  try {
    const { state, factory } = fakeExtension(false);
    node = new ClusterNode({
      nodeId: 'm1',
      host: '127.0.0.1',
      raftPort: 0,
      httpPort: 0,
      peers: [],
      groups: 1,
      dataDir: dir,
      raft: FAST_RAFT,
      operationTimeoutMs: 300,
      authToken: 'node-secret',
      federation: factory,
    });
    const address = await node.start();
    const port = address.httpPort;
    await waitForLeader(port, 'm1', 'node-secret');
    const write = await http(port, 'POST', '/kv/1', {
      headers: { authorization: 'Bearer node-secret' },
      body: { op: 'SET', key: 'k', value: 'v' },
    });
    assertProblem(write, 'E_FEDERATION_READ_ONLY', 409);
    assert.equal(state.authorizeCalls, 0);
    await node.close();
    assert.equal(state.stopped, 1);
  } finally {
    if (node !== null) await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
