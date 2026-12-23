import { NovaError } from './errors.ts';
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

function reply(batch: MonitorBatch, result: MonitorCommitResult): MonitorHttpReply {
  return {
    status: 200,
    results: { table: batch.table, api: batch.api, accepted: batch.items.length },
    applied: result.applied,
    ...(result.duplicate ? { duplicate: true } : {}),
  };
}

export function createMonitorGateway(): MonitorGateway {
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
        const result = host.commit(write.batch.table, write.batch.items, ctx.idempotencyKey, ctx);
        const headers: Readonly<Record<string, string>> =
          write.version === '2.0'
            ? {
                'x-prometheus-remote-write-samples-written': String(write.batch.items.length),
                'x-prometheus-remote-write-histograms-written': '0',
                'x-prometheus-remote-write-exemplars-written': '0',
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
