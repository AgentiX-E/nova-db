import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceFederationConfig } from '@agentix-e/novadb-specs';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { normalizeServiceEndpoint } from '../src/service/federation.ts';
import {
  FEDERATED_INSTANT_BOUNDARY,
  ServiceFederationClient,
  collectSparqlServices,
  evaluateSparql,
  type SparqlRemoteSlice,
  type SparqlServiceRequest,
} from '../src/ontology/index.ts';

interface RemoteRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

interface RemoteReply {
  readonly status?: number;
  readonly etag?: string | null;
  readonly body?: string;
  readonly delayMs?: number;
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
  readonly json: Record<string, unknown> | null;
}

const LOCAL_GRAPH = [
  '<urn:alice> <urn:name> "Alice" .',
  '<urn:bob> <urn:name> "Bob" .',
  '<urn:carol> <urn:name> "Carol" .',
].join('\n');

const REMOTE_BODY = JSON.stringify({
  head: { vars: ['s', 'rn'] },
  results: {
    bindings: [
      { s: { type: 'uri', value: 'urn:alice' }, rn: { type: 'literal', value: 'Remote Alice' } },
      { s: { type: 'uri', value: 'urn:bob' }, rn: { type: 'typed-literal', value: '7', datatype: 'http://www.w3.org/2001/XMLSchema#integer' } },
      { s: { type: 'uri', value: 'urn:carol' }, rn: { type: 'literal', value: 'Ciao', 'xml:lang': 'it' } },
    ],
  },
});

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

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
      const send = (): void => {
        if (res.destroyed) return;
        if (reply.etag !== null && reply.etag !== undefined) res.setHeader('etag', reply.etag);
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/sparql-results+json' });
        res.end(reply.body ?? REMOTE_BODY);
      };
      if (reply.delayMs !== undefined) setTimeout(send, reply.delayMs);
      else send();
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

async function start(federation?: Record<string, unknown>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-service-'));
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
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.ok(result.json !== null);
  return asRecord(result.json.results);
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.ok(result.json !== null);
  assert.equal(result.json.code, code);
  assert.equal(result.json.engineWriteDelta, 0);
  return result.json;
}

async function seedOntology(ts: TestServer): Promise<void> {
  const result = await call(ts.base, 'POST', '/jobs', {
    kind: 'ONTOLOGY_LOAD',
    ruleSetId: 'rs-f',
    encodingTag: 'nt',
    content: LOCAL_GRAPH,
  });
  assert.equal(result.status, 202, JSON.stringify(result.json));
}

async function sparql(
  ts: TestServer,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<HttpResult> {
  return call(ts.base, 'POST', '/queries', { lang: 'sparql', text, ruleSetId: 'rs-f', ...extra });
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function remoteQuery(url: string, pattern: string, silent = false): string {
  return `SELECT ?s ?rn WHERE { ?s <urn:name> ?n . SERVICE ${silent ? 'SILENT ' : ''}<${url}/sparql> { ${pattern} } }`;
}

test('collectSparqlServices parses endpoints, prefixes, raw patterns and silent flags', () => {
  const text = [
    'PREFIX ex: <urn:>',
    'PREFIX r: <urn:remote/>',
    'SELECT ?s ?rn ?x WHERE {',
    '  ?s ex:name ?n .',
    '  SERVICE <https://data.example.org/sparql> { ?s r:name ?rn . FILTER(?rn != "x") }',
    '  SERVICE SILENT ex:endpoint { ex:alice ex:knows ?x }',
    '}',
  ].join('\n');
  const requests = collectSparqlServices(text);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.key, 'service-1');
  assert.equal(requests[0]!.iri, 'https://data.example.org/sparql');
  assert.equal(requests[0]!.silent, false);
  assert.match(requests[0]!.query, /^PREFIX ex: <urn:>\nPREFIX r: <urn:remote\/>\nSELECT \* WHERE \{/);
  assert.match(requests[0]!.query, /\?s r:name \?rn \. FILTER\(\?rn != "x"\)/);
  assert.equal(requests[1]!.key, 'service-2');
  assert.equal(requests[1]!.iri, 'urn:endpoint');
  assert.equal(requests[1]!.silent, true);
  assert.match(requests[1]!.query, /SELECT \* WHERE \{\s+ex:alice ex:knows \?x\s+\}/);
  assert.deepEqual(collectSparqlServices('SELECT ?s WHERE { ?s <urn:p> ?o }'), []);
  assert.throws(
    () => collectSparqlServices('SELECT ?s WHERE { ?s <urn:p> ?o . SERVICE "x" { ?s <urn:p> ?o } }'),
    { code: 'SPARQL_PARSE_ERROR', context: { expected: 'service endpoint IRI or variable', got: 'x' } },
  );
});

test('SERVICE evaluation joins frozen slices and rejects missing or failing slices', () => {
  const anchor = {
    etag: '"e1"',
    bodyDigest: 'sha256:abc',
    fetchSnapshotDigest: 'sha256:def',
    fetchLsn: 1,
    localWatermark: { groupId: '1', lsn: 3, publishedWatermark: 3 },
    federated: true as const,
    remoteKnowsLocalWatermark: false as const,
  };
  const text = 'SELECT ?s ?rn WHERE { ?s <urn:p> ?o . SERVICE <urn:svc> { ?s <urn:q> ?rn } }';
  const triples = [
    { subject: { kind: 'iri' as const, iri: 'urn:a' }, predicate: 'urn:p', object: { kind: 'iri' as const, iri: 'urn:o' } },
  ];
  const okSlice: SparqlRemoteSlice = {
    ok: true,
    bindings: [
      new Map([
        ['s', { kind: 'iri' as const, iri: 'urn:a' }],
        ['rn', { kind: 'literal' as const, value: 'x', datatype: null, language: null }],
      ]),
    ],
    anchor,
  };
  const ok = evaluateSparql(text, triples, { maxPathSteps: 10, remote: new Map([['service-1', okSlice]]) });
  assert.deepEqual(ok.rows, [{ '?s': '<urn:a>', '?rn': 'x' }]);
  assert.equal(ok.federated, true);
  assert.deepEqual(ok.anchors, [anchor]);

  assert.throws(
    () => evaluateSparql(text, triples, { maxPathSteps: 10 }),
    { code: 'SERVICE_IRI_NOT_ALLOWED', context: { allowKey: 'urn:svc' } },
  );
  const failed: SparqlRemoteSlice = {
    ok: false,
    error: { code: 'FEDERATED_REMOTE_FAILED', message: 'remote down', details: { status: 500 } },
  };
  assert.throws(
    () => evaluateSparql(text, triples, { maxPathSteps: 10, remote: new Map([['service-1', failed]]) }),
    { code: 'FEDERATED_REMOTE_FAILED', context: { status: 500, iri: 'urn:svc', degraded: false } },
  );
  const silentText = 'SELECT ?s WHERE { ?s <urn:p> ?o . SERVICE SILENT <urn:svc> { ?s <urn:q> ?rn } }';
  const silent = evaluateSparql(silentText, triples, {
    maxPathSteps: 10,
    remote: new Map([['service-1', failed]]),
  });
  assert.deepEqual(silent.rows, [{ '?s': '<urn:a>' }]);
  assert.equal(silent.federated, false);
  assert.deepEqual(
    evaluateSparql(
      'SELECT ?s WHERE { ?s <urn:p> ?o . SERVICE SILENT <urn:svc> { ?s <urn:q> ?rn } }',
      triples,
      { maxPathSteps: 10 },
    ).rows,
    [{ '?s': '<urn:a>' }],
  );
  const degradedFailure: SparqlRemoteSlice = {
    ok: false,
    error: { code: 'FEDERATED_REMOTE_FAILED', message: 'x', details: { degraded: true } },
  };
  assert.throws(
    () => evaluateSparql(text, triples, { maxPathSteps: 10, remote: new Map([['service-1', degradedFailure]]) }),
    { code: 'FEDERATED_REMOTE_FAILED', context: { iri: 'urn:svc', degraded: true } },
  );

  const localSum = evaluateSparql('SELECT (SUM(?n) AS ?total) WHERE { VALUES ?n { 1 2 3 } }', [], {
    maxPathSteps: 10,
  });
  assert.deepEqual(localSum.rows, [{ '?total': 6 }]);
  const fanoutSum =
    'SELECT (SUM(?n) AS ?total) WHERE { ?s <urn:p> ?o . SERVICE <urn:svc> { ?s <urn:q> ?rn } BIND(1 AS ?n) }';
  assert.throws(
    () => evaluateSparql(fanoutSum, triples, { maxPathSteps: 10, remote: new Map([['service-1', okSlice]]) }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const coded = error as Error & { code?: string; status?: number; context?: Record<string, unknown> };
      assert.equal(coded.code, 'FANOUT_SUM_REJECTED');
      assert.equal(coded.status, 422);
      assert.equal(coded.context?.function, 'SUM');
      assert.equal(coded.context?.boundary, FEDERATED_INSTANT_BOUNDARY);
      assert.deepEqual(coded.context?.federatedVariables, ['rn', 's']);
      return true;
    },
  );
});

test('normalizeServiceEndpoint accepts only credential-free http(s) endpoints and derives origin plus path', () => {
  assert.equal(normalizeServiceEndpoint('https://Data.Example.org:8443/sparql?x=1#y'), 'https://data.example.org:8443/sparql');
  assert.equal(normalizeServiceEndpoint('http://127.0.0.1:9000/'), 'http://127.0.0.1:9000/');
  assert.equal(normalizeServiceEndpoint('not a url'), null);
  assert.equal(normalizeServiceEndpoint('ftp://example.org/sparql'), null);
  assert.equal(normalizeServiceEndpoint('https://user:pw@example.org/sparql'), null);
  assert.equal(normalizeServiceEndpoint('urn:svc'), null);
});

test('SERVICE query joins a real remote endpoint and returns a frozen anchor without leaking local metadata', async () => {
  const remote = await startRemote(() => ({ etag: '"remote-42"', body: REMOTE_BODY }));
  const url = `${remote.url}/sparql`;
  const ts = await start({ allow: [url], authToken: 'secret-token', timeoutMs: 2000, quotaPerMinute: 5 });
  try {
    await seedOntology(ts);
    const result = await sparql(ts, remoteQuery(remote.url, '?s <urn:remoteName> ?rn'));
    const results = resultsOf(result);

    assert.deepEqual(results.rows, [
      { '?s': '<urn:alice>', '?rn': 'Remote Alice' },
      { '?s': '<urn:bob>', '?rn': 7 },
      { '?s': '<urn:carol>', '?rn': 'Ciao' },
    ]);
    assert.equal(results.total, 3);
    assert.equal(results.federated, true);
    assert.equal(results.verdict, 'UNVERIFIED');
    assert.equal(results.degraded, false);
    assert.deepEqual(results.operators, ['BGP', 'SERVICE']);
    assert.equal((results.algebraCoverage as unknown[]).length, 28);
    assert.deepEqual(results.boundary, {
      uncovered: [FEDERATED_INSTANT_BOUNDARY],
    });

    const anchors = results.anchors as Record<string, unknown>[];
    assert.equal(anchors.length, 1);
    const anchor = anchors[0]!;
    assert.equal(anchor.etag, '"remote-42"');
    assert.equal(anchor.bodyDigest, `sha256:${sha256(REMOTE_BODY)}`);
    assert.equal(anchor.fetchLsn, 1);
    assert.deepEqual(anchor.localWatermark, results.watermark);
    assert.equal(anchor.federated, true);
    assert.equal(anchor.remoteKnowsLocalWatermark, false);
    const expectedSnapshot = `sha256:${sha256(JSON.stringify({
      iri: url,
      etag: '"remote-42"',
      bodyDigest: `sha256:${sha256(REMOTE_BODY)}`,
      fetchLsn: 1,
      localWatermark: results.watermark,
    }))}`;
    assert.equal(anchor.fetchSnapshotDigest, expectedSnapshot);

    assert.equal(remote.requests.length, 1);
    const sent = remote.requests[0]!;
    assert.equal(sent.method, 'POST');
    assert.equal(sent.headers.accept, 'application/sparql-results+json');
    assert.equal(sent.headers['content-type'], 'application/sparql-query');
    assert.equal(sent.headers['x-novadb-federation'], '1');
    assert.equal(sent.headers.authorization, 'Bearer secret-token');
    assert.equal(sent.body.startsWith('SELECT * WHERE { '), true);
    assert.match(sent.body, /\?s <urn:remoteName> \?rn/);
    const headerNames = Object.keys(sent.headers);
    for (const name of headerNames) {
      assert.equal(/watermark|groupid|lsn|manifest|epoch/.test(name), false, name);
      if (name.startsWith('x-')) assert.equal(name, 'x-novadb-federation');
    }

    const second = resultsOf(await sparql(ts, remoteQuery(remote.url, '?s <urn:remoteName> ?rn')));
    const secondAnchor = (second.anchors as Record<string, unknown>[])[0]!;
    assert.equal(secondAnchor.fetchLsn, 2);
    assert.equal(remote.requests.length, 2);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('SUM over SERVICE fan-out rows is rejected with FANOUT_SUM_REJECTED before returning totals', async () => {
  const remote = await startRemote(() => ({ etag: '"sum-fanout"', body: REMOTE_BODY }));
  const url = `${remote.url}/sparql`;
  const ts = await start({ allow: [url], authToken: 'secret-token', timeoutMs: 2000, quotaPerMinute: 5 });
  try {
    await seedOntology(ts);
    const text =
      `SELECT (SUM(?rn) AS ?total) WHERE { ?s <urn:name> ?n . SERVICE <${url}> { ?s <urn:remoteName> ?rn } }`;
    const result = await sparql(ts, text);
    assert.equal(result.status, 422, JSON.stringify(result.json));
    assert.equal(result.json?.code, 'FANOUT_SUM_REJECTED');
    assert.equal(result.json?.retryable, false);
    const problemContext = result.json?.context as Record<string, unknown> | undefined;
    assert.equal(problemContext?.function, 'SUM');
    assert.equal(problemContext?.boundary, FEDERATED_INSTANT_BOUNDARY);
    assert.equal(remote.requests.length, 1);
    const count = await sparql(
      ts,
      `SELECT (COUNT(?rn) AS ?count) WHERE { ?s <urn:name> ?n . SERVICE <${url}> { ?s <urn:remoteName> ?rn } }`,
    );
    assert.equal(count.status, 200, JSON.stringify(count.json));
    assert.equal(resultsOf(count).total, 1);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('SERVICE without an auth token omits the authorization header and shares one fetch across repeated patterns', async () => {
  const remote = await startRemote(() => ({ etag: '"shared"' }));
  const url = `${remote.url}/sparql`;
  const ts = await start({ allow: [url] });
  try {
    await seedOntology(ts);
    const text = `SELECT ?s ?rn WHERE { ?s <urn:name> ?n . SERVICE <${url}> { ?s <urn:remoteName> ?rn } SERVICE <${url}> { ?s <urn:remoteName> ?rn } }`;
    const results = resultsOf(await sparql(ts, text));
    assert.equal(results.federated, true);
    assert.equal(remote.requests.length, 1);
    assert.equal(remote.requests[0]!.headers.authorization, undefined);
    const anchors = results.anchors as Record<string, unknown>[];
    assert.equal(anchors.length, 1);
    assert.equal((results.rows as unknown[]).length, 3);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('two distinct SERVICE patterns to the same endpoint keep two anchors and two fetches', async () => {
  const remote = await startRemote(() => ({ etag: '"multi"' }));
  const url = `${remote.url}/sparql`;
  const ts = await start({ allow: [url] });
  try {
    await seedOntology(ts);
    const text = `SELECT ?s ?rn ?rn2 WHERE { ?s <urn:name> ?n . SERVICE <${url}> { ?s <urn:remoteName> ?rn } SERVICE <${url}> { ?s <urn:alias> ?rn2 } }`;
    const results = resultsOf(await sparql(ts, text));
    const anchors = results.anchors as Record<string, unknown>[];
    assert.equal(anchors.length, 2);
    assert.deepEqual(anchors.map((anchor) => anchor.fetchLsn), [1, 2]);
    assert.equal(remote.requests.length, 2);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('SERVICE SILENT degrades a failed remote endpoint to an identity join', async () => {
  const remote = await startRemote(() => ({ status: 500 }));
  const url = `${remote.url}/sparql`;
  const ts = await start({ allow: [url] });
  try {
    await seedOntology(ts);
    const response = await sparql(ts, remoteQuery(remote.url, '?s <urn:remoteName> ?rn', true));
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const results = resultsOf(response);
    assert.deepEqual(results.rows, [
      { '?s': '<urn:alice>', '?rn': null },
      { '?s': '<urn:bob>', '?rn': null },
      { '?s': '<urn:carol>', '?rn': null },
    ]);
    assert.equal(results.federated, false);
    assert.deepEqual(results.anchors, []);
    assert.equal(remote.requests.length, 1);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('SERVICE rejects endpoints outside the allowlist and malformed IRIs before any fetch', async () => {
  const remote = await startRemote(() => ({ etag: '"x"' }));
  const ts = await start({ allow: [`${remote.url}/sparql/`] });
  try {
    await seedOntology(ts);
    const wrongPath = assertProblem(
      await sparql(ts, remoteQuery(remote.url, '?s <urn:remoteName> ?rn')),
      422,
      'SERVICE_IRI_NOT_ALLOWED',
    );
    assert.deepEqual(wrongPath.context, {
      allowKey: `${remote.url}/sparql`,
      iri: `${remote.url}/sparql`,
      degraded: false,
    });
    const invalid = assertProblem(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:p> ?o . SERVICE <urn:svc> { ?s <urn:p> ?o } }'),
      422,
      'SERVICE_IRI_NOT_ALLOWED',
    );
    assert.equal(asRecord(invalid.context).allowKey, 'urn:svc');
    assert.equal(remote.requests.length, 0);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('invalid SPARQL requests fail before any outbound fetch happens', async () => {
  const remote = await startRemote(() => ({ etag: '"x"' }));
  const url = `${remote.url}/sparql`;
  const ts = await start({ allow: [url] });
  try {
    await seedOntology(ts);
    assertProblem(
      await sparql(ts, remoteQuery(remote.url, '?s <urn:remoteName> ?rn'), { params: { x: 1 } }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await sparql(ts, `SELECT ?s WHERE { ?s <urn:name> ?n . SERVICE <${url}> { ?s ?p ?o }`),
      422,
      'SPARQL_PARSE_ERROR',
    );
    assertProblem(
      await sparql(ts, remoteQuery(remote.url, '?s <urn:remoteName> ?rn'), { maxPathSteps: 0 }),
      400,
      'E_VALIDATION_FAILED',
    );
    assert.equal(remote.requests.length, 0);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('remote failures map to named problem responses with status and retryable flags', async () => {
  const cases: readonly {
    readonly name: string;
    readonly reply: RemoteReply;
    readonly status: number;
    readonly code: string;
    readonly retryable: boolean;
    readonly context: Record<string, unknown>;
    readonly federation?: Record<string, unknown>;
  }[] = [
    {
      name: '401 unauthorized',
      reply: { status: 401 },
      status: 400,
      code: 'SERVICE_UNAUTHORIZED',
      retryable: false,
      context: { reason: 'remote endpoint answered 401', iri: '', degraded: false },
    },
    {
      name: 'non-200 failure',
      reply: { status: 503 },
      status: 503,
      code: 'FEDERATED_REMOTE_FAILED',
      retryable: true,
      context: { status: 503, iri: '', degraded: false },
    },
    {
      name: 'missing ETag',
      reply: { etag: null, body: REMOTE_BODY },
      status: 422,
      code: 'FEDERATED_SNAPSHOT_UNANCHORED',
      retryable: false,
      context: { detail: 'endpoint did not provide a freezeable version identifier', iri: '', degraded: false },
    },
    {
      name: 'invalid JSON',
      reply: { etag: '"j"', body: '{not json' },
      status: 422,
      code: 'BAD_FEDERATED_RESPONSE',
      retryable: false,
      context: { reason: 'body is not valid JSON', iri: '', degraded: false },
    },
  ];
  for (const item of cases) {
    const remote = await startRemote(() => item.reply);
    const url = `${remote.url}/sparql`;
    const ts = await start({ allow: [url], ...(item.federation ?? {}) });
    try {
      await seedOntology(ts);
      const problem = assertProblem(
        await sparql(ts, remoteQuery(remote.url, '?s <urn:remoteName> ?rn')),
        item.status,
        item.code,
      );
      assert.equal(problem.retryable, item.retryable, item.name);
      const context = { ...asRecord(problem.context), iri: asRecord(problem.context).iri === url ? '' : asRecord(problem.context).iri };
      assert.deepEqual(context, item.context, item.name);
    } finally {
      await ts.close();
      await remote.close();
    }
  }
});

test('malformed SPARQL result payloads map to BAD_FEDERATED_RESPONSE', async () => {
  const payloads: readonly string[] = [
    '[]',
    JSON.stringify({ results: 5 }),
    JSON.stringify({ results: { bindings: {} } }),
    JSON.stringify({ results: { bindings: ['x'] } }),
    JSON.stringify({ results: { bindings: [{ s: 5 }] } }),
    JSON.stringify({ results: { bindings: [{ s: { type: 'uri' } }] } }),
    JSON.stringify({ results: { bindings: [{ s: { type: 'uri', value: '' } }] } }),
    JSON.stringify({ results: { bindings: [{ s: { type: 'literal', value: 'x', datatype: 7 } }] } }),
    JSON.stringify({ results: { bindings: [{ s: { type: 'literal', value: 'x', 'xml:lang': 7 } }] } }),
    JSON.stringify({ results: { bindings: [{ s: { type: 'bnode', value: 'b0' } }] } }),
  ];
  for (const body of payloads) {
    const remote = await startRemote(() => ({ etag: '"bad"', body }));
    const url = `${remote.url}/sparql`;
    const ts = await start({ allow: [url] });
    try {
      await seedOntology(ts);
      const problem = assertProblem(
        await sparql(ts, remoteQuery(remote.url, '?s <urn:remoteName> ?rn')),
        422,
        'BAD_FEDERATED_RESPONSE',
      );
      assert.equal(typeof asRecord(problem.context).reason, 'string', body);
    } finally {
      await ts.close();
      await remote.close();
    }
  }
});

test('remote timeout, unreachable endpoints, poison payloads and quota exhaustion are named', async () => {
  const slow = await startRemote(() => ({ etag: '"slow"', delayMs: 400 }));
  const slowUrl = `${slow.url}/sparql`;
  const slowTs = await start({ allow: [slowUrl], timeoutMs: 50 });
  try {
    await seedOntology(slowTs);
    const timeout = assertProblem(
      await sparql(slowTs, remoteQuery(slow.url, '?s <urn:remoteName> ?rn')),
      503,
      'SERVICE_TIMEOUT',
    );
    assert.equal(timeout.retryable, true);
    assert.equal(asRecord(timeout.context).timeoutMs, 50);
  } finally {
    await slowTs.close();
    await slow.close();
  }

  const poison = await startRemote(() => ({ etag: '"p"', body: REMOTE_BODY }));
  const poisonUrl = `${poison.url}/sparql`;
  const poisonTs = await start({ allow: [poisonUrl], maxPathNodes: 2 });
  try {
    await seedOntology(poisonTs);
    const problem = assertProblem(
      await sparql(poisonTs, remoteQuery(poison.url, '?s <urn:remoteName> ?rn')),
      422,
      'SPARQL_POISON_GRAPH',
    );
    assert.deepEqual(problem.context, { seen: 3, maxNodes: 2, iri: poisonUrl, degraded: false });
  } finally {
    await poisonTs.close();
    await poison.close();
  }

  const closed = await startRemote(() => ({ etag: '"x"' }));
  const closedUrl = `${closed.url}/sparql`;
  await closed.close();
  const closedTs = await start({ allow: [closedUrl] });
  try {
    await seedOntology(closedTs);
    const problem = assertProblem(
      await sparql(closedTs, remoteQuery(closed.url, '?s <urn:remoteName> ?rn')),
      503,
      'FEDERATED_REMOTE_FAILED',
    );
    const context = asRecord(problem.context);
    assert.equal(context.status, null);
    assert.equal(typeof context.cause, 'string');
  } finally {
    await closedTs.close();
  }

  const quotaRemote = await startRemote(() => ({ etag: '"q"' }));
  const quotaUrl = `${quotaRemote.url}/sparql`;
  const quotaTs = await start({ allow: [quotaUrl], quotaPerMinute: 1 });
  try {
    await seedOntology(quotaTs);
    resultsOf(await sparql(quotaTs, remoteQuery(quotaRemote.url, '?s <urn:remoteName> ?rn')));
    const exceeded = await sparql(quotaTs, remoteQuery(quotaRemote.url, '?s <urn:remoteName> ?rn'));
    assert.equal(exceeded.status, 429, JSON.stringify(exceeded.json));
    assert.ok(exceeded.json !== null);
    assert.equal(exceeded.json.code, 'SERVICE_QUOTA_EXCEEDED');
    assert.equal(exceeded.json.retryable, true);
    assert.equal(asRecord(exceeded.json.context).quotaPerMinute, 1);
    const retryAfter = Number(exceeded.headers.get('retry-after'));
    assert.ok(retryAfter >= 1);
    assert.equal(quotaRemote.requests.length, 1);
  } finally {
    await quotaTs.close();
    await quotaRemote.close();
  }
});

test('per-endpoint federation quota is enforced over the HTTP query route', async () => {
  const quotaRemote = await startRemote(() => ({ etag: '"pq"' }));
  const quotaUrl = `${quotaRemote.url}/sparql`;
  const quotaTs = await start({
    allow: [quotaUrl],
    quotaPerMinute: 10,
    endpointQuotas: { [quotaUrl]: 1 },
  });
  try {
    await seedOntology(quotaTs);
    resultsOf(await sparql(quotaTs, remoteQuery(quotaRemote.url, '?s <urn:remoteName> ?rn')));
    const exceeded = await sparql(quotaTs, remoteQuery(quotaRemote.url, '?s <urn:remoteName> ?rn'));
    assert.equal(exceeded.status, 429, JSON.stringify(exceeded.json));
    assert.ok(exceeded.json !== null);
    assert.equal(exceeded.json.code, 'SERVICE_QUOTA_EXCEEDED');
    const context = asRecord(exceeded.json.context);
    assert.equal(context.endpoint, quotaUrl);
    assert.equal(context.endpointQuotaPerMinute, 1);
    assert.equal(context.quotaPerMinute, 10);
    assert.equal(quotaRemote.requests.length, 1);
  } finally {
    await quotaTs.close();
    await quotaRemote.close();
  }
});

test('diagnostics echo the configured federation admission settings without secrets', async () => {
  const ts = await start({
    allow: ['https://data.example.org/sparql'],
    authToken: 'hidden-token',
    timeoutMs: 250,
    quotaPerMinute: 12,
  });
  try {
    const cluster = resultsOf(await call(ts.base, 'GET', '/cluster?include=federation'));
    const federation = asRecord(asRecord(cluster.cluster).federation);
    assert.deepEqual(federation, {
      allow: ['https://data.example.org/sparql'],
      timeoutMs: 250,
      quotaPerMinute: 12,
      remoteKnowsLocalWatermark: false,
    });
    assert.equal(JSON.stringify(cluster).includes('hidden-token'), false);
  } finally {
    await ts.close();
  }
});

function clientConfig(
  endpoint: string,
  overrides: { readonly quotaPerMinute?: number; readonly cache?: ServiceFederationConfig['cache'] } = {},
): ServiceFederationConfig {
  return {
    allow: [endpoint],
    authToken: null,
    timeoutMs: 1000,
    quotaPerMinute: overrides.quotaPerMinute ?? 100,
    maxPathNodes: 10,
    pushdown: { maxRows: 64, maxChunks: 8 },
    cache: overrides.cache ?? { enabled: true, maxEntries: 2, ttlMs: 10 },
  };
}

function serviceRequest(endpoint: string, suffix = ''): SparqlServiceRequest {
  const base = collectSparqlServices(`SELECT * WHERE { SERVICE <${endpoint}> { ?s ?p ?o } }`)[0]!;
  return suffix === '' ? base : { ...base, query: `${base.query}\n# ${suffix}` };
}

function testWatermark(lsn = 1): { groupId: string; lsn: number; publishedWatermark: number } {
  return { groupId: '1', lsn, publishedWatermark: lsn };
}

test('SERVICE slices replay within the cache TTL and revalidate with If-None-Match', async () => {
  let mode: 'fresh' | 'not-modified' = 'fresh';
  const remote = await startRemote((request) => {
    if (mode === 'not-modified' && request.headers['if-none-match'] === '"cache-v1"') {
      return { status: 304, etag: '"cache-v1"', body: '' };
    }
    return { etag: '"cache-v1"', body: REMOTE_BODY };
  });
  const endpoint = `${remote.url}/sparql`;
  const ts = await start({
    allow: [endpoint],
    timeoutMs: 2000,
    quotaPerMinute: 2,
    cache: { enabled: true, maxEntries: 8, ttlMs: 250 },
  });
  try {
    await seedOntology(ts);
    const text = remoteQuery(remote.url, '?s <urn:remoteName> ?rn');
    const first = resultsOf(await sparql(ts, text));
    assert.equal(remote.requests.length, 1);
    const firstAnchor = (first.anchors as Record<string, unknown>[])[0]!;

    const replayed = resultsOf(await sparql(ts, text));
    assert.deepEqual(replayed.rows, first.rows);
    assert.equal(remote.requests.length, 1);
    assert.deepEqual((replayed.anchors as Record<string, unknown>[])[0], firstAnchor);

    await new Promise((resolve) => setTimeout(resolve, 320));
    mode = 'not-modified';
    const revalidated = resultsOf(await sparql(ts, text));
    assert.equal(remote.requests.length, 2);
    assert.equal(remote.requests[1]!.headers['if-none-match'], '"cache-v1"');
    assert.deepEqual(revalidated.rows, first.rows);
    const revalidatedAnchor = (revalidated.anchors as Record<string, unknown>[])[0]!;
    assert.equal(revalidatedAnchor.fetchLsn, 2);
    assert.equal(revalidatedAnchor.etag, firstAnchor.etag);
    assert.equal(revalidatedAnchor.bodyDigest, firstAnchor.bodyDigest);
    assert.notEqual(revalidatedAnchor.fetchSnapshotDigest, firstAnchor.fetchSnapshotDigest);

    // The revalidated slice is replayed inside its refreshed TTL without using more quota.
    const replay = resultsOf(await sparql(ts, text));
    assert.deepEqual(replay.rows, first.rows);
    assert.equal(remote.requests.length, 2);
    assert.deepEqual((replay.anchors as Record<string, unknown>[])[0], revalidatedAnchor);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('ServiceFederationClient caches slices, revalidates with 304 and reports cache statistics', async () => {
  const remote = await startRemote((request) => {
    if (request.headers['if-none-match'] === '"v1"') {
      return { status: 304, etag: '"v1"', body: '' };
    }
    return { etag: '"v1"', body: REMOTE_BODY };
  });
  const endpoint = `${remote.url}/sparql`;
  const client = new ServiceFederationClient(
    clientConfig(endpoint, { cache: { enabled: true, maxEntries: 4, ttlMs: 10 } }),
  );
  try {
    const request = serviceRequest(endpoint);
    const first = (await client.fetchAll([request], testWatermark(3))).get(request.key)!;
    assert.ok(first.ok);
    assert.equal(remote.requests[0]!.headers['if-none-match'], undefined);
    assert.deepEqual(client.cacheStats(), { ttlHits: 0, revalidations: 0, fetches: 1, evictions: 0, entries: 1 });

    const hit = (await client.fetchAll([request], testWatermark(3))).get(request.key)!;
    assert.deepEqual(hit, first);
    assert.equal(remote.requests.length, 1);
    assert.deepEqual(client.cacheStats(), { ttlHits: 1, revalidations: 0, fetches: 1, evictions: 0, entries: 1 });

    await new Promise((resolve) => setTimeout(resolve, 25));
    const watermark = testWatermark(5);
    const revalidated = (await client.fetchAll([request], watermark)).get(request.key)!;
    assert.ok(revalidated.ok);
    assert.equal(remote.requests.length, 2);
    assert.equal(remote.requests[1]!.headers['if-none-match'], '"v1"');
    assert.equal(revalidated.anchor.etag, '"v1"');
    assert.equal(revalidated.anchor.fetchLsn, 2);
    assert.deepEqual(revalidated.anchor.localWatermark, watermark);
    assert.equal(revalidated.anchor.bodyDigest, first.anchor.bodyDigest);
    assert.notEqual(revalidated.anchor.fetchSnapshotDigest, first.anchor.fetchSnapshotDigest);
    assert.deepEqual(revalidated.bindings, first.bindings);
    assert.deepEqual(client.cacheStats(), { ttlHits: 1, revalidations: 1, fetches: 2, evictions: 0, entries: 1 });
  } finally {
    await remote.close();
  }
});

test('ServiceFederationClient evicts least recently used slices and skips caching when disabled', async () => {
  const remote = await startRemote(() => ({ etag: '"evict"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  try {
    const client = new ServiceFederationClient(
      clientConfig(endpoint, { cache: { enabled: true, maxEntries: 2, ttlMs: 0 } }),
    );
    const first = serviceRequest(endpoint, 'a');
    const second = serviceRequest(endpoint, 'b');
    const third = serviceRequest(endpoint, 'c');
    const watermark = testWatermark();
    assert.ok((await client.fetchAll([first], watermark)).get(first.key)!.ok);
    assert.ok((await client.fetchAll([second], watermark)).get(second.key)!.ok);
    assert.deepEqual(client.cacheStats(), { ttlHits: 0, revalidations: 0, fetches: 2, evictions: 0, entries: 2 });

    // A conditional request answered with 200 refreshes the entry and its recency.
    assert.ok((await client.fetchAll([first], watermark)).get(first.key)!.ok);
    assert.equal(remote.requests[2]!.headers['if-none-match'], '"evict"');
    assert.deepEqual(client.cacheStats(), { ttlHits: 0, revalidations: 0, fetches: 3, evictions: 0, entries: 2 });

    assert.ok((await client.fetchAll([third], watermark)).get(third.key)!.ok);
    assert.deepEqual(client.cacheStats(), { ttlHits: 0, revalidations: 0, fetches: 4, evictions: 1, entries: 2 });
    // The evicted slice must be fetched again instead of being replayed from cache.
    assert.ok((await client.fetchAll([second], watermark)).get(second.key)!.ok);
    assert.equal(remote.requests.length, 5);
    assert.deepEqual(client.cacheStats(), { ttlHits: 0, revalidations: 0, fetches: 5, evictions: 2, entries: 2 });

    const disabled = new ServiceFederationClient(
      clientConfig(endpoint, { cache: { enabled: false, maxEntries: 2, ttlMs: 5000 } }),
    );
    const before = remote.requests.length;
    assert.ok((await disabled.fetchAll([first], watermark)).get(first.key)!.ok);
    assert.ok((await disabled.fetchAll([first], watermark)).get(first.key)!.ok);
    assert.equal(remote.requests.length, before + 2);
    assert.equal(remote.requests.at(-1)!.headers['if-none-match'], undefined);
    assert.deepEqual(disabled.cacheStats(), { ttlHits: 0, revalidations: 0, fetches: 2, evictions: 0, entries: 0 });
  } finally {
    await remote.close();
  }
});

test('ServiceFederationClient rejects uncached or mismatched 304 responses and never caches failures', async () => {
  const uncached = await startRemote(() => ({ status: 304, etag: '"only-304"', body: '' }));
  const uncachedEndpoint = `${uncached.url}/sparql`;
  try {
    const client = new ServiceFederationClient(clientConfig(uncachedEndpoint));
    const request = serviceRequest(uncachedEndpoint);
    const slice = (await client.fetchAll([request], testWatermark())).get(request.key)!;
    assert.equal(slice.ok, false);
    if (slice.ok) assert.fail('expected an uncached 304 to fail');
    assert.equal(slice.error.code, 'FEDERATED_REMOTE_FAILED');
    assert.deepEqual(slice.error.details, { status: 304 });
    assert.deepEqual(client.cacheStats(), { ttlHits: 0, revalidations: 0, fetches: 1, evictions: 0, entries: 0 });
  } finally {
    await uncached.close();
  }

  let mode: 'fresh' | 'mismatch' | 'bare' = 'fresh';
  const changing = await startRemote(() => {
    if (mode === 'fresh') return { etag: '"v1"', body: REMOTE_BODY };
    if (mode === 'mismatch') return { status: 304, etag: '"v2"', body: '' };
    return { status: 304, etag: null, body: '' };
  });
  const changingEndpoint = `${changing.url}/sparql`;
  try {
    const client = new ServiceFederationClient(
      clientConfig(changingEndpoint, { cache: { enabled: true, maxEntries: 4, ttlMs: 10 } }),
    );
    const request = serviceRequest(changingEndpoint);
    const first = (await client.fetchAll([request], testWatermark())).get(request.key)!;
    assert.ok(first.ok);
    await new Promise((resolve) => setTimeout(resolve, 25));
    mode = 'mismatch';
    const slice = (await client.fetchAll([request], testWatermark())).get(request.key)!;
    assert.equal(slice.ok, false);
    if (slice.ok) assert.fail('expected a mismatched 304 ETag to fail');
    assert.equal(slice.error.code, 'BAD_FEDERATED_RESPONSE');
    assert.deepEqual(slice.error.details, { reason: 'etag-mismatch' });
    // The cached entry survives the rejected revalidation.
    assert.deepEqual(client.cacheStats(), { ttlHits: 0, revalidations: 0, fetches: 2, evictions: 0, entries: 1 });

    // A 304 without an ETag header still reuses the cached validator.
    mode = 'bare';
    const bare = (await client.fetchAll([request], testWatermark(2))).get(request.key)!;
    assert.ok(bare.ok);
    assert.equal(bare.anchor.etag, '"v1"');
    assert.equal(bare.anchor.fetchLsn, 2);
    assert.equal(bare.anchor.bodyDigest, first.anchor.bodyDigest);
    assert.deepEqual(client.cacheStats(), { ttlHits: 0, revalidations: 1, fetches: 3, evictions: 0, entries: 1 });
  } finally {
    await changing.close();
  }

  const failing = await startRemote(() => ({ status: 500, body: 'boom' }));
  const failingEndpoint = `${failing.url}/sparql`;
  try {
    const client = new ServiceFederationClient(clientConfig(failingEndpoint));
    const request = serviceRequest(failingEndpoint);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const slice = (await client.fetchAll([request], testWatermark())).get(request.key)!;
      assert.equal(slice.ok, false);
      if (slice.ok) assert.fail('expected a 500 response to fail');
      assert.equal(slice.error.code, 'FEDERATED_REMOTE_FAILED');
    }
    assert.equal(failing.requests.length, 2);
    assert.deepEqual(client.cacheStats(), { ttlHits: 0, revalidations: 0, fetches: 2, evictions: 0, entries: 0 });
  } finally {
    await failing.close();
  }
});

test('ServiceFederationClient TTL hits bypass the outbound quota while distinct slices share it', async () => {
  const remote = await startRemote(() => ({ etag: '"quota"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  try {
    const client = new ServiceFederationClient(
      clientConfig(endpoint, {
        quotaPerMinute: 1,
        cache: { enabled: true, maxEntries: 4, ttlMs: 1000 },
      }),
    );
    const request = serviceRequest(endpoint);
    const watermark = testWatermark();
    assert.ok((await client.fetchAll([request], watermark)).get(request.key)!.ok);
    assert.ok((await client.fetchAll([request], watermark)).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);

    const other = serviceRequest(endpoint, 'other');
    const blocked = (await client.fetchAll([other], watermark)).get(other.key)!;
    assert.equal(blocked.ok, false);
    if (blocked.ok) assert.fail('expected the quota to reject a fresh slice');
    assert.equal(blocked.error.code, 'SERVICE_QUOTA_EXCEEDED');
    assert.equal(remote.requests.length, 1);
    assert.deepEqual(client.cacheStats(), { ttlHits: 1, revalidations: 0, fetches: 1, evictions: 0, entries: 1 });
  } finally {
    await remote.close();
  }
});

test('SERVICE join ordering prefers smaller slices and keeps ties and fallbacks stable', () => {
  const anchor = {
    etag: '"j1"',
    bodyDigest: 'sha256:ja',
    fetchSnapshotDigest: 'sha256:jb',
    fetchLsn: 1,
    localWatermark: { groupId: '1', lsn: 3, publishedWatermark: 3 },
    federated: true as const,
    remoteKnowsLocalWatermark: false as const,
  };
  const subject = { kind: 'iri' as const, iri: 'urn:a' };
  const rowOf = (
    variable: string,
    value: string,
  ): ReadonlyMap<string, import('../src/ontology/index.ts').RdfTerm> => {
    const row = new Map<string, import('../src/ontology/index.ts').RdfTerm>();
    row.set('s', subject);
    row.set(variable, { kind: 'literal', value, datatype: null, language: null });
    return row;
  };
  const local = [
    { subject, predicate: 'urn:p', object: { kind: 'iri' as const, iri: 'urn:o' } },
  ];
  const large: SparqlRemoteSlice = {
    ok: true,
    bindings: ['x1', 'x2', 'x3'].map((value) => rowOf('x', value)),
    anchor,
  };
  const medium: SparqlRemoteSlice = {
    ok: true,
    bindings: ['y1', 'y2'].map((value) => rowOf('y', value)),
    anchor,
  };
  const query =
    'SELECT ?x ?y WHERE { ?s <urn:p> ?o . ' +
    'SERVICE <urn:s1> { ?s <urn:q> ?x } SERVICE <urn:s2> { ?s <urn:r> ?y } }';
  const reordered = evaluateSparql(query, local, {
    maxPathSteps: 10,
    remote: new Map<string, SparqlRemoteSlice>([
      ['service-1', large],
      ['service-2', medium],
    ]),
  });
  assert.deepEqual(reordered.rows, [
    { '?x': 'x1', '?y': 'y1' },
    { '?x': 'x2', '?y': 'y1' },
    { '?x': 'x3', '?y': 'y1' },
    { '?x': 'x1', '?y': 'y2' },
    { '?x': 'x2', '?y': 'y2' },
    { '?x': 'x3', '?y': 'y2' },
  ]);

  const tie = evaluateSparql(
    'SELECT ?x ?y WHERE { ?s <urn:p> ?o . ' +
      'SERVICE <urn:s1> { ?s <urn:q> ?x } SERVICE <urn:s2> { ?s <urn:r> ?y } }',
    local,
    {
      maxPathSteps: 10,
      remote: new Map<string, SparqlRemoteSlice>([
        ['service-1', { ok: true, bindings: [rowOf('x', 'x1')], anchor }],
        ['service-2', { ok: true, bindings: [rowOf('y', 'y1')], anchor }],
      ]),
    },
  );
  assert.deepEqual(tie.rows, [{ '?x': 'x1', '?y': 'y1' }]);

  const fallback = evaluateSparql(
    'SELECT ?x WHERE { ?s <urn:p> ?o . ' +
      'SERVICE <urn:s1> { ?s <urn:q> ?x } SERVICE SILENT <urn:missing> { ?s <urn:r> ?y } }',
    local,
    { maxPathSteps: 10, remote: new Map<string, SparqlRemoteSlice>([['service-1', large]]) },
  );
  assert.deepEqual(fallback.rows, [{ '?x': 'x1' }, { '?x': 'x2' }, { '?x': 'x3' }]);
});

test('SERVICE join ordering scales slice cardinality by endpoint latency risk', () => {
  const anchor = {
    etag: '"risk"',
    bodyDigest: 'sha256:ra',
    fetchSnapshotDigest: 'sha256:rb',
    fetchLsn: 1,
    localWatermark: { groupId: '1', lsn: 3, publishedWatermark: 3 },
    federated: true as const,
    remoteKnowsLocalWatermark: false as const,
  };
  const subject = { kind: 'iri' as const, iri: 'urn:a' };
  const rowOf = (variable: string, value: string): ReadonlyMap<string, import('../src/ontology/index.ts').RdfTerm> => {
    const row = new Map<string, import('../src/ontology/index.ts').RdfTerm>();
    row.set('s', subject);
    row.set(variable, { kind: 'literal', value, datatype: null, language: null });
    return row;
  };
  const local = [
    { subject, predicate: 'urn:p', object: { kind: 'iri' as const, iri: 'urn:o' } },
  ];
  const one = (variable: string): SparqlRemoteSlice => ({
    ok: true,
    bindings: [rowOf(variable, variable)],
    anchor,
  });
  const query =
    'SELECT ?x ?y WHERE { ?s <urn:p> ?o . ' +
    'SERVICE <urn:s1> { ?s <urn:q> ?x } SERVICE <urn:s2> { ?s <urn:r> ?y } }';
  const remote = new Map<string, SparqlRemoteSlice>([
    ['service-1', one('x')],
    ['service-2', one('y')],
  ]);
  const order = (risk?: (endpointIri: string) => number | undefined): string[] => {
    const keys: string[] = [];
    evaluateSparql(query, local, {
      maxPathSteps: 10,
      remote,
      ...(risk === undefined ? {} : { serviceRisk: risk }),
      seedServices: (key) => {
        keys.push(key);
      },
    });
    return keys;
  };
  assert.deepEqual(order(), ['service-1', 'service-2']);
  assert.deepEqual(
    order((iri) => (iri === 'urn:s1' ? 0.8 : 0.1)),
    ['service-2', 'service-1'],
  );
  assert.deepEqual(order(() => 0.5), ['service-1', 'service-2']);
  const noisyRemote = new Map<string, SparqlRemoteSlice>([
    ['service-1', one('x')],
    [
      'service-2',
      {
        ok: true,
        bindings: [rowOf('y', 'y1'), rowOf('y', 'y2')],
        anchor,
      },
    ],
  ]);
  const noisyKeys: string[] = [];
  evaluateSparql(query, local, {
    maxPathSteps: 10,
    remote: noisyRemote,
    seedServices: (key) => {
      noisyKeys.push(key);
    },
  });
  assert.deepEqual(noisyKeys, ['service-1', 'service-2']);
  const edgeKeys: string[] = [];
  evaluateSparql(query, local, {
    maxPathSteps: 10,
    remote: noisyRemote,
    serviceRisk: (iri) => (iri === 'urn:s1' ? Number.NaN : 0),
    seedServices: (key) => {
      edgeKeys.push(key);
    },
  });
  assert.deepEqual(edgeKeys, ['service-1', 'service-2']);
});
