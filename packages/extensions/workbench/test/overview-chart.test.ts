import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  brushWorkbenchOverviewHistory,
  clampWorkbenchOverviewChartRatio,
  workbenchOverviewHistoryBucketWindow,
  workbenchOverviewHistoryChartIndex,
  type WorkbenchOverviewHistoryPoint,
} from '../src/index.ts';

function point(at: number): WorkbenchOverviewHistoryPoint {
  return {
    at,
    samples: 1,
    requests: 1,
    queries: 1,
    rows: 1,
    errors: 0,
    pendingApprovals: 0,
    deltas: { requests: 1, queries: 1, rows: 1 },
    rates: { requests: 1, queries: 1, rows: 1 },
  };
}

test('clampWorkbenchOverviewChartRatio bounds numbers and maps non-finite values to zero', () => {
  assert.equal(clampWorkbenchOverviewChartRatio(-1), 0);
  assert.equal(clampWorkbenchOverviewChartRatio(0), 0);
  assert.equal(clampWorkbenchOverviewChartRatio(0.25), 0.25);
  assert.equal(clampWorkbenchOverviewChartRatio(1), 1);
  assert.equal(clampWorkbenchOverviewChartRatio(4), 1);
  assert.equal(clampWorkbenchOverviewChartRatio(Number.NaN), 0);
  assert.equal(clampWorkbenchOverviewChartRatio(Number.POSITIVE_INFINITY), 1);
  assert.equal(clampWorkbenchOverviewChartRatio(Number.NEGATIVE_INFINITY), 0);
});

test('workbenchOverviewHistoryChartIndex maps ratios to nearest indices', () => {
  assert.equal(workbenchOverviewHistoryChartIndex(0, 0.5), -1);
  assert.equal(workbenchOverviewHistoryChartIndex(-1, 0.5), -1);
  assert.equal(workbenchOverviewHistoryChartIndex(1.5, 0.5), -1);
  assert.equal(workbenchOverviewHistoryChartIndex(1, 0.9), 0);
  assert.equal(workbenchOverviewHistoryChartIndex(2, 0.49), 0);
  assert.equal(workbenchOverviewHistoryChartIndex(2, 0.51), 1);
  assert.equal(workbenchOverviewHistoryChartIndex(3, 0.5), 1);
  assert.equal(workbenchOverviewHistoryChartIndex(3, 2), 2);
  assert.equal(workbenchOverviewHistoryChartIndex(3, -2), 0);
});

test('brushWorkbenchOverviewHistory returns inclusive spans and normalizes reversed drags', () => {
  const points = [point(1000), point(2000), point(3000), point(4000)];
  assert.deepEqual(brushWorkbenchOverviewHistory(points, 0.1, 0.6), {
    fromIndex: 0,
    toIndex: 2,
    since: 1000,
    until: 3000,
  });
  assert.deepEqual(brushWorkbenchOverviewHistory(points, 0.9, 0.4), {
    fromIndex: 1,
    toIndex: 3,
    since: 2000,
    until: 4000,
  });
  assert.equal(brushWorkbenchOverviewHistory(points, 0.5, 0.5), null);
  assert.equal(brushWorkbenchOverviewHistory(points, 0.1, 0.12), null);
  assert.equal(brushWorkbenchOverviewHistory([point(1000)], 0, 1), null);
  assert.equal(brushWorkbenchOverviewHistory([], 0, 1), null);
  assert.equal(
    brushWorkbenchOverviewHistory([point(1000), point(1000), point(2000)], 0, 0.6),
    null,
  );
});

test('workbenchOverviewHistoryBucketWindow covers the aggregated bucket', () => {
  assert.deepEqual(workbenchOverviewHistoryBucketWindow({ at: 2500 }, 1000), {
    since: 2000,
    until: 2999,
  });
  assert.deepEqual(workbenchOverviewHistoryBucketWindow({ at: 3000 }, 1000), {
    since: 3000,
    until: 3999,
  });
  for (const step of [0, -1, 1.5, Number.NaN]) {
    assert.equal(workbenchOverviewHistoryBucketWindow({ at: 2500 }, step), null);
  }
});
