import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '@agentix-e/novadb-node';
import { ClusterNode, forwardedNovaError, type ClusterNodeConfig } from '../src/node.ts';
import {
  assertEngineRoute,
  engineItemPathKey,
  parseEngineBatchBody,
  parseEngineIfMatch,
  parseEngineIfNoneMatch,
  parseEnginePrincipal,
  parseEngineTenant,
} from '../src/engine-gateway.ts';
import type { RaftConfig } from '../src/raft.ts';

interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown> | null;
}

interface RequestOptions {
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly headers?: Record<string, string>;
}

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 200,
  heartbeatIntervalMs: 20,
  leaseDurationMs: 120,
  rpcTimeoutMs: 100,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 5,
};

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-engine-gateway-'));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
  });
}

async function http(
  port: number,
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const payload =
    options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (payload !== undefined && headers['content-type'] === undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  let body: Record<string, unknown> | null = null;
  if (text.length > 0) {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  }
  return { status: response.status, headers: response.headers, body };
}

function asRecord(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}

function resultsOf(reply: Reply): Record<string, unknown> {
  return (reply.body?.['results'] ?? {}) as Record<string, unknown>;
}

function checksOf(reply: Reply): Record<string, unknown> {
  return (reply.body?.['checks'] ?? {}) as Record<string, unknown>;
}

function assertProblem(reply: Reply, code: string, status: number): void {
  assert.equal(reply.status, status, `unexpected status for ${code}: ${JSON.stringify(reply.body)}`);
  assert.equal(reply.body?.['code'], code);
}

function assertCode(error: unknown, code: string): boolean {
  assert.ok(error instanceof NovaError);
  assert.equal(error.code, code);
  return true;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error('condition was not met before timeout');
}

function makeNode(overrides: Partial<ClusterNodeConfig> = {}): { node: ClusterNode; dir: string } {
  const dir = tempDir();
  const node = new ClusterNode({
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 800,
    ...overrides,
  });
  return { node, dir };
}

test('engine gateway helper parsers enforce every boundary', () => {
  assert.equal(parseEngineTenant(undefined), 'default');
  assert.equal(parseEngineTenant('acme-1'), 'acme-1');
  assert.throws(() => parseEngineTenant('Bad!'), (error) => assertCode(error, 'E_VALIDATION_FAILED'));
  assert.equal(parseEnginePrincipal(undefined), 'root@platform');
  assert.equal(parseEnginePrincipal('ops@acme'), 'ops@acme');
  assert.throws(() => parseEnginePrincipal('not a principal'), (error) =>
    assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.equal(parseEngineIfMatch(undefined), undefined);
  assert.equal(parseEngineIfMatch('"v3"'), 3);
  assert.equal(parseEngineIfMatch('7'), 7);
  assert.throws(() => parseEngineIfMatch('nope'), (error) =>
    assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.equal(parseEngineIfNoneMatch(undefined), false);
  assert.equal(parseEngineIfNoneMatch('*'), true);
  assert.throws(() => parseEngineIfNoneMatch('v1'), (error) =>
    assertCode(error, 'E_VALIDATION_FAILED'),
  );

  const sortable = { name: 't', key: { partitionKey: 'pk', sortKey: 'sk' } } as never;
  assert.throws(() => engineItemPathKey(sortable, 'a', new URL('http://x/')), (error) =>
    assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(() => engineItemPathKey(sortable, 'a', new URL('http://x/?sortKey=')), (error) =>
    assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.deepEqual(engineItemPathKey(sortable, 'a', new URL('http://x/?sortKey=1')), {
    partitionKey: 'a',
    sortKey: '1',
  });
  const plain = { name: 't', key: { partitionKey: 'pk' } } as never;
  assert.throws(() => engineItemPathKey(plain, 'a', new URL('http://x/?sortKey=1')), (error) =>
    assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.deepEqual(engineItemPathKey(plain, 'a', new URL('http://x/')), { partitionKey: 'a' });

  assert.equal(assertEngineRoute('GET', '/tables'), 'read');
  assert.equal(assertEngineRoute('POST', '/tables'), 'write');
  assert.throws(() => assertEngineRoute('DELETE', '/tables'), (error) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_METHOD_NOT_ALLOWED');
    assert.deepEqual(error.context?.['allowed'], ['GET', 'POST']);
    return true;
  });
  assert.throws(() => assertEngineRoute('GET', '/unknown'), (error) =>
    assertCode(error, 'E_NOT_FOUND'),
  );

  const catalogError = forwardedNovaError('E_ITEM_NOT_FOUND', 'item does not exist', { groupId: '1' });
  assert.equal(catalogError.code, 'E_ITEM_NOT_FOUND');
  assert.equal(catalogError.message, 'item does not exist');
  const transportError = forwardedNovaError('E_NOT_LEADER', 'leader moved', { groupId: '1' });
  assert.equal(transportError.code, 'E_NOT_LEADER');
  const unmappedError = forwardedNovaError('E_SOMETHING_NEW', 'mystery', { groupId: '1' });
  assert.equal(unmappedError.code, 'E_NO_QUORUM');
});

test('engine batch body validation mirrors the single-node contract', () => {
  assert.throws(() => parseEngineBatchBody({ items: [], bogus: 1 }), (error) =>
    assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(() => parseEngineBatchBody({ items: 'nope' }), (error) =>
    assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(() => parseEngineBatchBody({ items: [1] }), (error) =>
    assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(
    () =>
      parseEngineBatchBody({
        items: [{ key: { partitionKey: 'a' }, value: 1, extra: true }],
      }),
    (error) => assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => parseEngineBatchBody({ items: [{ key: { partitionKey: 'a' }, op: 'MERGE' }] }),
    (error) => assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => parseEngineBatchBody({ items: [{ key: { partitionKey: 'a' } }] }),
    (error) => assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(
    () =>
      parseEngineBatchBody({
        items: [{ key: { partitionKey: 'a' }, op: 'DELETE', value: 1 }],
      }),
    (error) => assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(
    () =>
      parseEngineBatchBody({
        items: [{ key: { partitionKey: 'a' }, value: 1 }],
        conditions: 'bad',
      }),
    (error) => assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(
    () =>
      parseEngineBatchBody({
        items: [{ key: { partitionKey: 'a' }, value: 1 }],
        conditions: [1],
      }),
    (error) => assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(
    () =>
      parseEngineBatchBody({
        items: [{ key: { partitionKey: 'a' }, value: 1 }],
        conditions: [{ key: { partitionKey: 'a' }, kind: 'EXISTS', extra: true }],
      }),
    (error) => assertCode(error, 'E_VALIDATION_FAILED'),
  );
  assert.throws(
    () =>
      parseEngineBatchBody({
        items: [{ key: { partitionKey: 'a' }, value: 1 }],
        conditions: [{ key: { partitionKey: 'a' }, kind: 'MAYBE' }],
      }),
    (error) => assertCode(error, 'E_VALIDATION_FAILED'),
  );
  const withoutConditions = parseEngineBatchBody({
    items: [{ key: { partitionKey: 'a' }, value: 1 }],
  });
  assert.deepEqual(withoutConditions.conditions, []);
  const parsed = parseEngineBatchBody({
    items: [
      { key: { partitionKey: 'a' }, value: 1 },
      { key: { partitionKey: 'b' }, op: 'DELETE' },
    ],
    conditions: [
      { key: { partitionKey: 'a' }, kind: 'NOT_EXISTS' },
      { key: { partitionKey: 'a' }, kind: 'EXISTS' },
      { key: { partitionKey: 'a' }, kind: 'VERSION_EQ', version: 2 },
    ],
  });
  assert.deepEqual(parsed.mutations, [
    { op: 'PUT', key: { partitionKey: 'a' }, value: 1 },
    { op: 'DELETE', key: { partitionKey: 'b' } },
  ]);
  assert.deepEqual(parsed.conditions, [
    { key: { partitionKey: 'a' }, kind: 'NOT_EXISTS' },
    { key: { partitionKey: 'a' }, kind: 'EXISTS' },
    { key: { partitionKey: 'a' }, kind: 'VERSION_EQ', version: 2 },
  ]);
});

test('single-node cluster engine HTTP surface covers tables, items, views, jobs, manifests and tenancy', async () => {
  const { node, dir } = makeNode();
  const address = await node.start();
  const port = address.httpPort;
  try {
    await waitFor(async () => (await http(port, 'GET', '/engine/1/tables')).status === 200, 5000);
    const firstTables = await http(port, 'GET', '/engine/1/tables');
    assert.equal(firstTables.status, 200);
    assert.deepEqual(resultsOf(firstTables), { tables: [], nextCursor: null });
    assert.equal(checksOf(firstTables)['readBarrier'], 'LEASE_READ');

    const viewBody = { name: 'orders_sql', lang: 'sql', columns: { id: 'INT64' } };
    const createdView = await http(port, 'POST', '/engine/1/views', {
      body: viewBody,
      headers: { 'Idempotency-Key': 'view-1' },
    });
    assert.equal(createdView.status, 201);
    assert.equal(resultsOf(createdView)['name'], 'orders_sql');
    assert.equal(resultsOf(createdView)['state'], 'ACTIVE');
    assert.equal(createdView.headers.get('location'), '/engine/1/views/orders_sql');
    assert.equal(checksOf(createdView)['idempotentDuplicate'], false);
    const duplicateView = await http(port, 'POST', '/engine/1/views', {
      body: viewBody,
      headers: { 'Idempotency-Key': 'view-1' },
    });
    assert.equal(duplicateView.status, 201);
    assert.equal(checksOf(duplicateView)['idempotentDuplicate'], true);
    assertProblem(
      await http(port, 'POST', '/engine/1/views', {
        body: { name: 'orders_sql', lang: 'sql', columns: { id: 'STRING' } },
      }),
      'E_VIEW_ALREADY_EXISTS',
      409,
    );
    await http(port, 'POST', '/engine/1/views', {
      body: { name: 'a_view', lang: 'sql', columns: { id: 'INT64' } },
    });
    const viewPageOne = await http(port, 'GET', '/engine/1/views?limit=1');
    assert.equal(viewPageOne.status, 200);
    assert.equal((resultsOf(viewPageOne)['views'] as unknown[]).length, 1);
    const viewCursor = resultsOf(viewPageOne)['nextCursor'];
    assert.equal(typeof viewCursor, 'string');
    assert.match(viewPageOne.headers.get('link') ?? '', /\/engine\/1\/views\?cursor=/);
    const viewPageTwo = await http(
      port,
      'GET',
      `/engine/1/views?limit=1&cursor=${encodeURIComponent(viewCursor as string)}`,
    );
    assert.equal(viewPageTwo.status, 200);
    assert.equal(resultsOf(viewPageTwo)['nextCursor'], null);
    const singleView = await http(port, 'GET', '/engine/1/views/a_view');
    assert.equal(singleView.status, 200);
    assert.deepEqual((resultsOf(singleView)['view'] as Record<string, unknown>)['usedBy'], []);
    assertProblem(await http(port, 'GET', '/engine/1/views/missing'), 'E_VIEW_NOT_FOUND', 404);
    assertProblem(await http(port, 'GET', '/engine/1/views/a_view?x=1'), 'E_VALIDATION_FAILED', 400);
    assertProblem(await http(port, 'GET', '/engine/1/views?limit=x'), 'E_VALIDATION_FAILED', 400);
    assertProblem(await http(port, 'GET', '/engine/1/views?bogus=1'), 'E_VALIDATION_FAILED', 400);

    const tableJob = await http(port, 'POST', '/engine/1/tables', {
      body: {
        tableName: 'orders',
        key: { partitionKey: 'pk', sortKey: 'sk' },
        analyticsPolicy: { sql: 'orders_sql' },
      },
      headers: { 'Idempotency-Key': 'table-1' },
    });
    assert.equal(tableJob.status, 202);
    const tableJobResults = resultsOf(tableJob);
    assert.equal(tableJobResults['kind'], 'CREATE_TABLE');
    const tableJobId = tableJobResults['jobId'] as string;
    assert.equal(tableJob.headers.get('location'), `/engine/1/jobs/${tableJobId}`);
    const duplicateTableJob = await http(port, 'POST', '/engine/1/tables', {
      body: {
        tableName: 'orders',
        key: { partitionKey: 'pk', sortKey: 'sk' },
        analyticsPolicy: { sql: 'orders_sql' },
      },
      headers: { 'Idempotency-Key': 'table-1' },
    });
    assert.equal(duplicateTableJob.status, 202);
    assert.equal(resultsOf(duplicateTableJob)['jobId'], tableJobId);
    assert.equal(checksOf(duplicateTableJob)['idempotentDuplicate'], true);
    assertProblem(
      await http(port, 'POST', '/engine/1/tables', {
        body: { tableName: 'orders', key: { partitionKey: 'pk' } },
        headers: { 'Idempotency-Key': 'table-1' },
      }),
      'E_IDEMPOTENCY_CONFLICT',
      409,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/tables', {
        body: { tableName: 'other', key: { partitionKey: 'pk' } },
        headers: { 'Idempotency-Key': 'k'.repeat(129) },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    const eventsJob = await http(port, 'POST', '/engine/1/tables', {
      body: {
        tableName: 'events',
        key: { partitionKey: 'pk' },
        indexes: ['by_kind'],
        billingMode: 'PAY_PER_REQUEST',
        rcu: 1,
        wcu: 2,
        lifecycleRule: { hotOnly: true },
      },
    });
    assert.equal(eventsJob.status, 202);
    assertProblem(
      await http(port, 'POST', '/engine/1/tables', { body: { tableName: 'bad name' } }),
      'E_VALIDATION_FAILED',
      400,
    );

    const tableWithDiagnostics = await http(port, 'GET', '/engine/1/tables/orders?include=all');
    assert.equal(tableWithDiagnostics.status, 200);
    const ordersTable = resultsOf(tableWithDiagnostics)['table'] as Record<string, unknown>;
    assert.equal(ordersTable['tableName'], 'orders');
    assert.deepEqual(ordersTable['links'], { items: '/engine/1/tables/orders/items' });
    assert.equal((ordersTable['diagnostics'] as Record<string, unknown>)['tableName'], 'orders');
    const eventsTable = await http(port, 'GET', '/engine/1/tables/events');
    const eventTable = resultsOf(eventsTable)['table'] as Record<string, unknown>;
    assert.equal(eventTable['billingMode'], 'PAY_PER_REQUEST');
    assert.equal(eventTable['rcu'], 1);
    assert.equal(eventTable['wcu'], 2);
    assert.deepEqual(eventTable['lifecycleRule'], { hotOnly: true });
    assert.equal(eventTable['archive'], undefined);
    const archivedEvent = await http(port, 'PATCH', '/engine/1/tables/events', {
      body: { archive: { location: 's3://novadb-archive/snapshots', backendId: 'aws-s3' } },
    });
    assert.equal(archivedEvent.status, 200);
    const archivedTable = resultsOf(await http(port, 'GET', '/engine/1/tables/events'))['table'] as Record<string, unknown>;
    assert.deepEqual(archivedTable['archive'], {
      location: 's3://novadb-archive/snapshots',
      backendId: 'aws-s3',
    });
    assertProblem(
      await http(port, 'GET', '/engine/1/tables/orders?include=bogus'),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(await http(port, 'GET', '/engine/1/tables/missing'), 'E_TABLE_NOT_FOUND', 404);

    const tablePageOne = await http(port, 'GET', '/engine/1/tables?limit=1');
    assert.equal(tablePageOne.status, 200);
    assert.equal((resultsOf(tablePageOne)['tables'] as unknown[]).length, 1);
    const tableCursor = resultsOf(tablePageOne)['nextCursor'];
    assert.equal(typeof tableCursor, 'string');
    assert.match(tablePageOne.headers.get('link') ?? '', /\/engine\/1\/tables\?cursor=/);
    const tablePageTwo = await http(
      port,
      'GET',
      `/engine/1/tables?limit=1&cursor=${encodeURIComponent(tableCursor as string)}`,
    );
    assert.equal(tablePageTwo.status, 200);
    assert.equal(resultsOf(tablePageTwo)['nextCursor'], null);
    assertProblem(await http(port, 'GET', '/engine/1/tables?limit=abc'), 'E_VALIDATION_FAILED', 400);
    assertProblem(await http(port, 'GET', '/engine/1/tables?bogus=1'), 'E_VALIDATION_FAILED', 400);

    const diagnostics = await http(port, 'GET', '/engine/1/tables/orders/diagnostics');
    assert.equal(diagnostics.status, 200);
    assert.equal(resultsOf(diagnostics)['tableName'], 'orders');

    const patchedIndexes = await http(port, 'PATCH', '/engine/1/tables/events', {
      body: { indexes: ['by_kind', 'by_created'] },
    });
    assert.equal(patchedIndexes.status, 200);
    assert.deepEqual(
      ((resultsOf(patchedIndexes)['table'] as Record<string, unknown>)['indexes'] as string[]),
      ['by_kind', 'by_created'],
    );
    assert.equal(checksOf(patchedIndexes)['idempotentDuplicate'], false);
    const backfillAccepted = await http(port, 'PATCH', '/engine/1/tables/events', {
      body: { backfill: true },
    });
    assert.equal(backfillAccepted.status, 202);
    assert.equal(resultsOf(backfillAccepted)['kind'], 'ANALYTICS_BACKFILL');
    assert.match(backfillAccepted.headers.get('location') ?? '', /\/engine\/1\/jobs\//);
    const backfillWaited = await http(port, 'PATCH', '/engine/1/tables/events', {
      body: { backfill: true, waitFor: true },
    });
    assert.equal(backfillWaited.status, 200);
    assert.ok(resultsOf(backfillWaited)['job'] !== undefined);
    assertProblem(await http(port, 'PATCH', '/engine/1/tables/events'), 'E_VALIDATION_FAILED', 400);
    assertProblem(
      await http(port, 'PATCH', '/engine/1/tables/events', { body: { waitFor: true } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'PATCH', '/engine/1/tables/events', { body: { bogus: 1 } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'PATCH', '/engine/1/tables/events?x=1', { body: { indexes: ['by_kind'] } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'DELETE', '/engine/1/views/orders_sql'),
      'E_VIEW_REFERENCED',
      409,
    );
    const deletedView = await http(port, 'DELETE', '/engine/1/views/a_view');
    assert.equal(deletedView.status, 204);
    assertProblem(await http(port, 'DELETE', '/engine/1/views/a_view'), 'E_VIEW_NOT_FOUND', 404);

    const batch = await http(port, 'POST', '/engine/1/tables/orders/items', {
      body: {
        items: [
          { key: { partitionKey: 'a', sortKey: '1' }, value: { amount: 5 } },
          { op: 'PUT', key: { partitionKey: 'a', sortKey: '2' }, value: { amount: 7 } },
          { op: 'DELETE', key: { partitionKey: 'a', sortKey: '9' } },
        ],
        conditions: [
          { kind: 'NOT_EXISTS', key: { partitionKey: 'a', sortKey: '1' } },
          { kind: 'NOT_EXISTS', key: { partitionKey: 'a', sortKey: '2' } },
        ],
      },
      headers: { 'Idempotency-Key': 'batch-1' },
    });
    assert.equal(batch.status, 200);
    assert.deepEqual(resultsOf(batch), { committed: true, entriesAdded: 2 });
    assert.equal(checksOf(batch)['idempotentDuplicate'], false);
    assertProblem(
      await http(port, 'POST', '/engine/1/tables/orders/items', {
        body: {
          items: [{ key: { partitionKey: 'a', sortKey: '1' }, value: { amount: 1 } }],
          conditions: [{ kind: 'VERSION_EQ', key: { partitionKey: 'a', sortKey: '1' }, version: 9 }],
        },
      }),
      'E_CONDITIONAL_CHECK_FAILED',
      409,
    );
    const secondBatch = await http(port, 'POST', '/engine/1/tables/orders/items', {
      body: {
        items: [
          { key: { partitionKey: 'a', sortKey: '3' }, value: { amount: 1 } },
          { op: 'DELETE', key: { partitionKey: 'a', sortKey: '2' } },
        ],
        conditions: [
          { kind: 'EXISTS', key: { partitionKey: 'a', sortKey: '1' } },
          { kind: 'VERSION_EQ', key: { partitionKey: 'a', sortKey: '1' }, version: 1 },
        ],
      },
    });
    assert.equal(secondBatch.status, 200);
    assert.equal(resultsOf(secondBatch)['entriesAdded'], 1);
    assertProblem(
      await http(port, 'POST', '/engine/1/tables/orders/items', { body: [] }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/tables/orders/items', { body: {} }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/tables/orders/items', {
        body: { items: [{ op: 'MERGE', key: { partitionKey: 'a', sortKey: '1' } }] },
      }),
      'E_VALIDATION_FAILED',
      400,
    );

    const scanAll = await http(port, 'GET', '/engine/1/tables/orders/items');
    assert.equal(scanAll.status, 200);
    assert.equal((resultsOf(scanAll)['rows'] as unknown[]).length, 2);
    assert.equal(resultsOf(scanAll)['nextCursor'], null);
    const scanPage = await http(
      port,
      'GET',
      '/engine/1/tables/orders/items?partitionValue=a&sortFrom=1&sortTo=3&order=desc&limit=1',
    );
    assert.equal(scanPage.status, 200);
    const scanRows = resultsOf(scanPage)['rows'] as Array<Record<string, unknown>>;
    assert.equal(scanRows.length, 1);
    const scanCursor = resultsOf(scanPage)['nextCursor'];
    assert.equal(typeof scanCursor, 'string');
    assert.match(scanPage.headers.get('link') ?? '', /\/engine\/1\/tables\/orders\/items\?/);
    const scanNext = await http(
      port,
      'GET',
      `/engine/1/tables/orders/items?partitionValue=a&sortFrom=1&sortTo=3&order=desc&limit=1&cursor=${encodeURIComponent(scanCursor as string)}`,
    );
    assert.equal(scanNext.status, 200);
    assert.equal((resultsOf(scanNext)['rows'] as unknown[]).length, 1);
    assert.equal(resultsOf(scanNext)['nextCursor'], null);
    assertProblem(
      await http(port, 'GET', '/engine/1/tables/orders/items?order=sideways'),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'GET', '/engine/1/tables/orders/items?partitionValue=a&bogus=1'),
      'E_VALIDATION_FAILED',
      400,
    );

    const fetchedItem = await http(port, 'GET', '/engine/1/tables/orders/items/a?sortKey=1');
    assert.equal(fetchedItem.status, 200);
    assert.equal(fetchedItem.headers.get('etag'), '"v1"');
    assert.deepEqual(
      ((resultsOf(fetchedItem)['item'] as Record<string, unknown>)['value'] as Record<string, unknown>)['amount'],
      5,
    );
    assertProblem(
      await http(port, 'GET', '/engine/1/tables/orders/items/a'),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'GET', '/engine/1/tables/orders/items/zz?sortKey=1'),
      'E_ITEM_NOT_FOUND',
      404,
    );
    assertProblem(
      await http(port, 'GET', '/engine/1/tables/events/items/x?sortKey=1'),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(await http(port, 'GET', '/engine/1/tables/events/items/x'), 'E_ITEM_NOT_FOUND', 404);

    const putCreated = await http(port, 'PUT', '/engine/1/tables/orders/items/a?sortKey=4', {
      body: { amount: 9 },
      headers: { 'If-None-Match': '*' },
    });
    assert.equal(putCreated.status, 200);
    assert.equal(putCreated.headers.get('etag'), '"v1"');
    assertProblem(
      await http(port, 'PUT', '/engine/1/tables/orders/items/a?sortKey=4', {
        body: { amount: 9 },
        headers: { 'If-None-Match': '*' },
      }),
      'E_PRECONDITION_FAILED',
      412,
    );
    assertProblem(
      await http(port, 'PUT', '/engine/1/tables/orders/items/a?sortKey=4'),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'PUT', '/engine/1/tables/orders/items/a?sortKey=4', {
        body: { amount: 1 },
        headers: { 'If-Match': 'garbage' },
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    const putMatched = await http(port, 'PUT', '/engine/1/tables/orders/items/a?sortKey=4', {
      body: { amount: 10 },
      headers: { 'If-Match': '"v1"' },
    });
    assert.equal(putMatched.status, 200);
    assert.equal(putMatched.headers.get('etag'), '"v2"');
    assertProblem(
      await http(port, 'PUT', '/engine/1/tables/orders/items/a?sortKey=4', {
        body: { amount: 11 },
        headers: { 'If-Match': '"v1"' },
      }),
      'E_PRECONDITION_FAILED',
      412,
    );
    const patchedItem = await http(port, 'PATCH', '/engine/1/tables/orders/items/a?sortKey=4', {
      body: { note: 'label' },
    });
    assert.equal(patchedItem.status, 200);
    assert.equal(patchedItem.headers.get('etag'), '"v3"');
    const patchedValue = (
      (resultsOf(patchedItem)['item'] as Record<string, unknown>)['value'] as Record<string, unknown>
    );
    assert.equal(patchedValue['amount'], 10);
    assert.equal(patchedValue['note'], 'label');
    assertProblem(
      await http(port, 'PATCH', '/engine/1/tables/orders/items/a?sortKey=4'),
      'E_VALIDATION_FAILED',
      400,
    );
    const patchedMatched = await http(port, 'PATCH', '/engine/1/tables/orders/items/a?sortKey=4', {
      body: { extra: true },
      headers: { 'If-Match': '"v3"' },
    });
    assert.equal(patchedMatched.status, 200);
    assert.equal(patchedMatched.headers.get('etag'), '"v4"');
    assertProblem(
      await http(port, 'PATCH', '/engine/1/tables/orders/items/a?sortKey=4', {
        body: { extra: false },
        headers: { 'If-Match': '"v3"' },
      }),
      'E_PRECONDITION_FAILED',
      412,
    );
    assertProblem(
      await http(port, 'DELETE', '/engine/1/tables/orders/items/a?sortKey=4', {
        headers: { 'If-Match': '"v3"' },
      }),
      'E_PRECONDITION_FAILED',
      412,
    );
    const deletedItem = await http(port, 'DELETE', '/engine/1/tables/orders/items/a?sortKey=4');
    assert.equal(deletedItem.status, 204);
    assert.ok(Number(deletedItem.headers.get('x-nova-applied')) > 0);
    assertProblem(
      await http(port, 'GET', '/engine/1/tables/orders/items/a?sortKey=4'),
      'E_ITEM_NOT_FOUND',
      404,
    );
    const deletedAgain = await http(port, 'DELETE', '/engine/1/tables/orders/items/a?sortKey=4');
    assert.equal(deletedAgain.status, 204);
    const idempotentDelete = await http(port, 'DELETE', '/engine/1/tables/orders/items/a?sortKey=4', {
      headers: { 'Idempotency-Key': 'delete-1' },
    });
    assert.equal(idempotentDelete.status, 204);
    const idempotentDeleteRetry = await http(
      port,
      'DELETE',
      '/engine/1/tables/orders/items/a?sortKey=4',
      { headers: { 'Idempotency-Key': 'delete-1' } },
    );
    assert.equal(idempotentDeleteRetry.status, 204);

    const putIdem = await http(port, 'PUT', '/engine/1/tables/orders/items/c?sortKey=5', {
      body: { amount: 1 },
      headers: { 'Idempotency-Key': 'put-1' },
    });
    assert.equal(putIdem.status, 200);
    assert.equal(putIdem.headers.get('etag'), '"v1"');
    const putIdemDuplicate = await http(port, 'PUT', '/engine/1/tables/orders/items/c?sortKey=5', {
      body: { amount: 1 },
      headers: { 'Idempotency-Key': 'put-1' },
    });
    assert.equal(putIdemDuplicate.status, 200);
    assert.equal(checksOf(putIdemDuplicate)['idempotentDuplicate'], true);
    assert.equal(putIdemDuplicate.headers.get('etag'), '"v1"');
    assertProblem(
      await http(port, 'PUT', '/engine/1/tables/orders/items/c?sortKey=5', {
        body: { amount: 2 },
        headers: { 'Idempotency-Key': 'put-1' },
      }),
      'E_IDEMPOTENCY_CONFLICT',
      409,
    );
    const patchIdem = await http(port, 'PATCH', '/engine/1/tables/orders/items/c?sortKey=5', {
      body: { tag: 'x' },
      headers: { 'Idempotency-Key': 'patch-1' },
    });
    assert.equal(patchIdem.status, 200);
    assert.equal(patchIdem.headers.get('etag'), '"v2"');
    const patchIdemDuplicate = await http(
      port,
      'PATCH',
      '/engine/1/tables/orders/items/c?sortKey=5',
      { body: { tag: 'x' }, headers: { 'Idempotency-Key': 'patch-1' } },
    );
    assert.equal(patchIdemDuplicate.status, 200);
    assert.equal(checksOf(patchIdemDuplicate)['idempotentDuplicate'], true);
    assert.equal(patchIdemDuplicate.headers.get('etag'), '"v2"');

    const jobsPageOne = await http(port, 'GET', '/engine/1/jobs?limit=1&kind=CREATE_TABLE');
    assert.equal(jobsPageOne.status, 200);
    assert.equal((resultsOf(jobsPageOne)['jobs'] as unknown[]).length, 1);
    const jobsCursor = resultsOf(jobsPageOne)['nextCursor'];
    assert.equal(typeof jobsCursor, 'string');
    assert.match(jobsPageOne.headers.get('link') ?? '', /\/engine\/1\/jobs\?/);
    const jobsPageTwo = await http(
      port,
      'GET',
      `/engine/1/jobs?limit=1&kind=CREATE_TABLE&cursor=${encodeURIComponent(jobsCursor as string)}`,
    );
    assert.equal(jobsPageTwo.status, 200);
    assert.equal((resultsOf(jobsPageTwo)['jobs'] as unknown[]).length, 1);
    assert.equal(resultsOf(jobsPageTwo)['nextCursor'], null);
    assertProblem(
      await http(port, 'GET', '/engine/1/jobs?kind=NOT_A_KIND'),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'GET', '/engine/1/jobs?state=NOT_A_STATE'),
      'E_VALIDATION_FAILED',
      400,
    );
    const jobRead = await http(port, 'GET', `/engine/1/jobs/${tableJobId}`);
    assert.equal(jobRead.status, 200);
    assert.equal((resultsOf(jobRead)['job'] as Record<string, unknown>)['jobId'], tableJobId);
    assertProblem(await http(port, 'GET', '/engine/1/jobs/missing'), 'E_JOB_NOT_FOUND', 404);
    const createdJob = await http(port, 'POST', '/engine/1/jobs', {
      body: { kind: 'CREATE_INDEX', tableName: 'orders', indexName: 'idx_amount' },
    });
    assert.equal(createdJob.status, 202);
    assert.equal(resultsOf(createdJob)['kind'], 'CREATE_INDEX');
    assertProblem(
      await http(port, 'POST', '/engine/1/jobs', { body: { kind: 'NOT_A_KIND' } }),
      'E_VALIDATION_FAILED',
      400,
    );

    const manifestsPageOne = await http(port, 'GET', '/engine/1/manifests?limit=1');
    assert.equal(manifestsPageOne.status, 200);
    const firstManifest = (resultsOf(manifestsPageOne)['manifests'] as Array<Record<string, unknown>>)[0];
    assert.ok(firstManifest !== undefined);
    const manifestCursor = resultsOf(manifestsPageOne)['nextCursor'];
    assert.equal(typeof manifestCursor, 'string');
    assert.match(manifestsPageOne.headers.get('link') ?? '', /\/engine\/1\/manifests\?cursor=/);
    const manifestsPageTwo = await http(
      port,
      'GET',
      `/engine/1/manifests?limit=1&cursor=${encodeURIComponent(manifestCursor as string)}`,
    );
    assert.equal(manifestsPageTwo.status, 200);
    assert.equal((resultsOf(manifestsPageTwo)['manifests'] as unknown[]).length, 1);
    const manifestRead = await http(
      port,
      'GET',
      `/engine/1/manifests/${String(firstManifest['manifestId'])}`,
    );
    assert.equal(manifestRead.status, 200);
    assert.equal(
      (resultsOf(manifestRead)['manifest'] as Record<string, unknown>)['manifestId'],
      firstManifest['manifestId'],
    );
    assertProblem(await http(port, 'GET', '/engine/1/manifests/missing'), 'E_MANIFEST_NOT_FOUND', 404);
    assertProblem(
      await http(port, 'GET', `/engine/1/manifests/${String(firstManifest['manifestId'])}?x=1`),
      'E_VALIDATION_FAILED',
      400,
    );

    const tenantBody = {
      tenantId: 'acme',
      displayName: 'Acme',
      quota: { concurrency: 2, rows: 100, bytes: 10000 },
    };
    const createdTenant = await http(port, 'POST', '/engine/1/tenants', {
      body: tenantBody,
      headers: { 'Idempotency-Key': 'tenant-1' },
    });
    assert.equal(createdTenant.status, 201);
    assert.equal(createdTenant.headers.get('location'), '/engine/1/tenants/acme');
    assert.equal(
      (resultsOf(createdTenant)['tenant'] as Record<string, unknown>)['tenantId'],
      'acme',
    );
    const duplicateTenant = await http(port, 'POST', '/engine/1/tenants', {
      body: tenantBody,
      headers: { 'Idempotency-Key': 'tenant-1' },
    });
    assert.equal(duplicateTenant.status, 201);
    assert.equal(checksOf(duplicateTenant)['idempotentDuplicate'], true);
    assertProblem(
      await http(port, 'POST', '/engine/1/tenants', { body: tenantBody }),
      'E_TENANT_ALREADY_EXISTS',
      409,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/tenants', {
        body: { ...tenantBody, tenantId: 'other' },
        headers: { 'X-Nova-Principal': 'alice@acme' },
      }),
      'E_SUPERADMIN_REQUIRED',
      403,
    );
    const tenants = await http(port, 'GET', '/engine/1/tenants');
    assert.equal(tenants.status, 200);
    assert.equal(
      (resultsOf(tenants)['tenants'] as Array<Record<string, unknown>>).some(
        (tenant) => tenant['tenantId'] === 'acme',
      ),
      true,
    );
    const tenantRead = await http(port, 'GET', '/engine/1/tenants/acme');
    assert.equal(tenantRead.status, 200);
    assert.equal((resultsOf(tenantRead)['tenant'] as Record<string, unknown>)['tenantId'], 'acme');
    assertProblem(await http(port, 'GET', '/engine/1/tenants/missing'), 'E_TENANT_NOT_FOUND', 404);
    const patchedTenant = await http(port, 'PATCH', '/engine/1/tenants/acme', {
      body: { quota: { concurrency: 1, rows: 10, bytes: 1000 } },
    });
    assert.equal(patchedTenant.status, 200);
    assert.deepEqual(
      (resultsOf(patchedTenant)['tenant'] as Record<string, unknown>)['quota'],
      { concurrency: 1, rows: 10, bytes: 1000 },
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/tenants?x=1', { body: tenantBody }),
      'E_VALIDATION_FAILED',
      400,
    );

    const acmeTable = await http(port, 'POST', '/engine/1/tables', {
      body: { tableName: 'acme_items', key: { partitionKey: 'pk' } },
      headers: { 'X-Nova-Tenant': 'acme' },
    });
    assert.equal(acmeTable.status, 202);
    assertProblem(
      await http(port, 'GET', '/engine/1/tables/acme_items'),
      'E_TABLE_NOT_FOUND',
      404,
    );
    const acmeTableRead = await http(port, 'GET', '/engine/1/tables/acme_items', {
      headers: { 'X-Nova-Tenant': 'acme' },
    });
    assert.equal(acmeTableRead.status, 200);
    const acmeItemPut = await http(port, 'PUT', '/engine/1/tables/acme_items/items/a', {
      body: { amount: 1 },
      headers: { 'X-Nova-Tenant': 'acme' },
    });
    assert.equal(acmeItemPut.status, 200);
    assertProblem(
      await http(port, 'PUT', '/engine/1/tables/acme_items/items/b', {
        body: { amount: 2 },
        headers: { 'X-Nova-Tenant': 'acme', 'X-Nova-Principal': 'alice@acme' },
      }),
      'E_TENANT_MISMATCH',
      403,
    );
    const suspended = await http(port, 'PATCH', '/engine/1/tenants/acme', {
      body: { state: 'SUSPENDED' },
    });
    assert.equal(suspended.status, 200);
    assertProblem(
      await http(port, 'GET', '/engine/1/tables/acme_items', {
        headers: { 'X-Nova-Tenant': 'acme' },
      }),
      'E_TENANT_SUSPENDED',
      403,
    );
    const reactivated = await http(port, 'PATCH', '/engine/1/tenants/acme', {
      body: { state: 'ACTIVE' },
    });
    assert.equal(reactivated.status, 200);

    assertProblem(
      await http(port, 'GET', '/engine/1/tables', { headers: { 'X-Nova-Tenant': 'Bad!' } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'GET', '/engine/1/tables', { headers: { 'X-Nova-Principal': 'bad principal' } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'GET', '/engine/9/tables'),
      'E_NOT_FOUND',
      404,
    );
    assertProblem(await http(port, 'GET', '/engine/1/nope'), 'E_NOT_FOUND', 404);
    assertProblem(await http(port, 'DELETE', '/engine/1/tables'), 'E_METHOD_NOT_ALLOWED', 405);
    assertProblem(
      await http(port, 'POST', '/engine/1/tables', { rawBody: '{bad' }),
      'E_BAD_JSON',
      400,
    );
    await assert.rejects(
      () =>
        node.engineRequest('1', {
          method: 'PUT',
          path: '/tables/orders/items/a',
          search: '?sortKey=4',
          headers: { 'idempotency-key': '' },
          body: { amount: 1 },
        }),
      (error) => assertCode(error, 'E_VALIDATION_FAILED'),
    );
    await assert.rejects(
      () =>
        node.engineRequest('1', {
          method: 'GET',
          path: 'tables',
          search: '',
          headers: {},
        }),
      (error) => assertCode(error, 'E_VALIDATION_FAILED'),
    );
    await assert.rejects(
      () =>
        node.engineRequest('1', {
          method: 'GET',
          path: '/tables',
          search: 'cursor=1',
          headers: {},
        }),
      (error) => assertCode(error, 'E_VALIDATION_FAILED'),
    );
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster engine gateway exposes queries, barriers, transactions and tenant administration', async () => {
  const { node, dir } = makeNode();
  const address = await node.start();
  const port = address.httpPort;
  try {
    await waitFor(async () => (await http(port, 'GET', '/engine/1/tables')).status === 200, 5000);
    const createdTable = await http(port, 'POST', '/engine/1/tables', {
      body: { tableName: 'ledger', key: { partitionKey: 'pk' } },
    });
    assert.equal(createdTable.status, 202);
    assertProblem(
      await http(port, 'DELETE', `/engine/1/jobs/${String(resultsOf(createdTable)['jobId'])}`),
      'E_JOB_TERMINAL',
      409,
    );
    assertProblem(await http(port, 'DELETE', '/engine/1/jobs/missing'), 'E_JOB_NOT_FOUND', 404);
    assertProblem(
      await http(port, 'DELETE', `/engine/1/jobs/${String(resultsOf(createdTable)['jobId'])}?x=1`),
      'E_VALIDATION_FAILED',
      400,
    );

    const barrier = await http(port, 'POST', '/engine/1/barriers');
    assert.equal(barrier.status, 201);
    assert.equal(checksOf(barrier)['readBarrier'], 'LEASE_READ');
    assert.equal(resultsOf(barrier)['readBarrier'], 'READ_INDEX');
    assert.equal(resultsOf(barrier)['consistencyLevel'], 'STRONG');
    assert.equal(resultsOf(barrier)['barrierId'], `barrier-${String(resultsOf(barrier)['lsn'])}`);
    const eventual = await http(port, 'POST', '/engine/1/barriers', {
      body: { consistencyLevel: 'EVENTUAL' },
    });
    assert.equal(resultsOf(eventual)['consistencyLevel'], 'EVENTUAL');
    const emptyBarrierBody = await http(port, 'POST', '/engine/1/barriers', { body: {} });
    assert.equal(resultsOf(emptyBarrierBody)['consistencyLevel'], 'STRONG');
    assertProblem(
      await http(port, 'POST', '/engine/1/barriers', { body: { consistencyLevel: 'WEAK' } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/barriers', { body: { consistencyLevel: 5 } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/barriers', { body: { extra: 1 } }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/barriers', { body: [] }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/barriers?x=1'),
      'E_VALIDATION_FAILED',
      400,
    );

    const query = await http(port, 'POST', '/engine/1/queries', {
      body: { lang: 'sql', text: 'SELECT * FROM ledger', tables: ['ledger'] },
    });
    assert.equal(query.status, 200);
    assert.equal(checksOf(query)['readBarrier'], 'LEASE_READ');
    assert.deepEqual(resultsOf(query)['rows'], []);
    assertProblem(
      await http(port, 'POST', '/engine/1/queries', {
        body: { lang: 'sql', text: 'SELECT * FROM missing', tables: ['missing'] },
      }),
      'E_TABLE_NOT_FOUND',
      404,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/queries?x=1', {
        body: { lang: 'sql', text: 'SELECT * FROM ledger', tables: ['ledger'] },
      }),
      'E_VALIDATION_FAILED',
      400,
    );

    const transactionBody = {
      groups: ['1'],
      operations: [
        { table: 'ledger', op: 'PUT', key: { partitionKey: 'a' }, value: { amount: 1 } },
        { table: 'ledger', op: 'PUT', key: { partitionKey: 'b' }, value: { amount: 2 } },
      ],
    };
    const committed = await http(port, 'POST', '/engine/1/transactions', {
      body: transactionBody,
      headers: { 'Idempotency-Key': 'tx-1' },
    });
    assert.equal(committed.status, 200);
    assert.deepEqual(resultsOf(committed), {
      state: 'COMMITTED',
      prepared: { '1': 'OK' },
      entriesChanged: 2,
    });
    assert.equal(checksOf(committed)['readBarrier'], 'READ_INDEX');
    assert.equal(checksOf(committed)['idempotentDuplicate'], false);
    const replay = await http(port, 'POST', '/engine/1/transactions', {
      body: transactionBody,
      headers: { 'Idempotency-Key': 'tx-1' },
    });
    assert.equal(replay.status, 200);
    assert.equal(checksOf(replay)['idempotentDuplicate'], true);
    assert.equal(replay.body?.['applied'], committed.body?.['applied']);
    const storedA = await http(port, 'GET', '/engine/1/tables/ledger/items/a');
    assert.equal(storedA.status, 200);
    assert.deepEqual(
      asRecord(asRecord(resultsOf(storedA)['item'])['value']),
      { amount: 1 },
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/transactions', {
        body: { groups: ['2'], operations: transactionBody.operations },
      }),
      'E_CROSS_GROUP_ATOMIC_DISABLED',
      409,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/transactions', { body: {} }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/transactions?x=1', { body: transactionBody }),
      'E_VALIDATION_FAILED',
      400,
    );

    const tenantBody = {
      tenantId: 'acme',
      displayName: 'Acme',
      quota: { concurrency: 2, rows: 100, bytes: 10000 },
    };
    const createdTenant = await http(port, 'POST', '/engine/1/tenants', { body: tenantBody });
    assert.equal(createdTenant.status, 201);
    assert.equal(asRecord(createdTenant.body?.['explain']).via, 'tenancy');
    assert.equal(checksOf(createdTenant)['tenant'], 'acme');
    assert.equal(checksOf(createdTenant)['authorizedBy'], 'root@platform');
    assert.equal(typeof checksOf(createdTenant)['chain'], 'object');
    const alice = { 'X-Nova-Principal': 'u-alice' };

    const bound = await http(port, 'PUT', '/engine/1/tenants/acme/admins/u-alice');
    assert.equal(bound.status, 200);
    assert.equal(resultsOf(bound)['bound'], true);
    const boundAgain = await http(port, 'PUT', '/engine/1/tenants/acme/admins/u-alice');
    assert.equal(checksOf(boundAgain)['idempotentDuplicate'], true);
    assertProblem(
      await http(port, 'DELETE', '/engine/1/tenants/acme/admins/u-nobody'),
      'E_ADMIN_NOT_FOUND',
      404,
    );
    const boundSecond = await http(port, 'PUT', '/engine/1/tenants/acme/admins/u-carol');
    assert.equal(boundSecond.status, 200);
    const unbound = await http(port, 'DELETE', '/engine/1/tenants/acme/admins/u-carol');
    assert.equal(unbound.status, 200);
    assert.equal(resultsOf(unbound)['lastAdminRevoked'], false);

    const tenantRead = await http(port, 'GET', '/engine/1/tenants/acme', { headers: alice });
    assert.equal(tenantRead.status, 200);
    assert.equal(asRecord(tenantRead.body?.['explain']).via, 'tenancy');
    assert.equal(checksOf(tenantRead)['tenant'], 'acme');
    assert.equal(checksOf(tenantRead)['authorizedBy'], 'u-alice');
    assert.equal(
      Number(tenantRead.body?.['applied']),
      Number(checksOf(tenantRead)['epoch']),
    );

    const roles = await http(port, 'GET', '/engine/1/tenants/acme/roles', { headers: alice });
    assert.equal(roles.status, 200);
    assert.equal(Array.isArray(resultsOf(roles)['roles']), true);
    assert.equal(asRecord(roles.body?.['explain']).via, 'tenancy');
    const memberRole = await http(port, 'GET', '/engine/1/tenants/acme/roles/member', {
      headers: alice,
    });
    assert.equal(memberRole.status, 200);
    assert.equal((resultsOf(memberRole)['role'] as Record<string, unknown>)['reserved'], true);
    assertProblem(
      await http(port, 'GET', '/engine/1/tenants/acme/roles/missing', { headers: alice }),
      'E_ROLE_NOT_FOUND',
      404,
    );
    assertProblem(
      await http(port, 'GET', '/engine/1/tenants/acme/roles/member?x=1', { headers: alice }),
      'E_VALIDATION_FAILED',
      400,
    );

    const roleBody = { operations: ['novadb.table:read', 'novadb.query:execute'] };
    const definedRole = await http(port, 'PUT', '/engine/1/tenants/acme/roles/analyst', {
      body: roleBody,
      headers: alice,
    });
    assert.equal(definedRole.status, 200);
    assert.equal((resultsOf(definedRole)['role'] as Record<string, unknown>)['roleId'], 'analyst');
    assert.equal(asRecord(definedRole.body?.['explain']).via, 'tenancy');
    assert.equal(checksOf(definedRole)['tenant'], 'acme');
    const duplicateRole = await http(port, 'PUT', '/engine/1/tenants/acme/roles/analyst', {
      body: roleBody,
      headers: alice,
    });
    assert.equal(duplicateRole.status, 200);
    assert.equal(checksOf(duplicateRole)['idempotentDuplicate'], true);
    assertProblem(
      await http(port, 'PUT', '/engine/1/tenants/acme/roles/tenant-admin', {
        body: roleBody,
        headers: alice,
      }),
      'E_ROLE_RESERVED',
      409,
    );
    assertProblem(
      await http(port, 'PUT', '/engine/1/tenants/acme/roles/analyst?x=1', {
        body: roleBody,
        headers: alice,
      }),
      'E_VALIDATION_FAILED',
      400,
    );

    const binding = await http(port, 'PUT', '/engine/1/tenants/acme/bindings/u-bob/analyst', {
      body: {},
      headers: alice,
    });
    assert.equal(binding.status, 200);
    assert.equal(resultsOf(binding)['bound'], true);
    const bindingId = String(resultsOf(binding)['bindingId']);
    const duplicateBinding = await http(port, 'PUT', '/engine/1/tenants/acme/bindings/u-bob/analyst', {
      body: {},
      headers: alice,
    });
    assert.equal(checksOf(duplicateBinding)['idempotentDuplicate'], true);
    assertProblem(
      await http(port, 'PUT', '/engine/1/tenants/acme/bindings/u-bob/analyst?x=1', {
        body: {},
        headers: alice,
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    assertProblem(
      await http(port, 'DELETE', '/engine/1/tenants/acme/bindings/u-bob/analyst?x=1', {
        headers: alice,
      }),
      'E_VALIDATION_FAILED',
      400,
    );
    const revoked = await http(
      port,
      'DELETE',
      `/engine/1/tenants/acme/bindings/u-bob/analyst?bindingId=${encodeURIComponent(bindingId)}`,
      { headers: alice },
    );
    assert.equal(revoked.status, 200);
    assert.equal(resultsOf(revoked)['revoked'], 1);
    assertProblem(
      await http(port, 'DELETE', '/engine/1/tenants/acme/bindings/u-bob/analyst', { headers: alice }),
      'E_BINDING_NOT_FOUND',
      404,
    );

    const quotas = await http(port, 'GET', '/engine/1/tenants/acme/quotas', { headers: alice });
    assert.equal(quotas.status, 200);
    assert.equal(asRecord(quotas.body?.['explain']).via, 'tenancy');
    assert.equal((resultsOf(quotas)['quotas'] as unknown[]).length >= 1, true);
    const quota = await http(port, 'PUT', '/engine/1/tenants/acme/quotas/reporting.daily', {
      body: { limits: { concurrency: 1, rows: 10, bytes: 1000 } },
      headers: alice,
    });
    assert.equal(quota.status, 200);
    assert.equal(resultsOf(quota)['scope'], 'acme/reporting/daily');
    assertProblem(
      await http(port, 'PUT', '/engine/1/tenants/acme/quotas/reporting.daily?x=1', {
        body: { limits: { concurrency: 1, rows: 10, bytes: 1000 } },
        headers: alice,
      }),
      'E_VALIDATION_FAILED',
      400,
    );

    const audit = await http(port, 'GET', '/engine/1/tenants/acme/audit', { headers: alice });
    assert.equal(audit.status, 200);
    assert.equal(resultsOf(audit)['writer'], 'tenant/acme');
    assert.equal(Array.isArray(resultsOf(audit)['entries']), true);
    assert.equal(asRecord(audit.body?.['explain']).via, 'tenancy');
    assertProblem(
      await http(port, 'GET', '/engine/1/tenants/acme/audit?writer=platform', { headers: alice }),
      'E_AUDIT_WRITER_ESCAPE',
      403,
    );
    assertProblem(
      await http(port, 'GET', '/engine/1/tenants/acme/audit?x=1', { headers: alice }),
      'E_VALIDATION_FAILED',
      400,
    );

    const grantBody = {
      operations: ['novadb.table:read'],
      ttlSeconds: 600,
      reason: 'ticket 4711: disputed row',
      approverId: 'u-alice',
    };
    const grant = await http(port, 'POST', '/engine/1/tenants/acme/support-grants', {
      body: grantBody,
    });
    assert.equal(grant.status, 200);
    const grantRecord = resultsOf(grant)['grant'] as Record<string, unknown>;
    assert.equal(grantRecord['status'], 'ACTIVE');
    assert.equal(checksOf(grant)['tenant'], 'acme');
    const revokedGrant = await http(
      port,
      'DELETE',
      `/engine/1/tenants/acme/support-grants/${String(grantRecord['grantId'])}`,
    );
    assert.equal(revokedGrant.status, 200);
    assert.equal((resultsOf(revokedGrant)['grant'] as Record<string, unknown>)['status'], 'REVOKED');
    assertProblem(
      await http(port, 'DELETE', '/engine/1/tenants/acme/support-grants/sg-9999'),
      'E_SUPPORT_GRANT_NOT_FOUND',
      404,
    );
    assertProblem(
      await http(port, 'POST', '/engine/1/tenants/acme/support-grants?x=1', { body: grantBody }),
      'E_VALIDATION_FAILED',
      400,
    );

    assertProblem(
      await http(port, 'POST', '/engine/1/queries', {
        body: { lang: 'sql', text: 'SELECT * FROM ledger', tables: ['ledger'] },
        headers: { 'X-Nova-Tenant': 'acme', 'X-Nova-Principal': 'u-outsider' },
      }),
      'E_TENANT_MISMATCH',
      403,
    );

    const roleDeleted = await http(port, 'DELETE', '/engine/1/tenants/acme/roles/analyst', {
      headers: alice,
    });
    assert.equal(roleDeleted.status, 200);
    assertProblem(
      await http(port, 'DELETE', '/engine/1/tenants/acme/roles/analyst', { headers: alice }),
      'E_ROLE_NOT_FOUND',
      404,
    );
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('engine gateway honours federation read-only topology flags on reads and writes', async () => {
  const { node: readOnlyNode, dir: readOnlyDir } = makeNode({
    federation: () => ({
      acceptLocalWrites: false,
      ownsPath: () => false,
      authorize: () => undefined,
      start: () => undefined,
      stop: () => Promise.resolve(),
      reloadTransportTls: () => Promise.resolve({ tlsReloads: 0 }),
      onApplied: () => undefined,
      summary: () => ({ allow: [], timeoutMs: null, quotaPerMinute: null, remoteKnowsLocalWatermark: false }),
      registerRoutes: () => undefined,
    }),
  });
  const { node: writableNode, dir: writableDir } = makeNode({
    nodeId: 'n2',
    federation: () => ({
      acceptLocalWrites: true,
      ownsPath: () => false,
      authorize: () => undefined,
      start: () => undefined,
      stop: () => Promise.resolve(),
      reloadTransportTls: () => Promise.resolve({ tlsReloads: 0 }),
      onApplied: () => undefined,
      summary: () => ({ allow: [], timeoutMs: null, quotaPerMinute: null, remoteKnowsLocalWatermark: false }),
      registerRoutes: () => undefined,
    }),
  });
  const readOnlyAddress = await readOnlyNode.start();
  const writableAddress = await writableNode.start();
  try {
    await waitFor(
      async () => (await http(readOnlyAddress.httpPort, 'GET', '/engine/1/tables')).status === 200,
      5000,
    );
    assertProblem(
      await http(readOnlyAddress.httpPort, 'POST', '/engine/1/tables', {
        body: { tableName: 'blocked', key: { partitionKey: 'pk' } },
      }),
      'E_FEDERATION_READ_ONLY',
      409,
    );
    await waitFor(
      async () => (await http(writableAddress.httpPort, 'GET', '/engine/1/tables')).status === 200,
      5000,
    );
    const writable = await http(writableAddress.httpPort, 'POST', '/engine/1/tables', {
      body: { tableName: 'allowed', key: { partitionKey: 'pk' } },
    });
    assert.equal(writable.status, 202);
  } finally {
    await readOnlyNode.close();
    await writableNode.close();
    rmSync(readOnlyDir, { recursive: true, force: true });
    rmSync(writableDir, { recursive: true, force: true });
  }
});

interface ClusterMember {
  readonly id: string;
  readonly node: ClusterNode;
  readonly dir: string;
  readonly httpPort: number;
}

test('three-node cluster forwards engine requests to the leader, converges and survives leader loss', async () => {
  const ids = ['n1', 'n2', 'n3'];
  const raftPorts: number[] = [];
  for (let index = 0; index < ids.length; index += 1) raftPorts.push(await freePort());
  const raftConfig: Partial<RaftConfig> = {
    electionTimeoutMs: 300,
    heartbeatIntervalMs: 40,
    leaseDurationMs: 150,
    rpcTimeoutMs: 200,
    snapshotThresholdEntries: 1000,
    tickIntervalMs: 10,
  };
  const members: ClusterMember[] = ids.map((id, index) => {
    const peers = ids
      .filter((other) => other !== id)
      .map((other) => ({
        nodeId: other,
        host: '127.0.0.1',
        port: raftPorts[ids.indexOf(other)] as number,
      }));
    const dir = tempDir();
    const node = new ClusterNode({
      nodeId: id,
      host: '127.0.0.1',
      raftPort: raftPorts[index] as number,
      httpPort: 0,
      peers,
      groups: 1,
      dataDir: dir,
      raft: raftConfig,
      operationTimeoutMs: 1500,
    });
    return { id, node, dir, httpPort: 0 };
  });
  const httpPorts = await Promise.all(members.map(async (member) => (await member.node.start()).httpPort));
  const started: ClusterMember[] = members.map((member, index) => ({
    ...member,
    httpPort: httpPorts[index] as number,
  }));
  const activeIds = new Set(ids);
  const leaderOf = async (): Promise<string | null> => {
    const reported: string[] = [];
    for (const member of started) {
      if (!activeIds.has(member.id)) continue;
      let reply: Reply;
      try {
        reply = await http(member.httpPort, 'GET', '/control/cluster/groups');
      } catch {
        return null;
      }
      if (reply.status !== 200) return null;
      const rows = resultsOf(reply)['groups'] as Array<Record<string, unknown>>;
      const row = rows[0];
      if (row === undefined) return null;
      const leaderId = row['leaderId'];
      const role = row['role'];
      if (typeof leaderId !== 'string' || leaderId.length === 0) return null;
      if (role !== (leaderId === member.id ? 'leader' : 'follower')) return null;
      reported.push(leaderId);
    }
    if (reported.length === 0) return null;
    return reported.every((value) => value === reported[0]) ? (reported[0] as string) : null;
  };
  const digestsOf = async (): Promise<string[] | null> => {
    const digests: string[] = [];
    for (const member of started) {
      if (!activeIds.has(member.id)) continue;
      try {
        const reply = await http(member.httpPort, 'GET', '/kv/1');
        if (reply.status !== 200) return null;
        digests.push(String((resultsOf(reply)['dump'] as Record<string, unknown>)['digest']));
      } catch {
        return null;
      }
    }
    return digests;
  };
  const portOf = (id: string): number => {
    const found = started.find((member) => member.id === id);
    assert.ok(found !== undefined);
    return found.httpPort;
  };
  let leaderId = '';
  try {
    await waitFor(async () => (await leaderOf()) !== null, 12000);
    leaderId = (await leaderOf()) as string;
    const followerIds = ids.filter((id) => id !== leaderId);
    const followerA = followerIds[0] as string;
    const followerB = followerIds[1] as string;
    const followerAPort = portOf(followerA);
    const followerBPort = portOf(followerB);

    const partition = await http(followerAPort, 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: [leaderId], on: true },
    });
    assert.equal(partition.status, 200);
    assertProblem(await http(followerAPort, 'GET', '/engine/1/tables'), 'E_NO_QUORUM', 503);
    assertProblem(
      await http(followerAPort, 'POST', '/engine/1/tables', {
        body: { tableName: 'blocked', key: { partitionKey: 'pk' } },
      }),
      'E_NO_QUORUM',
      503,
    );
    const healed = await http(
      followerAPort,
      'DELETE',
      `/control/cluster/partitions/1-${leaderId}`,
    );
    assert.equal(healed.status, 200);

    const created = await http(followerAPort, 'POST', '/engine/1/tables', {
      body: { tableName: 'orders', key: { partitionKey: 'pk' } },
      headers: { 'Idempotency-Key': 'fwd-table-1' },
    });
    assert.equal(created.status, 202);
    const createdJobId = resultsOf(created)['jobId'];
    assert.equal(checksOf(created)['idempotentDuplicate'], false);
    const duplicateCreated = await http(followerAPort, 'POST', '/engine/1/tables', {
      body: { tableName: 'orders', key: { partitionKey: 'pk' } },
      headers: { 'Idempotency-Key': 'fwd-table-1' },
    });
    assert.equal(duplicateCreated.status, 202);
    assert.equal(resultsOf(duplicateCreated)['jobId'], createdJobId);
    assert.equal(checksOf(duplicateCreated)['idempotentDuplicate'], true);

    const put = await http(followerAPort, 'PUT', '/engine/1/tables/orders/items/a', {
      body: { amount: 5 },
      headers: { 'If-None-Match': '*' },
    });
    assert.equal(put.status, 200);
    assert.equal(put.headers.get('etag'), '"v1"');
    const readFromOther = await http(followerBPort, 'GET', '/engine/1/tables/orders/items/a');
    assert.equal(readFromOther.status, 200);
    assert.equal(checksOf(readFromOther)['readBarrier'], 'LEASE_READ');
    assert.deepEqual(
      ((resultsOf(readFromOther)['item'] as Record<string, unknown>)['value'] as Record<string, unknown>)['amount'],
      5,
    );
    assertProblem(
      await http(followerBPort, 'GET', '/engine/1/tables/orders/items/missing'),
      'E_ITEM_NOT_FOUND',
      404,
    );
    const listed = await http(followerBPort, 'GET', '/engine/1/tables');
    assert.equal(listed.status, 200);
    assert.equal(
      (resultsOf(listed)['tables'] as Array<Record<string, unknown>>).some(
        (table) => table['tableName'] === 'orders',
      ),
      true,
    );

    const queryFromFollower = await http(followerBPort, 'POST', '/engine/1/queries', {
      body: { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'] },
    });
    assert.equal(queryFromFollower.status, 200);
    assert.equal(checksOf(queryFromFollower)['readBarrier'], 'LEASE_READ');
    assert.equal(Array.isArray(resultsOf(queryFromFollower)['rows']), true);
    const tenantFromFollower = await http(followerBPort, 'POST', '/engine/1/tenants', {
      body: {
        tenantId: 'acme',
        displayName: 'Acme',
        quota: { concurrency: 2, rows: 100, bytes: 10000 },
      },
    });
    assert.equal(tenantFromFollower.status, 201);
    assert.equal(asRecord(tenantFromFollower.body?.['explain']).via, 'tenancy');
    assert.equal(checksOf(tenantFromFollower)['tenant'], 'acme');
    const roleFromFollower = await http(followerAPort, 'PUT', '/engine/1/tenants/acme/roles/reader', {
      body: { operations: ['novadb.table:read'] },
    });
    assert.equal(roleFromFollower.status, 200);
    assert.equal(asRecord(roleFromFollower.body?.['explain']).via, 'tenancy');
    assert.equal(checksOf(roleFromFollower)['tenant'], 'acme');
    const auditFromFollower = await http(followerBPort, 'GET', '/engine/1/tenants/acme/audit');
    assert.equal(auditFromFollower.status, 200);
    assert.equal(resultsOf(auditFromFollower)['writer'], 'tenant/acme');

    await waitFor(async () => {
      const digests = await digestsOf();
      return digests !== null && digests.length === 3 && digests.every((digest) => digest === digests[0]);
    }, 5000);

    const dying = started.find((member) => member.id === leaderId) as ClusterMember;
    await dying.node.close();
    activeIds.delete(leaderId);
    await waitFor(async () => (await leaderOf()) !== null, 12000);
    const nextLeaderId = (await leaderOf()) as string;
    const remaining = ids.filter((id) => activeIds.has(id));
    const nextFollowerId = remaining.find((id) => id !== nextLeaderId) as string;
    let nextWrite: Reply = await http(portOf(nextFollowerId), 'PUT', '/engine/1/tables/orders/items/b', {
      body: { amount: 9 },
    });
    if (nextWrite.status !== 200) {
      await waitFor(async () => {
        nextWrite = await http(portOf(nextFollowerId), 'PUT', '/engine/1/tables/orders/items/b', {
          body: { amount: 9 },
        });
        return nextWrite.status === 200;
      }, 5000);
    }
    assert.equal(nextWrite.status, 200, JSON.stringify(nextWrite.body));
    assert.equal(nextWrite.headers.get('etag'), '"v1"');
    const survivingRead = await http(portOf(nextFollowerId), 'GET', '/engine/1/tables/orders/items/a');
    assert.equal(survivingRead.status, 200);
    assert.deepEqual(
      ((resultsOf(survivingRead)['item'] as Record<string, unknown>)['value'] as Record<string, unknown>)['amount'],
      5,
    );
    await waitFor(async () => {
      const digests = await digestsOf();
      return digests !== null && digests.length === 2 && digests.every((digest) => digest === digests[0]);
    }, 5000);
  } finally {
    for (const member of started) {
      await member.node.close().catch(() => undefined);
      rmSync(member.dir, { recursive: true, force: true });
    }
  }
});
