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

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-query-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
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
  assert.deepEqual(Object.keys(result.json).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return asRecord(result.json.results);
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json.code, code);
  assert.equal(result.json.engineWriteDelta, 0);
  return result.json;
}

async function seed(ts: TestServer): Promise<void> {
  const created = await call(ts.base, 'POST', '/tables', {
    tableName: 'orders',
    key: { partitionKey: 'id' },
  });
  assert.equal(created.status, 202);
  const rows: readonly [string, unknown][] = [
    ['a', { customer: 'ann', amount: 10, status: 'paid' }],
    ['b', { customer: 'bob', amount: 5, status: 'open' }],
    ['c', { customer: 'ann', amount: 20, status: 'paid' }],
    ['d', { customer: 'cat', amount: 3, status: 'open' }],
    ['e', { customer: 'ann', amount: 12, status: 'paid', active: true }],
    ['f', { customer: "O'Brien", amount: 1, status: 'paid' }],
    ['g', 'plain'],
  ];
  for (const [key, value] of rows) {
    const put = await call(ts.base, 'PUT', `/tables/orders/items/${key}`, value);
    assert.equal(put.status, 200);
  }
}

test('SQL subset evaluates projections, filters, aggregates and named rejections', async () => {
  const ts = await start();
  try {
    await seed(ts);
    const basic = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders',
      tables: ['orders'],
    });
    assert.equal(basic.status, 200);
    const results = resultsOf(basic);
    assert.equal(asRecord(basic.json).explain instanceof Object, true);
    assert.deepEqual(results.rows, [
      { customer: 'ann', amount: 10, status: 'paid' },
      { customer: 'bob', amount: 5, status: 'open' },
      { customer: 'ann', amount: 20, status: 'paid' },
      { customer: 'cat', amount: 3, status: 'open' },
      { customer: 'ann', amount: 12, status: 'paid', active: true },
      { customer: "O'Brien", amount: 1, status: 'paid' },
      'plain',
    ]);
    assert.equal(results.total, 7);
    assert.equal(results.nextCursor, null);
    assert.equal(results.hasMore, false);
    assert.equal(results.offsetUsed, false);
    assert.equal(results.federated, false);
    assert.deepEqual(results.anchors, []);
    assert.equal(results.snapshot, 'GROUP_SNAPSHOT');
    assert.deepEqual(results.manifestIds, []);
    assert.equal(results.verdict, 'VERIFIED');
    assert.deepEqual(results.boundary, { uncovered: [] });
    assert.equal(results.degraded, false);
    assert.deepEqual(results.operators, ['SCAN']);
    assert.deepEqual(results.watermark, {
      groupId: '1',
      lsn: ts.server.engine.lsn,
      publishedWatermark: ts.server.engine.lsn,
    });
    assert.deepEqual(results.perGroupWatermark, [
      { groupId: '1', lsn: ts.server.engine.lsn, ok: true },
    ]);
    assert.deepEqual(results.algebraCoverage, [
      'BGP',
      'OPTIONAL',
      'UNION',
      'FILTER',
      'BIND',
      'VALUES',
      'MINUS',
      'AGGREGATE',
      'PROPERTY_PATH',
      'INVERSE_PATH',
      'NEGATED_PROPERTY_SET',
      'SUBQUERY',
      'SERVICE',
      'DISTINCT',
      'ORDER_BY',
      'SLICE',
      'ASK',
      'EXPRESSION_PROJECTION',
      'HAVING',
      'AGGREGATE_DISTINCT',
      'GROUP_CONCAT',
      'SAMPLE',
      'GROUP_EXPRESSION',
      'BASE',
      'DATASET',
      'GRAPH',
      'CONSTRUCT',
      'DESCRIBE',
    ]);
    assert.equal(asRecord(asRecord(basic.json).checks).readBarrier, 'READ_INDEX');
    const repeat = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders',
      tables: ['orders'],
    });
    assert.deepEqual(resultsOf(repeat), results);

    const projection = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT customer, missing FROM orders',
      tables: ['orders'],
    });
    assert.deepEqual((resultsOf(projection).rows as unknown[]).slice(0, 2), [
      { customer: 'ann', missing: null },
      { customer: 'bob', missing: null },
    ]);
    assert.deepEqual((resultsOf(projection).rows as unknown[])[6], {
      customer: null,
      missing: null,
    });
    const override = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT customer FROM orders',
      tables: ['orders'],
      select: ['amount'],
    });
    assert.deepEqual((resultsOf(override).rows as Record<string, unknown>[])[0]!.amount, 10);
    assert.equal('customer' in (resultsOf(override).rows as Record<string, unknown>[])[0]!, false);

    const filters: readonly [string, unknown, number][] = [
      ['SELECT * FROM orders WHERE amount > 5', undefined, 3],
      ["SELECT * FROM orders WHERE amount >= 10 AND status = 'paid'", undefined, 3],
      ["SELECT * FROM orders WHERE status != 'paid'", undefined, 2],
      ['SELECT * FROM orders WHERE amount <= 5', undefined, 3],
      ['SELECT * FROM orders WHERE amount < 6', undefined, 3],
      ["SELECT * FROM orders WHERE customer = 'O''Brien'", undefined, 1],
      ["SELECT * FROM orders WHERE status < 'paid'", undefined, 2],
      ['SELECT * FROM orders WHERE active = true', undefined, 1],
      ['SELECT * FROM orders WHERE active = false', undefined, 0],
      ['SELECT * FROM orders WHERE amount = $min', { min: 10 }, 1],
      ['SELECT * FROM orders WHERE status = null', undefined, 0],
      ["SELECT * FROM orders WHERE amount > 'x'", undefined, 0],
      ['SELECT * FROM orders WHERE customer < 5', undefined, 0],
      ['SELECT * FROM orders WHERE amount > 100', undefined, 0],
    ];
    for (const [text, params, expectedCount] of filters) {
      const response = await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        text,
        tables: ['orders'],
        ...(params === undefined ? {} : { params }),
      });
      assert.equal(response.status, 200, text);
      assert.equal((resultsOf(response).rows as unknown[]).length, expectedCount, text);
    }
    const openRows = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        text: "SELECT amount FROM orders WHERE status != 'paid'",
        tables: ['orders'],
      }),
    ).rows as unknown[];
    assert.deepEqual(openRows, [{ amount: 5 }, { amount: 3 }]);
    const obrienRows = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        text: "SELECT customer FROM orders WHERE customer = 'O''Brien'",
        tables: ['orders'],
      }),
    ).rows as unknown[];
    assert.deepEqual(obrienRows, [{ customer: "O'Brien" }]);
    const filtered = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders WHERE amount > 5',
      tables: ['orders'],
    });
    assert.deepEqual(resultsOf(filtered).operators, ['SCAN', 'FILTER']);

    const countAll = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT COUNT(*) FROM orders',
      tables: ['orders'],
    });
    assert.deepEqual(resultsOf(countAll).rows, [{ count: 7 }]);
    assert.equal(resultsOf(countAll).total, 7);
    assert.deepEqual(resultsOf(countAll).operators, ['SCAN', 'AGGREGATE']);
    const countPaid = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: "SELECT COUNT(*) FROM orders WHERE status = 'paid'",
      tables: ['orders'],
    });
    assert.deepEqual(resultsOf(countPaid).rows, [{ count: 4 }]);
    assert.deepEqual(resultsOf(countPaid).operators, ['SCAN', 'FILTER', 'AGGREGATE']);

    const limitClause = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders LIMIT 2',
      tables: ['orders'],
    });
    const limited = resultsOf(limitClause);
    assert.equal((limited.rows as unknown[]).length, 2);
    assert.equal(limited.hasMore, true);
    assert.equal(typeof limited.nextCursor, 'string');
    const whereLimit = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders WHERE amount > 5 LIMIT 2',
      tables: ['orders'],
    });
    assert.equal((resultsOf(whereLimit).rows as unknown[]).length, 2);

    const rejections: readonly [Record<string, unknown>, number, string][] = [
      [{ lang: 'sql', text: 'UPDATE orders SET status = 1', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders OFFSET 2', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'sql', text: 'SELECT a + b FROM orders', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders WHERE amount >', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders WHERE amount LIKE 1', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders WHERE customer = $bad', tables: ['orders'] }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders WHERE customer = $1bad', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders WHERE customer = nope', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'sql', text: 'SELECT * FROM ghost', tables: ['orders'] }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', text: 'SELECT * FROM ghost', tables: ['ghost'] }, 404, 'E_TABLE_NOT_FOUND'],
      [{ lang: 'sql', text: 'SELECT * FROM orders LIMIT 0', tables: ['orders'] }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders LIMIT 2000000', tables: ['orders'] }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders LIMIT 5000', tables: ['orders'] }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', text: 'SELECT COUNT( amount ) FROM orders', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'assess', text: 'anything', ruleSetId: 'rs-1', tables: ['orders'] }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], nearest: { field: 'id' } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], manifestId: 'tm-unknown' }, 404, 'E_MANIFEST_NOT_FOUND'],
    ];
    for (const [body, status, code] of rejections) {
      assertProblem(await call(ts.base, 'POST', '/queries', body), status, code);
    }
  } finally {
    await ts.close();
  }
});

test('cursor pagination is epoch-fenced and deterministic', async () => {
  const ts = await start();
  try {
    await seed(ts);
    const seen: unknown[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const response = await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        text: 'SELECT * FROM orders',
        tables: ['orders'],
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      assert.equal(response.status, 200);
      const results = resultsOf(response);
      seen.push(...(results.rows as unknown[]));
      pages += 1;
      if (results.hasMore !== true) {
        assert.equal(results.nextCursor, null);
        break;
      }
      assert.equal(results.hasMore, true);
      cursor = results.nextCursor as string;
      assert.equal(typeof cursor, 'string');
    }
    assert.equal(pages, 4);
    assert.equal(seen.length, 7);

    const baseBody = { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'] };
    const malformed = await call(ts.base, 'POST', '/queries', { ...baseBody, cursor: 'not-json' });
    assertProblem(malformed, 400, 'E_VALIDATION_FAILED');
    const wrongShape = await call(ts.base, 'POST', '/queries', {
      ...baseBody,
      cursor: Buffer.from(JSON.stringify({ v: 2 }), 'utf8').toString('base64url'),
    });
    assertProblem(wrongShape, 400, 'E_VALIDATION_FAILED');
    const fenced = await call(ts.base, 'POST', '/queries', {
      ...baseBody,
      cursor: Buffer.from(JSON.stringify({ v: 1, epoch: 'other', after: 'a' }), 'utf8').toString('base64url'),
    });
    assertProblem(fenced, 409, 'E_EPOCH_FENCED');
  } finally {
    await ts.close();
  }
});

test('Cypher subset and unified query validation reject unsupported shapes', async () => {
  const ts = await start();
  try {
    await seed(ts);
    const matchAll = await call(ts.base, 'POST', '/queries', {
      lang: 'cypher',
      text: 'MATCH (n) RETURN n',
      tables: ['orders'],
    });
    assert.equal(matchAll.status, 200);
    assert.equal((resultsOf(matchAll).rows as unknown[]).length, 7);
    assert.deepEqual(resultsOf(matchAll).operators, ['BGP']);
    const filtered = await call(ts.base, 'POST', '/queries', {
      lang: 'cypher',
      text: 'MATCH (n) WHERE n.amount > 5 RETURN n',
      tables: ['orders'],
    });
    assert.equal((resultsOf(filtered).rows as unknown[]).length, 3);
    assert.deepEqual(resultsOf(filtered).operators, ['BGP', 'FILTER']);
    const limited = await call(ts.base, 'POST', '/queries', {
      lang: 'cypher',
      text: 'MATCH (n) RETURN * LIMIT 2',
      tables: ['orders'],
    });
    const limitedResults = resultsOf(limited);
    assert.equal((limitedResults.rows as unknown[]).length, 2);
    assert.equal(limitedResults.hasMore, true);

    const rejections: readonly [Record<string, unknown>, number, string][] = [
      [{ lang: 'cypher', text: 'MATCH (n) RETURN x', tables: ['orders'] }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'cypher', text: 'MATCH (n:Label) RETURN n', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'cypher', text: 'MATCH (n)', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'cypher', text: 'MATCH (n) WHERE n.amount RETURN n', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'cypher', text: 'MATCH (n) SET n.x = 1 RETURN n', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'cypher', text: 'CREATE (n)', tables: ['orders'] }, 422, 'E_SEMANTIC_UNSUPPORTED'],
    ];
    for (const [body, status, code] of rejections) {
      assertProblem(await call(ts.base, 'POST', '/queries', body), status, code);
    }

    const validationFailures: readonly unknown[] = [
      [],
      {},
      { lang: 'graphql', text: 'x', tables: ['orders'] },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], foo: 1 },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], freshness: 'STALE' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], scope: 'GLOBAL' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], consistencyLevel: 'WEAK' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], maxPathSteps: 0 },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], maxPathSteps: 99999 },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], maxPathSteps: '256' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], manifestId: '' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], manifestId: 5 },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], cursor: '' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], cursor: 5 },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], limit: 0 },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], limit: 1001 },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], limit: '2' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], params: 'x' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], params: [1] },
      { lang: 'sql', text: 'SELECT * FROM orders' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: [] },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: 'orders' },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: [1] },
      { lang: 'sql', tables: ['orders'] },
      { lang: 'sql', text: '', tables: ['orders'] },
      { lang: 'sql', text: 5, tables: ['orders'] },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], select: [] },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], select: [1] },
      { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'], select: ['bad col'] },
    ];
    for (const body of validationFailures) {
      assertProblem(await call(ts.base, 'POST', '/queries', body), 400, 'E_VALIDATION_FAILED');
    }

    const accepted = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders',
      tables: ['orders'],
      freshness: 'READ_YOUR_WRITES',
      consistencyLevel: 'STRONG',
      maxPathSteps: 512,
      params: { ok: { nested: [1, true, null] } },
    });
    assert.equal(accepted.status, 200);
  } finally {
    await ts.close();
  }
});

test('manifest snapshots, cross-group scope and tenant suspension gate queries', async () => {
  const ts = await start();
  try {
    await seed(ts);
    const manifestations = await call(ts.base, 'GET', '/manifests');
    const manifestId = (
      asRecord(manifestations.json).results as { manifests: { manifestId: string }[] }
    ).manifests[0]!.manifestId;
    const archived = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders',
      tables: ['orders'],
      manifestId,
    });
    assert.equal(archived.status, 200);
    assert.equal(resultsOf(archived).snapshot, 'ARCHIVE_SNAPSHOT');
    assert.deepEqual(resultsOf(archived).manifestIds, [manifestId]);

    const crossGroup = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders',
      tables: ['orders'],
      scope: 'ALL_GROUPS',
    });
    const crossResults = resultsOf(crossGroup);
    assert.equal(crossResults.snapshot, 'NON_GLOBAL_SNAPSHOT');
    assert.equal((asRecord(crossResults.boundary).uncovered as unknown[]).length, 1);
    const crossArchive = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      text: 'SELECT * FROM orders',
      tables: ['orders'],
      scope: 'ALL_GROUPS',
      manifestId,
    });
    assert.equal(resultsOf(crossArchive).snapshot, 'ARCHIVE_SNAPSHOT');
    assert.equal((asRecord(resultsOf(crossArchive).boundary).uncovered as unknown[]).length, 1);

    const tenant = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'gated',
      displayName: 'Gated',
      quota: { concurrency: 4, rows: 1000, bytes: 1048576 },
    });
    assert.equal(tenant.status, 201);
    const suspended = await call(ts.base, 'PATCH', '/tenants/gated', { state: 'SUSPENDED' });
    assert.equal(suspended.status, 200);
    assertProblem(
      await call(
        ts.base,
        'POST',
        '/queries',
        { lang: 'sql', text: 'SELECT * FROM orders', tables: ['orders'] },
        { 'X-Nova-Tenant': 'gated' },
      ),
      403,
      'E_TENANT_SUSPENDED',
    );
    assert.equal((await call(ts.base, 'GET', '/tenants/gated')).status, 200);
  } finally {
    await ts.close();
  }
});
