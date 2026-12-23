import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FederationConfig } from '@agentix-e/novadb-specs';
import { NovaError } from '@agentix-e/novadb-node';
import {
  ClusterConfigError,
  ClusterNode,
  type ClusterNodeConfig,
  type RaftConfig,
} from '@agentix-e/novadb-cluster';
import {
  FederationConfigError,
  FederationSecureTransport,
  createFederationExtension,
  parseFederationConfig,
  parseFederationTlsCredentials,
  type FederationRpcHandler,
  type ResolvedFederationConfig,
  type ResolvedFederationPeer,
  type ResolvedFederationTls,
} from '../src/index.ts';
import { createMtlsFixtures, type MtlsFixtures } from './mtls-fixtures.ts';
import {
  federationHeaders,
  freePort,
  nodeHeaders,
  request,
  resultsOf,
  waitFor,
} from './mtls-reload-helpers.ts';

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 150,
  heartbeatIntervalMs: 30,
  leaseDurationMs: 100,
  rpcTimeoutMs: 300,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 10,
};

const fixtures = createMtlsFixtures(['raft-node-1', 'raft-node-2']);
process.on('exit', () => {
  fixtures.cleanup();
});

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function credentialsFor(
  commonName: string,
  material: MtlsFixtures = fixtures,
): { cert: string; key: string; ca: string } {
  const node = material.nodes[commonName];
  if (node === undefined) throw new Error(`missing mTLS fixture ${commonName}`);
  return { cert: node.certPem, key: node.keyPem, ca: material.caPem };
}

function federationTls(
  commonName: string,
  port: number,
  material: MtlsFixtures = fixtures,
): { cert: string; key: string; ca: string; port: number } {
  return { ...credentialsFor(commonName, material), port };
}

function peerOf(config: ResolvedFederationConfig, index = 0): ResolvedFederationPeer {
  return config.peers[index] as ResolvedFederationPeer;
}

function tlsOf(config: ResolvedFederationConfig): ResolvedFederationTls {
  return config.tls as ResolvedFederationTls;
}

function nodeConfig(
  nodeId: string,
  dataDir: string,
  federation: FederationConfig,
): ClusterNodeConfig {
  return {
    nodeId,
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    authToken: 'node-secret',
    federation: createFederationExtension(federation),
  };
}

async function writeKv(port: number, key: string, value: string): Promise<void> {
  await waitFor(async () => {
    const reply = await request(port, 'POST', '/kv/1', nodeHeaders(), {
      op: 'SET',
      key,
      value,
    });
    return reply.status === 200 ? true : null;
  }, `leader for ${key}`);
}

async function kvValue(port: number, key: string): Promise<string | null> {
  const reply = await request(port, 'GET', '/kv/1', nodeHeaders());
  if (reply.status !== 200) return null;
  const dump = resultsOf(reply)['dump'] as Record<string, unknown>;
  const kv = dump['kv'] as Record<string, string>;
  const value = kv[key];
  return value === undefined ? null : value;
}

test('federation TLS credentials use a closed key set and validate PEM material', () => {
  const valid = credentialsFor('raft-node-1');
  const parsed = parseFederationTlsCredentials(valid);
  assert.deepEqual(parsed, valid);
  assert.equal(Object.isFrozen(parsed), true);

  const wrongKey = credentialsFor('raft-node-2').key;
  const cases: Array<{ readonly input: unknown; readonly message: string }> = [
    { input: null, message: 'federation.tls must be an object' },
    { input: 'yes', message: 'federation.tls must be an object' },
    { input: {}, message: 'federation.tls.cert must be a non-empty PEM string' },
    { input: { ...valid, cert: '' }, message: 'federation.tls.cert must be a non-empty PEM string' },
    { input: { ...valid, key: 7 }, message: 'federation.tls.key must be a non-empty PEM string' },
    { input: { ...valid, ca: '' }, message: 'federation.tls.ca must be a non-empty PEM string' },
    {
      input: { ...valid, cert: 'not-a-pem' },
      message: 'federation.tls must carry valid certificate, key and CA PEM blocks',
    },
    {
      input: { ...valid, key: wrongKey },
      message: 'federation.tls.cert does not match federation.tls.key',
    },
    {
      input: { ...valid, verify: {} },
      message: 'federation.tls.verify is not a supported field',
    },
  ];
  for (const entry of cases) {
    assert.throws(
      () => parseFederationTlsCredentials(entry.input),
      (error: unknown) =>
        error instanceof FederationConfigError && error.message === entry.message,
      entry.message,
    );
  }

  const base: FederationConfig = {
    clusterId: 'dc1',
    authToken: 't',
    peers: [{ clusterId: 'dc2', url: 'https://127.0.0.1:7442' }],
  };
  assert.equal(parseFederationConfig(base).tls, null);
  const extra = federationTls('raft-node-1', 7441);
  assert.throws(
    () => parseFederationConfig({ ...base, tls: { ...extra, verify: {} } } as FederationConfig),
    (error: unknown) =>
      error instanceof FederationConfigError &&
      error.message === 'federation.tls.verify is not a supported field',
  );
  assert.throws(
    () => parseFederationConfig({ ...base, tls: { ...extra, crl: extra.ca } } as FederationConfig),
    (error: unknown) =>
      error instanceof FederationConfigError &&
      error.message === 'federation.tls.crl is not a supported field',
  );
  assert.throws(
    () => parseFederationConfig({ ...base, tls: 'yes' } as unknown as FederationConfig),
    (error: unknown) =>
      error instanceof FederationConfigError && error.message === 'federation.tls must be an object',
  );
  assert.throws(
    () => parseFederationConfig({ ...base, tls: { ...extra, host: '' } }),
    (error: unknown) =>
      error instanceof FederationConfigError && error.message === 'federation.tls.host must be a non-empty string',
  );
});

test('secure transport reloads credentials and fails in-flight calls with a named error', async () => {
  const p1 = await freePort();
  const p2 = await freePort();
  const clientConfig = parseFederationConfig({
    clusterId: 'dc1',
    authToken: 'fed-secret',
    peers: [{ clusterId: 'dc2', url: `https://127.0.0.1:${p2}` }],
    tls: federationTls('raft-node-1', p1),
  });
  const serverConfig = parseFederationConfig({
    clusterId: 'dc2',
    authToken: 'fed-secret',
    peers: [{ clusterId: 'dc1', url: `https://127.0.0.1:${p1}` }],
    tls: federationTls('raft-node-2', p2),
  });
  let release: (() => void) | null = null;
  const serverHandler: FederationRpcHandler = (path) => {
    if (path === '/hold') {
      return new Promise((resolve) => {
        release = () => resolve({ held: true });
      });
    }
    return Promise.resolve({ path });
  };
  const client = new FederationSecureTransport({
    clusterId: 'dc1',
    tls: tlsOf(clientConfig),
    peers: clientConfig.peers,
    timeoutMs: 4000,
    handler: () => Promise.resolve({ ok: true }),
  });
  const server = new FederationSecureTransport({
    clusterId: 'dc2',
    tls: tlsOf(serverConfig),
    peers: serverConfig.peers,
    timeoutMs: 4000,
    handler: serverHandler,
  });
  try {
    await server.start();
    await client.start();
    await waitFor(async () => {
      try {
        const reply = await client.post(peerOf(clientConfig), '/ok', { probe: true });
        return (reply as { path?: string }).path === '/ok' ? true : null;
      } catch {
        return null;
      }
    }, 'initial mTLS round trip');
    const held = client.post(peerOf(clientConfig), '/hold', {});
    await waitFor(() => (release === null ? null : true), 'held call to reach the handler');
    const clientRotation = fixtures.rotate('raft-node-1', 'client');
    await client.reloadTls({
      cert: clientRotation.certPem,
      key: clientRotation.keyPem,
      ca: fixtures.caPem,
    });
    await assert.rejects(
      () => held,
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE' &&
        /credentials were rotated/.test(error.message),
    );
    (release as unknown as () => void)();
    const serverRotation = fixtures.rotate('raft-node-2', 'server');
    await server.reloadTls({
      cert: serverRotation.certPem,
      key: serverRotation.keyPem,
      ca: fixtures.caPem,
    });
    await waitFor(async () => {
      try {
        const reply = await client.post(peerOf(clientConfig), '/rotated', { probe: true });
        return (reply as { path?: string }).path === '/rotated' ? true : null;
      } catch {
        return null;
      }
    }, 'mTLS round trip after credential rotation');
    await client.stop();
    await assert.rejects(
      () => client.reloadTls(credentialsFor('raft-node-1')),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE' &&
        /transport is stopped/.test(error.message),
    );
  } finally {
    await client.stop();
    await server.stop();
  }
});

test('cluster node rotates federation peer credentials while replicating', { timeout: 30_000 }, async () => {
  const p1 = await freePort();
  const p2 = await freePort();
  const dir1 = tempDir('novadb-fed-reload-1-');
  const dir2 = tempDir('novadb-fed-reload-2-');
  const dc1 = new ClusterNode(
    nodeConfig('n1', dir1, {
      clusterId: 'dc1',
      authToken: 'fed-secret',
      topology: 'active-active',
      acceptLocalWrites: true,
      peers: [{ clusterId: 'dc2', url: `https://127.0.0.1:${p2}` }],
      buckets: 4,
      quotaPerMinute: 1_000_000,
      dispatchIntervalMs: 20,
      antiEntropyIntervalMs: 40,
      tls: federationTls('raft-node-1', p1),
    }),
  );
  const dc2 = new ClusterNode(
    nodeConfig('n2', dir2, {
      clusterId: 'dc2',
      authToken: 'fed-secret',
      topology: 'active-active',
      acceptLocalWrites: true,
      peers: [{ clusterId: 'dc1', url: `https://127.0.0.1:${p1}` }],
      buckets: 4,
      quotaPerMinute: 1_000_000,
      dispatchIntervalMs: 20,
      antiEntropyIntervalMs: 40,
      tls: federationTls('raft-node-2', p2),
    }),
  );
  try {
    const [a1, a2] = await Promise.all([dc1.start(), dc2.start()]);
    await writeKv(a1.httpPort, 'alpha', 'one');
    await waitFor(
      async () => ((await kvValue(a2.httpPort, 'alpha')) === 'one' ? true : null),
      'initial mTLS replication',
    );
    const rotated1 = fixtures.rotate('raft-node-1', 'reload');
    assert.deepEqual(
      await dc1.reloadFederationTls({
        cert: rotated1.certPem,
        key: rotated1.keyPem,
        ca: fixtures.caPem,
      }),
      { tlsReloads: 1 },
    );
    let status = resultsOf(
      await request(a1.httpPort, 'GET', '/federation/status', federationHeaders()),
    );
    assert.equal(status['transport'], 'mtls');
    assert.equal(status['tlsReloads'], 1);
    await writeKv(a1.httpPort, 'beta', 'two');
    await waitFor(
      async () => ((await kvValue(a2.httpPort, 'beta')) === 'two' ? true : null),
      'dc1 to dc2 replication after dc1 rotation',
    );
    const rotated2 = fixtures.rotate('raft-node-2', 'reload');
    await dc2.reloadFederationTls({
      cert: rotated2.certPem,
      key: rotated2.keyPem,
      ca: fixtures.caPem,
    });
    await writeKv(a2.httpPort, 'gamma', 'three');
    await waitFor(
      async () => ((await kvValue(a1.httpPort, 'gamma')) === 'three' ? true : null),
      'dc2 to dc1 replication after dc2 rotation',
    );
    await assert.rejects(
      () =>
        dc1.reloadFederationTls({
          cert: rotated1.certPem,
          key: rotated2.keyPem,
          ca: fixtures.caPem,
        }),
      (error: unknown) =>
        error instanceof FederationConfigError &&
        error.message === 'federation.tls.cert does not match federation.tls.key',
    );
    await assert.rejects(
      () =>
        dc1.reloadFederationTls({
          cert: rotated1.certPem,
          key: rotated1.keyPem,
          ca: fixtures.caPem,
          extra: true,
        }),
      (error: unknown) =>
        error instanceof FederationConfigError &&
        error.message === 'federation.tls.extra is not a supported field',
    );
    status = resultsOf(
      await request(a1.httpPort, 'GET', '/federation/status', federationHeaders()),
    );
    assert.equal(status['tlsReloads'], 1);
  } finally {
    await dc1.close();
    await dc2.close();
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('federation TLS reload refuses nodes without federation, without TLS or already closed', async () => {
  const dir = tempDir('novadb-fed-reload-errors-');
  const base: ClusterNodeConfig = {
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    authToken: 'node-secret',
  };
  const plain = new ClusterNode(base);
  const httpFed = new ClusterNode(
    nodeConfig('h1', dir, {
      clusterId: 'home',
      authToken: 'fed-secret',
      peers: [{ clusterId: 'mirror', url: 'http://127.0.0.1:1' }],
      quotaPerMinute: 1_000_000,
    }),
  );
  try {
    await plain.start();
    await assert.rejects(
      () => plain.reloadFederationTls({}),
      (error: unknown) =>
        error instanceof ClusterConfigError &&
        error.message === 'cluster node has no federation extension',
    );
    await httpFed.start();
    await assert.rejects(
      () => httpFed.reloadFederationTls({}),
      (error: unknown) =>
        error instanceof FederationConfigError &&
        error.message === 'federation is not configured with tls',
    );
    await plain.close();
    await assert.rejects(
      () => plain.reloadFederationTls({}),
      (error: unknown) =>
        error instanceof ClusterConfigError && error.message === 'cluster node is closed',
    );
  } finally {
    await plain.close();
    await httpFed.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
