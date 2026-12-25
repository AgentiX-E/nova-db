import type { JsonValue } from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';
import { PgError, type PgErrorFields } from './errors.ts';

export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
export const SSL_REQUEST_CODE = 80877103;
export const GSSENC_REQUEST_CODE = 80877104;
export const CANCEL_REQUEST_CODE = 80877102;
export const PROTOCOL_VERSION_3 = 196608;

export class PgProtocolError extends PgError {
  constructor(sqlstate: string, message: string) {
    super({ sqlstate, message, severity: 'FATAL' });
    this.name = 'PgProtocolError';
  }
}

export type StartupPacket =
  | { readonly kind: 'ssl' }
  | { readonly kind: 'gssenc' }
  | { readonly kind: 'cancel'; readonly pid: number; readonly secret: number }
  | { readonly kind: 'startup'; readonly params: Readonly<Record<string, string>> };

export interface FrontendMessage {
  readonly type: string;
  readonly payload: Buffer;
}

/** Read one NUL-terminated UTF-8 string starting at offset. */
export function readCString(buffer: Buffer, offset: number): { readonly value: string; readonly next: number } {
  const end = buffer.indexOf(0, offset);
  if (end === -1) {
    throw new PgProtocolError('08P01', 'unterminated string in protocol message');
  }
  return { value: buffer.subarray(offset, end).toString('utf8'), next: end + 1 };
}

function parseStartupParams(body: Buffer): Record<string, string> {
  const params: Record<string, string> = {};
  let offset = 0;
  for (;;) {
    if (offset >= body.length) {
      throw new PgProtocolError('08P01', 'startup packet is missing its terminator');
    }
    const key = readCString(body, offset);
    offset = key.next;
    if (key.value.length === 0) break;
    const value = readCString(body, offset);
    offset = value.next;
    if (Object.hasOwn(params, key.value)) {
      throw new PgProtocolError('08P01', `duplicate startup parameter ${key.value}`);
    }
    params[key.value] = value.value;
  }
  if (offset !== body.length) {
    throw new PgProtocolError('08P01', 'startup packet has trailing bytes');
  }
  return params;
}

/**
 * Streaming frontend frame reader. Startup packets are length-prefixed without
 * a type byte; once StartupMessage is accepted the reader switches to typed
 * messages. Oversized frames fail before allocation.
 */
export class FrameReader {
  #buffer: Buffer = Buffer.alloc(0);
  #startup = true;

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
  }

  /** Bytes already buffered beyond the frames consumed so far. */
  pending(): number {
    return this.#buffer.length;
  }

  next(): StartupPacket | FrontendMessage | null {
    if (this.#startup) return this.#nextStartup();
    return this.#nextMessage();
  }

  #nextStartup(): StartupPacket | null {
    if (this.#buffer.length < 4) return null;
    const length = this.#buffer.readInt32BE(0);
    if (length < 8 || length > MAX_MESSAGE_BYTES) {
      throw new PgProtocolError('08P01', `startup packet length ${length} is out of range`);
    }
    if (this.#buffer.length < length) return null;
    const packet = this.#buffer.subarray(0, length);
    this.#buffer = this.#buffer.subarray(length);
    const code = packet.readInt32BE(4);
    if (code === SSL_REQUEST_CODE) {
      if (length !== 8) throw new PgProtocolError('08P01', 'SSLRequest must be exactly 8 bytes');
      return { kind: 'ssl' };
    }
    if (code === GSSENC_REQUEST_CODE) {
      if (length !== 8) throw new PgProtocolError('08P01', 'GSSENCRequest must be exactly 8 bytes');
      return { kind: 'gssenc' };
    }
    if (code === CANCEL_REQUEST_CODE) {
      if (length !== 16) throw new PgProtocolError('08P01', 'CancelRequest must be exactly 16 bytes');
      return { kind: 'cancel', pid: packet.readInt32BE(8), secret: packet.readInt32BE(12) };
    }
    if (code !== PROTOCOL_VERSION_3) {
      throw new PgProtocolError('0A000', `unsupported frontend protocol ${code}`);
    }
    const params = parseStartupParams(packet.subarray(8));
    this.#startup = false;
    return { kind: 'startup', params };
  }

  #nextMessage(): FrontendMessage | null {
    if (this.#buffer.length < 5) return null;
    const type = String.fromCharCode(this.#buffer[0]!);
    const length = this.#buffer.readInt32BE(1);
    if (length < 4 || length > MAX_MESSAGE_BYTES) {
      throw new PgProtocolError('08P01', `message length ${length} is out of range`);
    }
    const total = 1 + length;
    if (this.#buffer.length < total) return null;
    const payload = Buffer.from(this.#buffer.subarray(5, total));
    this.#buffer = this.#buffer.subarray(total);
    return { type, payload };
  }
}

function frame(type: string, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out.writeUInt8(type.charCodeAt(0), 0);
  out.writeInt32BE(4 + payload.length, 1);
  payload.copy(out, 5);
  return out;
}

function int32(value: number): Buffer {
  const out = Buffer.allocUnsafe(4);
  out.writeInt32BE(value, 0);
  return out;
}

function cstr(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
}

function fieldBytes(code: string, value: string): Buffer {
  return Buffer.concat([Buffer.from([code.charCodeAt(0)]), Buffer.from(value, 'utf8'), Buffer.from([0])]);
}

function messageWithFields(type: 'E' | 'N', fields: PgErrorFields): Buffer {
  const parts: Buffer[] = [
    fieldBytes('S', fields.severity),
    fieldBytes('V', fields.severity),
    fieldBytes('C', fields.code),
    fieldBytes('M', fields.message),
  ];
  if (fields.detail !== undefined) parts.push(fieldBytes('D', fields.detail));
  if (fields.hint !== undefined) parts.push(fieldBytes('H', fields.hint));
  parts.push(Buffer.from([0]));
  return frame(type, Buffer.concat(parts));
}

export function authenticationOk(): Buffer {
  return frame('R', int32(0));
}

export function authenticationSasl(mechanisms: readonly string[]): Buffer {
  const parts = [int32(10)];
  for (const mechanism of mechanisms) parts.push(cstr(mechanism));
  parts.push(Buffer.from([0]));
  return frame('R', Buffer.concat(parts));
}

export function authenticationSaslContinue(data: string): Buffer {
  return frame('R', Buffer.concat([int32(11), Buffer.from(data, 'utf8')]));
}

export function authenticationSaslFinal(data: string): Buffer {
  return frame('R', Buffer.concat([int32(12), Buffer.from(data, 'utf8')]));
}

export function parameterStatus(name: string, value: string): Buffer {
  return frame('S', Buffer.concat([cstr(name), cstr(value)]));
}

export function backendKeyData(pid: number, secret: number): Buffer {
  return frame('K', Buffer.concat([int32(pid), int32(secret)]));
}

export function readyForQuery(status: 'I' | 'T' | 'E'): Buffer {
  return frame('Z', Buffer.from(status, 'ascii'));
}

export function parseComplete(): Buffer {
  return frame('1', Buffer.alloc(0));
}

export function bindComplete(): Buffer {
  return frame('2', Buffer.alloc(0));
}

export function closeComplete(): Buffer {
  return frame('3', Buffer.alloc(0));
}

export function noData(): Buffer {
  return frame('n', Buffer.alloc(0));
}

export function emptyQueryResponse(): Buffer {
  return frame('I', Buffer.alloc(0));
}

export function portalSuspended(): Buffer {
  return frame('s', Buffer.alloc(0));
}

export function parameterDescription(oids: readonly number[]): Buffer {
  const out = Buffer.allocUnsafe(2 + oids.length * 4);
  out.writeInt16BE(oids.length, 0);
  oids.forEach((oid, index) => out.writeInt32BE(oid, 2 + index * 4));
  return frame('t', out);
}

export function commandComplete(tag: string): Buffer {
  return frame('C', cstr(tag));
}

export function errorResponse(fields: PgErrorFields): Buffer {
  return messageWithFields('E', fields);
}

export function noticeResponse(fields: PgErrorFields): Buffer {
  return messageWithFields('N', fields);
}

export interface ColumnSpec {
  readonly name: string;
  readonly oid: number;
  readonly typeSize: number;
}

export interface ResultShape {
  readonly columns: readonly ColumnSpec[];
  readonly scalar: boolean;
}

function typeOfValue(value: JsonValue | undefined): { readonly oid: number; readonly typeSize: number } {
  if (typeof value === 'boolean') return { oid: 16, typeSize: 1 };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { oid: 20, typeSize: 8 } : { oid: 701, typeSize: 8 };
  }
  if (typeof value === 'string') return { oid: 25, typeSize: -1 };
  if (value === undefined || value === null) return { oid: 25, typeSize: -1 };
  return { oid: 114, typeSize: -1 };
}

function textValue(value: JsonValue | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 't' : 'f';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return JSON.stringify(value);
}

/**
 * Derive a deterministic result shape. An explicit projection keeps its
 * declared column order; otherwise columns follow first-seen key order across
 * rows. Non-object rows collapse to a single scalar "value" column.
 */
export function inferColumns(
  rows: readonly JsonValue[],
  explicit: readonly string[] | null,
): ResultShape {
  if (explicit !== null) {
    const columns = explicit.map((name) => {
      const sample = rows
        .map((row) => (isPlainObject(row) ? row[name] : undefined))
        .find((value) => value !== undefined && value !== null);
      return { name, ...typeOfValue(sample) };
    });
    return { columns, scalar: false };
  }
  if (rows.some((row) => !isPlainObject(row))) {
    const sample = rows.find((row) => row !== null);
    return { columns: [{ name: 'value', ...typeOfValue(sample) }], scalar: true };
  }
  const objects = rows as readonly Readonly<Record<string, JsonValue>>[];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const row of objects) {
    for (const key of Object.keys(row)) {
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(key);
    }
  }
  const columns = names.map((name) => {
    const sample = objects.map((row) => row[name]).find((value) => value !== undefined && value !== null);
    return { name, ...typeOfValue(sample) };
  });
  return { columns, scalar: false };
}

export function rowTextValues(shape: ResultShape, row: JsonValue): readonly (string | null)[] {
  if (shape.scalar) return [textValue(row)];
  const record = row as Readonly<Record<string, JsonValue>>;
  return shape.columns.map((column) => textValue(record[column.name]));
}

export function rowDescription(columns: readonly ColumnSpec[]): Buffer {
  const parts: Buffer[] = [];
  const count = Buffer.allocUnsafe(2);
  count.writeInt16BE(columns.length, 0);
  parts.push(count);
  for (const column of columns) {
    const meta = Buffer.allocUnsafe(18);
    meta.writeInt32BE(0, 0);
    meta.writeInt16BE(0, 4);
    meta.writeInt32BE(column.oid, 6);
    meta.writeInt16BE(column.typeSize, 10);
    meta.writeInt32BE(-1, 12);
    meta.writeInt16BE(0, 16);
    parts.push(cstr(column.name), meta);
  }
  return frame('T', Buffer.concat(parts));
}

/**
 * Start a COPY ... TO STDOUT stream. The overall format byte and every
 * per-column format code are zero for text or CSV, and one for binary.
 */
export function copyOutResponse(columnFormats: readonly number[], overallFormat = 0): Buffer {
  const payload = Buffer.allocUnsafe(3 + columnFormats.length * 2);
  payload.writeUInt8(overallFormat, 0);
  payload.writeInt16BE(columnFormats.length, 1);
  columnFormats.forEach((code, index) => payload.writeInt16BE(code, 3 + index * 2));
  return frame('H', payload);
}

/** One CopyData message carrying a formatted text/CSV row or binary chunk. */
export function copyData(text: string | Buffer): Buffer {
  return frame('d', typeof text === 'string' ? Buffer.from(text, 'utf8') : text);
}

export function copyDone(): Buffer {
  return frame('c', Buffer.alloc(0));
}

export function dataRow(values: readonly (string | null)[]): Buffer {
  const parts: Buffer[] = [];
  const count = Buffer.allocUnsafe(2);
  count.writeInt16BE(values.length, 0);
  parts.push(count);
  for (const value of values) {
    if (value === null) {
      parts.push(int32(-1));
      continue;
    }
    const bytes = Buffer.from(value, 'utf8');
    parts.push(int32(bytes.length), bytes);
  }
  return frame('D', Buffer.concat(parts));
}
