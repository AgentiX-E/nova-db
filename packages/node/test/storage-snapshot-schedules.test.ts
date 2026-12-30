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
  DEFAULT_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
  DEFAULT_SNAPSHOT_SCHEDULE_CONCURRENCY_POLICY,
  DEFAULT_SNAPSHOT_SCHEDULE_FAILED_HISTORY_LIMIT,
  DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT,
  DEFAULT_SNAPSHOT_SCHEDULE_MISFIRE_POLICY,
  DEFAULT_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT,
  DEFAULT_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
  DEFAULT_SNAPSHOT_SCHEDULE_SUCCESSFUL_HISTORY_LIMIT,
  MAX_SNAPSHOT_SCHEDULE_NON_RETRYABLE_ERROR_CODES,
  MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS,
  MAX_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT,
  MIN_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT,
  DEFAULT_SNAPSHOT_TICK_INTERVAL_MS,
  MAX_SNAPSHOT_INTERVAL_SECONDS,
  MAX_SNAPSHOT_KEEP_LAST,
  MAX_SNAPSHOT_MAX_AGE_SECONDS,
  MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
  MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS,
  MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT,
  MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
  MAX_SNAPSHOT_SCHEDULE_JOBS,
  MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE,
  MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS,
  MAX_SNAPSHOT_SCHEDULE_RETRY_BASE_DELAY_SECONDS,
  MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_DELAY_SECONDS,
  MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_RETRIES,
  MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
  MAX_SNAPSHOT_SCHEDULES,
  MAX_SNAPSHOT_TICK_INTERVAL_MS,
  MIN_SNAPSHOT_INTERVAL_SECONDS,
  MIN_SNAPSHOT_MAX_AGE_SECONDS,
  MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
  MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
  MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
  MIN_SNAPSHOT_TICK_INTERVAL_MS,
  SNAPSHOT_SCHEDULES_FILE,
  SNAPSHOT_SCHEDULES_SCHEMA,
  SNAPSHOT_SCHEDULE_POLICY_CANCEL_REASON,
  SNAPSHOT_SCHEDULE_CONCURRENCY_POLICIES,
  SNAPSHOT_SCHEDULE_JOB_TRIGGERS,
  SNAPSHOT_SCHEDULE_MISFIRE_POLICIES,
  SNAPSHOT_SCHEDULE_PAUSE_REASONS,
  SNAPSHOT_SCHEDULE_PATCH_BODY_KEYS,
  SnapshotScheduleCatalog,
  applySnapshotRetention,
  describeSnapshotScheduleFailure,
  evaluateSnapshotScheduleActiveDeadline,
  evaluateSnapshotScheduleConcurrency,
  evaluateSnapshotScheduleMissedRuns,
  evaluateSnapshotScheduleStartingDeadline,
  isSnapshotScheduleRetryableFailure,
  parseSnapshotRetentionBody,
  parseSnapshotScheduleCreateBody,
  parseSnapshotSchedulePatchBody,
  parseSnapshotScheduleJobsQuery,
  parseSnapshotSchedulesOptions,
  selectSnapshotRetention,
  snapshotScheduleRetryDelayMs,
  type SnapshotRetentionTarget,
  type SnapshotSchedule,
  type SnapshotScheduleJob,
  type SnapshotScheduleRetryPolicy,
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
    retryPolicy: null,
    createdAt: BASE_ISO,
    nextRunAt: iso(60_000),
    lastRunAt: null,
    lastSnapshotId: null,
    lastStatus: 'pending',
    lastError: null,
    paused: false,
    successfulJobsHistoryLimit: 20,
    failedJobsHistoryLimit: 20,
    concurrencyPolicy: 'allow',
    startingDeadlineSeconds: null,
    activeDeadlineSeconds: null,
    misfirePolicy: 'skip',
    missedRunCount: 0,
    lastMissedAt: null,
    missedRunThreshold: null,
    pauseReason: null,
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
    retryPolicy: null,
    createdAt: BASE_ISO,
    nextRunAt: iso(60_000),
    lastRunAt: null,
    lastSnapshotId: null,
    lastStatus: 'pending',
    lastError: null,
    paused: false,
    successfulJobsHistoryLimit: 20,
    failedJobsHistoryLimit: 20,
    concurrencyPolicy: 'allow',
    startingDeadlineSeconds: null,
    activeDeadlineSeconds: null,
    misfirePolicy: 'skip',
    missedRunCount: 0,
    lastMissedAt: null,
    missedRunThreshold: null,
    pauseReason: null,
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

function stripRetryPolicyExtension(schedules: unknown[]): unknown[] {
  return schedules.map((schedule) => {
    if (typeof schedule !== 'object' || schedule === null) return schedule;
    const copy = { ...(schedule as Record<string, unknown>) };
    const policy = copy['retryPolicy'];
    if (typeof policy === 'object' && policy !== null && !Array.isArray(policy)) {
      const legacyPolicy = { ...(policy as Record<string, unknown>) };
      delete legacyPolicy['jitterPercent'];
      delete legacyPolicy['nonRetryableErrorCodes'];
      copy['retryPolicy'] = legacyPolicy;
    }
    delete copy['missedRunThreshold'];
    delete copy['pauseReason'];
    return copy;
  });
}

function stripRetrySuppressed(jobs: unknown[]): unknown[] {
  return jobs.map((job) => {
    if (typeof job !== 'object' || job === null) return job;
    const copy = { ...(job as Record<string, unknown>) };
    delete copy['retrySuppressed'];
    delete copy['scheduledFor'];
    delete copy['retryCancelledReason'];
    return copy;
  });
}

function rawStateV1(schedules: unknown[], nextSequence = 2): Record<string, unknown> {
  return {
    schema: 1,
    nextSequence,
    schedules: schedules.map((schedule) => {
      if (typeof schedule !== 'object' || schedule === null) return schedule;
      const copy = { ...(schedule as Record<string, unknown>) };
      delete copy['retryPolicy'];
      delete copy['paused'];
      delete copy['successfulJobsHistoryLimit'];
      delete copy['failedJobsHistoryLimit'];
      delete copy['concurrencyPolicy'];
      delete copy['startingDeadlineSeconds'];
      delete copy['activeDeadlineSeconds'];
      delete copy['misfirePolicy'];
      delete copy['missedRunCount'];
      delete copy['lastMissedAt'];
      delete copy['missedRunThreshold'];
      delete copy['pauseReason'];
      return copy;
    }),
  };
}

function rawJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const trigger = overrides['trigger'] ?? 'schedule';
  const scheduled = trigger === 'schedule' || trigger === 'catchup';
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
    scheduledFor: scheduled ? BASE_ISO : null,
    nextRetryAt: null,
    retryCancelledAt: null,
    retryCancelledReason: null,
    retrySuppressed: false,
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
    retryPolicy: null,
    paused: false,
    successfulJobsHistoryLimit: DEFAULT_SNAPSHOT_SCHEDULE_SUCCESSFUL_HISTORY_LIMIT,
    failedJobsHistoryLimit: DEFAULT_SNAPSHOT_SCHEDULE_FAILED_HISTORY_LIMIT,
    concurrencyPolicy: DEFAULT_SNAPSHOT_SCHEDULE_CONCURRENCY_POLICY,
    startingDeadlineSeconds: DEFAULT_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
    activeDeadlineSeconds: DEFAULT_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
    misfirePolicy: DEFAULT_SNAPSHOT_SCHEDULE_MISFIRE_POLICY,
    missedRunThreshold: null,
  });
  for (const policy of SNAPSHOT_SCHEDULE_MISFIRE_POLICIES) {
    assert.equal(
      parseSnapshotScheduleCreateBody({
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
        misfirePolicy: policy,
      }).misfirePolicy,
      policy,
    );
  }
  for (const deadline of [
    null,
    MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
    MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
  ]) {
    assert.equal(
      parseSnapshotScheduleCreateBody({
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
        startingDeadlineSeconds: deadline,
      }).startingDeadlineSeconds,
      deadline,
    );
  }
  for (const deadline of [
    null,
    MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
    MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
  ]) {
    assert.equal(
      parseSnapshotScheduleCreateBody({
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
        activeDeadlineSeconds: deadline,
      }).activeDeadlineSeconds,
      deadline,
    );
  }
  for (const policy of SNAPSHOT_SCHEDULE_CONCURRENCY_POLICIES) {
    assert.equal(
      parseSnapshotScheduleCreateBody({
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
        concurrencyPolicy: policy,
      }).concurrencyPolicy,
      policy,
    );
  }
  assert.equal(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      paused: true,
    }).paused,
    true,
  );
  const quotas = parseSnapshotScheduleCreateBody({
    table: 'orders',
    intervalSeconds: 60,
    retention: { keepLast: 1 },
    successfulJobsHistoryLimit: MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
    failedJobsHistoryLimit: MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
  });
  assert.equal(quotas.successfulJobsHistoryLimit, MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT);
  assert.equal(quotas.failedJobsHistoryLimit, MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT);
  const minQuotas = parseSnapshotScheduleCreateBody({
    table: 'orders',
    intervalSeconds: 60,
    retention: { keepLast: 1 },
    successfulJobsHistoryLimit: MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
    failedJobsHistoryLimit: MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
  });
  assert.equal(minQuotas.successfulJobsHistoryLimit, MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT);
  assert.equal(minQuotas.failedJobsHistoryLimit, MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT);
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
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, paused: 'yes' },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, paused: 1 },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      successfulJobsHistoryLimit: -1,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      successfulJobsHistoryLimit: MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT + 1,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      successfulJobsHistoryLimit: 1.5,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      successfulJobsHistoryLimit: '2',
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      failedJobsHistoryLimit: -1,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      failedJobsHistoryLimit: MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT + 1,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      failedJobsHistoryLimit: true,
    },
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
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, retryPolicy: 'x' },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, retryPolicy: { maxRetries: 0 } },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 10, baseDelaySeconds: 1, maxDelaySeconds: 2 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 1.5, maxDelaySeconds: 2 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 3, maxDelaySeconds: 2 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 1, maxDelaySeconds: 86401 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 1, maxDelaySeconds: 2, extra: 1 },
    },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, concurrencyPolicy: null },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, concurrencyPolicy: 'ALLOW' },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, concurrencyPolicy: 1 },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      startingDeadlineSeconds: 0,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      startingDeadlineSeconds: -1,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      startingDeadlineSeconds: MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS + 1,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      startingDeadlineSeconds: 1.5,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      startingDeadlineSeconds: '30',
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      startingDeadlineSeconds: true,
    },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, activeDeadlineSeconds: 0 },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, activeDeadlineSeconds: -1 },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      activeDeadlineSeconds: MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS + 1,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      activeDeadlineSeconds: 1.5,
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      activeDeadlineSeconds: '30',
    },
    {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      activeDeadlineSeconds: true,
    },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, misfirePolicy: null },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, misfirePolicy: 'catch-up' },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, misfirePolicy: 1 },
    { table: 'orders', intervalSeconds: 60, retention: { keepLast: 1 }, misfirePolicy: true },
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
  assert.deepEqual(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 3, baseDelaySeconds: 5, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    }).retryPolicy,
    { maxRetries: 3, baseDelaySeconds: 5, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] },
  );
  assert.equal(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: null,
    }).retryPolicy,
    null,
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
  const leased = parseSnapshotSchedulesOptions({
    runLease: { leaseMs: 1200, heartbeatMs: 200, holderId: 'node-z' },
  });
  assert.deepEqual(leased.runLease, { leaseMs: 1200, heartbeatMs: 200, holderId: 'node-z' });
  assert.equal(
    parseSnapshotSchedulesOptions({ runLease: { leaseMs: 900 } }).runLease.heartbeatMs,
    300,
  );
  expectConfigError(
    () => parseSnapshotSchedulesOptions({ runLease: null }),
    'snapshotSchedules.runLease',
  );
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
      scheduledFor: new Date(runAt).toISOString(),
      nextRetryAt: null,
      retryCancelledAt: null,
      retryCancelledReason: null,
      retrySuppressed: false,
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
    expectCorrupt({ ...rawState([]), schema: SNAPSHOT_SCHEDULES_SCHEMA + 1 });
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
  const parse = (query: string): { readonly limit: number; readonly before: string | null } =>
    parseSnapshotScheduleJobsQuery(
      new URL(`https://novadb.test/snapshots/schedules/c1/jobs${query}`),
    );
  assert.deepEqual(parse(''), { limit: DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT, before: null });
  assert.deepEqual(parse('?limit=1'), { limit: 1, before: null });
  assert.deepEqual(parse('?limit=3&before=j12'), { limit: 3, before: 'j12' });
  assert.deepEqual(parse(`?limit=${MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT}`), {
    limit: MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT,
    before: null,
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
    '?before=',
    '?before=j0',
    '?before=x1',
    '?before=j01',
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
    scheduledFor: null,
    nextRetryAt: null,
    retryCancelledAt: null,
    retryCancelledReason: null,
    retrySuppressed: false,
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

function rawLegacySchedule(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const schedule = rawPending(overrides);
  delete schedule['retryPolicy'];
  delete schedule['paused'];
  return schedule;
}

function rawLegacyJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const job = rawJob(overrides);
  delete job['nextRetryAt'];
  delete job['retryCancelledAt'];
  return job;
}

function stripPaused(schedules: unknown[]): unknown[] {
  return schedules.map((schedule) => {
    if (typeof schedule !== 'object' || schedule === null) return schedule;
    const copy = { ...(schedule as Record<string, unknown>) };
    delete copy['paused'];
    delete copy['successfulJobsHistoryLimit'];
    delete copy['failedJobsHistoryLimit'];
    delete copy['concurrencyPolicy'];
    delete copy['startingDeadlineSeconds'];
    delete copy['activeDeadlineSeconds'];
    delete copy['misfirePolicy'];
    delete copy['missedRunCount'];
    delete copy['lastMissedAt'];
    return copy;
  });
}

function stripHistoryQuota(schedules: unknown[]): unknown[] {
  return schedules.map((schedule) => {
    if (typeof schedule !== 'object' || schedule === null) return schedule;
    const copy = { ...(schedule as Record<string, unknown>) };
    delete copy['successfulJobsHistoryLimit'];
    delete copy['failedJobsHistoryLimit'];
    delete copy['concurrencyPolicy'];
    delete copy['startingDeadlineSeconds'];
    delete copy['activeDeadlineSeconds'];
    delete copy['misfirePolicy'];
    delete copy['missedRunCount'];
    delete copy['lastMissedAt'];
    return copy;
  });
}

function stripConcurrencyPolicy(schedules: unknown[]): unknown[] {
  return schedules.map((schedule) => {
    if (typeof schedule !== 'object' || schedule === null) return schedule;
    const copy = { ...(schedule as Record<string, unknown>) };
    delete copy['concurrencyPolicy'];
    delete copy['startingDeadlineSeconds'];
    delete copy['activeDeadlineSeconds'];
    delete copy['misfirePolicy'];
    delete copy['missedRunCount'];
    delete copy['lastMissedAt'];
    return copy;
  });
}

function stripStartingDeadline(schedules: unknown[]): unknown[] {
  return schedules.map((schedule) => {
    if (typeof schedule !== 'object' || schedule === null) return schedule;
    const copy = { ...(schedule as Record<string, unknown>) };
    delete copy['startingDeadlineSeconds'];
    delete copy['activeDeadlineSeconds'];
    delete copy['misfirePolicy'];
    delete copy['missedRunCount'];
    delete copy['lastMissedAt'];
    return copy;
  });
}

function stripActiveDeadline(schedules: unknown[]): unknown[] {
  return schedules.map((schedule) => {
    if (typeof schedule !== 'object' || schedule === null) return schedule;
    const copy = { ...(schedule as Record<string, unknown>) };
    delete copy['activeDeadlineSeconds'];
    delete copy['misfirePolicy'];
    delete copy['missedRunCount'];
    delete copy['lastMissedAt'];
    return copy;
  });
}

function rawStateV8(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 8,
    nextSequence,
    nextJobSequence,
    schedules: stripRetryPolicyExtension(stripActiveDeadline(schedules)),
    jobs: stripRetrySuppressed(jobs),
  };
}

function stripMisfireFields(schedules: unknown[]): unknown[] {
  return schedules.map((schedule) => {
    if (typeof schedule !== 'object' || schedule === null) return schedule;
    const copy = { ...(schedule as Record<string, unknown>) };
    delete copy['misfirePolicy'];
    delete copy['missedRunCount'];
    delete copy['lastMissedAt'];
    return copy;
  });
}

function rawStateV9(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 9,
    nextSequence,
    nextJobSequence,
    schedules: stripRetryPolicyExtension(stripMisfireFields(schedules)),
    jobs: stripRetrySuppressed(jobs),
  };
}

function rawStateV10(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 10,
    nextSequence,
    nextJobSequence,
    schedules: stripRetryPolicyExtension(schedules),
    jobs: stripRetrySuppressed(jobs),
  };
}

function rawStateV11(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 11,
    nextSequence,
    nextJobSequence,
    schedules: stripCatchupFields(schedules),
    jobs: stripScheduledFor(jobs),
  };
}

function stripCatchupFields(schedules: unknown[]): unknown[] {
  return schedules.map((schedule) => {
    if (typeof schedule !== 'object' || schedule === null) return schedule;
    const copy = { ...(schedule as Record<string, unknown>) };
    delete copy['missedRunThreshold'];
    delete copy['pauseReason'];
    return copy;
  });
}

function stripScheduledFor(jobs: unknown[]): unknown[] {
  return jobs.map((job) => {
    if (typeof job !== 'object' || job === null) return job;
    const copy = { ...(job as Record<string, unknown>) };
    delete copy['scheduledFor'];
    delete copy['retryCancelledReason'];
    return copy;
  });
}

function rawStateV7(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 7,
    nextSequence,
    nextJobSequence,
    schedules: stripRetryPolicyExtension(stripStartingDeadline(schedules)),
    jobs: stripRetrySuppressed(jobs),
  };
}

function rawStateV6(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 6,
    nextSequence,
    nextJobSequence,
    schedules: stripRetryPolicyExtension(stripConcurrencyPolicy(schedules)),
    jobs: stripRetrySuppressed(jobs),
  };
}

function rawStateV5(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 5,
    nextSequence,
    nextJobSequence,
    schedules: stripRetryPolicyExtension(stripHistoryQuota(schedules)),
    jobs: stripRetrySuppressed(jobs),
  };
}

function rawStateV4(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 4,
    nextSequence,
    nextJobSequence,
    schedules: stripRetryPolicyExtension(stripPaused(schedules)),
    jobs: stripRetrySuppressed(jobs),
  };
}

function rawStateV3(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 3,
    nextSequence,
    nextJobSequence,
    schedules: stripRetryPolicyExtension(stripPaused(schedules)),
    jobs: stripRetrySuppressed(
      jobs.map((job) => {
        if (typeof job !== 'object' || job === null) return job;
        const copy = { ...(job as Record<string, unknown>) };
        delete copy['retryCancelledAt'];
        return copy;
      }),
    ),
  };
}

function rawStateV2(
  schedules: unknown[],
  jobs: unknown[] = [],
  nextSequence = 2,
  nextJobSequence = 1,
): Record<string, unknown> {
  return {
    schema: 2,
    nextSequence,
    nextJobSequence,
    schedules: stripRetryPolicyExtension(stripPaused(schedules)),
    jobs: stripRetrySuppressed(jobs),
  };
}

test('snapshot schedule retry backoff caps exponentially and rejects bad attempts', () => {
  const policy = { maxRetries: 3, baseDelaySeconds: 5, maxDelaySeconds: 12 , jitterPercent: 0, nonRetryableErrorCodes: [] };
  assert.equal(snapshotScheduleRetryDelayMs(policy, 1), 5_000);
  assert.equal(snapshotScheduleRetryDelayMs(policy, 2), 10_000);
  assert.equal(snapshotScheduleRetryDelayMs(policy, 3), 12_000);
  assert.equal(snapshotScheduleRetryDelayMs(policy, 4), 12_000);
  assert.deepEqual(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { ...policy, maxRetries: MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_RETRIES },
    }).retryPolicy,
    { ...policy, maxRetries: MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_RETRIES },
  );
  for (const attempt of [0, -1, 1.5, MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS + 1]) {
    expectSyncError(
      () => snapshotScheduleRetryDelayMs(policy, attempt),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  assert.equal(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: {
        maxRetries: 1,
        baseDelaySeconds: MAX_SNAPSHOT_SCHEDULE_RETRY_BASE_DELAY_SECONDS,
        maxDelaySeconds: MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_DELAY_SECONDS,
      },
    }).retryPolicy?.maxDelaySeconds,
    MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_DELAY_SECONDS,
  );
});

test('SnapshotScheduleCatalog schedules and drains exponential automatic retries', () => {
  const policy = { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 15 , jitterPercent: 0, nonRetryableErrorCodes: [] };
  const catalog = new SnapshotScheduleCatalog();
  catalog.add(scheduleRecord({ retryPolicy: policy }));
  const at = BASE_MS + 60_000;
  const failed = catalog.recordJobRun(
    'acme',
    'c1',
    at,
    { error: 'E_SNAPSHOT_WRITE_FAILED: down' },
    { trigger: 'manual', finishedAtMs: at + 1_000 },
  );
  assert.equal(failed.job?.jobId, 'j1');
  assert.equal(failed.job?.nextRetryAt, iso(71_000));
  assert.equal(failed.schedule?.nextRunAt, iso(120_000));
  assert.equal(failed.schedule?.lastStatus, 'failed');
  assert.deepEqual(catalog.dueRetries(BASE_MS + 70_999), []);
  assert.deepEqual(catalog.dueRetries(BASE_MS + 71_000, 'beta'), []);
  const dueFirst = catalog.dueRetries(BASE_MS + 71_000);
  assert.equal(dueFirst.length, 1);
  assert.equal(dueFirst[0]?.schedule.scheduleId, 'c1');
  assert.equal(dueFirst[0]?.job.jobId, 'j1');

  const auto2 = catalog.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 71_000,
    { error: 'E_SNAPSHOT_WRITE_FAILED: still down' },
    { trigger: 'auto', retryOf: 'j1', finishedAtMs: BASE_MS + 72_000 },
  );
  assert.equal(auto2.job?.jobId, 'j2');
  assert.equal(auto2.job?.attempt, 2);
  assert.equal(auto2.job?.trigger, 'auto');
  assert.equal(auto2.job?.retryOf, 'j1');
  assert.equal(auto2.job?.nextRetryAt, iso(87_000));
  assert.equal(catalog.getJob('acme', 'j1')?.nextRetryAt, null);
  assert.equal(auto2.schedule?.nextRunAt, iso(120_000));
  assert.equal(auto2.schedule?.lastRunAt, iso(60_000));
  assert.equal(auto2.schedule?.lastStatus, 'failed');
  assert.deepEqual(catalog.dueRetries(BASE_MS + 86_999), []);
  assert.equal(catalog.dueRetries(BASE_MS + 87_000)[0]?.job.jobId, 'j2');

  const auto3 = catalog.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 87_000,
    { snapshotId: 's1' },
    { trigger: 'auto', retryOf: 'j2', finishedAtMs: BASE_MS + 88_000 },
  );
  assert.equal(auto3.job?.jobId, 'j3');
  assert.equal(auto3.job?.status, 'captured');
  assert.equal(auto3.job?.attempt, 3);
  assert.equal(auto3.job?.nextRetryAt, null);
  assert.equal(catalog.getJob('acme', 'j2')?.nextRetryAt, null);
  assert.equal(auto3.schedule?.lastSnapshotId, null);
  assert.equal(auto3.schedule?.lastStatus, 'failed');
  assert.deepEqual(catalog.dueRetries(BASE_MS + 1_000_000), []);

  catalog.add(
    scheduleRecord({
      scheduleId: 'c2',
      retryPolicy: { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 5 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      nextRunAt: iso(120_000),
    }),
  );
  const c2First = catalog.recordJobRun(
    'acme',
    'c2',
    BASE_MS + 120_000,
    { error: 'down' },
    { trigger: 'schedule' },
  );
  assert.equal(c2First.job?.nextRetryAt, iso(125_000));
  const c2Second = catalog.recordJobRun(
    'acme',
    'c2',
    BASE_MS + 125_000,
    { error: 'down again' },
    { trigger: 'auto', retryOf: c2First.job!.jobId },
  );
  assert.equal(c2Second.job?.attempt, 2);
  assert.equal(c2Second.job?.nextRetryAt, null);
  assert.equal(catalog.getJob('acme', c2First.job!.jobId)?.nextRetryAt, null);

  expectSyncError(
    () =>
      catalog.recordJobRun(
        'acme',
        'c2',
        BASE_MS + 130_000,
        { error: 'no parent' },
        { trigger: 'auto' },
      ),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () =>
      catalog.recordJobRun(
        'acme',
        'c1',
        BASE_MS + 130_000,
        { error: 'captured parent' },
        { trigger: 'auto', retryOf: auto3.job!.jobId },
      ),
    'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE',
    409,
  );
  expectSyncError(() => catalog.dueRetries(Number.NaN), 'E_VALIDATION_FAILED', 400);

  const multi = new SnapshotScheduleCatalog();
  const multiPolicy = { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 5 , jitterPercent: 0, nonRetryableErrorCodes: [] };
  multi.add(scheduleRecord({ scheduleId: 'c1', retryPolicy: multiPolicy }));
  multi.add(scheduleRecord({ scheduleId: 'c2', retryPolicy: multiPolicy }));
  multi.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 60_000,
    { error: 'first' },
    { trigger: 'schedule', finishedAtMs: BASE_MS + 60_000 },
  );
  multi.recordJobRun(
    'acme',
    'c2',
    BASE_MS + 60_000,
    { error: 'second' },
    { trigger: 'schedule', finishedAtMs: BASE_MS + 60_000 },
  );
  assert.deepEqual(
    multi.dueRetries(BASE_MS + 65_000).map((entry) => entry.job.jobId),
    ['j1', 'j2'],
  );
});

test('SnapshotScheduleCatalog persists retry policies and rejects corrupt pending retries', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-retry-'));
  const file = join(root, SNAPSHOT_SCHEDULES_FILE);
  try {
    writeFileSync(
      file,
      JSON.stringify(
        rawStateV2(
          [rawLegacySchedule()],
          [rawLegacyJob({ status: 'failed', snapshotId: null, error: 'legacy down' })],
          2,
          2,
        ),
      ),
    );
    const legacy = new SnapshotScheduleCatalog({ file });
    assert.equal(legacy.get('acme', 'c1')?.retryPolicy, null);
    assert.equal(legacy.getJob('acme', 'j1')?.nextRetryAt, null);
    assert.deepEqual(legacy.dueRetries(BASE_MS + 1_000_000), []);

    const policy = { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 15 , jitterPercent: 0, nonRetryableErrorCodes: [] };
    const reserved = legacy.nextScheduleId();
    assert.equal(reserved.scheduleId, 'c2');
    legacy.add(scheduleRecord({ scheduleId: reserved.scheduleId, retryPolicy: policy, nextRunAt: iso(300_000) }));
    const pending = legacy.recordJobRun(
      'acme',
      'c2',
      BASE_MS + 300_000,
      { error: 'down' },
      { trigger: 'schedule', finishedAtMs: BASE_MS + 301_000 },
    );
    assert.equal(pending.job?.nextRetryAt, iso(311_000));
    const reloaded = new SnapshotScheduleCatalog({ file });
    assert.deepEqual(reloaded.get('acme', 'c2')?.retryPolicy, policy);
    assert.equal(reloaded.getJob('acme', pending.job!.jobId)?.nextRetryAt, iso(311_000));
    assert.equal(reloaded.dueRetries(BASE_MS + 311_000)[0]?.job.jobId, pending.job!.jobId);
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);

    const retryState = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      rawState(
        [rawPending({ retryPolicy: policy, lastStatus: 'failed', lastRunAt: iso(300_000), lastError: 'down', nextRunAt: iso(360_000) })],
        2,
        {
          nextJobSequence: 3,
          jobs: [
            rawJob({
              status: 'failed',
              snapshotId: null,
              error: 'down',
              startedAt: iso(300_000),
              finishedAt: iso(301_000),
              nextRetryAt: iso(311_000),
              ...overrides,
            }),
          ],
        },
      );
    const expectStateCorrupt = (doc: Record<string, unknown>): void => {
      writeFileSync(file, JSON.stringify(doc));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const withoutRetryPolicy = rawPending({ lastStatus: 'failed', lastRunAt: iso(300_000), lastError: 'down', nextRunAt: iso(360_000) });
    delete withoutRetryPolicy['retryPolicy'];
    expectStateCorrupt(rawState([withoutRetryPolicy], 2, { nextJobSequence: 1, jobs: [] }));
    for (const badPolicy of [
      'x',
      {},
      { maxRetries: 0, baseDelaySeconds: 1, maxDelaySeconds: 1 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      { maxRetries: 10, baseDelaySeconds: 1, maxDelaySeconds: 1 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      { maxRetries: 1, baseDelaySeconds: 0, maxDelaySeconds: 1 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      { maxRetries: 1, baseDelaySeconds: 1, maxDelaySeconds: 0 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 4 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      { maxRetries: 1, baseDelaySeconds: 1, maxDelaySeconds: 2, extra: true },
    ]) {
      expectStateCorrupt(
        rawState(
          [rawPending({ retryPolicy: badPolicy, lastStatus: 'failed', lastRunAt: iso(300_000), lastError: 'down', nextRunAt: iso(360_000) })],
          2,
          { nextJobSequence: 1, jobs: [] },
        ),
      );
    }
    const withoutNextRetryAt = rawJob({
      status: 'failed',
      snapshotId: null,
      error: 'down',
      startedAt: iso(300_000),
      finishedAt: iso(301_000),
    });
    delete withoutNextRetryAt['nextRetryAt'];
    expectStateCorrupt(
      rawState(
        [rawPending({ retryPolicy: policy, lastStatus: 'failed', lastRunAt: iso(300_000), lastError: 'down', nextRunAt: iso(360_000) })],
        2,
        { nextJobSequence: 2, jobs: [withoutNextRetryAt] },
      ),
    );
    expectStateCorrupt(retryState({ nextRetryAt: 5 }));
    expectStateCorrupt(retryState({ nextRetryAt: 'soon' }));
    expectStateCorrupt(retryState({ nextRetryAt: iso(315_000) }));
    expectStateCorrupt(retryState({ status: 'captured', snapshotId: 's1', error: null }));
    expectStateCorrupt(retryState({ nextRetryAt: null }));
    expectStateCorrupt(retryState({ trigger: 'auto', attempt: 2, retryOf: 'j9', jobId: 'j2' }));
    expectStateCorrupt(
      rawState(
        [rawPending({ retryPolicy: { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 15 , jitterPercent: 0, nonRetryableErrorCodes: [] }, lastStatus: 'failed', lastRunAt: iso(300_000), lastError: 'down', nextRunAt: iso(360_000) })],
        2,
        {
          nextJobSequence: 2,
          jobs: [
            rawJob({
              status: 'failed',
              snapshotId: null,
              error: 'down',
              startedAt: iso(300_000),
              finishedAt: iso(301_000),
              nextRetryAt: null,
            }),
          ],
        },
      ),
    );
    expectStateCorrupt(
      rawState(
        [rawPending({ retryPolicy: { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 15 , jitterPercent: 0, nonRetryableErrorCodes: [] }, lastStatus: 'failed', lastRunAt: iso(300_000), lastError: 'down', nextRunAt: iso(360_000) })],
        2,
        {
          nextJobSequence: 3,
          jobs: [
            rawJob({
              status: 'failed',
              snapshotId: null,
              error: 'down',
              startedAt: iso(300_000),
              finishedAt: iso(301_000),
              nextRetryAt: iso(311_000),
            }),
            rawJob({
              jobId: 'j2',
              trigger: 'auto',
              attempt: 2,
              retryOf: 'j1',
              status: 'failed',
              snapshotId: null,
              error: 'down',
              startedAt: iso(311_000),
              finishedAt: iso(312_000),
              nextRetryAt: null,
            }),
          ],
        },
      ),
    );
    expectStateCorrupt(
      rawState(
        [rawPending({ retryPolicy: { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 15 , jitterPercent: 0, nonRetryableErrorCodes: [] }, lastStatus: 'failed', lastRunAt: iso(300_000), lastError: 'down', nextRunAt: iso(360_000) })],
        2,
        {
          nextJobSequence: 2,
          jobs: [
            rawJob({
              status: 'failed',
              snapshotId: null,
              error: 'down',
              startedAt: iso(300_000),
              finishedAt: iso(301_000),
              nextRetryAt: iso(340_000),
            }),
          ],
        },
      ),
    );
    expectStateCorrupt(retryState({ nextRetryAt: iso(311_000), status: 'failed', snapshotId: 's1', error: null }));
    expectStateCorrupt(
      rawState(
        [rawPending({ retryPolicy: null, lastStatus: 'failed', lastRunAt: iso(300_000), lastError: 'down', nextRunAt: iso(360_000) })],
        2,
        {
          nextJobSequence: 2,
          jobs: [
            rawJob({
              status: 'failed',
              snapshotId: null,
              error: 'down',
              startedAt: iso(300_000),
              finishedAt: iso(301_000),
              nextRetryAt: iso(311_000),
            }),
          ],
        },
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog cancels pending retries and paginates job pages', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-cancel-'));
  const rollbackRoot = mkdtempSync(join(tmpdir(), 'novadb-schedules-cancel-rollback-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const catalog = new SnapshotScheduleCatalog({ file });
    const policy = { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 20 , jitterPercent: 0, nonRetryableErrorCodes: [] };
    const reserved = catalog.nextScheduleId();
    catalog.add(scheduleRecord({ scheduleId: reserved.scheduleId, retryPolicy: policy }));
    const first = catalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 60_000,
      { error: 'down' },
      { trigger: 'schedule', finishedAtMs: BASE_MS + 61_000 },
    );
    assert.equal(first.job?.jobId, 'j1');
    assert.equal(first.job?.nextRetryAt, iso(71_000));
    assert.equal(first.job?.retryCancelledAt, null);
    const sibling = catalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 62_000,
      { snapshotId: 's1' },
      { trigger: 'manual' },
    );
    assert.equal(sibling.job?.jobId, 'j2');
    expectSyncError(
      () => catalog.cancelPendingRetry('acme', 'c9', 'j1', BASE_MS + 65_000),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.cancelPendingRetry('acme', 'c1', 'j9', BASE_MS + 65_000),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.cancelPendingRetry('beta', 'c1', 'j1', BASE_MS + 65_000),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.cancelPendingRetry('acme', 'c1', 'j1', Number.NaN),
      'E_VALIDATION_FAILED',
      400,
    );
    expectSyncError(
      () => catalog.cancelPendingRetry('acme', 'c1', 'j1', BASE_MS + 60_000),
      'E_VALIDATION_FAILED',
      400,
    );
    expectSyncError(
      () => catalog.cancelPendingRetry('acme', 'c1', 'j1', BASE_MS + 65_000, ''),
      'E_VALIDATION_FAILED',
      400,
    );
    expectSyncError(
      () =>
        catalog.cancelPendingRetry(
          'acme',
          'c1',
          'j1',
          BASE_MS + 65_000,
          'x'.repeat(201),
        ),
      'E_VALIDATION_FAILED',
      400,
    );
    const cancelled = catalog.cancelPendingRetry(
      'acme',
      'c1',
      'j1',
      BASE_MS + 65_000,
      'operator paused migration',
    );
    assert.equal(cancelled.nextRetryAt, null);
    assert.equal(cancelled.retryCancelledAt, iso(65_000));
    assert.equal(cancelled.retryCancelledReason, 'operator paused migration');
    assert.equal(cancelled.status, 'failed');
    assert.equal(catalog.getJob('acme', 'j1')?.retryCancelledAt, iso(65_000));
    assert.equal(catalog.getJob('acme', 'j1')?.retryCancelledReason, 'operator paused migration');
    assert.deepEqual(catalog.dueRetries(BASE_MS + 100_000), []);
    expectSyncError(
      () => catalog.cancelPendingRetry('acme', 'c1', 'j1', BASE_MS + 66_000),
      'E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING',
      409,
    );
    const reloaded = new SnapshotScheduleCatalog({ file });
    assert.equal(reloaded.getJob('acme', 'j1')?.retryCancelledAt, iso(65_000));
    assert.equal(reloaded.getJob('acme', 'j1')?.retryCancelledReason, 'operator paused migration');
    assert.equal(reloaded.getJob('acme', 'j1')?.nextRetryAt, null);
    const retried = reloaded.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 70_000,
      { snapshotId: 's1' },
      { trigger: 'retry', retryOf: 'j1' },
    );
    assert.equal(retried.job?.jobId, 'j3');
    assert.equal(retried.job?.attempt, 2);
    assert.equal(reloaded.getJob('acme', 'j1')?.retryCancelledAt, iso(65_000));
    expectSyncError(
      () => reloaded.cancelPendingRetry('acme', 'c1', 'j3', BASE_MS + 71_000),
      'E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING',
      409,
    );

    const pages = new SnapshotScheduleCatalog();
    pages.add(scheduleRecord());
    for (let index = 1; index <= 5; index += 1) {
      pages.recordJobRun(
        'acme',
        'c1',
        BASE_MS + index * 60_000,
        { snapshotId: `s${index}` },
        { trigger: 'manual' },
      );
    }
    const page1 = pages.listJobsPage('acme', 'c1', { limit: 2 });
    assert.deepEqual(page1.jobs.map((job) => job.jobId), ['j5', 'j4']);
    assert.equal(page1.nextBefore, 'j4');
    const page2 = pages.listJobsPage('acme', 'c1', { limit: 2, before: page1.nextBefore });
    assert.deepEqual(page2.jobs.map((job) => job.jobId), ['j3', 'j2']);
    assert.equal(page2.nextBefore, 'j2');
    const page3 = pages.listJobsPage('acme', 'c1', { limit: 2, before: page2.nextBefore });
    assert.deepEqual(page3.jobs.map((job) => job.jobId), ['j1']);
    assert.equal(page3.nextBefore, null);
    const page4 = pages.listJobsPage('acme', 'c1', { limit: 2, before: page3.jobs[0]!.jobId });
    assert.deepEqual(page4.jobs, []);
    assert.equal(page4.nextBefore, null);
    assert.deepEqual(
      pages.listJobs('acme', 'c1', { limit: 2, before: 'j4' }).map((job) => job.jobId),
      ['j3', 'j2'],
    );
    assert.deepEqual(pages.listJobsPage('beta', 'c1').jobs, []);
    assert.equal(pages.listJobsPage('beta', 'c1').nextBefore, null);
    for (const before of ['x1', 'j0', 5]) {
      expectSyncError(
        () => pages.listJobsPage('acme', 'c1', { before: before as never }),
        'E_VALIDATION_FAILED',
        400,
      );
    }

    const rollbackFile = join(rollbackRoot, SNAPSHOT_SCHEDULES_FILE);
    const rollbackCatalog = new SnapshotScheduleCatalog({ file: rollbackFile });
    rollbackCatalog.add(scheduleRecord({ retryPolicy: policy }));
    rollbackCatalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 60_000,
      { error: 'down' },
      { trigger: 'schedule', finishedAtMs: BASE_MS + 61_000 },
    );
    rmSync(rollbackRoot, { recursive: true, force: true });
    expectSyncError(
      () => rollbackCatalog.cancelPendingRetry('acme', 'c1', 'j1', BASE_MS + 65_000),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(rollbackCatalog.getJob('acme', 'j1')?.retryCancelledAt, null);
    assert.equal(rollbackCatalog.getJob('acme', 'j1')?.nextRetryAt, iso(71_000));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(rollbackRoot, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog migrates schema 3 job ledgers and rejects corrupt cancellation state', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-cancel-schema-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const policy = { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 20 , jitterPercent: 0, nonRetryableErrorCodes: [] };
    const retrySchedule = (retryPolicy: unknown = policy): Record<string, unknown> =>
      rawPending({
        retryPolicy,
        lastStatus: 'failed',
        lastRunAt: iso(300_000),
        lastError: 'down',
        nextRunAt: iso(360_000),
      });
    const baseJob = {
      status: 'failed',
      snapshotId: null,
      error: 'down',
      startedAt: iso(300_000),
      finishedAt: iso(301_000),
    };
    writeFileSync(
      file,
      JSON.stringify(
        rawStateV3([retrySchedule()], [rawJob({ ...baseJob, nextRetryAt: iso(311_000) })], 2, 2),
      ),
    );
    const migrated = new SnapshotScheduleCatalog({ file });
    assert.equal(migrated.getJob('acme', 'j1')?.nextRetryAt, iso(311_000));
    assert.equal(migrated.getJob('acme', 'j1')?.retryCancelledAt, null);
    migrated.cancelPendingRetry('acme', 'c1', 'j1', BASE_MS + 305_000);
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const persistedJobs = doc['jobs'] as Record<string, unknown>[];
    assert.equal(persistedJobs[0]!['retryCancelledAt'], iso(305_000));

    const expectCorrupt = (state: Record<string, unknown>): void => {
      writeFileSync(file, JSON.stringify(state));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const cancelledJob = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      rawJob({
        ...baseJob,
        nextRetryAt: null,
        retryCancelledAt: iso(305_000),
        ...overrides,
      });
    const stateWith = (
      jobs: unknown[],
      schedule: Record<string, unknown> = retrySchedule(),
      nextJobSequence = 3,
    ): Record<string, unknown> =>
      rawState([schedule], 2, { nextJobSequence, jobs });

    const validCancelled = stateWith([cancelledJob()], retrySchedule(), 2);
    writeFileSync(file, JSON.stringify(validCancelled));
    const loadedCancelled = new SnapshotScheduleCatalog({ file });
    assert.equal(loadedCancelled.getJob('acme', 'j1')?.retryCancelledAt, iso(305_000));
    assert.deepEqual(loadedCancelled.dueRetries(BASE_MS + 1_000_000), []);

    const withoutCancelledAt = rawJob({ ...baseJob, nextRetryAt: iso(311_000) });
    delete withoutCancelledAt['retryCancelledAt'];
    expectCorrupt(stateWith([withoutCancelledAt]));
    expectCorrupt(stateWith([cancelledJob({ retryCancelledAt: 5 })]));
    expectCorrupt(stateWith([cancelledJob({ retryCancelledAt: 'soon' })]));
    expectCorrupt(stateWith([cancelledJob({ retryCancelledAt: iso(300_000) })]));
    const reasoned = stateWith([
      cancelledJob({ retryCancelledReason: 'operator paused migration' }),
    ]);
    writeFileSync(file, JSON.stringify(reasoned));
    assert.equal(
      new SnapshotScheduleCatalog({ file }).getJob('acme', 'j1')?.retryCancelledReason,
      'operator paused migration',
    );
    const missingReason = cancelledJob();
    delete missingReason['retryCancelledReason'];
    expectCorrupt(stateWith([missingReason]));
    for (const badReason of ['', 'x'.repeat(201), 7, true]) {
      expectCorrupt(stateWith([cancelledJob({ retryCancelledReason: badReason })]));
    }
    expectCorrupt(
      stateWith([
        rawJob({ ...baseJob, nextRetryAt: null, retryCancelledReason: 'orphan reason' }),
      ]),
    );
    expectCorrupt(
      stateWith([cancelledJob({ nextRetryAt: iso(311_000) })]),
    );
    expectCorrupt(
      stateWith([
        cancelledJob({ status: 'captured', snapshotId: 's1', error: null }),
      ]),
    );
    writeFileSync(
      file,
      JSON.stringify(stateWith([cancelledJob()], retrySchedule(null))),
    );
    const cancelledWithoutPolicy = new SnapshotScheduleCatalog({ file });
    assert.equal(cancelledWithoutPolicy.getJob('acme', 'j1')?.retryCancelledAt, iso(305_000));
    assert.deepEqual(cancelledWithoutPolicy.dueRetries(BASE_MS + 1_000_000), []);
    writeFileSync(
      file,
      JSON.stringify(
        stateWith(
          [
            rawJob({
              ...baseJob,
              status: 'captured',
              snapshotId: 's1',
              error: null,
              nextRetryAt: null,
            }),
            cancelledJob({
              jobId: 'j2',
              trigger: 'auto',
              attempt: 2,
              retryOf: 'j1',
            }),
          ],
          retrySchedule({ maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 20 , jitterPercent: 0, nonRetryableErrorCodes: [] }),
        ),
      ),
    );
    const cancelledAbovePolicy = new SnapshotScheduleCatalog({ file });
    assert.equal(cancelledAbovePolicy.getJob('acme', 'j2')?.retryCancelledAt, iso(305_000));
    assert.deepEqual(cancelledAbovePolicy.dueRetries(BASE_MS + 1_000_000), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog pauses and resumes schedules without catch-up', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-pause-'));
  const rollbackRoot = mkdtempSync(join(tmpdir(), 'novadb-schedules-pause-rollback-'));
  const resumeRollbackRoot = mkdtempSync(join(tmpdir(), 'novadb-schedules-resume-rollback-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const catalog = new SnapshotScheduleCatalog({ file });
    const policy = { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 10 , jitterPercent: 0, nonRetryableErrorCodes: [] };
    assert.equal(catalog.nextScheduleId().scheduleId, 'c1');
    assert.equal(catalog.nextScheduleId().scheduleId, 'c2');
    catalog.add(scheduleRecord());
    catalog.add(
      scheduleRecord({
        scheduleId: 'c2',
        nextRunAt: iso(60_000),
        retryPolicy: policy,
      }),
    );
    const failed = catalog.recordJobRun(
      'acme',
      'c2',
      BASE_MS + 60_000,
      { error: 'down' },
      { trigger: 'schedule', finishedAtMs: BASE_MS + 61_000 },
    );
    assert.equal(failed.job?.jobId, 'j1');
    assert.equal(failed.job?.nextRetryAt, iso(71_000));
    assert.equal(catalog.get('acme', 'c2')?.paused, false);
    assert.equal(catalog.due(BASE_MS + 60_000).length, 1);
    assert.equal(catalog.dueRetries(BASE_MS + 71_000).length, 1);

    const paused = catalog.pause('acme', 'c1');
    assert.equal(paused.paused, true);
    assert.equal(catalog.pause('acme', 'c1'), paused);
    assert.deepEqual(catalog.due(BASE_MS + 120_000).map((schedule) => schedule.scheduleId), ['c2']);
    const manual = catalog.recordRun('acme', 'c1', BASE_MS + 120_000, { snapshotId: 's1' });
    assert.equal(manual?.paused, true);
    assert.equal(manual?.nextRunAt, iso(180_000));
    assert.equal(catalog.get('acme', 'c1')?.paused, true);

    const pausedRetry = catalog.pause('acme', 'c2');
    assert.equal(pausedRetry.paused, true);
    assert.deepEqual(catalog.due(BASE_MS + 180_000), []);
    assert.deepEqual(catalog.dueRetries(BASE_MS + 200_000), []);

    expectSyncError(
      () => catalog.pause('beta', 'c1'),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.pause('acme', 'c9'),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.resume('beta', 'c1', BASE_MS + 200_000),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.resume('acme', 'c9', BASE_MS + 200_000),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.resume('acme', 'c1', Number.NaN),
      'E_VALIDATION_FAILED',
      400,
    );

    const resumedBeforeDue = catalog.resume('acme', 'c1', BASE_MS + 150_000);
    assert.equal(resumedBeforeDue.paused, false);
    assert.equal(resumedBeforeDue.nextRunAt, iso(180_000));
    assert.equal(catalog.resume('acme', 'c1', BASE_MS + 160_000), resumedBeforeDue);

    const resumedAfterDue = catalog.resume('acme', 'c2', BASE_MS + 200_000);
    assert.equal(resumedAfterDue.paused, false);
    assert.equal(resumedAfterDue.nextRunAt, iso(260_000));
    assert.deepEqual(
      catalog.dueRetries(BASE_MS + 200_000).map((entry) => entry.job.jobId),
      ['j1'],
    );

    const reloaded = new SnapshotScheduleCatalog({ file });
    assert.equal(reloaded.get('acme', 'c1')?.paused, false);
    assert.equal(reloaded.get('acme', 'c1')?.nextRunAt, iso(180_000));
    assert.equal(reloaded.get('acme', 'c2')?.paused, false);
    assert.equal(reloaded.get('acme', 'c2')?.nextRunAt, iso(260_000));
    assert.equal(reloaded.getJob('acme', 'j1')?.nextRetryAt, iso(71_000));

    catalog.pause('acme', 'c1');
    const pausedReloaded = new SnapshotScheduleCatalog({ file });
    assert.equal(pausedReloaded.get('acme', 'c1')?.paused, true);

    const rollbackFile = join(rollbackRoot, SNAPSHOT_SCHEDULES_FILE);
    const rollbackCatalog = new SnapshotScheduleCatalog({ file: rollbackFile });
    rollbackCatalog.add(scheduleRecord());
    rmSync(rollbackRoot, { recursive: true, force: true });
    expectSyncError(
      () => rollbackCatalog.pause('acme', 'c1'),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(rollbackCatalog.get('acme', 'c1')?.paused, false);

    const resumeRollbackFile = join(resumeRollbackRoot, SNAPSHOT_SCHEDULES_FILE);
    const resumeRollbackCatalog = new SnapshotScheduleCatalog({ file: resumeRollbackFile });
    resumeRollbackCatalog.add(scheduleRecord({ paused: true }));
    rmSync(resumeRollbackRoot, { recursive: true, force: true });
    expectSyncError(
      () => resumeRollbackCatalog.resume('acme', 'c1', BASE_MS + 200_000),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(resumeRollbackCatalog.get('acme', 'c1')?.paused, true);
    assert.equal(resumeRollbackCatalog.get('acme', 'c1')?.nextRunAt, iso(60_000));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(rollbackRoot, { recursive: true, force: true });
    rmSync(resumeRollbackRoot, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog migrates schema 4 schedules and rejects bad pause flags', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-pause-schema-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    writeFileSync(file, JSON.stringify(rawStateV4([rawPending()])));
    const migrated = new SnapshotScheduleCatalog({ file });
    assert.equal(migrated.get('acme', 'c1')?.paused, false);
    migrated.pause('acme', 'c1');
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    assert.equal(
      (doc['schedules'] as Record<string, unknown>[])[0]!['paused'],
      true,
    );

    const expectCorrupt = (state: Record<string, unknown>): void => {
      writeFileSync(file, JSON.stringify(state));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const withoutPaused = rawPending();
    delete withoutPaused['paused'];
    expectCorrupt(rawState([withoutPaused]));
    expectCorrupt(rawState([rawPending({ paused: 'true' })]));
    expectCorrupt(rawState([rawPending({ paused: 1 })]));
    expectCorrupt(rawState([rawPending({ paused: null })]));
    expectCorrupt({
      ...rawStateV4([]),
      schedules: [rawPending()],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('SnapshotScheduleCatalog enforces separate successful and failed job history quotas', () => {
  const catalog = new SnapshotScheduleCatalog();
  const created = catalog.add(
    scheduleRecord({ successfulJobsHistoryLimit: 2, failedJobsHistoryLimit: 1 }),
  );
  assert.equal(created.successfulJobsHistoryLimit, 2);
  assert.equal(created.failedJobsHistoryLimit, 1);
  catalog.recordJobRun('acme', 'c1', BASE_MS, { snapshotId: 's1' }, { trigger: 'manual' });
  catalog.recordJobRun('acme', 'c1', BASE_MS + 1_000, { error: 'e1' }, { trigger: 'manual' });
  catalog.recordJobRun('acme', 'c1', BASE_MS + 2_000, { snapshotId: 's2' }, { trigger: 'manual' });
  catalog.recordJobRun('acme', 'c1', BASE_MS + 3_000, { error: 'e2' }, { trigger: 'manual' });
  catalog.recordJobRun('acme', 'c1', BASE_MS + 4_000, { snapshotId: 's3' }, { trigger: 'manual' });
  catalog.recordJobRun('acme', 'c1', BASE_MS + 5_000, { error: 'e3' }, { trigger: 'manual' });
  catalog.recordJobRun('acme', 'c1', BASE_MS + 6_000, { snapshotId: 's4' }, { trigger: 'manual' });
  assert.deepEqual(
    catalog.listJobs('acme', 'c1').map((job) => job.jobId),
    ['j7', 'j6', 'j5'],
  );
  assert.equal(catalog.getJob('acme', 'j1'), null);
  assert.equal(catalog.getJob('acme', 'j2'), null);
  assert.equal(catalog.getJob('acme', 'j3'), null);
  assert.equal(catalog.getJob('acme', 'j4'), null);
  assert.equal(catalog.getJob('acme', 'j5')?.snapshotId, 's3');
  assert.equal(catalog.getJob('acme', 'j6')?.error, 'e3');
  assert.equal(catalog.getJob('acme', 'j7')?.snapshotId, 's4');
  catalog.recordJobRun('acme', 'c1', BASE_MS + 7_000, { snapshotId: 's5' }, { trigger: 'manual' });
  assert.deepEqual(
    catalog.listJobs('acme', 'c1').map((job) => job.jobId),
    ['j8', 'j7', 'j6'],
  );

  const zero = new SnapshotScheduleCatalog();
  zero.add(scheduleRecord({ successfulJobsHistoryLimit: 0, failedJobsHistoryLimit: 0 }));
  const captured = zero.recordJobRun(
    'acme',
    'c1',
    BASE_MS,
    { snapshotId: 's1' },
    { trigger: 'manual' },
  );
  assert.equal(captured.job?.jobId, 'j1');
  assert.equal(captured.schedule?.lastSnapshotId, 's1');
  assert.equal(zero.getJob('acme', 'j1'), null);
  zero.recordJobRun('acme', 'c1', BASE_MS + 1_000, { error: 'e1' }, { trigger: 'manual' });
  assert.deepEqual(zero.listJobs('acme', 'c1'), []);
});

test('failed job history quota protects pending retries until they are cancelled', () => {
  const catalog = new SnapshotScheduleCatalog();
  catalog.add(
    scheduleRecord({
      failedJobsHistoryLimit: 1,
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    }),
  );
  for (let index = 1; index <= 3; index += 1) {
    catalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + index * 1_000,
      { error: `down ${index}` },
      { trigger: 'schedule' },
    );
  }
  assert.deepEqual(
    catalog.listJobs('acme', 'c1').map((job) => job.jobId),
    ['j3', 'j2', 'j1'],
  );
  assert.ok(catalog.getJob('acme', 'j1')?.nextRetryAt);
  catalog.cancelPendingRetry('acme', 'c1', 'j1', BASE_MS + 10_000);
  assert.equal(catalog.getJob('acme', 'j1')?.retryCancelledAt, iso(10_000));
  assert.equal(catalog.getJob('acme', 'j2')?.nextRetryAt, iso(1_000 + 1_000 + 10_000));
  catalog.cancelPendingRetry('acme', 'c1', 'j2', BASE_MS + 20_000);
  assert.deepEqual(
    catalog.listJobs('acme', 'c1').map((job) => job.jobId),
    ['j3', 'j2'],
  );
  assert.equal(catalog.getJob('acme', 'j1'), null);
  assert.equal(catalog.getJob('acme', 'j2')?.retryCancelledAt, iso(20_000));
});

test('SnapshotScheduleCatalog migrates schema 5 quota defaults and rejects bad quota fields', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-history-schema-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const legacy = rawStateV5([rawPending()]);
    writeFileSync(file, JSON.stringify(legacy));
    const migrated = new SnapshotScheduleCatalog({ file });
    const loaded = migrated.get('acme', 'c1');
    assert.equal(loaded?.successfulJobsHistoryLimit, DEFAULT_SNAPSHOT_SCHEDULE_SUCCESSFUL_HISTORY_LIMIT);
    assert.equal(loaded?.failedJobsHistoryLimit, DEFAULT_SNAPSHOT_SCHEDULE_FAILED_HISTORY_LIMIT);
    migrated.recordJobRun('acme', 'c1', BASE_MS, { snapshotId: 's1' }, { trigger: 'manual' });
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const stored = (doc['schedules'] as Record<string, unknown>[])[0]!;
    assert.equal(
      stored['successfulJobsHistoryLimit'],
      DEFAULT_SNAPSHOT_SCHEDULE_SUCCESSFUL_HISTORY_LIMIT,
    );
    assert.equal(stored['failedJobsHistoryLimit'], DEFAULT_SNAPSHOT_SCHEDULE_FAILED_HISTORY_LIMIT);

    const expectCorrupt = (state: Record<string, unknown>): void => {
      writeFileSync(file, JSON.stringify(state));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const withoutSuccessful = rawPending();
    delete withoutSuccessful['successfulJobsHistoryLimit'];
    expectCorrupt(rawState([withoutSuccessful]));
    const withoutFailed = rawPending();
    delete withoutFailed['failedJobsHistoryLimit'];
    expectCorrupt(rawState([withoutFailed]));
    for (const bad of [-1, 21, 1.5, '2', true, null]) {
      expectCorrupt(rawState([rawPending({ successfulJobsHistoryLimit: bad })]));
      expectCorrupt(rawState([rawPending({ failedJobsHistoryLimit: bad })]));
    }
    expectCorrupt({
      ...rawStateV5([]),
      schedules: [rawPending({ successfulJobsHistoryLimit: 2 })],
    });
    expectCorrupt({
      ...rawStateV5([]),
      schedules: [rawPending({ failedJobsHistoryLimit: 2 })],
    });

    const capturedJobs = (count: number): unknown[] =>
      Array.from({ length: count }, (_, index) =>
        rawJob({ jobId: `j${index + 1}`, snapshotId: `s${index + 1}` }),
      );
    const failedJobs = (count: number, offset: number): unknown[] =>
      Array.from({ length: count }, (_, index) =>
        rawJob({
          jobId: `j${offset + index + 1}`,
          status: 'failed',
          snapshotId: null,
          error: `boom ${index + 1}`,
        }),
      );
    expectCorrupt(rawStateV5([rawPending()], [...capturedJobs(11), ...failedJobs(10, 11)], 2, 22));
    expectCorrupt(
      rawState([rawPending()], 2, {
        nextJobSequence: capturedJobs(21).length + 1,
        jobs: capturedJobs(21),
      }),
    );
    expectCorrupt(
      rawState([rawPending()], 2, {
        nextJobSequence: failedJobs(21, 0).length + 1,
        jobs: failedJobs(21, 0),
      }),
    );
    writeFileSync(
      file,
      JSON.stringify(
        rawState([rawPending()], 2, {
          nextJobSequence: 42,
          jobs: [...capturedJobs(20), ...failedJobs(20, 20)],
        }),
      ),
    );
    const full = new SnapshotScheduleCatalog({ file });
    assert.equal(full.listJobs('acme', 'c1', { limit: 100 }).length, 40);
    expectCorrupt(
      rawState([rawPending({ successfulJobsHistoryLimit: 2, failedJobsHistoryLimit: 1 })], 2, {
        nextJobSequence: 5,
        jobs: [...capturedJobs(2), ...failedJobs(2, 2)],
      }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evaluateSnapshotScheduleConcurrency resolves allow, forbid and replace decisions', () => {
  assert.equal(evaluateSnapshotScheduleConcurrency('allow', 0), 'start');
  assert.equal(evaluateSnapshotScheduleConcurrency('allow', 3), 'start');
  assert.equal(evaluateSnapshotScheduleConcurrency('forbid', 0), 'start');
  assert.equal(evaluateSnapshotScheduleConcurrency('forbid', 1), 'skip');
  assert.equal(evaluateSnapshotScheduleConcurrency('replace', 0), 'start');
  assert.equal(evaluateSnapshotScheduleConcurrency('replace', 2), 'replace');
  assert.deepEqual([...SNAPSHOT_SCHEDULE_CONCURRENCY_POLICIES], ['allow', 'forbid', 'replace']);
  assert.equal(DEFAULT_SNAPSHOT_SCHEDULE_CONCURRENCY_POLICY, 'allow');
});

test('SnapshotScheduleCatalog reschedules a skipped run and rolls back on write failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-skip-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const catalog = new SnapshotScheduleCatalog({ file });
    catalog.nextScheduleId();
    catalog.add(scheduleRecord({ concurrencyPolicy: 'forbid' }));
    expectSyncError(
      () => catalog.rescheduleSkippedRun('acme', 'c1', Number.NaN),
      'E_VALIDATION_FAILED',
      400,
    );
    assert.equal(catalog.rescheduleSkippedRun('acme', 'c9', BASE_MS), null);
    assert.equal(catalog.rescheduleSkippedRun('beta', 'c1', BASE_MS), null);
    assert.equal(catalog.rescheduleSkippedRun('acme', 'x1', BASE_MS), null);
    const skipped = catalog.rescheduleSkippedRun('acme', 'c1', BASE_MS + 180_000);
    assert.equal(skipped?.nextRunAt, iso(240_000));
    assert.equal(skipped?.lastRunAt, null);
    assert.equal(skipped?.lastStatus, 'pending');
    assert.equal(skipped?.concurrencyPolicy, 'forbid');
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const stored = (doc['schedules'] as Record<string, unknown>[])[0]!;
    assert.equal(stored['nextRunAt'], iso(240_000));
    assert.equal(stored['concurrencyPolicy'], 'forbid');
    const reloaded = new SnapshotScheduleCatalog({ file });
    assert.equal(reloaded.get('acme', 'c1')?.nextRunAt, iso(240_000));
    assert.equal(reloaded.get('acme', 'c1')?.concurrencyPolicy, 'forbid');
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () => catalog.rescheduleSkippedRun('acme', 'c1', BASE_MS + 300_000),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(catalog.get('acme', 'c1')?.nextRunAt, iso(240_000));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog requeues abandoned runs and rolls back on write failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-requeue-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const catalog = new SnapshotScheduleCatalog({ file });
    catalog.nextScheduleId();
    catalog.add(scheduleRecord());
    catalog.nextScheduleId();
    catalog.add(
      scheduleRecord({
        scheduleId: 'c2',
        misfirePolicy: 'catchup',
        lastRunAt: iso(100_000),
        nextRunAt: iso(100_000),
        lastStatus: 'captured',
        lastSnapshotId: 's1',
      }),
    );
    catalog.nextScheduleId();
    catalog.add(scheduleRecord({ scheduleId: 'c3', paused: true, pauseReason: 'manual' }));

    expectSyncError(
      () => catalog.requeueAbandonedRun('acme', 'c1', Number.NaN),
      'E_VALIDATION_FAILED',
      400,
    );
    assert.equal(catalog.requeueAbandonedRun('acme', 'c9', BASE_MS + 120_000), null);
    assert.equal(catalog.requeueAbandonedRun('beta', 'c1', BASE_MS + 120_000), null);
    assert.equal(catalog.requeueAbandonedRun('acme', 'x1', BASE_MS + 120_000), null);
    assert.equal(catalog.requeueAbandonedRun('acme', 'c3', BASE_MS + 120_000), null);
    // A schedule still ahead of the recovery instant is left untouched.
    assert.equal(catalog.requeueAbandonedRun('acme', 'c1', BASE_MS), null);
    assert.equal(catalog.get('acme', 'c1')?.nextRunAt, iso(60_000));

    const requeued = catalog.requeueAbandonedRun('acme', 'c1', BASE_MS + 120_000);
    assert.equal(requeued?.nextRunAt, iso(120_000));
    assert.equal(requeued?.lastRunAt, null);
    assert.equal(requeued?.lastStatus, 'pending');
    assert.equal(requeued?.missedRunCount, 0);
    assert.equal(new SnapshotScheduleCatalog({ file }).get('acme', 'c1')?.nextRunAt, iso(120_000));

    // A requeue instant equal to lastRunAt is clamped forward so the persisted
    // document stays valid for misfire accounting.
    const clamped = catalog.requeueAbandonedRun('acme', 'c2', BASE_MS + 100_000);
    assert.equal(clamped?.nextRunAt, iso(100_001));
    assert.equal(new SnapshotScheduleCatalog({ file }).get('acme', 'c2')?.nextRunAt, iso(100_001));

    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () => catalog.requeueAbandonedRun('acme', 'c1', BASE_MS + 180_000),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(catalog.get('acme', 'c1')?.nextRunAt, iso(120_000));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog preserves concurrency policy across mutations and migrations', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-concurrency-schema-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const legacy = rawStateV6([rawPending()]);
    writeFileSync(file, JSON.stringify(legacy));
    const migrated = new SnapshotScheduleCatalog({ file });
    const loaded = migrated.get('acme', 'c1');
    assert.equal(loaded?.concurrencyPolicy, DEFAULT_SNAPSHOT_SCHEDULE_CONCURRENCY_POLICY);
    const recorded = migrated.recordJobRun(
      'acme',
      'c1',
      BASE_MS,
      { snapshotId: 's1' },
      { trigger: 'manual' },
    );
    assert.equal(recorded.schedule?.concurrencyPolicy, 'allow');
    assert.equal(migrated.pause('acme', 'c1').concurrencyPolicy, 'allow');
    assert.equal(migrated.resume('acme', 'c1', BASE_MS + 1_000).concurrencyPolicy, 'allow');
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const stored = (doc['schedules'] as Record<string, unknown>[])[0]!;
    assert.equal(stored['concurrencyPolicy'], 'allow');

    for (const policy of SNAPSHOT_SCHEDULE_CONCURRENCY_POLICIES) {
      writeFileSync(file, JSON.stringify(rawState([rawPending({ concurrencyPolicy: policy })])));
      const valid = new SnapshotScheduleCatalog({ file });
      assert.equal(valid.get('acme', 'c1')?.concurrencyPolicy, policy);
    }

    const expectCorrupt = (state: Record<string, unknown>): void => {
      writeFileSync(file, JSON.stringify(state));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const withoutPolicy = rawPending();
    delete withoutPolicy['concurrencyPolicy'];
    expectCorrupt(rawState([withoutPolicy]));
    for (const bad of [null, 'ALLOW', 'parallel', 1, true, ['allow']]) {
      expectCorrupt(rawState([rawPending({ concurrencyPolicy: bad })]));
    }
    const legacyWithPolicy = rawPending({ concurrencyPolicy: 'forbid' });
    expectCorrupt({ ...rawStateV6([]), schedules: [legacyWithPolicy] });
    const v5WithPolicy = rawPending({ concurrencyPolicy: 'replace' });
    expectCorrupt({ ...rawStateV5([]), schedules: [v5WithPolicy] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evaluateSnapshotScheduleStartingDeadline classifies late ticks and validates inputs', () => {
  assert.equal(evaluateSnapshotScheduleStartingDeadline(null, 0, Number.MAX_SAFE_INTEGER), false);
  assert.equal(evaluateSnapshotScheduleStartingDeadline(30, 60_000, 90_000), false);
  assert.equal(evaluateSnapshotScheduleStartingDeadline(30, 60_000, 90_001), true);
  assert.equal(
    evaluateSnapshotScheduleStartingDeadline(
      MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
      BASE_MS,
      BASE_MS + 999,
    ),
    false,
  );
  assert.equal(
    evaluateSnapshotScheduleStartingDeadline(
      MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
      BASE_MS,
      BASE_MS + 1_001,
    ),
    true,
  );
  const maxDeadline = MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS;
  assert.equal(
    evaluateSnapshotScheduleStartingDeadline(maxDeadline, BASE_MS, BASE_MS + maxDeadline * 1000),
    false,
  );
  assert.equal(
    evaluateSnapshotScheduleStartingDeadline(maxDeadline, BASE_MS, BASE_MS + maxDeadline * 1000 + 1),
    true,
  );
  for (const bad of [0, -1, 1.5, maxDeadline + 1, '30', true]) {
    expectSyncError(
      () => evaluateSnapshotScheduleStartingDeadline(bad as number, 0, 1),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  expectSyncError(
    () => evaluateSnapshotScheduleStartingDeadline(null, Number.NaN, 1),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () => evaluateSnapshotScheduleStartingDeadline(30, 0, Number.POSITIVE_INFINITY),
    'E_VALIDATION_FAILED',
    400,
  );
  assert.equal(MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS, 1);
  assert.equal(MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS, 86_400);
  assert.equal(DEFAULT_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS, null);
});

test('SnapshotScheduleCatalog preserves the starting deadline across mutations and migrations', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-deadline-schema-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    writeFileSync(file, JSON.stringify(rawStateV7([rawPending()])));
    const migrated = new SnapshotScheduleCatalog({ file });
    assert.equal(
      migrated.get('acme', 'c1')?.startingDeadlineSeconds,
      DEFAULT_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
    );
    const recorded = migrated.recordJobRun(
      'acme',
      'c1',
      BASE_MS,
      { snapshotId: 's1' },
      { trigger: 'manual' },
    );
    assert.equal(recorded.schedule?.startingDeadlineSeconds, null);
    assert.equal(migrated.pause('acme', 'c1').startingDeadlineSeconds, null);
    assert.equal(
      migrated.resume('acme', 'c1', BASE_MS + 1_000).startingDeadlineSeconds,
      null,
    );
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const stored = (doc['schedules'] as Record<string, unknown>[])[0]!;
    assert.equal(stored['startingDeadlineSeconds'], null);

    for (const deadline of [
      MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
      MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
    ]) {
      writeFileSync(file, JSON.stringify(rawState([rawPending({ startingDeadlineSeconds: deadline })])));
      const loaded = new SnapshotScheduleCatalog({ file });
      assert.equal(loaded.get('acme', 'c1')?.startingDeadlineSeconds, deadline);
      assert.equal(
        loaded.rescheduleSkippedRun('acme', 'c1', BASE_MS + 120_000)?.startingDeadlineSeconds,
        deadline,
      );
      const afterRun = loaded.recordJobRun(
        'acme',
        'c1',
        BASE_MS,
        { snapshotId: 's2' },
        { trigger: 'schedule' },
      );
      assert.equal(afterRun.schedule?.startingDeadlineSeconds, deadline);
    }
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(
      (persisted['schedules'] as Record<string, unknown>[])[0]!['startingDeadlineSeconds'],
      MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
    );

    const expectCorrupt = (state: Record<string, unknown>): void => {
      writeFileSync(file, JSON.stringify(state));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const missingDeadline = rawPending();
    delete missingDeadline['startingDeadlineSeconds'];
    expectCorrupt(rawState([missingDeadline]));
    for (const bad of [
      0,
      -1,
      MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS + 1,
      1.5,
      '30',
      true,
      [],
    ]) {
      expectCorrupt(rawState([rawPending({ startingDeadlineSeconds: bad })]));
    }
    expectCorrupt({
      ...rawStateV7([]),
      schedules: [rawPending({ startingDeadlineSeconds: 30 })],
    });
    const v6WithDeadline = rawPending({ startingDeadlineSeconds: 30 });
    delete v6WithDeadline['concurrencyPolicy'];
    delete v6WithDeadline['activeDeadlineSeconds'];
    expectCorrupt({ ...rawStateV6([]), schedules: [v6WithDeadline] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('evaluateSnapshotScheduleActiveDeadline classifies late runs and validates inputs', () => {
  assert.equal(evaluateSnapshotScheduleActiveDeadline(null, 0, Number.MAX_SAFE_INTEGER), false);
  assert.equal(evaluateSnapshotScheduleActiveDeadline(30, 60_000, 90_000), false);
  assert.equal(evaluateSnapshotScheduleActiveDeadline(30, 60_000, 90_001), true);
  assert.equal(
    evaluateSnapshotScheduleActiveDeadline(
      MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
      BASE_MS,
      BASE_MS + 999,
    ),
    false,
  );
  assert.equal(
    evaluateSnapshotScheduleActiveDeadline(
      MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
      BASE_MS,
      BASE_MS + 1_000,
    ),
    false,
  );
  assert.equal(
    evaluateSnapshotScheduleActiveDeadline(
      MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
      BASE_MS,
      BASE_MS + 1_001,
    ),
    true,
  );
  const maxDeadline = MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS;
  assert.equal(
    evaluateSnapshotScheduleActiveDeadline(maxDeadline, BASE_MS, BASE_MS + maxDeadline * 1000),
    false,
  );
  assert.equal(
    evaluateSnapshotScheduleActiveDeadline(maxDeadline, BASE_MS, BASE_MS + maxDeadline * 1000 + 1),
    true,
  );
  for (const bad of [0, -1, 1.5, maxDeadline + 1, '30', true]) {
    expectSyncError(
      () => evaluateSnapshotScheduleActiveDeadline(bad as number, 0, 1),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  expectSyncError(
    () => evaluateSnapshotScheduleActiveDeadline(null, Number.NaN, 1),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () => evaluateSnapshotScheduleActiveDeadline(30, 0, Number.POSITIVE_INFINITY),
    'E_VALIDATION_FAILED',
    400,
  );
  assert.equal(MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS, 1);
  assert.equal(MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS, 86_400);
  assert.equal(DEFAULT_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS, null);
});

test('SnapshotScheduleCatalog preserves the active deadline across mutations and migrations', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-active-deadline-schema-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    writeFileSync(file, JSON.stringify(rawStateV8([rawPending()])));
    const migrated = new SnapshotScheduleCatalog({ file });
    assert.equal(
      migrated.get('acme', 'c1')?.activeDeadlineSeconds,
      DEFAULT_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
    );
    const recorded = migrated.recordJobRun(
      'acme',
      'c1',
      BASE_MS,
      { snapshotId: 's1' },
      { trigger: 'manual' },
    );
    assert.equal(recorded.schedule?.activeDeadlineSeconds, null);
    assert.equal(migrated.pause('acme', 'c1').activeDeadlineSeconds, null);
    assert.equal(
      migrated.resume('acme', 'c1', BASE_MS + 1_000).activeDeadlineSeconds,
      null,
    );
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const stored = (doc['schedules'] as Record<string, unknown>[])[0]!;
    assert.equal(stored['activeDeadlineSeconds'], null);

    for (const deadline of [
      MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
      MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
    ]) {
      writeFileSync(
        file,
        JSON.stringify(rawState([rawPending({ activeDeadlineSeconds: deadline })])),
      );
      const loaded = new SnapshotScheduleCatalog({ file });
      assert.equal(loaded.get('acme', 'c1')?.activeDeadlineSeconds, deadline);
      assert.equal(
        loaded.rescheduleSkippedRun('acme', 'c1', BASE_MS + 120_000)?.activeDeadlineSeconds,
        deadline,
      );
      const afterRun = loaded.recordJobRun(
        'acme',
        'c1',
        BASE_MS,
        { snapshotId: 's2' },
        { trigger: 'schedule' },
      );
      assert.equal(afterRun.schedule?.activeDeadlineSeconds, deadline);
    }
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(
      (persisted['schedules'] as Record<string, unknown>[])[0]!['activeDeadlineSeconds'],
      MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
    );

    const expectCorrupt = (state: Record<string, unknown>): void => {
      writeFileSync(file, JSON.stringify(state));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const missingDeadline = rawPending();
    delete missingDeadline['activeDeadlineSeconds'];
    expectCorrupt(rawState([missingDeadline]));
    for (const bad of [
      0,
      -1,
      MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS + 1,
      1.5,
      '30',
      true,
      [],
    ]) {
      expectCorrupt(rawState([rawPending({ activeDeadlineSeconds: bad })]));
    }
    expectCorrupt({
      ...rawStateV8([]),
      schedules: [rawPending({ activeDeadlineSeconds: 30 })],
    });
    expectCorrupt({
      ...rawStateV7([]),
      schedules: [rawPending({ activeDeadlineSeconds: 30 })],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('parseSnapshotSchedulePatchBody accepts editable fields and rejects everything else', () => {
  assert.deepEqual([...SNAPSHOT_SCHEDULE_PATCH_BODY_KEYS], [
    'intervalSeconds',
    'retention',
    'retryPolicy',
    'successfulJobsHistoryLimit',
    'failedJobsHistoryLimit',
    'concurrencyPolicy',
    'startingDeadlineSeconds',
    'activeDeadlineSeconds',
    'misfirePolicy',
    'missedRunThreshold',
  ]);
  const full = parseSnapshotSchedulePatchBody({
    intervalSeconds: 120,
    retention: { keepLast: 3, maxAgeSeconds: 3600 },
    retryPolicy: { maxRetries: 2, baseDelaySeconds: 5, maxDelaySeconds: 30 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    successfulJobsHistoryLimit: 4,
    failedJobsHistoryLimit: 5,
    concurrencyPolicy: 'replace',
    startingDeadlineSeconds: 30,
    activeDeadlineSeconds: 45,
    misfirePolicy: 'fire-once',
    missedRunThreshold: 3,
  });
  assert.deepEqual(full, {
    intervalSeconds: 120,
    retention: { keepLast: 3, maxAgeSeconds: 3600 },
    retryPolicy: { maxRetries: 2, baseDelaySeconds: 5, maxDelaySeconds: 30 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    successfulJobsHistoryLimit: 4,
    failedJobsHistoryLimit: 5,
    concurrencyPolicy: 'replace',
    startingDeadlineSeconds: 30,
    activeDeadlineSeconds: 45,
    misfirePolicy: 'fire-once',
    missedRunThreshold: 3,
  });
  assert.deepEqual(parseSnapshotSchedulePatchBody({ intervalSeconds: 60 }), {
    intervalSeconds: 60,
  });
  assert.deepEqual(
    parseSnapshotSchedulePatchBody({
      retryPolicy: null,
      startingDeadlineSeconds: null,
      activeDeadlineSeconds: null,
    }),
    { retryPolicy: null, startingDeadlineSeconds: null, activeDeadlineSeconds: null },
  );
  assert.deepEqual(
    parseSnapshotSchedulePatchBody({
      retention: { keepLast: 1 },
      successfulJobsHistoryLimit: MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
      failedJobsHistoryLimit: MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
    }),
    {
      retention: { keepLast: 1, maxAgeSeconds: null },
      successfulJobsHistoryLimit: MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
      failedJobsHistoryLimit: MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
    },
  );
  assert.deepEqual(
    parseSnapshotSchedulePatchBody({
      startingDeadlineSeconds: MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
      activeDeadlineSeconds: MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
      intervalSeconds: MAX_SNAPSHOT_INTERVAL_SECONDS,
      concurrencyPolicy: 'forbid',
    }),
    {
      startingDeadlineSeconds: MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
      activeDeadlineSeconds: MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
      intervalSeconds: MAX_SNAPSHOT_INTERVAL_SECONDS,
      concurrencyPolicy: 'forbid',
    },
  );
  for (const bad of [null, undefined, [], 'x', 7]) {
    expectSyncError(() => parseSnapshotSchedulePatchBody(bad), 'E_VALIDATION_FAILED', 400);
  }
  const rejections: unknown[] = [
    {},
    { table: 'orders' },
    { paused: true },
    { scheduleId: 'c1' },
    { nextRunAt: BASE_ISO },
    { unknownField: 1 },
    { intervalSeconds: 0 },
    { intervalSeconds: MIN_SNAPSHOT_INTERVAL_SECONDS - 1 },
    { intervalSeconds: MAX_SNAPSHOT_INTERVAL_SECONDS + 1 },
    { intervalSeconds: 1.5 },
    { intervalSeconds: '60' },
    { intervalSeconds: null },
    { retention: null },
    { retention: { keepLast: 0 } },
    { retention: { keepLast: 1, maxAgeSeconds: -1 } },
    { retention: { keepLast: 1, extra: true } },
    { retryPolicy: 'none' },
    { retryPolicy: { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 5 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
    { retryPolicy: { maxRetries: -1, baseDelaySeconds: 1, maxDelaySeconds: 1 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
    { successfulJobsHistoryLimit: -1 },
    { successfulJobsHistoryLimit: MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT + 1 },
    { successfulJobsHistoryLimit: 1.5 },
    { failedJobsHistoryLimit: -1 },
    { failedJobsHistoryLimit: MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT + 1 },
    { failedJobsHistoryLimit: '3' },
    { concurrencyPolicy: 'skip' },
    { concurrencyPolicy: 1 },
    { startingDeadlineSeconds: true },
    { startingDeadlineSeconds: 0 },
    { startingDeadlineSeconds: MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS + 1 },
    { activeDeadlineSeconds: true },
    { activeDeadlineSeconds: 0 },
    { activeDeadlineSeconds: MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS + 1 },
    { activeDeadlineSeconds: 1.5 },
    { misfirePolicy: null },
    { misfirePolicy: 'catch-up' },
    { misfirePolicy: 1 },
    { misfirePolicy: true },
  ];
  for (const input of rejections) {
    expectSyncError(
      () => parseSnapshotSchedulePatchBody(input),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  assert.equal(parseSnapshotSchedulePatchBody({ retryPolicy: null }).retryPolicy, null);
});

test('SnapshotScheduleCatalog updates schedules in place and trims history quotas', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-edit-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const catalog = new SnapshotScheduleCatalog({ file });
    catalog.nextScheduleId();
    catalog.add(
      scheduleRecord({
        concurrencyPolicy: 'forbid',
        startingDeadlineSeconds: 30,
        activeDeadlineSeconds: 45,
        successfulJobsHistoryLimit: 3,
        failedJobsHistoryLimit: 3,
      }),
    );
    expectSyncError(
      () => catalog.update('acme', 'c1', { intervalSeconds: 30 }, Number.NaN),
      'E_VALIDATION_FAILED',
      400,
    );
    expectSyncError(
      () => catalog.update('acme', 'c9', { intervalSeconds: 30 }, BASE_MS),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.update('beta', 'c1', { intervalSeconds: 30 }, BASE_MS),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.update('acme', 'x1', { intervalSeconds: 30 }, BASE_MS),
      'E_NOT_FOUND',
      404,
    );

    // Non-interval edits keep nextRunAt and every untouched field.
    const renamedRetention = catalog.update(
      'acme',
      'c1',
      {
        retention: { keepLast: 5, maxAgeSeconds: 600 },
        retryPolicy: { maxRetries: 2, baseDelaySeconds: 4, maxDelaySeconds: 40 , jitterPercent: 0, nonRetryableErrorCodes: [] },
        concurrencyPolicy: 'allow',
        startingDeadlineSeconds: 15,
        activeDeadlineSeconds: null,
      },
      BASE_MS + 5_000,
    );
    assert.equal(renamedRetention.nextRunAt, iso(60_000));
    assert.deepEqual(renamedRetention.retention, { keepLast: 5, maxAgeSeconds: 600 });
    assert.deepEqual(renamedRetention.retryPolicy, {
      maxRetries: 2,
      baseDelaySeconds: 4,
      maxDelaySeconds: 40,
      jitterPercent: 0,
      nonRetryableErrorCodes: [],
    });
    assert.equal(renamedRetention.concurrencyPolicy, 'allow');
    assert.equal(renamedRetention.startingDeadlineSeconds, 15);
    assert.equal(renamedRetention.activeDeadlineSeconds, null);
    assert.equal(renamedRetention.successfulJobsHistoryLimit, 3);
    assert.equal(renamedRetention.failedJobsHistoryLimit, 3);
    assert.equal(renamedRetention.createdAt, BASE_ISO);
    assert.equal(renamedRetention.table, 'orders');

    // Re-applying the same interval keeps nextRunAt; a new interval restarts it.
    const sameInterval = catalog.update('acme', 'c1', { intervalSeconds: 60 }, BASE_MS + 9_000);
    assert.equal(sameInterval.nextRunAt, iso(60_000));
    const faster = catalog.update('acme', 'c1', { intervalSeconds: 30 }, BASE_MS + 10_000);
    assert.equal(faster.intervalSeconds, 30);
    assert.equal(faster.nextRunAt, iso(40_000));
    assert.equal(catalog.resume('acme', 'c1', BASE_MS + 10_000).nextRunAt, iso(40_000));

    // Patching a paused schedule keeps its pause state and advances the wait on interval edits.
    assert.equal(catalog.pause('acme', 'c1').paused, true);
    const pausedEdit = catalog.update('acme', 'c1', { intervalSeconds: 600 }, BASE_MS + 20_000);
    assert.equal(pausedEdit.paused, true);
    assert.equal(pausedEdit.nextRunAt, iso(620_000));
    assert.equal(catalog.resume('acme', 'c1', BASE_MS + 20_000).paused, false);

    const cleared = catalog.update('acme', 'c1', { retryPolicy: null }, BASE_MS + 20_000);
    assert.equal(cleared.retryPolicy, null);
    assert.equal(cleared.activeDeadlineSeconds, null);

    // Shrinking a history quota trims that schedule's existing jobs immediately.
    for (let index = 0; index < 4; index += 1) {
      catalog.recordJobRun('acme', 'c1', BASE_MS + index, { snapshotId: `s${index + 1}` }, {
        trigger: 'manual',
      });
    }
    assert.equal(catalog.listJobs('acme', 'c1', { limit: 10 }).length, 3);
    const shrunk = catalog.update(
      'acme',
      'c1',
      { successfulJobsHistoryLimit: 2, failedJobsHistoryLimit: 1 },
      BASE_MS + 30_000,
    );
    assert.equal(shrunk.successfulJobsHistoryLimit, 2);
    assert.equal(shrunk.failedJobsHistoryLimit, 1);
    const remaining = catalog.listJobs('acme', 'c1', { limit: 10 });
    assert.deepEqual(
      remaining.map((job) => job.jobId),
      ['j4', 'j3'],
    );

    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    assert.equal((doc['jobs'] as unknown[]).length, 2);
    const stored = (doc['schedules'] as Record<string, unknown>[])[0]!;
    assert.equal(stored['intervalSeconds'], 600);
    assert.equal(stored['successfulJobsHistoryLimit'], 2);
    assert.equal(stored['failedJobsHistoryLimit'], 1);
    assert.equal(stored['retryPolicy'], null);
    const reloaded = new SnapshotScheduleCatalog({ file });
    assert.equal(reloaded.get('acme', 'c1')?.intervalSeconds, 600);
    assert.equal(reloaded.get('acme', 'c1')?.nextRunAt, iso(600_003));
    assert.equal(reloaded.listJobs('acme', 'c1', { limit: 10 }).length, 2);

    // A failed write rolls back both the schedule and the trimmed job timeline.
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () => catalog.update('acme', 'c1', { intervalSeconds: 900 }, BASE_MS + 40_000),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(catalog.get('acme', 'c1')?.intervalSeconds, 600);
    assert.equal(catalog.get('acme', 'c1')?.nextRunAt, iso(600_003));
    assert.equal(catalog.listJobs('acme', 'c1', { limit: 10 }).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog retimes pending retries when the retry policy changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-retime-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const catalog = new SnapshotScheduleCatalog({ file });
    assert.equal(catalog.nextScheduleId().scheduleId, 'c1');
    assert.equal(catalog.nextScheduleId().scheduleId, 'c2');
    const policy = { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] };
    catalog.add(scheduleRecord({ retryPolicy: policy }));
    catalog.add(scheduleRecord({ scheduleId: 'c2', nextRunAt: iso(60_000), retryPolicy: policy }));
    const at = BASE_MS + 60_000;
    const c1Fail = catalog.recordJobRun(
      'acme',
      'c1',
      at,
      { error: 'down' },
      { trigger: 'manual', finishedAtMs: at + 1_000 },
    );
    assert.equal(c1Fail.job?.jobId, 'j1');
    assert.equal(c1Fail.job?.nextRetryAt, iso(71_000));
    const c2Fail = catalog.recordJobRun(
      'acme',
      'c2',
      at,
      { error: 'down' },
      { trigger: 'manual', finishedAtMs: at + 1_000 },
    );
    assert.equal(c2Fail.job?.jobId, 'j2');
    assert.equal(c2Fail.job?.nextRetryAt, iso(71_000));

    // Re-applying identical policy values and editing unrelated fields keep pending retries.
    catalog.update(
      'acme',
      'c1',
      { retryPolicy: { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
      BASE_MS + 65_000,
    );
    assert.equal(catalog.getJob('acme', 'j1')?.nextRetryAt, iso(71_000));
    catalog.update('acme', 'c1', { intervalSeconds: 120 }, BASE_MS + 66_000);
    assert.equal(catalog.getJob('acme', 'j1')?.nextRetryAt, iso(71_000));

    // A slower policy moves only the edited schedule's pending retry and reloads cleanly.
    catalog.update(
      'acme',
      'c1',
      { retryPolicy: { maxRetries: 3, baseDelaySeconds: 20, maxDelaySeconds: 90 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
      BASE_MS + 70_000,
    );
    assert.equal(catalog.getJob('acme', 'j1')?.nextRetryAt, iso(81_000));
    assert.equal(catalog.getJob('acme', 'j2')?.nextRetryAt, iso(71_000));
    const reopened = new SnapshotScheduleCatalog({ file });
    assert.equal(reopened.getJob('acme', 'j1')?.nextRetryAt, iso(81_000));
    assert.equal(reopened.getJob('acme', 'j2')?.nextRetryAt, iso(71_000));

    // A faster policy pulls the pending retry forward and honors maxDelaySeconds.
    reopened.update(
      'acme',
      'c1',
      { retryPolicy: { maxRetries: 3, baseDelaySeconds: 5, maxDelaySeconds: 7 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
      BASE_MS + 80_000,
    );
    assert.equal(reopened.getJob('acme', 'j1')?.nextRetryAt, iso(66_000));
    assert.equal(reopened.dueRetries(BASE_MS + 66_000)[0]?.job.jobId, 'j1');

    // A policy that no longer allows the first attempt cancels the pending retry.
    const narrowed = reopened.update(
      'acme',
      'c1',
      { retryPolicy: { maxRetries: 1, baseDelaySeconds: 30, maxDelaySeconds: 30 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
      BASE_MS + 82_000,
    );
    assert.equal(narrowed.retryPolicy?.maxRetries, 1);
    assert.equal(reopened.getJob('acme', 'j1')?.nextRetryAt, iso(91_000));
    assert.equal(reopened.getJob('acme', 'j1')?.retryCancelledAt, null);
    const afterNarrow = new SnapshotScheduleCatalog({ file });
    assert.equal(afterNarrow.getJob('acme', 'j1')?.nextRetryAt, iso(91_000));
    assert.deepEqual(
      afterNarrow.dueRetries(BASE_MS + 90_999).filter((entry) => entry.schedule.scheduleId === 'c1'),
      [],
    );
    assert.equal(
      afterNarrow
        .dueRetries(BASE_MS + 91_000)
        .find((entry) => entry.schedule.scheduleId === 'c1')?.job.jobId,
      'j1',
    );

    // A second attempt pending above a lowered maxRetries is cancelled as well.
    const secondAttempt = afterNarrow.recordJobRun(
      'acme',
      'c2',
      BASE_MS + 71_000,
      { error: 'still down' },
      { trigger: 'auto', retryOf: 'j2', finishedAtMs: BASE_MS + 72_000 },
    );
    assert.equal(secondAttempt.job?.jobId, 'j3');
    assert.equal(secondAttempt.job?.attempt, 2);
    assert.equal(secondAttempt.job?.nextRetryAt, iso(92_000));
    assert.equal(afterNarrow.getJob('acme', 'j2')?.nextRetryAt, null);
    afterNarrow.update(
      'acme',
      'c2',
      { retryPolicy: { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
      BASE_MS + 83_000,
    );
    assert.equal(afterNarrow.getJob('acme', 'j3')?.nextRetryAt, null);
    assert.equal(afterNarrow.getJob('acme', 'j3')?.retryCancelledAt, iso(83_000));
    const afterSecondAttempt = new SnapshotScheduleCatalog({ file });
    assert.equal(afterSecondAttempt.getJob('acme', 'j3')?.retryCancelledAt, iso(83_000));

    // Clearing the policy cancels remaining pending retries without resurrecting them later.
    assert.equal(afterSecondAttempt.nextScheduleId().scheduleId, 'c3');
    afterSecondAttempt.add(scheduleRecord({ scheduleId: 'c3', nextRunAt: iso(60_000), retryPolicy: policy }));
    afterSecondAttempt.recordJobRun(
      'acme',
      'c3',
      at,
      { error: 'down' },
      { trigger: 'manual', finishedAtMs: at + 1_000 },
    );
    afterSecondAttempt.update('acme', 'c3', { retryPolicy: null }, BASE_MS + 84_000);
    assert.equal(afterSecondAttempt.getJob('acme', 'j4')?.nextRetryAt, null);
    assert.equal(afterSecondAttempt.getJob('acme', 'j4')?.retryCancelledAt, iso(84_000));
    afterSecondAttempt.update('acme', 'c3', { retryPolicy: policy }, BASE_MS + 85_000);
    assert.equal(afterSecondAttempt.getJob('acme', 'j4')?.nextRetryAt, null);
    assert.equal(afterSecondAttempt.getJob('acme', 'j4')?.retryCancelledAt, iso(84_000));
    const restored = new SnapshotScheduleCatalog({ file });
    assert.equal(restored.getJob('acme', 'j4')?.nextRetryAt, null);

    // A cancellation stamp is never earlier than the job finished even for an earlier edit clock.
    assert.equal(restored.nextScheduleId().scheduleId, 'c4');
    restored.add(scheduleRecord({ scheduleId: 'c4', nextRunAt: iso(60_000), retryPolicy: policy }));
    restored.recordJobRun(
      'acme',
      'c4',
      at,
      { error: 'down' },
      { trigger: 'manual', finishedAtMs: at + 1_000 },
    );
    restored.update('acme', 'c4', { retryPolicy: null }, BASE_MS + 60_500);
    assert.equal(restored.getJob('acme', 'j5')?.retryCancelledAt, iso(61_000));
    const afterClamp = new SnapshotScheduleCatalog({ file });
    assert.equal(afterClamp.getJob('acme', 'j5')?.retryCancelledAt, iso(61_000));
    assert.equal(
      afterClamp.getJob('acme', 'j5')?.retryCancelledReason,
      SNAPSHOT_SCHEDULE_POLICY_CANCEL_REASON,
    );

    // Enabling a policy never revives failed jobs recorded while retries were disabled.
    const enabling = new SnapshotScheduleCatalog();
    enabling.add(scheduleRecord({ scheduleId: 'c1', retryPolicy: null }));
    const parked = enabling.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 1_000,
      { error: 'old failure' },
      { trigger: 'manual', finishedAtMs: BASE_MS + 2_000 },
    );
    assert.equal(parked.job?.nextRetryAt, null);
    assert.equal(parked.job?.retryCancelledAt, null);
    enabling.update(
      'acme',
      'c1',
      { retryPolicy: { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 20 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
      BASE_MS + 5_000,
    );
    assert.equal(enabling.getJob('acme', 'j1')?.nextRetryAt, null);
    assert.equal(enabling.getJob('acme', 'j1')?.retryCancelledAt, iso(5_000));
    assert.deepEqual(enabling.dueRetries(BASE_MS + 1_000_000), []);

    // Captured jobs are never touched by a policy edit.
    const capturedSafe = new SnapshotScheduleCatalog();
    capturedSafe.add(
      scheduleRecord({
        retryPolicy: { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 20 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      }),
    );
    const done = capturedSafe.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 1_000,
      { snapshotId: 's1' },
      { trigger: 'manual' },
    );
    capturedSafe.update(
      'acme',
      'c1',
      { retryPolicy: { maxRetries: 2, baseDelaySeconds: 20, maxDelaySeconds: 20 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
      BASE_MS + 5_000,
    );
    assert.equal(capturedSafe.getJob('acme', done.job!.jobId)?.status, 'captured');
    assert.equal(capturedSafe.getJob('acme', done.job!.jobId)?.nextRetryAt, null);
    assert.equal(capturedSafe.getJob('acme', done.job!.jobId)?.retryCancelledAt, null);

    // A failed write rolls back both the policy and the retimed job timeline.
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () =>
        afterClamp.update(
          'acme',
          'c2',
          { retryPolicy: { maxRetries: 2, baseDelaySeconds: 1, maxDelaySeconds: 2 , jitterPercent: 0, nonRetryableErrorCodes: [] } },
          BASE_MS + 90_000,
        ),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    assert.equal(afterClamp.get('acme', 'c2')?.retryPolicy?.maxRetries, 1);
    assert.equal(afterClamp.getJob('acme', 'j3')?.retryCancelledAt, iso(83_000));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evaluateSnapshotScheduleMissedRuns counts missed grid points and validates inputs', () => {
  assert.equal(evaluateSnapshotScheduleMissedRuns(60, BASE_MS, BASE_MS), 0);
  assert.equal(evaluateSnapshotScheduleMissedRuns(60, BASE_MS, BASE_MS - 1), 0);
  assert.equal(evaluateSnapshotScheduleMissedRuns(60, BASE_MS, BASE_MS + 1), 1);
  assert.equal(evaluateSnapshotScheduleMissedRuns(60, BASE_MS, BASE_MS + 59_999), 1);
  assert.equal(evaluateSnapshotScheduleMissedRuns(60, BASE_MS, BASE_MS + 60_000), 1);
  assert.equal(evaluateSnapshotScheduleMissedRuns(60, BASE_MS, BASE_MS + 60_001), 2);
  assert.equal(evaluateSnapshotScheduleMissedRuns(60, BASE_MS, BASE_MS + 90_001), 2);
  assert.equal(evaluateSnapshotScheduleMissedRuns(60, BASE_MS, BASE_MS + 150_000), 3);
  assert.equal(evaluateSnapshotScheduleMissedRuns(1, BASE_MS, BASE_MS + 1_500), 2);
  assert.equal(evaluateSnapshotScheduleMissedRuns(3_600, BASE_MS, BASE_MS + 13_800_000), 4);
  assert.equal(
    evaluateSnapshotScheduleMissedRuns(1, 0, Number.MAX_VALUE),
    MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS,
  );
  for (const [intervalSeconds, scheduledAt, nowMs] of [
    [1.5, BASE_MS, BASE_MS + 1],
    [0, BASE_MS, BASE_MS + 1],
    [MAX_SNAPSHOT_INTERVAL_SECONDS + 1, BASE_MS, BASE_MS + 1],
    [60, Number.NaN, BASE_MS],
    [60, BASE_MS, Number.POSITIVE_INFINITY],
  ] as const) {
    expectSyncError(
      () => evaluateSnapshotScheduleMissedRuns(intervalSeconds, scheduledAt, nowMs),
      'E_VALIDATION_FAILED',
      400,
    );
  }
});

test('SnapshotScheduleCatalog records misfires, clamps counters and rolls back failed writes', () => {
  const catalog = new SnapshotScheduleCatalog();
  catalog.add(scheduleRecord({ startingDeadlineSeconds: 30 }));
  assert.equal(catalog.recordMisfire('acme', 'missing', 1, BASE_MS, true), null);
  assert.equal(catalog.recordMisfire('other', 'c1', 1, BASE_MS, true), null);
  assert.equal(catalog.recordMisfire('acme', 'bad-id', 1, BASE_MS, true), null);
  for (const [missedRuns, missedAtMs] of [
    [0, BASE_MS],
    [-1, BASE_MS],
    [1.5, BASE_MS],
    [Number.MAX_SAFE_INTEGER + 1, BASE_MS],
    [1, Number.NaN],
    [1, Number.POSITIVE_INFINITY],
  ] as const) {
    expectSyncError(
      () => catalog.recordMisfire('acme', 'c1', missedRuns, missedAtMs, true),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  const skipped = catalog.recordMisfire('acme', 'c1', 3, BASE_MS + 90_000, true)!;
  assert.equal(skipped.missedRunCount, 3);
  assert.equal(skipped.lastMissedAt, iso(90_000));
  assert.equal(skipped.nextRunAt, iso(150_000));
  assert.equal(skipped.misfirePolicy, 'skip');
  const late = catalog.recordMisfire('acme', 'c1', 2, BASE_MS + 200_000, false)!;
  assert.equal(late.missedRunCount, 5);
  assert.equal(late.lastMissedAt, iso(200_000));
  assert.equal(late.nextRunAt, iso(150_000));

  const capped = new SnapshotScheduleCatalog();
  capped.add(
    scheduleRecord({
      scheduleId: 'c1',
      missedRunCount: MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS - 1,
      lastMissedAt: iso(0),
    }),
  );
  const clamped = capped.recordMisfire('acme', 'c1', 5, BASE_MS + 60_000, true)!;
  assert.equal(clamped.missedRunCount, MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS);

  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-misfire-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const persisted = new SnapshotScheduleCatalog({ file });
    persisted.nextScheduleId();
    persisted.add(scheduleRecord({ startingDeadlineSeconds: 30, misfirePolicy: 'fire-once' }));
    persisted.recordMisfire('acme', 'c1', 2, BASE_MS + 90_000, false);
    const reopened = new SnapshotScheduleCatalog({ file });
    const reloaded = reopened.get('acme', 'c1')!;
    assert.equal(reloaded.misfirePolicy, 'fire-once');
    assert.equal(reloaded.missedRunCount, 2);
    assert.equal(reloaded.lastMissedAt, iso(90_000));
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const rollbackRoot = mkdtempSync(join(tmpdir(), 'novadb-schedules-misfire-rollback-'));
  try {
    const rollbackFile = join(rollbackRoot, SNAPSHOT_SCHEDULES_FILE);
    const rollback = new SnapshotScheduleCatalog({ file: rollbackFile });
    rollback.add(scheduleRecord({ startingDeadlineSeconds: 30 }));
    rmSync(rollbackRoot, { recursive: true, force: true });
    expectSyncError(
      () => rollback.recordMisfire('acme', 'c1', 2, BASE_MS + 90_000, true),
      'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
      500,
    );
    const kept = rollback.get('acme', 'c1')!;
    assert.equal(kept.missedRunCount, 0);
    assert.equal(kept.lastMissedAt, null);
    assert.equal(kept.nextRunAt, iso(60_000));
  } finally {
    rmSync(rollbackRoot, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog migrates schema 9 schedules and rejects corrupt misfire state', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-misfire-migrate-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    writeFileSync(file, JSON.stringify(rawStateV9([rawPending({ startingDeadlineSeconds: 30 })])));
    const legacy = new SnapshotScheduleCatalog({ file });
    const migrated = legacy.get('acme', 'c1')!;
    assert.equal(migrated.misfirePolicy, DEFAULT_SNAPSHOT_SCHEDULE_MISFIRE_POLICY);
    assert.equal(migrated.missedRunCount, 0);
    assert.equal(migrated.lastMissedAt, null);
    assert.equal(migrated.startingDeadlineSeconds, 30);
    legacy.update('acme', 'c1', { misfirePolicy: 'fire-once' }, BASE_MS + 60_000);
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);

    const expectCorrupt = (doc: unknown): void => {
      writeFileSync(file, JSON.stringify(doc));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const v9WithNewField = rawStateV9([rawPending()]);
    (v9WithNewField['schedules'] as Record<string, unknown>[])[0]!['misfirePolicy'] = 'skip';
    expectCorrupt(v9WithNewField);
    expectCorrupt(rawState([rawPending({ extra: true })]));
    expectCorrupt(rawState([rawPending({ misfirePolicy: 'catch-up' })]));
    expectCorrupt(rawState([rawPending({ misfirePolicy: null })]));
    expectCorrupt(rawState([rawPending({ misfirePolicy: 1 })]));
    expectCorrupt(rawState([rawPending({ misfirePolicy: undefined })]));
    expectCorrupt(rawState([rawPending({ missedRunCount: -1 })]));
    expectCorrupt(rawState([rawPending({ missedRunCount: 1.5 })]));
    expectCorrupt(rawState([rawPending({ missedRunCount: '1' })]));
    expectCorrupt(rawState([rawPending({ missedRunCount: MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS + 1 })]));
    expectCorrupt(rawState([rawPending({ missedRunCount: 1 })]));
    expectCorrupt(rawState([rawPending({ lastMissedAt: iso(0) })]));
    expectCorrupt(rawState([rawPending({ missedRunCount: 1, lastMissedAt: 'soon' })]));
    expectCorrupt(rawState([rawPending({ missedRunCount: 1, lastMissedAt: iso(-1) })]));
    for (const key of ['misfirePolicy', 'missedRunCount', 'lastMissedAt']) {
      const missing = rawPending();
      delete missing[key];
      expectCorrupt(rawState([missing]));
    }
    const noLastMissed = rawPending({ scheduleId: 'c2', nextRunAt: iso(120_000) });
    delete noLastMissed['lastMissedAt'];
    expectCorrupt(
      rawState(
        [
          rawPending({ missedRunCount: 1, lastMissedAt: iso(1) }),
          noLastMissed,
        ],
        3,
      ),
    );
    writeFileSync(
      file,
      JSON.stringify(
        rawState([
          rawPending({
            misfirePolicy: 'fire-once',
            missedRunCount: 2,
            lastMissedAt: iso(90_000),
          }),
        ]),
      ),
    );
    const reopened = new SnapshotScheduleCatalog({ file });
    assert.equal(reopened.get('acme', 'c1')?.misfirePolicy, 'fire-once');
    assert.equal(reopened.get('acme', 'c1')?.missedRunCount, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('retry jitter and non-retryable failure classification validate closed inputs', () => {
  const policy: SnapshotScheduleRetryPolicy = {
    maxRetries: 2,
    baseDelaySeconds: 10,
    maxDelaySeconds: 15,
    jitterPercent: 50,
    nonRetryableErrorCodes: ['E_CUSTOM_CODE'],
  };
  assert.equal(
    DEFAULT_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT,
    MIN_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT,
  );
  assert.equal(MAX_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT, 50);
  assert.equal(snapshotScheduleRetryDelayMs(policy, 1), 10_000);
  assert.equal(snapshotScheduleRetryDelayMs(policy, 1, 0.5), 12_500);
  assert.equal(snapshotScheduleRetryDelayMs(policy, 1, 0.999), 14_995);
  assert.equal(snapshotScheduleRetryDelayMs(policy, 2, 0.5), 15_000);
  assert.equal(
    snapshotScheduleRetryDelayMs(
      { ...policy, maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 10 },
      1,
      0.5,
    ),
    10_000,
  );
  for (const sample of [Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1]) {
    expectSyncError(
      () => snapshotScheduleRetryDelayMs(policy, 1, sample),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  assert.equal(
    isSnapshotScheduleRetryableFailure('E_SNAPSHOT_WRITE_FAILED: down', policy),
    true,
  );
  assert.equal(isSnapshotScheduleRetryableFailure('E_VALIDATION_FAILED: bad', policy), false);
  assert.equal(isSnapshotScheduleRetryableFailure('E_CUSTOM_CODE: custom', policy), false);
  assert.equal(isSnapshotScheduleRetryableFailure('E_OTHER_UNKNOWN: custom', policy), true);
  assert.equal(isSnapshotScheduleRetryableFailure('plain failure', policy), true);
  assert.equal(isSnapshotScheduleRetryableFailure('E_SNAPSHOT_WRITE_FAILED', policy), true);
  assert.equal(isSnapshotScheduleRetryableFailure('E_VALIDATION_FAILED: no policy', null), false);

  const parsedDefault = parseSnapshotScheduleCreateBody({
    table: 'orders',
    intervalSeconds: 60,
    retention: { keepLast: 1 },
    retryPolicy: { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 10 },
  }).retryPolicy;
  assert.deepEqual(parsedDefault, {
    maxRetries: 1,
    baseDelaySeconds: 5,
    maxDelaySeconds: 10,
    jitterPercent: 0,
    nonRetryableErrorCodes: [],
  });
  assert.ok(Object.isFrozen(parsedDefault));
  assert.ok(Object.isFrozen(parsedDefault?.nonRetryableErrorCodes));

  const sorted = parseSnapshotScheduleCreateBody({
    table: 'orders',
    intervalSeconds: 60,
    retention: { keepLast: 1 },
    retryPolicy: {
      maxRetries: 1,
      baseDelaySeconds: 5,
      maxDelaySeconds: 10,
      jitterPercent: 50,
      nonRetryableErrorCodes: ['E_B_CODE', 'E_A_CODE'],
    },
  }).retryPolicy;
  assert.deepEqual(sorted?.nonRetryableErrorCodes, ['E_A_CODE', 'E_B_CODE']);

  for (const jitterPercent of [-1, 51, 1.5, '5', null]) {
    expectSyncError(
      () =>
        parseSnapshotScheduleCreateBody({
          table: 'orders',
          intervalSeconds: 60,
          retention: { keepLast: 1 },
          retryPolicy: {
            maxRetries: 1,
            baseDelaySeconds: 5,
            maxDelaySeconds: 10,
            jitterPercent,
          },
        }),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  const tooManyCodes = Array.from(
    { length: MAX_SNAPSHOT_SCHEDULE_NON_RETRYABLE_ERROR_CODES + 1 },
    (_, index) => `E_CODE_${index}`,
  );
  for (const nonRetryableErrorCodes of [
    'E_CODE',
    [1],
    ['E_'],
    ['bad'],
    ['E_SAME', 'E_SAME'],
    tooManyCodes,
  ]) {
    expectSyncError(
      () =>
        parseSnapshotScheduleCreateBody({
          table: 'orders',
          intervalSeconds: 60,
          retention: { keepLast: 1 },
          retryPolicy: {
            maxRetries: 1,
            baseDelaySeconds: 5,
            maxDelaySeconds: 10,
            nonRetryableErrorCodes,
          },
        }),
      'E_VALIDATION_FAILED',
      400,
    );
  }

  let sample = 0.25;
  const resolved = parseSnapshotSchedulesOptions({ random: () => sample, autoTickMs: null });
  assert.equal(resolved.random(), 0.25);
  assert.equal(resolved.autoTickMs, null);
  assert.equal(parseSnapshotSchedulesOptions(undefined).random !== undefined, true);
  expectConfigError(
    () => parseSnapshotSchedulesOptions({ random: 'no' }),
    'snapshotSchedules.random',
  );
});

test('SnapshotScheduleCatalog applies jitter, suppresses non-retryable failures and migrates schema 10', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-jitter-'));
  const file = join(root, SNAPSHOT_SCHEDULES_FILE);
  try {
    const policy: SnapshotScheduleRetryPolicy = {
      maxRetries: 2,
      baseDelaySeconds: 10,
      maxDelaySeconds: 15,
      jitterPercent: 50,
      nonRetryableErrorCodes: ['E_CUSTOM_CODE'],
    };
    let sample = 0.5;
    const catalog = new SnapshotScheduleCatalog({ file, random: () => sample });
    assert.equal(catalog.nextScheduleId().scheduleId, 'c1');
    catalog.add(scheduleRecord({ retryPolicy: policy }));
    const failed = catalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 60_000,
      { error: 'E_SNAPSHOT_WRITE_FAILED: down' },
      { trigger: 'schedule', finishedAtMs: BASE_MS + 61_000 },
    );
    assert.equal(failed.job?.nextRetryAt, iso(73_500));
    assert.equal(failed.job?.retrySuppressed, false);
    const suppressed = catalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 80_000,
      { error: 'E_CUSTOM_CODE: custom' },
      { trigger: 'manual', finishedAtMs: BASE_MS + 81_000 },
    );
    assert.equal(suppressed.job?.nextRetryAt, null);
    assert.equal(suppressed.job?.retrySuppressed, true);
    assert.equal(suppressed.job?.retryCancelledAt, null);
    assert.equal(
      catalog.requireRetryableJob('acme', 'c1', suppressed.job!.jobId).jobId,
      suppressed.job!.jobId,
    );
    const unknown = catalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 90_000,
      { error: 'E_OTHER_UNKNOWN: custom' },
      { trigger: 'manual', finishedAtMs: BASE_MS + 91_000 },
    );
    assert.equal(unknown.job?.nextRetryAt, iso(103_500));
    assert.equal(unknown.job?.retrySuppressed, false);

    const reloaded = new SnapshotScheduleCatalog({ file, random: () => 0.75 });
    assert.deepEqual(reloaded.get('acme', 'c1')?.retryPolicy, policy);
    assert.equal(reloaded.getJob('acme', 'j1')?.nextRetryAt, iso(73_500));
    assert.equal(reloaded.getJob('acme', 'j2')?.retrySuppressed, true);
    assert.equal(reloaded.getJob('acme', 'j3')?.nextRetryAt, iso(103_500));
    const validText = readFileSync(file, 'utf8');
    assert.equal((JSON.parse(validText) as Record<string, unknown>)['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    assert.equal(SNAPSHOT_SCHEDULES_SCHEMA, 13);

    const corruptWith = (mutate: (doc: Record<string, unknown>) => void): void => {
      const doc = JSON.parse(validText) as Record<string, unknown>;
      mutate(doc);
      writeFileSync(file, JSON.stringify(doc));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const jobsOf = (doc: Record<string, unknown>): Record<string, unknown>[] =>
      doc['jobs'] as Record<string, unknown>[];
    const policyOf = (doc: Record<string, unknown>): Record<string, unknown> =>
      (doc['schedules'] as Record<string, unknown>[])[0]!['retryPolicy'] as Record<
        string,
        unknown
      >;
    corruptWith((doc) => {
      jobsOf(doc)[0]!['nextRetryAt'] = iso(70_999);
    });
    corruptWith((doc) => {
      jobsOf(doc)[0]!['nextRetryAt'] = iso(76_001);
    });
    corruptWith((doc) => {
      delete jobsOf(doc)[0]!['retrySuppressed'];
    });
    corruptWith((doc) => {
      jobsOf(doc)[0]!['retrySuppressed'] = 'no';
    });
    corruptWith((doc) => {
      jobsOf(doc)[1]!['status'] = 'captured';
      jobsOf(doc)[1]!['snapshotId'] = 's1';
      jobsOf(doc)[1]!['error'] = null;
    });
    corruptWith((doc) => {
      jobsOf(doc)[1]!['nextRetryAt'] = iso(91_500);
    });
    corruptWith((doc) => {
      jobsOf(doc)[1]!['retryCancelledAt'] = iso(82_000);
    });
    corruptWith((doc) => {
      delete policyOf(doc)['jitterPercent'];
    });
    corruptWith((doc) => {
      delete policyOf(doc)['nonRetryableErrorCodes'];
    });
    corruptWith((doc) => {
      doc['schema'] = 10;
    });
    writeFileSync(file, validText);

    writeFileSync(
      file,
      JSON.stringify(rawStateV10([rawPending({ retryPolicy: policy })], [rawJob()], 2, 2)),
    );
    const migrated = new SnapshotScheduleCatalog({ file });
    assert.deepEqual(migrated.get('acme', 'c1')?.retryPolicy, {
      ...policy,
      jitterPercent: 0,
      nonRetryableErrorCodes: [],
    });
    assert.equal(migrated.getJob('acme', 'j1')?.retrySuppressed, false);
    assert.notEqual(migrated.get('acme', 'c1')?.retryPolicy, null);
    migrated.rescheduleSkippedRun('acme', 'c1', BASE_MS + 70_000);
    assert.equal(
      (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)['schema'],
      SNAPSHOT_SCHEDULES_SCHEMA,
    );

    let calls = 0;
    const retimeCatalog = new SnapshotScheduleCatalog({
      random: () => {
        calls += 1;
        return 0.5;
      },
    });
    const noCodePolicy: SnapshotScheduleRetryPolicy = {
      maxRetries: 2,
      baseDelaySeconds: 10,
      maxDelaySeconds: 60,
      jitterPercent: 0,
      nonRetryableErrorCodes: [],
    };
    retimeCatalog.add(scheduleRecord({ retryPolicy: noCodePolicy }));
    const pending = retimeCatalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 60_000,
      { error: 'E_CUSTOM_CODE: custom' },
      { trigger: 'manual', finishedAtMs: BASE_MS + 61_000 },
    );
    assert.equal(pending.job?.nextRetryAt, iso(71_000));
    assert.equal(calls, 0);
    const jittered = retimeCatalog.update(
      'acme',
      'c1',
      { retryPolicy: { ...noCodePolicy, jitterPercent: 50 } },
      BASE_MS + 62_000,
    );
    assert.equal(jittered.retryPolicy?.jitterPercent, 50);
    assert.equal(retimeCatalog.getJob('acme', 'j1')?.nextRetryAt, iso(73_500));
    assert.equal(calls, 1);
    retimeCatalog.update(
      'acme',
      'c1',
      { retryPolicy: { ...noCodePolicy, jitterPercent: 50, nonRetryableErrorCodes: ['E_CUSTOM_CODE'] } },
      BASE_MS + 63_000,
    );
    const suppressedByEdit = retimeCatalog.getJob('acme', 'j1');
    assert.equal(suppressedByEdit?.nextRetryAt, null);
    assert.equal(suppressedByEdit?.retrySuppressed, true);
    assert.equal(suppressedByEdit?.retryCancelledAt, null);
    assert.equal(calls, 1);
    retimeCatalog.update(
      'acme',
      'c1',
      { retryPolicy: { ...noCodePolicy, nonRetryableErrorCodes: ['E_OTHER_CODE'] } },
      BASE_MS + 64_000,
    );
    assert.equal(retimeCatalog.getJob('acme', 'j1')?.retrySuppressed, true);
    assert.equal(retimeCatalog.getJob('acme', 'j1')?.nextRetryAt, null);

    const enableCatalog = new SnapshotScheduleCatalog();
    enableCatalog.add(scheduleRecord({ retryPolicy: null }));
    const nonPending = enableCatalog.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 60_000,
      { error: 'E_CUSTOM_CODE: custom' },
      { trigger: 'manual', finishedAtMs: BASE_MS + 61_000 },
    );
    assert.equal(nonPending.job?.nextRetryAt, null);
    assert.equal(nonPending.job?.retrySuppressed, false);
    enableCatalog.update(
      'acme',
      'c1',
      { retryPolicy: { ...noCodePolicy, nonRetryableErrorCodes: ['E_CUSTOM_CODE'] } },
      BASE_MS + 62_000,
    );
    assert.equal(enableCatalog.getJob('acme', 'j1')?.retrySuppressed, true);

    const throwingRandom = new SnapshotScheduleCatalog({
      random: () => {
        throw new Error('must not sample jitter-zero policies');
      },
    });
    throwingRandom.add(scheduleRecord({ retryPolicy: { ...policy, jitterPercent: 0 } }));
    const deterministic = throwingRandom.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 60_000,
      { error: 'E_SNAPSHOT_WRITE_FAILED: down' },
      { trigger: 'manual', finishedAtMs: BASE_MS + 61_000 },
    );
    assert.equal(deterministic.job?.nextRetryAt, iso(71_000));

    expectSyncError(
      () => new SnapshotScheduleCatalog({ random: 'bad' as unknown as () => number }),
      'E_VALIDATION_FAILED',
      400,
    );
    let badSample = Number.NaN;
    const badCatalog = new SnapshotScheduleCatalog({ random: () => badSample });
    badCatalog.add(scheduleRecord({ retryPolicy: policy }));
    for (const value of [Number.NaN, -0.1, 1]) {
      badSample = value;
      expectSyncError(
        () =>
          badCatalog.recordJobRun(
            'acme',
            'c1',
            BASE_MS + 60_000,
            { error: 'E_SNAPSHOT_WRITE_FAILED: down' },
            { trigger: 'manual', finishedAtMs: BASE_MS + 61_000 },
          ),
        'E_VALIDATION_FAILED',
        400,
      );
    }
    assert.deepEqual(badCatalog.listJobs('acme', 'c1'), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog catches up on the grid and suspends schedules at the missed-run threshold', () => {
  assert.equal(MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS, 10);
  assert.deepEqual([...SNAPSHOT_SCHEDULE_MISFIRE_POLICIES], ['skip', 'fire-once', 'catchup']);
  assert.deepEqual([...SNAPSHOT_SCHEDULE_PAUSE_REASONS], ['manual', 'missed-run-threshold']);
  assert.deepEqual(
    [...SNAPSHOT_SCHEDULE_JOB_TRIGGERS],
    ['schedule', 'manual', 'retry', 'auto', 'catchup'],
  );

  assert.equal(
    parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
    }).missedRunThreshold,
    null,
  );
  for (const threshold of [1, MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS]) {
    const parsed = parseSnapshotScheduleCreateBody({
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      misfirePolicy: 'catchup',
      missedRunThreshold: threshold,
    });
    assert.equal(parsed.missedRunThreshold, threshold);
    assert.equal(parsed.misfirePolicy, 'catchup');
  }
  for (const bad of [0, -1, 1.5, MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS + 1, '3', true, {}, []]) {
    expectSyncError(
      () =>
        parseSnapshotScheduleCreateBody({
          table: 'orders',
          intervalSeconds: 60,
          retention: { keepLast: 1 },
          missedRunThreshold: bad,
        }),
      'E_VALIDATION_FAILED',
      400,
    );
    expectSyncError(
      () => parseSnapshotSchedulePatchBody({ missedRunThreshold: bad }),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  assert.deepEqual(parseSnapshotSchedulePatchBody({ missedRunThreshold: null }), {
    missedRunThreshold: null,
  });
  assert.deepEqual(parseSnapshotSchedulePatchBody({ missedRunThreshold: 4 }), {
    missedRunThreshold: 4,
  });

  const catalog = new SnapshotScheduleCatalog();
  catalog.add(
    scheduleRecord({
      misfirePolicy: 'catchup',
      startingDeadlineSeconds: 30,
      missedRunThreshold: 3,
    }),
  );
  const partial = catalog.recordMisfire('acme', 'c1', 2, BASE_MS + 90_000, false)!;
  assert.equal(partial.missedRunCount, 2);
  assert.equal(partial.paused, false);
  assert.equal(partial.pauseReason, null);
  assert.equal(partial.nextRunAt, iso(60_000));
  const suspended = catalog.recordMisfire('acme', 'c1', 1, BASE_MS + 150_000, false)!;
  assert.equal(suspended.missedRunCount, 3);
  assert.equal(suspended.paused, true);
  assert.equal(suspended.pauseReason, 'missed-run-threshold');
  assert.equal(suspended.missedRunThreshold, 3);
  assert.deepEqual(catalog.due(BASE_MS + 200_000), []);
  assert.equal(catalog.pause('acme', 'c1').pauseReason, 'missed-run-threshold');
  const resumed = catalog.resume('acme', 'c1', BASE_MS + 200_000);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.pauseReason, null);
  assert.equal(resumed.missedRunCount, 0);
  assert.equal(resumed.lastMissedAt, null);
  assert.equal(resumed.nextRunAt, iso(260_000));
  const manualPause = catalog.pause('acme', 'c1');
  assert.equal(manualPause.pauseReason, 'manual');
  assert.equal(catalog.resume('acme', 'c1', BASE_MS + 250_000).pauseReason, null);

  const gridMs = BASE_MS + 60_000;
  const catchup = catalog.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 200_000,
    { snapshotId: 's9' },
    { trigger: 'catchup', scheduledForMs: gridMs, finishedAtMs: BASE_MS + 200_500 },
  );
  assert.equal(catchup.job?.trigger, 'catchup');
  assert.equal(catchup.job?.scheduledFor, iso(60_000));
  assert.equal(catchup.job?.startedAt, iso(200_000));
  assert.equal(catchup.job?.finishedAt, iso(200_500));
  assert.equal(catchup.schedule?.lastRunAt, iso(200_000));
  assert.equal(catchup.schedule?.nextRunAt, iso(120_000));
  const scheduled = catalog.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 260_000,
    { snapshotId: 's10' },
    { trigger: 'schedule', scheduledForMs: BASE_MS + 250_000 },
  );
  assert.equal(scheduled.job?.scheduledFor, iso(250_000));
  assert.equal(scheduled.schedule?.nextRunAt, iso(320_000));
  const defaulted = catalog.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 330_000,
    { snapshotId: 's11' },
    { trigger: 'schedule' },
  );
  assert.equal(defaulted.job?.scheduledFor, iso(330_000));
  for (const [trigger, scheduledForMs] of [
    ['manual', BASE_MS + 340_000],
    ['retry', BASE_MS + 340_000],
    ['auto', BASE_MS + 340_000],
  ] as const) {
    expectSyncError(
      () =>
        catalog.recordJobRun(
          'acme',
          'c1',
          BASE_MS + 340_000,
          { snapshotId: 's12' },
          { trigger, scheduledForMs },
        ),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  for (const scheduledForMs of [Number.NaN, BASE_MS + 340_001, BASE_MS - 1]) {
    expectSyncError(
      () =>
        catalog.recordJobRun(
          'acme',
          'c1',
          BASE_MS + 340_000,
          { snapshotId: 's12' },
          { trigger: 'schedule', scheduledForMs },
        ),
      'E_VALIDATION_FAILED',
      400,
    );
  }

  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-catchup-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const persisted = new SnapshotScheduleCatalog({ file });
    persisted.nextScheduleId();
    persisted.add(
      scheduleRecord({
        misfirePolicy: 'catchup',
        startingDeadlineSeconds: 30,
        missedRunThreshold: 2,
      }),
    );
    persisted.recordJobRun(
      'acme',
      'c1',
      BASE_MS + 200_000,
      { snapshotId: 's1' },
      { trigger: 'catchup', scheduledForMs: gridMs, finishedAtMs: BASE_MS + 200_000 },
    );
    persisted.recordMisfire('acme', 'c1', 2, BASE_MS + 200_000, false);
    const reloaded = new SnapshotScheduleCatalog({ file });
    const stored = reloaded.get('acme', 'c1')!;
    assert.equal(stored.misfirePolicy, 'catchup');
    assert.equal(stored.missedRunThreshold, 2);
    assert.equal(stored.paused, true);
    assert.equal(stored.pauseReason, 'missed-run-threshold');
    assert.equal(stored.missedRunCount, 2);
    assert.equal(stored.nextRunAt, iso(120_000));
    assert.equal(stored.lastRunAt, iso(200_000));
    const storedJob = reloaded.getJob('acme', 'j1')!;
    assert.equal(storedJob.trigger, 'catchup');
    assert.equal(storedJob.scheduledFor, iso(60_000));
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const storedDoc = (doc['schedules'] as Record<string, unknown>[])[0]!;
    assert.equal(storedDoc['missedRunThreshold'], 2);
    assert.equal(storedDoc['pauseReason'], 'missed-run-threshold');
    assert.equal((doc['jobs'] as Record<string, unknown>[])[0]!['scheduledFor'], iso(60_000));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const editCatalog = new SnapshotScheduleCatalog();
  editCatalog.add(
    scheduleRecord({ misfirePolicy: 'catchup', startingDeadlineSeconds: 30, missedRunThreshold: 4 }),
  );
  editCatalog.recordJobRun(
    'acme',
    'c1',
    BASE_MS + 200_000,
    { snapshotId: 's1' },
    { trigger: 'catchup', scheduledForMs: gridMs },
  );
  const stillCatchup = editCatalog.update(
    'acme',
    'c1',
    { missedRunThreshold: 6 },
    BASE_MS + 210_000,
  );
  assert.equal(stillCatchup.missedRunThreshold, 6);
  assert.equal(stillCatchup.nextRunAt, iso(120_000));
  const reanchored = editCatalog.update(
    'acme',
    'c1',
    { misfirePolicy: 'skip' },
    BASE_MS + 220_000,
  );
  assert.equal(reanchored.misfirePolicy, 'skip');
  assert.equal(reanchored.nextRunAt, iso(280_000));
  assert.equal(editCatalog.get('acme', 'c1')?.nextRunAt, iso(280_000));
  const unrelatedEdit = editCatalog.update(
    'acme',
    'c1',
    { missedRunThreshold: null },
    BASE_MS + 230_000,
  );
  assert.equal(unrelatedEdit.missedRunThreshold, null);
  assert.equal(unrelatedEdit.nextRunAt, iso(280_000));
});

test('SnapshotScheduleCatalog migrates schema 11 states and rejects corrupt catch-up fields', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-catchup-migrate-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    writeFileSync(
      file,
      JSON.stringify(
        rawStateV11(
          [rawPending({ paused: true })],
          [rawJob(), rawJob({ jobId: 'j2', trigger: 'manual', snapshotId: 's2' })],
          2,
          3,
        ),
      ),
    );
    const migrated = new SnapshotScheduleCatalog({ file });
    const schedule = migrated.get('acme', 'c1')!;
    assert.equal(schedule.missedRunThreshold, null);
    assert.equal(schedule.pauseReason, 'manual');
    assert.equal(migrated.getJob('acme', 'j1')?.scheduledFor, BASE_ISO);
    assert.equal(migrated.getJob('acme', 'j2')?.scheduledFor, null);
    migrated.rescheduleSkippedRun('acme', 'c1', BASE_MS + 70_000);
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(doc['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const stored = (doc['schedules'] as Record<string, unknown>[])[0]!;
    assert.equal(stored['missedRunThreshold'], null);
    assert.equal(stored['pauseReason'], 'manual');
    const storedJobs = doc['jobs'] as Record<string, unknown>[];
    assert.equal(storedJobs[0]!['scheduledFor'], BASE_ISO);
    assert.equal(storedJobs[1]!['scheduledFor'], null);

    const expectCorrupt = (state: Record<string, unknown>): void => {
      writeFileSync(file, JSON.stringify(state));
      expectSyncError(
        () => new SnapshotScheduleCatalog({ file }),
        'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT',
        500,
      );
    };
    const expectLoaded = (state: Record<string, unknown>): SnapshotSchedule => {
      writeFileSync(file, JSON.stringify(state));
      return new SnapshotScheduleCatalog({ file }).get('acme', 'c1')!;
    };

    const missingThreshold = rawPending();
    delete missingThreshold['missedRunThreshold'];
    expectCorrupt(rawState([missingThreshold]));
    for (const bad of [0, -1, 1.5, '3', true, MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS + 1]) {
      expectCorrupt(rawState([rawPending({ missedRunThreshold: bad })]));
    }
    const missingReason = rawPending();
    delete missingReason['pauseReason'];
    expectCorrupt(rawState([missingReason]));
    for (const bad of ['auto', 'threshold', 1, true, []]) {
      expectCorrupt(rawState([rawPending({ pauseReason: bad })]));
    }
    expectCorrupt(rawState([rawPending({ paused: true, pauseReason: null })]));
    expectCorrupt(rawState([rawPending({ paused: false, pauseReason: 'manual' })]));
    expectCorrupt(rawState([rawPending({ paused: false, pauseReason: 'missed-run-threshold' })]));
    const suspendedDoc = expectLoaded(
      rawState([rawPending({ paused: true, pauseReason: 'missed-run-threshold' })]),
    );
    assert.equal(suspendedDoc.paused, true);
    assert.equal(suspendedDoc.pauseReason, 'missed-run-threshold');

    const missingScheduledFor = rawJob();
    delete missingScheduledFor['scheduledFor'];
    expectCorrupt(rawState([rawPending()], 2, { nextJobSequence: 2, jobs: [missingScheduledFor] }));
    expectCorrupt(
      rawState([rawPending()], 2, { nextJobSequence: 2, jobs: [rawJob({ scheduledFor: null })] }),
    );
    expectCorrupt(
      rawState([rawPending()], 2, {
        nextJobSequence: 2,
        jobs: [rawJob({ trigger: 'manual', scheduledFor: iso(60_000) })],
      }),
    );
    expectCorrupt(
      rawState([rawPending()], 2, {
        nextJobSequence: 2,
        jobs: [rawJob({ scheduledFor: 'not-a-time' })],
      }),
    );
    expectCorrupt(
      rawState([rawPending()], 2, {
        nextJobSequence: 2,
        jobs: [
          rawJob({
            scheduledFor: iso(60_000),
            startedAt: iso(30_000),
            finishedAt: iso(30_000),
          }),
        ],
      }),
    );
    expectCorrupt(
      rawState([rawPending()], 2, {
        nextJobSequence: 2,
        jobs: [rawJob({ scheduledFor: iso(-1) })],
      }),
    );
    expectCorrupt(
      rawState([rawPending()], 2, {
        nextJobSequence: 2,
        jobs: [
          rawJob({
            trigger: 'catchup',
            scheduledFor: BASE_ISO,
            attempt: 2,
            retryOf: 'j0',
          }),
        ],
      }),
    );
    const catchupState = expectLoaded(
      rawState([rawPending({ misfirePolicy: 'catchup' })], 2, {
        nextJobSequence: 2,
        jobs: [
          rawJob({
            trigger: 'catchup',
            scheduledFor: iso(60_000),
            startedAt: iso(180_000),
            finishedAt: iso(180_000),
          }),
        ],
      }),
    );
    assert.equal(catchupState.misfirePolicy, 'catchup');

    expectCorrupt(
      rawState([
        rawPending({
          misfirePolicy: 'skip',
          lastStatus: 'captured',
          lastRunAt: iso(120_000),
          lastSnapshotId: 's1',
          nextRunAt: iso(120_000),
        }),
      ]),
    );
    const lagging = expectLoaded(
      rawState([
        rawPending({
          misfirePolicy: 'catchup',
          lastStatus: 'captured',
          lastRunAt: iso(120_000),
          lastSnapshotId: 's1',
          nextRunAt: iso(120_000),
        }),
      ]),
    );
    assert.equal(lagging.nextRunAt, iso(120_000));
    assert.equal(lagging.lastRunAt, iso(120_000));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotScheduleCatalog migrates schema 12 job ledgers to schema 13 with null cancellation reasons', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedules-schema12-'));
  try {
    const file = join(root, SNAPSHOT_SCHEDULES_FILE);
    const state = rawState([rawPending()], 2, { nextJobSequence: 2, jobs: [rawJob()] });
    const jobs = (state['jobs'] as Record<string, unknown>[]).map((job) => {
      const copy = { ...job };
      delete copy['retryCancelledReason'];
      return copy;
    });
    writeFileSync(file, JSON.stringify({ ...state, schema: 12, jobs }));
    const catalog = new SnapshotScheduleCatalog({ file });
    assert.equal(catalog.getJob('acme', 'j1')?.retryCancelledReason, null);
    assert.equal(catalog.getJob('acme', 'j1')?.scheduledFor, BASE_ISO);
    catalog.recordRun('acme', 'c1', BASE_MS + 60_000, { snapshotId: 's2' });
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(persisted['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const persistedJobs = persisted['jobs'] as Record<string, unknown>[];
    assert.equal(persistedJobs[0]!['retryCancelledReason'], null);
    assert.equal(persistedJobs[1]!['retryCancelledReason'], null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
