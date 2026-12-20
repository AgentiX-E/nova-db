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

async function start(overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-control-'));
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
  return { status: response.status, headers: response.headers, json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertEnvelope(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  assert.deepEqual(Object.keys(result.json).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  assert.equal(result.json.status, undefined);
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

test('views register immutably, page, resolve usage and refuse referenced deletion', async () => {
  const ts = await start();
  try {
    const sql = { name: 'orders_sql', lang: 'sql', columns: { id: 'INT64'} };
    const created = await call(ts.base, 'POST', '/views', sql, { 'Idempotency-Key': 'view-1' });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('location'), '/views/orders_sql');
    const createdBody = assertEnvelope(created);
    const results = asRecord(createdBody.results);
    assert.equal(results.name, 'orders_sql');
    assert.equal(results.lang, 'sql');
    assert.equal(results.state, 'ACTIVE');
    assert.match(String(results.digest), /^[0-9a-f]{64}$/);
    assert.equal(asRecord(createdBody.checks).idempotentDuplicate, false);

    const same = await call(ts.base, 'POST', '/views', sql);
    assert.equal(same.status, 201);
    assert.equal(asRecord(assertEnvelope(same).checks).idempotentDuplicate, true);
    const conflicting = assertProblem(
      await call(ts.base, 'POST', '/views', { name: 'orders_sql', lang: 'sql', columns: { id: 'STRING' } }),
      409,
      'E_VIEW_ALREADY_EXISTS',
    );
    assert.deepEqual(conflicting.context, { name: 'orders_sql' });
    assertProblem(await call(ts.base, 'POST', '/views', { name: 'bad', lang: 'json' }), 400, 'E_VALIDATION_FAILED');

    await call(ts.base, 'POST', '/views', { name: 'graph_view', lang: 'cypher', nodes: [{ label: 'N', columns: { id: 'STRING' } }] });
    await call(ts.base, 'POST', '/views', { name: 'a_view', lang: 'sql', columns: { id: 'INT64' } });

    const listed = await call(ts.base, 'GET', '/views');
    assert.equal(listed.status, 200);
    assert.equal((asRecord(assertEnvelope(listed).results).views as unknown[]).length, 3);
    const page1 = await call(ts.base, 'GET', '/views?limit=2');
    const cursor = asRecord(assertEnvelope(page1).results).nextCursor;
    assert.equal(typeof cursor, 'string');
    assert.match(page1.headers.get('link') ?? '', /rel="next"/);
    const page2 = await call(ts.base, 'GET', `/views?limit=2&cursor=${encodeURIComponent(cursor as string)}`);
    assert.equal((asRecord(assertEnvelope(page2).results).views as unknown[]).length, 1);
    assertProblem(await call(ts.base, 'GET', '/views?cursor=bad'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/views?cursor=abc'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', `/views?cursor=${forkCursor({ v: 1, epoch: 'other', after: 'a' })}`), 409, 'E_EPOCH_FENCED');
    assertProblem(await call(ts.base, 'GET', `/views?cursor=${forkCursor({ v: 1, epoch: ts.server.engine.epoch })}`), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/views?limit=abc'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/views?bogus=1'), 400, 'E_VALIDATION_FAILED');

    const one = await call(ts.base, 'GET', '/views/orders_sql');
    assert.equal(one.status, 200);
    const view = asRecord(asRecord(assertEnvelope(one).results).view);
    assert.deepEqual(view.declaration, { columns: { id: 'INT64' } });
    assert.deepEqual(view.usedBy, []);
    assertProblem(await call(ts.base, 'GET', '/views/missing'), 404, 'E_VIEW_NOT_FOUND');
    assertProblem(await call(ts.base, 'GET', '/views/orders_sql?x=1'), 400, 'E_VALIDATION_FAILED');

    await call(ts.base, 'POST', '/tables', {
      tableName: 'orders',
      key: { partitionKey: 'pk' },
      analyticsPolicy: { sql: 'orders_sql', cypher: 'graph_view' },
    });
    const used = asRecord(asRecord(assertEnvelope(await call(ts.base, 'GET', '/views/orders_sql')).results).view);
    assert.deepEqual(used.usedBy, [{ table: 'orders', field: 'analyticsPolicy.sql' }]);
    const referenced = assertProblem(await call(ts.base, 'DELETE', '/views/orders_sql'), 409, 'E_VIEW_REFERENCED');
    assert.deepEqual(asRecord(referenced.context).usedBy, [{ table: 'orders', field: 'analyticsPolicy.sql' }]);
    assertProblem(await call(ts.base, 'DELETE', '/views/missing'), 404, 'E_VIEW_NOT_FOUND');

    await call(ts.base, 'PATCH', '/tables/orders', { analyticsPolicy: { sql: null } });
    const stillUsed = asRecord(asRecord(assertEnvelope(await call(ts.base, 'GET', '/views/graph_view')).results).view);
    assert.deepEqual(stillUsed.usedBy, [{ table: 'orders', field: 'analyticsPolicy.cypher' }]);
    const removed = await call(ts.base, 'DELETE', '/views/orders_sql');
    assert.equal(removed.status, 204);
    assertProblem(await call(ts.base, 'GET', '/views/orders_sql'), 404, 'E_VIEW_NOT_FOUND');
    assertProblem(await call(ts.base, 'DELETE', '/views/orders_sql'), 404, 'E_VIEW_NOT_FOUND');
    assertProblem(await call(ts.base, 'DELETE', '/views/orders_sql?x=1'), 400, 'E_VALIDATION_FAILED');
  } finally {
    await ts.close();
  }
});

test('cross-group transaction commits atomically on the single local group', async () => {
  const ts = await start();
  try {
    await call(ts.base, 'POST', '/tables', { tableName: 'a', key: { partitionKey: 'pk' } });
    await call(ts.base, 'POST', '/tables', { tableName: 'b', key: { partitionKey: 'pk', sortKey: 'sk' } });

    const body = {
      groups: ['1'],
      operations: [
        { table: 'a', op: 'PUT', key: { partitionKey: 'p1' }, value: { n: 1 } },
        { table: 'a', op: 'PUT', key: { partitionKey: 'p1' }, value: { n: 2 } },
        { table: 'a', op: 'DELETE', key: { partitionKey: 'p1' } },
        { table: 'a', op: 'DELETE', key: { partitionKey: 'missing' } },
        { table: 'b', op: 'PUT', key: { partitionKey: 'p', sortKey: '1' }, value: { m: 1 } },
        { table: 'b', op: 'DELETE', key: { partitionKey: 'p', sortKey: '1' } },
        { table: 'b', op: 'DELETE', key: { partitionKey: 'p', sortKey: '1' } },
      ],
    };
    const committed = await call(ts.base, 'POST', '/transactions', body, { 'Idempotency-Key': 'tx-1' });
    assert.equal(committed.status, 200);
    const committedBody = assertEnvelope(committed);
    assert.equal(asRecord(committedBody.checks).readBarrier, 'READ_INDEX');
    assert.deepEqual(committedBody.results, {
      state: 'COMMITTED',
      prepared: { '1': 'OK' },
      entriesChanged: 5,
    });
    const applied = committedBody.applied;
    const replay = await call(ts.base, 'POST', '/transactions', body, { 'Idempotency-Key': 'tx-1' });
    assert.equal(asRecord(assertEnvelope(replay).checks).idempotentDuplicate, true);
    assert.equal(assertEnvelope(replay).applied, applied);

    assertProblem(await call(ts.base, 'GET', '/tables/a/items/p1'), 404, 'E_ITEM_NOT_FOUND');
    assertProblem(await call(ts.base, 'GET', '/tables/b/items/p?sortKey=1'), 404, 'E_ITEM_NOT_FOUND');

    const noop = await call(ts.base, 'POST', '/transactions', {
      operations: [{ table: 'a', op: 'DELETE', key: { partitionKey: 'p1' } }],
    });
    assert.equal(noop.status, 200);
    assert.equal(asRecord(assertEnvelope(noop).results).entriesChanged, 0);

    assertProblem(await call(ts.base, 'POST', '/transactions'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/transactions', {}), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/transactions', { operations: 'x' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/transactions', { operations: [] }), 400, 'E_VALIDATION_FAILED');
    assertProblem(
      await call(ts.base, 'POST', '/transactions', { operations: [{ table: 'a', op: 'DELETE', key: { partitionKey: 'x' } }], extra: 1 }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/transactions', { groups: 'x', operations: [{ table: 'a', op: 'DELETE', key: { partitionKey: 'x' } }] }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/transactions', { groups: [1], operations: [{ table: 'a', op: 'DELETE', key: { partitionKey: 'x' } }] }),
      400,
      'E_VALIDATION_FAILED',
    );
    const disabled = assertProblem(
      await call(ts.base, 'POST', '/transactions', { groups: ['2'], operations: [{ table: 'a', op: 'DELETE', key: { partitionKey: 'x' } }] }),
      409,
      'E_CROSS_GROUP_ATOMIC_DISABLED',
    );
    assert.deepEqual(disabled.context, { groups: ['2'] });
    assertProblem(
      await call(ts.base, 'POST', '/transactions', {
        groups: ['1', '2'],
        operations: [{ table: 'a', op: 'DELETE', key: { partitionKey: 'x' } }],
      }),
      409,
      'E_CROSS_GROUP_ATOMIC_DISABLED',
    );
    for (const bad of [
      'op',
      { table: 'a', op: 'PUT', key: { partitionKey: 'p' }, value: { n: 1 }, extra: 1 },
      { table: 4, op: 'PUT', key: { partitionKey: 'p' }, value: { n: 1 } },
      { table: 'a', op: 'PATCH', key: { partitionKey: 'p' }, value: { n: 1 } },
      { table: 'a', op: 'DELETE', key: { partitionKey: 'p' }, value: { n: 1 } },
      { table: 'a', op: 'PUT', key: { partitionKey: 'p' } },
      { table: 'b', op: 'PUT', key: { partitionKey: 'p' }, value: { n: 1 } },
    ]) {
      assertProblem(await call(ts.base, 'POST', '/transactions', { operations: [bad] }), 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(
      await call(ts.base, 'POST', '/transactions', { operations: [{ table: 'missing', op: 'PUT', key: { partitionKey: 'p' }, value: 1 }] }),
      404,
      'E_TABLE_NOT_FOUND',
    );
  } finally {
    await ts.close();
  }
});

test('transactions enforce the configured batch bound', async () => {
  const ts = await start({ limits: { maxBatchItems: 2 } });
  try {
    await call(ts.base, 'POST', '/tables', { tableName: 'a', key: { partitionKey: 'pk' } });
    const operations = [
      { table: 'a', op: 'PUT', key: { partitionKey: 'p1' }, value: 1 },
      { table: 'a', op: 'PUT', key: { partitionKey: 'p2' }, value: 2 },
      { table: 'a', op: 'PUT', key: { partitionKey: 'p3' }, value: 3 },
    ];
    assertProblem(await call(ts.base, 'POST', '/transactions', { operations }), 400, 'E_VALIDATION_FAILED');
  } finally {
    await ts.close();
  }
});

test('read barriers and the cluster snapshot expose honest single-node state', async () => {
  const ts = await start();
  try {
    await call(ts.base, 'POST', '/tables', { tableName: 't', key: { partitionKey: 'pk' } });
    await call(ts.base, 'POST', '/views', { name: 'v_sql', lang: 'sql', columns: { id: 'INT64' } });

    const barrier = await call(ts.base, 'POST', '/barriers');
    assert.equal(barrier.status, 201);
    const barrierBody = assertEnvelope(barrier);
    assert.equal(asRecord(barrierBody.checks).readBarrier, 'READ_INDEX');
    assert.deepEqual(barrierBody.results, {
      barrierId: `barrier-${ts.server.engine.lsn}`,
      readBarrier: 'READ_INDEX',
      consistencyLevel: 'STRONG',
      lsn: ts.server.engine.lsn,
      epoch: ts.server.engine.epoch,
    });
    const eventual = await call(ts.base, 'POST', '/barriers', { consistencyLevel: 'EVENTUAL' });
    assert.equal(asRecord(assertEnvelope(eventual).results).consistencyLevel, 'EVENTUAL');
    assertProblem(await call(ts.base, 'POST', '/barriers', { consistencyLevel: 'WEAK' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/barriers', { extra: 1 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/barriers', []), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/barriers?x=1'), 400, 'E_VALIDATION_FAILED');

    const plain = await call(ts.base, 'GET', '/cluster');
    assert.equal(plain.status, 200);
    const cluster = asRecord(asRecord(assertEnvelope(plain).results).cluster);
    assert.equal(cluster.mode, 'single-node');
    assert.equal(cluster.nodeId, 'node-1');
    assert.equal(cluster.lsn, ts.server.engine.lsn);
    assert.deepEqual(cluster.groups, [
      { groupId: '1', leaderId: 'node-1', term: 1, commitIndex: ts.server.engine.lsn, replicas: 1 },
    ]);
    assert.deepEqual(cluster.nodes, [{ nodeId: 'node-1', role: 'leader', appliedIndex: ts.server.engine.lsn }]);
    assert.equal('capacity' in cluster, false);

    const full = await call(ts.base, 'GET', '/cluster?include=all');
    const fullCluster = asRecord(asRecord(assertEnvelope(full).results).cluster);
    assert.deepEqual(fullCluster.balance, { skew: 0, equal: true });
    assert.deepEqual(fullCluster.pools, { readSlots: 126, min: 1, max: 1 });
    assert.equal((asRecord(fullCluster.manifests).items as unknown[]).length, 1);
    assert.equal(
      asRecord((asRecord(fullCluster.manifests).items as unknown[])[0]).kind,
      'TABLE_MANIFEST',
    );
    assert.deepEqual(fullCluster.views, { count: 1 });
    assert.deepEqual(fullCluster.jobs, { count: 1 });
    assert.deepEqual(fullCluster.federation, {
      allow: [],
      timeoutMs: null,
      quotaPerMinute: null,
      remoteKnowsLocalWatermark: false,
    });
    assert.deepEqual(fullCluster.dl, { items: [] });
    assert.deepEqual(fullCluster.drift, { drifts: [] });
    assert.deepEqual(fullCluster.capacity, {
      tables: 1,
      views: 1,
      jobs: 1,
      walBytes: ts.server.engine.walBytes,
    });

    const subset = await call(ts.base, 'GET', '/cluster?include=topology,balance&include=pools');
    const subsetCluster = asRecord(asRecord(assertEnvelope(subset).results).cluster);
    assert.ok(subsetCluster.balance !== undefined);
    assert.ok(subsetCluster.pools !== undefined);
    assert.equal('capacity' in subsetCluster, false);
    assertProblem(await call(ts.base, 'GET', '/cluster?include='), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/cluster?include=bogus'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/cluster?include=all,bogus'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/cluster?x=1'), 400, 'E_VALIDATION_FAILED');
  } finally {
    await ts.close();
  }
});

test('cluster actions mirror barrier, transaction and shutdown endpoints', async () => {
  const ts = await start();
  try {
    await call(ts.base, 'POST', '/tables', { tableName: 'a', key: { partitionKey: 'pk' } });

    const barrier = await call(ts.base, 'POST', '/cluster', { kind: 'READ_BARRIER', consistencyLevel: 'READ_YOUR_WRITES' });
    assert.equal(barrier.status, 201);
    assert.equal(asRecord(assertEnvelope(barrier).results).consistencyLevel, 'READ_YOUR_WRITES');
    assertProblem(await call(ts.base, 'POST', '/cluster', { kind: 'READ_BARRIER', extra: 1 }), 400, 'E_VALIDATION_FAILED');

    const tx = await call(ts.base, 'POST', '/cluster', {
      kind: 'CROSS_GROUP_TX',
      operations: [{ table: 'a', op: 'PUT', key: { partitionKey: 'p' }, value: { n: 1 } }],
    });
    assert.equal(tx.status, 200);
    assert.equal(asRecord(assertEnvelope(tx).results).state, 'COMMITTED');
    assertProblem(
      await call(ts.base, 'POST', '/cluster', { kind: 'CROSS_GROUP_TX', operations: [] }),
      400,
      'E_VALIDATION_FAILED',
    );

    assertProblem(await call(ts.base, 'POST', '/cluster'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/cluster', { kind: 'NOPE' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/cluster', { kind: 'SHUTDOWN', drain: 'yes' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/cluster', { kind: 'SHUTDOWN', extra: 1 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/cluster?x=1', { kind: 'READ_BARRIER' }), 400, 'E_VALIDATION_FAILED');

    const shutdown = await call(ts.base, 'POST', '/cluster', { kind: 'SHUTDOWN', drain: true });
    assert.equal(shutdown.status, 204);
    await ts.server.close();
    await assert.rejects(() => fetch(`${ts.base}/capabilities`));
    await ts.server.close();
  } finally {
    rmSync(ts.dir, { recursive: true, force: true });
  }
});

test('DELETE /runtime drains gracefully and closes idempotently', async () => {
  const ts = await start();
  try {
    assertProblem(await call(ts.base, 'DELETE', '/runtime?x=1'), 400, 'E_VALIDATION_FAILED');
    const res = await call(ts.base, 'DELETE', '/runtime');
    assert.equal(res.status, 204);
    assert.equal(res.json, null);
    await ts.server.close();
    await assert.rejects(() => fetch(`${ts.base}/capabilities`));
    await ts.server.close();
  } finally {
    rmSync(ts.dir, { recursive: true, force: true });
  }
});
