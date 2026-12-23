import { createHash } from 'node:crypto';
import { NovaError } from './errors.ts';
import type { MonitorBatch, MonitorItem } from './ingest.ts';

/** Header map accepted by the Prometheus adapters (Node request headers fit as-is). */
export type PrometheusHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

export interface PrometheusLabel {
  readonly name: string;
  readonly value: string;
}

export interface PrometheusSample {
  readonly value: number;
  readonly timestampMs: bigint;
}

export interface PrometheusTimeSeries {
  readonly labels: readonly PrometheusLabel[];
  readonly samples: readonly PrometheusSample[];
}

/** Snappy block preamble cap that keeps a hostile payload from allocating unbounded memory. */
const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;

/** Raw (block) Snappy magic bytes; framed streams carry this preamble instead of a block length. */
const SNAPPY_FRAMED_MAGIC = Buffer.from([0xff, 0x06, 0x00, 0x00, 0x73, 0x4e, 0x61, 0x50, 0x70, 0x59]);

const REMOTE_WRITE_VERSION = '0.1.0';
const PROTOBUF_CONTENT_TYPE = 'application/x-protobuf';
const OPENMETRICS_CONTENT_TYPE = 'application/openmetrics-text';
const PROMETHEUS_TEXT_CONTENT_TYPE = 'text/plain';

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*/;
const SAMPLE_VALUE_TOKEN = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|Inf|NaN)$/;
const TIMESTAMP_TOKEN = /^\d+$/;

const INT64_LIMIT = 1n << 63n;

function badPayload(detail: string): NovaError {
  return new NovaError('E_MONITOR_BAD_PROMETHEUS', detail);
}

function unsupportedMedia(detail: string): NovaError {
  return new NovaError('E_MONITOR_UNSUPPORTED_MEDIA', detail);
}

function headerValue(headers: PrometheusHeaders, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    return typeof value === 'string' ? value : value?.[0];
  }
  return undefined;
}

function mediaType(headers: PrometheusHeaders): string {
  const raw = headerValue(headers, 'content-type');
  if (raw === undefined) return '';
  return raw.split(';')[0]!.trim().toLowerCase();
}

function asBytes(body: unknown): Uint8Array {
  if (body instanceof Uint8Array) return body;
  throw badPayload('Prometheus remote-write body must be a binary buffer');
}

function asText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
  throw badPayload('Prometheus text body must be a string or binary buffer');
}

interface Varint {
  readonly value: bigint;
  readonly next: number;
}

function readVarint(input: Uint8Array, offset: number): Varint {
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

/**
 * Decode a raw (block format) Snappy stream as used by Prometheus remote-write.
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

function readDelimited(input: Uint8Array, offset: number): { readonly data: Uint8Array; readonly next: number } {
  const size = readVarint(input, offset);
  if (size.value > BigInt(input.length)) throw badPayload('protobuf length exceeds the message size');
  const length = Number(size.value);
  const end = size.next + length;
  if (end > input.length) throw badPayload('truncated protobuf field');
  return { data: input.subarray(size.next, end), next: end };
}

function skipField(input: Uint8Array, offset: number, wire: number): number {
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

function decodeLabel(data: Uint8Array): PrometheusLabel {
  let name: string | undefined;
  let value = '';
  let position = 0;
  while (position < data.length) {
    const key = readVarint(data, position);
    position = key.next;
    const field = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    if (field <= 0) throw badPayload('protobuf field number must be positive');
    if (field === 1 && wire === 2) {
      const slice = readDelimited(data, position);
      name = Buffer.from(slice.data).toString('utf8');
      position = slice.next;
    } else if (field === 2 && wire === 2) {
      const slice = readDelimited(data, position);
      value = Buffer.from(slice.data).toString('utf8');
      position = slice.next;
    } else {
      position = skipField(data, position, wire);
    }
  }
  if (name === undefined) throw badPayload('label is missing its name');
  return { name, value };
}

function decodeSample(data: Uint8Array): PrometheusSample {
  let value = 0;
  let timestampMs = 0n;
  let position = 0;
  while (position < data.length) {
    const key = readVarint(data, position);
    position = key.next;
    const field = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    if (field <= 0) throw badPayload('protobuf field number must be positive');
    if (field === 1 && wire === 1) {
      if (position + 8 > data.length) throw badPayload('truncated sample value');
      value = new DataView(data.buffer, data.byteOffset + position, 8).getFloat64(0, true);
      position += 8;
    } else if (field === 2 && wire === 0) {
      const stamp = readVarint(data, position);
      position = stamp.next;
      timestampMs = stamp.value;
    } else {
      position = skipField(data, position, wire);
    }
  }
  if (timestampMs >= INT64_LIMIT) throw badPayload('sample timestamp must be a non-negative int64 millisecond value');
  return { value, timestampMs };
}

function decodeTimeSeries(data: Uint8Array): PrometheusTimeSeries {
  const labels: PrometheusLabel[] = [];
  const samples: PrometheusSample[] = [];
  let position = 0;
  while (position < data.length) {
    const key = readVarint(data, position);
    position = key.next;
    const field = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    if (field <= 0) throw badPayload('protobuf field number must be positive');
    if (field === 1 && wire === 2) {
      const slice = readDelimited(data, position);
      labels.push(decodeLabel(slice.data));
      position = slice.next;
    } else if (field === 2 && wire === 2) {
      const slice = readDelimited(data, position);
      samples.push(decodeSample(slice.data));
      position = slice.next;
    } else {
      position = skipField(data, position, wire);
    }
  }
  return { labels, samples };
}

/** Decode a protobuf `prometheus.WriteRequest` payload into time series. */
export function decodePrometheusWriteRequest(input: Uint8Array): PrometheusTimeSeries[] {
  const series: PrometheusTimeSeries[] = [];
  let position = 0;
  while (position < input.length) {
    const key = readVarint(input, position);
    position = key.next;
    const field = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    if (field <= 0) throw badPayload('protobuf field number must be positive');
    if (field === 1 && wire === 2) {
      const slice = readDelimited(input, position);
      series.push(decodeTimeSeries(slice.data));
      position = slice.next;
    } else {
      position = skipField(input, position, wire);
    }
  }
  return series;
}

function metricItem(
  name: string,
  labels: Readonly<Record<string, string>>,
  timestampMs: bigint,
  value: number,
): MonitorItem {
  const names = Object.keys(labels).sort();
  const attributes: Record<string, string> = {};
  const flat: string[] = [];
  for (const labelName of names) {
    const labelValue = labels[labelName]!;
    attributes[labelName] = labelValue;
    flat.push(labelName, labelValue);
  }
  const timestamp = (timestampMs * 1_000_000n).toString();
  const digest = createHash('sha256')
    .update(JSON.stringify([name, flat, timestamp, value]))
    .digest('hex')
    .slice(0, 16);
  return { id: `obs_metrics:${digest}`, api: 'Metrics', name, timestamp, value, attributes };
}

function collectItems(entries: readonly PrometheusTimeSeries[]): MonitorItem[] {
  const items: MonitorItem[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    let name: string | undefined;
    const labels: Record<string, string> = {};
    for (const label of entry.labels) {
      if (!LABEL_NAME.test(label.name)) throw badPayload(`label name ${label.name} is invalid`);
      if (label.name === '__name__') {
        if (name !== undefined) throw badPayload('series has a duplicated __name__ label');
        if (!METRIC_NAME.test(label.value)) throw badPayload(`metric name ${label.value} is invalid`);
        name = label.value;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(labels, label.name)) {
        throw badPayload(`label name ${label.name} is duplicated`);
      }
      labels[label.name] = label.value;
    }
    if (name === undefined) throw badPayload('series is missing the __name__ label');
    for (const sample of entry.samples) {
      if (!Number.isFinite(sample.value)) continue;
      const item = metricItem(name, labels, sample.timestampMs, sample.value);
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return items;
}

/**
 * Adapt a Prometheus Remote-Write 1.0 request: raw Snappy blocks wrapping a protobuf
 * `WriteRequest`. Non-finite samples (including stale NaN markers) are skipped so a
 * sender is never forced to replay an otherwise valid batch.
 */
export function adaptPrometheusRemoteWrite(body: unknown, headers: PrometheusHeaders): MonitorBatch {
  const encoding = headerValue(headers, 'content-encoding');
  if (encoding === undefined || encoding.trim().toLowerCase() !== 'snappy') {
    throw unsupportedMedia('remote-write requires Content-Encoding: snappy');
  }
  if (mediaType(headers) !== PROTOBUF_CONTENT_TYPE) {
    throw unsupportedMedia(`remote-write requires Content-Type: ${PROTOBUF_CONTENT_TYPE}`);
  }
  const version = headerValue(headers, 'x-prometheus-remote-write-version');
  if (version !== REMOTE_WRITE_VERSION) {
    throw unsupportedMedia(`remote-write requires X-Prometheus-Remote-Write-Version: ${REMOTE_WRITE_VERSION}`);
  }
  const raw = asBytes(body);
  if (raw.length === 0) throw badPayload('Prometheus remote-write body is empty');
  const series = decodePrometheusWriteRequest(snappyDecompress(raw));
  return { table: 'obs_metrics', api: 'Metrics', items: collectItems(series) };
}

function parseTextSample(line: string, lineNumber: number): PrometheusTimeSeries | null {
  const fail = (detail: string): never => {
    throw badPayload(`text exposition line ${lineNumber}: ${detail}`);
  };
  const nameMatch = METRIC_NAME.exec(line);
  if (nameMatch === null) return fail('metric name is invalid');
  const name = nameMatch[0];
  let cursor = name.length;
  const labels: PrometheusLabel[] = [];
  if (line[cursor] === '{') {
    cursor += 1;
    while (line[cursor] !== '}') {
      while (line[cursor] === ' ' || line[cursor] === '\t') cursor += 1;
      if (line[cursor] === '}') break;
      const labelMatch = LABEL_NAME.exec(line.slice(cursor));
      if (labelMatch === null) return fail('label name is invalid');
      const labelName = labelMatch[0];
      if (labelName === '__name__') return fail('__name__ must not be repeated inside the label block');
      cursor += labelName.length;
      while (line[cursor] === ' ' || line[cursor] === '\t') cursor += 1;
      if (line[cursor] !== '=') return fail(`label ${labelName} is missing "="`);
      cursor += 1;
      while (line[cursor] === ' ' || line[cursor] === '\t') cursor += 1;
      if (line[cursor] !== '"') return fail(`label ${labelName} value must be quoted`);
      cursor += 1;
      let value = '';
      let closed = false;
      while (cursor < line.length) {
        const ch = line[cursor]!;
        cursor += 1;
        if (ch === '"') {
          closed = true;
          break;
        }
        if (ch === '\\') {
          const escaped = line[cursor];
          if (escaped === '\\') value += '\\';
          else if (escaped === 'n') value += '\n';
          else if (escaped === '"') value += '"';
          else return fail(`label ${labelName} has an unsupported escape`);
          cursor += 1;
          continue;
        }
        value += ch;
      }
      if (!closed) return fail(`label ${labelName} value is not terminated`);
      labels.push({ name: labelName, value });
      while (line[cursor] === ' ' || line[cursor] === '\t') cursor += 1;
      if (line[cursor] === ',') {
        cursor += 1;
        continue;
      }
      if (line[cursor] === '}') break;
      return fail('expected "," or "}" after a label');
    }
    cursor += 1;
  }
  const rest = line.slice(cursor);
  if (rest[0] !== ' ' && rest[0] !== '\t') return fail('metric and value must be separated by whitespace');
  const tokens = rest.trim().split(/[ \t]+/);
  if (tokens.length > 2) return fail('unexpected tokens after the sample');
  const valueToken = tokens[0]!;
  if (!SAMPLE_VALUE_TOKEN.test(valueToken)) return fail(`sample value ${valueToken} is not a number`);
  const value = Number(valueToken);
  if (!Number.isFinite(value)) return null;
  let timestampMs = 0n;
  if (tokens.length === 2) {
    const timestampToken = tokens[1]!;
    if (!TIMESTAMP_TOKEN.test(timestampToken)) return fail(`timestamp ${timestampToken} must be a non-negative integer`);
    timestampMs = BigInt(timestampToken);
    if (timestampMs >= INT64_LIMIT) return fail('timestamp exceeds the int64 millisecond range');
  }
  return { labels: [{ name: '__name__', value: name }, ...labels], samples: [{ value, timestampMs }] };
}

/**
 * Adapt the Prometheus text exposition format (text/plain) or OpenMetrics text
 * (application/openmetrics-text, which requires the trailing `# EOF` marker).
 */
export function adaptPrometheusText(body: unknown, headers: PrometheusHeaders): MonitorBatch {
  const type = mediaType(headers);
  if (type !== PROMETHEUS_TEXT_CONTENT_TYPE && type !== OPENMETRICS_CONTENT_TYPE) {
    throw unsupportedMedia(`content type ${type || '(missing)'} is not a Prometheus text exposure type`);
  }
  let raw = asText(body);
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const lines = raw.split(/\r?\n/);
  const samples: PrometheusTimeSeries[] = [];
  let eofLine = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line.length === 0) continue;
    if (line.startsWith('#')) {
      if (line === '# EOF') {
        eofLine = index;
        break;
      }
      continue;
    }
    const sample = parseTextSample(line, index + 1);
    if (sample !== null) samples.push(sample);
  }
  if (eofLine >= 0) {
    for (let index = eofLine + 1; index < lines.length; index += 1) {
      if (lines[index]!.trim().length !== 0) throw badPayload('text exposition has content after the # EOF marker');
    }
  } else if (type === OPENMETRICS_CONTENT_TYPE) {
    throw badPayload('OpenMetrics text requires a trailing # EOF marker');
  }
  return { table: 'obs_metrics', api: 'Metrics', items: collectItems(samples) };
}
