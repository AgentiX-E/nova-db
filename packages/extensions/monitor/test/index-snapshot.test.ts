import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import {
  METRICS_INDEX_SNAPSHOT_CHUNK_SERIES,
  METRICS_INDEX_SNAPSHOT_VERSION,
  MetricsIndex,
  encodeMetricSeriesChunk,
  metricsIndexSnapshotLines,
  parseMetricsIndexSnapshot,
} from '../src/index.ts';
import { parsePromql } from '../src/promql.ts';
import type { PromqlSeries } from '../src/promql-eval.ts';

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

function chunkLine(series: readonly PromqlSeries[]): string {
  const compressed = deflateRawSync(encodeMetricSeriesChunk(series));
  return JSON.stringify({ c: compressed.toString('base64') });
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

test('metrics index snapshot round-trips columnar chunks, samples and non-finite values', () => {
  const index = sampleIndex();
  const lines = [...metricsIndexSnapshotLines(index, 7)];
  assert.equal(lines.length, 3);
  assert.deepEqual(JSON.parse(lines[0]!), {
    v: METRICS_INDEX_SNAPSHOT_VERSION,
    revision: 7,
    series: 3,
    samples: 5,
    segments: 3,
    chunks: 1,
  });
  const chunk = JSON.parse(lines[1]!) as { c: string };
  assert.match(chunk.c, /^[A-Za-z0-9+/]+={0,2}$/);
  const trailer = JSON.parse(lines[2]!) as { checksum: string };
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
  assert.deepEqual(JSON.parse(emptyLines[0]!), {
    v: METRICS_INDEX_SNAPSHOT_VERSION,
    revision: 0,
    series: 0,
    samples: 0,
    segments: 0,
    chunks: 0,
  });
  const restoredEmpty = parseMetricsIndexSnapshot(emptyLines.join('\n'), 0);
  assert.notEqual(restoredEmpty, null);
  assert.equal(restoredEmpty!.seriesCount, 0);
  assert.equal(restoredEmpty!.sampleCount, 0);
});

test('metrics index snapshot spans multiple chunks and hourly segments', () => {
  const series = Array.from({ length: METRICS_INDEX_SNAPSHOT_CHUNK_SERIES + 3 }, (_, i) => ({
    labels: { __name__: 'hc', id: `id_${i}` },
    samples: [
      { timestampMs: 1_000 + i, value: i },
      { timestampMs: 3_601_000 + i, value: i + 1 },
    ],
  }));
  const index = new MetricsIndex(series);
  const lines = [...metricsIndexSnapshotLines(index, 11)];
  assert.equal(lines.length, 4);
  const header = JSON.parse(lines[0]!) as { chunks: number; segments: number };
  assert.equal(header.chunks, 2);
  assert.equal(header.segments, series.length * 2);
  const restored = parseMetricsIndexSnapshot(lines.join('\n'), 11);
  assert.notEqual(restored, null);
  assert.equal(restored!.seriesCount, series.length);
  assert.equal(restored!.sampleCount, series.length * 2);
  assert.deepEqual(restored!.allSeries()[0]!.labels, {
    __name__: 'hc',
    id: 'id_0',
  });
});

test('metrics index snapshot rejects invalid revisions and malformed input', () => {
  const index = sampleIndex();
  assert.throws(() => [...metricsIndexSnapshotLines(index, -1)], RangeError);
  assert.throws(() => [...metricsIndexSnapshotLines(index, 1.5)], RangeError);
  assert.throws(
    () =>
      [
        ...metricsIndexSnapshotLines(
          new MetricsIndex([{ labels: {}, samples: [{ timestampMs: 1, value: 1 }] }]),
          0,
        ),
      ],
    RangeError,
  );
  assert.throws(
    () =>
      [...metricsIndexSnapshotLines(new MetricsIndex([{ labels: { a: '1' }, samples: [] }]), 0)],
    RangeError,
  );

  const valid = serialize(index, 3);
  assert.equal(parseMetricsIndexSnapshot('', 3), null);
  assert.equal(parseMetricsIndexSnapshot(valid, 4), null);

  const validSeries: readonly PromqlSeries[] = [
    { labels: { __name__: 'up' }, samples: [{ timestampMs: 1_000, value: 1 }] },
  ];
  const validChunk = chunkLine(validSeries);
  const header = {
    v: METRICS_INDEX_SNAPSHOT_VERSION,
    revision: 3,
    series: 1,
    samples: 1,
    segments: 1,
    chunks: 1,
  };
  const headerLine = JSON.stringify(header);

  // Header validation.
  assert.equal(parseMetricsIndexSnapshot('\n', 3), null);
  assert.equal(parseMetricsIndexSnapshot('{', 3), null);
  assert.equal(parseMetricsIndexSnapshot('[]\n', 3), null);
  assert.equal(parseMetricsIndexSnapshot('null\n', 3), null);
  assert.equal(
    parseMetricsIndexSnapshot(
      withTrailer(JSON.stringify({ ...header, v: 1 }), [validChunk]),
      3,
    ),
    null,
  );
  for (const field of ['series', 'samples', 'segments', 'chunks']) {
    for (const badCount of [-1, 1.5, '1']) {
      const badHeader = JSON.stringify({ ...header, [field]: badCount });
      assert.equal(
        parseMetricsIndexSnapshot(withTrailer(badHeader, [validChunk]), 3),
        null,
        `${field}=${String(badCount)}`,
      );
    }
  }

  // Blank line in the middle, trailing data after the trailer, missing trailer.
  assert.equal(parseMetricsIndexSnapshot(lineWithBlank(headerLine, validChunk), 3), null);
  assert.equal(
    parseMetricsIndexSnapshot(`${withTrailer(headerLine, [validChunk])}\n{}\n`, 3),
    null,
  );
  assert.equal(parseMetricsIndexSnapshot(headerLine, 3), null);
  assert.equal(parseMetricsIndexSnapshot([headerLine, validChunk].join('\n'), 3), null);

  // Trailer validation.
  assert.equal(
    parseMetricsIndexSnapshot(
      `${headerLine}\n${validChunk}\n{"checksum":5}\n`,
      3,
    ),
    null,
  );
  assert.equal(
    parseMetricsIndexSnapshot(
      `${headerLine}\n${validChunk}\n{"checksum":"00000000"}\n`,
      3,
    ),
    null,
  );

  // Chunk row shape and base64/deflate/content validation.
  assert.equal(parseMetricsIndexSnapshot(withTrailer(headerLine, ['1']), 3), null);
  assert.equal(parseMetricsIndexSnapshot(withTrailer(headerLine, ['[]']), 3), null);
  assert.equal(parseMetricsIndexSnapshot(withTrailer(headerLine, ['{}']), 3), null);
  assert.equal(
    parseMetricsIndexSnapshot(withTrailer(headerLine, [JSON.stringify({ c: 5 })]), 3),
    null,
  );
  for (const encoded of ['abc', '!!!!', 'ab=c', '']) {
    assert.equal(
      parseMetricsIndexSnapshot(
        withTrailer(headerLine, [JSON.stringify({ c: encoded })]),
        3,
      ),
      null,
      encoded,
    );
  }
  assert.equal(
    parseMetricsIndexSnapshot(
      withTrailer(headerLine, [JSON.stringify({ c: 'AAAA' })]),
      3,
    ),
    null,
  );
  const garbageLine = JSON.stringify({
    c: deflateRawSync(Uint8Array.from([0])).toString('base64'),
  });
  assert.equal(parseMetricsIndexSnapshot(withTrailer(headerLine, [garbageLine]), 3), null);

  // Extra chunks, too few chunks and count mismatches.
  assert.equal(
    parseMetricsIndexSnapshot(withTrailer(headerLine, [validChunk, validChunk]), 3),
    null,
  );
  const noChunksHeader = JSON.stringify({ ...header, chunks: 0 });
  assert.equal(
    parseMetricsIndexSnapshot(withTrailer(noChunksHeader, [validChunk]), 3),
    null,
  );
  const twoChunksHeader = JSON.stringify({ ...header, chunks: 2 });
  assert.equal(
    parseMetricsIndexSnapshot(withTrailer(twoChunksHeader, [validChunk]), 3),
    null,
  );
  for (const field of ['series', 'samples', 'segments', 'chunks']) {
    const wrong = JSON.stringify({ ...header, [field]: 99 });
    assert.equal(
      parseMetricsIndexSnapshot(withTrailer(wrong, [validChunk]), 3),
      null,
      field,
    );
  }
});

function lineWithBlank(headerLine: string, chunk: string): string {
  return `${headerLine}\n\n${chunk}\n`;
}
