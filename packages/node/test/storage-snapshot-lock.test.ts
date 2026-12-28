import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  SNAPSHOT_LOCK_BODY_KEYS,
  SNAPSHOT_LOCK_MAX_SECONDS,
  isSnapshotLocked,
  nextSnapshotLockUntil,
  parseSnapshotLockBody,
} from '../src/http/storage-snapshot-lock.ts';

function code(expected: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === expected;
}

test('snapshot lock request validation covers the closed body shape', () => {
  assert.equal(SNAPSHOT_LOCK_MAX_SECONDS, 315_360_000);
  assert.deepEqual(SNAPSHOT_LOCK_BODY_KEYS, ['seconds']);
  assert.equal(Object.isFrozen(SNAPSHOT_LOCK_BODY_KEYS), true);

  assert.deepEqual(parseSnapshotLockBody({ seconds: 1 }), { seconds: 1 });
  assert.deepEqual(parseSnapshotLockBody({ seconds: SNAPSHOT_LOCK_MAX_SECONDS }), {
    seconds: SNAPSHOT_LOCK_MAX_SECONDS,
  });
  assert.equal(Object.isFrozen(parseSnapshotLockBody({ seconds: 60 })), true);

  const invalidBodies: unknown[] = [
    undefined,
    null,
    [],
    'seconds',
    7,
    {},
    { seconds: 0 },
    { seconds: -1 },
    { seconds: 1.5 },
    { seconds: '60' },
    { seconds: Number.MAX_SAFE_INTEGER + 1 },
    { seconds: SNAPSHOT_LOCK_MAX_SECONDS + 1 },
    { seconds: 60, extra: true },
    { seconds: 60, mode: 'governance' },
  ];
  for (const body of invalidBodies) {
    assert.throws(() => parseSnapshotLockBody(body), code('E_VALIDATION_FAILED'), String(body));
  }
});

test('snapshot lock deadlines only ever extend', () => {
  const now = Date.parse('2026-06-01T00:00:00.000Z');

  const first = nextSnapshotLockUntil(null, now, 3600);
  assert.deepEqual(first, {
    lockedUntil: '2026-06-01T01:00:00.000Z',
    extended: true,
  });
  assert.equal(Object.isFrozen(first), true);

  // A later request starting from an existing lock extends past it.
  const extended = nextSnapshotLockUntil('2026-06-01T01:00:00.000Z', now, 7200);
  assert.deepEqual(extended, {
    lockedUntil: '2026-06-01T02:00:00.000Z',
    extended: true,
  });

  // A shorter request keeps the existing deadline and reports no extension.
  const shorter = nextSnapshotLockUntil('2026-06-02T00:00:00.000Z', now, 60);
  assert.deepEqual(shorter, {
    lockedUntil: '2026-06-02T00:00:00.000Z',
    extended: false,
  });

  // An identical deadline is a no-op.
  const equal = nextSnapshotLockUntil('2026-06-01T01:00:00.000Z', now, 3600);
  assert.deepEqual(equal, {
    lockedUntil: '2026-06-01T01:00:00.000Z',
    extended: false,
  });

  // An expired lock is still extended because the new window starts at now.
  const expired = nextSnapshotLockUntil('2026-01-01T00:00:00.000Z', now, 60);
  assert.deepEqual(expired, {
    lockedUntil: '2026-06-01T00:01:00.000Z',
    extended: true,
  });
});

test('snapshot lock helpers reject malformed inputs and evaluate deadlines', () => {
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  assert.throws(() => nextSnapshotLockUntil(null, now, 0), code('E_VALIDATION_FAILED'));
  assert.throws(() => nextSnapshotLockUntil(null, now, 1.5), code('E_VALIDATION_FAILED'));
  assert.throws(() => nextSnapshotLockUntil(null, now, -5), code('E_VALIDATION_FAILED'));
  assert.throws(() => nextSnapshotLockUntil(null, Number.NaN, 60), code('E_VALIDATION_FAILED'));
  assert.throws(() => nextSnapshotLockUntil(null, Infinity, 60), code('E_VALIDATION_FAILED'));
  assert.throws(
    () => nextSnapshotLockUntil('not-a-timestamp', now, 60),
    code('E_VALIDATION_FAILED'),
  );

  assert.equal(isSnapshotLocked(null, now), false);
  assert.equal(isSnapshotLocked('2026-06-01T00:00:01.000Z', now), true);
  assert.equal(isSnapshotLocked('2026-06-01T00:00:00.000Z', now), false);
  assert.equal(isSnapshotLocked('2026-05-31T23:59:59.000Z', now), false);
  assert.throws(() => isSnapshotLocked('never', now), code('E_VALIDATION_FAILED'));
});
