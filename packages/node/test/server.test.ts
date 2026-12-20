import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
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
  text: string;
}

async function start(overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-http-'));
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
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, headers: response.headers, json, text };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertEnvelope(result: HttpResult): Record<string, unknown> {
  const body = asRecord(result.json);
  assert.deepEqual(Object.keys(body).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  const checks = asRecord(body.checks);
  assert.equal(checks.engineWriteDelta, 0);
  assert.equal(typeof checks.idempotentDuplicate, 'boolean');
  const explain = asRecord(body.explain);
  assert.equal(explain.via, 'node');
  return body;
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  const body = asRecord(result.json);
  assert.equal(body.code, code);
  assert.equal(body.engineWriteDelta, 0);
  assert.equal(body.retryable, status >= 500);
  return body;
}

test('capabilities, table lifecycle, envelope and problem contracts', async () => {
  const ts = await start();
  try {
    const cap = await call(ts.base, 'GET', '/capabilities');
    assert.equal(cap.status, 200);
    const capBody = assertEnvelope(cap);
    assert.equal(capBody.applied, 0);
    const capResults = asRecord(capBody.results);
    assert.equal(capResults.profile, 'core');
    assert.ok(Array.isArray(capResults.capabilities));
    assert.ok(asRecord(capBody.checks).capabilities instanceof Array);
    assert.match(cap.headers.get('content-type') ?? '', /^application\/json/);

    const createBody = {
      tableName: 'orders',
      key: { partitionKey: 'pk', sortKey: 'sk' },
      indexes: ['g1'],
      analyticsPolicy: { sql: 'orders_sql' },
    };
    const created = await call(ts.base, 'POST', '/tables', createBody, { 'Idempotency-Key': 'create-1' });
    assert.equal(created.status, 202);
    assert.equal(created.headers.get('location'), '/jobs/job-1');
    const createdBody = assertEnvelope(created);
    assert.equal(createdBody.applied, 1);
    assert.equal(asRecord(createdBody.checks).idempotentDuplicate, false);
    assert.deepEqual(createdBody.results, { jobId: 'job-1', state: 'SUCCEEDED', kind: 'CREATE_TABLE' });

    const job = await call(ts.base, 'GET', '/jobs/job-1');
    assert.equal(job.status, 200);
    const jobRecord = asRecord(asRecord(assertEnvelope(job).results).job);
    assert.equal(jobRecord.kind, 'CREATE_TABLE');
    assert.equal(jobRecord.state, 'SUCCEEDED');
    assert.equal(jobRecord.tenant, 'default');
    assert.equal(jobRecord.bodyInLog, false);
    assert.deepEqual(jobRecord.audit, [
      { atLsn: 1, action: 'ACCEPTED' },
      { atLsn: 1, action: 'SUCCEEDED' },
    ]);

    const described = await call(ts.base, 'GET', '/tables/orders');
    const table = asRecord(asRecord(assertEnvelope(described).results).table);
    assert.equal(table.tableName, 'orders');
    assert.equal(table.state, 'ACTIVE');
    assert.equal(asRecord(table.key).sortKey, 'sk');
    assert.deepEqual(table.links, { items: '/tables/orders/items' });

    const duplicate = await call(ts.base, 'POST', '/tables', createBody, { 'Idempotency-Key': 'create-1' });
    assert.equal(duplicate.status, 202);
    const duplicateBody = assertEnvelope(duplicate);
    assert.equal(duplicateBody.applied, 1);
    assert.equal(asRecord(duplicateBody.checks).idempotentDuplicate, true);

    const conflict = await call(
      ts.base,
      'POST',
      '/tables',
      { ...createBody, tableName: 'other' },
      { 'Idempotency-Key': 'create-1' },
    );
    const conflictBody = assertProblem(conflict, 409, 'E_IDEMPOTENCY_CONFLICT');
    assert.equal(conflictBody.type, 'urn:novadb:error:E_IDEMPOTENCY_CONFLICT');

    assertProblem(await call(ts.base, 'POST', '/tables', { ...createBody, extra: 1 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(
      await call(ts.base, 'POST', '/tables', { tableName: '1bad', key: { partitionKey: 'pk' } }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(await call(ts.base, 'POST', '/tables', []), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/tables', '{bad'), 400, 'E_BAD_JSON');
    assertProblem(await call(ts.base, 'POST', '/tables'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/tables', createBody), 409, 'E_TABLE_ALREADY_EXISTS');
    assertProblem(
      await call(ts.base, 'POST', '/tables', createBody, { 'Idempotency-Key': 'k'.repeat(129) }),
      400,
      'E_VALIDATION_FAILED',
    );

    const simple = await call(ts.base, 'POST', '/tables', { tableName: 'simple', key: { partitionKey: 'id' } });
    assert.equal(simple.status, 202);

    const list = await call(ts.base, 'GET', '/tables');
    assert.equal(list.status, 200);
    const listBody = assertEnvelope(list);
    assert.equal(asRecord(listBody.results).nextCursor, null);
    assert.equal((asRecord(listBody.results).tables as unknown[]).length, 2);

    const page1 = await call(ts.base, 'GET', '/tables?limit=1');
    const page1Body = assertEnvelope(page1);
    const cursor = asRecord(page1Body.results).nextCursor;
    assert.equal(typeof cursor, 'string');
    assert.match(page1.headers.get('link') ?? '', /rel="next"/);
    const page2 = await call(ts.base, 'GET', `/tables?limit=1&cursor=${encodeURIComponent(cursor as string)}`);
    assert.equal((asRecord(assertEnvelope(page2).results).tables as unknown[]).length, 1);
    assertProblem(await call(ts.base, 'GET', '/tables?limit=abc'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/tables?bogus=1'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/tables?cursor=bad'), 400, 'E_VALIDATION_FAILED');

    const one = await call(ts.base, 'GET', '/tables/orders');
    assert.equal(one.status, 200);
    assert.equal(asRecord(asRecord(assertEnvelope(one).results).table).tableName, 'orders');
    const withAll = await call(ts.base, 'GET', '/tables/orders?include=all');
    const allTable = asRecord(asRecord(assertEnvelope(withAll).results).table);
    assert.equal(asRecord(allTable.diagnostics).tableName, 'orders');
    assertProblem(await call(ts.base, 'GET', '/tables/orders?include=bad'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/tables/orders?x=1'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/tables/missing'), 404, 'E_TABLE_NOT_FOUND');

    const diag = await call(ts.base, 'GET', '/tables/orders/diagnostics');
    assert.equal(diag.status, 200);
    const diagResults = asRecord(assertEnvelope(diag).results);
    assert.equal(diagResults.itemCount, 0);
    assert.equal(typeof diagResults.walBytes, 'number');
    assertProblem(await call(ts.base, 'GET', '/tables/missing/diagnostics'), 404, 'E_TABLE_NOT_FOUND');

    assertProblem(await call(ts.base, 'DELETE', '/tables'), 405, 'E_METHOD_NOT_ALLOWED');
    const notFound = await call(ts.base, 'GET', '/nope');
    const notFoundBody = assertProblem(notFound, 404, 'E_NOT_FOUND');
    assert.equal(notFoundBody.code, 'E_NOT_FOUND');
  } finally {
    await ts.close();
  }
});

test('item CRUD, conditional headers, idempotency and tenants', async () => {
  const ts = await start();
  try {
    await call(ts.base, 'POST', '/tables', {
      tableName: 'orders',
      key: { partitionKey: 'pk', sortKey: 'sk' },
    });
    await call(ts.base, 'POST', '/tables', { tableName: 'simple', key: { partitionKey: 'id' } });

    const path = '/tables/orders/items/a1?sortKey=s1';
    const put = await call(ts.base, 'PUT', path, { amount: 10 }, { 'Idempotency-Key': 'put-1' });
    assert.equal(put.status, 200);
    assert.equal(put.headers.get('etag'), '"v1"');
    const putBody = assertEnvelope(put);
    const item1 = asRecord(asRecord(putBody.results).item);
    assert.equal(item1.version, 1);
    assert.deepEqual(item1.value, { amount: 10 });

    const replay = await call(ts.base, 'PUT', path, { amount: 10 }, { 'Idempotency-Key': 'put-1' });
    assert.equal(replay.status, 200);
    const replayBody = assertEnvelope(replay);
    assert.equal(asRecord(replayBody.checks).idempotentDuplicate, true);
    assert.equal(replayBody.applied, putBody.applied);
    const conflict = await call(ts.base, 'PUT', path, { amount: 11 }, { 'Idempotency-Key': 'put-1' });
    assertProblem(conflict, 409, 'E_IDEMPOTENCY_CONFLICT');

    const tenantCreated = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'acme',
      displayName: 'Acme',
      quota: { concurrency: 16, rows: 100, bytes: 100_000 },
    });
    assert.equal(tenantCreated.status, 201);
    assertProblem(
      await call(ts.base, 'PUT', path, { amount: 10 }, {
        'Idempotency-Key': 'put-1',
        'X-Nova-Tenant': 'acme',
      }),
      404,
      'E_TABLE_NOT_FOUND',
    );
    const acmeTable = await call(ts.base, 'POST', '/tables', {
      tableName: 'orders',
      key: { partitionKey: 'pk', sortKey: 'sk' },
    }, { 'X-Nova-Tenant': 'acme' });
    assert.equal(acmeTable.status, 202);
    const tenantPut = await call(ts.base, 'PUT', path, { amount: 10 }, {
      'Idempotency-Key': 'put-1',
      'X-Nova-Tenant': 'acme',
    });
    assert.equal(tenantPut.status, 200);
    assert.equal(asRecord(assertEnvelope(tenantPut).checks).idempotentDuplicate, false);
    assert.equal(tenantPut.headers.get('etag'), '"v1"');
    const defaultRead = await call(ts.base, 'GET', path);
    const defaultItem = asRecord(asRecord(assertEnvelope(defaultRead).results).item);
    assert.equal(defaultItem.version, 1);
    assert.deepEqual(defaultItem.value, { amount: 10 });
    assertProblem(await call(ts.base, 'GET', '/capabilities', undefined, { 'X-Nova-Tenant': 'BAD' }), 400, 'E_VALIDATION_FAILED');

    const ifNone = await call(ts.base, 'PUT', path, { amount: 3 }, { 'If-None-Match': '*' });
    assertProblem(ifNone, 412, 'E_PRECONDITION_FAILED');
    assertProblem(await call(ts.base, 'PUT', path, { amount: 3 }, { 'If-Match': 'nope' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'PUT', path, { amount: 3 }, { 'If-None-Match': 'weak' }), 400, 'E_VALIDATION_FAILED');
    const ifMatch = await call(ts.base, 'PUT', path, { amount: 12 }, { 'If-Match': 'v1' });
    assert.equal(ifMatch.status, 200);
    assert.equal(ifMatch.headers.get('etag'), '"v2"');
    assertProblem(await call(ts.base, 'PUT', path, { amount: 12 }, { 'If-Match': '"v1"' }), 412, 'E_PRECONDITION_FAILED');

    assertProblem(await call(ts.base, 'PUT', '/tables/orders/items/a1', { amount: 1 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(
      await call(ts.base, 'PUT', '/tables/simple/items/a1?sortKey=s1', { amount: 1 }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(await call(ts.base, 'PUT', '/tables/orders/items/a1?sortKey=s1&x=1', { a: 1 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'PUT', '/tables/orders/items/a1?sortKey=s1'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'PUT', '/tables/missing/items/a?sortKey=s', { a: 1 }), 404, 'E_TABLE_NOT_FOUND');

    const got = await call(ts.base, 'GET', path);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('etag'), '"v2"');
    const gotItem = asRecord(asRecord(assertEnvelope(got).results).item);
    assert.deepEqual(gotItem.value, { amount: 12 });
    assertProblem(await call(ts.base, 'GET', '/tables/orders/items/missing?sortKey=x'), 404, 'E_ITEM_NOT_FOUND');

    const patched = await call(ts.base, 'PATCH', path, { amount: 7, note: 'x' }, { 'If-Match': '"v2"' });
    assert.equal(patched.status, 200);
    assert.equal(patched.headers.get('etag'), '"v3"');
    assert.deepEqual(asRecord(asRecord(assertEnvelope(patched).results).item).value, { amount: 7, note: 'x' });
    assertProblem(await call(ts.base, 'PATCH', path, { amount: 1 }, { 'If-Match': '"v1"' }), 412, 'E_PRECONDITION_FAILED');
    assertProblem(await call(ts.base, 'PATCH', path), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'PATCH', path, [1]), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'PATCH', '/tables/orders/items/none?sortKey=x', { a: 1 }), 404, 'E_ITEM_NOT_FOUND');

    assertProblem(await call(ts.base, 'DELETE', path, undefined, { 'If-Match': '"v1"' }), 412, 'E_PRECONDITION_FAILED');
    assertProblem(await call(ts.base, 'DELETE', path, undefined, { 'If-Match': 'bogus' }), 400, 'E_VALIDATION_FAILED');
    const del = await call(ts.base, 'DELETE', path, undefined, { 'If-Match': '"v3"' });
    assert.equal(del.status, 204);
    assert.equal(del.text, '');
    assert.ok(Number(del.headers.get('x-nova-applied')) >= 5);
    assertProblem(await call(ts.base, 'GET', path), 404, 'E_ITEM_NOT_FOUND');
    const delAgain = await call(ts.base, 'DELETE', path);
    assert.equal(delAgain.status, 204);
    const recreated = await call(ts.base, 'PUT', path, { amount: 1 }, { 'If-None-Match': '*' });
    assert.equal(recreated.status, 200);
    assert.equal(recreated.headers.get('etag'), '"v5"');

    const simplePut = await call(ts.base, 'PUT', '/tables/simple/items/k1', { hello: 'world' }, { 'If-None-Match': '*' });
    assert.equal(simplePut.status, 200);
    assert.equal(simplePut.headers.get('etag'), '"v1"');

    const patchIdem = await call(ts.base, 'PATCH', path, { amount: 2 }, { 'Idempotency-Key': 'patch-idem' });
    assert.equal(patchIdem.status, 200);
    assert.equal(patchIdem.headers.get('etag'), '"v6"');
    const patchIdemAgain = await call(ts.base, 'PATCH', path, { amount: 2 }, { 'Idempotency-Key': 'patch-idem' });
    assert.equal(asRecord(assertEnvelope(patchIdemAgain).checks).idempotentDuplicate, true);
    assert.equal(patchIdemAgain.headers.get('etag'), '"v6"');
    const delIdem = await call(ts.base, 'DELETE', path, undefined, { 'Idempotency-Key': 'del-idem' });
    assert.equal(delIdem.status, 204);
    const delIdemAgain = await call(ts.base, 'DELETE', path, undefined, { 'Idempotency-Key': 'del-idem' });
    assert.equal(delIdemAgain.status, 204);
    assert.equal(delIdemAgain.headers.get('x-nova-applied'), delIdem.headers.get('x-nova-applied'));
  } finally {
    await ts.close();
  }
});

test('atomic batch writes and range scan pagination', async () => {
  const ts = await start({
    limits: {
      maxBodyBytes: 8192,
      maxItemBytes: 512,
      maxBatchItems: 4,
      defaultPageSize: 2,
      maxPageSize: 4,
    },
  });
  try {
    await call(ts.base, 'POST', '/tables', { tableName: 'events', key: { partitionKey: 'pk', sortKey: 'sk' } });

    const items = [
      { key: { partitionKey: 'p', sortKey: '1' }, value: { n: 1 } },
      { key: { partitionKey: 'p', sortKey: '2' }, value: { n: 2 } },
      { key: { partitionKey: 'q', sortKey: '1' }, value: { n: 3 } },
    ];
    const batch = await call(
      ts.base,
      'POST',
      '/tables/events/items',
      { items, conditions: [{ key: { partitionKey: 'p', sortKey: '1' }, kind: 'NOT_EXISTS' }] },
      { 'Idempotency-Key': 'batch-1' },
    );
    assert.equal(batch.status, 200);
    const batchBody = assertEnvelope(batch);
    const batchResults = asRecord(batchBody.results);
    assert.equal(batchResults.committed, true);
    assert.equal(batchResults.entriesAdded, 3);
    assert.equal(batchBody.applied, 2);

    const dup = await call(
      ts.base,
      'POST',
      '/tables/events/items',
      { items, conditions: [{ key: { partitionKey: 'p', sortKey: '1' }, kind: 'NOT_EXISTS' }] },
      { 'Idempotency-Key': 'batch-1' },
    );
    assert.equal(asRecord(assertEnvelope(dup).checks).idempotentDuplicate, true);
    const noConditions = await call(ts.base, 'POST', '/tables/events/items', {
      items: [{ key: { partitionKey: 'r', sortKey: '1' }, value: { n: 5 } }],
    });
    assert.equal(noConditions.status, 200);
    assert.equal(asRecord(assertEnvelope(noConditions).results).entriesAdded, 1);

    const failed = await call(ts.base, 'POST', '/tables/events/items', {
      items: [{ key: { partitionKey: 'p', sortKey: '9' }, value: { n: 9 } }],
      conditions: [
        { key: { partitionKey: 'p', sortKey: '1' }, kind: 'EXISTS' },
        { key: { partitionKey: 'p', sortKey: '9' }, kind: 'EXISTS' },
      ],
    });
    const failedBody = assertProblem(failed, 409, 'E_CONDITIONAL_CHECK_FAILED');
    assert.equal(asRecord(failedBody.context).conditionIndex, 1);

    const badBatch = async (body: unknown): Promise<void> => {
      assertProblem(await call(ts.base, 'POST', '/tables/events/items', body), 400, 'E_VALIDATION_FAILED');
    };
    await badBatch([]);
    await badBatch({ items: 'x' });
    await badBatch({ items: [null] });
    await badBatch({ items: [{ key: { partitionKey: 'p', sortKey: '1' }, value: 1, extra: true }] });
    await badBatch({ items: [{ key: { partitionKey: 'p', sortKey: '1' }, value: 1, op: 'PATCH' }] });
    await badBatch({ items: [{ key: { partitionKey: 'p', sortKey: '1' } }] });
    await badBatch({ items: [{ key: { partitionKey: 'p', sortKey: '1' }, op: 'DELETE', value: 1 }] });
    await badBatch({ items: [{ key: { partitionKey: 'p', sortKey: '1' }, value: 1 }], conditions: 'x' });
    await badBatch({ items: [{ key: { partitionKey: 'p', sortKey: '1' }, value: 1 }], conditions: [null] });
    await badBatch({ items: [{ key: { partitionKey: 'p', sortKey: '1' }, value: 1 }], conditions: [{ key: { partitionKey: 'p', sortKey: '1' }, kind: 'BAD' }] });
    await badBatch({ items: [{ key: { partitionKey: 'p', sortKey: '1' }, value: 1 }], conditions: [{ key: { partitionKey: 'p', sortKey: '1' }, kind: 'VERSION_EQ' }] });

    const versioned = await call(ts.base, 'POST', '/tables/events/items', {
      items: [
        { key: { partitionKey: 'p', sortKey: '1' }, value: { n: 11 } },
        { key: { partitionKey: 'q', sortKey: '1' }, op: 'DELETE' },
      ],
      conditions: [
        { key: { partitionKey: 'p', sortKey: '1' }, kind: 'VERSION_EQ', version: 1 },
        { key: { partitionKey: 'q', sortKey: '1' }, kind: 'EXISTS' },
      ],
    });
    assert.equal(versioned.status, 200);
    assert.equal(asRecord(assertEnvelope(versioned).results).entriesAdded, 1);

    const scan = await call(ts.base, 'GET', '/tables/events/items?partitionValue=p&limit=1');
    assert.equal(scan.status, 200);
    const scanBody = assertEnvelope(scan);
    const scanResults = asRecord(scanBody.results);
    assert.equal((scanResults.rows as unknown[]).length, 1);
    const nextCursor = scanResults.nextCursor;
    assert.equal(typeof nextCursor, 'string');
    const link = scan.headers.get('link') ?? '';
    assert.match(link, /rel="next"/);
    const linkTarget = /<([^>]+)>/.exec(link);
    assert.ok(linkTarget !== null);
    const page2 = await call(ts.base, 'GET', linkTarget[1]!);
    assert.equal(page2.status, 200);
    assert.deepEqual(
      (asRecord(assertEnvelope(page2).results).rows as unknown[]).map((row) => asRecord(asRecord(row).key).sortKey),
      ['2'],
    );

    const desc = await call(ts.base, 'GET', '/tables/events/items?order=desc&sortFrom=1&sortTo=2&partitionValue=p');
    assert.equal(desc.status, 200);
    const descRows = asRecord(assertEnvelope(desc).results).rows as unknown[];
    assert.deepEqual(descRows.map((row) => asRecord(asRecord(row).key).sortKey), ['2', '1']);

    assertProblem(await call(ts.base, 'GET', '/tables/events/items?order=up'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/tables/events/items?bogus=1'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/tables/events/items?limit=abc'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/tables/events/items?limit=9'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/tables/events/items?sortFrom=1'), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'GET', '/tables/missing/items'), 404, 'E_TABLE_NOT_FOUND');

    const diag = await call(ts.base, 'GET', '/tables/events/diagnostics');
    const diagBody = asRecord(assertEnvelope(diag).results);
    assert.equal(diagBody.tombstoneCount, 1);
    assert.equal(diagBody.liveItemCount, 3);
  } finally {
    await ts.close();
  }
});

test('bearer authentication gates every route', async () => {
  const ts = await start({ auth: { mode: 'bearer', tokens: ['secret-token'] } });
  try {
    assertProblem(await call(ts.base, 'GET', '/capabilities'), 401, 'E_UNAUTHORIZED');
    assertProblem(
      await call(ts.base, 'GET', '/capabilities', undefined, { Authorization: 'Basic abc' }),
      401,
      'E_UNAUTHORIZED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/capabilities', undefined, { Authorization: 'Bearer wrong' }),
      401,
      'E_UNAUTHORIZED',
    );
    const ok = await call(ts.base, 'GET', '/capabilities', undefined, { Authorization: 'Bearer secret-token' });
    assert.equal(ok.status, 200);
    assertEnvelope(ok);
  } finally {
    await ts.close();
  }
});

test('payload limits reject declared and chunked bodies', async () => {
  const ts = await start({ limits: { maxBodyBytes: 64, maxItemBytes: 64 } });
  try {
    assertProblem(await call(ts.base, 'POST', '/tables', { tableName: 'x', key: { partitionKey: 'pk' }, pad: 'y'.repeat(200) }), 413, 'E_PAYLOAD_TOO_LARGE');
    const status = await new Promise<number>((resolve, reject) => {
      const url = new URL(ts.base);
      const req = httpRequest(
        {
          hostname: url.hostname,
          port: url.port,
          path: '/tables',
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.write(`{"data":"${'a'.repeat(40)}`);
      req.write(`${'b'.repeat(60)}"}`);
      req.end();
    });
    assert.equal(status, 413);
  } finally {
    await ts.close();
  }
});

test('unexpected engine failures map to a problem without leaking details', async () => {
  const ts = await start();
  try {
    await call(ts.base, 'POST', '/tables', { tableName: 't', key: { partitionKey: 'pk' } });
    ts.server.engine.close();
    const res = await call(ts.base, 'PUT', '/tables/t/items/a', { x: 1 });
    assertProblem(res, 500, 'E_INTERNAL');
    assert.equal(asRecord(res.json).detail, undefined);
  } finally {
    await ts.close();
  }
});

test('listen rejects a busy port and close is idempotent', async () => {
  const ts = await start();
  const dir = mkdtempSync(join(tmpdir(), 'novadb-busy-'));
  const port = (ts.server.server.address() as { port: number }).port;
  const conflicting = createNovaServer(
    parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port },
      storage: { fsync: false },
    }),
  );
  try {
    await assert.rejects(() => conflicting.listen());
  } finally {
    await conflicting.close();
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
