import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ClusterConfigError,
  ClusterNode,
  parseClusterNodeConfig,
  type ClusterNodeConfig,
  type ClusterTlsConfig,
} from '../src/index.ts';
import type { ClusterMessage, ForwardReadReply } from '../src/protocol.ts';
import { ClusterTransport, ClusterTransportError } from '../src/transport.ts';
import {
  createClusterMtlsFixtures,
  writeClusterFixtureFile,
  type ClusterMtlsFixtures,
} from './cluster-mtls-fixtures.ts';

const fixtures: ClusterMtlsFixtures = createClusterMtlsFixtures(['n1', 'n2']);
process.on('exit', () => fixtures.cleanup());

function tlsFor(name: string, extra: Partial<ClusterTlsConfig> = {}): ClusterTlsConfig {
  const node = fixtures.nodes[name];
  if (node === undefined) throw new Error(`missing fixture ${name}`);
  return { cert: node.certPem, key: node.keyPem, ca: fixtures.caPem, ...extra };
}

function rotatedTls(
  name: string,
  label: string,
  extra: Partial<ClusterTlsConfig> = {},
): ClusterTlsConfig {
  const node = fixtures.rotate(name, label);
  return { cert: node.certPem, key: node.keyPem, ca: fixtures.caPem, ...extra };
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

function refusedAtHandshake(error: unknown): boolean {
  return (
    error instanceof ClusterTransportError &&
    (error.code === 'E_CLOSED' || error.code === 'E_TLS_FAILED')
  );
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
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

async function http(port: number, path: string): Promise<Reply> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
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

test('mTLS revocation lists reject revoked peers in both handshake directions', async () => {
  let handled = 0;
  const server = new ClusterTransport({
    nodeId: 'n2',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n1', host: '127.0.0.1', port: 1 }],
    tls: tlsFor('n2', { crl: fixtures.crl([fixtures.nodes['n1']!.serial]) }),
    handler: async () => {
      handled += 1;
      return readReply();
    },
  });
  const serverPort = await server.start();
  const client = new ClusterTransport({
    nodeId: 'n1',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n2', host: '127.0.0.1', port: serverPort }],
    tls: tlsFor('n1'),
    handler: async () => null,
  });
  await client.start();
  try {
    await assert.rejects(() => client.request('n2', probeMessage, 1000), refusedAtHandshake);
    assert.equal(handled, 0);
  } finally {
    await client.close();
    await server.close();
  }

  let reached = false;
  const accepting = new ClusterTransport({
    nodeId: 'n2',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n1', host: '127.0.0.1', port: 1 }],
    tls: tlsFor('n2'),
    handler: async () => {
      reached = true;
      return readReply();
    },
  });
  const acceptingPort = await accepting.start();
  const revokingClient = new ClusterTransport({
    nodeId: 'n1',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n2', host: '127.0.0.1', port: acceptingPort }],
    tls: tlsFor('n1', { crl: fixtures.crl([fixtures.nodes['n2']!.serial]) }),
    handler: async () => null,
  });
  await revokingClient.start();
  try {
    await assert.rejects(
      () => revokingClient.request('n2', probeMessage, 1000),
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_TLS_FAILED',
    );
    assert.equal(reached, false);
  } finally {
    await revokingClient.close();
    await accepting.close();
  }
});

test('updateTls rotates listener credentials and drops existing connections', async () => {
  const seen: string[] = [];
  const server = new ClusterTransport({
    nodeId: 'n2',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n1', host: '127.0.0.1', port: 1 }],
    tls: tlsFor('n2'),
    handler: async (from) => {
      seen.push(from);
      return readReply();
    },
  });
  const serverPort = await server.start();
  const client = new ClusterTransport({
    nodeId: 'n1',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n2', host: '127.0.0.1', port: serverPort }],
    tls: tlsFor('n1'),
    handler: async () => null,
  });
  await client.start();
  try {
    assert.deepEqual(await client.request('n2', probeMessage, 1000), readReply());
    const revoked = fixtures.crl([fixtures.nodes['n1']!.serial]);
    server.updateTls(tlsFor('n2', { crl: revoked }));
    await assert.rejects(() => client.request('n2', probeMessage, 1000), refusedAtHandshake);
    await assert.rejects(() => client.request('n2', probeMessage, 1000), refusedAtHandshake);
    assert.deepEqual(seen, ['n1']);
    client.updateTls(rotatedTls('n1', 'rotate'));
    assert.deepEqual(await client.request('n2', probeMessage, 1000), readReply());
    assert.deepEqual(seen, ['n1', 'n1']);
  } finally {
    await client.close();
    await server.close();
  }
});

test('updateTls requires TLS mode and rejects invalid material without swapping', async () => {
  const plain = new ClusterTransport({
    nodeId: 'n1',
    host: '127.0.0.1',
    port: 0,
    peers: [],
    handler: async () => null,
  });
  await plain.start();
  try {
    assert.throws(
      () => plain.updateTls(tlsFor('n1')),
      (error: unknown) =>
        error instanceof ClusterTransportError && error.code === 'E_TLS_NOT_CONFIGURED',
    );
  } finally {
    await plain.close();
  }

  const server = new ClusterTransport({
    nodeId: 'n2',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n1', host: '127.0.0.1', port: 1 }],
    tls: tlsFor('n2'),
    handler: async () => readReply(),
  });
  server.updateTls(rotatedTls('n2', 'before-start'));
  const serverPort = await server.start();
  const client = new ClusterTransport({
    nodeId: 'n1',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'n2', host: '127.0.0.1', port: serverPort }],
    tls: tlsFor('n1'),
    handler: async () => null,
  });
  await client.start();
  try {
    assert.throws(
      () => server.updateTls({ ...tlsFor('n2'), crl: 'definitely not a CRL' }),
      /Failed to parse CRL/,
    );
    assert.deepEqual(await client.request('n2', probeMessage, 1000), readReply());
  } finally {
    await client.close();
    await server.close();
  }
});

test('cluster node reloadTls swaps credentials, tracks reloads and rejects invalid material', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-tls-reload-'));
  const plainDir = mkdtempSync(join(tmpdir(), 'novadb-cluster-tls-plain-'));
  const base: ClusterNodeConfig = {
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
  };
  const plain = new ClusterNode({ ...base, dataDir: plainDir });
  assert.throws(
    () => plain.reloadTls(tlsFor('n1')),
    (error: unknown) =>
      error instanceof ClusterConfigError &&
      error.message === 'cluster node was not configured with tls',
  );
  const node = new ClusterNode({ ...base, tls: tlsFor('n1') });
  try {
    await node.start();
    const port = node.httpPort as number;
    let capabilities = resultOf(await http(port, '/capabilities'))['capabilities'] as string[];
    assert.equal(capabilities.includes('mtls'), true);
    assert.equal(capabilities.includes('mtls-crl'), false);
    let replicas = resultOf(
      await http(port, '/control/cluster/replicas'),
    )['replicas'] as Array<Record<string, unknown>>;
    assert.equal(replicas[0]?.['transport'], 'mtls');
    assert.equal(replicas[0]?.['tlsReloads'], 0);
    assert.equal(replicas[0]?.['revocation'], 'none');

    const crl = fixtures.crl([]);
    node.reloadTls(rotatedTls('n1', 'api', { crl }));
    capabilities = resultOf(await http(port, '/capabilities'))['capabilities'] as string[];
    assert.equal(capabilities.includes('mtls'), true);
    assert.equal(capabilities.includes('mtls-crl'), true);
    replicas = resultOf(
      await http(port, '/control/cluster/replicas'),
    )['replicas'] as Array<Record<string, unknown>>;
    assert.equal(replicas[0]?.['tlsReloads'], 1);
    assert.equal(replicas[0]?.['revocation'], 'crl');

    assert.throws(
      () => node.reloadTls(rotatedTls('n2', 'wrong-cn')),
      (error: unknown) =>
        error instanceof ClusterConfigError &&
        error.message === 'tls.cert common name must equal nodeId n1',
    );
    assert.throws(
      () => node.reloadTls({ ...tlsFor('n1'), key: tlsFor('n2').key }),
      (error: unknown) =>
        error instanceof ClusterConfigError && error.message === 'tls.cert does not match tls.key',
    );
    assert.throws(
      () => node.reloadTls(undefined as unknown as ClusterTlsConfig),
      (error: unknown) =>
        error instanceof ClusterConfigError && error.message === 'tls must be an object',
    );
    replicas = resultOf(
      await http(port, '/control/cluster/replicas'),
    )['replicas'] as Array<Record<string, unknown>>;
    assert.equal(replicas[0]?.['tlsReloads'], 1);
    assert.equal(replicas[0]?.['revocation'], 'crl');

    await node.close();
    assert.throws(
      () => node.reloadTls(tlsFor('n1')),
      (error: unknown) =>
        error instanceof ClusterConfigError && error.message === 'cluster node is closed',
    );
  } finally {
    await node.close();
    await plain.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(plainDir, { recursive: true, force: true });
  }
});

test('cluster node config validates revocation lists', () => {
  const base = {
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: '/tmp/novadb-cluster-crl-config',
  } satisfies ClusterNodeConfig;
  const tls = tlsFor('n1');
  const crl = fixtures.crl([]);
  const resolved = parseClusterNodeConfig({ ...base, tls: { ...tls, crl } });
  assert.equal(resolved.tls?.crl, crl);
  const parseError = (config: ClusterNodeConfig, message: string): void => {
    assert.throws(
      () => parseClusterNodeConfig(config),
      (error: unknown) => error instanceof ClusterConfigError && error.message === message,
    );
  };
  parseError({ ...base, tls: { ...tls, crl: '' } }, 'tls.crl must be a non-empty PEM string');
  parseError(
    { ...base, tls: { ...tls, crl: 'not a CRL' } },
    'tls.crl must be a valid PEM X.509 CRL',
  );
  parseError(
    { ...base, tls: { ...tls, crl: undefined } as unknown as ClusterTlsConfig },
    'tls.crl must be a non-empty PEM string',
  );
});

interface SpawnedCli {
  readonly child: ChildProcess;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly exit: () => Promise<number | null>;
}

function spawnCli(bin: string, args: readonly string[]): SpawnedCli {
  const child = spawn(
    process.execPath,
    [bin, ...args],
    { cwd: new URL('../../..', import.meta.url).pathname, env: process.env },
  );
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    exit: () => new Promise((resolve) => child.once('exit', (code) => resolve(code))),
  };
}

test('cluster CLI reloads TLS files on SIGHUP and keeps old credentials on bad material', { timeout: 45_000 }, async () => {
  const cli = createClusterMtlsFixtures(['n1']);
  const material = cli.nodes['n1']!;
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-tls-sighup-'));
  const crlPath = writeClusterFixtureFile(cli.dir, 'crl-live.pem', cli.crl([]));
  const raftPort = await freePort();
  const proc = spawnCli('packages/cluster/bin/novadb-cluster.ts', [
    '--node-id', 'n1',
    '--data-dir', dir,
    '--raft-port', String(raftPort),
    '--http-port', '0',
    '--tls-cert', material.certPath,
    '--tls-key', material.keyPath,
    '--tls-ca', cli.caPath,
    '--tls-crl', crlPath,
  ]);
  try {
    const base = await waitFor(() => {
      const match = /novadb-cluster listening on (http:\/\/[^:\s]+:\d+)/.exec(proc.stdout());
      if (match === null) {
        if (proc.child.exitCode !== null) throw new Error(`cluster CLI exited: ${proc.stderr()}`);
        return null;
      }
      return match[1] as string;
    }, 'cluster CLI TLS startup');
    const port = Number(new URL(base).port);
    const initialCaps = resultOf(await http(port, '/capabilities'))['capabilities'] as string[];
    assert.equal(initialCaps.includes('mtls'), true);
    assert.equal(initialCaps.includes('mtls-crl'), true);
    let replicas = resultOf(
      await http(port, '/control/cluster/replicas'),
    )['replicas'] as Array<Record<string, unknown>>;
    assert.equal(replicas[0]?.['tlsReloads'], 0);
    assert.equal(replicas[0]?.['revocation'], 'crl');

    const rotated = cli.rotate('n1', 'sighup');
    writeFileSync(material.certPath, rotated.certPem);
    writeFileSync(material.keyPath, rotated.keyPem);
    writeFileSync(crlPath, cli.crl([material.serial]));
    proc.child.kill('SIGHUP');
    await waitFor(() => (proc.stdout().includes('reloaded TLS credentials') ? true : null), 'reload line');
    replicas = await waitFor(async () => {
      const rows = resultOf(
        await http(port, '/control/cluster/replicas'),
      )['replicas'] as Array<Record<string, unknown>>;
      return rows[0]?.['tlsReloads'] === 1 ? rows : null;
    }, 'reload counter');
    assert.equal(replicas[0]?.['revocation'], 'crl');

    writeFileSync(material.keyPath, material.keyPem);
    proc.child.kill('SIGHUP');
    await waitFor(() => (proc.stderr().includes('TLS reload failed') ? true : null), 'reload failure');
    assert.match(proc.stderr(), /TLS reload failed: tls\.cert does not match tls\.key/);
    const capsAfterFailure = resultOf(await http(port, '/capabilities'))['capabilities'] as string[];
    assert.equal(capsAfterFailure.includes('mtls-crl'), true);
    const rowsAfterFailure = resultOf(
      await http(port, '/control/cluster/replicas'),
    )['replicas'] as Array<Record<string, unknown>>;
    assert.equal(rowsAfterFailure[0]?.['tlsReloads'], 1);
  } finally {
    proc.child.kill('SIGTERM');
    await proc.exit();
    cli.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster CLI validates revocation list flags and material', async () => {
  const material = fixtures.nodes['n1']!;
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-crl-flags-'));
  try {
    const onlyCrl = spawnCli('packages/cluster/bin/novadb-cluster.ts', [
      '--node-id', 'n1',
      '--data-dir', dir,
      '--tls-crl', writeClusterFixtureFile(dir, 'only-crl.pem', fixtures.crl([])),
    ]);
    assert.equal(await onlyCrl.exit(), 2);
    assert.match(onlyCrl.stderr(), /--tls-crl requires --tls-cert, --tls-key and --tls-ca/);

    const badCrlPath = writeClusterFixtureFile(dir, 'bad-crl.pem', 'not a CRL');
    const badCrl = spawnCli('packages/cluster/bin/novadb-cluster.ts', [
      '--node-id', 'n1',
      '--data-dir', dir,
      '--tls-cert', material.certPath,
      '--tls-key', material.keyPath,
      '--tls-ca', fixtures.caPath,
      '--tls-crl', badCrlPath,
    ]);
    assert.equal(await badCrl.exit(), 2);
    assert.match(badCrl.stderr(), /tls\.crl must be a valid PEM X\.509 CRL/);

    const federationOnlyCrl = spawnCli('packages/federation/bin/novadb-federation.ts', [
      '--node-id', 'n1',
      '--data-dir', dir,
      '--tls-crl', writeClusterFixtureFile(dir, 'federation-crl.pem', fixtures.crl([])),
    ]);
    assert.equal(await federationOnlyCrl.exit(), 2);
    assert.match(
      federationOnlyCrl.stderr(),
      /--tls-crl requires --tls-cert, --tls-key and --tls-ca/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('federation CLI honours the consensus revocation list flag', { timeout: 30_000 }, async () => {
  const material = fixtures.nodes['n1']!;
  const dir = mkdtempSync(join(tmpdir(), 'novadb-federation-crl-'));
  const crlPath = writeClusterFixtureFile(dir, 'federation-crl.pem', fixtures.crl([]));
  const raftPort = await freePort();
  const proc = spawnCli('packages/federation/bin/novadb-federation.ts', [
    '--node-id', 'n1',
    '--data-dir', dir,
    '--raft-port', String(raftPort),
    '--http-port', '0',
    '--tls-cert', material.certPath,
    '--tls-key', material.keyPath,
    '--tls-ca', fixtures.caPath,
    '--tls-crl', crlPath,
  ]);
  try {
    const base = await waitFor(() => {
      const match = /novadb-federation listening on (http:\/\/[^:\s]+:\d+)/.exec(proc.stdout());
      if (match === null) {
        if (proc.child.exitCode !== null) throw new Error(`federation CLI exited: ${proc.stderr()}`);
        return null;
      }
      return match[1] as string;
    }, 'federation CLI CRL startup');
    const capabilities = resultOf(
      await http(Number(new URL(base).port), '/capabilities'),
    )['capabilities'] as string[];
    assert.equal(capabilities.includes('mtls'), true);
    assert.equal(capabilities.includes('mtls-crl'), true);
  } finally {
    proc.child.kill('SIGTERM');
    await proc.exit();
    rmSync(dir, { recursive: true, force: true });
  }
});
