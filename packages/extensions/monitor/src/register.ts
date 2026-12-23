import { NovaError } from './errors.ts';

export const MONITOR_CAPABILITIES = [
  'monitor.ingest.logs',
  'monitor.ingest.metrics',
  'monitor.ingest.otlp',
  'monitor.ingest.traces',
  'monitor.ingest.alarms',
  'monitor.ingest.prometheus',
  'monitor.query.promql',
] as const;

export type MonitorCapability = (typeof MONITOR_CAPABILITIES)[number];

export const MONITOR_TABLES = {
  logs: 'obs_logs',
  metrics: 'obs_metrics',
  traces: 'obs_spans',
  alarms: 'obs_alarms',
  forecasts: 'obs_forecasts',
} as const;

export interface MonitorView {
  readonly name: string;
  readonly lang: 'sql' | 'cypher';
  readonly source: string;
}

export const MONITOR_VIEWS: readonly MonitorView[] = Object.freeze([
  { name: 'obs_logs_sql', lang: 'sql', source: 'obs_logs' },
  { name: 'obs_metrics_sql', lang: 'sql', source: 'obs_metrics' },
  { name: 'obs_spans_sql', lang: 'sql', source: 'obs_spans' },
  { name: 'obs_spans_graph', lang: 'cypher', source: 'obs_spans' },
  { name: 'obs_alarms_sql', lang: 'sql', source: 'obs_alarms' },
  { name: 'obs_forecasts_sql', lang: 'sql', source: 'obs_forecasts' },
]);

export interface MonitorDescriptor {
  readonly slot: 'monitor';
  readonly entry: './src/index.ts';
  readonly healthCheck: 'PURE_PROBE';
  readonly capabilities: readonly MonitorCapability[];
  readonly reconfigureOnly: readonly string[];
  readonly descriptorFields: readonly string[];
}

export const MONITOR_DESCRIPTOR: MonitorDescriptor = Object.freeze({
  slot: 'monitor',
  entry: './src/index.ts',
  healthCheck: 'PURE_PROBE',
  capabilities: MONITOR_CAPABILITIES,
  reconfigureOnly: Object.freeze(['sampleRate', 'retentionMs', 'sidecarEndpoint', 'batchMaxItems', 'batchMaxBytes']),
  descriptorFields: Object.freeze(['views', 'ingestMappings', 'rewriteRules', 'alarmCompiler']),
});

export function isMonitorCapability(value: string): value is MonitorCapability {
  return (MONITOR_CAPABILITIES as readonly string[]).includes(value);
}

export function normalizeMonitorCapabilities(capabilities: readonly string[]): readonly MonitorCapability[] {
  const out: MonitorCapability[] = [];
  for (const capability of capabilities) {
    if (!isMonitorCapability(capability)) {
      throw new NovaError('E_MONITOR_BAD_PAYLOAD', `capability ${capability} is outside the monitor closed set`, {
        capability,
      });
    }
    if (!out.includes(capability)) out.push(capability);
  }
  return out;
}
