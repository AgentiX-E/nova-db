import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MetricsIndex,
  metricsIndexSnapshotLines,
  parseMetricsIndexSnapshot,
} from '@agentix-e/novadb-extension-monitor';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  MONITOR_INDEX_SNAPSHOT_DIR,
  MonitorIndexSnapshotStore,
} from '../src/http/monitor-index-snapshots.ts';

interface MutableSeries {
  readonly labels: Readonly<Record<string, string>>;
  readonly samples: Array<{ timestampMs: number; value: number }>;
}

function rewriteSnapshot(
  path: string,
  currentRevision: number,
  nextRevision: number,
  mutate: (series: MutableSeries[]) => void,
): void {
  const parsed = parseMetricsIndexSnapshot(readFileSync(path, 'utf8'), currentRevision);
  assert.notEqual(parsed, null);
  const series: MutableSeries[] = parsed!.allSeries().map((entry) => ({
    labels: entry.labels,
    samples: entry.samples.map((sample) => ({ ...sample })),
  }));
  mutate(series);
  const mutant = new MetricsIndex(series);
  const text = `${[...metricsIndexSnapshotLines(mutant, nextRevision)].join('\n')}\n`;
  writeFileSync(path, text, 'utf8');
}

function seriesByJob(series: MutableSeries[], job: string): MutableSeries {
  const found = series.find((entry) => entry.labels['job'] === job);
  assert.notEqual(found, undefined, `missing series ${job}`);
  return found!;
}

interface RunningServer {
  base: string;
  server: NovaServer;
  dir: string;
}

async function start(dir: string, debounceMs = 0): Promise<RunningServer> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, { monitorIndexSnapshots: { debounceMs } });
  const { host, port } = await server.listen();
  return { base: `http://${host}:${port}`, server, dir };
}

async function writeText(base: string, body: string, tenant?: string): Promise<void> {
  const headers: Record<string, string> = { 'content-type': 'text/plain; version=0.0.4' };
  if (tenant !== undefined) headers['x-nova-tenant'] = tenant;
  const response = await fetch(`${base}/ingestion/prometheus/text`, {
    method: 'POST',
    headers,
    body,
  });
  assert.equal(response.status, 200);
  await response.text();
}

async function query(base: string, path: string, tenant?: string): Promise<unknown> {
  const response = await fetch(`${base}${path}`, {
    headers: tenant === undefined ? {} : { 'x-nova-tenant': tenant },
  });
  assert.equal(response.status, 200);
  return response.json();
}

function snapshotPath(dir: string, tenant: string, table: string): string {
  return join(
    dir,
    MONITOR_INDEX_SNAPSHOT_DIR,
    `${Buffer.from(tenant, 'utf8').toString('base64url')}.${Buffer.from(table, 'utf8').toString('base64url')}.ndjson`,
  );
}

function vectorValue(payload: unknown, job: string): string | undefined {
  const data = (payload as { data: { result: Array<{ metric: Record<string, string>; value: [number, string] }> } }).data;
  return data.result.find((entry) => entry.metric['job'] === job)?.value[1];
}

async function waitForFile(path: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('metrics index snapshot is loaded after restart instead of rebuilding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-snapshot-'));
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\nm{job="b"} 2 1700000000000\n');
    const first = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(first, 'a'), '1');
    assert.equal(vectorValue(first, 'b'), '2');
    const revision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();

    const path = snapshotPath(dir, 'default', 'obs_metrics');
    const stored = parseMetricsIndexSnapshot(readFileSync(path, 'utf8'), revision);
    assert.notEqual(stored, null);
    assert.equal(stored!.seriesCount, 2);

    // Poison the persisted value while keeping counts and checksum valid: if
    // the restarted server serves 999 it must have loaded the snapshot instead
    // of rebuilding from the engine rows.
    rewriteSnapshot(path, revision, revision, (series) => {
      seriesByJob(series, 'a').samples[0]!.value = 999;
    });
    running = await start(dir);
    const restored = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(restored, 'a'), '999');
    assert.equal(vectorValue(restored, 'b'), '2');
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stale snapshot revision is ignored, rebuilt and overwritten', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-snapshot-'));
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\n');
    await query(running.base, '/api/v1/query?query=m&time=1700000000');
    const revision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();

    const path = snapshotPath(dir, 'default', 'obs_metrics');
    rewriteSnapshot(path, revision, revision + 1, (series) => {
      seriesByJob(series, 'a').samples[0]!.value = 777;
    });
    running = await start(dir);
    const rebuilt = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(rebuilt, 'a'), '1');
    await running.server.close();

    const refreshed = parseMetricsIndexSnapshot(readFileSync(path, 'utf8'), revision);
    assert.notEqual(refreshed, null);
    assert.equal(refreshed!.allSeries()[0]!.samples[0]!.value, 1);
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt snapshot falls back to a rebuild and is replaced', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-snapshot-'));
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 4 1700000000000\n');
    await query(running.base, '/api/v1/query?query=m&time=1700000000');
    const revision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();

    const path = snapshotPath(dir, 'default', 'obs_metrics');
    writeFileSync(path, 'not a snapshot\n', 'utf8');
    running = await start(dir);
    const rebuilt = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(rebuilt, 'a'), '4');
    await running.server.close();

    const refreshed = parseMetricsIndexSnapshot(readFileSync(path, 'utf8'), revision);
    assert.notEqual(refreshed, null);
    assert.equal(refreshed!.seriesCount, 1);
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('overwrites and deletes refresh the persisted snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-snapshot-'));
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\n');
    await query(running.base, '/api/v1/query?query=m&time=1700000000');
    const row = {
      id: 'manual',
      name: 'm',
      value: 9,
      timestamp: '1700000020000000000',
      attributes: { job: 'c' },
    };
    const put = await fetch(`${running.base}/tables/obs_metrics/items/manual`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(row),
    });
    assert.equal(put.status, 200);
    await put.text();
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000020'), 'c'),
      '9',
    );
    const replace = await fetch(`${running.base}/tables/obs_metrics/items/manual`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...row, value: 11 }),
    });
    assert.equal(replace.status, 200);
    await replace.text();
    await query(running.base, '/api/v1/query?query=m&time=1700000020');
    await running.server.close();

    running = await start(dir);
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000020'), 'c'),
      '11',
    );
    const removed = await fetch(`${running.base}/tables/obs_metrics/items/manual`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204);
    await removed.text();
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000020'), 'c'),
      undefined,
    );
    await running.server.close();

    running = await start(dir);
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000020'), 'c'),
      undefined,
    );
    assert.deepEqual(await query(running.base, '/api/v1/label/job/values'), {
      status: 'success',
      data: ['a'],
    });
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshots are isolated per tenant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-snapshot-'));
  let running = await start(dir);
  try {
    for (const tenantId of ['tenant-one', 'tenant-two']) {
      const created = await fetch(`${running.base}/tenants`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tenantId,
          displayName: tenantId,
          quota: { concurrency: 8, rows: 100, bytes: 100_000 },
        }),
      });
      assert.equal(created.status, 201);
      await created.text();
    }
    await writeText(running.base, 'm{job="a"} 1 1700000000000\n', 'tenant-one');
    await writeText(running.base, 'm{job="a"} 5 1700000000000\n', 'tenant-two');
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000', 'tenant-one'), 'a'),
      '1',
    );
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000', 'tenant-two'), 'a'),
      '5',
    );
    const oneRevision = running.server.engine.tableRevision('obs_metrics', 'tenant-one');
    await running.server.close();

    const onePath = snapshotPath(dir, 'tenant-one', 'obs_metrics');
    const twoPath = snapshotPath(dir, 'tenant-two', 'obs_metrics');
    assert.notEqual(onePath, twoPath);
    assert.notEqual(parseMetricsIndexSnapshot(readFileSync(onePath, 'utf8'), oneRevision), null);
    rewriteSnapshot(onePath, oneRevision, oneRevision, (series) => {
      seriesByJob(series, 'a').samples[0]!.value = 999;
    });

    running = await start(dir);
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000', 'tenant-one'), 'a'),
      '999',
    );
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000', 'tenant-two'), 'a'),
      '5',
    );
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshot store merges schedules, flushes chunks and tolerates write failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-snapshot-store-'));
  try {
    const store = new MonitorIndexSnapshotStore({ dir: join(dir, 'snapshots') });
    assert.notEqual(store.pathFor('a.b', 'c'), store.pathFor('a', 'b.c'));
    assert.ok(store.pathFor('tenant', 'table').endsWith('.ndjson'));
    assert.equal(store.load('tenant', 'table', 0), null);
    await store.flush();

    const first = new MetricsIndex([
      { labels: { __name__: 'm', job: 'a' }, samples: [{ timestampMs: 1_000, value: 1 }] },
    ]);
    const second = new MetricsIndex([
      { labels: { __name__: 'm', job: 'a' }, samples: [{ timestampMs: 1_000, value: 2 }] },
    ]);
    store.schedule('tenant', 'table', 4, first);
    store.schedule('tenant', 'table', 5, second);
    await store.flush();
    // Concurrent flushes enqueue the same key twice; the second task observes
    // an empty slot and exits cleanly.
    store.schedule('dup', 'table', 1, first);
    await Promise.all([store.flush(), store.flush()]);
    assert.notEqual(store.load('dup', 'table', 1), null);
    const merged = store.load('tenant', 'table', 5);
    assert.notEqual(merged, null);
    assert.equal(merged!.allSeries()[0]!.samples[0]!.value, 2);
    assert.equal(store.load('tenant', 'table', 4), null);

    // Timer-driven writes without calling flush.
    const timerStore = new MonitorIndexSnapshotStore({
      dir: join(dir, 'timers'),
      debounceMs: 5,
    });
    timerStore.schedule('t', 'timer', 1, first);
    const timerPath = timerStore.pathFor('t', 'timer');
    await waitForFile(timerPath);
    assert.notEqual(timerStore.load('t', 'timer', 1), null);
    timerStore.schedule('t', 'timer', 2, second);
    timerStore.schedule('u', 'other', 3, second);
    await timerStore.flush();
    assert.equal(timerStore.load('t', 'timer', 2)!.allSeries()[0]!.samples[0]!.value, 2);
    assert.equal(timerStore.load('u', 'other', 3)!.seriesCount, 1);

    // Large snapshot exercises chunked writes.
    const bigSeries = Array.from({ length: 20_000 }, (_, i) => ({
      labels: { __name__: 'hc', id: `id_${i}`, zone: 'z' },
      samples: Array.from({ length: 8 }, (__, j) => ({
        timestampMs: 1_000 + j * 1_000 + i,
        value: Math.sin(i * 0.7 + j * 1.3) * 1e6 + i,
      })),
    }));
    const big = new MetricsIndex(bigSeries);
    const bigStore = new MonitorIndexSnapshotStore({ dir: join(dir, 'big') });
    bigStore.schedule('t', 'big', 9, big);
    await bigStore.flush();
    const restoredBig = bigStore.load('t', 'big', 9);
    assert.notEqual(restoredBig, null);
    assert.equal(restoredBig!.seriesCount, 20_000);

    // Directory creation failure (parent path is a file) is swallowed.
    const blockedPath = join(dir, 'blocked');
    writeFileSync(blockedPath, 'x', 'utf8');
    const blocked = new MonitorIndexSnapshotStore({ dir: join(blockedPath, 'nested') });
    blocked.schedule('t', 'x', 1, first);
    await blocked.flush();
    assert.equal(blocked.load('t', 'x', 1), null);

    // Rename failure (target path occupied by a directory) cleans up the temp
    // file and leaves the existing directory untouched.
    const failureStore = new MonitorIndexSnapshotStore({ dir: join(dir, 'failure') });
    const blockedTarget = failureStore.pathFor('t', 'tbl');
    mkdirSync(blockedTarget, { recursive: true });
    failureStore.schedule('t', 'tbl', 1, first);
    await failureStore.flush();
    assert.deepEqual(readdirSync(blockedTarget), []);
    assert.deepEqual(
      readdirSync(join(dir, 'failure')).filter((name) => name.endsWith('.tmp')),
      [],
    );
    assert.equal(failureStore.load('t', 'tbl', 1), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
