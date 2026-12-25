import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { QueryAnchor } from '@agentix-e/novadb-specs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { probeQueryServices, type QueryEnvironment } from '../src/store/query.ts';
import {
  FEDERATED_INSTANT_BOUNDARY,
  ServiceFederationClient,
  collectSparqlServices,
  evaluateSparql,
  serviceSliceKey,
  type RdfTriple,
  type SparqlRemoteSlice,
} from '../src/ontology/index.ts';

const ANCHOR_ONE: QueryAnchor = {
  etag: '"one"',
  bodyDigest: 'sha256:one',
  fetchSnapshotDigest: 'sha256:anchor-one',
  fetchLsn: 1,
  localWatermark: { groupId: '1', lsn: 1, publishedWatermark: 1 },
  federated: true,
  remoteKnowsLocalWatermark: false,
};

const ANCHOR_TWO: QueryAnchor = {
  ...ANCHOR_ONE,
  etag: '"two"',
  bodyDigest: 'sha256:two',
  fetchSnapshotDigest: 'sha256:anchor-two',
  fetchLsn: 2,
};

function iri(value: string) {
  return { kind: 'iri' as const, iri: value };
}

function literal(value: string, datatype: string | null = null) {
  return { kind: 'literal' as const, value, datatype, language: null };
}

function triple(subject: string, predicate: string, object: ReturnType<typeof iri> | ReturnType<typeof literal>) {
  return { subject: iri(subject), predicate, object };
}

function slice(
  anchor: QueryAnchor,
  rows: readonly (readonly [string, ReturnType<typeof iri> | ReturnType<typeof literal>])[][],
): SparqlRemoteSlice {
  return {
    ok: true,
    bindings: rows.map((entries) => new Map(entries)),
    anchor,
  };
}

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

async function startRemote(
  reply: (request: RemoteRequest) => { readonly etag?: string; readonly body: string },
): Promise<RemoteServer> {
  const requests: RemoteRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const recorded: RemoteRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      const response = reply(recorded);
      res.on('error', () => undefined);
      res.setHeader('etag', response.etag ?? '"var-remote"');
      res.writeHead(200, { 'content-type': 'application/sparql-results+json' });
      res.end(response.body);
    });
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

async function start(federation?: Record<string, unknown>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-service-variable-'));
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
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null };
}

async function seedOntology(ts: TestServer, content: string, ruleSetId = 'rs-v'): Promise<void> {
  const result = await call(ts.base, 'POST', '/jobs', {
    kind: 'ONTOLOGY_LOAD',
    ruleSetId,
    encodingTag: 'nt',
    content,
  });
  assert.equal(result.status, 202, JSON.stringify(result.json));
}

async function sparql(
  ts: TestServer,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  return call(ts.base, 'POST', '/queries', { lang: 'sparql', text, ruleSetId: 'rs-v', ...extra });
}

function resultsOf(result: { status: number; json: Record<string, unknown> | null }): Record<string, unknown> {
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.ok(result.json !== null);
  return result.json.results as Record<string, unknown>;
}

function assertProblem(
  result: { status: number; json: Record<string, unknown> | null },
  status: number,
  code: string,
): Record<string, unknown> {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.ok(result.json !== null);
  assert.equal(result.json.code, code);
  assert.equal(result.json.engineWriteDelta, 0);
  return result.json;
}

function environment(triples: readonly RdfTriple[]): QueryEnvironment {
  return {
    lsn: 1,
    epoch: 'epoch-1',
    defaultPageSize: 10,
    maxPageSize: 100,
    rowsOf: () => [],
    hasManifest: () => false,
    ontologiesOf: () => triples,
    namedGraphsOf: () => new Map(),
    ontologyOf: () => undefined,
  };
}

test('collectSparqlServices accepts a variable SERVICE endpoint and exposes it as dynamic', () => {
  const text =
    'SELECT ?svc ?s WHERE { ?s <urn:name> ?n . SERVICE ?svc { ?s <urn:q> ?rn } }';
  const requests = collectSparqlServices(text);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.key, 'service-1');
  assert.equal(requests[0]!.iri, null);
  assert.equal(requests[0]!.variable, 'svc');
  assert.equal(requests[0]!.silent, false);
  assert.equal(requests[0]!.query, 'SELECT * WHERE {  ?s <urn:q> ?rn  }');

  const silent = collectSparqlServices(
    'SELECT ?s WHERE { ?s <urn:p> ?o . SERVICE SILENT ?svc { ?s <urn:q> ?rn } }',
  );
  assert.equal(silent[0]!.variable, 'svc');
  assert.equal(silent[0]!.silent, true);
  assert.equal(serviceSliceKey('service-1', null), 'service-1');
  assert.equal(serviceSliceKey('service-1', 'urn:e1'), 'service-1\u0000urn:e1');
  assert.equal(serviceSliceKey('service-1', 'urn:e1') === 'service-1', false);
});

test('variable SERVICE joins the slice bound to each solution and records per-endpoint anchors', () => {
  const triples = [
    triple('urn:a', 'urn:p', iri('urn:o')),
    triple('urn:a', 'urn:svc', iri('urn:e1')),
    triple('urn:b', 'urn:p', iri('urn:o')),
    triple('urn:b', 'urn:svc', iri('urn:e2')),
  ];
  const text =
    'SELECT ?s ?rn WHERE { ?s <urn:p> ?o . ?s <urn:svc> ?svc . SERVICE ?svc { ?s <urn:r> ?rn } }';
  const remote = new Map<string, SparqlRemoteSlice>([
    [serviceSliceKey('service-1', 'urn:e1'), slice(ANCHOR_ONE, [
      [[  's', iri('urn:a')], ['rn', literal('A1')]],
      [['s', iri('urn:b')], ['rn', literal('B1')]],
    ])],
    [serviceSliceKey('service-1', 'urn:e2'), slice(ANCHOR_TWO, [
      [['s', iri('urn:a')], ['rn', literal('A2')]],
      [['s', iri('urn:b')], ['rn', literal('B2')]],
    ])],
  ]);
  const result = evaluateSparql(text, triples, { maxPathSteps: 64, remote });
  assert.deepEqual(result.rows, [
    { '?s': '<urn:a>', '?rn': 'A1' },
    { '?s': '<urn:b>', '?rn': 'B2' },
  ]);
  assert.equal(result.federated, true);
  assert.deepEqual(result.anchors, [ANCHOR_ONE, ANCHOR_TWO]);
});

test('variable SERVICE drops unbound or non-IRI solutions unless SILENT keeps them', () => {
  const triples = [
    triple('urn:a', 'urn:p', iri('urn:o')),
    triple('urn:b', 'urn:p', iri('urn:o')),
    triple('urn:b', 'urn:svc', literal('not-an-iri')),
  ];
  const text = 'SELECT ?s WHERE { ?s <urn:p> ?o . OPTIONAL { ?s <urn:svc> ?svc } SERVICE ?svc { ?s <urn:r> ?rn } }';
  const strict = evaluateSparql(text, triples, { maxPathSteps: 64 });
  assert.deepEqual(strict.rows, []);
  assert.equal(strict.federated, false);
  const silent = evaluateSparql(
    'SELECT ?s WHERE { ?s <urn:p> ?o . OPTIONAL { ?s <urn:svc> ?svc } SERVICE SILENT ?svc { ?s <urn:r> ?rn } }',
    triples,
    { maxPathSteps: 64 },
  );
  assert.deepEqual(silent.rows, [{ '?s': '<urn:a>' }, { '?s': '<urn:b>' }]);
  assert.equal(silent.federated, false);
});

test('variable SERVICE rejects a missing or failed bound slice unless SILENT', () => {
  const triples = [
    triple('urn:a', 'urn:p', iri('urn:o')),
    triple('urn:a', 'urn:svc', iri('urn:e1')),
  ];
  const text = 'SELECT ?s ?rn WHERE { ?s <urn:p> ?o . ?s <urn:svc> ?svc . SERVICE ?svc { ?s <urn:r> ?rn } }';
  assert.throws(
    () => evaluateSparql(text, triples, { maxPathSteps: 64, remote: new Map() }),
    { code: 'SERVICE_IRI_NOT_ALLOWED', context: { allowKey: 'urn:e1', iri: 'urn:e1', degraded: false } },
  );
  const failure: SparqlRemoteSlice = {
    ok: false,
    error: { code: 'FEDERATED_REMOTE_FAILED', message: 'remote down', details: { status: 503, degraded: true } },
  };
  assert.throws(
    () => evaluateSparql(text, triples, {
      maxPathSteps: 64,
      remote: new Map([[serviceSliceKey('service-1', 'urn:e1'), failure]]),
    }),
    { code: 'FEDERATED_REMOTE_FAILED', context: { status: 503, iri: 'urn:e1', degraded: true } },
  );
  const silent = evaluateSparql(
    'SELECT ?s WHERE { ?s <urn:p> ?o . ?s <urn:svc> ?svc . SERVICE SILENT ?svc { ?s <urn:r> ?rn } }',
    triples,
    { maxPathSteps: 64, remote: new Map([[serviceSliceKey('service-1', 'urn:e1'), failure]]) },
  );
  assert.deepEqual(silent.rows, [{ '?s': '<urn:a>' }]);
  assert.equal(silent.federated, false);
});

test('probe mode reports bound endpoints, joins frozen slices, and keeps solutions for missing or failed slices', () => {
  const triples = [
    triple('urn:a', 'urn:p', iri('urn:o')),
    triple('urn:a', 'urn:svc', iri('urn:e1')),
  ];
  const text = 'SELECT ?s ?rn WHERE { ?s <urn:p> ?o . ?s <urn:svc> ?svc . SERVICE ?svc { ?s <urn:r> ?rn } }';
  const discovered: { key: string; iri: string }[] = [];
  const probeOnly = evaluateSparql(text, triples, {
    maxPathSteps: 64,
    probeServices: (key, endpointIri) => discovered.push({ key, iri: endpointIri }),
  });
  assert.deepEqual(discovered, [{ key: 'service-1', iri: 'urn:e1' }]);
  assert.deepEqual(probeOnly.rows, [{ '?s': '<urn:a>', '?rn': null }]);
  assert.equal(probeOnly.federated, false);

  discovered.length = 0;
  const joined = evaluateSparql(text, triples, {
    maxPathSteps: 64,
    remote: new Map([[serviceSliceKey('service-1', 'urn:e1'), slice(ANCHOR_ONE, [
      [['s', iri('urn:a')], ['rn', literal('joined')]],
    ])]]),
    probeServices: (key, endpointIri) => discovered.push({ key, iri: endpointIri }),
  });
  assert.deepEqual(discovered, [{ key: 'service-1', iri: 'urn:e1' }]);
  assert.deepEqual(joined.rows, [{ '?s': '<urn:a>', '?rn': 'joined' }]);
  assert.equal(joined.federated, true);
  assert.deepEqual(joined.anchors, [ANCHOR_ONE]);

  const failure: SparqlRemoteSlice = {
    ok: false,
    error: { code: 'FEDERATED_REMOTE_FAILED', message: 'down', details: { status: 500 } },
  };
  const kept = evaluateSparql(text, triples, {
    maxPathSteps: 64,
    remote: new Map([[serviceSliceKey('service-1', 'urn:e1'), failure]]),
    probeServices: () => undefined,
  });
  assert.deepEqual(kept.rows, [{ '?s': '<urn:a>', '?rn': null }]);
});

test('probeQueryServices ignores non-SPARQL requests and reports dynamic endpoints with or without slices', () => {
  const triples = [
    triple('urn:a', 'urn:p', iri('urn:o')),
    triple('urn:a', 'urn:svc', iri('urn:e1')),
  ];
  const env = environment(triples);
  assert.deepEqual(probeQueryServices({ lang: 'sql', text: 'SELECT 1' }, env), []);
  assert.deepEqual(probeQueryServices(null, env), []);
  const text = 'SELECT ?s WHERE { ?s <urn:p> ?o . ?s <urn:svc> ?svc . SERVICE ?svc { ?s <urn:r> ?rn } }';
  const body = { lang: 'sparql', text, ruleSetId: 'rs-v' };
  const withoutRemote = probeQueryServices(body, env);
  assert.deepEqual(withoutRemote, [{ key: 'service-1', iri: 'urn:e1' }]);
  const withRemote = probeQueryServices(body, env, new Map([[serviceSliceKey('service-1', 'urn:e1'), slice(ANCHOR_ONE, [
    [['s', iri('urn:a')], ['rn', literal('v')]],
  ])]]));
  assert.deepEqual(withRemote, [{ key: 'service-1', iri: 'urn:e1' }]);
});

test('ServiceFederationClient reports a named failure when asked to fetch an unresolved variable endpoint', async () => {
  const client = new ServiceFederationClient({
    allow: ['https://data.example.org/sparql'],
    authToken: null,
    timeoutMs: 100,
    quotaPerMinute: 5,
    maxPathNodes: 10,
    pushdown: { maxRows: 64, maxChunks: 8 },
    cache: { enabled: true, maxEntries: 128, ttlMs: 0 },
  });
  const request = collectSparqlServices('SELECT ?s WHERE { SERVICE ?svc { ?s ?p ?o } }')[0]!;
  const slices = await client.fetchAll([request], {
    groupId: '1',
    lsn: 1,
    publishedWatermark: 1,
  });
  assert.deepEqual(slices.get(request.key), {
    ok: false,
    error: {
      code: 'SERVICE_IRI_NOT_ALLOWED',
      message: 'service endpoint variable ?svc was not resolved to an IRI',
      details: { endpointVariable: 'svc' },
    },
  });
});

test('HTTP variable SERVICE resolves two real endpoints per local binding', async () => {
  const remote = await startRemote((request) => {
    const path = request.url;
    if (path === '/e1') {
      return {
        etag: '"e1"',
        body: JSON.stringify({
          head: { vars: ['s', 'rn'] },
          results: { bindings: [{ s: { type: 'uri', value: 'urn:alice' }, rn: { type: 'literal', value: 'One' } }] },
        }),
      };
    }
    return {
      etag: '"e2"',
      body: JSON.stringify({
        head: { vars: ['s', 'rn'] },
        results: { bindings: [{ s: { type: 'uri', value: 'urn:bob' }, rn: { type: 'literal', value: 'Two' } }] },
      }),
    };
  });
  const e1 = `${remote.url}/e1`;
  const e2 = `${remote.url}/e2`;
  const ts = await start({ allow: [e1, e2] });
  try {
    await seedOntology(
      ts,
      [
        '<urn:alice> <urn:name> "Alice" .',
        `<urn:alice> <urn:svc> <${e1}> .`,
        '<urn:bob> <urn:name> "Bob" .',
        `<urn:bob> <urn:svc> <${e2}> .`,
      ].join('\n'),
    );
    const results = resultsOf(await sparql(
      ts,
      'SELECT ?s ?rn WHERE { ?s <urn:name> ?n . ?s <urn:svc> ?svc . SERVICE ?svc { ?s <urn:remoteName> ?rn } }',
    ));
    assert.deepEqual(results.rows, [
      { '?s': '<urn:alice>', '?rn': 'One' },
      { '?s': '<urn:bob>', '?rn': 'Two' },
    ]);
    assert.equal(results.federated, true);
    assert.equal(results.verdict, 'UNVERIFIED');
    assert.deepEqual(results.boundary, { uncovered: [FEDERATED_INSTANT_BOUNDARY] });
    const anchors = results.anchors as Record<string, unknown>[];
    assert.equal(anchors.length, 2);
    assert.deepEqual(anchors.map((anchor) => anchor.etag), ['"e1"', '"e2"']);
    assert.equal(remote.requests.length, 2);
    assert.deepEqual(remote.requests.map((request) => request.url).sort(), ['/e1', '/e2']);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('HTTP variable SERVICE discovers a second endpoint from a remote slice in a later probe round', async () => {
  let e2 = '';
  const remote = await startRemote((request) => {
    if (request.url === '/e1') {
      return {
        etag: '"chain-1"',
        body: JSON.stringify({
          head: { vars: ['s', 'svc2'] },
          results: {
            bindings: [{
              s: { type: 'uri', value: 'urn:alice' },
              svc2: { type: 'uri', value: e2 },
            }],
          },
        }),
      };
    }
    return {
      etag: '"chain-2"',
      body: JSON.stringify({
        head: { vars: ['s', 'rn'] },
        results: { bindings: [{ s: { type: 'uri', value: 'urn:alice' }, rn: { type: 'literal', value: 'Chained' } }] },
      }),
    };
  });
  const e1 = `${remote.url}/e1`;
  e2 = `${remote.url}/e2`;
  const ts = await start({ allow: [e1, e2] });
  try {
    await seedOntology(ts, `<urn:alice> <urn:p> "v" .\n<urn:alice> <urn:svc> <${e1}> .`);
    const results = resultsOf(await sparql(
      ts,
      'SELECT ?s ?rn WHERE { ?s <urn:p> ?p . ?s <urn:svc> ?svc1 . SERVICE ?svc1 { ?s <urn:q1> ?svc2 } SERVICE ?svc2 { ?s <urn:r> ?rn } }',
    ));
    assert.deepEqual(results.rows, [{ '?s': '<urn:alice>', '?rn': 'Chained' }]);
    assert.equal(remote.requests.length, 2);
    assert.deepEqual(remote.requests.map((request) => request.url).sort(), ['/e1', '/e2']);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('HTTP variable SERVICE enforces the allowlist per bound endpoint and keeps SILENT identity', async () => {
  const remote = await startRemote(() => ({
    etag: '"x"',
    body: JSON.stringify({ head: { vars: ['s', 'rn'] }, results: { bindings: [] } }),
  }));
  const denied = `${remote.url}/denied`;
  const allowed = `${remote.url}/allowed`;
  const ts = await start({ allow: [allowed] });
  try {
    await seedOntology(
      ts,
      [
        `<urn:a> <urn:p> "v" .`,
        `<urn:a> <urn:svc> <${denied}> .`,
      ].join('\n'),
    );
    const problem = assertProblem(
      await sparql(
        ts,
        'SELECT ?s WHERE { ?s <urn:p> ?p . ?s <urn:svc> ?svc . SERVICE ?svc { ?s <urn:r> ?rn } }',
      ),
      422,
      'SERVICE_IRI_NOT_ALLOWED',
    );
    assert.deepEqual(problem.context, { allowKey: denied, iri: denied, degraded: false });
    assert.equal(remote.requests.length, 0);

    const silent = resultsOf(await sparql(
      ts,
      'SELECT ?s WHERE { ?s <urn:p> ?p . ?s <urn:svc> ?svc . SERVICE SILENT ?svc { ?s <urn:r> ?rn } }',
    ));
    assert.deepEqual(silent.rows, [{ '?s': '<urn:a>' }]);
    assert.equal(silent.federated, false);
    assert.deepEqual(silent.anchors, []);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('HTTP variable SERVICE without a bound endpoint yields no rows or keeps rows under SILENT', async () => {
  const ts = await start();
  try {
    await seedOntology(ts, '<urn:a> <urn:p> "v" .');
    const strict = resultsOf(await sparql(
      ts,
      'SELECT ?s WHERE { ?s <urn:p> ?p . SERVICE ?svc { ?s <urn:r> ?rn } }',
    ));
    assert.deepEqual(strict.rows, []);
    assert.equal(strict.federated, false);
    const silent = resultsOf(await sparql(
      ts,
      'SELECT ?s WHERE { ?s <urn:p> ?p . SERVICE SILENT ?svc { ?s <urn:r> ?rn } }',
    ));
    assert.deepEqual(silent.rows, [{ '?s': '<urn:a>' }]);
    assert.equal(silent.federated, false);
  } finally {
    await ts.close();
  }
});

test('HTTP variable SERVICE stops after the bounded discovery rounds and reports the unresolved endpoint', async () => {
  const chain = 9;
  let origin = '';
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const index = Number((req.url ?? '').replace('/e', ''));
      const next = index < chain ? `${origin}/e${index + 1}` : null;
      const bindings = next === null
        ? [{ s: { type: 'uri', value: 'urn:alice' }, out: { type: 'literal', value: 'Done' } }]
        : [{
            s: { type: 'uri', value: 'urn:alice' },
            [`svc${index + 1}`]: { type: 'uri', value: next },
          }];
      res.setHeader('etag', `"e${index}"`);
      res.writeHead(200, { 'content-type': 'application/sparql-results+json' });
      res.end(JSON.stringify({ head: { vars: ['s', next === null ? 'out' : `svc${index + 1}`] }, results: { bindings } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  origin = `http://127.0.0.1:${address.port}`;
  const allow = Array.from({ length: chain }, (_, index) => `${origin}/e${index + 1}`);
  const ts = await start({ allow });
  try {
    const lines: string[] = [`<urn:alice> <urn:p> "v" .`, `<urn:alice> <urn:svc1> <${origin}/e1> .`];
    let body = '?s <urn:p> ?p . ?s <urn:svc1> ?svc1 .';
    for (let index = 1; index <= chain; index += 1) {
      const object = index === chain ? '?out' : `?svc${index + 1}`;
      body += ` SERVICE ?svc${index} { ?s <urn:q${index}> ${object} }`;
    }
    const content = lines.join('\n');
    await seedOntology(ts, content);
    const result = await sparql(ts, `SELECT ?s ?out WHERE { ${body} }`);
    assert.equal(result.status, 422, JSON.stringify(result.json));
    assert.equal(result.json?.code, 'SERVICE_IRI_NOT_ALLOWED');
    const context = result.json?.context as Record<string, unknown>;
    assert.equal(context.iri, `${origin}/e${chain}`);
    assert.equal(context.allowKey, `${origin}/e${chain}`);
  } finally {
    await ts.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});
