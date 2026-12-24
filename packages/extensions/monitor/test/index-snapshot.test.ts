import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  METRICS_INDEX_SNAPSHOT_VERSION,
  MetricsIndex,
  metricsIndexSnapshotLines,
  parseMetricsIndexSnapshot,
} from '../src/index.ts';
import { parsePromql } from '../src/promql.ts';

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function fnv1a(hash: number, text: string): number {
  let next = hash;
  for (let index = 0; index < text.length; index += 1) {
    next ^= text.charCodeAt(index);
    next = Math.imul(next, FNV_PRIME);
  }
  return next >>> 0;
}

function withTrailer(headerLine: string, lines: readonly string[]): string {
  let hash = fnv1a(FNV_OFFSET, headerLine);
  for (const line of lines) hash = fnv1a(hash, line);
  const checksum = (hash >>> 0).toString(16).padStart(8, '0');
  return [headerLine, ...lines, JSON.stringify({ checksum })].join('\n');
}

function sampleIndex(): MetricsIndex {
  return new MetricsIndex([
    {
      labels: { __name__: 'up', job: 'api' },
      samples: [
        { timestampMs: 1_000, value: 1 },
        { timestampMs: 5_000, value: 4 },
      ],
    },
    {
      labels: { __name__: 'up', job: 'db' },
      samples: [{ timestampMs: 1_000, value: Number.NaN }],
    },
    {
      labels: { __name__: 'temp', zone: 'a' },
      samples: [
        { timestampMs: 1_000, value: Number.POSITIVE_INFINITY },
        { timestampMs: 2_000, value: Number.NEGATIVE_INFINITY },
      ],
    },
  ]);
}

function serialize(index: MetricsIndex, revision: number): string {
  return `${[...metricsIndexSnapshotLines(index, revision)].join('\n')}\n`;
}

test('metrics index snapshot round-trips series, samples and non-finite values', () => {
  const index = sampleIndex();
  const lines = [...metricsIndexSnapshotLines(index, 7)];
  assert.equal(lines.length, 5);
  assert.deepEqual(JSON.parse(lines[0]!), {
    v: METRICS_INDEX_SNAPSHOT_VERSION,
    revision: 7,
    series: 3,
    samples: 5,
  });
  const trailer = JSON.parse(lines[4]!) as { checksum: string };
  assert.match(trailer.checksum, /^[0-9a-f]{8}$/);

  for (const text of [lines.join('\n'), `${lines.join('\n')}\n`]) {
    const restored = parseMetricsIndexSnapshot(text, 7);
    assert.notEqual(restored, null);
    assert.equal(restored!.seriesCount, index.seriesCount);
    assert.equal(restored!.sampleCount, index.sampleCount);
    assert.deepEqual(restored!.allSeries(), index.allSeries());
    assert.deepEqual(restored!.labelNames(), index.labelNames());
    assert.deepEqual(restored!.labelValues('job'), index.labelValues('job'));
    assert.deepEqual(restored!.labelValues('missing'), index.labelValues('missing'));
    for (const source of ['count(up)', 'sum(up)', 'avg(up)', 'max(temp)', 'count by (job) (up)']) {
      assert.deepEqual(
        restored!.query(parsePromql(source), 2_000),
        index.query(parsePromql(source), 2_000),
        source,
      );
    }
  }

  const empty = new MetricsIndex([]);
  const emptyLines = [...metricsIndexSnapshotLines(empty, 0)];
  assert.equal(emptyLines.length, 2);
  const restoredEmpty = parseMetricsIndexSnapshot(emptyLines.join('\n'), 0);
  assert.notEqual(restoredEmpty, null);
  assert.equal(restoredEmpty!.seriesCount, 0);
  assert.equal(restoredEmpty!.sampleCount, 0);
});

test('metrics index snapshot rejects invalid revisions and malformed input', () => {
  const index = sampleIndex();
  assert.throws(() => [...metricsIndexSnapshotLines(index, -1)], RangeError);
  assert.throws(() => [...metricsIndexSnapshotLines(index, 1.5)], RangeError);

  const valid = serialize(index, 3);
  assert.equal(parseMetricsIndexSnapshot('', 3), null);
  assert.equal(parseMetricsIndexSnapshot(valid, 4), null);

  const headerLine = JSON.stringify({ v: 1, revision: 3, series: 1, samples: 1 });
  const seriesLine = JSON.stringify({ l: [['__name__', 'up']], s: [[1_000, 1]] });

  // Header validation.
  assert.equal(parseMetricsIndexSnapshot('\n', 3), null);
  assert.equal(parseMetricsIndexSnapshot('{', 3), null);
  assert.equal(parseMetricsIndexSnapshot('[]\n', 3), null);
  assert.equal(parseMetricsIndexSnapshot('null\n', 3), null);
  assert.equal(parseMetricsIndexSnapshot([JSON.stringify({ v: 2, revision: 3, series: 0, samples: 0 })].join('\n'), 3), null);
  for (const badCount of [-1, 1.5, '1']) {
    const header = JSON.stringify({ v: 1, revision: 3, series: badCount, samples: 0 });
    assert.equal(parseMetricsIndexSnapshot(`${header}\n{"checksum":"00000000"}\n`, 3), null);
  }

  // Blank line in the middle, trailing data after the trailer, missing trailer.
  assert.equal(parseMetricsIndexSnapshot(`${headerLine}\n\n${seriesLine}\n`, 3), null);
  assert.equal(parseMetricsIndexSnapshot(`${withTrailer(headerLine, [seriesLine])}\n{}\n`, 3), null);
  assert.equal(parseMetricsIndexSnapshot(`${headerLine}\n`, 3), null);
  assert.equal(parseMetricsIndexSnapshot([headerLine, seriesLine].join('\n'), 3), null);

  // Trailer validation.
  assert.equal(parseMetricsIndexSnapshot(`${headerLine}\n${seriesLine}\n{"checksum":5}\n`, 3), null);
  assert.equal(parseMetricsIndexSnapshot(`${headerLine}\n${seriesLine}\n{"checksum":"00000000"}\n`, 3), null);

  // Series row shape.
  assert.equal(parseMetricsIndexSnapshot(`${headerLine}\n1\n`, 3), null);
  assert.equal(parseMetricsIndexSnapshot(`${headerLine}\n[]\n`, 3), null);
  const badRows: readonly Record<string, unknown>[] = [
    { s: [[1_000, 1]] },
    { l: 'x', s: [[1_000, 1]] },
    { l: [], s: [[1_000, 1]] },
    { l: [['__name__']], s: [[1_000, 1]] },
    { l: [['__name__', 'up', 'extra']], s: [[1_000, 1]] },
    { l: [['', 'up']], s: [[1_000, 1]] },
    { l: [[1, 'up']], s: [[1_000, 1]] },
    { l: [['__name__', 1]], s: [[1_000, 1]] },
    {
      l: [
        ['__name__', 'up'],
        ['__name__', 'up'],
      ],
      s: [[1_000, 1]],
    },
    { l: [['__name__', 'up']] },
    { l: [['__name__', 'up']], s: 'x' },
    { l: [['__name__', 'up']], s: [] },
    { l: [['__name__', 'up']], s: [[1_000]] },
    { l: [['__name__', 'up']], s: [['1000', 1]] },
    { l: [['__name__', 'up']], s: [[Number.POSITIVE_INFINITY, 1]] },
    { l: [['__name__', 'up']], s: [[1_000, true]] },
    { l: [['__name__', 'up']], s: [[1_000, 'Inf']] },
  ];
  for (const row of badRows) {
    const badLine = JSON.stringify(row);
    assert.equal(parseMetricsIndexSnapshot(withTrailer(headerLine, [badLine]), 3), null, badLine);
  }

  // Declared counts that disagree with the actual rows.
  const badSeriesHeader = JSON.stringify({ v: 1, revision: 3, series: 99, samples: 1 });
  assert.equal(parseMetricsIndexSnapshot(withTrailer(badSeriesHeader, [seriesLine]), 3), null);
  const badSamplesHeader = JSON.stringify({ v: 1, revision: 3, series: 1, samples: 99 });
  assert.equal(parseMetricsIndexSnapshot(withTrailer(badSamplesHeader, [seriesLine]), 3), null);
});
