import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_QUERY_METRICS,
  QUERY_DURATION_BUCKETS_SECONDS,
  QUERY_OUTCOMES,
  QueryMetrics,
  formatQueryMetricsPrometheus,
} from '../src/http/query-metrics.ts';

test('query metrics start empty and render every family header', () => {
  assert.deepEqual([...QUERY_OUTCOMES], ['ok', 'error']);
  assert.equal(QUERY_DURATION_BUCKETS_SECONDS.length, 11);
  assert.equal(Object.isFrozen(EMPTY_QUERY_METRICS), true);
  assert.deepEqual(EMPTY_QUERY_METRICS, { requests: [], durations: [], rows: [] });
  const metrics = new QueryMetrics();
  assert.deepEqual(metrics.snapshot(), EMPTY_QUERY_METRICS);
  const text = formatQueryMetricsPrometheus(metrics.snapshot());
  assert.equal(text.endsWith('\n'), true);
  for (const expected of [
    '# HELP novadb_query_requests_total Total observed queries by query language and outcome.',
    '# TYPE novadb_query_requests_total counter',
    '# HELP novadb_query_duration_seconds Query execution duration in seconds.',
    '# TYPE novadb_query_duration_seconds histogram',
    '# HELP novadb_query_rows_total Total rows returned by successful queries.',
    '# TYPE novadb_query_rows_total counter',
  ]) {
    assert.equal(text.includes(expected), true, `missing line: ${expected}`);
  }
  assert.equal(text.includes('novadb_query_duration_seconds_bucket'), false);
});

test('query metrics count outcomes, rows, durations and escape language labels', () => {
  const metrics = new QueryMetrics();
  metrics.observe('sql', 'ok', 3, 4);
  metrics.observe('sql', 'ok', 7, 0);
  metrics.observe('sql', 'error', 11);
  metrics.observe('sparql', 'ok', 20, 2);
  metrics.observe('cypher', 'error', 500);
  const snapshot = metrics.snapshot();
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.requests), true);
  assert.equal(Object.isFrozen(snapshot.requests[0]), true);
  assert.equal(Object.isFrozen(snapshot.durations[0]), true);
  assert.deepEqual(snapshot.requests, [
    { lang: 'cypher', outcome: 'error', count: 1 },
    { lang: 'sparql', outcome: 'ok', count: 1 },
    { lang: 'sql', outcome: 'error', count: 1 },
    { lang: 'sql', outcome: 'ok', count: 2 },
  ]);
  assert.deepEqual(snapshot.rows, [
    { lang: 'sparql', rows: 2 },
    { lang: 'sql', rows: 4 },
  ]);
  assert.deepEqual(
    snapshot.durations.map((entry) => ({
      lang: entry.lang,
      count: entry.count,
      sumSeconds: entry.sumSeconds,
    })),
    [
      { lang: 'cypher', count: 1, sumSeconds: 0.5 },
      { lang: 'sparql', count: 1, sumSeconds: 0.02 },
      { lang: 'sql', count: 3, sumSeconds: 0.021 },
    ],
  );
  const sqlDuration = snapshot.durations.find((entry) => entry.lang === 'sql')!;
  // 3ms and 7ms fall into the 0.005 and 0.01 buckets; 11ms into 0.025 onwards.
  assert.deepEqual(sqlDuration.buckets, [1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3]);

  const text = formatQueryMetricsPrometheus(snapshot);
  assert.equal(text.endsWith('\n'), true);
  for (const expected of [
    'novadb_query_requests_total{lang="sql",outcome="ok"} 2',
    'novadb_query_requests_total{lang="sql",outcome="error"} 1',
    'novadb_query_requests_total{lang="sparql",outcome="ok"} 1',
    'novadb_query_requests_total{lang="cypher",outcome="error"} 1',
    'novadb_query_duration_seconds_count{lang="sql"} 3',
    'novadb_query_duration_seconds_sum{lang="sql"} 0.021',
    'novadb_query_duration_seconds_bucket{lang="sql",le="0.005"} 1',
    'novadb_query_duration_seconds_bucket{lang="sql",le="0.01"} 2',
    'novadb_query_duration_seconds_bucket{lang="sql",le="+Inf"} 3',
    'novadb_query_rows_total{lang="sql"} 4',
    'novadb_query_rows_total{lang="sparql"} 2',
  ]) {
    assert.equal(text.includes(expected), true, `missing line: ${expected}`);
  }
  assert.equal(text.includes('novadb_query_rows_total{lang="cypher"'), false);

  // Language label values are escaped like every other Prometheus label.
  const escaped = new QueryMetrics();
  escaped.observe('lang-"x"\\y\nz', 'ok', 1, 1);
  const escapedText = formatQueryMetricsPrometheus(escaped.snapshot());
  assert.equal(
    escapedText.includes(
      'novadb_query_requests_total{lang="lang-\\"x\\"\\\\y\\nz",outcome="ok"} 1',
    ),
    true,
  );
});
