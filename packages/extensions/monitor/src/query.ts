import { NovaError } from './errors.ts';
import type { MetricTimeRange } from './metrics-index.ts';
import {
  PROMQL_MAX_RANGE_POINTS,
  badPromql,
  parsePromql,
  parsePromqlDuration,
  selectorMatches,
  type PromqlExpr,
  type PromqlSelectorExpr,
} from './promql.ts';
import {
  compareText,
  evaluatePromql,
  formatPromqlValue,
  labelsKey,
  promqlTimestampSeconds,
  rowsToPromqlSeries,
  type PromqlInstantSample,
  type PromqlLabels,
  type PromqlQueryBounds,
  type PromqlSeries,
  type PromqlValue,
} from './promql-eval.ts';

/**
 * Read-side query surface shared by the in-memory metrics index and the
 * on-disk columnar segment table, so query endpoints work identically over
 * either source.
 */
export interface MetricsQuerySource {
  canEvaluateDirectly(expr: PromqlExpr): boolean;
  query(expr: PromqlExpr, evalTimeMs: number, bounds?: PromqlQueryBounds): PromqlValue;
  matchAny(
    selectors: readonly PromqlSelectorExpr[],
    range?: MetricTimeRange,
  ): readonly PromqlSeries[];
  candidates(expr: PromqlExpr): readonly PromqlSeries[];
}

export interface PromqlApiReply {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export type PromqlEndpoint =
  | { readonly kind: 'query' }
  | { readonly kind: 'query_range' }
  | { readonly kind: 'labels' }
  | { readonly kind: 'label_values'; readonly name: string }
  | { readonly kind: 'series' };

type Params = ReadonlyMap<string, readonly string[]>;

const NUMERIC_TIME = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const RFC3339_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function successReply(data: unknown): PromqlApiReply {
  return {
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ status: 'success', data }),
  };
}

function errorReply(detail: string): PromqlApiReply {
  return {
    status: 400,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ status: 'error', errorType: 'bad_data', error: detail }),
  };
}

function collectParams(url: URL, body: unknown): Params {
  const params = new Map<string, string[]>();
  const add = (name: string, value: string): void => {
    const existing = params.get(name);
    if (existing === undefined) params.set(name, [value]);
    else existing.push(value);
  };
  for (const [name, value] of url.searchParams) add(name, value);
  if (body !== undefined) {
    if (typeof body !== 'object' || body === null || Array.isArray(body) || body instanceof Uint8Array) {
      throw badPromql('POST body must be form fields');
    }
    for (const [name, value] of Object.entries(body as Record<string, unknown>)) {
      if (typeof value !== 'string') throw badPromql(`POST field "${name}" must be a string`);
      add(name, value);
    }
  }
  return params;
}

function checkAllowed(params: Params, allowed: readonly string[]): void {
  for (const name of params.keys()) {
    if (!allowed.includes(name)) throw badPromql(`query parameter "${name}" is not supported`);
  }
}

function paramOne(params: Params, name: string): string | undefined {
  const values = params.get(name);
  if (values === undefined) return undefined;
  return values[0]!;
}

function requireParam(params: Params, name: string): string {
  const value = paramOne(params, name);
  if (value === undefined) throw badPromql(`query parameter "${name}" is required`);
  return value;
}

function paramMany(params: Params, name: string): readonly string[] {
  return params.get(name) ?? [];
}

function parseTimeParam(raw: string, field: string): number {
  if (NUMERIC_TIME.test(raw)) {
    const seconds = Number(raw);
    const milliseconds = Math.round(seconds * 1000);
    if (!Number.isFinite(milliseconds)) throw badPromql(`${field} is not a valid timestamp`);
    return milliseconds;
  }
  if (RFC3339_TIME.test(raw)) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw badPromql(`${field} must be an RFC3339 timestamp or Unix seconds`);
}

function parseStepParam(raw: string): number {
  let milliseconds: number;
  if (NUMERIC_TIME.test(raw)) {
    const seconds = Number(raw);
    milliseconds = Math.round(seconds * 1000);
    if (!Number.isFinite(milliseconds)) throw badPromql('step is not a valid duration');
  } else {
    milliseconds = parsePromqlDuration(raw);
  }
  if (milliseconds <= 0) throw badPromql('step must be greater than zero');
  return milliseconds;
}

function validateTimeout(params: Params): void {
  const raw = paramOne(params, 'timeout');
  if (raw === undefined) return;
  if (parsePromqlDuration(raw) <= 0) throw badPromql('timeout must be greater than zero');
}

function metricObject(labels: PromqlLabels): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(labels).sort()) out[key] = labels[key]!;
  return out;
}

function formatVector(
  samples: readonly PromqlInstantSample[],
  evaluationMs: number,
): readonly Record<string, unknown>[] {
  const timestamp = promqlTimestampSeconds(evaluationMs);
  return samples.map((sample) => ({
    metric: metricObject(sample.labels),
    value: [timestamp, formatPromqlValue(sample.value)],
  }));
}

function formatMatrix(
  series: readonly PromqlSeries[],
): readonly Record<string, unknown>[] {
  return series.map((entry) => ({
    metric: metricObject(entry.labels),
    values: entry.samples.map((sample) => [
      promqlTimestampSeconds(sample.timestampMs),
      formatPromqlValue(sample.value),
    ]),
  }));
}

type LoadIndex = () => MetricsQuerySource | null;

function loadSeries(
  loadRows: () => readonly Readonly<Record<string, unknown>>[],
  loadIndex: LoadIndex | undefined,
  select: (index: MetricsQuerySource) => readonly PromqlSeries[],
): readonly PromqlSeries[] {
  const index = loadIndex?.() ?? null;
  if (index === null) return rowsToPromqlSeries(loadRows());
  return select(index);
}

function handleInstantQuery(
  params: Params,
  loadRows: () => readonly Readonly<Record<string, unknown>>[],
  nowMs: number,
  loadIndex?: LoadIndex,
): PromqlApiReply {
  checkAllowed(params, ['query', 'time', 'timeout']);
  const expr: PromqlExpr = parsePromql(requireParam(params, 'query'));
  const timeRaw = paramOne(params, 'time');
  const evaluationMs = timeRaw === undefined ? nowMs : parseTimeParam(timeRaw, 'time');
  validateTimeout(params);
  const index = loadIndex?.() ?? null;
  const value =
    index === null
      ? evaluatePromql(expr, rowsToPromqlSeries(loadRows()), evaluationMs)
      : index.query(expr, evaluationMs);
  if (value.kind === 'scalar') {
    return successReply({
      resultType: 'scalar',
      result: [promqlTimestampSeconds(evaluationMs), formatPromqlValue(value.value)],
    });
  }
  if (value.kind === 'vector') {
    return successReply({ resultType: 'vector', result: formatVector(value.samples, evaluationMs) });
  }
  return successReply({ resultType: 'matrix', result: formatMatrix(value.series) });
}

interface RangeBucket {
  readonly labels: PromqlLabels;
  readonly values: Array<readonly [number, string]>;
}

function appendRangePoint(
  buckets: Map<string, RangeBucket>,
  labels: PromqlLabels,
  timestampMs: number,
  value: number,
): void {
  const key = labelsKey(labels);
  let bucket = buckets.get(key);
  if (bucket === undefined) {
    bucket = { labels, values: [] };
    buckets.set(key, bucket);
  }
  bucket.values.push([promqlTimestampSeconds(timestampMs), formatPromqlValue(value)]);
}

function appendRangeResult(
  buckets: Map<string, RangeBucket>,
  value: PromqlValue,
  timestampMs: number,
): void {
  if (value.kind === 'matrix') {
    throw badPromql('range query expression must be a scalar or instant vector');
  }
  if (value.kind === 'scalar') {
    appendRangePoint(buckets, {}, timestampMs, value.value);
    return;
  }
  for (const sample of value.samples) {
    appendRangePoint(buckets, sample.labels, timestampMs, sample.value);
  }
}

function handleRangeQuery(
  params: Params,
  loadRows: () => readonly Readonly<Record<string, unknown>>[],
  loadIndex?: LoadIndex,
): PromqlApiReply {
  checkAllowed(params, ['query', 'start', 'end', 'step', 'timeout']);
  const expr = parsePromql(requireParam(params, 'query'));
  const startMs = parseTimeParam(requireParam(params, 'start'), 'start');
  const endMs = parseTimeParam(requireParam(params, 'end'), 'end');
  const stepMs = parseStepParam(requireParam(params, 'step'));
  validateTimeout(params);
  if (endMs < startMs) throw badPromql('end timestamp must not be before start time');
  const points = Math.floor((endMs - startMs) / stepMs) + 1;
  if (points > PROMQL_MAX_RANGE_POINTS) {
    throw badPromql(`range query exceeds ${PROMQL_MAX_RANGE_POINTS} evaluation steps`);
  }
  const bounds = { startMs, endMs };
  const buckets = new Map<string, RangeBucket>();
  const index = loadIndex?.() ?? null;
  if (index !== null && index.canEvaluateDirectly(expr)) {
    for (let point = 0; point < points; point += 1) {
      const timestampMs = startMs + point * stepMs;
      appendRangeResult(buckets, index.query(expr, timestampMs, bounds), timestampMs);
    }
  } else {
    const series =
      index !== null ? index.candidates(expr) : rowsToPromqlSeries(loadRows());
    for (let point = 0; point < points; point += 1) {
      const timestampMs = startMs + point * stepMs;
      appendRangeResult(buckets, evaluatePromql(expr, series, timestampMs, bounds), timestampMs);
    }
  }
  const result = [...buckets.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([, bucket]) => ({ metric: metricObject(bucket.labels), values: bucket.values }));
  return successReply({ resultType: 'matrix', result });
}

function parseBounds(params: Params): { readonly startMs: number; readonly endMs: number } {
  const startRaw = paramOne(params, 'start');
  const endRaw = paramOne(params, 'end');
  const startMs = startRaw === undefined ? -Infinity : parseTimeParam(startRaw, 'start');
  const endMs = endRaw === undefined ? Infinity : parseTimeParam(endRaw, 'end');
  if (startMs > endMs) throw badPromql('end timestamp must not be before start time');
  return { startMs, endMs };
}

function parseMatchSelectors(params: Params): readonly PromqlSelectorExpr[] {
  const selectors: PromqlSelectorExpr[] = [];
  for (const raw of paramMany(params, 'match[]')) {
    const expr = parsePromql(raw);
    if (expr.kind !== 'selector' || expr.rangeMs !== null || expr.offsetMs !== 0 || expr.at !== null) {
      throw badPromql('match[] must be a plain vector selector');
    }
    selectors.push(expr);
  }
  return selectors;
}

function filterSeries(
  series: readonly PromqlSeries[],
  selectors: readonly PromqlSelectorExpr[],
  startMs: number,
  endMs: number,
): readonly PromqlSeries[] {
  const out: PromqlSeries[] = [];
  for (const entry of series) {
    if (
      selectors.length > 0 &&
      !selectors.some((selector) => selectorMatches(selector, entry.labels))
    ) {
      continue;
    }
    for (const sample of entry.samples) {
      if (sample.timestampMs >= startMs && sample.timestampMs <= endMs) {
        out.push(entry);
        break;
      }
    }
  }
  return out;
}

function handleLabels(
  params: Params,
  loadRows: () => readonly Readonly<Record<string, unknown>>[],
  loadIndex?: LoadIndex,
): PromqlApiReply {
  checkAllowed(params, ['start', 'end', 'match[]']);
  const bounds = parseBounds(params);
  const selectors = parseMatchSelectors(params);
  const filtered = filterSeries(
    loadSeries(loadRows, loadIndex, (index) => index.matchAny(selectors, bounds)),
    selectors,
    bounds.startMs,
    bounds.endMs,
  );
  const names = new Set<string>();
  for (const entry of filtered) {
    for (const name of Object.keys(entry.labels)) names.add(name);
  }
  return successReply([...names].sort());
}

function handleLabelValues(
  name: string,
  params: Params,
  loadRows: () => readonly Readonly<Record<string, unknown>>[],
  loadIndex?: LoadIndex,
): PromqlApiReply {
  if (!LABEL_NAME.test(name)) throw badPromql(`invalid label name "${name}"`);
  checkAllowed(params, ['start', 'end', 'match[]']);
  const bounds = parseBounds(params);
  const selectors = parseMatchSelectors(params);
  const filtered = filterSeries(
    loadSeries(loadRows, loadIndex, (index) => index.matchAny(selectors, bounds)),
    selectors,
    bounds.startMs,
    bounds.endMs,
  );
  const values = new Set<string>();
  for (const entry of filtered) {
    const value = entry.labels[name];
    if (value !== undefined) values.add(value);
  }
  return successReply([...values].sort());
}

function handleSeries(
  params: Params,
  loadRows: () => readonly Readonly<Record<string, unknown>>[],
  loadIndex?: LoadIndex,
): PromqlApiReply {
  checkAllowed(params, ['start', 'end', 'match[]']);
  const rawMatches = paramMany(params, 'match[]');
  if (rawMatches.length === 0) throw badPromql('no match[] parameter provided');
  const selectors = parseMatchSelectors(params);
  const bounds = parseBounds(params);
  const filtered = filterSeries(
    loadSeries(loadRows, loadIndex, (index) => index.matchAny(selectors, bounds)),
    selectors,
    bounds.startMs,
    bounds.endMs,
  );
  const entries = filtered
    .map((entry) => ({ key: labelsKey(entry.labels), metric: metricObject(entry.labels) }))
    .sort((left, right) => compareText(left.key, right.key));
  return successReply(entries.map((entry) => entry.metric));
}

function executeEndpoint(
  endpoint: PromqlEndpoint,
  params: Params,
  loadRows: () => readonly Readonly<Record<string, unknown>>[],
  nowMs: number,
  loadIndex?: LoadIndex,
): PromqlApiReply {
  switch (endpoint.kind) {
    case 'query':
      return handleInstantQuery(params, loadRows, nowMs, loadIndex);
    case 'query_range':
      return handleRangeQuery(params, loadRows, loadIndex);
    case 'labels':
      return handleLabels(params, loadRows, loadIndex);
    case 'label_values':
      return handleLabelValues(endpoint.name, params, loadRows, loadIndex);
    case 'series':
      return handleSeries(params, loadRows, loadIndex);
  }
}

/**
 * Run a Prometheus-compatible query API request against `obs_metrics` rows.
 * Malformed PromQL and parameters produce a Prometheus `bad_data` JSON reply.
 */
export function runPromqlEndpoint(
  endpoint: PromqlEndpoint,
  url: URL,
  body: unknown,
  loadRows: () => readonly Readonly<Record<string, unknown>>[],
  nowMs: number,
  loadIndex?: LoadIndex,
): PromqlApiReply {
  try {
    const params = collectParams(url, body);
    return executeEndpoint(endpoint, params, loadRows, nowMs, loadIndex);
  } catch (error) {
    if (error instanceof NovaError && error.code === 'E_MONITOR_BAD_PROMQL') {
      return errorReply(error.message);
    }
    throw error;
  }
}
