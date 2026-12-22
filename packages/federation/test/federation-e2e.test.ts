import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NODE_TOKEN = 'e2e-fed-node-secret';
const FED_TOKEN = 'e2e-fed-bridge-secret';
const REPO_ROOT = new URL('../../..', import.meta.url).pathname;
const GROUPS = 2;

interface ClusterProcess {
  readonly nodeId: string;
  readonly raftPort: number;
  readonly dataDir: string;
  child: ChildProcess;
  base: string | null;
  stdout: () => string;
  stderr: () => string;
}

interface JsonReply {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

function freePort(): Promise<number> {
  return nextPort();
}

let portCursor = 61100;
async function nextPort(): Promise<number> {
  for (;;) {
    const port = portCursor;
    portCursor += 1;
    if (port > 65000) throw new Error('no stable test port above the ephemeral range');
    const ok = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (ok) return port;
  }
}

function waitForExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    if (child.signalCode !== null) {
      resolve(null);
      return;
    }
    child.once('exit', (code) => resolve(code));
  });
}

function spawnCluster(
  nodeId: string,
  raftPort: number,
  dataDir: string,
  extraArgs: readonly string[],
  federationEnabled: boolean,
  httpPort = 0,
): ClusterProcess {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NOVADB_CLUSTER_AUTH_TOKEN: NODE_TOKEN,
  };
  if (federationEnabled) env['NOVADB_FEDERATION_AUTH_TOKEN'] = FED_TOKEN;
  else delete env['NOVADB_FEDERATION_AUTH_TOKEN'];
  const child = spawn(
    process.execPath,
    [
      'packages/federation/bin/novadb-federation.ts',
      '--node-id',
      nodeId,
      '--data-dir',
      dataDir,
      '--raft-port',
      String(raftPort),
      '--http-port',
      String(httpPort),
      '--groups',
      String(GROUPS),
      '--election-timeout-ms',
      '400',
      '--heartbeat-ms',
      '60',
      '--lease-duration-ms',
      '300',
      '--tick-interval-ms',
      '10',
      '--rpc-timeout-ms',
      '500',
      ...extraArgs,
    ],
    { cwd: REPO_ROOT, env },
  );
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  return {
    nodeId,
    raftPort,
    dataDir,
    child,
    base: null,
    stdout: () => out,
    stderr: () => err,
  };
}

function federationArgs(config: {
  readonly clusterId: string;
  readonly acceptLocalWrites: boolean;
  readonly topology?: 'active-active' | 'primary-standby';
  readonly peerId?: string;
  readonly peerUrl?: string;
  readonly allow?: string;
}): string[] {
  const topology = config.topology ?? 'primary-standby';
  const args = [
    '--federation-cluster-id',
    config.clusterId,
    '--federation-topology',
    topology,
    '--federation-accept-local-writes',
    config.acceptLocalWrites ? 'true' : 'false',
    '--federation-buckets',
    '4',
    '--federation-dispatch-ms',
    '30',
    '--federation-anti-entropy-ms',
    '50',
    '--federation-max-attempts',
    '2',
    '--federation-quota-per-minute',
    '1000000',
  ];
  if (config.acceptLocalWrites || (config.peerId !== undefined && config.peerUrl !== undefined)) {
    args.push('--federation-peer', `${config.peerId ?? 'mirror'}@${config.peerUrl as string}`);
  }
  if (config.acceptLocalWrites) {
    args.push('--federation-batch-size', '2');
  } else {
    args.push('--federation-allow', config.allow ?? config.peerId ?? 'home');
  }
  return args;
}

async function waitForBase(proc: ClusterProcess, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = /novadb-federation listening on (http:\/\/[^:\s]+:\d+) raft port (\d+)/.exec(
      proc.stdout(),
    );
    if (match !== null) {
      proc.base = match[1] as string;
      return;
    }
    if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
      throw new Error(`cluster process ${proc.nodeId} exited early: ${proc.stderr()}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${proc.nodeId} to listen: ${proc.stderr()}`);
}

async function waitFor<T>(
  probe: () => Promise<T | null>,
  label: string,
  timeoutMs = 45_000,
): Promise<T> {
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

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<JsonReply> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${NODE_TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>),
  };
}

function fedCall(base: string, method: string, path: string, body?: unknown): Promise<JsonReply> {
  return call(base, method, path, body, {
    authorization: `Bearer ${FED_TOKEN}`,
    'x-novadb-federation': '1',
  });
}

function resultRecord(reply: JsonReply): Record<string, unknown> {
  assert.ok(reply.body !== null);
  const results = reply.body['results'] as Record<string, unknown> | undefined;
  assert.ok(results !== undefined);
  return results;
}

async function waitForLeaders(proc: ClusterProcess): Promise<void> {
  await waitFor(async () => {
    const reply = await call(proc.base as string, 'GET', '/control/cluster/groups');
    if (reply.status !== 200 || reply.body === null) return null;
    const groups = resultRecord(reply)['groups'] as Array<Record<string, unknown>>;
    if (groups.length !== GROUPS) return null;
    return groups.every((group) => group['leaderId'] === proc.nodeId) ? true : null;
  }, `${proc.nodeId} to lead every group`);
}

async function kvDump(proc: ClusterProcess, groupId: string): Promise<Record<string, unknown>> {
  const reply = await call(proc.base as string, 'GET', `/kv/${groupId}`);
  assert.equal(reply.status, 200);
  return resultRecord(reply)['dump'] as Record<string, unknown>;
}

async function stopProcess(proc: ClusterProcess): Promise<void> {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) return;
  const exited = waitForExit(proc.child);
  proc.child.kill('SIGTERM');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), 5000);
  });
  const outcome = await Promise.race([exited, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  if (outcome === 'timeout') {
    proc.child.kill('SIGKILL');
    await waitForExit(proc.child);
  }
}

test(
  'home and mirror processes federate, stay read-only and heal out-of-band drift',
  { timeout: 90_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'novadb-fed-e2e-'));
    const mirrorDir = join(root, 'mirror');
    const homeDir = join(root, 'home');
    const running: ClusterProcess[] = [];
    try {
      const mirrorPort = await freePort();
      const mirrorHttpPort = await freePort();
      const homePort = await freePort();
      const homeHttpPort = await freePort();
      const homeUrl = `http://127.0.0.1:${homeHttpPort}`;
      const mirror = spawnCluster(
        'mirror-node',
        mirrorPort,
        mirrorDir,
        federationArgs({
          clusterId: 'mirror',
          acceptLocalWrites: false,
          allow: 'home',
          peerId: 'home',
          peerUrl: homeUrl,
        }),
        true,
        mirrorHttpPort,
      );
      running.push(mirror);
      await waitForBase(mirror);

      const home = spawnCluster(
        'home-node',
        homePort,
        homeDir,
        federationArgs({
          clusterId: 'home',
          acceptLocalWrites: true,
          peerId: 'mirror',
          peerUrl: mirror.base as string,
        }),
        true,
        homeHttpPort,
      );
      running.push(home);
      await waitForBase(home);
      await waitForLeaders(mirror);
      await waitForLeaders(home);

      assert.equal(
        (
          await call(home.base as string, 'POST', '/kv/1', {
            op: 'SET',
            key: 'alpha',
            value: 'one',
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await call(home.base as string, 'POST', '/kv/2', {
            op: 'SET',
            key: 'beta',
            value: 'two',
          })
        ).status,
        200,
      );

      await waitFor(async () => {
        const dump = await kvDump(mirror, '1');
        const kv = dump['kv'] as Record<string, string>;
        return kv['alpha'] === 'one' ? true : null;
      }, 'mirror to receive group 1 write');
      await waitFor(async () => {
        const dump = await kvDump(mirror, '2');
        const kv = dump['kv'] as Record<string, string>;
        return kv['beta'] === 'two' ? true : null;
      }, 'mirror to receive group 2 write');

      const rejected = await call(mirror.base as string, 'POST', '/kv/1', {
        op: 'SET',
        key: 'alpha',
        value: 'local-write',
      });
      assert.equal(rejected.status, 409);
      assert.equal(rejected.body?.['code'], 'E_FEDERATION_READ_ONLY');

      const homeStatus = await fedCall(home.base as string, 'GET', '/federation/status');
      assert.equal(homeStatus.status, 200);
      assert.equal(resultRecord(homeStatus)['topology'], 'primary-standby');
      assert.equal(resultRecord(homeStatus)['acceptLocalWrites'], true);
      assert.deepEqual(resultRecord(homeStatus)['allow'], ['mirror']);
      const mirrorStatus = await fedCall(mirror.base as string, 'GET', '/federation/status');
      assert.equal(mirrorStatus.status, 200);
      assert.equal(resultRecord(mirrorStatus)['topology'], 'primary-standby');
      assert.equal(resultRecord(mirrorStatus)['acceptLocalWrites'], false);
      assert.deepEqual(resultRecord(mirrorStatus)['allow'], ['home']);
      assert.deepEqual(resultRecord(mirrorStatus)['peers'], []);

      const subscription = await waitFor(async () => {
        const reply = await fedCall(mirror.base as string, 'GET', '/federation/status');
        if (reply.status !== 200) return null;
        const subscriptions = resultRecord(reply)['subscriptions'] as Array<Record<string, unknown>>;
        const entry = subscriptions[0];
        if (entry === undefined || entry['clusterId'] !== 'home' || entry['url'] !== homeUrl) return null;
        if (entry['lastError'] !== null) return null;
        const remoteApplied = Number(entry['remoteApplied']);
        const localApplied = Number(entry['localApplied']);
        if (!Number.isFinite(remoteApplied) || !Number.isFinite(localApplied)) return null;
        if (remoteApplied < 2 || localApplied !== remoteApplied || entry['lag'] !== 0) return null;
        if (Number(entry['rounds']) < 1) return null;
        return entry;
      }, 'read-only mirror watermark subscription to catch up with zero lag');
      assert.equal(subscription['lag'], 0);
      assert.equal(subscription['lastError'], null);
      const synced = await fedCall(home.base as string, 'POST', '/federation/sync', {});
      assert.equal(synced.status, 200);
      assert.deepEqual(resultRecord(synced)['subscriptions'], []);

      await waitFor(async () => {
        const reply = await fedCall(home.base as string, 'GET', '/federation/status');
        if (reply.status !== 200) return null;
        const peers = resultRecord(reply)['peers'] as Array<Record<string, unknown>>;
        const peer = peers[0];
        if (peer === undefined) return null;
        if (peer['pending'] !== 0 || peer['deadLetters'] !== 0 || peer['lastError'] !== null) {
          return null;
        }
        if (Number(peer['delivered']) < 4 || Number(peer['rounds']) < 2) return null;
        return peer;
      }, 'home outbox to drain and anti-entropy to run');

      for (const proc of [home, mirror]) {
        const capabilities = await call(proc.base as string, 'GET', '/capabilities');
        assert.equal(capabilities.status, 200);
        const list = resultRecord(capabilities)['capabilities'] as string[];
        assert.ok(list.includes('federation'));
      }

      await stopProcess(mirror);
      const driftPort = await freePort();
      const driftNode = spawnCluster('mirror-node', driftPort, mirrorDir, [], false);
      running.push(driftNode);
      await waitForBase(driftNode);
      await waitForLeaders(driftNode);
      assert.equal(
        (
          await call(driftNode.base as string, 'POST', '/kv/1', {
            op: 'SET',
            key: 'stray',
            value: 'junk',
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await call(driftNode.base as string, 'POST', '/kv/1', {
            op: 'SET',
            key: 'alpha',
            value: 'drifted',
          })
        ).status,
        200,
      );
      const drifted = (await kvDump(driftNode, '1'))['kv'] as Record<string, string>;
      assert.equal(drifted['alpha'], 'drifted');
      assert.equal(drifted['stray'], 'junk');
      await stopProcess(driftNode);

      const revivedPort = await freePort();
      const revived = spawnCluster(
        'mirror-node',
        revivedPort,
        mirrorDir,
        federationArgs({ clusterId: 'mirror', acceptLocalWrites: false }),
        true,
        mirrorHttpPort,
      );
      running.push(revived);
      await waitForBase(revived);
      await waitForLeaders(revived);

      await waitFor(async () => {
        const one = (await kvDump(revived, '1'))['kv'] as Record<string, string>;
        if (one['alpha'] !== 'one' || one['stray'] !== undefined) return null;
        const two = (await kvDump(revived, '2'))['kv'] as Record<string, string>;
        return two['beta'] === 'two' ? true : null;
      }, 'anti-entropy to repair drifted mirror state');

      await waitFor(async () => {
        const reply = await fedCall(home.base as string, 'GET', '/federation/status');
        if (reply.status !== 200) return null;
        const peers = resultRecord(reply)['peers'] as Array<Record<string, unknown>>;
        const peer = peers[0];
        if (peer === undefined) return null;
        if (Number(peer['repaired']) < 2 || peer['lastError'] !== null) return null;
        return peer;
      }, 'home to report repaired envelopes');

      const homePeer = await fedCall(home.base as string, 'GET', '/federation/status');
      const peers = resultRecord(homePeer)['peers'] as Array<Record<string, unknown>>;
      const finalPeer = peers[0] as Record<string, unknown>;
      assert.equal(finalPeer['delivered'], 4);
      assert.equal(finalPeer['deadLetters'], 0);
      assert.equal(finalPeer['lastError'], null);

      await waitFor(async () => {
        const reply = await fedCall(revived.base as string, 'GET', '/federation/status');
        if (reply.status !== 200) return null;
        const inbox = resultRecord(reply)['inbox'] as Record<string, number>;
        if (inbox['applied'] !== 6 || inbox['stale'] !== 0) return null;
        return inbox;
      }, 'mirror inbox to record repairs exactly once');
    } finally {
      await Promise.all(running.map((proc) => stopProcess(proc)));
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'two active-active processes exchange bidirectional writes, converge by HLC LWW and stop relaying ingested entries',
  { timeout: 90_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'novadb-fed-e2e-active-'));
    const siteADir = join(root, 'site-a');
    const siteBDir = join(root, 'site-b');
    const running: ClusterProcess[] = [];
    try {
      const aRaftPort = await freePort();
      const aHttpPort = await freePort();
      const bRaftPort = await freePort();
      const bHttpPort = await freePort();
      const baseA = `http://127.0.0.1:${aHttpPort}`;
      const baseB = `http://127.0.0.1:${bHttpPort}`;
      const activeArgs = (own: string, peer: string, peerBase: string): string[] => [
        '--federation-cluster-id',
        own,
        '--federation-topology',
        'active-active',
        '--federation-accept-local-writes',
        'true',
        '--federation-peer',
        `${peer}@${peerBase}`,
        '--federation-allow',
        peer,
        '--federation-buckets',
        '4',
        '--federation-dispatch-ms',
        '30',
        '--federation-anti-entropy-ms',
        '50',
        '--federation-max-attempts',
        '2',
        '--federation-batch-size',
        '4',
        '--federation-quota-per-minute',
        '1000000',
      ];
      const nodeA = spawnCluster(
        'site-a-node',
        aRaftPort,
        siteADir,
        activeArgs('site-a', 'site-b', baseB),
        true,
        aHttpPort,
      );
      running.push(nodeA);
      await waitForBase(nodeA);
      const nodeB = spawnCluster(
        'site-b-node',
        bRaftPort,
        siteBDir,
        activeArgs('site-b', 'site-a', baseA),
        true,
        bHttpPort,
      );
      running.push(nodeB);
      await waitForBase(nodeB);
      await waitForLeaders(nodeA);
      await waitForLeaders(nodeB);

      const write = (base: string, groupId: string, key: string, value: string): Promise<JsonReply> =>
        call(base, 'POST', `/kv/${groupId}`, { op: 'SET', key, value });

      assert.equal((await write(baseA, '1', 'shared', 'from-a')).status, 200);
      assert.equal((await write(baseB, '1', 'shared', 'from-b')).status, 200);
      assert.equal((await write(baseA, '2', 'only-a', 'a')).status, 200);
      assert.equal((await write(baseB, '2', 'only-b', 'b')).status, 200);

      await waitFor(async () => {
        const aOne = (await kvDump(nodeA, '1'))['kv'] as Record<string, string>;
        const bOne = (await kvDump(nodeB, '1'))['kv'] as Record<string, string>;
        const aTwo = (await kvDump(nodeA, '2'))['kv'] as Record<string, string>;
        const bTwo = (await kvDump(nodeB, '2'))['kv'] as Record<string, string>;
        if (aOne['shared'] === undefined || aOne['shared'] !== bOne['shared']) return null;
        if (aOne['shared'] !== 'from-a' && aOne['shared'] !== 'from-b') return null;
        if (aTwo['only-a'] !== 'a' || bTwo['only-a'] !== 'a') return null;
        if (aTwo['only-b'] !== 'b' || bTwo['only-b'] !== 'b') return null;
        return aOne['shared'];
      }, 'active-active sites to converge by HLC LWW');

      for (const proc of [nodeA, nodeB]) {
        const status = await fedCall(proc.base as string, 'GET', '/federation/status');
        assert.equal(status.status, 200);
        assert.equal(resultRecord(status)['topology'], 'active-active');
        assert.equal(resultRecord(status)['acceptLocalWrites'], true);
      }

      const inboxCounts = async (proc: ClusterProcess): Promise<string> => {
        const status = await fedCall(proc.base as string, 'GET', '/federation/status');
        return JSON.stringify(resultRecord(status)['inbox']);
      };
      const peerOf = async (proc: ClusterProcess): Promise<Record<string, unknown>> => {
        const status = await fedCall(proc.base as string, 'GET', '/federation/status');
        return (resultRecord(status)['peers'] as Array<Record<string, unknown>>)[0] as Record<
          string,
          unknown
        >;
      };
      const settledA = await inboxCounts(nodeA);
      const settledB = await inboxCounts(nodeB);
      const deliveredA = Number((await peerOf(nodeA))['delivered']);
      const deliveredB = Number((await peerOf(nodeB))['delivered']);
      await new Promise<void>((resolve) => setTimeout(resolve, 400));
      assert.equal(await inboxCounts(nodeA), settledA);
      assert.equal(await inboxCounts(nodeB), settledB);
      const peerA = await peerOf(nodeA);
      const peerB = await peerOf(nodeB);
      assert.equal(peerA['delivered'], deliveredA);
      assert.equal(peerB['delivered'], deliveredB);
      assert.equal(peerA['deadLetters'], 0);
      assert.equal(peerA['lastError'], null);
      assert.equal(peerB['deadLetters'], 0);
      assert.equal(peerB['lastError'], null);
    } finally {
      await Promise.all(running.map((proc) => stopProcess(proc)));
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'dual-DC active-active processes survive peer loss, dead-letter bounded retries and recover through retry',
  { timeout: 120_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'novadb-fed-e2e-partition-'));
    const siteADir = join(root, 'site-a');
    const siteBDir = join(root, 'site-b');
    const running: ClusterProcess[] = [];
    try {
      const aRaftPort = await freePort();
      const aHttpPort = await freePort();
      const bRaftPort = await freePort();
      const bHttpPort = await freePort();
      const baseA = `http://127.0.0.1:${aHttpPort}`;
      const baseB = `http://127.0.0.1:${bHttpPort}`;
      const activeArgs = (own: string, peer: string, peerBase: string): string[] => [
        '--federation-cluster-id',
        own,
        '--federation-topology',
        'active-active',
        '--federation-accept-local-writes',
        'true',
        '--federation-peer',
        `${peer}@${peerBase}`,
        '--federation-allow',
        peer,
        '--federation-buckets',
        '4',
        '--federation-dispatch-ms',
        '30',
        '--federation-anti-entropy-ms',
        '50',
        '--federation-max-attempts',
        '2',
        '--federation-batch-size',
        '4',
        '--federation-quota-per-minute',
        '1000000',
      ];
      const nodeA = spawnCluster(
        'site-a-node',
        aRaftPort,
        siteADir,
        activeArgs('site-a', 'site-b', baseB),
        true,
        aHttpPort,
      );
      running.push(nodeA);
      await waitForBase(nodeA);
      const nodeB = spawnCluster(
        'site-b-node',
        bRaftPort,
        siteBDir,
        activeArgs('site-b', 'site-a', baseA),
        true,
        bHttpPort,
      );
      running.push(nodeB);
      await waitForBase(nodeB);
      await waitForLeaders(nodeA);
      await waitForLeaders(nodeB);

      const groupsOf = async (proc: ClusterProcess): Promise<Array<Record<string, unknown>>> => {
        const reply = await call(proc.base as string, 'GET', '/control/cluster/groups');
        assert.equal(reply.status, 200);
        return resultRecord(reply)['groups'] as Array<Record<string, unknown>>;
      };
      const groupsA = await groupsOf(nodeA);
      const groupsB = await groupsOf(nodeB);
      assert.equal(groupsA.length, GROUPS);
      assert.equal(groupsB.length, GROUPS);
      assert.ok(groupsA.every((group) => group['leaderId'] === 'site-a-node'));
      assert.ok(groupsB.every((group) => group['leaderId'] === 'site-b-node'));

      assert.equal(
        (await call(baseB, 'POST', '/kv/1', { op: 'SET', key: 'shared', value: 'b-before' })).status,
        200,
      );
      await waitFor(async () => {
        const dump = await kvDump(nodeA, '1');
        return (dump['kv'] as Record<string, string>)['shared'] === 'b-before' ? true : null;
      }, 'site-a to receive the pre-outage write');

      await stopProcess(nodeB);
      assert.equal(
        (await call(baseA, 'POST', '/kv/1', { op: 'SET', key: 'offline', value: 'a-one' })).status,
        200,
      );
      assert.equal(
        (await call(baseA, 'POST', '/kv/2', { op: 'SET', key: 'offline', value: 'a-two' })).status,
        200,
      );
      const localRead = await call(baseA, 'GET', '/kv/1');
      assert.equal(localRead.status, 200);
      const localDump = resultRecord(localRead)['dump'] as Record<string, unknown>;
      assert.equal((localDump['kv'] as Record<string, string>)['offline'], 'a-one');

      const deadLettered = await waitFor(async () => {
        const reply = await fedCall(baseA, 'GET', '/federation/status');
        if (reply.status !== 200) return null;
        const peer = (resultRecord(reply)['peers'] as Array<Record<string, unknown>>)[0];
        if (peer === undefined) return null;
        if (Number(peer['deadLetters']) < 1) return null;
        if (typeof peer['lastError'] !== 'string' || !peer['lastError'].startsWith('E_FEDERATION_UNAVAILABLE')) {
          return null;
        }
        return peer;
      }, 'site-a outbox to dead-letter unreachable writes after the retry budget');

      const revivedB = spawnCluster(
        'site-b-node',
        bRaftPort,
        siteBDir,
        activeArgs('site-b', 'site-a', baseA),
        true,
        bHttpPort,
      );
      running.push(revivedB);
      await waitForBase(revivedB);
      await waitForLeaders(revivedB);

      const retried = await fedCall(baseA, 'POST', '/federation/retry', { peer: 'site-b' });
      assert.equal(retried.status, 200);
      assert.ok(Number(resultRecord(retried)['requeued']) >= 1);

      await waitFor(async () => {
        const reply = await fedCall(baseA, 'GET', '/federation/status');
        if (reply.status !== 200) return null;
        const peer = (resultRecord(reply)['peers'] as Array<Record<string, unknown>>)[0];
        if (peer === undefined) return null;
        if (peer['deadLetters'] !== 0 || peer['pending'] !== 0 || peer['lastError'] !== null) return null;
        return peer;
      }, 'site-a dead letters to drain after retry');

      await waitFor(async () => {
        const one = (await kvDump(revivedB, '1'))['kv'] as Record<string, string>;
        const two = (await kvDump(revivedB, '2'))['kv'] as Record<string, string>;
        return one['offline'] === 'a-one' && two['offline'] === 'a-two' ? true : null;
      }, 'revived site-b to apply requeued writes');

      assert.equal(
        (await call(baseB, 'POST', '/kv/2', { op: 'SET', key: 'back', value: 'b-two' })).status,
        200,
      );
      await waitFor(async () => {
        const dump = await kvDump(nodeA, '2');
        return (dump['kv'] as Record<string, string>)['back'] === 'b-two' ? true : null;
      }, 'site-a to apply the post-recovery write from site-b');

      const cdcResult = await waitFor(async () => {
        const reply = await fedCall(baseA, 'GET', '/federation/cdc');
        if (reply.status !== 200) return null;
        const result = resultRecord(reply);
        const watermarks = result['watermarks'] as Array<Record<string, unknown>>;
        const match = watermarks.find(
          (record) => record['dc'] === 'site-b' && record['uri'] === 'novadb://2/back',
        );
        return match === undefined ? null : result;
      }, 'site-a CDC ledger to record the recovered write from site-b');
      assert.equal(cdcResult['origin'], 'site-a');
      const watermarksA = cdcResult['watermarks'] as Array<Record<string, unknown>>;
      const backOnA = watermarksA.find(
        (record) => record['dc'] === 'site-b' && record['uri'] === 'novadb://2/back',
      );
      assert.ok(backOnA !== undefined);
      assert.equal(typeof backOnA['watermark'], 'string');
      assert.ok(String(backOnA['watermark']).length > 0);
      assert.match(String(backOnA['digest']), /^[0-9a-f]{64}$/);

      const cdcB = await fedCall(baseB, 'GET', '/federation/cdc');
      assert.equal(cdcB.status, 200);
      assert.equal(resultRecord(cdcB)['origin'], 'site-b');
      const watermarksB = resultRecord(cdcB)['watermarks'] as Array<Record<string, unknown>>;
      assert.ok(
        watermarksB.some(
          (record) => record['dc'] === 'site-a' && record['uri'] === 'novadb://1/offline',
        ),
      );
      assert.ok(
        watermarksB.some(
          (record) => record['dc'] === 'site-a' && record['uri'] === 'novadb://2/offline',
        ),
      );
    } finally {
      await Promise.all(running.map((proc) => stopProcess(proc)));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
