import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_WORKBENCH_OVERVIEW_SKETCH_BUCKET_INDEX,
  WorkbenchOverviewDDSketch,
  WORKBENCH_OVERVIEW_SKETCH_ALPHA,
  workbenchOverviewHistoryPercentile,
} from '../src/index.ts';

function relativeError(actual: number, expected: number): number {
  return Math.abs(actual - expected) / expected;
}

test('DDSketch starts empty and keeps zero observations exact', () => {
  const sketch = new WorkbenchOverviewDDSketch();
  assert.equal(sketch.alpha, WORKBENCH_OVERVIEW_SKETCH_ALPHA);
  assert.equal(sketch.count, 0);
  assert.equal(sketch.zeroCount, 0);
  assert.equal(sketch.buckets, 0);
  assert.equal(sketch.quantile(0.5), 0);
  assert.equal(sketch.quantile(1), 0);
  assert.deepEqual(sketch.toDocument(), {
    alpha: WORKBENCH_OVERVIEW_SKETCH_ALPHA,
    count: 0,
    zeroCount: 0,
    buckets: [],
  });

  sketch.add(0).add(0).add(7);
  assert.equal(sketch.count, 3);
  assert.equal(sketch.zeroCount, 2);
  assert.equal(sketch.buckets, 1);
  assert.equal(sketch.quantile(0.5), 0);
  assert.equal(sketch.quantile(2 / 3), 0);
  const high = sketch.quantile(1);
  assert.ok(relativeError(high, 7) <= WORKBENCH_OVERVIEW_SKETCH_ALPHA + 1e-12);
});

test('DDSketch stays within its relative error bound against exact percentiles', () => {
  const values = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 987, 1597, 2584];
  const sketch = new WorkbenchOverviewDDSketch();
  for (const value of values) sketch.add(value);
  for (const quantile of [0.5, 0.9, 0.95, 0.99, 1]) {
    const exact = workbenchOverviewHistoryPercentile(values, quantile);
    const estimate = sketch.quantile(quantile);
    assert.ok(
      relativeError(estimate, exact) <= WORKBENCH_OVERVIEW_SKETCH_ALPHA + 1e-12,
      `quantile ${quantile}: estimate ${estimate} exact ${exact}`,
    );
  }
  // The median estimate stays inside the relative error band of the exact value.
  const medianExact = workbenchOverviewHistoryPercentile(values, 0.5);
  const median = sketch.quantile(0.5);
  assert.ok(median >= medianExact * (1 - WORKBENCH_OVERVIEW_SKETCH_ALPHA));
  assert.ok(median <= medianExact * (1 + WORKBENCH_OVERVIEW_SKETCH_ALPHA));
});

test('DDSketch rejects invalid observations, quantiles and alpha values', () => {
  const sketch = new WorkbenchOverviewDDSketch();
  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE]) {
    assert.throws(() => sketch.add(value), RangeError);
  }
  for (const quantile of [0, -0.1, 1.0001, Number.NaN]) {
    assert.throws(() => sketch.quantile(quantile), RangeError);
  }
  for (const alpha of [0, -0.01, 0.5001, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new WorkbenchOverviewDDSketch(alpha), RangeError);
  }
  assert.equal(new WorkbenchOverviewDDSketch(0.5).alpha, 0.5);
  assert.equal(new WorkbenchOverviewDDSketch(0.0001).alpha, 0.0001);
  assert.equal(sketch.count, 0);
});

test('DDSketch merges sketches with the same alpha and rejects mismatched alpha', () => {
  const left = new WorkbenchOverviewDDSketch();
  const right = new WorkbenchOverviewDDSketch();
  left.add(1).add(0).add(100);
  right.add(0).add(50).add(100).add(100);
  const expected = new WorkbenchOverviewDDSketch();
  for (const value of [1, 0, 100, 0, 50, 100, 100]) expected.add(value);

  left.merge(right);
  assert.equal(left.count, expected.count);
  assert.equal(left.zeroCount, expected.zeroCount);
  assert.equal(left.buckets, expected.buckets);
  for (const quantile of [0.25, 0.5, 0.95, 0.99]) {
    assert.equal(left.quantile(quantile), expected.quantile(quantile));
  }
  assert.throws(() => left.merge(new WorkbenchOverviewDDSketch(0.05)), RangeError);
});

test('DDSketch documents round-trip and malformed documents are rejected', () => {
  const sketch = new WorkbenchOverviewDDSketch();
  sketch.add(0).add(90).add(3).add(3);
  const document = sketch.toDocument();
  assert.equal(Object.isFrozen(document), true);
  assert.equal(Object.isFrozen(document.buckets), true);
  assert.equal(Object.isFrozen(document.buckets[0]), true);
  const restored = WorkbenchOverviewDDSketch.fromDocument(document);
  assert.ok(restored !== null);
  assert.equal(restored.count, sketch.count);
  assert.equal(restored.zeroCount, sketch.zeroCount);
  assert.equal(restored.quantile(0.5), sketch.quantile(0.5));
  assert.deepEqual(restored.toDocument(), document);

  const valid = document.buckets[0]!;
  const malformed: unknown[] = [
    null,
    'sketch',
    { ...document, extra: true },
    { ...document, alpha: 0 },
    { ...document, alpha: '0.01' },
    { ...document, count: 1.5 },
    { ...document, count: -1 },
    { ...document, zeroCount: -1 },
    { ...document, zeroCount: 1.5 },
    { ...document, zeroCount: document.count + 1 },
    { ...document, buckets: null },
    { ...document, buckets: new Array(9000).fill(valid) },
    { ...document, buckets: [null] },
    { ...document, buckets: [[1]] },
    { ...document, buckets: [['a', 1]] },
    { ...document, buckets: [[1.5, 1]] },
    { ...document, buckets: [[MAX_WORKBENCH_OVERVIEW_SKETCH_BUCKET_INDEX + 1, 1]] },
    { ...document, buckets: [[Number.NaN, 1]] },
    { ...document, buckets: [[2, 1], [2, 1]] },
    { ...document, buckets: [[2, 1], [1, 1]] },
    { ...document, buckets: [[1, 0]] },
    { ...document, buckets: [[1, '1']] },
    { ...document, buckets: [[1, 2]], count: 1, zeroCount: 0 },
    { ...document, buckets: [[1, 1]], count: 2, zeroCount: 0 },
  ];
  for (const candidate of malformed) {
    assert.equal(WorkbenchOverviewDDSketch.fromDocument(candidate), null, JSON.stringify(candidate));
  }
});
