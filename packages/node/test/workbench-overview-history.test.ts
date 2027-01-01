import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  DEFAULT_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES,
  MAX_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS,
  MIN_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS,
  WORKBENCH_OVERVIEW_HISTORY_FILE,
  WorkbenchOverviewHistoryStore,
  WorkbenchOverviewSampler,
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
  assert.deepEqual(summary.query, { limit: 60, since: null, until: null, step: null, aggregate: 'last', quantiles: 'exact', before: null });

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
  assert.throws(
    () => defaults.query({ aggregate: 'median' as never }),
    (error: unknown) => error instanceof RangeError,
  );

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
  for (const step of [0, -1, 1.5, 86_400_001]) {
    assert.throws(
      () => defaults.query({ step }),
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
        nextBefore: number | null;
        query: { limit: number; since: number | null; until: number | null; before: number | null };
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
    assert.deepEqual(history.query, { limit: 60, since: null, until: null, step: null, aggregate: 'last', quantiles: 'exact', before: null });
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
    assert.deepEqual(limited.results.query, { limit: 1, since: null, until: null, step: null, aggregate: 'last', quantiles: 'exact', before: null });
    assert.equal(limited.results.nextBefore, times[2]);

    const pagedResponse = await fetch(
      `${base}/workbench/overview/history?limit=1&before=${times[2]! + 1}`,
    );
    assert.equal(pagedResponse.status, 200);
    const paged = (await pagedResponse.json()) as typeof historyBody & {
      results: { nextBefore: number | null };
    };
    assert.equal(paged.results.points.length, 1);
    assert.equal(paged.results.matched, 3);
    assert.equal(paged.results.query.before, times[2]! + 1);
    assert.equal(paged.results.nextBefore, times[2]);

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

    const aggregateResponse = await fetch(
      `${base}/workbench/overview/history?step=60000&aggregate=avg`,
    );
    assert.equal(aggregateResponse.status, 200);
    const aggregateBody = (await aggregateResponse.json()) as typeof historyBody & {
      results: { query: { aggregate: string; step: number } };
    };
    assert.equal(aggregateBody.results.query.aggregate, 'avg');
    assert.equal(aggregateBody.results.query.step, 60000);

    const exactP95Response = await fetch(
      `${base}/workbench/overview/history?step=60000&aggregate=p95`,
    );
    assert.equal(exactP95Response.status, 200);
    const exactP95 = (await exactP95Response.json()) as typeof historyBody;
    assert.equal((exactP95.results.query as { aggregate?: string }).aggregate, 'p95');
    const sketchP95Response = await fetch(
      `${base}/workbench/overview/history?step=60000&aggregate=p95&quantiles=sketch`,
    );
    assert.equal(sketchP95Response.status, 200);
    const sketchP95 = (await sketchP95Response.json()) as typeof historyBody & {
      results: { query: { quantiles: string } };
    };
    assert.equal(sketchP95.results.query.quantiles, 'sketch');
    assert.equal(sketchP95.results.points.length, exactP95.results.points.length);
    for (let index = 0; index < exactP95.results.points.length; index += 1) {
      const reference = exactP95.results.points[index]!;
      const estimate = sketchP95.results.points[index]!;
      assert.equal(estimate.at, reference.at);
      for (const gauge of ['requests', 'queries', 'rows', 'errors', 'pendingApprovals'] as const) {
        if (reference[gauge] === 0) assert.equal(estimate[gauge], 0);
        else {
          assert.ok(
            Math.abs(estimate[gauge] - reference[gauge]) / reference[gauge] <= 0.01 + 1e-12,
            `${gauge} bucket ${index}`,
          );
        }
      }
    }

    for (const [path, code, status] of [
      ['/workbench/overview/history?limit=0', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?limit=501', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?since=abc', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?since=200&until=100', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?step=0', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?before=-1', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?before=abc', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?aggregate=median', 'E_VIEW_BAD_INPUT', 422],
      ['/workbench/overview/history?quantiles=median', 'E_VIEW_BAD_INPUT', 422],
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


function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error('condition was not met in time'));
        return;
      }
      setTimeout(check, 5);
    };
    check();
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('WorkbenchOverviewHistoryStore persists a bounded document and restores it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-overview-persist-'));
  const filePath = join(dir, 'nested', WORKBENCH_OVERVIEW_HISTORY_FILE);
  let clock = 1000;
  try {
    const store = new WorkbenchOverviewHistoryStore({
      maxSamples: 2,
      now: () => clock,
      filePath,
    });
    store.record(overview(1));
    clock = 2000;
    store.record(overview(3, 2));
    clock = 3000;
    store.record(overview(6, 5));
    assert.equal(store.size, 2);
    assert.equal(store.dropped, 1);
    assert.equal(existsSync(filePath), true);
    assert.deepEqual(readdirSync(join(dir, 'nested')), [WORKBENCH_OVERVIEW_HISTORY_FILE]);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      total: number;
      dropped: number;
      samples: { at: number }[];
    };
    assert.equal(stored.schema, 1);
    assert.equal(stored.total, 3);
    assert.equal(stored.dropped, 1);
    assert.deepEqual(stored.samples.map((sample) => sample.at), [2000, 3000]);

    const restored = new WorkbenchOverviewHistoryStore({ maxSamples: 5, filePath });
    assert.equal(restored.size, 2);
    assert.equal(restored.dropped, 1);
    const summary = restored.query();
    assert.equal(summary.total, 3);
    assert.equal(summary.dropped, 1);
    assert.equal(summary.matched, 2);
    assert.deepEqual(summary.points.map((point) => [point.at, point.requests]), [
      [2000, 3],
      [3000, 6],
    ]);
    const stepped = restored.query({ step: 5000 });
    assert.equal(stepped.points.length, 1);
    assert.equal(stepped.points[0]?.samples, 2);
    assert.deepEqual(stepped.points[0]?.deltas, { requests: 3, queries: 3, rows: 3 });

    const trimmed = new WorkbenchOverviewHistoryStore({ maxSamples: 1, filePath });
    assert.equal(trimmed.size, 1);
    assert.equal(trimmed.dropped, 2);
    const trimmedSummary = trimmed.query();
    assert.equal(trimmedSummary.total, 3);
    assert.equal(trimmedSummary.dropped, 2);
    assert.deepEqual(trimmedSummary.points.map((point) => point.at), [3000]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewHistoryStore ignores malformed persisted documents and tolerates write failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-overview-malformed-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_HISTORY_FILE);
  const validOverview = overview(1);
  const base = { schema: 1, total: 1, dropped: 0, samples: [{ at: 1000, overview: validOverview }] };
  const malformed: unknown[] = [
    'not-json',
    [],
    { ...base, schema: 2 },
    { schema: 1, total: -1, dropped: 0, samples: [] },
    { schema: 1, total: 1, dropped: -1, samples: [] },
    { schema: 1, total: 1, dropped: 0, samples: 'not-array' },
    { schema: 1, total: 1, dropped: 0, samples: [{ at: 1000, overview: validOverview }, { at: 2000, overview: validOverview }] },
    { schema: 1, total: 5, dropped: 0, samples: [{ at: 1000, overview: validOverview }] },
    { ...base, removed: -1 },
    { ...base, removed: 0.5 },
    { ...base, removed: '0' },
    { ...base, removed: 1 },
    { ...base, samples: [null] },
    { ...base, samples: [{ at: -1, overview: validOverview }] },
    { ...base, samples: [{ at: 1.5, overview: validOverview }] },
    { ...base, samples: [{ at: '1000', overview: validOverview }] },
    { schema: 1, total: 2, dropped: 0, samples: [{ at: 2000, overview: validOverview }, { at: 1000, overview: validOverview }] },
    { ...base, samples: [{ at: 1000, overview: { invalid: true } }] },
  ];
  try {
    for (const document of malformed) {
      writeFileSync(filePath, typeof document === 'string' ? document : JSON.stringify(document));
      const store = new WorkbenchOverviewHistoryStore({ filePath });
      assert.equal(store.size, 0);
      assert.equal(store.query().total, 0);
      assert.deepEqual(store.query().points, []);
    }
    writeFileSync(filePath, JSON.stringify(base));
    const loaded = new WorkbenchOverviewHistoryStore({ filePath });
    assert.equal(loaded.size, 1);
    assert.equal(loaded.query().total, 1);

    const blocked = join(dir, 'blocked');
    writeFileSync(blocked, 'not a directory');
    const store = new WorkbenchOverviewHistoryStore({
      filePath: join(blocked, WORKBENCH_OVERVIEW_HISTORY_FILE),
    });
    const sample = store.record(validOverview);
    assert.equal(sample.at > 0, true);
    assert.equal(store.size, 1);
    assert.equal(store.query().total, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewSampler samples on a fixed interval, swallows errors and is idempotent', async () => {
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS, 30000);
  assert.equal(MIN_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS, 10);
  assert.equal(MAX_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS, 3600000);
  for (const intervalMs of [0, 9, 1.5, Number.NaN, 3600001]) {
    assert.throws(
      () => new WorkbenchOverviewSampler({ sample: () => {}, intervalMs }),
      (error: unknown) => error instanceof RangeError,
    );
  }
  let calls = 0;
  const sampler = new WorkbenchOverviewSampler({
    intervalMs: 15,
    sample: () => {
      calls += 1;
      if (calls === 1) throw new Error('sample failed');
    },
  });
  assert.equal(sampler.intervalMs, 15);
  assert.equal(sampler.running, false);
  sampler.stop();
  assert.equal(sampler.running, false);
  try {
    sampler.start();
    sampler.start();
    assert.equal(sampler.running, true);
    await waitFor(() => calls >= 3);
    sampler.stop();
    sampler.stop();
    assert.equal(sampler.running, false);
    const stoppedAt = calls;
    await delay(60);
    assert.equal(calls, stoppedAt);
  } finally {
    sampler.stop();
  }
});

test('workbench overview history is sampled in the background and survives a server restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-overview-restart-'));
  const startServer = async (sampleIntervalMs: number) => {
    const config = parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
      workbench: { overview: { sampleIntervalMs, maxSamples: 8, persistence: true } },
    });
    const server = createNovaServer(config);
    const listen = await server.listen();
    return { server, base: `http://${listen.host}:${listen.port}` };
  };
  try {
    const first = await startServer(15);
    let total = 0;
    try {
      const deadline = Date.now() + 5000;
      while (total < 2 && Date.now() < deadline) {
        const response = await fetch(`${first.base}/workbench/overview/history`);
        const body = (await response.json()) as { results: { total: number } };
        total = body.results.total;
        if (total < 2) await delay(15);
      }
      assert.equal(total >= 2, true);
      const steppedResponse = await fetch(
        `${first.base}/workbench/overview/history?limit=500&step=50`,
      );
      assert.equal(steppedResponse.status, 200);
      const stepped = (await steppedResponse.json()) as {
        results: { query: { step: number }; matched: number; points: { samples: number }[] };
      };
      assert.equal(stepped.results.query.step, 50);
      const folded = stepped.results.points.reduce((sum, point) => sum + point.samples, 0);
      assert.equal(folded, stepped.results.matched);
      const invalid = await fetch(`${first.base}/workbench/overview/history?step=0`);
      assert.equal(invalid.status, 422);
      await invalid.text();
    } finally {
      await first.server.close();
    }
    const filePath = join(dir, WORKBENCH_OVERVIEW_HISTORY_FILE);
    assert.equal(existsSync(filePath), true);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      total: number;
      dropped: number;
      samples: { at: number }[];
    };
    assert.equal(stored.samples.length, Math.min(stored.total, 8));
    assert.equal(stored.dropped + stored.samples.length, stored.total);

    const second = await startServer(0);
    try {
      const response = await fetch(`${second.base}/workbench/overview/history?limit=500`);
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        results: { total: number; dropped: number; points: { at: number }[] };
      };
      assert.equal(body.results.total, stored.total);
      assert.equal(body.results.dropped, stored.dropped);
      assert.deepEqual(
        body.results.points.map((point) => point.at),
        stored.samples.map((sample) => sample.at),
      );
    } finally {
      await second.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewHistoryStore pages samples with before and validates the cursor', () => {
  let clock = 1000;
  const store = new WorkbenchOverviewHistoryStore({ maxSamples: 4, now: () => clock });
  store.record(overview(1));
  clock = 2000;
  store.record(overview(2, 2));
  clock = 3000;
  store.record(overview(3, 3));
  clock = 4000;
  store.record(overview(4, 4));

  const first = store.query({ limit: 2 });
  assert.equal(first.matched, 4);
  assert.equal(first.nextBefore, 3000);
  assert.deepEqual(first.points.map((point) => point.at), [3000, 4000]);

  const second = store.query({ limit: 2, before: first.nextBefore! });
  assert.equal(second.matched, 4);
  assert.equal(second.query.before, 3000);
  assert.equal(second.nextBefore, null);
  assert.deepEqual(second.points.map((point) => point.at), [1000, 2000]);

  const empty = store.query({ limit: 2, before: 1000 });
  assert.deepEqual(empty.points, []);
  assert.equal(empty.nextBefore, null);
  assert.equal(empty.matched, 4);

  for (const before of [-1, 1.5, Number.NaN]) {
    assert.throws(
      () => store.query({ before }),
      (error: unknown) => error instanceof RangeError,
    );
  }
});

test('WorkbenchOverviewHistoryStore deletes ranges, tracks removed counts and exports documents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-overview-retention-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_HISTORY_FILE);
  let clock = 1000;
  try {
    const store = new WorkbenchOverviewHistoryStore({ maxSamples: 5, now: () => clock, filePath });
    for (let index = 1; index <= 5; index += 1) {
      clock = index * 1000;
      store.record(overview(index, index));
    }
    assert.equal(store.removed, 0);
    assert.equal(store.removeRange({ since: 2000, until: 4000 }), 3);
    assert.equal(store.size, 2);
    assert.equal(store.removed, 3);
    assert.equal(store.dropped, 0);
    assert.deepEqual(store.query().points.map((point) => point.at), [1000, 5000]);
    assert.equal(store.query().total, 5);

    // A range that matches nothing leaves the ring and the persisted document untouched.
    const before = readFileSync(filePath, 'utf8');
    assert.equal(store.removeRange({ since: 9000, until: null }), 0);
    assert.equal(readFileSync(filePath, 'utf8'), before);
    assert.equal(store.removed, 3);
    assert.throws(() => store.removeRange({ since: 9, until: 1 }), (error: unknown) => error instanceof RangeError);

    const persisted = JSON.parse(before) as { removed: number; samples: { at: number }[] };
    assert.equal(persisted.removed, 3);
    assert.deepEqual(persisted.samples.map((sample) => sample.at), [1000, 5000]);

    const exportedAt = 1_700_000_000_000;
    const all = JSON.parse(store.exportRange({ since: null, until: null }, exportedAt)) as {
      schema: number;
      exportedAt: string;
      range: { since: number | null; until: number | null };
      total: number;
      dropped: number;
      removed: number;
      count: number;
      samples: { at: number }[];
    };
    assert.equal(all.schema, 1);
    assert.equal(all.exportedAt, '2023-11-14T22:13:20.000Z');
    assert.deepEqual(all.range, { since: null, until: null });
    assert.equal(all.total, 5);
    assert.equal(all.dropped, 0);
    assert.equal(all.removed, 3);
    assert.equal(all.count, 2);
    assert.deepEqual(all.samples.map((sample) => sample.at), [1000, 5000]);
    const windowed = JSON.parse(store.exportRange({ since: 4000, until: null }, exportedAt)) as {
      range: { since: number | null; until: number | null };
      count: number;
      samples: { at: number }[];
    };
    assert.deepEqual(windowed.range, { since: 4000, until: null });
    assert.equal(windowed.count, 1);
    assert.deepEqual(windowed.samples.map((sample) => sample.at), [5000]);

    const restored = new WorkbenchOverviewHistoryStore({ maxSamples: 5, filePath });
    assert.equal(restored.removed, 3);
    assert.equal(restored.size, 2);
    assert.equal(restored.query().total, 5);
    const restoredExport = JSON.parse(
      restored.exportRange({ since: null, until: null }, exportedAt),
    ) as { removed: number; count: number };
    assert.equal(restoredExport.removed, 3);
    assert.equal(restoredExport.count, 2);

    // Trimming on restore keeps the newest samples and accounts the cut as dropped.
    const trimmed = new WorkbenchOverviewHistoryStore({ maxSamples: 1, filePath });
    assert.equal(trimmed.size, 1);
    assert.equal(trimmed.removed, 3);
    assert.equal(trimmed.dropped, 1);
    assert.equal(trimmed.query().total, 5);
    assert.deepEqual(trimmed.query().points.map((point) => point.at), [5000]);

    // Documents written before retention existed load with zero removed samples.
    const legacyFile = join(dir, 'legacy.json');
    writeFileSync(
      legacyFile,
      JSON.stringify({ schema: 1, total: 1, dropped: 0, samples: [{ at: 1000, overview: overview(1) }] }),
    );
    const legacy = new WorkbenchOverviewHistoryStore({ filePath: legacyFile });
    assert.equal(legacy.removed, 0);
    assert.equal(legacy.size, 1);
    const countedFile = join(dir, 'counted.json');
    writeFileSync(
      countedFile,
      JSON.stringify({
        schema: 1,
        total: 2,
        dropped: 0,
        removed: 1,
        samples: [{ at: 1000, overview: overview(1) }],
      }),
    );
    const counted = new WorkbenchOverviewHistoryStore({ filePath: countedFile });
    assert.equal(counted.removed, 1);
    assert.equal(counted.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview history export and range deletion flow through real HTTP', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-overview-retention-http-'));
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const options = { overviewHistoryRetainRoles: ['history-admin'] };
  const server = createNovaServer(config, options);
  const listen = await server.listen();
  const base = `http://${listen.host}:${listen.port}`;
  try {
    for (let index = 0; index < 3; index += 1) {
      const response = await fetch(`${base}/workbench/overview`);
      assert.equal(response.status, 200);
      await response.text();
      await delay(3);
    }
    const historyBody = (await (await fetch(`${base}/workbench/overview/history`)).json()) as {
      results: { total: number; points: { at: number }[] };
    };
    assert.equal(historyBody.results.total, 3);
    const times = historyBody.results.points.map((point) => point.at);
    assert.equal(times.length, 3);
    assert.equal(times[0]! < times[1]! && times[1]! < times[2]!, true);

    const exported = await fetch(`${base}/workbench/overview/history/export`);
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(exported.headers.get('x-workbench-transport'), 'http');
    assert.match(
      exported.headers.get('content-disposition') ?? '',
      /^attachment; filename="overview-history-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json"$/,
    );
    const exportedText = await exported.text();
    const exportedBody = JSON.parse(exportedText) as {
      schema: number;
      range: { since: number | null; until: number | null };
      total: number;
      dropped: number;
      removed: number;
      count: number;
      samples: { at: number }[];
    };
    assert.equal(exportedBody.schema, 1);
    assert.deepEqual(exportedBody.range, { since: null, until: null });
    assert.equal(exportedBody.total, 3);
    assert.equal(exportedBody.dropped, 0);
    assert.equal(exportedBody.removed, 0);
    assert.equal(exportedBody.count, 3);
    assert.deepEqual(exportedBody.samples.map((sample) => sample.at), times);

    const windowed = await fetch(
      `${base}/workbench/overview/history/export?since=${times[1]}&until=${times[1]}`,
    );
    assert.equal(windowed.status, 200);
    const windowedBody = JSON.parse(await windowed.text()) as {
      range: { since: number | null; until: number | null };
      count: number;
      samples: { at: number }[];
    };
    assert.deepEqual(windowedBody.range, { since: times[1], until: times[1] });
    assert.equal(windowedBody.count, 1);
    assert.deepEqual(windowedBody.samples.map((sample) => sample.at), [times[1]]);

    for (const [path, status, code] of [
      ['/workbench/overview/history/export?since=abc', 422, 'E_VIEW_BAD_INPUT'],
      [`/workbench/overview/history/export?since=${times[2]}&until=${times[0]}`, 422, 'E_VIEW_BAD_INPUT'],
      ['/workbench/overview/history/export?limit=1', 400, 'E_VALIDATION_FAILED'],
    ] as const) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, status, path);
      const body = (await response.json()) as { code?: string };
      assert.equal(body.code, code, path);
    }

    const forbidden = await fetch(`${base}/workbench/overview/history?since=${times[0]}`, {
      method: 'DELETE',
    });
    assert.equal(forbidden.status, 403);
    assert.equal(((await forbidden.json()) as { code?: string }).code, 'E_VIEW_FORBIDDEN');
    const adminHeaders = { 'x-novadb-roles': 'history-admin' };
    const unbounded = await fetch(`${base}/workbench/overview/history`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(unbounded.status, 422);
    assert.equal(((await unbounded.json()) as { code?: string }).code, 'E_VIEW_BAD_INPUT');
    const unknownKey = await fetch(`${base}/workbench/overview/history?since=0&extra=1`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(unknownKey.status, 400);
    assert.equal(((await unknownKey.json()) as { code?: string }).code, 'E_VALIDATION_FAILED');

    const previewed = await fetch(
      `${base}/workbench/overview/history?since=${times[0]}&until=${times[0]}&dryRun=true`,
      { method: 'DELETE', headers: adminHeaders },
    );
    assert.equal(previewed.status, 200);
    const previewBody = (await previewed.json()) as {
      results: {
        removed: number;
        range: { since: number | null; until: number | null };
        dryRun: boolean;
        audit: {
          sequence: number;
          action: string;
          actor: string;
          since: number | null;
          until: number | null;
          removed: number;
        };
      };
    };
    assert.deepEqual(previewBody.results.range, { since: times[0], until: times[0] });
    assert.equal(previewBody.results.removed, 1);
    assert.equal(previewBody.results.dryRun, true);
    assert.equal(previewBody.results.audit.sequence, 1);
    assert.equal(previewBody.results.audit.action, 'history.previewed');
    assert.equal(previewBody.results.audit.actor, 'root@platform');
    assert.equal(previewBody.results.audit.since, times[0]);
    assert.equal(previewBody.results.audit.removed, 1);

    const untouched = (await (await fetch(`${base}/workbench/overview/history`)).json()) as {
      results: { total: number };
    };
    assert.equal(untouched.results.total, 3);

    const deleted = await fetch(
      `${base}/workbench/overview/history?since=${times[0]}&until=${times[0]}`,
      { method: 'DELETE', headers: adminHeaders },
    );
    assert.equal(deleted.status, 200);
    const deletedBody = (await deleted.json()) as {
      results: {
        removed: number;
        range: { since: number | null; until: number | null };
        dryRun: boolean;
        audit: { sequence: number; action: string; removed: number };
      };
    };
    assert.equal(deletedBody.results.removed, 1);
    assert.deepEqual(deletedBody.results.range, { since: times[0], until: times[0] });
    assert.equal(deletedBody.results.dryRun, false);
    assert.equal(deletedBody.results.audit.sequence, 2);
    assert.equal(deletedBody.results.audit.action, 'history.deleted');
    assert.equal(deletedBody.results.audit.removed, 1);

    const auditPage = (await (await fetch(`${base}/workbench/overview/history/audit`)).json()) as {
      results: {
        events: { sequence: number; action: string }[];
        total: number;
        nextBefore: number | null;
      };
    };
    assert.equal(auditPage.results.total, 2);
    assert.deepEqual(
      auditPage.results.events.map((entry) => entry.action),
      ['history.deleted', 'history.previewed'],
    );
    assert.equal(auditPage.results.nextBefore, null);

    const remaining = (await (await fetch(`${base}/workbench/overview/history`)).json()) as {
      results: { total: number; points: { at: number }[] };
    };
    assert.equal(remaining.results.total, 3);
    assert.deepEqual(remaining.results.points.map((point) => point.at), [times[1], times[2]]);
    const afterDelete = JSON.parse(
      await (await fetch(`${base}/workbench/overview/history/export`)).text(),
    ) as { removed: number; count: number; samples: { at: number }[] };
    assert.equal(afterDelete.removed, 1);
    assert.equal(afterDelete.count, 2);
    assert.deepEqual(afterDelete.samples.map((sample) => sample.at), [times[1], times[2]]);
  } finally {
    await server.close();
  }

  const restarted = createNovaServer(config, options);
  const restartedListen = await restarted.listen();
  try {
    const body = JSON.parse(
      await (
        await fetch(
          `http://${restartedListen.host}:${restartedListen.port}/workbench/overview/history/export`,
        )
      ).text(),
    ) as { removed: number; count: number; total: number };
    assert.equal(body.removed, 1);
    assert.equal(body.count, 2);
    assert.equal(body.total, 3);
    const restartedAudit = (await (
      await fetch(
        `http://${restartedListen.host}:${restartedListen.port}/workbench/overview/history/audit`,
      )
    ).json()) as { results: { total: number; events: { action: string }[] } };
    assert.equal(restartedAudit.results.total, 2);
    assert.deepEqual(
      restartedAudit.results.events.map((entry) => entry.action),
      ['history.deleted', 'history.previewed'],
    );
  } finally {
    await restarted.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('history store previews a window without mutating samples or counters', () => {
  let clock = 1_000;
  const store = new WorkbenchOverviewHistoryStore({ maxSamples: 10, now: () => clock });
  for (let index = 0; index < 3; index += 1) {
    store.record(overview(index + 1));
    clock += 10;
  }
  const before = store.query().points.map((point) => point.at);
  assert.deepEqual(before, [1_000, 1_010, 1_020]);
  const preview = store.previewRange({ since: 1_000, until: 1_010 });
  assert.equal(preview, 2);
  assert.equal(store.size, 3);
  assert.equal(store.removed, 0);
  assert.deepEqual(store.query().points.map((point) => point.at), before);
  assert.equal(store.removeRange({ since: 1_000, until: 1_010 }), preview);
  assert.equal(store.size, 1);
  assert.equal(store.removed, 2);
  assert.equal(store.previewRange({ since: 0, until: 0 }), 0);
  assert.equal(store.previewRange({ since: 500, until: null }), 1);
  assert.equal(store.previewRange({ since: 2_000, until: null }), 0);
  assert.equal(store.previewRange({ since: null, until: 5_000 }), 1);
});
