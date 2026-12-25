import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  applySparqlUpdate,
  collectSparqlUpdateServices,
  parseNTriples,
  type RdfTriple,
  type SparqlRemoteSlice,
} from '../src/ontology/index.ts';

interface RemoteRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

interface RemoteReply {
  readonly status?: number;
  readonly body?: string;
  readonly etag?: string | null;
}

type RemoteHandler = (request: RemoteRequest) => RemoteReply;

interface RemoteServer {
  readonly url: string;
  readonly requests: RemoteRequest[];
  setHandler(handler: RemoteHandler): void;
  close(): Promise<void>;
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

const REMOTE_BINDINGS = JSON.stringify({
  head: { vars: ['s', 'label'] },
  results: {
    bindings: [
      { s: { type: 'uri', value: 'urn:alice' }, label: { type: 'literal', value: 'Alice' } },
      { s: { type: 'uri', value: 'urn:bob' }, label: { type: 'literal', value: 'Bob' } },
      { s: { type: 'uri', value: 'urn:carol' }, label: { type: 'literal', value: 'Carol' } },
    ],
  },
});

async function startRemote(handler: RemoteHandler): Promise<RemoteServer> {
  let current = handler;
  const requests: RemoteRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const recorded: RemoteRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      const reply = current(recorded);
      res.on('error', () => undefined);
      const headers: Record<string, string> = { 'content-type': 'application/sparql-results+json' };
      if (reply.etag !== null && reply.etag !== undefined) headers.etag = reply.etag;
      res.writeHead(reply.status ?? 200, headers);
      res.end(reply.status === undefined || reply.status < 400 ? (reply.body ?? REMOTE_BINDINGS) : (reply.body ?? ''));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    setHandler(next: RemoteHandler): void {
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

async function startNova(federation?: Record<string, unknown>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-update-service-'));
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

async function postUpdate(ts: TestServer, text: string, extra: Readonly<Record<string, string>> = {}): Promise<HttpResult> {
  return request(
    ts.base,
    'POST',
    '/sparql',
    { 'content-type': 'application/sparql-update', ...extra },
    text,
  );
}

async function ask(ts: TestServer, text: string): Promise<boolean> {
  const response = await request(ts.base, 'POST', '/queries', { 'content-type': 'application/json' }, JSON.stringify({ lang: 'sparql', text }));
  assert.equal(response.status, 200, response.text);
  const results = response.json!['results'] as Record<string, unknown>;
  const rows = results['rows'] as { boolean: boolean }[];
  return rows[0]!.boolean;
}

async function select(ts: TestServer, text: string): Promise<Record<string, unknown>[]> {
  const response = await request(ts.base, 'POST', '/queries', { 'content-type': 'application/json' }, JSON.stringify({ lang: 'sparql', text }));
  assert.equal(response.status, 200, response.text);
  return (response.json!['results'] as Record<string, unknown>)['rows'] as Record<string, unknown>[];
}

test('collectSparqlUpdateServices extracts constant endpoints and refuses variable endpoints by name', () => {
  assert.deepEqual(collectSparqlUpdateServices(''), []);
  assert.deepEqual(collectSparqlUpdateServices('INSERT DATA { <urn:s> <urn:p> <urn:o> }'), []);
  assert.deepEqual(collectSparqlUpdateServices('DELETE WHERE { ?s <urn:p> ?o }'), []);
  // The second operation binds a variable endpoint, so collection refuses the program.
  assert.throws(
    () =>
      collectSparqlUpdateServices(
        [
          'PREFIX ex: <urn:>',
          'BASE <http://base.example/>',
          'DELETE { ?s ex:old ?o }',
          'WHERE { ?s ex:p ?x . SERVICE <https://data.example/sparql> { ?s ex:q ?o } }',
          ';',
          'INSERT { ?s ex:new ?o }',
          'WHERE { ?s ex:p ?x . SERVICE SILENT ?ep { ?s ex:q ?o } }',
        ].join(' '),
      ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const coded = error as Error & { code?: string; status?: number; context?: Record<string, unknown> };
      assert.equal(coded.code, 'E_SEMANTIC_UNSUPPORTED');
      assert.equal(coded.status, 422);
      assert.deepEqual(coded.context, { feature: 'update-service-variable' });
      return true;
    },
  );

  const constant = collectSparqlUpdateServices(
    [
      'PREFIX ex: <urn:>',
      'BASE <http://base.example/>',
      'DELETE { ?s ex:old ?o }',
      'WHERE { ?s ex:p ?x . SERVICE <https://data.example/sparql> { ?s ex:q ?o } }',
      ';',
      'INSERT { ?s ex:new ?o }',
      'WHERE { ?s ex:p ?x . SERVICE SILENT ex:svc { ?s ex:q ?o } }',
    ].join(' '),
  );
  assert.deepEqual(
    constant.map((request) => [request.key, request.iri, request.variable, request.silent]),
    [
      ['service-1', 'https://data.example/sparql', null, false],
      ['service-2', 'urn:svc', null, true],
    ],
  );
  assert.match(
    constant[0]!.query,
    /^BASE <http:\/\/base\.example\/>\nPREFIX ex: <urn:>\nSELECT \* WHERE \{/,
  );
  assert.match(constant[0]!.query, /\?s ex:q \?o/);

  assert.throws(
    () => collectSparqlUpdateServices('INSERT {'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, 'SPARQL_PARSE_ERROR');
      return true;
    },
  );
});

test('applySparqlUpdate joins pre-fetched SERVICE slices into delete and insert templates', () => {
  const initial = {
    defaultGraph: parseNTriples('<urn:alice> <urn:status> "active" .\n<urn:bob> <urn:status> "inactive" .\n'),
    namedGraphs: new Map<string, readonly RdfTriple[]>(),
  };
  const okSlice: SparqlRemoteSlice = {
    ok: true,
    bindings: [
      new Map([
        ['s', { kind: 'iri' as const, iri: 'urn:alice' }],
        ['label', { kind: 'literal' as const, value: 'Alice', datatype: null, language: null }],
      ]),
    ],
    anchor: {
      etag: '"e1"',
      bodyDigest: 'sha256:body',
      fetchSnapshotDigest: 'sha256:snap',
      fetchLsn: 1,
      localWatermark: { groupId: '1', lsn: 0, publishedWatermark: 0 },
      federated: true,
      remoteKnowsLocalWatermark: false,
    },
  };
  const result = applySparqlUpdate(
    'DELETE { ?s <urn:status> "active" } INSERT { ?s <urn:mirror> ?label } WHERE { ?s <urn:status> "active" . SERVICE <https://data.example/sparql> { ?s <urn:label> ?label } }',
    initial,
    { remote: new Map([['service-1', okSlice]]) },
  );
  assert.deepEqual(
    result.defaultGraph.map((triple) => `${triple.subject.kind === 'iri' ? triple.subject.iri : triple.subject.kind} <${triple.predicate}> ${triple.object.kind === 'literal' ? triple.object.value : triple.object.kind}`),
    ['urn:alice <urn:mirror> Alice', 'urn:bob <urn:status> inactive'],
  );

  const failed: SparqlRemoteSlice = {
    ok: false,
    error: { code: 'FEDERATED_REMOTE_FAILED', message: 'remote down', details: { status: 500 } },
  };
  assert.throws(
    () =>
      applySparqlUpdate(
        'INSERT { <urn:mark> <urn:seen> "no" } WHERE { SERVICE <https://data.example/sparql> { ?s ?p ?o } }',
        initial,
        { remote: new Map([['service-1', failed]]) },
      ),
    { code: 'FEDERATED_REMOTE_FAILED' },
  );
  const silent = applySparqlUpdate(
    'INSERT { <urn:mark> <urn:seen> "yes" } WHERE { SERVICE SILENT <https://data.example/sparql> { ?s ?p ?o } }',
    initial,
    { remote: new Map([['service-1', failed]]) },
  );
  assert.ok(
    silent.defaultGraph.some(
      (triple) => triple.subject.kind === 'iri' && triple.subject.iri === 'urn:mark',
    ),
  );
});

test('update-time SERVICE joins remote bindings over HTTP without pushdown seeds', async () => {
  const remote = await startRemote(() => ({ etag: '"remote-1"' }));
  const serviceUrl = `${remote.url}/sparql`;
  const ts = await startNova({ allow: [serviceUrl], timeoutMs: 2000, quotaPerMinute: 10 });
  try {
    const seed = await postUpdate(
      ts,
      'INSERT DATA { <urn:alice> <urn:status> "active" . <urn:bob> <urn:status> "inactive" . <urn:carol> <urn:status> "active" . }',
    );
    assert.equal(seed.status, 204, seed.text);

    const update = await postUpdate(
      ts,
      [
        'PREFIX ex: <urn:>',
        'DELETE { ?s ex:status "active" }',
        'INSERT { ?s ex:mirror ?label }',
        `WHERE { ?s ex:status "active" . SERVICE <${serviceUrl}> { ?s ex:label ?label } }`,
      ].join(' '),
    );
    assert.equal(update.status, 204, update.text);
    assert.equal(remote.requests.length, 1);
    const sent = remote.requests[0]!;
    assert.equal(sent.method, 'POST');
    assert.equal(sent.headers['content-type'], 'application/sparql-query');
    assert.match(sent.body, /^PREFIX ex: <urn:>\nSELECT \* WHERE \{/);
    assert.match(sent.body, /\?s ex:label \?label/);
    assert.equal(sent.body.includes('VALUES'), false);

    assert.deepEqual(await select(ts, 'SELECT ?s ?label WHERE { ?s <urn:mirror> ?label } ORDER BY ?s'), [
      { '?s': '<urn:alice>', '?label': 'Alice' },
      { '?s': '<urn:carol>', '?label': 'Carol' },
    ]);
    assert.deepEqual(
      await select(ts, 'SELECT ?s WHERE { ?s <urn:status> "active" } ORDER BY ?s'),
      [],
    );
    assert.equal(await ask(ts, 'ASK { <urn:bob> <urn:status> "inactive" }'), true);

    // Two modify operations in one program fetch identical slices once through the in-flight share map.
    const shared = await postUpdate(
      ts,
      [
        'PREFIX ex: <urn:>',
        'INSERT { ?s ex:first ?label } WHERE { SERVICE <' + serviceUrl + '> { ?s ex:label ?label } }',
        ';',
        'INSERT { ?s ex:second ?label } WHERE { SERVICE <' + serviceUrl + '> { ?s ex:label ?label } }',
      ].join(' '),
    );
    assert.equal(shared.status, 204, shared.text);
    assert.equal(remote.requests.length, 2);
    assert.deepEqual(
      await select(ts, 'SELECT ?s WHERE { ?s <urn:first> "Alice" . ?s <urn:second> "Alice" }'),
      [{ '?s': '<urn:alice>' }],
    );
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('update-time SERVICE keeps atomic rollback, SILENT failures and endpoint refusals', async () => {
  const remote = await startRemote(() => ({ status: 500, body: 'boom' }));
  const serviceUrl = `${remote.url}/sparql`;
  const ts = await startNova({ allow: [serviceUrl], timeoutMs: 2000, quotaPerMinute: 10 });
  try {
    const seed = await postUpdate(ts, 'INSERT DATA { <urn:base> <urn:p> "v" }');
    assert.equal(seed.status, 204, seed.text);

    const failed = await postUpdate(
      ts,
      `INSERT { <urn:bad> <urn:p> "x" } WHERE { SERVICE <${serviceUrl}> { ?s <urn:q> ?o } }`,
    );
    assert.equal(failed.status, 503, failed.text);
    assert.equal(failed.json!['code'], 'FEDERATED_REMOTE_FAILED');
    assert.equal(await ask(ts, 'ASK { <urn:bad> <urn:p> "x" }'), false);
    assert.equal(await ask(ts, 'ASK { <urn:base> <urn:p> "v" }'), true);

    const silent = await postUpdate(
      ts,
      `INSERT { <urn:mark> <urn:seen> "yes" } WHERE { SERVICE SILENT <${serviceUrl}> { ?s <urn:q> ?o } }`,
    );
    assert.equal(silent.status, 204, silent.text);
    assert.equal(await ask(ts, 'ASK { <urn:mark> <urn:seen> "yes" }'), true);

    const before = remote.requests.length;
    const variable = await postUpdate(
      ts,
      `INSERT { <urn:x> <urn:p> "y" } WHERE { SERVICE ?ep { ?s <urn:q> ?o } }`,
    );
    assert.equal(variable.status, 422, variable.text);
    assert.equal(variable.json!['code'], 'E_SEMANTIC_UNSUPPORTED');
    assert.equal(remote.requests.length, before);

    const denied = await postUpdate(
      ts,
      `INSERT { <urn:x> <urn:p> "y" } WHERE { SERVICE <${remote.url}/other> { ?s <urn:q> ?o } }`,
    );
    assert.equal(denied.status, 422, denied.text);
    assert.equal(denied.json!['code'], 'SERVICE_IRI_NOT_ALLOWED');
    assert.equal(remote.requests.length, before);

    const malformed = await postUpdate(ts, 'INSERT {');
    assert.equal(malformed.status, 422, malformed.text);
    assert.equal(malformed.json!['code'], 'SPARQL_PARSE_ERROR');
  } finally {
    await ts.close();
    await remote.close();
  }
});
