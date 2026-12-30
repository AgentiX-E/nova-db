import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import { createStorageAbortError } from '../src/http/storage-abort.ts';
import {
  MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS,
  SNAPSHOT_SCHEDULES_FILE,
  SNAPSHOT_SCHEDULES_SCHEMA,
} from '../src/http/storage-snapshot-schedules.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';

const BASE_MS = Date.parse('2026-12-29T00:00:00.000Z');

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
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers = { ...headers, 'content-type': 'application/json' };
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
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
}

function assertOk(result: HttpResult, status = 200): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
}

class HookBackend implements IStorageBackend {
  readonly name = 'hook';
  readonly inner: InMemoryStorageBackend;
  failUpload = false;
  failDelete = false;
  skipInnerUpload = false;
  deleteCalls = 0;
  lastSignal: AbortSignal | null = null;
  onUpload:
    | ((key: string, signal: AbortSignal | undefined) => Promise<void> | void)
    | null = null;

  constructor(inner: InMemoryStorageBackend) {
    this.inner = inner;
  }

  async upload(sourcePath: string, destKey: string, signal?: AbortSignal): Promise<void> {
    this.lastSignal = signal ?? null;
    if (this.onUpload !== null) await this.onUpload(destKey, signal);
    if (this.failUpload) throw new Error('simulated upload failure');
    if (this.skipInnerUpload) return;
    await this.inner.upload(sourcePath, destKey);
  }

  download(sourceKey: string, destPath: string): Promise<void> {
    return this.inner.download(sourceKey, destPath);
  }

  list(prefix: string): Promise<Array<{ key: string; size: number; lastModified: string }>> {
    return this.inner.list(prefix);
  }

  async delete(key: string): Promise<void> {
    this.deleteCalls += 1;
    if (this.failDelete) throw new Error('simulated delete failure');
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

async function startServer(options: {
  registry: ObjectStoreRegistry;
  root?: string;
  clock: () => number;
  autoTickMs: number | null;
  random?: () => number;
}): Promise<TestServer> {
  const owned = options.root === undefined;
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'novadb-snapshot-schedules-'));
  const storage: Record<string, unknown> = { fsync: false, tiers: S3_ARCHIVE_TIERS };
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage,
  });
  const server = createNovaServer(config, {
    objectStoreRegistry: options.registry,
    snapshotSchedules: {
      now: options.clock,
      autoTickMs: options.autoTickMs,
      ...(options.random === undefined ? {} : { random: options.random }),
    },
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root,
    server,
    async close(): Promise<void> {
      await server.close();
      if (owned) rmSync(root, { recursive: true, force: true });
    },
    async closeKeep(): Promise<void> {
      await server.close();
    },
  };
}

const TENANT_QUOTA = { concurrency: 8, rows: 100, bytes: 100_000 };

async function createTenant(base: string, tenantId: string): Promise<void> {
  const created = await call(base, 'POST', '/tenants', {
    tenantId,
    displayName: tenantId,
    quota: TENANT_QUOTA,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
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

async function rowPairs(
  base: string,
  table: string,
): Promise<Array<[unknown, unknown]>> {
  const rows = await readRows(base, table);
  return rows.map((row) => [asRecord(row['key'])['partitionKey'], row['value']]);
}

async function currentLsn(base: string, table: string): Promise<number> {
  const response = await call(base, 'GET', `/tables/${table}`);
  assertOk(response);
  const applied = response.json?.['applied'];
  assert.equal(typeof applied, 'number');
  return applied as number;
}

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('condition was not reached in time');
}

test('snapshot schedules capture, retain, restore point-in-time and survive restarts', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({ registry, clock, autoTickMs: null });
  try {
    await createTable(started.base, 'orders', { archiveRetentionSeconds: 3600 });
    const l1 = await seedRows(started.base, 'orders', [
      { pk: 'a', value: { n: 1 } },
      { pk: 'b', value: { n: 2 } },
    ]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(captured);
    assert.equal(resultsOf(captured)['snapshotId'], 's1');
    const l2 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 10 } }]);
    const l3 = (await call(started.base, 'POST', '/tables/orders/items', {
      items: [
        { op: 'DELETE', key: { partitionKey: 'b' } },
        { op: 'PUT', key: { partitionKey: 'c' }, value: { n: 30 } },
      ],
    })).json?.['applied'];
    assert.equal(typeof l3, 'number');
    const l4 = await seedRows(started.base, 'orders', [
      { pk: 'a', value: { n: 100 } },
      { pk: 'd', value: { n: 40 } },
    ]);

    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: l1 - 1 }),
      409,
      'E_SNAPSHOT_PITR_TARGET_INVALID',
    );
    const currentBefore = await currentLsn(started.base, 'orders');
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: currentBefore + 1 }),
      409,
      'E_SNAPSHOT_PITR_TARGET_INVALID',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: 'bad' }),
      400,
      'E_VALIDATION_FAILED',
    );

    const atL2 = await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: l2 });
    assertOk(atL2);
    assert.equal(resultsOf(atL2)['targetLsn'], l2);
    assert.equal(resultsOf(atL2)['replayedRecords'], 1);
    assert.deepEqual(await rowPairs(started.base, 'orders'), [
      ['a', { n: 10 }],
      ['b', { n: 2 }],
    ]);

    const atL3 = await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: l3 });
    assertOk(atL3);
    assert.equal(resultsOf(atL3)['replayedRecords'], 2);
    assert.deepEqual(await rowPairs(started.base, 'orders'), [
      ['a', { n: 10 }],
      ['c', { n: 30 }],
    ]);

    const atL1 = await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: l1 });
    assertOk(atL1);
    assert.equal(resultsOf(atL1)['targetLsn'], l1);
    assert.equal(resultsOf(atL1)['replayedRecords'], 0);
    assert.deepEqual(await rowPairs(started.base, 'orders'), [
      ['a', { n: 1 }],
      ['b', { n: 2 }],
    ]);

    const atL4 = await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: l4 });
    assertOk(atL4);
    assert.equal(resultsOf(atL4)['replayedRecords'], 3);
    assert.deepEqual(await rowPairs(started.base, 'orders'), [
      ['a', { n: 100 }],
      ['c', { n: 30 }],
      ['d', { n: 40 }],
    ]);

    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2, maxAgeSeconds: 60 },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');
    assert.equal(resultsOf(created)['lastStatus'], 'pending');
    assert.equal(resultsOf(created)['nextRunAt'], new Date(BASE_MS + 60_000).toISOString());
    const listed = await call(started.base, 'GET', '/snapshots/schedules');
    assertOk(listed);
    assert.equal((resultsOf(listed)['schedules'] as unknown[]).length, 1);
    const readback = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(readback);
    assert.equal(resultsOf(readback)['table'], 'orders');

    await createTenant(started.base, 'beta');
    const beta = { 'x-nova-tenant': 'beta' };
    assert.deepEqual(resultsOf(await call(started.base, 'GET', '/snapshots/schedules', undefined, beta))['schedules'], []);
    assertProblem(await call(started.base, 'GET', '/snapshots/schedules/c1', undefined, beta), 404, 'E_NOT_FOUND');
    assertProblem(await call(started.base, 'DELETE', '/snapshots/schedules/c1', undefined, beta), 404, 'E_NOT_FOUND');
    assertProblem(await call(started.base, 'POST', '/snapshots/schedules/c1/run', {}, beta), 404, 'E_NOT_FOUND');
    const betaTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {}, beta);
    assertOk(betaTick);
    assert.deepEqual(resultsOf(betaTick)['runs'], []);

    assert.deepEqual(resultsOf(await call(started.base, 'POST', '/snapshots/schedules/tick', {}))['runs'], []);
    clockMs = BASE_MS + 60_000;
    const tick1 = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(tick1);
    const runs1 = resultsOf(tick1)['runs'] as Record<string, unknown>[];
    assert.equal(runs1.length, 1);
    assert.equal(runs1[0]!['status'], 'captured');
    assert.equal(runs1[0]!['snapshotId'], 's2');
    assert.deepEqual(runs1[0]!['retention'], { deleted: [], skippedLocked: [] });
    assert.equal(runs1[0]!['error'], null);
    const afterTick = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1'));
    assert.equal(afterTick['lastStatus'], 'captured');
    assert.equal(afterTick['lastSnapshotId'], 's2');
    assert.equal(afterTick['lastRunAt'], new Date(BASE_MS + 60_000).toISOString());
    assert.equal(afterTick['nextRunAt'], new Date(BASE_MS + 120_000).toISOString());
    assert.deepEqual(resultsOf(await call(started.base, 'POST', '/snapshots/schedules/tick', {}))['runs'], []);

    clockMs = BASE_MS + 120_000;
    const tick2 = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(tick2);
    const runs2 = resultsOf(tick2)['runs'] as Record<string, unknown>[];
    assert.equal(runs2[0]!['snapshotId'], 's3');
    assert.deepEqual(runs2[0]!['retention'], { deleted: ['s1'], skippedLocked: [] });
    clockMs = BASE_MS + 180_000;
    const tick3 = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(tick3);
    const runs3 = resultsOf(tick3)['runs'] as Record<string, unknown>[];
    assert.equal(runs3[0]!['snapshotId'], 's4');
    assert.deepEqual(runs3[0]!['retention'], { deleted: ['s2'], skippedLocked: [] });
    assertProblem(await call(started.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');
    assertProblem(await call(started.base, 'GET', '/snapshots/s2'), 404, 'E_NOT_FOUND');
    assertOk(await call(started.base, 'GET', '/snapshots/s3'));
    assertOk(await call(started.base, 'GET', '/snapshots/s4'));

    const locked = await call(started.base, 'POST', '/snapshots/s3/lock', { seconds: 3600 });
    assertOk(locked);
    assert.equal(resultsOf(locked)['extended'], true);
    const lockedRetention = await call(started.base, 'POST', '/snapshots/retention', {
      table: 'orders',
      retention: { keepLast: 1, maxAgeSeconds: 1 },
    });
    assertOk(lockedRetention);
    assert.deepEqual(resultsOf(lockedRetention)['deleted'], []);
    assert.deepEqual(resultsOf(lockedRetention)['skippedLocked'], ['s3']);

    const manual = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(started.base, 'orders'),
      chunks: 1,
    });
    assertOk(manual);
    assert.equal(resultsOf(manual)['snapshotId'], 's5');
    const pruned = await call(started.base, 'POST', '/snapshots/retention', {
      table: 'orders',
      retention: { keepLast: 1, maxAgeSeconds: null },
    });
    assertOk(pruned);
    assert.deepEqual(resultsOf(pruned)['deleted'], ['s4']);
    assert.deepEqual(resultsOf(pruned)['skippedLocked'], ['s3']);
    assertProblem(await call(started.base, 'GET', '/snapshots/s4'), 404, 'E_NOT_FOUND');
    assertOk(await call(started.base, 'GET', '/snapshots/s3'));
    assertProblem(
      await call(started.base, 'POST', '/snapshots/retention', { table: 'missing', retention: { keepLast: 1 } }),
      404,
      'E_TABLE_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/retention', { table: 'orders', retention: { keepLast: 0 } }),
      400,
      'E_VALIDATION_FAILED',
    );

    assertOk(await call(started.base, 'DELETE', '/snapshots/schedules/c1', {}));
    assertProblem(await call(started.base, 'GET', '/snapshots/schedules/c1'), 404, 'E_NOT_FOUND');
    assertProblem(await call(started.base, 'DELETE', '/snapshots/schedules/c1'), 404, 'E_NOT_FOUND');
    const removed = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 30,
      retention: { keepLast: 1 },
    });
    assertOk(removed);
    assert.equal(resultsOf(removed)['scheduleId'], 'c2');
    assert.equal(resultsOf(removed)['nextRunAt'], new Date(BASE_MS + 210_000).toISOString());

    await started.closeKeep();
    clockMs = BASE_MS + 210_000;
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock,
      autoTickMs: null,
    });
    try {
      const reloaded = await call(restarted.base, 'GET', '/snapshots/schedules/c2');
      assertOk(reloaded);
      assert.equal(resultsOf(reloaded)['lastStatus'], 'pending');
      const ticked = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(ticked);
      const runs = resultsOf(ticked)['runs'] as Record<string, unknown>[];
      assert.equal(runs.length, 1);
      assert.equal(runs[0]!['status'], 'captured');
      assert.equal(runs[0]!['snapshotId'], 's6');
      const next = await call(restarted.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 30,
        retention: { keepLast: 1 },
      });
      assertOk(next);
      assert.equal(resultsOf(next)['scheduleId'], 'c3');
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('snapshot schedules validate input, report backend failures and handle in-flight deletion', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({ registry, clock, autoTickMs: null });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);

    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
        extra: true,
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'missing',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
      }),
      404,
      'E_TABLE_NOT_FOUND',
    );
    assertProblem(await call(started.base, 'GET', '/snapshots/schedules/c99'), 404, 'E_NOT_FOUND');
    assertProblem(await call(started.base, 'DELETE', '/snapshots/schedules/c99'), 404, 'E_NOT_FOUND');
    assertProblem(await call(started.base, 'POST', '/snapshots/schedules/c99/run'), 404, 'E_NOT_FOUND');
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/tick', { extra: true }),
      400,
      'E_VALIDATION_FAILED',
    );

    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');
    clockMs = BASE_MS + 60_000;
    backend.failUpload = true;
    const failedTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(failedTick);
    const failedRuns = resultsOf(failedTick)['runs'] as Record<string, unknown>[];
    assert.equal(failedRuns.length, 1);
    assert.equal(failedRuns[0]!['status'], 'failed');
    assert.equal(failedRuns[0]!['snapshotId'], null);
    assert.equal(failedRuns[0]!['retention'], null);
    const failure = asRecord(failedRuns[0]!['error']);
    assert.equal(failure['code'], 'E_SNAPSHOT_WRITE_FAILED');
    assert.match(String(failure['message']), /simulated upload failure/);
    const failedSchedule = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1'));
    assert.equal(failedSchedule['lastStatus'], 'failed');
    assert.equal(failedSchedule['lastSnapshotId'], null);
    assert.match(String(failedSchedule['lastError']), /E_SNAPSHOT_WRITE_FAILED/);
    assert.deepEqual(resultsOf(await call(started.base, 'POST', '/snapshots/schedules/tick', {}))['runs'], []);

    backend.failUpload = false;
    const retried = await call(started.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(retried);
    assert.equal(resultsOf(retried)['status'], 'captured');
    assert.ok(typeof resultsOf(retried)['snapshotId'] === 'string');
    const recovered = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1'));
    assert.equal(recovered['lastStatus'], 'captured');
    assert.equal(recovered['lastError'], null);

    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 2 } }]);
    const c2 = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
    });
    assertOk(c2);
    assert.equal(resultsOf(c2)['scheduleId'], 'c2');
    backend.onUpload = async () => {
      const response = await call(started.base, 'DELETE', '/snapshots/schedules/c2');
      assertOk(response);
    };
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c2/run', {}),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(await call(started.base, 'GET', '/snapshots/schedules/c2'), 404, 'E_NOT_FOUND');
    backend.onUpload = null;

    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 3 } }]);
    const c3 = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
    });
    assertOk(c3);
    assert.equal(resultsOf(c3)['scheduleId'], 'c3');
    backend.onUpload = async () => {
      await call(started.base, 'DELETE', '/snapshots/schedules/c3');
    };
    clockMs = BASE_MS + 120_000;
    const tickWithDelete = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(tickWithDelete);
    const tickedRuns = resultsOf(tickWithDelete)['runs'] as Record<string, unknown>[];
    assert.equal(
      tickedRuns.some((run) => run['scheduleId'] === 'c3'),
      false,
    );
    assertProblem(await call(started.base, 'GET', '/snapshots/schedules/c3'), 404, 'E_NOT_FOUND');
    backend.onUpload = null;
  } finally {
    await started.close();
  }
});

test('point-in-time restore rejects corrupt WAL and malformed targets', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(captured);
    const l2 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 2 } }]);
    appendFileSync(join(started.root, 'wal.log'), Buffer.from([0, 0, 0, 9, 0, 0, 0, 0, 1]));
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: l2 }),
      502,
      'E_SNAPSHOT_READ_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: l1 - 1 }),
      409,
      'E_SNAPSHOT_PITR_TARGET_INVALID',
    );
    const current = await currentLsn(started.base, 'orders');
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: current + 1 }),
      409,
      'E_SNAPSHOT_PITR_TARGET_INVALID',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: '1' }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s99/restore', { targetLsn: 1 }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: 1 }, { 'x-nova-tenant': 'beta' }),
      404,
      'E_NOT_FOUND',
    );
  } finally {
    await started.close();
  }
});

test('background tick captures due schedules and survives a failing clock tick', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockValue: number = BASE_MS;
  const clock = (): number => clockValue;
  const started = await startServer({ registry, clock, autoTickMs: 50 });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 1,
      retention: { keepLast: 1 },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');
    clockValue = BASE_MS + 1000;
    await waitFor(async () => {
      const listed = await call(started.base, 'GET', '/snapshots/schedules/c1');
      if (listed.status !== 200) return false;
      return resultsOf(listed)['lastStatus'] === 'captured';
    });
    const snapshots = await call(started.base, 'GET', '/snapshots');
    assertOk(snapshots);
    assert.equal((resultsOf(snapshots)['snapshots'] as unknown[]).length, 1);

    clockValue = Number.NaN;
    await new Promise((resolve) => setTimeout(resolve, 150));
    const alive = await call(started.base, 'GET', '/snapshots/schedules');
    assertOk(alive);
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/tick', {}),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await started.close();
  }
});

test('createNovaServer rejects invalid snapshot scheduling options', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-schedules-config-'));
  try {
    const config = parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    assert.throws(
      () =>
        createNovaServer(config, {
          snapshotSchedules: { autoTickMs: 1 },
        }),
      (error: unknown) => error instanceof ConfigError && error.path === 'snapshotSchedules.autoTickMs',
    );
    assert.throws(
      () =>
        createNovaServer(config, {
          snapshotSchedules: { unknown: true } as never,
        }),
      (error: unknown) => error instanceof ConfigError && error.path === 'snapshotSchedules',
    );
    assert.throws(
      () =>
        createNovaServer(config, {
          snapshotSchedules: { random: 'bad' } as never,
        }),
      (error: unknown) => error instanceof ConfigError && error.path === 'snapshotSchedules.random',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot schedule jobs track retries, isolate tenants and survive restarts', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2 },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');
    const empty = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs');
    assertOk(empty);
    assert.deepEqual(resultsOf(empty)['jobs'], []);
    assert.equal(resultsOf(empty)['scheduleId'], 'c1');
    assertProblem(
      await call(started.base, 'GET', '/snapshots/schedules/c99/jobs'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=0'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/schedules/c1/jobs', undefined, {
        'x-nova-tenant': 'beta',
      }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c99/jobs/j1/retry'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/jobs/j1/retry'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/jobs/j1/retry', {}, {
        'x-nova-tenant': 'beta',
      }),
      404,
      'E_NOT_FOUND',
    );

    backend.failUpload = true;
    clockMs = BASE_MS + 60_000;
    const ticked = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(ticked);
    const runs = resultsOf(ticked)['runs'] as Record<string, unknown>[];
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!['status'], 'failed');
    assert.equal(runs[0]!['jobId'], 'j1');
    assert.equal(runs[0]!['attempt'], 1);
    assert.equal(runs[0]!['trigger'], 'schedule');
    assert.equal(runs[0]!['retryOf'], null);

    const listed = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=5');
    assertOk(listed);
    const listedJobs = resultsOf(listed)['jobs'] as Record<string, unknown>[];
    assert.equal(listedJobs.length, 1);
    assert.equal(listedJobs[0]!['jobId'], 'j1');
    assert.equal(listedJobs[0]!['status'], 'failed');
    assert.equal(listedJobs[0]!['attempt'], 1);
    assert.match(String(listedJobs[0]!['error']), /E_SNAPSHOT_WRITE_FAILED/);
    assert.deepEqual(resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1/jobs'))['jobs'], listedJobs);

    const beforeRetry = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1'));
    assert.equal(beforeRetry['lastStatus'], 'failed');
    assert.equal(beforeRetry['nextRunAt'], new Date(BASE_MS + 120_000).toISOString());

    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/jobs/j1/retry?x=1', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/jobs/j1/retry', { extra: true }),
      400,
      'E_VALIDATION_FAILED',
    );

    backend.failUpload = false;
    clockMs = BASE_MS + 90_000;
    const retried = await call(started.base, 'POST', '/snapshots/schedules/c1/jobs/j1/retry', {});
    assertOk(retried);
    const retriedResults = resultsOf(retried);
    assert.equal(retriedResults['status'], 'captured');
    assert.equal(retriedResults['jobId'], 'j2');
    assert.equal(retriedResults['attempt'], 2);
    assert.equal(retriedResults['trigger'], 'retry');
    assert.equal(retriedResults['retryOf'], 'j1');
    assert.ok(typeof retriedResults['snapshotId'] === 'string');
    assert.equal(retriedResults['nextRunAt'], new Date(BASE_MS + 120_000).toISOString());
    const afterRetry = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1'));
    assert.equal(afterRetry['lastStatus'], 'failed');
    assert.equal(afterRetry['lastRunAt'], new Date(BASE_MS + 60_000).toISOString());
    assert.equal(afterRetry['nextRunAt'], new Date(BASE_MS + 120_000).toISOString());

    const timeline = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1/jobs'))['jobs'] as Record<string, unknown>[];
    assert.deepEqual(timeline.map((job) => job['jobId']), ['j2', 'j1']);
    assert.equal(timeline[0]!['retryOf'], 'j1');
    assert.equal(timeline[0]!['status'], 'captured');
    assert.equal(timeline[0]!['finishedAt'], new Date(BASE_MS + 90_000).toISOString());
    assert.equal(timeline[1]!['finishedAt'], new Date(BASE_MS + 60_000).toISOString());

    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/jobs/j1/retry', {}),
      409,
      'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/jobs/j2/retry', {}),
      409,
      'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE',
    );

    const history = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.ran&limit=10',
    );
    assertOk(history);
    const events = resultsOf(history)['events'] as Record<string, unknown>[];
    assert.equal(events.length, 2);
    assert.match(
      String(events[0]!['summary']),
      /c1 job j1 failed for table orders: E_SNAPSHOT_WRITE_FAILED/,
    );
    assert.match(
      String(events[1]!['summary']),
      /c1 job j2 \(retry attempt 2\) captured snapshot s\d+ for table orders/,
    );
    assert.equal(events[1]!['subjectId'], 'c1');

    clockMs = BASE_MS + 120_000;
    const manual = await call(started.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(manual);
    assert.equal(resultsOf(manual)['trigger'], 'manual');
    assert.equal(resultsOf(manual)['jobId'], 'j3');
    assert.equal(resultsOf(manual)['attempt'], 1);
    assert.equal(resultsOf(manual)['retryOf'], null);

    await started.closeKeep();
    clockMs = BASE_MS + 180_000;
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const reloaded = resultsOf(
        await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs?limit=2'),
      )['jobs'] as Record<string, unknown>[];
      assert.deepEqual(reloaded.map((job) => job['jobId']), ['j3', 'j2']);
      const deleted = await call(restarted.base, 'DELETE', '/snapshots/schedules/c1', {});
      assertOk(deleted);
      assertProblem(
        await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs'),
        404,
        'E_NOT_FOUND',
      );
      const recreated = await call(restarted.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
      });
      assertOk(recreated);
      assert.equal(resultsOf(recreated)['scheduleId'], 'c2');
      clockMs = BASE_MS + 240_000;
      const tickAfter = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(tickAfter);
      const laterRuns = resultsOf(tickAfter)['runs'] as Record<string, unknown>[];
      assert.equal(laterRuns.length, 1);
      assert.equal(laterRuns[0]!['jobId'], 'j4');
      assert.equal(laterRuns[0]!['trigger'], 'schedule');
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('snapshot schedules automatically retry failures with exponential backoff across restarts', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 15 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    });
    assertOk(created);
    assert.deepEqual(resultsOf(created)['retryPolicy'], {
      maxRetries: 2,
      baseDelaySeconds: 10,
      maxDelaySeconds: 15,
      jitterPercent: 0,
      nonRetryableErrorCodes: [],
    });

    backend.failUpload = true;
    clockMs = BASE_MS + 60_000;
    const firstTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(firstTick);
    const firstRuns = resultsOf(firstTick)['runs'] as Record<string, unknown>[];
    assert.equal(firstRuns.length, 1);
    assert.equal(firstRuns[0]!['jobId'], 'j1');
    assert.equal(firstRuns[0]!['status'], 'failed');
    assert.equal(firstRuns[0]!['nextRetryAt'], new Date(BASE_MS + 70_000).toISOString());

    const earlyTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(earlyTick);
    assert.deepEqual(resultsOf(earlyTick)['runs'], []);
    const betaTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {}, {
      'x-nova-tenant': 'beta',
    });
    assertOk(betaTick);
    assert.deepEqual(resultsOf(betaTick)['runs'], []);

    clockMs = BASE_MS + 70_000;
    const secondTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(secondTick);
    const secondRuns = resultsOf(secondTick)['runs'] as Record<string, unknown>[];
    assert.equal(secondRuns.length, 1);
    assert.equal(secondRuns[0]!['jobId'], 'j2');
    assert.equal(secondRuns[0]!['attempt'], 2);
    assert.equal(secondRuns[0]!['trigger'], 'auto');
    assert.equal(secondRuns[0]!['retryOf'], 'j1');
    assert.equal(secondRuns[0]!['nextRetryAt'], new Date(BASE_MS + 85_000).toISOString());
    let jobs = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1/jobs'))['jobs'] as Record<string, unknown>[];
    assert.deepEqual(jobs.map((job) => job['jobId']), ['j2', 'j1']);
    assert.equal(jobs[1]!['nextRetryAt'], null);
    assert.equal(jobs[0]!['nextRetryAt'], new Date(BASE_MS + 85_000).toISOString());
    const afterAutoFail = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1'));
    assert.equal(afterAutoFail['lastStatus'], 'failed');
    assert.equal(afterAutoFail['lastRunAt'], new Date(BASE_MS + 60_000).toISOString());
    assert.equal(afterAutoFail['nextRunAt'], new Date(BASE_MS + 120_000).toISOString());

    backend.failUpload = false;
    clockMs = BASE_MS + 85_000;
    const thirdTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(thirdTick);
    const thirdRuns = resultsOf(thirdTick)['runs'] as Record<string, unknown>[];
    assert.equal(thirdRuns.length, 1);
    assert.equal(thirdRuns[0]!['jobId'], 'j3');
    assert.equal(thirdRuns[0]!['attempt'], 3);
    assert.equal(thirdRuns[0]!['trigger'], 'auto');
    assert.equal(thirdRuns[0]!['status'], 'captured');
    assert.equal(thirdRuns[0]!['nextRetryAt'], null);
    assert.ok(typeof thirdRuns[0]!['snapshotId'] === 'string');
    jobs = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1/jobs'))['jobs'] as Record<string, unknown>[];
    assert.deepEqual(jobs.map((job) => job['jobId']), ['j3', 'j2', 'j1']);
    assert.equal(jobs[1]!['nextRetryAt'], null);
    const afterAutoCapture = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c1'));
    assert.equal(afterAutoCapture['lastStatus'], 'failed');
    assert.equal(afterAutoCapture['lastSnapshotId'], null);
    assert.equal(afterAutoCapture['lastRunAt'], new Date(BASE_MS + 60_000).toISOString());

    const manualCreated = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 600,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 5 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    });
    assertOk(manualCreated);
    assert.equal(resultsOf(manualCreated)['scheduleId'], 'c2');
    backend.failUpload = true;
    clockMs = BASE_MS + 86_000;
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 2 } }]);
    const manualFail = await call(started.base, 'POST', '/snapshots/schedules/c2/run', {});
    assertOk(manualFail);
    assert.equal(resultsOf(manualFail)['jobId'], 'j4');
    assert.equal(resultsOf(manualFail)['status'], 'failed');
    assert.equal(resultsOf(manualFail)['nextRetryAt'], new Date(BASE_MS + 91_000).toISOString());
    clockMs = BASE_MS + 87_000;
    backend.failUpload = false;
    const manualRetry = await call(started.base, 'POST', '/snapshots/schedules/c2/jobs/j4/retry', {});
    assertOk(manualRetry);
    assert.equal(resultsOf(manualRetry)['jobId'], 'j5');
    const c2Jobs = resultsOf(await call(started.base, 'GET', '/snapshots/schedules/c2/jobs'))['jobs'] as Record<string, unknown>[];
    assert.deepEqual(c2Jobs.map((job) => job['jobId']), ['j5', 'j4']);
    assert.equal(c2Jobs[1]!['nextRetryAt'], null);
    const restartCreated = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 600,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 5 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    });
    assertOk(restartCreated);
    assert.equal(resultsOf(restartCreated)['scheduleId'], 'c3');
    backend.failUpload = true;
    clockMs = BASE_MS + 88_000;
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 3 } }]);
    const restartFail = await call(started.base, 'POST', '/snapshots/schedules/c3/run', {});
    assertOk(restartFail);
    assert.equal(resultsOf(restartFail)['jobId'], 'j6');
    assert.equal(resultsOf(restartFail)['status'], 'failed');
    assert.equal(resultsOf(restartFail)['nextRetryAt'], new Date(BASE_MS + 93_000).toISOString());
    clockMs = BASE_MS + 91_000;
    const canceledTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(canceledTick);
    assert.deepEqual(resultsOf(canceledTick)['runs'], []);

    await started.closeKeep();
    clockMs = BASE_MS + 93_000;
    const restartBackend = new HookBackend(inner);
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(restartBackend)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const pendingBefore = resultsOf(await call(restarted.base, 'GET', '/snapshots/schedules/c3/jobs'))['jobs'] as Record<string, unknown>[];
      assert.equal(pendingBefore[0]!['nextRetryAt'], new Date(BASE_MS + 93_000).toISOString());
      const restartTick = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(restartTick);
      const restartRuns = resultsOf(restartTick)['runs'] as Record<string, unknown>[];
      assert.equal(restartRuns.length, 1);
      assert.equal(restartRuns[0]!['jobId'], 'j7');
      assert.equal(restartRuns[0]!['trigger'], 'auto');
      assert.equal(restartRuns[0]!['retryOf'], 'j6');
      assert.equal(restartRuns[0]!['status'], 'captured');

      const exhaustedCreated = await call(restarted.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 600,
        retention: { keepLast: 1 },
        retryPolicy: { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 5 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      });
      assertOk(exhaustedCreated);
      assert.equal(resultsOf(exhaustedCreated)['scheduleId'], 'c4');
      restartBackend.failUpload = true;
      clockMs = BASE_MS + 94_000;
      await seedRows(restarted.base, 'orders', [{ pk: 'a', value: { n: 4 } }]);
      const exhaustFirst = await call(restarted.base, 'POST', '/snapshots/schedules/c4/run', {});
      assertOk(exhaustFirst);
      assert.equal(resultsOf(exhaustFirst)['jobId'], 'j8');
      assert.equal(resultsOf(exhaustFirst)['nextRetryAt'], new Date(BASE_MS + 99_000).toISOString());
      clockMs = BASE_MS + 99_000;
      const exhaustTick = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(exhaustTick);
      const exhaustRuns = resultsOf(exhaustTick)['runs'] as Record<string, unknown>[];
      assert.equal(exhaustRuns.length, 1);
      assert.equal(exhaustRuns[0]!['jobId'], 'j9');
      assert.equal(exhaustRuns[0]!['attempt'], 2);
      assert.equal(exhaustRuns[0]!['trigger'], 'auto');
      assert.equal(exhaustRuns[0]!['status'], 'failed');
      assert.equal(exhaustRuns[0]!['nextRetryAt'], null);
      const exhaustJobs = resultsOf(await call(restarted.base, 'GET', '/snapshots/schedules/c4/jobs'))['jobs'] as Record<string, unknown>[];
      assert.deepEqual(exhaustJobs.map((job) => job['jobId']), ['j9', 'j8']);
      assert.equal(exhaustJobs[0]!['nextRetryAt'], null);
      assert.equal(exhaustJobs[1]!['nextRetryAt'], null);
      clockMs = BASE_MS + 100_000;
      const exhaustIdle = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(exhaustIdle);
      assert.deepEqual(resultsOf(exhaustIdle)['runs'], []);
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('snapshot schedule retries can be cancelled and job timelines paginate by cursor', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 20 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');

    backend.failUpload = true;
    clockMs = BASE_MS + 60_000;
    const firstTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(firstTick);
    const firstRuns = resultsOf(firstTick)['runs'] as Record<string, unknown>[];
    assert.equal(firstRuns.length, 1);
    assert.equal(firstRuns[0]!['jobId'], 'j1');
    assert.equal(firstRuns[0]!['status'], 'failed');
    assert.equal(firstRuns[0]!['nextRetryAt'], new Date(BASE_MS + 70_000).toISOString());

    const listed = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=1');
    assertOk(listed);
    assert.deepEqual(
      (resultsOf(listed)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j1'],
    );
    assert.equal(resultsOf(listed)['nextBefore'], null);
    const emptyBefore = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?before=j1');
    assertOk(emptyBefore);
    assert.deepEqual(resultsOf(emptyBefore)['jobs'], []);
    assert.equal(resultsOf(emptyBefore)['nextBefore'], null);
    assertProblem(
      await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?before=x1'),
      400,
      'E_VALIDATION_FAILED',
    );

    assertProblem(
      await call(started.base, 'DELETE', '/snapshots/schedules/c99/jobs/j1/retry'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'DELETE', '/snapshots/schedules/c1/jobs/j9/retry'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(
        started.base,
        'DELETE',
        '/snapshots/schedules/c1/jobs/j1/retry',
        undefined,
        { 'x-nova-tenant': 'beta' },
      ),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'DELETE', '/snapshots/schedules/c1/jobs/j1/retry?x=1'),
      400,
      'E_VALIDATION_FAILED',
    );

    clockMs = BASE_MS + 65_000;
    const cancelled = await call(
      started.base,
      'DELETE',
      '/snapshots/schedules/c1/jobs/j1/retry',
    );
    assertOk(cancelled);
    assert.equal(resultsOf(cancelled)['scheduleId'], 'c1');
    const cancelledJob = asRecord(resultsOf(cancelled)['job']);
    assert.equal(cancelledJob['jobId'], 'j1');
    assert.equal(cancelledJob['nextRetryAt'], null);
    assert.equal(cancelledJob['retryCancelledAt'], new Date(BASE_MS + 65_000).toISOString());
    assertProblem(
      await call(started.base, 'DELETE', '/snapshots/schedules/c1/jobs/j1/retry'),
      409,
      'E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING',
    );
    const cancelHistory = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.retry_cancelled&limit=5',
    );
    assertOk(cancelHistory);
    const cancelEvents = resultsOf(cancelHistory)['events'] as Record<string, unknown>[];
    assert.equal(cancelEvents.length, 1);
    assert.match(String(cancelEvents[0]!['summary']), /c1 job j1 cancelled its pending retry/);
    assert.equal(cancelEvents[0]!['subjectId'], 'c1');

    clockMs = BASE_MS + 85_000;
    const cancelledTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(cancelledTick);
    assert.deepEqual(resultsOf(cancelledTick)['runs'], []);

    clockMs = BASE_MS + 120_000;
    const scheduledTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(scheduledTick);
    const secondRuns = resultsOf(scheduledTick)['runs'] as Record<string, unknown>[];
    assert.equal(secondRuns.length, 1);
    assert.equal(secondRuns[0]!['jobId'], 'j2');
    assert.equal(secondRuns[0]!['nextRetryAt'], new Date(BASE_MS + 130_000).toISOString());

    const page1 = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=1');
    assertOk(page1);
    assert.deepEqual(
      (resultsOf(page1)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j2'],
    );
    assert.equal(resultsOf(page1)['nextBefore'], 'j2');
    const page2 = await call(
      started.base,
      'GET',
      '/snapshots/schedules/c1/jobs?limit=1&before=j2',
    );
    assertOk(page2);
    const page2Jobs = resultsOf(page2)['jobs'] as Record<string, unknown>[];
    assert.deepEqual(page2Jobs.map((job) => job['jobId']), ['j1']);
    assert.equal(page2Jobs[0]!['retryCancelledAt'], new Date(BASE_MS + 65_000).toISOString());
    assert.equal(resultsOf(page2)['nextBefore'], null);

    clockMs = BASE_MS + 125_000;
    const earlyTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(earlyTick);
    assert.deepEqual(resultsOf(earlyTick)['runs'], []);

    backend.failUpload = false;
    const manualRetry = await call(
      started.base,
      'POST',
      '/snapshots/schedules/c1/jobs/j2/retry',
      {},
    );
    assertOk(manualRetry);
    assert.equal(resultsOf(manualRetry)['jobId'], 'j3');
    assert.equal(resultsOf(manualRetry)['attempt'], 2);
    assert.equal(resultsOf(manualRetry)['status'], 'captured');

    clockMs = BASE_MS + 130_000;
    const afterRetryTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(afterRetryTick);
    assert.deepEqual(resultsOf(afterRetryTick)['runs'], []);

    const pageA = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=2');
    assertOk(pageA);
    assert.deepEqual(
      (resultsOf(pageA)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j3', 'j2'],
    );
    assert.equal(resultsOf(pageA)['nextBefore'], 'j2');
    const pageB = await call(
      started.base,
      'GET',
      '/snapshots/schedules/c1/jobs?limit=2&before=j2',
    );
    assertOk(pageB);
    assert.deepEqual(
      (resultsOf(pageB)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j1'],
    );
    assert.equal(resultsOf(pageB)['nextBefore'], null);
    assertProblem(
      await call(started.base, 'DELETE', '/snapshots/schedules/c1/jobs/j2/retry'),
      409,
      'E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING',
    );

    await started.closeKeep();
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const reloaded = await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs');
      assertOk(reloaded);
      const reloadedJobs = resultsOf(reloaded)['jobs'] as Record<string, unknown>[];
      assert.deepEqual(reloadedJobs.map((job) => job['jobId']), ['j3', 'j2', 'j1']);
      assert.equal(reloadedJobs[2]!['retryCancelledAt'], new Date(BASE_MS + 65_000).toISOString());
      assertProblem(
        await call(restarted.base, 'DELETE', '/snapshots/schedules/c1/jobs/j1/retry'),
        409,
        'E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING',
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('snapshot schedules can be paused and resumed without catch-up', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      paused: true,
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');
    assert.equal(resultsOf(created)['paused'], true);
    assert.equal(resultsOf(created)['nextRunAt'], new Date(BASE_MS + 60_000).toISOString());

    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/pause?x=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c99/pause'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c99/resume'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/pause', undefined, {
        'x-nova-tenant': 'beta',
      }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/resume', undefined, {
        'x-nova-tenant': 'beta',
      }),
      404,
      'E_NOT_FOUND',
    );

    clockMs = BASE_MS + 120_000;
    const pausedTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(pausedTick);
    assert.deepEqual(resultsOf(pausedTick)['runs'], []);
    const manual = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(manual);
    assert.equal(resultsOf(manual)['jobId'], 'j1');
    assert.equal(resultsOf(manual)['status'], 'captured');
    const afterManual = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(afterManual);
    assert.equal(resultsOf(afterManual)['paused'], true);
    assert.equal(
      resultsOf(afterManual)['nextRunAt'],
      new Date(BASE_MS + 180_000).toISOString(),
    );
    const repeatPause = await call(started.base, 'POST', '/snapshots/schedules/c1/pause');
    assertOk(repeatPause);
    assert.equal(resultsOf(repeatPause)['paused'], true);
    const pauseHistoryEmpty = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.paused&limit=5',
    );
    assertOk(pauseHistoryEmpty);
    assert.deepEqual(resultsOf(pauseHistoryEmpty)['events'], []);

    clockMs = BASE_MS + 150_000;
    const resumedBeforeDue = await call(started.base, 'POST', '/snapshots/schedules/c1/resume');
    assertOk(resumedBeforeDue);
    assert.equal(resultsOf(resumedBeforeDue)['paused'], false);
    assert.equal(
      resultsOf(resumedBeforeDue)['nextRunAt'],
      new Date(BASE_MS + 180_000).toISOString(),
    );
    const repeatResume = await call(started.base, 'POST', '/snapshots/schedules/c1/resume');
    assertOk(repeatResume);
    const resumeHistory = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.resumed&limit=5',
    );
    assertOk(resumeHistory);
    assert.equal((resultsOf(resumeHistory)['events'] as unknown[]).length, 1);
    assert.match(
      String((resultsOf(resumeHistory)['events'] as Record<string, unknown>[])[0]!['summary']),
      /c1 resumed; next run at /,
    );

    clockMs = BASE_MS + 160_000;
    const earlyTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(earlyTick);
    assert.deepEqual(resultsOf(earlyTick)['runs'], []);

    clockMs = BASE_MS + 180_000;
    const resumeTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(resumeTick);
    const resumeRuns = resultsOf(resumeTick)['runs'] as Record<string, unknown>[];
    assert.equal(resumeRuns.length, 1);
    assert.equal(resumeRuns[0]!['jobId'], 'j2');
    assert.equal(resumeRuns[0]!['status'], 'captured');

    const pausedAgain = await call(started.base, 'POST', '/snapshots/schedules/c1/pause');
    assertOk(pausedAgain);
    assert.equal(resultsOf(pausedAgain)['paused'], true);
    await call(started.base, 'POST', '/snapshots/schedules/c1/pause');
    const pauseHistory = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.paused&limit=5',
    );
    assertOk(pauseHistory);
    assert.equal((resultsOf(pauseHistory)['events'] as unknown[]).length, 1);

    const retrying = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 10 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    });
    assertOk(retrying);
    assert.equal(resultsOf(retrying)['scheduleId'], 'c2');
    assert.equal(resultsOf(retrying)['paused'], false);
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 2 } }]);
    backend.failUpload = true;
    clockMs = BASE_MS + 240_000;
    const failedTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(failedTick);
    const failedRuns = resultsOf(failedTick)['runs'] as Record<string, unknown>[];
    assert.equal(failedRuns.length, 1);
    assert.equal(failedRuns[0]!['jobId'], 'j3');
    assert.equal(failedRuns[0]!['status'], 'failed');
    assert.equal(
      failedRuns[0]!['nextRetryAt'],
      new Date(BASE_MS + 250_000).toISOString(),
    );
    const pausedRetry = await call(started.base, 'POST', '/snapshots/schedules/c2/pause');
    assertOk(pausedRetry);
    assert.equal(resultsOf(pausedRetry)['paused'], true);

    clockMs = BASE_MS + 300_000;
    const suppressedRetryTick = await call(
      started.base,
      'POST',
      '/snapshots/schedules/tick',
      {},
    );
    assertOk(suppressedRetryTick);
    assert.deepEqual(resultsOf(suppressedRetryTick)['runs'], []);
    const stillPending = await call(started.base, 'GET', '/snapshots/schedules/c2/jobs?limit=5');
    assertOk(stillPending);
    const pendingJobs = resultsOf(stillPending)['jobs'] as Record<string, unknown>[];
    assert.equal(pendingJobs.length, 1);
    assert.equal(
      pendingJobs[0]!['nextRetryAt'],
      new Date(BASE_MS + 250_000).toISOString(),
    );

    backend.failUpload = false;
    const resumedRetry = await call(started.base, 'POST', '/snapshots/schedules/c2/resume');
    assertOk(resumedRetry);
    assert.equal(resultsOf(resumedRetry)['paused'], false);
    assert.equal(
      resultsOf(resumedRetry)['nextRunAt'],
      new Date(BASE_MS + 360_000).toISOString(),
    );
    const retryTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(retryTick);
    const retryRuns = resultsOf(retryTick)['runs'] as Record<string, unknown>[];
    assert.equal(retryRuns.length, 1);
    assert.equal(retryRuns[0]!['jobId'], 'j4');
    assert.equal(retryRuns[0]!['attempt'], 2);
    assert.equal(retryRuns[0]!['trigger'], 'auto');
    assert.equal(retryRuns[0]!['retryOf'], 'j3');
    assert.equal(retryRuns[0]!['status'], 'captured');

    await started.closeKeep();
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const c1 = await call(restarted.base, 'GET', '/snapshots/schedules/c1');
      assertOk(c1);
      assert.equal(resultsOf(c1)['paused'], true);
      const c2 = await call(restarted.base, 'GET', '/snapshots/schedules/c2');
      assertOk(c2);
      assert.equal(resultsOf(c2)['paused'], false);
      assert.equal(
        resultsOf(c2)['nextRunAt'],
        new Date(BASE_MS + 360_000).toISOString(),
      );
      const jobs = await call(restarted.base, 'GET', '/snapshots/schedules/c2/jobs?limit=5');
      assertOk(jobs);
      assert.deepEqual(
        (resultsOf(jobs)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
        ['j4', 'j3'],
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('snapshot schedule job history quotas trim successes and failures separately', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    for (const bad of [-1, 21, '2', 1.5, true]) {
      assertProblem(
        await call(started.base, 'POST', '/snapshots/schedules', {
          table: 'orders',
          intervalSeconds: 60,
          retention: { keepLast: 1 },
          successfulJobsHistoryLimit: bad,
        }),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await call(started.base, 'POST', '/snapshots/schedules', {
          table: 'orders',
          intervalSeconds: 60,
          retention: { keepLast: 1 },
          failedJobsHistoryLimit: bad,
        }),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      successfulJobsHistoryLimit: 2,
      failedJobsHistoryLimit: 1,
    });
    assertOk(created);
    assert.equal(resultsOf(created)['successfulJobsHistoryLimit'], 2);
    assert.equal(resultsOf(created)['failedJobsHistoryLimit'], 1);
    const read = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(read);
    assert.equal(resultsOf(read)['successfulJobsHistoryLimit'], 2);
    assert.equal(resultsOf(read)['failedJobsHistoryLimit'], 1);

    const manualRun = async (expectedJobId: string, expectedStatus: string): Promise<void> => {
      clockMs += 1_000;
      const run = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
      assertOk(run);
      assert.equal(resultsOf(run)['jobId'], expectedJobId);
      assert.equal(resultsOf(run)['status'], expectedStatus);
    };
    backend.failUpload = false;
    await manualRun('j1', 'captured');
    backend.failUpload = true;
    await seedRows(started.base, 'orders', [{ pk: 'b', value: { n: 2 } }]);
    await manualRun('j2', 'failed');
    backend.failUpload = false;
    await manualRun('j3', 'captured');
    await manualRun('j4', 'captured');
    backend.failUpload = true;
    await seedRows(started.base, 'orders', [{ pk: 'c', value: { n: 3 } }]);
    await manualRun('j5', 'failed');
    backend.failUpload = false;
    await manualRun('j6', 'captured');
    await manualRun('j7', 'captured');

    const pageOne = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=2');
    assertOk(pageOne);
    assert.deepEqual(
      (resultsOf(pageOne)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j7', 'j6'],
    );
    assert.equal(resultsOf(pageOne)['nextBefore'], 'j6');
    const pageTwo = await call(
      started.base,
      'GET',
      '/snapshots/schedules/c1/jobs?limit=2&before=j6',
    );
    assertOk(pageTwo);
    assert.deepEqual(
      (resultsOf(pageTwo)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j5'],
    );
    assert.equal(resultsOf(pageTwo)['nextBefore'], null);
    const all = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(all);
    assert.deepEqual(
      (resultsOf(all)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j7', 'j6', 'j5'],
    );

    await started.closeKeep();
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const reloaded = await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
      assertOk(reloaded);
      assert.deepEqual(
        (resultsOf(reloaded)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
        ['j7', 'j6', 'j5'],
      );
      const reloadedSchedule = await call(restarted.base, 'GET', '/snapshots/schedules/c1');
      assertOk(reloadedSchedule);
      assert.equal(resultsOf(reloadedSchedule)['successfulJobsHistoryLimit'], 2);
      assert.equal(resultsOf(reloadedSchedule)['failedJobsHistoryLimit'], 1);
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('forbid concurrency policy rejects overlapping runs and skips due schedules and retries', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      concurrencyPolicy: 'forbid',
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['concurrencyPolicy'], 'forbid');

    backend.failUpload = true;
    await seedRows(started.base, 'orders', [{ pk: 'b', value: { n: 2 } }]);
    const first = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(first);
    assert.equal(resultsOf(first)['status'], 'failed');
    assert.equal(resultsOf(first)['jobId'], 'j1');
    assert.equal(
      resultsOf(first)['nextRetryAt'],
      new Date(BASE_MS + 10_000).toISOString(),
    );
    backend.failUpload = false;

    let hold = true;
    let entered = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend.onUpload = async () => {
      if (!hold) return;
      entered = true;
      await gate;
    };
    const active = call(started.base, 'POST', '/snapshots/schedules/c1/run');
    await waitFor(async () => entered);

    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/run'),
      409,
      'E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/jobs/j1/retry'),
      409,
      'E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS',
    );

    clockMs = BASE_MS + 120_000;
    const skippedTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(skippedTick);
    assert.deepEqual(resultsOf(skippedTick)['runs'], []);
    const afterSkip = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(afterSkip);
    assert.equal(
      resultsOf(afterSkip)['nextRunAt'],
      new Date(BASE_MS + 180_000).toISOString(),
    );
    assert.equal(resultsOf(afterSkip)['lastRunAt'], new Date(BASE_MS).toISOString());

    hold = false;
    release();
    const second = await active;
    assertOk(second);
    assert.equal(resultsOf(second)['jobId'], 'j2');
    assert.equal(resultsOf(second)['status'], 'captured');

    const skipHistory = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_skipped&limit=10',
    );
    assertOk(skipHistory);
    const skippedEvents = resultsOf(skipHistory)['events'] as Record<string, unknown>[];
    assert.equal(skippedEvents.length, 2);
    assert.match(
      String(skippedEvents[0]!['summary']),
      /c1 run skipped under concurrency policy forbid; next run at /,
    );
    assert.match(
      String(skippedEvents[1]!['summary']),
      /c1 automatic retry skipped under concurrency policy forbid/,
    );

    await seedRows(started.base, 'orders', [{ pk: 'c', value: { n: 3 } }]);
    clockMs = BASE_MS + 180_000;
    const resumedTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(resumedTick);
    const runs = resultsOf(resumedTick)['runs'] as Record<string, unknown>[];
    assert.equal(runs.length, 2);
    assert.equal(runs[0]!['jobId'], 'j3');
    assert.equal(runs[0]!['status'], 'captured');
    assert.equal(runs[0]!['trigger'], 'schedule');
    assert.equal(runs[1]!['jobId'], 'j4');
    assert.equal(runs[1]!['status'], 'captured');
    assert.equal(runs[1]!['trigger'], 'auto');
    assert.equal(runs[1]!['retryOf'], 'j1');
  } finally {
    await started.close();
  }
});

test('replace concurrency policy terminates active runs while allow runs them concurrently', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const replacing = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      concurrencyPolicy: 'replace',
    });
    assertOk(replacing);
    assert.equal(resultsOf(replacing)['concurrencyPolicy'], 'replace');

    let hold = true;
    let entered = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend.onUpload = async () => {
      if (!hold) return;
      entered = true;
      await gate;
    };
    const first = call(started.base, 'POST', '/snapshots/schedules/c1/run');
    await waitFor(async () => entered);
    hold = false;
    const second = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(second);
    assert.equal(resultsOf(second)['jobId'], 'j1');
    assert.equal(resultsOf(second)['status'], 'captured');
    release();
    assertProblem(
      await first,
      409,
      'E_SNAPSHOT_SCHEDULE_RUN_REPLACED',
    );

    let jobs = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(jobs);
    assert.deepEqual(
      (resultsOf(jobs)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j1'],
    );

    // A scheduled tick run that is replaced afterwards finishes silently.
    clockMs = BASE_MS + 60_000;
    await seedRows(started.base, 'orders', [{ pk: 'b', value: { n: 2 } }]);
    let tickHold = true;
    let tickEntered = false;
    let releaseTick: () => void = () => {};
    const tickGate = new Promise<void>((resolve) => {
      releaseTick = resolve;
    });
    backend.onUpload = async () => {
      if (!tickHold) return;
      tickEntered = true;
      await tickGate;
    };
    const ticking = call(started.base, 'POST', '/snapshots/schedules/tick', {});
    await waitFor(async () => tickEntered);
    tickHold = false;
    const manual = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(manual);
    assert.equal(resultsOf(manual)['jobId'], 'j2');
    assert.equal(resultsOf(manual)['status'], 'captured');
    releaseTick();
    const ticked = await ticking;
    assertOk(ticked);
    assert.deepEqual(resultsOf(ticked)['runs'], []);

    jobs = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(jobs);
    assert.deepEqual(
      (resultsOf(jobs)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j2', 'j1'],
    );
    const replacedHistory = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_replaced&limit=10',
    );
    assertOk(replacedHistory);
    const replacedEvents = resultsOf(replacedHistory)['events'] as Record<string, unknown>[];
    assert.equal(replacedEvents.length, 2);
    assert.match(
      String(replacedEvents[0]!['summary']),
      /c1 run r1 was replaced by a newer manual trigger/,
    );
    assert.match(
      String(replacedEvents[1]!['summary']),
      /c1 run r3 was replaced by a newer manual trigger/,
    );

    const allowing = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
    });
    assertOk(allowing);
    assert.equal(resultsOf(allowing)['scheduleId'], 'c2');
    assert.equal(resultsOf(allowing)['concurrencyPolicy'], 'allow');

    await seedRows(started.base, 'orders', [{ pk: 'd', value: { n: 4 } }]);
    let allowHold = true;
    let allowEntered = false;
    let releaseAllow: () => void = () => {};
    const allowGate = new Promise<void>((resolve) => {
      releaseAllow = resolve;
    });
    backend.onUpload = async () => {
      if (!allowHold) return;
      allowEntered = true;
      await allowGate;
    };
    const allowFirst = call(started.base, 'POST', '/snapshots/schedules/c2/run');
    await waitFor(async () => allowEntered);
    allowHold = false;
    const allowSecond = await call(started.base, 'POST', '/snapshots/schedules/c2/run');
    assertOk(allowSecond);
    assert.equal(resultsOf(allowSecond)['jobId'], 'j3');
    assert.equal(resultsOf(allowSecond)['status'], 'captured');
    releaseAllow();
    const allowFirstResult = await allowFirst;
    assertOk(allowFirstResult);
    assert.equal(resultsOf(allowFirstResult)['jobId'], 'j4');
    assert.equal(resultsOf(allowFirstResult)['status'], 'captured');

    const allowedJobs = await call(started.base, 'GET', '/snapshots/schedules/c2/jobs?limit=10');
    assertOk(allowedJobs);
    assert.deepEqual(
      (resultsOf(allowedJobs)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j4', 'j3'],
    );
  } finally {
    await started.close();
  }
});

test('starting deadlines miss late ticks while timely, manual and automatic retry runs execute', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
        startingDeadlineSeconds: 0,
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      startingDeadlineSeconds: 30,
    });
    assertOk(created);
    assert.equal(resultsOf(created)['startingDeadlineSeconds'], 30);
    assert.equal(
      resultsOf(created)['nextRunAt'],
      new Date(BASE_MS + 60_000).toISOString(),
    );

    clockMs = BASE_MS + 90_001;
    const missed = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(missed);
    assert.deepEqual(resultsOf(missed)['runs'], []);
    const afterMiss = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(afterMiss);
    assert.equal(
      resultsOf(afterMiss)['nextRunAt'],
      new Date(clockMs + 60_000).toISOString(),
    );
    assert.equal(resultsOf(afterMiss)['lastStatus'], 'pending');
    assert.equal(resultsOf(afterMiss)['lastRunAt'], null);
    const jobsAfterMiss = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(jobsAfterMiss);
    assert.deepEqual(resultsOf(jobsAfterMiss)['jobs'], []);
    const missedHistory = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_missed&limit=10',
    );
    assertOk(missedHistory);
    const missedEvents = resultsOf(missedHistory)['events'] as Record<string, unknown>[];
    assert.equal(missedEvents.length, 1);
    assert.match(
      String(missedEvents[0]!['summary']),
      /c1 missed its starting deadline of 30 s; next run at /,
    );

    clockMs = BASE_MS + 150_001 + 30_000;
    await seedRows(started.base, 'orders', [{ pk: 'b', value: { n: 2 } }]);
    const timely = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(timely);
    const timelyRuns = resultsOf(timely)['runs'] as Record<string, unknown>[];
    assert.equal(timelyRuns.length, 1);
    assert.equal(timelyRuns[0]!['jobId'], 'j1');
    assert.equal(timelyRuns[0]!['trigger'], 'schedule');
    assert.equal(timelyRuns[0]!['status'], 'captured');
    assert.equal(
      timelyRuns[0]!['nextRunAt'],
      new Date(clockMs + 60_000).toISOString(),
    );

    const retrying = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 3600,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      startingDeadlineSeconds: 5,
    });
    assertOk(retrying);
    assert.equal(resultsOf(retrying)['scheduleId'], 'c2');
    assert.equal(resultsOf(retrying)['startingDeadlineSeconds'], 5);
    await seedRows(started.base, 'orders', [{ pk: 'b2', value: { n: 5 } }]);
    backend.failUpload = true;
    const failed = await call(started.base, 'POST', '/snapshots/schedules/c2/run');
    assertOk(failed);
    assert.equal(resultsOf(failed)['jobId'], 'j2');
    assert.equal(resultsOf(failed)['status'], 'failed');
    assert.equal(
      resultsOf(failed)['nextRetryAt'],
      new Date(clockMs + 10_000).toISOString(),
    );
    backend.failUpload = false;
    await seedRows(started.base, 'orders', [{ pk: 'c', value: { n: 3 } }]);
    clockMs += 30_000;
    const retried = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(retried);
    const retriedRuns = resultsOf(retried)['runs'] as Record<string, unknown>[];
    assert.equal(retriedRuns.length, 1);
    assert.equal(retriedRuns[0]!['jobId'], 'j3');
    assert.equal(retriedRuns[0]!['trigger'], 'auto');
    assert.equal(retriedRuns[0]!['retryOf'], 'j2');
    assert.equal(retriedRuns[0]!['status'], 'captured');

    clockMs = BASE_MS + 400_000;
    await seedRows(started.base, 'orders', [{ pk: 'd', value: { n: 4 } }]);
    const manual = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(manual);
    assert.equal(resultsOf(manual)['jobId'], 'j4');
    assert.equal(resultsOf(manual)['trigger'], 'manual');
    assert.equal(resultsOf(manual)['status'], 'captured');
    assert.equal(
      resultsOf(manual)['nextRunAt'],
      new Date(clockMs + 60_000).toISOString(),
    );

    await started.closeKeep();
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const reloadedC1 = await call(restarted.base, 'GET', '/snapshots/schedules/c1');
      assertOk(reloadedC1);
      assert.equal(resultsOf(reloadedC1)['startingDeadlineSeconds'], 30);
      assert.equal(
        resultsOf(reloadedC1)['nextRunAt'],
        new Date(clockMs + 60_000).toISOString(),
      );
      const reloadedC2 = await call(restarted.base, 'GET', '/snapshots/schedules/c2');
      assertOk(reloadedC2);
      assert.equal(resultsOf(reloadedC2)['startingDeadlineSeconds'], 5);
      const jobs = await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
      assertOk(jobs);
      assert.deepEqual(
        (resultsOf(jobs)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
        ['j4', 'j1'],
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('active deadlines abort slow captures, roll back chunks and record timed-out jobs', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
        activeDeadlineSeconds: 0,
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      activeDeadlineSeconds: 2,
    });
    assertOk(created);
    assert.equal(resultsOf(created)['activeDeadlineSeconds'], 2);
    assert.equal(resultsOf(created)['nextRunAt'], new Date(BASE_MS + 60_000).toISOString());

    // A capture that finishes after the deadline expires is discarded and rolled back.
    backend.onUpload = () => {
      clockMs = Date.parse(new Date(clockMs).toISOString()) + 5_000;
    };
    const late = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(late);
    assert.equal(resultsOf(late)['status'], 'failed');
    assert.equal(resultsOf(late)['snapshotId'], null);
    const lateError = asRecord(resultsOf(late)['error']);
    assert.equal(lateError['code'], 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT');
    assert.match(String(lateError['message']), /active deadline of 2 s/);
    assert.equal(resultsOf(late)['nextRunAt'], new Date(BASE_MS + 60_000).toISOString());
    assert.equal(
      resultsOf(late)['nextRetryAt'],
      new Date(BASE_MS + 5_000 + 10_000).toISOString(),
    );
    const afterLate = await call(started.base, 'GET', '/snapshots');
    assertOk(afterLate);
    assert.deepEqual(resultsOf(afterLate)['snapshots'], []);
    const lateJobs = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(lateJobs);
    const lateJobList = resultsOf(lateJobs)['jobs'] as Record<string, unknown>[];
    assert.equal(lateJobList.length, 1);
    assert.equal(lateJobList[0]!['status'], 'failed');
    assert.equal(lateJobList[0]!['snapshotId'], null);
    assert.match(String(lateJobList[0]!['error']), /E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT/);
    const lateHistory = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_timed_out&limit=10',
    );
    assertOk(lateHistory);
    const lateEvents = resultsOf(lateHistory)['events'] as Record<string, unknown>[];
    assert.equal(lateEvents.length, 1);
    assert.match(String(lateEvents[0]!['summary']), /active deadline of 2 s/);

    // A chunk upload that never resolves is cut off once the deadline elapses.
    clockMs = BASE_MS + 5_000;
    const slow = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      activeDeadlineSeconds: 1,
    });
    assertOk(slow);
    assert.equal(resultsOf(slow)['scheduleId'], 'c2');
    backend.onUpload = () => new Promise<void>(() => {});
    const waitStartedAt = Date.now();
    const stalled = await call(started.base, 'POST', '/snapshots/schedules/c2/run');
    const elapsedMs = Date.now() - waitStartedAt;
    assertOk(stalled);
    assert.equal(resultsOf(stalled)['status'], 'failed');
    assert.equal(asRecord(resultsOf(stalled)['error'])['code'], 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT');
    assert.ok(elapsedMs >= 900, `stalled capture returned after ${elapsedMs} ms`);
    backend.onUpload = null;

    // With multiple chunks, a clock jump past the deadline stops the next chunk upload.
    await seedRows(
      started.base,
      'orders',
      Array.from({ length: 120 }, (_, index) => ({
        pk: `k${String(index).padStart(3, '0')}`,
        value: { blob: 'x'.repeat(900) },
      })),
    );
    let advanced = false;
    backend.onUpload = () => {
      if (advanced) return;
      advanced = true;
      clockMs += 5_000;
    };
    const chunked = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(chunked);
    assert.equal(resultsOf(chunked)['status'], 'failed');
    assert.equal(asRecord(resultsOf(chunked)['error'])['code'], 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT');
    assert.ok(advanced, 'at least one chunk upload ran before the deadline stopped the capture');
    const afterChunked = await call(started.base, 'GET', '/snapshots');
    assertOk(afterChunked);
    assert.deepEqual(resultsOf(afterChunked)['snapshots'], []);
    backend.onUpload = null;

    // Without an expired deadline the same schedule captures normally again.
    const captured = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(captured);
    assert.equal(resultsOf(captured)['status'], 'captured');
    assert.notEqual(resultsOf(captured)['snapshotId'], null);
    assert.equal(resultsOf(captured)['nextRetryAt'], null);
    const snapshots = await call(started.base, 'GET', '/snapshots');
    assertOk(snapshots);
    assert.equal((resultsOf(snapshots)['snapshots'] as unknown[]).length, 1);

    await started.closeKeep();
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const reloadedC1 = await call(restarted.base, 'GET', '/snapshots/schedules/c1');
      assertOk(reloadedC1);
      assert.equal(resultsOf(reloadedC1)['activeDeadlineSeconds'], 2);
      const reloadedC2 = await call(restarted.base, 'GET', '/snapshots/schedules/c2');
      assertOk(reloadedC2);
      assert.equal(resultsOf(reloadedC2)['activeDeadlineSeconds'], 1);
      const jobs = await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
      assertOk(jobs);
      const jobList = resultsOf(jobs)['jobs'] as Record<string, unknown>[];
      assert.deepEqual(
        jobList.map((job) => job['jobId']),
        ['j4', 'j3', 'j1'],
      );
      assert.equal(jobList[0]!['status'], 'captured');
      assert.equal(jobList[1]!['status'], 'failed');
      assert.equal(jobList[2]!['status'], 'failed');
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('schedule edits patch fields in place, trim history and record update events', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 1, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');

    for (let index = 0; index < 3; index += 1) {
      clockMs = BASE_MS + index * 1_000;
      const run = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
      assertOk(run);
      assert.equal(resultsOf(run)['status'], 'captured');
    }
    const beforeJobs = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(beforeJobs);
    assert.equal((resultsOf(beforeJobs)['jobs'] as unknown[]).length, 3);

    // Shrinking a history quota trims existing jobs immediately.
    const trimmed = await call(started.base, 'PATCH', '/snapshots/schedules/c1', {
      successfulJobsHistoryLimit: 2,
    });
    assertOk(trimmed);
    assert.equal(resultsOf(trimmed)['successfulJobsHistoryLimit'], 2);
    assert.equal(resultsOf(trimmed)['failedJobsHistoryLimit'], 20);
    const afterTrim = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(afterTrim);
    assert.deepEqual(
      (resultsOf(afterTrim)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j3', 'j2'],
    );

    // Invalid patches are rejected without touching the schedule or the journal.
    assertProblem(
      await call(started.base, 'PATCH', '/snapshots/schedules/c1', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'PATCH', '/snapshots/schedules/c1', { table: 'orders' }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'PATCH', '/snapshots/schedules/c1', { paused: true }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'PATCH', '/snapshots/schedules/c1', { activeDeadlineSeconds: 0 }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'PATCH', '/snapshots/schedules/c1?x=1', { intervalSeconds: 90 }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'PATCH', '/snapshots/schedules/c99', { intervalSeconds: 90 }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'PATCH', '/snapshots/schedules/c1', { intervalSeconds: 90 }, {
        'x-nova-tenant': 'beta',
      }),
      404,
      'E_NOT_FOUND',
    );
    const unchanged = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(unchanged);
    assert.equal(resultsOf(unchanged)['intervalSeconds'], 60);
    assert.deepEqual(resultsOf(unchanged)['retryPolicy'], {
      maxRetries: 1,
      baseDelaySeconds: 10,
      maxDelaySeconds: 60,
      jitterPercent: 0,
      nonRetryableErrorCodes: [],
    });
    const oneUpdate = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.updated&limit=10',
    );
    assertOk(oneUpdate);
    assert.equal((resultsOf(oneUpdate)['events'] as unknown[]).length, 1);

    // A full edit replaces policy fields, clears the retry policy and restarts the interval.
    clockMs = BASE_MS + 30_000;
    const edited = await call(started.base, 'PATCH', '/snapshots/schedules/c1', {
      intervalSeconds: 120,
      retention: { keepLast: 3, maxAgeSeconds: 600 },
      retryPolicy: null,
      concurrencyPolicy: 'forbid',
      startingDeadlineSeconds: 20,
      activeDeadlineSeconds: 15,
      failedJobsHistoryLimit: 1,
    });
    assertOk(edited);
    assert.equal(resultsOf(edited)['intervalSeconds'], 120);
    assert.deepEqual(resultsOf(edited)['retention'], { keepLast: 3, maxAgeSeconds: 600 });
    assert.equal(resultsOf(edited)['retryPolicy'], null);
    assert.equal(resultsOf(edited)['concurrencyPolicy'], 'forbid');
    assert.equal(resultsOf(edited)['startingDeadlineSeconds'], 20);
    assert.equal(resultsOf(edited)['activeDeadlineSeconds'], 15);
    assert.equal(resultsOf(edited)['failedJobsHistoryLimit'], 1);
    assert.equal(resultsOf(edited)['paused'], false);
    assert.equal(resultsOf(edited)['nextRunAt'], new Date(BASE_MS + 150_000).toISOString());

    // Re-applying the same interval keeps the pending next run.
    clockMs = BASE_MS + 40_000;
    const sameInterval = await call(started.base, 'PATCH', '/snapshots/schedules/c1', {
      intervalSeconds: 120,
    });
    assertOk(sameInterval);
    assert.equal(resultsOf(sameInterval)['nextRunAt'], new Date(BASE_MS + 150_000).toISOString());

    // The edited interval governs the next tick and the schedule keeps its new policies.
    clockMs = BASE_MS + 150_000;
    const tick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(tick);
    const runs = resultsOf(tick)['runs'] as Record<string, unknown>[];
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!['status'], 'captured');
    const afterTick = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(afterTick);
    assert.equal(resultsOf(afterTick)['nextRunAt'], new Date(BASE_MS + 270_000).toISOString());
    assert.equal(resultsOf(afterTick)['concurrencyPolicy'], 'forbid');
    assert.equal(resultsOf(afterTick)['activeDeadlineSeconds'], 15);
    const updateHistory = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.updated&limit=10',
    );
    assertOk(updateHistory);
    const updateEvents = resultsOf(updateHistory)['events'] as Record<string, unknown>[];
    assert.equal(updateEvents.length, 3);
    const summaries = updateEvents.map((event) => String(event['summary']));
    assert.ok(summaries.includes('Schedule c1 updated: successfulJobsHistoryLimit'));
    assert.ok(
      summaries.some(
        (summary) => summary.includes('intervalSeconds') && summary.includes('activeDeadlineSeconds'),
      ),
    );
    assert.equal(updateEvents[0]!['subjectId'], 'c1');

    await started.closeKeep();
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const reloaded = await call(restarted.base, 'GET', '/snapshots/schedules/c1');
      assertOk(reloaded);
      assert.equal(resultsOf(reloaded)['intervalSeconds'], 120);
      assert.deepEqual(resultsOf(reloaded)['retention'], { keepLast: 3, maxAgeSeconds: 600 });
      assert.equal(resultsOf(reloaded)['retryPolicy'], null);
      assert.equal(resultsOf(reloaded)['concurrencyPolicy'], 'forbid');
      assert.equal(resultsOf(reloaded)['startingDeadlineSeconds'], 20);
      assert.equal(resultsOf(reloaded)['activeDeadlineSeconds'], 15);
      assert.equal(resultsOf(reloaded)['successfulJobsHistoryLimit'], 2);
      assert.equal(resultsOf(reloaded)['failedJobsHistoryLimit'], 1);
      const reloadedUpdates = await call(
        restarted.base,
        'GET',
        '/snapshots/events/history?type=schedule.updated&limit=10',
      );
      assertOk(reloadedUpdates);
      assert.equal((resultsOf(reloadedUpdates)['events'] as unknown[]).length, 3);
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('misfire policies count missed runs and fire once late across restarts', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
        misfirePolicy: 'catch-up',
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 1 },
        misfirePolicy: null,
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      startingDeadlineSeconds: 30,
      misfirePolicy: 'fire-once',
    });
    assertOk(created);
    assert.equal(resultsOf(created)['misfirePolicy'], 'fire-once');
    assert.equal(resultsOf(created)['missedRunCount'], 0);
    assert.equal(resultsOf(created)['lastMissedAt'], null);

    clockMs = BASE_MS + 90_001;
    const late = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(late);
    const lateRuns = resultsOf(late)['runs'] as Record<string, unknown>[];
    assert.equal(lateRuns.length, 1);
    assert.equal(lateRuns[0]!['jobId'], 'j1');
    assert.equal(lateRuns[0]!['trigger'], 'schedule');
    assert.equal(lateRuns[0]!['status'], 'captured');
    assert.equal(lateRuns[0]!['nextRunAt'], new Date(clockMs + 60_000).toISOString());
    const afterLate = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(afterLate);
    assert.equal(resultsOf(afterLate)['misfirePolicy'], 'fire-once');
    assert.equal(resultsOf(afterLate)['missedRunCount'], 1);
    assert.equal(resultsOf(afterLate)['lastMissedAt'], new Date(clockMs).toISOString());
    assert.equal(resultsOf(afterLate)['lastStatus'], 'captured');
    const lateMissedEvents = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_missed&limit=10',
    );
    assertOk(lateMissedEvents);
    const lateMissed = resultsOf(lateMissedEvents)['events'] as Record<string, unknown>[];
    assert.equal(lateMissed.length, 1);
    assert.match(
      String(lateMissed[0]!['summary']),
      /c1 missed its starting deadline of 30 s; misfirePolicy fire-once fires one late run/,
    );

    const firstNextRun = clockMs + 60_000;
    clockMs = firstNextRun + 150_001;
    const lateAgain = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(lateAgain);
    const lateAgainRuns = resultsOf(lateAgain)['runs'] as Record<string, unknown>[];
    assert.equal(lateAgainRuns.length, 1);
    assert.equal(lateAgainRuns[0]!['jobId'], 'j2');
    assert.equal(lateAgainRuns[0]!['status'], 'captured');
    const afterLateAgain = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(afterLateAgain);
    assert.equal(resultsOf(afterLateAgain)['missedRunCount'], 4);
    assert.equal(resultsOf(afterLateAgain)['lastMissedAt'], new Date(clockMs).toISOString());

    assertProblem(
      await call(started.base, 'PATCH', '/snapshots/schedules/c1', { misfirePolicy: 'catch-up' }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'PATCH', '/snapshots/schedules/c1', { misfirePolicy: 1 }),
      400,
      'E_VALIDATION_FAILED',
    );
    const patched = await call(started.base, 'PATCH', '/snapshots/schedules/c1', {
      misfirePolicy: 'skip',
    });
    assertOk(patched);
    assert.equal(resultsOf(patched)['misfirePolicy'], 'skip');
    assert.equal(resultsOf(patched)['missedRunCount'], 4);
    assert.equal(
      resultsOf(patched)['nextRunAt'],
      new Date(clockMs + 60_000).toISOString(),
    );
    const secondNextRun = clockMs + 60_000;

    clockMs = secondNextRun + 60_000 + 20_001;
    const skipped = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(skipped);
    assert.deepEqual(resultsOf(skipped)['runs'], []);
    const afterSkip = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(afterSkip);
    assert.equal(resultsOf(afterSkip)['missedRunCount'], 6);
    assert.equal(resultsOf(afterSkip)['lastMissedAt'], new Date(clockMs).toISOString());
    assert.equal(
      resultsOf(afterSkip)['nextRunAt'],
      new Date(clockMs + 60_000).toISOString(),
    );
    const jobsAfterSkip = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(jobsAfterSkip);
    assert.deepEqual(
      (resultsOf(jobsAfterSkip)['jobs'] as Record<string, unknown>[]).map((job) => job['jobId']),
      ['j2', 'j1'],
    );

    await started.closeKeep();
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const reloaded = await call(restarted.base, 'GET', '/snapshots/schedules/c1');
      assertOk(reloaded);
      assert.equal(resultsOf(reloaded)['misfirePolicy'], 'skip');
      assert.equal(resultsOf(reloaded)['missedRunCount'], 6);
      assert.equal(resultsOf(reloaded)['lastMissedAt'], new Date(clockMs).toISOString());
      assert.equal(
        resultsOf(reloaded)['nextRunAt'],
        new Date(clockMs + 60_000).toISOString(),
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('schedule edits retime pending retries and survive restarts', async () => {
  const inner = new InMemoryStorageBackend();
  let hook = new HookBackend(inner);
  let clockMs = BASE_MS;
  const started = await startServer({
    registry: new ObjectStoreRegistry([registration(hook)]),
    clock: () => clockMs,
    autoTickMs: null,
  });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 600,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');

    hook.failUpload = true;
    clockMs = BASE_MS + 1_000;
    const failed = await call(started.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(failed);
    assert.equal(resultsOf(failed)['jobId'], 'j1');
    assert.equal(resultsOf(failed)['nextRetryAt'], new Date(BASE_MS + 11_000).toISOString());

    // Editing the policy reschedules the pending retry from the job finish instant.
    clockMs = BASE_MS + 5_000;
    const retimed = await call(started.base, 'PATCH', '/snapshots/schedules/c1', {
      retryPolicy: { maxRetries: 2, baseDelaySeconds: 30, maxDelaySeconds: 120 , jitterPercent: 0, nonRetryableErrorCodes: [] },
    });
    assertOk(retimed);
    assert.deepEqual(resultsOf(retimed)['retryPolicy'], {
      maxRetries: 2,
      baseDelaySeconds: 30,
      maxDelaySeconds: 120,
      jitterPercent: 0,
      nonRetryableErrorCodes: [],
    });
    const jobsAfterEdit = resultsOf(
      await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10'),
    )['jobs'] as Record<string, unknown>[];
    assert.equal(jobsAfterEdit[0]!['jobId'], 'j1');
    assert.equal(jobsAfterEdit[0]!['nextRetryAt'], new Date(BASE_MS + 31_000).toISOString());
    const updates = resultsOf(
      await call(started.base, 'GET', '/snapshots/events/history?type=schedule.updated&limit=10'),
    )['events'] as Record<string, unknown>[];
    assert.equal(updates.length, 1);
    assert.match(String(updates[0]!['summary']), /retryPolicy/);

    // The previous due instant no longer retries.
    clockMs = BASE_MS + 11_000;
    const earlyTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(earlyTick);
    assert.deepEqual(resultsOf(earlyTick)['runs'], []);

    await started.closeKeep();
    hook = new HookBackend(inner);
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(hook)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const reloadedJobs = resultsOf(
        await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10'),
      )['jobs'] as Record<string, unknown>[];
      assert.equal(reloadedJobs[0]!['nextRetryAt'], new Date(BASE_MS + 31_000).toISOString());
      hook.failUpload = false;
      clockMs = BASE_MS + 31_000;
      const dueTick = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(dueTick);
      const dueRuns = resultsOf(dueTick)['runs'] as Record<string, unknown>[];
      assert.equal(dueRuns.length, 1);
      assert.equal(dueRuns[0]!['jobId'], 'j2');
      assert.equal(dueRuns[0]!['attempt'], 2);
      assert.equal(dueRuns[0]!['trigger'], 'auto');
      assert.equal(dueRuns[0]!['retryOf'], 'j1');
      assert.equal(dueRuns[0]!['status'], 'captured');
      assert.equal(dueRuns[0]!['nextRetryAt'], null);

      // Clearing the policy cancels a pending retry durably; restoring it never revives.
      await seedRows(restarted.base, 'orders', [{ pk: 'b', value: { n: 2 } }]);
      hook.failUpload = true;
      clockMs = BASE_MS + 40_000;
      const failedAgain = await call(restarted.base, 'POST', '/snapshots/schedules/c1/run', {});
      assertOk(failedAgain);
      assert.equal(resultsOf(failedAgain)['jobId'], 'j3');
      assert.equal(
        resultsOf(failedAgain)['nextRetryAt'],
        new Date(BASE_MS + 70_000).toISOString(),
      );
      clockMs = BASE_MS + 45_000;
      const cleared = await call(restarted.base, 'PATCH', '/snapshots/schedules/c1', {
        retryPolicy: null,
      });
      assertOk(cleared);
      assert.equal(resultsOf(cleared)['retryPolicy'], null);
      const cancelledJobs = resultsOf(
        await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10'),
      )['jobs'] as Record<string, unknown>[];
      assert.equal(cancelledJobs[0]!['jobId'], 'j3');
      assert.equal(cancelledJobs[0]!['nextRetryAt'], null);
      assert.equal(
        cancelledJobs[0]!['retryCancelledAt'],
        new Date(BASE_MS + 45_000).toISOString(),
      );
      clockMs = BASE_MS + 50_000;
      const restoredPolicy = await call(restarted.base, 'PATCH', '/snapshots/schedules/c1', {
        retryPolicy: { maxRetries: 2, baseDelaySeconds: 10, maxDelaySeconds: 60 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      });
      assertOk(restoredPolicy);
      const revivedCheck = resultsOf(
        await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10'),
      )['jobs'] as Record<string, unknown>[];
      assert.equal(revivedCheck[0]!['nextRetryAt'], null);
      assert.equal(
        revivedCheck[0]!['retryCancelledAt'],
        new Date(BASE_MS + 45_000).toISOString(),
      );
      clockMs = BASE_MS + 200_000;
      const quietTick = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(quietTick);
      assert.deepEqual(resultsOf(quietTick)['runs'], []);

      await restarted.closeKeep();
      const finalServer = await startServer({
        registry: new ObjectStoreRegistry([registration(new HookBackend(inner))]),
        root: restarted.root,
        clock: () => clockMs,
        autoTickMs: null,
      });
      try {
        const finalJobsResult = await call(
          finalServer.base,
          'GET',
          '/snapshots/schedules/c1/jobs?limit=10',
        );
        assertOk(finalJobsResult);
        const finalJobs = resultsOf(finalJobsResult)['jobs'] as Record<string, unknown>[];
        assert.equal(finalJobs[0]!['jobId'], 'j3');
        assert.equal(finalJobs[0]!['nextRetryAt'], null);
        assert.equal(
          finalJobs[0]!['retryCancelledAt'],
          new Date(BASE_MS + 45_000).toISOString(),
        );
      } finally {
        await finalServer.close();
      }
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('snapshot schedule retry jitter and non-retryable classification persist across restarts', async () => {
  const inner = new InMemoryStorageBackend();
  let hook = new HookBackend(inner);
  let clockMs = BASE_MS;
  let jitterSample = 0.5;
  const started = await startServer({
    registry: new ObjectStoreRegistry([registration(hook)]),
    clock: () => clockMs,
    autoTickMs: null,
    random: () => jitterSample,
  });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);

    for (const retryPolicy of [
      { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 10, jitterPercent: 51 },
      { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 10, jitterPercent: -1 },
      { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 10, jitterPercent: 1.5 },
      { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 10, jitterPercent: '25' },
      { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 10, nonRetryableErrorCodes: 'E_BAD' },
      { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 10, nonRetryableErrorCodes: ['bad'] },
      {
        maxRetries: 1,
        baseDelaySeconds: 5,
        maxDelaySeconds: 10,
        nonRetryableErrorCodes: ['E_DUP', 'E_DUP'],
      },
      {
        maxRetries: 1,
        baseDelaySeconds: 5,
        maxDelaySeconds: 10,
        nonRetryableErrorCodes: Array.from({ length: 33 }, (_, index) => `E_CODE_${index}`),
      },
    ]) {
      assertProblem(
        await call(started.base, 'POST', '/snapshots/schedules', {
          table: 'orders',
          intervalSeconds: 60,
          retention: { keepLast: 1 },
          retryPolicy,
        }),
        400,
        'E_VALIDATION_FAILED',
      );
    }

    const defaulted = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 1, baseDelaySeconds: 5, maxDelaySeconds: 10 },
    });
    assertOk(defaulted);
    assert.deepEqual(resultsOf(defaulted)['retryPolicy'], {
      maxRetries: 1,
      baseDelaySeconds: 5,
      maxDelaySeconds: 10,
      jitterPercent: 0,
      nonRetryableErrorCodes: [],
    });
    assertOk(await call(started.base, 'DELETE', '/snapshots/schedules/c1'));

    const policy = {
      maxRetries: 3,
      baseDelaySeconds: 10,
      maxDelaySeconds: 15,
      jitterPercent: 50,
      nonRetryableErrorCodes: ['E_CUSTOM_CODE'],
    };
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 3600,
      retention: { keepLast: 1 },
      retryPolicy: policy,
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c2');
    assert.deepEqual(resultsOf(created)['retryPolicy'], policy);

    hook.failUpload = true;
    clockMs = BASE_MS + 60_000;
    const failed = await call(started.base, 'POST', '/snapshots/schedules/c2/run', {});
    assertOk(failed);
    assert.equal(resultsOf(failed)['jobId'], 'j1');
    assert.equal(resultsOf(failed)['status'], 'failed');
    assert.equal(resultsOf(failed)['attempt'], 1);
    assert.equal(resultsOf(failed)['retrySuppressed'], false);
    assert.equal(resultsOf(failed)['nextRetryAt'], new Date(BASE_MS + 72_500).toISOString());

    const jobsAfterFailure = resultsOf(
      await call(started.base, 'GET', '/snapshots/schedules/c2/jobs?limit=10'),
    )['jobs'] as Record<string, unknown>[];
    assert.equal(jobsAfterFailure[0]!['jobId'], 'j1');
    assert.equal(jobsAfterFailure[0]!['retrySuppressed'], false);
    assert.equal(jobsAfterFailure[0]!['nextRetryAt'], new Date(BASE_MS + 72_500).toISOString());

    jitterSample = 0.5;
    const retimed = await call(started.base, 'PATCH', '/snapshots/schedules/c2', {
      retryPolicy: { ...policy, jitterPercent: 25 },
    });
    assertOk(retimed);
    assert.deepEqual(resultsOf(retimed)['retryPolicy'], { ...policy, jitterPercent: 25 });
    const jobsAfterRetime = resultsOf(
      await call(started.base, 'GET', '/snapshots/schedules/c2/jobs?limit=10'),
    )['jobs'] as Record<string, unknown>[];
    assert.equal(jobsAfterRetime[0]!['nextRetryAt'], new Date(BASE_MS + 71_250).toISOString());

    clockMs = BASE_MS + 71_250;
    const retryTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(retryTick);
    const retryRuns = resultsOf(retryTick)['runs'] as Record<string, unknown>[];
    assert.equal(retryRuns.length, 1);
    assert.equal(retryRuns[0]!['jobId'], 'j2');
    assert.equal(retryRuns[0]!['attempt'], 2);
    assert.equal(retryRuns[0]!['trigger'], 'auto');
    assert.equal(retryRuns[0]!['retryOf'], 'j1');
    assert.equal(retryRuns[0]!['status'], 'failed');
    assert.equal(retryRuns[0]!['retrySuppressed'], false);
    assert.equal(retryRuns[0]!['nextRetryAt'], new Date(BASE_MS + 86_250).toISOString());

    const suppressedPolicy = {
      ...policy,
      jitterPercent: 25,
      nonRetryableErrorCodes: ['E_SNAPSHOT_WRITE_FAILED'],
    };
    const suppressedEdit = await call(started.base, 'PATCH', '/snapshots/schedules/c2', {
      retryPolicy: suppressedPolicy,
    });
    assertOk(suppressedEdit);
    assert.deepEqual(resultsOf(suppressedEdit)['retryPolicy'], suppressedPolicy);
    const jobsAfterSuppression = resultsOf(
      await call(started.base, 'GET', '/snapshots/schedules/c2/jobs?limit=10'),
    )['jobs'] as Record<string, unknown>[];
    assert.equal(jobsAfterSuppression[0]!['jobId'], 'j2');
    assert.equal(jobsAfterSuppression[0]!['nextRetryAt'], null);
    assert.equal(jobsAfterSuppression[0]!['retrySuppressed'], true);
    assert.equal(jobsAfterSuppression[0]!['retryCancelledAt'], null);

    clockMs = BASE_MS + 200_000;
    const suppressedTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(suppressedTick);
    assert.deepEqual(resultsOf(suppressedTick)['runs'], []);

    const manualRetry = await call(started.base, 'POST', '/snapshots/schedules/c2/jobs/j2/retry', {});
    assertOk(manualRetry);
    assert.equal(resultsOf(manualRetry)['jobId'], 'j3');
    assert.equal(resultsOf(manualRetry)['attempt'], 3);
    assert.equal(resultsOf(manualRetry)['trigger'], 'retry');
    assert.equal(resultsOf(manualRetry)['retryOf'], 'j2');
    assert.equal(resultsOf(manualRetry)['status'], 'failed');
    assert.equal(resultsOf(manualRetry)['retrySuppressed'], true);
    assert.equal(resultsOf(manualRetry)['nextRetryAt'], null);

    const quietTick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(quietTick);
    assert.deepEqual(resultsOf(quietTick)['runs'], []);

    const persisted = JSON.parse(
      readFileSync(join(started.root, SNAPSHOT_SCHEDULES_FILE), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(persisted['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const persistedSchedules = persisted['schedules'] as Record<string, unknown>[];
    assert.equal(persistedSchedules.length, 1);
    assert.deepEqual(persistedSchedules[0]!['retryPolicy'], suppressedPolicy);
    const persistedJobs = persisted['jobs'] as Record<string, unknown>[];
    const persistedById = new Map(persistedJobs.map((job) => [job['jobId'], job]));
    assert.equal(persistedById.get('j1')?.['retrySuppressed'], false);
    assert.equal(persistedById.get('j1')?.['nextRetryAt'], null);
    assert.equal(persistedById.get('j2')?.['retrySuppressed'], true);
    assert.equal(persistedById.get('j2')?.['nextRetryAt'], null);
    assert.equal(persistedById.get('j3')?.['retrySuppressed'], true);

    await started.closeKeep();
    hook = new HookBackend(inner);
    clockMs = BASE_MS + 300_000;
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(hook)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
      random: () => 0.5,
    });
    try {
      const reloaded = await call(restarted.base, 'GET', '/snapshots/schedules/c2');
      assertOk(reloaded);
      assert.deepEqual(resultsOf(reloaded)['retryPolicy'], suppressedPolicy);
      const reloadedJobs = resultsOf(
        await call(restarted.base, 'GET', '/snapshots/schedules/c2/jobs?limit=10'),
      )['jobs'] as Record<string, unknown>[];
      assert.deepEqual(
        reloadedJobs.map((job) => [job['jobId'], job['retrySuppressed'], job['nextRetryAt']]),
        [
          ['j3', true, null],
          ['j2', true, null],
          ['j1', false, null],
        ],
      );
      const lateTick = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(lateTick);
      assert.deepEqual(resultsOf(lateTick)['runs'], []);

      const manualSuccess = await call(
        restarted.base,
        'POST',
        '/snapshots/schedules/c2/jobs/j3/retry',
        {},
      );
      assertOk(manualSuccess);
      assert.equal(resultsOf(manualSuccess)['jobId'], 'j4');
      assert.equal(resultsOf(manualSuccess)['attempt'], 4);
      assert.equal(resultsOf(manualSuccess)['trigger'], 'retry');
      assert.equal(resultsOf(manualSuccess)['retryOf'], 'j3');
      assert.equal(resultsOf(manualSuccess)['status'], 'captured');
      assert.equal(resultsOf(manualSuccess)['retrySuppressed'], false);
      assert.equal(resultsOf(manualSuccess)['nextRetryAt'], null);
      const capturedJobs = resultsOf(
        await call(restarted.base, 'GET', '/snapshots/schedules/c2/jobs?limit=10'),
      )['jobs'] as Record<string, unknown>[];
      assert.equal(capturedJobs[0]!['jobId'], 'j4');
      assert.notEqual(capturedJobs[0]!['snapshotId'], null);
      assert.equal(capturedJobs[0]!['retrySuppressed'], false);
      assert.equal(capturedJobs[0]!['nextRetryAt'], null);

      assertProblem(
        await call(restarted.base, 'POST', '/snapshots/schedules/c2/jobs/j3/retry', {}),
        409,
        'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE',
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});

test('snapshot schedule run rejects an invalid jitter sample and rolls back', async () => {
  const inner = new InMemoryStorageBackend();
  const hook = new HookBackend(inner);
  let clockMs = BASE_MS;
  const started = await startServer({
    registry: new ObjectStoreRegistry([registration(hook)]),
    clock: () => clockMs,
    autoTickMs: null,
    random: () => 1,
  });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 600,
      retention: { keepLast: 1 },
      retryPolicy: {
        maxRetries: 2,
        baseDelaySeconds: 10,
        maxDelaySeconds: 15,
        jitterPercent: 50,
        nonRetryableErrorCodes: [],
      },
    });
    assertOk(created);
    hook.failUpload = true;
    clockMs = BASE_MS + 60_000;
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/c1/run', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    const jobs = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(jobs);
    assert.deepEqual(resultsOf(jobs)['jobs'], []);
    const schedule = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(schedule);
    assert.equal(resultsOf(schedule)['lastStatus'], 'pending');
    assert.equal(resultsOf(schedule)['lastRunAt'], null);
    assert.equal(resultsOf(schedule)['lastError'], null);
    const events = resultsOf(
      await call(started.base, 'GET', '/snapshots/events/history?type=schedule.ran&limit=10'),
    )['events'] as Record<string, unknown>[];
    assert.equal(events.length, 0);
  } finally {
    await started.close();
  }
});

test('catchup misfire policy backfills missed grid points and missed-run thresholds auto-pause schedules', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(new HookBackend(inner))]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    for (const threshold of [0, -1, 1.5, '3', true]) {
      assertProblem(
        await call(started.base, 'POST', '/snapshots/schedules', {
          table: 'orders',
          intervalSeconds: 60,
          retention: { keepLast: 30 },
          missedRunThreshold: threshold,
        }),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 30 },
      startingDeadlineSeconds: 30,
      misfirePolicy: 'catchup',
    });
    assertOk(created);
    assert.equal(resultsOf(created)['misfirePolicy'], 'catchup');
    assert.equal(resultsOf(created)['missedRunThreshold'], null);
    assert.equal(resultsOf(created)['pauseReason'], null);

    clockMs = BASE_MS + 211_000;
    const first = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(first);
    const firstRuns = resultsOf(first)['runs'] as Record<string, unknown>[];
    assert.equal(firstRuns.length, 3);
    assert.deepEqual(
      firstRuns.map((run) => [
        run['trigger'],
        run['status'],
        run['scheduledFor'],
        run['retryOf'],
      ]),
      [
        ['catchup', 'captured', new Date(BASE_MS + 60_000).toISOString(), null],
        ['catchup', 'captured', new Date(BASE_MS + 120_000).toISOString(), null],
        ['catchup', 'captured', new Date(BASE_MS + 180_000).toISOString(), null],
      ],
    );
    assert.equal(firstRuns[2]!['nextRunAt'], new Date(BASE_MS + 240_000).toISOString());
    const afterFirst = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(afterFirst);
    assert.equal(resultsOf(afterFirst)['missedRunCount'], 3);
    assert.equal(resultsOf(afterFirst)['lastMissedAt'], new Date(clockMs).toISOString());
    assert.equal(resultsOf(afterFirst)['nextRunAt'], new Date(BASE_MS + 240_000).toISOString());
    assert.equal(resultsOf(afterFirst)['lastRunAt'], new Date(clockMs).toISOString());
    assert.equal(resultsOf(afterFirst)['lastStatus'], 'captured');
    const firstJobs = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(firstJobs);
    const firstJobRows = resultsOf(firstJobs)['jobs'] as Record<string, unknown>[];
    assert.deepEqual(
      firstJobRows.map((job) => [job['jobId'], job['trigger'], job['scheduledFor']]),
      [
        ['j3', 'catchup', new Date(BASE_MS + 180_000).toISOString()],
        ['j2', 'catchup', new Date(BASE_MS + 120_000).toISOString()],
        ['j1', 'catchup', new Date(BASE_MS + 60_000).toISOString()],
      ],
    );
    const missedEvents = resultsOf(
      await call(started.base, 'GET', '/snapshots/events/history?type=schedule.run_missed&limit=10'),
    )['events'] as Record<string, unknown>[];
    assert.equal(missedEvents.length, 1);
    assert.match(
      String(missedEvents[0]!['summary']),
      /c1 missed its starting deadline of 30 s; misfirePolicy catchup backfills 3 missed grid point\(s\) from 2026-12-29T00:01:00\.000Z/,
    );

    // A long outage backfills at most MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS grid points per tick.
    clockMs = BASE_MS + 920_000;
    const capped = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(capped);
    const cappedRuns = resultsOf(capped)['runs'] as Record<string, unknown>[];
    assert.equal(cappedRuns.length, MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS);
    assert.equal(cappedRuns[0]!['scheduledFor'], new Date(BASE_MS + 240_000).toISOString());
    assert.equal(
      cappedRuns[MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS - 1]!['scheduledFor'],
      new Date(BASE_MS + 780_000).toISOString(),
    );
    const afterCapped = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(afterCapped);
    assert.equal(resultsOf(afterCapped)['nextRunAt'], new Date(BASE_MS + 840_000).toISOString());
    assert.equal(resultsOf(afterCapped)['missedRunCount'], 13);
    assert.equal(resultsOf(afterCapped)['paused'], false);
    assert.equal(resultsOf(afterCapped)['pauseReason'], null);

    await started.closeKeep();
    const restarted = await startServer({
      registry: new ObjectStoreRegistry([registration(inner)]),
      root: started.root,
      clock: () => clockMs,
      autoTickMs: null,
    });
    try {
      const resumedCatchup = await call(restarted.base, 'GET', '/snapshots/schedules/c1');
      assertOk(resumedCatchup);
      assert.equal(
        resultsOf(resumedCatchup)['nextRunAt'],
        new Date(BASE_MS + 840_000).toISOString(),
      );
      assert.equal(resultsOf(resumedCatchup)['misfirePolicy'], 'catchup');
      const remainder = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(remainder);
      const remainderRuns = resultsOf(remainder)['runs'] as Record<string, unknown>[];
      assert.equal(remainderRuns.length, 2);
      assert.equal(remainderRuns[0]!['scheduledFor'], new Date(BASE_MS + 840_000).toISOString());
      assert.equal(remainderRuns[1]!['scheduledFor'], new Date(BASE_MS + 900_000).toISOString());
      assert.equal(remainderRuns[1]!['nextRunAt'], new Date(BASE_MS + 960_000).toISOString());
      const settled = await call(restarted.base, 'GET', '/snapshots/schedules/c1');
      assertOk(settled);
      // The 900 s grid point still sits inside its 30 s starting deadline at
      // the 920 s tick, so only the 840 s grid point adds to the miss counter.
      assert.equal(resultsOf(settled)['missedRunCount'], 14);
      assert.equal(resultsOf(settled)['nextRunAt'], new Date(BASE_MS + 960_000).toISOString());
      const persisted = JSON.parse(
        readFileSync(join(restarted.root, SNAPSHOT_SCHEDULES_FILE), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal(persisted['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
      const persistedJobs = persisted['jobs'] as Record<string, unknown>[];
      assert.equal(persistedJobs.length, 15);
      assert.equal(persistedJobs[0]!['scheduledFor'], new Date(BASE_MS + 60_000).toISOString());
      assert.equal(persistedJobs[0]!['trigger'], 'catchup');

      // The schedule then resumes its on-time cadence at the 960 s grid point.
      clockMs = BASE_MS + 960_000;
      const onTimeTick = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(onTimeTick);
      const onTimeRuns = resultsOf(onTimeTick)['runs'] as Record<string, unknown>[];
      assert.equal(onTimeRuns.length, 1);
      assert.equal(onTimeRuns[0]!['trigger'], 'schedule');
      assert.equal(onTimeRuns[0]!['scheduledFor'], new Date(BASE_MS + 960_000).toISOString());
      assert.equal(onTimeRuns[0]!['nextRunAt'], new Date(clockMs + 60_000).toISOString());
      const settledJobs = await call(restarted.base, 'GET', '/snapshots/schedules/c1/jobs?limit=5');
      assertOk(settledJobs);
      const jobRows = resultsOf(settledJobs)['jobs'] as Record<string, unknown>[];
      assert.equal(jobRows[0]!['trigger'], 'schedule');
      assert.equal(jobRows[0]!['scheduledFor'], new Date(BASE_MS + 960_000).toISOString());

      // Park c1 so the threshold scenario exercises c2 in isolation.
      const parked = await call(restarted.base, 'POST', '/snapshots/schedules/c1/pause', {});
      assertOk(parked);
      assert.equal(resultsOf(parked)['pauseReason'], 'manual');

      // A missed-run threshold suspends the schedule once cumulative misses reach it.
      const thresholded = await call(restarted.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 30 },
        startingDeadlineSeconds: 30,
        misfirePolicy: 'skip',
        missedRunThreshold: 4,
      });
      assertOk(thresholded);
      assert.equal(resultsOf(thresholded)['scheduleId'], 'c2');
      assert.equal(resultsOf(thresholded)['missedRunThreshold'], 4);
      assert.equal(
        resultsOf(thresholded)['nextRunAt'],
        new Date(BASE_MS + 1_020_000).toISOString(),
      );

      clockMs = BASE_MS + 1_111_000;
      const secondMiss = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(secondMiss);
      assert.deepEqual(resultsOf(secondMiss)['runs'], []);
      const afterSecondMiss = await call(restarted.base, 'GET', '/snapshots/schedules/c2');
      assertOk(afterSecondMiss);
      assert.equal(resultsOf(afterSecondMiss)['missedRunCount'], 2);
      assert.equal(resultsOf(afterSecondMiss)['paused'], false);
      assert.equal(
        resultsOf(afterSecondMiss)['nextRunAt'],
        new Date(clockMs + 60_000).toISOString(),
      );

      clockMs = BASE_MS + 1_202_000;
      const thirdMiss = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(thirdMiss);
      assert.deepEqual(resultsOf(thirdMiss)['runs'], []);
      const afterThirdMiss = await call(restarted.base, 'GET', '/snapshots/schedules/c2');
      assertOk(afterThirdMiss);
      assert.equal(resultsOf(afterThirdMiss)['missedRunCount'], 3);
      assert.equal(resultsOf(afterThirdMiss)['paused'], false);
      assert.equal(
        resultsOf(afterThirdMiss)['nextRunAt'],
        new Date(clockMs + 60_000).toISOString(),
      );

      clockMs = BASE_MS + 1_323_001;
      const suspended = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(suspended);
      assert.deepEqual(resultsOf(suspended)['runs'], []);
      const afterSuspend = await call(restarted.base, 'GET', '/snapshots/schedules/c2');
      assertOk(afterSuspend);
      assert.equal(resultsOf(afterSuspend)['missedRunCount'], 5);
      assert.equal(resultsOf(afterSuspend)['paused'], true);
      assert.equal(resultsOf(afterSuspend)['pauseReason'], 'missed-run-threshold');
      assert.equal(
        resultsOf(afterSuspend)['nextRunAt'],
        new Date(clockMs + 60_000).toISOString(),
      );
      const pausedEvents = (
        resultsOf(
          await call(restarted.base, 'GET', '/snapshots/events/history?type=schedule.paused&limit=10'),
        )['events'] as Record<string, unknown>[]
      ).filter((event) => event['subjectId'] === 'c2');
      assert.equal(pausedEvents.length, 1);
      assert.equal(
        pausedEvents[0]!['summary'],
        'Schedule c2 auto-paused after 5 missed runs reached its threshold of 4',
      );
      const manualPause = await call(restarted.base, 'POST', '/snapshots/schedules/c2/pause', {});
      assertOk(manualPause);
      assert.equal(resultsOf(manualPause)['pauseReason'], 'missed-run-threshold');
      const quiet = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(quiet);
      assert.deepEqual(resultsOf(quiet)['runs'], []);

      const cleared = await call(restarted.base, 'PATCH', '/snapshots/schedules/c2', {
        missedRunThreshold: null,
      });
      assertOk(cleared);
      assert.equal(resultsOf(cleared)['missedRunThreshold'], null);
      assert.equal(resultsOf(cleared)['paused'], true);
      const tightened = await call(restarted.base, 'PATCH', '/snapshots/schedules/c2', {
        missedRunThreshold: 2,
      });
      assertOk(tightened);
      assert.equal(resultsOf(tightened)['missedRunThreshold'], 2);
      assertProblem(
        await call(restarted.base, 'PATCH', '/snapshots/schedules/c2', {
          missedRunThreshold: '2',
        }),
        400,
        'E_VALIDATION_FAILED',
      );
      const resumed = await call(restarted.base, 'POST', '/snapshots/schedules/c2/resume', {});
      assertOk(resumed);
      assert.equal(resultsOf(resumed)['paused'], false);
      assert.equal(resultsOf(resumed)['pauseReason'], null);
      assert.equal(resultsOf(resumed)['missedRunCount'], 0);
      assert.equal(resultsOf(resumed)['lastMissedAt'], null);
      assert.equal(
        resultsOf(resumed)['nextRunAt'],
        new Date(clockMs + 60_000).toISOString(),
      );

      clockMs = BASE_MS + 1_384_001;
      const onTimeC2 = await call(restarted.base, 'POST', '/snapshots/schedules/tick', {});
      assertOk(onTimeC2);
      const c2Runs = resultsOf(onTimeC2)['runs'] as Record<string, unknown>[];
      assert.equal(c2Runs.length, 1);
      assert.equal(c2Runs[0]!['trigger'], 'schedule');
      assert.equal(c2Runs[0]!['scheduledFor'], new Date(clockMs - 1_000).toISOString());
      assert.equal(c2Runs[0]!['nextRunAt'], new Date(clockMs + 60_000).toISOString());
      const afterOnTime = await call(restarted.base, 'GET', '/snapshots/schedules/c2');
      assertOk(afterOnTime);
      assert.equal(resultsOf(afterOnTime)['missedRunCount'], 0);
      assert.equal(resultsOf(afterOnTime)['paused'], false);
    } finally {
      await restarted.close();
    }
  } finally {
    await started.close();
  }
});


test('missed-run thresholds suspend fire-once runs and interrupt catchup backfills', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const started = await startServer({
    registry,
    clock: () => clockMs,
    autoTickMs: null,
  });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);

    const fireOnce = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 30 },
      startingDeadlineSeconds: 30,
      misfirePolicy: 'fire-once',
      missedRunThreshold: 1,
    });
    assertOk(fireOnce);
    assert.equal(resultsOf(fireOnce)['scheduleId'], 'c1');

    const catchup = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 30 },
      startingDeadlineSeconds: 30,
      misfirePolicy: 'catchup',
      missedRunThreshold: 2,
    });
    assertOk(catchup);
    assert.equal(resultsOf(catchup)['scheduleId'], 'c2');

    // c1 misses two grid points at once and auto-pauses before firing late;
    // c2 backfills one grid point, then the second late grid point reaches
    // its threshold and suspends the schedule mid-loop.
    clockMs = BASE_MS + 155_000;
    const tick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(tick);
    const runs = resultsOf(tick)['runs'] as Record<string, unknown>[];
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!['scheduleId'], 'c2');
    assert.equal(runs[0]!['trigger'], 'catchup');
    assert.equal(runs[0]!['scheduledFor'], new Date(BASE_MS + 60_000).toISOString());

    const pausedFireOnce = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(pausedFireOnce);
    assert.equal(resultsOf(pausedFireOnce)['paused'], true);
    assert.equal(resultsOf(pausedFireOnce)['pauseReason'], 'missed-run-threshold');
    assert.equal(resultsOf(pausedFireOnce)['missedRunCount'], 2);
    // fire-once does not reschedule before pausing, so the cursor stays on
    // the missed grid point until an operator resumes the schedule.
    assert.equal(
      resultsOf(pausedFireOnce)['nextRunAt'],
      new Date(BASE_MS + 60_000).toISOString(),
    );

    const pausedCatchup = await call(started.base, 'GET', '/snapshots/schedules/c2');
    assertOk(pausedCatchup);
    assert.equal(resultsOf(pausedCatchup)['paused'], true);
    assert.equal(resultsOf(pausedCatchup)['pauseReason'], 'missed-run-threshold');
    assert.equal(resultsOf(pausedCatchup)['missedRunCount'], 2);
    assert.equal(
      resultsOf(pausedCatchup)['nextRunAt'],
      new Date(BASE_MS + 120_000).toISOString(),
    );

    const pauseEvents = resultsOf(
      await call(started.base, 'GET', '/snapshots/events/history?type=schedule.paused&limit=10'),
    )['events'] as Record<string, unknown>[];
    assert.equal(pauseEvents.length, 2);
    const bySubject = new Map(pauseEvents.map((event) => [event['subjectId'], event['summary']]));
    assert.equal(
      bySubject.get('c1'),
      'Schedule c1 auto-paused after 2 missed runs reached its threshold of 1',
    );
    assert.equal(
      bySubject.get('c2'),
      'Schedule c2 auto-paused after 2 missed runs reached its threshold of 2',
    );

    const quiet = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(quiet);
    assert.deepEqual(resultsOf(quiet)['runs'], []);
    const jobs = resultsOf(
      await call(started.base, 'GET', '/snapshots/schedules/c2/jobs?limit=3'),
    )['jobs'] as Record<string, unknown>[];
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!['scheduleId'], 'c2');
  } finally {
    await started.close();
  }
});

test('active deadlines cancel chunk uploads and reap late completions', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const lateSource = join(started.root, 'late-chunk.bin');
    writeFileSync(lateSource, 'late-chunk-bytes');

    const first = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2 },
      activeDeadlineSeconds: 1,
    });
    assertOk(first);
    assert.equal(resultsOf(first)['scheduleId'], 'c1');
    backend.onUpload = (_key, signal) =>
      new Promise<void>((_resolve, reject) => {
        assert.ok(signal !== undefined);
        signal.addEventListener('abort', () => reject(createStorageAbortError('hook upload')), {
          once: true,
        });
      });
    const deletesBeforeAbort = backend.deleteCalls;
    const abortedRun = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(abortedRun);
    assert.equal(resultsOf(abortedRun)['status'], 'failed');
    assert.equal(
      asRecord(resultsOf(abortedRun)['error'])['code'],
      'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT',
    );
    assert.equal(backend.lastSignal?.aborted, true);
    await waitFor(async () => backend.deleteCalls > deletesBeforeAbort);
    assert.deepEqual(await inner.list(''), []);

    const second = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2 },
      activeDeadlineSeconds: 1,
    });
    assertOk(second);
    assert.equal(resultsOf(second)['scheduleId'], 'c2');
    backend.failDelete = true;
    backend.skipInnerUpload = true;
    backend.onUpload = async (key) => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
      await inner.upload(lateSource, key);
    };
    const deletesBeforeLate = backend.deleteCalls;
    const lateRun = await call(started.base, 'POST', '/snapshots/schedules/c2/run');
    assertOk(lateRun);
    assert.equal(resultsOf(lateRun)['status'], 'failed');
    assert.equal(
      asRecord(resultsOf(lateRun)['error'])['code'],
      'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT',
    );
    await waitFor(async () => backend.deleteCalls > deletesBeforeLate);
    const reaped = await inner.list('');
    assert.equal(reaped.length, 1, 'failed cleanup leaves the orphan object for inspection');
    const afterLate = await call(started.base, 'GET', '/snapshots');
    assertOk(afterLate);
    assert.deepEqual(resultsOf(afterLate)['snapshots'], []);
    backend.failDelete = false;
    backend.skipInnerUpload = false;
    for (const entry of reaped) await inner.delete(entry.key);

    const third = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2 },
      activeDeadlineSeconds: 1,
    });
    assertOk(third);
    assert.equal(resultsOf(third)['scheduleId'], 'c3');
    backend.onUpload = () => {
      throw new Error('boom');
    };
    const failingRun = await call(started.base, 'POST', '/snapshots/schedules/c3/run');
    assertOk(failingRun);
    assert.equal(resultsOf(failingRun)['status'], 'failed');
    assert.equal(asRecord(resultsOf(failingRun)['error'])['code'], 'E_SNAPSHOT_WRITE_FAILED');
    assert.equal(backend.lastSignal?.aborted, false);
    backend.onUpload = null;
    const snapshots = await call(started.base, 'GET', '/snapshots');
    assertOk(snapshots);
    assert.deepEqual(resultsOf(snapshots)['snapshots'], []);
  } finally {
    await started.close();
  }
});

test('snapshot schedule retry cancellations accept and persist a bounded reason', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
      retryPolicy: {
        maxRetries: 2,
        baseDelaySeconds: 10,
        maxDelaySeconds: 20,
        jitterPercent: 0,
        nonRetryableErrorCodes: [],
      },
    });
    assertOk(created);
    backend.failUpload = true;
    clockMs = BASE_MS + 60_000;
    const tick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(tick);
    const ticked = resultsOf(tick)['runs'] as Record<string, unknown>[];
    assert.equal(ticked.length, 1);
    assert.equal(ticked[0]!['jobId'], 'j1');
    assert.equal(ticked[0]!['status'], 'failed');

    for (const query of [
      '?reason=',
      `?reason=${'x'.repeat(201)}`,
      '?reason=a&reason=b&nope=1',
      '?extra=true',
    ]) {
      assertProblem(
        await call(started.base, 'DELETE', `/snapshots/schedules/c1/jobs/j1/retry${query}`),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    const stillPending = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs');
    assertOk(stillPending);
    const pendingJob = asRecord(
      (resultsOf(stillPending)['jobs'] as Record<string, unknown>[])[0]!,
    );
    assert.equal(pendingJob['nextRetryAt'], new Date(BASE_MS + 70_000).toISOString());
    assert.equal(pendingJob['retryCancelledAt'], null);
    assert.equal(pendingJob['retryCancelledReason'], null);

    clockMs = BASE_MS + 65_000;
    const cancelled = await call(
      started.base,
      'DELETE',
      '/snapshots/schedules/c1/jobs/j1/retry?reason=operator%20paused%20migration',
    );
    assertOk(cancelled);
    const cancelledJob = asRecord(resultsOf(cancelled)['job']);
    assert.equal(cancelledJob['nextRetryAt'], null);
    assert.equal(cancelledJob['retryCancelledAt'], new Date(BASE_MS + 65_000).toISOString());
    assert.equal(cancelledJob['retryCancelledReason'], 'operator paused migration');

    const listed = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs');
    assertOk(listed);
    const listedJob = asRecord(
      (resultsOf(listed)['jobs'] as Record<string, unknown>[])[0]!,
    );
    assert.equal(listedJob['retryCancelledReason'], 'operator paused migration');

    const history = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.retry_cancelled&limit=5',
    );
    assertOk(history);
    const events = resultsOf(history)['events'] as Record<string, unknown>[];
    assert.equal(events.length, 1);
    assert.match(
      String(events[0]!['summary']),
      /c1 job j1 cancelled its pending retry: operator paused migration/,
    );

    const persisted = JSON.parse(
      readFileSync(join(started.root, SNAPSHOT_SCHEDULES_FILE), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(persisted['schema'], SNAPSHOT_SCHEDULES_SCHEMA);
    const persistedJobs = persisted['jobs'] as Record<string, unknown>[];
    assert.equal(persistedJobs[0]!['retryCancelledReason'], 'operator paused migration');
  } finally {
    await started.close();
  }
});


test('in-flight captures can be cancelled with a reason that propagates to the storage transport', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HookBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  let clockMs = BASE_MS;
  const started = await startServer({ registry, clock: () => clockMs, autoTickMs: null });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 1 },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');
    const initialNextRunAt = resultsOf(created)['nextRunAt'];

    const badCancels: Array<[string, unknown]> = [
      ['/snapshots/schedules/runs/r0/cancel', undefined],
      ['/snapshots/schedules/runs/run1/cancel', undefined],
      ['/snapshots/schedules/runs/r1/cancel?extra=1', undefined],
      ['/snapshots/schedules/runs/r1/cancel?reason=', undefined],
      [`/snapshots/schedules/runs/r1/cancel?reason=${'x'.repeat(201)}`, undefined],
      ['/snapshots/schedules/runs/r1/cancel', { reason: 'body' }],
    ];
    for (const [path, body] of badCancels) {
      assertProblem(
        await call(started.base, 'POST', path, body),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    assertProblem(
      await call(started.base, 'POST', '/snapshots/schedules/runs/r99/cancel'),
      409,
      'E_SNAPSHOT_SCHEDULE_RUN_NOT_ACTIVE',
    );

    const uploadSignals: AbortSignal[] = [];
    backend.onUpload = (_key, signal) => {
      assert.ok(signal !== undefined);
      uploadSignals.push(signal);
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(createStorageAbortError('hook upload')), {
          once: true,
        });
      });
    };
    const manualPromise = call(started.base, 'POST', '/snapshots/schedules/c1/run');
    let runId = '';
    await waitFor(async () => {
      const runs = await call(started.base, 'GET', '/snapshots/schedules/runs?status=running');
      assertOk(runs);
      const list = resultsOf(runs)['runs'] as Record<string, unknown>[];
      if (list.length === 0) return false;
      runId = String(list[0]!['runId']);
      return true;
    });
    assert.equal(runId, 'r1');
    const activeBefore = await call(started.base, 'GET', '/snapshots/schedules/runs?status=running');
    const runningRecord = (resultsOf(activeBefore)['runs'] as Record<string, unknown>[])[0]!;
    assert.equal(runningRecord['reason'], null);

    assertProblem(
      await call(
        started.base,
        'POST',
        `/snapshots/schedules/runs/${runId}/cancel?reason=wrong%20tenant`,
        undefined,
        { 'x-nova-tenant': 'beta' },
      ),
      409,
      'E_SNAPSHOT_SCHEDULE_RUN_NOT_ACTIVE',
    );

    const cancelled = await call(
      started.base,
      'POST',
      `/snapshots/schedules/runs/${runId}/cancel?reason=${encodeURIComponent('maintenance window')}`,
    );
    assertOk(cancelled);
    const cancelledBody = resultsOf(cancelled);
    assert.equal(cancelledBody['cancelled'], true);
    assert.equal(cancelledBody['reason'], 'maintenance window');
    const cancelledRun = asRecord(cancelledBody['run']);
    assert.equal(cancelledRun['runId'], 'r1');
    assert.equal(cancelledRun['status'], 'cancelled');
    assert.equal(cancelledRun['reason'], 'maintenance window');
    assert.equal(cancelledRun['snapshotId'], null);
    assert.equal(cancelledRun['jobId'], null);
    assert.equal(cancelledRun['finishedAt'], new Date(BASE_MS).toISOString());
    assertProblem(
      await manualPromise,
      409,
      'E_SNAPSHOT_SCHEDULE_RUN_CANCELLED',
    );
    const uploadSignal = uploadSignals[0]!;
    assert.equal(uploadSignal.aborted, true);
    const abortReason = uploadSignal.reason as { code?: string; message?: string };
    assert.equal(abortReason.code, 'E_SNAPSHOT_SCHEDULE_RUN_CANCELLED');
    assert.match(abortReason.message ?? '', /maintenance window/);
    assertProblem(
      await call(started.base, 'POST', `/snapshots/schedules/runs/${runId}/cancel`),
      409,
      'E_SNAPSHOT_SCHEDULE_RUN_NOT_ACTIVE',
    );

    const snapshotsAfter = await call(started.base, 'GET', '/snapshots');
    assertOk(snapshotsAfter);
    assert.deepEqual(resultsOf(snapshotsAfter)['snapshots'], []);
    assert.deepEqual(await inner.list(''), []);
    const jobsAfter = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs');
    assertOk(jobsAfter);
    assert.deepEqual(resultsOf(jobsAfter)['jobs'], []);
    const scheduleAfter = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(scheduleAfter);
    assert.equal(resultsOf(scheduleAfter)['nextRunAt'], initialNextRunAt);
    const events = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_cancelled&limit=10',
    );
    assertOk(events);
    const eventList = resultsOf(events)['events'] as Record<string, unknown>[];
    assert.equal(eventList.length, 1);
    assert.match(
      String(eventList[0]!['summary']),
      /Schedule c1 manual run r1 was cancelled before recording a snapshot: maintenance window/,
    );
    const summaryAfterManual = await call(started.base, 'GET', '/snapshots/schedules/runs/summary');
    assertOk(summaryAfterManual);
    const summaryBody = resultsOf(summaryAfterManual)['summary'] as Record<string, unknown>;
    assert.equal(summaryBody['cancelled'], 1);
    assert.equal(summaryBody['unsuccessful'], 1);
    assert.deepEqual(summaryBody['reasons'], [{ reason: 'maintenance window', count: 1 }]);
    const ledgerFile = JSON.parse(
      readFileSync(join(started.root, 'snapshot-schedule-run-ledger.json'), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(ledgerFile['schema'], 3);
    const storedRuns = ledgerFile['runs'] as Record<string, unknown>[];
    assert.equal(storedRuns[0]!['status'], 'cancelled');
    assert.equal(storedRuns[0]!['reason'], 'maintenance window');

    // A due schedule run cancelled mid-capture reschedules its next grid point.
    clockMs = BASE_MS + 60_000;
    const tickPromise = call(started.base, 'POST', '/snapshots/schedules/tick');
    let tickRunId = '';
    await waitFor(async () => {
      const runs = await call(started.base, 'GET', '/snapshots/schedules/runs?status=running');
      assertOk(runs);
      const list = resultsOf(runs)['runs'] as Record<string, unknown>[];
      if (list.length === 0) return false;
      tickRunId = String(list[0]!['runId']);
      return true;
    });
    assert.equal(tickRunId, 'r2');
    const tickCancel = await call(
      started.base,
      'POST',
      `/snapshots/schedules/runs/${tickRunId}/cancel`,
    );
    assertOk(tickCancel);
    assert.equal(resultsOf(tickCancel)['reason'], 'cancelled by operator');
    const tickResult = await tickPromise;
    assertOk(tickResult);
    assert.deepEqual(resultsOf(tickResult)['runs'], []);
    const scheduleRescheduled = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(scheduleRescheduled);
    assert.equal(
      resultsOf(scheduleRescheduled)['nextRunAt'],
      new Date(BASE_MS + 120_000).toISOString(),
    );
    assert.equal(resultsOf(scheduleRescheduled)['lastStatus'], 'pending');

    backend.onUpload = null;
    const later = await call(started.base, 'POST', '/snapshots/schedules/c1/run');
    assertOk(later);
    assert.equal(resultsOf(later)['status'], 'captured');
    const summaryFinal = await call(started.base, 'GET', '/snapshots/schedules/runs/summary');
    assertOk(summaryFinal);
    const finalBody = resultsOf(summaryFinal)['summary'] as Record<string, unknown>;
    assert.equal(finalBody['total'], 3);
    assert.equal(finalBody['cancelled'], 2);
    assert.equal(finalBody['captured'], 1);
    assert.equal(finalBody['unsuccessful'], 2);
    assert.deepEqual(finalBody['reasons'], [
      { reason: 'cancelled by operator', count: 1 },
      { reason: 'maintenance window', count: 1 },
    ]);
  } finally {
    await started.close();
  }
});
