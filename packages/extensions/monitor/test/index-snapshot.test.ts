import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import {
  METRICS_INDEX_SNAPSHOT_CHUNK_SERIES,
  METRICS_INDEX_SNAPSHOT_DELTA_CHUNK_ROWS,
  METRICS_INDEX_SNAPSHOT_VERSION,
  MetricsIndex,
  encodeMetricSeriesChunk,
  metricsIndexSnapshotDelta,
  metricsIndexSnapshotLines,
  parseMetricsIndexSnapshot,
  parseMetricsIndexSnapshotChain,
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

function serializeWithChecksum(
  index: MetricsIndex,
  revision: number,
): { readonly lines: readonly string[]; readonly checksum: string } {
  const iterator = metricsIndexSnapshotLines(index, revision);
  const lines: string[] = [];
  let step = iterator.next();
  while (!step.done) {
    lines.push(step.value);
    step = iterator.next();
  }
  return { lines, checksum: step.value };
}

function rowsChunkLine(rows: readonly unknown[]): string {
  const compressed = deflateRawSync(Buffer.from(JSON.stringify(rows), 'utf8'));
  return JSON.stringify({ r: compressed.toString('base64') });
}

function deltaHeader(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: METRICS_INDEX_SNAPSHOT_VERSION,
    kind: 'delta',
    revision: 8,
    baseRevision: 7,
    baseChecksum: 'deadbeef',
    rows: 1,
    series: 1,
    samples: 1,
    chunks: 1,
    ...overrides,
  };
}

test('metrics index snapshot appends delta documents and restores the chain', () => {
  const index = sampleIndex();
  const base = serializeWithChecksum(index, 7);
  assert.match(base.checksum, /^[0-9a-f]{8}$/);

  const rows = [
    { name: 'up', value: 7, timestamp: '2000000000', attributes: { job: 'cache' } },
    { name: 'up', value: 9, timestamp: '6000000000', attributes: { job: 'api' } },
  ];
  const expected = new MetricsIndex(index.allSeries());
  expected.insertRows(rows);
  const first = metricsIndexSnapshotDelta({
    revision: 8,
    baseRevision: 7,
    baseChecksum: base.checksum,
    rows,
    series: expected.seriesCount,
    samples: expected.sampleCount,
  });
  assert.deepEqual(JSON.parse(first.lines[0]!), deltaHeader({
    baseChecksum: base.checksum,
    rows: 2,
    series: expected.seriesCount,
    samples: expected.sampleCount,
  }));
  assert.match(first.checksum, /^[0-9a-f]{8}$/);
  assert.equal(JSON.parse(first.lines.at(-1)!).checksum, first.checksum);

  const chainText = `${base.lines.join('\n')}\n${first.lines.join('\n')}\n`;
  for (const text of [chainText, chainText.slice(0, -1)]) {
    const parsed = parseMetricsIndexSnapshotChain(text, 8);
    assert.notEqual(parsed, null);
    assert.equal(parsed!.revision, 8);
    assert.equal(parsed!.checksum, first.checksum);
    assert.equal(parsed!.documents, 2);
    assert.equal(parsed!.index.seriesCount, expected.seriesCount);
    assert.equal(parsed!.index.sampleCount, expected.sampleCount);
    assert.deepEqual(parsed!.index.allSeries(), expected.allSeries());
    assert.notEqual(parseMetricsIndexSnapshot(text, 8), null);
    assert.equal(parseMetricsIndexSnapshotChain(text, 7), null);
    assert.equal(parseMetricsIndexSnapshotChain(text, 9), null);
  }

  const rows2 = [{ name: 'up', value: 11, timestamp: '7000000000', attributes: { job: 'api' } }];
  const expected2 = new MetricsIndex(expected.allSeries());
  expected2.insertRows(rows2);
  const second = metricsIndexSnapshotDelta({
    revision: 9,
    baseRevision: 8,
    baseChecksum: first.checksum,
    rows: rows2,
    series: expected2.seriesCount,
    samples: expected2.sampleCount,
  });
  const twoDeltas = `${chainText}${second.lines.join('\n')}\n`;
  const parsedTwo = parseMetricsIndexSnapshotChain(twoDeltas, 9);
  assert.notEqual(parsedTwo, null);
  assert.equal(parsedTwo!.documents, 3);
  assert.deepEqual(parsedTwo!.index.allSeries(), expected2.allSeries());

  // Empty deltas keep the chain valid without carrying rows.
  const emptyDelta = metricsIndexSnapshotDelta({
    revision: 10,
    baseRevision: 9,
    baseChecksum: second.checksum,
    rows: [],
    series: expected2.seriesCount,
    samples: expected2.sampleCount,
  });
  assert.deepEqual(JSON.parse(emptyDelta.lines[0]!), deltaHeader({
    revision: 10,
    baseRevision: 9,
    baseChecksum: second.checksum,
    rows: 0,
    series: expected2.seriesCount,
    samples: expected2.sampleCount,
    chunks: 0,
  }));
  assert.equal(emptyDelta.lines.length, 2);
  const parsedEmpty = parseMetricsIndexSnapshotChain(
    `${twoDeltas}${emptyDelta.lines.join('\n')}\n`,
    10,
  );
  assert.notEqual(parsedEmpty, null);
  assert.equal(parsedEmpty!.documents, 4);
  assert.deepEqual(parsedEmpty!.index.allSeries(), expected2.allSeries());
});

test('metrics index delta spans row chunks and rejects invalid inputs', () => {
  const index = new MetricsIndex([]);
  const base = serializeWithChecksum(index, 1);
  const rows = Array.from({ length: METRICS_INDEX_SNAPSHOT_DELTA_CHUNK_ROWS + 1 }, (_, i) => ({
    name: 'hc',
    value: i,
    timestamp: String((i + 1) * 1_000_000_000),
    attributes: { id: `id_${i % 300}` },
  }));
  const expected = new MetricsIndex([]);
  expected.insertRows(rows);
  const delta = metricsIndexSnapshotDelta({
    revision: 2,
    baseRevision: 1,
    baseChecksum: base.checksum,
    rows,
    series: expected.seriesCount,
    samples: expected.sampleCount,
  });
  assert.equal(JSON.parse(delta.lines[0]!).chunks, 2);
  assert.equal(delta.lines.length, 4);
  const parsed = parseMetricsIndexSnapshotChain(
    `${base.lines.join('\n')}\n${delta.lines.join('\n')}\n`,
    2,
  );
  assert.notEqual(parsed, null);
  assert.equal(parsed!.index.seriesCount, expected.seriesCount);
  assert.equal(parsed!.index.sampleCount, expected.sampleCount);

  const valid = {
    revision: 8,
    baseRevision: 7,
    baseChecksum: 'deadbeef',
    rows: [],
    series: 0,
    samples: 0,
  };
  for (const bad of [
    { ...valid, revision: 7 },
    { ...valid, revision: 6 },
    { ...valid, revision: 8.5 },
    { ...valid, baseRevision: 7.5 },
    { ...valid, baseRevision: -1 },
    { ...valid, baseChecksum: 'DEADBEEF' },
    { ...valid, baseChecksum: 'xyz' },
    { ...valid, series: -1 },
    { ...valid, samples: 1.5 },
  ]) {
    assert.throws(() => metricsIndexSnapshotDelta(bad), RangeError);
  }
});

test('metrics index snapshot chain rejects broken links, headers and bodies', () => {
  const index = sampleIndex();
  const base = serializeWithChecksum(index, 7);
  const baseText = `${base.lines.join('\n')}\n`;
  const rows = [{ name: 'up', value: 3, timestamp: '1000000', attributes: { job: 'a' } }];
  const rowsChunk = rowsChunkLine(rows);
  const linked = deltaHeader({ baseChecksum: base.checksum });
  const linkedLine = JSON.stringify(linked);
  const expected = new MetricsIndex(index.allSeries());
  expected.insertRows(rows);
  const goodDelta = withTrailer(
    JSON.stringify(deltaHeader({
      baseChecksum: base.checksum,
      series: expected.seriesCount,
      samples: expected.sampleCount,
    })),
    [rowsChunk],
  );
  const validChain = `${baseText}${goodDelta}\n`;
  assert.notEqual(parseMetricsIndexSnapshotChain(validChain, 8), null);

  const rejects = (text: string, expectedRevision = 8): void => {
    assert.equal(parseMetricsIndexSnapshotChain(text, expectedRevision), null, text.slice(0, 80));
  };

  // A file must start with a base document and may only append deltas.
  rejects(withTrailer(linkedLine, [rowsChunk]));
  rejects(`${baseText}${baseText}`);
  // Broken chain links and non-increasing revisions.
  rejects(`${baseText}${withTrailer(JSON.stringify({ ...linked, baseRevision: 6 }), [rowsChunk])}\n`);
  rejects(`${baseText}${withTrailer(JSON.stringify({ ...linked, baseChecksum: '00000000' }), [rowsChunk])}\n`);
  rejects(`${baseText}${withTrailer(JSON.stringify(deltaHeader({ revision: 7 })), [rowsChunk])}\n`);
  // Header validation.
  for (const bad of [
    { v: 1 },
    { kind: 'other' },
    { revision: -1 },
    { revision: 1.5 },
    { revision: '8' },
    { baseRevision: -1 },
    { baseRevision: '7' },
    { baseChecksum: 5 },
    { baseChecksum: 'XYZ' },
    { baseChecksum: 'DEADBEEF' },
    { rows: -1 },
    { rows: '1' },
    { series: -1 },
    { series: 1.5 },
    { samples: -1 },
    { samples: '1' },
    { chunks: -1 },
    { chunks: '1' },
  ]) {
    const header = deltaHeader({ baseChecksum: base.checksum, ...bad });
    rejects(`${baseText}${withTrailer(JSON.stringify(header), [rowsChunk])}\n`);
  }
  // Base header revision validation.
  assert.equal(
    parseMetricsIndexSnapshot(
      withTrailer(
        JSON.stringify({
          v: METRICS_INDEX_SNAPSHOT_VERSION,
          revision: -1,
          series: 1,
          samples: 1,
          segments: 1,
          chunks: 1,
        }),
        [chunkLine([{ labels: { __name__: 'up' }, samples: [{ timestampMs: 1_000, value: 1 }] }])],
      ),
      0,
    ),
    null,
  );
  // Document boundary validation.
  rejects('{"checksum":"00000000"}\n');
  rejects(`${baseText}{"checksum":"00000000"}\n`);
  const headerOnly = JSON.stringify(deltaHeader({ baseChecksum: base.checksum }));
  rejects(`${baseText}${headerOnly}\n`);
  rejects(`${baseText}${headerOnly}\n${rowsChunk}\n{"checksum":5}\n`);
  rejects(`${baseText}${headerOnly}\n${rowsChunk}\n{"checksum":"00000000"}\n`);
  rejects(`${baseText}${headerOnly}\n${rowsChunk}\nnot json\n`);
  rejects(`${baseText}${headerOnly}\n[]\n{"checksum":"00000000"}\n`);
  rejects(`${baseText}${withTrailer(headerOnly, [JSON.stringify({ r: 5 })])}\n`);
  rejects(`${baseText}${withTrailer(headerOnly, ['{}'])}\n`);
  // Row chunk decoding and counts.
  for (const encoded of ['abc', '!!!!', JSON.stringify({ r: deflateRawSync(Buffer.from('{', 'utf8')).toString('base64') }), JSON.stringify({ r: deflateRawSync(Buffer.from('{}', 'utf8')).toString('base64') }), rowsChunkLine([1])]) {
    const body = encoded.startsWith('{') ? encoded : JSON.stringify({ r: encoded });
    rejects(`${baseText}${withTrailer(headerOnly, [body])}\n`);
  }
  rejects(`${baseText}${withTrailer(JSON.stringify(deltaHeader({ baseChecksum: base.checksum, chunks: 2 })), [rowsChunk])}\n`);
  rejects(`${baseText}${withTrailer(JSON.stringify(deltaHeader({ baseChecksum: base.checksum, chunks: 0 })), [rowsChunk])}\n`);
  rejects(`${baseText}${withTrailer(headerOnly, [rowsChunk, rowsChunk])}\n`);
  rejects(`${baseText}${withTrailer(JSON.stringify(deltaHeader({ baseChecksum: base.checksum, rows: 2 })), [rowsChunk])}\n`);
  // Replayed rows must reproduce the header counts.
  const wrongSeries = withTrailer(
    JSON.stringify(deltaHeader({
      baseChecksum: base.checksum,
      series: expected.seriesCount + 1,
      samples: expected.sampleCount,
    })),
    [rowsChunk],
  );
  rejects(`${baseText}${wrongSeries}\n`);
  const wrongSamples = withTrailer(
    JSON.stringify(deltaHeader({
      baseChecksum: base.checksum,
      series: expected.seriesCount,
      samples: expected.sampleCount + 1,
    })),
    [rowsChunk],
  );
  rejects(`${baseText}${wrongSamples}\n`);
  // Garbage tail after a valid chain rejects the whole file.
  rejects(validChain + '{}\n');
});
