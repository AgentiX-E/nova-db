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
  openMetricColumnarTable,
  parseMetricsIndexSnapshot,
  parseMetricsIndexSnapshotChain,
  parsePromql,
  type PromqlSeries,
} from '@agentix-e/novadb-extension-monitor';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  MONITOR_COLUMNAR_DIR,
  MONITOR_INDEX_SNAPSHOT_DIR,
} from '../src/http/monitor-index-snapshots.ts';

interface RunningServer {
  readonly base: string;
  readonly server: NovaServer;
  readonly dir: string;
}

function baseName(tenant: string, table: string): string {
  return `${Buffer.from(tenant, 'utf8').toString('base64url')}.${Buffer.from(table, 'utf8').toString('base64url')}`;
}

function snapshotPath(dir: string, tenant = 'default', table = 'obs_metrics'): string {
  return join(dir, MONITOR_INDEX_SNAPSHOT_DIR, `${baseName(tenant, table)}.ndjson`);
}

function columnarPaths(
  dir: string,
  tenant = 'default',
  table = 'obs_metrics',
): { manifestPath: string; segmentsPath: string } {
  const base = baseName(tenant, table);
  return {
    manifestPath: join(dir, MONITOR_COLUMNAR_DIR, `${base}.manifest.json`),
    segmentsPath: join(dir, MONITOR_COLUMNAR_DIR, `${base}.segments.bin`),
  };
}

async function start(
  dir: string,
  options: { debounceMs?: number; readDirs?: readonly string[]; columnar?: boolean } = {},
): Promise<RunningServer> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const snapshots = {
    debounceMs: options.debounceMs ?? 0,
    ...(options.readDirs === undefined ? {} : { readDirs: options.readDirs }),
    ...(options.columnar === undefined ? {} : { columnar: options.columnar }),
  };
  const server = createNovaServer(config, { monitorIndexSnapshots: snapshots });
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

function vectorValue(payload: unknown, job: string): string | undefined {
  const data = (payload as { data: { result: Array<{ metric: Record<string, string>; value: [number, string] }> } }).data;
  return data.result.find((entry) => entry.metric['job'] === job)?.value[1];
}

async function waitFor(check: () => boolean, message: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function poisonSnapshot(path: string, revision: number, value: number): void {
  const parsed = parseMetricsIndexSnapshot(readFileSync(path, 'utf8'), revision);
  assert.notEqual(parsed, null);
  const series: PromqlSeries[] = parsed!.allSeries().map((entry) => ({
    labels: entry.labels,
    samples: entry.samples.map((sample) => ({ timestampMs: sample.timestampMs, value })),
  }));
  const text = `${[...metricsIndexSnapshotLines(new MetricsIndex(series), revision)].join('\n')}\n`;
  writeFileSync(path, text, 'utf8');
}

test('columnar table is written by default, preferred on restart and skipped when disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-columnar-'));
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\nm{job="b"} 2 1700000000000\n');
    const first = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(first, 'a'), '1');
    const revision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();

    const paths = columnarPaths(dir);
    assert.equal(existsSync(paths.manifestPath), true);
    assert.equal(existsSync(paths.segmentsPath), true);
    const table = openMetricColumnarTable({ ...paths, expectedRevision: revision });
    assert.notEqual(table, null);
    assert.equal(table!.seriesCount, 2);
    assert.equal(table!.sampleCount, 2);

    poisonSnapshot(snapshotPath(dir), revision, 999);
    running = await start(dir);
    const restored = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(restored, 'a'), '1');
    assert.equal(vectorValue(restored, 'b'), '2');
    assert.notEqual(
      parseMetricsIndexSnapshot(readFileSync(snapshotPath(dir), 'utf8'), revision),
      null,
    );
    await running.server.close();

    running = await start(dir, { columnar: false });
    const fallback = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(fallback, 'a'), '999');
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('columnar tables are isolated per tenant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-columnar-'));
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
    await writeText(running.base, 'm{job="a"} 7 1700000000000\n', 'tenant-two');
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000', 'tenant-one'), 'a'),
      '1',
    );
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000', 'tenant-two'), 'a'),
      '7',
    );
    const oneRevision = running.server.engine.tableRevision('obs_metrics', 'tenant-one');
    const twoRevision = running.server.engine.tableRevision('obs_metrics', 'tenant-two');
    await running.server.close();

    const manifests = readdirSync(join(dir, MONITOR_COLUMNAR_DIR)).filter((name) =>
      name.endsWith('.manifest.json'),
    );
    assert.equal(manifests.length, 2);
    poisonSnapshot(snapshotPath(dir, 'tenant-one'), oneRevision, 999);
    poisonSnapshot(snapshotPath(dir, 'tenant-two'), twoRevision, 999);
    running = await start(dir);
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000', 'tenant-one'), 'a'),
      '1',
    );
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000', 'tenant-two'), 'a'),
      '7',
    );
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('insert-only writes after a columnar restore rebuild and refresh the columnar table', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-columnar-'));
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\n');
    await query(running.base, '/api/v1/query?query=m&time=1700000000');
    const firstRevision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();

    running = await start(dir);
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000'), 'a'),
      '1',
    );
    await writeText(running.base, 'm{job="a"} 5 1700000060000\n');
    const inserted = await query(running.base, '/api/v1/query?query=m&time=1700000060');
    assert.equal(vectorValue(inserted, 'a'), '5');
    const nextRevision = running.server.engine.tableRevision('obs_metrics', 'default');
    assert.equal(nextRevision > firstRevision, true);
    await running.server.close();

    const paths = columnarPaths(dir);
    const table = openMetricColumnarTable({ ...paths, expectedRevision: nextRevision });
    assert.notEqual(table, null);
    assert.equal(table!.sampleCount, 2);
    poisonSnapshot(snapshotPath(dir), nextRevision, 999);
    running = await start(dir);
    const latest = await query(running.base, '/api/v1/query?query=m&time=1700000060');
    assert.equal(vectorValue(latest, 'a'), '5');
    const earlier = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(earlier, 'a'), '1');
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('delta appends leave the columnar table stale until a base rewrite refreshes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-columnar-'));
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\n');
    await query(running.base, '/api/v1/query?query=m&time=1700000000');
    const firstRevision = running.server.engine.tableRevision('obs_metrics', 'default');
    await waitFor(
      () => openMetricColumnarTable({ ...columnarPaths(dir), expectedRevision: firstRevision }) !== null,
      'initial columnar base',
    );
    await writeText(running.base, 'm{job="b"} 3 1700000000000\n');
    const afterDelta = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(afterDelta, 'b'), '3');
    const deltaRevision = running.server.engine.tableRevision('obs_metrics', 'default');
    await waitFor(
      () =>
        parseMetricsIndexSnapshotChain(readFileSync(snapshotPath(dir), 'utf8'), deltaRevision)
          ?.documents === 2,
      'delta document',
    );
    assert.equal(
      openMetricColumnarTable({ ...columnarPaths(dir), expectedRevision: deltaRevision }),
      null,
    );
    assert.notEqual(
      openMetricColumnarTable({ ...columnarPaths(dir), expectedRevision: firstRevision }),
      null,
    );
    await running.server.close();

    running = await start(dir);
    const chained = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(chained, 'a'), '1');
    assert.equal(vectorValue(chained, 'b'), '3');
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
    const overwritten = await query(running.base, '/api/v1/query?query=m&time=1700000020');
    assert.equal(vectorValue(overwritten, 'c'), '9');
    const deleteItem = await fetch(`${running.base}/tables/obs_metrics/items/manual`, {
      method: 'DELETE',
    });
    assert.equal(deleteItem.status, 204);
    await deleteItem.text();
    const afterDelete = await query(running.base, '/api/v1/query?query=m&time=1700000020');
    assert.equal(vectorValue(afterDelete, 'c'), undefined);
    const baseRevision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();

    const manifest = JSON.parse(readFileSync(columnarPaths(dir).manifestPath, 'utf8')) as {
      revision: number;
    };
    assert.equal(manifest.revision, baseRevision);
    poisonSnapshot(snapshotPath(dir), baseRevision, 999);
    running = await start(dir);
    const refreshed = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(refreshed, 'a'), '1');
    assert.equal(vectorValue(refreshed, 'b'), '3');
    assert.equal(vectorValue(refreshed, 'c'), undefined);
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt columnar block fails once and self-heals through the snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-columnar-'));
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\n');
    await query(running.base, '/api/v1/query?query=m&time=1700000000');
    const revision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();

    const paths = columnarPaths(dir);
    const manifest = JSON.parse(readFileSync(paths.manifestPath, 'utf8')) as {
      blockIndex: number[][];
    };
    const block = manifest.blockIndex[0]!;
    const data = readFileSync(paths.segmentsPath);
    data.fill(0xff, block[4]!, block[4]! + block[5]!);
    writeFileSync(paths.segmentsPath, data);
    running = await start(dir);
    const broken = await fetch(`${running.base}/api/v1/query?query=m&time=1700000000`);
    assert.equal(broken.status, 500);
    const problem = (await broken.json()) as { code: string };
    assert.equal(problem.code, 'E_MONITOR_COLUMNAR_CORRUPT');
    const healed = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(healed, 'a'), '1');
    await running.server.close();

    const repaired = openMetricColumnarTable({ ...paths, expectedRevision: revision });
    assert.notEqual(repaired, null);
    assert.deepEqual(repaired!.query(parsePromql('count(m)'), 1700000000000), {
      kind: 'vector',
      samples: [{ labels: {}, value: 1 }],
    });
    running = await start(dir);
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000'), 'a'),
      '1',
    );
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt columnar table with an unusable snapshot rebuilds from rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-columnar-'));
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\n');
    await query(running.base, '/api/v1/query?query=m&time=1700000000');
    const revision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();

    const paths = columnarPaths(dir);
    writeFileSync(snapshotPath(dir), 'not a snapshot\n', 'utf8');
    const manifest = JSON.parse(readFileSync(paths.manifestPath, 'utf8')) as {
      blockIndex: number[][];
    };
    const block = manifest.blockIndex[0]!;
    const data = readFileSync(paths.segmentsPath);
    data.fill(0xff, block[4]!, block[4]! + block[5]!);
    writeFileSync(paths.segmentsPath, data);
    running = await start(dir);
    const broken = await fetch(`${running.base}/api/v1/query?query=m&time=1700000000`);
    assert.equal(broken.status, 500);
    const rebuilt = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(rebuilt, 'a'), '1');
    await running.server.close();

    assert.notEqual(
      parseMetricsIndexSnapshot(readFileSync(snapshotPath(dir), 'utf8'), revision),
      null,
    );
    const repaired = openMetricColumnarTable({ ...paths, expectedRevision: revision });
    assert.notEqual(repaired, null);
    assert.equal(repaired!.seriesCount, 1);
    running = await start(dir);
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000'), 'a'),
      '1',
    );
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replicas restore columnar tables from a shared directory and write locally', async () => {
  const shared = mkdtempSync(join(tmpdir(), 'novadb-monitor-shared-'));
  const local = mkdtempSync(join(tmpdir(), 'novadb-monitor-local-'));
  let primary = await start(shared);
  let replica: RunningServer | null = null;
  try {
    await writeText(primary.base, 'm{job="a"} 1 1700000000000\n');
    await query(primary.base, '/api/v1/query?query=m&time=1700000000');
    const revision = primary.server.engine.tableRevision('obs_metrics', 'default');
    await primary.server.close();
    poisonSnapshot(snapshotPath(shared), revision, 999);
    const before = {
      manifest: readFileSync(columnarPaths(shared).manifestPath),
      segments: readFileSync(columnarPaths(shared).segmentsPath),
      snapshot: readFileSync(snapshotPath(shared)),
    };
    replica = await start(local);
    await writeText(replica.base, 'm{job="a"} 1 1700000000000\n');
    await query(replica.base, '/api/v1/query?query=m&time=1700000000');
    await replica.server.close();
    rmSync(snapshotPath(local));
    rmSync(columnarPaths(local).manifestPath);
    rmSync(columnarPaths(local).segmentsPath);
    replica = await start(local, { readDirs: [join(shared, MONITOR_INDEX_SNAPSHOT_DIR)] });
    const restored = await query(replica.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(restored, 'a'), '1');
    await writeText(replica.base, 'm{job="b"} 2 1700000000000\n');
    const updated = await query(replica.base, '/api/v1/query?query=m&time=1700000000');
    assert.equal(vectorValue(updated, 'b'), '2');
    const localRevision = replica.server.engine.tableRevision('obs_metrics', 'default');
    await replica.server.close();

    assert.deepEqual(readFileSync(columnarPaths(shared).manifestPath), before.manifest);
    assert.deepEqual(readFileSync(columnarPaths(shared).segmentsPath), before.segments);
    assert.deepEqual(readFileSync(snapshotPath(shared)), before.snapshot);
    const localTable = openMetricColumnarTable({
      ...columnarPaths(local),
      expectedRevision: localRevision,
    });
    assert.notEqual(localTable, null);
    assert.equal(localTable!.seriesCount, 2);
  } finally {
    await primary.server.close();
    if (replica !== null) await replica.server.close();
    rmSync(shared, { recursive: true, force: true });
    rmSync(local, { recursive: true, force: true });
  }
});

test('columnar directory failures never block snapshots or queries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-columnar-'));
  writeFileSync(join(dir, MONITOR_COLUMNAR_DIR), 'blocked', 'utf8');
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\n');
    await query(running.base, '/api/v1/query?query=m&time=1700000000');
    const revision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();
    const parsed = parseMetricsIndexSnapshot(readFileSync(snapshotPath(dir), 'utf8'), revision);
    assert.notEqual(parsed, null);
    assert.equal(parsed!.seriesCount, 1);
    running = await start(dir);
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000'), 'a'),
      '1',
    );
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('columnar replace failures clean up temporary files and keep snapshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-columnar-'));
  mkdirSync(join(dir, MONITOR_COLUMNAR_DIR), { recursive: true });
  const paths = columnarPaths(dir);
  mkdirSync(paths.segmentsPath);
  let running = await start(dir);
  try {
    await writeText(running.base, 'm{job="a"} 1 1700000000000\n');
    await query(running.base, '/api/v1/query?query=m&time=1700000000');
    const revision = running.server.engine.tableRevision('obs_metrics', 'default');
    await running.server.close();
    assert.notEqual(
      parseMetricsIndexSnapshot(readFileSync(snapshotPath(dir), 'utf8'), revision),
      null,
    );
    assert.equal(existsSync(paths.manifestPath), false);
    assert.deepEqual(
      readdirSync(join(dir, MONITOR_COLUMNAR_DIR)).filter((name) => name.includes('.tmp')),
      [],
    );
    running = await start(dir);
    assert.equal(
      vectorValue(await query(running.base, '/api/v1/query?query=m&time=1700000000'), 'a'),
      '1',
    );
    await running.server.close();
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
