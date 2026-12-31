import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DURATION_BUCKETS_SECONDS,
  DurationHistogram,
} from '../src/http/duration-histogram.ts';

test('duration histogram counts cumulative buckets and clamps negative durations', () => {
  const empty = new DurationHistogram();
  const initial = empty.snapshot();
  assert.deepEqual(initial, {
    count: 0,
    sumSeconds: 0,
    buckets: DEFAULT_DURATION_BUCKETS_SECONDS.map(() => 0),
  });
  assert.equal(Object.isFrozen(initial), true);
  assert.equal(Object.isFrozen(initial.buckets), true);
  assert.equal(DEFAULT_DURATION_BUCKETS_SECONDS.length, 11);
  assert.equal(Object.isFrozen(DEFAULT_DURATION_BUCKETS_SECONDS), true);

  const histogram = new DurationHistogram();
  histogram.observe(0);
  histogram.observe(5);
  histogram.observe(10_000);
  histogram.observe(20_000);
  histogram.observe(-5);
  const observed = histogram.snapshot();
  assert.equal(observed.count, 5);
  // 0 + 0.005 + 10 + 20 + 0 (clamped) = 30.005 seconds.
  assert.equal(observed.sumSeconds, 30.005);
  // Bucket bounds are inclusive: 5ms counts from 0.005 upwards, 10s reaches
  // the last bound only, and 20s exceeds every finite bound.
  assert.deepEqual(observed.buckets, [3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4]);
});

test('duration histogram rounds sums to microseconds and uses custom bounds', () => {
  const custom = new DurationHistogram([0.001, 0.005]);
  custom.observe(1.2345);
  custom.observe(9.8765);
  const observed = custom.snapshot();
  assert.equal(observed.count, 2);
  assert.equal(observed.sumSeconds, 0.011111);
  assert.deepEqual(observed.buckets, [0, 1]);
  // Snapshots are decoupled from later observations.
  custom.observe(0);
  assert.equal(observed.count, 2);
  assert.equal(custom.snapshot().count, 3);
});
