import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adaptPrometheusRemoteWrite,
  adaptPrometheusText,
  decodePrometheusWriteRequest,
  snappyDecompress,
  NovaError,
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

function labelBytes(name: string, value: string): Buffer {
  return Buffer.concat([delimited(1, Buffer.from(name, 'utf8')), delimited(2, Buffer.from(value, 'utf8'))]);
}

function sampleBytes(value: number, timestampMs: bigint): Buffer {
  const double = Buffer.alloc(8);
  double.writeDoubleLE(value, 0);
  return Buffer.concat([fieldTag(1, 1), double, fieldTag(2, 0), varint(timestampMs)]);
}

function seriesBytes(labels: ReadonlyArray<readonly [string, string]>, samples: readonly Buffer[]): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of labels) parts.push(delimited(1, labelBytes(name, value)));
  for (const sample of samples) parts.push(delimited(2, sample));
  return Buffer.concat(parts);
}

function writeRequest(series: readonly Buffer[]): Buffer {
  return Buffer.concat(series.map((entry) => delimited(1, entry)));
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

function remoteWriteHeaders(overrides: Record<string, string | readonly string[] | undefined> = {}): PrometheusHeaders {
  return {
    'content-encoding': 'snappy',
    'content-type': 'application/x-protobuf',
    'x-prometheus-remote-write-version': '0.1.0',
    'user-agent': 'prometheus/2.50.0',
    ...overrides,
  };
}

const TEXT_HEADERS: PrometheusHeaders = { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' };
const OPENMETRICS_HEADERS: PrometheusHeaders = { 'content-type': 'application/openmetrics-text; version=1.0.0' };

// Reference vectors produced by an independent Python encoder that follows the Snappy
// block format description and the prometheus.WriteRequest schema from the remote-write
// specification. They lock the wire decoders against implementation drift.
const VECTOR_EMPTY = '00';
const VECTOR_SINGLE =
  '50f0410a4e0a1f0a085f5f6e616d655f5f1213687474705f72657175657374735f746f74616c0a0a0a036a6f621203617069' +
  '0a0d0a066d6574686f6412034745541210090005012029401080d095ffbc31';
const VECTOR_MULTI =
  'd401f0410a600a220a085f5f6e616d655f5f12166e6f64655f6370755f7365636f6e64735f746f74616c0a080a0363707512' +
  '01300a0c0a046d6f6465120469646c6512100900050120f83f1080d095ffbc3115123004401098c596ffbc310a700a1e1d62' +
  '2c126170705f6d657373616765115e3c190a08696e7374616e6365120d31302e010250313a393039300a210a036d7367121a' +
  '6c696e65310a01063c32202271756f74656422205c20656e641572100ac010d0df0184';
const VECTOR_DEFAULTS =
  '144c0a120a0e0a085f5f6e616d655f5f120275701200';
const VECTOR_LONG_LABEL =
  'd3016c0ad0010a1c0a085f5f6e616d655f5f12106c6f6e675f6d657472696305143c0a8e010a077061796c6f616412820178' +
  'fe0100fe40004c780a0d0a055f5f7a7a7a12047461696c12100900050120454010b8e795ffbc31';
const VECTOR_UNSORTED =
  '3aa40a380a090a047a6f6e651201620a170a085f5f6e616d655f5f120b6f726465725f746f74616c121009000501281c4010' +
  'a0ef95ffbc313863';

function hex(value: string): Buffer {
  return Buffer.from(value, 'hex');
}

test('snappy block decoder matches independent reference vectors', () => {
  assert.deepEqual(snappyDecompress(hex(VECTOR_EMPTY)), Buffer.alloc(0));
  const single = adaptPrometheusRemoteWrite(hex(VECTOR_SINGLE), remoteWriteHeaders());
  assert.equal(single.table, 'obs_metrics');
  assert.equal(single.api, 'Metrics');
  assert.equal(single.items.length, 1);
  assert.equal(single.items[0]!['name'], 'http_requests_total');
  assert.equal(single.items[0]!['value'], 12.5);
  assert.equal(single.items[0]!['timestamp'], '1700000000000000000');
  assert.deepEqual(single.items[0]!['attributes'], { job: 'api', method: 'GET' });

  const multi = adaptPrometheusRemoteWrite(hex(VECTOR_MULTI), remoteWriteHeaders());
  assert.equal(multi.items.length, 3);
  assert.deepEqual(
    multi.items.map((item) => [item['name'], item['value'], item['timestamp']]),
    [
      ['node_cpu_seconds_total', 1.5, '1700000000000000000'],
      ['node_cpu_seconds_total', 2.5, '1700000015000000000'],
      ['app_messages_total', -3.25, '1700000002000000000'],
    ],
  );
  assert.deepEqual(multi.items[2]!['attributes'], {
    instance: '10.0.0.1:9090',
    msg: 'line1\nline2 "quoted" \\ end',
  });

  const defaults = adaptPrometheusRemoteWrite(hex(VECTOR_DEFAULTS), remoteWriteHeaders());
  assert.equal(defaults.items.length, 1);
  assert.equal(defaults.items[0]!['name'], 'up');
  assert.equal(defaults.items[0]!['value'], 0);
  assert.equal(defaults.items[0]!['timestamp'], '0');
  assert.deepEqual(defaults.items[0]!['attributes'], {});

  const longLabel = adaptPrometheusRemoteWrite(hex(VECTOR_LONG_LABEL), remoteWriteHeaders());
  assert.equal(longLabel.items.length, 1);
  assert.equal((longLabel.items[0]!['attributes'] as Record<string, string>)['payload'], 'x'.repeat(130));

  const unsorted = adaptPrometheusRemoteWrite(hex(VECTOR_UNSORTED), remoteWriteHeaders());
  assert.equal(unsorted.items.length, 1);
  assert.equal(unsorted.items[0]!['name'], 'order_total');
  assert.deepEqual(unsorted.items[0]!['attributes'], { zone: 'b' });
});

test('remote write adapter deduplicates samples and preserves non-finite values', () => {
  const headers: PrometheusHeaders = {
    'Content-Encoding': ['snappy'],
    'Content-Type': 'application/x-protobuf',
    'X-Prometheus-Remote-Write-Version': ['0.1.0'],
  };
  const first = seriesBytes(
    [
      ['method', 'GET'],
      ['__name__', 'requests_total'],
      ['job', 'api'],
    ],
    [sampleBytes(2, 1700000000000n), sampleBytes(2, 1700000000000n), sampleBytes(Number.NaN, 1700000000000n)],
  );
  const reordered = seriesBytes(
    [
      ['job', 'api'],
      ['method', 'GET'],
      ['__name__', 'requests_total'],
    ],
    [sampleBytes(2, 1700000000000n)],
  );
  const items = adaptPrometheusRemoteWrite(snappyBlock(writeRequest([first, reordered])), headers).items;
  assert.equal(items.length, 2);
  assert.deepEqual(
    items.map((item) => item['value']),
    [2, 'NaN'],
  );
  assert.deepEqual(items[0]!['attributes'], { job: 'api', method: 'GET' });
  assert.match(String(items[0]!['id']), /^obs_metrics:[0-9a-f]{16}$/);
  const again = adaptPrometheusRemoteWrite(snappyBlock(writeRequest([first])), headers).items;
  assert.deepEqual(again, items);

  assert.deepEqual(adaptPrometheusRemoteWrite(hex(VECTOR_EMPTY), headers).items, []);
});

test('snappy decoder handles literal, copy and overlap variants', () => {
  // Literal with a two-byte length header (300 bytes).
  const long = Buffer.alloc(300, 0x61);
  assert.deepEqual(snappyDecompress(snappyBlock(long)), long);

  // Copy with one-byte offset, including high offset bits (offset 260).
  const source = Buffer.concat([Buffer.alloc(260, 0x62), Buffer.from('tail')]);
  const copyOne = Buffer.concat([
    varint(BigInt(268)),
    snappyLiteral(source),
    Buffer.from([0x01 | ((4 - 4) << 2) | ((260 >> 8) << 5), 260 & 0xff]),
  ]);
  assert.equal(snappyDecompress(copyOne).length, 268);

  // Copy with two-byte offset repeating an overlapping pattern.
  const copyTwo = Buffer.concat([
    varint(BigInt(8)),
    Buffer.from([(1 - 1) << 2]),
    Buffer.from([0x61]),
    Buffer.from([((7 - 1) << 2) | 0x02, 1, 0]),
  ]);
  assert.equal(snappyDecompress(copyTwo).toString(), 'aaaaaaaa');

  // Copy with four-byte offset.
  const copyFour = Buffer.concat([
    varint(BigInt(6)),
    snappyLiteral(Buffer.from('ab')),
    Buffer.from([(4 - 1) << 2 | 0x03, 2, 0, 0, 0]),
  ]);
  assert.equal(snappyDecompress(copyFour).toString(), 'ababab');
});

test('snappy decoder rejects malformed blocks', () => {
  const expectCode = (input: Buffer, pattern: RegExp): void => {
    assert.throws(
      () => snappyDecompress(input),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_MONITOR_BAD_PROMETHEUS');
        assert.match(error.message, pattern);
        return true;
      },
    );
  };
  expectCode(Buffer.alloc(0), /empty/);
  expectCode(
    Buffer.from([0xff, 0x06, 0x00, 0x00, 0x73, 0x4e, 0x61, 0x50, 0x70, 0x59, 0x00]),
    /framed Snappy/,
  );
  expectCode(Buffer.from([0x80]), /truncated varint/);
  expectCode(Buffer.alloc(11, 0x80), /exceeds 10 bytes/);
  expectCode(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x7f]), /above the/);
  expectCode(Buffer.from([0x05, 0xf0]), /truncated Snappy literal length/);
  expectCode(Buffer.from([0x05, 0x0c, 0x61]), /truncated Snappy literal/);
  expectCode(Buffer.from([0x01, 0x04, 0x61, 0x61]), /literal exceeds declared length/);
  expectCode(Buffer.from([0x04, 0x00, 0x61]), /ended before the declared length/);
  expectCode(Buffer.from([0x04, 0x00, 0x61, 0x01]), /truncated Snappy copy/);
  expectCode(Buffer.from([0x04, 0x00, 0x61, 0x02, 0x01]), /truncated Snappy copy/);
  expectCode(Buffer.from([0x04, 0x00, 0x61, 0x03, 0x01, 0x00]), /truncated Snappy copy/);
  expectCode(Buffer.from([0x04, 0x00, 0x61, 0x01, 0x00]), /copy offset is out of range/);
  expectCode(
    Buffer.concat([varint(4n), Buffer.from([0x00, 0x61]), Buffer.from([0x01 | ((4 - 4) << 2), 0x02])]),
    /copy offset is out of range/,
  );
  expectCode(
    Buffer.concat([varint(2n), Buffer.from([0x00, 0x61]), Buffer.from([0x01 | ((4 - 4) << 2), 0x01])]),
    /copy exceeds declared length/,
  );
});

test('protobuf decoder rejects malformed write requests', () => {
  const decoded = decodePrometheusWriteRequest(
    writeRequest([seriesBytes([['__name__', 'up']], [sampleBytes(1, 5n)])]),
  );
  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0]!.labels, [{ name: '__name__', value: 'up' }]);
  assert.equal(decoded[0]!.samples[0]!.timestampMs, 5n);

  const expectBad = (payload: Buffer, pattern: RegExp): void => {
    assert.throws(
      () => decodePrometheusWriteRequest(payload),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_MONITOR_BAD_PROMETHEUS');
        assert.match(error.message, pattern);
        return true;
      },
    );
  };
  expectBad(Buffer.from([0x0a, 0xff]), /truncated varint/);
  expectBad(Buffer.from([0x00]), /field number must be positive/);
  expectBad(Buffer.from([0x0b]), /wire type 3 is not supported/);
  expectBad(Buffer.from([0x0e]), /wire type 6 is not supported/);
  expectBad(Buffer.concat([fieldTag(1, 2), varint(100n)]), /length exceeds the message size/);
  expectBad(Buffer.concat([fieldTag(1, 2), varint(2n), Buffer.from([1])]), /truncated protobuf field/);
  expectBad(Buffer.concat([fieldTag(7, 1), Buffer.alloc(3)]), /truncated 64-bit/);
  expectBad(Buffer.concat([fieldTag(7, 5), Buffer.alloc(2)]), /truncated 32-bit/);
  expectBad(
    delimited(1, Buffer.concat([delimited(1, Buffer.concat([delimited(2, Buffer.from('x'))]))])),
    /missing its name/,
  );
  expectBad(delimited(1, Buffer.from([0x00])), /field number must be positive/);
  expectBad(delimited(1, delimited(1, Buffer.from([0x00]))), /field number must be positive/);
  expectBad(delimited(1, delimited(2, Buffer.from([0x00]))), /field number must be positive/);
  expectBad(
    delimited(1, seriesBytes([['__name__', 'up']], [Buffer.concat([fieldTag(1, 1), Buffer.alloc(4)])])),
    /truncated sample value/,
  );
  expectBad(
    delimited(
      1,
      Buffer.concat([
        delimited(1, labelBytes('__name__', 'up')),
        delimited(2, Buffer.concat([fieldTag(2, 0), varint((1n << 64n) - 1n)])),
      ]),
    ),
    /non-negative int64/,
  );
});

test('protobuf decoder skips unknown fields at every nesting level', () => {
  const label = Buffer.concat([
    delimited(1, Buffer.from('show')),
    delimited(2, Buffer.from('yes')),
    fieldTag(3, 0),
    varint(7n),
    fieldTag(9, 2),
    varint(2n),
    Buffer.from('xy'),
  ]);
  const sample = Buffer.concat([
    fieldTag(1, 1),
    Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf0, 0x3f]),
    fieldTag(2, 0),
    varint(11n),
    fieldTag(3, 0),
    varint(1n),
    fieldTag(4, 1),
    Buffer.alloc(8),
    fieldTag(5, 5),
    Buffer.alloc(4),
    fieldTag(6, 2),
    varint(1n),
    Buffer.from('z'),
  ]);
  const series = Buffer.concat([
    fieldTag(1, 2),
    varint(BigInt(label.length)),
    label,
    fieldTag(2, 2),
    varint(BigInt(sample.length)),
    sample,
    fieldTag(3, 0),
    varint(3n),
  ]);
  const request = Buffer.concat([
    fieldTag(1, 2),
    varint(BigInt(series.length)),
    series,
    fieldTag(4, 0),
    varint(9n),
  ]);
  const decoded = decodePrometheusWriteRequest(request);
  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0]!.labels, [{ name: 'show', value: 'yes' }]);
  assert.equal(decoded[0]!.samples[0]!.value, 1);
  assert.equal(decoded[0]!.samples[0]!.timestampMs, 11n);
});

test('remote write validates headers and body types', () => {
  const body = hex(VECTOR_SINGLE);
  const expectUnsupported = (headers: PrometheusHeaders, pattern: RegExp): void => {
    assert.throws(
      () => adaptPrometheusRemoteWrite(body, headers),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_MONITOR_UNSUPPORTED_MEDIA');
        assert.equal(error.status, 415);
        assert.match(error.message, pattern);
        return true;
      },
    );
  };
  expectUnsupported(remoteWriteHeaders({ 'content-encoding': undefined }), /Content-Encoding: snappy/);
  expectUnsupported(remoteWriteHeaders({ 'content-encoding': 'gzip' }), /Content-Encoding: snappy/);
  expectUnsupported(remoteWriteHeaders({ 'content-type': undefined }), /Content-Type/);
  expectUnsupported(remoteWriteHeaders({ 'content-type': 'text/plain' }), /Content-Type/);
  expectUnsupported(remoteWriteHeaders({ 'content-type': 'application/x-protobuf;proto=prometheus.WriteRequest;mode=none' }), /mode parameter/);
  expectUnsupported(remoteWriteHeaders({ 'content-type': 'application/x-protobuf;unknown=1' }), /parameter unknown/);
  expectUnsupported(remoteWriteHeaders({ 'content-type': 'application/x-protobuf;flag' }), /parameters are malformed/);
  expectUnsupported(remoteWriteHeaders({ 'content-type': 'application/x-protobuf;proto=' }), /protobuf message/);

  const expectBad = (input: unknown, headers: PrometheusHeaders, pattern: RegExp): void => {
    assert.throws(
      () => adaptPrometheusRemoteWrite(input, headers),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_MONITOR_BAD_PROMETHEUS');
        assert.equal(error.status, 400);
        assert.match(error.message, pattern);
        return true;
      },
    );
  };
  expectUnsupported(remoteWriteHeaders({ 'content-encoding': [] }), /Content-Encoding: snappy/);
  const withoutVersion = adaptPrometheusRemoteWrite(
    hex(VECTOR_SINGLE),
    remoteWriteHeaders({ 'x-prometheus-remote-write-version': undefined }),
  );
  assert.equal(withoutVersion.items.length, 1);
  expectBad(hex(VECTOR_SINGLE), remoteWriteHeaders({ 'x-prometheus-remote-write-version': '2.0.0' }), /0\.1\.0/);
  expectBad('not-a-buffer', remoteWriteHeaders(), /binary buffer/);
  expectBad(Buffer.alloc(0), remoteWriteHeaders(), /body is empty/);
  expectBad(Buffer.from([0x01, 0x04, 0x61, 0x61]), remoteWriteHeaders(), /literal exceeds declared length/);
  const bytes = new Uint8Array(hex(VECTOR_SINGLE));
  assert.equal(adaptPrometheusRemoteWrite(bytes, remoteWriteHeaders()).items.length, 1);
});

test('remote write validates series labels and metric names', () => {
  const expectBad = (series: readonly Buffer[], pattern: RegExp): void => {
    assert.throws(
      () => adaptPrometheusRemoteWrite(snappyBlock(writeRequest(series)), remoteWriteHeaders()),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_MONITOR_BAD_PROMETHEUS');
        assert.match(error.message, pattern);
        return true;
      },
    );
  };
  expectBad([seriesBytes([['1bad', 'x']], [])], /label name 1bad is invalid/);
  expectBad([seriesBytes([['__name__', '9bad']], [])], /metric name 9bad is invalid/);
  expectBad(
    [seriesBytes([['__name__', 'up'], ['__name__', 'up']], [])],
    /duplicated __name__/,
  );
  expectBad([seriesBytes([['__name__', 'up'], ['job', 'a'], ['job', 'b']], [])], /label name job is duplicated/);
  expectBad([seriesBytes([['job', 'a']], [])], /missing the __name__ label/);
  // A valid series with no samples is accepted and contributes no items.
  const noSamples = adaptPrometheusRemoteWrite(
    snappyBlock(writeRequest([seriesBytes([['__name__', 'up']], [])])),
    remoteWriteHeaders(),
  );
  assert.deepEqual(noSamples.items, []);
});

test('text exposition parses labels, escapes, comments and timestamps', () => {
  const body = [
    '# HELP http_requests_total Total requests',
    '# TYPE http_requests_total counter',
    'http_requests_total{method="GET",job="api"} 12.5 1700000000000',
    'node_cpu_seconds_total{cpu="0",mode="idle"} 1.5',
    'escaped{note="line1\\nline2 \\"q\\" \\\\ end"} 2 1700000000000',
    'empty_label{zone=""} 3',
    'spaces{a="b, c", d = "e"} 4',
    'trailing{a="b",} 5',
    'empty_labels{} 6',
    'tabbed\t7',
    '',
  ].join('\r\n');
  const batch = adaptPrometheusText(body, TEXT_HEADERS);
  assert.equal(batch.table, 'obs_metrics');
  assert.equal(batch.items.length, 8);
  assert.deepEqual(
    batch.items.map((item) => [item['name'], item['value'], item['timestamp']]),
    [
      ['http_requests_total', 12.5, '1700000000000000000'],
      ['node_cpu_seconds_total', 1.5, '0'],
      ['escaped', 2, '1700000000000000000'],
      ['empty_label', 3, '0'],
      ['spaces', 4, '0'],
      ['trailing', 5, '0'],
      ['empty_labels', 6, '0'],
      ['tabbed', 7, '0'],
    ],
  );
  assert.deepEqual(batch.items[2]!['attributes'], { note: 'line1\nline2 "q" \\ end' });
  assert.deepEqual(batch.items[4]!['attributes'], { a: 'b, c', d: 'e' });
  assert.deepEqual(batch.items[7]!['attributes'], {});

  // The same point through remote-write and text exposition produces the same id.
  const wire = adaptPrometheusRemoteWrite(hex(VECTOR_SINGLE), remoteWriteHeaders());
  const text = adaptPrometheusText('http_requests_total{job="api",method="GET"} 12.5 1700000000000\n', {
    'content-type': 'text/plain',
  });
  assert.equal(text.items[0]!['id'], wire.items[0]!['id']);
});

test('text exposition preserves non-finite samples and honours BOM, EOF and binary bodies', () => {
  const specials = adaptPrometheusText('gauge_a NaN\ngauge_b +Inf\ngauge_c -Inf\ngauge_d 1e999\ngauge_e 1\n', TEXT_HEADERS);
  assert.deepEqual(
    specials.items.map((item) => [item['name'], item['value']]),
    [
      ['gauge_a', 'NaN'],
      ['gauge_b', '+Inf'],
      ['gauge_c', '-Inf'],
      ['gauge_d', '+Inf'],
      ['gauge_e', 1],
    ],
  );

  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('up 1\n')]);
  assert.equal(adaptPrometheusText(bom, TEXT_HEADERS).items.length, 1);
  assert.equal(adaptPrometheusText('', TEXT_HEADERS).items.length, 0);

  const openMetrics = '# TYPE up gauge\nup 1 1700000000000\n# EOF\n';
  assert.equal(adaptPrometheusText(openMetrics, OPENMETRICS_HEADERS).items.length, 1);
  assert.equal(adaptPrometheusText(openMetrics, TEXT_HEADERS).items.length, 1);
  assert.throws(
    () => adaptPrometheusText('up 1\n', OPENMETRICS_HEADERS),
    (error: unknown) => error instanceof NovaError && error.code === 'E_MONITOR_BAD_PROMETHEUS',
  );
  assert.throws(
    () => adaptPrometheusText('# EOF\nup 1\n', TEXT_HEADERS),
    (error: unknown) => error instanceof NovaError && /after the # EOF/.test(error.message),
  );
  assert.throws(
    () => adaptPrometheusText({ body: 'up 1' }, TEXT_HEADERS),
    (error: unknown) => error instanceof NovaError && /string or binary buffer/.test(error.message),
  );
});

test('text exposition rejects malformed lines and media types', () => {
  const expectUnsupported = (headers: PrometheusHeaders): void => {
    assert.throws(
      () => adaptPrometheusText('up 1\n', headers),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_MONITOR_UNSUPPORTED_MEDIA');
        assert.match(error.message, /not a Prometheus text exposure type/);
        return true;
      },
    );
  };
  expectUnsupported({});
  expectUnsupported({ 'content-type': 'application/json' });

  const lineErrors: ReadonlyArray<readonly [string, RegExp]> = [
    ['9bad 1', /metric name is invalid/],
    ['up{a 1}', /missing "="/],
    ['up{a=x} 1', /value must be quoted/],
    ['up{1a="x"} 1', /label name is invalid/],
    ['up{a="x\\t"} 1', /unsupported escape/],
    ['up{a="unterminated} 1', /not terminated/],
    ['up{a="b" c="d"} 1', /expected "," or "}" after a label/],
    ['up{__name__="up"} 1', /must not be repeated/],
    ['up 1 2 3', /unexpected tokens/],
    ['up abc', /is not a number/],
    ['up', /separated by whitespace/],
    ['up{', /label name is invalid/],
    ['up 1 -1', /non-negative integer/],
    ['up 1 1.5', /non-negative integer/],
    ['up 1 9223372036854775808', /exceeds the int64/],
  ];
  for (const [line, pattern] of lineErrors) {
    assert.throws(
      () => adaptPrometheusText(`${line}\n`, TEXT_HEADERS),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_MONITOR_BAD_PROMETHEUS');
        assert.match(error.message, pattern);
        assert.match(error.message, /text exposition line 1/);
        return true;
      },
      line,
    );
  }
  // Whitespace and empty label lists inside braces are accepted.
  const spaced = adaptPrometheusText('up{ } 1\n', TEXT_HEADERS);
  assert.equal(spaced.items.length, 1);
  assert.deepEqual(spaced.items[0]!['attributes'], {});
});
