import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';
import type { SnapshotCodecOptions } from '../src/http/storage-snapshot-codec.ts';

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
}

const TIER_LOCATION = 's3://novadb-archive/snapshots';

function registration(backend: IStorageBackend): ObjectStoreBackendRegistration {
  return {
    name: 'aws-s3',
    package: '@agentix-e/novadb-extension-aws',
    schemes: ['s3'],
    priority: 10,
    configEpoch: 1,
    globalEpoch: 1,
    backend,
  };
}

interface TestServer {
  base: string;
  root: string;
  close(): Promise<void>;
}

async function startServer(
  registry: ObjectStoreRegistry,
  root: string,
  snapshotCodec?: SnapshotCodecOptions,
  ownedRoot = true,
): Promise<TestServer> {
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage: {
      fsync: false,
      tiers: [{ tier: 'archive', location: TIER_LOCATION }],
    },
  });
  const server = createNovaServer(
    config,
    snapshotCodec === undefined
      ? { objectStoreRegistry: registry }
      : { objectStoreRegistry: registry, snapshotCodec },
  );
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root,
    async close(): Promise<void> {
      await server.close();
      if (ownedRoot) rmSync(root, { recursive: true, force: true });
    },
  };
}

async function createTable(base: string, name: string): Promise<void> {
  const response = await call(base, 'POST', '/tables', {
    tableName: name,
    key: { partitionKey: 'pk' },
    lifecycleRule: { archiveRetentionSeconds: 3600 },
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
  const response = await call(base, 'GET', `/tables/${table}/items?limit=500`);
  assertOk(response);
  return resultsOf(response)['rows'] as Record<string, unknown>[];
}

test('snapshot codec compresses and encrypts chunks across restarts', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-codec-'));
  const key = Buffer.alloc(32, 5).toString('base64');
  const codec: SnapshotCodecOptions = {
    compression: 'gzip',
    encryption: 'aes-256-gcm',
    encryptionKey: key,
  };
  let ts = await startServer(registry, root, codec, false);
  let snapshotOk = false;
  try {
    await createTable(ts.base, 'orders');
    const rows = Array.from({ length: 240 }, (_, index) => ({
      pk: `row-${String(index).padStart(4, '0')}`,
      value: { note: 'repetitive archive payload '.repeat(4), index },
    }));
    const lsn = await seedRows(ts.base, 'orders', rows);
    const created = await call(ts.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
      chunks: 2,
    });
    assertOk(created);
    const createdResults = resultsOf(created);
    assert.equal(createdResults['snapshotId'], 's1');
    const stateText = readFileSync(join(root, 'storage-snapshots.json'), 'utf8');
    assert.equal(stateText.includes(key), false);
    const state = JSON.parse(stateText) as Record<string, unknown>;
    const record = (state['snapshots'] as Record<string, unknown>[])[0]!;
    assert.equal(record['compression'], 'gzip');
    assert.equal(record['encryption'], 'aes-256-gcm');
    assert.equal(stateText.includes('"encryptionKey"'), false);

    const fetched = await call(ts.base, 'GET', '/snapshots/s1');
    assertOk(fetched);
    const descriptor = resultsOf(fetched);
    assert.equal(descriptor['compression'], 'gzip');
    assert.equal(descriptor['encryption'], 'aes-256-gcm');
    const chunks = descriptor['chunks'] as Record<string, unknown>[];
    assert.equal(chunks.length, 2);
    let storedBytes = 0;
    for (const chunk of chunks) {
      assert.match(chunk['iv'] as string, /^[A-Za-z0-9+/]{16}$/);
      assert.match(chunk['tag'] as string, /^[A-Za-z0-9+/]{22}==$/);
      storedBytes += chunk['bytes'] as number;
    }
    assert.equal(storedBytes, descriptor['bytes']);
    assert.ok(storedBytes < 4096, `expected compressed encrypted chunks, got ${storedBytes}`);
    for (const chunk of chunks) {
      assert.equal(chunk['key'], `snapshots/objects/${chunk['sha256'] as string}`);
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

    await seedRows(ts.base, 'orders', [{ pk: 'extra', value: { note: 'after capture' } }]);
    await call(ts.base, 'DELETE', '/tables/orders/items', {
      items: [{ op: 'DELETE', key: { partitionKey: 'row-0000' } }],
    });
    await ts.close();
    ts = await startServer(registry, root, codec, false);
    const verified = await call(ts.base, 'POST', '/snapshots/s1/verify', {});
    assertOk(verified);
    assert.equal(resultsOf(verified)['verified'], true);
    assert.equal(resultsOf(verified)['entries'], 240);
    const restored = await call(ts.base, 'POST', '/snapshots/s1/restore', {});
    assertOk(restored);
    const restoredRows = await readRows(ts.base, 'orders');
    assert.equal(restoredRows.length, 240);
    assert.equal(
      restoredRows.some((row) => asRecord(row['key'])['partitionKey'] === 'extra'),
      false,
    );
    snapshotOk = true;
  } finally {
    await ts.close();
    if (!snapshotOk) rmSync(root, { recursive: true, force: true });
  }

  ts = await startServer(registry, root, undefined, false);
  try {
    const fetched = await call(ts.base, 'GET', '/snapshots/s1');
    assertOk(fetched);
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s1/restore', {}),
      409,
      'E_SNAPSHOT_KEY_UNAVAILABLE',
    );
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s1/verify', {}),
      409,
      'E_SNAPSHOT_KEY_UNAVAILABLE',
    );
  } finally {
    await ts.close();
  }

  ts = await startServer(
    registry,
    root,
    {
      compression: 'gzip',
      encryption: 'aes-256-gcm',
      encryptionKey: Buffer.alloc(32, 9).toString('base64'),
    },
    false,
  );
  try {
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s1/restore', {}),
      409,
      'E_SNAPSHOT_CORRUPT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/snapshots/s1/verify', {}),
      409,
      'E_SNAPSHOT_CORRUPT',
    );
  } finally {
    await ts.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('gzip-only snapshots restore under an encrypted server configuration', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-gzip-'));
  let ts = await startServer(registry, root, { compression: 'gzip' }, false);
  try {
    await createTable(ts.base, 'events');
    const rows = Array.from({ length: 120 }, (_, index) => ({
      pk: `e-${index}`,
      value: { payload: 'event-body-'.repeat(8) },
    }));
    const lsn = await seedRows(ts.base, 'events', rows);
    const created = await call(ts.base, 'POST', '/snapshots', {
      table: 'events',
      lsn,
      chunks: 3,
    });
    assertOk(created);
    const descriptor = resultsOf(await call(ts.base, 'GET', '/snapshots/s1'));
    assert.equal(descriptor['compression'], 'gzip');
    assert.equal(descriptor['encryption'], 'none');
    const chunks = descriptor['chunks'] as Record<string, unknown>[];
    assert.equal(chunks.length, 3);
    const stored = await inner.list('snapshots/objects/');
    for (const chunk of chunks) {
      assert.equal(chunk['iv'], undefined);
      assert.equal(chunk['tag'], undefined);
      const listed = stored.find((entry) => entry.key === chunk['key']);
      assert.equal(listed?.size, chunk['bytes']);
    }
    await ts.close();
    ts = await startServer(
      registry,
      root,
      {
        compression: 'identity',
        encryption: 'aes-256-gcm',
        encryptionKey: Buffer.alloc(32, 3).toString('base64'),
      },
      false,
    );
    await seedRows(ts.base, 'events', [{ pk: 'mutated', value: { payload: 'x' } }]);
    const restored = await call(ts.base, 'POST', '/snapshots/s1/restore', {});
    assertOk(restored);
    const restoredRows = await readRows(ts.base, 'events');
    assert.equal(restoredRows.length, 120);
  } finally {
    await ts.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('server rejects invalid snapshot codec options before opening data', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-codec-bad-'));
  try {
    const config = parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    assert.throws(
      () =>
        createNovaServer(config, {
          snapshotCodec: { encryption: 'aes-256-gcm' },
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'snapshotCodec.encryptionKey',
    );
    assert.throws(
      () =>
        createNovaServer(config, {
          snapshotCodec: { compression: 'br' as never },
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'snapshotCodec.compression',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot codec rewrite of stored chunks is detected on restore', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-codec-tamper-'));
  const key = Buffer.alloc(32, 5).toString('base64');
  let ts = await startServer(
    registry,
    root,
    { compression: 'gzip', encryption: 'aes-256-gcm', encryptionKey: key },
    false,
  );
  let closed = false;
  try {
    await createTable(ts.base, 'audit');
    const lsn = await seedRows(ts.base, 'audit', [
      { pk: 'a', value: { payload: 'alpha' } },
      { pk: 'b', value: { payload: 'beta' } },
    ]);
    assertOk(
      await call(ts.base, 'POST', '/snapshots', { table: 'audit', lsn, chunks: 1 }),
    );
    const statePath = join(root, 'storage-snapshots.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    const record = (state['snapshots'] as Record<string, unknown>[])[0]!;
    const chunk = (record['chunks'] as Record<string, unknown>[])[0]!;
    const objects = (
      inner as unknown as { objects: Map<string, { data: Buffer; size: number }> }
    ).objects;
    const stored = objects.get(chunk['key'] as string);
    assert.ok(stored !== undefined);
    const tampered = Buffer.from(stored.data);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    stored.data = tampered;
    chunk['sha256'] = createHash('sha256').update(tampered).digest('hex');
    writeFileSync(statePath, JSON.stringify(state));
    // Reload the catalog from the rewritten state file through a fresh server.
    await ts.close();
    closed = true;
    const restarted = await startServer(
      registry,
      root,
      { compression: 'gzip', encryption: 'aes-256-gcm', encryptionKey: key },
      false,
    );
    try {
      assertProblem(
        await call(restarted.base, 'POST', '/snapshots/s1/restore', {}),
        409,
        'E_SNAPSHOT_CORRUPT',
      );
    } finally {
      await restarted.close();
    }
  } finally {
    if (!closed) await ts.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
