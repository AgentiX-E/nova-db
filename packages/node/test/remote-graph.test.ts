import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceFederationConfig } from '@agentix-e/novadb-specs';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  FEDERATED_INSTANT_BOUNDARY,
  REMOTE_GRAPH_ACCEPT_HEADER,
  REMOTE_GRAPH_MAX_REDIRECTS,
  REMOTE_GRAPH_MEDIA_TYPES,
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  RemoteGraphClient,
  collectSparqlDatasetClauses,
  createGenerationToken,
  parseNTriples,
  relabelBlankNodes,
  type RdfTriple,
} from '../src/ontology/index.ts';
import {
  assembleQueryDataset,
  collectQueryDatasetReferences,
  type QueryDatasetReference,
  type QueryEnvironment,
} from '../src/store/query.ts';

interface DocumentRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
}

interface DocumentReply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly delayMs?: number;
}

type DocumentHandler = (request: DocumentRequest) => DocumentReply;

interface DocumentServer {
  readonly url: string;
  readonly requests: DocumentRequest[];
  setHandler(handler: DocumentHandler): void;
  close(): Promise<void>;
}

async function startDocumentServer(handler: DocumentHandler): Promise<DocumentServer> {
  let current = handler;
  const requests: DocumentRequest[] = [];
  const server: Server = createServer((req, res) => {
    const recorded: DocumentRequest = {
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
    };
    requests.push(recorded);
    const reply = current(recorded);
    res.on('error', () => undefined);
    const send = (): void => {
      if (res.destroyed) return;
      res.writeHead(reply.status ?? 200, reply.headers ?? {});
      res.end(reply.body ?? '');
    };
    if (reply.delayMs !== undefined) setTimeout(send, reply.delayMs);
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    setHandler(next: DocumentHandler): void {
      current = next;
    },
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
  const dir = mkdtempSync(join(tmpdir(), 'novadb-remote-graph-'));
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

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (typeof body === 'string') {
    init.body = body;
  } else if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  const mediaType = response.headers.get('content-type') ?? '';
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: text.length > 0 && mediaType.includes('json') ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value), String(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, result.text);
  assert.ok(result.json !== null);
  return asRecord(result.json.results);
}

async function seedNamedGraphs(ts: TestServer, trig: string): Promise<void> {
  const loaded = await call(ts.base, 'POST', '/jobs', {
    kind: 'ONTOLOGY_LOAD',
    ruleSetId: 'rs-rg',
    encodingTag: 'trig',
    content: trig,
  });
  assert.equal(loaded.status, 202, loaded.text);
}

async function sparql(
  ts: TestServer,
  text: string,
  ruleSetId: string | null = 'rs-rg',
): Promise<HttpResult> {
  return call(ts.base, 'POST', '/queries', {
    lang: 'sparql',
    text,
    ...(ruleSetId === null ? {} : { ruleSetId }),
  });
}

function clientConfig(
  allow: readonly string[],
  overrides: Partial<ServiceFederationConfig> = {},
): ServiceFederationConfig {
  return {
    allow,
    authToken: null,
    timeoutMs: 1000,
    quotaPerMinute: 100,
    maxPathNodes: 64,
    pushdown: { maxRows: 64, maxChunks: 8 },
    cache: { enabled: true, maxEntries: 128, ttlMs: 0 },
    ...overrides,
  };
}

async function expectClientError(
  promise: Promise<unknown>,
  code: string,
  status: number,
): Promise<NovaError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof NovaError, String(error));
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

function contextOf(error: NovaError): Readonly<Record<string, unknown>> {
  assert.ok(error.context !== undefined);
  return error.context;
}

function expectNovaError(fn: () => unknown, code: string, status: number): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, String(error));
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

const WATERMARK = { groupId: '1', lsn: 7, publishedWatermark: 7 };

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function queryEnvironment(): QueryEnvironment {
  const local = parseNTriples('<urn:local> <urn:label> "local" .');
  const named = new Map<string, readonly RdfTriple[]>([['urn:local', local]]);
  return {
    lsn: 3,
    epoch: 'e0',
    defaultPageSize: 10,
    maxPageSize: 100,
    rowsOf: () => [],
    hasManifest: () => false,
    ontologiesOf: () => [],
    namedGraphsOf: (ruleSetId) => (ruleSetId === 'rs-local' ? named : new Map()),
    ontologyOf: () => undefined,
  };
}

test('collectSparqlDatasetClauses, collectQueryDatasetReferences and assembleQueryDataset classify FROM references', () => {
  assert.deepEqual(
    collectSparqlDatasetClauses(
      'PREFIX : <urn:> SELECT * FROM <urn:g1> FROM NAMED <urn:g2> WHERE { ?s ?p ?o }',
    ),
    [
      { named: false, iri: 'urn:g1' },
      { named: true, iri: 'urn:g2' },
    ],
  );
  assert.deepEqual(collectSparqlDatasetClauses('ASK FROM <urn:g1> WHERE { ?s ?p ?o }'), [
    { named: false, iri: 'urn:g1' },
  ]);
  assert.deepEqual(
    collectSparqlDatasetClauses('CONSTRUCT { ?s ?p ?o } FROM <urn:g1> WHERE { ?s ?p ?o }'),
    [{ named: false, iri: 'urn:g1' }],
  );
  assert.deepEqual(collectSparqlDatasetClauses('DESCRIBE <urn:a> FROM <urn:g1>'), [
    { named: false, iri: 'urn:g1' },
  ]);
  assert.deepEqual(collectSparqlDatasetClauses('SELECT * WHERE { ?s ?p ?o }'), []);
  expectNovaError(() => collectSparqlDatasetClauses('SELECT FROM'), 'SPARQL_PARSE_ERROR', 422);

  const env = queryEnvironment();
  assert.deepEqual(collectQueryDatasetReferences({ lang: 'sql', text: 'SELECT 1' }, env), []);
  assert.deepEqual(collectQueryDatasetReferences({ lang: 'sparql' }, env), []);
  assert.deepEqual(
    collectQueryDatasetReferences({ lang: 'sparql', text: 'SELECT * WHERE { ?s ?p ?o }' }, env),
    [],
  );
  const local = parseNTriples('<urn:local> <urn:label> "local" .');
  const references = collectQueryDatasetReferences(
    {
      lang: 'sparql',
      ruleSetId: 'rs-local',
      text: 'SELECT * FROM <urn:local> FROM NAMED <https://data.example/g> FROM <http://127.0.0.1:9/g> FROM <urn:missing> FROM NAMED <urn:missing> WHERE { ?s ?p ?o }',
    },
    env,
  );
  assert.deepEqual(references, [
    { iri: 'urn:local', named: false, local, dereference: false },
    { iri: 'https://data.example/g', named: true, local: null, dereference: true },
    { iri: 'http://127.0.0.1:9/g', named: false, local: null, dereference: true },
    { iri: 'urn:missing', named: false, local: null, dereference: false },
    { iri: 'urn:missing', named: true, local: null, dereference: false },
  ]);
  const unscoped = collectQueryDatasetReferences(
    { lang: 'sparql', text: 'SELECT * FROM <urn:local> WHERE { ?s ?p ?o }' },
    env,
  );
  assert.deepEqual(unscoped, [
    { iri: 'urn:local', named: false, local: null, dereference: false },
  ]);
  for (const ruleSetId of ['', 5]) {
    expectNovaError(
      () =>
        collectQueryDatasetReferences(
          { lang: 'sparql', ruleSetId, text: 'SELECT * FROM <urn:local> WHERE { ?s ?p ?o }' },
          env,
        ),
      'E_VALIDATION_FAILED',
      400,
    );
  }

  const assembled = assembleQueryDataset(
    [
      { iri: 'urn:local', named: false, local, dereference: false },
      { iri: 'http://r/a', named: false, local: null, dereference: true },
      { iri: 'http://r/n', named: true, local: null, dereference: true },
      { iri: 'urn:missing', named: true, local: null, dereference: false },
      { iri: 'urn:local', named: true, local, dereference: false },
    ],
    new Map<string, readonly RdfTriple[]>([
      ['http://r/a', parseNTriples('<urn:ra> <urn:p> "a" .')],
      ['http://r/n', parseNTriples('<urn:rn> <urn:p> "n" .')],
    ]),
  );
  assert.deepEqual(
    assembled.defaultGraph.map((triple) => triple.subject.kind === 'iri' && triple.subject.iri),
    ['urn:local', 'urn:ra'],
  );
  assert.deepEqual([...assembled.namedGraphs.keys()], ['http://r/n', 'urn:local']);

  const relabeled = relabelBlankNodes(
    [
      {
        subject: { kind: 'bnode', label: 'b1' },
        predicate: 'urn:p',
        object: { kind: 'bnode', label: 'b2' },
      },
      {
        subject: { kind: 'iri', iri: 'urn:s' },
        predicate: 'urn:p',
        object: { kind: 'literal', value: 'v', datatype: null, language: null },
      },
    ],
    'rg0_',
  );
  assert.deepEqual(relabeled[0], {
    subject: { kind: 'bnode', label: 'rg0_b1' },
    predicate: 'urn:p',
    object: { kind: 'bnode', label: 'rg0_b2' },
  });
  assert.deepEqual(relabeled[1], {
    subject: { kind: 'iri', iri: 'urn:s' },
    predicate: 'urn:p',
    object: { kind: 'literal', value: 'v', datatype: null, language: null },
  });
});

test('RemoteGraphClient dereferences remote graphs with media types, base IRI and content location', async () => {
  const turtleBody = '@prefix ex: <urn:ex#> .\n<rel> ex:p "t" .\n_:b1 ex:q "b" .\n';
  const rdfXml =
    '<?xml version="1.0"?>\n' +
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:ex#">' +
    '<rdf:Description rdf:about="rel2"><ex:p>rdf</ex:p></rdf:Description>' +
    '</rdf:RDF>';
  const ntBody = '<urn:nt> <urn:p> "n" .\n';
  const docs = await startDocumentServer((request) => {
    const path = new URL(request.url, 'http://doc.invalid').pathname;
    if (path === '/turtle') return { headers: { 'content-type': 'text/turtle' }, body: turtleBody };
    if (path === '/nt') {
      return {
        headers: { 'content-type': `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8` },
        body: ntBody,
      };
    }
    if (path === '/rdf') {
      return { headers: { 'content-type': RDF_XML_MEDIA_TYPE }, body: rdfXml };
    }
    if (path === '/default') return { body: '<urn:def> <urn:p> "d" .\n' };
    if (path === '/empty-type') {
      return { headers: { 'content-type': '; charset=utf-8' }, body: '<urn:e> <urn:p> "e" .\n' };
    }
    if (path === '/base') {
      return {
        headers: { 'content-type': 'text/turtle', 'content-location': '/other/base' },
        body: '<rel> <urn:p> "c" .\n',
      };
    }
    if (path === '/bad-base') {
      return {
        headers: { 'content-type': 'text/turtle', 'content-location': 'http://[' },
        body: '<rel> <urn:p> "m" .\n',
      };
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: 'missing' };
  });
  const allow = ['/turtle', '/nt', '/rdf', '/default', '/empty-type', '/base', '/bad-base'].map(
    (path) => `${docs.url}${path}`,
  );
  const client = new RemoteGraphClient(clientConfig(allow));
  try {
    assert.equal(client.isEndpointAllowed(`${docs.url}/turtle`), true);
    assert.equal(client.isEndpointAllowed(`${docs.url}/outside`), false);
    assert.equal(client.isEndpointAllowed('urn:graph'), false);

    const turtle = await client.fetchRemoteGraph(`${docs.url}/turtle`, WATERMARK);
    assert.equal(turtle.triples.length, 2);
    assert.deepEqual(turtle.triples.find((triple) => triple.predicate === 'urn:ex#p')?.subject, {
      kind: 'iri',
      iri: `${docs.url}/rel`,
    });
    assert.equal(turtle.anchor.bodyDigest, `sha256:${sha256(turtleBody)}`);
    assert.equal(turtle.anchor.etag, `W/"${sha256(turtleBody).slice(0, 16)}"`);
    assert.equal(turtle.anchor.fetchLsn, 1);
    assert.equal(turtle.anchor.federated, true);
    assert.equal(turtle.anchor.remoteKnowsLocalWatermark, false);
    assert.deepEqual(turtle.anchor.localWatermark, WATERMARK);
    assert.equal(docs.requests[0]!.method, 'GET');
    assert.equal(docs.requests[0]!.url, '/turtle');
    assert.equal(docs.requests[0]!.headers.accept, REMOTE_GRAPH_ACCEPT_HEADER);
    assert.equal(docs.requests[0]!.headers.authorization, undefined);

    const nt = await client.fetchRemoteGraph(`${docs.url}/nt`, WATERMARK);
    assert.deepEqual(nt.triples, parseNTriples(ntBody));
    assert.equal(nt.anchor.fetchLsn, 2);

    const rdf = await client.fetchRemoteGraph(`${docs.url}/rdf`, WATERMARK);
    assert.equal(rdf.triples.length, 1);
    assert.deepEqual(rdf.triples[0]!.subject, { kind: 'iri', iri: `${docs.url}/rel2` });
    assert.equal(rdf.anchor.fetchLsn, 3);

    const fallback = await client.fetchRemoteGraph(`${docs.url}/default`, WATERMARK);
    assert.deepEqual(fallback.triples, parseNTriples('<urn:def> <urn:p> "d" .'));
    const emptyType = await client.fetchRemoteGraph(`${docs.url}/empty-type`, WATERMARK);
    assert.deepEqual(emptyType.triples, parseNTriples('<urn:e> <urn:p> "e" .'));

    const contentLocation = await client.fetchRemoteGraph(`${docs.url}/base`, WATERMARK);
    assert.deepEqual(contentLocation.triples[0]!.subject, {
      kind: 'iri',
      iri: `${docs.url}/other/rel`,
    });
    const badContentLocation = await client.fetchRemoteGraph(`${docs.url}/bad-base`, WATERMARK);
    assert.deepEqual(badContentLocation.triples[0]!.subject, {
      kind: 'iri',
      iri: `${docs.url}/rel`,
    });
    assert.equal(badContentLocation.anchor.fetchLsn, 7);
  } finally {
    await docs.close();
  }
});

test('RemoteGraphClient caches remote graphs with TTL, ETag and Last-Modified revalidation', async () => {
  const lastModified = 'Wed, 21 Oct 2015 07:28:00 GMT';
  const etagBody = '<urn:e> <urn:p> "etag" .\n';
  const modifiedBody = '<urn:l> <urn:p> "modified" .\n';
  const plainBody = '<urn:p> <urn:p> "plain" .\n';
  let etag304: DocumentReply = { status: 304, headers: { etag: '"v1"' } };
  const docs = await startDocumentServer((request) => {
    const path = new URL(request.url, 'http://doc.invalid').pathname;
    if (path === '/etag') {
      if (request.headers['if-none-match'] === '"v1"') return etag304;
      return { headers: { 'content-type': 'text/turtle', etag: '"v1"' }, body: etagBody };
    }
    if (path === '/lm') {
      if (request.headers['if-modified-since'] === lastModified) return { status: 304 };
      return { headers: { 'content-type': 'text/turtle', 'last-modified': lastModified }, body: modifiedBody };
    }
    if (path === '/plain') return { headers: { 'content-type': 'text/turtle' }, body: plainBody };
    if (path === '/always304') return { status: 304 };
    return { headers: { 'content-type': 'text/turtle', etag: '"other"' }, body: '<urn:o> <urn:p> "o" .\n' };
  });
  const allow = ['/etag', '/lm', '/plain', '/always304', '/other'].map((path) => `${docs.url}${path}`);
  const client = new RemoteGraphClient(clientConfig(allow, { authToken: 'tok' }));
  try {
    const first = await client.fetchRemoteGraph(`${docs.url}/etag`, WATERMARK);
    assert.equal(first.anchor.etag, '"v1"');
    assert.equal(first.anchor.fetchLsn, 1);
    assert.equal(docs.requests[0]!.headers.authorization, 'Bearer tok');
    assert.equal(docs.requests[0]!.headers['if-none-match'], undefined);
    const second = await client.fetchRemoteGraph(`${docs.url}/etag`, WATERMARK);
    assert.equal(second.anchor.fetchLsn, 2);
    assert.equal(second.anchor.bodyDigest, first.anchor.bodyDigest);
    assert.equal(second.anchor.etag, '"v1"');
    assert.equal(docs.requests[1]!.headers['if-none-match'], '"v1"');
    assert.deepEqual(client.cacheStats(), {
      ttlHits: 0,
      revalidations: 1,
      fetches: 2,
      evictions: 0,
      entries: 1,
    });

    etag304 = { status: 304, headers: { etag: '"v2"' } };
    const mismatch = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/etag`, WATERMARK),
      'BAD_FEDERATED_RESPONSE',
      422,
    );
    assert.deepEqual(mismatch.context, { reason: 'etag-mismatch' });
    etag304 = { status: 304 };
    const withoutEtag = await client.fetchRemoteGraph(`${docs.url}/etag`, WATERMARK);
    assert.equal(withoutEtag.anchor.etag, '"v1"');
    assert.equal(withoutEtag.anchor.fetchLsn, 3);
    assert.equal(withoutEtag.anchor.bodyDigest, first.anchor.bodyDigest);

    const modified = await client.fetchRemoteGraph(`${docs.url}/lm`, WATERMARK);
    assert.equal(modified.anchor.etag, lastModified);
    assert.equal(modified.anchor.fetchLsn, 4);
    const lmRequest = docs.requests.find((request) => request.url === '/lm')!;
    assert.equal(lmRequest.headers['if-none-match'], undefined);
    const revalidated = await client.fetchRemoteGraph(`${docs.url}/lm`, WATERMARK);
    assert.equal(revalidated.anchor.etag, lastModified);
    assert.equal(revalidated.anchor.fetchLsn, 5);
    const lmConditional = docs.requests.filter((request) => request.url === '/lm')[1]!;
    assert.equal(lmConditional.headers['if-modified-since'], lastModified);
    assert.equal(lmConditional.headers['if-none-match'], undefined);

    const plain = await client.fetchRemoteGraph(`${docs.url}/plain`, WATERMARK);
    assert.equal(plain.anchor.etag, `W/"${sha256(plainBody).slice(0, 16)}"`);
    const again = await client.fetchRemoteGraph(`${docs.url}/plain`, WATERMARK);
    assert.equal(again.anchor.fetchLsn, plain.anchor.fetchLsn + 1);
    const plainRequests = docs.requests.filter((request) => request.url === '/plain');
    assert.equal(plainRequests.length, 2);
    assert.equal(plainRequests[1]!.headers['if-none-match'], undefined);
    assert.equal(plainRequests[1]!.headers['if-modified-since'], undefined);
    assert.equal(client.cacheStats().entries, 2);

    const uncached304 = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/always304`, WATERMARK),
      'FEDERATED_REMOTE_FAILED',
      503,
    );
    assert.deepEqual(uncached304.context, { status: 304 });
  } finally {
    await docs.close();
  }
});

test('RemoteGraphClient honors cache TTL, shared quota, disabled cache and LRU eviction', async () => {
  const docs = await startDocumentServer((request) => {
    const path = new URL(request.url, 'http://doc.invalid').pathname;
    return {
      headers: { 'content-type': 'text/turtle', etag: `"${path}"` },
      body: `<urn:${path.slice(1)}> <urn:p> "v" .\n`,
    };
  });
  const allow = ['/one', '/two', '/three'].map((path) => `${docs.url}${path}`);
  const ttlClient = new RemoteGraphClient(
    clientConfig(allow, { cache: { enabled: true, maxEntries: 4, ttlMs: 60_000 } }),
  );
  const disabled = new RemoteGraphClient(
    clientConfig(allow, { cache: { enabled: false, maxEntries: 4, ttlMs: 0 } }),
  );
  const lru = new RemoteGraphClient(
    clientConfig(allow, { cache: { enabled: true, maxEntries: 1, ttlMs: 0 } }),
  );
  const quota = new RemoteGraphClient(
    clientConfig(allow, {
      quotaPerMinute: 1,
      cache: { enabled: true, maxEntries: 4, ttlMs: 60_000 },
    }),
  );
  try {
    const cached = await ttlClient.fetchRemoteGraph(`${docs.url}/one`, WATERMARK);
    const hit = await ttlClient.fetchRemoteGraph(`${docs.url}/one`, WATERMARK);
    assert.equal(hit.anchor.fetchLsn, cached.anchor.fetchLsn);
    assert.deepEqual(hit.triples, cached.triples);
    assert.equal(docs.requests.filter((request) => request.url === '/one').length, 1);
    assert.deepEqual(ttlClient.cacheStats(), {
      ttlHits: 1,
      revalidations: 0,
      fetches: 1,
      evictions: 0,
      entries: 1,
    });

    const off1 = await disabled.fetchRemoteGraph(`${docs.url}/one`, WATERMARK);
    const off2 = await disabled.fetchRemoteGraph(`${docs.url}/one`, WATERMARK);
    assert.equal(off2.anchor.fetchLsn, off1.anchor.fetchLsn + 1);
    assert.equal(docs.requests.filter((request) => request.url === '/one').length, 3);
    assert.deepEqual(disabled.cacheStats(), {
      ttlHits: 0,
      revalidations: 0,
      fetches: 2,
      evictions: 0,
      entries: 0,
    });

    await lru.fetchRemoteGraph(`${docs.url}/one`, WATERMARK);
    await lru.fetchRemoteGraph(`${docs.url}/two`, WATERMARK);
    assert.deepEqual(lru.cacheStats(), {
      ttlHits: 0,
      revalidations: 0,
      fetches: 2,
      evictions: 1,
      entries: 1,
    });

    await quota.fetchRemoteGraph(`${docs.url}/one`, WATERMARK);
    const quotaHit = await quota.fetchRemoteGraph(`${docs.url}/one`, WATERMARK);
    assert.equal(quotaHit.anchor.fetchLsn, 1);
    const beforeBlocked = docs.requests.length;
    const exceeded = await expectClientError(
      quota.fetchRemoteGraph(`${docs.url}/two`, WATERMARK),
      'SERVICE_QUOTA_EXCEEDED',
      429,
    );
    assert.equal(contextOf(exceeded).quotaPerMinute, 1);
    assert.equal(typeof contextOf(exceeded).retryAfterSeconds, 'number');
    assert.equal(docs.requests.length, beforeBlocked);
  } finally {
    await docs.close();
  }
});

test('RemoteGraphClient follows allowlisted redirects and rejects unsafe redirects and remote failures', async () => {
  const finalBody = '<urn:final> <urn:p> "ok" .\n';
  const docs = await startDocumentServer((request) => {
    const path = new URL(request.url, 'http://doc.invalid').pathname;
    if (path === '/r0') return { status: 302, headers: { location: '/r1' } };
    if (path === '/r1') return { status: 307, headers: { location: '/r2' } };
    if (path === '/r2') return { status: 308, headers: { location: '/r3' } };
    if (path === '/r3') return { status: 301, headers: { location: '/r4' } };
    if (path === '/r4') return { status: 303, headers: { location: '/final' } };
    if (path === '/final') {
      if (request.headers['if-none-match'] === '"f"') return { status: 304, headers: { etag: '"f"' } };
      return { headers: { 'content-type': 'text/turtle', etag: '"f"' }, body: finalBody };
    }
    if (path.startsWith('/chain-')) {
      const step = Number(path.slice('/chain-'.length));
      return { status: 302, headers: { location: `/chain-${step + 1}` } };
    }
    if (path === '/no-location') return { status: 302 };
    if (path === '/bad-location') return { status: 302, headers: { location: 'http://[' } };
    if (path === '/to-file') return { status: 302, headers: { location: 'file:///etc/passwd' } };
    if (path === '/to-outside') return { status: 302, headers: { location: '/outside' } };
    if (path === '/loop-a') return { status: 302, headers: { location: '/loop-b' } };
    if (path === '/loop-b') return { status: 302, headers: { location: '/loop-a' } };
    if (path === '/unauth') return { status: 401 };
    if (path === '/fail') return { status: 500 };
    if (path === '/slow') {
      return { delayMs: 200, headers: { 'content-type': 'text/turtle' }, body: finalBody };
    }
    if (path === '/binary') {
      return { headers: { 'content-type': 'application/octet-stream' }, body: 'binary' };
    }
    if (path === '/bad-ttl') {
      return { headers: { 'content-type': 'text/turtle' }, body: 'this is not turtle' };
    }
    if (path === '/poison') {
      return {
        headers: { 'content-type': RDF_NTRIPLES_MEDIA_TYPE },
        body: '<urn:a> <urn:p> "1" .\n<urn:b> <urn:p> "2" .\n<urn:c> <urn:p> "3" .\n',
      };
    }
    return { status: 404 };
  });
  const allowPaths = [
    '/r0',
    '/r1',
    '/r2',
    '/r3',
    '/r4',
    '/final',
    '/no-location',
    '/bad-location',
    '/to-file',
    '/to-outside',
    '/loop-a',
    '/loop-b',
    '/unauth',
    '/fail',
    '/slow',
    '/binary',
    '/bad-ttl',
    '/poison',
  ];
  const chainPaths = Array.from({ length: REMOTE_GRAPH_MAX_REDIRECTS + 2 }, (_, index) => `/chain-${index}`);
  const allow = [...allowPaths, ...chainPaths].map((path) => `${docs.url}${path}`);
  const client = new RemoteGraphClient(clientConfig(allow, { maxPathNodes: 2 }));
  const slowClient = new RemoteGraphClient(clientConfig(allow, { timeoutMs: 40 }));
  try {
    const redirected = await client.fetchRemoteGraph(`${docs.url}/r0`, WATERMARK);
    assert.deepEqual(redirected.triples, parseNTriples(finalBody));
    assert.equal(redirected.anchor.etag, '"f"');
    assert.deepEqual(
      docs.requests.map((request) => request.url),
      ['/r0', '/r1', '/r2', '/r3', '/r4', '/final'],
    );
    const revalidated = await client.fetchRemoteGraph(`${docs.url}/r0`, WATERMARK);
    assert.equal(revalidated.anchor.fetchLsn, 2);
    assert.equal(revalidated.anchor.bodyDigest, redirected.anchor.bodyDigest);
    assert.deepEqual(
      docs.requests.slice(6).map((request) => request.url),
      ['/r0', '/r1', '/r2', '/r3', '/r4', '/final'],
    );

    const beforeLimit = docs.requests.length;
    const limit = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/chain-0`, WATERMARK),
      'FEDERATED_REMOTE_FAILED',
      503,
    );
    assert.equal(contextOf(limit).reason, 'redirect-limit');
    assert.equal(contextOf(limit).status, 302);
    const chainRequests = docs.requests.slice(beforeLimit).map((request) => request.url);
    assert.equal(chainRequests.length, REMOTE_GRAPH_MAX_REDIRECTS + 1);
    assert.equal(chainRequests.includes(`/chain-${REMOTE_GRAPH_MAX_REDIRECTS + 1}`), false);

    const noLocation = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/no-location`, WATERMARK),
      'FEDERATED_REMOTE_FAILED',
      503,
    );
    assert.deepEqual(noLocation.context, { status: 302, reason: 'redirect-without-location' });
    const badLocation = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/bad-location`, WATERMARK),
      'FEDERATED_REMOTE_FAILED',
      503,
    );
    assert.deepEqual(badLocation.context, { status: 302, reason: 'redirect-invalid-location' });
    const toFile = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/to-file`, WATERMARK),
      'SERVICE_IRI_NOT_ALLOWED',
      422,
    );
    assert.equal(contextOf(toFile).allowKey, 'file:///etc/passwd');
    const beforeOutside = docs.requests.length;
    const toOutside = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/to-outside`, WATERMARK),
      'SERVICE_IRI_NOT_ALLOWED',
      422,
    );
    assert.equal(contextOf(toOutside).allowKey, `${docs.url}/outside`);
    assert.deepEqual(
      docs.requests.slice(beforeOutside).map((request) => request.url),
      ['/to-outside'],
    );
    const loop = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/loop-a`, WATERMARK),
      'FEDERATED_REMOTE_FAILED',
      503,
    );
    assert.equal(contextOf(loop).reason, 'redirect-loop');

    const unauthorized = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/unauth`, WATERMARK),
      'SERVICE_UNAUTHORIZED',
      400,
    );
    assert.deepEqual(unauthorized.context, { reason: 'remote graph source answered 401' });
    const failure = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/fail`, WATERMARK),
      'FEDERATED_REMOTE_FAILED',
      503,
    );
    assert.deepEqual(failure.context, { status: 500 });
    const timeout = await expectClientError(
      slowClient.fetchRemoteGraph(`${docs.url}/slow`, WATERMARK),
      'SERVICE_TIMEOUT',
      503,
    );
    assert.deepEqual(timeout.context, { timeoutMs: 40 });
    const binary = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/binary`, WATERMARK),
      'SPARQL_UNSUPPORTED_MEDIA_TYPE',
      415,
    );
    assert.deepEqual(binary.context, {
      contentType: 'application/octet-stream',
      supported: REMOTE_GRAPH_MEDIA_TYPES,
    });
    await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/bad-ttl`, WATERMARK),
      'SPARQL_PARSE_ERROR',
      422,
    );
    const poison = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/poison`, WATERMARK),
      'SPARQL_POISON_GRAPH',
      422,
    );
    assert.deepEqual(poison.context, { seen: 3, maxNodes: 2 });
    const outside = await expectClientError(
      client.fetchRemoteGraph(`${docs.url}/outside`, WATERMARK),
      'SERVICE_IRI_NOT_ALLOWED',
      422,
    );
    assert.equal(contextOf(outside).allowKey, `${docs.url}/outside`);
    const urn = await expectClientError(
      client.fetchRemoteGraph('urn:graph', WATERMARK),
      'SERVICE_IRI_NOT_ALLOWED',
      422,
    );
    assert.equal(contextOf(urn).allowKey, 'urn:graph');
  } finally {
    await docs.close();
  }
  const closedPort = docs.url;
  const dead = new RemoteGraphClient(clientConfig([`${closedPort}/dead`], { timeoutMs: 200 }));
  const unreachable = await expectClientError(
    dead.fetchRemoteGraph(`${closedPort}/dead`, WATERMARK),
    'FEDERATED_REMOTE_FAILED',
    503,
  );
  assert.equal(contextOf(unreachable).status, null);
  assert.equal(typeof contextOf(unreachable).cause, 'string');
});

test('FROM and FROM NAMED dereference remote graphs over HTTP and mark results federated', async () => {
  const alphaBody =
    '<urn:alpha> <urn:label> "alpha" .\n_:shared <urn:tag> "dup" .\n_:shared <urn:extra> "a" .\n';
  const betaBody =
    '<urn:beta> <urn:label> "beta" .\n_:shared <urn:tag> "dup" .\n_:shared <urn:extra> "b" .\n';
  const namedBody = '<urn:named> <urn:label> "named" .\n';
  const rdfXml =
    '<?xml version="1.0"?>\n' +
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:">' +
    '<rdf:Description rdf:about="urn:rdf"><ex:label>rdf</ex:label></rdf:Description>' +
    '</rdf:RDF>';
  const docs = await startDocumentServer((request) => {
    const path = new URL(request.url, 'http://doc.invalid').pathname;
    if (path === '/alpha.ttl') {
      return { headers: { 'content-type': 'text/turtle', etag: '"alpha"' }, body: alphaBody };
    }
    if (path === '/beta.ttl') {
      return { headers: { 'content-type': 'text/turtle', etag: '"beta"' }, body: betaBody };
    }
    if (path === '/named.nt') {
      return { headers: { 'content-type': RDF_NTRIPLES_MEDIA_TYPE }, body: namedBody };
    }
    if (path === '/data.rdf') {
      return { headers: { 'content-type': RDF_XML_MEDIA_TYPE }, body: rdfXml };
    }
    if (path === '/local-only.ttl') {
      return {
        headers: { 'content-type': 'text/turtle' },
        body: '<urn:remote-copy> <urn:label> "remote" .\n',
      };
    }
    return { status: 404 };
  });
  const allow = ['/alpha.ttl', '/beta.ttl', '/named.nt', '/data.rdf', '/local-only.ttl'].map(
    (path) => `${docs.url}${path}`,
  );
  const ts = await startNova({ allow, timeoutMs: 1000 });
  try {
    await seedNamedGraphs(
      ts,
      [
        'GRAPH <urn:local> { <urn:local> <urn:label> "local" . }',
        `GRAPH <${docs.url}/local-only.ttl> { <urn:localwin> <urn:label> "local-wins" . }`,
      ].join('\n'),
    );

    const alpha = await sparql(
      ts,
      `SELECT ?o FROM <${docs.url}/alpha.ttl> WHERE { <urn:alpha> <urn:label> ?o }`,
    );
    const alphaResults = resultsOf(alpha);
    assert.deepEqual(alphaResults.rows, [{ '?o': 'alpha' }]);
    assert.equal(alphaResults.federated, true);
    assert.equal(alphaResults.verdict, 'UNVERIFIED');
    const alphaAnchors = alphaResults.anchors as Record<string, unknown>[];
    assert.equal(alphaAnchors.length, 1);
    assert.equal(alphaAnchors[0]!.etag, '"alpha"');
    assert.equal(alphaAnchors[0]!.fetchLsn, 1);
    assert.equal(alphaAnchors[0]!.federated, true);
    const boundary = alphaResults.boundary as { readonly uncovered: readonly string[] };
    assert.ok(boundary.uncovered.includes(FEDERATED_INSTANT_BOUNDARY));
    const alphaRequest = docs.requests.find((request) => request.url === '/alpha.ttl')!;
    assert.equal(alphaRequest.headers.accept, REMOTE_GRAPH_ACCEPT_HEADER);

    const named = await sparql(
      ts,
      `SELECT ?g ?o FROM NAMED <${docs.url}/named.nt> WHERE { GRAPH ?g { <urn:named> <urn:label> ?o } }`,
    );
    const namedResults = resultsOf(named);
    assert.deepEqual(namedResults.rows, [{ '?g': `<${docs.url}/named.nt>`, '?o': 'named' }]);

    const localFirst = await sparql(
      ts,
      `SELECT ?o FROM <${docs.url}/local-only.ttl> WHERE { <urn:localwin> <urn:label> ?o }`,
    );
    const localResults = resultsOf(localFirst);
    assert.deepEqual(localResults.rows, [{ '?o': 'local-wins' }]);
    assert.equal(localResults.federated, false);
    assert.deepEqual(localResults.anchors, []);
    assert.equal(docs.requests.some((request) => request.url === '/local-only.ttl'), false);

    const merged = await sparql(
      ts,
      `SELECT ?o FROM <urn:local> FROM <${docs.url}/alpha.ttl> WHERE { ?s <urn:label> ?o } ORDER BY ?o`,
    );
    const mergedResults = resultsOf(merged);
    assert.deepEqual(mergedResults.rows, [{ '?o': 'alpha' }, { '?o': 'local' }]);
    assert.equal((mergedResults.anchors as unknown[]).length, 1);

    const ask = await sparql(
      ts,
      `ASK FROM <${docs.url}/data.rdf> WHERE { <urn:rdf> <urn:label> "rdf" }`,
    );
    const askResults = resultsOf(ask);
    assert.deepEqual(askResults.rows, [{ boolean: true }]);
    assert.equal(askResults.federated, true);

    const distinct = await sparql(
      ts,
      `SELECT DISTINCT ?x FROM <${docs.url}/alpha.ttl> FROM <${docs.url}/beta.ttl> WHERE { ?x <urn:tag> "dup" } ORDER BY ?x`,
    );
    const distinctResults = resultsOf(distinct);
    assert.deepEqual(distinctResults.rows, [
      { '?x': { bnode: 'rg0_shared' } },
      { '?x': { bnode: 'rg1_shared' } },
    ]);

    const missing = await sparql(ts, 'SELECT ?o FROM <urn:missing> WHERE { ?s <urn:label> ?o }');
    const missingResults = resultsOf(missing);
    assert.deepEqual(missingResults.rows, []);
    assert.equal(missingResults.federated, false);

    const beforeOutside = docs.requests.length;
    const refused = await sparql(
      ts,
      `SELECT ?o FROM <${docs.url}/alpha.ttl> FROM <${docs.url}/outside.ttl> WHERE { ?s ?p ?o }`,
    );
    assert.equal(refused.status, 422, refused.text);
    assert.equal(refused.json?.code, 'SERVICE_IRI_NOT_ALLOWED');
    assert.deepEqual(refused.json?.context, { allowKey: `${docs.url}/outside.ttl` });
    assert.equal(docs.requests.length, beforeOutside);

    const beforeOverride = docs.requests.length;
    const override = await call(
      ts.base,
      'POST',
      '/sparql?default-graph-uri=urn:local',
      `SELECT ?o FROM <${docs.url}/alpha.ttl> WHERE { <urn:local> <urn:label> ?o }`,
      { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
    );
    assert.equal(override.status, 200, override.text);
    assert.deepEqual(override.json, {
      head: { vars: ['o'] },
      results: { bindings: [{ o: { type: 'literal', value: 'local' } }] },
    });
    assert.equal(docs.requests.length, beforeOverride);

    const protocolGet = await call(
      ts.base,
      'GET',
      `/sparql?query=${encodeURIComponent(`SELECT ?o FROM <${docs.url}/alpha.ttl> WHERE { <urn:alpha> <urn:label> ?o }`)}`,
      undefined,
      { accept: 'application/sparql-results+json' },
    );
    assert.equal(protocolGet.status, 200, protocolGet.text);
    assert.equal(protocolGet.headers.get('x-novadb-route'), 'novadb/sparql');
    assert.deepEqual(protocolGet.json, {
      head: { vars: ['o'] },
      results: { bindings: [{ o: { type: 'literal', value: 'alpha' } }] },
    });

    const construct = await call(
      ts.base,
      'POST',
      '/sparql',
      `CONSTRUCT { ?s <urn:label> ?o } FROM <${docs.url}/alpha.ttl> WHERE { ?s <urn:label> ?o }`,
      { 'content-type': 'application/sparql-query', accept: 'text/turtle' },
    );
    assert.equal(construct.status, 200, construct.text);
    assert.match(construct.text, /<urn:alpha>/);
    assert.match(construct.text, /"alpha"/);
  } finally {
    await ts.close();
    await docs.close();
  }
});

test('remote FROM graphs combine with SERVICE federation and share anchors, quota and cache', async () => {
  const alphaBody = '<urn:alpha> <urn:label> "alpha" .\n';
  const docs = await startDocumentServer((request) => {
    const path = new URL(request.url, 'http://doc.invalid').pathname;
    if (path === '/alpha.ttl') {
      return { headers: { 'content-type': 'text/turtle', etag: '"alpha"' }, body: alphaBody };
    }
    return { status: 404 };
  });
  const remoteBindings = JSON.stringify({
    head: { vars: ['s', 'rn'] },
    results: {
      bindings: [
        { s: { type: 'uri', value: 'urn:alpha' }, rn: { type: 'literal', value: 'Remote Alpha' } },
      ],
    },
  });
  let remoteRequests = 0;
  const remote = await startDocumentServer((request) => {
    if (request.url === '/sparql') {
      remoteRequests += 1;
      return {
        headers: { 'content-type': 'application/sparql-results+json', etag: '"svc"' },
        body: remoteBindings,
      };
    }
    return { status: 404 };
  });
  const endpoint = `${remote.url}/sparql`;
  const text =
    `SELECT ?s ?rn FROM <${docs.url}/alpha.ttl> WHERE { ?s <urn:label> ?n . ` +
    `SERVICE <${endpoint}> { ?s <urn:remoteName> ?rn } }`;
  const ts = await startNova({
    allow: [`${docs.url}/alpha.ttl`, endpoint],
    timeoutMs: 1000,
    cache: { enabled: true, maxEntries: 16, ttlMs: 60_000 },
  });
  let quotaRemote: DocumentServer | null = null;
  let quotaTs: TestServer | null = null;
  try {
    const first = await sparql(ts, text, null);
    const results = resultsOf(first);
    assert.deepEqual(results.rows, [{ '?s': '<urn:alpha>', '?rn': 'Remote Alpha' }]);
    assert.equal(results.federated, true);
    const anchors = results.anchors as Record<string, unknown>[];
    assert.equal(anchors.length, 2);
    assert.deepEqual(anchors.map((anchor) => anchor.etag), ['"alpha"', '"svc"']);
    assert.deepEqual(anchors.map((anchor) => anchor.fetchLsn), [1, 2]);
    assert.equal(remoteRequests, 1);
    assert.equal(docs.requests.length, 1);

    const second = await sparql(ts, text, null);
    const again = resultsOf(second);
    assert.deepEqual(again.rows, results.rows);
    assert.equal(remoteRequests, 1);
    assert.equal(docs.requests.length, 1);
    assert.deepEqual(again.anchors, results.anchors);

    const quotaRemoteRequests = { count: 0 };
    quotaRemote = await startDocumentServer((request) => {
      if (request.url === '/sparql') {
        quotaRemoteRequests.count += 1;
        return {
          headers: { 'content-type': 'application/sparql-results+json', etag: '"q"' },
          body: remoteBindings,
        };
      }
      return { status: 404 };
    });
    const quotaEndpoint = `${quotaRemote.url}/sparql`;
    quotaTs = await startNova({
      allow: [`${docs.url}/alpha.ttl`, quotaEndpoint],
      quotaPerMinute: 1,
      timeoutMs: 1000,
    });
    const blocked = await sparql(
      quotaTs,
      `SELECT ?s ?rn FROM <${docs.url}/alpha.ttl> WHERE { ?s <urn:label> ?n . ` +
        `SERVICE <${quotaEndpoint}> { ?s <urn:remoteName> ?rn } }`,
      null,
    );
    assert.equal(blocked.status, 429, blocked.text);
    assert.equal(blocked.json?.code, 'SERVICE_QUOTA_EXCEEDED');
    assert.equal(quotaRemoteRequests.count, 0);
  } finally {
    if (quotaTs !== null) await quotaTs.close();
    if (quotaRemote !== null) await quotaRemote.close();
    await ts.close();
    await remote.close();
    await docs.close();
  }
});

interface InvalidationBusState {
  generation: string;
  endpoints?: string[];
}

interface InvalidationBusReply {
  status?: number;
  body: string;
}

interface InvalidationBus {
  url: string;
  readonly requests: { method: string; body: string }[];
  state: InvalidationBusState;
  failWith: InvalidationBusReply | null;
  close(): Promise<void>;
}

async function startInvalidationBus(
  initial: InvalidationBusState,
  failWith: InvalidationBusReply | null = null,
): Promise<InvalidationBus> {
  const requests: { method: string; body: string }[] = [];
  const bus: InvalidationBus = {
    url: '',
    requests,
    state: initial,
    failWith,
    close: async () => undefined,
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method ?? '', body });
      if (bus.failWith !== null) {
        res.writeHead(bus.failWith.status ?? 200, { 'content-type': 'application/json' });
        res.end(bus.failWith.body);
        return;
      }
      if (req.method === 'POST') {
        const parsed = JSON.parse(body) as { generation: string; endpoints?: string[] };
        bus.state =
          parsed.endpoints === undefined
            ? { generation: parsed.generation }
            : { generation: parsed.generation, endpoints: parsed.endpoints };
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(bus.state));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  bus.url = `http://127.0.0.1:${address.port}`;
  bus.close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return bus;
}

test('RemoteGraphClient follows the invalidation bus with scoped clears and rollback rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-remote-bus-'));
  const docs = await startDocumentServer((request) => ({
    headers: {
      'content-type': 'application/n-triples',
      etag: request.url === '/a.nt' ? '"ga"' : '"gb"',
    },
    body:
      request.url === '/a.nt'
        ? '<urn:a> <urn:p> <urn:o> .\n'
        : '<urn:b> <urn:p> <urn:o> .\n',
  }));
  const baseGeneration = 'novadb-gen:00000000000001:0123456789abcdef';
  const scopedGeneration = 'novadb-gen:00000000000002:aaaaaaaaaaaaaaaa';
  const bus = await startInvalidationBus({ generation: baseGeneration });
  const aIri = `${docs.url}/a.nt`;
  const bIri = `${docs.url}/b.nt`;
  const watermark = { groupId: '1', lsn: 1, publishedWatermark: 1 };
  const config = clientConfig([aIri, bIri], {
    authToken: null,
    cache: { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: dir },
    invalidation: {
      endpoint: `${bus.url}/invalidate`,
      authToken: 'bus-token',
      pollIntervalMs: 0,
      timeoutMs: 500,
    },
  });
  try {
    const client = new RemoteGraphClient(config);
    await client.fetchRemoteGraph(aIri, watermark);
    await client.fetchRemoteGraph(bIri, watermark);
    assert.equal(docs.requests.length, 2);
    assert.equal(client.cacheStats().entries, 2);
    await client.fetchRemoteGraph(aIri, watermark);
    assert.equal(docs.requests.length, 2);
    assert.deepEqual(bus.requests[0], { method: 'GET', body: '' });

    bus.state = { generation: scopedGeneration, endpoints: [bIri] };
    assert.deepEqual(await client.syncInvalidation(), {
      generation: scopedGeneration,
      changed: true,
      synced: true,
    });
    assert.equal(client.cacheStats().entries, 1);
    await client.fetchRemoteGraph(aIri, watermark);
    assert.equal(docs.requests.length, 2);
    await client.fetchRemoteGraph(bIri, watermark);
    assert.equal(docs.requests.length, 3);

    bus.state = { generation: baseGeneration };
    assert.deepEqual(await client.syncInvalidation(), {
      generation: scopedGeneration,
      changed: false,
      synced: true,
    });
    assert.equal(client.cacheStats().entries, 2);
    await client.fetchRemoteGraph(aIri, watermark);
    assert.equal(docs.requests.length, 3);

    const other = new RemoteGraphClient(config);
    const published = await other.invalidateCacheEverywhere();
    assert.equal(published.published, true);
    assert.deepEqual(bus.requests.at(-1), {
      method: 'POST',
      body: JSON.stringify({ generation: published.generation }),
    });
    assert.equal(other.cacheStats().entries, 0);
    assert.ok(bus.state.generation > baseGeneration);
    assert.deepEqual(await client.syncInvalidation(), {
      generation: published.generation,
      changed: true,
      synced: true,
    });
    assert.equal(client.cacheStats().entries, 0);

    const restarted = new RemoteGraphClient(config);
    assert.deepEqual(await restarted.syncInvalidation(), {
      generation: published.generation,
      changed: false,
      synced: true,
    });
    await restarted.fetchRemoteGraph(aIri, watermark);
    assert.equal(docs.requests.length, 4);

    bus.state = { generation: scopedGeneration };
    assert.deepEqual(await restarted.syncInvalidation(), {
      generation: published.generation,
      changed: false,
      synced: true,
    });
    assert.equal(restarted.cacheStats().entries, 1);

    const globalGeneration = createGenerationToken();
    bus.state = { generation: globalGeneration };
    assert.deepEqual(await restarted.syncInvalidation(), {
      generation: globalGeneration,
      changed: true,
      synced: true,
    });
    assert.equal(restarted.cacheStats().entries, 0);
  } finally {
    await bus.close();
    await docs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RemoteGraphClient invalidation publishes scoped tokens and fails open without breaking dereferencing', async () => {
  const docs = await startDocumentServer(() => ({
    headers: { 'content-type': 'application/n-triples', etag: '"single"' },
    body: '<urn:a> <urn:p> <urn:o> .\n',
  }));
  const iri = `${docs.url}/a.nt`;
  const bus = await startInvalidationBus({ generation: '' });
  const watermark = { groupId: '1', lsn: 1, publishedWatermark: 1 };
  const cache = { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: null };
  const invalidation = {
    endpoint: `${bus.url}/invalidate`,
    authToken: null,
    pollIntervalMs: 0,
    timeoutMs: 500,
  };
  try {
    const plain = new RemoteGraphClient(clientConfig([iri], { cache }));
    await plain.fetchRemoteGraph(iri, watermark);
    plain.invalidateCache();
    assert.equal(plain.cacheStats().entries, 0);
    assert.deepEqual(await plain.syncInvalidation(), {
      generation: '',
      changed: false,
      synced: false,
    });
    const local = await plain.invalidateCacheEverywhere();
    assert.equal(local.published, false);

    const client = new RemoteGraphClient(
      clientConfig([iri], { cache, invalidation }),
    );
    await client.fetchRemoteGraph(iri, watermark);
    const scoped = await client.invalidateCacheEverywhere([
      iri,
      iri,
      `${iri}?ignored=1`,
      'not a url',
    ]);
    assert.equal(scoped.published, true);
    assert.deepEqual(JSON.parse(bus.requests.at(-1)!.body), {
      generation: scoped.generation,
      endpoints: [iri],
    });
    assert.equal(client.cacheStats().entries, 0);
    await client.fetchRemoteGraph(iri, watermark);
    const global = await client.invalidateCacheEverywhere();
    assert.equal(global.published, true);
    assert.deepEqual(JSON.parse(bus.requests.at(-1)!.body), { generation: global.generation });
    assert.equal(client.cacheStats().entries, 0);

    bus.failWith = { status: 500, body: 'boom' };
    assert.equal((await client.syncInvalidation()).synced, false);
    await client.fetchRemoteGraph(iri, watermark);
    assert.equal(client.cacheStats().entries, 1);
    bus.failWith = { status: 200, body: 'not json' };
    assert.equal((await client.syncInvalidation()).synced, false);
    bus.failWith = { status: 200, body: JSON.stringify({ generation: 'x', endpoints: [5] }) };
    assert.equal((await client.syncInvalidation()).synced, false);
    bus.failWith = null;
    await client.fetchRemoteGraph(iri, watermark);
    assert.equal(client.cacheStats().ttlHits >= 1, true);

    const malformed = new RemoteGraphClient(
      clientConfig([iri], {
        cache,
        invalidation: {
          endpoint: 'not a url',
          authToken: null,
          pollIntervalMs: 0,
          timeoutMs: 100,
        },
      }),
    );
    assert.deepEqual(await malformed.syncInvalidation(), {
      generation: '',
      changed: false,
      synced: false,
    });
    await malformed.fetchRemoteGraph(iri, watermark);
    assert.equal(malformed.cacheStats().entries, 1);

    const disabled = new RemoteGraphClient(
      clientConfig([iri], {
        cache: { enabled: false, maxEntries: 8, ttlMs: 0, directory: null },
        invalidation,
      }),
    );
    const before = bus.requests.length;
    await disabled.fetchRemoteGraph(iri, watermark);
    assert.equal(bus.requests.length, before);

    const throttled = new RemoteGraphClient(
      clientConfig([iri], {
        cache: { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: null },
        invalidation: {
          endpoint: `${bus.url}/invalidate`,
          authToken: null,
          pollIntervalMs: 60_000,
          timeoutMs: 500,
        },
      }),
    );
    const throttledBefore = bus.requests.length;
    await throttled.fetchRemoteGraph(iri, watermark);
    await throttled.fetchRemoteGraph(iri, watermark);
    assert.equal(bus.requests.length, throttledBefore + 1);
    await throttled.syncInvalidation();
    assert.equal(bus.requests.length, throttledBefore + 2);
  } finally {
    await bus.close();
    await docs.close();
  }
});
