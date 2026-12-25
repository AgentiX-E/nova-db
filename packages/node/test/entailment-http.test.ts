import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  SPARQL_ENTAILMENT_REGIMES,
  parseNTriples,
  resolveSparqlEntailment,
  type RdfTriple,
} from '../src/ontology/index.ts';
import { executeQuery, type QueryEnvironment } from '../src/store/query.ts';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL = 'http://www.w3.org/2002/07/owl#';

function nt(subject: string, predicate: string, object: string): string {
  return `<${subject}> <${predicate}> <${object}> .`;
}

const ONTOLOGY = [
  nt('urn:Animal', `${RDF}type`, `${OWL}Class`),
  nt('urn:Mammal', `${RDF}type`, `${OWL}Class`),
  nt('urn:Dog', `${RDF}type`, `${OWL}Class`),
  nt('urn:Dog', `${RDFS}subClassOf`, 'urn:Mammal'),
  nt('urn:Mammal', `${RDFS}subClassOf`, 'urn:Animal'),
  nt('urn:hasOwner', `${RDF}type`, `${OWL}ObjectProperty`),
  nt('urn:hasOwner', `${RDFS}domain`, 'urn:Animal'),
  nt('urn:alice', `${RDF}type`, `${OWL}NamedIndividual`),
  nt('urn:fido', `${RDF}type`, `${OWL}NamedIndividual`),
  nt('urn:rex', `${RDF}type`, 'urn:Dog'),
  nt('urn:rex', 'urn:hasOwner', 'urn:alice'),
  nt('urn:fido', 'urn:hasOwner', 'urn:alice'),
].join('\n');

const REMOTE_NAMED = [
  nt('urn:Fruit', `${RDF}type`, `${OWL}Class`),
  nt('urn:Apple', `${RDF}type`, `${OWL}Class`),
  nt('urn:Apple', `${RDFS}subClassOf`, 'urn:Fruit'),
  nt('urn:fuji', `${RDF}type`, 'urn:Apple'),
].join('\n');

const NAMED = [
  nt('urn:Plant', `${RDF}type`, `${OWL}Class`),
  nt('urn:Tree', `${RDF}type`, `${OWL}Class`),
  nt('urn:Tree', `${RDFS}subClassOf`, 'urn:Plant'),
  nt('urn:oak', `${RDF}type`, 'urn:Tree'),
  `<urn:g> {\n${REMOTE_NAMED}\n}`,
].join('\n');

const DISJOINT = [
  nt('urn:Left', `${RDF}type`, `${OWL}Class`),
  nt('urn:Right', `${RDF}type`, `${OWL}Class`),
  nt('urn:Left', `${OWL}disjointWith`, 'urn:Right'),
  nt('urn:both', `${RDF}type`, 'urn:Left'),
  nt('urn:both', `${RDF}type`, 'urn:Right'),
].join('\n');

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  readonly dir: string;
  close(): Promise<void>;
}

interface RawResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: Record<string, unknown> | null;
}

interface RequestOptions {
  readonly body?: string;
  readonly contentType?: string;
  readonly accept?: string;
}

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-entail-http-'));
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

async function request(
  base: string,
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<RawResponse> {
  const headers: Record<string, string> = {};
  if (options.contentType !== undefined) headers['content-type'] = options.contentType;
  if (options.accept !== undefined) headers.accept = options.accept;
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = options.body;
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  const mediaType = response.headers.get('content-type') ?? '';
  let json: Record<string, unknown> | null = null;
  if (text.length > 0 && mediaType.includes('json')) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<RawResponse> {
  if (body === undefined) return request(base, method, path);
  return request(base, method, path, {
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

function assertProblem(result: RawResponse, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  return result.json;
}

function resultsOf(result: RawResponse): Record<string, unknown> {
  assert.equal(result.status, 200, result.text);
  assert.ok(result.json !== null);
  return result.json['results'] as Record<string, unknown>;
}

async function loadOntology(
  ts: TestServer,
  ruleSetId: string,
  content: string,
  encodingTag = 'nt',
): Promise<void> {
  const accepted = await call(ts.base, 'POST', '/jobs', {
    kind: 'ONTOLOGY_LOAD',
    ruleSetId,
    encodingTag,
    content,
  });
  assert.equal(accepted.status, 202, accepted.text);
  const location = accepted.headers.get('location');
  assert.ok(location !== null);
  const response = await call(ts.base, 'GET', location);
  assert.equal(response.status, 200, response.text);
  const job = ((response.json!['results'] as Record<string, unknown>)['job'] ??
    {}) as Record<string, unknown>;
  if (job['state'] !== undefined) assert.equal(job['state'], 'SUCCEEDED', response.text);
}

test('POST /queries evaluates owl-direct and owl-rdf-based entailment regimes', async () => {
  const ts = await start();
  try {
    await loadOntology(ts, 'ent', ONTOLOGY);
    const mammal = 'SELECT ?x WHERE { ?x a <urn:Mammal> }';
    const plain = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: mammal,
      ruleSetId: 'ent',
    });
    const plainResults = resultsOf(plain);
    assert.deepEqual(plainResults['rows'], []);
    assert.equal('entailmentRegime' in plainResults, false);

    const direct = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: mammal,
      ruleSetId: 'ent',
      entailment: 'owl-direct',
    });
    const directResults = resultsOf(direct);
    assert.deepEqual(directResults['rows'], [{ '?x': '<urn:rex>' }]);
    assert.equal(directResults['entailmentRegime'], 'owl-direct');
    assert.deepEqual(directResults['operators'], ['OWL_ENTAILMENT', 'OWL_DIRECT_SEMANTICS']);

    const rdfBased = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: mammal,
      ruleSetId: 'ent',
      entailment: 'owl-rdf-based',
    });
    const rdfBasedResults = resultsOf(rdfBased);
    assert.deepEqual(rdfBasedResults['rows'], [{ '?x': '<urn:rex>' }]);
    assert.equal(rdfBasedResults['entailmentRegime'], 'owl-rdf-based');
    assert.deepEqual(rdfBasedResults['operators'], [
      'OWL_ENTAILMENT',
      'OWL_RDF_BASED_SEMANTICS',
    ]);

    const animal = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: 'SELECT ?x WHERE { ?x a <urn:Animal> }',
      ruleSetId: 'ent',
      entailment: 'owl-direct',
    });
    const animalRows = (resultsOf(animal)['rows'] as { '?x'?: string }[])
      .map((row) => row['?x'])
      .sort();
    assert.deepEqual(animalRows, ['<urn:fido>', '<urn:rex>']);

    const ask = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: 'ASK { <urn:rex> a <urn:Animal> }',
      ruleSetId: 'ent',
      entailment: 'owl-direct',
    });
    assert.deepEqual(resultsOf(ask)['rows'], [{ boolean: true }]);

    const paged = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: 'SELECT ?x WHERE { ?x a <urn:Animal> }',
      ruleSetId: 'ent',
      entailment: 'owl-direct',
      limit: 1,
    });
    assert.equal((resultsOf(paged)['rows'] as unknown[]).length, 1);
    assert.equal(resultsOf(paged)['entailmentRegime'], 'owl-direct');
  } finally {
    await ts.close();
  }
});

test('POST /queries applies the independent OWL RDF-based rule set', async () => {
  const ts = await start();
  try {
    const ontology = [
      nt('urn:knows', `${RDF}type`, `${OWL}ObjectProperty`),
      nt('urn:knows', `${RDF}type`, `${OWL}SymmetricProperty`),
      nt('urn:alice', `${RDF}type`, `${OWL}NamedIndividual`),
      nt('urn:bob', `${RDF}type`, `${OWL}NamedIndividual`),
      nt('urn:alice', 'urn:knows', 'urn:bob'),
    ].join('\n');
    await loadOntology(ts, 'sym', ontology);
    const query = 'ASK { <urn:bob> <urn:knows> <urn:alice> }';
    const directResponse = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: query,
      ruleSetId: 'sym',
      entailment: 'owl-direct',
    });
    assert.deepEqual(resultsOf(directResponse)['rows'], [{ boolean: false }]);

    const rdfBasedResponse = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: query,
      ruleSetId: 'sym',
      entailment: 'owl-rdf-based',
    });
    const rdfBased = resultsOf(rdfBasedResponse);
    assert.deepEqual(rdfBased['rows'], [{ boolean: true }]);
    assert.equal(rdfBased['entailmentRegime'], 'owl-rdf-based');
    assert.deepEqual(rdfBased['operators'], ['OWL_ENTAILMENT', 'OWL_RDF_BASED_SEMANTICS']);
  } finally {
    await ts.close();
  }
});

test('rdfs and rl entailment close default and named graphs before evaluation', async () => {
  const ts = await start();
  try {
    await loadOntology(ts, 'graphs', NAMED, 'trig');
    const defaultQuery = 'SELECT ?x WHERE { ?x a <urn:Plant> }';
    const plain = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: defaultQuery,
      ruleSetId: 'graphs',
    });
    assert.deepEqual(resultsOf(plain)['rows'], []);
    for (const regime of ['rdfs', 'rl'] as const) {
      const entailed = await call(ts.base, 'POST', '/queries', {
        lang: 'sparql',
        text: defaultQuery,
        ruleSetId: 'graphs',
        entailment: regime,
      });
      const results = resultsOf(entailed);
      assert.deepEqual(results['rows'], [{ '?x': '<urn:oak>' }]);
      assert.equal(results['entailmentRegime'], regime);
      assert.deepEqual(results['operators'], ['BGP']);
    }
    const graphQuery = 'SELECT ?x WHERE { GRAPH <urn:g> { ?x a <urn:Fruit> } }';
    const plainGraph = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: graphQuery,
      ruleSetId: 'graphs',
    });
    assert.deepEqual(resultsOf(plainGraph)['rows'], []);
    const entailedGraph = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: graphQuery,
      ruleSetId: 'graphs',
      entailment: 'rdfs',
    });
    assert.deepEqual(resultsOf(entailedGraph)['rows'], [{ '?x': '<urn:fuji>' }]);

    const fromQuery = 'SELECT ?x FROM <urn:g> WHERE { ?x a <urn:Fruit> }';
    const entailedFrom = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: fromQuery,
      ruleSetId: 'graphs',
      entailment: 'rdfs',
    });
    assert.deepEqual(resultsOf(entailedFrom)['rows'], [{ '?x': '<urn:fuji>' }]);
  } finally {
    await ts.close();
  }
});

test('SPARQL Protocol accepts entailment on GET, direct POST and form requests', async () => {
  const ts = await start();
  try {
    await loadOntology(ts, 'ent', ONTOLOGY);
    const select = 'SELECT ?x WHERE { ?x a <urn:Mammal> }';
    const encoded = encodeURIComponent(select);

    const get = await request(ts.base, 'GET', `/sparql?query=${encoded}&entailment=owl-direct`, {
      accept: 'application/sparql-results+json',
    });
    assert.equal(get.status, 200, get.text);
    assert.equal(get.headers.get('x-nova-entailment'), 'owl-direct');
    assert.equal(get.headers.get('x-novadb-route'), 'novadb/sparql');
    assert.deepEqual(get.json, {
      head: { vars: ['x'] },
      results: { bindings: [{ x: { type: 'uri', value: 'urn:rex' } }] },
    });

    const plain = await request(ts.base, 'GET', `/sparql?query=${encoded}`, {
      accept: 'application/sparql-results+json',
    });
    assert.equal(plain.status, 200, plain.text);
    assert.equal(plain.headers.get('x-nova-entailment'), null);
    assert.deepEqual(plain.json, { head: { vars: ['x'] }, results: { bindings: [] } });

    const direct = await request(ts.base, 'POST', '/sparql?entailment=owl-rdf-based', {
      contentType: 'application/sparql-query',
      accept: 'application/sparql-results+json',
      body: select,
    });
    assert.equal(direct.status, 200, direct.text);
    assert.equal(direct.headers.get('x-nova-entailment'), 'owl-rdf-based');
    assert.deepEqual(direct.json, {
      head: { vars: ['x'] },
      results: { bindings: [{ x: { type: 'uri', value: 'urn:rex' } }] },
    });

    const form = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/x-www-form-urlencoded',
      accept: 'application/sparql-results+json',
      body: `query=${encoded}&entailment=rdfs`,
    });
    assert.equal(form.status, 200, form.text);
    assert.equal(form.headers.get('x-nova-entailment'), 'rdfs');
    assert.deepEqual(form.json, {
      head: { vars: ['x'] },
      results: { bindings: [{ x: { type: 'uri', value: 'urn:rex' } }] },
    });

    const ask = await request(
      ts.base,
      'GET',
      `/sparql?query=${encodeURIComponent('ASK { <urn:rex> a <urn:Animal> }')}&entailment=owl-direct`,
    );
    assert.equal(ask.status, 200, ask.text);
    assert.deepEqual(ask.json, { head: {}, boolean: true });
    assert.equal(ask.headers.get('x-nova-entailment'), 'owl-direct');
  } finally {
    await ts.close();
  }
});

test('entailment validation, SERVICE and dataset refusals use named errors', async () => {
  const ts = await start();
  try {
    await loadOntology(ts, 'ent', ONTOLOGY);
    await loadOntology(ts, 'graphs', NAMED, 'trig');

    const sql = await call(ts.base, 'POST', '/queries', {
      lang: 'sql',
      tables: ['t'],
      text: 'SELECT * FROM t',
      entailment: 'rdfs',
    });
    const sqlProblem = assertProblem(sql, 400, 'E_VALIDATION_FAILED');
    assert.match(String(sqlProblem['detail']), /only supported with lang sparql/);

    const invalid = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: 'SELECT * WHERE { ?s ?p ?o }',
      entailment: 'owl2dl',
    });
    const invalidProblem = assertProblem(invalid, 400, 'E_VALIDATION_FAILED');
    assert.match(String(invalidProblem['detail']), /entailment must be one of/);

    for (const regime of ['rdfs', 'owl-direct']) {
      const service = await call(ts.base, 'POST', '/queries', {
        lang: 'sparql',
        text: 'SELECT * WHERE { SERVICE <http://127.0.0.1:9/sparql> { ?s ?p ?o } }',
        ruleSetId: 'ent',
        entailment: regime,
      });
      const problem = assertProblem(service, 422, 'E_SEMANTIC_UNSUPPORTED');
      assert.deepEqual(problem['context'], { feature: 'entailment-service' });
    }

    const optional = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: 'SELECT * WHERE { ?s ?p ?o OPTIONAL { ?s ?q ?o } }',
      ruleSetId: 'ent',
      entailment: 'owl-direct',
    });
    assert.deepEqual(assertProblem(optional, 422, 'E_SEMANTIC_UNSUPPORTED')['context'], {
      feature: 'owl-direct-query',
    });

    const datasetRefusal = await request(
      ts.base,
      'GET',
      `/sparql?query=${encodeURIComponent('SELECT ?x WHERE { ?x a <urn:Animal> }')}&default-graph-uri=urn:g&entailment=owl-direct`,
    );
    const datasetProblem = assertProblem(datasetRefusal, 422, 'E_SEMANTIC_UNSUPPORTED');
    assert.deepEqual(datasetProblem['context'], { feature: 'entailment-dataset' });

    const invalidProtocol = await request(
      ts.base,
      'GET',
      `/sparql?query=${encodeURIComponent('SELECT * WHERE { ?s ?p ?o }')}&entailment=bogus`,
    );
    assert.deepEqual(assertProblem(invalidProtocol, 400, 'E_VALIDATION_FAILED')['context'], {
      parameter: 'entailment',
    });

    const duplicateProtocol = await request(
      ts.base,
      'GET',
      `/sparql?query=${encodeURIComponent('SELECT * WHERE { ?s ?p ?o }')}&entailment=rdfs&entailment=rl`,
    );
    const duplicateProblem = assertProblem(duplicateProtocol, 400, 'E_VALIDATION_FAILED');
    assert.match(String(duplicateProblem['detail']), /at most once/);

    const formUrl = await request(ts.base, 'POST', '/sparql?entailment=rdfs', {
      contentType: 'application/x-www-form-urlencoded',
      body: `query=${encodeURIComponent('SELECT * WHERE { ?s ?p ?o }')}`,
    });
    const formUrlProblem = assertProblem(formUrl, 400, 'E_VALIDATION_FAILED');
    assert.match(String(formUrlProblem['detail']), /carry entailment in the form body/);

    const formArray = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/x-www-form-urlencoded',
      body: `query=${encodeURIComponent('SELECT * WHERE { ?s ?p ?o }')}&entailment=rdfs&entailment=rl`,
    });
    const formArrayProblem = assertProblem(formArray, 400, 'E_VALIDATION_FAILED');
    assert.match(String(formArrayProblem['detail']), /form field entailment must be a string/);

    const updateParam = await request(ts.base, 'POST', '/sparql?entailment=rdfs', {
      contentType: 'application/sparql-update',
      body: 'INSERT DATA { <urn:a> <urn:b> <urn:c> . }',
    });
    assert.equal(updateParam.status, 204, updateParam.text);
    assert.equal(updateParam.headers.get('x-nova-entailment'), 'rdfs');
  } finally {
    await ts.close();
  }
});

test('rl entailment reports inconsistent closure and direct evaluation closes resolved datasets', async () => {
  const ts = await start();
  try {
    await loadOntology(ts, 'bad', DISJOINT);
    const inconsistent = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: 'SELECT ?x WHERE { ?x a <urn:Left> }',
      ruleSetId: 'bad',
      entailment: 'rl',
    });
    assertProblem(inconsistent, 422, 'ONTOLOGY_INCONSISTENT');
  } finally {
    await ts.close();
  }

  const localTriples = parseNTriples(ONTOLOGY);
  const remoteTriples = parseNTriples(REMOTE_NAMED);
  const namedGraphs = new Map<string, readonly RdfTriple[]>([['urn:g', remoteTriples]]);
  const env: QueryEnvironment = {
    lsn: 1,
    epoch: 'e1',
    defaultPageSize: 100,
    maxPageSize: 1000,
    rowsOf: () => [],
    hasManifest: () => true,
    ontologiesOf: () => localTriples,
    namedGraphsOf: () => namedGraphs,
    ontologyOf: () => undefined,
  };
  const remoteDefault = executeQuery(
    { lang: 'sparql', text: 'SELECT ?x WHERE { ?x a <urn:Fruit> }', entailment: 'rdfs' },
    env,
    { resolvedDataset: { defaultGraph: remoteTriples, namedGraphs: new Map() } },
  );
  assert.deepEqual(remoteDefault.results.rows, [{ '?x': '<urn:fuji>' }]);
  assert.equal(remoteDefault.results.entailmentRegime, 'rdfs');

  const remoteNamed = executeQuery(
    {
      lang: 'sparql',
      text: 'SELECT ?x WHERE { GRAPH <urn:g> { ?x a <urn:Fruit> } }',
      entailment: 'rl',
    },
    env,
    {
      resolvedDataset: {
        defaultGraph: [],
        namedGraphs: new Map([['urn:g', remoteTriples]]),
      },
    },
  );
  assert.deepEqual(remoteNamed.results.rows, [{ '?x': '<urn:fuji>' }]);
  assert.equal(remoteNamed.results.entailmentRegime, 'rl');
});

test('resolveSparqlEntailment validates the shared regime vocabulary', () => {
  assert.deepEqual([...SPARQL_ENTAILMENT_REGIMES], [
    'none',
    'rdfs',
    'rl',
    'owl-direct',
    'owl-rdf-based',
  ]);
  assert.equal(resolveSparqlEntailment('none'), 'none');
  assert.equal(resolveSparqlEntailment('owl-rdf-based'), 'owl-rdf-based');
  assert.throws(
    () => resolveSparqlEntailment('owl2dl'),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VALIDATION_FAILED' &&
      /entailment must be one of/.test(error.message),
  );
  assert.throws(
    () => resolveSparqlEntailment(7),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
  );
});
