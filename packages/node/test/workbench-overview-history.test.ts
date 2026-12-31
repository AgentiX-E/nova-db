import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  summarizeWorkbenchOverview,
  type WorkbenchOverviewMetrics,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_HISTORY_SAMPLES,
  MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES,
  WorkbenchOverviewHistoryStore,
} from '../src/http/workbench-overview-history.ts';

const EMPTY_METRICS: WorkbenchOverviewMetrics = {
  replication: null,
  storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
  http: { requests: [] },
  queries: { requests: [], rows: [] },
  extensions: null,
  runProgress: null,
};

function overview(requests: number, rows = 0) {
  return summarizeWorkbenchOverview({
    ...EMPTY_METRICS,
    http: requests === 0 ? { requests: [] } : { requests: [{ route: '/queries', count: requests }] },
    queries: {
      requests: requests === 0 ? [] : [{ outcome: 'ok', count: requests }],
      rows: rows === 0 ? [] : [{ rows }],
    },
  });
}

test('WorkbenchOverviewHistoryStore records bounded samples with injected timestamps', () => {
  let clock = 1000;
  const store = new WorkbenchOverviewHistoryStore({ maxSamples: 2, now: () => clock });
  assert.equal(store.maxSamples, 2);
  assert.equal(store.size, 0);
  assert.equal(store.dropped, 0);

  const first = store.record(overview(1));
  assert.deepEqual(first, { at: 1000, overview: overview(1) });
  assert.equal(Object.isFrozen(first), true);
  clock = 2000;
  store.record(overview(3, 2));
  assert.equal(store.size, 2);
  assert.equal(store.dropped, 0);

  clock = 3000;
  store.record(overview(6, 5));
  assert.equal(store.size, 2);
  assert.equal(store.dropped, 1);

  const summary = store.query();
  assert.equal(summary.total, 3);
  assert.equal(summary.dropped, 1);
  assert.equal(summary.matched, 2);
  assert.equal(summary.truncated, true);
  assert.deepEqual(summary.points.map((point) => point.at), [2000, 3000]);
  assert.deepEqual(summary.points.map((point) => point.deltas.requests), [0, 3]);
  assert.deepEqual(summary.query, { limit: 60, since: null, until: null });

  const limited = store.query({ limit: 1, since: 2000, until: 3000 });
  assert.equal(limited.points.length, 1);
  assert.equal(limited.points[0]?.at, 3000);
  assert.equal(limited.matched, 2);

  const filtered = store.query({ since: 2500 });
  assert.deepEqual(filtered.points.map((point) => point.at), [3000]);
  const before = store.query({ until: 1500 });
  assert.deepEqual(before.points, []);
});

test('WorkbenchOverviewHistoryStore validates its capacity and query bounds', () => {
  const defaults = new WorkbenchOverviewHistoryStore();
  assert.equal(defaults.maxSamples, DEFAULT_WORKBENCH_OVERVIEW_HISTORY_SAMPLES);
  assert.equal(MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES, 1000);

  for (const maxSamples of [0, -1, 1.5, Number.NaN, MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES + 1]) {
    assert.throws(
      () => new WorkbenchOverviewHistoryStore({ maxSamples }),
      (error: unknown) => error instanceof RangeError,
    );
  }
  const edge = new WorkbenchOverviewHistoryStore({
    maxSamples: MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES,
  });
  assert.equal(edge.maxSamples, MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES);

  for (const limit of [0, -1, 1.5, MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT + 1]) {
    assert.throws(
      () => defaults.query({ limit }),
      (error: unknown) => error instanceof RangeError,
    );
  }
});

test('workbench overview history route records local reads and filters by bound', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-overview-history-'));
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const listen = await server.listen();
  const base = `http://${listen.host}:${listen.port}`;
  try {
    const emptyHistory = await fetch(`${base}/workbench/overview/history`);
    assert.equal(emptyHistory.status, 200);
    const emptyBody = (await emptyHistory.json()) as {
      results: { total: number; points: unknown[] };
    };
    assert.equal(emptyBody.results.total, 0);
    assert.deepEqual(emptyBody.results.points, []);

    const firstRead = await fetch(`${base}/workbench/overview`);
    assert.equal(firstRead.status, 200);
    await firstRead.text();

    const queryResponse = await fetch(`${base}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lang: 'sparql', text: 'SELECT (1 AS ?one) WHERE {}' }),
    });
    assert.equal(queryResponse.status, 200);
    await queryResponse.text();

    const secondRead = await fetch(`${base}/workbench/overview`);
    assert.equal(secondRead.status, 200);
    await secondRead.text();

    const clusterRead = await fetch(`${base}/workbench/overview/cluster`);
    assert.equal(clusterRead.status, 200);
    await clusterRead.text();

    const historyResponse = await fetch(`${base}/workbench/overview/history`);
    assert.equal(historyResponse.status, 200);
    const historyBody = (await historyResponse.json()) as {
      results: {
        total: number;
        dropped: number;
        matched: number;
        truncated: boolean;
        query: { limit: number; since: number | null; until: number | null };
        points: {
          at: number;
          requests: number;
          queries: number;
          rows: number;
          errors: number;
          pendingApprovals: number;
          deltas: { requests: number; queries: number; rows: number };
        }[];
      };
    };
    const history = historyBody.results;
    assert.equal(history.total, 3);
    assert.equal(history.dropped, 0);
    assert.equal(history.matched, 3);
    assert.equal(history.truncated, false);
    assert.deepEqual(history.query, { limit: 60, since: null, until: null });
    assert.equal(history.points.length, 3);
    const times = history.points.map((point) => point.at);
    assert.equal(times.every((at) => Number.isSafeInteger(at) && at > 0), true);
    assert.equal(times[0]! <= times[1]!, true);
    assert.equal(times[1]! <= times[2]!, true);
    assert.equal(history.points[0]!.deltas.requests, 0);
    assert.equal(history.points[2]!.requests >= history.points[1]!.requests, true);
    assert.equal(history.points[2]!.queries, 1);
    assert.equal(history.points[2]!.rows, 1);

    const limitedResponse = await fetch(`${base}/workbench/overview/history?limit=1`);
    const limited = (await limitedResponse.json()) as typeof historyBody;
    assert.equal(limited.results.points.length, 1);
    assert.equal(limited.results.matched, 3);
    assert.equal(limited.results.truncated, true);
    assert.deepEqual(limited.results.query, { limit: 1, since: null, until: null });

    const sinceFuture = times[2]! + 1;
    const emptyRangeResponse = await fetch(
      `${base}/workbench/overview/history?since=${sinceFuture}&until=${sinceFuture + 10}`,
    );
    const emptyRange = (await emptyRangeResponse.json()) as typeof historyBody;
    assert.deepEqual(emptyRange.results.points, []);
    assert.equal(emptyRange.results.matched, 0);

    const exactRangeResponse = await fetch(
      `${base}/workbench/overview/history?since=${times[1]}&until=${times[1]}`,
    );
    const exactRange = (await exactRangeResponse.json()) as typeof historyBody;
    assert.equal(exactRange.results.matched >= 1, true);

    for (const [path, code, status] of [
      ['/workbench/overview/history?limit=0', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?limit=501', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?since=abc', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?since=200&until=100', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?foo=1', 'E_VALIDATION_FAILED', 400],
    ] as const) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, status, path);
      const body = (await response.json()) as { code?: string };
      assert.equal(body.code, code, path);
    }
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
