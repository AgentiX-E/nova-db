import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_HTTP_REQUEST_METRICS,
  HTTP_REQUEST_DURATION_BUCKETS_SECONDS,
  HttpRequestMetrics,
  formatHttpRequestMetricsPrometheus,
} from '../src/http/request-metrics.ts';

test('http request metrics start empty and render family headers with a trailing newline', () => {
  assert.equal(HTTP_REQUEST_DURATION_BUCKETS_SECONDS.length, 11);
  assert.equal(Object.isFrozen(HTTP_REQUEST_DURATION_BUCKETS_SECONDS), true);
  const empty = new HttpRequestMetrics();
  const snapshot = empty.snapshot();
  assert.deepEqual(snapshot, EMPTY_HTTP_REQUEST_METRICS);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.requests), true);
  assert.equal(Object.isFrozen(snapshot.durations), true);

  const text = formatHttpRequestMetricsPrometheus(snapshot);
  assert.equal(
    text,
    [
      '# HELP novadb_http_requests_total Total HTTP requests handled by method, matched route and status code.',
      '# TYPE novadb_http_requests_total counter',
      '# HELP novadb_http_request_duration_seconds HTTP request duration in seconds.',
      '# TYPE novadb_http_request_duration_seconds histogram',
      '',
    ].join('\n'),
  );
});

test('http request metrics count statuses, buckets and rounded durations', () => {
  const metrics = new HttpRequestMetrics();
  metrics.observe('GET', 'GET /tables', 200, 5);
  metrics.observe('GET', 'GET /tables', 200, 5);
  metrics.observe('GET', 'GET /tables', 404, 25);
  metrics.observe('POST', 'POST /tables', 500, 12_000);
  metrics.observe('DELETE', 'DELETE /tables/:table', 204, -10);
  metrics.observe('GET', 'GET /alpha', 200, 0.001);

  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.requests, [
    { method: 'DELETE', route: 'DELETE /tables/:table', status: '204', count: 1 },
    { method: 'GET', route: 'GET /alpha', status: '200', count: 1 },
    { method: 'GET', route: 'GET /tables', status: '200', count: 2 },
    { method: 'GET', route: 'GET /tables', status: '404', count: 1 },
    { method: 'POST', route: 'POST /tables', status: '500', count: 1 },
  ]);
  assert.equal(snapshot.durations.length, 4);
  const tables = snapshot.durations.find((entry) => entry.route === 'GET /tables');
  assert.ok(tables !== undefined);
  assert.equal(tables.count, 3);
  assert.equal(tables.sumSeconds, 0.035);
  assert.equal(tables.buckets.length, HTTP_REQUEST_DURATION_BUCKETS_SECONDS.length);
  // 5ms and 5ms fall in the first two buckets; 25ms reaches the 0.025s bucket.
  assert.deepEqual(
    tables.buckets.slice(0, 4),
    [2, 2, 3, 3],
  );
  const slow = snapshot.durations.find((entry) => entry.method === 'POST');
  assert.ok(slow !== undefined);
  assert.equal(slow.sumSeconds, 12);
  assert.equal(slow.buckets.at(-1), 0);
  const clamped = snapshot.durations.find((entry) => entry.method === 'DELETE');
  assert.ok(clamped !== undefined);
  assert.equal(clamped.sumSeconds, 0);
  assert.equal(clamped.buckets[0], 1);

  const text = formatHttpRequestMetricsPrometheus(snapshot);
  assert.equal(text.endsWith('\n'), true);
  assert.equal(text.includes('\n\n'), false);
  assert.equal(
    text.includes(
      'novadb_http_requests_total{method="GET",route="GET /tables",status="200"} 2',
    ),
    true,
  );
  assert.equal(
    text.includes(
      'novadb_http_request_duration_seconds_bucket{method="GET",route="GET /tables",le="0.025"} 3',
    ),
    true,
  );
  assert.equal(
    text.includes(
      'novadb_http_request_duration_seconds_bucket{method="POST",route="POST /tables",le="+Inf"} 1',
    ),
    true,
  );
  assert.equal(
    text.includes(
      'novadb_http_request_duration_seconds_sum{method="POST",route="POST /tables"} 12',
    ),
    true,
  );
  assert.equal(
    text.includes(
      'novadb_http_request_duration_seconds_count{method="GET",route="GET /tables"} 3',
    ),
    true,
  );
});

test('http request metrics escape labels and tolerate short bucket arrays', () => {
  const metrics = new HttpRequestMetrics([0.01, 0.1]);
  metrics.observe('GET', 'GET /"quote"\\slash\nline', 200, 50);
  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.durations[0]!.buckets, [0, 1]);
  const text = formatHttpRequestMetricsPrometheus(snapshot);
  assert.equal(
    text.includes(
      'novadb_http_requests_total{method="GET",route="GET /\\"quote\\"\\\\slash\\nline",status="200"} 1',
    ),
    true,
  );
  // A snapshot whose bucket list is shorter than the global buckets pads zeroes.
  const short = formatHttpRequestMetricsPrometheus({
    requests: [],
    durations: [
      {
        method: 'GET',
        route: 'GET /short',
        count: 2,
        sumSeconds: 0.5,
        buckets: [1],
      },
    ],
  });
  assert.equal(
    short.includes(
      'novadb_http_request_duration_seconds_bucket{method="GET",route="GET /short",le="0.005"} 1',
    ),
    true,
  );
  assert.equal(
    short.includes(
      'novadb_http_request_duration_seconds_bucket{method="GET",route="GET /short",le="0.01"} 0',
    ),
    true,
  );
});
