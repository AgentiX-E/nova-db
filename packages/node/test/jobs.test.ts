import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { Engine } from '../src/store/engine.ts';
import { encodeFrame } from '../src/store/wal.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
}

async function start(overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-jobs-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...overrides,
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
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
  return { status: response.status, headers: response.headers, json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertEnvelope(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  assert.deepEqual(Object.keys(result.json).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return result.json;
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json.code, code);
  assert.equal(result.json.engineWriteDelta, 0);
  return result.json;
}

function forkCursor(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

test('job creation accepts the full common envelope and rejects bad metadata', async () => {
  const ts = await start();
  try {
    const accepted = await call(ts.base, 'POST', '/jobs', {
      kind: 'CREATE_TABLE',
      tableName: 'orders',
      key: { partitionKey: 'pk' },
      waitFor: false,
      timeoutMs: 5000,
      priority: 3,
      consistencyLevel: 'STRONG',
    });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.headers.get('location'), '/jobs/job-1');
    const body = assertEnvelope(accepted);
    assert.equal(body.applied, 1);
    assert.deepEqual(body.results, { jobId: 'job-1', state: 'SUCCEEDED', kind: 'CREATE_TABLE' });

    const table = await call(ts.base, 'GET', '/tables/orders');
    assert.equal(table.status, 200);

    assertProblem(await call(ts.base, 'POST', '/jobs'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', []), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'BOGUS' }), 400, 'E_VALIDATION_FAILED');
    for (const metadata of [
      { waitFor: 'yes' },
      { timeoutMs: 0 },
      { timeoutMs: 600_001 },
      { timeoutMs: 'soon' },
      { priority: -1 },
      { priority: 10 },
      { priority: 'high' },
      { consistencyLevel: 'WEAK' },
    ]) {
      assertProblem(
        await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_TABLE', tableName: 'meta', key: { partitionKey: 'pk' }, ...metadata }),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    for (const kind of ['ARCHIVE_UNIT', 'COMPACT', 'RESHARD', 'PURGE', 'ONTOLOGY_LOAD', 'CLOSURE_REBUILD', 'READ_BARRIER', 'CROSS_GROUP_TX', 'SHUTDOWN']) {
      const problem = assertProblem(await call(ts.base, 'POST', '/jobs', { kind }), 422, 'E_SEMANTIC_UNSUPPORTED');
      assert.deepEqual(problem.context, { kind });
    }
    assertProblem(
      await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_TABLE', tableName: 'x', key: { partitionKey: 'pk' }, pad: 1 }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_TABLE', tableName: 'orders', key: { partitionKey: 'pk' } }),
      409,
      'E_TABLE_ALREADY_EXISTS',
    );

    const idemBody = { kind: 'CREATE_TABLE', tableName: 'idem', key: { partitionKey: 'pk' } };
    const first = await call(ts.base, 'POST', '/jobs', idemBody, { 'Idempotency-Key': 'job-key' });
    assert.equal(first.status, 202);
    const firstEnvelope = assertEnvelope(first);
    assert.equal(asRecord(firstEnvelope.checks).idempotentDuplicate, false);
    const replay = await call(ts.base, 'POST', '/jobs', idemBody, { 'Idempotency-Key': 'job-key' });
    assert.equal(replay.status, 202);
    assert.equal(replay.headers.get('location'), first.headers.get('location'));
    assert.equal(asRecord(assertEnvelope(replay).checks).idempotentDuplicate, true);
    assertProblem(
      await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_TABLE', tableName: 'other', key: { partitionKey: 'pk' } }, { 'Idempotency-Key': 'job-key' }),
      409,
      'E_IDEMPOTENCY_CONFLICT',
    );
  } finally {
    await ts.close();
  }
});

test('index and backfill jobs mutate durable table metadata', async () => {
  const ts = await start();
  try {
    await call(ts.base, 'POST', '/tables', { tableName: 'orders', key: { partitionKey: 'pk' }, indexes: ['g1'] });

    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_INDEX', tableName: 'orders' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_INDEX', tableName: 'orders', indexName: '1bad' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_INDEX', tableName: 5, indexName: 'g2' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_INDEX', tableName: 'orders', indexName: 'g2', extra: 1 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_INDEX', tableName: 'missing', indexName: 'g2' }), 404, 'E_TABLE_NOT_FOUND');

    const created = await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_INDEX', tableName: 'orders', indexName: 'g2' });
    assert.equal(created.status, 202);
    const createJob = await call(ts.base, 'GET', created.headers.get('location')!);
    assert.deepEqual(asRecord(asRecord(assertEnvelope(createJob).results).job).result, { table: 'orders', indexName: 'g2', changed: true });
    const afterCreate = await call(ts.base, 'GET', '/tables/orders');
    assert.deepEqual(asRecord(asRecord(assertEnvelope(afterCreate).results).table).indexes, ['g1', 'g2']);

    const again = await call(ts.base, 'POST', '/jobs', { kind: 'CREATE_INDEX', tableName: 'orders', indexName: 'g2' });
    const againJob = await call(ts.base, 'GET', again.headers.get('location')!);
    assert.equal(asRecord(asRecord(asRecord(assertEnvelope(againJob).results).job).result).changed, false);

    const dropped = await call(ts.base, 'POST', '/jobs', { kind: 'DROP_INDEX', tableName: 'orders', indexName: 'g2' });
    assert.equal(dropped.status, 202);
    const afterDrop = await call(ts.base, 'GET', '/tables/orders');
    assert.deepEqual(asRecord(asRecord(assertEnvelope(afterDrop).results).table).indexes, ['g1']);
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'DROP_INDEX', tableName: 'orders', indexName: 'g2' }), 400, 'E_VALIDATION_FAILED');

    await call(ts.base, 'PUT', '/tables/orders/items/a', { n: 1 });
    await call(ts.base, 'PUT', '/tables/orders/items/b', { n: 2 });
    await call(ts.base, 'DELETE', '/tables/orders/items/a');
    const lsnAfterWrites = ts.server.engine.lsn;
    const backfill = await call(ts.base, 'POST', '/jobs', { kind: 'ANALYTICS_BACKFILL', tableName: 'orders' });
    assert.equal(backfill.status, 202);
    const job = asRecord(asRecord(assertEnvelope(await call(ts.base, 'GET', backfill.headers.get('location')!)).results).job);
    assert.deepEqual(job.result, {
      table: 'orders',
      scanned: 1,
      matched: 1,
      fromLsn: 0,
      toLsn: lsnAfterWrites + 1,
    });
    const ranged = await call(ts.base, 'POST', '/jobs', { kind: 'ANALYTICS_BACKFILL', tableName: 'orders', fromLsn: 1, toLsn: 2 });
    const rangedJob = asRecord(asRecord(assertEnvelope(await call(ts.base, 'GET', ranged.headers.get('location')!)).results).job);
    assert.equal(asRecord(rangedJob.result).matched, 0);

    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'ANALYTICS_BACKFILL', tableName: 'orders', extra: 1 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'ANALYTICS_BACKFILL', tableName: 4 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'ANALYTICS_BACKFILL', tableName: 'orders', fromLsn: -1 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'ANALYTICS_BACKFILL', tableName: 'orders', toLsn: 'x' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'ANALYTICS_BACKFILL', tableName: 'orders', fromLsn: 9, toLsn: 2 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'ANALYTICS_BACKFILL', tableName: 'missing' }), 404, 'E_TABLE_NOT_FOUND');
  } finally {
    await ts.close();
  }
});

test('PATCH /tables/{table} updates declarative policy and schedules backfill', async () => {
  const ts = await start();
  try {
    await call(ts.base, 'POST', '/tables', { tableName: 'orders', key: { partitionKey: 'pk', sortKey: 'sk' } });
    const capacity = await call(ts.base, 'POST', '/tables', {
      tableName: 'capacity',
      key: { partitionKey: 'pk' },
      billingMode: 'PROVISIONED',
      rcu: 5,
      wcu: 7,
      lifecycleRule: { tierAfterSeconds: 10 },
    });
    assert.equal(capacity.status, 202);
    const capacityTable = asRecord(asRecord(assertEnvelope(await call(ts.base, 'GET', '/tables/capacity')).results).table);
    assert.equal(capacityTable.billingMode, 'PROVISIONED');
    assert.equal(capacityTable.rcu, 5);
    assert.equal(capacityTable.wcu, 7);
    assert.deepEqual(capacityTable.lifecycleRule, { tierAfterSeconds: 10 });
    for (const bad of [
      { billingMode: 'HOURLY' },
      { rcu: -1 },
      { wcu: 'lots' },
      { lifecycleRule: { bad: true } },
      { analyticsPolicy: 'x' },
      { analyticsPolicy: { bad: 'x' } },
      { analyticsPolicy: { sql: '1bad' } },
    ]) {
      assertProblem(
        await call(ts.base, 'POST', '/tables', { tableName: 'bad_capacity', key: { partitionKey: 'pk' }, ...bad }),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    await call(ts.base, 'POST', '/tables/orders/items', {
      items: [
        { key: { partitionKey: 'p', sortKey: '1' }, value: { n: 1 } },
        { key: { partitionKey: 'p', sortKey: '2' }, value: { n: 2 } },
      ],
    });
    await call(ts.base, 'DELETE', '/tables/orders/items/p?sortKey=1');

    assertProblem(await call(ts.base, 'PATCH', '/tables/orders'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'PATCH', '/tables/orders', []), 400, 'E_VALIDATION_FAILED');
    for (const bad of [
      { unknown: 1 },
      { waitFor: 'yes', indexes: ['g1'] },
      { analyticsPolicy: 'x' },
      { analyticsPolicy: {} },
      { analyticsPolicy: { bad: 'x' } },
      { analyticsPolicy: { sql: '1bad' } },
      { analyticsPolicy: { sql: 12 } },
      { indexes: 'x' },
      { indexes: ['1bad'] },
      { indexes: ['dup', 'dup'] },
      { lifecycleRule: 'x' },
      { lifecycleRule: {} },
      { lifecycleRule: { tierAfterSeconds: 1, extra: true } },
      { lifecycleRule: { tierAfterSeconds: -1 } },
      { lifecycleRule: { archiveRetentionSeconds: 'x' } },
      { lifecycleRule: { hotOnly: 'yes' } },
      { backfill: false },
      { backfill: 5 },
      { backfill: { fromLsn: 1, extra: 2 } },
      { backfill: { fromLsn: -1 } },
      { backfill: { toLsn: -1 } },
      { backfill: { fromLsn: 5, toLsn: 1 } },
      {},
    ]) {
      assertProblem(await call(ts.base, 'PATCH', '/tables/orders', bad), 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(await call(ts.base, 'PATCH', '/tables/orders?x=1', { indexes: ['g1'] }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'PATCH', '/tables/missing', { indexes: ['g1'] }), 404, 'E_TABLE_NOT_FOUND');

    const updated = await call(ts.base, 'PATCH', '/tables/orders', {
      analyticsPolicy: { sql: 'orders_sql' },
      indexes: ['g1', 'g2'],
      lifecycleRule: { tierAfterSeconds: 30, archiveRetentionSeconds: 60, hotOnly: true, complianceDelete: false, sidecarEnabled: true },
    });
    assert.equal(updated.status, 200);
    const table = asRecord(asRecord(assertEnvelope(updated).results).table);
    assert.deepEqual(table.analyticsPolicy, { sql: 'orders_sql' });
    assert.deepEqual(table.indexes, ['g1', 'g2']);
    assert.deepEqual(table.lifecycleRule, {
      tierAfterSeconds: 30,
      archiveRetentionSeconds: 60,
      hotOnly: true,
      complianceDelete: false,
      sidecarEnabled: true,
    });

    assertProblem(
      await call(ts.base, 'PATCH', '/tables/orders', { analyticsPolicy: { sql: 'orders_sql' }, indexes: ['g1', 'g2'] }),
      400,
      'E_VALIDATION_FAILED',
    );
    const merged = await call(ts.base, 'PATCH', '/tables/orders', { analyticsPolicy: { sql: null, cypher: 'graph' } });
    assert.deepEqual(asRecord(asRecord(assertEnvelope(merged).results).table).analyticsPolicy, { cypher: 'graph' });
    const droppedPolicy = await call(ts.base, 'PATCH', '/tables/orders', { analyticsPolicy: { cypher: null } });
    assert.deepEqual(asRecord(asRecord(assertEnvelope(droppedPolicy).results).table).analyticsPolicy, {});
    const narrowed = await call(ts.base, 'PATCH', '/tables/orders', { indexes: ['g2'], lifecycleRule: null });
    const narrowedTable = asRecord(asRecord(assertEnvelope(narrowed).results).table);
    assert.deepEqual(narrowedTable.indexes, ['g2']);
    assert.equal('lifecycleRule' in narrowedTable, false);

    const backfillOnly = await call(ts.base, 'PATCH', '/tables/orders', { backfill: true });
    assert.equal(backfillOnly.status, 202);
    const backfillJob = asRecord(asRecord(assertEnvelope(await call(ts.base, 'GET', backfillOnly.headers.get('location')!)).results).job);
    assert.equal(backfillJob.kind, 'ANALYTICS_BACKFILL');
    assert.equal(asRecord(backfillJob.result).scanned, 1);
    assert.equal(asRecord(backfillJob.result).matched, 1);

    const waited = await call(
      ts.base,
      'PATCH',
      '/tables/orders',
      { analyticsPolicy: { cypher: 'graph2' }, backfill: { fromLsn: 0, toLsn: 2 }, waitFor: true },
      { 'Idempotency-Key': 'patch-wait' },
    );
    assert.equal(waited.status, 200);
    const waitedJob = asRecord(asRecord(assertEnvelope(waited).results).job);
    assert.equal(asRecord(waitedJob.result).toLsn, 2);
    const replay = await call(
      ts.base,
      'PATCH',
      '/tables/orders',
      { analyticsPolicy: { cypher: 'graph2' }, backfill: { fromLsn: 0, toLsn: 2 }, waitFor: true },
      { 'Idempotency-Key': 'patch-wait' },
    );
    assert.equal(replay.status, 200);
    assert.equal(asRecord(assertEnvelope(replay).checks).idempotentDuplicate, true);
  } finally {
    await ts.close();
  }
});

test('job listing paginates, filters and reports terminal cancellation', async () => {
  const ts = await start();
  try {
    for (const name of ['t1', 't2', 't3']) {
      await call(ts.base, 'POST', '/tables', { tableName: name, key: { partitionKey: 'pk' } });
    }
    const all = await call(ts.base, 'GET', '/jobs');
    assert.equal(all.status, 200);
    assert.equal((asRecord(assertEnvelope(all).results).jobs as unknown[]).length, 3);

    const listPage1 = await call(ts.base, 'GET', '/jobs?limit=2');
    const listBody1 = assertEnvelope(listPage1);
    const cursor = asRecord(listBody1.results).nextCursor;
    assert.equal(typeof cursor, 'string');
    assert.match(listPage1.headers.get('link') ?? '', /rel="next"/);
    const listPage2 = await call(ts.base, 'GET', `/jobs?limit=2&cursor=${encodeURIComponent(cursor as string)}`);
    const listBody2 = assertEnvelope(listPage2);
    assert.equal((asRecord(listBody2.results).jobs as unknown[]).length, 1);
    assert.equal(asRecord(listBody2.results).nextCursor, null);

    const filtered = await call(ts.base, 'GET', '/jobs?state=SUCCEEDED&kind=CREATE_TABLE&limit=2');
    assert.equal((asRecord(assertEnvelope(filtered).results).jobs as unknown[]).length, 2);

    const epoch = ts.server.engine.epoch;
    const queued = await call(ts.base, 'GET', '/jobs?state=QUEUED');
    assert.equal(queued.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(queued).results).jobs, []);
    assertProblem(await call(ts.base, 'GET', '/jobs?state=BOGUS'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/jobs?kind=BOGUS'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/jobs?cursor=bad'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/jobs?cursor=abc'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', `/jobs?cursor=${forkCursor({ v: 1, epoch: 'other', afterLsn: 0 })}`), 409, 'E_EPOCH_FENCED');
    assertProblem(await call(ts.base, 'GET', `/jobs?cursor=${forkCursor({ v: 1, epoch })}`), 400, 'E_VALIDATION_FAILED');
    const validCursor = forkCursor({ v: 1, epoch, afterLsn: 1 });
    const resumed = await call(ts.base, 'GET', `/jobs?cursor=${validCursor}`);
    assert.equal((asRecord(assertEnvelope(resumed).results).jobs as unknown[]).length, 2);
    assertProblem(await call(ts.base, 'GET', '/jobs?limit=abc'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/jobs?x=1'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/jobs/job-1?x=1'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/jobs/missing'), 404, 'E_JOB_NOT_FOUND');

    const cancelled = assertProblem(await call(ts.base, 'DELETE', '/jobs/job-1'), 409, 'E_JOB_TERMINAL');
    assert.deepEqual(cancelled.context, { jobId: 'job-1', state: 'SUCCEEDED' });
    assertProblem(await call(ts.base, 'DELETE', '/jobs/missing'), 404, 'E_JOB_NOT_FOUND');
    assertProblem(await call(ts.base, 'DELETE', '/jobs/job-1?x=1'), 400, 'E_VALIDATION_FAILED');
  } finally {
    await ts.close();
  }
});

test('WAL replay restores jobs, views, table policies and transactions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-replay-'));
  try {
    const first = Engine.open({
      dataDir: dir,
      fsync: false,
      limits: { maxItemBytes: 4096, maxBatchItems: 100, defaultPageSize: 10, maxPageSize: 100 },
    });
    first.createTableJob({ tableName: 'orders', key: { partitionKey: 'pk' } }, 'acme');
    first.createJob({ kind: 'CREATE_INDEX', tableName: 'orders', indexName: 'g1' }, 'acme');
    first.createView({ name: 'orders_sql', lang: 'sql', columns: { id: 'INT64' } });
    first.updateTable('orders', { analyticsPolicy: { sql: 'orders_sql' }, lifecycleRule: { hotOnly: true } }, 'acme');
    const tx = first.transact(
      {
        operations: [
          { table: 'orders', op: 'PUT', key: { partitionKey: 'p1' }, value: { total: 5 } },
          { table: 'orders', op: 'PUT', key: { partitionKey: 'p2' }, value: { total: 6 } },
          { table: 'orders', op: 'DELETE', key: { partitionKey: 'p2' } },
        ],
      },
      undefined,
      'acme',
    );
    assert.equal(tx.result.entriesChanged, 3);
    first.close();

    const reopened = Engine.open({
      dataDir: dir,
      fsync: false,
      limits: { maxItemBytes: 4096, maxBatchItems: 100, defaultPageSize: 10, maxPageSize: 100 },
    });
    try {
      assert.equal(reopened.jobCount, 2);
      assert.equal(reopened.viewCount, 1);
      assert.equal(reopened.getJob('job-1', 'acme').kind, 'CREATE_TABLE');
      assert.equal(reopened.getView('orders_sql').lang, 'sql');
      const table = reopened.getTable('orders', 'acme');
      assert.deepEqual(table.indexes, ['g1']);
      assert.deepEqual(table.analyticsPolicy, { sql: 'orders_sql' });
      assert.deepEqual(table.lifecycleRule, { hotOnly: true });
      assert.deepEqual(reopened.getItem('orders', { partitionKey: 'p1' }, 'acme')?.value, { total: 5 });
      assert.equal(reopened.getItem('orders', { partitionKey: 'p2' }, 'acme'), null);
      assert.equal(
        reopened.transact(
          { operations: [{ table: 'orders', op: 'DELETE', key: { partitionKey: 'p1' } }] },
          undefined,
          'acme',
        ).result.entriesChanged,
        1,
      );
      assert.throws(() => reopened.getTable('orders'), { code: 'E_TABLE_NOT_FOUND' });
      assert.throws(() => reopened.getJob('job-1'), { code: 'E_JOB_NOT_FOUND' });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WAL replay rejects an update referencing an unknown table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-bad-wal-'));
  try {
    writeFileSync(join(dir, 'meta.json'), `${JSON.stringify({ formatVersion: 1, epoch: 'epoch-1' })}\n`, 'utf8');
    const record = {
      lsn: 1,
      epoch: 'epoch-1',
      mutations: [
        {
          type: 'UPDATE_TABLE',
          table: {
            name: 'ghost',
            key: { partitionKey: 'pk' },
            indexes: [],
            analyticsPolicy: {},
            createdAtLsn: 1,
          },
        },
      ],
    };
    writeFileSync(join(dir, 'wal.log'), encodeFrame(record));
    assert.throws(() => Engine.open({
      dataDir: dir,
      fsync: false,
      limits: { maxItemBytes: 4096, maxBatchItems: 100, defaultPageSize: 10, maxPageSize: 100 },
    }), /WAL update references unknown table ghost/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
