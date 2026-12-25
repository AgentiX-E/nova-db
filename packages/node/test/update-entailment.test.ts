import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QueryEntailmentRegime } from '@agentix-e/novadb-specs';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  resolveSparqlUpdateRequest,
  type SparqlProtocolRequest,
} from '../src/http/sparql-protocol.ts';
import {
  RDF_NTRIPLES_MEDIA_TYPE,
  applySparqlUpdate,
  parseNTriples,
  type RdfTriple,
} from '../src/ontology/index.ts';

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const RDFS_SUBCLASS = 'http://www.w3.org/2000/01/rdf-schema#subClassOf';
const OWL_EQUIVALENT = 'http://www.w3.org/2002/07/owl#equivalentClass';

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

async function startNova(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-update-entailment-'));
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

function updateRequest(
  url: string,
  contentType: string,
  body: unknown,
  method = 'POST',
): SparqlProtocolRequest {
  return { method, url: new URL(url), contentType, body };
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
    (triple) => triple.subject.kind === 'iri' && triple.subject.iri === subject && triple.predicate === 'urn:status',
  );
  return found === undefined || found.object.kind !== 'literal' ? null : String(found.object.value);
}

test('resolveSparqlUpdateRequest accepts entailment on direct and form updates and rejects conflicts', () => {
  const body = Buffer.from('INSERT DATA { <urn:s> <urn:p> <urn:o> }', 'utf8');
  const plain = resolveSparqlUpdateRequest(
    updateRequest('http://localhost/sparql', 'application/sparql-update', body),
  );
  assert.equal(plain.entailment, undefined);

  const direct = resolveSparqlUpdateRequest(
    updateRequest('http://localhost/sparql?entailment=rdfs', 'application/sparql-update', body),
  );
  assert.equal(direct.entailment, 'rdfs');

  const owl = resolveSparqlUpdateRequest(
    updateRequest('http://localhost/sparql?entailment=owl-direct', 'application/sparql-update', body),
  );
  assert.equal(owl.entailment, 'owl-direct');

  for (const url of [
    'http://localhost/sparql?entailment=bogus',
    'http://localhost/sparql?entailment=rdfs&entailment=rl',
  ]) {
    expectNovaError(
      () => resolveSparqlUpdateRequest(updateRequest(url, 'application/sparql-update', body)),
      'E_VALIDATION_FAILED',
      400,
    );
  }

  const formBody = { update: 'INSERT DATA { <urn:s> <urn:p> <urn:o> }', entailment: 'rl' };
  const form = resolveSparqlUpdateRequest(
    updateRequest('http://localhost/sparql', 'application/x-www-form-urlencoded', formBody),
  );
  assert.equal(form.entailment, 'rl');

  const formPlain = resolveSparqlUpdateRequest(
    updateRequest('http://localhost/sparql', 'application/x-www-form-urlencoded', {
      update: 'INSERT DATA { <urn:s> <urn:p> <urn:o> }',
    }),
  );
  assert.equal(formPlain.entailment, undefined);

  expectNovaError(
    () =>
      resolveSparqlUpdateRequest(
        updateRequest(
          'http://localhost/sparql?entailment=rdfs',
          'application/x-www-form-urlencoded',
          formBody,
        ),
      ),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () =>
      resolveSparqlUpdateRequest(
        updateRequest('http://localhost/sparql', 'application/x-www-form-urlencoded', {
          update: 'INSERT DATA { <urn:s> <urn:p> <urn:o> }',
          entailment: 7,
        }),
      ),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () =>
      resolveSparqlUpdateRequest(
        updateRequest('http://localhost/sparql', 'application/x-www-form-urlencoded', {
          update: 'INSERT DATA { <urn:s> <urn:p> <urn:o> }',
          entailment: 'unknown',
        }),
      ),
    'E_VALIDATION_FAILED',
    400,
  );
});

test('applySparqlUpdate materializes RDFS and RL closure over default, WITH and USING datasets', () => {
  const text = [
    'PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>',
    'DELETE { ?x <urn:status> ?old }',
    'INSERT { ?x <urn:status> "agent" }',
    'WHERE { ?x a <urn:Agent> . ?x <urn:status> ?old }',
  ].join(' ');
  const dataset = {
    defaultGraph: parseNTriples(
      `<urn:a> <${RDF_TYPE}> <urn:Person> . <urn:Person> <${RDFS_SUBCLASS}> <urn:Agent> . <urn:a> <urn:status> "new" .`,
    ),
    namedGraphs: new Map<string, readonly RdfTriple[]>(),
  };
  const rdfs = applySparqlUpdate(text, dataset, { entailment: 'rdfs' });
  assert.equal(statusOf(rdfs.defaultGraph, 'urn:a'), 'agent');
  const simple = applySparqlUpdate(text, dataset, { entailment: 'none' });
  assert.equal(statusOf(simple.defaultGraph, 'urn:a'), 'new');

  const rlData = {
    defaultGraph: parseNTriples(
      `<urn:b> <${RDF_TYPE}> <urn:Person> . <urn:Person> <${OWL_EQUIVALENT}> <urn:Agent> . <urn:b> <urn:status> "new" .`,
    ),
    namedGraphs: new Map<string, readonly RdfTriple[]>(),
  };
  assert.equal(statusOf(applySparqlUpdate(text, rlData, { entailment: 'rdfs' }).defaultGraph, 'urn:b'), 'new');
  assert.equal(statusOf(applySparqlUpdate(text, rlData, { entailment: 'rl' }).defaultGraph, 'urn:b'), 'agent');

  const graphTriples = parseNTriples(
    `<urn:c> <${RDF_TYPE}> <urn:Person> . <urn:Person> <${RDFS_SUBCLASS}> <urn:Agent> . <urn:c> <urn:status> "new" .`,
  );
  const withUpdate = [
    'WITH <urn:g>',
    'DELETE { ?x <urn:status> ?old }',
    'INSERT { ?x <urn:status> "agent" }',
    'WHERE { ?x a <urn:Agent> . ?x <urn:status> ?old }',
  ].join(' ');
  const withResult = applySparqlUpdate(
    withUpdate,
    { defaultGraph: [], namedGraphs: new Map([['urn:g', graphTriples]]) },
    { entailment: 'rdfs' },
  );
  assert.equal(statusOf(withResult.namedGraphs.get('urn:g') ?? [], 'urn:c'), 'agent');

  const usingProtocol = applySparqlUpdate(
    [
      'DELETE { ?x <urn:status> ?old }',
      'INSERT { ?x <urn:status> "agent" }',
      'WHERE { ?x a <urn:Agent> . ?x <urn:status> ?old }',
    ].join(' '),
    { defaultGraph: [], namedGraphs: new Map([['urn:u', graphTriples]]) },
    { entailment: 'rdfs', using: { defaultGraphUris: ['urn:u'], namedGraphUris: [] } },
  );
  assert.equal(statusOf(usingProtocol.defaultGraph, 'urn:c'), 'agent');

  const usingRemote = applySparqlUpdate(
    [
      'DELETE { ?x <urn:status> ?old }',
      'INSERT { ?x <urn:status> "agent" }',
      'USING <urn:remote>',
      'WHERE { ?x a <urn:Agent> . ?x <urn:status> ?old }',
    ].join(' '),
    { defaultGraph: [], namedGraphs: new Map() },
    { entailment: 'rdfs', usingGraphs: new Map([['urn:remote', graphTriples]]) },
  );
  assert.equal(statusOf(usingRemote.defaultGraph, 'urn:c'), 'agent');

  expectNovaError(
    () => applySparqlUpdate(text, dataset, { entailment: 'owl-direct' }),
    'E_SEMANTIC_UNSUPPORTED',
    422,
  );
  expectNovaError(
    () => applySparqlUpdate(text, dataset, { entailment: 'owl-rdf-based' }),
    'E_SEMANTIC_UNSUPPORTED',
    422,
  );
  expectNovaError(
    () => applySparqlUpdate(text, dataset, { entailment: 'bogus' as QueryEntailmentRegime }),
    'E_VALIDATION_FAILED',
    400,
  );
});

test('HTTP SPARQL Update applies entailment regimes, echoes headers and keeps rollback atomic', async () => {
  const ts = await startNova();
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
    const updateText =
      'DELETE { ?x <urn:status> ?old } INSERT { ?x <urn:status> "agent" } WHERE { ?x a <urn:Agent> . ?x <urn:status> ?old }';

    const noEntailment = await request(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/sparql-update' },
      updateText,
    );
    assert.equal(noEntailment.status, 204, noEntailment.text);
    assert.equal(noEntailment.headers.get('x-nova-entailment'), null);
    const graphAfterNone = await request(ts.base, 'GET', '/sparql/graph?default', {
      accept: RDF_NTRIPLES_MEDIA_TYPE,
    });
    assert.equal(statusOf(parseNTriples(graphAfterNone.text), 'urn:a'), 'new');

    const rdfs = await request(
      ts.base,
      'POST',
      '/sparql?entailment=rdfs',
      { 'content-type': 'application/sparql-update' },
      updateText,
    );
    assert.equal(rdfs.status, 204, rdfs.text);
    assert.equal(rdfs.headers.get('x-nova-entailment'), 'rdfs');
    const graphAfterRdfs = await request(ts.base, 'GET', '/sparql/graph?default', {
      accept: RDF_NTRIPLES_MEDIA_TYPE,
    });
    assert.equal(statusOf(parseNTriples(graphAfterRdfs.text), 'urn:a'), 'agent');
    assert.equal(statusOf(parseNTriples(graphAfterRdfs.text), 'urn:z'), 'z');

    const form = await request(
      ts.base,
      'POST',
      '/sparql',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({
        update:
          'INSERT { <urn:agent> <urn:status> "inserted" } WHERE { <urn:a> <urn:status> ?s }',
        entailment: 'rl',
      }).toString(),
    );
    assert.equal(form.status, 204, form.text);
    assert.equal(form.headers.get('x-nova-entailment'), 'rl');

    const beforeFailure = await request(ts.base, 'GET', '/sparql/graph?default', {
      accept: RDF_NTRIPLES_MEDIA_TYPE,
    });
    const appliedBefore = ts.server.engine.lsn;
    const owlFailure = await request(
      ts.base,
      'POST',
      '/sparql?entailment=owl-direct',
      { 'content-type': 'application/sparql-update' },
      'INSERT { <urn:never> <urn:status> "x" } WHERE { <urn:a> <urn:status> ?s }',
    );
    assert.equal(owlFailure.status, 422, owlFailure.text);
    assert.equal(owlFailure.json!['code'], 'E_SEMANTIC_UNSUPPORTED');
    assert.equal(ts.server.engine.lsn, appliedBefore);
    const afterFailure = await request(ts.base, 'GET', '/sparql/graph?default', {
      accept: RDF_NTRIPLES_MEDIA_TYPE,
    });
    assert.deepEqual(
      tripleText(parseNTriples(afterFailure.text)),
      tripleText(parseNTriples(beforeFailure.text)),
    );

    for (const bad of [
      await request(
        ts.base,
        'POST',
        '/sparql?entailment=bogus',
        { 'content-type': 'application/sparql-update' },
        updateText,
      ),
      await request(
        ts.base,
        'POST',
        '/sparql?entailment=rdfs',
        { 'content-type': 'application/x-www-form-urlencoded' },
        new URLSearchParams({ update: updateText }).toString(),
      ),
    ]) {
      assert.equal(bad.status, 400, bad.text);
      assert.equal(bad.json!['code'], 'E_VALIDATION_FAILED');
    }
  } finally {
    await ts.close();
  }
});
