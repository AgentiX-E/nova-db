import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GENESIS_DIGEST,
  canonicalJson as upstreamCanonicalJson,
  chainDigest,
} from '@agentix-e/db-node/audit';
import {
  TenancyVocabularyError,
  defineTenancyVocabulary,
  validateRoleOperationsWith,
} from '@agentix-e/db-node/auth';
import { createMonotonicClock } from '@agentix-e/db-node/core';
import { canonicalJson } from '../src/envelope.ts';
import {
  AUDIT_GENESIS,
  DELEGABLE_OPERATIONS,
  TENANCY_VOCABULARY,
} from '../src/store/tenancy.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.resolve('@agentix-e/db-node/audit'))), '../..');

test('canonical JSON and SHA-256 digests are the installed db-stack primitives', () => {
  assert.equal(canonicalJson, upstreamCanonicalJson);
  assert.equal(AUDIT_GENESIS, GENESIS_DIGEST);
  assert.equal(GENESIS_DIGEST, '0'.repeat(64));
  assert.equal(
    chainDigest(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(canonicalJson({ b: 1, a: [true, null], c: undefined }), '{"a":[true,null],"b":1}');
});

test('monotonic clock keeps the high-water mark when the source steps back', () => {
  let now = 100;
  const clock = createMonotonicClock(() => now);
  assert.equal(clock.now(), 100);
  now = 50;
  assert.equal(clock.now(), 100);
  now = 140;
  assert.equal(clock.now(), 140);
  assert.equal(clock.now(), 140);
});

test('tenant operations are derived by the db-stack vocabulary primitive', () => {
  assert.deepEqual(DELEGABLE_OPERATIONS, TENANCY_VOCABULARY.operations);
  assert.equal(DELEGABLE_OPERATIONS.length, 30);
  assert.equal(Object.isFrozen(TENANCY_VOCABULARY), true);
  validateRoleOperationsWith(TENANCY_VOCABULARY, [
    'novadb.table:read',
    'novadb.audit:read',
    'novadb.ontology.projection:query',
    'novadb.ontology.grounding:ground',
    'novadb.ontology.document:read',
    'novadb.ontology.binding:publish',
    'novadb.ai.provider:invoke',
  ]);
  assert.throws(
    () => validateRoleOperationsWith(TENANCY_VOCABULARY, ['novadb.table:drop']),
    (error: unknown) =>
      error instanceof TenancyVocabularyError && error.code === 'E_OPERATION_UNKNOWN',
  );
  const hostVocabulary = defineTenancyVocabulary({
    resourceTypes: { 'custom.queue': { operations: ['send'], attributes: { region: 'string' } } },
  });
  assert.deepEqual(hostVocabulary.operations, ['custom.queue:send']);
});

test('installed db-stack runtime packages stay on the synchronized 3.2.0 version line', () => {
  const requireFrom = (workspace: string): NodeRequire =>
    createRequire(join(REPO_ROOT, workspace, 'package.json'));
  const installed = [
    ['packages/node', '@agentix-e/db-node'],
    ['packages/cluster', '@agentix-e/db-cluster'],
    ['packages/federation', '@agentix-e/db-federation'],
  ] as const;
  for (const [workspace, name] of installed) {
    const resolved = requireFrom(workspace).resolve(`${name}/package.json`);
    const manifest = JSON.parse(readFileSync(resolved, 'utf8')) as {
      name: string;
      version: string;
    };
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, '3.2.0');
  }
  const lockfile = readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
  for (const name of ['db-extension', 'db-node', 'db-cluster', 'db-federation']) {
    assert.ok(lockfile.includes(`'@agentix-e/${name}@3.2.0':`), name);
  }
});

test('upstream lock pins the installed db-stack npm package and registry integrity', () => {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'upstream.lock.json'), 'utf8')) as {
    repository: string;
    package: string;
    packageVersion: string;
    registry: string;
    integrity: string;
  };
  assert.equal(lock.repository, 'AgentiX-E/db-stack');
  assert.equal(lock.package, '@agentix-e/db-node');
  assert.equal(lock.packageVersion, '3.2.0');
  assert.equal(lock.registry, 'https://registry.npmjs.org');
  const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    exports: Record<string, unknown>;
  };
  assert.equal(manifest.name, lock.package);
  assert.equal(manifest.version, lock.packageVersion);
  for (const subpath of ['./audit', './auth', './core']) {
    assert.ok(Object.hasOwn(manifest.exports, subpath), subpath);
  }
  const lockfile = readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
  assert.ok(lockfile.includes(`'@agentix-e/db-node@${lock.packageVersion}':`));
  assert.ok(lockfile.includes(lock.integrity));
});
