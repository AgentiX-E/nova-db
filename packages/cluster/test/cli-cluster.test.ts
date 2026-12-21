import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Spawned {
  readonly child: ReturnType<typeof spawn>;
  readonly stdout: () => string;
  readonly stderr: () => string;
  exit(): Promise<number | null>;
}

function spawnClusterCli(args: readonly string[], env: Record<string, string> = {}): Spawned {
  const child = spawn(process.execPath, ['packages/cluster/bin/novadb-cluster.ts', ...args], {
    cwd: new URL('../../..', import.meta.url).pathname,
    env: { ...process.env, ...env },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    exit: () => new Promise((resolve) => child.once('exit', (code) => resolve(code))),
  };
}

async function waitForLine(read: () => string, pattern: RegExp): Promise<RegExpExecArray> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const match = pattern.exec(read());
    if (match !== null) return match;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for cluster CLI output');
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

test('cluster CLI starts a real node, gates with bearer auth and shuts down cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-cli-'));
  const raftPort = await freePort();
  const proc = spawnClusterCli(
    [
      '--node-id',
      'cli-1',
      '--data-dir',
      dir,
      '--raft-port',
      String(raftPort),
      '--http-port',
      '0',
      '--groups',
      '2',
      '--election-timeout-ms',
      '300',
      '--heartbeat-ms',
      '50',
      '--lease-duration-ms',
      '200',
      '--tick-interval-ms',
      '10',
      '--rpc-timeout-ms',
      '400',
    ],
    { NOVADB_CLUSTER_AUTH_TOKEN: 'cli-secret' },
  );
  try {
    const match = await waitForLine(
      proc.stdout,
      /novadb-cluster listening on (http:\/\/[^:\s]+:\d+) raft port (\d+)/,
    );
    const base = match[1] as string;
    assert.equal(Number(match[2]), raftPort);
    const unauthorized = await fetch(`${base}/capabilities`);
    assert.equal(unauthorized.status, 401);
    const authorized = await fetch(`${base}/capabilities`, {
      headers: { authorization: 'Bearer cli-secret' },
    });
    assert.equal(authorized.status, 200);
    const capabilities = (await authorized.json()) as { results: { profile: string; groups: number } };
    assert.equal(capabilities.results.profile, 'cluster');
    assert.equal(capabilities.results.groups, 2);

    const deadline = Date.now() + 5000;
    let leaderId: string | null = null;
    while (leaderId === null && Date.now() < deadline) {
      const groupsResponse = await fetch(`${base}/control/cluster/groups`, {
        headers: { authorization: 'Bearer cli-secret' },
      });
      const groupsBody = (await groupsResponse.json()) as {
        results: { groups: Array<{ groupId: string; leaderId: string | null }> };
      };
      const ready = groupsBody.results.groups.every((group) => group.leaderId !== null);
      if (ready) leaderId = groupsBody.results.groups[0]?.leaderId ?? 'none';
    }
    assert.equal(leaderId, 'cli-1');

    const write = await fetch(`${base}/kv/1`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer cli-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ op: 'SET', key: 'cli', value: 'ok' }),
    });
    assert.equal(write.status, 200);
    const read = await fetch(`${base}/kv/1/cli?consistency=readindex`, {
      headers: { authorization: 'Bearer cli-secret' },
    });
    assert.equal(read.status, 200);
    const readBody = (await read.json()) as { results: { value: string } };
    assert.equal(readBody.results.value, 'ok');

    proc.child.kill('SIGTERM');
    assert.equal(await proc.exit(), 0);
  } finally {
    proc.child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster CLI rejects bad arguments and reports an HTTP listen failure', async () => {
  const missing = spawnClusterCli([]);
  assert.equal(await missing.exit(), 2);
  assert.match(missing.stderr(), /usage: novadb-cluster/);

  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-cli-bad-'));
  try {
    const badInteger = spawnClusterCli([
      '--node-id',
      'c1',
      '--data-dir',
      dir,
      '--raft-port',
      'abc',
    ]);
    assert.equal(await badInteger.exit(), 2);
    assert.match(badInteger.stderr(), /--raft-port must be an integer/);

    const badPeer = spawnClusterCli([
      '--node-id',
      'c1',
      '--data-dir',
      dir,
      '--raft-port',
      '7101',
      '--peers',
      'not-a-peer',
    ]);
    assert.equal(await badPeer.exit(), 2);
    assert.match(badPeer.stderr(), /must be <nodeId>@<host>:<port>/);

    const badNodeId = spawnClusterCli([
      '--node-id',
      'bad id',
      '--data-dir',
      dir,
      '--raft-port',
      '7101',
    ]);
    assert.equal(await badNodeId.exit(), 2);
    assert.match(badNodeId.stderr(), /nodeId/);

    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const occupied = (blocker.address() as AddressInfo).port;
    try {
      const raftPort = await freePort();
      const listenFailure = spawnClusterCli([
        '--node-id',
        'c1',
        '--data-dir',
        dir,
        '--raft-port',
        String(raftPort),
        '--http-port',
        String(occupied),
      ]);
      assert.equal(await listenFailure.exit(), 1);
      assert.match(listenFailure.stderr(), /cluster HTTP listen failed/);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
