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
  DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT,
  DEFAULT_SNAPSHOT_TICK_INTERVAL_MS,
  MAX_SNAPSHOT_INTERVAL_SECONDS,
  MAX_SNAPSHOT_KEEP_LAST,
  MAX_SNAPSHOT_MAX_AGE_SECONDS,
  MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS,
  MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT,
  MAX_SNAPSHOT_SCHEDULE_JOBS,
  MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE,
  MAX_SNAPSHOT_SCHEDULES,
  MAX_SNAPSHOT_TICK_INTERVAL_MS,
  MIN_SNAPSHOT_INTERVAL_SECONDS,
  MIN_SNAPSHOT_MAX_AGE_SECONDS,
  MIN_SNAPSHOT_TICK_INTERVAL_MS,
  SNAPSHOT_SCHEDULES_FILE,
  SNAPSHOT_SCHEDULES_SCHEMA,
  SNAPSHOT_SCHEDULE_JOB_TRIGGERS,
  SnapshotScheduleCatalog,
  applySnapshotRetention,
  describeSnapshotScheduleFailure,
  parseSnapshotRetentionBody,
  parseSnapshotScheduleCreateBody,
  parseSnapshotScheduleJobsQuery,
  parseSnapshotSchedulesOptions,
  selectSnapshotRetention,
  type SnapshotRetentionTarget,
  type SnapshotSchedule,
  type SnapshotScheduleJob,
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

function rawState(schedules: unknown[], nextSequence = 2, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: SNAPSHOT_SCHEDULES_SCHEMA,
    nextSequence,
    nextJobSequence: 1,
    schedules,
    jobs: [],
    ...extra,
  };
}

function rawStateV1(schedules: unknown[], nextSequence = 2): Record<string, unknown> {
  return {
    schema: 1,
    nextSequence,
    schedules,
  };
}

function rawJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobId: 'j1',
    scheduleId: 'c1',
    tenant: 'acme',
    table: 'orders',
    trigger: 'schedule',
    attempt: 1,
    retryOf: null,
    status: 'captured',
    snapshotId: 's1',
    error: null,
    startedAt: BASE_ISO,
    finishedAt: BASE_ISO,
    ...overrides,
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
    const capturedJob = catalog.getJob('acme', 'j1');
    assert.ok(capturedJob !== null);
    assert.deepEqual(capturedJob, {
      jobId: 'j1',
      scheduleId: 'c1',
      tenant: 'acme',
      table: 'orders',
      trigger: 'schedule',
      attempt: 1,
      retryOf: null,
      status: 'captured',
      snapshotId: 's7',
      error: null,
      startedAt: new Date(runAt).toISOString(),
      finishedAt: new Date(runAt).toISOString(),
    });
    assert.equal(catalog.getJob('acme', 'j2')?.status, 'failed');
    assert.equal(catalog.getJob('acme', 'j2')?.error, 'E_SNAPSHOT_WRITE_FAILED: down');
    assert.equal(catalog.getJob('acme', 'j2')?.snapshotId, null);
    assert.equal(catalog.getJob('beta', 'j1'), null);
    assert.equal(catalog.getJob('acme', 'bad'), null);
    assert.deepEqual(catalog.listJobs('acme', 'c1').map((job) => job.jobId), ['j1']);
    assert.deepEqual(catalog.listJobs('beta', 'c1'), []);

    const reloaded = new SnapshotScheduleCatalog({ file });
    assert.equal(reloaded.get('acme', 'c1')?.lastStatus, 'captured');
    assert.equal(reloaded.get('acme', 'c1')?.lastSnapshotId, 's7');
    assert.equal(reloaded.get('acme', 'c2')?.lastStatus, 'failed');
    assert.deepEqual(reloaded.listJobs('acme', 'c1').map((job) => job.jobId), ['j1']);
    assert.equal(reloaded.getJob('acme', 'j2')?.status, 'failed');
    assert.equal(reloaded.nextScheduleId().scheduleId, 'c3');
    assert.deepEqual(
      reloaded.remove('beta', 'c1'),
      null,
    );
    const removed = reloaded.remove('acme', 'c1');
    assert.equal(removed?.scheduleId, 'c1');
    assert.equal(reloaded.get('acme', 'c1'), null);
    assert.equal(reloaded.getJob('acme', 'j1'), null);
    assert.equal(reloaded.remove('acme', 'c1'), null);
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(persisted['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    assert.equal((persisted['schedules'] as unknown[]).length, 1);
    assert.equal(persisted['nextJobSequence'], 3);
    assert.equal((persisted['jobs'] as unknown[]).length, 1);
    assert.equal((persisted['jobs'] as Record<string, unknown>[])[0]!['jobId'], 'j2');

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
    expectCorrupt({ ...rawState([]), schema: 3 });
    expectCorrupt({ ...rawState([]), schema: '1' });
    expectCorrupt({ ...rawStateV1([]), jobs: [] });
    expectCorrupt({ ...rawStateV1([]), nextJobSequence: 1 });
    expectCorrupt({ ...rawState([]), nextJobSequence: 0 });
    expectCorrupt({ ...rawState([]), nextJobSequence: 1.5 });
    expectCorrupt({ ...rawState([]), nextJobSequence: '2' });
    expectCorrupt({ ...rawState([]), jobs: {} });
    expectCorrupt(rawState([rawPending()], 2, {
      jobs: Array.from({ length: MAX_SNAPSHOT_SCHEDULE_JOBS + 1 }, () => null),
    }));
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

    const jobDoc = (jobs: unknown[], overrides: Record<string, unknown> = {}): unknown =>
      rawState([rawPending()], 2, { nextJobSequence: 3, jobs, ...overrides });
    expectCorrupt(jobDoc([null]));
    expectCorrupt(jobDoc([rawJob({ extra: true })]));
    expectCorrupt(jobDoc([rawJob({ jobId: 'x1' })]));
    expectCorrupt(jobDoc([rawJob({ jobId: 'j3' })]));
    expectCorrupt(jobDoc([rawJob(), rawJob()]));
    expectCorrupt(jobDoc([rawJob({ scheduleId: 'x1' })]));
    expectCorrupt(jobDoc([rawJob({ scheduleId: 'c2' })], { nextSequence: 3 }));
    expectCorrupt(jobDoc([rawJob({ tenant: '' })]));
    expectCorrupt(jobDoc([rawJob({ tenant: 't'.repeat(65) })]));
    expectCorrupt(jobDoc([rawJob({ tenant: 'beta' })]));
    expectCorrupt(jobDoc([rawJob({ table: '' })]));
    expectCorrupt(jobDoc([rawJob({ table: 't'.repeat(257) })]));
    expectCorrupt(jobDoc([rawJob({ table: 'invoices' })]));
    expectCorrupt(jobDoc([rawJob({ trigger: 'timer' })]));
    expectCorrupt(jobDoc([rawJob({ attempt: 0 })]));
    expectCorrupt(jobDoc([rawJob({ attempt: MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS + 1 })]));
    expectCorrupt(jobDoc([rawJob({ attempt: 1.5 })]));
    expectCorrupt(jobDoc([rawJob({ retryOf: 'x1' })]));
    expectCorrupt(jobDoc([rawJob({ retryOf: 5 })]));
    expectCorrupt(jobDoc([rawJob({ trigger: 'retry', attempt: 2 })]));
    expectCorrupt(jobDoc([rawJob({ trigger: 'retry', attempt: 1, retryOf: 'j1' })]));
    expectCorrupt(jobDoc([rawJob({ trigger: 'retry', attempt: 2, retryOf: 'j1' })]));
    expectCorrupt(jobDoc([rawJob({ attempt: 2 })]));
    expectCorrupt(jobDoc([rawJob({ retryOf: 'j9' })]));
    expectCorrupt(jobDoc([rawJob({ status: 'pending' })]));
    expectCorrupt(jobDoc([rawJob({ snapshotId: 'x', status: 'captured' })]));
    expectCorrupt(jobDoc([rawJob({ status: 'failed', snapshotId: 's1', error: 'boom' })]));
    expectCorrupt(jobDoc([rawJob({ status: 'captured', snapshotId: null })]));
    expectCorrupt(jobDoc([rawJob({ status: 'captured', error: 'boom' })]));
    expectCorrupt(jobDoc([rawJob({ status: 'captured', snapshotId: null, error: 'boom' })]));
    expectCorrupt(jobDoc([rawJob({ error: '' })]));
    expectCorrupt(jobDoc([rawJob({ error: 'x'.repeat(1025) })]));
    expectCorrupt(jobDoc([rawJob({ error: 5 })]));
    expectCorrupt(jobDoc([rawJob({ startedAt: 'soon' })]));
    expectCorrupt(jobDoc([rawJob({ finishedAt: 'soon' })]));
    expectCorrupt(jobDoc([rawJob({ finishedAt: iso(-1) })]));
    expectCorrupt(jobDoc([rawJob({ startedAt: iso(-1) })]));
    expectCorrupt(
      jobDoc(Array.from({ length: MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE + 1 }, (_, index) =>
        rawJob({ jobId: `j${index + 1}`, startedAt: iso(0), finishedAt: iso(0) }),
      ), { nextJobSequence: MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE + 2 }),
    );

    writeFileSync(file, JSON.stringify(rawStateV1([rawPending()])));
    const migrated = new SnapshotScheduleCatalog({ file });
    assert.equal(migrated.get('acme', 'c1')?.lastStatus, 'pending');
    assert.equal(migrated.getJob('acme', 'j1'), null);
    migrated.recordRun('acme', 'c1', BASE_MS, { snapshotId: 's1' });
    assert.equal(migrated.getJob('acme', 'j1')?.snapshotId, 's1');
    const migratedDoc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(migratedDoc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);

    const retryDoc = jobDoc([
      rawJob(),
      rawJob({ jobId: 'j2', trigger: 'retry', attempt: 2, retryOf: 'j1', status: 'failed', snapshotId: null, error: 'down' }),
    ]);
    writeFileSync(file, JSON.stringify(retryDoc));
    const retryLoaded = new SnapshotScheduleCatalog({ file });
    assert.deepEqual(retryLoaded.listJobs('acme', 'c1').map((job) => job.jobId), ['j2', 'j1']);
    assert.equal(retryLoaded.getJob('acme', 'j2')?.retryOf, 'j1');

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

test('parseSnapshotScheduleJobsQuery resolves limit and rejects unsupported input', () => {
  const parse = (query: string): { readonly limit: number } =>
    parseSnapshotScheduleJobsQuery(
      new URL(`https://novadb.test/snapshots/schedules/c1/jobs${query}`),
    );
  assert.deepEqual(parse(''), { limit: DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT });
  assert.deepEqual(parse('?limit=1'), { limit: 1 });
  assert.deepEqual(parse(`?limit=${MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT}`), {
    limit: MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT,
  });
  for (const query of [
    '?limit=0',
    `?limit=${MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT + 1}`,
    '?limit=-1',
    '?limit=1.5',
    '?limit=abc',
    '?limit=99999999999999999999',
    '?status=failed',
    '?limit=5&extra=1',
  ]) {
    expectSyncError(() => parse(query), 'E_VALIDATION_FAILED', 400);
  }
});

test('SnapshotScheduleCatalog records durable job chains and retries', () => {
  const catalog = new SnapshotScheduleCatalog();
  catalog.add(scheduleRecord());
  assert.deepEqual(
    {
      schedule: catalog.recordJobRun(
        'acme',
        'c1',
        BASE_MS + 60_000,
        { error: 'E_SNAPSHOT_WRITE_FAILED: down' },
        { trigger: 'manual', finishedAtMs: BASE_MS + 61_000 },
      ).schedule === null,
      job: null,
    },
    { schedule: false, job: null },
  );
  const failed = catalog.getJob('acme', 'j1');
  assert.ok(failed !== null);
  assert.deepEqual(failed, {
    jobId: 'j1',
    scheduleId: 'c1',
    tenant: 'acme',
    table: 'orders',
    trigger: 'manual',
    attempt: 1,
    retryOf: null,
    status: 'failed',
    snapshotId: null,
    error: 'E_SNAPSHOT_WRITE_FAILED: down',
    startedAt: iso(60_000),
    finishedAt: iso(61_000),
  });
  assert.equal(catalog.get('acme', 'c1')?.nextRunAt, iso(120_000));
  assert.equal(catalog.get('acme', 'c1')?.lastStatus, 'failed');
  assert.deepEqual(
    catalog.recordJobRun('beta', 'c1', BASE_MS + 60_000, { snapshotId: 's1' }, { trigger: 'manual' }),
    { schedule: null, job: null },
  );
  expectSyncError(
    () =>
      catalog.recordJobRun('acme', 'c1', BASE_MS + 60_000, { snapshotId: 's1' }, {
        trigger: 'timer' as never,
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () =>
      catalog.recordJobRun('acme', 'c1', BASE_MS + 60_000, { snapshotId: 's1' }, {
        trigger: 'manual',
        finishedAtMs: Number.NaN,
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () =>
      catalog.recordJobRun('acme', 'c1', BASE_MS + 60_000, { snapshotId: 's1' }, {
        trigger: 'manual',
        finishedAtMs: BASE_MS + 59_999,
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () =>
      catalog.recordJobRun('acme', 'c1', BASE_MS + 60_000, { snapshotId: 's1' }, {
        trigger: 'manual',
        retryOf: 'j1',
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () =>
      catalog.recordJobRun('acme', 'c1', BASE_MS + 60_000, { snapshotId: 's1' }, {
        trigger: 'retry',
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () =>
      catalog.recordJobRun('acme', 'c1', BASE_MS + 60_000, { snapshotId: 's1' }, {
        trigger: 'retry',
        retryOf: 'bad',
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () =>
      catalog.recordJobRun('acme', 'c1', BASE_MS + 60_000, { snapshotId: 's1' }, {
        trigger: 'retry',
        retryOf: 'j9',
      }),
    'E_NOT_FOUND',
    404,
  );

  const capturedRun = catalog.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 120_000,
    { snapshotId: 's1' },
    { trigger: 'manual' },
  );
  assert.equal(capturedRun.job?.jobId, 'j2');
  assert.equal(capturedRun.schedule?.nextRunAt, iso(180_000));
  expectSyncError(
    () => catalog.requireRetryableJob('beta', 'c1', 'j1'),
    'E_NOT_FOUND',
    404,
  );
  expectSyncError(
    () => catalog.requireRetryableJob('acme', 'c1', 'j9'),
    'E_NOT_FOUND',
    404,
  );
  expectSyncError(
    () => catalog.requireRetryableJob('acme', 'c1', 'j2'),
    'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE',
    409,
  );
  assert.equal(catalog.requireRetryableJob('acme', 'c1', 'j1').jobId, 'j1');

  const retried = catalog.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 180_000,
    { error: 'still down' },
    { trigger: 'retry', retryOf: 'j1' },
  );
  assert.equal(retried.job?.jobId, 'j3');
  assert.equal(retried.job?.attempt, 2);
  assert.equal(retried.job?.retryOf, 'j1');
  assert.equal(retried.job?.trigger, 'retry');
  assert.equal(retried.schedule?.nextRunAt, iso(180_000));
  assert.equal(retried.schedule?.lastRunAt, iso(120_000));
  assert.equal(retried.schedule?.lastStatus, 'captured');
  expectSyncError(
    () => catalog.requireRetryableJob('acme', 'c1', 'j1'),
    'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE',
    409,
  );

  let parent = 'j3';
  for (let attempt = 3; attempt <= MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS; attempt += 1) {
    const chained = catalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 180_000,
      { error: 'still down' },
      { trigger: 'retry', retryOf: parent },
    );
    assert.equal(chained.job?.attempt, attempt);
    assert.equal(chained.job?.retryOf, parent);
    parent = chained.job!.jobId;
  }
  expectSyncError(
    () => catalog.requireRetryableJob('acme', 'c1', parent),
    'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE',
    409,
  );
  expectSyncError(
    () =>
      catalog.recordJobRun(
        'acme',
        'c1',
        BASE_MS + 180_000,
        { error: 'still down' },
        { trigger: 'retry', retryOf: parent },
      ),
    'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE',
    409,
  );

  const listed: readonly SnapshotScheduleJob[] = catalog.listJobs('acme', 'c1', { limit: 2 });
  assert.deepEqual(listed.map((job) => job.jobId), ['j11', 'j10']);
  assert.equal(catalog.listJobs('acme', 'c1').length, 11);
  assert.deepEqual(catalog.listJobs('beta', 'c1'), []);
  for (const limit of [0, MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT + 1, 1.5, '5']) {
    expectSyncError(
      () => catalog.listJobs('acme', 'c1', { limit: limit as never }),
      'E_VALIDATION_FAILED',
      400,
    );
  }
});

test('SnapshotScheduleCatalog bounds job ledgers per schedule and globally', () => {
  const perSchedule = new SnapshotScheduleCatalog();
  perSchedule.add(scheduleRecord());
  for (let index = 1; index <= MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE + 5; index += 1) {
    perSchedule.recordJobRun(
      'acme',
      'c1',
      BASE_MS + index * 60_000,
      { snapshotId: `s${index}` },
      { trigger: 'manual' },
    );
  }
  assert.equal(perSchedule.getJob('acme', 'j1'), null);
  assert.equal(perSchedule.getJob('acme', 'j5'), null);
  assert.equal(perSchedule.getJob('acme', 'j6')?.snapshotId, 's6');
  const trimmed = perSchedule.listJobs('acme', 'c1');
  assert.equal(trimmed.length, MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE);
  assert.equal(trimmed[0]?.jobId, `j${MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE + 5}`);
  const next = perSchedule.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 30 * 60_000,
    { snapshotId: 's30' },
    { trigger: 'manual' },
  );
  assert.equal(next.job?.jobId, `j${MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE + 6}`);

  const global = new SnapshotScheduleCatalog();
  const scheduleCount = Math.ceil(MAX_SNAPSHOT_SCHEDULE_JOBS / MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE) + 1;
  for (let index = 1; index <= scheduleCount; index += 1) {
    global.add(
      scheduleRecord({
        scheduleId: `c${index}`,
        nextRunAt: iso(index * 60_000),
      }),
    );
  }
  let ordinal = 0;
  for (let scheduleIndex = 1; scheduleIndex <= scheduleCount; scheduleIndex += 1) {
    for (let run = 1; run <= MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE; run += 1) {
      ordinal += 1;
      global.recordJobRun(
        'acme',
        `c${scheduleIndex}`,
        BASE_MS + run * 60_000,
        { error: 'down' },
        { trigger: 'schedule' },
      );
    }
  }
  const evicted = ordinal - MAX_SNAPSHOT_SCHEDULE_JOBS;
  assert.ok(evicted > 0);
  assert.equal(global.getJob('acme', `j${evicted}`), null);
  assert.equal(global.getJob('acme', `j${evicted + 1}`)?.jobId, `j${evicted + 1}`);
  assert.equal(global.getJob('acme', `j${ordinal}`)?.jobId, `j${ordinal}`);
  assert.deepEqual(global.listJobs('acme', 'c1'), []);
  const secondScheduleJobs = global.listJobs('acme', 'c2');
  assert.equal(
    secondScheduleJobs.length,
    MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE * 2 - evicted,
  );
  assert.equal(secondScheduleJobs[secondScheduleJobs.length - 1]?.jobId, `j${evicted + 1}`);
});

test('SnapshotScheduleCatalog rolls back job ledger mutations when persistence fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-job-rollback-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const catalog = new SnapshotScheduleCatalog({ file });
    catalog.add(scheduleRecord());
    catalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 60_000,
      { error: 'down' },
      { trigger: 'schedule' },
    );
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () =>
        catalog.recordJobRun(
          'acme',
          'c1',
          BASE_MS + 120_000,
          { snapshotId: 's1' },
          { trigger: 'retry', retryOf: 'j1' },
        ),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(catalog.getJob('acme', 'j2'), null);
    assert.equal(catalog.get('acme', 'c1')?.lastStatus, 'failed');
    assert.equal(catalog.get('acme', 'c1')?.lastRunAt, iso(60_000));
    assert.equal(catalog.requireRetryableJob('acme', 'c1', 'j1').jobId, 'j1');
    expectSyncError(
      () => catalog.remove('acme', 'c1'),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.ok(catalog.get('acme', 'c1') !== null);
    assert.ok(catalog.getJob('acme', 'j1') !== null);
    expectSyncError(
      () =>
        catalog.recordJobRun(
          'acme',
          'c1',
          BASE_MS + 180_000,
          { snapshotId: 's1' },
          { trigger: 'manual' },
        ),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(catalog.getJob('acme', `j${2}`), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
