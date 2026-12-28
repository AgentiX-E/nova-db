import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';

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

function assertOk(result: HttpResult, status = 200): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  assert.equal(result.json['engineWriteDelta'], 0);
}

interface Running {
  base: string;
  root: string;
  close(): Promise<void>;
}

async function start(
  buildTiers: (root: string) => readonly Record<string, unknown>[] | undefined,
): Promise<Running> {
  const root = mkdtempSync(join(tmpdir(), 'novadb-builtin-http-'));
  const tiers = buildTiers(root);
  const storage: Record<string, unknown> = { fsync: false };
  if (tiers !== undefined) storage['tiers'] = tiers;
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage,
  });
  const server = createNovaServer(config);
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

test('default registry serves builtin backends and file snapshots end to end', async () => {
  const ts = await start((root) => [
    { tier: 'hot', location: 'memory://cache/hot' },
    { tier: 'archive', location: `file://${join(root, 'archive')}` },
  ]);
  try {
    const archiveDirectory = join(ts.root, 'archive');
    const archiveLocation = `file://${archiveDirectory}`;

    const backends = await call(ts.base, 'GET', '/admin/storage/backends');
    assertOk(backends);
    const listed = resultsOf(backends)['backends'] as Record<string, unknown>[];
    assert.deepEqual(
      listed.map((entry) => [entry['name'], entry['package'], entry['schemes'], entry['priority'], entry['backendName']]),
      [
        ['novadb-file', '@agentix-e/novadb-node', ['file'], 0, 'filesystem'],
        ['novadb-memory', '@agentix-e/novadb-node', ['memory'], 0, 'in-memory'],
      ],
    );
    assert.equal(backends.json?.['applied'], 0);

    const tiers = await call(ts.base, 'GET', '/admin/storage/tiers');
    assertOk(tiers);
    assert.deepEqual(resultsOf(tiers)['tiers'], [
      {
        tier: 'hot',
        location: 'memory://cache/hot',
        backendId: 'novadb-memory',
        priority: 0,
      },
      {
        tier: 'archive',
        location: archiveLocation,
        backendId: 'novadb-file',
        priority: 0,
      },
    ]);

    const resolved = await call(ts.base, 'POST', '/admin/storage/resolve', {
      tier: 'archive',
      location: archiveLocation,
    });
    assertOk(resolved);
    assert.deepEqual(resultsOf(resolved), {
      selected: 'novadb-file',
      reason: 'only-candidate',
      candidates: [
        {
          name: 'novadb-file',
          package: '@agentix-e/novadb-node',
          schemes: ['file'],
          priority: 0,
          configEpoch: 0,
          globalEpoch: 0,
          backendName: 'filesystem',
        },
      ],
    });

    await createTable(ts.base, 'orders', { archiveRetentionSeconds: 0 });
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
    assert.equal(createdResults['location'], `${archiveLocation}/s1`);
    assert.equal(createdResults['applied'], lsn);
    assert.equal(asRecord(created.json?.['checks'])['engineWriteDelta'], 0);

    const objectsDirectory = join(archiveDirectory, 'objects');
    assert.equal(readdirSync(objectsDirectory).length, 2);

    const fetched = await call(ts.base, 'GET', '/snapshots/s1');
    assertOk(fetched);
    const descriptor = resultsOf(fetched);
    assert.equal(descriptor['backendId'], 'novadb-file');
    assert.equal(descriptor['location'], `${archiveLocation}/s1`);
    assert.equal(descriptor['fencingToken'], `1:${lsn}`);
    assert.equal(descriptor['retentionSeconds'], 0);
    assert.equal(descriptor['chunking'], 'fixed');
    const keyPrefix = archiveDirectory.slice(1);
    const chunks = descriptor['chunks'] as Record<string, unknown>[];
    assert.deepEqual(
      chunks.map((chunk) => chunk['key']),
      chunks.map((chunk) => `${keyPrefix}/objects/${chunk['sha256'] as string}`),
    );
    assert.deepEqual(
      readdirSync(objectsDirectory).sort(),
      chunks.map((chunk) => chunk['sha256'] as string).sort(),
    );
    const document = JSON.parse(
      chunks
        .map((chunk) => readFileSync(join(archiveDirectory, 'objects', chunk['sha256'] as string), 'utf8'))
        .join(''),
    ) as Record<string, unknown>;
    assert.equal(document['formatVersion'], 1);
    assert.equal(asRecord(document['table'])['name'], 'orders');
    assert.equal((document['entries'] as unknown[]).length, 3);

    await seedRows(ts.base, 'orders', [{ pk: 'd', value: { n: 4 } }]);
    const removed = await call(ts.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'DELETE', key: { partitionKey: 'b' } }],
    });
    assertOk(removed);
    const mutatedLsn = removed.json?.['applied'] as number;
    assert.ok(mutatedLsn > lsn);

    const restored = await call(ts.base, 'POST', '/snapshots/s1/restore', {});
    assertOk(restored);
    const restoredResults = resultsOf(restored);
    assert.equal(restoredResults['restoredTier'], 'hot');
    const restoredLsn = restoredResults['applied'] as number;
    assert.ok(restoredLsn > mutatedLsn);
    assert.deepEqual(
      (await readRows(ts.base, 'orders')).map((row) => [
        asRecord(row['key'])['partitionKey'],
        row['value'],
      ]),
      [
        ['a', { n: 1 }],
        ['b', { n: 2 }],
        ['c', { n: 3 }],
      ],
    );

    const deleted = await call(ts.base, 'DELETE', '/snapshots/s1');
    assertOk(deleted);
    assert.deepEqual(resultsOf(deleted), { applied: restoredLsn, physicalRecycle: false });
    assert.equal(readdirSync(objectsDirectory).length, 2);

    const recycled = await call(ts.base, 'POST', '/snapshots/recycle');
    assertOk(recycled);
    assert.deepEqual(resultsOf(recycled), { recycled: ['s1'], failed: [] });
    assert.deepEqual(readdirSync(objectsDirectory), []);
    assertProblem(await call(ts.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');
  } finally {
    await ts.close();
  }
});

test('default registry keeps undeclared schemes fail closed and serves memory tiers', async () => {
  const s3Server = await start(() => [
    { tier: 'archive', location: 's3://novadb-archive/snapshots?region=us-east-1' },
  ]);
  try {
    const tiers = await call(s3Server.base, 'GET', '/admin/storage/tiers');
    assertProblem(tiers, 503, 'E_NO_BACKEND');
    const resolved = await call(s3Server.base, 'POST', '/admin/storage/resolve', {
      tier: 'archive',
      location: 's3://novadb-archive/snapshots',
    });
    assertProblem(resolved, 503, 'E_NO_BACKEND');
    const memoryResolved = await call(s3Server.base, 'POST', '/admin/storage/resolve', {
      tier: 'hot',
      location: 'memory://cache/hot',
    });
    assertOk(memoryResolved);
    assert.equal(resultsOf(memoryResolved)['selected'], 'novadb-memory');

    await createTable(s3Server.base, 'orders');
    const lsn = await seedRows(s3Server.base, 'orders', [
      { pk: 'a', value: { n: 1 } },
    ]);
    const created = await call(s3Server.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
      chunks: 1,
    });
    assertProblem(created, 503, 'E_NO_BACKEND');
    assert.equal(existsSync(join(s3Server.root, 'storage-snapshots.json')), false);
  } finally {
    await s3Server.close();
  }

  const memoryServer = await start(() => [
    { tier: 'archive', location: 'memory://cache/archive' },
  ]);
  try {
    await createTable(memoryServer.base, 'orders', { archiveRetentionSeconds: 0 });
    const lsn = await seedRows(memoryServer.base, 'orders', [
      { pk: 'a', value: { n: 1 } },
      { pk: 'b', value: { n: 2 } },
    ]);
    const created = await call(memoryServer.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
      chunks: 1,
    });
    assertOk(created);
    assert.equal(resultsOf(created)['location'], 'memory://cache/archive/s1');
    const fetched = await call(memoryServer.base, 'GET', '/snapshots/s1');
    assertOk(fetched);
    assert.equal(resultsOf(fetched)['backendId'], 'novadb-memory');

    const removed = await call(memoryServer.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'DELETE', key: { partitionKey: 'a' } }],
    });
    assertOk(removed);
    assert.deepEqual(
      (await readRows(memoryServer.base, 'orders')).map(
        (row) => asRecord(row['key'])['partitionKey'],
      ),
      ['b'],
    );
    const restored = await call(memoryServer.base, 'POST', '/snapshots/s1/restore', {});
    assertOk(restored);
    assert.equal(resultsOf(restored)['restoredTier'], 'hot');
    assert.deepEqual(
      (await readRows(memoryServer.base, 'orders')).map(
        (row) => asRecord(row['key'])['partitionKey'],
      ),
      ['a', 'b'],
    );
    assertOk(await call(memoryServer.base, 'DELETE', '/snapshots/s1'));
    const recycled = await call(memoryServer.base, 'POST', '/snapshots/recycle');
    assertOk(recycled);
    assert.deepEqual(resultsOf(recycled), { recycled: ['s1'], failed: [] });
  } finally {
    await memoryServer.close();
  }
});

test('default storage tiers resolve to the builtin file backend', async () => {
  const ts = await start(() => undefined);
  try {
    const tiers = await call(ts.base, 'GET', '/admin/storage/tiers');
    assertOk(tiers);
    assert.deepEqual(resultsOf(tiers)['tiers'], [
      {
        tier: 'hot',
        location: 'file:///var/lib/novadb/hot',
        backendId: 'novadb-file',
        priority: 0,
      },
      {
        tier: 'warm',
        location: 'file:///var/lib/novadb/warm',
        backendId: 'novadb-file',
        priority: 0,
      },
      {
        tier: 'cold',
        location: 'file:///var/lib/novadb/cold',
        backendId: 'novadb-file',
        priority: 0,
      },
      {
        tier: 'archive',
        location: 'file:///var/lib/novadb/archive',
        backendId: 'novadb-file',
        priority: 0,
      },
    ]);
    const backends = await call(ts.base, 'GET', '/admin/storage/backends');
    assertOk(backends);
    assert.deepEqual(
      (resultsOf(backends)['backends'] as Record<string, unknown>[]).map(
        (entry) => entry['name'],
      ),
      ['novadb-file', 'novadb-memory'],
    );
  } finally {
    await ts.close();
  }
});
