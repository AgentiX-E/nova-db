import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

test('CLI loads a JSON config file and lets flags override sections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cli-config-'));
  const configPath = join(dir, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      dataDir: join(dir, 'data'),
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
      limits: { maxBodyBytes: 2_097_152, maxBatchItems: 2000 },
    }),
  );
  try {
    const proc = spawnCli(['--config', configPath]);
    const match = await waitForLine(proc.stdout, /novadb listening on (http:\/\/[^:\s]+:\d+)/);
    const response = await fetch(`${match[1]}/capabilities`);
    assert.equal(response.status, 200);
    proc.child.kill('SIGTERM');
    assert.equal(await proc.exit(), 0);

    const override = spawnCli(['--config', configPath, '--data-dir', join(dir, 'override'), '--port', '0', '--no-fsync']);
    const overrideMatch = await waitForLine(override.stdout, /novadb listening on (http:\/\/[^:\s]+:\d+)/);
    assert.equal((await fetch(`${overrideMatch[1]}/capabilities`)).status, 200);
    override.child.kill('SIGTERM');
    assert.equal(await override.exit(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI rejects unreadable, non-object and incomplete config files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cli-config-bad-'));
  const badJson = join(dir, 'bad.json');
  const arrayJson = join(dir, 'array.json');
  const noDataDir = join(dir, 'nodata.json');
  writeFileSync(badJson, '{');
  writeFileSync(arrayJson, '[]');
  writeFileSync(noDataDir, JSON.stringify({ listen: { port: 0 } }));
  try {
    const missing = spawnCli(['--config', join(dir, 'missing.json')]);
    assert.equal(await missing.exit(), 2);
    assert.match(missing.stderr(), /configuration: cannot read/);

    const malformed = spawnCli(['--config', badJson]);
    assert.equal(await malformed.exit(), 2);
    assert.match(malformed.stderr(), /configuration: cannot read/);

    const array = spawnCli(['--config', arrayJson]);
    assert.equal(await array.exit(), 2);
    assert.match(array.stderr(), /configuration: config file must contain a JSON object/);

    const incomplete = spawnCli(['--config', noDataDir]);
    assert.equal(await incomplete.exit(), 2);
    assert.match(incomplete.stderr(), /usage: novadb --data-dir/);

    const empty = spawnCli(['--config', '']);
    assert.equal(await empty.exit(), 2);
    assert.match(empty.stderr(), /configuration: --config requires a file path/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

