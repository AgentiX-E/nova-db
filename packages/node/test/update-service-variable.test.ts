import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { Engine } from '../src/store/engine.ts';
import {
  applySparqlUpdate,
  parseNTriples,
  serviceSliceKey,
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
  const dir = mkdtempSync(join(tmpdir(), 'novadb-update-service-variable-'));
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

async function postUpdate(
  ts: TestServer,
  text: string,
  extra: Readonly<Record<string, string>> = {},
): Promise<HttpResult> {
  return request(
    ts.base,
    'POST',
    '/sparql',
    { 'content-type': 'application/sparql-update', ...extra },
    text,
  );
}

async function ask(ts: TestServer, text: string): Promise<boolean> {
  const response = await request(
    ts.base,
    'POST',
    '/queries',
    { 'content-type': 'application/json' },
    JSON.stringify({ lang: 'sparql', text }),
  );
  assert.equal(response.status, 200, response.text);
  const results = response.json!['results'] as Record<string, unknown>;
  const rows = results['rows'] as { boolean: boolean }[];
  return rows[0]!.boolean;
}

async function select(ts: TestServer, text: string): Promise<Record<string, unknown>[]> {
  const response = await request(
    ts.base,
    'POST',
    '/queries',
    { 'content-type': 'application/json' },
    JSON.stringify({ lang: 'sparql', text }),
  );
  assert.equal(response.status, 200, response.text);
  return (response.json!['results'] as Record<string, unknown>)['rows'] as Record<string, unknown>[];
}

function tripleSummary(triples: readonly RdfTriple[]): string[] {
  return triples.map((triple) => {
    const subject = triple.subject.kind === 'iri' ? triple.subject.iri : `_:${triple.subject.label}`;
    const object =
      triple.object.kind === 'iri'
        ? triple.object.iri
        : triple.object.kind === 'literal'
          ? triple.object.value
          : `_:${triple.object.label}`;
    return `${subject} <${triple.predicate}> ${object}`;
  });
}

test('update variable SERVICE probes endpoints and joins bound slices', () => {
  const serviceUrl = 'https://data.example/sparql';
  const text =
    'INSERT { ?s <urn:out> ?label } WHERE { ?s <urn:svc> ?ep . SERVICE ?ep { ?s <urn:label> ?label } }';
  const initial = {
    defaultGraph: parseNTriples(
      `<urn:alice> <urn:svc> <${serviceUrl}> .\n<urn:bob> <urn:svc> <${serviceUrl}> .\n`,
    ),
    namedGraphs: new Map<string, readonly RdfTriple[]>(),
  };
  const probed: [string, string][] = [];
  const probe = applySparqlUpdate(text, initial, {
    probeServices: (key, iri) => probed.push([key, iri]),
  });
  assert.deepEqual(
    [...new Set(probed.map(([key, iri]) => `${key}\u0000${iri}`))],
    [`service-1\u0000${serviceUrl}`],
  );
  assert.deepEqual(
    tripleSummary(probe.defaultGraph).sort(),
    tripleSummary(initial.defaultGraph).sort(),
  );

  const sliceKey = serviceSliceKey('service-1', serviceUrl);
  const okSlice: SparqlRemoteSlice = {
    ok: true,
    bindings: [
      new Map([
        ['s', { kind: 'iri' as const, iri: 'urn:alice' }],
        ['label', { kind: 'literal' as const, value: 'Alice', datatype: null, language: null }],
      ]),
      new Map([
        ['s', { kind: 'iri' as const, iri: 'urn:bob' }],
        ['label', { kind: 'literal' as const, value: 'Bob', datatype: null, language: null }],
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
  const result = applySparqlUpdate(text, initial, {
    remote: new Map([[sliceKey, okSlice]]),
  });
  assert.deepEqual(
    tripleSummary(result.defaultGraph).filter((triple) => triple.includes('<urn:out>')).sort(),
    ['urn:alice <urn:out> Alice', 'urn:bob <urn:out> Bob'],
  );
  const failedSlice: SparqlRemoteSlice = {
    ok: false,
    error: { code: 'FEDERATED_REMOTE_FAILED', message: 'remote down', details: { status: 500 } },
  };
  assert.throws(
    () =>
      applySparqlUpdate(text, initial, {
        remote: new Map([[sliceKey, failedSlice]]),
      }),
    { code: 'FEDERATED_REMOTE_FAILED' },
  );
  const silent = applySparqlUpdate(
    'INSERT { ?s <urn:out> "yes" } WHERE { ?s <urn:svc> ?ep . SERVICE SILENT ?ep { ?s <urn:label> ?label } }',
    initial,
    { remote: new Map([[sliceKey, failedSlice]]) },
  );
  assert.deepEqual(
    tripleSummary(silent.defaultGraph).filter((triple) => triple.includes('<urn:out>')).sort(),
    ['urn:alice <urn:out> yes', 'urn:bob <urn:out> yes'],
  );
});

test('update-time variable SERVICE discovers endpoints after earlier modifications over HTTP', async () => {
  const remote = await startRemote(() => ({ etag: '"remote-1"' }));
  const serviceUrl = `${remote.url}/sparql`;
  const ts = await startNova({ allow: [serviceUrl], timeoutMs: 2000, quotaPerMinute: 10 });
  try {
    const seed = await postUpdate(
      ts,
      `INSERT DATA { <urn:alice> <urn:svc> <${serviceUrl}> . }`,
    );
    assert.equal(seed.status, 204, seed.text);

    const update = await postUpdate(
      ts,
      [
        'PREFIX ex: <urn:>',
        `INSERT DATA { ex:bob ex:svc <${serviceUrl}> }`,
        ';',
        'INSERT { ?s ex:mirror ?label }',
        'WHERE { ?s ex:svc ?ep . SERVICE ?ep { ?s ex:label ?label } }',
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

    assert.deepEqual(
      await select(ts, 'SELECT ?s ?label WHERE { ?s <urn:mirror> ?label } ORDER BY ?s'),
      [
        { '?s': '<urn:alice>', '?label': 'Alice' },
        { '?s': '<urn:bob>', '?label': 'Bob' },
      ],
    );
    assert.equal(await ask(ts, 'ASK { <urn:carol> <urn:mirror> "Carol" }'), false);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('update-time variable SERVICE discovers chained endpoints across fixed-point rounds', async () => {
  const remote = await startRemote((request) => {
    const host = String(request.headers.host);
    if (request.url === '/a') {
      return {
        etag: '"a"',
        body: JSON.stringify({
          head: { vars: ['s', 'nextEp'] },
          results: {
            bindings: [
              {
                s: { type: 'uri', value: 'urn:alice' },
                nextEp: { type: 'uri', value: `http://${host}/b` },
              },
            ],
          },
        }),
      };
    }
    return {
      etag: '"b"',
      body: JSON.stringify({
        head: { vars: ['s', 'label'] },
        results: {
          bindings: [
            { s: { type: 'uri', value: 'urn:alice' }, label: { type: 'literal', value: 'Alice' } },
          ],
        },
      }),
    };
  });
  const first = `${remote.url}/a`;
  const second = `${remote.url}/b`;
  const ts = await startNova({ allow: [first, second], timeoutMs: 2000, quotaPerMinute: 10 });
  try {
    const seed = await postUpdate(ts, `INSERT DATA { <urn:alice> <urn:svc> <${first}> . }`);
    assert.equal(seed.status, 204, seed.text);
    const update = await postUpdate(
      ts,
      [
        'INSERT { ?s <urn:out> ?label }',
        'WHERE {',
        '  ?s <urn:svc> ?ep .',
        '  SERVICE ?ep { ?s <urn:next> ?nextEp }',
        '  SERVICE ?nextEp { ?s <urn:label> ?label }',
        '}',
      ].join(' '),
    );
    assert.equal(update.status, 204, update.text);
    assert.deepEqual(
      remote.requests.map((request) => request.url),
      ['/a', '/b'],
    );
    assert.equal(remote.requests[1]!.body.includes('VALUES'), false);
    assert.deepEqual(
      await select(ts, 'SELECT ?s ?label WHERE { ?s <urn:out> ?label }'),
      [{ '?s': '<urn:alice>', '?label': 'Alice' }],
    );
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('update-time variable SERVICE keeps atomic rollback, SILENT identity and allowlist refusals', async () => {
  const remote = await startRemote(() => ({ status: 500, body: 'boom' }));
  const serviceUrl = `${remote.url}/sparql`;
  const badUrl = `${remote.url}/other`;
  const ts = await startNova({ allow: [serviceUrl], timeoutMs: 2000, quotaPerMinute: 10 });
  try {
    const seed = await postUpdate(
      ts,
      `INSERT DATA { <urn:alice> <urn:svc> <${serviceUrl}> . <urn:base> <urn:p> "v" . }`,
    );
    assert.equal(seed.status, 204, seed.text);

    const failed = await postUpdate(
      ts,
      'INSERT { <urn:bad> <urn:p> "x" } WHERE { ?s <urn:svc> ?ep . SERVICE ?ep { ?s <urn:label> ?label } }',
    );
    assert.equal(failed.status, 503, failed.text);
    assert.equal(failed.json!['code'], 'FEDERATED_REMOTE_FAILED');
    assert.equal(await ask(ts, 'ASK { <urn:bad> <urn:p> "x" }'), false);
    assert.equal(await ask(ts, 'ASK { <urn:base> <urn:p> "v" }'), true);
    assert.equal(remote.requests.length, 1);

    const silent = await postUpdate(
      ts,
      'INSERT { <urn:mark> <urn:seen> "yes" } WHERE { ?s <urn:svc> ?ep . SERVICE SILENT ?ep { ?s <urn:label> ?label } }',
    );
    assert.equal(silent.status, 204, silent.text);
    assert.equal(await ask(ts, 'ASK { <urn:mark> <urn:seen> "yes" }'), true);
    assert.equal(remote.requests.length, 2);

    remote.setHandler(() => ({ etag: '"remote-2"' }));
    const badSeed = await postUpdate(
      ts,
      `INSERT DATA { <urn:badep> <urn:svc> <${badUrl}> . }`,
    );
    assert.equal(badSeed.status, 204, badSeed.text);
    const requestsBefore = remote.requests.length;
    const denied = await postUpdate(
      ts,
      'INSERT { <urn:denied> <urn:p> "x" } WHERE { ?s <urn:svc> ?ep . SERVICE ?ep { ?s <urn:label> ?label } }',
    );
    assert.equal(denied.status, 422, denied.text);
    assert.equal(denied.json!['code'], 'SERVICE_IRI_NOT_ALLOWED');
    assert.equal(remote.requests.filter((entry) => entry.url === '/other').length, 0);
    assert.equal(remote.requests.length, requestsBefore + 1);
    assert.equal(await ask(ts, 'ASK { <urn:denied> <urn:p> "x" }'), false);
    assert.equal(await ask(ts, 'ASK { <urn:base> <urn:p> "v" }'), true);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('applyOntologyUpdate without a service resolver fails closed for a bound variable endpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-update-variable-engine-'));
  const engine = Engine.open({
    dataDir: dir,
    fsync: false,
    limits: { maxItemBytes: 1024, maxBatchItems: 10, defaultPageSize: 10, maxPageSize: 50 },
  });
  try {
    const serviceUrl = 'https://data.example/sparql';
    await engine.applyOntologyUpdate(
      'default',
      `INSERT DATA { <urn:alice> <urn:svc> <${serviceUrl}> . }`,
    );
    const lsn = engine.lsn;
    await assert.rejects(
      engine.applyOntologyUpdate(
        'default',
        'INSERT { <urn:out> <urn:p> "x" } WHERE { ?s <urn:svc> ?ep . SERVICE ?ep { ?s <urn:label> ?o } }',
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        const coded = error as Error & { code?: string; context?: Record<string, unknown> };
        assert.equal(coded.code, 'SERVICE_IRI_NOT_ALLOWED');
        assert.equal(coded.context?.['allowKey'], serviceUrl);
        assert.equal(coded.context?.['iri'], serviceUrl);
        assert.equal(coded.context?.['degraded'], false);
        return true;
      },
    );
    assert.equal(engine.lsn, lsn);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
