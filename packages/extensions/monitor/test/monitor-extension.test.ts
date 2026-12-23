import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MONITOR_CAPABILITIES,
  MONITOR_DESCRIPTOR,
  MONITOR_TABLES,
  MONITOR_VIEWS,
  NovaError,
  adaptAlarms,
  adaptLogs,
  adaptMetrics,
  adaptTraces,
  createMonitorGateway,
  isMonitorCapability,
  isMonitorErrorCode,
  normalizeMonitorCapabilities,
} from '../src/index.ts';
import type { MonitorHttpContext, MonitorGatewayHost, MonitorHttpReply } from '../src/index.ts';

test('monitor extension manifest declares the documented placement', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest['name'], '@agentix-e/novadb-extension-monitor');
  assert.deepEqual(manifest['dependencies'], {});
  assert.equal(manifest['bin'], undefined);
  assert.deepEqual(Object.keys(manifest['exports'] as Record<string, unknown>), ['.']);
});

test('monitor capabilities and descriptor are closed and de-duplicated', () => {
  assert.deepEqual([...MONITOR_CAPABILITIES], [
    'monitor.ingest.logs',
    'monitor.ingest.metrics',
    'monitor.ingest.otlp',
    'monitor.ingest.traces',
    'monitor.ingest.alarms',
    'monitor.ingest.prometheus',
    'monitor.query.promql',
  ]);
  assert.equal(isMonitorCapability('monitor.ingest.logs'), true);
  assert.equal(isMonitorCapability('monitor.unknown'), false);
  assert.deepEqual(
    normalizeMonitorCapabilities(['monitor.ingest.logs', 'monitor.ingest.alarms', 'monitor.ingest.logs']),
    ['monitor.ingest.logs', 'monitor.ingest.alarms'],
  );
  assert.throws(() => normalizeMonitorCapabilities(['monitor.bad']), NovaError);
  assert.equal(MONITOR_DESCRIPTOR.slot, 'monitor');
  assert.equal(MONITOR_DESCRIPTOR.healthCheck, 'PURE_PROBE');
  assert.equal(MONITOR_DESCRIPTOR.capabilities.length, 7);
  assert.equal(MONITOR_VIEWS.length, 6);
  assert.deepEqual(MONITOR_VIEWS.map((view) => view.name), [
    'obs_logs_sql',
    'obs_metrics_sql',
    'obs_spans_sql',
    'obs_spans_graph',
    'obs_alarms_sql',
    'obs_forecasts_sql',
  ]);
  assert.equal(MONITOR_TABLES.forecasts, 'obs_forecasts');
});

test('monitor error catalogue keeps structured problem statuses', () => {
  assert.equal(isMonitorErrorCode('E_MONITOR_BAD_PAYLOAD'), true);
  assert.equal(isMonitorErrorCode('E_UNKNOWN'), false);
  const known = new NovaError('E_MONITOR_BAD_PAYLOAD');
  const problem = known.toProblem();
  assert.equal(problem.status, 422);
  assert.equal(problem.code, 'E_MONITOR_BAD_PAYLOAD');
  assert.equal(problem.retryable, false);
  assert.equal(problem.detail, undefined);
  assert.equal(problem.context, undefined);
  const detailed = new NovaError('E_NOT_FOUND', 'missing', { table: 'obs_logs' });
  const withDetails = detailed.toProblem();
  assert.equal(withDetails.detail, 'missing');
  assert.deepEqual(withDetails.context, { table: 'obs_logs' });
  const fallback = new NovaError('E_UNDECLARED', 'unknown code');
  assert.equal(fallback.status, 500);
  assert.equal(fallback.retryable, true);
  assert.equal(isMonitorErrorCode('E_MONITOR_BAD_PROMETHEUS'), true);
  assert.equal(isMonitorErrorCode('E_MONITOR_UNSUPPORTED_MEDIA'), true);
  assert.equal(isMonitorErrorCode('E_MONITOR_BAD_PROMQL'), true);
  assert.equal(new NovaError('E_MONITOR_BAD_PROMQL').toProblem().status, 400);
  const protocol = new NovaError('E_MONITOR_BAD_PROMETHEUS').toProblem();
  assert.equal(protocol.status, 400);
  const media = new NovaError('E_MONITOR_UNSUPPORTED_MEDIA').toProblem();
  assert.equal(media.status, 415);
});

test('adaptLogs maps OTLP resourceLogs and direct record arrays', () => {
  const nested = adaptLogs({
    resourceLogs: [
      {
        scopeLogs: [
          {
            logRecords: [
              {
                timeUnixNano: '1700000000000000000',
                severityText: 'ERROR',
                body: { stringValue: 'boom' },
                attributes: [
                  { key: 'service', value: { stringValue: 'api' } },
                  { key: 'code', value: { intValue: 7 } },
                  { key: 'ratio', value: { doubleValue: 0.5 } },
                  { key: 'cached', value: { boolValue: true } },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(nested.table, 'obs_logs');
  assert.equal(nested.api, 'Logs');
  assert.equal(nested.items.length, 1);
  const first = nested.items[0]!;
  assert.match(String(first['id']), /^obs_logs:[0-9a-f]{16}-0$/);
  assert.equal(first['body'], 'boom');
  assert.equal(first['severity'], 'ERROR');
  assert.equal(first['timestamp'], '1700000000000000000');
  assert.deepEqual(first['attributes'], { service: 'api', code: 7, ratio: 0.5, cached: true });

  const direct = adaptLogs([{ body: 'plain' }]);
  assert.equal(direct.items.length, 1);
  assert.equal(direct.items[0]!['severity'], 'INFO');
  assert.equal(direct.items[0]!['timestamp'], '0');
  assert.deepEqual(direct.items[0]!['attributes'], {});

  assert.throws(() => adaptLogs(null), NovaError);
  assert.throws(() => adaptLogs({ resourceLogs: 'no' }), NovaError);
  assert.throws(() => adaptLogs({ resourceLogs: ['no'] }), NovaError);
  assert.throws(() => adaptLogs({ resourceLogs: [{ scopeLogs: 'no' }] }), NovaError);
  assert.throws(() => adaptLogs({ resourceLogs: [{ scopeLogs: ['no'] }] }), NovaError);
  assert.throws(() => adaptLogs({ resourceLogs: [{ scopeLogs: [{ logRecords: 'no' }] }] }), NovaError);
  assert.throws(() => adaptLogs({ resourceLogs: [{ scopeLogs: [{ logRecords: ['no'] }] }] }), NovaError);
  assert.throws(() => adaptLogs([{ body: 5 }]), NovaError);
  assert.throws(() => adaptLogs([{ body: 'x', attributes: 'no' }]), NovaError);
  assert.throws(() => adaptLogs([{ body: 'x', attributes: [null] }]), NovaError);
  assert.throws(() => adaptLogs([{ body: 'x', attributes: [{ key: '', value: { stringValue: 'a' } }] }]), NovaError);
  assert.throws(() => adaptLogs([{ body: 'x', attributes: [{ key: 'k', value: null }] }]), NovaError);
  assert.throws(() => adaptLogs([{ body: 'x', attributes: [{ key: 'k', value: { intValue: '7' } }] }]), NovaError);
  assert.throws(() => adaptLogs([{ body: 'x', attributes: [{ key: 'k', value: {} }] }]), NovaError);
  assert.throws(() => adaptLogs([{ body: 'x', severityText: 4 }]), NovaError);
});

test('adaptMetrics maps sum/gauge data points and rejects malformed points', () => {
  const sum = adaptMetrics({
    resourceMetrics: [
      {
        scopeMetrics: [
          {
            metrics: [
              {
                name: 'cpu.usage',
                sum: {
                  dataPoints: [
                    {
                      timeUnixNano: '10',
                      asDouble: 0.75,
                      attributes: [{ key: 'host', value: { stringValue: 'a' } }],
                    },
                  ],
                },
              },
              { name: 'requests', gauge: { dataPoints: [{ asInt: 12 }] } },
              { name: 'bytes', gauge: { dataPoints: [{ asInt: '42' }] } },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(sum.items.length, 3);
  assert.equal(sum.items[0]!['value'], 0.75);
  assert.equal(sum.items[0]!['timestamp'], '10');
  assert.deepEqual(sum.items[0]!['attributes'], { host: 'a' });
  assert.equal(sum.items[1]!['value'], 12);
  assert.equal(sum.items[2]!['value'], 42);

  assert.throws(() => adaptMetrics([{ name: '' }]), NovaError);
  assert.throws(() => adaptMetrics([{ name: 'x' }]), NovaError);
  assert.throws(() => adaptMetrics([{ name: 'x', sum: { dataPoints: [] } }]), NovaError);
  assert.throws(() => adaptMetrics([{ name: 'x', sum: { dataPoints: [{ asInt: 'nope' }] } }]), NovaError);
  assert.throws(() => adaptMetrics([{ name: 'x', sum: { dataPoints: [{ asInt: true }] } }]), NovaError);
  assert.throws(() => adaptMetrics([{ name: 'x', sum: { dataPoints: ['no'] } }]), NovaError);
});

test('adaptTraces maps spans and adaptAlarms validates alarm definitions', () => {
  const traces = adaptTraces({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                traceId: 'tr-1',
                spanId: 'sp-1',
                name: 'GET /orders',
                startTimeUnixNano: '1',
                endTimeUnixNano: '2',
                attributes: [{ key: 'http.method', value: { stringValue: 'GET' } }],
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(traces.table, 'obs_spans');
  assert.equal(traces.items[0]!['traceId'], 'tr-1');
  assert.equal(traces.items[0]!['start'], '1');
  assert.equal(traces.items[0]!['end'], '2');
  const directTraces = adaptTraces([{ traceId: 't', spanId: 's', name: 'n' }]);
  assert.equal(directTraces.items[0]!['start'], '0');
  assert.throws(() => adaptTraces([{ spanId: 's', name: 'n' }]), NovaError);
  assert.throws(() => adaptTraces([{ traceId: 't', name: 'n' }]), NovaError);
  assert.throws(() => adaptTraces([{ traceId: 't', spanId: 's' }]), NovaError);

  const alarms = adaptAlarms({ name: 'high_cpu', expression: 'cpu > 0.9' });
  assert.equal(alarms.table, 'obs_alarms');
  assert.equal(alarms.items[0]!['forSeconds'], 0);
  assert.equal(alarms.items[0]!['severity'], 'warning');
  const explicit = adaptAlarms({ name: 'high_cpu', expression: 'cpu > 0.9', forSeconds: 60, severity: 'critical' });
  assert.equal(explicit.items[0]!['forSeconds'], 60);
  assert.equal(explicit.items[0]!['severity'], 'critical');
  assert.throws(() => adaptAlarms(null), NovaError);
  assert.throws(() => adaptAlarms({ expression: 'x' }), NovaError);
  assert.throws(() => adaptAlarms({ name: 'a' }), NovaError);
  assert.throws(() => adaptAlarms({ name: 'a', expression: 'x', forSeconds: -1 }), NovaError);
  assert.throws(() => adaptAlarms({ name: 'a', expression: 'x', forSeconds: '60' }), NovaError);
  assert.throws(() => adaptAlarms({ name: 'a', expression: 'x', severity: '' }), NovaError);
});

test('monitor gateway registers ingestion and PromQL routes and forwards commits', () => {
  const gateway = createMonitorGateway();
  assert.equal(gateway.capability, 'monitor');
  assert.equal(gateway.capabilities.length, 7);
  assert.equal(gateway.views.length, 6);
  const routes = new Map<string, (params: Record<string, string>, ctx: MonitorHttpContext) => MonitorHttpReply>();
  const commits: Array<{ table: string; count: number; key: string | undefined }> = [];
  const reads: string[] = [];
  const host: MonitorGatewayHost = {
    lsn: () => 42,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
    read(table, tenant) {
      reads.push(`${tenant}:${table}`);
      return [
        {
          name: 'up',
          value: 1,
          timestamp: '1700000000000000000',
          attributes: { job: 'api' },
        },
      ];
    },
    commit(table, items, idempotencyKey) {
      commits.push({ table, count: items.length, key: idempotencyKey });
      return {
        applied: items.length,
        duplicate: commits.length === 5 || idempotencyKey === 'dup',
        committed: items.length,
      };
    },
  };
  gateway.register(host);
  assert.deepEqual([...routes.keys()], [
    'POST /ingestion/logs',
    'POST /ingestion/metrics',
    'POST /ingestion/otlp',
    'POST /ingestion/traces',
    'POST /ingestion/alarms',
    'POST /ingestion/prometheus/remote-write',
    'POST /ingestion/prometheus/text',
    'GET /api/v1/query',
    'POST /api/v1/query',
    'GET /api/v1/query_range',
    'POST /api/v1/query_range',
    'GET /api/v1/labels',
    'POST /api/v1/labels',
    'GET /api/v1/label/:name/values',
    'POST /api/v1/label/:name/values',
    'GET /api/v1/series',
    'POST /api/v1/series',
  ]);
  for (const path of [
    '/api/v1/query',
    '/api/v1/query_range',
    '/api/v1/labels',
    '/api/v1/series',
    '/api/v1/label/job/values',
  ]) {
    assert.equal(gateway.dataPlaneOperation(path), 'novadb.table:read', path);
  }
  assert.equal(gateway.dataPlaneOperation('/ingestion/metrics'), null);

  const ctx = (body: unknown): MonitorHttpContext => ({
    tenant: 'acme',
    principal: 'u:ada',
    body,
    url: new URL('http://localhost/ingestion/logs'),
    idempotencyKey: 'key-1',
  });
  const logs = routes.get('POST /ingestion/logs')!({}, ctx([{ body: 'hello' }]));
  assert.equal(logs.status, 200);
  assert.deepEqual(logs.results, { table: 'obs_logs', api: 'Logs', accepted: 1 });
  assert.equal(logs.duplicate, undefined);
  routes.get('POST /ingestion/metrics')!({}, ctx([{ name: 'm', gauge: { dataPoints: [{ asDouble: 1 }] } }]));
  routes.get('POST /ingestion/otlp')!({}, ctx([{ traceId: 't', spanId: 's', name: 'n' }]));
  routes.get('POST /ingestion/traces')!({}, ctx([{ traceId: 't', spanId: 's', name: 'n' }]));
  const alarms = routes.get('POST /ingestion/alarms')!({}, ctx({ name: 'a', expression: 'x' }));
  assert.equal(alarms.duplicate, true);
  assert.deepEqual(commits.map((entry) => entry.table), [
    'obs_logs',
    'obs_metrics',
    'obs_spans',
    'obs_spans',
    'obs_alarms',
  ]);
  assert.equal(commits[0]!.key, 'key-1');

  const badUrl: MonitorHttpContext = {
    tenant: 'acme',
    principal: 'u:ada',
    body: [{ body: 'x' }],
    url: new URL('http://localhost/ingestion/logs?extra=1'),
    idempotencyKey: undefined,
  };
  assert.throws(() => routes.get('POST /ingestion/logs')!({}, badUrl), NovaError);

  const prometheusHeaders = {
    'content-encoding': 'snappy',
    'content-type': 'application/x-protobuf',
    'x-prometheus-remote-write-version': '0.1.0',
  };
  const remoteWriteCtx: MonitorHttpContext = {
    tenant: 'acme',
    principal: 'u:ada',
    body: Buffer.from('00', 'hex'),
    url: new URL('http://localhost/ingestion/prometheus/remote-write'),
    idempotencyKey: 'prom-1',
    headers: prometheusHeaders,
  };
  const emptyWrite = routes.get('POST /ingestion/prometheus/remote-write')!({}, remoteWriteCtx);
  assert.equal(emptyWrite.status, 204);
  assert.deepEqual(emptyWrite.results, { table: 'obs_metrics', api: 'Metrics', accepted: 0 });
  assert.deepEqual(emptyWrite.headers, { 'x-prometheus-remote-write-version': '0.1.0' });
  assert.equal(emptyWrite.duplicate, undefined);
  assert.equal(commits.at(-1)!.key, 'prom-1');

  const v2Headers = {
    'content-encoding': 'snappy',
    'content-type': 'application/x-protobuf;proto=io.prometheus.write.v2.Request',
    'x-prometheus-remote-write-version': '2.0.0',
  };
  const v2Body = Buffer.from(
    '44f043220022085f5f6e616d655f5f22127277325f72657175657374735f746f74616c22036a6f622203617069' +
      '2a180a04010203041210090000000000001c401088f795ffbc31',
    'hex',
  );
  const v2Write = routes.get('POST /ingestion/prometheus/remote-write')!(
    {},
    { ...remoteWriteCtx, body: v2Body, headers: v2Headers, idempotencyKey: 'prom-2' },
  );
  assert.equal(v2Write.status, 204);
  assert.deepEqual(v2Write.results, { table: 'obs_metrics', api: 'Metrics', accepted: 1 });
  assert.deepEqual(v2Write.headers, {
    'x-prometheus-remote-write-samples-written': '1',
    'x-prometheus-remote-write-histograms-written': '0',
    'x-prometheus-remote-write-exemplars-written': '0',
    'accept-encoding': 'snappy',
  });
  assert.equal(v2Write.applied, 1);
  assert.equal(v2Write.duplicate, undefined);
  const v2Replay = routes.get('POST /ingestion/prometheus/remote-write')!(
    {},
    { ...remoteWriteCtx, body: v2Body, headers: v2Headers, idempotencyKey: 'dup' },
  );
  assert.equal(v2Replay.duplicate, true);
  assert.deepEqual(v2Replay.headers, v2Write.headers);

  const textCtx: MonitorHttpContext = {
    tenant: 'acme',
    principal: 'u:ada',
    body: 'up 1 1700000000000\n',
    url: new URL('http://localhost/ingestion/prometheus/text'),
    idempotencyKey: undefined,
    headers: { 'content-type': 'text/plain; version=0.0.4' },
  };
  const textReply = routes.get('POST /ingestion/prometheus/text')!({}, textCtx);
  assert.equal(textReply.status, 200);
  assert.deepEqual(textReply.results, { table: 'obs_metrics', api: 'Metrics', accepted: 1 });
  assert.deepEqual(textReply.headers, {});

  assert.throws(
    () =>
      routes.get('POST /ingestion/prometheus/remote-write')!(
        {},
        { ...remoteWriteCtx, headers: {}, url: new URL('http://localhost/ingestion/prometheus/remote-write') },
      ),
    NovaError,
  );
  assert.throws(
    () =>
      routes.get('POST /ingestion/prometheus/remote-write')!(
        {},
        { ...remoteWriteCtx, headers: undefined, url: new URL('http://localhost/ingestion/prometheus/remote-write') },
      ),
    NovaError,
  );
  assert.throws(
    () =>
      routes.get('POST /ingestion/prometheus/text')!(
        {},
        { ...textCtx, url: new URL('http://localhost/ingestion/prometheus/text?extra=1') },
      ),
    NovaError,
  );
  assert.throws(
    () => routes.get('POST /ingestion/prometheus/text')!({}, { ...textCtx, headers: undefined }),
    NovaError,
  );
  const duplicateText = routes.get('POST /ingestion/prometheus/text')!({}, { ...textCtx, idempotencyKey: 'dup' });
  assert.equal(duplicateText.duplicate, true);
});
