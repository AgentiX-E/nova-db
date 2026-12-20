import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
const CHECKOUT = join(REPO_ROOT, '.upstream', 'db-stack');

test('canonical JSON and SHA-256 digests are the linked db-stack primitives', () => {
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
  assert.equal(DELEGABLE_OPERATIONS.length, 13);
  assert.equal(Object.isFrozen(TENANCY_VOCABULARY), true);
  validateRoleOperationsWith(TENANCY_VOCABULARY, ['novadb.table:read', 'novadb.audit:read']);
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

test('upstream lock pins the linked db-stack checkout and source digests', () => {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'upstream.lock.json'), 'utf8')) as {
    repository: string;
    commit: string;
    package: string;
    packageVersion: string;
    packagePath: string;
    sources: Record<string, string>;
  };
  assert.equal(lock.repository, 'AgentiX-E/db-stack');
  assert.equal(lock.package, '@agentix-e/db-node');
  assert.equal(lock.packageVersion, '2.0.0');
  assert.equal(lock.packagePath, 'packages/node');
  const head = spawnSync('git', ['-C', CHECKOUT, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  assert.equal(head.status, 0);
  assert.equal(head.stdout.trim(), lock.commit);
  for (const [path, digest] of Object.entries(lock.sources)) {
    const actual = createHash('sha256').update(readFileSync(join(CHECKOUT, path))).digest('hex');
    assert.equal(actual, digest, path);
  }
  const manifest = JSON.parse(
    readFileSync(join(CHECKOUT, 'packages', 'node', 'package.json'), 'utf8'),
  ) as { name: string; version: string };
  assert.equal(manifest.name, lock.package);
  assert.equal(manifest.version, lock.packageVersion);
});
