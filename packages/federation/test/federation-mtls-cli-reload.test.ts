import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMtlsFixtures, writeFixtureFile } from './mtls-fixtures.ts';
import {
  federationHeaders,
  freePort,
  nodeHeaders,
  request,
  resultsOf,
  spawnFederationCli,
  waitFor,
  type SpawnedCli,
} from './mtls-reload-helpers.ts';

const nodeFixtures = createMtlsFixtures(['n1', 'n2']);
const fedFixtures = createMtlsFixtures(['raft-node-1', 'raft-node-2']);
process.on('exit', () => {
  nodeFixtures.cleanup();
  fedFixtures.cleanup();
});

const RAFT_FLAGS = [
  '--groups',
  '1',
  '--election-timeout-ms',
  '150',
  '--heartbeat-ms',
  '30',
  '--lease-duration-ms',
  '100',
  '--tick-interval-ms',
  '10',
  '--rpc-timeout-ms',
  '300',
];

function httpBase(proc: SpawnedCli, label: string): Promise<string> {
  return waitFor(() => {
    const match = /novadb-federation listening on (http:\/\/[^:\s]+:\d+)/.exec(proc.stdout());
    if (match === null) {
      if (proc.child.exitCode !== null) {
        throw new Error(`${label} exited early: ${proc.stderr()}`);
      }
      return null;
    }
    return match[1] ?? null;
  }, label);
}

function portOf(base: string): number {
  return Number(new URL(base).port);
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
  return kv[key] ?? null;
}

async function stopCli(proc: SpawnedCli): Promise<void> {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) return;
  proc.child.kill('SIGTERM');
  await Promise.race([
    proc.exit(),
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
  if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill('SIGKILL');
}

test(
  'federation CLI reloads consensus and peer TLS credentials on SIGHUP',
  { timeout: 45_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'novadb-fed-cli-reload-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'novadb-fed-cli-reload-data-'));
    const nodeMaterial = nodeFixtures.nodes['n1']!;
    const fedMaterial = fedFixtures.nodes['raft-node-1']!;
    const nodeCert = writeFixtureFile(dir, 'node.pem', nodeMaterial.certPem);
    const nodeKey = writeFixtureFile(dir, 'node.key', nodeMaterial.keyPem);
    const nodeCa = writeFixtureFile(dir, 'node-ca.pem', nodeFixtures.caPem);
    const fedCert = writeFixtureFile(dir, 'fed.pem', fedMaterial.certPem);
    const fedKey = writeFixtureFile(dir, 'fed.key', fedMaterial.keyPem);
    const fedCa = writeFixtureFile(dir, 'fed-ca.pem', fedFixtures.caPem);
    const raftPort = await freePort();
    const fedTlsPort = await freePort();
    const peerTlsPort = await freePort();
    const proc = spawnFederationCli([
      '--node-id',
      'n1',
      '--data-dir',
      dataDir,
      '--raft-port',
      String(raftPort),
      '--http-port',
      '0',
      ...RAFT_FLAGS,
      '--tls-cert',
      nodeCert,
      '--tls-key',
      nodeKey,
      '--tls-ca',
      nodeCa,
      '--federation-cluster-id',
      'dc1',
      '--federation-topology',
      'active-active',
      '--federation-accept-local-writes',
      'true',
      '--federation-peer',
      `dc2@https://127.0.0.1:${peerTlsPort}`,
      '--federation-buckets',
      '2',
      '--federation-dispatch-ms',
      '20',
      '--federation-tls-cert',
      fedCert,
      '--federation-tls-key',
      fedKey,
      '--federation-tls-ca',
      fedCa,
      '--federation-tls-port',
      String(fedTlsPort),
    ]);
    try {
      const port = portOf(await httpBase(proc, 'federation CLI startup'));
      let status = resultsOf(await request(port, 'GET', '/federation/status', federationHeaders()));
      assert.equal(status['transport'], 'mtls');
      assert.equal(status['tlsReloads'], 0);
      let replicas = resultsOf(
        await request(port, 'GET', '/control/cluster/replicas', nodeHeaders()),
      )['replicas'] as Array<Record<string, unknown>>;
      assert.equal(replicas[0]?.['transport'], 'mtls');
      assert.equal(replicas[0]?.['tlsReloads'], 0);

      const rotatedNode = nodeFixtures.rotate('n1', 'sighup');
      const rotatedFed = fedFixtures.rotate('raft-node-1', 'sighup');
      writeFileSync(nodeCert, rotatedNode.certPem);
      writeFileSync(nodeKey, rotatedNode.keyPem);
      writeFileSync(fedCert, rotatedFed.certPem);
      writeFileSync(fedKey, rotatedFed.keyPem);
      proc.child.kill('SIGHUP');
      await waitFor(
        () => (proc.stdout().includes('reloaded federation TLS credentials') ? true : null),
        'federation TLS reload line',
      );
      status = resultsOf(await request(port, 'GET', '/federation/status', federationHeaders()));
      assert.equal(status['tlsReloads'], 1);
      replicas = resultsOf(
        await request(port, 'GET', '/control/cluster/replicas', nodeHeaders()),
      )['replicas'] as Array<Record<string, unknown>>;
      assert.equal(replicas[0]?.['tlsReloads'], 1);

      const badFed = fedFixtures.rotate('raft-node-1', 'bad');
      writeFileSync(fedCert, badFed.certPem);
      proc.child.kill('SIGHUP');
      await waitFor(
        () => (proc.stderr().includes('federation TLS reload failed') ? true : null),
        'federation TLS reload failure line',
      );
      assert.match(
        proc.stderr(),
        /novadb-federation federation TLS reload failed: federation\.tls\.cert does not match federation\.tls\.key/,
      );
      status = resultsOf(await request(port, 'GET', '/federation/status', federationHeaders()));
      assert.equal(status['tlsReloads'], 1);
      replicas = resultsOf(
        await request(port, 'GET', '/control/cluster/replicas', nodeHeaders()),
      )['replicas'] as Array<Record<string, unknown>>;
      assert.equal(replicas[0]?.['tlsReloads'], 2);
    } finally {
      await stopCli(proc);
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);

test(
  'two federation processes replicate over consensus and peer mTLS and survive a rotation',
  { timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'novadb-fed-dual-mtls-'));
    const data1 = mkdtempSync(join(tmpdir(), 'novadb-fed-dual-data1-'));
    const data2 = mkdtempSync(join(tmpdir(), 'novadb-fed-dual-data2-'));
    const n1 = nodeFixtures.nodes['n1']!;
    const n2 = nodeFixtures.nodes['n2']!;
    const f1 = fedFixtures.nodes['raft-node-1']!;
    const f2 = fedFixtures.nodes['raft-node-2']!;
    const n1Cert = writeFixtureFile(dir, 'n1.pem', n1.certPem);
    const n1Key = writeFixtureFile(dir, 'n1.key', n1.keyPem);
    const n2Cert = writeFixtureFile(dir, 'n2.pem', n2.certPem);
    const n2Key = writeFixtureFile(dir, 'n2.key', n2.keyPem);
    const nodeCa = writeFixtureFile(dir, 'node-ca.pem', nodeFixtures.caPem);
    const f1Cert = writeFixtureFile(dir, 'f1.pem', f1.certPem);
    const f1Key = writeFixtureFile(dir, 'f1.key', f1.keyPem);
    const f2Cert = writeFixtureFile(dir, 'f2.pem', f2.certPem);
    const f2Key = writeFixtureFile(dir, 'f2.key', f2.keyPem);
    const fedCa = writeFixtureFile(dir, 'fed-ca.pem', fedFixtures.caPem);
    const raft1 = await freePort();
    const raft2 = await freePort();
    const http1 = await freePort();
    const http2 = await freePort();
    const fedPort1 = await freePort();
    const fedPort2 = await freePort();
    const makeArgs = (
      nodeId: string,
      dataDir: string,
      raftPort: number,
      httpPort: number,
      clusterId: string,
      peerId: string,
      peerFedPort: number,
      nodeCertPath: string,
      nodeKeyPath: string,
      fedCertPath: string,
      fedKeyPath: string,
      fedPort: number,
    ): string[] => [
      '--node-id',
      nodeId,
      '--data-dir',
      dataDir,
      '--raft-port',
      String(raftPort),
      '--http-port',
      String(httpPort),
      ...RAFT_FLAGS,
      '--tls-cert',
      nodeCertPath,
      '--tls-key',
      nodeKeyPath,
      '--tls-ca',
      nodeCa,
      '--federation-cluster-id',
      clusterId,
      '--federation-topology',
      'active-active',
      '--federation-accept-local-writes',
      'true',
      '--federation-peer',
      `${peerId}@https://127.0.0.1:${peerFedPort}`,
      '--federation-buckets',
      '2',
      '--federation-dispatch-ms',
      '20',
      '--federation-tls-cert',
      fedCertPath,
      '--federation-tls-key',
      fedKeyPath,
      '--federation-tls-ca',
      fedCa,
      '--federation-tls-port',
      String(fedPort),
    ];
    const proc1 = spawnFederationCli(
      makeArgs('n1', data1, raft1, http1, 'dc1', 'dc2', fedPort2, n1Cert, n1Key, f1Cert, f1Key, fedPort1),
    );
    const proc2 = spawnFederationCli(
      makeArgs('n2', data2, raft2, http2, 'dc2', 'dc1', fedPort1, n2Cert, n2Key, f2Cert, f2Key, fedPort2),
    );
    try {
      const [base1, base2] = await Promise.all([
        httpBase(proc1, 'dc1 dual mTLS startup'),
        httpBase(proc2, 'dc2 dual mTLS startup'),
      ]);
      const port1 = portOf(base1);
      const port2 = portOf(base2);
      for (const port of [port1, port2]) {
        const status = resultsOf(
          await request(port, 'GET', '/federation/status', federationHeaders()),
        );
        assert.equal(status['transport'], 'mtls');
      }
      await writeKv(port1, 'alpha', 'one');
      await waitFor(
        async () => ((await kvValue(port2, 'alpha')) === 'one' ? true : null),
        'dc2 receives the first write over dual mTLS',
      );
      const rotated = fedFixtures.rotate('raft-node-1', 'dual');
      writeFileSync(f1Cert, rotated.certPem);
      writeFileSync(f1Key, rotated.keyPem);
      proc1.child.kill('SIGHUP');
      await waitFor(
        () => (proc1.stdout().includes('reloaded federation TLS credentials') ? true : null),
        'dc1 federation TLS rotation',
      );
      await writeKv(port1, 'beta', 'two');
      await waitFor(
        async () => ((await kvValue(port2, 'beta')) === 'two' ? true : null),
        'dc2 receives a write after the rotation',
      );
      await writeKv(port2, 'gamma', 'three');
      await waitFor(
        async () => ((await kvValue(port1, 'gamma')) === 'three' ? true : null),
        'dc1 receives the reverse write after the rotation',
      );
    } finally {
      await stopCli(proc1);
      await stopCli(proc2);
      rmSync(dir, { recursive: true, force: true });
      rmSync(data1, { recursive: true, force: true });
      rmSync(data2, { recursive: true, force: true });
    }
  },
);
