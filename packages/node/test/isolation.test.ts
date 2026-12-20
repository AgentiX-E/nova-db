import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chainDigest } from '@agentix-e/db-node/audit';
import { parseUserConfig } from '../src/config.ts';
import { canonicalJson } from '../src/envelope.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import type { TableDefinition } from '@agentix-e/novadb-specs';
import { Engine } from '../src/store/engine.ts';
import { encodeFrame } from '../src/store/wal.ts';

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

const QUOTA = { concurrency: 8, rows: 100, bytes: 100_000 };

async function start(limits: Record<string, number> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-isolation-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    limits: { requestsPerMinute: 600, ...limits },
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
  assert.ok(result.json !== null);
  return asRecord(result.json.results);
}

function problemOf(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  const body = asRecord(result.json);
  assert.equal(body.code, code);
  return body;
}

function asPrincipal(principal: string): Record<string, string> {
  return { 'X-Nova-Principal': principal };
}

function tenantHeaders(tenantId: string): Record<string, string> {
  return { 'X-Nova-Tenant': tenantId };
}

async function createTenant(
  base: string,
  tenantId: string,
  quota: Record<string, number> = QUOTA,
  ceiling?: Record<string, unknown>,
): Promise<void> {
  const created = await call(base, 'POST', '/tenants', {
    tenantId,
    displayName: tenantId,
    quota,
    ...(ceiling === undefined ? {} : { ceiling }),
  });
  assert.equal(created.status, 201);
}

function verifyAudit(entries: readonly Record<string, unknown>[], writer: string): void {
  let prev = '0'.repeat(64);
  entries.forEach((entry, index) => {
    const chain = asRecord(entry.chain);
    assert.equal(chain.writer, writer);
    assert.equal(chain.seq, index + 1);
    assert.equal(chain.prev, prev);
    assert.equal(entry.id, `evt-${writer.replaceAll('/', '-')}-${String(index + 1).padStart(5, '0')}`);
    const hash = chainDigest(
      `${prev}\n${canonicalJson({ operation: entry.operation, tenant: entry.tenant, atEpoch: entry.atEpoch })}`,
    );
    assert.equal(chain.hash, hash);
    prev = hash;
  });
}

test('tenant key space isolates tables, items, views, manifests, jobs and queries', async () => {
  const ts = await start();
  const acme = tenantHeaders('acme');
  try {
    await createTenant(ts.base, 'acme');
    assert.equal(
      (await call(ts.base, 'POST', '/tables', {
        tableName: 'orders',
        key: { partitionKey: 'pk', sortKey: 'sk' },
      })).status,
      202,
    );
    assert.equal(
      (await call(ts.base, 'POST', '/tables', {
        tableName: 'orders',
        key: { partitionKey: 'pk', sortKey: 'sk' },
      }, acme)).status,
      202,
    );
    assert.equal(
      (await call(ts.base, 'POST', '/tables', { tableName: 'only_default', key: { partitionKey: 'id' } })).status,
      202,
    );
    const acmeOnly = await call(ts.base, 'POST', '/tables', {
      tableName: 'only_acme',
      key: { partitionKey: 'id' },
    }, acme);
    assert.equal(acmeOnly.status, 202);
    const acmeJobId = resultsOf(acmeOnly).jobId;
    assert.equal(typeof acmeJobId, 'string');

    const itemPath = '/tables/orders/items/p1?sortKey=s1';
    assert.equal((await call(ts.base, 'PUT', itemPath, { v: 'default' })).status, 200);
    assert.equal((await call(ts.base, 'PUT', itemPath, { v: 'acme' }, acme)).status, 200);
    const defaultItem = asRecord(resultsOf(await call(ts.base, 'GET', itemPath)).item);
    const acmeItem = asRecord(resultsOf(await call(ts.base, 'GET', itemPath, undefined, acme)).item);
    assert.deepEqual(defaultItem.value, { v: 'default' });
    assert.deepEqual(acmeItem.value, { v: 'acme' });
    assert.equal(defaultItem.version, 1);
    assert.equal(acmeItem.version, 1);

    const defaultTables = (resultsOf(await call(ts.base, 'GET', '/tables')).tables as Record<string, unknown>[])
      .map((entry) => entry.tableName);
    const acmeTables = (resultsOf(await call(ts.base, 'GET', '/tables', undefined, acme)).tables as Record<string, unknown>[])
      .map((entry) => entry.tableName);
    assert.deepEqual(defaultTables.sort(), ['only_default', 'orders']);
    assert.deepEqual(acmeTables.sort(), ['only_acme', 'orders']);
    assert.equal((await call(ts.base, 'GET', '/tables/only_acme', undefined, acme)).status, 200);
    problemOf(await call(ts.base, 'GET', '/tables/only_acme'), 404, 'E_TABLE_NOT_FOUND');

    assert.equal((await call(ts.base, 'POST', '/views', {
      name: 'report',
      lang: 'sql',
      columns: { id: 'INT64' },
    })).status, 201);
    assert.equal((await call(ts.base, 'POST', '/views', {
      name: 'report',
      lang: 'sql',
      columns: { id: 'INT64', extra: 'STRING' },
    }, acme)).status, 201);
    const defaultView = asRecord(resultsOf(await call(ts.base, 'GET', '/views/report')).view);
    const acmeView = asRecord(resultsOf(await call(ts.base, 'GET', '/views/report', undefined, acme)).view);
    assert.notEqual(defaultView.digest, acmeView.digest);
    assert.deepEqual(defaultView.declaration, { columns: { id: 'INT64' } });
    assert.deepEqual(acmeView.declaration, { columns: { id: 'INT64', extra: 'STRING' } });
    assert.equal((await call(ts.base, 'PATCH', '/tables/orders', {
      analyticsPolicy: { sql: 'report' },
    }, acme)).status, 200);
    problemOf(await call(ts.base, 'DELETE', '/views/report', undefined, acme), 409, 'E_VIEW_REFERENCED');
    assert.equal((await call(ts.base, 'DELETE', '/views/report')).status, 204);
    problemOf(await call(ts.base, 'GET', '/views/report'), 404, 'E_VIEW_NOT_FOUND');
    assert.equal((resultsOf(await call(ts.base, 'GET', '/views', undefined, acme)).views as unknown[]).length, 1);

    const defaultManifests = resultsOf(await call(ts.base, 'GET', '/manifests')).manifests as Record<string, unknown>[];
    const acmeManifests = resultsOf(await call(ts.base, 'GET', '/manifests', undefined, acme)).manifests as Record<string, unknown>[];
    assert.equal(defaultManifests.length, 2);
    assert.equal(acmeManifests.length, 3);
    const acmeManifestId = String(acmeManifests[0]!.manifestId);
    assert.ok(defaultManifests.every((manifest) => manifest.manifestId !== acmeManifestId));
    assert.equal((await call(ts.base, 'GET', `/manifests/${acmeManifestId}`, undefined, acme)).status, 200);
    problemOf(await call(ts.base, 'GET', `/manifests/${acmeManifestId}`), 404, 'E_MANIFEST_NOT_FOUND');

    const defaultQuery = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders',
      tables: ['orders'],
    });
    const acmeQuery = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders',
      tables: ['orders'],
    }, acme);
    const defaultRows = resultsOf(defaultQuery).rows as Record<string, unknown>[];
    const acmeRows = resultsOf(acmeQuery).rows as Record<string, unknown>[];
    assert.equal(defaultRows.length, 1);
    assert.equal(acmeRows.length, 1);
    assert.equal(defaultRows[0]!.v, 'default');
    assert.equal(acmeRows[0]!.v, 'acme');
    problemOf(await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM only_acme',
      tables: ['only_acme'],
    }), 404, 'E_TABLE_NOT_FOUND');

    assert.equal((await call(ts.base, 'GET', `/jobs/${String(acmeJobId)}`, undefined, acme)).status, 200);
    problemOf(await call(ts.base, 'GET', `/jobs/${String(acmeJobId)}`), 404, 'E_JOB_NOT_FOUND');
    const acmeJob = await call(ts.base, 'POST', '/jobs', {
      kind: 'CREATE_TABLE',
      tableName: 'jobs_only',
      key: { partitionKey: 'id' },
    }, acme);
    assert.equal(acmeJob.status, 202);
    const defaultJobIds = (resultsOf(await call(ts.base, 'GET', '/jobs')).jobs as Record<string, unknown>[])
      .map((job) => job.jobId);
    const acmeJobIds = (resultsOf(await call(ts.base, 'GET', '/jobs', undefined, acme)).jobs as Record<string, unknown>[])
      .map((job) => job.jobId);
    assert.ok(!defaultJobIds.includes(resultsOf(acmeJob).jobId));
    assert.ok(acmeJobIds.includes(resultsOf(acmeJob).jobId));
    assert.ok(acmeJobIds.includes(acmeJobId));
    problemOf(await call(ts.base, 'GET', '/tables/jobs_only'), 404, 'E_TABLE_NOT_FOUND');
    assert.equal((await call(ts.base, 'GET', '/tables/jobs_only', undefined, acme)).status, 200);

    assert.equal((await call(ts.base, 'POST', '/transactions', {
      operations: [{ table: 'orders', op: 'PUT', key: { partitionKey: 'p2', sortKey: 's2' }, value: { v: 'tx' } }],
    }, acme)).status, 200);
    problemOf(await call(ts.base, 'GET', '/tables/orders/items/p2?sortKey=s2'), 404, 'E_ITEM_NOT_FOUND');
    const txItem = asRecord(resultsOf(await call(ts.base, 'GET', '/tables/orders/items/p2?sortKey=s2', undefined, acme)).item);
    assert.deepEqual(txItem.value, { v: 'tx' });
  } finally {
    await ts.close();
  }
});

test('membership and RBAC operations gate tenant data-plane requests', async () => {
  const ts = await start();
  const acme = tenantHeaders('acme');
  const alice = asPrincipal('alice');
  try {
    await createTenant(ts.base, 'acme');
    assert.equal((await call(ts.base, 'PUT', '/tenants/acme/admins/alice')).status, 200);
    assert.equal((await call(ts.base, 'GET', '/tables', undefined, { ...acme, ...alice })).status, 200);
    assert.equal((await call(ts.base, 'GET', '/tables')).status, 200);
    assert.equal((await call(ts.base, 'GET', '/tables', undefined, asPrincipal('bob'))).status, 200);
    problemOf(
      await call(ts.base, 'GET', '/tables', undefined, { ...acme, ...asPrincipal('bob') }),
      403,
      'E_TENANT_MISMATCH',
    );
    problemOf(await call(ts.base, 'GET', '/tables', undefined, tenantHeaders('ghost')), 404, 'E_TENANT_NOT_FOUND');
    problemOf(
      await call(ts.base, 'GET', '/tables', undefined, { ...tenantHeaders('ghost'), ...asPrincipal('bob') }),
      403,
      'E_TENANT_MISMATCH',
    );
    assert.equal((await call(ts.base, 'POST', '/tables', {
      tableName: 'orders',
      key: { partitionKey: 'id' },
    }, { ...acme, ...alice })).status, 202);

    const roles: Record<string, readonly string[]> = {
      reader: ['novadb.table:read'],
      analyst: ['novadb.table:read', 'novadb.query:execute'],
      viewer: ['novadb.table:read', 'novadb.view:read'],
      binder: ['novadb.table:read', 'novadb.table:write'],
    };
    for (const [roleId, operations] of Object.entries(roles)) {
      assert.equal((await call(ts.base, 'PUT', `/tenants/acme/roles/${roleId}`, { operations }, alice)).status, 200);
    }
    const bind = (principal: string, roleId: string, effect?: string): Promise<HttpResult> =>
      call(ts.base, 'PUT', `/tenants/acme/bindings/${principal}/${roleId}`, effect === undefined ? {} : { effect }, alice);

    assert.equal((await bind('bob', 'reader')).status, 200);
    const bob = asPrincipal('bob');
    assert.equal((await call(ts.base, 'GET', '/tables', undefined, { ...acme, ...bob })).status, 200);
    problemOf(await call(ts.base, 'POST', '/tables', { tableName: 'x', key: { partitionKey: 'id' } }, { ...acme, ...bob }), 403, 'E_AUTHZ_FORBIDDEN');
    problemOf(await call(ts.base, 'POST', '/queries', { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'] }, { ...acme, ...bob }), 403, 'E_AUTHZ_FORBIDDEN');
    problemOf(await call(ts.base, 'GET', '/views', undefined, { ...acme, ...bob }), 403, 'E_AUTHZ_FORBIDDEN');
    problemOf(await call(ts.base, 'POST', '/jobs', { kind: 'ANALYTICS_BACKFILL', tableName: 'orders' }, { ...acme, ...bob }), 403, 'E_AUTHZ_FORBIDDEN');
    problemOf(await call(ts.base, 'POST', '/transactions', {
      operations: [{ table: 'orders', op: 'PUT', key: { partitionKey: 'k' }, value: { a: 1 } }],
    }, { ...acme, ...bob }), 403, 'E_AUTHZ_FORBIDDEN');

    assert.equal((await bind('bob', 'analyst')).status, 200);
    const bobQuery = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders',
      tables: ['orders'],
    }, { ...acme, ...bob });
    assert.equal(bobQuery.status, 200);
    assert.equal((resultsOf(bobQuery).rows as unknown[]).length, 0);

    assert.equal((await bind('eva', 'reader', 'DENY')).status, 200);
    assert.equal((await bind('eva', 'analyst')).status, 200);
    problemOf(
      await call(ts.base, 'GET', '/tables', undefined, { ...acme, ...asPrincipal('eva') }),
      403,
      'E_AUTHZ_FORBIDDEN',
    );

    assert.equal((await bind('charlie', 'viewer')).status, 200);
    const charlie = asPrincipal('charlie');
    assert.equal((await call(ts.base, 'GET', '/views', undefined, { ...acme, ...charlie })).status, 200);
    problemOf(
      await call(ts.base, 'DELETE', '/views/report', undefined, { ...acme, ...charlie }),
      403,
      'E_AUTHZ_FORBIDDEN',
    );

    assert.equal((await bind('dana', 'binder')).status, 200);
    const dana = asPrincipal('dana');
    assert.equal((await call(ts.base, 'POST', '/tables', {
      tableName: 'dana_t',
      key: { partitionKey: 'id' },
    }, { ...acme, ...dana })).status, 202);

    assert.equal((await call(ts.base, 'DELETE', '/tenants/acme/bindings/bob/analyst', undefined, alice)).status, 200);
    problemOf(await call(ts.base, 'POST', '/queries', { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'] }, { ...acme, ...bob }), 403, 'E_AUTHZ_FORBIDDEN');
    assert.equal((await call(ts.base, 'GET', '/tables', undefined, { ...acme, ...bob })).status, 200);
    assert.equal((await call(ts.base, 'DELETE', '/tenants/acme/bindings/bob/reader', undefined, alice)).status, 200);
    problemOf(
      await call(ts.base, 'GET', '/tables', undefined, { ...acme, ...bob }),
      403,
      'E_TENANT_MISMATCH',
    );
  } finally {
    await ts.close();
  }
});

test('tenant quota enforces rows, bytes, atomic batches and concurrency with 429', async () => {
  const ts = await start();
  const small = tenantHeaders('small');
  try {
    await createTenant(ts.base, 'small', { concurrency: 1, rows: 2, bytes: 40 }, {
      concurrency: 4,
      rows: 10,
      bytes: 1000,
    });
    assert.equal((await call(ts.base, 'POST', '/tables', {
      tableName: 'qt',
      key: { partitionKey: 'id' },
    }, small)).status, 202);
    assert.equal((await call(ts.base, 'PUT', '/tables/qt/items/a', { v: 1 }, small)).status, 200);
    assert.equal((await call(ts.base, 'PUT', '/tables/qt/items/b', { v: 2 }, small)).status, 200);

    const overRows = await call(ts.base, 'PUT', '/tables/qt/items/c', { v: 3 }, small);
    const rowsBody = problemOf(overRows, 429, 'E_QUOTA_EXCEEDED');
    assert.equal(overRows.headers.get('retry-after'), '1');
    const rowsContext = asRecord(rowsBody.context);
    assert.equal(rowsContext.dimension, 'rows');
    assert.equal(rowsContext.limit, 2);
    assert.equal(rowsContext.used, 3);
    assert.equal(rowsContext.retryAfterSeconds, 1);
    problemOf(await call(ts.base, 'GET', '/tables/qt/items/c', undefined, small), 404, 'E_ITEM_NOT_FOUND');
    assert.equal(asRecord(resultsOf(await call(ts.base, 'GET', '/tables/qt/diagnostics', undefined, small))).liveItemCount, 2);

    const big = '12345678901234567890123456789012';
    const overBytes = await call(ts.base, 'PUT', '/tables/qt/items/a', { v: big }, small);
    const bytesBody = problemOf(overBytes, 429, 'E_QUOTA_EXCEEDED');
    const bytesContext = asRecord(bytesBody.context);
    assert.equal(bytesContext.dimension, 'bytes');
    assert.equal(bytesContext.limit, 40);
    assert.equal(bytesContext.used, 47);
    assert.deepEqual(asRecord(resultsOf(await call(ts.base, 'GET', '/tables/qt/items/a', undefined, small)).item).value, { v: 1 });

    assert.equal((await call(ts.base, 'PUT', '/tables/qt/items/a', { v: 9 }, small)).status, 200);
    const atomicRows = await call(ts.base, 'POST', '/tables/qt/items', {
      items: [
        { op: 'PUT', key: { partitionKey: 'd' }, value: { v: 1 } },
        { op: 'PUT', key: { partitionKey: 'a' }, value: { v: 10 } },
      ],
    }, small);
    problemOf(atomicRows, 429, 'E_QUOTA_EXCEEDED');
    problemOf(await call(ts.base, 'GET', '/tables/qt/items/d', undefined, small), 404, 'E_ITEM_NOT_FOUND');
    assert.deepEqual(asRecord(resultsOf(await call(ts.base, 'GET', '/tables/qt/items/a', undefined, small)).item).value, { v: 9 });

    assert.equal((await call(ts.base, 'POST', '/tables/qt/items', {
      items: [
        { op: 'DELETE', key: { partitionKey: 'b' } },
        { op: 'PUT', key: { partitionKey: 'd' }, value: { v: 4 } },
      ],
    }, small)).status, 200);
    problemOf(await call(ts.base, 'GET', '/tables/qt/items/b', undefined, small), 404, 'E_ITEM_NOT_FOUND');
    assert.equal((await call(ts.base, 'DELETE', '/tables/qt/items/d', undefined, small)).status, 204);
    assert.equal((await call(ts.base, 'PUT', '/tables/qt/items/c', { v: 5 }, small)).status, 200);

    assert.equal((await call(ts.base, 'PATCH', '/tenants/small', {
      quota: { concurrency: 1, rows: 1, bytes: 1000 },
    })).status, 200);
    const lowered = await call(ts.base, 'PUT', '/tables/qt/items/a', { v: 7 }, small);
    const loweredContext = asRecord(problemOf(lowered, 429, 'E_QUOTA_EXCEEDED').context);
    assert.equal(loweredContext.dimension, 'rows');
    assert.equal(loweredContext.limit, 1);
    assert.equal(loweredContext.used, 2);

    const release = ts.server.engine.enterTenant('small');
    assert.throws(() => ts.server.engine.enterTenant('small'), { code: 'E_QUOTA_EXCEEDED' });
    release();
    release();
    const next = ts.server.engine.enterTenant('small');
    next();
    next();
    const noop = ts.server.engine.enterTenant('default');
    noop();

    assert.equal((await call(ts.base, 'PATCH', '/tenants/small', {
      quota: { concurrency: 2, rows: 10, bytes: 1000 },
    })).status, 200);
    const firstSlot = ts.server.engine.enterTenant('small');
    const secondSlot = ts.server.engine.enterTenant('small');
    assert.throws(() => ts.server.engine.enterTenant('small'), { code: 'E_QUOTA_EXCEEDED' });
    firstSlot();
    secondSlot();

    assert.equal((await call(ts.base, 'PATCH', '/tenants/small', {
      quota: { concurrency: 1, rows: 10, bytes: 1000 },
    })).status, 200);
    const payload = JSON.stringify({ v: 8 });
    const rawStatus = await new Promise<number>((resolve, reject) => {
      const { hostname, port } = new URL(ts.base);
      const req = httpRequest({
        hostname,
        port: Number(port),
        path: '/tables/qt/items/net',
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'content-length': String(payload.length),
          'x-nova-tenant': 'small',
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.write(payload.slice(0, 3));
      setTimeout(() => {
        void (async () => {
          try {
            const blocked = await call(ts.base, 'GET', '/tables', undefined, small);
            const context = asRecord(problemOf(blocked, 429, 'E_QUOTA_EXCEEDED').context);
            assert.equal(context.dimension, 'concurrency');
            assert.equal(blocked.headers.get('retry-after'), '1');
            req.end(payload.slice(3));
          } catch (error) {
            req.destroy();
            reject(error as Error);
          }
        })();
      }, 60);
    });
    assert.equal(rawStatus, 200);
    assert.equal((await call(ts.base, 'POST', '/tables', {
      tableName: 'after_net',
      key: { partitionKey: 'id' },
    }, small)).status, 202);
  } finally {
    await ts.close();
  }
});

test('WAL replay preserves tenant key space, quota usage and audit heads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-replay-tenant-'));
  const limits = { maxItemBytes: 4096, maxBatchItems: 100, defaultPageSize: 10, maxPageSize: 100 };
  try {
    const first = Engine.open({ dataDir: dir, fsync: false, limits });
    first.createTenant({
      tenantId: 'small',
      displayName: 'Small',
      quota: { concurrency: 2, rows: 2, bytes: 1000 },
    }, 'root@platform');
    first.createTableJob({ tableName: 'qt', key: { partitionKey: 'id' } }, 'small');
    first.createTable({ tableName: 'default_t', key: { partitionKey: 'id' } });
    first.putItem('qt', { partitionKey: 'a' }, { v: 1 }, { tenant: 'small' });
    first.putItem('qt', { partitionKey: 'b' }, { v: 2 }, { tenant: 'small' });
    const headBefore = first.auditHead('small');
    const smallManifest = first.listManifests(undefined, undefined, 'small').manifests[0]!;
    first.close();

    const reopened = Engine.open({ dataDir: dir, fsync: false, limits });
    try {
      assert.equal(reopened.getTenant('small', 'root@platform').quota.rows, 2);
      assert.equal(reopened.getTable('qt', 'small').name, 'qt');
      assert.throws(() => reopened.getTable('qt'), { code: 'E_TABLE_NOT_FOUND' });
      assert.equal(reopened.getTable('default_t').name, 'default_t');
      assert.deepEqual(reopened.getItem('qt', { partitionKey: 'a' }, 'small')?.value, { v: 1 });
      assert.throws(() => reopened.getItem('qt', { partitionKey: 'a' }), { code: 'E_TABLE_NOT_FOUND' });
      assert.equal(reopened.listManifests(undefined, undefined, 'small').manifests.length, 1);
      assert.equal(reopened.listManifests(undefined, undefined, 'small').manifests[0]!.manifestId, smallManifest.manifestId);
      assert.ok(
        reopened.listManifests(undefined, undefined, 'default').manifests.every(
          (manifest) => manifest.manifestId !== smallManifest.manifestId,
        ),
      );
      assert.throws(
        () => reopened.putItem('qt', { partitionKey: 'c' }, { v: 3 }, { tenant: 'small' }),
        { code: 'E_QUOTA_EXCEEDED' },
      );
      reopened.deleteItem('qt', { partitionKey: 'a' }, { tenant: 'small' });
      assert.equal(reopened.putItem('qt', { partitionKey: 'c' }, { v: 3 }, { tenant: 'small' }).result.item.version, 1);
      assert.deepEqual(reopened.auditHead('small'), headBefore);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WAL replay rejects duplicate table creation inside one tenant namespace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-replay-dup-'));
  const limits = { maxItemBytes: 4096, maxBatchItems: 100, defaultPageSize: 10, maxPageSize: 100 };
  try {
    const seed = Engine.open({ dataDir: dir, fsync: false, limits });
    seed.close();
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as { epoch: string };
    const definition: TableDefinition = {
      name: 'dup',
      key: { partitionKey: 'id' },
      indexes: [],
      analyticsPolicy: {},
      createdAtLsn: 1,
    };
    const frames = [
      { lsn: 1, epoch: meta.epoch, mutations: [{ type: 'CREATE_TABLE', tenant: 'default', table: definition }] },
      {
        lsn: 2,
        epoch: meta.epoch,
        mutations: [{ type: 'CREATE_TABLE', tenant: 'default', table: { ...definition, createdAtLsn: 2 } }],
      },
    ];
    writeFileSync(join(dir, 'wal.log'), Buffer.concat(frames.map((record) => encodeFrame(record))));
    assert.throws(() => Engine.open({ dataDir: dir, fsync: false, limits }), {
      message: 'WAL references duplicate table dup',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('request rate limit answers 429 with retry-after and isolates principals', async () => {
  const ts = await start({ requestsPerMinute: 3 });
  try {
    for (let index = 0; index < 3; index += 1) {
      assert.equal((await call(ts.base, 'GET', '/capabilities')).status, 200);
    }
    const limited = await call(ts.base, 'GET', '/capabilities');
    const body = problemOf(limited, 429, 'E_RATE_LIMITED');
    const context = asRecord(body.context);
    assert.equal(context.limitPerMinute, 3);
    assert.equal(typeof context.retryAfterSeconds, 'number');
    const retryAfter = limited.headers.get('retry-after');
    assert.ok(retryAfter !== null && Number(retryAfter) >= 1 && Number(retryAfter) <= 60);
    assert.equal((await call(ts.base, 'GET', '/capabilities', undefined, asPrincipal('other@dev'))).status, 200);
    assert.equal((await call(ts.base, 'GET', '/capabilities', undefined, tenantHeaders('other'))).status, 200);
    const missing = await call(ts.base, 'GET', '/nope', undefined, asPrincipal('other@dev'));
    problemOf(missing, 404, 'E_NOT_FOUND');
    assert.equal(missing.headers.get('retry-after'), null);
  } finally {
    await ts.close();
  }
});

test('governance audit chains append only on committed mutations and verify by hash', async () => {
  const ts = await start();
  const acme = tenantHeaders('acme');
  const alice = asPrincipal('alice');
  try {
    await createTenant(ts.base, 'acme');
    assert.equal((await call(ts.base, 'PUT', '/tenants/acme/admins/alice')).status, 200);
    const baseline = await call(ts.base, 'GET', '/tenants/acme/audit');
    const tenantBaseline = resultsOf(baseline);
    const tenantEntries = tenantBaseline.entries as Record<string, unknown>[];
    assert.equal(tenantBaseline.writer, 'tenant/acme');
    verifyAudit(tenantEntries, 'tenant/acme');
    assert.deepEqual(asRecord(asRecord(baseline.json).checks).chain, ts.server.engine.auditHead('acme'));
    const platformEntries = resultsOf(
      await call(ts.base, 'GET', '/tenants/acme/audit?writer=platform'),
    ).entries as Record<string, unknown>[];
    verifyAudit(platformEntries, 'platform');
    problemOf(
      await call(ts.base, 'GET', '/tenants/acme/audit?writer=platform', undefined, { ...acme, ...alice }),
      403,
      'E_AUDIT_WRITER_ESCAPE',
    );
    const stateBefore = asRecord(resultsOf(await call(ts.base, 'GET', '/tenants/acme')).tenant);
    assert.equal(stateBefore.epoch, 2);

    problemOf(await call(ts.base, 'DELETE', '/tenants/acme/admins/alice'), 409, 'E_LAST_ADMIN');
    problemOf(
      await call(ts.base, 'PUT', '/tenants/acme/roles/bad1', { operations: ['novadb.tenant:create'] }, { ...acme, ...alice }),
      403,
      'E_PLATFORM_ONLY',
    );
    problemOf(
      await call(ts.base, 'PUT', '/tenants/acme/roles/bad2', { operations: ['novadb.nope:do'] }, { ...acme, ...alice }),
      400,
      'E_OPERATION_UNKNOWN',
    );
    problemOf(
      await call(ts.base, 'PUT', '/tenants/acme/quotas/sub', {
        limits: { concurrency: 1, rows: 101, bytes: 1 },
      }, { ...acme, ...alice }),
      422,
      'E_QUOTA_CEILING',
    );
    problemOf(await call(ts.base, 'PATCH', '/tenants/acme', { state: 'DELETED' }), 409, 'E_INVALID_TRANSITION');
    problemOf(
      await call(ts.base, 'DELETE', '/tenants/acme/roles/member', undefined, { ...acme, ...alice }),
      409,
      'E_ROLE_RESERVED',
    );
    problemOf(
      await call(ts.base, 'PUT', '/tenants/acme/bindings/u-x/missing', {}, { ...acme, ...alice }),
      404,
      'E_ROLE_NOT_FOUND',
    );
    problemOf(await call(ts.base, 'POST', '/tenants', { tenantId: 'acme', displayName: 'Again', quota: QUOTA }), 409, 'E_TENANT_ALREADY_EXISTS');

    const tenantAfterFail = resultsOf(await call(ts.base, 'GET', '/tenants/acme/audit'));
    const platformAfterFail = resultsOf(await call(ts.base, 'GET', '/tenants/acme/audit?writer=platform'));
    assert.deepEqual(tenantAfterFail.entries, tenantEntries);
    assert.deepEqual(platformAfterFail.entries, platformEntries);
    assert.equal(asRecord(resultsOf(await call(ts.base, 'GET', '/tenants/acme')).tenant).epoch, 2);

    const role = await call(ts.base, 'PUT', '/tenants/acme/roles/analyst', { operations: ['novadb.table:read'] }, { ...acme, ...alice });
    assert.equal(role.status, 200);
    assert.equal(asRecord(asRecord(role.json).checks).epoch, 3);
    const tenantAfterRole = resultsOf(await call(ts.base, 'GET', '/tenants/acme/audit')).entries as Record<string, unknown>[];
    assert.equal(tenantAfterRole.length, tenantEntries.length + 1);
    assert.equal(tenantAfterRole.at(-1)!.operation, 'role.define');
    assert.equal(tenantAfterRole.at(-1)!.atEpoch, 3);
    verifyAudit(tenantAfterRole, 'tenant/acme');
    assert.deepEqual(resultsOf(await call(ts.base, 'GET', '/tenants/acme/audit?writer=platform')).entries, platformEntries);

    const patched = await call(ts.base, 'PATCH', '/tenants/acme', { quota: QUOTA });
    assert.equal(patched.status, 200);
    assert.equal(asRecord(asRecord(patched.json).checks).epoch, 4);
    const tenantAfterPatch = resultsOf(await call(ts.base, 'GET', '/tenants/acme/audit')).entries as Record<string, unknown>[];
    const platformAfterPatch = resultsOf(await call(ts.base, 'GET', '/tenants/acme/audit?writer=platform')).entries as Record<string, unknown>[];
    assert.equal(tenantAfterPatch.length, tenantAfterRole.length + 1);
    assert.equal(tenantAfterPatch.at(-1)!.operation, 'tenant.patch');
    assert.equal(platformAfterPatch.length, platformEntries.length + 1);
    assert.equal(platformAfterPatch.at(-1)!.operation, 'tenant.patch');
    assert.equal(platformAfterPatch.at(-1)!.atEpoch, 4);
    verifyAudit(tenantAfterPatch, 'tenant/acme');
    verifyAudit(platformAfterPatch, 'platform');

    await createTenant(ts.base, 'beta');
    assert.equal((await call(ts.base, 'PUT', '/tenants/beta/admins/bob')).status, 200);
    assert.deepEqual(
      resultsOf(await call(ts.base, 'GET', '/tenants/acme/audit')).entries,
      tenantAfterPatch,
    );
    const betaEntries = resultsOf(await call(ts.base, 'GET', '/tenants/beta/audit')).entries as Record<string, unknown>[];
    assert.equal(betaEntries.length, 2);
    assert.equal(betaEntries[0]!.operation, 'tenant.create');
    assert.equal(betaEntries[1]!.operation, 'admin.bind');
    verifyAudit(betaEntries, 'tenant/beta');
    const platformFinal = resultsOf(
      await call(ts.base, 'GET', '/tenants/acme/audit?writer=platform'),
    ).entries as Record<string, unknown>[];
    assert.equal(platformFinal.length, platformAfterPatch.length + 2);
    verifyAudit(platformFinal, 'platform');
  } finally {
    await ts.close();
  }
});
