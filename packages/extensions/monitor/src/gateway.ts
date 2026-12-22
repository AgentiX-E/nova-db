import { NovaError } from './errors.ts';
import {
  adaptAlarms,
  adaptLogs,
  adaptMetrics,
  adaptTraces,
  type MonitorBatch,
} from './ingest.ts';
import { MONITOR_CAPABILITIES } from './register.ts';

export interface MonitorHttpContext {
  readonly tenant: string;
  readonly principal: string;
  readonly body: unknown;
  readonly url: URL;
  readonly idempotencyKey: string | undefined;
}

export interface MonitorHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
  readonly duplicate?: boolean;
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
  register(host: MonitorGatewayHost): void;
}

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
    },
  };
}
