import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { NovaError } from './errors.ts';
import {
  decodeMetricSeriesChunk,
  encodeMetricSeriesChunk,
  metricSegmentBlock,
  METRIC_SEGMENT_DURATION_MS,
} from './metric-segments.ts';
import {
  collectSelectors,
  isUniversalNameMatcher,
  SCALAR_AGGREGATIONS,
  seriesIdentity,
  type MetricTimeRange,
  type MetricsIndex,
  type ScalarAggregation,
} from './metrics-index.ts';
import {
  PROMQL_LOOKBACK_MS,
  matcherAccepts,
  type PromqlAggregateExpr,
  type PromqlAggregateOp,
  type PromqlExpr,
  type PromqlSelectorExpr,
} from './promql.ts';
import {
  addToAggregateBucket,
  aggregateValue,
  createAggregateBucket,
  evaluatePromql,
  groupLabels,
  labelsKey,
  sortInstantSamples,
  type AggregateBucket,
  type PromqlInstantSample,
  type PromqlLabels,
  type PromqlQueryBounds,
  type PromqlSample,
  type PromqlSeries,
  type PromqlValue,
} from './promql-eval.ts';
import type { MetricsQuerySource } from './query.ts';

/** On-disk format version of the columnar metric segment table. */
export const METRIC_COLUMNAR_VERSION = 1;

/** Global series ids sharing one columnar series chunk. */
export const METRIC_COLUMNAR_CHUNK_SERIES = 512;

/** Series labels carried by one compressed metadata chunk. */
export const METRIC_COLUMNAR_META_CHUNK_SERIES = 512;

/** Decoded blocks kept in the per-table read cache. */
export const METRIC_COLUMNAR_BLOCK_CACHE = 32;

/** Upper bound for one inflated block or metadata chunk. */
export const METRIC_COLUMNAR_MAX_CHUNK_BYTES = 64 * 1024 * 1024;

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** One block directory entry: a series chunk restricted to one hourly time block. */
export interface MetricColumnarBlockEntry {
  readonly chunk: number;
  readonly hour: number;
  readonly minTs: number;
  readonly maxTs: number;
  readonly offset: number;
  readonly length: number;
  readonly series: number;
  readonly samples: number;
}

/** Encoded columnar files for one tenant/table revision. */
export interface MetricColumnarFiles {
  readonly manifest: string;
  readonly segments: Buffer;
  readonly revision: number;
  readonly series: number;
  readonly samples: number;
  readonly blocks: number;
}

/** Paths and revision expected when opening a columnar table. */
export interface OpenMetricColumnarOptions {
  readonly manifestPath: string;
  readonly segmentsPath: string;
  readonly expectedRevision: number;
}

/** Metadata of one series resolved from the columnar metadata chunks. */
export interface ColumnarSeriesEntry {
  readonly key: string;
  readonly labels: PromqlLabels;
  readonly minTs: number;
  readonly maxTs: number;
  readonly chunk: number;
}

/** Constructor inputs for {@link ColumnarMetricsTable}. */
export interface ColumnarTableInit {
  readonly revision: number;
  readonly series: readonly ColumnarSeriesEntry[];
  readonly blocks: readonly MetricColumnarBlockEntry[];
  readonly sampleCount: number;
  readonly segmentsPath: string;
}

interface ParsedManifest {
  readonly revision: number;
  readonly series: number;
  readonly samples: number;
  readonly bytes: number;
  readonly seriesMeta: readonly string[];
  readonly blocks: readonly MetricColumnarBlockEntry[];
}

interface ParsedMetaEntry {
  readonly labels: PromqlLabels;
  readonly minTs: number;
  readonly maxTs: number;
}

interface DecodedBlock {
  readonly ids: readonly number[];
  readonly series: readonly PromqlSeries[];
}

interface VectorizedAggregate {
  readonly expr: PromqlAggregateExpr;
  readonly selector: PromqlSelectorExpr;
  readonly op: ScalarAggregation;
}

type RawMetaPair = readonly [string, string];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isSafeInteger(value) && value > 0;
}

function isScalarAggregation(op: PromqlAggregateOp): op is ScalarAggregation {
  return (SCALAR_AGGREGATIONS as ReadonlySet<PromqlAggregateOp>).has(op);
}

function compileVectorizedAggregate(expr: PromqlExpr): VectorizedAggregate | null {
  if (expr.kind !== 'aggregate') return null;
  if (expr.param !== null) return null;
  if (!isScalarAggregation(expr.op)) return null;
  const arg = expr.arg;
  if (arg.kind !== 'selector' || arg.rangeMs !== null || arg.at !== null) return null;
  return { expr, selector: arg, op: expr.op };
}

/** Index of the first element of an ascending array that is at least `target`. */
function firstIndexAtLeast(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle]! < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Encode an immutable metrics index into the columnar segment table: one
 * compressed metadata chunk per 512 series labels (lexicographic label order)
 * and one compressed columnar block per (series chunk, hourly time block).
 * Series ids follow `index.allSeries()` canonical order, so blocks list their
 * series in ascending id order and every sample belongs to exactly one block.
 */
export function buildMetricColumnarFiles(index: MetricsIndex, revision: number): MetricColumnarFiles {
  if (!Number.isInteger(revision) || revision < 0) {
    throw new RangeError('metric columnar revision must be a non-negative integer');
  }
  const ordered = index.allSeries();
  const metaChunks: string[] = [];
  for (
    let offset = 0;
    offset < ordered.length;
    offset += METRIC_COLUMNAR_META_CHUNK_SERIES
  ) {
    const entries: Array<{ readonly l: readonly RawMetaPair[]; readonly n: number; readonly x: number }> = [];
    const chunk = ordered.slice(offset, offset + METRIC_COLUMNAR_META_CHUNK_SERIES);
    for (const series of chunk) {
      const keys = Object.keys(series.labels).sort();
      if (keys.length === 0) throw new RangeError('metric series requires at least one label');
      if (series.samples.length === 0) throw new RangeError('metric series requires at least one sample');
      const first = series.samples[0]!.timestampMs;
      const last = series.samples[series.samples.length - 1]!.timestampMs;
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) {
        throw new RangeError('metric series timestamps must be safe integers');
      }
      entries.push({
        l: keys.map((key): RawMetaPair => [key, series.labels[key]!]),
        n: first,
        x: last,
      });
    }
    metaChunks.push(deflateRawSync(Buffer.from(JSON.stringify(entries), 'utf8')).toString('base64'));
  }
  const segments: Buffer[] = [];
  const blockIndex: Array<readonly [number, number, number, number, number, number, number, number]> = [];
  let byteLength = 0;
  let totalSamples = 0;
  let seriesBase = 0;
  while (seriesBase < ordered.length) {
    const chunk = Math.floor(seriesBase / METRIC_COLUMNAR_CHUNK_SERIES);
    const chunkEnd = Math.min(ordered.length, (chunk + 1) * METRIC_COLUMNAR_CHUNK_SERIES);
    const byHour = new Map<number, PromqlSeries[]>();
    for (let id = seriesBase; id < chunkEnd; id += 1) {
      const series = ordered[id]!;
      const samples = series.samples;
      let position = 0;
      while (position < samples.length) {
        const hour = metricSegmentBlock(samples[position]!.timestampMs);
        let end = position + 1;
        while (end < samples.length && metricSegmentBlock(samples[end]!.timestampMs) === hour) end += 1;
        let bucket = byHour.get(hour);
        if (bucket === undefined) {
          bucket = [];
          byHour.set(hour, bucket);
        }
        bucket.push({ labels: series.labels, samples: samples.slice(position, end) });
        position = end;
      }
    }
    for (const [hour, bucket] of [...byHour.entries()].sort((left, right) => left[0] - right[0])) {
      const compressed = deflateRawSync(encodeMetricSeriesChunk(bucket));
      let minTs = Number.POSITIVE_INFINITY;
      let maxTs = Number.NEGATIVE_INFINITY;
      let samplesInBlock = 0;
      for (const item of bucket) {
        const first = item.samples[0]!.timestampMs;
        const last = item.samples[item.samples.length - 1]!.timestampMs;
        if (first < minTs) minTs = first;
        if (last > maxTs) maxTs = last;
        samplesInBlock += item.samples.length;
      }
      blockIndex.push([
        chunk,
        hour,
        minTs,
        maxTs,
        byteLength,
        compressed.length,
        bucket.length,
        samplesInBlock,
      ]);
      segments.push(compressed);
      byteLength += compressed.length;
      totalSamples += samplesInBlock;
    }
    seriesBase = chunkEnd;
  }
  const manifest = JSON.stringify({
    v: METRIC_COLUMNAR_VERSION,
    revision,
    series: ordered.length,
    samples: totalSamples,
    blocks: blockIndex.length,
    bytes: byteLength,
    chunks: metaChunks.length,
    seriesMeta: metaChunks,
    blockIndex,
  });
  return {
    manifest,
    segments: Buffer.concat(segments),
    revision,
    series: ordered.length,
    samples: totalSamples,
    blocks: blockIndex.length,
  };
}

function parseManifestEntry(raw: unknown, seriesTotal: number): MetricColumnarBlockEntry | null {
  if (!Array.isArray(raw) || raw.length !== 8) return null;
  const [chunk, hour, minTs, maxTs, offset, length, count, samplesInBlock] = raw as readonly unknown[];
  if (!isNonNegativeInteger(chunk) || !isSafeInteger(hour)) return null;
  if (!isSafeInteger(minTs) || !isSafeInteger(maxTs)) return null;
  if (!isNonNegativeInteger(offset) || !isPositiveInteger(length)) return null;
  if (!isPositiveInteger(count) || !isPositiveInteger(samplesInBlock)) return null;
  if (count > METRIC_COLUMNAR_CHUNK_SERIES || samplesInBlock < count) return null;
  if (minTs > maxTs) return null;
  const hourStart = hour * METRIC_SEGMENT_DURATION_MS;
  const hourEnd = hourStart + METRIC_SEGMENT_DURATION_MS;
  if (!Number.isSafeInteger(hourStart) || !Number.isSafeInteger(hourEnd)) return null;
  if (minTs < hourStart || maxTs >= hourEnd) return null;
  if (chunk >= Math.ceil(seriesTotal / METRIC_COLUMNAR_CHUNK_SERIES)) return null;
  return { chunk, hour, minTs, maxTs, offset, length, series: count, samples: samplesInBlock };
}

function parseManifest(parsed: unknown, expectedRevision: number): ParsedManifest | null {
  if (!isRecord(parsed)) return null;
  if (parsed['v'] !== METRIC_COLUMNAR_VERSION) return null;
  const revision = parsed['revision'];
  const series = parsed['series'];
  const samples = parsed['samples'];
  const blocks = parsed['blocks'];
  const bytes = parsed['bytes'];
  const chunks = parsed['chunks'];
  if (!isNonNegativeInteger(revision) || revision !== expectedRevision) return null;
  if (
    !isNonNegativeInteger(series) ||
    !isNonNegativeInteger(samples) ||
    !isNonNegativeInteger(blocks) ||
    !isNonNegativeInteger(bytes) ||
    !isNonNegativeInteger(chunks)
  ) {
    return null;
  }
  if (chunks !== Math.ceil(series / METRIC_COLUMNAR_META_CHUNK_SERIES)) return null;
  const rawMeta = parsed['seriesMeta'];
  if (!Array.isArray(rawMeta) || rawMeta.length !== chunks) return null;
  const seriesMeta: string[] = [];
  for (const item of rawMeta) {
    if (typeof item !== 'string' || item.length % 4 !== 0 || !BASE64_PATTERN.test(item)) return null;
    seriesMeta.push(item);
  }
  const rawIndex = parsed['blockIndex'];
  if (!Array.isArray(rawIndex) || rawIndex.length !== blocks) return null;
  const blockIndex: MetricColumnarBlockEntry[] = [];
  let expectedOffset = 0;
  let totalSamples = 0;
  let previousChunk = -1;
  let previousHour = 0;
  for (const raw of rawIndex) {
    const entry = parseManifestEntry(raw, series);
    if (entry === null) return null;
    if (entry.chunk < previousChunk) return null;
    if (entry.chunk === previousChunk && entry.hour <= previousHour) return null;
    if (entry.offset !== expectedOffset) return null;
    if (!Number.isSafeInteger(expectedOffset + entry.length)) return null;
    expectedOffset += entry.length;
    if (!Number.isSafeInteger(totalSamples + entry.samples)) return null;
    totalSamples += entry.samples;
    previousChunk = entry.chunk;
    previousHour = entry.hour;
    blockIndex.push(entry);
  }
  if (expectedOffset !== bytes || totalSamples !== samples) return null;
  return { revision, series, samples, bytes, seriesMeta, blocks: blockIndex };
}

function parseMetaEntry(raw: unknown): ParsedMetaEntry | null {
  if (!isRecord(raw)) return null;
  const pairs = raw['l'];
  const minTs = raw['n'];
  const maxTs = raw['x'];
  if (!Array.isArray(pairs) || pairs.length === 0) return null;
  if (!isSafeInteger(minTs) || !isSafeInteger(maxTs) || minTs > maxTs) return null;
  const labels: Record<string, string> = {};
  let previousKey: string | null = null;
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const key = pair[0];
    const value = pair[1];
    if (typeof key !== 'string' || key.length === 0 || typeof value !== 'string') return null;
    if (previousKey !== null && previousKey >= key) return null;
    labels[key] = value;
    previousKey = key;
  }
  return { labels, minTs, maxTs };
}

function parseSeriesMeta(
  encoded: readonly string[],
  expectedSeries: number,
): readonly ColumnarSeriesEntry[] | null {
  const out: ColumnarSeriesEntry[] = [];
  const keysSeen = new Set<string>();
  for (let chunkIndex = 0; chunkIndex < encoded.length; chunkIndex += 1) {
    let payload: Buffer;
    try {
      payload = inflateRawSync(Buffer.from(encoded[chunkIndex]!, 'base64'), {
        maxOutputLength: METRIC_COLUMNAR_MAX_CHUNK_BYTES,
      });
    } catch {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload.toString('utf8'));
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    const start = chunkIndex * METRIC_COLUMNAR_META_CHUNK_SERIES;
    const expected = Math.min(METRIC_COLUMNAR_META_CHUNK_SERIES, expectedSeries - start);
    if (parsed.length !== expected) return null;
    for (const raw of parsed) {
      const entry = parseMetaEntry(raw);
      if (entry === null) return null;
      const key = seriesIdentity(entry.labels);
      if (keysSeen.has(key)) return null;
      keysSeen.add(key);
      out.push({
        key,
        labels: entry.labels,
        minTs: entry.minTs,
        maxTs: entry.maxTs,
        chunk: Math.floor(out.length / METRIC_COLUMNAR_CHUNK_SERIES),
      });
    }
  }
  return out;
}

/**
 * Open a columnar segment table when its manifest is structurally valid, its
 * segments file matches the recorded byte length and its metadata decodes
 * cleanly at `expectedRevision`. Sample blocks are read lazily per query, so
 * opening costs metadata only; any header, directory, metadata or size
 * mismatch returns `null` so callers fall back to snapshots or rebuilds.
 */
export function openMetricColumnarTable(options: OpenMetricColumnarOptions): ColumnarMetricsTable | null {
  let text: string;
  try {
    text = readFileSync(options.manifestPath, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const manifest = parseManifest(parsed, options.expectedRevision);
  if (manifest === null) return null;
  let size: number;
  try {
    const stat = statSync(options.segmentsPath);
    if (!stat.isFile()) return null;
    size = stat.size;
  } catch {
    return null;
  }
  if (size !== manifest.bytes) return null;
  const series = parseSeriesMeta(manifest.seriesMeta, manifest.series);
  if (series === null) return null;
  return new ColumnarMetricsTable({
    revision: manifest.revision,
    series,
    blocks: manifest.blocks,
    sampleCount: manifest.samples,
    segmentsPath: options.segmentsPath,
  });
}

/**
 * On-disk columnar metrics table. Series labels and hourly time ranges are
 * indexed in memory; sample blocks stay on disk and are read, decompressed and
 * validated only when a query touches them. Aggregations over a single instant
 * selector run vectorized over decoded columns without materializing series
 * objects, while every other expression falls back to the shared evaluator.
 */
export class ColumnarMetricsTable implements MetricsQuerySource {
  readonly #revision: number;
  readonly #series: readonly ColumnarSeriesEntry[];
  readonly #blocks: readonly MetricColumnarBlockEntry[];
  readonly #sampleCount: number;
  readonly #segmentsPath: string;
  readonly #postings = new Map<string, Map<string, number | number[]>>();
  readonly #allIndices: readonly number[];
  readonly #idByKey = new Map<string, number>();
  readonly #blockCache = new Map<number, DecodedBlock>();
  #blockReads = 0;
  #corrupt = false;

  constructor(init: ColumnarTableInit) {
    this.#revision = init.revision;
    this.#series = init.series;
    this.#blocks = init.blocks;
    this.#sampleCount = init.sampleCount;
    this.#segmentsPath = init.segmentsPath;
    this.#allIndices = init.series.map((_, index) => index);
    for (let id = 0; id < init.series.length; id += 1) {
      const entry = init.series[id]!;
      this.#idByKey.set(entry.key, id);
      for (const name of Object.keys(entry.labels)) {
        let values = this.#postings.get(name);
        if (values === undefined) {
          values = new Map<string, number | number[]>();
          this.#postings.set(name, values);
        }
        const value = entry.labels[name]!;
        const list = values.get(value);
        if (list === undefined) values.set(value, id);
        else if (typeof list === 'number') values.set(value, [list, id]);
        else list.push(id);
      }
    }
  }

  get revision(): number {
    return this.#revision;
  }

  get seriesCount(): number {
    return this.#series.length;
  }

  get sampleCount(): number {
    return this.#sampleCount;
  }

  /** Number of block reads served from disk so far (cache misses). */
  get blockReads(): number {
    return this.#blockReads;
  }

  /** Decoded blocks currently held in the read cache. */
  get cachedBlocks(): number {
    return this.#blockCache.size;
  }

  /** True once a block read failed validation or I/O. */
  get corrupt(): boolean {
    return this.#corrupt;
  }

  /** True when `query` evaluates this expression over columns directly. */
  canEvaluateDirectly(expr: PromqlExpr): boolean {
    return compileVectorizedAggregate(expr) !== null;
  }

  /**
   * Evaluate `expr` at `evalTimeMs`. Single-selector scalar aggregations read
   * only the blocks intersecting the instant lookback window and aggregate the
   * decoded columns in canonical series order; everything else loads the
   * candidate series and defers to the shared evaluator for exact parity.
   */
  query(
    expr: PromqlExpr,
    evalTimeMs: number,
    bounds: PromqlQueryBounds = { startMs: evalTimeMs, endMs: evalTimeMs },
  ): PromqlValue {
    const compiled = compileVectorizedAggregate(expr);
    if (compiled !== null) return this.#evaluateVectorizedAggregate(compiled, evalTimeMs);
    return evaluatePromql(expr, this.candidates(expr), evalTimeMs, bounds);
  }

  /**
   * Union of series matching any selector with every sample in `range` (or the
   * complete series when no range is given). Blocks that cannot contain a
   * matching series or that fall outside the hourly range are never read.
   */
  matchAny(
    selectors: readonly PromqlSelectorExpr[],
    range?: MetricTimeRange,
  ): readonly PromqlSeries[] {
    return this.#collectSeries(this.#unionIndices(selectors), range ?? null);
  }

  /** Narrow an expression to the union of every selector it contains. */
  candidates(expr: PromqlExpr): readonly PromqlSeries[] {
    const selectors: PromqlSelectorExpr[] = [];
    collectSelectors(expr, selectors);
    return this.matchAny(selectors);
  }

  #matchIndices(selector: PromqlSelectorExpr): readonly number[] {
    let candidate: number | readonly number[] | null = null;
    let equalityCount = 0;
    let needsFiltering = false;
    for (const matcher of selector.matchers) {
      if (isUniversalNameMatcher(matcher)) continue;
      if (matcher.op === '=' && matcher.value !== '') equalityCount += 1;
      else needsFiltering = true;
      if (matcher.op !== '=' || matcher.value === '') continue;
      const list = this.#postings.get(matcher.name)?.get(matcher.value);
      if (list === undefined) return [];
      if (candidate === null || postingCount(list) < postingCount(candidate)) candidate = list;
    }
    if (!needsFiltering && equalityCount === 1) {
      return typeof candidate === 'number'
        ? [candidate]
        : (candidate as readonly number[]);
    }
    const base: readonly number[] =
      candidate === null
        ? this.#allIndices
        : typeof candidate === 'number'
          ? [candidate]
          : candidate;
    const out: number[] = [];
    for (const index of base) {
      const labels = this.#series[index]!.labels;
      let accepted = true;
      for (const matcher of selector.matchers) {
        if (isUniversalNameMatcher(matcher)) continue;
        if (!matcherAccepts(matcher, labels[matcher.name] ?? '')) {
          accepted = false;
          break;
        }
      }
      if (accepted) out.push(index);
    }
    if (candidate === null && out.length === this.#series.length) return this.#allIndices;
    return out;
  }

  #unionIndices(selectors: readonly PromqlSelectorExpr[]): readonly number[] {
    if (selectors.length === 0) return this.#allIndices;
    const chosen = new Set<number>();
    for (const selector of selectors) {
      for (const index of this.#matchIndices(selector)) chosen.add(index);
    }
    return [...chosen].sort((left, right) => left - right);
  }

  #chunkMatches(indices: readonly number[], chunk: number): boolean {
    const first = firstIndexAtLeast(indices, chunk * METRIC_COLUMNAR_CHUNK_SERIES);
    if (first >= indices.length) return false;
    return indices[first]! < (chunk + 1) * METRIC_COLUMNAR_CHUNK_SERIES;
  }

  #corruptError(detail: string): NovaError {
    return new NovaError('E_MONITOR_COLUMNAR_CORRUPT', detail);
  }

  #readPayload(offset: number, length: number): Buffer {
    let fd: number;
    try {
      fd = openSync(this.#segmentsPath, 'r');
    } catch {
      throw this.#corruptError(`segment file could not be opened for block at offset ${offset}`);
    }
    try {
      const payload = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const count = readSync(fd, payload, read, length - read, offset + read);
        if (count <= 0) {
          throw this.#corruptError(`block at offset ${offset} is truncated`);
        }
        read += count;
      }
      return payload;
    } finally {
      closeSync(fd);
    }
  }

  #validateBlock(entry: MetricColumnarBlockEntry, decoded: NonNullable<ReturnType<typeof decodeMetricSeriesChunk>>): DecodedBlock {
    if (decoded.series.length !== entry.series) {
      throw this.#corruptError(`block at offset ${entry.offset} series count does not match its directory entry`);
    }
    const hourStart = entry.hour * METRIC_SEGMENT_DURATION_MS;
    const hourEnd = hourStart + METRIC_SEGMENT_DURATION_MS;
    const ids: number[] = new Array(decoded.series.length);
    let previousId = -1;
    let samplesTotal = 0;
    for (let index = 0; index < decoded.series.length; index += 1) {
      const item = decoded.series[index]!;
      const id = this.#idByKey.get(seriesIdentity(item.labels));
      if (id === undefined) {
        throw this.#corruptError(`block at offset ${entry.offset} carries a series missing from the metadata`);
      }
      if (id <= previousId) {
        throw this.#corruptError(`block at offset ${entry.offset} series are not in ascending id order`);
      }
      if (Math.floor(id / METRIC_COLUMNAR_CHUNK_SERIES) !== entry.chunk) {
        throw this.#corruptError(`block at offset ${entry.offset} series ${id} is outside chunk ${entry.chunk}`);
      }
      const first = item.samples[0]!.timestampMs;
      const last = item.samples[item.samples.length - 1]!.timestampMs;
      if (first < hourStart || last >= hourEnd) {
        throw this.#corruptError(`block at offset ${entry.offset} samples fall outside hour ${entry.hour}`);
      }
      if (first < entry.minTs || last > entry.maxTs) {
        throw this.#corruptError(`block at offset ${entry.offset} samples fall outside its declared range`);
      }
      samplesTotal += item.samples.length;
      ids[index] = id;
      previousId = id;
    }
    if (samplesTotal !== entry.samples) {
      throw this.#corruptError(`block at offset ${entry.offset} sample count does not match its directory entry`);
    }
    return { ids, series: decoded.series };
  }

  #decodeBlock(entry: MetricColumnarBlockEntry): DecodedBlock {
    const payload = this.#readPayload(entry.offset, entry.length);
    let inflated: Buffer;
    try {
      inflated = inflateRawSync(payload, { maxOutputLength: METRIC_COLUMNAR_MAX_CHUNK_BYTES });
    } catch {
      throw this.#corruptError(`block at offset ${entry.offset} is not valid deflate data`);
    }
    const decoded = decodeMetricSeriesChunk(inflated);
    if (decoded === null) {
      throw this.#corruptError(`block at offset ${entry.offset} is not a valid series chunk`);
    }
    return this.#validateBlock(entry, decoded);
  }

  #readBlock(entry: MetricColumnarBlockEntry): DecodedBlock {
    const cached = this.#blockCache.get(entry.offset);
    if (cached !== undefined) return cached;
    try {
      const block = this.#decodeBlock(entry);
      if (this.#blockCache.size >= METRIC_COLUMNAR_BLOCK_CACHE) {
        this.#blockCache.delete(this.#blockCache.keys().next().value!);
      }
      this.#blockCache.set(entry.offset, block);
      this.#blockReads += 1;
      return block;
    } catch (error) {
      this.#corrupt = true;
      throw error;
    }
  }

  #collectSeries(
    indices: readonly number[],
    range: MetricTimeRange | null,
  ): readonly PromqlSeries[] {
    if (indices.length === 0) return [];
    const wanted = new Set<number>(indices);
    const byId = new Map<number, PromqlSample[]>();
    let startHour = Number.NEGATIVE_INFINITY;
    let endHour = Number.POSITIVE_INFINITY;
    if (range !== null) {
      if (range.startMs !== Number.NEGATIVE_INFINITY) {
        startHour = metricSegmentBlock(Math.floor(range.startMs));
      }
      if (range.endMs !== Number.POSITIVE_INFINITY) {
        endHour = metricSegmentBlock(Math.floor(range.endMs));
      }
    }
    for (const block of this.#blocks) {
      if (block.hour < startHour || block.hour > endHour) continue;
      if (!this.#chunkMatches(indices, block.chunk)) continue;
      const decoded = this.#readBlock(block);
      for (let position = 0; position < decoded.ids.length; position += 1) {
        const id = decoded.ids[position]!;
        if (!wanted.has(id)) continue;
        const samples = decoded.series[position]!.samples;
        let target = byId.get(id);
        if (range === null) {
          if (target === undefined) {
            target = [];
            byId.set(id, target);
          }
          for (const sample of samples) target.push(sample);
        } else {
          for (const sample of samples) {
            if (sample.timestampMs >= range.startMs && sample.timestampMs <= range.endMs) {
              if (target === undefined) {
                target = [];
                byId.set(id, target);
              }
              target.push(sample);
            }
          }
        }
      }
    }
    const out: PromqlSeries[] = [];
    for (const id of indices) {
      const samples = byId.get(id);
      if (samples === undefined) continue;
      out.push({ labels: this.#series[id]!.labels, samples });
    }
    return out;
  }

  #evaluateVectorizedAggregate(
    compiled: VectorizedAggregate,
    evalTimeMs: number,
  ): PromqlValue {
    const { expr, selector, op } = compiled;
    const endMs = evalTimeMs - selector.offsetMs;
    const minMs = endMs - PROMQL_LOOKBACK_MS;
    const indices = this.#matchIndices(selector);
    if (indices.length === 0) return { kind: 'vector', samples: [] };
    const timestamps = new Float64Array(indices.length).fill(Number.NEGATIVE_INFINITY);
    const values = new Float64Array(indices.length);
    const startHour = metricSegmentBlock(Math.floor(minMs) + 1);
    const endHour = metricSegmentBlock(Math.floor(endMs));
    for (const block of this.#blocks) {
      if (block.hour < startHour || block.hour > endHour) continue;
      if (!this.#chunkMatches(indices, block.chunk)) continue;
      const decoded = this.#readBlock(block);
      let cursor = firstIndexAtLeast(indices, decoded.ids[0]!);
      for (let position = 0; position < decoded.ids.length; position += 1) {
        const id = decoded.ids[position]!;
        while (cursor < indices.length && indices[cursor]! < id) cursor += 1;
        if (cursor >= indices.length) break;
        if (indices[cursor] !== id) continue;
        const samples = decoded.series[position]!.samples;
        let latest: PromqlSample | null = null;
        for (let index = samples.length - 1; index >= 0; index -= 1) {
          const sample = samples[index]!;
          if (sample.timestampMs <= endMs) {
            latest = sample;
            break;
          }
        }
        if (latest === null || latest.timestampMs <= minMs) continue;
        timestamps[cursor] = latest.timestampMs;
        values[cursor] = latest.value;
      }
    }
    const buckets = new Map<string, AggregateBucket>();
    for (let position = 0; position < indices.length; position += 1) {
      if (timestamps[position] === Number.NEGATIVE_INFINITY) continue;
      const entry = this.#series[indices[position]!]!;
      const grouped = groupLabels(entry.labels, expr.grouping);
      const key = labelsKey(grouped);
      const bucket = buckets.get(key);
      if (bucket === undefined) {
        buckets.set(key, createAggregateBucket(grouped, values[position]!));
      } else {
        addToAggregateBucket(bucket, values[position]!);
      }
    }
    const out: PromqlInstantSample[] = [];
    for (const bucket of buckets.values()) {
      out.push({ labels: bucket.labels, value: aggregateValue(op, bucket, 0) });
    }
    return { kind: 'vector', samples: sortInstantSamples(out) };
  }
}

function postingCount(posting: number | readonly number[]): number {
  return typeof posting === 'number' ? 1 : posting.length;
}
