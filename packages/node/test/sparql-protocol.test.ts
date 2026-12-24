import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { NovaError } from '../src/errors.ts';
import {
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  SPARQL_RESULTS_JSON_MEDIA_TYPE,
  SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE,
  SPARQL_RESULTS_TSV_MEDIA_TYPE,
  formatNTriplesGraph,
  formatSparqlResultsJson,
  formatSparqlResultsTsv,
  type RdfTerm,
  type RdfTriple,
  type SparqlAskResult,
  type SparqlSelectResult,
} from '../src/ontology/index.ts';
import {
  SPARQL_PROTOCOL_ROUTE,
  SPARQL_PROTOCOL_ROUTE_HEADER,
  isSparqlProtocolPath,
  rejectGraphStoreWrite,
  renderGraphStoreGraph,
  renderSparqlResult,
  resolveGraphStoreTarget,
  resolveSparqlQueryRequest,
} from '../src/http/sparql-protocol.ts';

const XSD = 'http://www.w3.org/2001/XMLSchema#';

function iri(value: string): RdfTerm {
  return { kind: 'iri', iri: value };
}

function literal(value: string, options: { datatype?: string; language?: string } = {}): RdfTerm {
  return {
    kind: 'literal',
    value,
    datatype: options.datatype ?? null,
    language: options.language ?? null,
  };
}

function xsd(local: string): string {
  return `${XSD}${local}`;
}

function triple(subject: string, predicate: string, object: RdfTerm): RdfTriple {
  return { subject: { kind: 'iri', iri: subject }, predicate, object };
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

test('formatSparqlResultsJson renders typed terms, omits unbound cells and answers ASK', () => {
  const select: SparqlSelectResult = {
    kind: 'select',
    variables: ['s', 'o', 'n', 'missing'],
    rows: [
      [
        iri('urn:a'),
        literal('plain'),
        literal('hola', { language: 'es' }),
        undefined,
      ],
      [
        { kind: 'bnode', label: 'b1' },
        literal('30', { datatype: xsd('integer') }),
        literal('',
          { language: 'en' }),
        undefined,
      ],
    ],
  };
  const parsed = JSON.parse(formatSparqlResultsJson(select)) as {
    head: { vars: string[] };
    results: { bindings: Record<string, Record<string, string>>[] };
  };
  assert.deepEqual(parsed.head, { vars: ['s', 'o', 'n', 'missing'] });
  assert.deepEqual(parsed.results.bindings[0], {
    s: { type: 'uri', value: 'urn:a' },
    o: { type: 'literal', value: 'plain' },
    n: { type: 'literal', value: 'hola', 'xml:lang': 'es' },
  });
  assert.deepEqual(parsed.results.bindings[1], {
    s: { type: 'bnode', value: 'b1' },
    o: { type: 'literal', value: '30', datatype: xsd('integer') },
    n: { type: 'literal', value: '', 'xml:lang': 'en' },
  });
  assert.equal('missing' in parsed.results.bindings[0]!, false);

  const yes: SparqlAskResult = { kind: 'ask', boolean: true };
  assert.equal(formatSparqlResultsJson(yes), '{"head":{},"boolean":true}');
  assert.equal(formatSparqlResultsJson({ kind: 'ask', boolean: false }), '{"head":{},"boolean":false}');
});

test('formatSparqlResultsTsv writes headers, escapes literals and leaves unbound cells empty', () => {
  const result: SparqlSelectResult = {
    kind: 'select',
    variables: ['s', 'o', 'u'],
    rows: [
      [iri('urn:a'), literal('line\tbreak "q" \\ end'), undefined],
      [
        { kind: 'bnode', label: 'b1' },
        literal('30', { datatype: xsd('integer') }),
        literal('bonjour', { language: 'fr' }),
      ],
    ],
  };
  const expected = [
    '?s\t?o\t?u',
    '<urn:a>\t"line\\tbreak \\"q\\" \\\\ end"\t',
    `_:b1\t"30"^^<${xsd('integer')}>\t"bonjour"@fr`,
    '',
  ].join('\n');
  assert.equal(formatSparqlResultsTsv(result), expected);
});

test('formatNTriplesGraph deduplicates, sorts and emits empty graphs as empty text', () => {
  const triples: RdfTriple[] = [
    triple('urn:b', 'urn:p', literal('two')),
    triple('urn:a', 'urn:p', iri('urn:c')),
    triple('urn:b', 'urn:p', literal('two')),
  ];
  assert.equal(
    formatNTriplesGraph(triples),
    '<urn:a> <urn:p> <urn:c> .\n<urn:b> <urn:p> "two" .\n',
  );
  assert.equal(formatNTriplesGraph([]), '');
});

test('renderSparqlResult negotiates select, ask and graph representations', () => {
  const select: SparqlSelectResult = {
    kind: 'select',
    variables: ['s'],
    rows: [[iri('urn:a')]],
  };
  const ask: SparqlAskResult = { kind: 'ask', boolean: true };
  const graph = {
    kind: 'graph' as const,
    triples: [triple('urn:a', 'urn:p', literal('x'))],
  };

  const jsonDefault = renderSparqlResult(select, undefined);
  assert.equal(jsonDefault.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(jsonDefault.headers[SPARQL_PROTOCOL_ROUTE_HEADER], SPARQL_PROTOCOL_ROUTE);
  assert.equal(jsonDefault.headers['vary'], 'accept');
  assert.equal(jsonDefault.body, formatSparqlResultsJson(select));

  assert.equal(renderSparqlResult(select, '   ').contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  const tsv = renderSparqlResult(select, SPARQL_RESULTS_TSV_MEDIA_TYPE);
  assert.equal(tsv.contentType, `${SPARQL_RESULTS_TSV_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(tsv.body, formatSparqlResultsTsv(select));

  const legacyTsv = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.4, ${SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE};q=0.9`,
  );
  assert.equal(legacyTsv.contentType, `${SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE}; charset=utf-8`);

  // An extension parameter without a value and an unknown parameter are ignored.
  const withParams = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};level=1;flag;q=0.3, ${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.8`,
  );
  assert.equal(withParams.contentType, `${SPARQL_RESULTS_TSV_MEDIA_TYPE}; charset=utf-8`);

  // More specific ranges decide acceptability: an exact q=0 excludes JSON.
  const exactZero = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0, */*;q=0.5`,
  );
  assert.equal(exactZero.contentType, `${SPARQL_RESULTS_TSV_MEDIA_TYPE}; charset=utf-8`);

  // A type wildcard matches JSON before the server tries TSV.
  assert.equal(renderSparqlResult(select, 'application/*').contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(renderSparqlResult(select, 'text/*').contentType, `${SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(renderSparqlResult(select, '*/*').contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  // Equal quality and specificity keep the earliest client range.
  const earliest = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.8, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.8`,
  );
  assert.equal(earliest.contentType, `${SPARQL_RESULTS_TSV_MEDIA_TYPE}; charset=utf-8`);

  // Duplicate matching ranges of equal specificity pick the higher quality one.
  const duplicateRanges = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.2, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.7, ${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.5`,
  );
  assert.equal(duplicateRanges.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  // A later duplicate range with lower quality never overrides a higher one.
  const lowerDuplicate = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.8, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.2, ${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.5`,
  );
  assert.equal(lowerDuplicate.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  // Duplicate matching ranges of equal quality pick the earlier range.
  const duplicateEqual = renderSparqlResult(
    select,
    `*/*;q=0.4, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.4`,
  );
  assert.equal(duplicateEqual.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  // A later duplicate range with identical quality and specificity does not replace the first.
  const duplicateLater = renderSparqlResult(
    select,
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.5, ${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0.5, ${SPARQL_RESULTS_TSV_MEDIA_TYPE};q=0.5`,
  );
  assert.equal(duplicateLater.contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);

  for (const accept of [
    'text/html',
    'not-a-range',
    'text/ta b',
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=2`,
    '*/json',
    `${SPARQL_RESULTS_JSON_MEDIA_TYPE};q=0`,
    'application/*;q=0, text/*;q=0',
  ]) {
    expectNovaError(() => renderSparqlResult(select, accept), 'SPARQL_NOT_ACCEPTABLE', 406);
  }

  assert.equal(renderSparqlResult(ask, undefined).body, '{"head":{},"boolean":true}');
  assert.equal(renderSparqlResult(ask, 'application/*').contentType, `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);
  expectNovaError(
    () => renderSparqlResult(ask, SPARQL_RESULTS_TSV_MEDIA_TYPE),
    'SPARQL_NOT_ACCEPTABLE',
    406,
  );

  const ntriples = renderSparqlResult(graph, undefined);
  assert.equal(ntriples.contentType, `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(ntriples.body, '<urn:a> <urn:p> "x" .\n');
  const turtle = renderSparqlResult(graph, `${RDF_TURTLE_MEDIA_TYPE};q=0.9`);
  assert.equal(turtle.contentType, `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
  expectNovaError(
    () => renderSparqlResult(graph, SPARQL_RESULTS_JSON_MEDIA_TYPE),
    'SPARQL_NOT_ACCEPTABLE',
    406,
  );

  const storeDefault = renderGraphStoreGraph(graph.triples, undefined);
  assert.equal(storeDefault.contentType, `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
  assert.equal(storeDefault.headers[SPARQL_PROTOCOL_ROUTE_HEADER], SPARQL_PROTOCOL_ROUTE);
  const storeTurtle = renderGraphStoreGraph(graph.triples, RDF_TURTLE_MEDIA_TYPE);
  assert.equal(storeTurtle.contentType, `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
  expectNovaError(
    () => renderGraphStoreGraph(graph.triples, 'text/html'),
    'SPARQL_NOT_ACCEPTABLE',
    406,
  );
});

test('resolveSparqlQueryRequest normalizes query channels and refuses update channels', () => {
  const select = 'SELECT * WHERE { ?s ?p ?o }';

  assert.equal(
    resolveSparqlQueryRequest({
      method: 'GET',
      url: new URL(`http://h/sparql?query=${encodeURIComponent(select)}`),
      contentType: undefined,
      body: undefined,
    }),
    select,
  );
  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'GET',
        url: new URL('http://h/sparql'),
        contentType: undefined,
        body: undefined,
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'GET',
        url: new URL('http://h/sparql?query=%20%20'),
        contentType: undefined,
        body: undefined,
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'GET',
        url: new URL('http://h/sparql?limit=1'),
        contentType: undefined,
        body: undefined,
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  for (const parameter of ['default-graph-uri', 'named-graph-uri']) {
    const error = expectNovaError(
      () =>
        resolveSparqlQueryRequest({
          method: 'GET',
          url: new URL(`http://h/sparql?query=x&${parameter}=urn:g`),
          contentType: undefined,
          body: undefined,
        }),
      'E_SEMANTIC_UNSUPPORTED',
      422,
    );
    assert.deepEqual(error.context, {
      feature: 'PROTOCOL_DATASET_PARAMS',
      parameter,
    });
  }
  const updateParameter = expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'GET',
        url: new URL('http://h/sparql?update=INSERT%20DATA%20%7B%7D'),
        contentType: undefined,
        body: undefined,
      }),
    'WRITE_STATEMENT_REJECTED',
    422,
  );
  assert.deepEqual(updateParameter.context, {
    protocol: 'sparql',
    channel: 'update-parameter',
    method: 'GET',
  });

  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql?query=x'),
        contentType: 'application/sparql-query',
        body: Buffer.from(select),
      }),
    'E_VALIDATION_FAILED',
    400,
  );

  assert.equal(
    resolveSparqlQueryRequest({
      method: 'POST',
      url: new URL('http://h/sparql'),
      contentType: 'application/sparql-query; charset=utf-8',
      body: Buffer.from(select),
    }),
    select,
  );
  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/sparql-query',
        body: undefined,
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/sparql-query',
        body: Buffer.from(' \n '),
      }),
    'E_VALIDATION_FAILED',
    400,
  );
  const updateBody = expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/sparql-update',
        body: Buffer.from('CLEAR DEFAULT'),
      }),
    'WRITE_STATEMENT_REJECTED',
    422,
  );
  assert.deepEqual(updateBody.context, {
    protocol: 'sparql',
    channel: 'update-body',
    contentType: 'application/sparql-update',
  });

  assert.equal(
    resolveSparqlQueryRequest({
      method: 'POST',
      url: new URL('http://h/sparql'),
      contentType: 'application/x-www-form-urlencoded',
      body: { query: select },
    }),
    select,
  );
  const updateForm = expectNovaError(
    () =>
      resolveSparqlQueryRequest({
        method: 'POST',
        url: new URL('http://h/sparql'),
        contentType: 'application/x-www-form-urlencoded',
        body: { update: 'DROP ALL' },
      }),
    'WRITE_STATEMENT_REJECTED',
    422,
  );
  assert.deepEqual(updateForm.context, { protocol: 'sparql', channel: 'update-form' });
  for (const [body, code] of [
    [undefined, 'E_VALIDATION_FAILED'],
    [{}, 'E_VALIDATION_FAILED'],
    [{ query: '   ' }, 'E_VALIDATION_FAILED'],
    [{ query: select, extra: 'x' }, 'E_VALIDATION_FAILED'],
    [{ query: select, 'default-graph-uri': 'urn:g' }, 'E_SEMANTIC_UNSUPPORTED'],
  ] as const) {
    const status = code === 'E_SEMANTIC_UNSUPPORTED' ? 422 : 400;
    expectNovaError(
      () =>
        resolveSparqlQueryRequest({
          method: 'POST',
          url: new URL('http://h/sparql'),
          contentType: 'application/x-www-form-urlencoded',
          body,
        }),
      code,
      status,
    );
  }

  for (const contentType of [undefined, 'text/plain']) {
    const error = expectNovaError(
      () =>
        resolveSparqlQueryRequest({
          method: 'POST',
          url: new URL('http://h/sparql'),
          contentType,
          body: Buffer.from('x'),
        }),
      'SPARQL_UNSUPPORTED_MEDIA_TYPE',
      415,
    );
    assert.equal(error.context?.['contentType'], contentType ?? null);
  }
});

test('resolveGraphStoreTarget validates targets and write methods are refused', () => {
  assert.equal(resolveGraphStoreTarget(new URL('http://h/sparql/graph?default')), null);
  assert.equal(resolveGraphStoreTarget(new URL('http://h/sparql/graph?graph=urn:g')), 'urn:g');
  assert.equal(
    resolveGraphStoreTarget(new URL('http://h/sparql/graph?graph=https%3A%2F%2Fexample.org%2Fg')),
    'https://example.org/g',
  );
  for (const search of [
    '',
    '?default&graph=urn:g',
    '?graph=',
    '?graph=relative',
    '?graph=%3Curn%3Ag%3E',
    '?graph=urn%3Ag%20x',
    '?graph=urn:g&extra=1',
  ]) {
    expectNovaError(
      () => resolveGraphStoreTarget(new URL(`http://h/sparql/graph${search}`)),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  for (const method of ['PUT', 'POST', 'DELETE', 'PATCH']) {
    const error = expectNovaError(() => rejectGraphStoreWrite(method), 'WRITE_STATEMENT_REJECTED', 422);
    assert.deepEqual(error.context, { protocol: 'graph-store', method });
  }
  assert.equal(isSparqlProtocolPath('/sparql'), true);
  assert.equal(isSparqlProtocolPath('/sparql/graph'), true);
  assert.equal(isSparqlProtocolPath('/sparqlx'), false);
  assert.equal(isSparqlProtocolPath('/v1/ontology/query'), false);
});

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
  readonly headers?: Readonly<Record<string, string>>;
}

async function startServer(options: { readonly limits?: Record<string, number>; readonly federation?: Record<string, unknown> } = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-sparql-protocol-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.federation === undefined ? {} : { federation: options.federation }),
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
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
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

async function loadOntology(
  base: string,
  body: Readonly<Record<string, unknown>>,
  headers: Readonly<Record<string, string>> = {},
): Promise<void> {
  const response = await request(base, 'POST', '/jobs', {
    contentType: 'application/json',
    body: JSON.stringify({ kind: 'ONTOLOGY_LOAD', ...body }),
    headers,
  });
  assert.equal(response.status, 202, response.text);
}

const BASE_DATA = [
  '<urn:alice> <urn:name> "Alice" .',
  `<urn:alice> <urn:age> "30"^^<${XSD}integer> .`,
  '<urn:alice> <urn:greeting> "hola"@es .',
  '<urn:bob> <urn:name> "Bob" .',
].join('\n');

const JOIN_QUERY =
  'SELECT ?s ?name ?age ?greeting WHERE { ?s <urn:name> ?name . OPTIONAL { ?s <urn:age> ?age } OPTIONAL { ?s <urn:greeting> ?greeting } } ORDER BY ?s';

test('POST and GET /sparql return SPARQL Results JSON and TSV with protocol headers', async () => {
  const ts = await startServer();
  try {
    await loadOntology(ts.base, { ruleSetId: 'rs-1', encodingTag: 'nt', content: BASE_DATA });
    const applied = String(ts.server.engine.lsn);

    const posted = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: JOIN_QUERY,
    });
    assert.equal(posted.status, 200, posted.text);
    assert.equal(posted.headers.get('content-type'), `${SPARQL_RESULTS_JSON_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(posted.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(posted.headers.get('vary'), 'accept');
    assert.equal(posted.headers.get('x-nova-applied'), applied);
    assert.deepEqual(posted.json, {
      head: { vars: ['s', 'name', 'age', 'greeting'] },
      results: {
        bindings: [
          {
            s: { type: 'uri', value: 'urn:alice' },
            name: { type: 'literal', value: 'Alice' },
            age: { type: 'literal', value: '30', datatype: xsd('integer') },
            greeting: { type: 'literal', value: 'hola', 'xml:lang': 'es' },
          },
          {
            s: { type: 'uri', value: 'urn:bob' },
            name: { type: 'literal', value: 'Bob' },
          },
        ],
      },
    });

    const tsv = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent(JOIN_QUERY)}`, {
      accept: SPARQL_RESULTS_TSV_MEDIA_TYPE,
    });
    assert.equal(tsv.status, 200, tsv.text);
    assert.equal(tsv.headers.get('content-type'), `${SPARQL_RESULTS_TSV_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(tsv.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(
      tsv.text,
      [
        '?s\t?name\t?age\t?greeting',
        `<urn:alice>\t"Alice"\t"30"^^<${xsd('integer')}>\t"hola"@es`,
        '<urn:bob>\t"Bob"\t\t',
        '',
      ].join('\n'),
    );

    const legacy = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/x-www-form-urlencoded',
      accept: SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE,
      body: `query=${encodeURIComponent(JOIN_QUERY)}`,
    });
    assert.equal(legacy.status, 200, legacy.text);
    assert.equal(legacy.headers.get('content-type'), `${SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(legacy.text, tsv.text);

    const askTrue = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'ASK WHERE { <urn:alice> <urn:name> "Alice" }',
    });
    assert.equal(askTrue.status, 200, askTrue.text);
    assert.equal(askTrue.text, '{"head":{},"boolean":true}');
    const askFalse = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent('ASK WHERE { <urn:none> ?p ?o }')}`);
    assert.equal(askFalse.text, '{"head":{},"boolean":false}');

    const star = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT * WHERE { ?s <urn:name> ?n } ORDER BY ?s',
    });
    assert.equal(star.status, 200, star.text);
    assert.deepEqual((star.json!['head'] as Record<string, unknown>)['vars'], ['n', 's']);

    const duplicate = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s',
    });
    assert.equal(duplicate.status, 200, duplicate.text);
    assert.deepEqual((duplicate.json!['head'] as Record<string, unknown>)['vars'], ['s']);

    const notAcceptable = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      accept: 'text/html',
      body: JOIN_QUERY,
    });
    assert.equal(notAcceptable.status, 406);
    assert.equal(notAcceptable.json!['code'], 'SPARQL_NOT_ACCEPTABLE');
    assert.equal(notAcceptable.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(notAcceptable.headers.get('content-type'), 'application/problem+json; charset=utf-8');

    const askTsv = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent('ASK WHERE { ?s ?p ?o }')}`, {
      accept: SPARQL_RESULTS_TSV_MEDIA_TYPE,
    });
    assert.equal(askTsv.status, 406);
    assert.equal(askTsv.json!['code'], 'SPARQL_NOT_ACCEPTABLE');
  } finally {
    await ts.close();
  }
});

test('CONSTRUCT and DESCRIBE return deterministic N-Triples or Turtle', async () => {
  const ts = await startServer();
  try {
    await loadOntology(ts.base, { ruleSetId: 'rs-1', encodingTag: 'nt', content: BASE_DATA });
    const construct = 'CONSTRUCT { ?s <urn:label> ?name } WHERE { ?s <urn:name> ?name }';

    const ntriples = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: construct,
    });
    assert.equal(ntriples.status, 200, ntriples.text);
    assert.equal(ntriples.headers.get('content-type'), `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(ntriples.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(ntriples.text, '<urn:alice> <urn:label> "Alice" .\n<urn:bob> <urn:label> "Bob" .\n');

    const turtle = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      accept: RDF_TURTLE_MEDIA_TYPE,
      body: construct,
    });
    assert.equal(turtle.status, 200, turtle.text);
    assert.equal(turtle.headers.get('content-type'), `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(turtle.text, ntriples.text);

    const describe = await request(ts.base, 'GET', `/sparql?query=${encodeURIComponent('DESCRIBE <urn:alice>')}`);
    assert.equal(describe.status, 200, describe.text);
    assert.equal(describe.headers.get('content-type'), `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(
      describe.text,
      [
        `<urn:alice> <urn:age> "30"^^<${xsd('integer')}> .`,
        '<urn:alice> <urn:greeting> "hola"@es .',
        '<urn:alice> <urn:name> "Alice" .',
        '',
      ].join('\n'),
    );

    const rejected = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      accept: SPARQL_RESULTS_JSON_MEDIA_TYPE,
      body: construct,
    });
    assert.equal(rejected.status, 406);
    assert.equal(rejected.json!['code'], 'SPARQL_NOT_ACCEPTABLE');
  } finally {
    await ts.close();
  }
});

test('SPARQL Update and query-channel write statements are refused without writes', async () => {
  const ts = await startServer();
  try {
    await loadOntology(ts.base, { ruleSetId: 'rs-1', encodingTag: 'nt', content: BASE_DATA });
    const lsn = ts.server.engine.lsn;

    const updateBody = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-update',
      body: 'INSERT DATA { <urn:z> <urn:p> "v" }',
    });
    assert.equal(updateBody.status, 422);
    assert.equal(updateBody.json!['code'], 'WRITE_STATEMENT_REJECTED');
    assert.equal(updateBody.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.deepEqual(updateBody.json!['context'], {
      protocol: 'sparql',
      channel: 'update-body',
      contentType: 'application/sparql-update',
    });

    const updateForm = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/x-www-form-urlencoded',
      body: 'update=CLEAR%20DEFAULT',
    });
    assert.equal(updateForm.status, 422);
    assert.deepEqual(updateForm.json!['context'], { protocol: 'sparql', channel: 'update-form' });

    const updateParam = await request(ts.base, 'GET', '/sparql?update=DROP%20ALL');
    assert.equal(updateParam.status, 422);
    assert.equal(updateParam.json!['code'], 'WRITE_STATEMENT_REJECTED');
    assert.deepEqual(updateParam.json!['context'], {
      protocol: 'sparql',
      channel: 'update-parameter',
      method: 'GET',
    });

    const writes = [
      'INSERT DATA { <urn:z> <urn:p> "v" }',
      'DELETE DATA { <urn:z> <urn:p> "v" }',
      'DELETE WHERE { ?s ?p ?o }',
      'LOAD <urn:z>',
      'CLEAR DEFAULT',
      'CREATE GRAPH <urn:g>',
      'DROP GRAPH <urn:g>',
      'COPY DEFAULT TO <urn:g>',
      'MOVE DEFAULT TO <urn:g>',
      'ADD DEFAULT TO <urn:g>',
      'WITH <urn:g> DELETE { ?s ?p ?o } WHERE { ?s ?p ?o }',
    ];
    for (const text of writes) {
      const refused = await request(ts.base, 'POST', '/sparql', {
        contentType: 'application/sparql-query',
        body: text,
      });
      assert.equal(refused.status, 422, `${text}: ${refused.text}`);
      assert.equal(refused.json!['code'], 'WRITE_STATEMENT_REJECTED', text);
      assert.deepEqual(refused.json!['context'], { hint: 'mutate items through the item API' });
    }

    assert.equal(ts.server.engine.lsn, lsn);
    const after = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s WHERE { ?s <urn:p> ?o }',
    });
    assert.equal(after.status, 200, after.text);
    assert.deepEqual((after.json!['results'] as Record<string, unknown>)['bindings'], []);
  } finally {
    await ts.close();
  }
});

test('Graph Store GET reads default and named graphs while writes are refused', async () => {
  const ts = await startServer();
  try {
    const trig = [
      '<urn:a> <urn:label> "one" .',
      '<urn:g1> { <urn:x> <urn:p> <urn:y> . }',
      '<urn:g2> { <urn:m> <urn:q> "two" . }',
    ].join('\n');
    await loadOntology(ts.base, { ruleSetId: 'rs-g', encodingTag: 'trig', content: trig });
    const lsn = ts.server.engine.lsn;

    const defaultGraph = await request(ts.base, 'GET', '/sparql/graph?default');
    assert.equal(defaultGraph.status, 200, defaultGraph.text);
    assert.equal(defaultGraph.headers.get('content-type'), `${RDF_NTRIPLES_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(defaultGraph.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.equal(defaultGraph.headers.get('x-nova-applied'), String(lsn));
    assert.equal(defaultGraph.text, '<urn:a> <urn:label> "one" .\n');

    const named = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g1');
    assert.equal(named.status, 200, named.text);
    assert.equal(named.text, '<urn:x> <urn:p> <urn:y> .\n');

    const namedTurtle = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g2', {
      accept: RDF_TURTLE_MEDIA_TYPE,
    });
    assert.equal(namedTurtle.status, 200, namedTurtle.text);
    assert.equal(namedTurtle.headers.get('content-type'), `${RDF_TURTLE_MEDIA_TYPE}; charset=utf-8`);
    assert.equal(namedTurtle.text, '<urn:m> <urn:q> "two" .\n');

    const missing = await request(ts.base, 'GET', '/sparql/graph?graph=urn:missing');
    assert.equal(missing.status, 404);
    assert.equal(missing.json!['code'], 'E_NOT_FOUND');
    assert.deepEqual(missing.json!['context'], { graph: 'urn:missing' });
    assert.equal(missing.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);

    const malformed = await request(ts.base, 'GET', '/sparql/graph');
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json!['code'], 'E_VALIDATION_FAILED');

    const notAcceptable = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g1', {
      accept: SPARQL_RESULTS_JSON_MEDIA_TYPE,
    });
    assert.equal(notAcceptable.status, 406);
    assert.equal(notAcceptable.json!['code'], 'SPARQL_NOT_ACCEPTABLE');

    for (const method of ['PUT', 'POST', 'DELETE', 'PATCH'] as const) {
      const options: RequestOptions =
        method === 'DELETE'
          ? {}
          : { contentType: RDF_TURTLE_MEDIA_TYPE, body: '<urn:z> <urn:p> <urn:o> .' };
      const refused = await request(ts.base, method, '/sparql/graph?graph=urn:g1', options);
      assert.equal(refused.status, 422, `${method}: ${refused.text}`);
      assert.equal(refused.json!['code'], 'WRITE_STATEMENT_REJECTED');
      assert.deepEqual(refused.json!['context'], { protocol: 'graph-store', method });
      assert.equal(refused.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    }

    const malformedWrite = await request(ts.base, 'PUT', '/sparql/graph', {
      contentType: RDF_TURTLE_MEDIA_TYPE,
      body: '<urn:z> <urn:p> <urn:o> .',
    });
    assert.equal(malformedWrite.status, 400);
    assert.equal(malformedWrite.json!['code'], 'E_VALIDATION_FAILED');

    assert.equal(ts.server.engine.lsn, lsn);
    const unchanged = await request(ts.base, 'GET', '/sparql/graph?graph=urn:g1');
    assert.equal(unchanged.text, '<urn:x> <urn:p> <urn:y> .\n');
  } finally {
    await ts.close();
  }
});

test('protocol queries ignore envelope pagination and honor tenants', async () => {
  const ts = await startServer({ limits: { defaultPageSize: 2 } });
  try {
    const data = [
      ...BASE_DATA.split('\n'),
      '<urn:carol> <urn:name> "Carol" .',
    ].join('\n');
    await loadOntology(ts.base, { ruleSetId: 'rs-p', encodingTag: 'nt', content: data });
    const query = 'SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s';

    const envelope = await request(ts.base, 'POST', '/queries', {
      contentType: 'application/json',
      body: JSON.stringify({ lang: 'sparql', text: query }),
    });
    assert.equal(envelope.status, 200, envelope.text);
    const envelopeResults = envelope.json!['results'] as Record<string, unknown>;
    assert.equal((envelopeResults['rows'] as unknown[]).length, 2);
    assert.equal(envelopeResults['hasMore'], true);

    const protocol = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: query,
    });
    assert.equal(protocol.status, 200, protocol.text);
    const bindings = (protocol.json!['results'] as { bindings: Record<string, unknown>[] }).bindings;
    assert.deepEqual(
      bindings.map((row) => (row['s'] as { value: string }).value),
      ['urn:alice', 'urn:bob', 'urn:carol'],
    );

    const created = await request(ts.base, 'POST', '/tenants', {
      contentType: 'application/json',
      body: JSON.stringify({
        tenantId: 'alt',
        displayName: 'alt',
        quota: { concurrency: 4, rows: 100, bytes: 100000 },
      }),
    });
    assert.equal(created.status, 201, created.text);
    await loadOntology(
      ts.base,
      { ruleSetId: 'rs-alt', encodingTag: 'nt', content: '<urn:zoe> <urn:name> "Zoe" .' },
      { 'X-Nova-Tenant': 'alt' },
    );

    const defaultTenant = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s',
    });
    assert.equal(defaultTenant.status, 200, defaultTenant.text);
    assert.equal(
      ((defaultTenant.json!['results'] as { bindings: unknown[] }).bindings).length,
      3,
    );
    assert.equal(defaultTenant.text.includes('zoe'), false);

    const altTenant = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: 'SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s',
      headers: { 'X-Nova-Tenant': 'alt' },
    });
    assert.equal(altTenant.status, 200, altTenant.text);
    assert.deepEqual(
      (altTenant.json!['results'] as { bindings: Record<string, unknown>[] }).bindings,
      [{ s: { type: 'uri', value: 'urn:zoe' } }],
    );
  } finally {
    await ts.close();
  }
});

interface RemoteRecord {
  readonly contentType: string | null;
  readonly federation: string | null;
  readonly body: string;
}

interface RemoteEndpoint {
  readonly url: string;
  readonly requests: RemoteRecord[];
  close(): Promise<void>;
}

async function startRemote(): Promise<RemoteEndpoint> {
  const requests: RemoteRecord[] = [];
  const server: Server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      requests.push({
        contentType: incoming.headers['content-type'] ?? null,
        federation: (incoming.headers['x-novadb-federation'] as string | undefined) ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      outgoing.setHeader('etag', '"protocol-remote-1"');
      outgoing.writeHead(200, { 'content-type': SPARQL_RESULTS_JSON_MEDIA_TYPE });
      outgoing.end(
        JSON.stringify({
          head: { vars: ['s', 'rn'] },
          results: {
            bindings: [
              { s: { type: 'uri', value: 'urn:alice' }, rn: { type: 'literal', value: 'Remote Alice' } },
              { s: { type: 'uri', value: 'urn:bob' }, rn: { type: 'literal', value: 'Remote Bob' } },
            ],
          },
        }),
      );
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

test('protocol queries thread SERVICE federation through the captured result', async () => {
  const remote = await startRemote();
  const ts = await startServer({
    federation: { allow: [`${remote.url}/sparql`], timeoutMs: 2000, quotaPerMinute: 50 },
  });
  try {
    await loadOntology(ts.base, { ruleSetId: 'rs-f', encodingTag: 'nt', content: BASE_DATA });
    const text = `SELECT ?s ?rn WHERE { ?s <urn:name> ?name . SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn } } ORDER BY ?s`;
    const response = await request(ts.base, 'POST', '/sparql', {
      contentType: 'application/sparql-query',
      body: text,
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.headers.get('x-novadb-route'), SPARQL_PROTOCOL_ROUTE);
    assert.deepEqual(response.json, {
      head: { vars: ['s', 'rn'] },
      results: {
        bindings: [
          {
            s: { type: 'uri', value: 'urn:alice' },
            rn: { type: 'literal', value: 'Remote Alice' },
          },
          {
            s: { type: 'uri', value: 'urn:bob' },
            rn: { type: 'literal', value: 'Remote Bob' },
          },
        ],
      },
    });
    assert.equal(remote.requests.length, 1);
    assert.equal(remote.requests[0]!.contentType, 'application/sparql-query');
    assert.equal(remote.requests[0]!.federation, '1');
    assert.ok(remote.requests[0]!.body.includes('VALUES (?s)'));
  } finally {
    await ts.close();
    await remote.close();
  }
});
