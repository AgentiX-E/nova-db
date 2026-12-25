import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceFederationConfig } from '@agentix-e/novadb-specs';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createSparqlGraphLoader } from '../src/http/sparql-loader.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  resolveGraphStoreMultipart,
  type ResolvedGraphStorePart,
} from '../src/http/sparql-protocol.ts';
import {
  RDF_NQUADS_MEDIA_TYPE,
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  REMOTE_GRAPH_ACCEPT_HEADER,
  REMOTE_GRAPH_MEDIA_TYPES,
  RemoteGraphClient,
  parseRdfDocument,
  parseNTriples,
  type RdfTriple,
} from '../src/ontology/index.ts';

const RDF_NQUADS = 'application/n-quads';
const RDF_TRIG = 'application/trig';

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
    if (res.destroyed) return;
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
  close(): Promise<void>;
}

async function startNova(federation?: Record<string, unknown>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dataset-media-'));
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
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function clientConfig(allow: readonly string[]): ServiceFederationConfig {
  return {
    allow,
    authToken: null,
    timeoutMs: 1000,
    quotaPerMinute: 100,
    maxPathNodes: 64,
    pushdown: { maxRows: 64, maxChunks: 8 },
    cache: { enabled: true, maxEntries: 128, ttlMs: 0 },
  };
}

async function expectAsyncError(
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

async function call(
  base: string,
  method: string,
  path: string,
  headers: Readonly<Record<string, string>> = {},
  body?: string | Buffer,
): Promise<{ readonly status: number; readonly text: string; readonly json: Record<string, unknown> | null }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) init.body = typeof body === 'string' ? body : new Uint8Array(body);
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  const mediaType = response.headers.get('content-type') ?? '';
  return {
    status: response.status,
    text,
    json:
      text.length > 0 && mediaType.includes('json')
        ? (JSON.parse(text) as Record<string, unknown>)
        : null,
  };
}

function graphText(base: string, target: string): Promise<{ readonly status: number; readonly text: string }> {
  const path = target === 'default' ? '/sparql/graph?default' : `/sparql/graph?graph=${encodeURIComponent(target)}`;
  return call(base, 'GET', path, { accept: RDF_NTRIPLES_MEDIA_TYPE });
}

function multipartBody(
  boundary: string,
  parts: readonly { readonly headers: readonly string[]; readonly body: string }[],
): Buffer {
  const chunks = parts.map((part) =>
    Buffer.concat([
      Buffer.from(`--${boundary}\r\n${part.headers.join('\r\n')}\r\n\r\n`, 'latin1'),
      Buffer.from(part.body, 'utf8'),
    ]),
  );
  const joined = Buffer.concat(
    chunks.flatMap((chunk, index) => (index === 0 ? [chunk] : [Buffer.from('\r\n'), chunk])),
  );
  return Buffer.concat([joined, Buffer.from(`\r\n--${boundary}--\r\n`)]);
}

function serializedTriples(triples: readonly RdfTriple[]): string[] {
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

function serialized(part: ResolvedGraphStorePart): string[] {
  return part.triples.map((triple) => {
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

test('parseRdfDocument and remote graph clients accept N-Quads and TriG graph documents', async () => {
  assert.deepEqual(parseRdfDocument(RDF_NTRIPLES_MEDIA_TYPE, '<urn:a> <urn:p> "n" .'), {
    kind: 'graph',
    triples: parseNTriples('<urn:a> <urn:p> "n" .'),
  });
  const nquads = parseRdfDocument(RDF_NQUADS_MEDIA_TYPE, '<urn:a> <urn:p> "nq" .\n');
  assert.equal(nquads.kind, 'dataset');
  if (nquads.kind === 'dataset') {
    assert.equal(nquads.defaultTriples.length, 1);
    assert.equal(nquads.namedGraphs.size, 0);
  }
  const trig = parseRdfDocument(RDF_TRIG_MEDIA_TYPE, 'GRAPH <urn:g> { <urn:x> <urn:p> "nx" . }');
  assert.equal(trig.kind, 'dataset');
  if (trig.kind === 'dataset') {
    assert.equal(trig.defaultTriples.length, 0);
    assert.equal(trig.namedGraphs.get('urn:g')?.length, 1);
  }
  assert.deepEqual(parseRdfDocument('text/html', ''), { kind: 'unsupported' });
  assert.deepEqual(REMOTE_GRAPH_MEDIA_TYPES, [
    RDF_NTRIPLES_MEDIA_TYPE,
    RDF_TURTLE_MEDIA_TYPE,
    RDF_XML_MEDIA_TYPE,
    RDF_NQUADS_MEDIA_TYPE,
    RDF_TRIG_MEDIA_TYPE,
  ]);
  assert.ok(REMOTE_GRAPH_ACCEPT_HEADER.includes(RDF_NQUADS_MEDIA_TYPE));
  assert.ok(REMOTE_GRAPH_ACCEPT_HEADER.includes(RDF_TRIG_MEDIA_TYPE));

  const docs = await startDocumentServer((request) => {
    const path = new URL(request.url, 'http://doc.invalid').pathname;
    if (path === '/data.nq') {
      return {
        headers: { 'content-type': RDF_NQUADS_MEDIA_TYPE, etag: '"nq"' },
        body: '<urn:nq> <urn:p> "nq" .\n',
      };
    }
    if (path === '/data.trig') {
      return {
        headers: { 'content-type': RDF_TRIG_MEDIA_TYPE },
        body: '<rel> <urn:p> "trig" .\n',
      };
    }
    if (path === '/named.nq') {
      return {
        headers: { 'content-type': RDF_NQUADS_MEDIA_TYPE },
        body: '<urn:x> <urn:p> "nx" <urn:g> .\n',
      };
    }
    if (path === '/named.trig') {
      return {
        headers: { 'content-type': RDF_TRIG_MEDIA_TYPE },
        body: 'GRAPH <urn:g> { <urn:x> <urn:p> "nx" . }\n',
      };
    }
    if (path === '/data.html') {
      return { headers: { 'content-type': 'text/html' }, body: '<html></html>' };
    }
    return { status: 404 };
  });
  const allow = ['/data.nq', '/data.trig', '/named.nq', '/named.trig', '/data.html'].map(
    (path) => `${docs.url}${path}`,
  );
  const client = new RemoteGraphClient(clientConfig(allow));
  const loader = createSparqlGraphLoader(clientConfig(allow));
  const watermark = { groupId: '1', lsn: 3, publishedWatermark: 3 };
  try {
    const nquadsDoc = await client.fetchRemoteGraph(`${docs.url}/data.nq`, watermark);
    assert.deepEqual(nquadsDoc.triples, parseNTriples('<urn:nq> <urn:p> "nq" .'));
    assert.equal(nquadsDoc.anchor.etag, '"nq"');
    assert.equal(docs.requests[0]!.headers.accept, REMOTE_GRAPH_ACCEPT_HEADER);

    const trigDoc = await client.fetchRemoteGraph(`${docs.url}/data.trig`, watermark);
    assert.equal(trigDoc.triples.length, 1);
    assert.deepEqual(trigDoc.triples[0]!.subject, { kind: 'iri', iri: `${docs.url}/rel` });

    const namedNq = await client.fetchRemoteGraph(`${docs.url}/named.nq`, watermark);
    assert.deepEqual(serializedTriples(namedNq.triples), ['<urn:x> <urn:p> "nx"']);
    assert.equal(namedNq.namedGraphs.size, 1);
    assert.deepEqual(serializedTriples(namedNq.namedGraphs.get('urn:g')!), ['<urn:x> <urn:p> "nx"']);
    const namedTrig = await client.fetchRemoteGraph(`${docs.url}/named.trig`, watermark);
    assert.deepEqual(serializedTriples(namedTrig.triples), ['<urn:x> <urn:p> "nx"']);
    assert.deepEqual(serializedTriples(namedTrig.namedGraphs.get('urn:g')!), ['<urn:x> <urn:p> "nx"']);
    assert.equal(trigDoc.namedGraphs.size, 0);
    const unsupported = await expectAsyncError(
      client.fetchRemoteGraph(`${docs.url}/data.html`, watermark),
      'SPARQL_UNSUPPORTED_MEDIA_TYPE',
      415,
    );
    assert.deepEqual(unsupported.context?.['supported'], REMOTE_GRAPH_MEDIA_TYPES);

    const loadedNq = await loader(`${docs.url}/data.nq`);
    assert.deepEqual(serializedTriples(loadedNq.triples), ['<urn:nq> <urn:p> "nq"']);
    assert.deepEqual(serializedTriples(loadedNq.defaultTriples), ['<urn:nq> <urn:p> "nq"']);
    assert.equal(loadedNq.namedGraphs.size, 0);
    const loadedTrig = await loader(`${docs.url}/data.trig`);
    assert.deepEqual(serializedTriples(loadedTrig.triples), [`<${docs.url}/rel> <urn:p> "trig"`]);
    assert.deepEqual(serializedTriples(loadedTrig.defaultTriples), [`<${docs.url}/rel> <urn:p> "trig"`]);
    const loadNamed = await loader(`${docs.url}/named.trig`);
    assert.deepEqual(serializedTriples(loadNamed.triples), ['<urn:x> <urn:p> "nx"']);
    assert.deepEqual(serializedTriples(loadNamed.defaultTriples), []);
    assert.deepEqual(serializedTriples(loadNamed.namedGraphs.get('urn:g')!), ['<urn:x> <urn:p> "nx"']);
    const loadUnsupported = await expectAsyncError(
      loader(`${docs.url}/data.html`),
      'SPARQL_UNSUPPORTED_MEDIA_TYPE',
      415,
    );
    assert.deepEqual(loadUnsupported.context?.['supported'], REMOTE_GRAPH_MEDIA_TYPES);
    const lastAccept = docs.requests.at(-1)!.headers.accept!;
    assert.ok(lastAccept.includes(RDF_NQUADS_MEDIA_TYPE));
    assert.ok(lastAccept.includes(RDF_TRIG_MEDIA_TYPE));
  } finally {
    await docs.close();
  }
});

test('remote FROM, USING and LOAD consume N-Quads/TriG graph documents and project named-graph datasets to union graphs', async () => {
  const docs = await startDocumentServer((request) => {
    const path = new URL(request.url, 'http://doc.invalid').pathname;
    if (path === '/fnq.nq') {
      return {
        headers: { 'content-type': RDF_NQUADS_MEDIA_TYPE, etag: '"fnq"' },
        body: '<urn:nq> <urn:label> "nquads" .\n',
      };
    }
    if (path === '/ftrig.trig') {
      return {
        headers: { 'content-type': RDF_TRIG_MEDIA_TYPE, etag: '"ftrig"' },
        body: '<urn:trig> <urn:label> "trig" .\n',
      };
    }
    if (path === '/named.trig') {
      return {
        headers: { 'content-type': RDF_TRIG_MEDIA_TYPE },
        body: 'GRAPH <urn:inner> { <urn:inner> <urn:label> "inner" . }\n',
      };
    }
    return { status: 404 };
  });
  const allow = ['/fnq.nq', '/ftrig.trig', '/named.trig'].map((path) => `${docs.url}${path}`);
  const ts = await startNova({ allow, timeoutMs: 1000 });
  try {
    const fromNq = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
      `SELECT ?o FROM <${docs.url}/fnq.nq> WHERE { <urn:nq> <urn:label> ?o }`,
    );
    assert.equal(fromNq.status, 200, fromNq.text);
    assert.deepEqual((fromNq.json!['results'] as { bindings: unknown[] }).bindings, [
      { o: { type: 'literal', value: 'nquads' } },
    ]);
    const fromTrig = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
      `SELECT ?g ?o FROM NAMED <${docs.url}/ftrig.trig> WHERE { GRAPH ?g { <urn:trig> <urn:label> ?o } }`,
    );
    assert.equal(fromTrig.status, 200, fromTrig.text);
    assert.deepEqual((fromTrig.json!['results'] as { bindings: unknown[] }).bindings, [
      { g: { type: 'uri', value: `${docs.url}/ftrig.trig` }, o: { type: 'literal', value: 'trig' } },
    ]);
    const namedFrom = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
      `SELECT ?o FROM <${docs.url}/named.trig> WHERE { ?s ?p ?o }`,
    );
    assert.equal(namedFrom.status, 200, namedFrom.text);
    assert.deepEqual((namedFrom.json!['results'] as { bindings: unknown[] }).bindings, [
      { o: { type: 'literal', value: 'inner' } },
    ]);
    assert.equal(docs.requests[0]!.headers.accept, REMOTE_GRAPH_ACCEPT_HEADER);

    const using = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `INSERT { GRAPH <urn:out> { ?s <urn:copied> ?o } } USING <${docs.url}/ftrig.trig> WHERE { ?s <urn:label> ?o }`,
    );
    assert.equal(using.status, 204, using.text);
    const out = await graphText(ts.base, 'urn:out');
    assert.equal(out.status, 200, out.text);
    assert.equal(out.text, '<urn:trig> <urn:copied> "trig" .\n');
    const notCommitted = await graphText(ts.base, `${docs.url}/ftrig.trig`);
    assert.equal(notCommitted.status, 404, notCommitted.text);

    const lsnBefore = ts.server.engine.lsn;
    const namedUsing = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `INSERT { GRAPH <urn:projected> { ?s ?p ?o } } USING <${docs.url}/named.trig> WHERE { ?s ?p ?o }`,
    );
    assert.equal(namedUsing.status, 204, namedUsing.text);
    assert.ok(ts.server.engine.lsn > lsnBefore);
    const projected = await graphText(ts.base, 'urn:projected');
    assert.equal(projected.text, '<urn:inner> <urn:label> "inner" .\n');
    assert.equal((await graphText(ts.base, `${docs.url}/named.trig`)).status, 404);

    const load = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `LOAD <${docs.url}/fnq.nq> INTO GRAPH <urn:loaded>`,
    );
    assert.equal(load.status, 204, load.text);
    const loaded = await graphText(ts.base, 'urn:loaded');
    assert.equal(loaded.status, 200, loaded.text);
    assert.equal(loaded.text, '<urn:nq> <urn:label> "nquads" .\n');

    const lsnBeforeLoad = ts.server.engine.lsn;
    const namedLoad = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `LOAD <${docs.url}/named.trig> INTO GRAPH <urn:loaded2>`,
    );
    assert.equal(namedLoad.status, 204, namedLoad.text);
    assert.ok(ts.server.engine.lsn > lsnBeforeLoad);
    const loaded2 = await graphText(ts.base, 'urn:loaded2');
    assert.equal(loaded2.text, '<urn:inner> <urn:label> "inner" .\n');
  } finally {
    await ts.close();
    await docs.close();
  }
});

test('Graph Store multipart parses N-Quads and TriG parts with target matching', async () => {
  const request = (body: Buffer) => ({
    method: 'POST',
    url: new URL('http://h/sparql/graph'),
    contentType: 'multipart/form-data; boundary=mpd',
    body,
  });
  const parts = resolveGraphStoreMultipart(
    request(
      multipartBody('mpd', [
        {
          headers: ['Content-Disposition: form-data; name="default"', `Content-Type: ${RDF_TRIG}`],
          body: '<urn:mpd> <urn:p> "trig-default" .\n',
        },
        {
          headers: ['Content-Disposition: form-data; name="urn:g1"', `Content-Type: ${RDF_NQUADS}`],
          body: '<urn:q1> <urn:p> _:b1 <urn:g1> .\n',
        },
        {
          headers: ['Content-Disposition: form-data; name="urn:g2"', `Content-Type: ${RDF_TRIG}`],
          body: 'GRAPH <urn:g2> { <urn:t2> <urn:p> _:b2 . }\n',
        },
        {
          headers: ['Content-Disposition: form-data; name="urn:g3"; filename="data.nq"'],
          body: '<urn:n3> <urn:p> <urn:o> <urn:g3> .\n',
        },
        {
          headers: ['Content-Disposition: form-data; name="urn:g4"; filename="data.trig"'],
          body: 'GRAPH <urn:g4> { <urn:t4> <urn:p> <urn:o> . }\n',
        },
        {
          headers: ['Content-Disposition: form-data; name="urn:g5"; filename="data.nquads"'],
          body: '<urn:n5> <urn:p> <urn:o> <urn:g5> .\n',
        },
        {
          headers: ['Content-Disposition: form-data; name="urn:empty"', `Content-Type: ${RDF_TRIG}`],
          body: '',
        },
      ]),
    ),
  );
  assert.equal(parts.length, 7);
  assert.equal(parts[0]!.target, null);
  assert.deepEqual(serialized(parts[0]!), ['<urn:mpd> <urn:p> "trig-default"']);
  assert.equal(parts[1]!.target, 'urn:g1');
  assert.deepEqual(serialized(parts[1]!), ['<urn:q1> <urn:p> _:mp1_b1']);
  assert.equal(parts[2]!.target, 'urn:g2');
  assert.deepEqual(serialized(parts[2]!), ['<urn:t2> <urn:p> _:mp2_b2']);
  assert.equal(parts[3]!.target, 'urn:g3');
  assert.deepEqual(serialized(parts[3]!), ['<urn:n3> <urn:p> <urn:o>']);
  assert.equal(parts[4]!.target, 'urn:g4');
  assert.deepEqual(serialized(parts[4]!), ['<urn:t4> <urn:p> <urn:o>']);
  assert.equal(parts[5]!.target, 'urn:g5');
  assert.deepEqual(serialized(parts[5]!), ['<urn:n5> <urn:p> <urn:o>']);
  assert.equal(parts[6]!.target, 'urn:empty');
  assert.deepEqual(serialized(parts[6]!), []);

  const mismatch = (part: { readonly name: string; readonly type: string; readonly body: string }) =>
    expectNovaError(
      () =>
        resolveGraphStoreMultipart(
          request(
            multipartBody('mpd', [
              {
                headers: [`Content-Disposition: form-data; name="${part.name}"`, `Content-Type: ${part.type}`],
                body: part.body,
              },
            ]),
          ),
        ),
      'E_VALIDATION_FAILED',
      400,
    );
  assert.equal(
    mismatch({
      name: 'default',
      type: RDF_NQUADS,
      body: '<urn:s> <urn:p> <urn:o> <urn:g> .\n',
    }).context?.['mediaType'],
    RDF_NQUADS,
  );
  mismatch({ name: 'urn:g', type: RDF_NQUADS, body: '<urn:s> <urn:p> <urn:o> .\n' });
  mismatch({ name: 'urn:g', type: RDF_NQUADS, body: '<urn:s> <urn:p> <urn:o> <urn:other> .\n' });
  mismatch({ name: 'urn:g', type: RDF_TRIG, body: 'GRAPH <urn:g> { <urn:s> <urn:p> <urn:o> . }\n<urn:d> <urn:p> <urn:o> .\n' });
  const unsupported = expectNovaError(
    () =>
      resolveGraphStoreMultipart(
        request(
          multipartBody('mpd', [
            { headers: ['Content-Disposition: form-data; name="urn:g"', 'Content-Type: text/html'], body: '' },
          ]),
        ),
      ),
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.ok((unsupported.context?.['supported'] as string[]).includes(RDF_NQUADS));
  assert.ok((unsupported.context?.['supported'] as string[]).includes(RDF_TRIG));

  const ts = await startNova();
  try {
    const merged = await call(
      ts.base,
      'POST',
      '/sparql/graph',
      { 'content-type': 'multipart/form-data; boundary=mpd' },
      multipartBody('mpd', [
        {
          headers: ['Content-Disposition: form-data; name="default"', `Content-Type: ${RDF_TRIG}`],
          body: '<urn:httpd> <urn:p> "trig-default" .\n',
        },
        {
          headers: ['Content-Disposition: form-data; name="urn:hg"', `Content-Type: ${RDF_NQUADS}`],
          body: '<urn:h1> <urn:p> _:b <urn:hg> .\n',
        },
      ]),
    );
    assert.equal(merged.status, 204, merged.text);
    const defaultGraph = await graphText(ts.base, 'default');
    assert.equal(defaultGraph.status, 200, defaultGraph.text);
    assert.equal(defaultGraph.text, '<urn:httpd> <urn:p> "trig-default" .\n');
    const namedGraph = await graphText(ts.base, 'urn:hg');
    assert.equal(namedGraph.status, 200, namedGraph.text);
    assert.ok(namedGraph.text.includes('<urn:h1> <urn:p> _:mp1_b .'));
  } finally {
    await ts.close();
  }
});
