import type { PromqlLabels, PromqlSample, PromqlSeries } from './promql-eval.ts';

/** Width of one time block in a columnar metric segment (one hour). */
export const METRIC_SEGMENT_DURATION_MS = 60 * 60 * 1000;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });
const FLOAT_BUFFER = new DataView(new ArrayBuffer(8));

/** A time block of one series with parallel timestamp and value columns. */
export interface MetricSegment {
  readonly startMs: number;
  readonly timestamps: Float64Array;
  readonly values: Float64Array;
}

/** Block number containing `timestampMs` (floor division, safe for negative times). */
export function metricSegmentBlock(timestampMs: number): number {
  return Math.floor(timestampMs / METRIC_SEGMENT_DURATION_MS);
}

function floatToBits(value: number): bigint {
  FLOAT_BUFFER.setFloat64(0, value, true);
  return FLOAT_BUFFER.getBigUint64(0, true);
}

function bitsToFloat(bits: bigint): number {
  FLOAT_BUFFER.setBigUint64(0, bits, true);
  return FLOAT_BUFFER.getFloat64(0, true);
}

function leadingZeroBits(value: bigint): number {
  return 64 - value.toString(2).length;
}

function trailingZeroBits(value: bigint): number {
  let count = 0;
  let current = value;
  while ((current & 1n) === 0n) {
    current >>= 1n;
    count += 1;
  }
  return count;
}

class ByteWriter {
  #buffer = new Uint8Array(64);
  #length = 0;

  #reserve(extra: number): void {
    const needed = this.#length + extra;
    if (needed <= this.#buffer.length) return;
    let capacity = this.#buffer.length;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.#buffer.subarray(0, this.#length));
    this.#buffer = next;
  }

  push(byte: number): void {
    this.#reserve(1);
    this.#buffer[this.#length] = byte;
    this.#length += 1;
  }

  varint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('varint value must be a non-negative safe integer');
    }
    let remaining = value;
    while (remaining >= 0x80) {
      this.push((remaining % 0x80) | 0x80);
      remaining = Math.floor(remaining / 0x80);
    }
    this.push(remaining);
  }

  zigzag(value: number): void {
    this.varint(zigzagValue(value));
  }

  bytes(data: Uint8Array): void {
    this.#reserve(data.length);
    this.#buffer.set(data, this.#length);
    this.#length += data.length;
  }

  reset(): void {
    this.#length = 0;
  }

  view(): Uint8Array {
    return this.#buffer.subarray(0, this.#length);
  }

  finish(): Uint8Array {
    return this.#buffer.slice(0, this.#length);
  }
}

function zigzagValue(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError('zigzag value must be a safe integer');
  }
  return value >= 0 ? value * 2 : -value * 2 - 1;
}

function varintLength(value: number): number {
  let remaining = value;
  let length = 1;
  while (remaining >= 0x80) {
    remaining = Math.floor(remaining / 0x80);
    length += 1;
  }
  return length;
}

class ByteReader {
  readonly #bytes: Uint8Array;
  #offset = 0;

  constructor(bytes: Uint8Array, offset = 0) {
    this.#bytes = bytes;
    this.#offset = offset;
  }

  get offset(): number {
    return this.#offset;
  }

  readByte(): number | null {
    if (this.#offset >= this.#bytes.length) return null;
    const byte = this.#bytes[this.#offset]!;
    this.#offset += 1;
    return byte;
  }

  readVarint(): number | null {
    let result = 0;
    let factor = 1;
    for (let index = 0; index < 9; index += 1) {
      const byte = this.readByte();
      if (byte === null) return null;
      result += (byte & 0x7f) * factor;
      if (!Number.isSafeInteger(result)) return null;
      if ((byte & 0x80) === 0) return result;
      factor *= 0x80;
    }
    return null;
  }

  readZigzag(): number | null {
    const encoded = this.readVarint();
    if (encoded === null) return null;
    const magnitude = Math.floor(encoded / 2);
    return encoded % 2 === 1 ? -(magnitude + 1) : magnitude;
  }

  readBytes(length: number): Uint8Array | null {
    if (length > this.#bytes.length - this.#offset) return null;
    const slice = this.#bytes.subarray(this.#offset, this.#offset + length);
    this.#offset += length;
    return slice;
  }
}

class BitWriter {
  readonly #bytes: number[] = [];
  #current = 0;
  #bits = 0;

  writeBit(bit: number): void {
    this.#current = (this.#current << 1) | (bit & 1);
    this.#bits += 1;
    if (this.#bits === 8) {
      this.#bytes.push(this.#current);
      this.#current = 0;
      this.#bits = 0;
    }
  }

  writeBits(value: bigint, count: number): void {
    for (let index = count - 1; index >= 0; index -= 1) {
      this.writeBit(Number((value >> BigInt(index)) & 1n));
    }
  }

  finish(): Uint8Array {
    if (this.#bits > 0) {
      this.#bytes.push((this.#current << (8 - this.#bits)) & 0xff);
      this.#current = 0;
      this.#bits = 0;
    }
    return Uint8Array.from(this.#bytes);
  }
}

class BitReader {
  readonly #bytes: Uint8Array;
  readonly #view: DataView;
  #position = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  readBit(): number | null {
    if (this.#position >= this.#bytes.length * 8) return null;
    const byte = this.#bytes[this.#position >> 3]!;
    const bit = (byte >> (7 - (this.#position & 7))) & 1;
    this.#position += 1;
    return bit;
  }

  readBits(count: number): bigint | null {
    if (this.#position + count > this.#bytes.length * 8) return null;
    if (count === 64 && (this.#position & 7) === 0) {
      const value = this.#view.getBigUint64(this.#position >> 3, false);
      this.#position += 64;
      return value;
    }
    let value = 0n;
    let remaining = count;
    while (remaining > 0) {
      const byteIndex = this.#position >> 3;
      const bitOffset = this.#position & 7;
      const available = 8 - bitOffset;
      const take = Math.min(remaining, available);
      const shift = available - take;
      const mask = (1 << take) - 1;
      const bits = (this.#bytes[byteIndex]! >> shift) & mask;
      value = (value << BigInt(take)) | BigInt(bits);
      this.#position += take;
      remaining -= take;
    }
    return value;
  }

  /** True when only zero padding bits remain in the final byte. */
  finishPadded(): boolean {
    const remaining = this.#bytes.length * 8 - this.#position;
    if (remaining >= 8) return false;
    for (let index = 0; index < remaining; index += 1) {
      if (this.readBit() !== 0) return false;
    }
    return true;
  }
}

function encodeValues(count: number, valueAt: (index: number) => number): Uint8Array {
  if (count === 1) {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, valueAt(0), false);
    return bytes;
  }
  const writer = new BitWriter();
  let previous = floatToBits(valueAt(0));
  writer.writeBits(previous, 64);
  let previousLeading = 0;
  let previousTrailing = 0;
  let haveWindow = false;
  for (let index = 1; index < count; index += 1) {
    const current = floatToBits(valueAt(index));
    const xor = previous ^ current;
    if (xor === 0n) {
      writer.writeBit(0);
    } else {
      writer.writeBit(1);
      const leading = Math.min(leadingZeroBits(xor), 31);
      const trailing = trailingZeroBits(xor);
      if (
        haveWindow &&
        leading >= previousLeading &&
        trailing >= previousTrailing
      ) {
        writer.writeBit(0);
        writer.writeBits(
          xor >> BigInt(previousTrailing),
          64 - previousLeading - previousTrailing,
        );
      } else {
        writer.writeBit(1);
        const meaningful = 64 - leading - trailing;
        writer.writeBits(BigInt(leading), 5);
        writer.writeBits(BigInt(meaningful - 1), 6);
        writer.writeBits(xor >> BigInt(trailing), meaningful);
        previousLeading = leading;
        previousTrailing = trailing;
        haveWindow = true;
      }
    }
    previous = current;
  }
  return writer.finish();
}

function decodeValues(bytes: Uint8Array, count: number): Float64Array | null {
  if (count === 1) {
    if (bytes.length !== 8) return null;
    const out = new Float64Array(1);
    out[0] = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, false);
    return out;
  }
  const reader = new BitReader(bytes);
  const out = new Float64Array(count);
  const first = reader.readBits(64);
  if (first === null) return null;
  out[0] = bitsToFloat(first);
  let previous = first;
  let previousLeading = 0;
  let previousTrailing = 0;
  let haveWindow = false;
  for (let index = 1; index < count; index += 1) {
    const control = reader.readBit();
    if (control === null) return null;
    if (control === 0) {
      out[index] = bitsToFloat(previous);
      continue;
    }
    const mode = reader.readBit();
    if (mode === null) return null;
    let leading: number;
    let trailing: number;
    let meaningful: number;
    if (mode === 0) {
      if (!haveWindow) return null;
      leading = previousLeading;
      trailing = previousTrailing;
      meaningful = 64 - leading - trailing;
    } else {
      const window = reader.readBits(11);
      if (window === null) return null;
      leading = Number(window >> 6n);
      meaningful = Number(window & 63n) + 1;
      if (leading + meaningful > 64) return null;
      trailing = 64 - leading - meaningful;
      previousLeading = leading;
      previousTrailing = trailing;
      haveWindow = true;
    }
    const bits = reader.readBits(meaningful);
    if (bits === null) return null;
    previous ^= bits << BigInt(trailing);
    out[index] = bitsToFloat(previous);
  }
  if (!reader.finishPadded()) return null;
  return out;
}

/** Split sorted or unsorted samples into hourly parallel-column segments. */
export function splitMetricSegments(samples: readonly PromqlSample[]): readonly MetricSegment[] {
  if (samples.length === 0) return [];
  const sorted = [...samples].sort((left, right) => left.timestampMs - right.timestampMs);
  const out: MetricSegment[] = [];
  let currentBlock = metricSegmentBlock(sorted[0]!.timestampMs);
  let timestamps: number[] = [];
  let values: number[] = [];
  const flush = (): void => {
    out.push({
      startMs: currentBlock * METRIC_SEGMENT_DURATION_MS,
      timestamps: Float64Array.from(timestamps),
      values: Float64Array.from(values),
    });
    timestamps = [];
    values = [];
  };
  for (const sample of sorted) {
    const block = metricSegmentBlock(sample.timestampMs);
    if (block !== currentBlock) {
      flush();
      currentBlock = block;
    }
    timestamps.push(sample.timestampMs);
    values.push(sample.value);
  }
  flush();
  return out;
}

/** Encode one columnar segment: delta-of-delta timestamps and Gorilla values. */
export function encodeMetricSegment(segment: MetricSegment): Uint8Array {
  const { timestamps, values } = segment;
  if (timestamps.length === 0 || timestamps.length !== values.length) {
    throw new RangeError('metric segment requires equal non-empty columns');
  }
  const writer = new ByteWriter();
  writer.varint(timestamps.length);
  writer.zigzag(timestamps[0]!);
  if (timestamps.length > 1) {
    let previousDelta = timestamps[1]! - timestamps[0]!;
    writer.varint(previousDelta);
    for (let index = 2; index < timestamps.length; index += 1) {
      const delta = timestamps[index]! - timestamps[index - 1]!;
      writer.zigzag(delta - previousDelta);
      previousDelta = delta;
    }
  }
  const valueBytes = encodeValues(timestamps.length, (index) => values[index]!);
  writer.varint(valueBytes.length);
  writer.bytes(valueBytes);
  return writer.finish();
}

/** Decode one columnar segment, returning null for any malformed column. */
export function decodeMetricSegment(bytes: Uint8Array): MetricSegment | null {
  const reader = new ByteReader(bytes);
  const count = reader.readVarint();
  if (count === null || count === 0) return null;
  const first = reader.readZigzag();
  if (first === null) return null;
  const timestamps = new Float64Array(count);
  timestamps[0] = first;
  if (count > 1) {
    const secondDelta = reader.readVarint();
    if (secondDelta === null) return null;
    timestamps[1] = first + secondDelta;
    let previousDelta = secondDelta;
    for (let index = 2; index < count; index += 1) {
      const deltaDelta = reader.readZigzag();
      if (deltaDelta === null) return null;
      const delta = previousDelta + deltaDelta;
      if (delta < 0) return null;
      timestamps[index] = timestamps[index - 1]! + delta;
      previousDelta = delta;
    }
  }
  const block = metricSegmentBlock(first);
  for (let index = 0; index < count; index += 1) {
    const timestamp = timestamps[index]!;
    if (!Number.isSafeInteger(timestamp)) return null;
    if (metricSegmentBlock(timestamp) !== block) return null;
  }
  const valueLength = reader.readVarint();
  if (valueLength === null) return null;
  const valueBytes = reader.readBytes(valueLength);
  if (valueBytes === null || reader.offset !== bytes.length) return null;
  const values = decodeValues(valueBytes, count);
  if (values === null) return null;
  return { startMs: block * METRIC_SEGMENT_DURATION_MS, timestamps, values };
}

function writeString(
  writer: ByteWriter,
  text: string,
  cache: Map<string, Uint8Array>,
): void {
  let encoded = cache.get(text);
  if (encoded === undefined) {
    encoded = TEXT_ENCODER.encode(text);
    cache.set(text, encoded);
  }
  writer.varint(encoded.length);
  writer.bytes(encoded);
}

function readString(reader: ByteReader): string | null {
  const length = reader.readVarint();
  if (length === null) return null;
  const bytes = reader.readBytes(length);
  if (bytes === null) return null;
  try {
    return TEXT_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function writeSegmentSamples(
  writer: ByteWriter,
  samples: readonly PromqlSample[],
  start: number,
  end: number,
): void {
  const count = end - start;
  writer.varint(count);
  writer.zigzag(samples[start]!.timestampMs);
  if (count > 1) {
    let previousDelta = samples[start + 1]!.timestampMs - samples[start]!.timestampMs;
    writer.varint(previousDelta);
    for (let index = start + 2; index < end; index += 1) {
      const delta = samples[index]!.timestampMs - samples[index - 1]!.timestampMs;
      writer.zigzag(delta - previousDelta);
      previousDelta = delta;
    }
  }
  const valueBytes = encodeValues(count, (index) => samples[start + index]!.value);
  writer.varint(valueBytes.length);
  writer.bytes(valueBytes);
}

function orderedSamples(samples: readonly PromqlSample[]): readonly PromqlSample[] {
  for (let index = 1; index < samples.length; index += 1) {
    if (samples[index]!.timestampMs < samples[index - 1]!.timestampMs) {
      return [...samples].sort((left, right) => left.timestampMs - right.timestampMs);
    }
  }
  return samples;
}

/** Stable binary payload of one columnar series chunk before compression. */
export function encodeMetricSeriesChunk(series: readonly PromqlSeries[]): Uint8Array {
  const writer = new ByteWriter();
  const segmentWriter = new ByteWriter();
  const stringCache = new Map<string, Uint8Array>();
  writer.varint(series.length);
  for (const entry of series) {
    const keys = Object.keys(entry.labels).sort();
    if (keys.length === 0) throw new RangeError('metric series requires at least one label');
    writer.varint(keys.length);
    for (const key of keys) {
      writeString(writer, key, stringCache);
      writeString(writer, entry.labels[key]!, stringCache);
    }
    const samples = orderedSamples(entry.samples);
    if (samples.length === 0) throw new RangeError('metric series requires at least one sample');
    let segments = 1;
    for (let index = 1; index < samples.length; index += 1) {
      if (
        metricSegmentBlock(samples[index]!.timestampMs) !==
        metricSegmentBlock(samples[index - 1]!.timestampMs)
      ) {
        segments += 1;
      }
    }
    writer.varint(segments);
    let start = 0;
    while (start < samples.length) {
      const block = metricSegmentBlock(samples[start]!.timestampMs);
      let end = start + 1;
      while (
        end < samples.length &&
        metricSegmentBlock(samples[end]!.timestampMs) === block
      ) {
        end += 1;
      }
      if (end - start === 1) {
        const sample = samples[start]!;
        const timestamp = zigzagValue(sample.timestampMs);
        writer.varint(10 + varintLength(timestamp));
        writer.varint(1);
        writer.varint(timestamp);
        writer.varint(8);
        FLOAT_BUFFER.setFloat64(0, sample.value, false);
        writer.bytes(new Uint8Array(FLOAT_BUFFER.buffer, 0, 8));
      } else {
        segmentWriter.reset();
        writeSegmentSamples(segmentWriter, samples, start, end);
        writer.varint(segmentWriter.view().length);
        writer.bytes(segmentWriter.view());
      }
      start = end;
    }
  }
  return writer.finish();
}

function decodeSingleSampleSegment(
  bytes: Uint8Array,
  view: DataView,
  baseOffset: number,
): PromqlSample | null {
  const reader = new ByteReader(bytes, 1);
  const timestampMs = reader.readZigzag();
  if (timestampMs === null) return null;
  const valueLength = reader.readVarint();
  if (valueLength === null || valueLength !== 8) return null;
  if (reader.offset + 8 !== bytes.length) return null;
  return { timestampMs, value: view.getFloat64(baseOffset + reader.offset, false) };
}

export interface DecodedMetricChunk {
  readonly series: PromqlSeries[];
  readonly segments: number;
}

/** Decode a columnar series chunk, rejecting malformed labels, blocks or order. */
export function decodeMetricSeriesChunk(bytes: Uint8Array): DecodedMetricChunk | null {
  const reader = new ByteReader(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seriesCount = reader.readVarint();
  if (seriesCount === null || seriesCount === 0) return null;
  const series: PromqlSeries[] = [];
  let segmentTotal = 0;
  for (let seriesIndex = 0; seriesIndex < seriesCount; seriesIndex += 1) {
    const labelCount = reader.readVarint();
    if (labelCount === null || labelCount === 0) return null;
    const labels: Record<string, string> = {};
    for (let labelIndex = 0; labelIndex < labelCount; labelIndex += 1) {
      const key = readString(reader);
      const value = readString(reader);
      if (key === null || value === null || key.length === 0) return null;
      if (Object.hasOwn(labels, key)) return null;
      labels[key] = value;
    }
    const segmentCount = reader.readVarint();
    if (segmentCount === null || segmentCount === 0) return null;
    const samples: PromqlSample[] = [];
    let previousTimestamp = Number.NEGATIVE_INFINITY;
    for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex += 1) {
      const length = reader.readVarint();
      if (length === null) return null;
      const segmentBytes = reader.readBytes(length);
      if (segmentBytes === null) return null;
      if (segmentBytes[0] === 1) {
        const sample = decodeSingleSampleSegment(
          segmentBytes,
          view,
          segmentBytes.byteOffset - bytes.byteOffset,
        );
        if (sample === null) return null;
        if (sample.timestampMs < previousTimestamp) return null;
        samples.push(sample);
        previousTimestamp = sample.timestampMs;
      } else {
        const segment = decodeMetricSegment(segmentBytes);
        if (segment === null) return null;
        if (segment.timestamps[0]! < previousTimestamp) return null;
        for (let sampleIndex = 0; sampleIndex < segment.timestamps.length; sampleIndex += 1) {
          samples.push({
            timestampMs: segment.timestamps[sampleIndex]!,
            value: segment.values[sampleIndex]!,
          });
        }
        previousTimestamp = segment.timestamps[segment.timestamps.length - 1]!;
      }
      segmentTotal += 1;
    }
    const labelsOut: PromqlLabels = labels;
    series.push({ labels: labelsOut, samples });
  }
  if (reader.offset !== bytes.length) return null;
  return { series, segments: segmentTotal };
}
