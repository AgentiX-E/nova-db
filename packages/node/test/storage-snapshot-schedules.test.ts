import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  SnapshotCatalog,
  type SnapshotDescriptor,
} from '../src/http/storage-snapshots.ts';
import {
  DEFAULT_SNAPSHOT_TICK_INTERVAL_MS,
  MAX_SNAPSHOT_INTERVAL_SECONDS,
  MAX_SNAPSHOT_KEEP_LAST,
  MAX_SNAPSHOT_MAX_AGE_SECONDS,
  MAX_SNAPSHOT_SCHEDULES,
  MAX_SNAPSHOT_TICK_INTERVAL_MS,
  MIN_SNAPSHOT_INTERVAL_SECONDS,
  MIN_SNAPSHOT_MAX_AGE_SECONDS,
  MIN_SNAPSHOT_TICK_INTERVAL_MS,
  SNAPSHOT_SCHEDULES_FILE,
  SNAPSHOT_SCHEDULES_SCHEMA,
  SnapshotScheduleCatalog,
  applySnapshotRetention,
  describeSnapshotScheduleFailure,
  parseSnapshotRetentionBody,
  parseSnapshotScheduleCreateBody,
  parseSnapshotSchedulesOptions,
  selectSnapshotRetention,
  type SnapshotRetentionTarget,
  type SnapshotSchedule,
} from '../src/http/storage-snapshot-schedules.ts';

const BASE_MS = Date.parse('2026-12-29T00:00:00.000Z');
const BASE_ISO = new Date(BASE_MS).toISOString();

function iso(offsetMs: number): string {
  return new Date(BASE_MS + offsetMs).toISOString();
}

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

function expectConfigError(fn: () => unknown, path: string): ConfigError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`);
    assert.equal(error.path, path);
    return error;
  }
  assert.fail(`expected ConfigError at ${path}`);
}

function scheduleRecord(overrides: Partial<SnapshotSchedule> = {}): SnapshotSchedule {
  return {
    scheduleId: 'c1',
    tenant: 'acme',
    table: 'orders',
    intervalSeconds: 60,
    retention: { keepLast: 2, maxAgeSeconds: null },
    createdAt: BASE_ISO,
    nextRunAt: iso(60_000),
    lastRunAt: null,
    lastSnapshotId: null,
    lastStatus: 'pending',
    lastError: null,
    ...overrides,
  };
}

function rawPending(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheduleId: 'c1',
    tenant: 'acme',
    table: 'orders',
    intervalSeconds: 60,
    retention: { keepLast: 2, maxAgeSeconds: null },
    createdAt: BASE_ISO,
    nextRunAt: iso(60_000),
    lastRunAt: null,
    lastSnapshotId: null,
    lastStatus: 'pending',
    lastError: null,
    ...overrides,
  };
}

function rawState(schedules: unknown[], nextSequence = 2): Record<string, unknown> {
  return {
    schema: SNAPSHOT_SCHEDULES_SCHEMA,
    nextSequence,
    schedules,
  };
}

function snapshotDescriptor(
  snapshotId: string,
  table: string,
  createdAt: string,
  lockedUntil: string | null = null,
): SnapshotDescriptor {
  return {
    snapshotId,
    tenant: 'acme',
    table,
    lsn: 1,
    revision: 1,
    location: 'memory://bucket/snapshots',
    backendId: 'mem',
    fencingToken: '1:1',
    compression: 'identity',
    encryption: 'none',
    chunking: 'fixed',
    parentSnapshotId: null,
    reusedChunks: 0,
    lockedUntil,
    chunks: [],
    bytes: 0,
    createdAt,
    retentionSeconds: 60,
  };
}

test('parseSnapshotScheduleCreateBody validates the closed request matrix', () => {
  const parsed = parseSnapshotScheduleCreateBody({
    table: 'orders',
    intervalSeconds: 60,
    retention: { keepLast: 2, maxAgeSeconds: 3600 },
  });
  assert.deepEqual(parsed, {
    table: 'orders',
    intervalSeconds: 60,
    retention: { keepLast: 2, maxAgeSeconds: 3600 },
  });
  assert.deepEqual(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: MIN_SNAPSHOT_INTERVAL_SECONDS,
      retention: { keepLast: 1 },
    }).retention,
    { keepLast: 1, maxAgeSeconds: null },
  );
  assert.deepEqual(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: MAX_SNAPSHOT_INTERVAL_SECONDS,
      retention: { keepLast: MAX_SNAPSHOT_KEEP_LAST, maxAgeSeconds: null },
    }).retention,
    { keepLast: MAX_SNAPSHOT_KEEP_LAST, maxAgeSeconds: null },
  );
  const invalidInputs: unknown[] = [
    undefined,
    null,
    [],
    'orders',
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, extra: true },
    { table: '', intervalSeconds: 60, retention: { keepLast: 1 } },
    { table: 't'.repeat(257), intervalSeconds: 60, retention: { keepLast: 1 } },
    { table: 7, intervalSeconds: 60, retention: { keepLast: 1 } },
    { table: 'orders', intervalSeconds: 0, retention: { keepLast: 1 } },
    { table: 'orders', intervalSeconds: 1.5, retention: { keepLast: 1 } },
    { table: 'orders', intervalSeconds: MAX_SNAPSHOT_INTERVAL_SECONDS + 1, retention: { keepLast: 1 } },
    { table: 'orders', intervalSeconds: '60', retention: { keepLast: 1 } },
    { table: 'orders', intervalSeconds: 60 },
    { table: 'orders', intervalSeconds: 60, retention: null },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1, extra: true } },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 0 } },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: MAX_SNAPSHOT_KEEP_LAST + 1 } },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1.5 } },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: '1' } },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1, maxAgeSeconds: 0 } },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1, maxAgeSeconds: MAX_SNAPSHOT_MAX_AGE_SECONDS + 1 },
    },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1, maxAgeSeconds: '60' } },
  ];
  for (const input of invalidInputs) {
    expectSyncError(
      () => parseSnapshotScheduleCreateBody(input),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  assert.equal(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1, maxAgeSeconds: MIN_SNAPSHOT_MAX_AGE_SECONDS },
    }).retention.maxAgeSeconds,
    MIN_SNAPSHOT_MAX_AGE_SECONDS,
  );
  assert.equal(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1, maxAgeSeconds: MAX_SNAPSHOT_MAX_AGE_SECONDS },
    }).retention.maxAgeSeconds,
    MAX_SNAPSHOT_MAX_AGE_SECONDS,
  );
});

test('parseSnapshotRetentionBody validates the closed retention request', () => {
  assert.deepEqual(
    parseSnapshotRetentionBody({
      table: 'orders',
      retention: { keepLast: 3, maxAgeSeconds: 120 },
    }),
    {
      table: 'orders',
      policy: { keepLast: 3, maxAgeSeconds: 120 },
    },
  );
  assert.equal(
    parseSnapshotRetentionBody({ table: 'orders', retention: { keepLast: 1 } }).policy.maxAgeSeconds,
    null,
  );
  const invalidInputs: unknown[] = [
    undefined,
    null,
    [],
    { table: 'orders' },
    { table: '', retention: { keepLast: 1 } },
    { table: 't'.repeat(257), retention: { keepLast: 1 } },
    { table: 'orders', retention: { keepLast: 1 }, extra: true },
    { table: 'orders', retention: { keepLast: 0 } },
  ];
  for (const input of invalidInputs) {
    expectSyncError(() => parseSnapshotRetentionBody(input), 'E_VALIDATION_FAILED', 400);
  }
});

test('parseSnapshotSchedulesOptions resolves defaults and validates bounds', () => {
  const defaults = parseSnapshotSchedulesOptions(undefined);
  assert.equal(typeof defaults.nowMs, 'function');
  assert.ok(Number.isFinite(defaults.nowMs()));
  assert.equal(defaults.autoTickMs, DEFAULT_SNAPSHOT_TICK_INTERVAL_MS);
  const empty = parseSnapshotSchedulesOptions({});
  assert.ok(Number.isFinite(empty.nowMs()));
  assert.equal(empty.autoTickMs, DEFAULT_SNAPSHOT_TICK_INTERVAL_MS);
  const fixed = (): number => BASE_MS;
  const custom = parseSnapshotSchedulesOptions({
    now: fixed,
    autoTickMs: MIN_SNAPSHOT_TICK_INTERVAL_MS,
  });
  assert.equal(custom.nowMs, fixed);
  assert.equal(custom.autoTickMs, MIN_SNAPSHOT_TICK_INTERVAL_MS);
  assert.equal(
    parseSnapshotSchedulesOptions({ autoTickMs: MAX_SNAPSHOT_TICK_INTERVAL_MS }).autoTickMs,
    MAX_SNAPSHOT_TICK_INTERVAL_MS,
  );
  assert.equal(parseSnapshotSchedulesOptions({ autoTickMs: null }).autoTickMs, null);
  expectConfigError(() => parseSnapshotSchedulesOptions(null), 'snapshotSchedules');
  expectConfigError(() => parseSnapshotSchedulesOptions([]), 'snapshotSchedules');
  expectConfigError(() => parseSnapshotSchedulesOptions('fast'), 'snapshotSchedules');
  expectConfigError(
    () => parseSnapshotSchedulesOptions({ unknown: true }),
    'snapshotSchedules',
  );
  expectConfigError(
    () => parseSnapshotSchedulesOptions({ now: 5 }),
    'snapshotSchedules.now',
  );
  for (const autoTickMs of [
    0,
    MIN_SNAPSHOT_TICK_INTERVAL_MS - 1,
    MAX_SNAPSHOT_TICK_INTERVAL_MS + 1,
    1.5,
    '100',
  ]) {
    expectConfigError(
      () => parseSnapshotSchedulesOptions({ autoTickMs }),
      'snapshotSchedules.autoTickMs',
    );
  }
});

test('selectSnapshotRetention keeps newest, applies age bounds and skips locked snapshots', () => {
  const nowMs = BASE_MS;
  const snapshots: SnapshotRetentionTarget[] = [
    { snapshotId: 's2', table: 'orders', createdAt: new Date(nowMs - 30_000).toISOString(), lockedUntil: null },
    { snapshotId: 's5', table: 'orders', createdAt: new Date(nowMs - 1_000).toISOString(), lockedUntil: null },
    { snapshotId: 's1', table: 'orders', createdAt: new Date(nowMs - 120_000).toISOString(), lockedUntil: null },
    { snapshotId: 's3', table: 'orders', createdAt: new Date(nowMs - 120_000).toISOString(), lockedUntil: new Date(nowMs - 1).toISOString() },
    { snapshotId: 's4', table: 'orders', createdAt: new Date(nowMs - 120_000).toISOString(), lockedUntil: new Date(nowMs + 60_000).toISOString() },
    { snapshotId: 's9', table: 'invoices', createdAt: new Date(nowMs - 999_000).toISOString(), lockedUntil: null },
  ];
  const bounded = selectSnapshotRetention(
    snapshots,
    'orders',
    { keepLast: 1, maxAgeSeconds: 60 },
    nowMs,
  );
  assert.deepEqual(bounded.deleted, ['s3', 's1']);
  assert.deepEqual(bounded.skippedLocked, ['s4']);
  const unbounded = selectSnapshotRetention(
    snapshots,
    'orders',
    { keepLast: 2, maxAgeSeconds: null },
    nowMs,
  );
  assert.deepEqual(unbounded.deleted, ['s3', 's2', 's1']);
  assert.deepEqual(unbounded.skippedLocked, []);
  const boundary = selectSnapshotRetention(
    [
      { snapshotId: 's2', table: 'orders', createdAt: iso(0), lockedUntil: null },
      { snapshotId: 's1', table: 'orders', createdAt: iso(-60_000), lockedUntil: iso(0) },
    ],
    'orders',
    { keepLast: 1, maxAgeSeconds: 60 },
    BASE_MS,
  );
  assert.deepEqual(boundary.deleted, ['s1']);
  assert.deepEqual(boundary.skippedLocked, []);
  expectSyncError(
    () => selectSnapshotRetention(snapshots, 'orders', { keepLast: 1, maxAgeSeconds: null }, Number.NaN),
    'E_VALIDATION_FAILED',
    400,
  );
});

test('applySnapshotRetention tombstones only the selected snapshots', () => {
  const catalog = new SnapshotCatalog();
  catalog.add(snapshotDescriptor('s1', 'orders', iso(-120_000)));
  catalog.add(snapshotDescriptor('s2', 'orders', iso(-60_000)));
  catalog.add(snapshotDescriptor('s3', 'orders', iso(-1_000)));
  catalog.add(snapshotDescriptor('s4', 'invoices', iso(-120_000)));
  const result = applySnapshotRetention(
    catalog,
    'acme',
    'orders',
    { keepLast: 1, maxAgeSeconds: null },
    BASE_MS,
  );
  assert.deepEqual(result.deleted, ['s2', 's1']);
  assert.deepEqual(result.skippedLocked, []);
  assert.equal(catalog.active('acme', 's1'), null);
  assert.equal(catalog.active('acme', 's2'), null);
  assert.ok(catalog.active('acme', 's3') !== null);
  assert.ok(catalog.active('acme', 's4') !== null);
});

test('SnapshotScheduleCatalog tracks identities, due runs and persistence', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const catalog = new SnapshotScheduleCatalog({ file });
    assert.deepEqual(catalog.nextScheduleId(), { scheduleId: 'c1', sequence: 1 });
    assert.deepEqual(catalog.nextScheduleId(), { scheduleId: 'c2', sequence: 2 });
    const first = scheduleRecord();
    const second = scheduleRecord({
      scheduleId: 'c2',
      intervalSeconds: 120,
      nextRunAt: iso(120_000),
    });
    catalog.add(second);
    catalog.add(first);
    assert.deepEqual(catalog.list('acme').map((schedule) => schedule.scheduleId), ['c1', 'c2']);
    assert.deepEqual(catalog.list('beta'), []);
    assert.equal(catalog.get('acme', 'c1')?.table, 'orders');
    assert.equal(catalog.get('beta', 'c1'), null);
    assert.equal(catalog.get('acme', 'x1'), null);
    assert.equal(catalog.get('acme', 'c99'), null);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(catalog.due(BASE_MS), []);
    assert.deepEqual(
      catalog.due(BASE_MS + 60_000).map((schedule) => schedule.scheduleId),
      ['c1'],
    );
    assert.deepEqual(
      catalog.due(BASE_MS + 120_000, 'beta'),
      [],
    );
    assert.deepEqual(
      catalog.due(BASE_MS + 120_000, 'acme').map((schedule) => schedule.scheduleId),
      ['c1', 'c2'],
    );
    expectSyncError(() => catalog.due(Number.NaN), 'E_VALIDATION_FAILED', 400);
    const runAt = BASE_MS + 60_000;
    const captured = catalog.recordRun('acme', 'c1', runAt, { snapshotId: 's7' });
    assert.ok(captured !== null);
    assert.equal(captured.lastStatus, 'captured');
    assert.equal(captured.lastSnapshotId, 's7');
    assert.equal(captured.lastError, null);
    assert.equal(captured.lastRunAt, new Date(runAt).toISOString());
    assert.equal(captured.nextRunAt, new Date(runAt + 60_000).toISOString());
    const failed = catalog.recordRun('acme', 'c2', runAt, { error: 'E_SNAPSHOT_WRITE_FAILED: down' });
    assert.ok(failed !== null);
    assert.equal(failed.lastStatus, 'failed');
    assert.equal(failed.lastSnapshotId, null);
    assert.equal(failed.lastError, 'E_SNAPSHOT_WRITE_FAILED: down');
    assert.equal(catalog.recordRun('acme', 'c99', runAt, { snapshotId: 's1' }), null);
    assert.equal(catalog.recordRun('beta', 'c1', runAt, { snapshotId: 's1' }), null);
    expectSyncError(
      () => catalog.recordRun('acme', 'c1', Number.NaN, { snapshotId: 's1' }),
      'E_VALIDATION_FAILED',
      400,
    );
    expectSyncError(
      () => catalog.recordRun('acme', 'c1', runAt, { snapshotId: 'bad' }),
      'E_VALIDATION_FAILED',
      400,
    );
    expectSyncError(
      () => catalog.recordRun('acme', 'c1', runAt, { error: '' }),
      'E_VALIDATION_FAILED',
      400,
    );
    expectSyncError(
      () => catalog.recordRun('acme', 'c1', runAt, { error: 'x'.repeat(1025) }),
      'E_VALIDATION_FAILED',
      400,
    );

    const reloaded = new SnapshotScheduleCatalog({ file });
    assert.equal(reloaded.get('acme', 'c1')?.lastStatus, 'captured');
    assert.equal(reloaded.get('acme', 'c1')?.lastSnapshotId, 's7');
    assert.equal(reloaded.get('acme', 'c2')?.lastStatus, 'failed');
    assert.equal(reloaded.nextScheduleId().scheduleId, 'c3');
    assert.deepEqual(
      reloaded.remove('beta', 'c1'),
      null,
    );
    const removed = reloaded.remove('acme', 'c1');
    assert.equal(removed?.scheduleId, 'c1');
    assert.equal(reloaded.get('acme', 'c1'), null);
    assert.equal(reloaded.remove('acme', 'c1'), null);
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(persisted['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    assert.equal((persisted['schedules'] as unknown[]).length, 1);

    const memory = new SnapshotScheduleCatalog();
    assert.equal(memory.list('acme').length, 0);
    memory.add(scheduleRecord());
    expectSyncError(
      () => memory.add(scheduleRecord()),
      'E_VALIDATION_FAILED',
      400,
    );
    expectSyncError(
      () => memory.add(scheduleRecord({ scheduleId: 'bad' })),
      'E_VALIDATION_FAILED',
      400,
    );
    const full = new SnapshotScheduleCatalog();
    for (let index = 1; index <= MAX_SNAPSHOT_SCHEDULES; index += 1) {
      full.add(
        scheduleRecord({
          scheduleId: `c${index}`,
          nextRunAt: iso(index * 60_000),
        }),
      );
    }
    expectSyncError(
      () => full.add(scheduleRecord({ scheduleId: `c${MAX_SNAPSHOT_SCHEDULES + 1}` })),
      'E_SNAPSHOT_SCHEDULE_LIMIT',
      409,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog rejects corrupt state and rolls back failed writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-corrupt-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const expectCorrupt = (doc: unknown): void => {
      writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    expectCorrupt('not json');
    expectCorrupt(null);
    expectCorrupt([]);
    expectCorrupt({ ...rawState([]), extra: true });
    expectCorrupt({ ...rawState([]), schema: 2 });
    expectCorrupt({ ...rawState([]), schema: '1' });
    expectCorrupt({ ...rawState([]), nextSequence: 0 });
    expectCorrupt({ ...rawState([]), nextSequence: 1.5 });
    expectCorrupt({ ...rawState([]), nextSequence: '2' });
    expectCorrupt({ ...rawState([]), schedules: {} });
    expectCorrupt(rawState(Array.from({ length: MAX_SNAPSHOT_SCHEDULES + 1 }, () => null)));
    expectCorrupt(rawState([null]));
    expectCorrupt(rawState(['x']));
    expectCorrupt(rawState([rawPending({ extra: true })]));
    expectCorrupt(rawState([rawPending({ scheduleId: 'x1' })]));
    expectCorrupt(rawState([rawPending({ scheduleId: 'c2' })], 2));
    expectCorrupt(rawState([rawPending(), rawPending()], 3));
    expectCorrupt(rawState([rawPending({ tenant: '' })]));
    expectCorrupt(rawState([rawPending({ tenant: 't'.repeat(65) })]));
    expectCorrupt(rawState([rawPending({ table: '' })]));
    expectCorrupt(rawState([rawPending({ table: 't'.repeat(257) })]));
    expectCorrupt(rawState([rawPending({ intervalSeconds: 0 })]));
    expectCorrupt(rawState([rawPending({ intervalSeconds: 1.5 })]));
    expectCorrupt(rawState([rawPending({ intervalSeconds: MAX_SNAPSHOT_INTERVAL_SECONDS + 1 })]));
    expectCorrupt(rawState([rawPending({ intervalSeconds: '60' })]));
    expectCorrupt(rawState([rawPending({ retention: null })]));
    expectCorrupt(rawState([rawPending({ retention: { keepLast: 1, extra: 1 } })]));
    expectCorrupt(rawState([rawPending({ retention: { keepLast: 0 } })]));
    expectCorrupt(rawState([rawPending({ retention: { keepLast: MAX_SNAPSHOT_KEEP_LAST + 1 } })]));
    expectCorrupt(rawState([rawPending({ retention: { keepLast: '1' } })]));
    expectCorrupt(rawState([rawPending({ retention: { keepLast: 1, maxAgeSeconds: 0 } })]));
    expectCorrupt(
      rawState([
        rawPending({
          retention: { keepLast: 1, maxAgeSeconds: MAX_SNAPSHOT_MAX_AGE_SECONDS + 1 },
        }),
      ]),
    );
    expectCorrupt(rawState([rawPending({ retention: { keepLast: 1, maxAgeSeconds: 'x' } })]));
    expectCorrupt(rawState([rawPending({ createdAt: 'soon' })]));
    expectCorrupt(rawState([rawPending({ nextRunAt: 'soon' })]));
    expectCorrupt(rawState([rawPending({ nextRunAt: iso(-1) })]));
    expectCorrupt(rawState([rawPending({ lastStatus: 'running' })]));
    expectCorrupt(rawState([rawPending({ lastStatus: 5 })]));
    expectCorrupt(rawState([rawPending({ lastRunAt: 'soon' })]));
    expectCorrupt(rawState([rawPending({ lastRunAt: 5 })]));
    expectCorrupt(rawState([rawPending({ lastSnapshotId: 'x' })]));
    expectCorrupt(rawState([rawPending({ lastSnapshotId: 5 })]));
    expectCorrupt(rawState([rawPending({ lastError: '' })]));
    expectCorrupt(rawState([rawPending({ lastError: 'x'.repeat(1025) })]));
    expectCorrupt(rawState([rawPending({ lastError: 5 })]));
    expectCorrupt(rawState([rawPending({ lastRunAt: iso(60_000) })]));
    expectCorrupt(rawState([rawPending({ lastSnapshotId: 's1' })]));
    expectCorrupt(rawState([rawPending({ lastError: 'boom' })]));
    expectCorrupt(
      rawState([
        rawPending({ lastStatus: 'captured', lastSnapshotId: 's1', lastRunAt: iso(60_000) }),
      ]),
    );
    expectCorrupt(
      rawState([
        rawPending({
          lastStatus: 'captured',
          lastSnapshotId: 's1',
          lastRunAt: iso(60_000),
          lastError: 'boom',
        }),
      ]),
    );
    expectCorrupt(
      rawState([rawPending({ lastStatus: 'captured', lastRunAt: iso(60_000) })]),
    );
    expectCorrupt(rawState([rawPending({ lastStatus: 'captured', lastSnapshotId: 's1' })]));
    expectCorrupt(rawState([rawPending({ lastStatus: 'failed', lastRunAt: iso(60_000) })]));
    expectCorrupt(
      rawState([
        rawPending({
          lastStatus: 'failed',
          lastRunAt: iso(60_000),
          lastError: 'boom',
          lastSnapshotId: 's1',
        }),
      ]),
    );
    expectCorrupt(
      rawState([
        rawPending({
          lastStatus: 'captured',
          lastSnapshotId: 's1',
          lastRunAt: iso(-60_000),
        }),
      ]),
    );
    expectCorrupt(
      rawState([
        rawPending({
          lastStatus: 'captured',
          lastSnapshotId: 's1',
          lastRunAt: iso(60_000),
          nextRunAt: iso(60_000),
          retention: { keepLast: 2 },
        }),
      ]),
    );

    const pendingDoc = rawState([rawPending()]);
    writeFileSync(file, JSON.stringify(pendingDoc));
    assert.equal(
      new SnapshotScheduleCatalog({ file }).get('acme', 'c1')?.lastStatus,
      'pending',
    );
    const capturedDoc = rawState([
      rawPending({
        lastStatus: 'captured',
        lastSnapshotId: 's1',
        lastRunAt: iso(60_000),
        nextRunAt: iso(120_000),
      }),
    ]);
    writeFileSync(file, JSON.stringify(capturedDoc));
    assert.equal(
      new SnapshotScheduleCatalog({ file }).get('acme', 'c1')?.lastSnapshotId,
      's1',
    );
    const failedDoc = rawState([
      rawPending({
        lastStatus: 'failed',
        lastRunAt: iso(60_000),
        nextRunAt: iso(120_000),
        lastError: 'boom',
      }),
    ]);
    writeFileSync(file, JSON.stringify(failedDoc));
    assert.equal(
      new SnapshotScheduleCatalog({ file }).get('acme', 'c1')?.lastError,
      'boom',
    );

    const directoryAsFile = mkdtempSync(join(tmpdir(), 'novadb-schedules-dir-'));
    try {
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file: directoryAsFile }),
        'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
        500,
      );
    } finally {
      rmSync(directoryAsFile, { recursive: true, force: true });
    }

    const broken = new SnapshotScheduleCatalog({
      file: join(root, 'missing-dir', 'state.json'),
    });
    expectSyncError(
      () => broken.add(scheduleRecord()),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(broken.get('acme', 'c1'), null);

    const rollbackRoot = mkdtempSync(join(tmpdir(), 'novadb-schedules-rollback-'));
    try {
      const rollbackFile = join(rollbackRoot, SNAPSHOT_SCHEDULES_FILE);
      const rollback = new SnapshotScheduleCatalog({ file: rollbackFile });
      rollback.add(scheduleRecord());
      rollback.add(scheduleRecord({ scheduleId: 'c2', nextRunAt: iso(120_000) }));
      rmSync(rollbackRoot, { recursive: true, force: true });
      expectSyncError(
        () => rollback.remove('acme', 'c1'),
        'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
        500,
      );
      assert.ok(rollback.get('acme', 'c1') !== null);
      expectSyncError(
        () => rollback.recordRun('acme', 'c1', BASE_MS + 60_000, { snapshotId: 's1' }),
        'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
        500,
      );
      assert.equal(rollback.get('acme', 'c1')?.lastStatus, 'pending');
      expectSyncError(
        () => rollback.add(scheduleRecord({ scheduleId: 'c3' })),
        'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
        500,
      );
      assert.equal(rollback.get('acme', 'c3'), null);
    } finally {
      rmSync(rollbackRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('describeSnapshotScheduleFailure normalizes errors and strings', () => {
  const nova = describeSnapshotScheduleFailure(
    new NovaError('E_SNAPSHOT_WRITE_FAILED', 'backend down'),
  );
  assert.deepEqual(nova, { code: 'E_SNAPSHOT_WRITE_FAILED', message: 'backend down' });
  assert.deepEqual(describeSnapshotScheduleFailure(new Error('boom')), {
    code: 'E_INTERNAL',
    message: 'boom',
  });
  assert.deepEqual(describeSnapshotScheduleFailure('weird'), {
    code: 'E_INTERNAL',
    message: 'weird',
  });
});
