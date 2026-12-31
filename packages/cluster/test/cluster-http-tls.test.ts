import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { request as httpsRequest } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ClusterConfigError,
  ClusterNode,
  parseClusterNodeConfig,
  type ClusterHttpTlsConfig,
  type ClusterNodeConfig,
  type ClusterTlsConfig,
} from '../src/index.ts';
import {
  createClusterMtlsFixtures,
  writeClusterFixtureFile,
  type ClusterMtlsFixtures,
} from './cluster-mtls-fixtures.ts';

const fixtures: ClusterMtlsFixtures = createClusterMtlsFixtures(['n1', 'n2', 'n3']);
process.on('exit', () => fixtures.cleanup());

function material(name: string, label?: string): { cert: string; key: string } {
  const node = label === undefined ? fixtures.nodes[name] : fixtures.rotate(name, label);
  if (node === undefined) throw new Error(`missing fixture ${name}`);
  return { cert: node.certPem, key: node.keyPem };
}

function httpTlsFor(name: string, withCa = false, withCrl = false): ClusterHttpTlsConfig {
  const pair = material(name);
  const crl = withCrl ? fixtures.crl([fixtures.nodes[name]!.serial]) : undefined;
  return {
    cert: pair.cert,
    key: pair.key,
    ...(withCa || withCrl ? { ca: fixtures.caPem } : {}),
    ...(crl === undefined ? {} : { crl }),
  };
}

function clusterTlsFor(name: string): ClusterTlsConfig {
  const pair = material(name);
  return { ...pair, ca: fixtures.caPem };
}

interface HttpsReply {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
  readonly peerCommonName: string;
}

function httpsCall(
  port: number,
  method: string,
  path: string,
  body: unknown,
  options: {
    readonly expect: string;
    readonly client?: { readonly cert: string; readonly key: string };
    readonly headers?: Readonly<Record<string, string>>;
    readonly ca?: string;
  },
): Promise<HttpsReply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        ca: options.ca ?? fixtures.caPem,
        servername: options.expect,
        ...(options.client === undefined
          ? {}
          : { cert: options.client.cert, key: options.client.key }),
        checkServerIdentity: (_host, certificate) =>
          certificate.subject.CN === options.expect
            ? undefined
            : new Error('unexpected server identity'),
        headers: {
          ...(payload === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': String(payload.length) }),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const subjectCn = (res.socket as TLSSocket).getPeerCertificate().subject.CN;
        const peerCommonName = Array.isArray(subjectCn) ? (subjectCn[0] ?? '') : (subjectCn ?? '');
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>),
            peerCommonName,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function resultOf(reply: HttpsReply): Record<string, unknown> {
  assert.ok(reply.body !== null);
  const results = reply.body['results'] as Record<string, unknown> | undefined;
  assert.ok(results !== undefined);
  return results;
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
  timeoutMs = 45_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

function configFor(nodeId: string, dataDir: string): ClusterNodeConfig {
  return {
    nodeId,
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir,
  };
}

test('cluster HTTP TLS config validates closed fields and PEM material', () => {
  const base = configFor('n1', '/tmp/novadb-cluster-http-tls-config');
  const valid = material('n1');
  const resolved = parseClusterNodeConfig({ ...base, httpTls: valid });
  assert.deepEqual(resolved.httpTls, valid);
  assert.equal(parseClusterNodeConfig(base).httpTls, null);
  const full = parseClusterNodeConfig({
    ...base,
    httpTls: { ...valid, ca: fixtures.caPem, crl: fixtures.crl([]) },
  });
  assert.equal(full.httpTls?.ca, fixtures.caPem);

  const parseError = (config: ClusterNodeConfig, message: string): void => {
    assert.throws(
      () => parseClusterNodeConfig(config),
      (error: unknown) => error instanceof ClusterConfigError && error.message === message,
    );
  };
  parseError(
    { ...base, httpTls: null as unknown as ClusterHttpTlsConfig },
    'httpTls must be an object',
  );
  parseError(
    { ...base, httpTls: { ...valid, extra: true } as unknown as ClusterHttpTlsConfig },
    'httpTls.extra is not a supported field',
  );
  parseError(
    { ...base, httpTls: { ...valid, cert: '' } },
    'httpTls.cert must be a non-empty PEM string',
  );
  parseError(
    { ...base, httpTls: { ...valid, key: '' } },
    'httpTls.key must be a non-empty PEM string',
  );
  parseError(
    { ...base, httpTls: { ...valid, ca: '' } },
    'httpTls.ca must be a non-empty PEM string',
  );
  parseError(
    { ...base, httpTls: { ...valid, crl: undefined } as unknown as ClusterHttpTlsConfig },
    'httpTls.crl must be a non-empty PEM string',
  );
  parseError(
    { ...base, httpTls: { cert: 'not a pem', key: valid.key } },
    'httpTls must carry valid certificate and key PEM blocks',
  );
  parseError(
    { ...base, httpTls: { cert: valid.cert, key: material('n2').key } },
    'httpTls.cert does not match httpTls.key',
  );
  parseError(
    { ...base, nodeId: 'n2', httpTls: valid },
    'httpTls.cert common name must equal nodeId n2',
  );
  parseError(
    { ...base, httpTls: { ...valid, ca: 'not a pem' } },
    'httpTls.ca must be a valid PEM X.509 certificate',
  );
  parseError(
    { ...base, httpTls: { ...valid, crl: fixtures.crl([]) } },
    'httpTls.crl requires httpTls.ca',
  );
  parseError(
    { ...base, httpTls: { ...valid, ca: fixtures.caPem, crl: 'not a crl' } },
    'httpTls.crl must be a valid PEM X.509 CRL',
  );
});

test('cluster HTTP gateway serves TLS 1.3, keeps Bearer auth and reports capabilities', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-http-tls-'));
  const node = new ClusterNode({
    ...configFor('n1', dir),
    authToken: 'http-tls-secret',
    httpTls: httpTlsFor('n1'),
  });
  try {
    const address = await node.start();
    const unauth = await httpsCall(address.httpPort, 'GET', '/capabilities', undefined, {
      expect: 'n1',
    });
    assert.equal(unauth.status, 401);
    const caps = await httpsCall(address.httpPort, 'GET', '/capabilities', undefined, {
      expect: 'n1',
      headers: { authorization: 'Bearer http-tls-secret' },
    });
    assert.equal(caps.status, 200);
    assert.equal(caps.peerCommonName, 'n1');
    const capabilities = resultOf(caps)['capabilities'] as string[];
    assert.equal(capabilities.includes('https'), true);
    assert.equal(capabilities.includes('http-mtls'), false);
    await waitFor(async () => {
      const reply = await httpsCall(
        address.httpPort,
        'GET',
        '/control/cluster/groups/1/leader',
        undefined,
        { expect: 'n1', headers: { authorization: 'Bearer http-tls-secret' } },
      );
      const leader = resultOf(reply)['leader'] as { leaderId: string | null };
      return leader.leaderId === 'n1' ? true : null;
    }, 'single-node HTTPS leader');
    const posted = await httpsCall(
      address.httpPort,
      'POST',
      '/kv/1',
      { op: 'SET', key: 'hk', value: 'hv' },
      { expect: 'n1', headers: { authorization: 'Bearer http-tls-secret' } },
    );
    assert.equal(posted.status, 200);
    const read = await httpsCall(address.httpPort, 'GET', '/kv/1/hk', undefined, {
      expect: 'n1',
      headers: { authorization: 'Bearer http-tls-secret' },
    });
    assert.equal(resultOf(read)['value'], 'hv');
    const replicas = await httpsCall(
      address.httpPort,
      'GET',
      '/control/cluster/replicas',
      undefined,
      { expect: 'n1', headers: { authorization: 'Bearer http-tls-secret' } },
    );
    const rows = resultOf(replicas)['replicas'] as Array<Record<string, unknown>>;
    assert.equal(rows[0]?.['httpTransport'], 'https');
    assert.equal(rows[0]?.['httpClientAuth'], 'none');
    assert.equal(rows[0]?.['httpTlsReloads'], 0);
    await assert.rejects(() => fetch(`http://127.0.0.1:${address.httpPort}/capabilities`));
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster HTTP gateway mutual TLS accepts CA clients and rejects missing, foreign or revoked certificates', async () => {
  const rogue = createClusterMtlsFixtures(['n1']);
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-http-mtls-'));
  const dirRevoked = mkdtempSync(join(tmpdir(), 'novadb-cluster-http-mtls-crl-'));
  const node = new ClusterNode({
    ...configFor('n1', dir),
    httpTls: httpTlsFor('n1', true),
  });
  const revokedNode = new ClusterNode({
    ...configFor('n1', dirRevoked),
    httpTls: httpTlsFor('n1', true, true),
  });
  try {
    const address = await node.start();
    await assert.rejects(() =>
      httpsCall(address.httpPort, 'GET', '/capabilities', undefined, { expect: 'n1' }),
    );
    await assert.rejects(() =>
      httpsCall(address.httpPort, 'GET', '/capabilities', undefined, {
        expect: 'n1',
        client: { cert: rogue.nodes['n1']!.certPem, key: rogue.nodes['n1']!.keyPem },
      }),
    );
    const ok = await httpsCall(address.httpPort, 'GET', '/capabilities', undefined, {
      expect: 'n1',
      client: material('n2'),
    });
    assert.equal(ok.status, 200);
    const capabilities = resultOf(ok)['capabilities'] as string[];
    assert.equal(capabilities.includes('https'), true);
    assert.equal(capabilities.includes('http-mtls'), true);
    const replicas = await httpsCall(
      address.httpPort,
      'GET',
      '/control/cluster/replicas',
      undefined,
      { expect: 'n1', client: material('n2') },
    );
    const rows = resultOf(replicas)['replicas'] as Array<Record<string, unknown>>;
    assert.equal(rows[0]?.['httpClientAuth'], 'mtls');

    const revokedAddress = await revokedNode.start();
    const revokedCaps = await httpsCall(
      revokedAddress.httpPort,
      'GET',
      '/capabilities',
      undefined,
      { expect: 'n1', client: material('n2') },
    );
    const revokedCapabilities = resultOf(revokedCaps)['capabilities'] as string[];
    assert.equal(revokedCapabilities.includes('http-mtls-crl'), true);
    await assert.rejects(() =>
      httpsCall(revokedAddress.httpPort, 'GET', '/capabilities', undefined, {
        expect: 'n1',
        client: material('n1'),
      }),
    );
  } finally {
    await node.close();
    await revokedNode.close();
    rogue.cleanup();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dirRevoked, { recursive: true, force: true });
  }
});

test('cluster HTTP gateway rotates TLS material at runtime and keeps serving on invalid replacements', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-http-reload-'));
  const plainDir = mkdtempSync(join(tmpdir(), 'novadb-cluster-http-plain-'));
  const node = new ClusterNode({
    ...configFor('n1', dir),
    httpTls: httpTlsFor('n1'),
  });
  const plain = new ClusterNode(configFor('n1', plainDir));
  try {
    const address = await node.start();
    const rotated = material('n1', 'live');
    node.reloadHttpTls({ cert: rotated.cert, key: rotated.key });
    const reply = await httpsCall(address.httpPort, 'GET', '/capabilities', undefined, {
      expect: 'n1',
    });
    assert.equal(reply.status, 200);
    assert.equal(resultOf(reply)['capabilities'] instanceof Array, true);
    const replicas = await httpsCall(
      address.httpPort,
      'GET',
      '/control/cluster/replicas',
      undefined,
      { expect: 'n1' },
    );
    const rows = resultOf(replicas)['replicas'] as Array<Record<string, unknown>>;
    assert.equal(rows[0]?.['httpTlsReloads'], 1);
    assert.throws(
      () => node.reloadHttpTls({ cert: material('n1').cert, key: material('n2').key }),
      (error: unknown) =>
        error instanceof ClusterConfigError &&
        error.message === 'httpTls.cert does not match httpTls.key',
    );
    assert.throws(
      () => node.reloadHttpTls(undefined as unknown as ClusterHttpTlsConfig),
      (error: unknown) =>
        error instanceof ClusterConfigError && error.message === 'httpTls must be an object',
    );
    const kept = await httpsCall(address.httpPort, 'GET', '/capabilities', undefined, {
      expect: 'n1',
    });
    assert.equal(kept.status, 200);

    const plainAddress = await plain.start();
    assert.throws(
      () => plain.reloadHttpTls({ cert: material('n1').cert, key: material('n1').key }),
      (error: unknown) =>
        error instanceof ClusterConfigError &&
        error.message === 'cluster node was not configured with http tls',
    );
    const plainCaps = await fetch(`http://127.0.0.1:${plainAddress.httpPort}/capabilities`);
    const plainBody = (await plainCaps.json()) as Record<string, unknown>;
    const plainCapabilities = (plainBody['results'] as Record<string, unknown>)[
      'capabilities'
    ] as string[];
    assert.equal(plainCapabilities.includes('https'), false);
    const plainReplicas = await fetch(
      `http://127.0.0.1:${plainAddress.httpPort}/control/cluster/replicas`,
    );
    const plainRows = (
      ((await plainReplicas.json()) as Record<string, unknown>)['results'] as Record<
        string,
        unknown
      >
    )['replicas'] as Array<Record<string, unknown>>;
    assert.equal(plainRows[0]?.['httpTransport'], 'http');
    await plain.close();
    await node.close();
    assert.throws(
      () => node.reloadHttpTls({ cert: material('n1').cert, key: material('n1').key }),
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

test('cluster HTTP gateway reloads mTLS material before start and refreshes capability bits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-http-preload-'));
  const node = new ClusterNode({
    ...configFor('n1', dir),
    httpTls: httpTlsFor('n1'),
  });
  try {
    node.reloadHttpTls(httpTlsFor('n1', true, true));
    const address = await node.start();
    const reply = await httpsCall(address.httpPort, 'GET', '/capabilities', undefined, {
      expect: 'n1',
      client: material('n2'),
    });
    assert.equal(reply.status, 200);
    const capabilities = resultOf(reply)['capabilities'] as string[];
    assert.equal(capabilities.includes('https'), true);
    assert.equal(capabilities.includes('http-mtls'), true);
    assert.equal(capabilities.includes('http-mtls-crl'), true);
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two-node cluster forwards writes across mutual TLS HTTP gateways', { timeout: 45_000 }, async () => {
  const ids = ['n1', 'n2'];
  // `freePort()` releases its probe socket before the nodes bind, so another
  // parallel test process can win the same ephemeral port. Retry the whole
  // two-node startup on a fresh pair of ports instead of failing the suite.
  const maxAttempts = 5;
  let nodes: ClusterNode[] = [];
  let dirs: string[] = [];
  let addresses: Array<{ host: string; raftPort: number; httpPort: number }> = [];
  let started = false;
  for (let attempt = 1; attempt <= maxAttempts && !started; attempt += 1) {
    const ports = await Promise.all(ids.map(() => freePort()));
    dirs = ids.map(() => mkdtempSync(join(tmpdir(), 'novadb-cluster-http-fwd-')));
    nodes = ids.map((nodeId, index) => {
      const peerId = ids[1 - index] as string;
      const peerPort = ports[1 - index] as number;
      return new ClusterNode({
        ...configFor(nodeId, dirs[index] as string),
        raftPort: ports[index] as number,
        peers: [{ nodeId: peerId, host: '127.0.0.1', port: peerPort }],
        raft: {
          electionTimeoutMs: 120,
          heartbeatIntervalMs: 25,
          rpcTimeoutMs: 250,
          leaseDurationMs: 90,
          tickIntervalMs: 10,
          snapshotThresholdEntries: 1000,
        },
        operationTimeoutMs: 500,
        tls: clusterTlsFor(nodeId),
        httpTls: httpTlsFor(nodeId, true),
      });
    });
    addresses = [];
    const running: ClusterNode[] = [];
    try {
      for (const node of nodes) {
        addresses.push(await node.start());
        running.push(node);
      }
      started = true;
    } catch (error) {
      for (const node of running) await node.close();
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
      const message = error instanceof Error ? error.message : String(error);
      if (!/EADDRINUSE/.test(message) || attempt === maxAttempts) throw error;
    }
  }
  assert.equal(started, true, 'two-node HTTPS cluster could not bind free ports');
  try {
    const client = material('n1');
    const leaderId = await waitFor(async () => {
      const views: string[] = [];
      for (let index = 0; index < addresses.length; index += 1) {
        const reply = await httpsCall(
          (addresses[index] as (typeof addresses)[number]).httpPort,
          'GET',
          '/control/cluster/groups/1/leader',
          undefined,
          { expect: ids[index] as string, client },
        );
        if (reply.status !== 200 || reply.body === null) return null;
        const leader = resultOf(reply)['leader'] as { leaderId: string | null };
        if (leader.leaderId === null) return null;
        views.push(leader.leaderId);
      }
      return views.every((view) => view === views[0]) ? (views[0] as string) : null;
    }, 'HTTPS cluster leader');
    const leaderIndex = ids.indexOf(leaderId);
    const followerAddress = addresses[1 - leaderIndex] as (typeof addresses)[number];
    const leaderAddress = addresses[leaderIndex] as (typeof addresses)[number];
    const followerId = ids[1 - leaderIndex] as string;
    const posted = await httpsCall(
      followerAddress.httpPort,
      'POST',
      '/kv/1',
      { op: 'SET', key: 'https-key', value: 'https-value' },
      { expect: followerId, client },
    );
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    const read = await waitFor(async () => {
      const reply = await httpsCall(
        leaderAddress.httpPort,
        'GET',
        '/kv/1/https-key?consistency=readindex',
        undefined,
        { expect: leaderId, client },
      );
      if (reply.status !== 200 || reply.body === null) return null;
      const results = resultOf(reply);
      return results['value'] === 'https-value' ? results : null;
    }, 'HTTPS replicated read');
    assert.equal(read['value'], 'https-value');
  } finally {
    for (const node of nodes) await node.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

interface SpawnedCli {
  readonly child: ChildProcess;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly exit: () => Promise<number | null>;
}

function spawnCli(bin: string, args: readonly string[]): SpawnedCli {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd: new URL('../../..', import.meta.url).pathname,
    env: process.env,
  });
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
    exit: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(child.exitCode);
          return;
        }
        child.once('exit', (code) => resolve(code));
      }),
  };
}

test('cluster CLI serves HTTPS, reloads HTTP TLS on SIGHUP and validates flags', { timeout: 45_000 }, async () => {
  const cliFixtures = createClusterMtlsFixtures(['n1', 'n2']);
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-http-cli-'));
  const nodeMaterial = cliFixtures.nodes['n1']!;
  const raftPort = await freePort();
  const proc = spawnCli('packages/cluster/bin/novadb-cluster.ts', [
    '--node-id', 'n1',
    '--data-dir', dir,
    '--raft-port', String(raftPort),
    '--http-port', '0',
    '--http-tls-cert', nodeMaterial.certPath,
    '--http-tls-key', nodeMaterial.keyPath,
    '--http-tls-ca', cliFixtures.caPath,
  ]);
  try {
    const base = await waitFor(() => {
      const match = /novadb-cluster listening on (https:\/\/[^:\s]+:\d+)/.exec(proc.stdout());
      if (match === null) {
        if (proc.child.exitCode !== null) throw new Error(`cluster CLI exited: ${proc.stderr()}`);
        return null;
      }
      return match[1] as string;
    }, 'HTTPS cluster CLI startup');
    const port = Number(new URL(base).port);
    const caps = await httpsCall(port, 'GET', '/capabilities', undefined, {
      expect: 'n1',
      ca: cliFixtures.caPem,
      client: { cert: cliFixtures.nodes['n2']!.certPem, key: cliFixtures.nodes['n2']!.keyPem },
    });
    assert.equal(caps.status, 200);
    assert.equal((resultOf(caps)['capabilities'] as string[]).includes('https'), true);

    const rotated = cliFixtures.rotate('n1', 'cli');
    writeFileSync(nodeMaterial.certPath, rotated.certPem);
    writeFileSync(nodeMaterial.keyPath, rotated.keyPem);
    proc.child.kill('SIGHUP');
    await waitFor(
      () => (proc.stdout().includes('reloaded HTTP TLS credentials') ? true : null),
      'HTTP TLS reload line',
    );
    const replicas = await httpsCall(
      port,
      'GET',
      '/control/cluster/replicas',
      undefined,
      {
        expect: 'n1',
        ca: cliFixtures.caPem,
        client: { cert: cliFixtures.nodes['n2']!.certPem, key: cliFixtures.nodes['n2']!.keyPem },
      },
    );
    const rows = resultOf(replicas)['replicas'] as Array<Record<string, unknown>>;
    assert.equal(rows[0]?.['httpTlsReloads'], 1);

    writeFileSync(nodeMaterial.keyPath, cliFixtures.nodes['n2']!.keyPem);
    proc.child.kill('SIGHUP');
    await waitFor(
      () => (proc.stderr().includes('HTTP TLS reload failed') ? true : null),
      'HTTP TLS reload failure',
    );
    assert.match(proc.stderr(), /HTTP TLS reload failed: httpTls\.cert does not match httpTls\.key/);
  } finally {
    proc.child.kill('SIGTERM');
    await proc.exit();
    rmSync(dir, { recursive: true, force: true });
  }

  const flagDir = mkdtempSync(join(tmpdir(), 'novadb-cluster-http-cli-flags-'));
  try {
    const certPath = writeClusterFixtureFile(flagDir, 'cert.pem', nodeMaterial.certPem);
    const keyPath = writeClusterFixtureFile(flagDir, 'key.pem', nodeMaterial.keyPem);
    const missingKey = spawnCli('packages/cluster/bin/novadb-cluster.ts', [
      '--node-id', 'n1',
      '--data-dir', flagDir,
      '--http-tls-cert', certPath,
    ]);
    assert.equal(await missingKey.exit(), 2);
    assert.match(missingKey.stderr(), /--http-tls-cert and --http-tls-key must be given together/);
    const crlWithoutCa = spawnCli('packages/cluster/bin/novadb-cluster.ts', [
      '--node-id', 'n1',
      '--data-dir', flagDir,
      '--http-tls-cert', certPath,
      '--http-tls-key', keyPath,
      '--http-tls-crl', writeClusterFixtureFile(flagDir, 'crl.pem', cliFixtures.crl([])),
    ]);
    assert.equal(await crlWithoutCa.exit(), 2);
    assert.match(crlWithoutCa.stderr(), /--http-tls-crl requires --http-tls-ca/);
  } finally {
    cliFixtures.cleanup();
    rmSync(flagDir, { recursive: true, force: true });
  }
});

test('federation CLI accepts HTTP TLS flags for its gateway', { timeout: 45_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-federation-http-cli-'));
  const nodeMaterial = fixtures.nodes['n1']!;
  const raftPort = await freePort();
  const proc = spawnCli('packages/federation/bin/novadb-federation.ts', [
    '--node-id', 'n1',
    '--data-dir', dir,
    '--raft-port', String(raftPort),
    '--http-port', '0',
    '--http-tls-cert', nodeMaterial.certPath,
    '--http-tls-key', nodeMaterial.keyPath,
  ]);
  try {
    const base = await waitFor(() => {
      const match = /novadb-federation listening on (https:\/\/[^:\s]+:\d+)/.exec(proc.stdout());
      if (match === null) {
        if (proc.child.exitCode !== null) throw new Error(`federation CLI exited: ${proc.stderr()}`);
        return null;
      }
      return match[1] as string;
    }, 'federation CLI HTTPS startup');
    const port = Number(new URL(base).port);
    const caps = await httpsCall(port, 'GET', '/capabilities', undefined, { expect: 'n1' });
    assert.equal(caps.status, 200);
    assert.equal((resultOf(caps)['capabilities'] as string[]).includes('https'), true);
  } finally {
    proc.child.kill('SIGTERM');
    await proc.exit();
    rmSync(dir, { recursive: true, force: true });
  }
});
