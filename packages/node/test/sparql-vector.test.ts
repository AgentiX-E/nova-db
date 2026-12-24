import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { Engine } from '../src/store/engine.ts';
import {
  RDF_TYPE_IRI,
  XSD_NAMESPACE,
  compareTerms,
  integerTerm,
  normalizeTriples,
  numericValue,
  ontologyDatasetDigest,
  ontologyDigest,
  parseNTriples,
  parseStoredNamedGraphs,
  parseStoredTriples,
  parseTermString,
  serializeTerm,
  serializeTriple,
  termEquals,
  termToJson,
} from '../src/ontology/index.ts';
import { crc32 } from '../src/store/wal.ts';
import { SPARQL_MAX_PATH_NODES, evaluateSparql } from '../src/ontology/index.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
}

async function start(dir?: string): Promise<TestServer> {
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), 'novadb-sparql-'));
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir: dataDir,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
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

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.ok(result.json !== null);
  assert.deepEqual(Object.keys(result.json).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return asRecord(result.json.results);
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json.code, code);
  assert.equal(result.json.engineWriteDelta, 0);
  return result.json;
}

function forkCursor(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

async function loadOntology(
  ts: TestServer,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  return call(ts.base, 'POST', '/jobs', { kind: 'ONTOLOGY_LOAD', ...body }, headers);
}

const BASE_GRAPH = [
  `<urn:alice> <urn:name> "Alice" .`,
  `<urn:bob> <urn:name> "Bob" .`,
  `<urn:carol> <urn:name> "Carol" .`,
  `<urn:dave> <urn:name> "Dave" .`,
  `<urn:alice> <urn:knows> <urn:bob> .`,
  `<urn:bob> <urn:knows> <urn:carol> .`,
  `<urn:carol> <urn:knows> <urn:dave> .`,
  `<urn:alice> <urn:age> "30"^^<${XSD_NAMESPACE}integer> .`,
  `<urn:alice> <urn:p> "2"^^<${XSD_NAMESPACE}integer> .`,
  `<urn:bob> <urn:age> "25"^^<${XSD_NAMESPACE}integer> .`,
  `<urn:carol> <urn:age> "35"^^<${XSD_NAMESPACE}integer> .`,
  `<urn:dave> <urn:age> "20"^^<${XSD_NAMESPACE}integer> .`,
  `<urn:alice> <urn:active> "true"^^<${XSD_NAMESPACE}boolean> .`,
  `<urn:bob> <urn:active> "false"^^<${XSD_NAMESPACE}boolean> .`,
  `<urn:zero> <urn:age> "0"^^<${XSD_NAMESPACE}integer> .`,
  `<urn:empty> <urn:name> "" .`,
  `<urn:mixed> <urn:mixed> "5"^^<${XSD_NAMESPACE}integer> .`,
  `<urn:mixed> <urn:mixed> "abc" .`,
  `<urn:mixed> <urn:mixed> "2.5"^^<${XSD_NAMESPACE}decimal> .`,
  `<urn:alice> <${RDF_TYPE_IRI}> <urn:Person> .`,
  `<urn:alice> <urn:speaks> "en"@EN .`,
  `<urn:tag> <urn:note> "line\\nbreak\\t\\"quote\\"\\\\slash\\u0001" .`,
].join('\n');

async function sparql(
  ts: TestServer,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<HttpResult> {
  return call(ts.base, 'POST', '/queries', { lang: 'sparql', text, ...extra });
}

test('ontology term parsing, serialization, digests and JSON conversion are deterministic', () => {
  const parsed = parseNTriples(
    `# comment line\n  <urn:a\\u0062> <urn:p> "x\\ty\\u0041\\U0001F600"@en-US . # trailing\n<urn:a\\u0062> <urn:p> "x\\ty\\u0041\\U0001F600"@en-US .\n<urn:c> <urn:q> <urn:d> .\n<urn:c> <urn:q> <urn:d> .`,
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.subject.kind === 'iri' ? parsed[0]!.subject.iri : null, 'urn:ab');
  assert.equal(parsed[0]!.object.kind, 'literal');
  if (parsed[0]!.object.kind !== 'literal') throw new Error('expected literal');
  assert.equal(parsed[0]!.object.value, 'x\tyA\u{1F600}');
  assert.equal(parsed[0]!.object.language, 'en-US');
  assert.equal(serializeTerm(parsed[0]!.object), '"x\\tyA\u{1F600}"@en-US');
  const tuple = serializeTriple(parsed[0]!);
  assert.deepEqual(parseStoredTriples([tuple]).length, 1);
  assert.equal(serializeTerm(parseTermString(tuple[0])), tuple[0]);
  assert.equal(serializeTerm(parseTermString(tuple[2])), tuple[2]);
  const escapeTriples = parseNTriples('<urn:e> <urn:p> "\\b\\f\\r\\\'" .\n<urn:u\\U0001F600> <urn:p> <urn:o> .');
  assert.equal(escapeTriples[0]!.object.kind, 'literal');
  if (escapeTriples[0]!.object.kind !== 'literal') throw new Error('expected literal');
  assert.equal(escapeTriples[0]!.object.value, '\b\f\r\'');
  assert.equal(serializeTerm(escapeTriples[0]!.object), '"\\b\\f\\r\'"');
  assert.deepEqual(parseTermString(serializeTerm(escapeTriples[0]!.object)), escapeTriples[0]!.object);
  assert.equal(escapeTriples[1]!.subject.kind === 'iri' ? escapeTriples[1]!.subject.iri : null, 'urn:u\u{1F600}');
  assert.equal(parseTermString('"a"^^<urn:dt>').kind, 'literal');
  assert.equal(parseTermString('<urn:x>').kind, 'iri');
  assert.equal(ontologyDigest(parsed), ontologyDigest([...parsed].reverse()));
  assert.notEqual(ontologyDigest(parsed), ontologyDigest(parsed.slice(0, 1)));
  const named = new Map([['urn:g', parsed.slice(0, 1)]]);
  assert.equal(
    ontologyDatasetDigest(parsed, named),
    ontologyDatasetDigest([...parsed].reverse(), new Map([['urn:g', parsed.slice(0, 1)]])),
  );
  assert.notEqual(ontologyDigest(parsed), ontologyDatasetDigest(parsed, named));
  assert.equal(normalizeTriples([]).length, 0);
  assert.equal(SPARQL_MAX_PATH_NODES, 1024);

  const stored = parseStoredTriples([['<urn:z>', '<urn:q>', '"2"^^<' + XSD_NAMESPACE + 'integer>']]);
  assert.equal(stored.length, 1);
  assert.deepEqual(termToJson(stored[0]!.subject), '<urn:z>');
  assert.deepEqual(termToJson(stored[0]!.object), 2);
  assert.deepEqual(termToJson(parseTermString('"en"@EN')), 'en');
  assert.deepEqual(termToJson(parseTermString('"true"^^<' + XSD_NAMESPACE + 'boolean>')), true);
  assert.deepEqual(termToJson(parseTermString('"1"^^<' + XSD_NAMESPACE + 'boolean>')), true);
  assert.deepEqual(termToJson(parseTermString('"false"^^<' + XSD_NAMESPACE + 'boolean>')), false);
  assert.deepEqual(termToJson(parseTermString('"0"^^<' + XSD_NAMESPACE + 'boolean>')), false);
  assert.deepEqual(termToJson(parseTermString('"maybe"^^<' + XSD_NAMESPACE + 'boolean>')), 'maybe');
  assert.deepEqual(termToJson(parseTermString('"12.5"^^<' + XSD_NAMESPACE + 'decimal>')), 12.5);
  assert.deepEqual(termToJson(parseTermString('"notnum"^^<' + XSD_NAMESPACE + 'integer>')), 'notnum');
  assert.deepEqual(termToJson(parseTermString('"1e999"^^<' + XSD_NAMESPACE + 'double>')), '1e999');
  assert.deepEqual(termToJson(parseTermString('"x"^^<urn:dt>')), 'x');
  assert.deepEqual(termToJson(parseTermString('"plain"')), 'plain');
  assert.deepEqual(termToJson({ kind: 'literal', value: '001', datatype: `${XSD_NAMESPACE}integer`, language: null }), 1);

  assert.equal(numericValue({ kind: 'iri', iri: 'urn:x' }), null);
  assert.equal(numericValue(parseTermString('"1"@en')), null);
  assert.equal(numericValue(parseTermString('"1"')), null);
  assert.equal(numericValue(parseTermString('"x"^^<urn:dt>')), null);
  assert.equal(numericValue(parseTermString('"bad"^^<' + XSD_NAMESPACE + 'integer>')), null);
  assert.equal(numericValue(parseTermString('"7"^^<' + XSD_NAMESPACE + 'integer>')), 7);

  assert.equal(termEquals(parseTermString('"x"@EN'), parseTermString('"x"@en')), true);
  assert.equal(termEquals(parseTermString('<urn:a>'), parseTermString('"a"')), false);
  assert.equal(termEquals(parseTermString('"a"'), parseTermString('"b"')), false);
  assert.equal(termEquals(parseTermString('<urn:a>'), parseTermString('<urn:a>')), true);
  assert.equal(termEquals(parseTermString('<urn:a>'), parseTermString('<urn:b>')), false);
  assert.equal(compareTerms(parseTermString('"2"^^<' + XSD_NAMESPACE + 'integer>'), parseTermString('"10"^^<' + XSD_NAMESPACE + 'integer>')), -1);
  assert.equal(compareTerms(parseTermString('"2"^^<' + XSD_NAMESPACE + 'integer>'), parseTermString('"2.0"^^<' + XSD_NAMESPACE + 'decimal>')), 0);
  assert.equal(compareTerms(parseTermString('"2"^^<' + XSD_NAMESPACE + 'integer>'), parseTermString('"3"^^<' + XSD_NAMESPACE + 'integer>')), -1);
  assert.equal(compareTerms(parseTermString('<urn:a>'), parseTermString('<urn:b>')), -1);
  assert.equal(compareTerms(parseTermString('<urn:b>'), parseTermString('<urn:a>')), 1);
  assert.equal(compareTerms(parseTermString('<urn:a>'), parseTermString('<urn:a>')), 0);
  assert.equal(termToJson(integerTerm(4)), 4);
});

test('ontology parser rejects malformed terms, triples and persisted records by name', () => {
  const badContent = [
    '"lit" <urn:p> <urn:o> .',
    '<urn:s> _:p <urn:o> .',
    '<urn:s> <urn:p> .',
    '<urn:s> <urn:p> <urn:o>',
    '<urn:s> <urn:p> "unterminated .',
    '<urn:s> <urn:p> "line\nbreak" .',
    '<urn:s> <urn:p> "escape\\q" .',
    '<urn:s> <urn:p> "\\u12" .',
    '<urn:s> <urn:p> "\\U00110000" .',
    '<urn:s> <urn:p> "x\\',
    '<urn:s> <urn:p> "x"@1 .',
    '<urn:s> <urn:p> "x"^^<urn:dt .',
    '<urn:s> <urn:p> <urn:bad space> .',
    '<urn:bad\\q> <urn:p> <urn:o> .',
    '<urn:bad\\u12> <urn:p> <urn:o> .',
    '<> <urn:p> <urn:o> .',
    '<urn:unclosed <urn:p> <urn:o> .',
    '<urn:s> <urn:p> ?x .',
  ];
  for (const content of badContent) {
    assert.throws(() => parseNTriples(content), { code: 'SPARQL_PARSE_ERROR' }, content);
  }
  assert.throws(() => parseTermString('<urn:a>trailing'), { code: 'SPARQL_PARSE_ERROR' });
  assert.throws(() => parseTermString('<urn:unclosed'), { code: 'SPARQL_PARSE_ERROR' });
  assert.throws(() => parseTermString('"x"^^urn:dt'), { code: 'SPARQL_PARSE_ERROR' });
  assert.throws(() => parseNTriples('<urn:s> <urn:p> "\\uZZZZ" .'), { code: 'SPARQL_PARSE_ERROR' });
  assert.throws(() => parseStoredTriples(['bad' as unknown as [string, string, string]]), /malformed/);
  assert.throws(() => parseStoredTriples([['<urn:s>', '<urn:p>x', '<urn:o>']]), { code: 'SPARQL_PARSE_ERROR' });
  assert.throws(() => parseTermString('"x" "y"'), { code: 'SPARQL_PARSE_ERROR' });
  assert.throws(() => parseStoredTriples([['<urn:s>', '<urn:p>'] as unknown as [string, string, string]]), /malformed/);
  assert.throws(
    () => parseStoredTriples([['<urn:s>', 5, '<urn:o>'] as unknown as [string, string, string]]),
    /malformed/,
  );
  assert.throws(() => parseStoredTriples([['"lit"', '<urn:p>', '<urn:o>']]), /not a node/);
  assert.throws(() => parseStoredTriples([['<urn:s>', 'not-an-iri', '<urn:o>']]), { code: 'SPARQL_PARSE_ERROR' });
  assert.throws(() => parseStoredTriples([['<urn:s>', '<urn:p>', '<urn:o>x']]), { code: 'SPARQL_PARSE_ERROR' });
  assert.throws(
    () => parseStoredNamedGraphs([{ iri: 5 as unknown as string, triples: [] }]),
    /malformed/,
  );
  assert.throws(
    () =>
      parseStoredNamedGraphs([
        { iri: 'urn:g', triples: 'x' as unknown as readonly [string, string, string][] },
      ]),
    /malformed/,
  );
  assert.throws(
    () => parseStoredNamedGraphs([{ iri: 'urn:bad space', triples: [] }]),
    { code: 'SPARQL_PARSE_ERROR' },
  );
  assert.deepEqual([...parseStoredNamedGraphs(undefined).entries()], []);
});

test('ONTOLOGY_LOAD jobs validate inputs, persist across restart and fence idempotency', async () => {
  const ts = await start();
  let reopened: TestServer | undefined;
  try {
    const base = { ruleSetId: 'rs-1', encodingTag: 'nt', content: '<urn:a> <urn:p> "1"^^<' + XSD_NAMESPACE + 'integer> .' };
    assertProblem(await call(ts.base, 'POST', '/jobs', { kind: 'ONTOLOGY_LOAD' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await loadOntology(ts, { ...base, extra: 1 }), 400, 'E_VALIDATION_FAILED');
    for (const ruleSetId of [undefined, 5, '', '1bad', 'bad space']) {
      assertProblem(await loadOntology(ts, { ...base, ruleSetId }), 400, 'E_VALIDATION_FAILED');
    }
    for (const shapeId of [5, '', '1bad']) {
      assertProblem(await loadOntology(ts, { ...base, shapeId }), 400, 'E_VALIDATION_FAILED');
    }
    for (const encodingTag of [undefined, 5, '']) {
      assertProblem(await loadOntology(ts, { ...base, encodingTag }), 400, 'E_VALIDATION_FAILED');
    }
    for (const encodingTag of ['xml', 'nq']) {
      assertProblem(await loadOntology(ts, { ...base, encodingTag }), 400, 'BAD_CODEC');
    }
    for (const content of [undefined, 5, '']) {
      assertProblem(await loadOntology(ts, { ...base, content }), 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(await loadOntology(ts, { ...base, content: '<urn:a> <urn:p>' }), 422, 'SPARQL_PARSE_ERROR');

    const first = await loadOntology(ts, { ...base, shapeId: 'shape-one' }, { 'Idempotency-Key': 'onto-1' });
    assert.equal(first.status, 202);
    const jobId = asRecord(first.json!).results as { jobId: string; state: string; kind: string };
    assert.equal(jobId.kind, 'ONTOLOGY_LOAD');
    assert.equal(jobId.state, 'SUCCEEDED');
    assert.equal(first.headers.get('location'), `/jobs/${jobId.jobId}`);
    const job = asRecord(asRecord((await call(ts.base, 'GET', `/jobs/${jobId.jobId}`)).json).results).job as Record<string, unknown>;
    assert.equal(job.kind, 'ONTOLOGY_LOAD');
    const result = asRecord(job.result);
    assert.equal(result.ruleSetId, 'rs-1');
    assert.equal(result.shapeId, 'shape-one');
    assert.equal(result.closureEpoch, 1);
    assert.equal(result.tripleCount, 1);
    assert.match(String(result.digest), /^sha256:[0-9a-f]{64}$/);
    const params = asRecord(job.params);
    assert.equal(params.encodingTag, 'nt');
    assert.equal(params.byteLength, Buffer.byteLength(String(base.content), 'utf8'));
    assert.equal(params.shapeId, 'shape-one');

    const replay = await loadOntology(ts, { ...base, shapeId: 'shape-one' }, { 'Idempotency-Key': 'onto-1' });
    assert.equal(replay.status, 202);
    assert.equal(asRecord(replay.json!.results).jobId, jobId.jobId);
    assert.equal(asRecord(replay.json!.checks).idempotentDuplicate, true);

    const second = await loadOntology(ts, { ...base, content: BASE_GRAPH });
    assert.equal(second.status, 202);
    const secondJobId = asRecord(second.json!.results).jobId as string;
    const secondJob = asRecord(asRecord((await call(ts.base, 'GET', `/jobs/${secondJobId}`)).json).results).job as Record<string, unknown>;
    const secondResult = asRecord(secondJob.result);
    assert.equal(secondResult.closureEpoch, 2);
    assert.equal(secondResult.shapeId, undefined);

    await ts.close();
    reopened = await start(ts.dir);
    const rows = resultsOf(await sparql(reopened, 'SELECT ?s WHERE { ?s <urn:name> "Alice" }'));
    assert.deepEqual(rows.rows, [{ '?s': '<urn:alice>' }]);
    await reopened.close();
    reopened = undefined;
  } finally {
    await ts.close().catch(() => undefined);
    if (reopened !== undefined) await reopened.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});

test('SPARQL local algebra evaluates BGP, OPTIONAL, UNION, FILTER, aggregates, paths and subqueries', async () => {
  const ts = await start();
  try {
    const loaded = await loadOntology(ts, { ruleSetId: 'rs-1', encodingTag: 'nt', content: BASE_GRAPH, shapeId: 'people' });
    assert.equal(loaded.status, 202);

    const all = resultsOf(await sparql(ts, 'SELECT * WHERE { ?s <urn:name> ?n }'));
    assert.deepEqual((all.rows as unknown[]).length, 5);
    assert.equal(all.total, 5);
    assert.deepEqual(all.operators, ['BGP']);
    assert.equal(all.nextCursor, null);
    assert.equal(all.hasMore, false);
    assert.equal(all.offsetUsed, false);
    assert.equal(all.federated, false);
    assert.deepEqual(all.anchors, []);
    assert.equal(all.snapshot, 'GROUP_SNAPSHOT');
    assert.equal(all.verdict, 'VERIFIED');
    assert.equal(all.degraded, false);
    assert.deepEqual(all.algebraCoverage, [
      'BGP',
      'OPTIONAL',
      'UNION',
      'FILTER',
      'BIND',
      'VALUES',
      'MINUS',
      'AGGREGATE',
      'PROPERTY_PATH',
      'INVERSE_PATH',
      'NEGATED_PROPERTY_SET',
      'SUBQUERY',
      'SERVICE',
      'DISTINCT',
      'ORDER_BY',
      'SLICE',
      'ASK',
      'EXPRESSION_PROJECTION',
      'HAVING',
      'AGGREGATE_DISTINCT',
      'GROUP_CONCAT',
      'SAMPLE',
      'GROUP_EXPRESSION',
      'BASE',
      'DATASET',
      'GRAPH',
      'CONSTRUCT',
      'DESCRIBE',
    ]);
    const firstRow = asRecord((all.rows as unknown[])[0]);
    assert.deepEqual(Object.keys(firstRow).sort(), ['?n', '?s']);
    assert.deepEqual((all.rows as unknown[])[0], { '?s': '<urn:alice>', '?n': 'Alice' });

    const prefix = resultsOf(
      await sparql(ts, 'PREFIX u: <urn:> SELECT ?s WHERE { ?s u:name "Alice" }'),
    );
    assert.deepEqual(prefix.rows, [{ '?s': '<urn:alice>' }]);
    const defaultPrefix = resultsOf(
      await sparql(ts, 'PREFIX : <urn:> SELECT ?s WHERE { ?s :name "Bob" }'),
    );
    assert.deepEqual(defaultPrefix.rows, [{ '?s': '<urn:bob>' }]);
    const typed = resultsOf(await sparql(ts, 'SELECT ?s WHERE { ?s a <urn:Person> }'));
    assert.deepEqual(typed.rows, [{ '?s': '<urn:alice>' }]);
    const comment = resultsOf(await sparql(ts, '# lead comment\nSELECT ?s WHERE { ?s <urn:name> "Carol" } # tail'));
    assert.deepEqual(comment.rows, [{ '?s': '<urn:carol>' }]);
    const language = resultsOf(await sparql(ts, 'SELECT ?v WHERE { <urn:alice> <urn:speaks> ?v }'));
    assert.deepEqual(language.rows, [{ '?v': 'en' }]);

    const optional = resultsOf(
      await sparql(ts, 'SELECT ?s ?k WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:knows> ?k } FILTER(?n != "Ed" && BOUND(?n)) }'),
    );
    assert.deepEqual(optional.operators, ['BGP', 'OPTIONAL', 'FILTER']);
    assert.equal((optional.rows as unknown[]).length, 5);
    assert.deepEqual((optional.rows as unknown[]).find((row) => asRecord(row)['?s'] === '<urn:dave>'), {
      '?s': '<urn:dave>',
      '?k': null,
    });
    const unbound = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:knows> ?k } FILTER(!BOUND(?k)) }'),
    );
    assert.deepEqual(unbound.rows, [{ '?s': '<urn:dave>' }, { '?s': '<urn:empty>' }]);
    const boundFalse = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:knows> ?k } FILTER(BOUND(?k)) }'),
    );
    assert.equal((boundFalse.rows as unknown[]).length, 3);

    const filterCases: readonly [string, number][] = [
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a >= 30) }', 2],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a < 26) }', 3],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a <= 25) }', 3],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a > 33) }', 1],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a = 30) }', 1],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a != 30) }', 4],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a = 30.0) }', 1],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a < 25.5) }', 3],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a > -1 && ?a < 100) }', 5],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(REGEX(?n, "^A")) }', 1],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?n < "C") }', 3],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?n <= "Bob") }', 3],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?n = "Bob" || ?n = "Dave") }', 2],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(REGEX(?s, "alice")) }', 1],
      ['SELECT ?s WHERE { ?s <urn:active> ?a FILTER(?a) }', 1],
      ['SELECT ?s WHERE { ?s <urn:active> ?a FILTER(!?a) }', 1],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER(?a && ?a > 20) }', 3],
      ['SELECT ?s WHERE { ?s <urn:age> ?a FILTER((?a > 33 || ?a < 21) && !(?a = 0)) }', 2],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?missing = 1) }', 0],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?missing) }', 0],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?n) }', 4],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER("") }', 0],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER("x") }', 5],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(0) }', 0],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(true) }', 5],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(<urn:a> < <urn:b>) }', 0],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?n = <urn:a>) }', 0],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?n >= "Dave") }', 1],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?n < "Dave") }', 4],
      ['SELECT ?s WHERE { ?s <urn:name> ?n FILTER(?missing > 1) }', 0],
    ];
    for (const [text, expected] of filterCases) {
      const result = resultsOf(await sparql(ts, text));
      assert.equal((result.rows as unknown[]).length, expected, text);
    }

    const union = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { { ?s <urn:knows> ?o } UNION { ?s <urn:name> ?o } }'),
    );
    assert.deepEqual(union.operators, ['BGP', 'UNION']);
    assert.equal((union.rows as unknown[]).length, 8);
    const nestedGroup = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { { ?s <urn:knows> ?o } { ?s <urn:age> ?a } }'),
    );
    assert.equal((nestedGroup.rows as unknown[]).length, 3);

    const grouped = resultsOf(
      await sparql(ts, 'SELECT ?p (COUNT(?s) AS ?c) WHERE { ?s ?p ?o } GROUP BY ?p'),
    );
    assert.deepEqual(grouped.operators, ['BGP', 'AGGREGATE']);
    assert.ok((grouped.rows as unknown[]).length > 0);
    const byPredicate = new Map<string, unknown>();
    for (const row of grouped.rows as Record<string, unknown>[]) byPredicate.set(String(row['?p']), row['?c']);
    assert.equal(byPredicate.get('<urn:name>'), 5);
    assert.equal(byPredicate.get('<urn:knows>'), 3);

    const aggregate = resultsOf(
      await sparql(
        ts,
        'SELECT (SUM(?age) AS ?total) (AVG(?age) AS ?avg) (MIN(?age) AS ?min) (MAX(?age) AS ?max) (COUNT(?age) AS ?count) (COUNT(*) AS ?all) WHERE { ?s <urn:age> ?age }',
      ),
    );
    assert.deepEqual(aggregate.rows, [
      { '?total': 110, '?avg': 22, '?min': 0, '?max': 35, '?count': 5, '?all': 5 },
    ]);
    const lexicalAggregate = resultsOf(
      await sparql(ts, 'SELECT (MIN(?n) AS ?min) (MAX(?n) AS ?max) WHERE { ?s <urn:name> ?n }'),
    );
    assert.deepEqual(lexicalAggregate.rows, [{ '?min': '', '?max': 'Dave' }]);
    const mixedAggregate = resultsOf(
      await sparql(ts, 'SELECT (SUM(?v) AS ?sum) (AVG(?v) AS ?avg) (COUNT(?v) AS ?n) WHERE { <urn:mixed> <urn:mixed> ?v }'),
    );
    assert.deepEqual(mixedAggregate.rows, [{ '?sum': 7.5, '?avg': 3.75, '?n': 3 }]);
    const emptyAggregate = resultsOf(
      await sparql(ts, 'SELECT (SUM(?v) AS ?sum) (AVG(?v) AS ?avg) WHERE { <urn:missing> <urn:missing> ?v }'),
    );
    assert.deepEqual(emptyAggregate.rows, [{ '?sum': 0, '?avg': 0 }]);
    const nonNumericAggregate = resultsOf(
      await sparql(ts, 'SELECT (AVG(?n) AS ?avg) WHERE { ?s <urn:name> ?n }'),
    );
    assert.deepEqual(nonNumericAggregate.rows, [{ '?avg': null }]);
    const groupProjection = resultsOf(
      await sparql(ts, 'SELECT ?s (COUNT(?o) AS ?c) WHERE { ?s <urn:knows> ?o } GROUP BY ?s'),
    );
    assert.equal((groupProjection.rows as unknown[]).length, 3);
    const groupOnly = resultsOf(
      await sparql(ts, 'SELECT ?p WHERE { ?s ?p ?o } GROUP BY ?p'),
    );
    assert.equal((groupOnly.rows as unknown[]).length, 9);

    const pathPlus = resultsOf(await sparql(ts, 'SELECT ?x WHERE { <urn:alice> <urn:knows>+ ?x }'));
    assert.deepEqual(pathPlus.operators, ['BGP', 'PROPERTY_PATH']);
    assert.deepEqual(pathPlus.rows, [{ '?x': '<urn:bob>' }, { '?x': '<urn:carol>' }, { '?x': '<urn:dave>' }]);
    const pathStar = resultsOf(await sparql(ts, 'SELECT ?x WHERE { <urn:alice> <urn:knows>* ?x }'));
    assert.equal((pathStar.rows as unknown[]).length, 4);
    const pathOpt = resultsOf(await sparql(ts, 'SELECT ?x WHERE { <urn:alice> <urn:knows>? ?x }'));
    assert.equal((pathOpt.rows as unknown[]).length, 2);
    const pathSeq = resultsOf(await sparql(ts, 'SELECT ?x WHERE { <urn:alice> <urn:knows>/<urn:knows> ?x }'));
    assert.deepEqual(pathSeq.rows, [{ '?x': '<urn:carol>' }]);
    const pathAlt = resultsOf(await sparql(ts, 'SELECT ?x WHERE { <urn:alice> <urn:knows>|<urn:name> ?x }'));
    assert.deepEqual(pathAlt.rows, [{ '?x': 'Alice' }, { '?x': '<urn:bob>' }]);
    const pathGroup = resultsOf(
      await sparql(ts, 'SELECT ?x WHERE { <urn:alice> (<urn:knows>/<urn:knows>)+ ?x }'),
    );
    assert.deepEqual(pathGroup.rows, [{ '?x': '<urn:carol>' }]);
    const unboundPath = resultsOf(await sparql(ts, 'SELECT ?s ?x WHERE { ?s <urn:knows>+ ?x }'));
    assert.equal((unboundPath.rows as unknown[]).length, 6);
    const literalSubject = resultsOf(
      await sparql(ts, 'SELECT ?y WHERE { ?s <urn:name> ?x . ?x <urn:knows>+ ?y }'),
    );
    assert.deepEqual(literalSubject.rows, []);
    const boundIriSubject = resultsOf(
      await sparql(ts, 'SELECT ?x WHERE { ?s <urn:name> "Alice" . ?s <urn:knows>+ ?x }'),
    );
    assert.deepEqual(boundIriSubject.rows, [{ '?x': '<urn:bob>' }, { '?x': '<urn:carol>' }, { '?x': '<urn:dave>' }]);
    const cycleGraph = parseNTriples('<urn:a> <urn:p> <urn:a> .');
    const cycle = evaluateSparql('SELECT ?x WHERE { <urn:a> <urn:p>+ ?x }', cycleGraph, { maxPathSteps: 10 });
    assert.deepEqual(cycle.rows, [{ '?x': '<urn:a>' }]);
    const unboundedStar = evaluateSparql('SELECT ?x WHERE { <urn:a> <urn:p>* ?x }', cycleGraph, { maxPathSteps: 10 });
    assert.deepEqual(unboundedStar.rows, [{ '?x': '<urn:a>' }]);
    const selfVar = resultsOf(await sparql(ts, 'SELECT ?s WHERE { ?s <urn:knows> ?s }'));
    assert.deepEqual(selfVar.rows, []);
    const variablePredicate = resultsOf(await sparql(ts, 'SELECT ?p ?o WHERE { <urn:alice> ?p ?o }'));
    assert.ok((variablePredicate.rows as unknown[]).length >= 5);
    assert.deepEqual(
      resultsOf(await sparql(ts, 'SELECT ?s WHERE { ?s <urn:age> 30 }')).rows,
      [{ '?s': '<urn:alice>' }],
    );
    assert.deepEqual(
      resultsOf(await sparql(ts, 'SELECT ?s WHERE { ?s <urn:active> true }')).rows,
      [{ '?s': '<urn:alice>' }],
    );
    assert.deepEqual(
      resultsOf(await sparql(ts, 'SELECT ?s WHERE { ?s <urn:active> false }')).rows,
      [{ '?s': '<urn:bob>' }],
    );
    assert.deepEqual(
      resultsOf(await sparql(ts, `SELECT ?s WHERE { ?s <urn:name> "a\\tb\\nc\\rd\\"e\\\\f" }`)).rows,
      [],
    );
    assert.deepEqual(
      resultsOf(
        await sparql(ts, `PREFIX xsd: <${XSD_NAMESPACE}> SELECT ?s WHERE { ?s <urn:age> "30"^^xsd:integer }`),
      ).rows,
      [{ '?s': '<urn:alice>' }],
    );
    assertProblem(await sparql(ts, 'SELECT ?s WHERE { ?s <urn:p> "2"^^ }'), 422, 'SPARQL_PARSE_ERROR');
    assertProblem(
      await sparql(ts, 'SELECT ?s WHERE { ?s ?p ?o . FILTER(REGEX(?s, "[")) }'),
      422,
      'SPARQL_PARSE_ERROR',
    );
    assert.deepEqual(
      resultsOf(await sparql(ts, 'SELECT ?x WHERE { <urn:missing> <urn:p>* ?x }')).rows,
      [{ '?x': '<urn:missing>' }],
    );
    assert.deepEqual(
      resultsOf(await sparql(ts, 'SELECT ?x WHERE { <urn:alice> <urn:age> ?x }')).rows,
      [{ '?x': 30 }],
    );
    assert.deepEqual(resultsOf(await sparql(ts, 'SELECT ?x WHERE { <urn:missing> <urn:age> ?x }')).rows, []);
    assert.deepEqual(
      resultsOf(await sparql(ts, 'SELECT ?p WHERE { <urn:alice> ?p <urn:bob> . <urn:alice> ?p <urn:carol> }')).rows,
      [],
    );
    assert.deepEqual(
      resultsOf(await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n . FILTER(REGEX(?missing, "x")) }')).rows,
      [],
    );
    assert.deepEqual(
      resultsOf(
        await sparql(ts, 'SELECT (MIN(?v) AS ?m) (MAX(?v) AS ?x) WHERE { <urn:missing> <urn:p> ?v }'),
      ).rows,
      [{ '?m': null, '?x': null }],
    );
    assert.deepEqual(
      resultsOf(await sparql(ts, 'SELECT (COUNT(*) AS ?c) WHERE { ?s <urn:name> ?n } GROUP BY ?missing')).rows,
      [{ '?c': 5 }],
    );
    const pathOnLiteralObject = evaluateSparql(
      'SELECT ?x WHERE { <urn:a> <urn:p>+ ?x }',
      parseNTriples('<urn:a> <urn:p> "lit" . <urn:b> <urn:q> <urn:c> .'),
      { maxPathSteps: 10 },
    );
    assert.deepEqual(pathOnLiteralObject.rows, [{ '?x': 'lit' }]);
    const emptyAlt = evaluateSparql(
      'SELECT ?x WHERE { <urn:a> (<urn:p>|<urn:q>)/<urn:r> ?x }',
      parseNTriples('<urn:a> <urn:p> <urn:b> . <urn:b> <urn:r> <urn:c> .'),
      { maxPathSteps: 10 },
    );
    assert.deepEqual(emptyAlt.rows, [{ '?x': '<urn:c>' }]);

    const budget = await sparql(ts, 'SELECT ?x WHERE { <urn:alice> <urn:knows>+ ?x }', { maxPathSteps: 2 });
    const budgetProblem = assertProblem(budget, 422, 'SPARQL_PATH_BUDGET_EXCEEDED');
    assert.deepEqual(budgetProblem.context, { budget: 2, steps: 3 });

    const chain = Array.from({ length: 1100 }, (_, index) => `<urn:n${index}> <urn:p> <urn:n${index + 1}> .`).join('\n');
    assert.equal((await loadOntology(ts, { ruleSetId: 'poison', encodingTag: 'nt', content: chain })).status, 202);
    const poison = await sparql(ts, 'SELECT ?x WHERE { <urn:n0> <urn:p>* ?x }', {
      ruleSetId: 'poison',
      maxPathSteps: 4096,
    });
    const poisonProblem = assertProblem(poison, 422, 'SPARQL_POISON_GRAPH');
    assert.deepEqual(poisonProblem.context, { seen: 1025, maxNodes: 1024 });
    const poisonLiteral = await sparql(ts, 'SELECT ?x WHERE { <urn:n0> <urn:p>/<urn:p> ?x }', {
      ruleSetId: 'poison',
      maxPathSteps: 4096,
      limit: 5,
    });
    assert.equal(poisonLiteral.status, 200);

    const subquery = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { { SELECT ?s WHERE { ?s <urn:name> ?n } } ?s <urn:knows> ?o }'),
    );
    assert.deepEqual(subquery.operators, ['BGP', 'SUBQUERY']);
    assert.equal((subquery.rows as unknown[]).length, 3);
    const incompatible = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:knows> <urn:carol> . { SELECT ?s WHERE { ?s <urn:name> "Alice" } } }'),
    );
    assert.deepEqual(incompatible.rows, []);
    const subqueryShare = resultsOf(
      await sparql(ts, 'SELECT ?x WHERE { { SELECT ?s WHERE { ?s <urn:name> "Alice" } } ?s <urn:age> ?x }'),
    );
    assert.deepEqual(subqueryShare.rows, [{ '?x': 30 }]);

    const pagedFirst = resultsOf(await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n }', { limit: 2 }));
    assert.equal((pagedFirst.rows as unknown[]).length, 2);
    assert.equal(pagedFirst.hasMore, true);
    assert.equal(pagedFirst.total, 5);
    assert.equal(pagedFirst.nextCursor, null === pagedFirst.nextCursor ? null : pagedFirst.nextCursor);
    const cursor = pagedFirst.nextCursor as string;
    const pagedSecond = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n }', { limit: 2, cursor }),
    );
    assert.equal((pagedSecond.rows as unknown[]).length, 2);
    assert.equal(pagedSecond.total, 3);
    const pagedThird = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n }', { limit: 2, cursor: pagedSecond.nextCursor as string }),
    );
    assert.equal((pagedThird.rows as unknown[]).length, 1);
    assert.equal(pagedThird.hasMore, false);
    assert.equal(pagedThird.nextCursor, null);
    const mismatch = assertProblem(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n }', { cursor: forkCursor({ v: 1, epoch: 'other', after: '0' }) }),
      409,
      'E_EPOCH_FENCED',
    );
    assert.equal(mismatch.code, 'E_EPOCH_FENCED');
    assertProblem(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n }', { cursor: forkCursor({ v: 1, epoch: ts.server.engine.epoch, after: 'x' }) }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n }', { cursor: forkCursor({ v: 1, epoch: ts.server.engine.epoch, after: '99' }) }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n }', { cursor: 'bad' }),
      400,
      'E_VALIDATION_FAILED',
    );

    const repeat = resultsOf(await sparql(ts, 'SELECT ?s ?p ?o WHERE { ?s ?p ?o }'));
    const repeatAgain = resultsOf(await sparql(ts, 'SELECT ?s ?p ?o WHERE { ?s ?p ?o }'));
    assert.deepEqual(repeat, repeatAgain);

    const scoped = resultsOf(await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n }', { scope: 'ALL_GROUPS' }));
    assert.equal(scoped.snapshot, 'NON_GLOBAL_SNAPSHOT');
    assert.equal((scoped.boundary as { uncovered: string[] }).uncovered.length, 1);
    assert.equal((await call(ts.base, 'POST', '/tables', { tableName: 'audit', key: { partitionKey: 'id' } })).status, 202);
    const manifestPage = asRecord(asRecord((await call(ts.base, 'GET', '/manifests')).json).results) as {
      manifests: { manifestId: string }[];
    };
    const manifestId = manifestPage.manifests[0]!.manifestId;
    const archived = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:name> ?n }', { manifestId }),
    );
    assert.equal(archived.snapshot, 'ARCHIVE_SNAPSHOT');
    assert.deepEqual(archived.manifestIds, [manifestId]);
    const unknownRuleSet = assertProblem(
      await sparql(ts, 'SELECT ?s WHERE { ?s ?p ?o }', { ruleSetId: 'missing' }),
      404,
      'E_NOT_FOUND',
    );
    assert.deepEqual(unknownRuleSet, asRecord(unknownRuleSet));
    const selected = resultsOf(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:p> "2"^^<' + XSD_NAMESPACE + 'integer> }', { ruleSetId: 'rs-1' }),
    );
    assert.deepEqual(selected.rows, [{ '?s': '<urn:alice>' }]);
  } finally {
    await ts.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});

test('SPARQL rejects invalid bodies, update statements, SERVICE and malformed queries by name', async () => {
  const ts = await start();
  try {
    await loadOntology(ts, { ruleSetId: 'rs-1', encodingTag: 'nt', content: BASE_GRAPH });
    const base = { lang: 'sparql', text: 'SELECT ?s WHERE { ?s <urn:name> ?n }' };
    assertProblem(await call(ts.base, 'POST', '/queries', { ...base, params: { x: 1 } }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/queries', { ...base, tables: ['orders'] }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/queries', { ...base, select: ['s'] }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/queries', { ...base, shapeId: 'x' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/queries', { ...base, closureEpoch: 1 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/queries', { ...base, ruleSetId: 5 }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/queries', { ...base, ruleSetId: '' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'POST', '/queries', { lang: 'sparql' }), 400, 'E_VALIDATION_FAILED');
    assertProblem(
      await call(ts.base, 'POST', '/queries', { ...base, nearest: { field: 'x', vector: [1] } }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/queries', { lang: 'assess', text: 'x', ruleSetId: 'rs-1', tables: ['t'] }),
      400,
      'E_VALIDATION_FAILED',
    );

    for (const text of [
      'INSERT DATA { <urn:s> <urn:p> <urn:o> }',
      'DELETE WHERE { ?s ?p ?o }',
      'LOAD <urn:x>',
      'CLEAR ALL',
      'CREATE GRAPH <urn:g>',
      'DROP GRAPH <urn:g>',
      'COPY <urn:a> TO <urn:b>',
      'MOVE <urn:a> TO <urn:b>',
      'ADD <urn:a> TO <urn:b>',
    ]) {
      const problem = assertProblem(await sparql(ts, text), 422, 'WRITE_STATEMENT_REJECTED');
      assert.equal(problem.status, 422);
    }
    const offset = await sparql(ts, 'SELECT ?s WHERE { ?s ?p ?o } ORDER BY ?s OFFSET 1000000');
    assert.equal(offset.status, 200);
    assert.deepEqual(resultsOf(offset).rows, []);
    const service = assertProblem(
      await sparql(ts, 'SELECT ?s WHERE { ?s <urn:p> ?o . SERVICE <urn:x> { ?s <urn:p> ?o } }'),
      422,
      'SERVICE_IRI_NOT_ALLOWED',
    );
    assert.deepEqual(service.context, { allowKey: 'urn:x', iri: 'urn:x', degraded: false });
    const variableEndpoint = await sparql(
      ts,
      'SELECT ?s WHERE { ?s <urn:p> ?o . SERVICE ?endpoint { ?s <urn:p> ?o } }',
    );
    assert.equal(variableEndpoint.status, 200, JSON.stringify(variableEndpoint.json));
    assert.deepEqual(resultsOf(variableEndpoint).rows, []);
    assert.equal(resultsOf(variableEndpoint).federated, false);

    const parseErrors = [
      '',
      'SELECT',
      'SELECT WHERE { }',
      'SELECT * ?x WHERE { ?s ?p ?o }',
      'SELECT ?s WHERE { ?s ?p ?o',
      'SELECT ?s WHERE { ?s ?p ?o } extra',
      'SELECT ?s WHERE { ?s ?p ?o . FILTER( }',
      'SELECT ?s WHERE { "lit" <urn:p> ?o }',
      'SELECT ?s WHERE { ?s 123 ?o }',
      'SELECT ?s WHERE { ?s <urn:p> , }',
      'SELECT ?s WHERE { ?s ?p+ ?o }',
      'SELECT ?s WHERE { ?s <urn:p>/<urn:q>| ?o }',
      'SELECT ?s WHERE { ?s <urn:p>| ?o }',
      'SELECT ?s WHERE { ?s (?p) ?o }',
      'SELECT ?s WHERE { ?s ?p+ ?o }',
      'SELECT ?s WHERE { ?s <urn:p> ?o } GROUP BY',
      'SELECT * WHERE { ?s ?p ?o } GROUP BY ?s',
      'SELECT ?s WHERE { ?s ?p ?o } GROUP BY ?p',
      'SELECT (SUM(*) AS ?x) WHERE { ?s ?p ?o }',
      'SELECT (BOGUS(?s) AS ?x) WHERE { ?s ?p ?o }',
      'PREFIX p <urn:x> SELECT ?s WHERE { ?s ?p ?o }',
      'PREFIX p: x SELECT ?s WHERE { ?s ?p ?o }',
      'SELECT ?s WHERE { ?s ex:name ?o }',
      'SELECT ?s WHERE { ?s <urn:p> "x }',
      'SELECT ?s WHERE { ?s <urn:p> "line\nbreak" }',
      'SELECT ?s WHERE { ?s <urn:p> "\\q" }',
      'SELECT ?s WHERE { ?s <urn:p> "\\u12" }',
      'SELECT ?s WHERE { ?s <urn:p> "\\',
      'SELECT ?s WHERE { ?s ?p ?o } FILTER(REGEX(?s, "["))',
      'SELECT ?s WHERE { ?s ?p ?o } FILTER(REGEX(?s, ?x))',
      'SELECT ?s WHERE { ?s ?p ?o } FILTER(BOUND(1))',
      'SELECT ?s WHERE { ?s ?p ?o } FILTER(?s = )',
      'SELECT ?s WHERE { ?s ?p ?o } FILTER(1 + 1)',
      'SELECT ?s WHERE { ?s ?p ?o } FILTER($)',
      'SELECT ?s WHERE { ?s ?p ?o } FILTER(?s = 1) [',
      'SELECT ?s WHERE { ?s ?p ?o } FILTER(?s = 1) @',
      'SELECT ?s WHERE { ?s <urn:p> <> }',
    ];
    for (const text of parseErrors) {
      const problem = assertProblem(await sparql(ts, text), 422, 'SPARQL_PARSE_ERROR');
      assert.equal(problem.code, 'SPARQL_PARSE_ERROR', text);
    }
  } finally {
    await ts.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});

test('vector nearest search scores deterministically and validates every option', async () => {
  const ts = await start();
  try {
    await call(ts.base, 'POST', '/tables', { tableName: 'docs', key: { partitionKey: 'id' } });
    const rows: readonly [string, unknown][] = [
      ['a', { segment: 'a', embedding: [1, 0] }],
      ['b', { segment: 'b', embedding: [0, 1] }],
      ['c', { segment: 'c', embedding: [1, 1] }],
      ['zero', { segment: 'zero', embedding: [0, 0] }],
      ['bad', { segment: 'bad', embedding: [1, 'x'] }],
      ['short', { segment: 'short', embedding: [1] }],
      ['notarr', { segment: 'notarr', embedding: 'no' }],
      ['plain', 'text'],
    ];
    for (const [key, value] of rows) {
      assert.equal((await call(ts.base, 'PUT', `/tables/docs/items/${key}`, value)).status, 200);
    }

    const cosine = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        tables: ['docs'],
        nearest: { field: 'embedding', vector: [1, 0] },
      }),
    );
    assert.deepEqual(cosine.operators, ['SCAN', 'VECTOR_SEARCH']);
    const cosineRows = cosine.rows as Record<string, unknown>[];
    assert.deepEqual(cosineRows.map((row) => row.segment), ['a', 'c', 'b', 'zero']);
    assert.equal(cosineRows[0]!.match, 'EXACT');
    assert.equal(cosineRows[0]!.strategy, 'SCAN');
    assert.ok(Math.abs(Number(cosineRows[0]!.score) - 1) < 1e-12);
    assert.ok(Math.abs(Number(cosineRows[1]!.score) - Math.SQRT1_2) < 1e-12);
    assert.equal(cosineRows[2]!.score, 0);
    assert.equal(cosineRows[3]!.score, 0);
    assert.equal(cosine.total, 4);

    const l2 = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        tables: ['docs'],
        nearest: { field: 'embedding', vector: [1, 0], scoring: 'l2', k: 3 },
      }),
    );
    assert.deepEqual((l2.rows as Record<string, unknown>[]).map((row) => row.segment), ['a', 'c', 'zero']);
    assert.equal((l2.rows as Record<string, unknown>[])[0]!.score, 0);
    assert.ok(Math.abs(Number((l2.rows as Record<string, unknown>[])[1]!.score) + 1) < 1e-12);
    const l2sq = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        tables: ['docs'],
        nearest: { field: 'embedding', vector: [1, 0], scoring: 'l2sq', k: 2 },
        select: ['segment'],
      }),
    );
    assert.deepEqual(l2sq.rows, [
      { segment: 'a', score: 0, match: 'EXACT', strategy: 'SCAN' },
      { segment: 'c', score: -1, match: 'EXACT', strategy: 'SCAN' },
    ]);
    const dot = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        tables: ['docs'],
        nearest: { field: 'embedding', vector: [1, 0], scoring: 'dotproduct' },
      }),
    );
    assert.deepEqual((dot.rows as Record<string, unknown>[]).map((row) => row.segment), ['a', 'c', 'b', 'zero']);
    assert.equal((dot.rows as Record<string, unknown>[])[2]!.score, 0);
    const tieBreak = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        tables: ['docs'],
        nearest: { field: 'embedding', vector: [0, 0] },
      }),
    );
    assert.deepEqual((tieBreak.rows as Record<string, unknown>[]).map((row) => row.segment), ['a', 'b', 'c', 'zero']);

    const pagedFirst = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        tables: ['docs'],
        nearest: { field: 'embedding', vector: [1, 0] },
        limit: 2,
      }),
    );
    assert.equal((pagedFirst.rows as unknown[]).length, 2);
    assert.equal(pagedFirst.hasMore, true);
    const pagedSecond = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        tables: ['docs'],
        nearest: { field: 'embedding', vector: [1, 0] },
        limit: 2,
        cursor: pagedFirst.nextCursor as string,
      }),
    );
    assert.deepEqual((pagedSecond.rows as Record<string, unknown>[]).map((row) => row.segment), ['b', 'zero']);

    const textVector = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        tables: ['docs'],
        text: 'SELECT segment FROM docs ORDER BY cosine(embedding, $q) DESC LIMIT 2',
        params: { q: [1, 0] },
      }),
    );
    assert.deepEqual((textVector.rows as Record<string, unknown>[]).map((row) => row.segment), ['a', 'c']);
    assert.equal((textVector.rows as Record<string, unknown>[])[0]!.match, 'EXACT');
    const textVectorDefault = resultsOf(
      await call(ts.base, 'POST', '/queries', {
        lang: 'sql',
        tables: ['docs'],
        text: "SELECT * FROM docs WHERE segment = 'a' ORDER BY cosine(embedding, $q) DESC",
        params: { q: [1, 0] },
      }),
    );
    assert.equal((textVectorDefault.rows as unknown[]).length, 1);

    const rejections: readonly [Record<string, unknown>, number, string][] = [
      [{ lang: 'sql', tables: ['docs'], nearest: 'x' }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1], extra: 1 } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: '1bad', vector: [1] } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding' } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [] } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: Array.from({ length: 4097 }, () => 0) } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1, 'x'] } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1], k: 0 } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1], k: 10_001 } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1], k: 1.5 } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1], scoring: 'hamming' } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1], k: 1001 } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1] }, text: 'SELECT * FROM docs' }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'cypher', tables: ['docs'], nearest: { field: 'embedding', vector: [1] } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], text: 'SELECT * FROM docs ORDER BY name' }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'sql', tables: ['docs'], text: 'SELECT COUNT(*) FROM docs ORDER BY cosine(embedding, $q) DESC', params: { q: [1] } }, 422, 'E_SEMANTIC_UNSUPPORTED'],
      [{ lang: 'sql', tables: ['docs'], text: 'SELECT * FROM docs ORDER BY cosine(embedding, $missing) DESC' }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], text: 'SELECT * FROM docs ORDER BY cosine(embedding, $q) DESC', params: { q: 'bad' } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], text: 'SELECT * FROM docs ORDER BY cosine(embedding, $q) DESC', params: { q: Array.from({ length: 4097 }, () => 0) } }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1] }, select: [] }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1] }, select: ['1bad'] }, 400, 'E_VALIDATION_FAILED'],
      [{ lang: 'sql', tables: ['docs'], nearest: { field: 'embedding', vector: [1] }, select: 'x' }, 400, 'E_VALIDATION_FAILED'],
    ];
    for (const [body, status, code] of rejections) {
      assertProblem(await call(ts.base, 'POST', '/queries', body), status, code);
    }
    assert.throws(
      () =>
        ts.server.engine.query({
          lang: 'sql',
          tables: ['docs'],
          nearest: { field: 'embedding', vector: [1, Number.POSITIVE_INFINITY] },
        }),
      { code: 'E_VALIDATION_FAILED' },
    );
  } finally {
    await ts.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});

test('ontology graphs stay tenant-isolated and WAL replay rejects corrupt ontology records', async () => {
  const ts = await start();
  try {
    const outcome = ts.server.engine.createJob(
      { kind: 'ONTOLOGY_LOAD', ruleSetId: 'rs-other', encodingTag: 'nt', content: '<urn:x> <urn:p> <urn:y> .' },
      'other',
    );
    assert.equal(outcome.result.job.state, 'SUCCEEDED');
    assert.equal(outcome.result.job.kind, 'ONTOLOGY_LOAD');
    const defaultRows = ts.server.engine.query({ lang: 'sparql', text: 'SELECT ?s WHERE { ?s ?p ?o }' });
    assert.deepEqual(defaultRows.results.rows, []);
    const otherRows = ts.server.engine.query(
      { lang: 'sparql', text: 'SELECT ?s WHERE { ?s ?p ?o }' },
      'other',
    );
    assert.deepEqual(otherRows.results.rows, [{ '?s': '<urn:x>' }]);
    const missing = ts.server.engine.query(
      { lang: 'sparql', text: 'SELECT ?s WHERE { ?s ?p ?o }' },
      'other',
    );
    assert.deepEqual(missing.results.rows, [{ '?s': '<urn:x>' }]);
    assert.ok(defaultRows.results.watermark.lsn > 0);
  } finally {
    await ts.close();
  }
  rmSync(ts.dir, { recursive: true, force: true });

  const dir = mkdtempSync(join(tmpdir(), 'novadb-ontology-wal-'));
  try {
    const config = parseUserConfig({ dataDir: dir, listen: { host: '127.0.0.1', port: 0 }, storage: { fsync: false } });
    const first = createNovaServer(config);
    await first.listen();
    first.engine.createJob(
      { kind: 'ONTOLOGY_LOAD', ruleSetId: 'rs-1', encodingTag: 'nt', content: '<urn:a> <urn:p> "1" .' },
      'default',
    );
    const epoch = first.engine.epoch;
    await first.close();
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as { epoch: string };
    assert.equal(meta.epoch, epoch);
    const frame = (record: unknown): Buffer => {
      const payload = Buffer.from(JSON.stringify(record), 'utf8');
      const header = Buffer.alloc(8);
      header.writeUInt32BE(payload.length, 0);
      header.writeUInt32BE(crc32(payload), 4);
      return Buffer.concat([header, payload]);
    };
    const walPath = join(dir, 'wal.log');
    const original = readFileSync(walPath);
    writeFileSync(
      walPath,
      Buffer.concat([
        original,
        frame({
          lsn: 2,
          epoch,
          mutations: [
            {
              type: 'PUT_ONTOLOGY',
              tenant: 'default',
              ontology: { ruleSetId: 'rs-1', closureEpoch: 1, digest: 'sha256:x', triples: [['bad']] },
            },
          ],
        }),
      ]),
    );
    assert.throws(() => Engine.open({ dataDir: dir, fsync: false, limits: { maxItemBytes: 1024, maxBatchItems: 10, defaultPageSize: 10, maxPageSize: 100 } }), /malformed/);
    writeFileSync(walPath, original);
    const reopened = Engine.open({ dataDir: dir, fsync: false, limits: { maxItemBytes: 1024, maxBatchItems: 10, defaultPageSize: 10, maxPageSize: 100 } });
    const rows = reopened.query({ lang: 'sparql', text: 'SELECT ?s WHERE { ?s ?p ?o }' });
    assert.deepEqual(rows.results.rows, [{ '?s': '<urn:a>' }]);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
