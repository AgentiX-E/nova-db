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
 * and rebuilt instead of being misread.
 */
export const METRICS_INDEX_SNAPSHOT_VERSION = 2;

/** Series encoded into one compressed columnar chunk. */
export const METRICS_INDEX_SNAPSHOT_CHUNK_SERIES = 512;

/** Upper bound for one inflated chunk, protecting loads from corrupt sizes. */
export const METRICS_INDEX_SNAPSHOT_CHUNK_MAX_BYTES = 64 * 1024 * 1024;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

interface SnapshotHeader {
  readonly v: number;
  readonly revision: number;
  readonly series: number;
  readonly samples: number;
  readonly segments: number;
  readonly chunks: number;
}

interface SnapshotChunk {
  readonly c: string;
}

interface SnapshotTrailer {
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
 */
export function* metricsIndexSnapshotLines(
  index: MetricsIndex,
  revision: number,
): Generator<string, void, void> {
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
  const trailer: SnapshotTrailer = { checksum: checksumHex(hash) };
  yield JSON.stringify(trailer);
}

function decodeChunk(
  encoded: string,
): { readonly series: PromqlSeries[]; readonly segments: number } | null {
  if (encoded.length % 4 !== 0 || !BASE64_PATTERN.test(encoded)) return null;
  let payload: Buffer;
  try {
    payload = inflateRawSync(Buffer.from(encoded, 'base64'), {
      maxOutputLength: METRICS_INDEX_SNAPSHOT_CHUNK_MAX_BYTES,
    });
  } catch {
    return null;
  }
  const decoded = decodeMetricSeriesChunk(payload);
  if (decoded === null) return null;
  return { series: decoded.series, segments: decoded.segments };
}

/**
 * Parse a snapshot produced by {@link metricsIndexSnapshotLines}. Returns
 * `null` for any structural, checksum, count, chunk or revision mismatch so
 * callers fall back to rebuilding from source rows instead of trusting a stale
 * or corrupt cache.
 */
export function parseMetricsIndexSnapshot(
  text: string,
  expectedRevision: number,
): MetricsIndex | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  let header: SnapshotHeader | null = null;
  let trailer: SnapshotTrailer | null = null;
  let hash = FNV_OFFSET;
  let chunkCount = 0;
  let segmentCount = 0;
  let sampleCount = 0;
  const series: PromqlSeries[] = [];
  let position = 0;
  while (position < text.length) {
    const newline = text.indexOf('\n', position);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(position, end);
    position = newline === -1 ? text.length : newline + 1;
    if (line.length === 0) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    if (header === null) {
      if (!isRecord(parsed)) return null;
      if (parsed['v'] !== METRICS_INDEX_SNAPSHOT_VERSION) return null;
      if (parsed['revision'] !== expectedRevision) return null;
      const seriesTotal = parsed['series'];
      const samplesTotal = parsed['samples'];
      const segmentsTotal = parsed['segments'];
      const chunksTotal = parsed['chunks'];
      if (
        !isCount(seriesTotal) ||
        !isCount(samplesTotal) ||
        !isCount(segmentsTotal) ||
        !isCount(chunksTotal)
      ) {
        return null;
      }
      header = {
        v: METRICS_INDEX_SNAPSHOT_VERSION,
        revision: expectedRevision,
        series: seriesTotal,
        samples: samplesTotal,
        segments: segmentsTotal,
        chunks: chunksTotal,
      };
      hash = fnv1a(FNV_OFFSET, line);
      continue;
    }
    if (trailer !== null) return null;
    if (isRecord(parsed) && Object.hasOwn(parsed, 'checksum')) {
      const checksum = parsed['checksum'];
      if (typeof checksum !== 'string' || checksumHex(hash) !== checksum) return null;
      trailer = { checksum };
      continue;
    }
    if (!isRecord(parsed)) return null;
    const encoded = parsed['c'];
    if (typeof encoded !== 'string') return null;
    if (chunkCount >= header.chunks) return null;
    const decoded = decodeChunk(encoded);
    if (decoded === null) return null;
    hash = fnv1a(hash, line);
    chunkCount += 1;
    segmentCount += decoded.segments;
    for (const entry of decoded.series) {
      series.push(entry);
      sampleCount += entry.samples.length;
    }
  }
  if (header === null || trailer === null) return null;
  if (
    series.length !== header.series ||
    sampleCount !== header.samples ||
    segmentCount !== header.segments ||
    chunkCount !== header.chunks
  ) {
    return null;
  }
  return new MetricsIndex(series);
}
