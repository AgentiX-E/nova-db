import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS,
  MIN_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS,
  workbenchOverviewAlertJitterMs,
  workbenchOverviewAlertRetryDelayMs,
} from '../src/overview-alert-scheduler.ts';

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT';
}

test('scheduler bounds and retry jitter defaults are consistent', () => {
  assert.equal(
    MIN_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS <=
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS,
    true,
  );
  assert.equal(
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS <=
      MAX_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS,
    true,
  );
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS, 0);
  assert.equal(
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS <=
      MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS,
    true,
  );
});

test('jitter offsets are deterministic, bounded and spread across keys', () => {
  assert.equal(workbenchOverviewAlertJitterMs('d1:1', 0), 0);
  assert.equal(workbenchOverviewAlertJitterMs('d1:1', 250), 245);
  assert.equal(workbenchOverviewAlertJitterMs('d1:1', 250), 245);
  assert.equal(workbenchOverviewAlertJitterMs('d1:1', 1_000), 911);
  assert.equal(workbenchOverviewAlertJitterMs('d1:2', 250), 20);
  assert.equal(workbenchOverviewAlertJitterMs('d2:1', 250), 23);

  const samples: number[] = [];
  for (let index = 1; index <= 20; index += 1) {
    const offset = workbenchOverviewAlertJitterMs(`d${index}:1`, 1_000);
    assert.equal(Number.isSafeInteger(offset), true);
    assert.equal(offset >= 0 && offset <= 1_000, true);
    samples.push(offset);
  }
  assert.equal(new Set(samples).size > 1, true);

  const maximum = workbenchOverviewAlertJitterMs('d1:1', MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS);
  assert.equal(maximum >= 0 && maximum <= MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS, true);
});

test('jitter rejects invalid keys and ceilings', () => {
  const rejected: [unknown, unknown][] = [
    ['', 100],
    [5, 100],
    [null, 100],
    ['d1:1', -1],
    ['d1:1', 1.5],
    ['d1:1', MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS + 1],
    ['d1:1', '100'],
    ['d1:1', Number.NaN],
  ];
  for (const [key, ceiling] of rejected) {
    assert.throws(
      () => workbenchOverviewAlertJitterMs(key as string, ceiling as number),
      isBadInput,
      `${String(key)} ${String(ceiling)}`,
    );
  }
});

test('retry delays grow exponentially, respect the cap and add deterministic jitter', () => {
  const plain = [1, 2, 3, 4].map((attempts) =>
    workbenchOverviewAlertRetryDelayMs({
      attempts,
      baseDelayMs: 100,
      maxDelayMs: 100_000,
      jitterMs: 0,
      key: 'd1:1',
    }),
  );
  assert.deepEqual(plain, [100, 200, 400, 800]);
  assert.equal(
    workbenchOverviewAlertRetryDelayMs({
      attempts: 20,
      baseDelayMs: 1_000,
      maxDelayMs: 5_000,
      jitterMs: 0,
      key: 'd1:1',
    }),
    5_000,
  );

  const jittered = workbenchOverviewAlertRetryDelayMs({
    attempts: 1,
    baseDelayMs: 100,
    maxDelayMs: 10_000,
    jitterMs: 250,
    key: 'd1:1',
  });
  assert.equal(jittered, 345);
  assert.equal(
    workbenchOverviewAlertRetryDelayMs({
      attempts: 1,
      baseDelayMs: 100,
      maxDelayMs: 10_000,
      jitterMs: 250,
      key: 'd1:1',
    }),
    345,
  );
  assert.equal(
    workbenchOverviewAlertRetryDelayMs({
      attempts: 1,
      baseDelayMs: 100,
      maxDelayMs: 100,
      jitterMs: 250,
      key: 'd1:1',
    }),
    100,
  );
  assert.equal(
    workbenchOverviewAlertRetryDelayMs({
      attempts: 2,
      baseDelayMs: 100,
      maxDelayMs: 300,
      jitterMs: 250,
      key: 'd1:2',
    }),
    220,
  );
});

test('retry delay rejects invalid budgets and propagates jitter validation', () => {
  const base = { attempts: 1, baseDelayMs: 100, maxDelayMs: 1_000, jitterMs: 0, key: 'd1:1' };
  const rejected: Record<string, unknown>[] = [
    { ...base, attempts: 0 },
    { ...base, attempts: 1.5 },
    { ...base, attempts: '1' },
    { ...base, baseDelayMs: 0 },
    { ...base, baseDelayMs: -5 },
    { ...base, baseDelayMs: 1.5 },
    { ...base, maxDelayMs: 99 },
    { ...base, maxDelayMs: 1_000.5 },
    { ...base, maxDelayMs: '1000' },
    { ...base, jitterMs: -1 },
    { ...base, jitterMs: MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS + 1 },
    { ...base, key: '' },
  ];
  for (const input of rejected) {
    assert.throws(
      () => workbenchOverviewAlertRetryDelayMs(input as never),
      isBadInput,
      JSON.stringify(input),
    );
  }
});
