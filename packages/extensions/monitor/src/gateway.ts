import { NovaError } from './errors.ts';
import type { MetricsIndex } from './metrics-index.ts';
import {
  adaptAlarms,
  adaptLogs,
  adaptMetrics,
  adaptTraces,
  type MonitorBatch,
} from './ingest.ts';
import { adaptPrometheusText, type PrometheusHeaders } from './prometheus.ts';
import { adaptPrometheusRemoteWriteRequest } from './remote-write.ts';
import { runPromqlEndpoint, type PromqlApiReply, type PromqlEndpoint } from './query.ts';
import { MONITOR_CAPABILITIES } from './register.ts';

export interface MonitorHttpContext {
  readonly tenant: string;
  readonly principal: string;
  readonly body: unknown;
  readonly url: URL;
  readonly idempotencyKey: string | undefined;
  readonly headers?: PrometheusHeaders | undefined;
}

export interface MonitorHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
  readonly duplicate?: boolean;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly raw?: PromqlApiReply | undefined;
}

export interface MonitorCommitResult {
  readonly applied: number;
  readonly duplicate: boolean;
  readonly committed: number;
}

export interface MonitorGatewayHost {
  add(
    method: string,
    pattern: string,
    handler: (params: Record<string, string>, ctx: MonitorHttpContext) => MonitorHttpReply,
  ): void;
  lsn(): number;
  read(table: string, tenant: string): readonly Readonly<Record<string, unknown>>[];
  /**
   * Optional cached metrics index for the query plane. When a host provides
   * it, PromQL endpoints read pre-grouped series and inverted postings instead
   * of rebuilding them from rows on every request.
   */
  readIndex?(table: string, tenant: string): MetricsIndex | null;
  commit(
    table: string,
    items: readonly Readonly<Record<string, unknown>>[],
    idempotencyKey: string | undefined,
    ctx: MonitorHttpContext,
  ): MonitorCommitResult;
}

export interface MonitorGateway {
  readonly capability: 'monitor';
  readonly capabilities: readonly string[];
  readonly views: readonly string[];
  dataPlaneOperation(pathname: string): string | null;
  register(host: MonitorGatewayHost): void;
}

const PROMQL_LABEL_VALUES_PATH = /^\/api\/v1\/label\/[^/]+\/values$/;

function checkQueryKeys(url: URL): void {
  for (const name of url.searchParams.keys()) {
    throw new NovaError('E_MONITOR_BAD_PAYLOAD', `query parameter ${name} is not supported here`);
  }
}

function timestampNanoseconds(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  return BigInt(value);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface SamplePoint {
  readonly name: string;
  readonly key: string;
  readonly timestamp: bigint;
}

function samplePoint(record: Readonly<Record<string, unknown>>): SamplePoint | null {
  const name = record['name'];
  if (typeof name !== 'string' || name.length === 0) return null;
  const timestamp = timestampNanoseconds(record['timestamp']);
  if (timestamp === null) return null;
  const attributes = record['attributes'];
  const entries: Array<readonly [string, unknown]> =
    isRecord(attributes) ? Object.entries(attributes).sort(([a], [b]) => (a < b ? -1 : 1)) : [];
  return { name, key: JSON.stringify([name, entries]), timestamp };
}

function samplePoints(records: readonly Readonly<Record<string, unknown>>[]): SamplePoint[] {
  const points: SamplePoint[] = [];
  for (const record of records) {
    const point = samplePoint(record);
    if (point === null) continue;
    points.push(point);
  }
  return points;
}

function reply(batch: MonitorBatch, result: MonitorCommitResult): MonitorHttpReply {
  return {
    status: 200,
    results: { table: batch.table, api: batch.api, accepted: batch.items.length },
    applied: result.applied,
    ...(result.duplicate ? { duplicate: true } : {}),
  };
}

export interface MonitorGatewayOptions {
  /**
   * How far behind a series watermark an out-of-order sample may arrive, in
   * milliseconds. Zero keeps the strict Prometheus receiver behavior where any
   * sample older than the watermark is rejected.
   */
  readonly outOfOrderWindowMs?: number | undefined;
}

export function createMonitorGateway(options: MonitorGatewayOptions = {}): MonitorGateway {
  const outOfOrderWindowNs = BigInt(options.outOfOrderWindowMs ?? 0) * 1_000_000n;
  const watermarks = new Map<string, Map<string, bigint>>();
  const watermarkMap = (host: MonitorGatewayHost, tenant: string): Map<string, bigint> => {
    const cached = watermarks.get(tenant);
    if (cached !== undefined) return cached;
    const loaded = new Map<string, bigint>();
    for (const point of samplePoints(host.read('obs_metrics', tenant))) {
      const current = loaded.get(point.key);
      if (current === undefined || point.timestamp > current) loaded.set(point.key, point.timestamp);
    }
    watermarks.set(tenant, loaded);
    return loaded;
  };
  const checkSampleOrder = (
    host: MonitorGatewayHost,
    tenant: string,
    items: readonly Readonly<Record<string, unknown>>[],
  ): (() => void) => {
    const existing = watermarkMap(host, tenant);
    const pending = new Map<string, bigint>();
    for (const point of samplePoints(items)) {
      const floor = pending.get(point.key) ?? existing.get(point.key);
      if (floor !== undefined && floor - point.timestamp > outOfOrderWindowNs) {
        throw new NovaError(
          'E_MONITOR_BAD_PROMETHEUS',
          `sample for series ${point.name} is out of order: ${point.timestamp.toString()} is older than ${floor.toString()}`,
        );
      }
      if (floor === undefined || point.timestamp > floor) pending.set(point.key, point.timestamp);
    }
    return (): void => {
      for (const [key, timestamp] of pending) existing.set(key, timestamp);
    };
  };
  return {
    capability: 'monitor',
    capabilities: MONITOR_CAPABILITIES,
    views: ['obs_logs_sql', 'obs_metrics_sql', 'obs_spans_sql', 'obs_spans_graph', 'obs_alarms_sql', 'obs_forecasts_sql'],
    dataPlaneOperation(pathname: string): string | null {
      if (
        pathname === '/api/v1/query' ||
        pathname === '/api/v1/query_range' ||
        pathname === '/api/v1/labels' ||
        pathname === '/api/v1/series' ||
        PROMQL_LABEL_VALUES_PATH.test(pathname)
      ) {
        return 'novadb.table:read';
      }
      return null;
    },
    register(host: MonitorGatewayHost): void {
      const mount = (path: string, adapt: (payload: unknown) => MonitorBatch): void => {
        host.add('POST', path, (params, ctx) => {
          void params;
          checkQueryKeys(ctx.url);
          const batch = adapt(ctx.body);
          const result = host.commit(batch.table, batch.items, ctx.idempotencyKey, ctx);
          return reply(batch, result);
        });
      };
      mount('/ingestion/logs', adaptLogs);
      mount('/ingestion/metrics', adaptMetrics);
      mount('/ingestion/otlp', adaptTraces);
      mount('/ingestion/traces', adaptTraces);
      mount('/ingestion/alarms', adaptAlarms);
      const prometheus = (
        path: string,
        adapt: (body: unknown, headers: PrometheusHeaders) => MonitorBatch,
        status: number,
        replyHeaders: Readonly<Record<string, string>>,
      ): void => {
        host.add('POST', path, (params, ctx) => {
          void params;
          checkQueryKeys(ctx.url);
          const batch = adapt(ctx.body, ctx.headers ?? {});
          const result = host.commit(batch.table, batch.items, ctx.idempotencyKey, ctx);
          return {
            status,
            results: { table: batch.table, api: batch.api, accepted: batch.items.length },
            applied: result.applied,
            ...(result.duplicate ? { duplicate: true } : {}),
            headers: replyHeaders,
          };
        });
      };
      host.add('POST', '/ingestion/prometheus/remote-write', (params, ctx) => {
        void params;
        checkQueryKeys(ctx.url);
        const write = adaptPrometheusRemoteWriteRequest(ctx.body, ctx.headers ?? {});
        const commitOrder = checkSampleOrder(host, ctx.tenant, write.batch.items);
        const result = host.commit(write.batch.table, write.batch.items, ctx.idempotencyKey, ctx);
        commitOrder();
        const stats = write.batch.stats ?? { samples: write.batch.items.length, exemplars: 0, histograms: 0 };
        const headers: Readonly<Record<string, string>> =
          write.version === '2.0'
            ? {
                'x-prometheus-remote-write-samples-written': String(stats.samples),
                'x-prometheus-remote-write-histograms-written': String(stats.histograms),
                'x-prometheus-remote-write-exemplars-written': String(stats.exemplars),
                'accept-encoding': 'snappy',
              }
            : { 'x-prometheus-remote-write-version': '0.1.0' };
        return {
          status: 204,
          results: { table: write.batch.table, api: write.batch.api, accepted: write.batch.items.length },
          applied: result.applied,
          ...(result.duplicate ? { duplicate: true } : {}),
          headers,
        };
      });
      prometheus('/ingestion/prometheus/text', adaptPrometheusText, 200, {});
      const queryRoute = (path: string, resolve: (params: Record<string, string>) => PromqlEndpoint): void => {
        for (const method of ['GET', 'POST'] as const) {
          host.add(method, path, (params, ctx) => {
            const raw = runPromqlEndpoint(
              resolve(params),
              ctx.url,
              method === 'POST' ? ctx.body : undefined,
              () => host.read('obs_metrics', ctx.tenant),
              Date.now(),
              host.readIndex === undefined
                ? undefined
                : () => host.readIndex!('obs_metrics', ctx.tenant),
            );
            return { status: raw.status, results: null, applied: host.lsn(), raw };
          });
        }
      };
      queryRoute('/api/v1/query', () => ({ kind: 'query' }));
      queryRoute('/api/v1/query_range', () => ({ kind: 'query_range' }));
      queryRoute('/api/v1/labels', () => ({ kind: 'labels' }));
      queryRoute('/api/v1/label/:name/values', (params) => ({
        kind: 'label_values',
        name: params['name']!,
      }));
      queryRoute('/api/v1/series', () => ({ kind: 'series' }));
    },
  };
}
