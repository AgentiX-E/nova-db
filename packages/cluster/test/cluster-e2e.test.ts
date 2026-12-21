import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const AUTH_TOKEN = 'e2e-cluster-secret';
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

interface LocalDump {
  readonly groupId: string;
  readonly nodeId: string;
  readonly role: string;
  readonly appliedIndex: number;
  readonly commitIndex: number;
  readonly digest: string;
  readonly kv: Record<string, string>;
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

function spawnNode(
  nodeId: string,
  raftPort: number,
  dataDir: string,
  peers: string,
): ClusterProcess {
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
      String(GROUPS),
      '--peers',
      peers,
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
      '--snapshot-threshold',
      '4',
      '--snapshot-chunk-bytes',
      '1024',
    ],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, NOVADB_CLUSTER_AUTH_TOKEN: AUTH_TOKEN },
    },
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

async function waitForBase(proc: ClusterProcess, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = /novadb-cluster listening on (http:\/\/[^:\s]+:\d+) raft port (\d+)/.exec(
      proc.stdout(),
    );
    if (match !== null) {
      assert.equal(Number(match[2]), proc.raftPort);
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
  headers: Record<string, string> = {},
): Promise<JsonReply> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${AUTH_TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>),
  };
}

async function callRetrying(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<JsonReply> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const reply = await call(base, method, path, body, headers);
    if (reply.status !== 409 && reply.status !== 503) return reply;
    if (reply.body?.['retryable'] !== true || Date.now() > deadline) return reply;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

function resultRecord(reply: JsonReply): Record<string, unknown> {
  assert.ok(reply.body !== null);
  const results = reply.body['results'] as Record<string, unknown> | undefined;
  assert.ok(results !== undefined);
  return results;
}

async function settledLeaders(
  alive: readonly ClusterProcess[],
  excludedLeader: string | null,
): Promise<Record<string, string> | null> {
  const views: Array<Record<string, string>> = [];
  for (const proc of alive) {
    const reply = await call(proc.base as string, 'GET', '/control/cluster/groups');
    if (reply.status !== 200 || reply.body === null) return null;
    const results = resultRecord(reply);
    const groups = results['groups'] as Array<{ groupId: string; leaderId: string | null }>;
    if (groups.length !== GROUPS) return null;
    const view: Record<string, string> = {};
    for (const group of groups) {
      if (group.leaderId === null) return null;
      if (excludedLeader !== null && group.leaderId === excludedLeader) return null;
      view[group.groupId] = group.leaderId;
    }
    views.push(view);
  }
  const first = views[0] as Record<string, string>;
  for (const view of views) {
    for (const groupId of Object.keys(first)) {
      if (view[groupId] !== first[groupId]) return null;
    }
  }
  return first;
}

async function localDump(proc: ClusterProcess, groupId: string): Promise<LocalDump> {
  const reply = await call(proc.base as string, 'GET', `/kv/${groupId}`);
  assert.equal(reply.status, 200);
  const dump = resultRecord(reply)['dump'] as LocalDump;
  return dump;
}

test(
  'three cluster processes elect, replicate, survive a leader kill and catch up on restart',
  { timeout: 90_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'novadb-cluster-e2e-'));
    const ports: number[] = [];
    while (ports.length < 3) {
      const port = await freePort();
      if (!ports.includes(port)) ports.push(port);
    }
    const ids = ['e2e-1', 'e2e-2', 'e2e-3'];
    const dirs = ids.map((id) => join(root, id));
    const peerFor = (index: number): string =>
      ids
        .map((id, peerIndex) => (peerIndex === index ? null : `${id}@127.0.0.1:${ports[peerIndex]}`))
        .filter((entry): entry is string => entry !== null)
        .join(',');
    const processes = ids.map((id, index) =>
      spawnNode(id, ports[index] as number, dirs[index] as string, peerFor(index)),
    );
    try {
      for (const proc of processes) await waitForBase(proc);

      const leaders = await waitFor(
        () => settledLeaders(processes, null),
        'initial leaders for both groups',
      );
      const nodeById = new Map(processes.map((proc) => [proc.nodeId, proc]));
      for (const groupId of ['1', '2']) {
        assert.ok(nodeById.has(leaders[groupId] as string));
      }

      const groupOneLeader = leaders['1'] as string;
      const groupOneFollowers = processes.filter((proc) => proc.nodeId !== groupOneLeader);
      const firstFollower = groupOneFollowers[0] as ClusterProcess;
      const secondFollower = groupOneFollowers[1] as ClusterProcess;

      const firstWrite = await callRetrying(
        firstFollower.base as string,
        'POST',
        '/kv/1',
        { op: 'SET', key: 'alpha', value: 'one' },
        { 'idempotency-key': 'e2e-alpha' },
      );
      assert.equal(firstWrite.status, 200);
      const firstResult = resultRecord(firstWrite)['result'] as Record<string, unknown>;
      assert.equal(firstResult['duplicate'], false);
      assert.equal(firstResult['value'], 'one');

      const replay = await call(
        secondFollower.base as string,
        'POST',
        '/kv/1',
        { op: 'SET', key: 'alpha', value: 'one' },
        { 'idempotency-key': 'e2e-alpha' },
      );
      assert.equal(replay.status, 200);
      const replayResult = resultRecord(replay)['result'] as Record<string, unknown>;
      assert.equal(replayResult['duplicate'], true);
      assert.equal(replayResult['applied'], firstResult['applied']);
      assert.equal(replayResult['fencingToken'], firstResult['fencingToken']);

      const groupTwoLeader = leaders['2'] as string;
      const groupTwoFollower = processes.find((proc) => proc.nodeId !== groupTwoLeader) as ClusterProcess;
      const groupTwoWrite = await callRetrying(groupTwoFollower.base as string, 'POST', '/kv/2', {
        op: 'SET',
        key: 'beta',
        value: 'two',
      });
      assert.equal(groupTwoWrite.status, 200);

      const readReply = await call(
        firstFollower.base as string,
        'GET',
        '/kv/1/alpha?consistency=readindex',
      );
      assert.equal(readReply.status, 200);
      const readResults = resultRecord(readReply);
      assert.equal(readResults['value'], 'one');
      const proof = readResults['proof'] as Record<string, unknown>;
      assert.equal(proof['mode'], 'READ_INDEX');

      for (const proc of processes) {
        const dumpOne = await waitFor(
          async () => {
            const dump = await localDump(proc, '1');
            return dump.kv['alpha'] === 'one' ? dump : null;
          },
          `${proc.nodeId} group 1 convergence`,
        );
        assert.equal(dumpOne.groupId, '1');
        const dumpTwo = await waitFor(
          async () => {
            const dump = await localDump(proc, '2');
            return dump.kv['beta'] === 'two' ? dump : null;
          },
          `${proc.nodeId} group 2 convergence`,
        );
        assert.ok(dumpTwo.appliedIndex > 0);
      }

      const victim = nodeById.get(groupOneLeader) as ClusterProcess;
      const victimExit = waitForExit(victim.child);
      victim.child.kill('SIGKILL');
      await victimExit;
      const survivors = processes.filter((proc) => proc.nodeId !== victim.nodeId);

      const failoverLeaders = await waitFor(
        () => settledLeaders(survivors, victim.nodeId),
        'leader failover after killing the group 1 leader',
      );
      const newGroupOneLeader = failoverLeaders['1'] as string;
      const newLeaderNode = nodeById.get(newGroupOneLeader) as ClusterProcess;
      const otherSurvivor = survivors.find((proc) => proc.nodeId !== newGroupOneLeader) as ClusterProcess;

      const casReply = await callRetrying(otherSurvivor.base as string, 'POST', '/kv/1', {
        op: 'CAS',
        key: 'alpha',
        expected: 'one',
        value: 'one-v2',
      });
      assert.equal(casReply.status, 200);
      const casResult = resultRecord(casReply)['result'] as Record<string, unknown>;
      assert.equal(casResult['ok'], true);
      assert.equal(casResult['previous'], 'one');
      assert.equal(casResult['value'], 'one-v2');

      const payload = 'x'.repeat(1500);
      for (let index = 0; index < 6; index += 1) {
        const write = await callRetrying(newLeaderNode.base as string, 'POST', '/kv/1', {
          op: 'SET',
          key: `k${index}`,
          value: index === 0 ? payload : `v${index}`,
        });
        assert.equal(write.status, 200);
      }

      const convergedRead = await call(
        otherSurvivor.base as string,
        'GET',
        '/kv/1/k0?consistency=readindex',
      );
      assert.equal(convergedRead.status, 200);
      assert.equal(resultRecord(convergedRead)['value'], payload);

      const leaderDump = await localDump(newLeaderNode, '1');
      assert.equal(leaderDump.kv['alpha'], 'one-v2');
      assert.equal(leaderDump.kv['k5'], 'v5');

      const restarted = spawnNode(
        victim.nodeId,
        victim.raftPort,
        victim.dataDir,
        peerFor(ids.indexOf(victim.nodeId)),
      );
      try {
        await waitForBase(restarted);
        const caughtUp = await waitFor(
          async () => {
            const dump = await localDump(restarted, '1');
            if (dump.kv['alpha'] !== 'one-v2') return null;
            if (dump.kv['k0'] !== payload || dump.kv['k5'] !== 'v5') return null;
            if (dump.digest !== leaderDump.digest) return null;
            if (dump.appliedIndex < leaderDump.appliedIndex) return null;
            return dump;
          },
          'restarted node to catch up through snapshot or log replay',
        );
        assert.equal(caughtUp.groupId, '1');
        const groupTwoDump = await waitFor(
          async () => {
            const dump = await localDump(restarted, '2');
            return dump.kv['beta'] === 'two' ? dump : null;
          },
          'restarted node to catch up group 2',
        );
        assert.ok(groupTwoDump.appliedIndex > 0);

        const finalWrite = await callRetrying(restarted.base as string, 'POST', '/kv/1', {
          op: 'SET',
          key: 'rejoined',
          value: 'yes',
        });
        assert.equal(finalWrite.status, 200);
        const finalRead = await call(
          otherSurvivor.base as string,
          'GET',
          '/kv/1/rejoined?consistency=readindex',
        );
        assert.equal(finalRead.status, 200);
        assert.equal(resultRecord(finalRead)['value'], 'yes');
      } finally {
        if (restarted.child.exitCode === null && restarted.child.signalCode === null) {
          const exit = waitForExit(restarted.child);
          restarted.child.kill('SIGKILL');
          await exit;
        }
      }
    } finally {
      await Promise.all(
        processes.map(async (proc) => {
          if (proc.child.exitCode !== null || proc.child.signalCode !== null) return;
          const exit = waitForExit(proc.child);
          proc.child.kill('SIGKILL');
          await exit;
        }),
      );
      rmSync(root, { recursive: true, force: true });
    }
  },
);
