import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  RDF_NTRIPLES_MEDIA_TYPE,
  applySparqlUpdate,
  evaluateOwlDirectResult,
  parseNTriples,
  validateSparqlUpdateEntailment,
  type RdfTriple,
  type SparqlOwlUpdateEvaluator,
} from '../src/ontology/index.ts';

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const RDFS_SUBCLASS = 'http://www.w3.org/2000/01/rdf-schema#subClassOf';
const STATUS = 'urn:status';

interface RemoteRequest {
  readonly method: string;
  readonly url: string;
  readonly body: string;
}

interface RemoteServer {
  readonly url: string;
  readonly requests: RemoteRequest[];
  close(): Promise<void>;
}

async function startRemote(): Promise<RemoteServer> {
  const requests: RemoteRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': RDF_NTRIPLES_MEDIA_TYPE });
      res.end('<urn:remote> <urn:p> "remote" .\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  readonly dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: Record<string, unknown> | null;
}

async function startNova(federation?: Record<string, unknown>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-update-owl-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(federation === undefined ? {} : { federation }),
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

async function request(
  base: string,
  method: string,
  path: string,
  headers: Readonly<Record<string, string>> = {},
  body?: string,
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) init.body = body;
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  const mediaType = response.headers.get('content-type') ?? '';
  return {
    status: response.status,
    headers: response.headers,
    text,
    json:
      text.length > 0 && mediaType.includes('json')
        ? (JSON.parse(text) as Record<string, unknown>)
        : null,
  };
}

function expectUnsupported(fn: () => unknown, feature: string): void {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof Error, String(error));
    assert.equal((error as { code?: string }).code, 'E_SEMANTIC_UNSUPPORTED');
    assert.equal((error as { status?: number }).status, 422);
    assert.equal((error as { context?: { feature?: string } }).context?.feature, feature);
    return;
  }
  assert.fail(`expected E_SEMANTIC_UNSUPPORTED ${feature}`);
}

function tripleText(triples: readonly RdfTriple[]): string[] {
  return triples.map((triple) => {
    const subject = triple.subject.kind === 'iri' ? `<${triple.subject.iri}>` : `_:${triple.subject.label}`;
    const object =
      triple.object.kind === 'iri'
        ? `<${triple.object.iri}>`
        : triple.object.kind === 'bnode'
          ? `_:${triple.object.label}`
          : `"${triple.object.value}"`;
    return `${subject} <${triple.predicate}> ${object}`;
  });
}

function statusOf(triples: readonly RdfTriple[], subject: string): string | null {
  const found = triples.find(
    (triple) => triple.subject.kind === 'iri' && triple.subject.iri === subject && triple.predicate === STATUS,
  );
  return found === undefined || found.object.kind !== 'literal' ? null : String(found.object.value);
}

function hasTriple(triples: readonly RdfTriple[], subject: string, predicate: string, object: string): boolean {
  return triples.some(
    (triple) =>
      triple.subject.kind === 'iri' &&
      triple.subject.iri === subject &&
      triple.predicate === predicate &&
      ((triple.object.kind === 'iri' && triple.object.iri === object) ||
        (triple.object.kind === 'literal' && triple.object.value === object)),
  );
}

const owlEvaluator: SparqlOwlUpdateEvaluator = (queryText, triples, regime) =>
  evaluateOwlDirectResult(queryText, triples, { regime });

const seedTriples = parseNTriples(
  [
    `<urn:a> <${RDF_TYPE}> <urn:Person> .`,
    `<urn:Person> <${RDFS_SUBCLASS}> <urn:Agent> .`,
    `<urn:a> <${STATUS}> "new" .`,
    `<urn:z> <${STATUS}> "z" .`,
  ].join(' '),
);

const richerTriples = parseNTriples(
  [
    `<urn:a> <${RDF_TYPE}> <urn:Person> .`,
    `<urn:Person> <${RDFS_SUBCLASS}> <urn:Agent> .`,
    `<urn:a> <${STATUS}> <urn:vip> .`,
    `<urn:b> <${RDF_TYPE}> <urn:Person> .`,
    `<urn:b> <${STATUS}> <urn:vip> .`,
    `<urn:z> <${STATUS}> "z" .`,
  ].join(' '),
);

const promoteUpdate = [
  'PREFIX ex: <urn:>',
  'DELETE { ?x ex:status ?old } INSERT { ?x ex:status "agent" }',
  'WHERE { ?x a ex:Agent . ?x ex:status ?old }',
].join(' ');

test('applySparqlUpdate evaluates OWL entailment regimes over the completion graph', () => {
  for (const regime of ['owl-direct', 'owl-rdf-based'] as const) {
    const promoted = applySparqlUpdate(
      promoteUpdate,
      { defaultGraph: seedTriples, namedGraphs: new Map() },
      { entailment: regime, evaluateOwl: owlEvaluator },
    );
    assert.equal(statusOf(promoted.defaultGraph, 'urn:a'), 'agent', regime);
    assert.equal(statusOf(promoted.defaultGraph, 'urn:z'), 'z', regime);
  }

  const plain = applySparqlUpdate(
    promoteUpdate,
    { defaultGraph: seedTriples, namedGraphs: new Map() },
    { entailment: 'none' },
  );
  assert.equal(statusOf(plain.defaultGraph, 'urn:a'), 'new');

  const chained = [
    'PREFIX ex: <urn:>',
    'INSERT DATA { ex:b a ex:Person . ex:b ex:status "new" } ;',
    'DELETE { ?x ex:status ?old } INSERT { ?x ex:status "agent" }',
    'WHERE { ?x a ex:Agent . ?x ex:status ?old }',
  ].join(' ');
  const chainedResult = applySparqlUpdate(
    chained,
    { defaultGraph: seedTriples, namedGraphs: new Map() },
    { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
  );
  assert.equal(statusOf(chainedResult.defaultGraph, 'urn:a'), 'agent');
  assert.equal(statusOf(chainedResult.defaultGraph, 'urn:b'), 'agent');
  assert.equal(statusOf(chainedResult.defaultGraph, 'urn:z'), 'z');

  const restricted = [
    'PREFIX owl: <http://www.w3.org/2002/07/owl#>',
    'INSERT { ?x <urn:flag> "restricted" }',
    'WHERE { ?x a [ owl:onProperty <urn:status> ; owl:hasValue <urn:vip> ] }',
  ].join(' ');
  const restrictedResult = applySparqlUpdate(
    restricted,
    { defaultGraph: richerTriples, namedGraphs: new Map() },
    { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
  );
  assert.ok(hasTriple(restrictedResult.defaultGraph, 'urn:a', 'urn:flag', 'restricted'));
  assert.ok(hasTriple(restrictedResult.defaultGraph, 'urn:b', 'urn:flag', 'restricted'));
  assert.equal(
    restrictedResult.defaultGraph.filter((triple) => triple.predicate === 'urn:flag').length,
    2,
  );

  const filtered = [
    'PREFIX owl: <http://www.w3.org/2002/07/owl#>',
    'INSERT { ?x <urn:flag> "only-a" }',
    'WHERE { ?x a [ owl:onProperty <urn:status> ; owl:hasValue <urn:vip> ] . FILTER(?x = <urn:a>) }',
  ].join(' ');
  const filteredResult = applySparqlUpdate(
    filtered,
    { defaultGraph: richerTriples, namedGraphs: new Map() },
    { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
  );
  assert.deepEqual(
    filteredResult.defaultGraph.filter((triple) => triple.predicate === 'urn:flag').length,
    1,
  );

  const deletedWhere = applySparqlUpdate(
    `DELETE WHERE { ?x a <urn:Agent> . ?x <${STATUS}> ?o }`,
    { defaultGraph: seedTriples, namedGraphs: new Map() },
    { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
  );
  assert.equal(statusOf(deletedWhere.defaultGraph, 'urn:a'), null);
  assert.equal(statusOf(deletedWhere.defaultGraph, 'urn:z'), 'z');
});

test('applySparqlUpdate refuses OWL updates outside the fragment and without an evaluator', () => {
  const dataset = { defaultGraph: seedTriples, namedGraphs: new Map<string, readonly RdfTriple[]>() };

  expectUnsupported(
    () => applySparqlUpdate(promoteUpdate, dataset, { entailment: 'owl-direct' }),
    'update-entailment-owl',
  );
  expectUnsupported(
    () => applySparqlUpdate(promoteUpdate, dataset, { entailment: 'owl-rdf-based' }),
    'update-entailment-owl',
  );

  const askStub: SparqlOwlUpdateEvaluator = () => ({ kind: 'ask', boolean: true });
  expectUnsupported(
    () => applySparqlUpdate(promoteUpdate, dataset, { entailment: 'owl-direct', evaluateOwl: askStub }),
    'update-entailment-owl',
  );

  const sparseStub: SparqlOwlUpdateEvaluator = () => ({
    kind: 'select',
    variables: ['x', 'unused'],
    rows: [
      [{ kind: 'iri', iri: 'urn:a' }, undefined],
      [
        undefined,
        { kind: 'literal', value: 'v', datatype: 'http://www.w3.org/2001/XMLSchema#string', language: null },
      ],
    ],
  });
  const sparse = applySparqlUpdate(
    'INSERT { ?x <urn:tag> "t" } WHERE { ?x a <urn:Agent> }',
    dataset,
    { entailment: 'owl-direct', evaluateOwl: sparseStub },
  );
  assert.deepEqual(
    sparse.defaultGraph.filter((triple) => triple.predicate === 'urn:tag').length,
    1,
  );

  expectUnsupported(
    () =>
      applySparqlUpdate(
        promoteUpdate.replace('DELETE', 'WITH <urn:g> DELETE'),
        dataset,
        { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
      ),
    'entailment-dataset',
  );
  expectUnsupported(
    () =>
      applySparqlUpdate(
        ['DELETE { ?x <urn:status> ?o } INSERT { ?x <urn:status> "agent" } USING <urn:g>',
          'WHERE { ?x a <urn:Agent> . ?x <urn:status> ?o }'].join(' '),
        dataset,
        { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
      ),
    'entailment-dataset',
  );
  expectUnsupported(
    () =>
      applySparqlUpdate(
        ['DELETE { ?x <urn:status> ?o } INSERT { ?x <urn:status> "agent" } USING NAMED <urn:g>',
          'WHERE { ?x a <urn:Agent> . ?x <urn:status> ?o }'].join(' '),
        dataset,
        { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
      ),
    'entailment-dataset',
  );
  expectUnsupported(
    () =>
      applySparqlUpdate(
        'DELETE { ?x <urn:status> ?o } INSERT { ?x <urn:status> "agent" } WHERE { ?x a <urn:Agent> . ?x <urn:status> ?o }',
        dataset,
        {
          entailment: 'owl-direct',
          evaluateOwl: owlEvaluator,
          using: { defaultGraphUris: ['urn:g'], namedGraphUris: [] },
        },
      ),
    'entailment-dataset',
  );
  expectUnsupported(
    () =>
      applySparqlUpdate(
        [
          'DELETE { ?x <urn:status> ?o } INSERT { ?x <urn:status> "agent" }',
          'WHERE { ?x a <urn:Agent> . SERVICE <http://127.0.0.1:9/sparql> { ?x <urn:status> ?o } }',
        ].join(' '),
        dataset,
        { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
      ),
    'entailment-service',
  );
  expectUnsupported(
    () =>
      applySparqlUpdate(
        'DELETE { ?x <urn:status> ?o } INSERT { ?x <urn:status> "agent" } WHERE { ?x a <urn:Agent> OPTIONAL { ?x <urn:status> ?o } }',
        dataset,
        { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
      ),
    'owl-direct-query',
  );
  expectUnsupported(
    () =>
      applySparqlUpdate(
        'DELETE { ?x <urn:status> ?o } INSERT { ?x <urn:status> "agent" } WHERE { ?x a <urn:Agent> . ?x <urn:status>+ ?o }',
        dataset,
        { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
      ),
    'owl-direct-path',
  );
  expectUnsupported(
    () =>
      applySparqlUpdate(
        'DELETE { ?x <urn:status> ?o } INSERT { ?x <urn:status> "agent" } WHERE { ?x a <urn:Agent> . ?x <urn:status> ?o . FILTER(?o > 1) }',
        dataset,
        { entailment: 'owl-direct', evaluateOwl: owlEvaluator },
      ),
    'owl-direct-filter',
  );
});

test('validateSparqlUpdateEntailment guards OWL restrictions before any fetch', () => {
  validateSparqlUpdateEntailment('not parseable { at all', 'rdfs');
  validateSparqlUpdateEntailment(promoteUpdate, 'owl-direct');
  validateSparqlUpdateEntailment(promoteUpdate, 'owl-rdf-based');
  expectUnsupported(
    () => validateSparqlUpdateEntailment(promoteUpdate.replace('DELETE', 'WITH <urn:g> DELETE'), 'owl-rdf-based'),
    'entailment-dataset',
  );
  expectUnsupported(
    () =>
      validateSparqlUpdateEntailment(
        'DELETE { ?x <urn:status> ?o } USING <urn:g> WHERE { ?x a <urn:Agent> . ?x <urn:status> ?o }',
        'owl-direct',
      ),
    'entailment-dataset',
  );
  expectUnsupported(
    () =>
      validateSparqlUpdateEntailment(
        'DELETE { ?x <urn:status> ?o } WHERE { ?x a <urn:Agent> . SERVICE <http://127.0.0.1:9/sparql> { ?x <urn:status> ?o } }',
        'owl-direct',
      ),
    'entailment-service',
  );
});

test('HTTP SPARQL Update applies OWL entailment regimes and refuses datasets before fetching', async () => {
  const remote = await startRemote();
  const ts = await startNova({ allow: [remote.url] });
  try {
    const seed = await request(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      [
        `INSERT DATA { <urn:a> <${RDF_TYPE}> <urn:Person> . <urn:Person> <${RDFS_SUBCLASS}> <urn:Agent> .`,
        '<urn:a> <urn:status> "new" . <urn:z> <urn:status> "z" . }',
      ].join(' '),
    );
    assert.equal(seed.status, 204, seed.text);

    const owlDirect = await request(
      ts.base,
      'POST',
      '/sparql?entailment=owl-direct',
      { 'content-type': 'application/sparql-update' },
      'DELETE { ?x <urn:status> ?old } INSERT { ?x <urn:status> "agent" } WHERE { ?x a <urn:Agent> . ?x <urn:status> ?old }',
    );
    assert.equal(owlDirect.status, 204, owlDirect.text);
    assert.equal(owlDirect.headers.get('x-nova-entailment'), 'owl-direct');
    const first = parseNTriples(
      (await request(ts.base, 'GET', '/sparql/graph?default', { accept: RDF_NTRIPLES_MEDIA_TYPE })).text,
    );
    assert.equal(statusOf(first, 'urn:a'), 'agent');
    assert.equal(statusOf(first, 'urn:z'), 'z');

    const form = await request(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({
        update:
          'PREFIX owl: <http://www.w3.org/2002/07/owl#> INSERT { ?x <urn:agent> "yes" } WHERE { ?x a <urn:Agent> . FILTER(?x = <urn:a>) }',
        entailment: 'owl-rdf-based',
      }).toString(),
    );
    assert.equal(form.status, 204, form.text);
    assert.equal(form.headers.get('x-nova-entailment'), 'owl-rdf-based');
    const second = parseNTriples(
      (await request(ts.base, 'GET', '/sparql/graph?default', { accept: RDF_NTRIPLES_MEDIA_TYPE })).text,
    );
    assert.ok(second.some((triple) => triple.predicate === 'urn:agent'));

    const lsnBefore = ts.server.engine.lsn;
    const before = tripleText(second);
    const withClause = await request(
      ts.base,
      'POST',
      '/sparql?entailment=owl-direct',
      { 'content-type': 'application/sparql-update' },
      `WITH <urn:g> DELETE { ?x <urn:status> ?o } WHERE { ?x a <urn:Agent> . ?x <urn:status> ?o }`,
    );
    assert.equal(withClause.status, 422, withClause.text);
    assert.equal(withClause.json!['code'], 'E_SEMANTIC_UNSUPPORTED');
    const usingRemote = await request(
      ts.base,
      'POST',
      '/sparql?entailment=owl-direct',
      { 'content-type': 'application/sparql-update' },
      `DELETE { ?x <urn:status> ?o } USING <${remote.url}/graph.nt> WHERE { ?x a <urn:Agent> . ?x <urn:status> ?o }`,
    );
    assert.equal(usingRemote.status, 422, usingRemote.text);
    assert.equal(usingRemote.json!['code'], 'E_SEMANTIC_UNSUPPORTED');
    const serviceRemote = await request(
      ts.base,
      'POST',
      '/sparql?entailment=owl-direct',
      { 'content-type': 'application/sparql-update' },
      `DELETE { ?x <urn:status> ?o } WHERE { ?x a <urn:Agent> . SERVICE <${remote.url}/sparql> { ?x <urn:status> ?o } }`,
    );
    assert.equal(serviceRemote.status, 422, serviceRemote.text);
    assert.equal(serviceRemote.json!['code'], 'E_SEMANTIC_UNSUPPORTED');
    assert.equal(remote.requests.length, 0);

    const fragment = await request(
      ts.base,
      'POST',
      '/sparql?entailment=owl-direct',
      { 'content-type': 'application/sparql-update' },
      'DELETE { ?x <urn:status> ?o } WHERE { ?x a <urn:Agent> OPTIONAL { ?x <urn:status> ?o } }',
    );
    assert.equal(fragment.status, 422, fragment.text);
    assert.equal(ts.server.engine.lsn, lsnBefore);
    const after = parseNTriples(
      (await request(ts.base, 'GET', '/sparql/graph?default', { accept: RDF_NTRIPLES_MEDIA_TYPE })).text,
    );
    assert.deepEqual(tripleText(after), before);

    const deleteWhere = await request(
      ts.base,
      'POST',
      '/sparql?entailment=owl-direct',
      { 'content-type': 'application/sparql-update' },
      'DELETE WHERE { ?x a <urn:Agent> . ?x <urn:status> ?o }',
    );
    assert.equal(deleteWhere.status, 204, deleteWhere.text);
    const cleared = parseNTriples(
      (await request(ts.base, 'GET', '/sparql/graph?default', { accept: RDF_NTRIPLES_MEDIA_TYPE })).text,
    );
    assert.equal(statusOf(cleared, 'urn:a'), null);
    assert.equal(statusOf(cleared, 'urn:z'), 'z');
  } finally {
    await ts.close();
    await remote.close();
  }
});
