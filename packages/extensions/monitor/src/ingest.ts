import { createHash } from 'node:crypto';
import { NovaError } from './errors.ts';

export interface MonitorItem {
  readonly id: string;
  readonly api: string;
  readonly [key: string]: unknown;
}

export interface MonitorWriteCounts {
  readonly samples: number;
  readonly exemplars: number;
  readonly histograms: number;
}

export interface MonitorBatch {
  readonly table: string;
  readonly api: 'Logs' | 'Metrics' | 'Traces' | 'Alarms';
  readonly items: readonly MonitorItem[];
  /** Accepted element counts for protocols whose responses report them (Remote-Write 2.0). */
  readonly stats?: MonitorWriteCounts | undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new NovaError('E_MONITOR_BAD_PAYLOAD', `${label} must be an object`);
  }
  return value;
}

function requireText(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_MONITOR_BAD_PAYLOAD', `${key} must be a non-empty string`);
  }
  return value;
}

function otlpText(value: unknown, label: string): string {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.stringValue === 'string') return value.stringValue;
  throw new NovaError('E_MONITOR_BAD_PAYLOAD', `${label} must be a string or OTLP stringValue`);
}

function parseAttributes(value: unknown): Readonly<Record<string, unknown>> {
  if (value === undefined) return {};
  if (!Array.isArray(value)) {
    throw new NovaError('E_MONITOR_BAD_PAYLOAD', 'attributes must be an array');
  }
  const out: Record<string, unknown> = {};
  for (const entry of value) {
    const record = asRecord(entry, 'attribute');
    const key = requireText(record, 'key');
    const raw = asRecord(record['value'], 'attribute value');
    if (typeof raw['stringValue'] === 'string') out[key] = raw['stringValue'];
    else if (typeof raw['intValue'] === 'number') out[key] = raw['intValue'];
    else if (typeof raw['doubleValue'] === 'number') out[key] = raw['doubleValue'];
    else if (typeof raw['boolValue'] === 'boolean') out[key] = raw['boolValue'];
    else throw new NovaError('E_MONITOR_BAD_PAYLOAD', `attribute ${key} has no OTLP scalar value`);
  }
  return out;
}

function extractRecords(
  payload: unknown,
  resourceKey: string,
  scopeKey: string,
  recordKey: string,
): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload, 'payload');
  const resources = root[resourceKey];
  if (!Array.isArray(resources)) {
    throw new NovaError('E_MONITOR_BAD_PAYLOAD', `${resourceKey} must be an array`);
  }
  const records: unknown[] = [];
  for (const resource of resources) {
    const resourceRecord = asRecord(resource, resourceKey.slice(0));
    const scopes = resourceRecord[scopeKey];
    if (!Array.isArray(scopes)) {
      throw new NovaError('E_MONITOR_BAD_PAYLOAD', `${scopeKey} must be an array`);
    }
    for (const scope of scopes) {
      const scopeRecord = asRecord(scope, scopeKey);
      const entries = scopeRecord[recordKey];
      if (!Array.isArray(entries)) {
        throw new NovaError('E_MONITOR_BAD_PAYLOAD', `${recordKey} must be an array`);
      }
      for (const entry of entries) records.push(asRecord(entry, recordKey));
    }
  }
  return records;
}

function digestOf(value: unknown, index: number): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16) + `-${index}`;
}

function optionalTimestamp(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (value === undefined) return '0';
  return otlpText(value, key);
}

export function adaptLogs(payload: unknown): MonitorBatch {
  const records = extractRecords(payload, 'resourceLogs', 'scopeLogs', 'logRecords');
  const items = records.map((raw, index): MonitorItem => {
    const record = asRecord(raw, 'logRecord');
    const body = otlpText(record['body'], 'body');
    const severity = record['severityText'] === undefined ? 'INFO' : otlpText(record['severityText'], 'severityText');
    return {
      id: `obs_logs:${digestOf(record, index)}`,
      api: 'Logs',
      timestamp: optionalTimestamp(record, 'timeUnixNano'),
      severity,
      body,
      attributes: parseAttributes(record['attributes']),
    };
  });
  return { table: 'obs_logs', api: 'Logs', items };
}

export function adaptMetrics(payload: unknown): MonitorBatch {
  const records = extractRecords(payload, 'resourceMetrics', 'scopeMetrics', 'metrics');
  const items: MonitorItem[] = [];
  records.forEach((raw, index) => {
    const metric = asRecord(raw, 'metric');
    const name = requireText(metric, 'name');
    const source = metric['sum'] === undefined ? metric['gauge'] : metric['sum'];
    const aggregate = asRecord(source, 'metric sum or gauge');
    const points = aggregate['dataPoints'];
    if (!Array.isArray(points) || points.length === 0) {
      throw new NovaError('E_MONITOR_BAD_PAYLOAD', 'metric dataPoints must be a non-empty array');
    }
    const point = asRecord(points[0], 'dataPoint');
    let value: number;
    if (typeof point['asDouble'] === 'number') value = point['asDouble'];
    else if (typeof point['asInt'] === 'number') value = point['asInt'];
    else if (typeof point['asInt'] === 'string' && /^-?\d+$/.test(point['asInt'])) value = Number(point['asInt']);
    else throw new NovaError('E_MONITOR_BAD_PAYLOAD', 'dataPoint requires asDouble or asInt');
    items.push({
      id: `obs_metrics:${digestOf({ metric: name, value }, index)}`,
      api: 'Metrics',
      name,
      timestamp: optionalTimestamp(point, 'timeUnixNano'),
      value,
      attributes: parseAttributes(point['attributes']),
    });
  });
  return { table: 'obs_metrics', api: 'Metrics', items };
}

export function adaptTraces(payload: unknown): MonitorBatch {
  const records = extractRecords(payload, 'resourceSpans', 'scopeSpans', 'spans');
  const items = records.map((raw, index): MonitorItem => {
    const span = asRecord(raw, 'span');
    return {
      id: `obs_spans:${digestOf(span, index)}`,
      api: 'Traces',
      traceId: requireText(span, 'traceId'),
      spanId: requireText(span, 'spanId'),
      name: requireText(span, 'name'),
      start: optionalTimestamp(span, 'startTimeUnixNano'),
      end: optionalTimestamp(span, 'endTimeUnixNano'),
      attributes: parseAttributes(span['attributes']),
    };
  });
  return { table: 'obs_spans', api: 'Traces', items };
}

export function adaptAlarms(payload: unknown): MonitorBatch {
  const record = asRecord(payload, 'payload');
  const name = requireText(record, 'name');
  const expression = requireText(record, 'expression');
  const forSeconds = record['forSeconds'] === undefined ? 0 : record['forSeconds'];
  if (typeof forSeconds !== 'number' || !Number.isFinite(forSeconds) || forSeconds < 0) {
    throw new NovaError('E_MONITOR_BAD_PAYLOAD', 'forSeconds must be a non-negative number');
  }
  const severity = record['severity'] === undefined ? 'warning' : requireText(record, 'severity');
  return {
    table: 'obs_alarms',
    api: 'Alarms',
    items: [{ id: `alarm:${name}`, api: 'Alarms', name, expression, forSeconds, severity }],
  };
}
