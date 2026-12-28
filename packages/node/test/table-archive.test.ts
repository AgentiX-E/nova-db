import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';
import { Engine } from '../src/store/engine.ts';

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

function tableOf(result: HttpResult): Record<string, unknown> {
  return asRecord(asRecord(result.json?.['results'] ?? null)['table']);
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  assert.equal(result.json['engineWriteDelta'], 0);
}

function registration(
  overrides: Partial<ObjectStoreBackendRegistration> = {},
): ObjectStoreBackendRegistration {
  return {
    name: 'aws-s3',
    package: '@agentix-e/novadb-extension-aws',
    schemes: ['s3'],
    priority: 100,
    configEpoch: 1,
    globalEpoch: 1,
    backend: new InMemoryStorageBackend(),
    ...overrides,
  };
}

interface TestServer {
  base: string;
  server: ReturnType<typeof createNovaServer>;
  close(): Promise<void>;
}

async function startHttp(registry: ObjectStoreRegistry): Promise<TestServer> {
  const root = mkdtempSync(join(tmpdir(), 'novadb-table-archive-'));
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, { objectStoreRegistry: registry });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    async close(): Promise<void> {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('table archive override resolves through the registry and persists on the table', async () => {
  const registry = new ObjectStoreRegistry([
    registration({ name: 'aws-s3', priority: 100 }),
    registration({
      name: 'gcs-s3',
      package: '@enterprise/novadb-ext-gcs',
      priority: 50,
    }),
  ]);
  const ts = await startHttp(registry);
  try {
    const created = await call(ts.base, 'POST', '/tables', {
      tableName: 'obs_logs',
      key: { partitionKey: 'pk' },
    });
    assert.equal(created.status, 202);

    const before = await call(ts.base, 'GET', '/tables/obs_logs');
    assert.equal(before.status, 200);
    assert.equal(Object.hasOwn(tableOf(before), 'archive'), false);
    assert.equal(registry.frozen, false);

    const location = 's3://novadb-archive/snapshots?region=us-east-1';
    const first = await call(ts.base, 'PATCH', '/tables/obs_logs', {
      archive: { location },
    });
    assert.equal(first.status, 200);
    const firstTable = tableOf(first);
    assert.deepEqual(firstTable['archive'], { location, backendId: 'aws-s3' });
    assert.equal(registry.frozen, true);
    const firstApplied = first.json?.['applied'];
    assert.ok(typeof firstApplied === 'number' && firstApplied > 0);

    const echoed = await call(ts.base, 'GET', '/tables/obs_logs');
    assert.deepEqual(tableOf(echoed)['archive'], { location, backendId: 'aws-s3' });

    const priority = [
      {
        package: '@enterprise/novadb-ext-gcs',
        priority: 200,
        configEpoch: 1,
        globalEpoch: 1,
      },
    ];
    const overridden = await call(ts.base, 'PATCH', '/tables/obs_logs', {
      archive: { location, backendPriority: priority },
    });
    assert.equal(overridden.status, 200);
    assert.deepEqual(tableOf(overridden)['archive'], {
      location,
      backendPriority: priority,
      backendId: 'gcs-s3',
    });
    const overriddenApplied = overridden.json?.['applied'];
    assert.ok(typeof overriddenApplied === 'number' && overriddenApplied > Number(firstApplied));

    const cleared = await call(ts.base, 'PATCH', '/tables/obs_logs', { archive: null });
    assert.equal(cleared.status, 200);
    assert.equal(Object.hasOwn(tableOf(cleared), 'archive'), false);
    assert.equal(Object.hasOwn(tableOf(await call(ts.base, 'GET', '/tables/obs_logs')), 'archive'), false);

    const noChange = await call(ts.base, 'PATCH', '/tables/obs_logs', { archive: null });
    assertProblem(noChange, 400, 'E_VALIDATION_FAILED');
  } finally {
    await ts.close();
  }
});

test('table archive rejects malformed, unknown and read-only declarations before freezing', async () => {
  const registry = new ObjectStoreRegistry([registration()]);
  const ts = await startHttp(registry);
  try {
    assert.equal(
      (await call(ts.base, 'POST', '/tables', { tableName: 'logs', key: { partitionKey: 'pk' } }))
        .status,
      202,
    );

    assertProblem(await call(ts.base, 'PATCH', '/tables/logs', []), 400, 'E_VALIDATION_FAILED');
    assertProblem(
      await call(ts.base, 'PATCH', '/tables/logs'),
      400,
      'E_VALIDATION_FAILED',
    );
    const indexed = await call(ts.base, 'PATCH', '/tables/logs', { indexes: ['by_kind'] });
    assert.equal(indexed.status, 200);
    assert.deepEqual(tableOf(indexed)['indexes'], ['by_kind']);

    const malformed: { body: unknown; status: number; code: string }[] = [
      { body: { archive: 's3://bucket/prefix' }, status: 400, code: 'E_VALIDATION_FAILED' },
      { body: { archive: [] }, status: 400, code: 'E_VALIDATION_FAILED' },
      { body: { archive: 7 }, status: 400, code: 'E_VALIDATION_FAILED' },
      { body: { archive: {} }, status: 400, code: 'E_LOCATION_MALFORMED' },
      { body: { archive: { location: 42 } }, status: 400, code: 'E_LOCATION_MALFORMED' },
      {
        body: { archive: { location: 's3://bucket/../escaped' } },
        status: 400,
        code: 'E_LOCATION_MALFORMED',
      },
      {
        body: { archive: { location: 'file://host/var/lib' } },
        status: 400,
        code: 'E_LOCATION_MALFORMED',
      },
      {
        body: { archive: { location: 'http://bucket/prefix' } },
        status: 400,
        code: 'E_SCHEME_UNKNOWN',
      },
      {
        body: { archive: { location: 's3:///prefix' } },
        status: 400,
        code: 'E_BUCKET_REQUIRED',
      },
      {
        body: { archive: { location: 's3://bucket/prefix', backendId: 'aws-s3' } },
        status: 400,
        code: 'E_VALIDATION_FAILED',
      },
      {
        body: { archive: { location: 's3://bucket/prefix', bogus: true } },
        status: 400,
        code: 'E_VALIDATION_FAILED',
      },
      {
        body: { archive: { location: 's3://bucket/prefix', backendPriority: 'high' } },
        status: 400,
        code: 'E_VALIDATION_FAILED',
      },
    ];
    for (const entry of malformed) {
      assertProblem(await call(ts.base, 'PATCH', '/tables/logs', entry.body), entry.status, entry.code);
    }
    assert.equal(registry.frozen, false);
    assert.equal(Object.hasOwn(tableOf(await call(ts.base, 'GET', '/tables/logs')), 'archive'), false);
    assert.doesNotThrow(() =>
      registry.register(
        registration({
          name: 'late-s3',
          package: '@enterprise/late',
          priority: 10,
        }),
      ),
    );
  } finally {
    await ts.close();
  }
});

test('table archive fails closed on ties and missing backends without writing the table', async () => {
  const registry = new ObjectStoreRegistry([
    registration({ name: 'tie-a', priority: 50 }),
    registration({ name: 'tie-b', package: '@enterprise/tie', priority: 50 }),
  ]);
  const ts = await startHttp(registry);
  try {
    assert.equal(
      (await call(ts.base, 'POST', '/tables', { tableName: 'events', key: { partitionKey: 'pk' } }))
        .status,
      202,
    );
    const tie = await call(ts.base, 'PATCH', '/tables/events', {
      archive: { location: 's3://novadb-archive/snapshots' },
    });
    assertProblem(tie, 409, 'E_TIE_BROKEN');
    assert.deepEqual(tie.json?.['context'], {
      tier: 'archive',
      scheme: 's3',
      candidates: ['tie-a', 'tie-b'],
    });
    assert.equal(registry.frozen, true);

    const missing = await call(ts.base, 'PATCH', '/tables/events', {
      archive: { location: 'gs://novadb-archive/snapshots' },
    });
    assertProblem(missing, 503, 'E_NO_BACKEND');
    assert.deepEqual(missing.json?.['context'], { tier: 'archive', scheme: 'gs' });

    assert.equal(
      Object.hasOwn(tableOf(await call(ts.base, 'GET', '/tables/events')), 'archive'),
      false,
    );
  } finally {
    await ts.close();
  }
});

test('engine validates table archive structure and replays it from the WAL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-archive-replay-'));
  try {
    const first = Engine.open({
      dataDir: dir,
      fsync: false,
      limits: { maxItemBytes: 4096, maxBatchItems: 100, defaultPageSize: 10, maxPageSize: 100 },
    });
    first.createTable({ tableName: 'orders', key: { partitionKey: 'pk' } });
    const archive = {
      location: 'file:///var/lib/novadb/orders-archive',
      backendPriority: [
        {
          package: '@agentix-e/novadb-extension-aws',
          priority: 10,
          configEpoch: 2,
          globalEpoch: 3,
        },
      ],
      backendId: 'aws-s3',
    };
    const outcome = first.updateTable('orders', { archive }, 'default');
    assert.deepEqual(outcome.result.table.archive, archive);
    assert.throws(
      () => first.updateTable('orders', { archive }, 'default'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    const minimal = { location: 'memory://cache/orders' };
    const minimalOutcome = first.updateTable('orders', { archive: minimal }, 'default');
    assert.deepEqual(minimalOutcome.result.table.archive, minimal);
    const restored = first.updateTable('orders', { archive }, 'default');
    const applied = restored.applied;
    for (const bad of [
      { location: 's3://bucket/prefix', backendId: 'bad name' },
      { location: 's3://bucket/prefix', backendId: 7 },
      { location: 's3://bucket/prefix', extra: 1 },
      { location: 's3://bucket/prefix', backendPriority: [{}] },
    ]) {
      assert.throws(
        () => first.updateTable('orders', { archive: bad }, 'default'),
        (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
      );
    }
    for (const badLocation of [
      { location: 1 },
      { location: 's3://bucket/prefix?x=1&x=2' },
    ]) {
      assert.throws(
        () => first.updateTable('orders', { archive: badLocation }, 'default'),
        (error: unknown) => error instanceof NovaError && error.code === 'E_LOCATION_MALFORMED',
      );
    }
    assert.throws(
      () => first.updateTable('orders', { archive: [] }, 'default'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    first.close();

    const reopened = Engine.open({
      dataDir: dir,
      fsync: false,
      limits: { maxItemBytes: 4096, maxBatchItems: 100, defaultPageSize: 10, maxPageSize: 100 },
    });
    try {
      assert.deepEqual(reopened.getTable('orders').archive, archive);
      assert.equal(reopened.lsn, applied);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
