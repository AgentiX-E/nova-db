import {
  asBytes,
  asText,
  badPayload,
  headerValue,
  INT64_LIMIT,
  assertRemoteWriteContentType,
  parsePrometheusContentType,
  PROMETHEUS_OPENMETRICS_TYPE,
  PROMETHEUS_PROTO_V1,
  PROMETHEUS_PROTOBUF_TYPE,
  PROMETHEUS_REMOTE_WRITE_V1_VERSION,
  PROMETHEUS_TEXT_TYPE,
  readDelimited,
  readVarint,
  requireSnappyEncoding,
  skipField,
  snappyDecompress,
  unsupportedMedia,
  type PrometheusHeaders,
} from './wire.ts';
import {
  collectItems,
  LABEL_NAME_PATTERN,
  METRIC_NAME_PATTERN,
  PROMETHEUS_STALE_NAN_BITS,
  type PrometheusLabel,
  type PrometheusSample,
  type PrometheusTimeSeries,
} from './series.ts';
import type { MonitorBatch } from './ingest.ts';

export { snappyDecompress } from './wire.ts';
export type { PrometheusHeaders } from './wire.ts';
export type { PrometheusLabel, PrometheusSample, PrometheusTimeSeries } from './series.ts';

const SAMPLE_VALUE_TOKEN = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|Inf|NaN)$/;
const TIMESTAMP_TOKEN = /^\d+$/;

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
  let stale = false;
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
      const view = new DataView(data.buffer, data.byteOffset + position, 8);
      value = view.getFloat64(0, true);
      stale = view.getBigUint64(0, true) === PROMETHEUS_STALE_NAN_BITS;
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
  return { value, timestampMs, ...(stale ? { stale: true } : {}) };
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

/**
 * Adapt a Prometheus Remote-Write 1.0 request: raw Snappy blocks wrapping a protobuf
 * `prometheus.WriteRequest`. Non-finite samples (including stale NaN markers) are
 * skipped so a sender is never forced to replay an otherwise valid batch.
 */
export function adaptPrometheusRemoteWrite(body: unknown, headers: PrometheusHeaders): MonitorBatch {
  const contentType = parsePrometheusContentType(headers);
  if (contentType.mediaType !== PROMETHEUS_PROTOBUF_TYPE) {
    throw unsupportedMedia(`remote-write requires Content-Type: ${PROMETHEUS_PROTOBUF_TYPE}`);
  }
  assertRemoteWriteContentType(contentType);
  if (contentType.mode !== null) {
    throw unsupportedMedia('remote-write 1.0 does not support the mode parameter');
  }
  if (contentType.proto !== null && contentType.proto !== PROMETHEUS_PROTO_V1) {
    throw unsupportedMedia(`remote-write 1.0 does not support protobuf message ${contentType.proto}`);
  }
  requireSnappyEncoding(headers);
  const version = headerValue(headers, 'x-prometheus-remote-write-version');
  if (version !== undefined && version !== PROMETHEUS_REMOTE_WRITE_V1_VERSION) {
    throw badPayload(
      `remote-write requires X-Prometheus-Remote-Write-Version: ${PROMETHEUS_REMOTE_WRITE_V1_VERSION}`,
    );
  }
  const raw = asBytes(body);
  if (raw.length === 0) throw badPayload('Prometheus remote-write body is empty');
  const series = decodePrometheusWriteRequest(snappyDecompress(raw));
  return { table: 'obs_metrics', api: 'Metrics', items: collectItems(series) };
}


function parsePrometheusNumber(token: string): number {
  if (token === 'Inf' || token === '+Inf') return Number.POSITIVE_INFINITY;
  if (token === '-Inf') return Number.NEGATIVE_INFINITY;
  if (token === 'NaN' || token === '+NaN' || token === '-NaN') return Number.NaN;
  return Number(token);
}

function parseTextSample(line: string, lineNumber: number): PrometheusTimeSeries | null {
  const fail = (detail: string): never => {
    throw badPayload(`text exposition line ${lineNumber}: ${detail}`);
  };
  const nameMatch = METRIC_NAME_PATTERN.exec(line);
  if (nameMatch === null) return fail('metric name is invalid');
  const name = nameMatch[0];
  let cursor = name.length;
  const labels: PrometheusLabel[] = [];
  if (line[cursor] === '{') {
    cursor += 1;
    while (line[cursor] !== '}') {
      while (line[cursor] === ' ' || line[cursor] === '\t') cursor += 1;
      if (line[cursor] === '}') break;
      const labelMatch = LABEL_NAME_PATTERN.exec(line.slice(cursor));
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
  const value = parsePrometheusNumber(valueToken);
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
  const type = parsePrometheusContentType(headers).mediaType;
  if (type !== PROMETHEUS_TEXT_TYPE && type !== PROMETHEUS_OPENMETRICS_TYPE) {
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
  } else if (type === PROMETHEUS_OPENMETRICS_TYPE) {
    throw badPayload('OpenMetrics text requires a trailing # EOF marker');
  }
  return { table: 'obs_metrics', api: 'Metrics', items: collectItems(samples) };
}
