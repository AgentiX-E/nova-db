import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo, Server as NetServer, Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import {
  ClusterNode,
  forwardErrorFields,
  groupForKey,
  mapTransportCode,
  parseClusterCommand,
  parseClusterNodeConfig,
  toNovaTransportError,
  type ClusterNodeConfig,
} from '../src/cluster/node.ts';
import { ClusterConfigError, type RaftConfig } from '../src/cluster/raft.ts';
import { ClusterFrameDecoder, encodeClusterFrame } from '../src/cluster/protocol.ts';
import type { ClusterMessage, RequestVoteMessage } from '../src/cluster/protocol.ts';
import { ClusterTransport, ClusterTransportError } from '../src/cluster/transport.ts';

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
  electionTimeoutMs: 100,
  heartbeatIntervalMs: 20,
  leaseDurationMs: 80,
  rpcTimeoutMs: 100,
  snapshotThresholdEntries: 4,
  snapshotChunkBytes: 1024,
  tickIntervalMs: 5,
};

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-cluster-node-'));
}

function makeNode(overrides: Partial<ClusterNodeConfig> = {}): { node: ClusterNode; dir: string } {
  const dir = tempDir();
  const node = new ClusterNode({
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 200,
    ...overrides,
  });
  return { node, dir };
}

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
  return { status: response.status, headers: response.headers, body: parsed as Record<string, unknown> | null };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  throw new Error('condition was not met before timeout');
}

function assertProblem(reply: Reply, code: string, status: number): void {
  assert.equal(reply.status, status);
  assert.ok(reply.body !== null);
  assert.equal(reply.body['type'], `urn:novadb:error:${code}`);
  assert.equal(reply.body['code'], code);
  assert.equal(reply.body['status'], status);
}

function resultOf(reply: Reply): Record<string, unknown> {
  assert.ok(reply.body !== null);
  return reply.body['results'] as Record<string, unknown>;
}

function isNovaCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof NovaError && error.code === code;
}

function isTransportCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof ClusterTransportError && error.code === code;
}

test('cluster configuration and helper parsers enforce every contract boundary', () => {
  const valid: ClusterNodeConfig = {
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [{ nodeId: 'n2', host: '127.0.0.1', port: 7102 }],
    groups: 2,
    dataDir: '/tmp/novadb-config-check',
  };
  const parsed = parseClusterNodeConfig(valid);
  assert.equal(parsed.nodeId, 'n1');
  assert.equal(parsed.groups, 2);
  assert.equal(parsed.operationTimeoutMs, 3000);
  assert.equal(parsed.raft.electionTimeoutMs, 600);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.peers), true);
  assert.equal('authToken' in parsed, false);

  const configured = parseClusterNodeConfig({
    ...valid,
    raftPort: 65535,
    httpPort: 65535,
    operationTimeoutMs: 600000,
    authToken: 'secret',
    raft: FAST_RAFT,
  });
  assert.equal(configured.raftPort, 65535);
  assert.equal(configured.operationTimeoutMs, 600000);
  assert.equal(configured.authToken, 'secret');
  assert.equal(configured.raft.leaseDurationMs, 80);
  assert.equal(parseClusterNodeConfig({ ...valid, operationTimeoutMs: 1 }).operationTimeoutMs, 1);

  const invalid: unknown[] = [
    { ...valid, nodeId: '' },
    { ...valid, nodeId: 'bad id' },
    { ...valid, nodeId: 5 },
    { ...valid, host: '' },
    { ...valid, host: 5 },
    { ...valid, dataDir: '' },
    { ...valid, dataDir: 5 },
    { ...valid, groups: 0 },
    { ...valid, groups: 1025 },
    { ...valid, groups: 1.5 },
    { ...valid, groups: '2' },
    { ...valid, peers: 'n2' },
    { ...valid, peers: [null] },
    { ...valid, peers: [{ nodeId: '', host: '127.0.0.1', port: 7102 }] },
    { ...valid, peers: [{ nodeId: 'n1', host: '127.0.0.1', port: 7102 }] },
    {
      ...valid,
      peers: [
        { nodeId: 'n2', host: '127.0.0.1', port: 7102 },
        { nodeId: 'n2', host: '127.0.0.1', port: 7103 },
      ],
    },
    { ...valid, peers: [{ nodeId: 'n2', host: '', port: 7102 }] },
    { ...valid, peers: [{ nodeId: 'n2', host: '127.0.0.1', port: 0 }] },
    { ...valid, peers: [{ nodeId: 'n2', host: '127.0.0.1', port: 65536 }] },
    { ...valid, peers: [{ nodeId: 'n2', host: '127.0.0.1', port: 1.5 }] },
    { ...valid, raftPort: -1 },
    { ...valid, raftPort: 65536 },
    { ...valid, raftPort: 1.5 },
    { ...valid, httpPort: -1 },
    { ...valid, httpPort: 65536 },
    { ...valid, operationTimeoutMs: 0 },
    { ...valid, operationTimeoutMs: 600001 },
    { ...valid, operationTimeoutMs: 1.5 },
    { ...valid, operationTimeoutMs: '3000' },
    { ...valid, authToken: '' },
    { ...valid, authToken: 42 },
    { ...valid, raft: { electionTimeoutMs: 1 } },
  ];
  for (const candidate of invalid) {
    assert.throws(
      () => parseClusterNodeConfig(candidate as ClusterNodeConfig),
      ClusterConfigError,
    );
  }

  for (const code of [
    'E_NOT_LEADER',
    'E_NO_QUORUM',
    'E_QUORUM_UNCONFIRMED',
    'E_STORAGE_EPOCH_FENCED',
    'E_VALIDATION_FAILED',
    'E_NOT_FOUND',
  ]) {
    assert.equal(mapTransportCode(code), code);
  }
  assert.equal(mapTransportCode('E_WHATEVER'), 'E_NO_QUORUM');

  const original = new NovaError('E_NOT_FOUND', 'missing', { groupId: '1' });
  assert.equal(toNovaTransportError(original, { extra: true }), original);
  const mapped = toNovaTransportError(new ClusterTransportError('E_NOT_LEADER', 'lost'), {
    groupId: '1',
  });
  assert.equal(mapped.code, 'E_NOT_LEADER');
  assert.equal(mapped.detail, 'lost');
  assert.equal(mapped.context?.['transport'], 'E_NOT_LEADER');
  assert.equal(mapped.context?.['groupId'], '1');
  const unknownTransport = toNovaTransportError(new ClusterTransportError('E_WEIRD', 'odd'), {});
  assert.equal(unknownTransport.code, 'E_NO_QUORUM');
  assert.equal(unknownTransport.context?.['transport'], 'E_WEIRD');
  assert.equal(toNovaTransportError(new Error('boom'), {}).code, 'E_INTERNAL');
  assert.equal(toNovaTransportError(new Error('boom'), {}).detail, 'boom');
  assert.equal(toNovaTransportError('boom', {}).code, 'E_INTERNAL');
  assert.equal(toNovaTransportError('boom', {}).detail, 'cluster operation failed');

  assert.deepEqual(forwardErrorFields(new NovaError('E_VALIDATION_FAILED', 'bad input')), {
    code: 'E_VALIDATION_FAILED',
    detail: 'bad input',
  });
  assert.deepEqual(forwardErrorFields(new Error('boom')), { code: 'E_INTERNAL', detail: 'boom' });
  assert.deepEqual(forwardErrorFields('boom'), {
    code: 'E_INTERNAL',
    detail: 'cluster request failed',
  });

  for (const key of ['', 'alpha', 'a-much-longer-key', 'alpha']) {
    const group = groupForKey(key, 8);
    assert.equal(groupForKey(key, 8), group);
    assert.ok(Number(group) >= 1 && Number(group) <= 8);
  }

  const set = parseClusterCommand({ op: 'SET', key: 'k', value: 'v' });
  assert.deepEqual(set, { command: { op: 'SET', key: 'k', value: 'v' } });
  const fenced = parseClusterCommand({ op: 'SET', key: 'k', value: 'v', fencingToken: '2:9' });
  assert.deepEqual(fenced, {
    command: { op: 'SET', key: 'k', value: 'v' },
    fencingToken: '2:9',
  });
  assert.deepEqual(parseClusterCommand({ op: 'DELETE', key: 'k' }), {
    command: { op: 'DELETE', key: 'k' },
  });
  assert.deepEqual(parseClusterCommand({ op: 'DELETE', key: 'k', fencingToken: '1:2' }), {
    command: { op: 'DELETE', key: 'k' },
    fencingToken: '1:2',
  });
  assert.deepEqual(parseClusterCommand({ op: 'CAS', key: 'k', value: 'v' }), {
    command: { op: 'CAS', key: 'k', expected: null, value: 'v' },
  });
  assert.deepEqual(parseClusterCommand({ op: 'CAS', key: 'k', expected: 'old', value: 'v' }), {
    command: { op: 'CAS', key: 'k', expected: 'old', value: 'v' },
  });
  assert.deepEqual(parseClusterCommand({ op: 'CAS', key: 'k', expected: null, value: 'v' }), {
    command: { op: 'CAS', key: 'k', expected: null, value: 'v' },
  });
  assert.deepEqual(
    parseClusterCommand({ op: 'CAS', key: 'k', expected: 'old', value: 'v', fencingToken: '3:4' }),
    {
      command: { op: 'CAS', key: 'k', expected: 'old', value: 'v' },
      fencingToken: '3:4',
    },
  );

  const badCommands: unknown[] = [
    null,
    [],
    'SET',
    { op: 'SET', key: 'k', value: 'v', fencingToken: 5 },
    { op: 'SET', key: 'k', value: 'v', fencingToken: 'bad' },
    { op: 'SET', key: 'k', value: 'v', extra: true },
    { op: 'SET', key: '', value: 'v' },
    { op: 'SET', key: 'k'.repeat(257), value: 'v' },
    { op: 'SET', key: 5, value: 'v' },
    { op: 'SET', key: 'k', value: 5 },
    { op: 'DELETE', key: 'k', extra: true },
    { op: 'DELETE', key: '' },
    { op: 'CAS', key: 'k', value: 'v', extra: true },
    { op: 'CAS', key: 'k', value: 5 },
    { op: 'CAS', key: 'k', value: 'v', expected: 5 },
    { op: 'NOOP' },
    {},
  ];
  for (const candidate of badCommands) {
    assert.throws(() => parseClusterCommand(candidate), isNovaCode('E_VALIDATION_FAILED'));
  }
});

test('cluster node without leadership reports not-leader and closes idempotently', async () => {
  const { node, dir } = makeNode({
    nodeId: 'solo',
    groups: 1,
    raft: {
      electionTimeoutMs: 60000,
      heartbeatIntervalMs: 100,
      leaseDurationMs: 200,
      rpcTimeoutMs: 100,
      tickIntervalMs: 10000,
    },
  });
  try {
    const address = await node.start();
    assert.equal(node.httpPort, address.httpPort);
    assert.equal(node.raftPort, address.raftPort);
    await assert.rejects(() => node.start(), ClusterConfigError);

    const capabilities = await http(address.httpPort, 'GET', '/capabilities');
    assert.equal(capabilities.status, 200);
    assert.equal(resultOf(capabilities)['profile'], 'cluster');

    const cluster = await http(address.httpPort, 'GET', '/cluster?include=all');
    assert.equal(cluster.status, 200);
    const clusterInfo = resultOf(cluster)['cluster'] as Record<string, unknown>;
    assert.equal(clusterInfo['mode'], 'multi-raft');
    assert.ok(Array.isArray(clusterInfo['groups']));
    assert.equal((clusterInfo['liveness'] as Record<string, unknown>)['leaderKnown'], false);
    assert.deepEqual((clusterInfo['liveness'] as Record<string, unknown>)['leaders'], [null]);
    assert.deepEqual((clusterInfo['topology'] as Record<string, unknown>)['nodes'], ['solo']);

    const write = await http(address.httpPort, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'k', value: 'v' },
    });
    assertProblem(write, 'E_NOT_LEADER', 409);
    const read = await http(address.httpPort, 'GET', '/kv/1/k');
    assertProblem(read, 'E_NOT_LEADER', 409);

    const dump = await http(address.httpPort, 'GET', '/kv/1');
    assert.equal(dump.status, 200);
    const dumpBody = resultOf(dump)['dump'] as Record<string, unknown>;
    assert.equal(dumpBody['role'], 'follower');
    assert.deepEqual(dumpBody['kv'], {});

    const leader = await http(address.httpPort, 'GET', '/control/cluster/groups/1/leader');
    assert.equal(leader.status, 200);
    assert.deepEqual(resultOf(leader)['leader'], {
      groupId: '1',
      leaderId: null,
      leaderPort: null,
      term: 0,
      partitioned: false,
    });

    const replicas = await http(address.httpPort, 'GET', '/control/cluster/replicas');
    const replicaList = resultOf(replicas)['replicas'] as Array<Record<string, unknown>>;
    assert.equal(replicaList[0]?.['nodeId'], 'solo');
    assert.equal(replicaList[0]?.['raftPort'], address.raftPort);
    assert.equal(replicaList[0]?.['httpPort'], address.httpPort);

    await node.close();
    await node.close();
    await assert.rejects(() => fetch(`http://127.0.0.1:${address.httpPort}/capabilities`));
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const idleDir = tempDir();
  const idle = new ClusterNode({
    nodeId: 'idle',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: idleDir,
  });
  await idle.close();
  await idle.close();
  rmSync(idleDir, { recursive: true, force: true });
});

test('cluster node start rejects an occupied HTTP port', async () => {
  const blocker = createNetServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', () => resolve());
  });
  const occupied = (blocker.address() as AddressInfo).port;
  const { node, dir } = makeNode({ httpPort: occupied });
  try {
    await assert.rejects(() => node.start(), ClusterConfigError);
    await node.close();
  } finally {
    await new Promise<void>((resolve) => {
      blocker.close(() => resolve());
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('single-node multi-group HTTP surface covers control, barriers and kv', async () => {
  const { node, dir } = makeNode({ groups: 2 });
  const address = await node.start();
  const port = address.httpPort;
  try {
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      return (
        groups.length === 2 &&
        groups.every((group) => group['leaderId'] === 'n1' && group['role'] === 'leader')
      );
    });

    const capabilities = await http(port, 'GET', '/capabilities');
    assert.equal(capabilities.status, 200);
    const capabilityResults = resultOf(capabilities);
    assert.equal(capabilityResults['profile'], 'cluster');
    assert.equal(capabilityResults['nodeId'], 'n1');
    assert.equal(capabilityResults['groups'], 2);
    assert.deepEqual(capabilityResults['capabilities'], [
      'cluster',
      'multi-raft',
      'read-index',
      'lease-read',
      'snapshots',
      'fencing',
      'idempotency',
      'kv',
    ]);
    assert.deepEqual(capabilities.body?.['checks'], {
      readBarrier: 'LOCAL_COMMIT',
      engineWriteDelta: 0,
      idempotentDuplicate: false,
      capabilities: [
        'cluster',
        'multi-raft',
        'read-index',
        'lease-read',
        'snapshots',
        'fencing',
        'idempotency',
        'kv',
      ],
    });

    const clusterDefault = await http(port, 'GET', '/cluster');
    const clusterDefaultInfo = resultOf(clusterDefault)['cluster'] as Record<string, unknown>;
    assert.equal(clusterDefaultInfo['mode'], 'multi-raft');
    assert.equal(clusterDefaultInfo['groups'], 2);
    assert.equal('topology' in clusterDefaultInfo, false);

    const clusterSelected = await http(port, 'GET', '/cluster?include=groups,topology');
    const selectedInfo = resultOf(clusterSelected)['cluster'] as Record<string, unknown>;
    assert.equal((selectedInfo['groups'] as unknown[]).length, 2);
    assert.deepEqual((selectedInfo['topology'] as Record<string, unknown>)['nodes'], ['n1']);

    const clusterAll = await http(port, 'GET', '/cluster?include=all');
    const allInfo = resultOf(clusterAll)['cluster'] as Record<string, unknown>;
    assert.deepEqual(allInfo['federation'], {
      allow: [],
      timeoutMs: null,
      quotaPerMinute: null,
      remoteKnowsLocalWatermark: false,
    });
    assert.deepEqual(allInfo['capacity'], { groups: 2, peers: 0 });
    assert.deepEqual((allInfo['liveness'] as Record<string, unknown>)['leaders'], ['n1', 'n1']);

    assertProblem(await http(port, 'GET', '/cluster?include=bad'), 'E_VALIDATION_FAILED', 400);
    assertProblem(await http(port, 'GET', '/cluster?include='), 'E_VALIDATION_FAILED', 400);

    assertProblem(
      await http(port, 'POST', '/cluster', { body: [] }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/cluster', { body: {} }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/cluster', { body: { kind: 'NOPE' } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/cluster', { body: { kind: 'CROSS_GROUP_TX' } }),
      'E_CROSS_GROUP_ATOMIC_DISABLED',
      409,
    );
    assertProblem(
      await http(port, 'POST', '/cluster', { body: { kind: 'SHUTDOWN', drain: 'yes' } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/cluster', { body: { kind: 'SHUTDOWN', extra: true } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(await http(port, 'POST', '/cluster'), 'E_VALIDATION_FAILED', 400);
    assertProblem(
      await http(port, 'POST', '/cluster', { rawBody: '{' }),
      'E_BAD_JSON',
      400,
    );

    const strongBarrier = await http(port, 'POST', '/cluster', {
      body: { kind: 'READ_BARRIER' },
    });
    assert.equal(strongBarrier.status, 201);
    const strongResults = resultOf(strongBarrier);
    assert.match(String(strongResults['barrierId']), /^rb-1-/);
    assert.equal(strongResults['readBarrier'], 'READ_INDEX');
    assert.equal(strongResults['consistencyLevel'], 'STRONG');
    assert.equal(strongResults['mode'], 'READ_INDEX');
    assert.equal((strongBarrier.body?.['checks'] as Record<string, unknown>)['readBarrier'], 'READ_INDEX');

    const eventualBarrier = await http(port, 'POST', '/cluster', {
      body: { kind: 'READ_BARRIER', consistencyLevel: 'EVENTUAL', groupId: '2' },
    });
    assert.equal(eventualBarrier.status, 201);
    assert.equal(resultOf(eventualBarrier)['consistencyLevel'], 'EVENTUAL');
    assert.match(String(resultOf(eventualBarrier)['barrierId']), /^rb-2-/);
    assert.ok(
      resultOf(eventualBarrier)['mode'] === 'LEASE_READ' ||
        resultOf(eventualBarrier)['mode'] === 'READ_INDEX',
    );

    const numericGroupBarrier = await http(port, 'POST', '/cluster', {
      body: { kind: 'READ_BARRIER', consistencyLevel: 'READ_YOUR_WRITES', groupId: 2 },
    });
    assert.equal(numericGroupBarrier.status, 201);
    assert.match(String(resultOf(numericGroupBarrier)['barrierId']), /^rb-2-/);

    assertProblem(
      await http(port, 'POST', '/cluster', {
        body: { kind: 'READ_BARRIER', consistencyLevel: 'WEAK' },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/cluster', { body: { kind: 'READ_BARRIER', extra: true } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/cluster', {
        body: { kind: 'READ_BARRIER', groupId: '9' },
      }),
      'E_NOT_FOUND',
      404,
    );

    const defaultBarrier = await http(port, 'POST', '/barriers');
    assert.equal(defaultBarrier.status, 201);
    assert.match(String(resultOf(defaultBarrier)['barrierId']), /^rb-1-/);
    const bodyBarrier = await http(port, 'POST', '/barriers', {
      body: { consistencyLevel: 'STRONG', groupId: '2' },
    });
    assert.equal(bodyBarrier.status, 201);
    assert.match(String(resultOf(bodyBarrier)['barrierId']), /^rb-2-/);
    assertProblem(
      await http(port, 'POST', '/barriers', { body: [] }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/barriers', { body: { extra: true } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/barriers', { body: { consistencyLevel: 'WEAK' } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/barriers', { body: { groupId: '9' } }),
      'E_NOT_FOUND',
      404,
    );

    const groups = await http(port, 'GET', '/control/cluster/groups');
    assert.equal(groups.status, 200);
    const groupRows = resultOf(groups)['groups'] as Array<Record<string, unknown>>;
    assert.equal(groupRows.length, 2);
    assert.equal(groupRows[0]?.['groupId'], '1');
    assert.equal(groupRows[0]?.['replicas'], 1);
    assert.equal(groupRows[0]?.['leaderId'], 'n1');
    assert.equal(groupRows[0]?.['role'], 'leader');
    assert.equal(groupRows[1]?.['groupId'], '2');

    const groupDetail = await http(port, 'GET', '/control/cluster/groups/1');
    assert.equal(groupDetail.status, 200);
    const detail = resultOf(groupDetail)['group'] as Record<string, unknown>;
    assert.deepEqual(detail['partitionedPeers'], []);
    assert.deepEqual(detail['replication'], { nextIndex: {}, matchIndex: {} });
    assert.equal((detail['status'] as Record<string, unknown>)['role'], 'leader');
    assertProblem(
      await http(port, 'GET', '/control/cluster/groups/9'),
      'E_NOT_FOUND',
      404,
    );
    assertProblem(
      await http(port, 'GET', '/control/cluster/groups/9/leader'),
      'E_NOT_FOUND',
      404,
    );

    const leader = await http(port, 'GET', '/control/cluster/groups/1/leader');
    assert.equal(leader.status, 200);
    const leaderInfo = resultOf(leader)['leader'] as Record<string, unknown>;
    assert.equal(leaderInfo['leaderId'], 'n1');
    assert.equal(leaderInfo['leaderPort'], address.raftPort);
    assert.equal(leaderInfo['partitioned'], false);

    const replicas = await http(port, 'GET', '/control/cluster/replicas');
    const replicaList = resultOf(replicas)['replicas'] as Array<Record<string, unknown>>;
    assert.equal(replicaList[0]?.['nodeId'], 'n1');
    assert.equal((replicaList[0]?.['groups'] as unknown[]).length, 2);

    assertProblem(await http(port, 'POST', '/kv/1'), 'E_VALIDATION_FAILED', 400);
    assertProblem(
      await http(port, 'POST', '/kv/1', { rawBody: '{' }),
      'E_BAD_JSON',
      400,
    );
    assertProblem(await http(port, 'POST', '/kv/1', { body: [] }), 'E_VALIDATION_FAILED', 400);
    assertProblem(
      await http(port, 'POST', '/kv/1', { body: { op: 'NOOP' } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/kv/1', {
        body: { op: 'SET', key: 'a', value: 'b', extra: true },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/kv/1', {
        body: { op: 'SET', key: 'a', value: 'b', fencingToken: 'bad' },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/kv/1', {
        body: { op: 'SET', key: 'a', value: 'b' },
        headers: { 'Idempotency-Key': 'x'.repeat(129) },
      }),
      'E_VALIDATION_FAILED',
      400,
    );

    const firstWrite = await http(port, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'alpha', value: 'v1' },
      headers: { 'Idempotency-Key': 'idem-1' },
    });
    assert.equal(firstWrite.status, 200);
    const firstResult = resultOf(firstWrite)['result'] as Record<string, unknown>;
    assert.equal(firstResult['ok'], true);
    assert.equal(firstResult['key'], 'alpha');
    assert.equal(firstResult['value'], 'v1');
    assert.equal(firstResult['previous'], null);
    assert.equal(firstResult['duplicate'], false);
    assert.equal(firstResult['term'], 1);
    const firstApplied = firstResult['applied'] as number;
    assert.equal(firstResult['fencingToken'], `1:${firstApplied}`);

    const duplicateWrite = await http(port, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'alpha', value: 'other' },
      headers: { 'Idempotency-Key': 'idem-1' },
    });
    assert.equal(duplicateWrite.status, 200);
    const duplicateResult = resultOf(duplicateWrite)['result'] as Record<string, unknown>;
    assert.equal(duplicateResult['duplicate'], true);
    assert.equal(duplicateResult['value'], 'v1');
    assert.equal(duplicateResult['applied'], firstApplied);

    assertProblem(
      await http(port, 'POST', '/kv/1', {
        body: { op: 'SET', key: 'alpha', value: 'v9', fencingToken: '7:1' },
      }),
      'E_STORAGE_EPOCH_FENCED',
      409,
    );

    const fencedWrite = await http(port, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'beta', value: 'b1', fencingToken: '1:1' },
    });
    assert.equal(fencedWrite.status, 200);
    assert.equal((resultOf(fencedWrite)['result'] as Record<string, unknown>)['value'], 'b1');

    const casMiss = await http(port, 'POST', '/kv/1', {
      body: { op: 'CAS', key: 'beta', expected: 'nope', value: 'b2' },
    });
    const casMissResult = resultOf(casMiss)['result'] as Record<string, unknown>;
    assert.equal(casMissResult['ok'], false);
    assert.equal(casMissResult['value'], 'b1');
    assert.equal(casMissResult['previous'], 'b1');

    const casHit = await http(port, 'POST', '/kv/1', {
      body: { op: 'CAS', key: 'beta', expected: 'b1', value: 'b2' },
    });
    const casHitResult = resultOf(casHit)['result'] as Record<string, unknown>;
    assert.equal(casHitResult['ok'], true);
    assert.equal(casHitResult['value'], 'b2');
    assert.equal(casHitResult['previous'], 'b1');

    const casCreate = await http(port, 'POST', '/kv/1', {
      body: { op: 'CAS', key: 'gamma', expected: null, value: 'g1' },
    });
    const casCreateResult = resultOf(casCreate)['result'] as Record<string, unknown>;
    assert.equal(casCreateResult['ok'], true);
    assert.equal(casCreateResult['previous'], null);

    const casAlpha = await http(port, 'POST', '/kv/1', {
      body: { op: 'CAS', key: 'alpha', expected: 'v1', value: 'v2' },
    });
    assert.equal((resultOf(casAlpha)['result'] as Record<string, unknown>)['value'], 'v2');

    const deleted = await http(port, 'POST', '/kv/1', {
      body: { op: 'DELETE', key: 'alpha' },
    });
    const deletedResult = resultOf(deleted)['result'] as Record<string, unknown>;
    assert.equal(deletedResult['ok'], true);
    assert.equal(deletedResult['value'], null);
    assert.equal(deletedResult['previous'], 'v2');

    const deletedMissing = await http(port, 'POST', '/kv/1', {
      body: { op: 'DELETE', key: 'does-not-exist' },
    });
    assert.equal(
      (resultOf(deletedMissing)['result'] as Record<string, unknown>)['previous'],
      null,
    );

    const oversized = await http(port, 'POST', '/kv/1', {
      rawBody: JSON.stringify({ op: 'SET', key: 'big', value: 'x'.repeat(2 * 1024 * 1024 + 64) }),
    });
    assertProblem(oversized, 'E_PAYLOAD_TOO_LARGE', 413);

    const indexedRead = await http(port, 'GET', '/kv/1/beta?consistency=readindex');
    assert.equal(indexedRead.status, 200);
    const indexedBody = resultOf(indexedRead);
    assert.equal(indexedBody['key'], 'beta');
    assert.equal(indexedBody['value'], 'b2');
    const proof = indexedBody['proof'] as Record<string, unknown>;
    assert.equal(proof['groupId'], '1');
    assert.equal(proof['leaderId'], 'n1');
    assert.equal(proof['mode'], 'READ_INDEX');
    assert.equal((indexedRead.body?.['checks'] as Record<string, unknown>)['readBarrier'], 'READ_INDEX');

    const leaseRead = await http(port, 'GET', '/kv/1/beta?consistency=lease');
    assert.equal(leaseRead.status, 200);
    assert.equal((resultOf(leaseRead)['proof'] as Record<string, unknown>)['mode'], 'LEASE_READ');

    const autoRead = await http(port, 'GET', '/kv/1/beta?consistency=auto');
    assert.equal(autoRead.status, 200);
    assert.equal(resultOf(autoRead)['value'], 'b2');

    const defaultRead = await http(port, 'GET', '/kv/1/beta');
    assert.equal(defaultRead.status, 200);
    assert.equal(resultOf(defaultRead)['value'], 'b2');

    const missingRead = await http(port, 'GET', '/kv/1/missing?consistency=readindex');
    assert.equal(missingRead.status, 200);
    assert.equal(resultOf(missingRead)['value'], null);

    assertProblem(
      await http(port, 'GET', '/kv/1/beta?consistency=bad'),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'GET', '/kv/1/beta?foo=1'),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(await http(port, 'GET', '/kv/9/key'), 'E_NOT_FOUND', 404);
    assertProblem(await http(port, 'GET', '/kv/9'), 'E_NOT_FOUND', 404);

    const dump = await http(port, 'GET', '/kv/1');
    assert.equal(dump.status, 200);
    const dumpBody = resultOf(dump)['dump'] as Record<string, unknown>;
    assert.equal(dumpBody['groupId'], '1');
    assert.equal(dumpBody['nodeId'], 'n1');
    assert.equal(dumpBody['role'], 'leader');
    const kv = dumpBody['kv'] as Record<string, string>;
    assert.equal(kv['beta'], 'b2');
    assert.equal(kv['gamma'], 'g1');
    assert.equal(Object.hasOwn(kv, 'alpha'), false);

    const checkpoint = await http(port, 'POST', '/control/cluster/checkpoint', {
      body: { groupId: '1' },
    });
    assert.equal(checkpoint.status, 200);
    const checkpointInfo = resultOf(checkpoint)['checkpoint'] as Record<string, unknown>;
    assert.equal(checkpointInfo['version'], 'cluster-v1');
    assert.equal(checkpointInfo['groupId'], '1');
    assert.ok((checkpointInfo['bytes'] as number) > 0);
    assert.equal(checkpointInfo['appliedIndex'], dumpBody['appliedIndex']);

    assertProblem(
      await http(port, 'POST', '/control/cluster/checkpoint', { body: [] }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/checkpoint', { body: {} }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/checkpoint', { body: { groupId: 5 } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/checkpoint', { body: { groupId: '1', x: true } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/checkpoint', { body: { groupId: '9' } }),
      'E_NOT_FOUND',
      404,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/checkpoint'),
      'E_VALIDATION_FAILED',
      400,
    );

    assertProblem(
      await http(port, 'POST', '/control/cluster/partitions', { body: [] }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/partitions', {
        body: { groupId: '1', x: true },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/partitions', {
        body: { groupId: 5, nodeIds: [], on: true },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/partitions', {
        body: { groupId: '1', nodeIds: 'n2', on: true },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/partitions', {
        body: { groupId: '1', nodeIds: [1], on: true },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/partitions', {
        body: { groupId: '1', nodeIds: [], on: 'yes' },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/partitions', {
        body: { groupId: '1', nodeIds: ['n1'], on: true },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/partitions', {
        body: { groupId: '1', nodeIds: ['ghost'], on: true },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/control/cluster/partitions', {
        body: { groupId: '9', nodeIds: [], on: true },
      }),
      'E_NOT_FOUND',
      404,
    );
    const partitions = await http(port, 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: [], on: true },
    });
    assert.equal(partitions.status, 200);
    assert.deepEqual(resultOf(partitions)['partitioned'], []);

    const removed = await http(port, 'DELETE', '/control/cluster/partitions/1-n2');
    assert.equal(removed.status, 200);
    assert.equal(resultOf(removed)['removed'], false);
    assertProblem(
      await http(port, 'GET', '/control/cluster/partitions/1-n2'),
      'E_METHOD_NOT_ALLOWED',
      405,
    );
    assertProblem(await http(port, 'PUT', '/capabilities'), 'E_METHOD_NOT_ALLOWED', 405);
    assertProblem(await http(port, 'GET', '/no-such-route'), 'E_NOT_FOUND', 404);

    const shutdown = await http(port, 'POST', '/cluster', {
      body: { kind: 'SHUTDOWN', drain: true },
    });
    assert.equal(shutdown.status, 204);
    assert.equal(shutdown.body, null);
    assert.match(shutdown.headers.get('x-nova-applied') ?? '', /^\d+$/);
    await waitFor(async () => {
      try {
        await fetch(`http://127.0.0.1:${port}/capabilities`);
        return false;
      } catch {
        return true;
      }
    }, 3000);
    await node.close();
    await node.close();
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster node bearer authentication gates every route', async () => {
  const { node, dir } = makeNode({ authToken: 'secret-token' });
  const address = await node.start();
  const port = address.httpPort;
  try {
    assertProblem(await http(port, 'GET', '/capabilities'), 'E_UNAUTHORIZED', 401);
    assertProblem(
      await http(port, 'GET', '/capabilities', { headers: { authorization: 'Basic abc' } }),
      'E_UNAUTHORIZED',
      401,
    );
    assertProblem(
      await http(port, 'GET', '/capabilities', { headers: { authorization: 'Bearer wrong' } }),
      'E_UNAUTHORIZED',
      401,
    );
    assertProblem(
      await http(port, 'POST', '/cluster', { headers: { authorization: 'Bearer wrong' } }),
      'E_UNAUTHORIZED',
      401,
    );
    const authorized = await http(port, 'GET', '/capabilities', {
      headers: { authorization: 'Bearer secret-token' },
    });
    assert.equal(authorized.status, 200);
    assert.equal(resultOf(authorized)['nodeId'], 'n1');
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeLeader {
  readonly port: number;
  readonly server: NetServer;
  close(): Promise<void>;
}

function startFakeLeader(
  handler: (message: ClusterMessage, socket: Socket) => ClusterMessage | null,
): Promise<FakeLeader> {
  return new Promise((resolve, reject) => {
    const server = createNetServer((socket) => {
      const decoder = new ClusterFrameDecoder();
      socket.on('data', (chunk: Buffer) => {
        let envelopes;
        try {
          envelopes = decoder.push(chunk);
        } catch {
          socket.destroy();
          return;
        }
        for (const envelope of envelopes) {
          const reply = handler(envelope.message, socket);
          if (reply !== null) {
            socket.write(
              encodeClusterFrame({
                version: 1,
                from: 'fake',
                rpcId: envelope.rpcId,
                message: reply,
              }),
            );
          }
        }
      });
      socket.on('error', () => undefined);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        server,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

test('cluster node handles raw raft messages, forwarded failures and inbound partitions', async () => {
  let fakeMode = 'reject-command';
  const fake = await startFakeLeader((message, socket) => {
    if (message.type === 'forwardCommand') {
      if (fakeMode === 'drop') {
        socket.destroy();
        return null;
      }
      if (fakeMode === 'reject-command') {
        return {
          type: 'forwardCommandReply',
          ok: false,
          code: 'E_VALIDATION_FAILED',
          detail: 'fake command rejection',
        };
      }
      return {
        type: 'forwardCommandReply',
        ok: true,
        result: {
          ok: true,
          key: 'k',
          value: 'v',
          previous: null,
          applied: 5,
          term: 2,
          fencingToken: '2:5',
          duplicate: false,
        },
      };
    }
    if (message.type === 'forwardRead') {
      if (fakeMode === 'reject-read') {
        return {
          type: 'forwardReadReply',
          ok: false,
          code: 'E_NOT_FOUND',
          detail: 'fake read rejection',
        };
      }
      return {
        type: 'forwardReadReply',
        ok: true,
        result: {
          key: message.key,
          value: 'remote',
          applied: 5,
          proof: {
            groupId: '1',
            index: 5,
            term: 2,
            leaderId: 'fake',
            mode: 'READ_INDEX',
          },
        },
      };
    }
    return null;
  });
  const dir = tempDir();
  const node = new ClusterNode({
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [{ nodeId: 'fake', host: '127.0.0.1', port: fake.port }],
    groups: 1,
    dataDir: dir,
    raft: {
      electionTimeoutMs: 60000,
      heartbeatIntervalMs: 100,
      leaseDurationMs: 200,
      rpcTimeoutMs: 200,
      tickIntervalMs: 10000,
    },
    operationTimeoutMs: 400,
  });
  const address = await node.start();
  const helper = new ClusterTransport({
    nodeId: 'stranger',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n1', host: '127.0.0.1', port: address.raftPort }],
    handler: async () => null,
  });
  await helper.start();
  try {
    const vote = (groupId: string): RequestVoteMessage => ({
      type: 'requestVote',
      groupId,
      term: 1,
      candidateId: 'fake',
      lastLogIndex: 0,
      lastLogTerm: 0,
    });
    await assert.rejects(
      () => helper.request('n1', vote('9'), 300),
      isTransportCode('E_NOT_FOUND'),
    );
    await assert.rejects(
      () =>
        helper.request(
          'n1',
          {
            type: 'appendEntries',
            groupId: '9',
            term: 1,
            leaderId: 'fake',
            prevLogIndex: 0,
            prevLogTerm: 0,
            entries: [],
            leaderCommit: 0,
          },
          300,
        ),
      isTransportCode('E_NOT_FOUND'),
    );
    await assert.rejects(
      () =>
        helper.request(
          'n1',
          {
            type: 'installSnapshot',
            groupId: '9',
            term: 1,
            leaderId: 'fake',
            snapshotIndex: 1,
            snapshotTerm: 1,
            offset: 0,
            total: 2,
            digest: 'x',
            data: 'e30=',
            done: true,
          },
          300,
        ),
      isTransportCode('E_NOT_FOUND'),
    );
    await assert.rejects(
      () =>
        helper.request('n1', { type: 'mystery' } as unknown as ClusterMessage, 300),
      isTransportCode('E_BAD_REQUEST'),
    );

    const planted = await helper.request(
      'n1',
      {
        type: 'appendEntries',
        groupId: '1',
        term: 3,
        leaderId: 'fake',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      },
      300,
    );
    assert.equal(planted.type, 'appendEntriesReply');
    assert.equal(planted.term, 3);
    const leader = await http(address.httpPort, 'GET', '/control/cluster/groups/1/leader');
    assert.equal((resultOf(leader)['leader'] as Record<string, unknown>)['leaderId'], 'fake');

    const rawForwardRead = await helper.request(
      'n1',
      { type: 'forwardRead', groupId: '1', key: '', consistency: 'readindex' },
      300,
    );
    assert.deepEqual(rawForwardRead, {
      type: 'forwardReadReply',
      ok: false,
      code: 'E_VALIDATION_FAILED',
      detail: 'key must be a non-empty string',
    });

    fakeMode = 'reject-command';
    assertProblem(
      await http(address.httpPort, 'POST', '/kv/1', {
        body: { op: 'SET', key: 'k', value: 'v' },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    fakeMode = 'reject-read';
    assertProblem(await http(address.httpPort, 'GET', '/kv/1/k'), 'E_NOT_FOUND', 404);

    fakeMode = 'accept';
    const forwardedWrite = await http(address.httpPort, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'k', value: 'v' },
    });
    assert.equal(forwardedWrite.status, 200);
    assert.equal(
      (resultOf(forwardedWrite)['result'] as Record<string, unknown>)['fencingToken'],
      '2:5',
    );
    const forwardedRead = await http(address.httpPort, 'GET', '/kv/1/k?consistency=readindex');
    assert.equal(forwardedRead.status, 200);
    assert.equal(resultOf(forwardedRead)['value'], 'remote');

    fakeMode = 'drop';
    assertProblem(
      await http(address.httpPort, 'POST', '/kv/1', {
        body: { op: 'SET', key: 'k', value: 'v' },
      }),
      'E_NO_QUORUM',
      503,
    );

    const partition = await http(address.httpPort, 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: ['fake'], on: true },
    });
    assert.equal(partition.status, 200);
    const fakeHelper = new ClusterTransport({
      nodeId: 'fake',
      host: '127.0.0.1',
      port: 0,
      peers: [{ nodeId: 'n1', host: '127.0.0.1', port: address.raftPort }],
      handler: async () => null,
    });
    await fakeHelper.start();
    try {
      await assert.rejects(
        () => fakeHelper.request('n1', vote('1'), 300),
        isTransportCode('E_PARTITIONED'),
      );
    } finally {
      await fakeHelper.close();
    }
    const unpartition = await http(address.httpPort, 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: ['fake'], on: false },
    });
    assert.equal(unpartition.status, 200);

    await helper.request(
      'n1',
      {
        type: 'appendEntries',
        groupId: '1',
        term: 10,
        leaderId: 'ghost',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      },
      300,
    );
    const ghostLeader = await http(address.httpPort, 'GET', '/control/cluster/groups/1/leader');
    const ghostInfo = resultOf(ghostLeader)['leader'] as Record<string, unknown>;
    assert.equal(ghostInfo['leaderId'], 'ghost');
    assert.equal(ghostInfo['leaderPort'], null);
  } finally {
    await helper.close();
    await node.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

interface ThreeNodeMember {
  readonly id: string;
  readonly node: ClusterNode;
  readonly dir: string;
  readonly httpPort: number;
  readonly raftPort: number;
}

test('three-node Multi-Raft cluster replicates, forwards, fences, snapshots and partitions', async () => {
  const ids = ['n1', 'n2', 'n3'];
  const raftPorts: number[] = [];
  for (let index = 0; index < ids.length; index += 1) raftPorts.push(await freePort());
  const dirs = ids.map(() => tempDir());
  const raftConfig: Partial<RaftConfig> = {
    electionTimeoutMs: 600,
    heartbeatIntervalMs: 50,
    leaseDurationMs: 150,
    rpcTimeoutMs: 300,
    snapshotThresholdEntries: 5,
    snapshotChunkBytes: 1024,
    tickIntervalMs: 10,
  };
  const members: ThreeNodeMember[] = ids.map((id, index) => {
    const peers = ids
      .filter((other) => other !== id)
      .map((other) => ({
        nodeId: other,
        host: '127.0.0.1',
        port: raftPorts[ids.indexOf(other)] as number,
      }));
    const dir = dirs[index] as string;
    const node = new ClusterNode({
      nodeId: id,
      host: '127.0.0.1',
      raftPort: raftPorts[index] as number,
      httpPort: 0,
      peers,
      groups: 2,
      dataDir: dir,
      raft: raftConfig,
      operationTimeoutMs: 1000,
    });
    return { id, node, dir, httpPort: 0, raftPort: raftPorts[index] as number };
  });
  const httpPorts = await Promise.all(members.map(async (member) => (await member.node.start()).httpPort));
  const started: ThreeNodeMember[] = members.map((member, index) => ({
    ...member,
    httpPort: httpPorts[index] as number,
  }));
  const portOf = (id: string): number => {
    const found = started.find((member) => member.id === id);
    assert.ok(found !== undefined);
    return found.httpPort;
  };
  const leadersAreSettled = async (): Promise<Record<string, string>> => {
    const maps: Array<Record<string, string>> = [];
    for (const member of started) {
      const reply = await http(member.httpPort, 'GET', '/control/cluster/groups');
      const rows = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      if (rows.length !== 2) return {};
      const map: Record<string, string> = {};
      for (const row of rows) {
        const leaderId = row['leaderId'];
        const role = row['role'];
        if (typeof leaderId !== 'string' || role !== (leaderId === member.id ? 'leader' : 'follower')) {
          return {};
        }
        map[String(row['groupId'])] = leaderId;
      }
      maps.push(map);
    }
    const first = maps[0] as Record<string, string>;
    const agree = maps.every(
      (map) => map['1'] === first['1'] && map['2'] === first['2'],
    );
    return agree ? first : {};
  };
  const groupOneDigests = async (): Promise<Array<{ digest: string; kv: Record<string, string> }>> => {
    const dumps: Array<{ digest: string; kv: Record<string, string> }> = [];
    for (const member of started) {
      const reply = await http(member.httpPort, 'GET', '/kv/1');
      const dump = resultOf(reply)['dump'] as Record<string, unknown>;
      dumps.push({
        digest: String(dump['digest']),
        kv: dump['kv'] as Record<string, string>,
      });
    }
    return dumps;
  };
  try {
    await waitFor(async () => Object.keys(await leadersAreSettled()).length === 2, 12000);
    const leaders = await leadersAreSettled();
    const leaderId = leaders['1'] as string;
    const followerId = ids.find((id) => id !== leaderId) as string;
    const thirdId = ids.find((id) => id !== leaderId && id !== followerId) as string;
    const leaderPort = portOf(leaderId);
    const followerPort = portOf(followerId);

    const forwardedWrite = await http(followerPort, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'shared', value: 'v1' },
      headers: { 'Idempotency-Key': 'fwd-1' },
    });
    assert.equal(forwardedWrite.status, 200);
    const forwardedResult = resultOf(forwardedWrite)['result'] as Record<string, unknown>;
    assert.equal(forwardedResult['value'], 'v1');
    assert.equal(forwardedResult['duplicate'], false);
    const forwardedApplied = forwardedResult['applied'] as number;

    const forwardedDuplicate = await http(followerPort, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'shared', value: 'other' },
      headers: { 'Idempotency-Key': 'fwd-1' },
    });
    assert.equal(forwardedDuplicate.status, 200);
    const duplicateResult = resultOf(forwardedDuplicate)['result'] as Record<string, unknown>;
    assert.equal(duplicateResult['duplicate'], true);
    assert.equal(duplicateResult['applied'], forwardedApplied);

    const forwardedRead = await http(
      followerPort,
      'GET',
      '/kv/1/shared?consistency=readindex',
    );
    assert.equal(forwardedRead.status, 200);
    assert.equal(resultOf(forwardedRead)['value'], 'v1');
    assert.equal(
      (resultOf(forwardedRead)['proof'] as Record<string, unknown>)['mode'],
      'READ_INDEX',
    );
    const forwardedLeaseRead = await http(followerPort, 'GET', '/kv/1/shared?consistency=lease');
    assert.equal(forwardedLeaseRead.status, 200);
    assert.equal(resultOf(forwardedLeaseRead)['value'], 'v1');

    await waitFor(async () => {
      const dumps = await groupOneDigests();
      return dumps.every(
        (dump) => dump.digest === dumps[0]?.digest && dump.kv['shared'] === 'v1',
      );
    }, 4000);

    assertProblem(
      await http(followerPort, 'POST', '/kv/1', {
        body: { op: 'SET', key: 'shared', value: 'bad', fencingToken: '999:1' },
      }),
      'E_STORAGE_EPOCH_FENCED',
      409,
    );

    const checkpoint = await http(leaderPort, 'POST', '/control/cluster/checkpoint', {
      body: { groupId: '1' },
    });
    assert.equal(checkpoint.status, 200);
    assert.ok((resultOf(checkpoint)['checkpoint'] as Record<string, unknown>)['appliedIndex'] as number >= 2);

    const leaderWrite = await http(leaderPort, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'post-snap', value: 'ok' },
    });
    assert.equal(leaderWrite.status, 200);
    await waitFor(async () => {
      const dumps = await groupOneDigests();
      return dumps.every(
        (dump) =>
          dump.digest === dumps[0]?.digest &&
          dump.kv['post-snap'] === 'ok' &&
          dump.kv['shared'] === 'v1',
      );
    }, 4000);

    const partitioned = await http(followerPort, 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: [leaderId, thirdId], on: true },
    });
    assert.equal(partitioned.status, 200);
    assert.equal((resultOf(partitioned)['partitioned'] as unknown[]).length, 2);
    const followerLeader = await http(followerPort, 'GET', '/control/cluster/groups/1/leader');
    assert.equal((resultOf(followerLeader)['leader'] as Record<string, unknown>)['partitioned'], true);
    const blockedLocalRead = await http(followerPort, 'GET', '/kv/1/shared');
    assertProblem(blockedLocalRead, 'E_NO_QUORUM', 503);
    const blockedLocalWrite = await http(followerPort, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'x', value: 'y' },
    });
    assertProblem(blockedLocalWrite, 'E_NO_QUORUM', 503);
    const dumpWhilePartitioned = await http(followerPort, 'GET', '/kv/1');
    assert.equal(dumpWhilePartitioned.status, 200);

    const removedOne = await http(
      followerPort,
      'DELETE',
      `/control/cluster/partitions/1-${leaderId}`,
    );
    assert.equal(resultOf(removedOne)['removed'], true);
    const removedAgain = await http(
      followerPort,
      'DELETE',
      `/control/cluster/partitions/1-${leaderId}`,
    );
    assert.equal(resultOf(removedAgain)['removed'], false);
    const unpartitioned = await http(followerPort, 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: [leaderId, thirdId], on: false },
    });
    assert.equal(unpartitioned.status, 200);
    assert.deepEqual(resultOf(unpartitioned)['partitioned'], []);
    const followerLeaderAfter = await http(followerPort, 'GET', '/control/cluster/groups/1/leader');
    assert.equal(
      (resultOf(followerLeaderAfter)['leader'] as Record<string, unknown>)['partitioned'],
      false,
    );

    const leaderPartitioned = await http(leaderPort, 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: [followerId, thirdId], on: true },
    });
    assert.equal(leaderPartitioned.status, 200);
    const leaderLeader = await http(leaderPort, 'GET', '/control/cluster/groups/1/leader');
    assert.equal((resultOf(leaderLeader)['leader'] as Record<string, unknown>)['partitioned'], true);

    const timedOutWrite = await http(leaderPort, 'POST', '/kv/1', {
      body: { op: 'SET', key: 'lost', value: 'no' },
    });
    assertProblem(timedOutWrite, 'E_NO_QUORUM', 503);
    const timedOutRead = await http(leaderPort, 'GET', '/kv/1/shared?consistency=readindex');
    assertProblem(timedOutRead, 'E_QUORUM_UNCONFIRMED', 503);
    const timedOutAuto = await http(leaderPort, 'GET', '/kv/1/shared?consistency=auto');
    assertProblem(timedOutAuto, 'E_QUORUM_UNCONFIRMED', 503);

    await waitFor(async () => {
      for (const id of [followerId, thirdId]) {
        const reply = await http(portOf(id), 'GET', '/control/cluster/groups');
        const rows = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
        const row = rows.find((entry) => entry['groupId'] === '1');
        if (
          row !== undefined &&
          row['role'] === 'leader' &&
          row['leaderId'] !== leaderId
        ) {
          return true;
        }
      }
      return false;
    }, 6000);

    const unpartitionLeader = await http(leaderPort, 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: [followerId, thirdId], on: false },
    });
    assert.equal(unpartitionLeader.status, 200);

    await waitFor(async () => Object.keys(await leadersAreSettled()).length === 2, 8000);
    const settledAfter = await leadersAreSettled();
    const leaderNow = settledAfter['1'] as string;
    const recovered = await http(portOf(leaderNow), 'POST', '/kv/1', {
      body: { op: 'SET', key: 'recovered', value: 'yes' },
    });
    assert.equal(recovered.status, 200);
    await waitFor(async () => {
      const dumps = await groupOneDigests();
      return dumps.every(
        (dump) =>
          dump.digest === dumps[0]?.digest &&
          dump.kv['recovered'] === 'yes' &&
          dump.kv['lost'] === undefined,
      );
    }, 5000);
  } finally {
    await Promise.all(started.map((member) => member.node.close()));
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});
