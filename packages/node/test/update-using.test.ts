import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  REMOTE_GRAPH_ACCEPT_HEADER,
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  collectSparqlUpdateDatasetClauses,
  parseNTriples,
  type RdfTriple,
} from '../src/ontology/index.ts';
import { collectUpdateDatasetReferences, type QueryEnvironment } from '../src/store/query.ts';

interface DocumentRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
}

interface DocumentReply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

type DocumentHandler = (request: DocumentRequest) => DocumentReply;

interface DocumentServer {
  readonly url: string;
  readonly requests: DocumentRequest[];
  close(): Promise<void>;
}

async function startDocumentServer(handler: DocumentHandler): Promise<DocumentServer> {
  const requests: DocumentRequest[] = [];
  const server: Server = createServer((req, res) => {
    const recorded: DocumentRequest = {
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
    };
    requests.push(recorded);
    const reply = handler(recorded);
    res.on('error', () => undefined);
    res.writeHead(reply.status ?? 200, reply.headers ?? {});
    res.end(reply.body ?? '');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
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
  const dir = mkdtempSync(join(tmpdir(), 'novadb-update-using-'));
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

async function postUpdate(ts: TestServer, text: string, query = ''): Promise<HttpResult> {
  return request(
    ts.base,
    'POST',
    `/sparql${query}`,
    { 'content-type': 'application/sparql-update' },
    text,
  );
}

async function getGraph(
  ts: TestServer,
  graph: string,
): Promise<HttpResult> {
  return request(
    ts.base,
    'GET',
    `/sparql/graph?graph=${encodeURIComponent(graph)}`,
    { accept: RDF_NTRIPLES_MEDIA_TYPE },
  );
}

async function sparqlRows(ts: TestServer, text: string): Promise<unknown> {
  const response = await request(
    ts.base,
    'POST',
    '/queries',
    { 'content-type': 'application/json' },
    JSON.stringify({ lang: 'sparql', text }),
  );
  assert.equal(response.status, 200, response.text);
  assert.ok(response.json !== null);
  return (response.json['results'] as Record<string, unknown>)['rows'];
}

async function serviceDescription(ts: TestServer): Promise<string> {
  const response = await request(ts.base, 'GET', '/sparql', {
    accept: RDF_TURTLE_MEDIA_TYPE,
  });
  assert.equal(response.status, 200, response.text);
  return response.text;
}

function sortedTriples(text: string): string[] {
  return parseNTriples(text)
    .map((triple) => {
      const subject = triple.subject.kind === 'iri' ? `<${triple.subject.iri}>` : `_:${triple.subject.label}`;
      const object =
        triple.object.kind === 'iri'
          ? `<${triple.object.iri}>`
          : triple.object.kind === 'bnode'
            ? `_:${triple.object.label}`
            : `"${triple.object.value}"`;
      return `${subject} <${triple.predicate}> ${object}`;
    })
    .sort();
}

function expectNovaError(fn: () => unknown, code: string, status: number): void {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof Error, String(error));
    assert.equal((error as { code?: string }).code, code);
    assert.equal((error as { status?: number }).status, status);
    return;
  }
  assert.fail(`expected ${code}`);
}

function queryEnvironment(): QueryEnvironment {
  const local = parseNTriples('<urn:local> <urn:p> "local" .');
  const named = new Map<string, readonly RdfTriple[]>([['urn:local', local]]);
  return {
    lsn: 3,
    epoch: 'e0',
    defaultPageSize: 10,
    maxPageSize: 100,
    rowsOf: () => [],
    hasManifest: () => false,
    ontologiesOf: () => [],
    namedGraphsOf: (ruleSetId) => (ruleSetId === undefined ? named : new Map()),
    ontologyOf: () => undefined,
  };
}

test('collectSparqlUpdateDatasetClauses and collectUpdateDatasetReferences classify USING clauses', () => {
  assert.deepEqual(collectSparqlUpdateDatasetClauses(''), []);
  assert.deepEqual(collectSparqlUpdateDatasetClauses('INSERT DATA { <urn:s> <urn:p> <urn:o> }'), []);
  assert.deepEqual(collectSparqlUpdateDatasetClauses('LOAD <https://data.example/g.ttl>'), []);
  assert.deepEqual(
    collectSparqlUpdateDatasetClauses(
      [
        'PREFIX : <urn:>',
        'WITH <urn:target>',
        'DELETE { ?s :old ?o }',
        'INSERT { ?s :new ?o }',
        'USING <urn:u1>',
        'USING NAMED <https://data.example/named>',
        'USING <urn:u2>',
        'WHERE { ?s :p ?o }',
        ';',
        'INSERT { GRAPH <urn:g> { ?s :q ?o } }',
        'USING NAMED <urn:u3>',
        'WHERE { GRAPH <urn:u3> { ?s :p ?o } }',
      ].join(' '),
    ),
    [
      { named: false, iri: 'urn:u1' },
      { named: true, iri: 'https://data.example/named' },
      { named: false, iri: 'urn:u2' },
      { named: true, iri: 'urn:u3' },
    ],
  );
  expectNovaError(() => collectSparqlUpdateDatasetClauses('INSERT {'), 'SPARQL_PARSE_ERROR', 422);

  const local = parseNTriples('<urn:local> <urn:p> "local" .');
  const env = queryEnvironment();
  assert.deepEqual(collectUpdateDatasetReferences('INSERT DATA { }', null, env), []);
  assert.deepEqual(
    collectUpdateDatasetReferences(
      'INSERT { ?s ?p ?o } USING <urn:u1> WHERE { ?s ?p ?o }',
      { defaultGraphUris: ['urn:sel'], namedGraphUris: [] },
      env,
    ),
    [],
  );
  assert.deepEqual(
    collectUpdateDatasetReferences(
      'INSERT { ?s ?p ?o } USING <urn:local> USING NAMED <http://127.0.0.1:9/n> USING <urn:missing> USING NAMED <urn:missing> WHERE { ?s ?p ?o }',
      null,
      env,
    ),
    [
      { iri: 'urn:local', named: false, local, dereference: false },
      { iri: 'http://127.0.0.1:9/n', named: true, local: null, dereference: true },
      { iri: 'urn:missing', named: false, local: null, dereference: false },
      { iri: 'urn:missing', named: true, local: null, dereference: false },
    ],
  );
});

test('USING dereferences remote graphs for WHERE matching without committing them', async () => {
  const graphBody = '<urn:r1> <urn:p> "v1" .\n<urn:r2> <urn:p> "v2" .\n';
  const namedBody = '<urn:n1> <urn:p> "nv" .\n';
  const bnodeBody = '_:b1 <urn:p> "bv" .\n';
  const docs = await startDocumentServer((docRequest) => {
    const path = new URL(docRequest.url, 'http://doc.invalid').pathname;
    if (path === '/graph.ttl') {
      if (docRequest.headers['if-none-match'] === '"g1"') {
        return { status: 304, headers: { etag: '"g1"' } };
      }
      return {
        headers: { 'content-type': RDF_TURTLE_MEDIA_TYPE, etag: '"g1"' },
        body: graphBody,
      };
    }
    if (path === '/named.nt') {
      return { headers: { 'content-type': RDF_NTRIPLES_MEDIA_TYPE }, body: namedBody };
    }
    if (path === '/bnode.ttl') {
      return { headers: { 'content-type': RDF_TURTLE_MEDIA_TYPE }, body: bnodeBody };
    }
    return { status: 404 };
  });
  const allow = ['/graph.ttl', '/named.nt', '/bnode.ttl'].map((path) => `${docs.url}${path}`);
  const ts = await startNova({ allow });
  try {
    const using = await postUpdate(
      ts,
      `INSERT { GRAPH <urn:out> { ?s <urn:copied> ?o } } USING <${docs.url}/graph.ttl> WHERE { ?s <urn:p> ?o }`,
    );
    assert.equal(using.status, 204, using.text);
    const out = await getGraph(ts, 'urn:out');
    assert.equal(out.status, 200, out.text);
    assert.deepEqual(sortedTriples(out.text), [
      '<urn:r1> <urn:copied> "v1"',
      '<urn:r2> <urn:copied> "v2"',
    ]);
    const notCommitted = await getGraph(ts, `${docs.url}/graph.ttl`);
    assert.equal(notCommitted.status, 404, notCommitted.text);
    assert.equal(notCommitted.json!['code'], 'E_NOT_FOUND');
    assert.equal(docs.requests.length, 1);
    assert.equal(docs.requests[0]!.url, '/graph.ttl');
    assert.equal(docs.requests[0]!.headers.accept, REMOTE_GRAPH_ACCEPT_HEADER);

    const cached = await postUpdate(
      ts,
      `INSERT { GRAPH <urn:out> { ?s <urn:copied> ?o } } USING <${docs.url}/graph.ttl> WHERE { ?s <urn:p> ?o }`,
    );
    assert.equal(cached.status, 204, cached.text);
    assert.equal(docs.requests.length, 2);
    assert.equal(docs.requests[1]!.headers['if-none-match'], '"g1"');
    const outAgain = await getGraph(ts, 'urn:out');
    assert.deepEqual(sortedTriples(outAgain.text), sortedTriples(out.text));

    const named = await postUpdate(
      ts,
      `INSERT { GRAPH <urn:out2> { ?s <urn:seen> ?o } } USING NAMED <${docs.url}/named.nt> WHERE { GRAPH <${docs.url}/named.nt> { ?s <urn:p> ?o } }`,
    );
    assert.equal(named.status, 204, named.text);
    const out2 = await getGraph(ts, 'urn:out2');
    assert.equal(out2.status, 200, out2.text);
    assert.deepEqual(sortedTriples(out2.text), ['<urn:n1> <urn:seen> "nv"']);
    const notCommittedNamed = await getGraph(ts, `${docs.url}/named.nt`);
    assert.equal(notCommittedNamed.status, 404, notCommittedNamed.text);

    const bnode = await postUpdate(
      ts,
      `INSERT { GRAPH <urn:out3> { ?s <urn:copied> ?o } } USING <${docs.url}/bnode.ttl> WHERE { ?s <urn:p> ?o }`,
    );
    assert.equal(bnode.status, 204, bnode.text);
    const out3 = await getGraph(ts, 'urn:out3');
    assert.equal(out3.status, 200, out3.text);
    const bnodeTriples = parseNTriples(out3.text);
    assert.equal(bnodeTriples.length, 1);
    assert.deepEqual(bnodeTriples[0]!.subject, { kind: 'bnode', label: 'ru0_b1' });

    const sd = await serviceDescription(ts);
    assert.equal(sd.includes(docs.url), false);
    assert.ok(sd.includes('#feature> <http://www.w3.org/ns/sparql-service-description#DereferencesURIs> .'));
    assert.ok(sd.includes('#supportedLanguage> <http://www.w3.org/ns/sparql-service-description#SPARQL11Update> .'));
    for (const feature of [
      'http://www.w3.org/ns/entailment/RDFS',
      'http://www.w3.org/ns/entailment/OWL-Direct',
      'http://www.w3.org/ns/entailment/OWL-RDF-Based',
      'http://www.w3.org/ns/owl-profile/RL',
    ]) {
      assert.ok(sd.includes(`#feature> <${feature}> .`), feature);
    }
    assert.equal(sd.includes('defaultEntailmentRegime'), false);
    assert.equal(sd.includes('defaultSupportedEntailmentProfile'), false);
  } finally {
    await ts.close();
    await docs.close();
  }
});

test('local USING graphs win and protocol USING overrides text USING without dereference', async () => {
  const docs = await startDocumentServer(() => ({
    headers: { 'content-type': RDF_TURTLE_MEDIA_TYPE },
    body: '<urn:remote> <urn:p> "rv" .\n',
  }));
  const ts = await startNova({ allow: [`${docs.url}/remote.ttl`] });
  try {
    const seed = await postUpdate(
      ts,
      `INSERT DATA { GRAPH <${docs.url}/local.ttl> { <urn:loc> <urn:p> "lv" . } GRAPH <urn:sel> { <urn:sel1> <urn:p> "sv" . } }`,
    );
    assert.equal(seed.status, 204, seed.text);
    const localWin = await postUpdate(
      ts,
      `INSERT { GRAPH <urn:out4> { ?s <urn:copied> ?o } } USING <${docs.url}/local.ttl> WHERE { ?s <urn:p> ?o }`,
    );
    assert.equal(localWin.status, 204, localWin.text);
    const out4 = await getGraph(ts, 'urn:out4');
    assert.equal(out4.status, 200, out4.text);
    assert.deepEqual(sortedTriples(out4.text), ['<urn:loc> <urn:copied> "lv"']);

    const protocol = await postUpdate(
      ts,
      `INSERT { GRAPH <urn:out5> { ?s <urn:copied> ?o } } USING <${docs.url}/remote.ttl> WHERE { ?s <urn:p> ?o }`,
      '?using-graph-uri=urn:sel',
    );
    assert.equal(protocol.status, 204, protocol.text);
    const out5 = await getGraph(ts, 'urn:out5');
    assert.equal(out5.status, 200, out5.text);
    assert.deepEqual(sortedTriples(out5.text), ['<urn:sel1> <urn:copied> "sv"']);
    assert.equal(docs.requests.length, 0);
  } finally {
    await ts.close();
    await docs.close();
  }
});

test('USING refusal, remote failures and missing graph selections keep named errors', async () => {
  const docs = await startDocumentServer((docRequest) => {
    const path = new URL(docRequest.url, 'http://doc.invalid').pathname;
    if (path === '/ok.ttl') {
      return {
        headers: { 'content-type': RDF_TURTLE_MEDIA_TYPE },
        body: '<urn:ok> <urn:p> "ok" .\n',
      };
    }
    if (path === '/fail.ttl') return { status: 500 };
    if (path === '/miss.ttl') return { status: 404 };
    return { status: 404 };
  });
  const allow = ['/ok.ttl', '/fail.ttl', '/miss.ttl'].map((path) => `${docs.url}${path}`);
  const ts = await startNova({ allow });
  try {
    const refused = await postUpdate(
      ts,
      `INSERT { GRAPH <urn:x> { ?s <urn:copied> ?o } } USING <${docs.url}/ok.ttl> USING <${docs.url}/outside.ttl> WHERE { ?s <urn:p> ?o }`,
    );
    assert.equal(refused.status, 422, refused.text);
    assert.equal(refused.json!['code'], 'SERVICE_IRI_NOT_ALLOWED');
    assert.equal(docs.requests.length, 0);

    const missing = await postUpdate(
      ts,
      `INSERT { GRAPH <urn:x> { ?s <urn:copied> ?o } } USING <${docs.url}/miss.ttl> WHERE { ?s <urn:p> ?o }`,
    );
    assert.equal(missing.status, 503, missing.text);
    assert.equal(missing.json!['code'], 'FEDERATED_REMOTE_FAILED');

    const failure = await postUpdate(
      ts,
      `INSERT { GRAPH <urn:x> { ?s <urn:copied> ?o } } USING <${docs.url}/fail.ttl> WHERE { ?s <urn:p> ?o }`,
    );
    assert.equal(failure.status, 503, failure.text);
    assert.equal(failure.json!['code'], 'FEDERATED_REMOTE_FAILED');

    const absent = await postUpdate(
      ts,
      'INSERT { GRAPH <urn:out6> { ?s <urn:copied> ?o } } USING <urn:absent> WHERE { ?s <urn:p> ?o }',
    );
    assert.equal(absent.status, 204, absent.text);
    assert.deepEqual(
      await sparqlRows(ts, 'SELECT ?s WHERE { GRAPH <urn:out6> { ?s ?p ?o } }'),
      [],
    );

    const selectedMissing = await postUpdate(
      ts,
      'INSERT { GRAPH <urn:x> { ?s <urn:copied> ?o } } WHERE { ?s <urn:p> ?o }',
      '?using-graph-uri=urn:absent',
    );
    assert.equal(selectedMissing.status, 404, selectedMissing.text);
    assert.equal(selectedMissing.json!['code'], 'E_NOT_FOUND');

    const malformed = await postUpdate(ts, 'INSERT {');
    assert.equal(malformed.status, 422, malformed.text);
    assert.equal(malformed.json!['code'], 'SPARQL_PARSE_ERROR');
  } finally {
    await ts.close();
    await docs.close();
  }
});

test('SPARQL Service Description advertises update, entailment and conditional dereferencing', async () => {
  const plain = await startNova();
  const allowed = await startNova({ allow: ['http://data.example/graph.ttl'] });
  try {
    const plainSd = await serviceDescription(plain);
    assert.ok(plainSd.includes('#supportedLanguage> <http://www.w3.org/ns/sparql-service-description#SPARQL11Query> .'));
    assert.ok(plainSd.includes('#supportedLanguage> <http://www.w3.org/ns/sparql-service-description#SPARQL11Update> .'));
    assert.ok(plainSd.includes('#feature> <http://www.w3.org/ns/sparql-service-description#BasicFederatedQuery> .'));
    for (const feature of [
      'http://www.w3.org/ns/entailment/RDFS',
      'http://www.w3.org/ns/entailment/OWL-Direct',
      'http://www.w3.org/ns/entailment/OWL-RDF-Based',
      'http://www.w3.org/ns/owl-profile/RL',
    ]) {
      assert.ok(plainSd.includes(`#feature> <${feature}> .`), feature);
    }
    assert.equal(plainSd.includes('DereferencesURIs'), false);
    assert.equal(plainSd.includes('defaultEntailmentRegime'), false);
    assert.equal(plainSd.includes('defaultSupportedEntailmentProfile'), false);

    const allowedSd = await serviceDescription(allowed);
    assert.ok(allowedSd.includes('#feature> <http://www.w3.org/ns/sparql-service-description#DereferencesURIs> .'));
    assert.equal(allowedSd.includes('defaultEntailmentRegime'), false);
  } finally {
    await plain.close();
    await allowed.close();
  }
});
