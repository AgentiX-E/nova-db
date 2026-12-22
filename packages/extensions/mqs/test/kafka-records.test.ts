import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import {
  crc32,
  crc32c,
  decodeKafkaRecordSet,
  encodeKafkaLegacyMessageSet,
  encodeKafkaRecordBatch,
  KAFKA_CORRUPT_MESSAGE,
  KAFKA_UNSUPPORTED_COMPRESSION_TYPE,
  KafkaRecordSetError,
  type KafkaLogRecord,
} from '../src/kafka-records.ts';

function varint(value: number): Buffer {
  let encoded = ((value << 1) ^ (value >> 31)) >>> 0;
  const out: number[] = [];
  while ((encoded & ~0x7f) !== 0) {
    out.push((encoded & 0x7f) | 0x80);
    encoded >>>= 7;
  }
  out.push(encoded);
  return Buffer.from(out);
}

function varlong(value: number | bigint): Buffer {
  const big = BigInt(value);
  let encoded = BigInt.asUintN(64, (big << 1n) ^ (big >> 63n));
  const out: number[] = [];
  while ((encoded & 0x7fn) !== encoded) {
    out.push(Number((encoded & 0x7fn) | 0x80n));
    encoded >>= 7n;
  }
  out.push(Number(encoded));
  return Buffer.from(out);
}

function varintBytes(value: Buffer | null): Buffer {
  if (value === null) return varint(-1);
  return Buffer.concat([varint(value.length), value]);
}

function recordEntry(
  offsetDelta: number,
  timestampDelta: number | bigint,
  value: string | null,
  headers: readonly (readonly [string, string | null])[] = [],
): Buffer {
  const parts: Buffer[] = [
    Buffer.from([0]),
    varlong(timestampDelta),
    varint(offsetDelta),
    varintBytes(null),
    varintBytes(value === null ? null : Buffer.from(value, 'utf8')),
    varint(headers.length),
  ];
  for (const [key, headerValue] of headers) {
    parts.push(
      varintBytes(Buffer.from(key, 'utf8')),
      varintBytes(headerValue === null ? null : Buffer.from(headerValue, 'utf8')),
    );
  }
  const content = Buffer.concat(parts);
  return Buffer.concat([varint(content.length), content]);
}

function compressPayload(codec: number, payload: Buffer): Buffer {
  if (codec === 1) return gzipSync(payload);
  if (codec === 4) return zstdCompressSync(payload);
  return payload;
}

interface BatchOptions {
  readonly records: readonly Buffer[];
  readonly baseOffset?: number;
  readonly firstTimestamp?: number;
  readonly maxTimestamp?: number;
  readonly attributes?: number;
  readonly codec?: number;
  readonly recordCount?: number;
}

function buildBatch(options: BatchOptions): Buffer {
  const codec = options.codec ?? 0;
  const recordsPayload = compressPayload(codec, Buffer.concat(options.records));
  const body = Buffer.alloc(40);
  body.writeInt16BE(options.attributes ?? codec, 0);
  body.writeInt32BE(options.records.length - 1, 2);
  body.writeBigInt64BE(BigInt(options.firstTimestamp ?? 1000), 6);
  body.writeBigInt64BE(BigInt(options.maxTimestamp ?? 1000), 14);
  body.writeBigInt64BE(-1n, 22);
  body.writeInt16BE(-1, 30);
  body.writeInt32BE(-1, 32);
  body.writeInt32BE(options.recordCount ?? options.records.length, 36);
  const fullBody = Buffer.concat([body, recordsPayload]);
  const batch = Buffer.alloc(21 + fullBody.length);
  batch.writeBigInt64BE(BigInt(options.baseOffset ?? 0), 0);
  batch.writeInt32BE(9 + fullBody.length, 8);
  batch.writeInt32BE(0, 12);
  batch.writeInt8(2, 16);
  batch.writeUInt32BE(crc32c(fullBody), 17);
  fullBody.copy(batch, 21);
  return batch;
}

interface LegacyOptions {
  readonly magic?: 0 | 1;
  readonly codec?: number;
  readonly timestamp?: number;
  readonly key?: Buffer | null;
  readonly corruptCrc?: boolean;
}

function legacyEntry(value: Buffer | null, options: LegacyOptions = {}): Buffer {
  const magic = options.magic ?? 1;
  const parts: Buffer[] = [
    Buffer.from([magic, options.codec ?? 0]),
  ];
  if (magic === 1) {
    const timestamp = Buffer.alloc(8);
    timestamp.writeBigInt64BE(BigInt(options.timestamp ?? 1000), 0);
    parts.push(timestamp);
  }
  const key = options.key === undefined ? null : options.key;
  if (key === null) {
    const length = Buffer.alloc(4);
    length.writeInt32BE(-1, 0);
    parts.push(length);
  } else {
    const length = Buffer.alloc(4);
    length.writeInt32BE(key.length, 0);
    parts.push(length, key);
  }
  if (value === null) {
    const length = Buffer.alloc(4);
    length.writeInt32BE(-1, 0);
    parts.push(length);
  } else {
    const length = Buffer.alloc(4);
    length.writeInt32BE(value.length, 0);
    parts.push(length, value);
  }
  const body = Buffer.concat(parts);
  const entry = Buffer.alloc(16 + body.length);
  entry.writeBigInt64BE(0n, 0);
  entry.writeInt32BE(4 + body.length, 8);
  const checksum = crc32(body) ^ (options.corruptCrc === true ? 1 : 0);
  entry.writeUInt32BE(checksum >>> 0, 12);
  body.copy(entry, 16);
  return entry;
}

function expectRecordError(run: () => unknown, code: number): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof KafkaRecordSetError);
  assert.equal((caught as KafkaRecordSetError).errorCode, code);
}

test('record set checksums match standard CRC32 and CRC32C vectors', () => {
  const vector = Buffer.from('123456789', 'utf8');
  assert.equal(crc32(vector), 0xcbf43926);
  assert.equal(crc32c(vector), 0xe3069283);
});

test('record batch round trip preserves offsets, timestamps and values', () => {
  const records: KafkaLogRecord[] = [
    { offset: 5, timestampMs: 2000, value: 'first' },
    { offset: 6, timestampMs: 1000, value: 'second' },
    { offset: 7, timestampMs: 2000, value: '' },
  ];
  const batch = encodeKafkaRecordBatch(records);
  assert.equal(batch.readInt8(16), 2);
  assert.equal(batch.readInt32BE(57), 3);
  assert.deepEqual(decodeKafkaRecordSet(batch), records);
  const longValue = 'x'.repeat(200);
  const longBatch = encodeKafkaRecordBatch([{ offset: 9, timestampMs: 1, value: longValue }]);
  assert.deepEqual(decodeKafkaRecordSet(longBatch), [
    { offset: 9, timestampMs: 1, value: longValue },
  ]);
  assert.deepEqual(decodeKafkaRecordSet(encodeKafkaRecordBatch([])), []);
  assert.deepEqual(decodeKafkaRecordSet(null), []);
  assert.deepEqual(decodeKafkaRecordSet(Buffer.alloc(0)), []);
});

test('concatenated record batches decode in order', () => {
  const first = encodeKafkaRecordBatch([{ offset: 0, timestampMs: 10, value: 'a' }]);
  const second = encodeKafkaRecordBatch([
    { offset: 1, timestampMs: 20, value: 'b' },
    { offset: 2, timestampMs: 30, value: 'c' },
  ]);
  const combined = Buffer.concat([first, second]);
  assert.deepEqual(
    decodeKafkaRecordSet(combined).map((record) => [record.offset, record.value]),
    [
      [0, 'a'],
      [1, 'b'],
      [2, 'c'],
    ],
  );
});

test('legacy message set round trip covers magic 0, magic 1 and null values', () => {
  const encoded = encodeKafkaLegacyMessageSet([
    { offset: 0, timestampMs: 500, value: 'hello' },
    { offset: 1, timestampMs: 600, value: '' },
  ]);
  assert.equal(encoded.readInt8(16), 1);
  assert.equal(encoded.readInt32BE(8), 4 + 18 + 5);
  assert.deepEqual(decodeKafkaRecordSet(encoded), [
    { offset: 0, timestampMs: 500, value: 'hello' },
    { offset: 1, timestampMs: 600, value: '' },
  ]);
  const legacyV0 = legacyEntry(Buffer.from('v0', 'utf8'), { magic: 0, key: Buffer.from('key') });
  assert.deepEqual(decodeKafkaRecordSet(legacyV0), [{ offset: 0, timestampMs: 0, value: 'v0' }]);
  assert.deepEqual(decodeKafkaRecordSet(legacyEntry(null)), [
    { offset: 0, timestampMs: 1000, value: '' },
  ]);
});

test('record batch decoding handles headers, null values, log-append time and control batches', () => {
  const withHeaders = buildBatch({
    records: [
      recordEntry(0, 10, 'with-headers', [
        ['trace', 'abc'],
        ['empty', null],
      ]),
      recordEntry(1, 20, null),
    ],
    firstTimestamp: 1000,
    maxTimestamp: 1020,
  });
  assert.deepEqual(decodeKafkaRecordSet(withHeaders), [
    { offset: 0, timestampMs: 1010, value: 'with-headers' },
    { offset: 1, timestampMs: 1020, value: '' },
  ]);

  const logAppend = buildBatch({
    records: [recordEntry(0, 5, 'logged')],
    firstTimestamp: 1000,
    maxTimestamp: 9000,
    attributes: 0x08,
  });
  assert.deepEqual(decodeKafkaRecordSet(logAppend), [
    { offset: 0, timestampMs: 9000, value: 'logged' },
  ]);

  const control = buildBatch({
    records: [recordEntry(0, 5, 'marker')],
    attributes: 0x20,
  });
  assert.deepEqual(decodeKafkaRecordSet(control), []);
  assert.deepEqual(decodeKafkaRecordSet(Buffer.concat([control, logAppend])), [
    { offset: 0, timestampMs: 9000, value: 'logged' },
  ]);
});

test('record batches decode gzip and zstd payloads', () => {
  for (const codec of [1, 4] as const) {
    const batch = buildBatch({
      records: [
        recordEntry(0, 0, 'one'),
        recordEntry(1, 50, 'two'),
        recordEntry(2, 100, 'three'),
      ],
      codec,
      firstTimestamp: 2000,
      maxTimestamp: 2100,
    });
    assert.deepEqual(
      decodeKafkaRecordSet(batch).map((record) => [record.offset, record.timestampMs, record.value]),
      [
        [0, 2000, 'one'],
        [1, 2050, 'two'],
        [2, 2100, 'three'],
      ],
    );
  }
});

test('legacy compressed wrappers decode gzip and zstd inner message sets', () => {
  for (const codec of [1, 4] as const) {
    const inner = Buffer.concat([
      legacyEntry(Buffer.from('inner-a', 'utf8'), { magic: 0 }),
      legacyEntry(Buffer.from('inner-b', 'utf8'), { timestamp: 700 }),
    ]);
    const wrapper = legacyEntry(compressPayload(codec, inner), { codec, timestamp: 1500 });
    assert.deepEqual(decodeKafkaRecordSet(wrapper), [
      { offset: 0, timestampMs: 1500, value: 'inner-a' },
      { offset: 0, timestampMs: 700, value: 'inner-b' },
    ]);
  }
  const inner = encodeKafkaLegacyMessageSet([
    { offset: 0, timestampMs: 100, value: 'zero' },
    { offset: 1, timestampMs: 200, value: 'one' },
  ]);
  const wrapper = legacyEntry(gzipSync(inner), { codec: 1, timestamp: 900 });
  const wrapped = Buffer.from(wrapper);
  wrapped.writeBigInt64BE(10n, 0);
  assert.deepEqual(decodeKafkaRecordSet(wrapped), [
    { offset: 9, timestampMs: 100, value: 'zero' },
    { offset: 10, timestampMs: 200, value: 'one' },
  ]);
});

function wrapRecord(content: Buffer): Buffer {
  return Buffer.concat([varint(content.length), content]);
}

function legacyBody(parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const entry = Buffer.alloc(16 + body.length);
  entry.writeBigInt64BE(0n, 0);
  entry.writeInt32BE(4 + body.length, 8);
  entry.writeUInt32BE(crc32(body), 12);
  body.copy(entry, 16);
  return entry;
}

function int32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeInt32BE(value, 0);
  return out;
}

function timestamp64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigInt64BE(BigInt(value), 0);
  return out;
}

test('record set decoding rejects malformed payloads with Kafka error codes', () => {
  const validBatch = buildBatch({ records: [recordEntry(0, 0, 'x')] });
  const badBatchCrc = Buffer.from(validBatch);
  badBatchCrc[badBatchCrc.length - 1] = badBatchCrc[badBatchCrc.length - 1]! ^ 0xff;
  expectRecordError(() => decodeKafkaRecordSet(badBatchCrc), KAFKA_CORRUPT_MESSAGE);

  const badLength = Buffer.from(validBatch);
  badLength.writeInt32BE(10, 8);
  expectRecordError(() => decodeKafkaRecordSet(badLength), KAFKA_CORRUPT_MESSAGE);

  expectRecordError(() => decodeKafkaRecordSet(Buffer.alloc(16)), KAFKA_CORRUPT_MESSAGE);

  const oversized = Buffer.alloc(20);
  oversized.writeInt32BE(100, 8);
  oversized.writeInt8(2, 16);
  expectRecordError(() => decodeKafkaRecordSet(oversized), KAFKA_CORRUPT_MESSAGE);

  const badMagic = Buffer.alloc(17);
  badMagic.writeInt32BE(5, 8);
  badMagic.writeInt8(9, 16);
  expectRecordError(() => decodeKafkaRecordSet(badMagic), KAFKA_CORRUPT_MESSAGE);

  const shortBatch = Buffer.alloc(32);
  shortBatch.writeInt32BE(20, 8);
  shortBatch.writeInt8(2, 16);
  expectRecordError(() => decodeKafkaRecordSet(shortBatch), KAFKA_CORRUPT_MESSAGE);

  const negativeCount = buildBatch({ records: [recordEntry(0, 0, 'x')], recordCount: -1 });
  expectRecordError(() => decodeKafkaRecordSet(negativeCount), KAFKA_CORRUPT_MESSAGE);

  const badVarintBatch = buildBatch({
    records: [Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01])],
  });
  expectRecordError(() => decodeKafkaRecordSet(badVarintBatch), KAFKA_CORRUPT_MESSAGE);

  const negativeLengthBatch = buildBatch({ records: [varint(-1)] });
  expectRecordError(() => decodeKafkaRecordSet(negativeLengthBatch), KAFKA_CORRUPT_MESSAGE);

  const missingRecordBatch = buildBatch({
    records: [Buffer.concat([varint(5), Buffer.from([0])])],
  });
  expectRecordError(() => decodeKafkaRecordSet(missingRecordBatch), KAFKA_CORRUPT_MESSAGE);

  const negativeHeadersBatch = buildBatch({
    records: [
      wrapRecord(
        Buffer.concat([
          Buffer.from([0]),
          varlong(0),
          varint(0),
          varint(-1),
          varint(-1),
          varint(-1),
        ]),
      ),
    ],
  });
  expectRecordError(() => decodeKafkaRecordSet(negativeHeadersBatch), KAFKA_CORRUPT_MESSAGE);

  const hugeTimestampBatch = buildBatch({
    records: [
      wrapRecord(
        Buffer.concat([
          Buffer.from([0]),
          varlong(1n << 60n),
          varint(0),
          varint(-1),
          varint(-1),
          varint(0),
        ]),
      ),
    ],
  });
  expectRecordError(() => decodeKafkaRecordSet(hugeTimestampBatch), KAFKA_CORRUPT_MESSAGE);

  const tooLongVarlongBatch = buildBatch({
    records: [
      wrapRecord(
        Buffer.concat([Buffer.from([0]), Buffer.from(new Array<number>(10).fill(0x80)), Buffer.from([0x01])]),
      ),
    ],
  });
  expectRecordError(() => decodeKafkaRecordSet(tooLongVarlongBatch), KAFKA_CORRUPT_MESSAGE);

  const negativeBytesBatch = buildBatch({
    records: [
      wrapRecord(
        Buffer.concat([Buffer.from([0]), varlong(0), varint(0), varint(-2), varint(-1), varint(0)]),
      ),
    ],
  });
  expectRecordError(() => decodeKafkaRecordSet(negativeBytesBatch), KAFKA_CORRUPT_MESSAGE);

  const nullHeaderKeyBatch = buildBatch({
    records: [
      wrapRecord(
        Buffer.concat([
          Buffer.from([0]),
          varlong(0),
          varint(0),
          varint(-1),
          varintBytes(Buffer.from('v')),
          varint(1),
          varint(-1),
          varintBytes(Buffer.from('hv')),
        ]),
      ),
    ],
  });
  assert.deepEqual(decodeKafkaRecordSet(nullHeaderKeyBatch), [
    { offset: 0, timestampMs: 1000, value: 'v' },
  ]);
});

test('record set decoding rejects malformed legacy messages and unsupported codecs', () => {
  expectRecordError(
    () => decodeKafkaRecordSet(legacyEntry(Buffer.from('x'), { corruptCrc: true })),
    KAFKA_CORRUPT_MESSAGE,
  );
  const shortLegacy = Buffer.alloc(17);
  shortLegacy.writeInt32BE(4, 8);
  shortLegacy.writeInt8(1, 16);
  expectRecordError(() => decodeKafkaRecordSet(shortLegacy), KAFKA_CORRUPT_MESSAGE);

  const negativeKey = legacyBody([Buffer.from([1, 0]), timestamp64(1000), int32(-2)]);
  expectRecordError(() => decodeKafkaRecordSet(negativeKey), KAFKA_CORRUPT_MESSAGE);

  const oversizedKey = legacyBody([
    Buffer.from([1, 0]),
    timestamp64(1000),
    int32(64),
    Buffer.alloc(2),
  ]);
  expectRecordError(() => decodeKafkaRecordSet(oversizedKey), KAFKA_CORRUPT_MESSAGE);

  const negativeValue = legacyBody([
    Buffer.from([1, 0]),
    timestamp64(1000),
    int32(-1),
    int32(-2),
  ]);
  expectRecordError(() => decodeKafkaRecordSet(negativeValue), KAFKA_CORRUPT_MESSAGE);

  const oversizedValue = legacyBody([
    Buffer.from([1, 0]),
    timestamp64(1000),
    int32(-1),
    int32(64),
    Buffer.alloc(2),
  ]);
  expectRecordError(() => decodeKafkaRecordSet(oversizedValue), KAFKA_CORRUPT_MESSAGE);

  expectRecordError(
    () => decodeKafkaRecordSet(legacyEntry(null, { codec: 1 })),
    KAFKA_CORRUPT_MESSAGE,
  );

  for (const codec of [2, 3, 5]) {
    expectRecordError(
      () => decodeKafkaRecordSet(legacyEntry(Buffer.from('x'), { codec })),
      KAFKA_UNSUPPORTED_COMPRESSION_TYPE,
    );
    const batch = buildBatch({
      records: [recordEntry(0, 0, 'x')],
      codec: 0,
      attributes: codec,
    });
    expectRecordError(
      () => decodeKafkaRecordSet(batch),
      KAFKA_UNSUPPORTED_COMPRESSION_TYPE,
    );
  }

  const badGzip = buildBatch({ records: [recordEntry(0, 0, 'x')], codec: 1, attributes: 1 });
  const corruptGzip = Buffer.from(badGzip);
  corruptGzip[61] = 0xff;
  corruptGzip.writeUInt32BE(crc32c(corruptGzip.subarray(21)), 17);
  expectRecordError(() => decodeKafkaRecordSet(corruptGzip), KAFKA_CORRUPT_MESSAGE);

  const badZstd = buildBatch({ records: [recordEntry(0, 0, 'x')], codec: 4, attributes: 4 });
  const corruptZstd = Buffer.from(badZstd);
  corruptZstd[61] = 0xff;
  corruptZstd.writeUInt32BE(crc32c(corruptZstd.subarray(21)), 17);
  expectRecordError(() => decodeKafkaRecordSet(corruptZstd), KAFKA_CORRUPT_MESSAGE);
});
