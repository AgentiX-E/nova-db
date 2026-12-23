import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

async function start(extensions?: Record<string, boolean>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extpkg-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(extensions === undefined ? {} : { extensions }),
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text };
}

function capabilitiesOf(result: HttpResult): readonly string[] {
  const results = result.json?.['results'] as Record<string, unknown>;
  const capabilities = results['capabilities'];
  assert.ok(Array.isArray(capabilities));
  return capabilities as string[];
}

test('new extension packages expose real HTTP routes when enabled', async () => {
  const enabled = await start();
  try {
    const caps = capabilitiesOf(await call(enabled.base, 'GET', '/capabilities'));
    for (const name of ['monitor', 'aws', 'gcp', 'mqs', 'virtualization']) {
      assert.equal(caps.includes(name), true, name);
    }

    const emptyQuery = await call(enabled.base, 'GET', '/api/v1/query?query=up');
    assert.equal(emptyQuery.status, 200);
    assert.deepEqual(emptyQuery.json, {
      status: 'success',
      data: { resultType: 'vector', result: [] },
    });

    const log = await call(enabled.base, 'POST', '/ingestion/logs', [
      { timeUnixNano: '1', severityText: 'WARN', body: { stringValue: 'first' } },
    ], { 'idempotency-key': 'mon-1' });
    assert.equal(log.status, 200);
    assert.deepEqual(log.json?.['results'], { table: 'obs_logs', api: 'Logs', accepted: 1 });
    const replay = await call(enabled.base, 'POST', '/ingestion/logs', [
      { timeUnixNano: '1', severityText: 'WARN', body: { stringValue: 'first' } },
    ], { 'idempotency-key': 'mon-1' });
    assert.equal(replay.status, 200);
    assert.equal((replay.json?.['checks'] as Record<string, unknown>)['idempotentDuplicate'], true);
    const stored = await call(enabled.base, 'GET', '/tables/obs_logs/items');
    assert.equal(stored.status, 200);
    const rows = (stored.json?.['results'] as { rows: unknown[] }).rows;
    assert.equal(rows.length, 1);
    const alarm = await call(enabled.base, 'POST', '/ingestion/alarms', { name: 'cpu', expression: 'cpu > 0.9' });
    assert.equal(alarm.status, 200);
    const metrics = await call(enabled.base, 'POST', '/ingestion/metrics', [
      { name: 'cpu', gauge: { dataPoints: [{ asDouble: 0.5 }] } },
    ]);
    assert.equal(metrics.status, 200);
    const traces = await call(enabled.base, 'POST', '/ingestion/traces', [
      { traceId: 't', spanId: 's', name: 'GET /' },
    ]);
    assert.equal(traces.status, 200);

    const remoteWriteHeaders = {
      'content-type': 'application/x-protobuf',
      'content-encoding': 'snappy',
      'x-prometheus-remote-write-version': '0.1.0',
    };
    const remoteWriteBody = new Uint8Array(
      Buffer.from(
        '50f0410a4e0a1f0a085f5f6e616d655f5f1213687474705f72657175657374735f746f74616c0a0a0a036a6f621203617069' +
          '0a0d0a066d6574686f6412034745541210090005012029401080d095ffbc31',
        'hex',
      ),
    );
    const remoteWrite = await fetch(`${enabled.base}/ingestion/prometheus/remote-write`, {
      method: 'POST',
      headers: remoteWriteHeaders,
      body: remoteWriteBody,
    });
    assert.equal(remoteWrite.status, 204);
    assert.ok(Number(remoteWrite.headers.get('x-nova-applied')) > 0);
    assert.equal(remoteWrite.headers.get('x-prometheus-remote-write-version'), '0.1.0');
    assert.equal(await remoteWrite.text(), '');
    const remoteReplay = await fetch(`${enabled.base}/ingestion/prometheus/remote-write`, {
      method: 'POST',
      headers: remoteWriteHeaders,
      body: remoteWriteBody,
    });
    assert.equal(remoteReplay.status, 204);
    const prometheusTable = await call(enabled.base, 'GET', '/tables/obs_metrics/items');
    const prometheusRows = (
      prometheusTable.json?.['results'] as { rows: Array<{ value: Record<string, unknown> }> }
    ).rows;
    const written = prometheusRows
      .map((row) => row.value)
      .filter((row) => row['name'] === 'http_requests_total');
    assert.equal(written.length, 1);
    assert.equal(written[0]!['value'], 12.5);
    assert.equal(written[0]!['timestamp'], '1700000000000000000');
    assert.deepEqual(written[0]!['attributes'], { job: 'api', method: 'GET' });

    const textWrite = await fetch(`${enabled.base}/ingestion/prometheus/text`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; version=0.0.4' },
      body: 'up 1 1700000000000\n',
    });
    assert.equal(textWrite.status, 200);
    assert.deepEqual(((await textWrite.json()) as Record<string, unknown>)['results'], {
      table: 'obs_metrics',
      api: 'Metrics',
      accepted: 1,
    });

    const scalarRow = await call(enabled.base, 'PUT', '/tables/obs_metrics/items/scalar-row', 'hello');
    assert.equal(scalarRow.status, 200);
    const instant = await fetch(
      `${enabled.base}/api/v1/query?query=http_requests_total&time=1700000000`,
    );
    assert.equal(instant.status, 200);
    assert.equal(instant.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await instant.json(), {
      status: 'success',
      data: {
        resultType: 'vector',
        result: [
          {
            metric: {
              __name__: 'http_requests_total',
              job: 'api',
              method: 'GET',
            },
            value: [1_700_000_000, '12.5'],
          },
        ],
      },
    });
    const ranged = await fetch(
      `${enabled.base}/api/v1/query_range?query=up&start=1700000000&end=1700000010&step=10`,
    );
    assert.equal(ranged.status, 200);
    assert.deepEqual(await ranged.json(), {
      status: 'success',
      data: {
        resultType: 'matrix',
        result: [
          {
            metric: { __name__: 'up' },
            values: [
              [1_700_000_000, '1'],
              [1_700_000_010, '1'],
            ],
          },
        ],
      },
    });
    const labelNames = await call(enabled.base, 'GET', '/api/v1/labels?match[]=http_requests_total');
    assert.deepEqual(labelNames.json, { status: 'success', data: ['__name__', 'job', 'method'] });
    const labelValues = await call(enabled.base, 'GET', '/api/v1/label/job/values');
    assert.deepEqual(labelValues.json, { status: 'success', data: ['api'] });
    const seriesResponse = await call(enabled.base, 'GET', '/api/v1/series?match[]=up');
    assert.deepEqual(seriesResponse.json, {
      status: 'success',
      data: [{ __name__: 'up' }],
    });

    const v2Headers = {
      'content-type': 'application/x-protobuf;proto=io.prometheus.write.v2.Request',
      'content-encoding': 'snappy',
      'x-prometheus-remote-write-version': '2.0.0',
    };
    const v2Body = new Uint8Array(
      Buffer.from(
        '44f043220022085f5f6e616d655f5f22127277325f72657175657374735f746f74616c22036a6f622203617069' +
          '2a180a04010203041210090000000000001c401088f795ffbc31',
        'hex',
      ),
    );
    const v2Write = await fetch(`${enabled.base}/ingestion/prometheus/remote-write`, {
      method: 'POST',
      headers: v2Headers,
      body: v2Body,
    });
    assert.equal(v2Write.status, 204);
    assert.equal(v2Write.headers.get('x-prometheus-remote-write-samples-written'), '1');
    assert.equal(v2Write.headers.get('x-prometheus-remote-write-histograms-written'), '0');
    assert.equal(v2Write.headers.get('x-prometheus-remote-write-exemplars-written'), '0');
    assert.equal(v2Write.headers.get('accept-encoding'), 'snappy');
    assert.equal(await v2Write.text(), '');
    const v2Query = await fetch(`${enabled.base}/api/v1/query?query=rw2_requests_total&time=1700000005`);
    assert.equal(v2Query.status, 200);
    assert.deepEqual(await v2Query.json(), {
      status: 'success',
      data: {
        resultType: 'vector',
        result: [
          {
            metric: { __name__: 'rw2_requests_total', job: 'api' },
            value: [1_700_000_005, '7'],
          },
        ],
      },
    });
    const v2ModeReject = await fetch(`${enabled.base}/ingestion/prometheus/remote-write`, {
      method: 'POST',
      headers: { ...v2Headers, 'content-type': `${v2Headers['content-type']};mode=stream` },
      body: v2Body,
    });
    assert.equal(v2ModeReject.status, 415);
    assert.equal(((await v2ModeReject.json()) as Record<string, unknown>)['code'], 'E_MONITOR_UNSUPPORTED_MEDIA');
    const v2Histogram = new Uint8Array(
      Buffer.from('1a64220022085f5f6e616d655f5f220275702a080a0201021a020801', 'hex'),
    );
    const v2HistogramReject = await fetch(`${enabled.base}/ingestion/prometheus/remote-write`, {
      method: 'POST',
      headers: v2Headers,
      body: v2Histogram,
    });
    assert.equal(v2HistogramReject.status, 400);
    assert.equal(((await v2HistogramReject.json()) as Record<string, unknown>)['code'], 'E_MONITOR_BAD_PROMETHEUS');

    const postedQuery = await fetch(`${enabled.base}/api/v1/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'query=up&time=1700000000',
    });
    assert.equal(postedQuery.status, 200);
    assert.deepEqual(await postedQuery.json(), {
      status: 'success',
      data: {
        resultType: 'vector',
        result: [{ metric: { __name__: 'up' }, value: [1_700_000_000, '1'] }],
      },
    });
    const promqlError = await call(enabled.base, 'GET', '/api/v1/query?query=rate(up)');
    assert.equal(promqlError.status, 400);
    assert.equal(promqlError.json?.['status'], 'error');
    assert.equal(promqlError.json?.['errorType'], 'bad_data');

    const mediaReject = await fetch(`${enabled.base}/ingestion/prometheus/remote-write`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-protobuf' },
      body: remoteWriteBody,
    });
    assert.equal(mediaReject.status, 415);
    assert.equal(((await mediaReject.json()) as Record<string, unknown>)['code'], 'E_MONITOR_UNSUPPORTED_MEDIA');
    const malformedWrite = await fetch(`${enabled.base}/ingestion/prometheus/remote-write`, {
      method: 'POST',
      headers: remoteWriteHeaders,
      body: new Uint8Array([0x04, 0x00]),
    });
    assert.equal(malformedWrite.status, 400);
    assert.equal(((await malformedWrite.json()) as Record<string, unknown>)['code'], 'E_MONITOR_BAD_PROMETHEUS');

    const badIngest = await call(enabled.base, 'POST', '/ingestion/logs', [{ body: 1 }]);
    assert.equal(badIngest.status, 422);
    assert.equal(badIngest.json?.['code'], 'E_MONITOR_BAD_PAYLOAD');

    const awsInitial = await call(enabled.base, 'GET', '/admin/aws/credentials');
    assert.equal(awsInitial.status, 200);
    assert.equal((awsInitial.json?.['results'] as Record<string, unknown>)['source'], 'default-chain');
    const awsSecret = await call(enabled.base, 'POST', '/admin/aws/credentials', { accessKeyId: 'fake' });
    assert.equal(awsSecret.status, 422);
    assert.equal(awsSecret.json?.['code'], 'E_AWS_BAD_CREDENTIALS');
    const awsUpdated = await call(enabled.base, 'POST', '/admin/aws/credentials', {
      provider: 'token-file',
      expireAfterMs: 60000,
    });
    assert.equal((awsUpdated.json?.['results'] as Record<string, unknown>)['source'], 'configured');
    const gcpSecret = await call(enabled.base, 'POST', '/admin/gcp/credentials', { privateKey: 'fake' });
    assert.equal(gcpSecret.status, 422);
    assert.equal(gcpSecret.json?.['code'], 'E_GCP_BAD_CREDENTIALS');
    const gcpUpdated = await call(enabled.base, 'POST', '/admin/gcp/credentials', { provider: 'metadata' });
    assert.equal(gcpUpdated.status, 200);
    assert.equal((gcpUpdated.json?.['results'] as Record<string, unknown>)['provider'], 'metadata');

    const topic = await call(enabled.base, 'POST', '/v1/projects/proj/topics/orders', {});
    assert.equal(topic.status, 200);
    assert.deepEqual(topic.json?.['results'], { project: 'proj', topic: 'orders', created: true });
    const topicAgain = await call(enabled.base, 'POST', '/v1/projects/proj/topics/orders', {});
    assert.equal((topicAgain.json?.['results'] as Record<string, unknown>)['created'], false);
    const sub = await call(enabled.base, 'POST', '/v1/projects/proj/subscriptions/sub-1', { topic: 'orders' });
    assert.equal(sub.status, 200);
    const subs = await call(enabled.base, 'GET', '/v1/projects/proj/subscriptions');
    assert.equal((subs.json?.['results'] as { subscriptions: unknown[] }).subscriptions.length, 1);
    const patch = await call(enabled.base, 'PATCH', '/v1/projects/proj/subscriptions/sub-1', {
      ackDeadlineSeconds: 45,
    });
    assert.equal(patch.status, 200);
    assert.equal((patch.json?.['results'] as Record<string, unknown>)['ackDeadlineSeconds'], 45);
    const snapshot = await call(enabled.base, 'POST', '/v1/projects/proj/snapshots/snap-1', {
      subscription: 'sub-1',
    });
    assert.equal(snapshot.status, 200);
    const policy = await call(enabled.base, 'PUT', '/control/mqs/quotas', { maxQueues: 5 });
    assert.equal((policy.json?.['results'] as Record<string, unknown>)['maxQueues'], 5);
    const principal = await call(enabled.base, 'POST', '/control/mqs/principals', { principal: 'u.ada', grant: true });
    assert.deepEqual(principal.json?.['results'], {
      declared: true,
      superAdmins: ['root', 'root@platform', 'u.ada'],
    });
    const conflict = await call(enabled.base, 'POST', '/v1/projects/proj/subscriptions/sub-1', { topic: 'orders' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json?.['code'], 'E_RESOURCE_CONFLICT');
    const deleted = await call(enabled.base, 'DELETE', '/v1/projects/proj/subscriptions/sub-1');
    assert.deepEqual(deleted.json?.['results'], { removed: true });

    const connector = await call(enabled.base, 'POST', '/control/connectors', {
      id: 'pg-1',
      kind: 'postgres',
      location: 'postgres://db1',
    });
    assert.equal(connector.status, 200);
    const connectorConflict = await call(enabled.base, 'POST', '/control/connectors', {
      id: 'pg-1',
      kind: 'postgres',
      location: 'postgres://db2',
    });
    assert.equal(connectorConflict.status, 409);
    assert.equal(connectorConflict.json?.['code'], 'E_CONNECTOR_CONFLICT');
    const resolved = await call(enabled.base, 'POST', '/control/connectors/resolve', { kind: 'postgres' });
    assert.equal((resolved.json?.['results'] as Record<string, unknown>)['selected'], 'pg-1');
    const missingKind = await call(enabled.base, 'POST', '/control/connectors/resolve', { kind: 'mysql' });
    assert.equal(missingKind.status, 404);
    assert.equal(missingKind.json?.['code'], 'E_CONNECTOR_KIND_UNKNOWN');
  } finally {
    await enabled.close();
  }
});

test('monitor PromQL reads paginate across observation table scans', async () => {
  const enabled = await start();
  try {
    const lines: string[] = [];
    for (let index = 0; index < 1000; index += 1) {
      lines.push(`page_metric{slot="${index}"} 1 1700000000000`);
    }
    const write = await fetch(`${enabled.base}/ingestion/prometheus/text`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: lines.join('\n'),
    });
    assert.equal(write.status, 200);
    const secondWrite = await fetch(`${enabled.base}/ingestion/prometheus/text`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'page_metric{slot="1000"} 1 1700000000000',
    });
    assert.equal(secondWrite.status, 200);
    const series = await call(enabled.base, 'GET', '/api/v1/series?match[]=page_metric');
    assert.equal(series.status, 200);
    assert.equal(((series.json?.['data'] as unknown[]).length), 1001);
  } finally {
    await enabled.close();
  }
});

test('disabling the new extension switches removes their routes and capabilities', async () => {
  const disabled = await start({ monitor: false, aws: false, gcp: false, mqs: false, virtualization: false });
  try {
    const caps = capabilitiesOf(await call(disabled.base, 'GET', '/capabilities'));
    for (const name of ['monitor', 'aws', 'gcp', 'mqs', 'virtualization']) {
      assert.equal(caps.includes(name), false, name);
    }
    for (const [method, path, body] of [
      ['POST', '/ingestion/logs', [{ body: 'x' }]],
      ['GET', '/api/v1/query?query=up', undefined],
      ['GET', '/admin/aws/credentials', undefined],
      ['GET', '/admin/gcp/credentials', undefined],
      ['POST', '/v1/projects/proj/topics/orders', {}],
      ['GET', '/control/connectors', undefined],
    ] as const) {
      const response = await call(disabled.base, method, path, body);
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.equal(response.json?.['code'], 'E_NOT_FOUND');
    }
  } finally {
    await disabled.close();
  }
});
