import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceFederationConfig } from '@agentix-e/novadb-specs';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  applySparqlUpdate,
  normalizeTriples,
  parseNTriples,
  RDF_NQUADS_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
  RemoteGraphClient,
  type RdfTriple,
  type SparqlLoadResult,
} from '../src/ontology/index.ts';

const RDF_NQUADS = 'application/n-quads';
const RDF_TRIG = 'application/trig';

interface DocumentReply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

interface DocumentServer {
  readonly url: string;
  readonly requests: { readonly url: string; readonly headers: Record<string, unknown> }[];
  close(): Promise<void>;
}

async function startDocumentServer(
  handler: (url: string, headers: Record<string, unknown>) => DocumentReply,
): Promise<DocumentServer> {
  const requests: { readonly url: string; readonly headers: Record<string, unknown> }[] = [];
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '';
    const headers = req.headers as Record<string, unknown>;
    requests.push({ url, headers });
    const reply = handler(url, headers);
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
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dataset-import-'));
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

function clientConfig(
  allow: readonly string[],
  cache: { readonly enabled: boolean; readonly maxEntries: number; readonly ttlMs: number },
): ServiceFederationConfig {
  return {
    allow,
    authToken: null,
    timeoutMs: 1000,
    quotaPerMinute: 100,
    maxPathNodes: 64,
    pushdown: { maxRows: 64, maxChunks: 8 },
    cache,
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  headers: Readonly<Record<string, string>> = {},
  body?: string,
): Promise<{ readonly status: number; readonly text: string; readonly json: Record<string, unknown> | null }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) init.body = body;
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
  const path =
    target === 'default'
      ? '/sparql/graph?default'
      : `/sparql/graph?graph=${encodeURIComponent(target)}`;
  return call(base, 'GET', path, { accept: 'application/n-triples' });
}

function serialized(triples: readonly RdfTriple[]): string[] {
  return normalizeTriples(triples).map((triple) => {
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

function bindingsOf(response: { readonly json: Record<string, unknown> | null }): unknown[] {
  return (response.json!['results'] as { bindings: unknown[] }).bindings;
}

const DEFAULT_TRIPLES = parseNTriples(
  '<urn:d> <urn:label> "default" .\n_:b <urn:link> <urn:g1> .\n',
);
const NAMED_TRIPLES = parseNTriples(
  '<urn:n1> <urn:ref> _:b .\n<urn:n1> <urn:label> "named" .\n',
);
const TRIG_DOCUMENT =
  '<urn:d> <urn:label> "default" .\n_:b <urn:link> <urn:g1> .\nGRAPH <urn:g1> { <urn:n1> <urn:ref> _:b . <urn:n1> <urn:label> "named" . }\n';
const NQUADS_DOCUMENT =
  '<urn:qd> <urn:label> "qdefault" .\n<urn:q1> <urn:label> "q1" <urn:nq1> .\n<urn:q2> <urn:label> "q2" <urn:nq2> .\n';

test('LOAD imports a dataset document into the Graph Store and projects it for single-graph targets', () => {
  const initial = {
    defaultGraph: parseNTriples('<urn:keep> <urn:p> "keep" .\n_:b <urn:link> <urn:g1> .\n'),
    namedGraphs: new Map([
      ['urn:g1', parseNTriples('<urn:prior> <urn:p> "prior" .\n')],
    ]),
  };
  const union = normalizeTriples([...DEFAULT_TRIPLES, ...NAMED_TRIPLES]);
  const loaded: ReadonlyMap<string, SparqlLoadResult> = new Map([
    [
      'urn:ds',
      {
        ok: true,
        triples: union,
        dataset: {
          defaultTriples: normalizeTriples(DEFAULT_TRIPLES),
          namedGraphs: new Map([['urn:g1', NAMED_TRIPLES]]),
        },
      },
    ],
    [
      'urn:flat',
      {
        ok: true,
        triples: parseNTriples('<urn:f> <urn:label> "flat" .\n'),
        dataset: {
          defaultTriples: parseNTriples('<urn:f> <urn:label> "flat" .\n'),
          namedGraphs: new Map(),
        },
      },
    ],
    ['urn:graphdoc', { ok: true, triples: parseNTriples('<urn:g> <urn:label> "graph" .\n') }],
  ]);
  const imported = applySparqlUpdate('LOAD <urn:ds>', initial, { loaded });
  // Default graph: existing triples kept, dataset default graph appended.
  assert.ok(serialized(imported.defaultGraph).includes('<urn:d> <urn:label> "default"'));
  assert.ok(serialized(imported.defaultGraph).includes('<urn:keep> <urn:p> "keep"'));
  assert.ok(serialized(imported.defaultGraph).includes('_:b <urn:link> <urn:g1>'));
  // The imported blank node is freshened away from the store label and stays shared.
  const importedLink = imported.defaultGraph.filter(
    (triple) => triple.predicate === 'urn:link' && triple.subject.kind === 'bnode' && triple.subject.label !== 'b',
  );
  assert.equal(importedLink.length, 1);
  const freshLabel = (importedLink[0]!.subject as { readonly label: string }).label;
  assert.match(freshLabel, /^u\d+$/);
  const mergedGraph = imported.namedGraphs.get('urn:g1')!;
  assert.ok(serialized(mergedGraph).includes('<urn:prior> <urn:p> "prior"'));
  assert.ok(serialized(mergedGraph).includes('<urn:n1> <urn:label> "named"'));
  const refTriple = mergedGraph.find((triple) => triple.predicate === 'urn:ref')!;
  assert.deepEqual(refTriple.object, { kind: 'bnode', label: freshLabel });

  // An INTO GRAPH target receives the union graph and creates no named graphs.
  const intoGraph = applySparqlUpdate('LOAD <urn:ds> INTO GRAPH <urn:all>', initial, { loaded });
  assert.deepEqual(serialized(intoGraph.namedGraphs.get('urn:all')!), [
    '<urn:d> <urn:label> "default"',
    '<urn:n1> <urn:label> "named"',
    '<urn:n1> <urn:ref> _:u1',
    '_:u1 <urn:link> <urn:g1>',
  ]);
  assert.deepEqual(serialized(intoGraph.namedGraphs.get('urn:g1')!), ['<urn:prior> <urn:p> "prior"']);

  // A dataset payload with no named graphs behaves as a plain default-graph load.
  const flat = applySparqlUpdate('LOAD <urn:flat>', initial, { loaded });
  assert.ok(serialized(flat.defaultGraph).includes('<urn:f> <urn:label> "flat"'));
  assert.equal(flat.namedGraphs.size, initial.namedGraphs.size);

  // A payload without a dataset split keeps the graph-document behavior.
  const graphDoc = applySparqlUpdate('LOAD <urn:graphdoc>', initial, { loaded });
  assert.ok(serialized(graphDoc.defaultGraph).includes('<urn:g> <urn:label> "graph"'));
  assert.equal(graphDoc.namedGraphs.size, initial.namedGraphs.size);
});

test('RemoteGraphClient retains named graphs across TTL hits and 304 revalidation', async () => {
  const docs = await startDocumentServer((url, headers) => {
    if (url !== '/ds.trig') return { status: 404 };
    if (headers['if-none-match'] === '"ds1"') return { status: 304, headers: { etag: '"ds1"' } };
    return {
      headers: { 'content-type': RDF_TRIG, etag: '"ds1"' },
      body: TRIG_DOCUMENT,
    };
  });
  const iri = `${docs.url}/ds.trig`;
  const watermark = { groupId: '1', lsn: 5, publishedWatermark: 5 };
  try {
    const ttlClient = new RemoteGraphClient(
      clientConfig([iri], { enabled: true, maxEntries: 8, ttlMs: 60_000 }),
    );
    const first = await ttlClient.fetchRemoteGraph(iri, watermark);
    assert.deepEqual(serialized(first.triples), [
      '<urn:d> <urn:label> "default"',
      '<urn:n1> <urn:label> "named"',
      '<urn:n1> <urn:ref> _:b',
      '_:b <urn:link> <urn:g1>',
    ]);
    assert.deepEqual(serialized(first.namedGraphs.get('urn:g1')!), [
      '<urn:n1> <urn:label> "named"',
      '<urn:n1> <urn:ref> _:b',
    ]);
    const cached = await ttlClient.fetchRemoteGraph(iri, watermark);
    assert.equal(docs.requests.length, 1);
    assert.equal(ttlClient.cacheStats().ttlHits, 1);
    assert.deepEqual(cached.namedGraphs.get('urn:g1'), first.namedGraphs.get('urn:g1'));
    assert.deepEqual(serialized(cached.triples), serialized(first.triples));

    const revalidating = new RemoteGraphClient(
      clientConfig([iri], { enabled: true, maxEntries: 8, ttlMs: 0 }),
    );
    await revalidating.fetchRemoteGraph(iri, watermark);
    const revalidated = await revalidating.fetchRemoteGraph(iri, watermark);
    assert.equal(revalidating.cacheStats().revalidations, 1);
    assert.deepEqual(revalidating.cacheStats().fetches, 2);
    assert.deepEqual(serialized(revalidated.namedGraphs.get('urn:g1')!), [
      '<urn:n1> <urn:label> "named"',
      '<urn:n1> <urn:ref> _:b',
    ]);
    assert.equal(docs.requests.length, 3);
    assert.equal(docs.requests[2]!.headers['if-none-match'], '"ds1"');
  } finally {
    await docs.close();
  }
});

test('HTTP queries project dataset documents to union graphs for FROM and FROM NAMED', async () => {
  const docs = await startDocumentServer((url) => {
    if (url !== '/ds.trig') return { status: 404 };
    return { headers: { 'content-type': RDF_TRIG }, body: TRIG_DOCUMENT };
  });
  const ts = await startNova({ allow: [`${docs.url}/ds.trig`], timeoutMs: 1000 });
  try {
    const joined = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
      `SELECT ?x FROM <${docs.url}/ds.trig> WHERE { ?y <urn:link> <urn:g1> . ?x <urn:ref> ?y }`,
    );
    assert.equal(joined.status, 200, joined.text);
    assert.deepEqual(bindingsOf(joined), [{ x: { type: 'uri', value: 'urn:n1' } }]);

    const labels = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
      `SELECT ?o FROM <${docs.url}/ds.trig> WHERE { ?s <urn:label> ?o } ORDER BY ?o`,
    );
    assert.equal(labels.status, 200, labels.text);
    assert.deepEqual(bindingsOf(labels), [
      { o: { type: 'literal', value: 'default' } },
      { o: { type: 'literal', value: 'named' } },
    ]);

    const named = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
      `SELECT ?g ?o FROM NAMED <${docs.url}/ds.trig> WHERE { GRAPH ?g { ?s <urn:label> ?o } } ORDER BY ?o`,
    );
    assert.equal(named.status, 200, named.text);
    assert.deepEqual(bindingsOf(named), [
      { g: { type: 'uri', value: `${docs.url}/ds.trig` }, o: { type: 'literal', value: 'default' } },
      { g: { type: 'uri', value: `${docs.url}/ds.trig` }, o: { type: 'literal', value: 'named' } },
    ]);
  } finally {
    await ts.close();
    await docs.close();
  }
});

test('HTTP updates evaluate USING over dataset union graphs without importing them', async () => {
  const docs = await startDocumentServer((url) => {
    if (url !== '/ds.trig') return { status: 404 };
    return { headers: { 'content-type': RDF_TRIG }, body: TRIG_DOCUMENT };
  });
  const ts = await startNova({ allow: [`${docs.url}/ds.trig`], timeoutMs: 1000 });
  try {
    const using = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `INSERT { GRAPH <urn:out> { ?s <urn:copied> ?o } } USING <${docs.url}/ds.trig> WHERE { ?s <urn:label> ?o }`,
    );
    assert.equal(using.status, 204, using.text);
    const out = await graphText(ts.base, 'urn:out');
    assert.equal(out.status, 200, out.text);
    assert.equal(
      out.text,
      '<urn:d> <urn:copied> "default" .\n<urn:n1> <urn:copied> "named" .\n',
    );
    // The dereferenced dataset is evaluation-only: neither its document graph
    // nor its named graph is committed.
    assert.equal((await graphText(ts.base, `${docs.url}/ds.trig`)).status, 404);
    assert.equal((await graphText(ts.base, 'urn:g1')).status, 404);

    const usingNamed = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `INSERT { GRAPH <urn:out2> { ?s <urn:copied> ?o } } USING NAMED <${docs.url}/ds.trig> WHERE { GRAPH <${docs.url}/ds.trig> { ?s <urn:label> ?o } }`,
    );
    assert.equal(usingNamed.status, 204, usingNamed.text);
    const out2 = await graphText(ts.base, 'urn:out2');
    assert.equal(
      out2.text,
      '<urn:d> <urn:copied> "default" .\n<urn:n1> <urn:copied> "named" .\n',
    );
  } finally {
    await ts.close();
    await docs.close();
  }
});

test('HTTP LOAD imports whole TriG and N-Quads datasets into the Graph Store', async () => {
  const docs = await startDocumentServer((url) => {
    if (url === '/ds.trig') {
      return { headers: { 'content-type': RDF_TRIG }, body: TRIG_DOCUMENT };
    }
    if (url === '/ds.nq') {
      return { headers: { 'content-type': RDF_NQUADS }, body: NQUADS_DOCUMENT };
    }
    return { status: 404 };
  });
  const ts = await startNova({
    allow: [`${docs.url}/ds.trig`, `${docs.url}/ds.nq`],
    timeoutMs: 1000,
  });
  try {
    const prior = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      'INSERT DATA { GRAPH <urn:g1> { <urn:prior> <urn:p> "prior" . } }',
    );
    assert.equal(prior.status, 204, prior.text);

    const load = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `LOAD <${docs.url}/ds.trig>`,
    );
    assert.equal(load.status, 204, load.text);
    const defaultGraph = await graphText(ts.base, 'default');
    assert.equal(defaultGraph.status, 200, defaultGraph.text);
    assert.ok(defaultGraph.text.includes('<urn:d> <urn:label> "default" .'));
    assert.ok(defaultGraph.text.includes('<urn:link> <urn:g1> .'));
    const g1 = await graphText(ts.base, 'urn:g1');
    assert.equal(g1.status, 200, g1.text);
    assert.ok(g1.text.includes('<urn:prior> <urn:p> "prior" .'));
    assert.ok(g1.text.includes('<urn:n1> <urn:label> "named" .'));
    assert.ok(g1.text.includes('<urn:ref> '));

    // Blank nodes stay shared across the imported graphs of one document.
    const joined = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
      'SELECT ?x WHERE { ?y <urn:link> <urn:g1> . GRAPH <urn:g1> { ?x <urn:ref> ?y } }',
    );
    assert.equal(joined.status, 200, joined.text);
    assert.deepEqual(bindingsOf(joined), [{ x: { type: 'uri', value: 'urn:n1' } }]);

    // Repeating the LOAD merges idempotently for ground triples.
    const again = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `LOAD <${docs.url}/ds.trig>`,
    );
    assert.equal(again.status, 204, again.text);
    const defaultAgain = await graphText(ts.base, 'default');
    assert.equal(defaultAgain.text.split('<urn:d> <urn:label> "default" .').length - 1, 1);

    const loadNq = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `LOAD <${docs.url}/ds.nq>`,
    );
    assert.equal(loadNq.status, 204, loadNq.text);
    const qDefault = await graphText(ts.base, 'default');
    assert.ok(qDefault.text.includes('<urn:qd> <urn:label> "qdefault" .'));
    assert.equal((await graphText(ts.base, 'urn:nq1')).text, '<urn:q1> <urn:label> "q1" .\n');
    assert.equal((await graphText(ts.base, 'urn:nq2')).text, '<urn:q2> <urn:label> "q2" .\n');

    const intoGraph = await call(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      `LOAD <${docs.url}/ds.trig> INTO GRAPH <urn:all>`,
    );
    assert.equal(intoGraph.status, 204, intoGraph.text);
    const all = await graphText(ts.base, 'urn:all');
    assert.equal(all.status, 200, all.text);
    const allLines = all.text.trimEnd().split('\n');
    assert.equal(allLines.length, 4);
    assert.ok(all.text.includes('<urn:d> <urn:label> "default" .'));
    assert.ok(all.text.includes('<urn:n1> <urn:label> "named" .'));
    assert.ok(all.text.includes('<urn:link> <urn:g1> .'));
    assert.ok(all.text.includes('<urn:ref> _:'));
  } finally {
    await ts.close();
    await docs.close();
  }
});
