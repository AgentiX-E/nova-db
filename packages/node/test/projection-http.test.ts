import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { RDF_TYPE_IRI } from '../src/ontology/index.ts';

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

const OWL = 'http://www.w3.org/2002/07/owl#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const SH = 'http://www.w3.org/ns/shacl#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

function triple(subject: string, predicate: string, object: string): string {
  const obj = object.startsWith('"') ? object : `<${object}>`;
  return `<${subject}> <${predicate}> ${obj} .`;
}

const ONTOLOGY = [
  triple('urn:Customer', RDF_TYPE_IRI, `${OWL}Class`),
  triple('urn:Customer', `${RDFS}label`, '"Customer"'),
  triple('urn:Order', RDF_TYPE_IRI, `${OWL}Class`),
  triple('urn:RetailOrder', RDF_TYPE_IRI, `${OWL}Class`),
  triple('urn:RetailOrder', `${RDFS}subClassOf`, 'urn:Order'),
  triple('urn:OrderItem', RDF_TYPE_IRI, `${OWL}Class`),
  triple('urn:Robot', RDF_TYPE_IRI, `${OWL}Class`),
  triple('urn:Customer', `${OWL}disjointWith`, 'urn:Robot'),
  triple('urn:customerName', RDF_TYPE_IRI, `${OWL}DatatypeProperty`),
  triple('urn:customerName', `${RDFS}label`, '"Customer name"'),
  triple('urn:customerName', `${RDFS}domain`, 'urn:Customer'),
  triple('urn:customerName', `${RDFS}range`, `${XSD}string`),
  triple('urn:places', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
  triple('urn:places', `${RDFS}domain`, 'urn:Customer'),
  triple('urn:places', `${RDFS}range`, 'urn:Order'),
  triple('urn:contains', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
  triple('urn:contains', `${RDFS}domain`, 'urn:Order'),
  triple('urn:contains', `${RDFS}range`, 'urn:OrderItem'),
  triple('urn:sku', RDF_TYPE_IRI, `${OWL}DatatypeProperty`),
  triple('urn:sku', `${RDFS}domain`, 'urn:Order'),
  triple('urn:sku', `${RDFS}range`, `${XSD}string`),
  triple('urn:externalLink', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
  triple('urn:externalLink', `${RDFS}domain`, 'urn:Customer'),
  triple('urn:externalLink', `${RDFS}range`, 'urn:NotDeclared'),
  triple('urn:o1', RDF_TYPE_IRI, 'urn:RetailOrder'),
  triple('urn:novadb:shape:retail', RDF_TYPE_IRI, `${SH}NodeShape`),
  triple('urn:novadb:shape:retail', `${SH}targetClass`, 'urn:Order'),
  triple('urn:novadb:shape:retail', `${SH}property`, 'urn:ps-sku'),
  triple('urn:ps-sku', `${SH}path`, 'urn:sku'),
  `<urn:ps-sku> <${SH}minCount> "1"^^<${XSD}integer> .`,
];

async function start(overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-projection-'));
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
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: response.status, headers: response.headers, json };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.ok(result.json !== null);
  assert.deepEqual(Object.keys(result.json).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return asRecord(result.json.results);
}

function resultsArrayOf(result: HttpResult): unknown[] {
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.ok(result.json !== null);
  assert.deepEqual(Object.keys(result.json).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  assert.ok(Array.isArray(result.json.results));
  return result.json.results as unknown[];
}

function checksOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  return asRecord(result.json.checks);
}

function explainOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  return asRecord(result.json.explain);
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json.code, code);
  assert.equal(result.json.engineWriteDelta, 0);
  return result.json;
}

async function loadOntology(
  ts: TestServer,
  ruleSetId: string,
  content: string,
  extras: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const accepted = await call(
    ts.base,
    'POST',
    '/jobs',
    { kind: 'ONTOLOGY_LOAD', ruleSetId, encodingTag: 'nt', content, ...extras },
    headers,
  );
  assert.equal(accepted.status, 202, JSON.stringify(accepted.json));
  const location = accepted.headers.get('location');
  assert.ok(location !== null);
  const response = await call(ts.base, 'GET', location, undefined, headers);
  assert.equal(response.status, 200);
  const job = asRecord(asRecord(asRecord(response.json).results).job);
  assert.equal(job.state, 'SUCCEEDED', JSON.stringify(job));
  return asRecord(job.result);
}

test('projection query and documents routes read committed ontology under five-key envelopes', async () => {
  const ts = await start();
  try {
    const empty = await call(ts.base, 'GET', '/v1/ontology/documents/current');
    const emptyResults = resultsOf(empty);
    assert.equal(emptyResults.epoch, 0);
    assert.deepEqual(emptyResults.classes, []);
    assert.deepEqual(emptyResults.properties, []);
    assert.deepEqual(checksOf(empty).masked, []);
    assert.equal(checksOf(empty).closureEpoch, 0);
    assert.match(String(checksOf(empty).closureDigest), /^sha256:[0-9a-f]{64}$/);
    assert.equal(checksOf(empty).readBarrier, 'READ_YOUR_WRITES');
    assert.equal(explainOf(empty).projection, 'ontology');
    assert.equal(explainOf(empty).face, 'document');

    const loaded = await loadOntology(ts, 'retail', ONTOLOGY.join('\n'), { shapeId: 'retail' });
    assert.equal(loaded.closureEpoch, 1);

    const document = await call(ts.base, 'GET', '/v1/ontology/documents/current');
    const doc = resultsOf(document);
    assert.equal(doc.epoch, 1);
    const classes = doc.classes as Record<string, unknown>[];
    assert.deepEqual(classes.map((entry) => entry.id), [
      'urn:Customer',
      'urn:Order',
      'urn:OrderItem',
      'urn:RetailOrder',
      'urn:Robot',
    ]);
    const customer = classes.find((entry) => entry.id === 'urn:Customer')!;
    assert.equal(customer.label, 'Customer');
    assert.deepEqual(customer.subClassOf, []);
    const retailOrder = classes.find((entry) => entry.id === 'urn:RetailOrder')!;
    assert.deepEqual(retailOrder.subClassOf, ['urn:Order']);
    const properties = doc.properties as Record<string, unknown>[];
    assert.deepEqual(properties.map((entry) => entry.id), [
      'urn:contains',
      'urn:customerName',
      'urn:externalLink',
      'urn:places',
      'urn:sku',
    ]);
    const nameProperty = properties.find((entry) => entry.id === 'urn:customerName')!;
    assert.deepEqual(nameProperty, {
      id: 'urn:customerName',
      label: 'Customer name',
      domain: 'urn:Customer',
      range: `${XSD}string`,
      redacted: false,
    });
    assert.deepEqual(checksOf(document).masked, []);
    assert.equal(checksOf(document).closureEpoch, 1);
    assert.equal(explainOf(document).face, 'document');

    const query = `SELECT ?c WHERE { ?c <${RDF_TYPE_IRI}> <urn:Order> }`;
    const none = await call(ts.base, 'POST', '/v1/ontology/query', { query });
    assert.deepEqual(resultsArrayOf(none), []);
    const noneChecks = checksOf(none);
    assert.equal(noneChecks.readBarrier, 'READ_YOUR_WRITES');
    assert.equal(noneChecks.closureEpoch, 1);
    assert.match(String(noneChecks.closureDigest), /^sha256:[0-9a-f]{64}$/);
    assert.equal(noneChecks.entailment, 'none');
    assert.equal(noneChecks.assertions, ONTOLOGY.length);
    const noneExplain = explainOf(none);
    assert.equal(noneExplain.projection, 'ontology');
    assert.equal(noneExplain.face, 'query');
    assert.equal(noneExplain.regime, 'none');
    assert.deepEqual(noneExplain.operators, ['BGP']);

    const rl = await call(ts.base, 'POST', '/v1/ontology/query', {
      query,
      entailment: 'rl',
      epoch: 1,
    });
    assert.deepEqual(resultsArrayOf(rl), [{ '?c': '<urn:o1>' }]);
    assert.equal(checksOf(rl).entailment, 'rl');
    assert.equal(explainOf(rl).regime, 'rl');

    const rdfs = await call(ts.base, 'POST', '/v1/ontology/query', {
      query,
      entailment: 'rdfs',
    });
    assert.deepEqual(resultsArrayOf(rdfs), [{ '?c': '<urn:o1>' }]);

    await loadOntology(ts, 'second', triple('urn:Other', RDF_TYPE_IRI, `${OWL}Class`));
    const fenced = await call(ts.base, 'POST', '/v1/ontology/query', { query, epoch: 1 });
    const fencedBody = assertProblem(fenced, 409, 'E_ONTOLOGY_EPOCH_FENCED');
    assert.equal(fencedBody.retryable, true);
    assert.deepEqual(fencedBody.context, { publishedClosureEpoch: 2 });
    const fenceDocument = await call(ts.base, 'GET', '/v1/ontology/documents/current');
    assert.equal(resultsOf(fenceDocument).epoch, 2);
  } finally {
    await ts.close();
  }
});

test('projection query rejects malformed requests and read-only violations by name', async () => {
  const ts = await start();
  try {
    await loadOntology(ts, 'retail', ONTOLOGY.join('\n'), { shapeId: 'retail' });
    const path = '/v1/ontology/query';
    assertProblem(await call(ts.base, 'POST', path), 422, 'E_ONTOLOGY_BAD_QUERY');
    assertProblem(await call(ts.base, 'POST', path, []), 422, 'E_ONTOLOGY_BAD_QUERY');
    assertProblem(
      await call(ts.base, 'POST', path, { query: 'SELECT ?c WHERE { ?c ?p ?o }', extra: true }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    assertProblem(await call(ts.base, 'POST', path, { query: '' }), 422, 'E_ONTOLOGY_BAD_QUERY');
    assertProblem(await call(ts.base, 'POST', path, { query: 7 }), 422, 'E_ONTOLOGY_BAD_QUERY');
    assertProblem(
      await call(ts.base, 'POST', path, { query: 'SELECT ?c WHERE { ?c ?p ?o', entailment: 'none' }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    assertProblem(
      await call(ts.base, 'POST', path, { query: 'SELECT ?c WHERE { ?c ?p ?o }', entailment: 'owl2' }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    assertProblem(
      await call(ts.base, 'POST', path, {
        query: 'INSERT DATA { <urn:a> <urn:b> <urn:c> }',
      }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    for (const epoch of [-1, 1.5, '1', null]) {
      assertProblem(
        await call(ts.base, 'POST', path, { query: 'SELECT ?c WHERE { ?c ?p ?o }', epoch }),
        422,
        'E_ONTOLOGY_BAD_QUERY',
      );
    }
    assertProblem(
      await call(ts.base, 'POST', path, { query: 'SELECT ?c WHERE { ?c ?p ?o }', epoch: 0 }),
      409,
      'E_ONTOLOGY_EPOCH_FENCED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/v1/ontology/documents/current?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await ts.close();
  }
});

test('reasoning entail, validate and traverse run on committed ontology state', async () => {
  const ts = await start();
  try {
    await loadOntology(ts, 'retail', ONTOLOGY.join('\n'), { shapeId: 'retail' });
    const entail = await call(ts.base, 'POST', '/v1/ontology/reasoning/entail');
    const report = resultsOf(entail);
    assert.equal(report.consistent, true);
    assert.equal(report.asserted, ONTOLOGY.length);
    assert.ok(Number(report.derived) > 0);
    assert.equal(typeof report.iterations, 'number');
    assert.equal(typeof report.reachedFixpoint, 'boolean');
    assert.equal(report.inconsistencies, 0);
    assert.deepEqual(report.coverage, {
      implemented: 17,
      declared: 78,
      falseHeadedImplemented: 1,
      falseHeadedDeclared: 17,
    });
    assert.match(String(report.fingerprint), /^sha256:/);
    assert.equal(checksOf(entail).closureEpoch, 1);
    assert.match(String(checksOf(entail).closureDigest), /^sha256:/);
    assert.equal(checksOf(entail).readBarrier, 'READ_YOUR_WRITES');
    assert.equal(explainOf(entail).projection, 'ontology');
    assert.equal(explainOf(entail).via, 'owl2-rl');
    assert.equal(explainOf(entail).face, 'reasoning');
    const withEpoch = await call(ts.base, 'POST', '/v1/ontology/reasoning/entail', { epoch: 1 });
    assert.equal(resultsOf(withEpoch).consistent, true);
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/entail', { epoch: 0 }),
      409,
      'E_ONTOLOGY_EPOCH_FENCED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/entail', []),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/entail', { extra: 1 }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/entail', { epoch: '1' }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );

    const missing = await call(ts.base, 'POST', '/v1/ontology/reasoning/validate');
    const missingReport = resultsOf(missing);
    assert.equal(missingReport.conforms, false);
    assert.equal(missingReport.results, 1);
    assert.deepEqual(missingReport.byComponent, { minCount: 1 });
    assert.deepEqual(missingReport.focusCensus, { retail: 1 });
    assert.equal(explainOf(missing).via, 'shacl-over-rl-closure');
    assert.equal(explainOf(missing).face, 'reasoning');
    assert.equal(checksOf(missing).closureEpoch, 1);
    const supplied = await call(ts.base, 'POST', '/v1/ontology/reasoning/validate', {
      data: [`<urn:o1> <urn:sku> "SKU-1" .`],
      epoch: 1,
    });
    const suppliedReport = resultsOf(supplied);
    assert.equal(suppliedReport.conforms, true);
    assert.equal(suppliedReport.results, 0);
    assert.deepEqual(suppliedReport.byComponent, {});
    assert.deepEqual(suppliedReport.focusCensus, { retail: 1 });
    for (const data of [
      'x',
      [7],
      ['not ntriples'],
      [`<urn:a> <urn:b> <urn:c> . <urn:d> <urn:e> <urn:f> .`],
    ]) {
      assertProblem(
        await call(ts.base, 'POST', '/v1/ontology/reasoning/validate', { data }),
        422,
        'E_ONTOLOGY_BAD_QUERY',
      );
    }
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/validate', { extra: 1 }),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/validate', { epoch: 9 }),
      409,
      'E_ONTOLOGY_EPOCH_FENCED',
    );

    const traverse = await call(ts.base, 'POST', '/v1/ontology/reasoning/traverse', {
      start: 'urn:Customer',
      hopCap: 1,
    });
    const path = resultsOf(traverse);
    assert.equal(path.start, 'urn:Customer');
    assert.equal(path.hopCap, 1);
    assert.equal(path.depth, 1);
    assert.deepEqual(path.paths, [
      {
        start: 'urn:Customer',
        hops: [{ property: 'urn:places', to: 'urn:Order' }],
        end: 'urn:Order',
      },
    ]);
    assert.equal(path.truncated, true);
    assert.deepEqual(path.census, { expanded: 1, refused: 1, external: 1, revisits: 0 });
    assert.equal(explainOf(traverse).via, 'typed-traversal');
    assert.equal(explainOf(traverse).face, 'reasoning');
    assert.equal(checksOf(traverse).closureEpoch, 1);
    const deep = await call(ts.base, 'POST', '/v1/ontology/reasoning/traverse', {
      start: 'urn:Customer',
      hopCap: 2,
      epoch: 1,
    });
    const deepPath = resultsOf(deep);
    assert.equal(deepPath.depth, 2);
    assert.equal(deepPath.truncated, false);
    assert.equal((deepPath.paths as unknown[]).length, 2);
    const capped = await call(ts.base, 'POST', '/v1/ontology/reasoning/traverse', {
      start: 'urn:Customer',
      hopCap: 0,
    });
    assert.equal(resultsOf(capped).truncated, true);
    assert.deepEqual(resultsOf(capped).paths, []);
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/traverse', {
        start: 'urn:Missing',
        hopCap: 1,
      }),
      404,
      'E_ONTOLOGY_UNKNOWN_IRI',
    );
    for (const body of [
      { start: 'urn:Customer' },
      { start: 'urn:Customer', hopCap: -1 },
      { start: 'urn:Customer', hopCap: 1.5 },
      { start: 'urn:Customer', hopCap: '1' },
      { hopCap: 1 },
      { start: 7, hopCap: 1 },
      { start: 'urn:Customer', hopCap: 1, extra: true },
      { start: 'urn:Customer', hopCap: 1, epoch: 1.2 },
    ]) {
      assertProblem(
        await call(ts.base, 'POST', '/v1/ontology/reasoning/traverse', body),
        422,
        'E_ONTOLOGY_BAD_QUERY',
      );
    }
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/traverse', {
        start: 'urn:Customer',
        hopCap: 1,
        epoch: 0,
      }),
      409,
      'E_ONTOLOGY_EPOCH_FENCED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/traverse', []),
      422,
      'E_ONTOLOGY_BAD_QUERY',
    );
  } finally {
    await ts.close();
  }
});

test('entail reports inconsistent closure without throwing and honours closure maxIterations', async () => {
  const ts = await start({ ontology: { projection: { closure: { maxIterations: 1 } } } });
  try {
    const conflict = [
      triple('urn:Person', `${OWL}disjointWith`, 'urn:Robot'),
      triple('urn:x', RDF_TYPE_IRI, 'urn:Person'),
      triple('urn:x', RDF_TYPE_IRI, 'urn:Robot'),
      triple('urn:S1', `${RDFS}subClassOf`, 'urn:S2'),
      triple('urn:S2', `${RDFS}subClassOf`, 'urn:S3'),
      triple('urn:S3', `${RDFS}subClassOf`, 'urn:S4'),
      triple('urn:z', RDF_TYPE_IRI, 'urn:S1'),
    ].join('\n');
    await loadOntology(ts, 'conflict', conflict);
    const entail = await call(ts.base, 'POST', '/v1/ontology/reasoning/entail');
    const report = resultsOf(entail);
    assert.equal(report.consistent, false);
    assert.equal(report.inconsistencies, 1);
    assert.equal(report.reachedFixpoint, false);
    assert.ok(Number(report.iterations) > 0);
  } finally {
    await ts.close();
  }
});

test('projection routes enforce tenant authorization and the disable switch', async () => {
  const ts = await start();
  try {
    assert.equal((await call(ts.base, 'POST', '/tenants', {
      tenantId: 'acme',
      displayName: 'Acme Analytics',
      quota: { concurrency: 32, rows: 100000, bytes: 268435456 },
    })).status, 201);
    assert.equal((await call(ts.base, 'PUT', '/tenants/acme/admins/u-ada')).status, 200);
    assert.equal((await call(ts.base, 'PUT', '/tenants/acme/roles/analyst', {
      operations: [
        'novadb.ontology.projection:query',
        'novadb.ontology.projection:entail',
        'novadb.ontology.projection:validate',
        'novadb.ontology.document:read',
      ],
      attributes: {},
    }, { 'X-Nova-Principal': 'u-ada' })).status, 200);
    assert.equal((await call(ts.base, 'PUT', '/tenants/acme/roles/limited', {
      operations: ['novadb.ontology.projection:query'],
      attributes: {},
    }, { 'X-Nova-Principal': 'u-ada' })).status, 200);
    for (const [principal, role] of [['u-bob', 'analyst'], ['u-cy', 'limited']]) {
      assert.equal((await call(
        ts.base,
        'PUT',
        `/tenants/acme/bindings/${principal}/${role}`,
        { effect: 'ALLOW' },
        { 'X-Nova-Principal': 'u-ada' },
      )).status, 200);
    }
    const acme = { 'X-Nova-Tenant': 'acme' };
    await loadOntology(ts, 'retail', ONTOLOGY.join('\n'), { shapeId: 'retail' }, acme);
    const asBob = { 'X-Nova-Principal': 'u-bob', 'X-Nova-Tenant': 'acme' };
    const query = `SELECT ?c WHERE { ?c <${RDF_TYPE_IRI}> <urn:Order> }`;
    assert.deepEqual(resultsArrayOf(await call(ts.base, 'POST', '/v1/ontology/query', {
      query,
      entailment: 'rl',
    }, asBob)), [{ '?c': '<urn:o1>' }]);
    assert.equal(resultsOf(await call(ts.base, 'POST', '/v1/ontology/reasoning/entail', {}, asBob)).consistent, true);
    assert.equal(resultsOf(await call(ts.base, 'POST', '/v1/ontology/reasoning/validate', {}, asBob)).conforms, false);
    assert.equal(resultsOf(await call(ts.base, 'POST', '/v1/ontology/reasoning/traverse', {
      start: 'urn:Customer',
      hopCap: 1,
    }, asBob)).depth, 1);
    assert.equal(resultsOf(await call(ts.base, 'GET', '/v1/ontology/documents/current', undefined, asBob)).epoch, 1);

    const asCy = { 'X-Nova-Principal': 'u-cy', 'X-Nova-Tenant': 'acme' };
    assert.deepEqual(resultsArrayOf(await call(ts.base, 'POST', '/v1/ontology/query', {
      query,
    }, asCy)), []);
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/reasoning/entail', {}, asCy),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    assertProblem(
      await call(ts.base, 'GET', '/v1/ontology/documents/current', undefined, asCy),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    assertProblem(
      await call(ts.base, 'POST', '/v1/ontology/query', { query }, {
        'X-Nova-Principal': 'u-nobody',
        'X-Nova-Tenant': 'acme',
      }),
      403,
      'E_TENANT_MISMATCH',
    );
  } finally {
    await ts.close();
  }

  const disabled = await start({ ontology: { projection: { enabled: false } } });
  try {
    const caps = resultsOf(await call(disabled.base, 'GET', '/capabilities'));
    assert.equal((caps.capabilities as string[]).includes('ontology'), false);
    assert.equal((caps.capabilities as string[]).includes('tables'), true);
    for (const [method, path, body] of [
      ['POST', '/v1/ontology/query', { query: 'SELECT ?c WHERE { ?c ?p ?o }' }],
      ['POST', '/v1/ontology/reasoning/entail', {}],
      ['POST', '/v1/ontology/reasoning/validate', {}],
      ['POST', '/v1/ontology/reasoning/traverse', { start: 'urn:A', hopCap: 1 }],
      ['GET', '/v1/ontology/documents/current', undefined],
      ['POST', '/v1/ontology/grounding/ground', { mentions: [] }],
      ['POST', '/v1/ontology/grounding/resolve', { iri: 'urn:x' }],
      ['POST', '/v1/ontology/grounding/bridges', {}],
      ['GET', '/ontology/grounding/example', undefined],
    ] as const) {
      assertProblem(await call(disabled.base, method, path, body), 404, 'E_NOT_FOUND');
    }
  } finally {
    await disabled.close();
  }
});

test('ontology grounding maxMentions is wired from startup configuration', async () => {
  const ts = await start({ ontology: { grounding: { maxMentions: 1 } } });
  try {
    const outcome = await call(ts.base, 'POST', '/v1/ontology/grounding/ground', {
      mentions: [{ surface: 'Ada' }, { surface: 'Grace' }],
    });
    const problem = assertProblem(outcome, 422, 'E_ONTOLOGY_BAD_QUERY');
    assert.match(String(problem.detail), /exceeds the limit of 1/);
    assert.equal((await call(ts.base, 'POST', '/v1/ontology/grounding/ground', {
      mentions: [{ surface: 'Ada' }],
    })).status, 200);
  } finally {
    await ts.close();
  }
});
