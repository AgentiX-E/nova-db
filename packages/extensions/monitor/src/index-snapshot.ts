import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  decodeMetricSeriesChunk,
  encodeMetricSeriesChunk,
  metricSegmentBlock,
} from './metric-segments.ts';
import { MetricsIndex } from './metrics-index.ts';
import type { PromqlSample, PromqlSeries } from './promql-eval.ts';

/**
 * On-disk snapshot format version for {@link MetricsIndex}. Bump this whenever
 * the header, chunk or trailer layout changes so older snapshots are rejected
 * and rebuilt instead of being misread. Delta documents share the same
 * version: the `kind: "delta"` header is additive, so a writer without delta
 * support still reads the base document prefix.
 */
export const METRICS_INDEX_SNAPSHOT_VERSION = 2;

/** Series encoded into one compressed columnar chunk. */
export const METRICS_INDEX_SNAPSHOT_CHUNK_SERIES = 512;

/** Rows encoded into one compressed chunk of an incremental delta document. */
export const METRICS_INDEX_SNAPSHOT_DELTA_CHUNK_ROWS = 512;

/** Upper bound for one inflated chunk, protecting loads from corrupt sizes. */
export const METRICS_INDEX_SNAPSHOT_CHUNK_MAX_BYTES = 64 * 1024 * 1024;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CHECKSUM_PATTERN = /^[0-9a-f]{8}$/;

interface SnapshotHeader {
  readonly v: number;
  readonly revision: number;
  readonly series: number;
  readonly samples: number;
  readonly segments: number;
  readonly chunks: number;
}

interface SnapshotDeltaHeader {
  readonly v: number;
  readonly kind: 'delta';
  readonly revision: number;
  readonly baseRevision: number;
  readonly baseChecksum: string;
  readonly rows: number;
  readonly series: number;
  readonly samples: number;
  readonly chunks: number;
}

interface SnapshotChunk {
  readonly c: string;
}

interface SnapshotRowsChunk {
  readonly r: string;
}

interface SnapshotTrailer {
  readonly checksum: string;
}

interface BaseDocument {
  readonly kind: 'base';
  readonly header: SnapshotHeader;
  readonly series: readonly PromqlSeries[];
  readonly checksum: string;
}

interface DeltaDocument {
  readonly kind: 'delta';
  readonly header: SnapshotDeltaHeader;
  readonly rows: readonly Record<string, unknown>[];
  readonly checksum: string;
}

type SnapshotDocument = BaseDocument | DeltaDocument;

/**
 * Metadata returned by {@link parseMetricsIndexSnapshotChain} next to the
 * restored index: the revision and checksum of the last applied document plus
 * the number of documents in the chain, which lets a store keep appending
 * deltas after a restart.
 */
export interface ParsedMetricsIndexSnapshot {
  readonly index: MetricsIndex;
  readonly revision: number;
  readonly checksum: string;
  readonly documents: number;
}

/** Input for one incremental delta document appended after a base snapshot. */
export interface MetricsIndexSnapshotDelta {
  readonly revision: number;
  readonly baseRevision: number;
  readonly baseChecksum: string;
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly series: number;
  readonly samples: number;
}

/** Encoded delta document lines and the checksum linking the next delta. */
export interface MetricsIndexSnapshotDeltaDoc {
  readonly lines: readonly string[];
  readonly checksum: string;
}

function fnv1a(hash: number, text: string): number {
  let next = hash;
  for (let index = 0; index < text.length; index += 1) {
    next ^= text.charCodeAt(index);
    next = Math.imul(next, FNV_PRIME);
  }
  return next >>> 0;
}

function checksumHex(hash: number): string {
  return hash.toString(16).padStart(8, '0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function countSeriesSegments(samples: readonly PromqlSample[]): number {
  if (samples.length === 0) return 0;
  let count = 1;
  let block = metricSegmentBlock(samples[0]!.timestampMs);
  for (let index = 1; index < samples.length; index += 1) {
    const next = metricSegmentBlock(samples[index]!.timestampMs);
    if (next !== block) {
      count += 1;
      block = next;
    }
  }
  return count;
}

/**
 * Serialize an immutable metrics index as NDJSON: a header line, compressed
 * columnar chunks of time-blocked series segments in canonical label order and
 * a checksum trailer. Each chunk payload uses hourly segment blocks with
 * delta-of-delta timestamps, Gorilla XOR values and raw deflate compression.
 * The generator returns the checksum of the trailer so a store can chain
 * incremental delta documents after this base.
 */
export function* metricsIndexSnapshotLines(
  index: MetricsIndex,
  revision: number,
): Generator<string, string, void> {
  if (!Number.isInteger(revision) || revision < 0) {
    throw new RangeError('metrics index snapshot revision must be a non-negative integer');
  }
  const ordered = index.allSeries();
  let segments = 0;
  for (const series of ordered) segments += countSeriesSegments(series.samples);
  const header: SnapshotHeader = {
    v: METRICS_INDEX_SNAPSHOT_VERSION,
    revision,
    series: ordered.length,
    samples: index.sampleCount,
    segments,
    chunks: Math.ceil(ordered.length / METRICS_INDEX_SNAPSHOT_CHUNK_SERIES),
  };
  const headerLine = JSON.stringify(header);
  yield headerLine;
  let hash = fnv1a(FNV_OFFSET, headerLine);
  for (
    let offset = 0;
    offset < ordered.length;
    offset += METRICS_INDEX_SNAPSHOT_CHUNK_SERIES
  ) {
    const chunk = ordered.slice(offset, offset + METRICS_INDEX_SNAPSHOT_CHUNK_SERIES);
    const compressed = deflateRawSync(encodeMetricSeriesChunk(chunk));
    const line = JSON.stringify({ c: compressed.toString('base64') } satisfies SnapshotChunk);
    hash = fnv1a(hash, line);
    yield line;
  }
  const checksum = checksumHex(hash);
  yield JSON.stringify({ checksum } satisfies SnapshotTrailer);
  return checksum;
}

/**
 * Encode one incremental delta document: a delta header linking the previous
 * document by revision and checksum, compressed chunks of inserted rows and a
 * checksum trailer. Replaying the rows on the base index through
 * `MetricsIndex.insertRows` must reproduce the producer's series and sample
 * counts; the header carries both counts so a loader can reject any mismatch.
 */
export function metricsIndexSnapshotDelta(
  delta: MetricsIndexSnapshotDelta,
): MetricsIndexSnapshotDeltaDoc {
  if (
    !Number.isInteger(delta.revision) ||
    !Number.isInteger(delta.baseRevision) ||
    delta.baseRevision < 0 ||
    delta.revision <= delta.baseRevision
  ) {
    throw new RangeError('metrics index delta requires an increasing integer revision');
  }
  if (!CHECKSUM_PATTERN.test(delta.baseChecksum)) {
    throw new RangeError('metrics index delta base checksum must be eight lowercase hex digits');
  }
  if (!isCount(delta.series) || !isCount(delta.samples)) {
    throw new RangeError('metrics index delta series and sample counts must be non-negative integers');
  }
  const header: SnapshotDeltaHeader = {
    v: METRICS_INDEX_SNAPSHOT_VERSION,
    kind: 'delta',
    revision: delta.revision,
    baseRevision: delta.baseRevision,
    baseChecksum: delta.baseChecksum,
    rows: delta.rows.length,
    series: delta.series,
    samples: delta.samples,
    chunks: Math.ceil(delta.rows.length / METRICS_INDEX_SNAPSHOT_DELTA_CHUNK_ROWS),
  };
  const headerLine = JSON.stringify(header);
  const lines: string[] = [headerLine];
  let hash = fnv1a(FNV_OFFSET, headerLine);
  for (
    let offset = 0;
    offset < delta.rows.length;
    offset += METRICS_INDEX_SNAPSHOT_DELTA_CHUNK_ROWS
  ) {
    const chunk = delta.rows.slice(offset, offset + METRICS_INDEX_SNAPSHOT_DELTA_CHUNK_ROWS);
    const compressed = deflateRawSync(Buffer.from(JSON.stringify(chunk), 'utf8'));
    const line = JSON.stringify({ r: compressed.toString('base64') } satisfies SnapshotRowsChunk);
    hash = fnv1a(hash, line);
    lines.push(line);
  }
  const checksum = checksumHex(hash);
  lines.push(JSON.stringify({ checksum } satisfies SnapshotTrailer));
  return { lines, checksum };
}

function splitLines(text: string): readonly string[] | null {
  if (text.length === 0) return null;
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  for (const line of lines) {
    if (line.length === 0) return null;
  }
  return lines;
}

function inflateBase64(encoded: string): Buffer | null {
  if (encoded.length % 4 !== 0 || !BASE64_PATTERN.test(encoded)) return null;
  try {
    return inflateRawSync(Buffer.from(encoded, 'base64'), {
      maxOutputLength: METRICS_INDEX_SNAPSHOT_CHUNK_MAX_BYTES,
    });
  } catch {
    return null;
  }
}

function decodeSeriesChunk(
  encoded: string,
): { readonly series: readonly PromqlSeries[]; readonly segments: number } | null {
  const payload = inflateBase64(encoded);
  if (payload === null) return null;
  const decoded = decodeMetricSeriesChunk(payload);
  if (decoded === null) return null;
  return { series: decoded.series, segments: decoded.segments };
}

function decodeRowsChunk(encoded: string): readonly Record<string, unknown>[] | null {
  const payload = inflateBase64(encoded);
  if (payload === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const rows: Record<string, unknown>[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) return null;
    rows.push(entry);
  }
  return rows;
}

function parseBaseHeader(parsed: Record<string, unknown>): SnapshotHeader | null {
  if (parsed['v'] !== METRICS_INDEX_SNAPSHOT_VERSION) return null;
  const revision = parsed['revision'];
  const series = parsed['series'];
  const samples = parsed['samples'];
  const segments = parsed['segments'];
  const chunks = parsed['chunks'];
  if (
    !isCount(revision) ||
    !isCount(series) ||
    !isCount(samples) ||
    !isCount(segments) ||
    !isCount(chunks)
  ) {
    return null;
  }
  return { v: METRICS_INDEX_SNAPSHOT_VERSION, revision, series, samples, segments, chunks };
}

function parseDeltaHeader(parsed: Record<string, unknown>): SnapshotDeltaHeader | null {
  if (parsed['v'] !== METRICS_INDEX_SNAPSHOT_VERSION) return null;
  const revision = parsed['revision'];
  const baseRevision = parsed['baseRevision'];
  const baseChecksum = parsed['baseChecksum'];
  const rows = parsed['rows'];
  const series = parsed['series'];
  const samples = parsed['samples'];
  const chunks = parsed['chunks'];
  if (!isCount(revision) || !isCount(baseRevision) || revision <= baseRevision) return null;
  if (typeof baseChecksum !== 'string' || !CHECKSUM_PATTERN.test(baseChecksum)) return null;
  if (!isCount(rows) || !isCount(series) || !isCount(samples) || !isCount(chunks)) return null;
  return {
    v: METRICS_INDEX_SNAPSHOT_VERSION,
    kind: 'delta',
    revision,
    baseRevision,
    baseChecksum,
    rows,
    series,
    samples,
    chunks,
  };
}

/**
 * Read the body of one document starting after its header line: every line
 * before the checksum trailer is returned parsed and the trailer checksum is
 * verified against the header and body lines.
 */
function readDocumentBody(
  lines: readonly string[],
  start: number,
  headerLine: string,
): { readonly body: readonly Record<string, unknown>[]; readonly checksum: string; readonly next: number } | null {
  let hash = fnv1a(FNV_OFFSET, headerLine);
  const body: Record<string, unknown>[] = [];
  for (let position = start; position < lines.length; position += 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[position]!);
    } catch {
      return null;
    }
    if (!isRecord(parsed)) return null;
    if (Object.hasOwn(parsed, 'checksum')) {
      const checksum = parsed['checksum'];
      if (typeof checksum !== 'string' || checksumHex(hash) !== checksum) return null;
      return { body, checksum, next: position + 1 };
    }
    hash = fnv1a(hash, lines[position]!);
    body.push(parsed);
  }
  return null;
}

function parseBaseDocument(
  header: SnapshotHeader,
  headerLine: string,
  lines: readonly string[],
  start: number,
): { readonly document: BaseDocument; readonly next: number } | null {
  const body = readDocumentBody(lines, start, headerLine);
  if (body === null) return null;
  if (body.body.length !== header.chunks) return null;
  const series: PromqlSeries[] = [];
  let segments = 0;
  let sampleCount = 0;
  for (const entry of body.body) {
    const encoded = entry['c'];
    if (typeof encoded !== 'string') return null;
    const decoded = decodeSeriesChunk(encoded);
    if (decoded === null) return null;
    segments += decoded.segments;
    for (const item of decoded.series) {
      series.push(item);
      sampleCount += item.samples.length;
    }
  }
  if (
    series.length !== header.series ||
    sampleCount !== header.samples ||
    segments !== header.segments
  ) {
    return null;
  }
  return { document: { kind: 'base', header, series, checksum: body.checksum }, next: body.next };
}

function parseDeltaDocument(
  header: SnapshotDeltaHeader,
  headerLine: string,
  lines: readonly string[],
  start: number,
): { readonly document: DeltaDocument; readonly next: number } | null {
  const body = readDocumentBody(lines, start, headerLine);
  if (body === null) return null;
  if (body.body.length !== header.chunks) return null;
  const rows: Record<string, unknown>[] = [];
  for (const entry of body.body) {
    const encoded = entry['r'];
    if (typeof encoded !== 'string') return null;
    const decoded = decodeRowsChunk(encoded);
    if (decoded === null) return null;
    for (const row of decoded) rows.push(row);
  }
  if (rows.length !== header.rows) return null;
  return { document: { kind: 'delta', header, rows, checksum: body.checksum }, next: body.next };
}

function parseDocument(
  lines: readonly string[],
  start: number,
): { readonly document: SnapshotDocument; readonly next: number } | null {
  const headerLine = lines[start]!;
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerLine);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || Object.hasOwn(parsed, 'checksum')) return null;
  if (parsed['kind'] === 'delta') {
    const header = parseDeltaHeader(parsed);
    if (header === null) return null;
    return parseDeltaDocument(header, headerLine, lines, start + 1);
  }
  if (Object.hasOwn(parsed, 'kind')) return null;
  const header = parseBaseHeader(parsed);
  if (header === null) return null;
  return parseBaseDocument(header, headerLine, lines, start + 1);
}

/**
 * Parse a snapshot file into its final index plus chain metadata. A file is a
 * base document followed by zero or more delta documents, each linking the
 * previous document by revision and checksum. Any structural, checksum,
 * count, chain or revision mismatch returns `null` so callers fall back to
 * rebuilding from source rows instead of trusting a stale or corrupt cache.
 */
export function parseMetricsIndexSnapshotChain(
  text: string,
  expectedRevision: number,
): ParsedMetricsIndexSnapshot | null {
  const lines = splitLines(text);
  if (lines === null) return null;
  const first = parseDocument(lines, 0);
  if (first === null || first.document.kind !== 'base') return null;
  let index = new MetricsIndex(first.document.series);
  let revision = first.document.header.revision;
  let checksum = first.document.checksum;
  let documents = 1;
  let position = first.next;
  while (position < lines.length) {
    const next = parseDocument(lines, position);
    if (next === null || next.document.kind !== 'delta') return null;
    const header = next.document.header;
    if (header.baseRevision !== revision || header.baseChecksum !== checksum) return null;
    index.insertRows(next.document.rows);
    if (index.seriesCount !== header.series || index.sampleCount !== header.samples) {
      return null;
    }
    revision = header.revision;
    checksum = next.document.checksum;
    documents += 1;
    position = next.next;
  }
  if (revision !== expectedRevision) return null;
  return { index, revision, checksum, documents };
}

/**
 * Parse a snapshot produced by {@link metricsIndexSnapshotLines} plus any
 * appended delta documents. Returns `null` for any structural, checksum,
 * count, chain or revision mismatch so callers fall back to rebuilding.
 */
export function parseMetricsIndexSnapshot(
  text: string,
  expectedRevision: number,
): MetricsIndex | null {
  return parseMetricsIndexSnapshotChain(text, expectedRevision)?.index ?? null;
}
