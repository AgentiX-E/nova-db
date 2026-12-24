import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  METRIC_SEGMENT_DURATION_MS,
  decodeMetricSegment,
  decodeMetricSeriesChunk,
  encodeMetricSegment,
  encodeMetricSeriesChunk,
  metricSegmentBlock,
  splitMetricSegments,
  type MetricSegment,
} from '../src/index.ts';
import type { PromqlSeries } from '../src/promql-eval.ts';

function varintBytes(value: number): number[] {
  let remaining = value;
  const out: number[] = [];
  while (remaining >= 0x80) {
    out.push((remaining % 0x80) | 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  out.push(remaining);
  return out;
}

function zigzagBytes(value: number): number[] {
  return varintBytes(value >= 0 ? value * 2 : -value * 2 - 1);
}

function stringBytes(text: string): number[] {
  const encoded = new TextEncoder().encode(text);
  return [...varintBytes(encoded.length), ...encoded];
}

function packBits(bits: string): number[] {
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  const out: number[] = [];
  for (let offset = 0; offset < padded.length; offset += 8) {
    out.push(Number.parseInt(padded.slice(offset, offset + 8), 2));
  }
  return out;
}

const ZERO8 = [0, 0, 0, 0, 0, 0, 0, 0];

function rawChunk(
  entries: readonly {
    readonly labels: readonly (readonly [string, string])[];
    readonly segments: readonly Uint8Array[];
  }[],
): Uint8Array {
  const out: number[] = [...varintBytes(entries.length)];
  for (const entry of entries) {
    out.push(...varintBytes(entry.labels.length));
    for (const [key, value] of entry.labels) {
      out.push(...stringBytes(key), ...stringBytes(value));
    }
    out.push(...varintBytes(entry.segments.length));
    for (const segment of entry.segments) {
      out.push(...varintBytes(segment.length), ...segment);
    }
  }
  return Uint8Array.from(out);
}

function segmentOf(timestamps: readonly number[], values: readonly number[]): MetricSegment {
  return {
    startMs: metricSegmentBlock(timestamps[0]!) * METRIC_SEGMENT_DURATION_MS,
    timestamps: Float64Array.from(timestamps),
    values: Float64Array.from(values),
  };
}

function rawSegment(timestamps: readonly number[], valueBytes: readonly number[]): Uint8Array {
  const out: number[] = [...varintBytes(timestamps.length)];
  out.push(...zigzagBytes(timestamps[0]!));
  if (timestamps.length > 1) {
    let previousDelta = timestamps[1]! - timestamps[0]!;
    out.push(...varintBytes(previousDelta));
    for (let index = 2; index < timestamps.length; index += 1) {
      const delta = timestamps[index]! - timestamps[index - 1]!;
      out.push(...zigzagBytes(delta - previousDelta));
      previousDelta = delta;
    }
  }
  out.push(...varintBytes(valueBytes.length), ...valueBytes);
  return Uint8Array.from(out);
}

function assertFloatArraysEqual(actual: Float64Array, expected: Float64Array): void {
  assert.equal(actual.length, expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    assert.ok(Object.is(actual[index], expected[index]), `value ${index}`);
  }
}

test('metric segments split samples into hourly columnar blocks', () => {
  assert.deepEqual(splitMetricSegments([]), []);
  assert.equal(metricSegmentBlock(-1), -1);
  assert.equal(metricSegmentBlock(METRIC_SEGMENT_DURATION_MS - 1), 0);
  assert.equal(metricSegmentBlock(METRIC_SEGMENT_DURATION_MS), 1);
  const segments = splitMetricSegments([
    { timestampMs: METRIC_SEGMENT_DURATION_MS, value: 3 },
    { timestampMs: 20, value: 1 },
    { timestampMs: 10, value: 2 },
    { timestampMs: METRIC_SEGMENT_DURATION_MS + 5, value: 4 },
  ]);
  assert.deepEqual(
    segments.map((segment) => segment.startMs),
    [0, METRIC_SEGMENT_DURATION_MS],
  );
  assertFloatArraysEqual(segments[0]!.timestamps, Float64Array.from([10, 20]));
  assertFloatArraysEqual(segments[0]!.values, Float64Array.from([2, 1]));
  assertFloatArraysEqual(
    segments[1]!.timestamps,
    Float64Array.from([METRIC_SEGMENT_DURATION_MS, METRIC_SEGMENT_DURATION_MS + 5]),
  );
});

test('metric segment codec round-trips timestamps and IEEE values', () => {
  const values = [
    0,
    1,
    1 + Number.EPSILON,
    1 + 2 * Number.EPSILON,
    1,
    1,
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1e308,
    -1e-308,
    42.5,
  ];
  const timestamps = [
    1_000,
    1_000,
    2_500,
    2_500,
    3_000,
    3_050,
    3_100,
    4_000,
    5_000,
    6_000,
    7_000,
    8_000,
    9_000,
  ];
  const segment = segmentOf(timestamps, values);
  const encoded = encodeMetricSegment(segment);
  const decoded = decodeMetricSegment(encoded);
  assert.notEqual(decoded, null);
  assert.equal(decoded!.startMs, 0);
  assertFloatArraysEqual(decoded!.timestamps, segment.timestamps);
  assertFloatArraysEqual(decoded!.values, segment.values);

  const single = segmentOf([123_456], [7.25]);
  const singleDecoded = decodeMetricSegment(encodeMetricSegment(single));
  assert.notEqual(singleDecoded, null);
  assertFloatArraysEqual(singleDecoded!.values, Float64Array.from([7.25]));

  // A long random-looking run forces writer growth and full window updates.
  const longValues = Array.from({ length: 2_000 }, (_, index) =>
    index % 3 === 0 ? index * 1.125 : Math.sin(index) * 1e6,
  );
  const longTimestamps = longValues.map((_, index) => 10_000 + index * 17);
  const longSegment = segmentOf(longTimestamps, longValues);
  const longDecoded = decodeMetricSegment(encodeMetricSegment(longSegment));
  assert.notEqual(longDecoded, null);
  assertFloatArraysEqual(longDecoded!.values, longSegment.values);
});

test('metric segment decoder rejects malformed timestamp and value columns', () => {
  assert.equal(decodeMetricSegment(new Uint8Array()), null);
  assert.equal(decodeMetricSegment(Uint8Array.from([0])), null);
  assert.equal(decodeMetricSegment(Uint8Array.from([1, 0x80])), null);
  assert.equal(decodeMetricSegment(Uint8Array.from([2, ...zigzagBytes(1)])), null);
  assert.equal(
    decodeMetricSegment(Uint8Array.from([3, ...zigzagBytes(1), ...varintBytes(1)])),
    null,
  );
  // Negative reconstructed delta.
  assert.equal(
    decodeMetricSegment(Uint8Array.from([3, ...zigzagBytes(0), ...varintBytes(0), ...zigzagBytes(-1)])),
    null,
  );
  // Same block check rejects a jump into the next hour.
  const crossBlock = rawSegment([0, METRIC_SEGMENT_DURATION_MS], ZERO8);
  assert.equal(decodeMetricSegment(crossBlock), null);
  // Unsafe integer timestamp from a huge delta.
  assert.equal(
    decodeMetricSegment(Uint8Array.from([2, ...zigzagBytes(4), ...varintBytes(Number.MAX_SAFE_INTEGER), ...varintBytes(0)])),
    null,
  );
  // Unterminated, overlong and overflowing varints.
  assert.equal(decodeMetricSegment(Uint8Array.from([0x80, 0x80])), null);
  assert.equal(
    decodeMetricSegment(Uint8Array.from([1, ...new Array(10).fill(0x80)])),
    null,
  );
  assert.equal(
    decodeMetricSegment(
      Uint8Array.from([1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]),
    ),
    null,
  );
  assert.equal(decodeMetricSegment(Uint8Array.from([1, ...zigzagBytes(0)])), null);
  assert.equal(decodeMetricSegment(rawSegment([0], [1, 2, 3])), null);
  assert.equal(
    decodeMetricSegment(
      Uint8Array.from([...encodeMetricSegment(segmentOf([0], [1])), 0]),
    ),
    null,
  );

  // Truncated first value, missing control bit and invalid window modes.
  assert.equal(decodeMetricSegment(rawSegment([0, 1], [0, 1, 2, 3])), null);
  assert.equal(decodeMetricSegment(rawSegment([0, 1], ZERO8)), null);
  assert.equal(decodeMetricSegment(rawSegment([0, 1], [...ZERO8, ...packBits('10')])), null);
  assert.equal(decodeMetricSegment(rawSegment([0, 1], [...ZERO8, ...packBits('11')])), null);
  assert.equal(
    decodeMetricSegment(rawSegment([0, 1], [...ZERO8, ...packBits('1111111111111')])),
    null,
  );
  assert.equal(
    decodeMetricSegment(rawSegment([0, 1], [...ZERO8, ...packBits('1100000111111')])),
    null,
  );
  // Control bit in the last bit of the stream leaves no room for the mode bit.
  assert.equal(
    decodeMetricSegment(
      rawSegment(
        [0, 1, 2, 3, 4, 5, 6, 7, 8],
        [...ZERO8, ...packBits('00000001')],
      ),
    ),
    null,
  );
  // Padding must be shorter than one byte and all zero.
  assert.equal(decodeMetricSegment(rawSegment([0], [...ZERO8, 0])), null);
  assert.equal(decodeMetricSegment(rawSegment([0, 1], [...ZERO8, 0, 0])), null);
  assert.equal(decodeMetricSegment(rawSegment([0, 1], [...ZERO8, ...packBits('01')])), null);
});

test('metric columnar chunk codec round-trips labels and multiple segments', () => {
  const series: readonly PromqlSeries[] = [
    {
      labels: { __name__: 'metric', job: 'api', empty: '' },
      samples: [
        { timestampMs: 10, value: 1 },
        { timestampMs: 20, value: 2 },
        { timestampMs: 30, value: 3 },
        { timestampMs: METRIC_SEGMENT_DURATION_MS + 5, value: 0.5 },
      ],
    },
    {
      labels: { __name__: 'metric', unicode: 'value' },
      samples: [{ timestampMs: 30, value: Number.NaN }],
    },
  ];
  const encoded = encodeMetricSeriesChunk(series);
  const decoded = decodeMetricSeriesChunk(encoded);
  assert.notEqual(decoded, null);
  assert.equal(decoded!.segments, 3);
  assert.equal(decoded!.series.length, 2);
  assert.deepEqual(
    decoded!.series.map((entry) => entry.labels),
    series.map((entry) => entry.labels),
  );
  assert.deepEqual(
    decoded!.series.map((entry) => entry.samples),
    series.map((entry) => entry.samples),
  );
  const unsorted = encodeMetricSeriesChunk([
    {
      labels: { __name__: 'unsorted' },
      samples: [
        { timestampMs: 20, value: 2 },
        { timestampMs: 10, value: 1 },
      ],
    },
  ]);
  const decodedUnsorted = decodeMetricSeriesChunk(unsorted);
  assert.notEqual(decodedUnsorted, null);
  assert.deepEqual(decodedUnsorted!.series[0]!.samples, [
    { timestampMs: 10, value: 1 },
    { timestampMs: 20, value: 2 },
  ]);
});

test('metric columnar chunk decoder rejects malformed labels, segments and order', () => {
  const validSegment = encodeMetricSegment(segmentOf([10], [1]));
  const blockOne = encodeMetricSegment(
    segmentOf([METRIC_SEGMENT_DURATION_MS + 1], [2]),
  );
  assert.equal(decodeMetricSeriesChunk(new Uint8Array()), null);
  assert.equal(decodeMetricSeriesChunk(Uint8Array.from([0])), null);
  assert.equal(decodeMetricSeriesChunk(Uint8Array.from([1, 0])), null);
  // Invalid UTF-8 label key.
  assert.equal(
    decodeMetricSeriesChunk(Uint8Array.from([1, 1, 1, 0xff])),
    null,
  );
  // Empty key.
  assert.equal(
    decodeMetricSeriesChunk(
      rawChunk([{ labels: [['', 'x']], segments: [validSegment] }]),
    ),
    null,
  );
  // Missing value string.
  assert.equal(
    decodeMetricSeriesChunk(Uint8Array.from([1, 1, ...stringBytes('a')])),
    null,
  );
  // Truncated value string.
  assert.equal(
    decodeMetricSeriesChunk(
      Uint8Array.from([1, 1, ...stringBytes('a'), ...varintBytes(5), 0]),
    ),
    null,
  );
  // Duplicate label key.
  assert.equal(
    decodeMetricSeriesChunk(
      rawChunk([
        {
          labels: [
            ['a', '1'],
            ['a', '2'],
          ],
          segments: [validSegment],
        },
      ]),
    ),
    null,
  );
  // Zero segment count and truncated segment metadata.
  assert.equal(
    decodeMetricSeriesChunk(
      rawChunk([{ labels: [['a', '1']], segments: [] }]),
    ),
    null,
  );
  assert.equal(
    decodeMetricSeriesChunk(
      Uint8Array.from([1, 1, ...stringBytes('a'), ...stringBytes('1'), 1]),
    ),
    null,
  );
  assert.equal(
    decodeMetricSeriesChunk(
      Uint8Array.from([1, 1, ...stringBytes('a'), ...stringBytes('1'), 1, 5, 0]),
    ),
    null,
  );
  // Empty segment payload decodes as invalid.
  assert.equal(
    decodeMetricSeriesChunk(
      rawChunk([{ labels: [['a', '1']], segments: [new Uint8Array()] }]),
    ),
    null,
  );
  // Segments must arrive in time order.
  assert.equal(
    decodeMetricSeriesChunk(
      rawChunk([
        { labels: [['a', '1']], segments: [blockOne, validSegment] },
      ]),
    ),
    null,
  );
  // Malformed single-sample fast path segments.
  for (const segment of [
    Uint8Array.from([1]),
    Uint8Array.from([1, 0]),
    Uint8Array.from([1, 0, 4]),
    Uint8Array.from([1, 0, 8, 1, 2, 3, 4, 5, 6, 7]),
  ]) {
    assert.equal(
      decodeMetricSeriesChunk(
        rawChunk([{ labels: [['a', '1']], segments: [segment] }]),
      ),
      null,
      Array.from(segment).join(','),
    );
  }
  // Multi-sample segments must also arrive in time order.
  const multiEarly = encodeMetricSegment(
    segmentOf([10, 20], [1, 2]),
  );
  const multiLate = encodeMetricSegment(
    segmentOf([METRIC_SEGMENT_DURATION_MS + 10, METRIC_SEGMENT_DURATION_MS + 20], [3, 4]),
  );
  assert.equal(
    decodeMetricSeriesChunk(
      rawChunk([{ labels: [['a', '1']], segments: [multiLate, multiEarly] }]),
    ),
    null,
  );
  // Trailing bytes are rejected.
  const valid = encodeMetricSeriesChunk([
    { labels: { a: '1' }, samples: [{ timestampMs: 10, value: 1 }] },
  ]);
  assert.equal(
    decodeMetricSeriesChunk(Uint8Array.from([...valid, 0])),
    null,
  );
});

test('metric segment encoders reject invalid columns and series', () => {
  assert.throws(
    () =>
      encodeMetricSegment({
        startMs: 0,
        timestamps: new Float64Array(),
        values: new Float64Array(),
      }),
    RangeError,
  );
  assert.throws(
    () =>
      encodeMetricSegment({
        startMs: 0,
        timestamps: Float64Array.from([1]),
        values: Float64Array.from([1, 2]),
      }),
    RangeError,
  );
  assert.throws(
    () =>
      encodeMetricSegment({
        startMs: 0,
        timestamps: Float64Array.from([Number.NaN]),
        values: Float64Array.from([1]),
      }),
    RangeError,
  );
  assert.throws(
    () =>
      encodeMetricSegment({
        startMs: 0,
        timestamps: Float64Array.from([0, 1e20]),
        values: Float64Array.from([1, 2]),
      }),
    RangeError,
  );
  assert.throws(
    () =>
      encodeMetricSegment({
        startMs: 0,
        timestamps: Float64Array.from([100, 50]),
        values: Float64Array.from([1, 2]),
      }),
    RangeError,
  );
  assert.throws(() => encodeMetricSeriesChunk([{ labels: {}, samples: [{ timestampMs: 1, value: 1 }] }]), RangeError);
  assert.throws(
    () => encodeMetricSeriesChunk([{ labels: { a: '1' }, samples: [] }]),
    RangeError,
  );
});
