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
  json: Record<string, unknown> | null;
  text: string;
}

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-grounding-'));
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
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text };
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  const results = result.json?.['results'];
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function checksOf(result: HttpResult): Record<string, unknown> {
  const checks = result.json?.['checks'];
  assert.ok(typeof checks === 'object' && checks !== null);
  return checks as Record<string, unknown>;
}

function salesModel(name = 'sales_semantic'): Record<string, unknown> {
  return {
    name,
    sourceId: 'site-a',
    tables: [
      {
        name: 'customers',
        location: 'file:///site-a/customers.csv',
        primaryKey: ['id'],
        columns: [
          { name: 'id', type: 'text' },
          { name: 'segment', type: 'text' },
          { name: 'tier', type: 'text' },
        ],
      },
      {
        name: 'orders',
        location: 'file:///site-a/orders.csv',
        primaryKey: ['id'],
        columns: [
          { name: 'id', type: 'text' },
          { name: 'customer_id', type: 'text' },
        ],
        foreignKeys: [{ columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] }],
      },
      {
        name: 'order_tags',
        location: 'file:///site-a/order_tags.csv',
        primaryKey: ['order_id', 'tag_id'],
        columns: [
          { name: 'order_id', type: 'text' },
          { name: 'tag_id', type: 'text' },
        ],
        foreignKeys: [
          { columns: ['order_id'], refTable: 'orders', refColumns: ['id'] },
          { columns: ['tag_id'], refTable: 'tags', refColumns: ['id'] },
        ],
      },
    ],
    terms: [
      {
        iri: 'urn:novadb:onto:retail#customerSegment',
        label: 'Customer Segment',
        synonyms: ['segment'],
        kind: 'property',
        table: 'customers',
        column: 'segment',
      },
      {
        iri: 'urn:novadb:onto:retail#customerTier',
        label: 'Customer Tier',
        table: 'customers',
        column: 'tier',
      },
      { iri: 'urn:novadb:onto:retail#Customer', label: 'Customer', kind: 'class' },
      {
        iri: 'urn:novadb:onto:retail#missingColumn',
        label: 'Missing Column',
        table: 'customers',
        column: 'renamed_segment',
      },
    ],
    metrics: [{ name: 'revenue', expression: 'SUM(orders.amount)', grain: ['orders'] }],
    entities: [
      { id: 'urn:novadb:instance:customers:1', label: 'Ada Lovelace', aliases: ['ada'] },
      { id: 'urn:novadb:instance:customers:2', label: 'Grace Hopper', aliases: ['grace'] },
    ],
  };
}

test('grounding model admin routes publish, read and rebind models', async () => {
  const env = await start();
  try {
    const empty = await call(env.base, 'GET', '/ontology/grounding/sales_semantic');
    assert.equal(empty.status, 404);
    assert.equal(empty.json?.['code'], 'E_NOT_FOUND');
    const emptyRebind = await call(env.base, 'POST', '/ontology/grounding/sales_semantic/rebind', {
      prefixMap: { 'file:///site-a/': 'file:///site-b/' },
    });
    assert.equal(emptyRebind.status, 404);
    assert.equal(emptyRebind.json?.['code'], 'E_NOT_FOUND');

    const created = await call(env.base, 'POST', '/ontology/grounding/sales_semantic', salesModel());
    assert.equal(created.status, 201);
    const createdResults = resultsOf(created);
    const createdModel = createdResults['model'] as Record<string, unknown>;
    assert.equal(createdModel['name'], 'sales_semantic');
    assert.equal((createdModel['datasets'] as unknown[]).length, 3);
    assert.equal((createdModel['fields'] as unknown[]).length, 4);
    assert.equal((createdResults['rejected'] as unknown[]).length, 1);

    const mismatch = await call(
      env.base,
      'POST',
      '/ontology/grounding/other_name',
      salesModel('sales_semantic'),
    );
    assert.equal(mismatch.status, 422);
    assert.equal(mismatch.json?.['code'], 'E_ONTOLOGY_BAD_QUERY');

    const malformed = await call(env.base, 'POST', '/ontology/grounding/sales_semantic', { name: 'x' });
    assert.equal(malformed.status, 422);
    assert.equal(malformed.json?.['code'], 'E_ONTOLOGY_BAD_QUERY');

    const loaded = await call(env.base, 'GET', '/ontology/grounding/sales_semantic');
    assert.equal(loaded.status, 200);
    const loadedModel = resultsOf(loaded)['model'] as Record<string, unknown>;
    assert.equal((loadedModel['fields'] as unknown[]).length, 4);
    assert.equal((loadedModel['metrics'] as Record<string, unknown>[])[0]?.['name'], 'revenue');

    const missing = await call(env.base, 'GET', '/ontology/grounding/nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.json?.['code'], 'E_NOT_FOUND');

    const rebound = await call(env.base, 'POST', '/ontology/grounding/sales_semantic/rebind', {
      prefixMap: { 'file:///site-a/customers': 'file:///long/customers' },
    });
    assert.equal(rebound.status, 200);
    const reboundResults = resultsOf(rebound);
    assert.deepEqual(reboundResults['unbound'], ['orders', 'order_tags']);
    const reboundDatasets = (reboundResults['model'] as Record<string, unknown>)['datasets'] as Record<
      string,
      unknown
    >[];
    assert.equal(reboundDatasets[0]?.['location'], 'file:///long/customers.csv');
    assert.equal(reboundDatasets[1]?.['location'], 'file:///site-a/orders.csv');

    const stillResolved = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:novadb:onto:retail#customerSegment',
    });
    assert.equal(stillResolved.status, 200);
    assert.deepEqual(resultsOf(stillResolved)['physical'], {
      table: 'customers',
      column: 'segment',
      columnType: 'text',
    });

    const badBody = await call(env.base, 'POST', '/ontology/grounding/sales_semantic/rebind');
    assert.equal(badBody.status, 400);
    assert.equal(badBody.json?.['code'], 'E_VALIDATION_FAILED');
    const unknownField = await call(env.base, 'POST', '/ontology/grounding/sales_semantic/rebind', {
      prefixMap: { 'file:///site-a/': 'file:///site-b/' },
      extra: true,
    });
    assert.equal(unknownField.status, 400);
    assert.equal(unknownField.json?.['code'], 'E_VALIDATION_FAILED');
    const badPrefixMap = await call(env.base, 'POST', '/ontology/grounding/sales_semantic/rebind', {
      prefixMap: {},
    });
    assert.equal(badPrefixMap.status, 422);
    assert.equal(badPrefixMap.json?.['code'], 'E_ONTOLOGY_BAD_QUERY');
  } finally {
    await env.close();
  }
});

test('grounding data-plane routes answer before any model is published', async () => {
  const env = await start();
  try {
    const ground = await call(env.base, 'POST', '/v1/ontology/grounding/ground', {
      mentions: [{ surface: 'Ada Lovelace' }],
    });
    assert.equal(ground.status, 200);
    const report = resultsOf(ground);
    assert.equal(report['fabricated'], 0);
    assert.equal((report['held'] as unknown[]).length, 1);
    assert.equal((report['grounded'] as unknown[]).length, 0);
    const explain = ground.json?.['explain'] as Record<string, unknown>;
    assert.equal(explain['projection'], 'ontology');
    assert.equal(checksOf(ground)['face'], 'grounding');

    const resolve = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:novadb:onto:retail#customerSegment',
    });
    assert.equal(resolve.status, 404);
    assert.equal(resolve.json?.['code'], 'E_ONTOLOGY_UNKNOWN_IRI');

    const bridges = await call(env.base, 'POST', '/v1/ontology/grounding/bridges');
    assert.equal(bridges.status, 200);
    assert.deepEqual(bridges.json?.['results'], []);
    assert.equal(checksOf(bridges)['bridges'], 0);

    const foreignTenant = await call(env.base, 'POST', '/v1/ontology/grounding/ground', {
      mentions: [],
    }, { 'x-nova-tenant': 'acme' });
    assert.equal(foreignTenant.status, 404);
    assert.equal(foreignTenant.json?.['code'], 'E_TENANT_NOT_FOUND');
  } finally {
    await env.close();
  }
});

test('grounding data-plane routes ground, resolve and enumerate bridges over published models', async () => {
  const env = await start();
  try {
    assert.equal((await call(env.base, 'POST', '/ontology/grounding/sales_semantic', salesModel())).status, 201);
    const copy = salesModel('sales_copy');
    copy['terms'] = [
      { iri: 'urn:novadb:onto:retail#copyTerm', label: 'Copy Term', kind: 'class' },
      {
        iri: 'urn:novadb:onto:retail#goneColumn',
        label: 'Gone Column',
        table: 'customers',
        column: 'vanished',
      },
    ];
    copy['entities'] = [];
    assert.equal((await call(env.base, 'POST', '/ontology/grounding/sales_copy', copy)).status, 201);

    const ground = await call(env.base, 'POST', '/v1/ontology/grounding/ground', {
      mentions: [
        { surface: 'Ada Lovelace' },
        { surface: 'grace' },
        { surface: 'Unknown' },
        { surface: 'ada lovelace', proposed: 'urn:novadb:instance:customers:1' },
      ],
    });
    assert.equal(ground.status, 200);
    const report = resultsOf(ground);
    assert.equal(report['total'], 4);
    assert.equal(report['fabricated'], 0);
    assert.equal((report['grounded'] as Record<string, unknown>[])[1]?.['via'], 'alias');
    assert.equal((report['held'] as Record<string, unknown>[])[0]?.['reason'], 'unknown-label');
    assert.equal(checksOf(ground)['grounded'], 3);
    assert.equal(checksOf(ground)['held'], 1);

    const scopedGround = await call(env.base, 'POST', '/v1/ontology/grounding/ground', {
      model: 'sales_semantic',
      mentions: [{ surface: 'Grace Hopper' }],
    });
    assert.equal(scopedGround.status, 200);
    assert.equal((resultsOf(scopedGround)['grounded'] as unknown[]).length, 1);

    const resolve = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:novadb:onto:retail#customerSegment',
    });
    assert.equal(resolve.status, 200);
    const resolved = resultsOf(resolve);
    assert.equal(resolved['label'], 'Customer Segment');
    assert.deepEqual(resolved['physical'], {
      table: 'customers',
      column: 'segment',
      columnType: 'text',
    });
    assert.match(String(checksOf(resolve)['catalogDigest']), /^[0-9a-f]{16}$/);
    const resolveExplain = resolve.json?.['explain'] as Record<string, unknown>;
    assert.equal(resolveExplain['projection'], 'ontology');

    const resolveClass = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:novadb:onto:retail#Customer',
    });
    assert.equal(resolveClass.status, 200);
    assert.equal(resultsOf(resolveClass)['physical'], null);

    const resolveSecond = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:novadb:onto:retail#copyTerm',
    });
    assert.equal(resolveSecond.status, 200);
    assert.equal(resultsOf(resolveSecond)['label'], 'Copy Term');

    const resolveUnknown = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:novadb:onto:retail#nope',
    });
    assert.equal(resolveUnknown.status, 404);
    assert.equal(resolveUnknown.json?.['code'], 'E_ONTOLOGY_UNKNOWN_IRI');

    const resolveMissingColumn = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:novadb:onto:retail#missingColumn',
    });
    assert.equal(resolveMissingColumn.status, 422);
    assert.equal(resolveMissingColumn.json?.['code'], 'E_MAPPING_UNKNOWN_TERM');

    const resolveGoneColumn = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:novadb:onto:retail#goneColumn',
    });
    assert.equal(resolveGoneColumn.status, 422);
    assert.equal(resolveGoneColumn.json?.['code'], 'E_MAPPING_UNKNOWN_TERM');

    const bridges = await call(env.base, 'POST', '/v1/ontology/grounding/bridges', {});
    assert.equal(bridges.status, 200);
    const verdicts = bridges.json?.['results'] as Record<string, unknown>[];
    assert.deepEqual(
      verdicts.map((entry) => [entry['table'], entry['verdict']]),
      [
        ['customers', 'not-a-bridge'],
        ['orders', 'not-a-bridge'],
        ['order_tags', 'bridge'],
      ],
    );
    assert.equal(checksOf(bridges)['bridges'], 1);

    const scopedBridges = await call(env.base, 'POST', '/v1/ontology/grounding/bridges', {
      model: 'sales_copy',
    });
    assert.equal(scopedBridges.status, 200);
    assert.equal(checksOf(scopedBridges)['bridges'], 1);
  } finally {
    await env.close();
  }
});

test('grounding data-plane routes reject malformed requests and unknown models', async () => {
  const env = await start();
  try {
    assert.equal((await call(env.base, 'POST', '/ontology/grounding/sales_semantic', salesModel())).status, 201);

    const noBody = await call(env.base, 'POST', '/v1/ontology/grounding/ground');
    assert.equal(noBody.status, 400);
    assert.equal(noBody.json?.['code'], 'E_VALIDATION_FAILED');
    const unknownField = await call(env.base, 'POST', '/v1/ontology/grounding/ground', {
      mentions: [],
      extra: true,
    });
    assert.equal(unknownField.status, 400);
    const badMentions = await call(env.base, 'POST', '/v1/ontology/grounding/ground', {
      mentions: 'nope',
    });
    assert.equal(badMentions.status, 422);
    assert.equal(badMentions.json?.['code'], 'E_ONTOLOGY_BAD_QUERY');
    const badModel = await call(env.base, 'POST', '/v1/ontology/grounding/ground', {
      mentions: [],
      model: 7,
    });
    assert.equal(badModel.status, 422);
    assert.equal(badModel.json?.['code'], 'E_ONTOLOGY_BAD_QUERY');
    const missingModel = await call(env.base, 'POST', '/v1/ontology/grounding/ground', {
      mentions: [],
      model: 'absent',
    });
    assert.equal(missingModel.status, 404);
    assert.equal(missingModel.json?.['code'], 'E_NOT_FOUND');

    const resolveNoBody = await call(env.base, 'POST', '/v1/ontology/grounding/resolve');
    assert.equal(resolveNoBody.status, 400);
    const resolveUnknownField = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:x',
      extra: true,
    });
    assert.equal(resolveUnknownField.status, 400);
    const resolveNoIri = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {});
    assert.equal(resolveNoIri.status, 422);
    assert.equal(resolveNoIri.json?.['code'], 'E_ONTOLOGY_BAD_QUERY');
    const resolveBadIri = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', { iri: 7 });
    assert.equal(resolveBadIri.status, 422);
    assert.equal(resolveBadIri.json?.['code'], 'E_ONTOLOGY_BAD_QUERY');
    const resolveBadModel = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:x',
      model: 7,
    });
    assert.equal(resolveBadModel.status, 422);
    assert.equal(resolveBadModel.json?.['code'], 'E_ONTOLOGY_BAD_QUERY');
    const resolveMissingModel = await call(env.base, 'POST', '/v1/ontology/grounding/resolve', {
      iri: 'urn:x',
      model: 'absent',
    });
    assert.equal(resolveMissingModel.status, 404);
    assert.equal(resolveMissingModel.json?.['code'], 'E_NOT_FOUND');

    const bridgesUnknownField = await call(env.base, 'POST', '/v1/ontology/grounding/bridges', {
      extra: true,
    });
    assert.equal(bridgesUnknownField.status, 400);
    const bridgesBadModel = await call(env.base, 'POST', '/v1/ontology/grounding/bridges', {
      model: 7,
    });
    assert.equal(bridgesBadModel.status, 422);
    const bridgesMissingModel = await call(env.base, 'POST', '/v1/ontology/grounding/bridges', {
      model: 'absent',
    });
    assert.equal(bridgesMissingModel.status, 404);
  } finally {
    await env.close();
  }
});
