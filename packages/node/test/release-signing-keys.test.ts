import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA,
  ExtensionReleaseSigningKeyRevocationStore,
  MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS,
  MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_REASON_LENGTH,
  parseExtensionReleaseSigningKeyRevocationBody,
  type ExtensionReleaseSigningKeyRevocationBody,
} from '../src/http/release-signing-keys.ts';
import {
  cloneExtensionReleaseSigningKeyRevocation,
  type ExtensionReleaseSigningKeyRevocation,
} from '../src/http/release-gate.ts';

function assertValidationError(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    if (!(error instanceof NovaError)) return false;
    if (error.code !== 'E_VALIDATION_FAILED') return false;
    return pattern === undefined || pattern.test(error.message);
  });
}

test('signing key revocation body parser validates its closed shape', () => {
  assertValidationError(() => parseExtensionReleaseSigningKeyRevocationBody(null));
  assertValidationError(() => parseExtensionReleaseSigningKeyRevocationBody([]));
  assertValidationError(() => parseExtensionReleaseSigningKeyRevocationBody('revoke'));
  assertValidationError(
    () => parseExtensionReleaseSigningKeyRevocationBody({ keyId: 'k1', extra: true }),
    /body\.extra is not a supported field/,
  );
  for (const keyId of ['', 'bad id', 5, '-leading', 'a/b', 'x'.repeat(65), null]) {
    assertValidationError(
      () => parseExtensionReleaseSigningKeyRevocationBody({ keyId }),
      /body\.keyId must match/,
    );
  }
  for (const reason of ['', 5, null, 'x'.repeat(MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_REASON_LENGTH + 1)]) {
    assertValidationError(
      () => parseExtensionReleaseSigningKeyRevocationBody({ keyId: 'k1', reason }),
      /body\.reason must be a non-empty string/,
    );
  }
  assert.deepEqual(parseExtensionReleaseSigningKeyRevocationBody({ keyId: 'k1' }), {
    keyId: 'k1',
  });
  assert.deepEqual(
    parseExtensionReleaseSigningKeyRevocationBody({ keyId: 'k1', reason: 'rotated out' }),
    { keyId: 'k1', reason: 'rotated out' },
  );
});

test('signing key revocation records deep-clone their optional reason', () => {
  const minimal: ExtensionReleaseSigningKeyRevocation = { keyId: 'k1', revokedAt: 10 };
  const minimalCopy = cloneExtensionReleaseSigningKeyRevocation(minimal);
  assert.deepEqual(minimalCopy, minimal);
  assert.notEqual(minimalCopy, minimal);
  assert.equal(Object.keys(minimalCopy).includes('reason'), false);

  const full: ExtensionReleaseSigningKeyRevocation = {
    keyId: 'k2',
    revokedAt: 20,
    reason: 'leaked secret',
  };
  assert.deepEqual(cloneExtensionReleaseSigningKeyRevocation(full), full);
});

test('signing revocation store validates its options and lock budgets', () => {
  for (const options of [null, [], 'store']) {
    assert.throws(
      () => new ExtensionReleaseSigningKeyRevocationStore(options as never),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleaseSigningRevocations.file',
    );
  }
  for (const file of ['', 5, false]) {
    assert.throws(
      () =>
        new ExtensionReleaseSigningKeyRevocationStore({ file: file as unknown as string }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleaseSigningRevocations.file',
    );
  }
  assert.throws(
    () =>
      new ExtensionReleaseSigningKeyRevocationStore({
        file: '/tmp/revocations.json',
        lockTimeoutMs: 0,
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionReleaseSigningRevocations.lockTimeoutMs',
  );
  assert.throws(
    () =>
      new ExtensionReleaseSigningKeyRevocationStore({
        file: '/tmp/revocations.json',
        lockStaleMs: 600_001,
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionReleaseSigningRevocations.lockStaleMs',
  );
  const store = new ExtensionReleaseSigningKeyRevocationStore({
    file: '/tmp/revocations.json',
    lockTimeoutMs: 50,
    lockStaleMs: 100,
  });
  assert.equal(store instanceof ExtensionReleaseSigningKeyRevocationStore, true);
});

test('signing revocation store reads tolerantly and skips malformed records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-revocation-store-'));
  const file = join(dir, 'revocations.json');
  const store = new ExtensionReleaseSigningKeyRevocationStore({ file });
  const manifest = '/srv/releases.json';
  try {
    assert.deepEqual(store.read(manifest), []);
    for (const raw of [
      '{',
      '[]',
      'null',
      '"text"',
      JSON.stringify({ schema: 2, manifest, revocations: [] }),
      JSON.stringify({
        schema: EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA,
        manifest: '/other',
        revocations: [],
      }),
      JSON.stringify({
        schema: EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA,
        manifest,
        revocations: {},
      }),
    ]) {
      writeFileSync(file, raw, 'utf8');
      assert.deepEqual(store.read(manifest), []);
    }

    const base = { keyId: 'k1', revokedAt: 10 };
    const invalid: unknown[] = [
      null,
      'record',
      [],
      { ...base, extra: true },
      { ...base, keyId: '' },
      { ...base, keyId: 'bad id' },
      { ...base, keyId: 5 },
      { ...base, revokedAt: -1 },
      { ...base, revokedAt: 1.5 },
      { ...base, revokedAt: '10' },
      { ...base, reason: '' },
      { ...base, reason: 5 },
      { ...base, reason: 'x'.repeat(MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_REASON_LENGTH + 1) },
    ];
    const full: ExtensionReleaseSigningKeyRevocation = {
      keyId: 'k2',
      revokedAt: 20,
      reason: 'leaked secret',
    };
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA,
        manifest,
        revocations: [...invalid, base, { ...base }, full, { ...full, keyId: 'k2' }],
      }),
      'utf8',
    );
    const kept = store.read(manifest);
    assert.deepEqual(kept, [base, full]);
    const one = store.read(manifest);
    assert.notEqual(kept[0], one[0]);

    const many = Array.from({ length: MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS + 3 }, (_, index) => ({
      keyId: `k${index}`,
      revokedAt: index,
    }));
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA,
        manifest,
        revocations: many,
      }),
      'utf8',
    );
    const retained = store.read(manifest);
    assert.equal(retained.length, MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS);
    assert.equal(retained[0]?.keyId, 'k3');
    assert.equal(retained.at(-1)?.keyId, `k${MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS + 2}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('signing revocation store updates atomically and reports write failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-revocation-write-'));
  const file = join(dir, 'revocations.json');
  const manifest = '/srv/releases.json';
  const store = new ExtensionReleaseSigningKeyRevocationStore({ file });
  const first: ExtensionReleaseSigningKeyRevocation = { keyId: 'k1', revokedAt: 100 };
  const second: ExtensionReleaseSigningKeyRevocation = {
    keyId: 'k2',
    revokedAt: 200,
    reason: 'retired',
  };
  try {
    const inserted = store.update(manifest, (revocations) => {
      assert.deepEqual(revocations, []);
      return { revocations: [first], result: 'inserted' };
    });
    assert.equal(inserted, 'inserted');
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      manifest: string;
      revocations: ExtensionReleaseSigningKeyRevocation[];
    };
    assert.equal(onDisk.schema, EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA);
    assert.equal(onDisk.manifest, manifest);
    assert.deepEqual(onDisk.revocations, [first]);

    const kept = store.update(manifest, (revocations) => {
      assert.deepEqual(revocations, [first]);
      return { revocations: null, result: 'kept' };
    });
    assert.equal(kept, 'kept');

    const appended = store.update(manifest, (revocations) => ({
      revocations: [...revocations, second],
      result: revocations.length,
    }));
    assert.equal(appended, 1);
    assert.deepEqual(store.read(manifest), [first, second]);

    const blocker = join(dir, 'blocker.txt');
    writeFileSync(blocker, 'occupied', 'utf8');
    const unusableParent = new ExtensionReleaseSigningKeyRevocationStore({
      file: join(blocker, 'revocations.json'),
    });
    assert.equal(unusableParent.write(manifest, [first]), false);
    assert.throws(
      () => unusableParent.update(manifest, () => ({ revocations: [first], result: null })),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_RELEASE_STORE_FAILED' &&
        error.retryable,
    );

    const targetDir = join(dir, 'target-dir');
    mkdirSync(targetDir);
    const directoryTarget = new ExtensionReleaseSigningKeyRevocationStore({ file: targetDir });
    assert.equal(directoryTarget.write(manifest, [first]), false);
    assert.throws(
      () => directoryTarget.update(manifest, () => ({ revocations: [first], result: null })),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_RELEASE_STORE_FAILED' &&
        /could not be written/.test(error.message) &&
        error.context?.['file'] === targetDir &&
        error.context?.['manifest'] === manifest,
    );
    assert.equal(
      readdirSync(dir).some((name) => name.endsWith('.tmp')),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Keep the exported body type referenced so accidental shape changes fail typecheck here too.
const bodyProbe: ExtensionReleaseSigningKeyRevocationBody = { keyId: 'k1' };
void bodyProbe;
