import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import { ObjectStoreRegistry } from '../src/http/storage-registry.ts';
import {
  createBuiltinObjectStoreRegistrations,
  createGcsObjectStoreRegistration,
} from '../src/index.ts';
import { FakeGcsServer } from './support/fake-gcs.ts';

const CREDS = { accessToken: 'gcs-test-token' };

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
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

function resultsOf(result: HttpResult): Record<string, unknown> {
  return asRecord(result.json?.['results'] ?? null);
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  assert.equal(result.json['engineWriteDelta'], 0);
}

function assertOk(result: HttpResult, status = 200): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
}

interface TestHarness {
  readonly base: string;
  readonly root: string;
  close(): Promise<void>;
}

async function startNova(
  gcs: FakeGcsServer,
  options: { readonly maxAttempts?: number } = {},
): Promise<TestHarness> {
  const root = mkdtempSync(join(tmpdir(), 'novadb-gcs-http-'));
  const registry = new ObjectStoreRegistry([
    ...createBuiltinObjectStoreRegistrations({ fileRoot: join(root, 'files') }),
    createGcsObjectStoreRegistration({
      bucket: gcs.bucket,
      endpoint: gcs.endpoint,
      credentials: CREDS,
      ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
      retryBaseDelayMs: 0,
      retryMaxDelayMs: 1,
    }),
  ]);
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage: {
      fsync: false,
      tiers: [{ tier: 'archive', location: 'gs://novadb-archive/snapshots' }],
    },
  });
  const server = createNovaServer(config, { objectStoreRegistry: registry });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root,
    async close(): Promise<void> {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function createTable(
  base: string,
  name: string,
  lifecycleRule?: Record<string, number>,
): Promise<void> {
  const response = await call(base, 'POST', '/tables', {
    tableName: name,
    key: { partitionKey: 'pk' },
    ...(lifecycleRule === undefined ? {} : { lifecycleRule }),
  });
  assert.equal(response.status, 202, JSON.stringify(response.json));
}

async function currentLsn(base: string, table: string): Promise<number> {
  const response = await call(base, 'GET', `/tables/${table}`);
  assertOk(response);
  const applied = response.json?.['applied'];
  assert.equal(typeof applied, 'number');
  return applied as number;
}

async function seedRows(
  base: string,
  table: string,
  rows: ReadonlyArray<{ readonly pk: string; readonly value: unknown }>,
): Promise<number> {
  const response = await call(base, 'POST', `/tables/${table}/items`, {
    items: rows.map((row) => ({
      op: 'PUT',
      key: { partitionKey: row.pk },
      value: row.value,
    })),
  });
  assertOk(response);
  const applied = response.json?.['applied'];
  assert.equal(typeof applied, 'number');
  return applied as number;
}

async function readRows(base: string, table: string): Promise<Record<string, unknown>[]> {
  const response = await call(base, 'GET', `/tables/${table}/items?limit=100`);
  assertOk(response);
  const rows = resultsOf(response)['rows'];
  assert.ok(Array.isArray(rows));
  return rows as Record<string, unknown>[];
}

test('snapshots capture, restore, override and recycle through a bearer-authorized GCS endpoint', async () => {
  const gcs = new FakeGcsServer({ ...CREDS });
  await gcs.start();
  const nova = await startNova(gcs);
  try {
    const backends = await call(nova.base, 'GET', '/admin/storage/backends');
    assertOk(backends);
    const listed = resultsOf(backends)['backends'] as Record<string, unknown>[];
    const gcsBackend = listed.find((entry) => entry['name'] === 'novadb-gcs');
    assert.ok(gcsBackend !== undefined);
    assert.equal(gcsBackend['backendName'], 'gcs');
    assert.deepEqual(gcsBackend['schemes'], ['gs']);

    const tiers = await call(nova.base, 'GET', '/admin/storage/tiers');
    assertOk(tiers);
    assert.deepEqual(resultsOf(tiers)['tiers'], [
      {
        tier: 'archive',
        location: 'gs://novadb-archive/snapshots',
        backendId: 'novadb-gcs',
        priority: 0,
      },
    ]);

    await createTable(nova.base, 'orders', { archiveRetentionSeconds: 0 });
    const lsn = await seedRows(nova.base, 'orders', [
      { pk: 'a', value: { n: 1 } },
      { pk: 'b', value: { n: 2 } },
      { pk: 'c', value: { n: 3 } },
    ]);
    const created = await call(nova.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
      chunks: 2,
    });
    assertOk(created);
    const createdResults = resultsOf(created);
    assert.equal(createdResults['snapshotId'], 's1');
    assert.equal(createdResults['location'], 'gs://novadb-archive/snapshots/s1');
    assert.equal(createdResults['applied'], lsn);
    assert.equal(asRecord(created.json?.['checks'])['engineWriteDelta'], 0);
    assert.equal(gcs.keys().length, 2);
    for (const key of gcs.keys()) {
      assert.match(key, /^snapshots\/objects\/[0-9a-f]{64}$/);
    }

    const fetched = await call(nova.base, 'GET', '/snapshots/s1');
    assertOk(fetched);
    const descriptor = resultsOf(fetched);
    assert.equal(descriptor['backendId'], 'novadb-gcs');
    assert.equal(descriptor['location'], 'gs://novadb-archive/snapshots/s1');
    const chunks = descriptor['chunks'] as Record<string, unknown>[];
    assert.deepEqual(
      chunks.map((chunk) => chunk['key']),
      chunks.map((chunk) => `snapshots/objects/${chunk['sha256'] as string}`),
    );
    assert.deepEqual(
      gcs.keys().sort(),
      chunks.map((chunk) => chunk['key'] as string).sort(),
    );
    const documentText = chunks
      .map((chunk) => gcs.objectBody(chunk['key'] as string)!.toString('utf8'))
      .join('');
    const document = asRecord(JSON.parse(documentText));
    assert.equal(document['formatVersion'], 1);
    assert.equal(document['lsn'], lsn);
    assert.equal((document['entries'] as unknown[]).length, 3);
    assert.equal(asRecord(document['table'])['name'], 'orders');

    await seedRows(nova.base, 'orders', [{ pk: 'd', value: { n: 4 } }]);
    const removed = await call(nova.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'DELETE', key: { partitionKey: 'b' } }],
    });
    assertOk(removed);
    const mutatedLsn = removed.json?.['applied'] as number;
    assert.ok(mutatedLsn > lsn);
    assert.deepEqual(
      (await readRows(nova.base, 'orders')).map(
        (row) => asRecord(row['key'])['partitionKey'],
      ),
      ['a', 'c', 'd'],
    );

    const restored = await call(nova.base, 'POST', '/snapshots/s1/restore');
    assertOk(restored);
    assert.equal(resultsOf(restored)['restoredTier'], 'hot');
    assert.ok((resultsOf(restored)['applied'] as number) > mutatedLsn);
    assert.deepEqual(
      (await readRows(nova.base, 'orders')).map((row) => [
        asRecord(row['key'])['partitionKey'],
        row['value'],
      ]),
      [
        ['a', { n: 1 }],
        ['b', { n: 2 }],
        ['c', { n: 3 }],
      ],
    );

    const deleted = await call(nova.base, 'DELETE', '/snapshots/s1');
    assertOk(deleted);
    assert.deepEqual(resultsOf(deleted), {
      applied: resultsOf(restored)['applied'],
      physicalRecycle: false,
    });
    assert.equal(gcs.keys().length, 2);
    const recycled = await call(nova.base, 'POST', '/snapshots/recycle');
    assertOk(recycled);
    assert.deepEqual(resultsOf(recycled), { recycled: ['s1'], failed: [] });
    assert.deepEqual(gcs.keys(), []);
    assertProblem(await call(nova.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');

    await createTable(nova.base, 'events', { archiveRetentionSeconds: 0 });
    await seedRows(nova.base, 'events', [{ pk: 'e1', value: { kind: 'click' } }]);
    const patched = await call(nova.base, 'PATCH', '/tables/events', {
      archive: { location: 'gs://novadb-archive/table-archive' },
    });
    assertOk(patched);
    assert.deepEqual(asRecord(resultsOf(patched)['table'])['archive'], {
      location: 'gs://novadb-archive/table-archive',
      backendId: 'novadb-gcs',
    });
    const overrideSnapshot = await call(nova.base, 'POST', '/snapshots', {
      table: 'events',
      lsn: await currentLsn(nova.base, 'events'),
      chunks: 1,
    });
    assertOk(overrideSnapshot);
    assert.equal(
      resultsOf(overrideSnapshot)['location'],
      'gs://novadb-archive/table-archive/s2',
    );
    const overrideDescriptor = resultsOf(await call(nova.base, 'GET', '/snapshots/s2'));
    assert.equal(overrideDescriptor['backendId'], 'novadb-gcs');
    const overrideSha = (overrideDescriptor['chunks'] as Record<string, unknown>[])[0]!['sha256'] as string;
    assert.deepEqual(gcs.keys(), [`table-archive/objects/${overrideSha}`]);
    await seedRows(nova.base, 'events', [{ pk: 'e2', value: { kind: 'view' } }]);
    const restoredOverride = await call(nova.base, 'POST', '/snapshots/s2/restore');
    assertOk(restoredOverride);
    assert.deepEqual(
      (await readRows(nova.base, 'events')).map((row) => [
        asRecord(row['key'])['partitionKey'],
        row['value'],
      ]),
      [['e1', { kind: 'click' }]],
    );
    assert.equal(gcs.authFailures, 0);
  } finally {
    await nova.close();
    await gcs.close();
  }
});

test('gcs failures surface as snapshot problems and keep retries and recycle safe', async () => {
  const gcs = new FakeGcsServer({ ...CREDS });
  await gcs.start();
  const nova = await startNova(gcs, { maxAttempts: 2 });
  try {
    await createTable(nova.base, 'orders', { archiveRetentionSeconds: 0 });
    const lsn = await seedRows(nova.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(nova.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
      chunks: 1,
    });
    assertOk(created);
    assert.equal(resultsOf(created)['snapshotId'], 's1');
    const s1Descriptor = resultsOf(await call(nova.base, 'GET', '/snapshots/s1'));
    const key = (s1Descriptor['chunks'] as Record<string, unknown>[])[0]!['key'] as string;
    const original = gcs.objects.get(key);
    assert.ok(original !== undefined);

    gcs.objects.set(key, { body: Buffer.from('corrupt'), lastModified: new Date() });
    assertProblem(
      await call(nova.base, 'POST', '/snapshots/s1/restore'),
      409,
      'E_SNAPSHOT_CORRUPT',
    );

    gcs.objects.delete(key);
    const beforeMissing = gcs.requests.length;
    assertProblem(
      await call(nova.base, 'POST', '/snapshots/s1/restore'),
      502,
      'E_SNAPSHOT_READ_FAILED',
    );
    const missingRequests = gcs.requests.slice(beforeMissing);
    assert.equal(missingRequests.length, 1);
    assert.equal(missingRequests[0]!.method, 'GET');
    assert.equal(await currentLsn(nova.base, 'orders'), lsn);

    await createTable(nova.base, 'broken', { archiveRetentionSeconds: 0 });
    await seedRows(nova.base, 'broken', [{ pk: 'b', value: { n: 2 } }]);
    let uploadRequests = 0;
    gcs.fault = (request, response) => {
      if (request.method === 'POST') {
        uploadRequests += 1;
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(
          '{"error":{"code":503,"message":"try later","errors":[{"reason":"backendError"}]}}',
        );
        return true;
      }
      return false;
    };
    assertProblem(
      await call(nova.base, 'POST', '/snapshots', {
        table: 'broken',
        lsn: await currentLsn(nova.base, 'broken'),
        chunks: 2,
      }),
      502,
      'E_SNAPSHOT_WRITE_FAILED',
    );
    assert.equal(uploadRequests, 2);
    assert.deepEqual(gcs.keys(), []);
    assertProblem(await call(nova.base, 'GET', '/snapshots/s2'), 404, 'E_NOT_FOUND');

    gcs.fault = null;
    const recovered = await call(nova.base, 'POST', '/snapshots', {
      table: 'broken',
      lsn: await currentLsn(nova.base, 'broken'),
      chunks: 1,
    });
    assertOk(recovered);
    assert.equal(resultsOf(recovered)['snapshotId'], 's3');
    const s3Descriptor = resultsOf(await call(nova.base, 'GET', '/snapshots/s3'));
    const s3Key = `snapshots/objects/${(s3Descriptor['chunks'] as Record<string, unknown>[])[0]!['sha256'] as string}`;
    assert.deepEqual(gcs.keys(), [s3Key]);
    assertOk(await call(nova.base, 'DELETE', '/snapshots/s3'));

    gcs.fault = (request, response) => {
      if (request.method === 'DELETE') {
        response.writeHead(500);
        response.end();
        return true;
      }
      return false;
    };
    const failedRecycle = await call(nova.base, 'POST', '/snapshots/recycle');
    assertOk(failedRecycle);
    const failedResults = resultsOf(failedRecycle);
    assert.deepEqual(failedResults['recycled'], []);
    const failures = failedResults['failed'] as Record<string, unknown>[];
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!['snapshotId'], 's3');
    assert.equal(failures[0]!['code'], 'E_SNAPSHOT_RECYCLE_FAILED');
    assert.match(failures[0]!['message'] as string, /HTTP 500/);
    assert.deepEqual(gcs.keys(), [s3Key]);

    gcs.fault = null;
    const recycled = await call(nova.base, 'POST', '/snapshots/recycle');
    assertOk(recycled);
    assert.deepEqual(resultsOf(recycled), { recycled: ['s3'], failed: [] });
    assert.deepEqual(gcs.keys(), []);
    assert.equal(gcs.authFailures, 0);
  } finally {
    gcs.fault = null;
    await nova.close();
    await gcs.close();
  }
});
