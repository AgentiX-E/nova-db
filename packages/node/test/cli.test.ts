import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Spawned {
  readonly child: ReturnType<typeof spawn>;
  readonly stdout: () => string;
  readonly stderr: () => string;
  exit(): Promise<number | null>;
}

function spawnCli(args: readonly string[], env: Record<string, string> = {}): Spawned {
  const child = spawn(process.execPath, ['packages/node/bin/novadb.ts', ...args], {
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
  throw new Error('timed out waiting for CLI output');
}

test('CLI starts a real server process and shuts down cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cli-'));
  const proc = spawnCli(['--data-dir', dir, '--host', '127.0.0.1', '--port', '0', '--no-fsync', '--profile', 'core']);
  try {
    const match = await waitForLine(proc.stdout, /novadb listening on (http:\/\/[^:\s]+:\d+)/);
    const base = match[1]!;
    const response = await fetch(`${base}/capabilities`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { results: { profile: string } };
    assert.equal(body.results.profile, 'core');
    proc.child.kill('SIGTERM');
    assert.equal(await proc.exit(), 0);
  } finally {
    proc.child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI rejects missing data dir and invalid flags', async () => {
  const missing = spawnCli([]);
  assert.equal(await missing.exit(), 2);
  assert.match(missing.stderr(), /usage: novadb --data-dir/);

  const dir = mkdtempSync(join(tmpdir(), 'novadb-cli-bad-'));
  try {
    const invalid = spawnCli(['--data-dir', dir, '--profile', 'turbo']);
    assert.equal(await invalid.exit(), 2);
    assert.match(invalid.stderr(), /profile/);
    const envServer = spawnCli(['--data-dir', dir, '--host', '127.0.0.1', '--port', '0', '--no-fsync'], {
      NOVADB_AUTH_TOKENS: 'a,b',
    });
    const match = await waitForLine(envServer.stdout, /(http:\/\/[^:\s]+:\d+)/);
    const unauthorized = await fetch(`${match[1]}/capabilities`);
    assert.equal(unauthorized.status, 401);
    envServer.child.kill('SIGINT');
    assert.equal(await envServer.exit(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
