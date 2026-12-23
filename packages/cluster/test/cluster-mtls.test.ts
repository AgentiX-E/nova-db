import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ClusterNode,
  ClusterConfigError,
  parseClusterNodeConfig,
  type ClusterNodeConfig,
  type ClusterTlsConfig,
  type RaftConfig,
} from '../src/index.ts';
import type { ClusterMessage, ForwardReadReply } from '../src/protocol.ts';
import { ClusterTransport, ClusterTransportError } from '../src/transport.ts';
import {
  createClusterMtlsFixtures,
  type ClusterMtlsFixtures,
} from './cluster-mtls-fixtures.ts';

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 120,
  heartbeatIntervalMs: 25,
  leaseDurationMs: 90,
  rpcTimeoutMs: 250,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 10,
};

const fixtures: ClusterMtlsFixtures = createClusterMtlsFixtures(['n1', 'n2', 'n3', 'rogue', '']);
const rogueCa: ClusterMtlsFixtures = createClusterMtlsFixtures(['n1']);
process.on('exit', () => {
  fixtures.cleanup();
  rogueCa.cleanup();
});

function tlsFor(set: ClusterMtlsFixtures, commonName: string): ClusterTlsConfig {
  const material = set.nodes[commonName];
  if (material === undefined) throw new Error(`missing cluster mTLS fixture ${commonName}`);
  return { cert: material.certPem, key: material.keyPem, ca: set.caPem };
}

function nodeTls(nodeId: string): ClusterTlsConfig {
  return tlsFor(fixtures, nodeId);
}

const probeMessage: ClusterMessage = {
  type: 'forwardRead',
  groupId: '1',
  key: 'k',
  consistency: 'auto',
};

function readReply(): ForwardReadReply {
  return {
    type: 'forwardReadReply',
    ok: true,
    result: {
      key: 'k',
      value: 'v',
      applied: 1,
      proof: { groupId: '1', index: 1, term: 1, leaderId: 'n2', mode: 'LEASE_READ' },
    },
  };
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

async function waitFor<T>(
  probe: () => Promise<T | null> | T | null,
  label: string,
  timeoutMs = 12_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

async function http(
  port: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed: unknown = text.length === 0 ? null : (JSON.parse(text) as unknown);
  return { status: response.status, body: parsed as Record<string, unknown> | null };
}

function resultOf(reply: Reply): Record<string, unknown> {
  assert.ok(reply.body !== null);
  const results = reply.body['results'] as Record<string, unknown> | undefined;
  assert.ok(results !== undefined);
  return results;
}

function isTransportError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof ClusterTransportError && error.code === code;
}

test('mTLS transport authenticates peers, binds frame sender identity and exchanges replies', async () => {
  const seen: string[] = [];
  const server = new ClusterTransport({
    nodeId: 'n2',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n1', host: '127.0.0.1', port: 1 }],
    tls: nodeTls('n2'),
    handler: async (from, message) => {
      seen.push(from);
      return message.type === 'forwardRead' ? readReply() : null;
    },
  });
  const serverPort = await server.start();
  assert.equal(server.boundPort, serverPort);
  const client = new ClusterTransport({
    nodeId: 'n1',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n2', host: '127.0.0.1', port: serverPort }],
    tls: nodeTls('n1'),
    handler: async () => null,
  });
  await client.start();
  try {
    assert.deepEqual(await client.request('n2', probeMessage, 1000), readReply());
    await client.send('n2', probeMessage);
    await assert.rejects(
      () => client.request('n2', { type: 'rpcError', code: 'E_X', detail: 'x' }, 100),
      isTransportError('E_TIMEOUT'),
    );
    await waitFor(() => (seen.length >= 2 ? true : null), 'two authenticated frames');
    assert.deepEqual(seen, ['n1', 'n1', 'n1']);
  } finally {
    await client.close();
    await server.close();
  }
  assert.equal(server.boundPort, null);
});

test('mTLS transport rejects an inbound frame whose sender differs from the certificate identity', async () => {
  let handled = false;
  const server = new ClusterTransport({
    nodeId: 'n2',
    host: '127.0.0.1',
    port: 0,
    peers: [
      { nodeId: 'n1', host: '127.0.0.1', port: 1 },
      { nodeId: 'n3', host: '127.0.0.1', port: 1 },
    ],
    tls: nodeTls('n2'),
    handler: async () => {
      handled = true;
      return readReply();
    },
  });
  const serverPort = await server.start();
  // The client presents the n1 certificate but stamps frames with from=n3.
  const spoofed = new ClusterTransport({
    nodeId: 'n3',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n2', host: '127.0.0.1', port: serverPort }],
    tls: nodeTls('n1'),
    handler: async () => null,
  });
  await spoofed.start();
  try {
    await assert.rejects(() => spoofed.request('n2', probeMessage, 1000), isTransportError('E_UNAUTHORIZED'));
    assert.equal(handled, false);
  } finally {
    await spoofed.close();
    await server.close();
  }
});

test('mTLS transport refuses untrusted, unknown and missing-CN client certificates', async () => {
  const server = new ClusterTransport({
    nodeId: 'n2',
    host: '127.0.0.1',
    port: 0,
    peers: [
      { nodeId: 'n1', host: '127.0.0.1', port: 1 },
      { nodeId: 'n3', host: '127.0.0.1', port: 1 },
    ],
    tls: nodeTls('n2'),
    handler: async () => readReply(),
  });
  const serverPort = await server.start();
  const rejectRequest = async (tls: ClusterTlsConfig, expected: string): Promise<void> => {
    const client = new ClusterTransport({
      nodeId: 'n1',
      host: '127.0.0.1',
      port: 0,
      peers: [{ nodeId: 'n2', host: '127.0.0.1', port: serverPort }],
      tls,
      handler: async () => null,
    });
    await client.start();
    try {
      await assert.rejects(() => client.request('n2', probeMessage, 1000), isTransportError(expected));
    } finally {
      await client.close();
    }
  };
  try {
    // Same CN but signed by a different CA: the TLS handshake fails.
    await rejectRequest(tlsFor(rogueCa, 'n1'), 'E_TLS_FAILED');
    // CA-trusted certificate with a common name that is not a configured peer id.
    await rejectRequest(nodeTls('rogue'), 'E_CLOSED');
    // CA-trusted certificate without a common name subject entry.
    await rejectRequest(nodeTls(''), 'E_CLOSED');
  } finally {
    await server.close();
  }
});

test('mTLS transport refuses servers with the wrong identity or an untrusted CA', async () => {
  const runAgainst = async (
    serverTls: ClusterTlsConfig,
    expectedPeerId: string,
  ): Promise<void> => {
    const server = new ClusterTransport({
      nodeId: expectedPeerId,
      host: '127.0.0.1',
      port: 0,
      peers: [{ nodeId: 'n1', host: '127.0.0.1', port: 1 }],
      tls: serverTls,
      handler: async () => readReply(),
    });
    const port = await server.start();
    const client = new ClusterTransport({
      nodeId: 'n1',
      host: '127.0.0.1',
      port: 0,
      peers: [{ nodeId: expectedPeerId, host: '127.0.0.1', port }],
      tls: nodeTls('n1'),
      handler: async () => null,
    });
    await client.start();
    try {
      await assert.rejects(
        () => client.request(expectedPeerId, probeMessage, 1000),
        isTransportError('E_TLS_FAILED'),
      );
    } finally {
      await client.close();
      await server.close();
    }
  };
  // Server certificate CN n3 does not match the configured peer id n2.
  await runAgainst(nodeTls('n3'), 'n2');
  // Server certificate has the expected CN n1 but is signed by an untrusted CA.
  await runAgainst(tlsFor(rogueCa, 'n1'), 'n1');
});

test('cluster node config validates mutual TLS material and CN identity', () => {
  const base = {
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: '/tmp/novadb-cluster-tls-config',
  } satisfies ClusterNodeConfig;
  const valid = nodeTls('n1');
  const resolved = parseClusterNodeConfig({ ...base, tls: valid });
  assert.deepEqual(resolved.tls, valid);
  assert.equal(parseClusterNodeConfig(base).tls, null);

  const parseError = (config: ClusterNodeConfig, message: string): void => {
    assert.throws(
      () => parseClusterNodeConfig(config),
      (error: unknown) => error instanceof ClusterConfigError && error.message === message,
    );
  };
  parseError({ ...base, tls: null as unknown as ClusterTlsConfig }, 'tls must be an object');
  parseError(
    { ...base, tls: { ...valid, extra: true } as unknown as ClusterTlsConfig },
    'tls.extra is not a supported field',
  );
  parseError(
    { ...base, tls: { ...valid, cert: '' } },
    'tls.cert must be a non-empty PEM string',
  );
  parseError(
    { ...base, tls: { ...valid, key: '' } },
    'tls.key must be a non-empty PEM string',
  );
  parseError(
    { ...base, tls: { ...valid, ca: '' } },
    'tls.ca must be a non-empty PEM string',
  );
  parseError(
    { ...base, tls: { cert: 'not a pem', key: valid.key, ca: valid.ca } },
    'tls must carry valid certificate, key and CA PEM blocks',
  );
  parseError(
    { ...base, tls: { cert: valid.cert, key: valid.key, ca: 'not a pem' } },
    'tls must carry valid certificate, key and CA PEM blocks',
  );
  parseError(
    { ...base, tls: { cert: valid.cert, key: nodeTls('n2').key, ca: valid.ca } },
    'tls.cert does not match tls.key',
  );
  parseError(
    { ...base, nodeId: 'n2', tls: valid },
    'tls.cert common name must equal nodeId n2',
  );
});

test('three-node cluster elects and replicates over mutual TLS sockets', { timeout: 45_000 }, async () => {
  const ids = ['n1', 'n2', 'n3'];
  const ports = await Promise.all(ids.map(() => freePort()));
  const dirs = ids.map(() => mkdtempSync(join(tmpdir(), 'novadb-cluster-mtls-node-')));
  const nodes = ids.map((nodeId, index) => {
    const peers = ids
      .map((peerId, peerIndex) =>
        peerIndex === index
          ? null
          : { nodeId: peerId, host: '127.0.0.1', port: ports[peerIndex] as number },
      )
      .filter((peer): peer is { nodeId: string; host: string; port: number } => peer !== null);
    return new ClusterNode({
      nodeId,
      host: '127.0.0.1',
      raftPort: ports[index] as number,
      httpPort: 0,
      peers,
      groups: 1,
      dataDir: dirs[index] as string,
      raft: FAST_RAFT,
      operationTimeoutMs: 400,
      tls: nodeTls(nodeId),
    });
  });
  try {
    const addresses: Array<{ host: string; raftPort: number; httpPort: number }> = [];
    for (const node of nodes) addresses.push(await node.start());
    for (const address of addresses) {
      const capabilities = await http(address.httpPort, 'GET', '/capabilities');
      assert.equal(capabilities.status, 200);
      const results = resultOf(capabilities);
      assert.equal((results['capabilities'] as string[]).includes('mtls'), true);
      assert.equal((results['capabilities'] as string[]).includes('federation'), false);
      const replicas = await http(address.httpPort, 'GET', '/control/cluster/replicas');
      const rows = resultOf(replicas)['replicas'] as Array<Record<string, unknown>>;
      assert.equal(rows[0]?.['transport'], 'mtls');
    }
    const leaderId = await waitFor(async () => {
      const views: string[] = [];
      for (const address of addresses) {
        const reply = await http(address.httpPort, 'GET', '/control/cluster/groups/1/leader');
        if (reply.status !== 200 || reply.body === null) return null;
        const leader = resultOf(reply)['leader'] as { leaderId: string | null };
        if (leader.leaderId === null) return null;
        views.push(leader.leaderId);
      }
      return views.every((view) => view === views[0]) ? (views[0] as string) : null;
    }, 'mTLS cluster leader');
    const leaderIndex = ids.indexOf(leaderId);
    assert.notEqual(leaderIndex, -1);
    const leader = nodes[leaderIndex] as ClusterNode;
    const follower = nodes[(leaderIndex + 1) % nodes.length] as ClusterNode;
    const posted = await http(
      follower.httpPort as number,
      'POST',
      '/kv/1',
      { op: 'SET', key: 'mtls-key', value: 'mtls-value' },
    );
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    const read = await waitFor(async () => {
      const reply = await http(
        leader.httpPort as number,
        'GET',
        '/kv/1/mtls-key?consistency=readindex',
      );
      if (reply.status !== 200 || reply.body === null) return null;
      const results = resultOf(reply);
      return results['value'] === 'mtls-value' ? results : null;
    }, 'mTLS replicated read');
    assert.equal(read['value'], 'mtls-value');
  } finally {
    for (const node of nodes) await node.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

interface ClusterProcess {
  readonly id: string;
  readonly child: ChildProcess;
  readonly stdout: () => string;
  readonly stderr: () => string;
  base: string | null;
}

function spawnClusterTlsNode(
  nodeId: string,
  raftPort: number,
  dataDir: string,
  peers: string,
): ClusterProcess {
  const material = fixtures.nodes[nodeId];
  if (material === undefined) throw new Error(`missing fixture for ${nodeId}`);
  const child = spawn(
    process.execPath,
    [
      'packages/cluster/bin/novadb-cluster.ts',
      '--node-id',
      nodeId,
      '--data-dir',
      dataDir,
      '--raft-port',
      String(raftPort),
      '--http-port',
      '0',
      '--groups',
      '1',
      '--peers',
      peers,
      '--tls-cert',
      material.certPath,
      '--tls-key',
      material.keyPath,
      '--tls-ca',
      fixtures.caPath,
      '--election-timeout-ms',
      '200',
      '--heartbeat-ms',
      '40',
      '--lease-duration-ms',
      '150',
      '--tick-interval-ms',
      '10',
      '--rpc-timeout-ms',
      '300',
    ],
    { cwd: new URL('../../..', import.meta.url).pathname, env: process.env },
  );
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  const proc: ClusterProcess = {
    id: nodeId,
    child,
    stdout: () => out,
    stderr: () => err,
    base: null,
  };
  return proc;
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

test('three cluster CLI processes with mutual TLS elect, forward writes and shut down', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-cluster-mtls-cli-'));
  const ids = ['n1', 'n2', 'n3'];
  const ports: number[] = [];
  while (ports.length < ids.length) {
    const port = await freePort();
    if (!ports.includes(port)) ports.push(port);
  }
  const dirs = ids.map((id) => join(root, id));
  const processes = ids.map((id, index) =>
    spawnClusterTlsNode(
      id,
      ports[index] as number,
      dirs[index] as string,
      ids
        .map((peerId, peerIndex) =>
          peerIndex === index ? null : `${peerId}@127.0.0.1:${ports[peerIndex]}`,
        )
        .filter((entry): entry is string => entry !== null)
        .join(','),
    ),
  );
  try {
    for (const proc of processes) {
      const base = await waitFor(() => {
        const match = /novadb-cluster listening on (http:\/\/[^:\s]+:\d+) raft port (\d+)/.exec(
          proc.stdout(),
        );
        if (match === null) {
          if (proc.child.exitCode !== null) {
            throw new Error(`cluster TLS node exited: ${proc.stderr()}`);
          }
          return null;
        }
        return match[1] as string;
      }, `startup of ${proc.id}`);
      proc.base = base;
    }
    const leaderId = await waitFor(async () => {
      const views: string[] = [];
      for (const proc of processes) {
        const reply = await http(
          Number(new URL(proc.base as string).port),
          'GET',
          '/control/cluster/groups/1/leader',
        );
        if (reply.status !== 200 || reply.body === null) return null;
        const leader = resultOf(reply)['leader'] as { leaderId: string | null };
        if (leader.leaderId === null) return null;
        views.push(leader.leaderId);
      }
      return views.every((view) => view === views[0]) ? (views[0] as string) : null;
    }, 'CLI mTLS cluster leader');
    const leader = processes.find((proc) => proc.id === leaderId) as ClusterProcess;
    const follower = processes.find((proc) => proc.id !== leaderId) as ClusterProcess;
    const leaderPort = Number(new URL(leader.base as string).port);
    const followerPort = Number(new URL(follower.base as string).port);
    const posted = await http(
      followerPort,
      'POST',
      '/kv/1',
      { op: 'SET', key: 'cli-mtls', value: 'ok' },
    );
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    const read = await waitFor(async () => {
      const reply = await http(leaderPort, 'GET', '/kv/1/cli-mtls?consistency=readindex');
      if (reply.status !== 200 || reply.body === null) return null;
      const results = resultOf(reply);
      return results['value'] === 'ok' ? results : null;
    }, 'CLI mTLS replicated read');
    assert.equal(read['value'], 'ok');
    const capabilities = await http(leaderPort, 'GET', '/capabilities');
    assert.equal(
      (resultOf(capabilities)['capabilities'] as string[]).includes('mtls'),
      true,
    );
  } finally {
    for (const proc of processes) proc.child.kill('SIGTERM');
    await Promise.all(processes.map((proc) => waitForExit(proc.child)));
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster CLI validates combined mutual TLS flags before starting', async () => {
  const spawnCli = (args: readonly string[]): Promise<{ readonly code: number | null; readonly stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ['packages/cluster/bin/novadb-cluster.ts', ...args],
        { cwd: new URL('../../..', import.meta.url).pathname, env: process.env },
      );
      let err = '';
      child.stderr.on('data', (chunk: Buffer) => {
        err += chunk.toString('utf8');
      });
      child.once('exit', (code) => resolve({ code, stderr: err }));
    });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-mtls-cli-flags-'));
  try {
    const missing = await spawnCli([
      '--node-id', 'n1', '--data-dir', dir, '--tls-cert', fixtures.nodes['n1']!.certPath,
    ]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /--tls-cert, --tls-key and --tls-ca must be given together/);
    const unreadable = await spawnCli([
      '--node-id', 'n1', '--data-dir', dir,
      '--tls-cert', join(dir, 'missing.pem'),
      '--tls-key', fixtures.nodes['n1']!.keyPath,
      '--tls-ca', fixtures.caPath,
    ]);
    assert.equal(unreadable.code, 2);
    assert.match(unreadable.stderr, /--tls-cert: cannot read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mTLS transport frame spoof defence replies with E_UNAUTHORIZED even when the handler is idle', async () => {
  // Additional coverage for the frame-level refusal path through a raw socket,
  // verifying the rejection is independent of any pending outbound request map.
  const server = new ClusterTransport({
    nodeId: 'n2',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n1', host: '127.0.0.1', port: 1 }],
    tls: nodeTls('n2'),
    handler: async () => readReply(),
  });
  const serverPort = await server.start();
  const client = new ClusterTransport({
    nodeId: 'n3',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n2', host: '127.0.0.1', port: serverPort }],
    tls: nodeTls('n1'),
    handler: async () => null,
  });
  await client.start();
  try {
    await assert.rejects(
      () => client.request('n2', probeMessage, 1000),
      (error: unknown) =>
        error instanceof ClusterTransportError &&
        error.code === 'E_UNAUTHORIZED' &&
        error.message.includes('sender does not match'),
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('federation CLI thread-mounts the same consensus mTLS flags on its cluster node', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-federation-cluster-tls-'));
  const raftPort = await freePort();
  const material = fixtures.nodes['n1']!;
  const child = spawn(
    process.execPath,
    [
      'packages/federation/bin/novadb-federation.ts',
      '--node-id',
      'n1',
      '--data-dir',
      dir,
      '--raft-port',
      String(raftPort),
      '--http-port',
      '0',
      '--tls-cert',
      material.certPath,
      '--tls-key',
      material.keyPath,
      '--tls-ca',
      fixtures.caPath,
      '--election-timeout-ms',
      '200',
      '--heartbeat-ms',
      '40',
      '--lease-duration-ms',
      '150',
      '--tick-interval-ms',
      '10',
      '--rpc-timeout-ms',
      '300',
    ],
    { cwd: new URL('../../..', import.meta.url).pathname, env: process.env },
  );
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  try {
    const base = await waitFor(() => {
      const match = /novadb-federation listening on (http:\/\/[^:\s]+:\d+) raft port \d+/.exec(out);
      if (match === null) {
        if (child.exitCode !== null) throw new Error(`federation CLI exited: ${err}`);
        return null;
      }
      return match[1] as string;
    }, 'federation CLI startup');
    const capabilities = await http(Number(new URL(base).port), 'GET', '/capabilities');
    assert.equal(capabilities.status, 200);
    const list = resultOf(capabilities)['capabilities'] as string[];
    assert.equal(list.includes('mtls'), true);
    assert.equal(list.includes('federation'), false);
  } finally {
    child.kill('SIGTERM');
    await waitForExit(child);
    rmSync(dir, { recursive: true, force: true });
  }
});
