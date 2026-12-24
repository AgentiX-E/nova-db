import { MetricsIndex } from './metrics-index.ts';
import type { PromqlLabels, PromqlSample, PromqlSeries } from './promql-eval.ts';

/**
 * On-disk snapshot format version for {@link MetricsIndex}. Bump this whenever
 * the header, series line or trailer layout changes so older snapshots are
 * rejected and rebuilt instead of being misread.
 */
export const METRICS_INDEX_SNAPSHOT_VERSION = 1;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

type SnapshotValue = number | 'NaN' | '+Inf' | '-Inf';

interface SnapshotHeader {
  readonly v: number;
  readonly revision: number;
  readonly series: number;
  readonly samples: number;
}

interface SnapshotSeries {
  readonly l: readonly (readonly [string, string])[];
  readonly s: readonly (readonly [number, SnapshotValue])[];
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

function encodeValue(value: number): SnapshotValue {
  if (Number.isFinite(value)) return value;
  return Number.isNaN(value) ? 'NaN' : value > 0 ? '+Inf' : '-Inf';
}

function decodeValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw === 'NaN') return Number.NaN;
  if (raw === '+Inf') return Number.POSITIVE_INFINITY;
  if (raw === '-Inf') return Number.NEGATIVE_INFINITY;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Serialize an immutable metrics index as NDJSON: a header line, one line per
 * series in canonical label order and a checksum trailer. Non-finite sample
 * values are encoded as strings because JSON turns them into `null`.
 */
export function* metricsIndexSnapshotLines(
  index: MetricsIndex,
  revision: number,
): Generator<string, void, void> {
  if (!Number.isInteger(revision) || revision < 0) {
    throw new RangeError('metrics index snapshot revision must be a non-negative integer');
  }
  const header: SnapshotHeader = {
    v: METRICS_INDEX_SNAPSHOT_VERSION,
    revision,
    series: index.seriesCount,
    samples: index.sampleCount,
  };
  const headerLine = JSON.stringify(header);
  yield headerLine;
  let hash = fnv1a(FNV_OFFSET, headerLine);
  for (const series of index.allSeries()) {
    const labels = Object.entries(series.labels);
    const samples = series.samples.map(
      (sample): readonly [number, SnapshotValue] => [sample.timestampMs, encodeValue(sample.value)],
    );
    const line = JSON.stringify({ l: labels, s: samples } satisfies SnapshotSeries);
    hash = fnv1a(hash, line);
    yield line;
  }
  const trailer: SnapshotTrailer = { checksum: checksumHex(hash) };
  yield JSON.stringify(trailer);
}

function parseLabels(raw: unknown): PromqlLabels | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const labels: Record<string, string> = {};
  for (const pair of raw) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const key: unknown = pair[0];
    const value: unknown = pair[1];
    if (typeof key !== 'string' || key.length === 0 || typeof value !== 'string') return null;
    if (Object.hasOwn(labels, key)) return null;
    labels[key] = value;
  }
  return labels;
}

function parseSamples(raw: unknown): PromqlSample[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const samples: PromqlSample[] = [];
  for (const pair of raw) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const timestamp: unknown = pair[0];
    const encoded: unknown = pair[1];
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null;
    const value = decodeValue(encoded);
    if (value === null) return null;
    samples.push({ timestampMs: timestamp, value });
  }
  return samples;
}

function parseSeriesLine(parsed: Record<string, unknown>): PromqlSeries | null {
  const labels = parseLabels(parsed['l']);
  if (labels === null) return null;
  const samples = parseSamples(parsed['s']);
  if (samples === null) return null;
  return { labels, samples };
}

/**
 * Parse a snapshot produced by {@link metricsIndexSnapshotLines}. Returns
 * `null` for any structural, checksum, count or revision mismatch so callers
 * fall back to rebuilding from source rows instead of trusting a stale or
 * corrupt cache.
 */
export function parseMetricsIndexSnapshot(
  text: string,
  expectedRevision: number,
): MetricsIndex | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  let header: SnapshotHeader | null = null;
  let trailer: SnapshotTrailer | null = null;
  let hash = FNV_OFFSET;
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
      if (!isCount(seriesTotal) || !isCount(samplesTotal)) return null;
      header = {
        v: METRICS_INDEX_SNAPSHOT_VERSION,
        revision: expectedRevision,
        series: seriesTotal,
        samples: samplesTotal,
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
    const entry = parseSeriesLine(parsed);
    if (entry === null) return null;
    hash = fnv1a(hash, line);
    series.push(entry);
    sampleCount += entry.samples.length;
  }
  if (header === null || trailer === null) return null;
  if (series.length !== header.series || sampleCount !== header.samples) return null;
  return new MetricsIndex(series);
}
