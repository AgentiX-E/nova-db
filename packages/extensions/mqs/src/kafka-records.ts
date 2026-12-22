/**
 * Kafka record-set codec for the MQS extension.
 *
 * Decodes both the legacy message set (magic 0 and 1, including compressed
 * wrapper messages) and the record batch format (magic 2, CRC32C, zigzag
 * varints, headers), and encodes either representation for Fetch responses.
 * Gzip and zstd payloads are decompressed through node:zlib with a bounded
 * output size; snappy and lz4 are rejected with Kafka's
 * UNSUPPORTED_COMPRESSION_TYPE so a client never receives silently corrupted
 * records.
 */

import { gunzipSync, zstdDecompressSync } from 'node:zlib';

export interface KafkaLogRecord {
  readonly offset: number;
  readonly timestampMs: number;
  readonly value: string;
}

export const KAFKA_CORRUPT_MESSAGE = 2;
export const KAFKA_UNSUPPORTED_COMPRESSION_TYPE = 76;

const RECORD_BATCH_MAGIC = 2;
const RECORD_BATCH_MIN_LENGTH = 49;
const LEGACY_MIN_LENGTH = 14;
const MAGIC_OFFSET = 16;
const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
const ATTR_COMPRESSION_MASK = 0x07;
const ATTR_CONTROL_FLAG = 0x20;
const ATTR_LOG_APPEND_TIME = 0x08;
const CODEC_NONE = 0;
const CODEC_GZIP = 1;
const CODEC_ZSTD = 4;
const MAX_VARINT_BYTES = 5;
const MAX_VARLONG_BYTES = 10;

export class KafkaRecordSetError extends Error {
  readonly errorCode: number;

  constructor(errorCode: number, message: string) {
    super(message);
    this.name = 'KafkaRecordSetError';
    this.errorCode = errorCode;
  }
}

function corrupt(message: string): KafkaRecordSetError {
  return new KafkaRecordSetError(KAFKA_CORRUPT_MESSAGE, message);
}

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0x82f63b78 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32c(buffer: Buffer): number {
  let checksum = 0xffffffff;
  for (const byte of buffer) {
    checksum = CRC32C_TABLE[(checksum ^ byte) & 0xff]! ^ (checksum >>> 8);
  }
  return (checksum ^ 0xffffffff) >>> 0;
}

export function crc32(buffer: Buffer): number {
  let checksum = 0xffffffff;
  for (const byte of buffer) {
    checksum = CRC32_TABLE[(checksum ^ byte) & 0xff]! ^ (checksum >>> 8);
  }
  return (checksum ^ 0xffffffff) >>> 0;
}

class Cursor {
  readonly #buffer: Buffer;
  #offset: number;
  readonly #end: number;

  constructor(buffer: Buffer, start = 0, end = buffer.length) {
    this.#buffer = buffer;
    this.#offset = start;
    this.#end = end;
  }

  int8(): number {
    return this.#read(1).readInt8(0);
  }

  take(length: number): Cursor {
    const start = this.#offset;
    this.#read(length);
    return new Cursor(this.#buffer, start, start + length);
  }

  varlong(): number {
    let result = 0n;
    let shift = 0n;
    for (let index = 0; index < MAX_VARLONG_BYTES; index += 1) {
      const byte = this.int8() & 0xff;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        const zigzag = (result >> 1n) ^ -(result & 1n);
        const value = Number(zigzag);
        if (!Number.isSafeInteger(value)) throw corrupt('varlong out of range');
        return value;
      }
      shift += 7n;
    }
    throw corrupt('varlong too long');
  }

  varint(): number {
    let result = 0;
    let shift = 0;
    for (let index = 0; index < MAX_VARINT_BYTES; index += 1) {
      const byte = this.int8() & 0xff;
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return (result >>> 1) ^ -(result & 1);
      }
      shift += 7;
    }
    throw corrupt('varint too long');
  }

  varintBytes(): Buffer | null {
    const length = this.varint();
    if (length === -1) return null;
    if (length < 0) throw corrupt('negative varint length');
    return this.#read(length);
  }

  varintString(): string {
    const bytes = this.varintBytes();
    return bytes === null ? '' : bytes.toString('utf8');
  }

  #read(length: number): Buffer {
    if (length < 0 || this.#offset + length > this.#end) throw corrupt('record truncated');
    const slice = this.#buffer.subarray(this.#offset, this.#offset + length);
    this.#offset += length;
    return slice;
  }
}

function decompress(codec: number, payload: Buffer): Buffer {
  if (codec === CODEC_GZIP) {
    try {
      return gunzipSync(payload, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    } catch {
      throw corrupt('invalid gzip payload');
    }
  }
  if (codec === CODEC_ZSTD) {
    try {
      return zstdDecompressSync(payload, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    } catch {
      throw corrupt('invalid zstd payload');
    }
  }
  if (codec === CODEC_NONE) return payload;
  throw new KafkaRecordSetError(
    KAFKA_UNSUPPORTED_COMPRESSION_TYPE,
    `unsupported compression codec ${codec}`,
  );
}

function decodeRecordBatch(slice: Buffer, out: KafkaLogRecord[]): void {
  const expectedCrc = slice.readUInt32BE(17);
  if (crc32c(slice.subarray(21)) !== expectedCrc) {
    throw corrupt('record batch CRC mismatch');
  }
  const attributes = slice.readInt16BE(21);
  if ((attributes & ATTR_CONTROL_FLAG) !== 0) return;
  const baseOffset = slice.readBigInt64BE(0);
  const firstTimestamp = Number(slice.readBigInt64BE(27));
  const maxTimestamp = Number(slice.readBigInt64BE(35));
  const recordCount = slice.readInt32BE(57);
  if (recordCount < 0) throw corrupt('negative record count');
  const codec = attributes & ATTR_COMPRESSION_MASK;
  const logAppendTime = (attributes & ATTR_LOG_APPEND_TIME) !== 0;
  const payload = decompress(codec, slice.subarray(61));
  const cursor = new Cursor(payload);
  for (let index = 0; index < recordCount; index += 1) {
    const length = cursor.varint();
    if (length < 0) throw corrupt('negative record length');
    const body = cursor.take(length);
    body.int8();
    const timestampDelta = body.varlong();
    const offsetDelta = body.varint();
    body.varintBytes();
    const value = body.varintBytes();
    const headerCount = body.varint();
    if (headerCount < 0) throw corrupt('negative header count');
    for (let header = 0; header < headerCount; header += 1) {
      body.varintString();
      body.varintBytes();
    }
    const timestampMs = logAppendTime ? maxTimestamp : firstTimestamp + timestampDelta;
    out.push({
      offset: Number(baseOffset) + offsetDelta,
      timestampMs,
      value: value === null ? '' : value.toString('utf8'),
    });
  }
}

function decodeLegacyEntry(buffer: Buffer, position: number, size: number, out: KafkaLogRecord[]): void {
  if (size < LEGACY_MIN_LENGTH) throw corrupt('legacy message too short');
  const bodyStart = position + 12;
  const body = buffer.subarray(bodyStart + 4, bodyStart + size);
  const expectedCrc = buffer.readUInt32BE(bodyStart);
  if (crc32(body) !== expectedCrc) throw corrupt('legacy message CRC mismatch');
  const magic = buffer.readInt8(position + MAGIC_OFFSET);
  const attributes = body.readInt8(1);
  let cursor = 2;
  let timestampMs = 0;
  if (magic === 1) {
    timestampMs = Number(body.readBigInt64BE(2));
    cursor = 10;
  }
  const keyLength = body.readInt32BE(cursor);
  cursor += 4;
  if (keyLength < -1 || cursor + keyLength > body.length) throw corrupt('legacy key length invalid');
  if (keyLength > 0) cursor += keyLength;
  const valueLength = body.readInt32BE(cursor);
  cursor += 4;
  if (valueLength < -1 || cursor + valueLength > body.length) throw corrupt('legacy value length invalid');
  const value = valueLength < 0 ? null : body.subarray(cursor, cursor + valueLength);
  const codec = attributes & ATTR_COMPRESSION_MASK;
  const wrapperOffset = Number(buffer.readBigInt64BE(position));
  if (codec === CODEC_NONE) {
    out.push({
      offset: wrapperOffset,
      timestampMs,
      value: value === null ? '' : value.toString('utf8'),
    });
    return;
  }
  if (value === null) throw corrupt('compressed legacy message without value');
  const inner = decodeKafkaRecordSet(decompress(codec, value));
  let lastInnerOffset = 0;
  for (const record of inner) {
    if (record.offset > lastInnerOffset) lastInnerOffset = record.offset;
  }
  const baseOffset = wrapperOffset - lastInnerOffset;
  for (const record of inner) {
    out.push({
      offset: baseOffset + record.offset,
      timestampMs: record.timestampMs > 0 ? record.timestampMs : timestampMs,
      value: record.value,
    });
  }
}

export function decodeKafkaRecordSet(buffer: Buffer | null): readonly KafkaLogRecord[] {
  if (buffer === null || buffer.length === 0) return [];
  const records: KafkaLogRecord[] = [];
  let position = 0;
  while (position < buffer.length) {
    const remaining = buffer.length - position;
    if (remaining < 17) throw corrupt('truncated record set');
    const size = buffer.readInt32BE(position + 8);
    if (size < 0 || size > remaining - 12) throw corrupt('record entry size out of bounds');
    const magic = buffer.readInt8(position + MAGIC_OFFSET);
    if (magic === RECORD_BATCH_MAGIC) {
      if (size < RECORD_BATCH_MIN_LENGTH) throw corrupt('record batch too short');
      decodeRecordBatch(buffer.subarray(position, position + 12 + size), records);
    } else if (magic === 0 || magic === 1) {
      decodeLegacyEntry(buffer, position, size, records);
    } else {
      throw corrupt('unsupported record magic');
    }
    position += 12 + size;
  }
  return records;
}

function writeVarInt(value: number, parts: Buffer[]): void {
  let encoded = ((value << 1) ^ (value >> 31)) >>> 0;
  const out: number[] = [];
  while ((encoded & ~0x7f) !== 0) {
    out.push((encoded & 0x7f) | 0x80);
    encoded >>>= 7;
  }
  out.push(encoded);
  parts.push(Buffer.from(out));
}

function writeVarLong(value: number, parts: Buffer[]): void {
  let encoded = BigInt.asUintN(64, (BigInt(value) << 1n) ^ (BigInt(value) >> 63n));
  const out: number[] = [];
  while ((encoded & 0x7fn) !== encoded) {
    out.push(Number((encoded & 0x7fn) | 0x80n));
    encoded >>= 7n;
  }
  out.push(Number(encoded));
  parts.push(Buffer.from(out));
}

function writeVarIntBytes(value: Buffer | null, parts: Buffer[]): void {
  if (value === null) {
    writeVarInt(-1, parts);
    return;
  }
  writeVarInt(value.length, parts);
  parts.push(value);
}

function encodeRecord(offsetDelta: number, timestampDelta: number, value: string): Buffer {
  const body: Buffer[] = [];
  body.push(Buffer.from([0]));
  writeVarLong(timestampDelta, body);
  writeVarInt(offsetDelta, body);
  writeVarIntBytes(null, body);
  writeVarIntBytes(Buffer.from(value, 'utf8'), body);
  writeVarInt(0, body);
  const content = Buffer.concat(body);
  const parts: Buffer[] = [];
  writeVarInt(content.length, parts);
  parts.push(content);
  return Buffer.concat(parts);
}

export function encodeKafkaRecordBatch(records: readonly KafkaLogRecord[]): Buffer {
  if (records.length === 0) return Buffer.alloc(0);
  const firstOffset = records[0]!.offset;
  const firstTimestamp = records[0]!.timestampMs;
  let maxTimestamp = firstTimestamp;
  for (const record of records) {
    if (record.timestampMs > maxTimestamp) maxTimestamp = record.timestampMs;
  }
  const recordParts = records.map((record, index) =>
    encodeRecord(index, record.timestampMs - firstTimestamp, record.value),
  );
  const header = Buffer.alloc(61);
  header.writeBigInt64BE(BigInt(firstOffset), 0);
  header.writeInt32BE(0, 8);
  header.writeInt32BE(0, 12);
  header.writeInt8(RECORD_BATCH_MAGIC, 16);
  header.writeUInt32BE(0, 17);
  header.writeInt16BE(0, 21);
  header.writeInt32BE(records.length - 1, 23);
  header.writeBigInt64BE(BigInt(firstTimestamp), 27);
  header.writeBigInt64BE(BigInt(maxTimestamp), 35);
  header.writeBigInt64BE(-1n, 43);
  header.writeInt16BE(-1, 51);
  header.writeInt32BE(-1, 53);
  header.writeInt32BE(records.length, 57);
  const body = Buffer.concat([header.subarray(21), ...recordParts]);
  const batch = Buffer.concat([header.subarray(0, 21), body]);
  batch.writeInt32BE(9 + body.length, 8);
  batch.writeUInt32BE(crc32c(body), 17);
  return batch;
}

export function encodeKafkaLegacyMessageSet(records: readonly KafkaLogRecord[]): Buffer {
  const parts: Buffer[] = [];
  for (const record of records) {
    const value = Buffer.from(record.value, 'utf8');
    const body = Buffer.alloc(18 + value.length);
    body.writeInt8(1, 0);
    body.writeInt8(0, 1);
    body.writeBigInt64BE(BigInt(record.timestampMs), 2);
    body.writeInt32BE(-1, 10);
    body.writeInt32BE(value.length, 14);
    value.copy(body, 18);
    const entry = Buffer.alloc(16 + body.length);
    entry.writeBigInt64BE(BigInt(record.offset), 0);
    entry.writeInt32BE(4 + body.length, 8);
    entry.writeUInt32BE(crc32(body), 12);
    body.copy(entry, 16);
    parts.push(entry);
  }
  return Buffer.concat(parts);
}
