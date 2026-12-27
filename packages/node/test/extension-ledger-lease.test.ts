import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LEASE_MS,
  EXTENSION_LEDGER_LEASE_SCHEMA,
  MAX_EXTENSION_LEDGER_LEASE_MS,
  acquireExtensionLedgerLease,
  describeExtensionLedgerLease,
  parseExtensionLedgerLeaseDocument,
  parseExtensionLedgerLeaseHolderId,
  parseExtensionLedgerLeaseMs,
  readExtensionLedgerLease,
  releaseExtensionLedgerLease,
  renewExtensionLedgerLease,
  withExtensionLedgerLease,
} from '../src/http/extension-ledger-lease.ts';

function withDir<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ledger-lease-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('acquire takes over unheld and expired leases while advancing the fencing token', () => {
  withDir((dir) => {
    const lease = join(dir, 'ledger.json.lease');
    assert.deepEqual(describeExtensionLedgerLease(lease, 1_000), {
      token: 0,
      holder: null,
      expired: false,
      remainingMs: 0,
    });
    assert.deepEqual(readExtensionLedgerLease(lease), {
      schema: EXTENSION_LEDGER_LEASE_SCHEMA,
      token: 0,
      holder: null,
    });

    const first = acquireExtensionLedgerLease({
      file: lease,
      holderId: 'node-a',
      leaseMs: 1_000,
      now: () => 1_000,
    });
    assert.deepEqual(first, {
      acquired: true,
      grant: {
        file: lease,
        holderId: 'node-a',
        token: 1,
        acquiredAt: 1_000,
        renewedAt: 1_000,
        expiresAt: 2_000,
      },
    });
    const stored = JSON.parse(readFileSync(lease, 'utf8')) as unknown;
    assert.deepEqual(stored, {
      schema: 1,
      token: 1,
      holder: { id: 'node-a', acquiredAt: 1_000, renewedAt: 1_000, expiresAt: 2_000 },
    });
    assert.deepEqual(describeExtensionLedgerLease(lease, 1_500), {
      token: 1,
      holder: { id: 'node-a', acquiredAt: 1_000, renewedAt: 1_000, expiresAt: 2_000 },
      expired: false,
      remainingMs: 500,
    });

    const blocked = acquireExtensionLedgerLease({
      file: lease,
      holderId: 'node-b',
      leaseMs: 1_000,
      now: () => 1_500,
    });
    assert.deepEqual(blocked, {
      acquired: false,
      holderId: 'node-a',
      token: 1,
      expiresAt: 2_000,
      remainingMs: 500,
    });

    // Re-acquiring as the current holder advances the token instead of blocking.
    const renewedByOwner = acquireExtensionLedgerLease({
      file: lease,
      holderId: 'node-a',
      leaseMs: 1_000,
      now: () => 1_600,
    });
    assert.equal(renewedByOwner.acquired, true);
    assert.equal(renewedByOwner.acquired ? renewedByOwner.grant.token : 0, 2);
    assert.equal(renewedByOwner.acquired ? renewedByOwner.grant.expiresAt : 0, 2_600);

    // The exact expiry instant is no longer held, so another node takes over.
    const taken = acquireExtensionLedgerLease({
      file: lease,
      holderId: 'node-b',
      leaseMs: 1_000,
      now: () => 2_600,
    });
    assert.equal(taken.acquired, true);
    assert.equal(taken.acquired ? taken.grant.token : 0, 3);
    assert.equal(taken.acquired ? taken.grant.holderId : '', 'node-b');

    assert.deepEqual(describeExtensionLedgerLease(lease, 2_600), {
      token: 3,
      holder: { id: 'node-b', acquiredAt: 2_600, renewedAt: 2_600, expiresAt: 3_600 },
      expired: false,
      remainingMs: 1_000,
    });
    assert.deepEqual(describeExtensionLedgerLease(lease, 3_600), {
      token: 3,
      holder: { id: 'node-b', acquiredAt: 2_600, renewedAt: 2_600, expiresAt: 3_600 },
      expired: true,
      remainingMs: 0,
    });
  });
});

test('renew extends only a live matching claim and release fences stale tokens', () => {
  withDir((dir) => {
    const lease = join(dir, 'ledger.json.lease');
    const acquired = acquireExtensionLedgerLease({
      file: lease,
      holderId: 'node-a',
      leaseMs: 1_000,
      now: () => 1_000,
    });
    const token = acquired.acquired ? acquired.grant.token : 0;
    assert.equal(token, 1);

    assert.equal(
      renewExtensionLedgerLease({
        file: lease,
        holderId: 'node-a',
        token: 2,
        leaseMs: 1_000,
        now: () => 1_100,
      }),
      null,
    );
    assert.equal(
      renewExtensionLedgerLease({
        file: lease,
        holderId: 'node-b',
        token: 1,
        leaseMs: 1_000,
        now: () => 1_100,
      }),
      null,
    );
    assert.equal(
      renewExtensionLedgerLease({
        file: lease,
        holderId: 'node-a',
        token: 1,
        leaseMs: 1_000,
        now: () => 2_000,
      }),
      null,
    );

    const renewed = renewExtensionLedgerLease({
      file: lease,
      holderId: 'node-a',
      token: 1,
      leaseMs: 1_000,
      now: () => 1_100,
    });
    assert.deepEqual(renewed, {
      file: lease,
      holderId: 'node-a',
      token: 1,
      acquiredAt: 1_000,
      renewedAt: 1_100,
      expiresAt: 2_100,
    });

    // A clock that steps backwards never shortens the claim.
    const behind = renewExtensionLedgerLease({
      file: lease,
      holderId: 'node-a',
      token: 1,
      leaseMs: 1_000,
      now: () => 900,
    });
    assert.deepEqual(behind, {
      file: lease,
      holderId: 'node-a',
      token: 1,
      acquiredAt: 1_000,
      renewedAt: 1_100,
      expiresAt: 2_100,
    });

    assert.equal(releaseExtensionLedgerLease({ file: lease, holderId: 'node-b', token: 1 }), false);
    assert.equal(releaseExtensionLedgerLease({ file: lease, holderId: 'node-a', token: 2 }), false);
    assert.equal(releaseExtensionLedgerLease({ file: lease, holderId: 'node-a', token: 1 }), true);
    assert.equal(releaseExtensionLedgerLease({ file: lease, holderId: 'node-a', token: 1 }), false);
    assert.deepEqual(readExtensionLedgerLease(lease), {
      schema: EXTENSION_LEDGER_LEASE_SCHEMA,
      token: 1,
      holder: null,
    });
    assert.deepEqual(describeExtensionLedgerLease(lease, 5_000), {
      token: 1,
      holder: null,
      expired: false,
      remainingMs: 0,
    });

    const next = acquireExtensionLedgerLease({
      file: lease,
      holderId: 'node-b',
      leaseMs: 1_000,
      now: () => 1_200,
    });
    assert.equal(next.acquired ? next.grant.token : 0, 2);
    for (const stale of [
      renewExtensionLedgerLease({
        file: lease,
        holderId: 'node-a',
        token: 1,
        leaseMs: 1_000,
        now: () => 1_300,
      }),
      releaseExtensionLedgerLease({ file: lease, holderId: 'node-a', token: 1 }) ? true : null,
    ]) {
      assert.equal(stale, null);
    }
    assert.equal(releaseExtensionLedgerLease({ file: lease, holderId: 'node-b', token: 2 }), true);
    const third = acquireExtensionLedgerLease({
      file: lease,
      holderId: 'node-a',
      leaseMs: 1_000,
      now: () => 1_400,
    });
    assert.equal(third.acquired ? third.grant.token : 0, 3);
  });
});

test('lease documents degrade malformed state to an unheld lease without losing the token', () => {
  const empty = { schema: EXTENSION_LEDGER_LEASE_SCHEMA, token: 0, holder: null };
  for (const malformed of [null, undefined, 1, 'x', [], {}, { schema: 2, token: 4, holder: null }]) {
    assert.deepEqual(parseExtensionLedgerLeaseDocument(malformed), empty);
  }
  const holder = { id: 'node-a', acquiredAt: 10, renewedAt: 10, expiresAt: 20 };
  assert.deepEqual(parseExtensionLedgerLeaseDocument({ schema: 1, token: 7, holder }), {
    schema: 1,
    token: 7,
    holder,
  });
  for (const token of [-1, 1.5, '3', null, Number.NaN]) {
    assert.deepEqual(parseExtensionLedgerLeaseDocument({ schema: 1, token, holder }), {
      schema: 1,
      token: 0,
      holder,
    });
  }
  for (const badHolder of [
    null,
    'node-a',
    [],
    { ...holder, id: '' },
    { ...holder, id: '-starts-with-dash' },
    { ...holder, id: 'has space' },
    { ...holder, id: 'x'.repeat(129) },
    { ...holder, acquiredAt: -1 },
    { ...holder, acquiredAt: 1.5 },
    { ...holder, acquiredAt: '10' },
    { ...holder, renewedAt: null },
    { ...holder, expiresAt: 1.5 },
    { ...holder, acquiredAt: 11 },
    { ...holder, renewedAt: 21 },
  ]) {
    assert.deepEqual(parseExtensionLedgerLeaseDocument({ schema: 1, token: 4, holder: badHolder }), {
      schema: 1,
      token: 4,
      holder: null,
    });
  }
  const boundary = { id: 'a', acquiredAt: 5, renewedAt: 5, expiresAt: 5 };
  assert.deepEqual(parseExtensionLedgerLeaseDocument({ schema: 1, token: 1, holder: boundary }), {
    schema: 1,
    token: 1,
    holder: boundary,
  });
  const longest = { ...holder, id: 'x'.repeat(128) };
  assert.deepEqual(parseExtensionLedgerLeaseDocument({ schema: 1, token: 1, holder: longest }), {
    schema: 1,
    token: 1,
    holder: longest,
  });
});

test('lease reads tolerate missing and corrupt documents', () => {
  withDir((dir) => {
    const missing = join(dir, 'missing.lease');
    assert.deepEqual(readExtensionLedgerLease(missing), {
      schema: EXTENSION_LEDGER_LEASE_SCHEMA,
      token: 0,
      holder: null,
    });
    const corrupt = join(dir, 'corrupt.lease');
    writeFileSync(corrupt, '{not json', 'utf8');
    assert.deepEqual(readExtensionLedgerLease(corrupt), {
      schema: EXTENSION_LEDGER_LEASE_SCHEMA,
      token: 0,
      holder: null,
    });
    writeFileSync(corrupt, JSON.stringify({ schema: 1, token: 3, holder: null }), 'utf8');
    assert.deepEqual(readExtensionLedgerLease(corrupt), {
      schema: EXTENSION_LEDGER_LEASE_SCHEMA,
      token: 3,
      holder: null,
    });
  });
});

test('lease option validation rejects closed-out shapes', () => {
  assert.equal(parseExtensionLedgerLeaseHolderId('node-a', 'lease.holderId'), 'node-a');
  for (const bad of [undefined, null, 1, '', ' node', 'node a', '-node', 'x'.repeat(129)]) {
    assert.throws(
      () => parseExtensionLedgerLeaseHolderId(bad, 'lease.holderId'),
      (error: unknown) => error instanceof ConfigError && error.path === 'lease.holderId',
    );
  }
  assert.equal(parseExtensionLedgerLeaseMs(undefined, 'lease.leaseMs'), DEFAULT_EXTENSION_LEDGER_LEASE_MS);
  assert.equal(parseExtensionLedgerLeaseMs(1, 'lease.leaseMs'), 1);
  assert.equal(
    parseExtensionLedgerLeaseMs(MAX_EXTENSION_LEDGER_LEASE_MS, 'lease.leaseMs'),
    MAX_EXTENSION_LEDGER_LEASE_MS,
  );
  for (const bad of [0, -1, 1.5, '10', MAX_EXTENSION_LEDGER_LEASE_MS + 1]) {
    assert.throws(
      () => parseExtensionLedgerLeaseMs(bad, 'lease.leaseMs'),
      (error: unknown) => error instanceof ConfigError && error.path === 'lease.leaseMs',
    );
  }
  const options = { file: '/tmp/never.lease', holderId: 'node-a' };
  assert.throws(
    () => acquireExtensionLedgerLease({ ...options, lockTimeoutMs: 0 }),
    (error: unknown) => error instanceof ConfigError && error.path === 'lease.lockTimeoutMs',
  );
  assert.throws(
    () => acquireExtensionLedgerLease({ ...options, lockStaleMs: 0 }),
    (error: unknown) => error instanceof ConfigError && error.path === 'lease.lockStaleMs',
  );
  for (const token of [0, -1, 1.5, '1', undefined]) {
    assert.throws(
      () => renewExtensionLedgerLease({ ...options, token: token as number }),
      (error: unknown) => error instanceof ConfigError && error.path === 'lease.token',
    );
    assert.throws(
      () => releaseExtensionLedgerLease({ ...options, token: token as number }),
      (error: unknown) => error instanceof ConfigError && error.path === 'lease.token',
    );
  }
});

test('lease write, lock and token exhaustion failures surface the configured error code', () => {
  withDir((dir) => {
    const blocked = join(dir, 'ledger-as-directory.lease');
    mkdirSync(blocked);
    assert.throws(
      () =>
        acquireExtensionLedgerLease({
          file: blocked,
          holderId: 'node-a',
          errorCode: 'E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS',
        }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS' &&
        error.context?.file === blocked,
    );

    const lease = join(dir, 'held.lease');
    const lock = `${lease}.lock`;
    writeFileSync(lock, '123\n', 'utf8');
    assert.throws(
      () =>
        acquireExtensionLedgerLease({
          file: lease,
          holderId: 'node-a',
          lockTimeoutMs: 1,
          lockStaleMs: 60_000,
          label: 'lease test',
        }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_RELEASE_STORE_FAILED' &&
        /lease test lock/.test(error.message),
    );
    rmSync(lock, { force: true });

    const parentFile = join(dir, 'plain-file');
    writeFileSync(parentFile, 'x', 'utf8');
    assert.throws(
      () =>
        acquireExtensionLedgerLease({
          file: join(parentFile, 'child.lease'),
          holderId: 'node-a',
          errorCode: 'E_EXTENSION_RELEASE_STORE_FAILED',
        }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_STORE_FAILED',
    );

    // A file name whose temporary sibling exceeds NAME_MAX makes the write fail
    // after the directory exists, so the cleanup unlink fails as well.
    const longName = join(dir, `${'x'.repeat(240)}.lease`);
    assert.throws(
      () => acquireExtensionLedgerLease({ file: longName, holderId: 'node-a' }),
      (error: unknown) =>
        error instanceof NovaError &&
        /could not be written/.test(error.message) &&
        error.context?.file === longName,
    );

    const exhausted = join(dir, 'exhausted.lease');
    writeFileSync(
      exhausted,
      JSON.stringify({ schema: 1, token: Number.MAX_SAFE_INTEGER, holder: null }),
      'utf8',
    );
    assert.throws(
      () => acquireExtensionLedgerLease({ file: exhausted, holderId: 'node-a' }),
      (error: unknown) =>
        error instanceof NovaError && /token exhausted/.test(error.message),
    );
  });
});

test('withExtensionLedgerLease runs under the lease and fences competing callers', () => {
  withDir((dir) => {
    const lease = join(dir, 'scoped.lease');
    const outcome = withExtensionLedgerLease(
      {
        file: lease,
        holderId: 'node-a',
        leaseMs: 1_000,
        now: () => 2_000,
        lockTimeoutMs: 500,
        lockStaleMs: 5_000,
        errorCode: 'E_EXTENSION_RELEASE_STORE_FAILED',
        label: 'scoped ledger',
      },
      (grant) => {
        assert.equal(grant.token, 1);
        assert.equal(describeExtensionLedgerLease(lease, 2_000).holder?.id, 'node-a');
        return 'done';
      },
    );
    assert.equal(outcome, 'done');
    assert.deepEqual(readExtensionLedgerLease(lease), {
      schema: EXTENSION_LEDGER_LEASE_SCHEMA,
      token: 1,
      holder: null,
    });

    const held = acquireExtensionLedgerLease({
      file: lease,
      holderId: 'node-b',
      leaseMs: 1_000,
      now: () => 2_100,
    });
    assert.equal(held.acquired, true);
    assert.throws(
      () =>
        withExtensionLedgerLease(
          {
            file: lease,
            holderId: 'node-a',
            leaseMs: 1_000,
            now: () => 2_200,
            label: 'scoped ledger',
          },
          () => 'never',
        ),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_NOT_LEADER' &&
        error.context?.holderId === 'node-b' &&
        error.context?.token === 2 &&
        error.context?.remainingMs === 900 &&
        /scoped ledger lease/.test(error.message),
    );

    const holder = readExtensionLedgerLease(lease).holder;
    assert.equal(holder?.id, 'node-b');
    assert.equal(
      releaseExtensionLedgerLease({ file: lease, holderId: 'node-b', token: 2 }),
      true,
    );
    assert.throws(
      () =>
        withExtensionLedgerLease(
          { file: lease, holderId: 'node-c', leaseMs: 1_000, now: () => 2_300 },
          () => {
            throw new Error('action failed');
          },
        ),
      /action failed/,
    );
    assert.equal(readExtensionLedgerLease(lease).holder, null);
    assert.equal(readExtensionLedgerLease(lease).token, 3);

    // Default clock and label apply when the caller omits them.
    const noClock = acquireExtensionLedgerLease({ file: lease, holderId: 'node-d', leaseMs: 1_000 });
    assert.equal(noClock.acquired, true);
    const noClockToken = noClock.acquired ? noClock.grant.token : 0;
    assert.equal(
      renewExtensionLedgerLease({ file: lease, holderId: 'node-d', token: noClockToken }) !== null,
      true,
    );
    assert.equal(
      releaseExtensionLedgerLease({ file: lease, holderId: 'node-d', token: noClockToken }),
      true,
    );
    const heldAgain = acquireExtensionLedgerLease({
      file: lease,
      holderId: 'node-e',
      leaseMs: 60_000,
    });
    assert.equal(heldAgain.acquired, true);
    assert.throws(
      () =>
        withExtensionLedgerLease(
          { file: lease, holderId: 'node-f', leaseMs: 60_000 },
          () => 'never',
        ),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_NOT_LEADER' &&
        /extension ledger lease/.test(error.message),
    );
    assert.equal(
      releaseExtensionLedgerLease({
        file: lease,
        holderId: 'node-e',
        token: heldAgain.acquired ? heldAgain.grant.token : 0,
      }),
      true,
    );
  });
});
