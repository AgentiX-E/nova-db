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
  headers: Headers;
  json: Record<string, unknown> | null;
}

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-manifest-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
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
  return {
    status: response.status,
    headers: response.headers,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.equal(asRecord(result.json).code, code);
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  return asRecord(result.json.results);
}

function cursorFor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

test('table manifests are sealed, addressable, immutable and paginated', async () => {
  const ts = await start();
  try {
    const created = await call(ts.base, 'POST', '/tables', {
      tableName: 'orders',
      key: { partitionKey: 'id' },
    });
    assert.equal(created.status, 202);
    const firstList = await call(ts.base, 'GET', '/manifests');
    assert.equal(firstList.status, 200);
    const listed = resultsOf(firstList);
    const manifests = listed.manifests as Record<string, unknown>[];
    assert.equal(listed.nextCursor, null);
    assert.equal(manifests.length, 1);
    const manifest = manifests[0]!;
    assert.match(String(manifest.manifestId), /^tm-[0-9a-f]{16}$/);
    assert.equal(manifest.kind, 'TABLE_MANIFEST');
    assert.equal(manifest.sealLsn, 1);
    assert.match(String(manifest.stateHash), /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(manifest.interval, { fromLsn: 1, toLsn: 1 });
    assert.equal(manifest.jobId, 'job-1');
    assert.ok(!Number.isNaN(Date.parse(String(manifest.createdAt))));

    const direct = await call(ts.base, 'GET', `/manifests/${String(manifest.manifestId)}`);
    assert.equal(direct.status, 200);
    assert.deepEqual(resultsOf(direct).manifest, manifest);
    const again = await call(ts.base, 'GET', `/manifests/${String(manifest.manifestId)}`);
    assert.equal(again.status, 200);
    assert.deepEqual(resultsOf(again).manifest, manifest);

    assertProblem(await call(ts.base, 'GET', '/manifests/tm-missing'), 404, 'E_MANIFEST_NOT_FOUND');
    assertProblem(await call(ts.base, 'GET', `/manifests/${String(manifest.manifestId)}?x=1`), 400, 'E_VALIDATION_FAILED');

    const view = await call(ts.base, 'POST', '/views', {
      name: 'orders_sql',
      lang: 'sql',
      columns: { id: 'INT64' },
    });
    assert.equal(view.status, 201);
    const patched = await call(ts.base, 'PATCH', '/tables/orders', {
      analyticsPolicy: { sql: 'orders_sql' },
    });
    assert.equal(patched.status, 200);
    const afterPatch = (resultsOf(await call(ts.base, 'GET', '/manifests')).manifests as Record<string, unknown>[]);
    assert.equal(afterPatch.length, 2);
    assert.notEqual(afterPatch[1]!.manifestId, manifest.manifestId);
    assert.equal(afterPatch[1]!.jobId, null);
    assert.equal(afterPatch[1]!.sealLsn, 3);

    const backfillOnly = await call(ts.base, 'PATCH', '/tables/orders', { backfill: true });
    assert.equal(backfillOnly.status, 202);
    const afterBackfill = (resultsOf(await call(ts.base, 'GET', '/manifests')).manifests as Record<string, unknown>[]);
    assert.equal(afterBackfill.length, 2);

    assert.equal(asRecord(asRecord(backfillOnly.json).results).jobId, 'job-4');
    const both = await call(ts.base, 'PATCH', '/tables/orders', {
      indexes: ['idx_status'],
      backfill: true,
    });
    assert.equal(both.status, 202);
    const afterBoth = (resultsOf(await call(ts.base, 'GET', '/manifests')).manifests as Record<string, unknown>[]);
    assert.equal(afterBoth.length, 3);
    assert.equal(afterBoth[2]!.jobId, 'job-5');
    assert.equal(typeof afterBoth[2]!.jobId, 'string');

    await call(ts.base, 'POST', '/tables', { tableName: 'users', key: { partitionKey: 'id' } });
    const all = resultsOf(await call(ts.base, 'GET', '/manifests'));
    const items = all.manifests as Record<string, unknown>[];
    assert.equal(items.length, 4);
    assert.equal(ts.server.engine.manifestCount, 4);

    const page1 = await call(ts.base, 'GET', '/manifests?limit=2');
    assert.equal(page1.status, 200);
    const page1Results = resultsOf(page1);
    assert.equal((page1Results.manifests as unknown[]).length, 2);
    const nextCursor = page1Results.nextCursor;
    assert.equal(typeof nextCursor, 'string');
    assert.equal(
      page1.headers.get('link'),
      `</manifests?cursor=${encodeURIComponent(String(nextCursor))}>; rel="next"`,
    );
    const page2 = await call(
      ts.base,
      'GET',
      `/manifests?limit=2&cursor=${encodeURIComponent(String(nextCursor))}`,
    );
    const page2Results = resultsOf(page2);
    assert.equal((page2Results.manifests as unknown[]).length, 2);
    assert.equal(page2Results.nextCursor, null);
    const ids = [
      ...(page1Results.manifests as Record<string, unknown>[]),
      ...(page2Results.manifests as Record<string, unknown>[]),
    ].map((entry) => entry.manifestId);
    assert.deepEqual(ids.sort(), items.map((entry) => entry.manifestId).sort());

    assertProblem(await call(ts.base, 'GET', '/manifests?limit=0'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/manifests?cursor=not-a-cursor'), 400, 'E_VALIDATION_FAILED');
    assertProblem(
      await call(ts.base, 'GET', `/manifests?cursor=${cursorFor({ v: 1, epoch: 'other', afterLsn: 1, afterId: 'x' })}`),
      409,
      'E_EPOCH_FENCED',
    );
    assertProblem(
      await call(ts.base, 'GET', `/manifests?cursor=${cursorFor({ v: 1, epoch: ts.server.engine.epoch, afterLsn: 'x', afterId: 'y' })}`),
      400,
      'E_VALIDATION_FAILED',
    );
    const sameLsnCursor = cursorFor({
      v: 1,
      epoch: ts.server.engine.epoch,
      afterLsn: 1,
      afterId: String(manifest.manifestId),
    });
    const remaining = resultsOf(await call(ts.base, 'GET', `/manifests?cursor=${sameLsnCursor}`));
    assert.equal((remaining.manifests as unknown[]).length, 3);

    const cluster = await call(ts.base, 'GET', '/cluster?include=manifests');
    const clusterManifests = asRecord(asRecord(asRecord(cluster.json).results).cluster).manifests;
    assert.equal(asRecord(clusterManifests).items instanceof Array, true);
    assert.equal((asRecord(clusterManifests).items as unknown[]).length, 4);
  } finally {
    await ts.close();
  }
});
