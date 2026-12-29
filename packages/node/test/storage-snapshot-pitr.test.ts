import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { StoredItem } from '@agentix-e/novadb-specs';
import { NovaError } from '../src/errors.ts';
import {
  assertSnapshotPitrTarget,
  describeSnapshotPitrFailure,
  parseSnapshotRestoreBody,
  planSnapshotPointInTime,
} from '../src/http/storage-snapshot-pitr.ts';
import type { WalRecord } from '../src/store/wal.ts';

function expectSyncError(fn: () => unknown, code: string, status?: number): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

function item(pk: string, value: number, version = 1, lsn = 1): StoredItem {
  return { key: { partitionKey: pk }, value: { n: value }, version, lsn };
}

function record(lsn: number, mutations: WalRecord['mutations']): WalRecord {
  return { lsn, epoch: 'epoch-1', mutations };
}

test('parseSnapshotRestoreBody accepts an optional target LSN and rejects malformed input', () => {
  assert.deepEqual(parseSnapshotRestoreBody(undefined), { targetLsn: null });
  assert.deepEqual(parseSnapshotRestoreBody({}), { targetLsn: null });
  assert.deepEqual(parseSnapshotRestoreBody({ targetLsn: null }), { targetLsn: null });
  assert.deepEqual(parseSnapshotRestoreBody({ targetLsn: 0 }), { targetLsn: 0 });
  assert.deepEqual(parseSnapshotRestoreBody({ targetLsn: 42 }), { targetLsn: 42 });
  const invalidInputs: unknown[] = [
    null,
    [],
    '5',
    { extra: 1 },
    { targetLsn: -1 },
    { targetLsn: 1.5 },
    { targetLsn: '5' },
    { targetLsn: Number.NaN },
    { targetLsn: Number.POSITIVE_INFINITY },
    { targetLsn: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const input of invalidInputs) {
    expectSyncError(() => parseSnapshotRestoreBody(input), 'E_VALIDATION_FAILED', 400);
  }
});

test('assertSnapshotPitrTarget enforces snapshot and applied bounds', () => {
  assertSnapshotPitrTarget(5, 5, 5);
  assertSnapshotPitrTarget(5, 3, 8);
  for (const [targetLsn, snapshotLsn, currentLsn] of [
    [2, 3, 8],
    [9, 3, 8],
    [3.5, 3, 8],
    [Number.NaN, 3, 8],
  ] as const) {
    expectSyncError(
      () => assertSnapshotPitrTarget(targetLsn, snapshotLsn, currentLsn),
      'E_SNAPSHOT_PITR_TARGET_INVALID',
      409,
    );
  }
});

test('planSnapshotPointInTime replays matching mutations and ignores others', () => {
  const entries = [item('a', 1, 1, 2), item('b', 2, 1, 2)];
  const records: WalRecord[] = [
    record(2, [
      {
        type: 'PUT_ITEM',
        tenant: 'acme',
        table: 'orders',
        key: { partitionKey: 'a' },
        value: { n: 999 },
        version: 9,
      },
    ]),
    record(3, [
      {
        type: 'PUT_ITEM',
        tenant: 'acme',
        table: 'orders',
        key: { partitionKey: 'a' },
        value: { n: 10 },
        version: 2,
      },
      {
        type: 'PUT_ITEM',
        tenant: 'beta',
        table: 'orders',
        key: { partitionKey: 'a' },
        value: { n: 77 },
        version: 2,
      },
      {
        type: 'PUT_ITEM',
        tenant: 'acme',
        table: 'invoices',
        key: { partitionKey: 'x' },
        value: { n: 77 },
        version: 2,
      },
      {
        type: 'DELETE_ITEM',
        tenant: 'acme',
        table: 'orders',
        key: { partitionKey: 'b' },
        version: 2,
      },
      {
        type: 'DELETE_ITEM',
        tenant: 'beta',
        table: 'orders',
        key: { partitionKey: 'a' },
        version: 2,
      },
      { type: 'UPDATE_TABLE', tenant: 'acme', table: { name: 'orders' } as never },
    ]),
    record(4, [
      {
        type: 'DELETE_ITEM',
        tenant: 'acme',
        table: 'orders',
        key: { partitionKey: 'missing' },
        version: 3,
      },
      {
        type: 'PUT_ITEM',
        tenant: 'acme',
        table: 'orders',
        key: { partitionKey: 'c' },
        value: { n: 30 },
        version: 3,
      },
    ]),
    record(5, [
      {
        type: 'PUT_ITEM',
        tenant: 'acme',
        table: 'orders',
        key: { partitionKey: 'd' },
        value: { n: 40 },
        version: 4,
      },
    ]),
  ];
  const plan = planSnapshotPointInTime(entries, records, 'acme', 'orders', 2, 4);
  assert.deepEqual(plan.entries, [
    { key: { partitionKey: 'a' }, value: { n: 10 }, version: 2, lsn: 3 },
    { key: { partitionKey: 'c' }, value: { n: 30 }, version: 3, lsn: 4 },
  ]);
  assert.equal(plan.replayedRecords, 2);
  assert.equal(plan.appliedMutations, 4);
  assert.deepEqual(entries[0]!.value, { n: 1 });
  const same = planSnapshotPointInTime(entries, records, 'acme', 'orders', 2, 2);
  assert.deepEqual(same.entries, entries);
  assert.equal(same.replayedRecords, 0);
  assert.equal(same.appliedMutations, 0);
  expectSyncError(
    () => planSnapshotPointInTime(entries, records, 'acme', 'orders', 2, 1),
    'E_SNAPSHOT_PITR_TARGET_INVALID',
    409,
  );
  expectSyncError(
    () => planSnapshotPointInTime(entries, records, 'acme', 'orders', -1, 1),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () => planSnapshotPointInTime(entries, records, 'acme', 'orders', 1.5, 2),
    'E_VALIDATION_FAILED',
    400,
  );
});

test('describeSnapshotPitrFailure wraps Error and non-Error causes', () => {
  const fromError = describeSnapshotPitrFailure(new Error('bad crc'));
  assert.equal(fromError.code, 'E_SNAPSHOT_READ_FAILED');
  assert.equal(fromError.status, 502);
  assert.match(fromError.message, /bad crc/);
  const fromString = describeSnapshotPitrFailure('raw-wal-failure');
  assert.match(fromString.message, /raw-wal-failure/);
});
