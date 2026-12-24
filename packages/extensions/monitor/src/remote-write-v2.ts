import {
  asBytes,
  assertRemoteWriteContentType,
  badPayload,
  INT64_LIMIT,
  parsePrometheusContentType,
  PROMETHEUS_PROTO_V2,
  PROMETHEUS_PROTOBUF_TYPE,
  readDelimited,
  readKey,
  readVarint,
  requireSnappyEncoding,
  skipField,
  snappyDecompress,
  unsupportedMedia,
  type PrometheusHeaders,
} from './wire.ts';
import {
  collectItems,
  PROMETHEUS_STALE_NAN_BITS,
  type PrometheusLabel,
  type PrometheusSample,
} from './series.ts';
import type { MonitorBatch } from './ingest.ts';

export interface RemoteWriteV2Metadata {
  readonly type: number;
  readonly help: string;
  readonly unit: string;
}

export interface RemoteWriteV2Series {
  readonly labels: readonly PrometheusLabel[];
  readonly samples: readonly PrometheusSample[];
  /** Number of syntactically valid exemplars carried by the series (not persisted). */
  readonly exemplars: number;
  readonly metadata: RemoteWriteV2Metadata | null;
}

export interface RemoteWriteV2Request {
  readonly symbols: readonly string[];
  readonly series: readonly RemoteWriteV2Series[];
}

/** Modes defined by Remote-Write 2.0-rc.x; any of them is accepted by this receiver. */
const REMOTE_WRITE_V2_MODES: readonly string[] = ['none', 'stateless', 'stateless-st'];
const METRIC_TYPE_COUNTER = 1;
const METRIC_TYPE_HISTOGRAM = 3;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const MAX_UINT32 = 0xffff_ffffn;

function decodeSymbol(bytes: Uint8Array): string {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    throw badPayload('symbols must be valid UTF-8');
  }
}

function toSymbolRef(value: bigint): number {
  if (value > MAX_UINT32) throw badPayload(`symbol reference ${value.toString()} exceeds the uint32 range`);
  return Number(value);
}

function symbolAt(symbols: readonly string[], ref: number): string {
  const symbol = symbols[ref];
  if (symbol === undefined) throw badPayload(`symbol reference ${ref} is out of range`);
  return symbol;
}

function readPackedRefs(data: Uint8Array, out: number[]): void {
  let offset = 0;
  while (offset < data.length) {
    const ref = readVarint(data, offset);
    out.push(toSymbolRef(ref.value));
    offset = ref.next;
  }
}

/** Read a repeated uint32 `*_refs` field in packed (wire 2) or unpacked (wire 0) form. */
function readRefsField(data: Uint8Array, wire: number, position: number, out: number[]): number | null {
  if (wire === 0) {
    const ref = readVarint(data, position);
    out.push(toSymbolRef(ref.value));
    return ref.next;
  }
  if (wire === 2) {
    const slice = readDelimited(data, position);
    readPackedRefs(slice.data, out);
    return slice.next;
  }
  return null;
}

function decodeLabelRefs(refs: readonly number[], symbols: readonly string[], target: PrometheusLabel[] | null): void {
  if (refs.length % 2 !== 0) throw badPayload('labels_refs must contain label name and value reference pairs');
  for (let index = 0; index < refs.length; index += 2) {
    const name = symbolAt(symbols, refs[index]!);
    const value = symbolAt(symbols, refs[index + 1]!);
    if (target !== null) target.push({ name, value });
  }
}

function decodeSampleV2(data: Uint8Array): PrometheusSample {
  let value = 0;
  let stale = false;
  let timestampMs = 0n;
  let startTimestampMs: bigint | undefined;
  let position = 0;
  while (position < data.length) {
    const key = readKey(data, position);
    position = key.next;
    if (key.field === 1 && key.wire === 1) {
      if (position + 8 > data.length) throw badPayload('truncated sample value');
      const view = new DataView(data.buffer, data.byteOffset + position, 8);
      value = view.getFloat64(0, true);
      stale = view.getBigUint64(0, true) === PROMETHEUS_STALE_NAN_BITS;
      position += 8;
    } else if (key.field === 2 && key.wire === 0) {
      const stamp = readVarint(data, position);
      timestampMs = stamp.value;
      position = stamp.next;
    } else if (key.field === 3 && key.wire === 0) {
      const start = readVarint(data, position);
      if (start.value >= INT64_LIMIT) {
        throw badPayload('sample start_timestamp must be a non-negative int64 millisecond value');
      }
      startTimestampMs = start.value;
      position = start.next;
    } else {
      position = skipField(data, position, key.wire);
    }
  }
  if (timestampMs >= INT64_LIMIT) throw badPayload('sample timestamp must be a non-negative int64 millisecond value');
  return {
    value,
    timestampMs,
    ...(startTimestampMs === undefined ? {} : { startTimestampMs }),
    ...(stale ? { stale: true } : {}),
  };
}

function decodeExemplarV2(data: Uint8Array, symbols: readonly string[]): void {
  const refs: number[] = [];
  let timestampMs = 0n;
  let position = 0;
  while (position < data.length) {
    const key = readKey(data, position);
    position = key.next;
    if (key.field === 1) {
      const next = readRefsField(data, key.wire, position, refs);
      position = next === null ? skipField(data, position, key.wire) : next;
    } else if (key.field === 2 && key.wire === 1) {
      if (position + 8 > data.length) throw badPayload('truncated exemplar value');
      position += 8;
    } else if (key.field === 3 && key.wire === 0) {
      const stamp = readVarint(data, position);
      timestampMs = stamp.value;
      position = stamp.next;
    } else {
      position = skipField(data, position, key.wire);
    }
  }
  decodeLabelRefs(refs, symbols, null);
  if (timestampMs >= INT64_LIMIT) throw badPayload('exemplar timestamp must be a non-negative int64 millisecond value');
}

function decodeMetadataV2(data: Uint8Array, symbols: readonly string[]): RemoteWriteV2Metadata {
  let type = 0;
  let helpRef = 0;
  let unitRef = 0;
  let position = 0;
  while (position < data.length) {
    const key = readKey(data, position);
    position = key.next;
    if (key.field === 1 && key.wire === 0) {
      const enumValue = readVarint(data, position);
      type = Number(enumValue.value);
      position = enumValue.next;
    } else if (key.field === 3 && key.wire === 0) {
      const ref = readVarint(data, position);
      helpRef = toSymbolRef(ref.value);
      position = ref.next;
    } else if (key.field === 4 && key.wire === 0) {
      const ref = readVarint(data, position);
      unitRef = toSymbolRef(ref.value);
      position = ref.next;
    } else {
      position = skipField(data, position, key.wire);
    }
  }
  return { type, help: symbolAt(symbols, helpRef), unit: symbolAt(symbols, unitRef) };
}

function decodeTimeSeriesV2(data: Uint8Array, symbols: readonly string[]): RemoteWriteV2Series {
  const labelRefs: number[] = [];
  const samples: PrometheusSample[] = [];
  let exemplars = 0;
  let metadata: RemoteWriteV2Metadata | null = null;
  let position = 0;
  while (position < data.length) {
    const key = readKey(data, position);
    position = key.next;
    if (key.field === 1) {
      const next = readRefsField(data, key.wire, position, labelRefs);
      position = next === null ? skipField(data, position, key.wire) : next;
    } else if (key.field === 2 && key.wire === 2) {
      const slice = readDelimited(data, position);
      samples.push(decodeSampleV2(slice.data));
      position = slice.next;
    } else if (key.field === 3) {
      throw badPayload('native histograms are not supported by this receiver');
    } else if (key.field === 4 && key.wire === 2) {
      const slice = readDelimited(data, position);
      decodeExemplarV2(slice.data, symbols);
      exemplars += 1;
      position = slice.next;
    } else if (key.field === 5 && key.wire === 2) {
      const slice = readDelimited(data, position);
      metadata = decodeMetadataV2(slice.data, symbols);
      position = slice.next;
    } else {
      position = skipField(data, position, key.wire);
    }
  }
  const labels: PrometheusLabel[] = [];
  decodeLabelRefs(labelRefs, symbols, labels);
  if (samples.length === 0 && exemplars === 0) {
    throw badPayload('TimeSeries must contain at least one sample or exemplar');
  }
  return { labels, samples, exemplars, metadata };
}

/** Decode a protobuf `io.prometheus.write.v2.Request` payload into symbols and time series. */
export function decodePrometheusWriteRequestV2(input: Uint8Array): RemoteWriteV2Request {
  const symbolSlices: Uint8Array[] = [];
  const seriesSlices: Uint8Array[] = [];
  let position = 0;
  while (position < input.length) {
    const key = readKey(input, position);
    position = key.next;
    if (key.field === 4 && key.wire === 2) {
      const slice = readDelimited(input, position);
      symbolSlices.push(slice.data);
      position = slice.next;
    } else if (key.field === 5 && key.wire === 2) {
      const slice = readDelimited(input, position);
      seriesSlices.push(slice.data);
      position = slice.next;
    } else {
      position = skipField(input, position, key.wire);
    }
  }
  const symbols = symbolSlices.map(decodeSymbol);
  if (symbols.length > 0 && symbols[0] !== '') {
    throw badPayload('symbols table must start with an empty string');
  }
  const series = seriesSlices.map((slice) => decodeTimeSeriesV2(slice, symbols));
  return { symbols, series };
}

function validateMode(series: readonly RemoteWriteV2Series[], mode: string): void {
  if (mode === 'none') return;
  for (const entry of series) {
    if (entry.metadata !== null && entry.metadata.type === 0) {
      throw badPayload(`metadata type must be specified in ${mode} mode`);
    }
    if (entry.metadata?.type === METRIC_TYPE_HISTOGRAM && entry.samples.length > 0) {
      throw badPayload(`classic histogram samples are not allowed with HISTOGRAM metadata in ${mode} mode`);
    }
    if (entry.samples.length === 0) {
      throw badPayload(`series must carry samples in ${mode} mode`);
    }
    if (mode === 'stateless-st' && entry.metadata?.type === METRIC_TYPE_COUNTER) {
      for (const sample of entry.samples) {
        if (sample.stale !== true && sample.startTimestampMs === undefined) {
          throw badPayload('counter samples require start_timestamp in stateless-st mode');
        }
      }
    }
  }
}

/**
 * Adapt a Prometheus Remote-Write 2.0 request. The schema is selected exclusively by
 * `Content-Type: application/x-protobuf;proto=io.prometheus.write.v2.Request` (the
 * `X-Prometheus-Remote-Write-Version` header is informational per the specification).
 * Float samples are stored; exemplars are validated but not persisted, and native
 * histograms are rejected explicitly with HTTP 400 instead of being silently dropped.
 */
export function adaptPrometheusRemoteWriteV2(body: unknown, headers: PrometheusHeaders): MonitorBatch {
  const contentType = parsePrometheusContentType(headers);
  if (contentType.mediaType !== PROMETHEUS_PROTOBUF_TYPE) {
    throw unsupportedMedia(`remote-write requires Content-Type: ${PROMETHEUS_PROTOBUF_TYPE}`);
  }
  assertRemoteWriteContentType(contentType);
  if (contentType.proto !== PROMETHEUS_PROTO_V2) {
    throw unsupportedMedia(`remote-write 2.0 requires Content-Type: ${PROMETHEUS_PROTOBUF_TYPE};proto=${PROMETHEUS_PROTO_V2}`);
  }
  if (contentType.mode !== null && !REMOTE_WRITE_V2_MODES.includes(contentType.mode)) {
    throw unsupportedMedia(`remote-write 2.0 mode ${contentType.mode} is not supported`);
  }
  requireSnappyEncoding(headers);
  const raw = asBytes(body);
  if (raw.length === 0) throw badPayload('Prometheus remote-write body is empty');
  const request = decodePrometheusWriteRequestV2(snappyDecompress(raw));
  const mode = contentType.mode ?? 'none';
  validateMode(request.series, mode);
  const items = collectItems(request.series, { allowUtf8Names: true });
  let exemplars = 0;
  for (const entry of request.series) exemplars += entry.exemplars;
  return {
    table: 'obs_metrics',
    api: 'Metrics',
    items,
    stats: { samples: items.length, exemplars, histograms: 0 },
  };
}
