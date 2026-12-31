import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const ROOT = resolve(import.meta.dirname, '../../..');
const GATE = join(ROOT, 'scripts', 'release-gate.mjs');
const EXPECTED_PACKAGES = [
  '@agentix-e/novadb-cluster',
  '@agentix-e/novadb-federation',
  '@agentix-e/novadb-node',
  '@agentix-e/novadb-specs',
  '@agentix-e/novadb-extension-ai',
  '@agentix-e/novadb-extension-aws',
  '@agentix-e/novadb-extension-dvs',
  '@agentix-e/novadb-extension-gcp',
  '@agentix-e/novadb-extension-monitor',
  '@agentix-e/novadb-extension-mqs',
  '@agentix-e/novadb-extension-workbench',
];

interface GateResult {
  readonly pass: boolean;
  readonly packages: readonly {
    readonly package: string;
    readonly name: string;
    readonly version: string | null;
    readonly files: number;
    readonly tarballBytes: number;
    readonly pass: boolean;
  }[];
  readonly totalTarballBytes: number;
  readonly violations: readonly string[];
}

function runGate(extraArgs: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const env = { ...process.env, NODE_V8_COVERAGE: '' };
  const run = spawnSync(process.execPath, [GATE, '--json', ...extraArgs], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

test('release gate packs all eleven workspace packages with valid metadata and budgets', () => {
  const run = runGate([]);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout) as GateResult;
  assert.equal(report.pass, true);
  assert.deepEqual(report.violations, []);
  assert.equal(report.packages.length, 11);
  assert.deepEqual(report.packages.map((item) => item.name).sort(), [...EXPECTED_PACKAGES].sort());
  for (const item of report.packages) {
    assert.equal(item.pass, true, item.name);
    assert.equal(item.version, '0.1.0', item.name);
    assert.ok(item.files > 0, `${item.name} packs files`);
    assert.ok(item.tarballBytes > 0, `${item.name} has a tarball size`);
  }
  const total = report.packages.reduce((sum, item) => sum + item.tarballBytes, 0);
  assert.equal(report.totalTarballBytes, total);
});

test('release gate rejects a missing export target and an unpinned internal dependency', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-release-gate-test-'));
  try {
    cpSync(join(ROOT, 'LICENSE'), join(root, 'LICENSE'));
    cpSync(join(ROOT, 'packages', 'specs'), join(root, 'packages', 'specs'), { recursive: true });
    const clean = runGate(['--root', root]);
    assert.equal(clean.status, 0, clean.stderr);
    const cleanReport = JSON.parse(clean.stdout) as GateResult;
    assert.equal(cleanReport.pass, true);
    assert.equal(cleanReport.packages.length, 1);

    rmSync(join(root, 'packages', 'specs', 'dist', 'index.d.ts'));
    const manifestPath = join(root, 'packages', 'specs', 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      exports: { '.': { types: string } };
    };
    manifest.dependencies = { '@agentix-e/novadb-node': '^0.1.0' };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const broken = runGate(['--root', root]);
    assert.equal(broken.status, 1);
    const brokenReport = JSON.parse(broken.stdout) as GateResult;
    assert.equal(brokenReport.pass, false);
    assert.equal(brokenReport.packages[0]?.pass, false);
    assert.ok(
      brokenReport.violations.some((item) => item.includes('missing export target ./dist/index.d.ts')),
      brokenReport.violations.join('\n'),
    );
    assert.ok(
      brokenReport.violations.some((item) => item.includes('must be pinned to an exact version')),
      brokenReport.violations.join('\n'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
