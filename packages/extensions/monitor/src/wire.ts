import { NovaError } from './errors.ts';

/** Header map accepted by the Prometheus adapters (Node request headers fit as-is). */
export type PrometheusHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

export const PROMETHEUS_PROTOBUF_TYPE = 'application/x-protobuf';
export const PROMETHEUS_TEXT_TYPE = 'text/plain';
export const PROMETHEUS_OPENMETRICS_TYPE = 'application/openmetrics-text';
export const PROMETHEUS_PROTO_V1 = 'prometheus.WriteRequest';
export const PROMETHEUS_PROTO_V2 = 'io.prometheus.write.v2.Request';
export const PROMETHEUS_REMOTE_WRITE_V1_VERSION = '0.1.0';
export const PROMETHEUS_SNAPPY = 'snappy';

/** Snappy block preamble cap that keeps a hostile payload from allocating unbounded memory. */
const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;

/** Raw (block) Snappy magic bytes; framed streams carry this preamble instead of a block length. */
const SNAPPY_FRAMED_MAGIC = Buffer.from([0xff, 0x06, 0x00, 0x00, 0x73, 0x4e, 0x61, 0x50, 0x70, 0x59]);

export const INT64_LIMIT = 1n << 63n;

export function badPayload(detail: string): NovaError {
  return new NovaError('E_MONITOR_BAD_PROMETHEUS', detail);
}

const UNSUPPORTED_MEDIA_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  accept: 'application/x-protobuf;proto=io.prometheus.write.v2.Request',
  'accept-encoding': 'snappy',
});

export function unsupportedMedia(detail: string): NovaError {
  return new NovaError('E_MONITOR_UNSUPPORTED_MEDIA', detail, undefined, UNSUPPORTED_MEDIA_HEADERS);
}

export function headerValue(headers: PrometheusHeaders, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    return typeof value === 'string' ? value : value?.[0];
  }
  return undefined;
}

export interface PrometheusContentTypeParameter {
  readonly name: string;
  readonly value: string;
}

export interface PrometheusContentType {
  readonly mediaType: string;
  /** Fully qualified protobuf message name from the `;proto=` parameter, if present. */
  readonly proto: string | null;
  /** Lower-cased write mode from the `;mode=` parameter, if present. */
  readonly mode: string | null;
  /** Parsed parameter list in wire order (names are lower-cased). */
  readonly parameters: readonly PrometheusContentTypeParameter[];
  /** True when a parameter is flag-shaped, duplicated, or has an unterminated quoted value. */
  readonly malformed: boolean;
}

/**
 * Parse a Content-Type header including its RFC 9110 parameters. Parameter names
 * are case-insensitive, values may be quoted with backslash escapes, and the
 * order of parameters is irrelevant. A flag-shaped parameter (`;flag`), duplicate
 * parameter name, or unterminated quote marks the header malformed instead of
 * being silently discarded.
 */
export function parsePrometheusContentType(headers: PrometheusHeaders): PrometheusContentType {
  const raw = headerValue(headers, 'content-type') ?? '';
  const separator = raw.indexOf(';');
  const mediaType = (separator < 0 ? raw : raw.slice(0, separator)).trim().toLowerCase();
  const parameters: PrometheusContentTypeParameter[] = [];
  const seen = new Set<string>();
  let malformed = false;
  let cursor = separator < 0 ? raw.length : separator + 1;
  let expectParameter = separator >= 0;
  while (cursor < raw.length) {
    while (cursor < raw.length && (raw[cursor] === ' ' || raw[cursor] === '\t')) cursor += 1;
    if (cursor >= raw.length) break;
    expectParameter = false;
    if (raw[cursor] === ';') {
      malformed = true;
      expectParameter = true;
      cursor += 1;
      continue;
    }
    const keyStart = cursor;
    while (cursor < raw.length && raw[cursor] !== '=' && raw[cursor] !== ';') cursor += 1;
    const name = raw.slice(keyStart, cursor).trim().toLowerCase();
    if (cursor >= raw.length || raw[cursor] !== '=' || name.length === 0) {
      malformed = true;
      while (cursor < raw.length && raw[cursor] !== ';') cursor += 1;
      if (cursor < raw.length) {
        expectParameter = true;
        cursor += 1;
      }
      continue;
    }
    cursor += 1;
    while (cursor < raw.length && (raw[cursor] === ' ' || raw[cursor] === '\t')) cursor += 1;
    let value = '';
    if (raw[cursor] === '"') {
      cursor += 1;
      let closed = false;
      while (cursor < raw.length) {
        const ch = raw[cursor]!;
        cursor += 1;
        if (ch === '"') {
          closed = true;
          break;
        }
        if (ch === '\\') {
          if (cursor >= raw.length) break;
          value += raw[cursor]!;
          cursor += 1;
          continue;
        }
        value += ch;
      }
      if (!closed) malformed = true;
      while (cursor < raw.length && (raw[cursor] === ' ' || raw[cursor] === '\t')) cursor += 1;
      if (cursor < raw.length && raw[cursor] !== ';') malformed = true;
      while (cursor < raw.length && raw[cursor] !== ';') cursor += 1;
    } else {
      const valueStart = cursor;
      while (cursor < raw.length && raw[cursor] !== ';') cursor += 1;
      value = raw.slice(valueStart, cursor).trim();
    }
    if (cursor < raw.length && raw[cursor] === ';') {
      expectParameter = true;
      cursor += 1;
    }
    if (seen.has(name)) {
      malformed = true;
      continue;
    }
    seen.add(name);
    parameters.push({ name, value });
  }
  if (expectParameter) malformed = true;
  let proto: string | null = null;
  let mode: string | null = null;
  for (const parameter of parameters) {
    if (parameter.name === 'proto') proto = parameter.value;
    else if (parameter.name === 'mode') mode = parameter.value.toLowerCase();
  }
  return { mediaType, proto, mode, parameters, malformed };
}

/** Reject parameters outside the Remote-Write closed set (`proto` and `mode`). */
export function assertRemoteWriteContentType(contentType: PrometheusContentType): void {
  if (contentType.malformed) {
    throw unsupportedMedia('remote-write Content-Type parameters are malformed');
  }
  for (const parameter of contentType.parameters) {
    if (parameter.name !== 'proto' && parameter.name !== 'mode') {
      throw unsupportedMedia(`remote-write Content-Type parameter ${parameter.name} is not supported`);
    }
  }
}

export function requireSnappyEncoding(headers: PrometheusHeaders): void {
  const encoding = headerValue(headers, 'content-encoding');
  if (encoding === undefined || encoding.trim().toLowerCase() !== PROMETHEUS_SNAPPY) {
    throw unsupportedMedia('remote-write requires Content-Encoding: snappy');
  }
}

export function asBytes(body: unknown): Uint8Array {
  if (body instanceof Uint8Array) return body;
  throw badPayload('Prometheus remote-write body must be a binary buffer');
}

export function asText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
  throw badPayload('Prometheus text body must be a string or binary buffer');
}

export interface Varint {
  readonly value: bigint;
  readonly next: number;
}

export function readVarint(input: Uint8Array, offset: number): Varint {
  let result = 0n;
  let shift = 0n;
  for (let index = 0; index < 10; index += 1) {
    const position = offset + index;
    if (position >= input.length) throw badPayload('truncated varint');
    const byte = input[position]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: position + 1 };
    shift += 7n;
  }
  throw badPayload('varint exceeds 10 bytes');
}

export interface ProtoKey {
  readonly field: number;
  readonly wire: number;
  readonly next: number;
}

/** Decode a protobuf field key, rejecting the invalid field number zero. */
export function readKey(input: Uint8Array, offset: number): ProtoKey {
  const key = readVarint(input, offset);
  const field = Number(key.value >> 3n);
  if (field <= 0) throw badPayload('protobuf field number must be positive');
  return { field, wire: Number(key.value & 7n), next: key.next };
}

export function readDelimited(input: Uint8Array, offset: number): { readonly data: Uint8Array; readonly next: number } {
  const size = readVarint(input, offset);
  if (size.value > BigInt(input.length)) throw badPayload('protobuf length exceeds the message size');
  const length = Number(size.value);
  const end = size.next + length;
  if (end > input.length) throw badPayload('truncated protobuf field');
  return { data: input.subarray(size.next, end), next: end };
}

export function skipField(input: Uint8Array, offset: number, wire: number): number {
  if (wire === 0) return readVarint(input, offset).next;
  if (wire === 1) {
    if (offset + 8 > input.length) throw badPayload('truncated 64-bit protobuf field');
    return offset + 8;
  }
  if (wire === 2) return readDelimited(input, offset).next;
  if (wire === 5) {
    if (offset + 4 > input.length) throw badPayload('truncated 32-bit protobuf field');
    return offset + 4;
  }
  throw badPayload(`protobuf wire type ${wire} is not supported`);
}

/**
 * Decode a raw (block format) Snappy stream as required by the Remote-Write protocol.
 * Framed Snappy streams are rejected because the protocol mandates the block format.
 */
export function snappyDecompress(input: Uint8Array): Buffer {
  if (input.length === 0) throw badPayload('Snappy block is empty');
  if (input.length >= SNAPPY_FRAMED_MAGIC.length && Buffer.compare(Buffer.from(input.subarray(0, 10)), SNAPPY_FRAMED_MAGIC) === 0) {
    throw badPayload('framed Snappy is not supported; remote-write requires raw Snappy blocks');
  }
  const declared = readVarint(input, 0);
  if (declared.value > BigInt(MAX_DECOMPRESSED_BYTES)) {
    throw badPayload(`Snappy block declares ${declared.value.toString()} bytes above the ${MAX_DECOMPRESSED_BYTES} byte limit`);
  }
  const length = Number(declared.value);
  const output = Buffer.alloc(length);
  let position = declared.next;
  let written = 0;
  while (position < input.length) {
    const tag = input[position]!;
    position += 1;
    const kind = tag & 0x03;
    if (kind === 0) {
      let literal = tag >> 2;
      if (literal < 60) {
        literal += 1;
      } else {
        const extra = literal - 59;
        if (position + extra > input.length) throw badPayload('truncated Snappy literal length');
        let size = 0;
        for (let index = 0; index < extra; index += 1) size += input[position + index]! * 2 ** (8 * index);
        literal = size + 1;
        position += extra;
      }
      if (position + literal > input.length) throw badPayload('truncated Snappy literal');
      if (written + literal > length) throw badPayload('Snappy literal exceeds declared length');
      output.set(input.subarray(position, position + literal), written);
      position += literal;
      written += literal;
      continue;
    }
    let copyLength: number;
    let offset: number;
    if (kind === 1) {
      if (position >= input.length) throw badPayload('truncated Snappy copy');
      copyLength = 4 + ((tag >> 2) & 0x07);
      offset = ((tag >> 5) << 8) | input[position]!;
      position += 1;
    } else if (kind === 2) {
      if (position + 2 > input.length) throw badPayload('truncated Snappy copy');
      copyLength = (tag >>> 2) + 1;
      offset = input[position]! | (input[position + 1]! << 8);
      position += 2;
    } else {
      if (position + 4 > input.length) throw badPayload('truncated Snappy copy');
      copyLength = (tag >>> 2) + 1;
      offset =
        (input[position]! |
          (input[position + 1]! << 8) |
          (input[position + 2]! << 16) |
          (input[position + 3]! << 24)) >>>
        0;
      position += 4;
    }
    if (offset === 0 || offset > written) throw badPayload('Snappy copy offset is out of range');
    if (written + copyLength > length) throw badPayload('Snappy copy exceeds declared length');
    for (let index = 0; index < copyLength; index += 1) {
      output[written] = output[written - offset]!;
      written += 1;
    }
  }
  if (written !== length) throw badPayload('Snappy stream ended before the declared length');
  return output;
}
