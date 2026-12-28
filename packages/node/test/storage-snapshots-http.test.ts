import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';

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

class FaultyBackend implements IStorageBackend {
  readonly name = 'faulty';
  readonly inner: InMemoryStorageBackend;
  failUploadKey: string | null = null;
  failDeleteKey: string | null = null;
  failDownloadKey: string | null = null;
  failUploadCall: number | null = null;
  failDeleteCall: number | null = null;
  uploadCalls = 0;
  deleteCalls = 0;
  skipDownload = false;

  constructor(inner: InMemoryStorageBackend) {
    this.inner = inner;
  }

  async upload(sourcePath: string, destKey: string): Promise<void> {
    this.uploadCalls += 1;
    if (
      (this.failUploadKey !== null && destKey === this.failUploadKey) ||
      (this.failUploadCall !== null && this.uploadCalls === this.failUploadCall)
    ) {
      throw new Error('simulated upload failure');
    }
    await this.inner.upload(sourcePath, destKey);
  }

  async download(sourceKey: string, destPath: string): Promise<void> {
    if (this.failDownloadKey !== null && sourceKey === this.failDownloadKey) {
      throw new Error('simulated download failure');
    }
    if (this.skipDownload) return;
    await this.inner.download(sourceKey, destPath);
  }

  list(prefix: string): Promise<Array<{ key: string; size: number; lastModified: string }>> {
    return this.inner.list(prefix);
  }

  async delete(key: string): Promise<void> {
    this.deleteCalls += 1;
    if (
      (this.failDeleteKey !== null && key === this.failDeleteKey) ||
      (this.failDeleteCall !== null && this.deleteCalls === this.failDeleteCall)
    ) {
      throw new Error('simulated delete failure');
    }
    await this.inner.delete(key);
  }

  health(): Promise<{ ok: boolean; message?: string }> {
    return this.inner.health();
  }

  getUsageBytes(): Promise<number> {
    return this.inner.getUsageBytes();
  }
}

function registration(
  backend: IStorageBackend,
  overrides: Partial<ObjectStoreBackendRegistration> = {},
): ObjectStoreBackendRegistration {
  return {
    name: 'aws-s3',
    package: '@agentix-e/novadb-extension-aws',
    schemes: ['s3'],
    priority: 100,
    configEpoch: 1,
    globalEpoch: 1,
    backend,
    ...overrides,
  };
}

const S3_ARCHIVE_TIERS = [
  { tier: 'archive', location: 's3://novadb-archive/snapshots?region=us-east-1' },
];

interface TestServer {
  base: string;
  root: string;
  server: ReturnType<typeof createNovaServer>;
  close(): Promise<void>;
  closeKeep(): Promise<void>;
}

interface StartOptions {
  registry: ObjectStoreRegistry;
  root?: string;
  tiers?: readonly Record<string, unknown>[];
  ownedRoot?: boolean;
}

async function startServer(options: StartOptions): Promise<TestServer> {
  const owned = options.root === undefined;
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'novadb-snapshots-'));
  const storage: Record<string, unknown> = { fsync: false };
  if (options.tiers !== undefined) storage['tiers'] = options.tiers;
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage,
  });
  const server = createNovaServer(config, { objectStoreRegistry: options.registry });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root,
    server,
    async close(): Promise<void> {
      await server.close();
      if (owned && options.ownedRoot !== false) rmSync(root, { recursive: true, force: true });
    },
    async closeKeep(): Promise<void> {
      await server.close();
    },
  };
}

async function createTable(
  base: string,
  name: string,
  lifecycleRule?: Record<string, number | boolean>,
): Promise<void> {
  const response = await call(base, 'POST', '/tables', {
    tableName: name,
    key: { partitionKey: 'pk' },
    ...(lifecycleRule === undefined ? {} : { lifecycleRule }),
  });
  assert.equal(response.status, 202, JSON.stringify(response.json));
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

async function currentLsn(base: string, table: string): Promise<number> {
  const response = await call(base, 'GET', `/tables/${table}`);
  assertOk(response);
  const applied = response.json?.['applied'];
  assert.equal(typeof applied, 'number');
  return applied as number;
}

function stateFile(root: string): string {
  return join(root, 'storage-snapshots.json');
}

function readState(root: string): Record<string, unknown> {
  return JSON.parse(readFileSync(stateFile(root), 'utf8')) as Record<string, unknown>;
}

function writeState(root: string, state: Record<string, unknown>): void {
  writeFileSync(stateFile(root), JSON.stringify(state));
}

interface MemoryObject {
  data: Buffer;
  size: number;
  lastModified: string;
}

function memoryObjects(inner: InMemoryStorageBackend): Map<string, MemoryObject> {
  return (
    inner as unknown as { objects: Map<string, MemoryObject> }
  ).objects;
}

function rewriteSingleChunk(
  root: string,
  inner: InMemoryStorageBackend,
  data: Buffer,
): void {
  const state = readState(root);
  const snapshots = state['snapshots'] as Record<string, unknown>[];
  const record = snapshots[0]!;
  const chunks = record['chunks'] as Record<string, unknown>[];
  const chunk = chunks[0]!;
  const objects = memoryObjects(inner);
  const entry = objects.get(chunk['key'] as string);
  assert.ok(entry !== undefined);
  entry.data = data;
  entry.size = data.length;
  chunk['bytes'] = data.length;
  chunk['sha256'] = createHash('sha256').update(data).digest('hex');
  record['bytes'] = data.length;
  writeState(root, state);
}

test('snapshot capture, descriptor readback, restore and logical delete', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({ registry, tiers: S3_ARCHIVE_TIERS });
  try {
    await createTable(ts.base, 'orders', { archiveRetentionSeconds: 3600 });
    const lsn = await seedRows(ts.base, 'orders', [
      { pk: 'a', value: { n: 1 } },
      { pk: 'b', value: { n: 2 } },
      { pk: 'c', value: { n: 3 } },
    ]);

    const created = await call(ts.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
      chunks: 2,
    });
    assertOk(created);
    const createdResults = resultsOf(created);
    assert.equal(createdResults['snapshotId'], 's1');
    assert.equal(
      createdResults['location'],
      's3://novadb-archive/snapshots/s1?region=us-east-1',
    );
    assert.equal(createdResults['applied'], lsn);
    assert.equal(created.json?.['applied'], lsn);
    assert.equal(asRecord(created.json?.['checks'])['engineWriteDelta'], 0);
    assert.equal(createdResults['chunking'], 'fixed');
    assert.equal(createdResults['parentSnapshotId'], null);
    assert.equal(createdResults['chunks'], 2);
    assert.equal(createdResults['uploadedChunks'], 2);
    assert.equal(createdResults['reusedChunks'], 0);

    const fetched = await call(ts.base, 'GET', '/snapshots/s1');
    assertOk(fetched);
    const descriptor = resultsOf(fetched);
    assert.equal(descriptor['snapshotId'], 's1');
    assert.equal(descriptor['tenant'], 'default');
    assert.equal(descriptor['table'], 'orders');
    assert.equal(descriptor['lsn'], lsn);
    assert.equal(descriptor['location'], 's3://novadb-archive/snapshots/s1?region=us-east-1');
    assert.equal(descriptor['backendId'], 'aws-s3');
    assert.equal(descriptor['fencingToken'], `1:${lsn}`);
    assert.equal(descriptor['retentionSeconds'], 3600);
    assert.equal(descriptor['chunking'], 'fixed');
    assert.equal(descriptor['parentSnapshotId'], null);
    assert.equal(descriptor['reusedChunks'], 0);
    assert.equal(typeof descriptor['createdAt'], 'string');
    assert.equal(typeof descriptor['revision'], 'number');
    const chunks = descriptor['chunks'] as Record<string, unknown>[];
    assert.equal(chunks.length, 2);
    assert.deepEqual(
      chunks.map((chunk) => chunk['index']),
      [0, 1],
    );
    assert.equal(
      chunks.reduce((sum, chunk) => sum + (chunk['bytes'] as number), 0),
      descriptor['bytes'],
    );
    for (const chunk of chunks) {
      assert.equal(chunk['key'], `snapshots/objects/${chunk['sha256'] as string}`);
      assert.match(chunk['sha256'] as string, /^[0-9a-f]{64}$/);
    }
    const objects = await inner.list('snapshots/objects/');
    assert.deepEqual(
      objects.map((entry) => entry.key).sort(),
      chunks.map((chunk) => chunk['key'] as string).sort(),
    );
    assert.deepEqual(
      objects.map((entry) => entry.size).sort((left, right) => left - right),
      chunks.map((chunk) => chunk['bytes'] as number).sort((left, right) => left - right),
    );

    await seedRows(ts.base, 'orders', [
      { pk: 'a', value: { n: 10 } },
      { pk: 'd', value: { n: 4 } },
    ]);
    const removed = await call(ts.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'DELETE', key: { partitionKey: 'b' } }],
    });
    assertOk(removed);
    const mutatedLsn = removed.json?.['applied'] as number;
    assert.ok(mutatedLsn > lsn);
    const mutatedRows = await readRows(ts.base, 'orders');
    assert.deepEqual(
      mutatedRows.map((row) => asRecord(row['key'])['partitionKey']),
      ['a', 'c', 'd'],
    );

    const restored = await call(ts.base, 'POST', '/snapshots/s1/restore', {});
    assertOk(restored);
    const restoredResults = resultsOf(restored);
    assert.equal(restoredResults['restoredTier'], 'hot');
    const restoredLsn = restoredResults['applied'] as number;
    assert.ok(restoredLsn > mutatedLsn);
    assert.equal(restored.json?.['applied'], restoredLsn);
    const restoredRows = await readRows(ts.base, 'orders');
    assert.deepEqual(
      restoredRows.map((row) => [asRecord(row['key'])['partitionKey'], row['value']]),
      [
        ['a', { n: 1 }],
        ['b', { n: 2 }],
        ['c', { n: 3 }],
      ],
    );

    const repeat = await call(ts.base, 'POST', '/snapshots/s1/restore');
    assertOk(repeat);
    assert.equal(resultsOf(repeat)['applied'], restoredLsn);
    assert.equal(repeat.json?.['applied'], restoredLsn);

    const deleted = await call(ts.base, 'DELETE', '/snapshots/s1');
    assertOk(deleted);
    assert.deepEqual(resultsOf(deleted), {
      applied: restoredLsn,
      physicalRecycle: false,
    });
    assert.equal(asRecord(deleted.json?.['checks'])['engineWriteDelta'], 0);
    assert.equal((await inner.list('snapshots/objects/')).length, 2);

    assertProblem(await call(ts.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s1/restore'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(await call(ts.base, 'DELETE', '/snapshots/s1'), 404, 'E_NOT_FOUND');
  } finally {
    await ts.close();
  }
});

test('empty table snapshots restore by deleting later rows and survive restart', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({ registry, tiers: S3_ARCHIVE_TIERS });
  const root = ts.root;
  try {
    await createTable(ts.base, 'orders');
    const emptyLsn = await currentLsn(ts.base, 'orders');
    const created = await call(ts.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: emptyLsn,
      chunks: 1,
    });
    assertOk(created);
    assert.equal(resultsOf(created)['snapshotId'], 's1');

    const writtenLsn = await seedRows(ts.base, 'orders', [
      { pk: 'x', value: { n: 1 } },
      { pk: 'y', value: { n: 2 } },
    ]);
    assert.equal((await readRows(ts.base, 'orders')).length, 2);

    const restored = await call(ts.base, 'POST', '/snapshots/s1/restore');
    assertOk(restored);
    assert.ok((resultsOf(restored)['applied'] as number) > writtenLsn);
    assert.deepEqual(await readRows(ts.base, 'orders'), []);

    const second = await call(ts.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(ts.base, 'orders'),
      chunks: 4,
    });
    assertOk(second);
    assert.equal(resultsOf(second)['snapshotId'], 's2');
    const secondDescriptor = resultsOf(await call(ts.base, 'GET', '/snapshots/s2'));
    assert.equal((secondDescriptor['chunks'] as unknown[]).length, 4);
    assert.equal(secondDescriptor['fencingToken'], `2:${restored.json?.['applied']}`);

    await ts.closeKeep();
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root,
      tiers: S3_ARCHIVE_TIERS,
    });
    try {
      const fetched = await call(restarted.base, 'GET', '/snapshots/s1');
      assertOk(fetched);
      assert.equal(resultsOf(fetched)['snapshotId'], 's1');
      const third = await call(restarted.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(restarted.base, 'orders'),
        chunks: 1,
      });
      assertOk(third);
      assert.equal(resultsOf(third)['snapshotId'], 's3');
      assert.equal((await call(restarted.base, 'GET', '/snapshots/s30')).status, 404);
    } finally {
      await restarted.closeKeep();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot routes validate bodies and fail closed without writes', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({ registry, tiers: S3_ARCHIVE_TIERS });
  try {
    await createTable(ts.base, 'orders');
    const lsn = await currentLsn(ts.base, 'orders');

    const invalidBodies: unknown[] = [
      undefined,
      null,
      [],
      { table: 'orders', lsn, chunks: 0 },
      { table: 'orders', lsn, chunks: 65 },
      { table: 'orders', lsn, chunks: 1, extra: 1 },
      { table: '', lsn, chunks: 1 },
      { table: 'orders', lsn: lsn + 1, chunks: 1 },
    ];
    for (const body of invalidBodies.slice(0, 7)) {
      assertProblem(
        await call(ts.base, 'POST', '/snapshots', body),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    assertProblem(
      await call(ts.base, 'POST', '/snapshots', { table: 'orders', lsn: lsn + 1, chunks: 1 }),
      409,
      'E_SNAPSHOT_LSN_MISMATCH',
    );
    if (lsn > 0) {
      assertProblem(
        await call(ts.base, 'POST', '/snapshots', {
          table: 'orders',
          lsn: lsn - 1,
          chunks: 1,
        }),
        409,
        'E_SNAPSHOT_LSN_MISMATCH',
      );
    }
    assertProblem(
      await call(ts.base, 'POST', '/snapshots', { table: 'missing', lsn, chunks: 1 }),
      404,
      'E_TABLE_NOT_FOUND',
    );

    assertProblem(await call(ts.base, 'GET', '/snapshots/bad-id'), 404, 'E_NOT_FOUND');
    assertProblem(await call(ts.base, 'GET', '/snapshots/s99'), 404, 'E_NOT_FOUND');
    assertProblem(
      await call(ts.base, 'GET', '/snapshots/s1?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(await call(ts.base, 'DELETE', '/snapshots/s99'), 404, 'E_NOT_FOUND');
    assertProblem(
      await call(ts.base, 'DELETE', '/snapshots/s99?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s99/restore', { extra: 1 }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s99/restore', null),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s99/restore'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/recycle', { extra: 1 }),
      400,
      'E_VALIDATION_FAILED',
    );
    const recycled = await call(ts.base, 'POST', '/snapshots/recycle');
    assertOk(recycled);
    assert.deepEqual(resultsOf(recycled), { recycled: [], failed: [] });
    assert.deepEqual(await inner.list('snapshots/'), []);
  } finally {
    await ts.close();
  }
});

test('snapshot targets honor tiers, overrides and arbitration failures', async () => {
  const empty = await startServer({
    registry: new ObjectStoreRegistry(),
    tiers: S3_ARCHIVE_TIERS,
  });
  try {
    await createTable(empty.base, 'orders');
    const lsn = await currentLsn(empty.base, 'orders');
    assertProblem(
      await call(empty.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn,
        chunks: 1,
      }),
      503,
      'E_NO_BACKEND',
    );
    assertProblem(
      await call(empty.base, 'GET', '/snapshots/s1'),
      404,
      'E_NOT_FOUND',
    );
  } finally {
    await empty.close();
  }

  const fileBackend = new InMemoryStorageBackend();
  const partial = await startServer({
    registry: new ObjectStoreRegistry([
      registration(fileBackend, {
        name: 'local-file',
        package: '@agentix-e/novadb-node',
        schemes: ['file'],
      }),
    ]),
    tiers: [{ tier: 'hot', location: 'file:///var/lib/novadb/hot' }],
  });
  try {
    await createTable(partial.base, 'orders');
    assertProblem(
      await call(partial.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(partial.base, 'orders'),
        chunks: 1,
      }),
      503,
      'E_NO_BACKEND',
    );
  } finally {
    await partial.close();
  }

  const tied = await startServer({
    registry: new ObjectStoreRegistry([
      registration(new InMemoryStorageBackend()),
      registration(new InMemoryStorageBackend(), {
        name: 'gcs-s3',
        package: '@enterprise/novadb-ext-gcs',
      }),
    ]),
    tiers: S3_ARCHIVE_TIERS,
  });
  try {
    await createTable(tied.base, 'orders');
    assertProblem(
      await call(tied.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(tied.base, 'orders'),
        chunks: 1,
      }),
      409,
      'E_TIE_BROKEN',
    );
  } finally {
    await tied.close();
  }

  const awsInner = new InMemoryStorageBackend();
  const gcsInner = new InMemoryStorageBackend();
  const overrideServer = await startServer({
    registry: new ObjectStoreRegistry([
      registration(awsInner),
      registration(gcsInner, {
        name: 'gcs-s3',
        package: '@enterprise/novadb-ext-gcs',
        priority: 50,
      }),
    ]),
    tiers: [{ tier: 'hot', location: 'file:///var/lib/novadb/hot' }],
  });
  try {
    await createTable(overrideServer.base, 'orders');
    const patched = await call(overrideServer.base, 'PATCH', '/tables/orders', {
      archive: {
        location: 's3://override-bucket/arch',
        backendPriority: [
          {
            package: '@enterprise/novadb-ext-gcs',
            priority: 200,
            configEpoch: 1,
            globalEpoch: 1,
          },
        ],
      },
    });
    assertOk(patched);
    const snapshot = await call(overrideServer.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(overrideServer.base, 'orders'),
      chunks: 1,
    });
    assertOk(snapshot);
    assert.equal(resultsOf(snapshot)['location'], 's3://override-bucket/arch/s1');
    const descriptor = resultsOf(await call(overrideServer.base, 'GET', '/snapshots/s1'));
    assert.equal(descriptor['backendId'], 'gcs-s3');
    const chunks = descriptor['chunks'] as Record<string, unknown>[];
    const chunkKey = `arch/objects/${chunks[0]!['sha256'] as string}`;
    assert.equal(chunks[0]!['key'], chunkKey);
    assert.deepEqual(
      (await gcsInner.list('')).map((entry) => entry.key),
      [chunkKey],
    );
    assert.deepEqual(await awsInner.list(''), []);
  } finally {
    await overrideServer.close();
  }

  const localInner = new InMemoryStorageBackend();
  const localTier = await startServer({
    registry: new ObjectStoreRegistry([
      registration(localInner, {
        name: 'local-file',
        package: '@agentix-e/novadb-node',
        schemes: ['file'],
      }),
    ]),
  });
  try {
    await createTable(localTier.base, 'orders');
    const snapshot = await call(localTier.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(localTier.base, 'orders'),
      chunks: 1,
    });
    assertOk(snapshot);
    assert.equal(resultsOf(snapshot)['location'], 'file:///var/lib/novadb/archive/s1');
    const descriptor = resultsOf(await call(localTier.base, 'GET', '/snapshots/s1'));
    assert.equal(descriptor['backendId'], 'local-file');
    const localChunk = (descriptor['chunks'] as Record<string, unknown>[])[0]!;
    assert.equal(
      localChunk['key'],
      `var/lib/novadb/archive/objects/${localChunk['sha256'] as string}`,
    );
  } finally {
    await localTier.close();
  }

  const firstInner = new InMemoryStorageBackend();
  const echoedRoot = mkdtempSync(join(tmpdir(), 'novadb-snapshots-echo-'));
  const first = await startServer({
    registry: new ObjectStoreRegistry([
      registration(firstInner),
      registration(new InMemoryStorageBackend(), {
        name: 'gcs-s3',
        package: '@enterprise/novadb-ext-gcs',
        priority: 50,
      }),
    ]),
    tiers: S3_ARCHIVE_TIERS,
    root: echoedRoot,
  });
  try {
    await createTable(first.base, 'orders');
    const patched = await call(first.base, 'PATCH', '/tables/orders', {
      archive: { location: 's3://override-bucket/arch' },
    });
    assertOk(patched);
    await first.closeKeep();
    const second = await startServer({
      registry: new ObjectStoreRegistry([
        registration(new InMemoryStorageBackend(), { priority: 50 }),
        registration(new InMemoryStorageBackend(), {
          name: 'gcs-s3',
          package: '@enterprise/novadb-ext-gcs',
          priority: 200,
        }),
      ]),
      tiers: S3_ARCHIVE_TIERS,
      root: echoedRoot,
    });
    try {
      assertProblem(
        await call(second.base, 'POST', '/snapshots', {
          table: 'orders',
          lsn: await currentLsn(second.base, 'orders'),
          chunks: 1,
        }),
        409,
        'E_STORAGE_EPOCH_FENCED',
      );
    } finally {
      await second.closeKeep();
    }
  } finally {
    rmSync(echoedRoot, { recursive: true, force: true });
  }
});

test('snapshot upload failures roll back new chunks and keep the catalog untouched', async () => {
  const inner = new InMemoryStorageBackend();
  const faulty = new FaultyBackend(inner);
  const registry = new ObjectStoreRegistry([registration(faulty)]);
  const ts = await startServer({ registry, tiers: S3_ARCHIVE_TIERS });
  try {
    await createTable(ts.base, 'orders');
    await seedRows(ts.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const lsn = await currentLsn(ts.base, 'orders');

    // The second upload of the first request fails; the first chunk that was
    // already uploaded is rolled back so no object stays behind.
    faulty.failUploadCall = 2;
    assertProblem(
      await call(ts.base, 'POST', '/snapshots', { table: 'orders', lsn, chunks: 2 }),
      502,
      'E_SNAPSHOT_WRITE_FAILED',
    );
    assert.deepEqual(await inner.list('snapshots/'), []);

    faulty.failUploadCall = null;
    faulty.uploadCalls = 0;
    const second = await call(ts.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
      chunks: 2,
    });
    assertOk(second);
    assert.equal(resultsOf(second)['snapshotId'], 's2');
    assert.equal(resultsOf(second)['uploadedChunks'], 2);
    const descriptor = resultsOf(await call(ts.base, 'GET', '/snapshots/s2'));
    assert.equal(descriptor['fencingToken'], `2:${lsn}`);
    assert.equal((await inner.list('snapshots/objects/')).length, 2);
    assertProblem(await call(ts.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');

    // New content forces fresh uploads; when the second upload fails and the
    // best-effort delete of the first also fails, the orphan stays but the
    // catalog does not record a partial snapshot.
    await seedRows(ts.base, 'orders', [{ pk: 'b', value: { n: 2 } }]);
    const nextLsn = await currentLsn(ts.base, 'orders');
    faulty.uploadCalls = 0;
    faulty.deleteCalls = 0;
    faulty.failUploadCall = 2;
    faulty.failDeleteCall = 1;
    assertProblem(
      await call(ts.base, 'POST', '/snapshots', { table: 'orders', lsn: nextLsn, chunks: 2 }),
      502,
      'E_SNAPSHOT_WRITE_FAILED',
    );
    assert.equal((await inner.list('snapshots/objects/')).length, 3);
    assertProblem(await call(ts.base, 'GET', '/snapshots/s3'), 404, 'E_NOT_FOUND');
    assert.equal((await call(ts.base, 'GET', '/snapshots/s2')).status, 200);
  } finally {
    await ts.close();
  }
});

test('snapshot restore reports corrupt chunks, documents and definitions', async () => {
  const inner = new InMemoryStorageBackend();
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshots-corrupt-'));
  const first = await startServer({
    registry: new ObjectStoreRegistry([registration(inner)]),
    tiers: S3_ARCHIVE_TIERS,
    root,
  });
  let lsn = 0;
  let originalData = Buffer.alloc(0);
  let descriptorLsn = 0;
  try {
    await createTable(first.base, 'orders', { archiveRetentionSeconds: 0 });
    await seedRows(first.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    lsn = await currentLsn(first.base, 'orders');
    const created = await call(first.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
      chunks: 1,
    });
    assertOk(created);
    const descriptor = resultsOf(await call(first.base, 'GET', '/snapshots/s1'));
    descriptorLsn = descriptor['lsn'] as number;
    const chunkKey = (descriptor['chunks'] as Record<string, unknown>[])[0]!['key'] as string;
    originalData = Buffer.from(memoryObjects(inner).get(chunkKey)!.data);
    await first.closeKeep();

    const restoreWith = async (
      configure: (backend: FaultyBackend) => void,
    ): Promise<HttpResult> => {
      const faulty = new FaultyBackend(inner);
      configure(faulty);
      const ts = await startServer({
        registry: new ObjectStoreRegistry([registration(faulty)]),
        tiers: S3_ARCHIVE_TIERS,
        root,
      });
      try {
        return await call(ts.base, 'POST', '/snapshots/s1/restore');
      } finally {
        await ts.closeKeep();
      }
    };

    const entry = memoryObjects(inner).get(chunkKey)!;
    entry.data = Buffer.from('xx');
    entry.size = 2;
    assertProblem(await restoreWith(() => {}), 409, 'E_SNAPSHOT_CORRUPT');

    entry.data = Buffer.alloc(originalData.length, 0x62);
    entry.size = entry.data.length;
    assertProblem(await restoreWith(() => {}), 409, 'E_SNAPSHOT_CORRUPT');

    entry.data = Buffer.from(originalData);
    entry.size = originalData.length;
    await rewriteSingleChunk(root, inner, Buffer.from(originalData));
    assertProblem(
      await restoreWith((backend) => {
        backend.failDownloadKey = chunkKey;
      }),
      502,
      'E_SNAPSHOT_READ_FAILED',
    );
    assertProblem(
      await restoreWith((backend) => {
        backend.skipDownload = true;
      }),
      409,
      'E_SNAPSHOT_CORRUPT',
    );

    await rewriteSingleChunk(root, inner, Buffer.from('not json'));
    assertProblem(await restoreWith(() => {}), 409, 'E_SNAPSHOT_CORRUPT');

    const identityDoc = JSON.parse(originalData.toString('utf8')) as Record<string, unknown>;
    identityDoc['lsn'] = descriptorLsn + 100;
    await rewriteSingleChunk(root, inner, Buffer.from(JSON.stringify(identityDoc)));
    assertProblem(await restoreWith(() => {}), 409, 'E_SNAPSHOT_CORRUPT');

    const definitionDoc = JSON.parse(originalData.toString('utf8')) as Record<string, unknown>;
    ((definitionDoc['table'] as Record<string, unknown>)['key'] as Record<string, unknown>)[
      'partitionKey'
    ] = 'other';
    await rewriteSingleChunk(root, inner, Buffer.from(JSON.stringify(definitionDoc)));
    assertProblem(await restoreWith(() => {}), 409, 'E_SNAPSHOT_DEFINITION_MISMATCH');

    await rewriteSingleChunk(root, inner, Buffer.from(originalData));
    const healthy = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      tiers: S3_ARCHIVE_TIERS,
      root,
    });
    try {
      assert.equal(await currentLsn(healthy.base, 'orders'), lsn);
      const inserted = await seedRows(healthy.base, 'orders', [
        { pk: 'b', value: { n: 2 } },
      ]);
      const restored = await call(healthy.base, 'POST', '/snapshots/s1/restore');
      assertOk(restored);
      assert.ok((resultsOf(restored)['applied'] as number) > inserted);
      assert.deepEqual(
        (await readRows(healthy.base, 'orders')).map((row) => [
          asRecord(row['key'])['partitionKey'],
          row['value'],
        ]),
        [['a', { n: 1 }]],
      );
    } finally {
      await healthy.closeKeep();
    }

    const missing = await startServer({
      registry: new ObjectStoreRegistry(),
      tiers: S3_ARCHIVE_TIERS,
      root,
    });
    try {
      assertProblem(
        await call(missing.base, 'POST', '/snapshots/s1/restore'),
        503,
        'E_SNAPSHOT_BACKEND_UNAVAILABLE',
      );
      assertOk(await call(missing.base, 'DELETE', '/snapshots/s1'));
      const recycled = await call(missing.base, 'POST', '/snapshots/recycle');
      assertOk(recycled);
      const recycleResults = resultsOf(recycled);
      assert.deepEqual(recycleResults['recycled'], []);
      const failed = recycleResults['failed'] as Record<string, unknown>[];
      assert.equal(failed.length, 1);
      assert.equal(failed[0]!['snapshotId'], 's1');
      assert.equal(failed[0]!['code'], 'E_SNAPSHOT_BACKEND_UNAVAILABLE');
      assert.match(failed[0]!['message'] as string, /not registered/);
      assertProblem(await call(missing.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');
    } finally {
      await missing.closeKeep();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot physical recycle honors retention, shared objects, failures and restart', async () => {
  const inner = new InMemoryStorageBackend();
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshots-recycle-'));
  const first = await startServer({
    registry: new ObjectStoreRegistry([registration(inner)]),
    tiers: S3_ARCHIVE_TIERS,
    root,
  });
  let firstClosed = false;
  try {
    await createTable(first.base, 'orders', { archiveRetentionSeconds: 0 });
    await createTable(first.base, 'slow');

    const makeSnapshot = async (table: string): Promise<string> => {
      const response = await call(first.base, 'POST', '/snapshots', {
        table,
        lsn: await currentLsn(first.base, table),
        chunks: 1,
      });
      assertOk(response);
      return resultsOf(response)['snapshotId'] as string;
    };

    const active = await makeSnapshot('orders');
    assert.equal(active, 's1');
    const expired = await makeSnapshot('orders');
    assert.equal(expired, 's2');
    const sharedKey = ((resultsOf(await call(first.base, 'GET', '/snapshots/s1'))['chunks']) as Record<string, unknown>[])[0]!['key'] as string;
    const sharedDescriptor = resultsOf(await call(first.base, 'GET', '/snapshots/s2'));
    assert.equal(
      ((sharedDescriptor['chunks'] as Record<string, unknown>[])[0]!['key']) as string,
      sharedKey,
    );
    assert.equal(sharedDescriptor['parentSnapshotId'], 's1');
    assert.equal(sharedDescriptor['reusedChunks'], 1);
    assert.equal(resultsOf(await call(first.base, 'GET', '/snapshots/s1'))['reusedChunks'], 0);
    assertOk(await call(first.base, 'DELETE', '/snapshots/s2'));
    const longLived = await makeSnapshot('slow');
    assert.equal(longLived, 's3');
    assertOk(await call(first.base, 'DELETE', '/snapshots/s3'));

    await seedRows(first.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const failing = await makeSnapshot('orders');
    assert.equal(failing, 's4');
    const failingKey = ((resultsOf(await call(first.base, 'GET', '/snapshots/s4'))['chunks']) as Record<string, unknown>[])[0]!['key'] as string;
    assert.notEqual(failingKey, sharedKey);
    assertOk(await call(first.base, 'DELETE', '/snapshots/s4'));
    assertProblem(
      await call(first.base, 'POST', '/snapshots/s4/restore'),
      404,
      'E_NOT_FOUND',
    );

    await first.closeKeep();
    firstClosed = true;
    const failingBackend = new FaultyBackend(inner);
    failingBackend.failDeleteKey = failingKey;
    const failingServer = await startServer({
      registry: new ObjectStoreRegistry([registration(failingBackend)]),
      tiers: S3_ARCHIVE_TIERS,
      root,
    });
    let firstRecycle: HttpResult;
    try {
      firstRecycle = await call(failingServer.base, 'POST', '/snapshots/recycle');
    } finally {
      await failingServer.closeKeep();
    }
    assertOk(firstRecycle);
    const firstResults = resultsOf(firstRecycle);
    assert.deepEqual(firstResults['recycled'], ['s2']);
    const failures = firstResults['failed'] as Record<string, unknown>[];
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!['snapshotId'], 's4');
    assert.equal(failures[0]!['code'], 'E_SNAPSHOT_RECYCLE_FAILED');
    assert.match(failures[0]!['message'] as string, /simulated delete failure/);
    assert.equal((await inner.list('snapshots/objects/')).length, 3);
    assert.ok((await inner.list('snapshots/objects/')).some((entry) => entry.key.endsWith(sharedKey)));
    assert.ok((await inner.list('snapshots/objects/')).some((entry) => entry.key.endsWith(failingKey)));

    const second = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      tiers: S3_ARCHIVE_TIERS,
      root,
    });
    try {
      const recycles = await call(second.base, 'POST', '/snapshots/recycle');
      assertOk(recycles);
      assert.deepEqual(resultsOf(recycles), { recycled: ['s4'], failed: [] });
      const again = await call(second.base, 'POST', '/snapshots/recycle');
      assertOk(again);
      assert.deepEqual(resultsOf(again), { recycled: [], failed: [] });
      assert.equal((await inner.list('snapshots/objects/')).length, 2);
      assert.ok((await inner.list('snapshots/objects/')).some((entry) => entry.key.endsWith(sharedKey)));
      assert.equal((await inner.list('snapshots/objects/')).some((entry) => entry.key.endsWith(failingKey)), false);
      assertOk(await call(second.base, 'GET', '/snapshots/s1'));
      assert.equal((await call(second.base, 'POST', '/snapshots/s1/restore')).status, 200);
      assertProblem(await call(second.base, 'GET', '/snapshots/s2'), 404, 'E_NOT_FOUND');
      assertProblem(await call(second.base, 'GET', '/snapshots/s3'), 404, 'E_NOT_FOUND');
      assertProblem(await call(second.base, 'GET', '/snapshots/s4'), 404, 'E_NOT_FOUND');

      const next = await call(second.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(second.base, 'orders'),
        chunks: 1,
      });
      assertOk(next);
      assert.equal(resultsOf(next)['snapshotId'], 's5');
      assert.equal(resultsOf(next)['parentSnapshotId'], 's1');
      assert.equal(resultsOf(next)['reusedChunks'], 0);
    } finally {
      await second.closeKeep();
    }
  } finally {
    if (!firstClosed) await first.closeKeep();
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot catalog corruption refuses server startup', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshots-state-'));
  try {
    writeFileSync(stateFile(root), '{not json');
    const config = parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    assert.throws(
      () => createNovaServer(config, { objectStoreRegistry: new ObjectStoreRegistry() }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_SNAPSHOT_STATE_CORRUPT',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cdc snapshots deduplicate unchanged chunks and chain to the previous snapshot', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({ registry, tiers: S3_ARCHIVE_TIERS });
  try {
    await createTable(ts.base, 'orders');
    const rows = Array.from({ length: 700 }, (_, index) => ({
      pk: `row-${String(index).padStart(4, '0')}`,
      value: { note: `payload-${'x'.repeat(180)}-${index % 9}`, index },
    }));
    const lsn = await seedRows(ts.base, 'orders', rows);

    const created = await call(ts.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
    });
    assertOk(created);
    const first = resultsOf(created);
    assert.equal(first['snapshotId'], 's1');
    assert.equal(first['chunking'], 'cdc');
    assert.equal(first['parentSnapshotId'], null);
    const firstChunks = first['chunks'] as number;
    assert.ok(firstChunks > 1, `expected multiple cdc chunks, got ${firstChunks}`);
    assert.equal(first['uploadedChunks'], firstChunks);
    assert.equal(first['reusedChunks'], 0);
    const firstObjects = await inner.list('snapshots/objects/');
    assert.equal(firstObjects.length, firstChunks);
    const firstDescriptor = resultsOf(await call(ts.base, 'GET', '/snapshots/s1'));
    assert.equal(firstDescriptor['chunking'], 'cdc');
    const firstKeys = new Set(
      (firstDescriptor['chunks'] as Record<string, unknown>[]).map(
        (chunk) => chunk['key'] as string,
      ),
    );

    // A single-row edit of the same byte length changes the document header
    // (lsn/revision) and one entry; content-defined chunking restores its
    // boundaries so unchanged chunks reuse their existing objects.
    await seedRows(ts.base, 'orders', [
      {
        pk: 'row-0042',
        value: { note: `payload-${'x'.repeat(180)}-${9}`, index: 42 },
      },
    ]);
    const secondLsn = await currentLsn(ts.base, 'orders');
    const second = await call(ts.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: secondLsn,
      chunking: 'cdc',
    });
    assertOk(second);
    const secondResults = resultsOf(second);
    assert.equal(secondResults['snapshotId'], 's2');
    assert.equal(secondResults['chunking'], 'cdc');
    assert.equal(secondResults['parentSnapshotId'], 's1');
    const secondChunks = secondResults['chunks'] as number;
    const reused = secondResults['reusedChunks'] as number;
    const uploaded = secondResults['uploadedChunks'] as number;
    assert.ok(reused >= 1, `expected reused chunks, got ${reused}`);
    assert.equal(reused + uploaded, secondChunks);
    assert.ok(uploaded < secondChunks);
    const secondObjects = await inner.list('snapshots/objects/');
    assert.equal(secondObjects.length, firstChunks + uploaded);
    const secondDescriptor = resultsOf(await call(ts.base, 'GET', '/snapshots/s2'));
    assert.equal(secondDescriptor['parentSnapshotId'], 's1');
    assert.equal(secondDescriptor['reusedChunks'], reused);
    const secondKeys = (secondDescriptor['chunks'] as Record<string, unknown>[]).map(
      (chunk) => chunk['key'] as string,
    );
    for (const key of secondKeys) {
      assert.match(key, /^snapshots\/objects\/[0-9a-f]{64}$/);
      const listed = secondObjects.find((entry) => entry.key === key);
      assert.ok(listed !== undefined);
    }
    assert.ok(secondKeys.some((key) => firstKeys.has(key)));

    await seedRows(ts.base, 'orders', [{ pk: 'extra', value: { note: 'after' } }]);
    const restored = await call(ts.base, 'POST', '/snapshots/s2/restore');
    assertOk(restored);
    const restoredRows = await readRows(ts.base, 'orders');
    assert.equal(restoredRows.length, 100);
    assert.equal(
      restoredRows.some((row) => asRecord(row['key'])['partitionKey'] === 'extra'),
      false,
    );
    const restoredRow = restoredRows.find(
      (row) => asRecord(row['key'])['partitionKey'] === 'row-0042',
    );
    assert.deepEqual(restoredRow?.['value'], {
      note: `payload-${'x'.repeat(180)}-9`,
      index: 42,
    });

    const explicitParent = await call(ts.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(ts.base, 'orders'),
      chunks: 2,
      parentSnapshotId: 's1',
    });
    assertOk(explicitParent);
    assert.equal(resultsOf(explicitParent)['chunking'], 'fixed');
    assert.equal(resultsOf(explicitParent)['parentSnapshotId'], 's1');

    const noParent = await call(ts.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(ts.base, 'orders'),
      chunking: 'cdc',
      parentSnapshotId: null,
    });
    assertOk(noParent);
    assert.equal(resultsOf(noParent)['parentSnapshotId'], null);

    await createTable(ts.base, 'other');
    const otherSnapshot = await call(ts.base, 'POST', '/snapshots', {
      table: 'other',
      lsn: await currentLsn(ts.base, 'other'),
      chunks: 1,
    });
    assertOk(otherSnapshot);
    const otherId = resultsOf(otherSnapshot)['snapshotId'] as string;
    assertProblem(
      await call(ts.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(ts.base, 'orders'),
        chunks: 1,
        parentSnapshotId: otherId,
      }),
      409,
      'E_SNAPSHOT_PARENT_INVALID',
    );
    assertProblem(
      await call(ts.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(ts.base, 'orders'),
        chunks: 1,
        parentSnapshotId: 's999',
      }),
      409,
      'E_SNAPSHOT_PARENT_INVALID',
    );
    assertProblem(
      await call(ts.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(ts.base, 'orders'),
        chunking: 'cdc',
        chunks: 1,
      }),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await ts.close();
  }
});

test('recycle keeps shared content-addressed objects until the last reference expires', async () => {
  const inner = new InMemoryStorageBackend();
  const faulty = new FaultyBackend(inner);
  const registry = new ObjectStoreRegistry([registration(faulty)]);
  const ts = await startServer({ registry, tiers: S3_ARCHIVE_TIERS });
  try {
    await createTable(ts.base, 'orders', { archiveRetentionSeconds: 0 });
    await seedRows(ts.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const lsn = await currentLsn(ts.base, 'orders');
    const first = await call(ts.base, 'POST', '/snapshots', { table: 'orders', lsn, chunks: 1 });
    assertOk(first);
    assert.equal(resultsOf(first)['snapshotId'], 's1');
    const second = await call(ts.base, 'POST', '/snapshots', { table: 'orders', lsn, chunks: 1 });
    assertOk(second);
    assert.equal(resultsOf(second)['snapshotId'], 's2');
    assert.equal(resultsOf(second)['reusedChunks'], 1);
    assert.equal(resultsOf(second)['uploadedChunks'], 0);
    assert.equal(resultsOf(second)['parentSnapshotId'], 's1');
    const descriptor = resultsOf(await call(ts.base, 'GET', '/snapshots/s1'));
    const sharedKey = (descriptor['chunks'] as Record<string, unknown>[])[0]!['key'] as string;
    assert.equal((await inner.list('snapshots/objects/')).length, 1);

    assertOk(await call(ts.base, 'DELETE', '/snapshots/s1'));
    assertOk(await call(ts.base, 'DELETE', '/snapshots/s2'));
    faulty.failDeleteKey = sharedKey;
    const firstRecycle = await call(ts.base, 'POST', '/snapshots/recycle');
    assertOk(firstRecycle);
    const firstResults = resultsOf(firstRecycle);
    assert.deepEqual(firstResults['recycled'], []);
    const firstFailures = firstResults['failed'] as Record<string, unknown>[];
    assert.deepEqual(
      firstFailures.map((entry) => entry['snapshotId']),
      ['s1', 's2'],
    );
    for (const entry of firstFailures) {
      assert.equal(entry['code'], 'E_SNAPSHOT_RECYCLE_FAILED');
      assert.match(entry['message'] as string, /simulated delete failure/);
    }
    assert.equal(faulty.deleteCalls, 1);
    assert.equal((await inner.list('snapshots/objects/')).length, 1);

    faulty.failDeleteKey = null;
    const retried = await call(ts.base, 'POST', '/snapshots/recycle');
    assertOk(retried);
    assert.deepEqual(resultsOf(retried), { recycled: ['s1', 's2'], failed: [] });
    assert.deepEqual(await inner.list('snapshots/objects/'), []);
    assert.equal(faulty.deleteCalls, 2);
  } finally {
    await ts.close();
  }
});

test('snapshot listing, immutability locks and integrity verification cover the lifecycle', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({ registry, tiers: S3_ARCHIVE_TIERS });
  try {
    await createTable(ts.base, 'orders', { archiveRetentionSeconds: 0 });
    await createTable(ts.base, 'other');
    const lsn = await seedRows(ts.base, 'orders', [
      { pk: 'a', value: { n: 1 } },
      { pk: 'b', value: { n: 2 } },
    ]);

    const emptyList = await call(ts.base, 'GET', '/snapshots');
    assertOk(emptyList);
    assert.deepEqual(resultsOf(emptyList), { snapshots: [] });

    const first = await call(ts.base, 'POST', '/snapshots', { table: 'orders', lsn, chunks: 1 });
    assertOk(first);
    assert.equal(resultsOf(first)['snapshotId'], 's1');
    const second = await call(ts.base, 'POST', '/snapshots', { table: 'orders', lsn, chunks: 1 });
    assertOk(second);
    assert.equal(resultsOf(second)['snapshotId'], 's2');
    assert.equal(resultsOf(second)['reusedChunks'], 1);
    const otherTable = await call(ts.base, 'POST', '/snapshots', {
      table: 'other',
      lsn: await currentLsn(ts.base, 'other'),
      chunks: 1,
    });
    assertOk(otherTable);
    assert.equal(resultsOf(otherTable)['snapshotId'], 's3');

    const listed = await call(ts.base, 'GET', '/snapshots');
    assertOk(listed);
    const snapshots = resultsOf(listed)['snapshots'] as Record<string, unknown>[];
    assert.deepEqual(
      snapshots.map((entry) => entry['snapshotId']),
      ['s1', 's2', 's3'],
    );
    assert.ok(snapshots.every((entry) => entry['lockedUntil'] === null));

    const invalidLockBodies: Array<unknown[] | undefined> = [
      undefined,
      [{}],
      [{ seconds: 0 }],
      [{ seconds: 1.5 }],
      [{ seconds: '60' }],
      [{ seconds: 60, extra: true }],
    ];
    for (const entry of invalidLockBodies) {
      const result =
        entry === undefined
          ? await call(ts.base, 'POST', '/snapshots/s1/lock')
          : await call(ts.base, 'POST', '/snapshots/s1/lock', entry[0]);
      assertProblem(result, 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s9/lock', { seconds: 60 }),
      404,
      'E_NOT_FOUND',
    );

    const locked = await call(ts.base, 'POST', '/snapshots/s1/lock', { seconds: 60 });
    assertOk(locked);
    const lockedResults = resultsOf(locked);
    assert.equal(lockedResults['snapshotId'], 's1');
    assert.equal(lockedResults['extended'], true);
    const deadline = lockedResults['lockedUntil'] as string;
    assert.ok(Date.parse(deadline) > Date.now());
    assert.equal(
      resultsOf(await call(ts.base, 'GET', '/snapshots/s1'))['lockedUntil'],
      deadline,
    );

    const later = await call(ts.base, 'POST', '/snapshots/s1/lock', { seconds: 120 });
    assertOk(later);
    assert.equal(resultsOf(later)['extended'], true);
    const laterDeadline = resultsOf(later)['lockedUntil'] as string;
    assert.ok(Date.parse(laterDeadline) > Date.parse(deadline));

    const shorter = await call(ts.base, 'POST', '/snapshots/s1/lock', { seconds: 1 });
    assertOk(shorter);
    assert.deepEqual(resultsOf(shorter), {
      snapshotId: 's1',
      lockedUntil: laterDeadline,
      extended: false,
    });

    assertProblem(await call(ts.base, 'DELETE', '/snapshots/s1'), 409, 'E_SNAPSHOT_LOCKED');
    assertOk(await call(ts.base, 'GET', '/snapshots/s1'));

    const descriptor = resultsOf(await call(ts.base, 'GET', '/snapshots/s1'));
    const verified = await call(ts.base, 'POST', '/snapshots/s1/verify', {});
    assertOk(verified);
    assert.deepEqual(resultsOf(verified), {
      snapshotId: 's1',
      table: 'orders',
      lsn,
      revision: descriptor['revision'],
      chunks: 1,
      bytes: descriptor['bytes'],
      entries: 2,
      verified: true,
    });
    assertProblem(await call(ts.base, 'POST', '/snapshots/s9/verify'), 404, 'E_NOT_FOUND');
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s1/verify', { extra: 1 }),
      400,
      'E_VALIDATION_FAILED',
    );

    const shortLock = await call(ts.base, 'POST', '/snapshots/s2/lock', { seconds: 1 });
    assertOk(shortLock);
    assert.equal(resultsOf(shortLock)['extended'], true);
    assertProblem(await call(ts.base, 'DELETE', '/snapshots/s2'), 409, 'E_SNAPSHOT_LOCKED');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assertOk(await call(ts.base, 'DELETE', '/snapshots/s2'));
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s2/lock', { seconds: 60 }),
      404,
      'E_NOT_FOUND',
    );

    const recycled = await call(ts.base, 'POST', '/snapshots/recycle');
    assertOk(recycled);
    assert.deepEqual(resultsOf(recycled), { recycled: ['s2'], failed: [] });
    assert.equal((await inner.list('snapshots/objects/')).length, 2);

    const remaining = resultsOf(await call(ts.base, 'GET', '/snapshots'))[
      'snapshots'
    ] as Record<string, unknown>[];
    assert.deepEqual(
      remaining.map((entry) => entry['snapshotId']),
      ['s1', 's3'],
    );
    assertProblem(await call(ts.base, 'DELETE', '/snapshots/s1'), 409, 'E_SNAPSHOT_LOCKED');
  } finally {
    await ts.close();
  }
});

test('snapshot verification reports corrupt and unreadable chunks', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({ registry, tiers: S3_ARCHIVE_TIERS });
  try {
    await createTable(ts.base, 'orders');
    const lsn = await seedRows(ts.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(ts.base, 'POST', '/snapshots', { table: 'orders', lsn, chunks: 1 });
    assertOk(created);
    const descriptor = resultsOf(await call(ts.base, 'GET', '/snapshots/s1'));
    const chunk = (descriptor['chunks'] as Record<string, unknown>[])[0]!;
    const key = chunk['key'] as string;
    const objects = memoryObjects(inner);
    const original = objects.get(key);
    assert.ok(original !== undefined);
    const originalData = Buffer.from(original.data);

    const tampered = Buffer.from('tampered', 'utf8');
    original.data = tampered;
    original.size = tampered.length;
    assertProblem(await call(ts.base, 'POST', '/snapshots/s1/verify'), 409, 'E_SNAPSHOT_CORRUPT');

    const sameSize = Buffer.alloc(originalData.length, 0x78);
    original.data = sameSize;
    original.size = sameSize.length;
    assertProblem(await call(ts.base, 'POST', '/snapshots/s1/verify'), 409, 'E_SNAPSHOT_CORRUPT');

    original.data = originalData;
    original.size = originalData.length;
    assertOk(await call(ts.base, 'POST', '/snapshots/s1/verify'));

    objects.delete(key);
    assertProblem(await call(ts.base, 'POST', '/snapshots/s1/verify'), 502, 'E_SNAPSHOT_READ_FAILED');
  } finally {
    await ts.close();
  }
});
