import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adaptPrometheusRemoteWrite,
  adaptPrometheusRemoteWriteRequest,
  adaptPrometheusRemoteWriteV2,
  decodePrometheusWriteRequestV2,
  NovaError,
  parsePrometheusContentType,
} from '../src/index.ts';
import type { PrometheusHeaders } from '../src/index.ts';

function varint(value: bigint): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  for (;;) {
    const byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) {
      bytes.push(byte | 0x80);
    } else {
      bytes.push(byte);
      return Buffer.from(bytes);
    }
  }
}

function fieldTag(field: number, wire: number): Buffer {
  return varint(BigInt((field << 3) | wire));
}

function delimited(field: number, data: Buffer): Buffer {
  return Buffer.concat([fieldTag(field, 2), varint(BigInt(data.length)), data]);
}

function fixed64(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value, 0);
  return bytes;
}

function packedRefs(refs: readonly number[]): Buffer {
  return delimited(1, Buffer.concat(refs.map((ref) => varint(BigInt(ref)))));
}

function unpackedRefs(refs: readonly number[]): Buffer {
  return Buffer.concat(refs.map((ref) => Buffer.concat([fieldTag(1, 0), varint(BigInt(ref))])));
}

function sampleBytes(value: number, timestampMs: bigint, startTimestampMs?: bigint): Buffer {
  const parts = [fieldTag(1, 1), fixed64(value), fieldTag(2, 0), varint(timestampMs)];
  if (startTimestampMs !== undefined) parts.push(fieldTag(3, 0), varint(startTimestampMs));
  return Buffer.concat(parts);
}

function exemplarBytes(refs: Buffer, value: number, timestampMs: bigint): Buffer {
  return Buffer.concat([refs, fieldTag(2, 1), fixed64(value), fieldTag(3, 0), varint(timestampMs)]);
}

function metadataBytes(type: number, helpRef?: number, unitRef?: number): Buffer {
  const parts = [fieldTag(1, 0), varint(BigInt(type))];
  if (helpRef !== undefined) parts.push(fieldTag(3, 0), varint(BigInt(helpRef)));
  if (unitRef !== undefined) parts.push(fieldTag(4, 0), varint(BigInt(unitRef)));
  return Buffer.concat(parts);
}

function seriesWithRefs(refs: readonly number[], samples: readonly Buffer[]): Buffer {
  return Buffer.concat([packedRefs(refs), ...samples.map((sample) => delimited(2, sample))]);
}

function requestBytes(symbols: readonly string[], series: readonly Buffer[], symbolsLast = false): Buffer {
  const symbolFields = symbols.map((symbol) => delimited(4, Buffer.from(symbol, 'utf8')));
  const seriesFields = series.map((entry) => delimited(5, entry));
  return Buffer.concat(symbolsLast ? [...seriesFields, ...symbolFields] : [...symbolFields, ...seriesFields]);
}

function snappyLiteral(data: Buffer): Buffer {
  const length = data.length;
  if (length === 0) return Buffer.alloc(0);
  const value = length - 1;
  if (value < 60) return Buffer.concat([Buffer.from([value << 2]), data]);
  let extra = 1;
  while (value >= 2 ** (8 * extra)) extra += 1;
  const header = [((59 + extra) << 2) | 0x00];
  for (let index = 0; index < extra; index += 1) header.push((value >>> (8 * index)) & 0xff);
  return Buffer.concat([Buffer.from(header), data]);
}

function snappyBlock(raw: Buffer): Buffer {
  return Buffer.concat([varint(BigInt(raw.length)), snappyLiteral(raw)]);
}

const V2_MEDIA = 'application/x-protobuf;proto=io.prometheus.write.v2.Request';
const UP_SYMBOLS = ['', '__name__', 'up', 'job', 'api'];
const UP_REFS = [1, 2, 3, 4];

function v2Headers(overrides: Record<string, string | readonly string[] | undefined> = {}): PrometheusHeaders {
  return {
    'content-encoding': 'snappy',
    'content-type': V2_MEDIA,
    'x-prometheus-remote-write-version': '2.0.0',
    'user-agent': 'prometheus/3.5.0',
    ...overrides,
  };
}

function upSeries(samples: readonly Buffer[], extras: readonly Buffer[] = []): Buffer {
  return Buffer.concat([packedRefs(UP_REFS), ...samples.map((sample) => delimited(2, sample)), ...extras]);
}

function expectNovaError(
  run: () => unknown,
  expected: { readonly code: string; readonly status: number; readonly pattern: RegExp },
): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, expected.code);
    assert.equal(error.status, expected.status);
    assert.match(error.message, expected.pattern);
    return true;
  });
}

test('remote write 2 decodes symbols, packed label references and samples', () => {
  const body = requestBytes(UP_SYMBOLS, [
    upSeries([sampleBytes(12.5, 1_700_000_000_000n, 1_699_999_999_000n), sampleBytes(13, 1_700_000_001_000n)]),
  ]);
  const decoded = decodePrometheusWriteRequestV2(body);
  assert.deepEqual(decoded.symbols, UP_SYMBOLS);
  assert.equal(decoded.series.length, 1);
  assert.deepEqual(decoded.series[0]!.labels, [
    { name: '__name__', value: 'up' },
    { name: 'job', value: 'api' },
  ]);
  assert.deepEqual(decoded.series[0]!.samples, [
    { value: 12.5, timestampMs: 1_700_000_000_000n, startTimestampMs: 1_699_999_999_000n },
    { value: 13, timestampMs: 1_700_000_001_000n },
  ]);
  assert.equal(decoded.series[0]!.exemplars, 0);
  assert.equal(decoded.series[0]!.metadata, null);

  const batch = adaptPrometheusRemoteWriteV2(snappyBlock(body), v2Headers());
  assert.equal(batch.table, 'obs_metrics');
  assert.equal(batch.api, 'Metrics');
  assert.equal(batch.items.length, 2);
  assert.equal(batch.items[0]!['name'], 'up');
  assert.equal(batch.items[0]!['value'], 12.5);
  assert.equal(batch.items[0]!['timestamp'], '1700000000000000000');
  assert.deepEqual(batch.items[0]!['attributes'], { job: 'api' });
  assert.equal(batch.items[1]!['timestamp'], '1700000001000000000');
  // A Uint8Array view (not only a Buffer) is accepted as the request body.
  assert.equal(adaptPrometheusRemoteWriteV2(new Uint8Array(snappyBlock(body)), v2Headers()).items.length, 2);
});

test('remote write 2 accepts unpacked refs, reordered fields, metadata and exemplars', () => {
  const symbols = [
    '',
    '__name__',
    'requests_total',
    'job',
    'api',
    'trace_id',
    'abc123',
    'Total requests',
    'requests',
  ];
  const series = Buffer.concat([
    unpackedRefs([1, 2, 3, 4]),
    delimited(2, sampleBytes(7, 1_700_000_002_000n)),
    delimited(4, exemplarBytes(packedRefs([5, 6]), 7, 1_700_000_002_000n)),
    delimited(5, metadataBytes(1, 7, 8)),
  ]);
  const decoded = decodePrometheusWriteRequestV2(requestBytes(symbols, [series], true));
  assert.deepEqual(decoded.series[0]!.metadata, { type: 1, help: 'Total requests', unit: 'requests' });
  assert.equal(decoded.series[0]!.exemplars, 1);
  assert.deepEqual(decoded.series[0]!.samples, [{ value: 7, timestampMs: 1_700_000_002_000n }]);
  assert.deepEqual(decoded.series[0]!.labels, [
    { name: '__name__', value: 'requests_total' },
    { name: 'job', value: 'api' },
  ]);
  const batch = adaptPrometheusRemoteWriteV2(snappyBlock(requestBytes(symbols, [series], true)), v2Headers());
  assert.equal(batch.items.length, 1);
  assert.equal(batch.items[0]!['name'], 'requests_total');
  assert.equal(batch.items[0]!['value'], 7);

  // Metadata omits optional help and unit references, and unknown metadata fields are skipped.
  const defaultMetadata = Buffer.concat([metadataBytes(2), fieldTag(2, 0), varint(9n)]);
  const minimal = Buffer.concat([
    packedRefs(UP_REFS),
    delimited(2, sampleBytes(1, 1_000n)),
    delimited(5, defaultMetadata),
  ]);
  const minimalDecoded = decodePrometheusWriteRequestV2(requestBytes(UP_SYMBOLS, [minimal]));
  assert.deepEqual(minimalDecoded.series[0]!.metadata, { type: 2, help: '', unit: '' });

  // An exemplar with a wrongly typed labels_refs field skips it instead of failing.
  const exemplar = delimited(
    4,
    Buffer.concat([
      fieldTag(1, 5),
      Buffer.from([0, 0, 0, 0]),
      fieldTag(2, 1),
      fixed64(1),
      fieldTag(3, 0),
      varint(1_000n),
    ]),
  );
  const exemplarDecoded = decodePrometheusWriteRequestV2(
    requestBytes(UP_SYMBOLS, [upSeries([sampleBytes(1, 1_000n)], [exemplar])]),
  );
  assert.equal(exemplarDecoded.series[0]!.exemplars, 1);
});

test('remote write 2 accepts empty requests and skips unknown fields', () => {
  assert.deepEqual(decodePrometheusWriteRequestV2(Buffer.alloc(0)), { symbols: [], series: [] });
  assert.deepEqual(
    decodePrometheusWriteRequestV2(
      Buffer.concat([delimited(1, Buffer.from('reserved')), fieldTag(2, 0), varint(5n), fieldTag(3, 1), fixed64(1)]),
    ),
    { symbols: [], series: [] },
  );
  assert.equal(adaptPrometheusRemoteWriteV2(snappyBlock(Buffer.alloc(0)), v2Headers()).items.length, 0);

  const sample = Buffer.concat([
    fieldTag(9, 0),
    varint(3n),
    fieldTag(10, 1),
    fixed64(0),
    fieldTag(11, 5),
    Buffer.from([0, 0, 0, 0]),
    fieldTag(12, 2),
    varint(1n),
    Buffer.from([1]),
    fieldTag(1, 1),
    fixed64(4),
    fieldTag(2, 0),
    varint(1000n),
  ]);
  const series = Buffer.concat([
    fieldTag(1, 5),
    Buffer.from([0, 0, 0, 0]),
    packedRefs(UP_REFS),
    delimited(2, sample),
    fieldTag(6, 0),
    varint(9n),
    delimited(4, Buffer.concat([packedRefs([1, 2]), fieldTag(8, 0), varint(1n), fieldTag(2, 1), fixed64(1), fieldTag(3, 0), varint(1000n)])),
  ]);
  const decoded = decodePrometheusWriteRequestV2(requestBytes(UP_SYMBOLS, [series]));
  assert.equal(decoded.series[0]!.samples.length, 1);
  assert.equal(decoded.series[0]!.samples[0]!.value, 4);
  assert.equal(decoded.series[0]!.exemplars, 1);
  const batch = adaptPrometheusRemoteWriteV2(snappyBlock(requestBytes(UP_SYMBOLS, [series])), v2Headers());
  assert.equal(batch.items.length, 1);
  assert.equal(batch.items[0]!['value'], 4);
});

test('remote write 2 rejects malformed symbol tables and label references', () => {
  const badRequest = (body: Buffer, pattern: RegExp): void => {
    expectNovaError(() => decodePrometheusWriteRequestV2(body), {
      code: 'E_MONITOR_BAD_PROMETHEUS',
      status: 400,
      pattern,
    });
  };
  const badAdapt = (body: Buffer, pattern: RegExp): void => {
    expectNovaError(() => adaptPrometheusRemoteWriteV2(snappyBlock(body), v2Headers()), {
      code: 'E_MONITOR_BAD_PROMETHEUS',
      status: 400,
      pattern,
    });
  };

  badRequest(requestBytes(['x'], []), /symbols table must start with an empty string/);
  badRequest(Buffer.concat([delimited(4, Buffer.from([0xff]))]), /symbols must be valid UTF-8/);
  badRequest(requestBytes(['', '__name__'], [seriesWithRefs([1], [sampleBytes(1, 1000n)])]), /label name and value reference pairs/);
  badRequest(
    requestBytes(['', '__name__'], [seriesWithRefs([1, 2], [sampleBytes(1, 1000n)])]),
    /symbol reference 2 is out of range/,
  );
  badRequest(
    requestBytes(['', '__name__'], [seriesWithRefs([1, 4294967296], [sampleBytes(1, 1000n)])]),
    /symbol reference 4294967296 exceeds the uint32 range/,
  );
  badRequest(
    requestBytes(UP_SYMBOLS, [upSeries([sampleBytes(1, 1000n)], [delimited(5, metadataBytes(1, 99))])]),
    /symbol reference 99 is out of range/,
  );
  badRequest(
    requestBytes(UP_SYMBOLS, [upSeries([sampleBytes(1, 1000n)], [delimited(5, metadataBytes(1, 0, 4294967296))])]),
    /symbol reference 4294967296 exceeds the uint32 range/,
  );
  badRequest(
    requestBytes(UP_SYMBOLS, [
      upSeries([sampleBytes(1, 1000n)], [delimited(4, exemplarBytes(packedRefs([5]), 1, 1000n))]),
    ]),
    /label name and value reference pairs/,
  );
  badRequest(
    requestBytes(UP_SYMBOLS, [
      upSeries([sampleBytes(1, 1000n)], [delimited(4, exemplarBytes(packedRefs([1, 99]), 1, 1000n))]),
    ]),
    /symbol reference 99 is out of range/,
  );

  // Remote-Write 2.0 accepts UTF-8 label and metric names but still enforces structure.
  badAdapt(
    requestBytes(['', '', 'up', 'job', 'api'], [seriesWithRefs([1, 2, 3, 4], [sampleBytes(1, 1000n)])]),
    /label name is empty/,
  );
  badAdapt(requestBytes(['', '__name__', ''], [seriesWithRefs([1, 2], [sampleBytes(1, 1000n)])]), /metric name is empty/);
  badAdapt(requestBytes(['', '__name__', 'up'], [seriesWithRefs([1, 2, 1, 2], [sampleBytes(1, 1000n)])]), /duplicated __name__/);
  badAdapt(
    requestBytes(['', '__name__', 'up', 'job', 'a', 'b'], [seriesWithRefs([1, 2, 3, 4, 3, 5], [sampleBytes(1, 1000n)])]),
    /label name job is duplicated/,
  );
  badAdapt(requestBytes(['', 'job', 'api'], [seriesWithRefs([1, 2], [sampleBytes(1, 1000n)])]), /missing the __name__ label/);
});

test('remote write 2 rejects malformed series payloads and native histograms', () => {
  const badSeries = (series: Buffer, pattern: RegExp): void => {
    expectNovaError(() => decodePrometheusWriteRequestV2(requestBytes(UP_SYMBOLS, [series])), {
      code: 'E_MONITOR_BAD_PROMETHEUS',
      status: 400,
      pattern,
    });
  };
  const negativeOne = (1n << 64n) - 1n;

  badSeries(packedRefs(UP_REFS), /TimeSeries must contain at least one sample or exemplar/);
  badSeries(
    Buffer.concat([packedRefs(UP_REFS), delimited(5, metadataBytes(1))]),
    /TimeSeries must contain at least one sample or exemplar/,
  );
  badSeries(
    Buffer.concat([packedRefs(UP_REFS), delimited(3, Buffer.from([0x08, 0x01]))]),
    /native histograms are not supported/,
  );
  badSeries(Buffer.concat([packedRefs(UP_REFS), fieldTag(3, 0), varint(1n)]), /native histograms are not supported/);
  badSeries(
    Buffer.concat([packedRefs(UP_REFS), delimited(2, Buffer.concat([fieldTag(1, 1), Buffer.from([0])]))]),
    /truncated sample value/,
  );
  badSeries(
    Buffer.concat([
      packedRefs(UP_REFS),
      delimited(2, Buffer.concat([fieldTag(1, 1), fixed64(1), fieldTag(2, 0), varint(negativeOne)])),
    ]),
    /sample timestamp must be a non-negative int64/,
  );
  badSeries(
    Buffer.concat([packedRefs(UP_REFS), delimited(2, sampleBytes(1, 1000n, negativeOne))]),
    /sample start_timestamp must be a non-negative int64/,
  );
  badSeries(
    Buffer.concat([
      packedRefs(UP_REFS),
      delimited(2, sampleBytes(1, 1000n)),
      delimited(4, exemplarBytes(packedRefs([]), 1, negativeOne)),
    ]),
    /exemplar timestamp must be a non-negative int64/,
  );
  badSeries(
    Buffer.concat([
      packedRefs(UP_REFS),
      delimited(2, sampleBytes(1, 1000n)),
      delimited(4, Buffer.concat([fieldTag(2, 1), Buffer.from([0])])),
    ]),
    /truncated exemplar value/,
  );
  badSeries(Buffer.concat([packedRefs(UP_REFS), fieldTag(2, 3)]), /protobuf wire type 3 is not supported/);

  expectNovaError(() => decodePrometheusWriteRequestV2(Buffer.from([0x00])), {
    code: 'E_MONITOR_BAD_PROMETHEUS',
    status: 400,
    pattern: /protobuf field number must be positive/,
  });
  expectNovaError(() => decodePrometheusWriteRequestV2(Buffer.from([0x22, 0x02, 0x01])), {
    code: 'E_MONITOR_BAD_PROMETHEUS',
    status: 400,
    pattern: /truncated protobuf field/,
  });
});

test('remote write 2 preserves non-finite samples and collapses duplicates', () => {
  const series = Buffer.concat([
    packedRefs(UP_REFS),
    delimited(2, sampleBytes(Number.NaN, 1000n)),
    delimited(2, sampleBytes(Number.POSITIVE_INFINITY, 1000n)),
    delimited(2, sampleBytes(5, 1000n)),
    delimited(2, sampleBytes(5, 1000n)),
    delimited(2, sampleBytes(6, 2000n)),
  ]);
  const batch = adaptPrometheusRemoteWriteV2(snappyBlock(requestBytes(UP_SYMBOLS, [series])), v2Headers());
  assert.deepEqual(
    batch.items.map((item) => [item['value'], item['timestamp']]),
    [
      ['NaN', '1000000000'],
      ['+Inf', '1000000000'],
      [5, '1000000000'],
      [6, '2000000000'],
    ],
  );
  assert.deepEqual(batch.stats, { samples: 4, exemplars: 0, histograms: 0 });
});

test('remote write 2 selects the schema from Content-Type and validates encodings', () => {
  const body = snappyBlock(requestBytes(UP_SYMBOLS, [upSeries([sampleBytes(1, 1000n)])]));
  const expectUnsupported = (headers: PrometheusHeaders, pattern: RegExp, run?: () => unknown): void => {
    expectNovaError(run ?? (() => adaptPrometheusRemoteWriteV2(body, headers)), {
      code: 'E_MONITOR_UNSUPPORTED_MEDIA',
      status: 415,
      pattern,
    });
  };

  assert.equal(adaptPrometheusRemoteWriteRequest(body, v2Headers()).version, '2.0');
  for (const contentType of [
    'application/x-protobuf;proto=io.prometheus.write.v2.Request',
    'application/x-protobuf; proto="io.prometheus.write.v2.Request"; mode=stateless',
    'application/x-protobuf;proto=io.prometheus.write.v2.Request;mode=none',
    'application/x-protobuf;PROTO=io.prometheus.write.v2.Request;MODE=stateless-st',
    'application/x-protobuf;mode="stateless-st";proto=io.prometheus.write.v2.Request',
  ]) {
    const routed = adaptPrometheusRemoteWriteRequest(body, v2Headers({ 'content-type': contentType }));
    assert.equal(routed.version, '2.0', contentType);
    assert.equal(routed.batch.items.length, 1, contentType);
  }
  // The 2.0 schema is identified by Content-Type; the version header is informational.
  const noVersion = v2Headers({ 'x-prometheus-remote-write-version': undefined });
  assert.equal(adaptPrometheusRemoteWriteRequest(body, noVersion).version, '2.0');
  assert.equal(
    adaptPrometheusRemoteWriteRequest(body, v2Headers({ 'x-prometheus-remote-write-version': '0.1.0' })).version,
    '2.0',
  );

  expectUnsupported(v2Headers({ 'content-type': 'text/plain' }), /remote-write requires Content-Type/);
  expectUnsupported(
    v2Headers({ 'content-type': 'application/x-protobuf' }),
    /remote-write 2\.0 requires Content-Type: application\/x-protobuf;proto=io\.prometheus\.write\.v2\.Request/,
  );
  expectUnsupported(
    v2Headers({ 'content-type': 'application/x-protobuf;proto=prometheus.WriteRequest' }),
    /remote-write 2\.0 requires Content-Type/,
  );
  expectUnsupported(
    v2Headers({ 'content-type': `${V2_MEDIA};mode=stream` }),
    /remote-write 2\.0 mode stream is not supported/,
  );
  expectUnsupported(v2Headers({ 'content-type': `${V2_MEDIA};mode=` }), /mode  is not supported/);
  expectUnsupported(v2Headers({ 'content-type': `${V2_MEDIA};unknown=param` }), /parameter unknown is not supported/);
  expectUnsupported(v2Headers({ 'content-type': `${V2_MEDIA};flag` }), /parameters are malformed/);
  expectUnsupported(v2Headers({ 'content-type': `${V2_MEDIA};proto=prometheus.WriteRequest` }), /parameters are malformed/);
  expectUnsupported(v2Headers({ 'content-type': 'application/x-protobuf;proto=' }), /remote-write 2\.0 requires Content-Type/);
  expectUnsupported(
    v2Headers({ 'content-type': 'text/plain;proto=io.prometheus.write.v2.Request' }),
    /remote-write requires Content-Type/,
    () => adaptPrometheusRemoteWriteRequest(body, v2Headers({ 'content-type': 'text/plain;proto=io.prometheus.write.v2.Request' })),
  );
  expectUnsupported(v2Headers({ 'content-encoding': undefined }), /Content-Encoding: snappy/);
  expectUnsupported(v2Headers({ 'content-encoding': 'gzip' }), /Content-Encoding: snappy/);

  const badBody = (payload: unknown, pattern: RegExp): void => {
    expectNovaError(() => adaptPrometheusRemoteWriteV2(payload, v2Headers()), {
      code: 'E_MONITOR_BAD_PROMETHEUS',
      status: 400,
      pattern,
    });
  };
  badBody('not-a-buffer', /binary buffer/);
  badBody(Buffer.alloc(0), /body is empty/);
  badBody(Buffer.from([0x04, 0x00]), /truncated Snappy literal/);
});

test('remote write router keeps 1.0 routing for the deprecated WriteRequest', () => {
  const emptyBody = snappyBlock(Buffer.alloc(0));
  const base = { 'content-encoding': 'snappy', 'x-prometheus-remote-write-version': '0.1.0' };
  const plain = adaptPrometheusRemoteWriteRequest(emptyBody, { ...base, 'content-type': 'application/x-protobuf' });
  assert.equal(plain.version, '1.0');
  assert.deepEqual(plain.batch.items, []);
  const deprecated = adaptPrometheusRemoteWriteRequest(emptyBody, {
    ...base,
    'content-type': 'application/x-protobuf;proto=prometheus.WriteRequest',
  });
  assert.equal(deprecated.version, '1.0');

  const unsupported = { code: 'E_MONITOR_UNSUPPORTED_MEDIA', status: 415, pattern: /does not support protobuf message/ };
  expectNovaError(
    () => adaptPrometheusRemoteWrite(emptyBody, { ...base, 'content-type': V2_MEDIA }),
    unsupported,
  );
  expectNovaError(
    () =>
      adaptPrometheusRemoteWriteRequest(emptyBody, {
        ...base,
        'content-type': 'application/x-protobuf;proto=io.example.Unknown',
      }),
    unsupported,
  );
  expectNovaError(
    () => adaptPrometheusRemoteWriteRequest(emptyBody, { ...base, 'content-type': 'text/plain' }),
    { code: 'E_MONITOR_UNSUPPORTED_MEDIA', status: 415, pattern: /remote-write requires Content-Type/ },
  );
  // Schema selection follows Content-Type even when the body is empty.
  const v2Empty = adaptPrometheusRemoteWriteRequest(emptyBody, v2Headers({ 'x-prometheus-remote-write-version': undefined }));
  assert.equal(v2Empty.version, '2.0');
  assert.equal(v2Empty.batch.items.length, 0);
});

test('remote write 2 enforces stateless mode semantics and counts exemplars', () => {
  const symbols = ['', '__name__', 'metric_total', 'job', 'api', 'trace_id', 'abc123'];
  const refs = [1, 2, 3, 4];
  const series = (parts: {
    samples?: readonly Buffer[];
    metadataType?: number;
    exemplars?: readonly Buffer[];
  }): Buffer =>
    Buffer.concat([
      packedRefs(refs),
      ...(parts.samples ?? []).map((sample) => delimited(2, sample)),
      ...(parts.exemplars ?? []).map((exemplar) => delimited(4, exemplar)),
      ...(parts.metadataType === undefined ? [] : [delimited(5, metadataBytes(parts.metadataType, 0, 0))]),
    ]);
  const staleFixed64 = Buffer.from('020000000000f07f', 'hex');
  const staleSample = (timestampMs: bigint): Buffer =>
    Buffer.concat([fieldTag(1, 1), staleFixed64, fieldTag(2, 0), varint(timestampMs)]);
  const adapt = (entry: Buffer, mode: string): ReturnType<typeof adaptPrometheusRemoteWriteV2> =>
    adaptPrometheusRemoteWriteV2(
      snappyBlock(requestBytes(symbols, [entry])),
      v2Headers({ 'content-type': `${V2_MEDIA};mode=${mode}` }),
    );
  const expectBad = (entry: Buffer, mode: string, pattern: RegExp): void => {
    expectNovaError(() => adapt(entry, mode), {
      code: 'E_MONITOR_BAD_PROMETHEUS',
      status: 400,
      pattern,
    });
  };

  expectBad(series({ samples: [sampleBytes(1, 1000n)], metadataType: 0 }), 'stateless', /type must be specified/);
  expectBad(series({ samples: [sampleBytes(1, 1000n)], metadataType: 3 }), 'stateless', /classic histogram/);
  expectBad(series({ samples: [sampleBytes(1, 1000n)], metadataType: 1 }), 'stateless-st', /start_timestamp/);
  expectBad(series({ samples: [sampleBytes(1, 1000n)], metadataType: 0 }), 'stateless-st', /type must be specified/);
  expectBad(series({ exemplars: [exemplarBytes(packedRefs([5, 6]), 1, 1000n)] }), 'stateless', /must carry samples/);

  const statelessCounter = adapt(series({ samples: [sampleBytes(1, 1000n)], metadataType: 1 }), 'stateless');
  assert.equal(statelessCounter.items.length, 1);
  const statelessStCounter = adapt(
    series({ samples: [sampleBytes(1, 1000n, 500n)], metadataType: 1 }),
    'stateless-st',
  );
  assert.equal(statelessStCounter.items.length, 1);
  const staleCounter = adapt(series({ samples: [staleSample(1000n)], metadataType: 1 }), 'stateless-st');
  assert.equal(staleCounter.items[0]!['value'], 'StaleNaN');
  const mixed = adapt(
    series({ samples: [sampleBytes(1, 1000n, 500n), staleSample(2000n)], metadataType: 1 }),
    'stateless-st',
  );
  assert.deepEqual(
    mixed.items.map((item) => item['value']),
    [1, 'StaleNaN'],
  );

  const withExemplar = adapt(
    series({
      samples: [sampleBytes(5, 1000n)],
      exemplars: [exemplarBytes(packedRefs([5, 6]), 5, 1000n)],
    }),
    'none',
  );
  assert.deepEqual(withExemplar.stats, { samples: 1, exemplars: 1, histograms: 0 });

  const utf8Symbols = ['', '__name__', 'resource cpu usage', 'job.name', 'x'];
  const utf8Series = Buffer.concat([
    packedRefs([1, 2, 3, 4]),
    delimited(2, sampleBytes(2, 1000n)),
  ]);
  const utf8 = adaptPrometheusRemoteWriteV2(
    snappyBlock(requestBytes(utf8Symbols, [utf8Series])),
    v2Headers(),
  );
  assert.equal(utf8.items[0]!['name'], 'resource cpu usage');
  assert.deepEqual(utf8.items[0]!['attributes'], { 'job.name': 'x' });
});

test('Content-Type parser handles RFC 9110 quoting and malformed parameters', () => {
  const parsed = parsePrometheusContentType({
    'content-type': ' Application/X-Protobuf ; Proto="io.prometheus.write.v2.Request"; MODE="Stateless-ST" ',
  });
  assert.equal(parsed.mediaType, 'application/x-protobuf');
  assert.equal(parsed.proto, 'io.prometheus.write.v2.Request');
  assert.equal(parsed.mode, 'stateless-st');
  assert.equal(parsed.malformed, false);
  assert.deepEqual(parsed.parameters, [
    { name: 'proto', value: 'io.prometheus.write.v2.Request' },
    { name: 'mode', value: 'Stateless-ST' },
  ]);

  const escaped = parsePrometheusContentType({
    'content-type': 'application/x-protobuf;proto="a\\"b";mode=stateless',
  });
  assert.equal(escaped.proto, 'a"b');
  assert.equal(escaped.malformed, false);

  for (const header of [
    'application/x-protobuf;flag',
    'application/x-protobuf;;proto=v2',
    'application/x-protobuf;=x;proto=v2',
    'application/x-protobuf;proto="unterminated',
    'application/x-protobuf;proto="v2"junk',
    'application/x-protobuf;proto=v2;proto=v3',
    'application/x-protobuf;proto=v2;',
  ]) {
    const result = parsePrometheusContentType({ 'content-type': header });
    assert.equal(result.malformed, true, header);
  }
  assert.equal(
    parsePrometheusContentType({ 'content-type': 'application/x-protobuf;proto=v2;' }).malformed,
    true,
    'trailing semicolon is malformed',
  );
  const noParameters = parsePrometheusContentType({ 'content-type': 'application/x-protobuf' });
  assert.deepEqual(noParameters, {
    mediaType: 'application/x-protobuf',
    proto: null,
    mode: null,
    parameters: [],
    malformed: false,
  });
  assert.equal(parsePrometheusContentType({}).mediaType, '');
});
