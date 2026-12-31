import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import { ClusterClock } from '../src/http/cluster-clock.ts';
import {
  ClusterReplicationLedger,
  type ClusterReplicationOptions,
} from '../src/http/cluster-replication.ts';
import {
  GLOBAL_METRICS_FORMATS,
  GLOBAL_METRICS_QUERY_KEYS,
  collectGlobalMetrics,
  formatGlobalMetricsPrometheus,
  parseGlobalMetricsFormat,
} from '../src/http/metrics.ts';
import type { RunProgressOptions } from '../src/http/run-progress.ts';
import type { StorageEventLogMetrics } from '../src/http/storage-events.ts';
import {
  HttpRequestMetrics,
  type HttpRequestMetricsSnapshot,
} from '../src/http/request-metrics.ts';

const BASE_MS = Date.parse('2026-12-31T00:00:00.000Z');
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);

const EMPTY_HTTP_METRICS: HttpRequestMetricsSnapshot = { requests: [], durations: [] };

const EMPTY_STORAGE_METRICS: StorageEventLogMetrics = {
  activeStreams: 0,
  openedStreams: 0,
  maxEventsCloses: 0,
  timeoutCloses: 0,
  slowConsumerCloses: 0,
  disconnectCloses: 0,
  droppedFrames: 0,
  droppedBytes: 0,
};

function makeLedger(capacity = 8): ClusterReplicationLedger {
  const clock = new ClusterClock({ nodeId: 'node-a', stateFile: null, now: (): number => BASE_MS });
  return new ClusterReplicationLedger({ clock, stateFile: null, capacity });
}

function metricFamilyNames(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('# TYPE '))
    .map((line) => line.split(' ')[2]!);
}

test('global metrics format parser defaults to prometheus and accepts json only', () => {
  assert.deepEqual([...GLOBAL_METRICS_QUERY_KEYS], ['format']);
  assert.deepEqual([...GLOBAL_METRICS_FORMATS], ['prometheus', 'json']);
  assert.equal(parseGlobalMetricsFormat(null), 'prometheus');
  assert.equal(parseGlobalMetricsFormat('prometheus'), 'prometheus');
  assert.equal(parseGlobalMetricsFormat('json'), 'json');
  assert.throws(
    () => parseGlobalMetricsFormat('text'),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_VALIDATION_FAILED');
      assert.equal(error.message, 'query format must be "prometheus" or "json"');
      return true;
    },
  );
});

test('global metrics compose configured sections in a fixed order without duplicates', () => {
  const minimal = collectGlobalMetrics({
    replication: null,
    storageEvents: EMPTY_STORAGE_METRICS,
    http: EMPTY_HTTP_METRICS,
    runProgress: null,
  });
  assert.equal(minimal.replication, null);
  assert.equal(minimal.runProgress, null);
  assert.deepEqual(minimal.http, EMPTY_HTTP_METRICS);
  assert.equal(Object.isFrozen(minimal), true);
  const storageOnly = formatGlobalMetricsPrometheus(minimal);
  assert.equal(storageOnly.endsWith('\n'), true);
  assert.equal(storageOnly.endsWith('\n\n'), false);
  assert.equal(storageOnly.includes('novadb_cluster_replication_'), false);
  assert.equal(storageOnly.includes('novadb_run_progress_'), false);
  assert.equal(storageOnly.includes('novadb_storage_event_streams_active 0'), true);
  assert.equal(storageOnly.includes('novadb_http_requests_total'), true);
  assert.equal(storageOnly.includes('novadb_http_request_duration_seconds_bucket'), false);

  const metrics = new HttpRequestMetrics();
  metrics.observe('GET', 'GET /tables', 200, 3);
  metrics.observe('GET', 'GET /tables', 200, 20);
  metrics.observe('POST', 'POST /tables', 400, 500);
  const http = metrics.snapshot();

  const ledger = makeLedger();
  ledger.write({ target: 'bucket', key: 'obj', sha256: H1, size: 10, deleted: false });
  const withReplication = collectGlobalMetrics({
    replication: { ledger, sync: null, directory: null },
    storageEvents: EMPTY_STORAGE_METRICS,
    http,
    runProgress: {
      runs: { running: 1, succeeded: 2, failed: 0, cancelled: 1 },
      steps: {
        pending: 0,
        running: 1,
        succeeded: 4,
        failed: 0,
        skipped: 0,
        cancelled: 0,
      },
      failures: {
        timeout: 0,
        cancelled: 0,
        'lease-lost': 0,
        'backend-error': 0,
        'validation-error': 0,
        'precondition-failed': 0,
        'not-found': 0,
        unknown: 0,
      },
      events: 7,
    },
  });
  assert.equal(withReplication.replication?.replication.records, 1);
  assert.equal(withReplication.replication?.replication.retainedFrom, 0);
  assert.equal(withReplication.runProgress?.events, 7);
  const text = formatGlobalMetricsPrometheus(withReplication);
  assert.equal(text.endsWith('\n'), true);
  assert.equal(text.endsWith('\n\n'), false);
  assert.equal(text.includes('\n\n'), false);
  const replicationAt = text.indexOf('novadb_cluster_replication_records_retained 1');
  const storageAt = text.indexOf('novadb_storage_event_streams_active 0');
  const httpAt = text.indexOf('novadb_http_requests_total');
  const progressAt = text.indexOf('novadb_run_progress_events_total 7');
  assert.ok(
    replicationAt >= 0 &&
      storageAt > replicationAt &&
      httpAt > storageAt &&
      progressAt > httpAt,
  );
  const families = metricFamilyNames(text);
  assert.equal(new Set(families).size, families.length);
  assert.equal(text.includes('novadb_cluster_replication_retained_from 0'), true);
  assert.equal(
    text.includes(
      'novadb_http_requests_total{method="GET",route="GET /tables",status="200"} 2',
    ),
    true,
  );
  assert.equal(
    text.includes(
      'novadb_http_request_duration_seconds_bucket{method="GET",route="GET /tables",le="0.025"} 2',
    ),
    true,
  );
});

interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown> | null;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    json:
      text.length > 0 && text.startsWith('{')
        ? (JSON.parse(text) as Record<string, unknown>)
        : null,
  };
}

interface NodeHandle {
  readonly base: string;
  close(): Promise<void>;
}

async function startNode(
  dataDir: string,
  options: {
    readonly nodeId: string;
    readonly now: () => number;
    readonly clusterReplication?: ClusterReplicationOptions;
    readonly runProgress?: RunProgressOptions;
  },
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    clusterClock: { nodeId: options.nodeId, now: options.now },
    ...(options.clusterReplication === undefined
      ? {}
      : { clusterReplication: options.clusterReplication }),
    ...(options.runProgress === undefined ? {} : { runProgress: options.runProgress }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

test('global metrics route serves prometheus by default and json on request', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-global-metrics-'));
  const full = await startNode(join(root, 'full'), {
    nodeId: 'node-a',
    now: () => BASE_MS,
    clusterReplication: { capacity: 8, conflictCapacity: 4 },
    runProgress: { now: () => BASE_MS },
  });
  const bare = await startNode(join(root, 'bare'), {
    nodeId: 'node-b',
    now: () => BASE_MS,
  });
  try {
    const created = await call(full.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'obj',
      sha256: H2,
      size: 20,
    });
    assert.equal(created.status, 201);
    const begun = await call(full.base, 'POST', '/snapshots/runs/progress', {
      runId: 'r1',
      steps: ['checkpoint', 'publish'],
    });
    assert.equal(begun.status, 201);

    const scrape = await call(full.base, 'GET', '/metrics');
    assert.equal(scrape.status, 200);
    assert.equal(
      scrape.headers.get('content-type'),
      'text/plain; version=0.0.4; charset=utf-8',
    );
    assert.equal(scrape.text.endsWith('\n'), true);
    assert.equal(scrape.text.includes('\n\n'), false);
    for (const expected of [
      'novadb_cluster_replication_records_retained 1',
      'novadb_cluster_replication_retained_from 0',
      'novadb_cluster_replication_records_bytes 20',
      'novadb_cluster_replication_target_records{target="bucket"} 1',
      'novadb_storage_event_streams_opened_total 0',
      'novadb_http_requests_total{method="POST",route="POST /cluster/replication/records",status="201"} 1',
      'novadb_http_requests_total{method="POST",route="POST /snapshots/runs/progress",status="201"} 1',
      'novadb_http_request_duration_seconds_count{method="POST",route="POST /cluster/replication/records"} 1',
      'novadb_run_progress_events_total 1',
      'novadb_run_progress_runs{status="running"} 1',
    ]) {
      assert.equal(
        scrape.text.includes(expected),
        true,
        `missing line: ${expected}\n${scrape.text}`,
      );
    }
    const families = metricFamilyNames(scrape.text);
    assert.equal(new Set(families).size, families.length);
    assert.ok(
      scrape.text.indexOf('novadb_cluster_replication_records_retained 1') <
        scrape.text.indexOf('novadb_storage_event_streams_active 0') &&
        scrape.text.indexOf('novadb_storage_event_streams_active 0') <
          scrape.text.indexOf('novadb_http_requests_total') &&
        scrape.text.indexOf('novadb_http_requests_total') <
          scrape.text.indexOf('novadb_run_progress_events_total 1'),
    );

    const explicit = await call(full.base, 'GET', '/metrics?format=prometheus');
    assert.equal(explicit.status, 200);
    assert.equal(explicit.text, scrape.text);

    const json = await call(full.base, 'GET', '/metrics?format=json');
    assert.equal(json.status, 200);
    const results = json.json?.['results'] as {
      replication: {
        nodeId: string;
        replication: { records: number; revision: number; retainedFrom: number };
        sync: unknown;
        directory: unknown;
      } | null;
      storageEvents: StorageEventLogMetrics;
      http: HttpRequestMetricsSnapshot;
      runProgress: { events: number; runs: Record<string, number> } | null;
    };
    assert.equal(results.replication?.nodeId, 'node-a');
    assert.equal(results.replication?.replication.records, 1);
    assert.equal(results.replication?.replication.revision, 1);
    assert.equal(results.replication?.replication.retainedFrom, 0);
    assert.equal(results.replication?.sync, null);
    assert.equal(results.replication?.directory, null);
    assert.equal(results.storageEvents.activeStreams, 0);
    assert.equal(
      results.http.requests.some(
        (entry) =>
          entry.method === 'POST' &&
          entry.route === 'POST /cluster/replication/records' &&
          entry.status === '201' &&
          entry.count === 1,
      ),
      true,
    );
    assert.equal(results.runProgress?.events, 1);
    assert.equal(results.runProgress?.runs['running'], 1);

    const badFormat = await call(full.base, 'GET', '/metrics?format=xml');
    assert.equal(badFormat.status, 400);
    assert.equal(badFormat.json?.['code'], 'E_VALIDATION_FAILED');
    const badQuery = await call(full.base, 'GET', '/metrics?since=1');
    assert.equal(badQuery.status, 400);
    assert.equal(badQuery.json?.['code'], 'E_VALIDATION_FAILED');

    // A node without replication or run progress exports storage metrics only.
    const bareScrape = await call(bare.base, 'GET', '/metrics');
    assert.equal(bareScrape.status, 200);
    assert.equal(bareScrape.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
    assert.equal(bareScrape.text.includes('novadb_storage_event_streams_active 0'), true);
    assert.equal(bareScrape.text.includes('novadb_cluster_replication_'), false);
    assert.equal(bareScrape.text.includes('novadb_run_progress_'), false);
    assert.equal(bareScrape.text.includes('novadb_http_requests_total'), true);
    const bareJson = await call(bare.base, 'GET', '/metrics?format=json');
    assert.equal(bareJson.status, 200);
    const bareResults = bareJson.json?.['results'] as Record<string, unknown>;
    assert.equal(bareResults['replication'], null);
    assert.equal(bareResults['runProgress'], null);
    assert.deepEqual(bareResults['storageEvents'], EMPTY_STORAGE_METRICS);
    assert.equal(
      Array.isArray((bareResults['http'] as HttpRequestMetricsSnapshot).requests),
      true,
    );
  } finally {
    await full.close();
    await bare.close();
    rmSync(root, { recursive: true, force: true });
  }
});
