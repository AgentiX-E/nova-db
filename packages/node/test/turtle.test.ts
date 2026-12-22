import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { RDF_TYPE_IRI, XSD_NAMESPACE, serializeTerm } from '@agentix-e/novadb-core-ontology';
import { parseTurtle } from '@agentix-e/novadb-core-ontology';

function terms(lines: readonly string[]): string[] {
  return parseTurtle(lines.join('\n')).map(
    (triple) => `${serializeTerm(triple.subject)} <${triple.predicate}> ${serializeTerm(triple.object)}`,
  );
}

function expectError(action: () => unknown, code: string, feature?: string): NovaError {
  let captured: NovaError | undefined;
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    captured = error;
    return error.code === code;
  });
  if (feature !== undefined) {
    assert.ok(captured !== undefined);
    assert.equal(captured!.context?.feature, feature);
  }
  return captured!;
}

test('Turtle directives resolve prefixes, bases and relative IRIs', () => {
  const triples = terms([
    '@prefix : <http://example.org/> .',
    'prefix ex: <http://example.org/v/>',
    'PrEfIx dot.ted: <http://example.org/d/>',
    ':alice ex:name "Alice" .',
    'dot.ted:item :ref :alice .',
    ':emptyLocal :is <http://example.org/> .',
  ]);
  assert.deepEqual(triples, [
    '<http://example.org/alice> <http://example.org/v/name> "Alice"',
    '<http://example.org/d/item> <http://example.org/ref> <http://example.org/alice>',
    '<http://example.org/emptyLocal> <http://example.org/is> <http://example.org/>',
  ]);

  const based = terms([
    '@base <http://base.example/dir/> .',
    '<a> <b> <#frag> .',
    '<../up> <http://absolute.example/p> <http://absolute.example/o> .',
    'BASE <http://second.example/root/>',
    '<c> <http://absolute.example/p> <d> .',
  ]);
  assert.deepEqual(based, [
    '<http://base.example/dir/a> <http://base.example/dir/b> <http://base.example/dir/#frag>',
    '<http://base.example/up> <http://absolute.example/p> <http://absolute.example/o>',
    '<http://second.example/root/c> <http://absolute.example/p> <http://second.example/root/d>',
  ]);

  const relative = terms(['<rel> <urn:p> <urn:o> .']);
  assert.deepEqual(relative, ['<rel> <urn:p> <urn:o>']);

  const empty = parseTurtle('# only comments\n\n  # trailing\n');
  assert.deepEqual(empty, []);
});

test('Turtle predicate and object lists expand with a, separators and trailing semicolons', () => {
  const triples = terms([
    '@prefix : <http://example.org/> .',
    '@prefix a: <http://example.org/a/> .',
    'a:s a:p a:o .',
    ':end :p :tail.',
    ':s a :Type ; :p :o1 , :o2 ; ; :q :o3 ;; :r "x" ; .',
    ':s2 :p :o . # trailing comment',
  ]);
  assert.deepEqual(triples, [
    '<http://example.org/a/s> <http://example.org/a/p> <http://example.org/a/o>',
    '<http://example.org/end> <http://example.org/p> <http://example.org/tail>',
    '<http://example.org/s2> <http://example.org/p> <http://example.org/o>',
    '<http://example.org/s> <http://example.org/p> <http://example.org/o1>',
    '<http://example.org/s> <http://example.org/p> <http://example.org/o2>',
    '<http://example.org/s> <http://example.org/q> <http://example.org/o3>',
    '<http://example.org/s> <http://example.org/r> "x"',
    `<http://example.org/s> <${RDF_TYPE_IRI}> <http://example.org/Type>`,
  ]);

  const duplicates = parseTurtle('<urn:s> <urn:p> <urn:o> .\n<urn:s> <urn:p> <urn:o> .\n');
  assert.equal(duplicates.length, 1);
});

test('Turtle prefixed locals support escapes, percent codes, colons and interior dots', () => {
  const triples = terms([
    '@prefix ex: <http://example.org/> .',
    'ex:a\\.b ex:lat\\-long ex:v:1 .',
    'ex:%41 ex:slash\\/x ex:x..y .',
    'ex:dots ex:item ex:tail.',
    'ex:plus\\+1 ex:q ex:final .',
    'ex:unicode\u00e9 ex:q ex:v .',
  ]);
  assert.deepEqual(triples, [
    '<http://example.org/%41> <http://example.org/slash/x> <http://example.org/x..y>',
    '<http://example.org/a.b> <http://example.org/lat-long> <http://example.org/v:1>',
    '<http://example.org/dots> <http://example.org/item> <http://example.org/tail>',
    '<http://example.org/plus+1> <http://example.org/q> <http://example.org/final>',
    '<http://example.org/unicode\u00e9> <http://example.org/q> <http://example.org/v>',
  ]);
});

test('Turtle literals cover quotes, escapes, language tags, datatypes and numeric forms', () => {
  const triples = terms([
    '@prefix : <http://example.org/> .',
    '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
    ':s :a "double" , \'single\' , """long "quote" text""" , \'\'\'long \'quote\' text\'\'\' .',
    ':s :b "esc\\t\\b\\n\\r\\f\\"\\\'\\\\\\u0041\\U0001F600" .',
    ':s :c "bonjour"@fr-CA , "plain" , "7"^^xsd:integer , "8"^^ <urn:custom> .',
    ':s :d 1 , -5 , +7 , 1.5 , .5 , +4.2E9 , 1e3 , 1.e-3 , -0.5e+2 .',
    ':s :e true , false.',
  ]);
  assert.ok(triples.includes('<http://example.org/s> <http://example.org/a> "double"'));
  assert.ok(triples.includes('<http://example.org/s> <http://example.org/a> "single"'));
  assert.ok(triples.includes('<http://example.org/s> <http://example.org/a> "long \\"quote\\" text"'));
  assert.ok(triples.includes('<http://example.org/s> <http://example.org/a> "long \'quote\' text"'));
  assert.ok(
    triples.includes(
      '<http://example.org/s> <http://example.org/b> "esc\\t\\b\\n\\r\\f\\"\'\\\\A\u{1F600}"',
    ),
  );
  assert.ok(triples.includes('<http://example.org/s> <http://example.org/c> "bonjour"@fr-CA'));
  assert.ok(triples.includes('<http://example.org/s> <http://example.org/c> "plain"'));
  assert.ok(
    triples.includes(
      `<http://example.org/s> <http://example.org/c> "7"^^<${XSD_NAMESPACE}integer>`,
    ),
  );
  assert.ok(triples.includes('<http://example.org/s> <http://example.org/c> "8"^^<urn:custom>'));
  const numeric = triples.filter((line) => line.includes('<http://example.org/d>'));
  assert.deepEqual(numeric, [
    `<http://example.org/s> <http://example.org/d> "+4.2E9"^^<${XSD_NAMESPACE}double>`,
    `<http://example.org/s> <http://example.org/d> "+7"^^<${XSD_NAMESPACE}integer>`,
    `<http://example.org/s> <http://example.org/d> "-0.5e+2"^^<${XSD_NAMESPACE}double>`,
    `<http://example.org/s> <http://example.org/d> "-5"^^<${XSD_NAMESPACE}integer>`,
    `<http://example.org/s> <http://example.org/d> ".5"^^<${XSD_NAMESPACE}decimal>`,
    `<http://example.org/s> <http://example.org/d> "1"^^<${XSD_NAMESPACE}integer>`,
    `<http://example.org/s> <http://example.org/d> "1.5"^^<${XSD_NAMESPACE}decimal>`,
    `<http://example.org/s> <http://example.org/d> "1.e-3"^^<${XSD_NAMESPACE}double>`,
    `<http://example.org/s> <http://example.org/d> "1e3"^^<${XSD_NAMESPACE}double>`,
  ]);
  const booleans = triples.filter((line) => line.includes('<http://example.org/e>'));
  assert.deepEqual(booleans, [
    `<http://example.org/s> <http://example.org/e> "false"^^<${XSD_NAMESPACE}boolean>`,
    `<http://example.org/s> <http://example.org/e> "true"^^<${XSD_NAMESPACE}boolean>`,
  ]);
});

test('Turtle IRI escapes and unicode code points parse inside IRI references', () => {
  const triples = terms([
    '<urn:a\\u0062> <urn:p> <urn:\\U0001F600> .',
    '<http://example.org/x> <http://example.org/p> <http://example.org/y> .',
  ]);
  assert.deepEqual(triples, [
    '<http://example.org/x> <http://example.org/p> <http://example.org/y>',
    '<urn:ab> <urn:p> <urn:\u{1F600}>',
  ]);
});

test('Turtle rejects malformed documents with named parse failures', () => {
  const bad: readonly (readonly [string, string])[] = [
    ['@prefix', 'lone prefix keyword'],
    ['<urn:a', 'unterminated IRI at end of input'],
    ['@prefix : <urn:x>', 'prefix directive missing dot'],
    ['@prefix : foo .', 'prefix namespace not an IRI'],
    ['@prefix : <urn:x> .\n:s :p :-foo .', 'local part starting with hyphen'],
    ['@prefix : <urn:x> .\n:s a', 'trailing a predicate'],
    ['@prefix : <urn:x> .\n:s :p true', 'boolean at end of input'],
    ['@prefix a <urn:x> .', 'prefix name without colon'],
    ['@prefix 1a: <urn:x> .', 'prefix starting with digit'],
    ['@prefix _a: <urn:x> .', 'prefix starting with underscore'],
    ['@prefix a.: <urn:x> .', 'prefix ending with dot'],
    ['@prefix : <urn:x> .\n@prefix a.: <urn:y> .', 'late bad prefix'],
    [':s :p :o .', 'undefined default prefix'],
    ['@prefix a: <urn:x> .\na:s b:p a:o .', 'undefined prefix b'],
    ['@prefix : <urn:x> .\n:s :p :o', 'missing dot'],
    ['@prefix : <urn:x> .\n:s :p', 'missing object'],
    ['@prefix : <urn:x> .\n:p :o .', 'empty subject'],
    ['<urn:a <urn:p> <urn:o> .', 'unclosed IRI'],
    ['<urn:a b> <urn:p> <urn:o> .', 'space in IRI'],
    ['<urn:\\u12> <urn:p> <urn:o> .', 'short unicode escape'],
    ['<urn:\\n> <urn:p> <urn:o> .', 'non unicode IRI escape'],
    ['<urn:\\U00110000> <urn:p> <urn:o> .', 'out of range code point'],
    ['<urn:s> <urn:p> "unterminated .', 'unterminated string'],
    ['<urn:s> <urn:p> "a\nb" .', 'newline in short string'],
    ['<urn:s> <urn:p> "bad\\x" .', 'unknown escape'],
    ['<urn:s> <urn:p> "bad\\u00" .', 'short string unicode escape'],
    ['<urn:s> <urn:p> "x"@1 .', 'invalid language tag'],
    ['<urn:s> <urn:p> + .', 'lone sign'],
    ['<urn:s> <urn:p> 12abc .', 'numeric with name suffix'],
    ['<urn:s> <urn:p> truex .', 'boolean-like bare word'],
    ['<urn:s> <urn:p> .', 'dot as object'],
    ['@prefix : <urn:x> .\n:s :p (:a) .', 'collection object'],
    ['@prefix : <urn:x> . ( ) :p :o .', 'collection subject'],
    ['@prefix : <urn:x> . _:b :p :o .', 'blank node subject'],
    ['@prefix : <urn:x> . [ ] :p :o .', 'blank node property list subject'],
    ['@prefix : <urn:x> . :s _:b :o .', 'blank node predicate'],
    ['@prefix : <urn:x> . :s :p _:b .', 'blank node object'],
    ['@prefix : <urn:x> . :s :p [ :q :o ] .', 'blank node property list object'],
    ['@prefix : <urn:x> . @prefix a.: <urn:y> .', 'bad prefix inside document'],
    ['@prefix : <urn:x> .\n<bad sp> <urn:p> <urn:o> .', 'space inside IRI'],
    ['@base <urn:x>', 'base without dot'],
    ['@base : <urn:x> .', 'base without IRI'],
    ['@base <rel> .', 'relative base without prior base'],
    ['@base <http://base.example/> .\n<http://[bad> <urn:p> <urn:o> .', 'unresolvable IRI'],
    ['@prefix : <urn:x> .\n:s :p "a\\', 'trailing backslash string'],
    ['@prefix : <urn:x> .\n:s :p ex:a\\ .', 'dangling local escape'],
    ['@prefix : <urn:x> .\n:s :p ex:a%zz .', 'bad percent escape'],
    ['@prefix : <urn:x> .\n:s :p :o }', 'stray close brace'],
    ['@prefix : <urn:x> .\n:s :p "x"@ .', 'empty language tag'],
  ];
  for (const [doc, label] of bad) {
    const shouldBeUnsupported = label.includes('blank node') || label.includes('collection');
    if (shouldBeUnsupported) continue;
    const error = expectError(() => parseTurtle(doc), 'SPARQL_PARSE_ERROR');
    assert.ok(error.message.length > 0, label);
  }

  const unsupported: readonly [string, string, string][] = [
    ['@prefix : <urn:x> . _:b :p :o .', 'RDF_BLANK_NODE', 'blank label subject'],
    ['@prefix : <urn:x> . [] :p :o .', 'RDF_BLANK_NODE', 'empty bnode subject'],
    ['@prefix : <urn:x> . :s :p [ :q :o ] .', 'RDF_BLANK_NODE', 'nested bnode object'],
    ['@prefix : <urn:x> . :s :p _:b .', 'RDF_BLANK_NODE', 'blank label object'],
    ['@prefix : <urn:x> . :s _:p :o .', 'RDF_BLANK_NODE', 'blank predicate'],
    ['@prefix : <urn:x> . :s :p (:a :b) .', 'RDF_COLLECTION', 'collection object'],
    ['@prefix : <urn:x> . ( ) :p :o .', 'RDF_COLLECTION', 'empty collection subject'],
  ];
  for (const [doc, feature] of unsupported) {
    expectError(() => parseTurtle(doc), 'E_SEMANTIC_UNSUPPORTED', feature);
  }
});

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
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), 'novadb-turtle-'));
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

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

const TURTLE_DOC = [
  '@prefix : <http://example.org/> .',
  '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
  ':alice a :Person ; :name "Alice"@en ; :age 30 ; :active true ; :score 1.5 .',
  ':bob :name "Bob" ; :age 25 ; :active false .',
  ':carol :name "Carol" ; :age 35 .',
].join('\n');

test('ONTOLOGY_LOAD accepts Turtle, persists it and serves SPARQL over it', async () => {
  const ts = await start();
  let reopened: TestServer | undefined;
  try {
    const loaded = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'turtle-rs',
      encodingTag: 'ttl',
      content: TURTLE_DOC,
    });
    assert.equal(loaded.status, 202, JSON.stringify(loaded.json));
    const jobId = asRecord(asRecord(loaded.json!.results)).jobId as string;
    const job = asRecord(
      asRecord((await call(ts.base, 'GET', `/jobs/${jobId}`)).json).results,
    ).job as Record<string, unknown>;
    const result = asRecord(job.result);
    assert.equal(result.ruleSetId, 'turtle-rs');
    assert.equal(result.tripleCount, 10);
    assert.equal(result.closureEpoch, 1);
    assert.equal(asRecord(job.params).encodingTag, 'ttl');

    const query = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      ruleSetId: 'turtle-rs',
      text: 'SELECT ?s ?age WHERE { ?s <http://example.org/age> ?age ; <http://example.org/active> ?a . FILTER(?a) } ORDER BY ?age',
    });
    assert.equal(query.status, 200, JSON.stringify(query.json));
    const rows = asRecord(asRecord(query.json!.results)).rows as Record<string, unknown>[];
    assert.deepEqual(rows, [{ '?s': '<http://example.org/alice>', '?age': 30 }]);

    await ts.close();
    reopened = await start(ts.dir);
    const afterRestart = await call(reopened.base, 'POST', '/queries', {
      lang: 'sparql',
      ruleSetId: 'turtle-rs',
      text: 'SELECT (COUNT(*) AS ?n) WHERE { ?s a <http://example.org/Person> }',
    });
    assert.equal(afterRestart.status, 200, JSON.stringify(afterRestart.json));
    const countRows = asRecord(asRecord(afterRestart.json!.results)).rows as Record<
      string,
      unknown
    >[];
    assert.deepEqual(countRows, [{ '?n': 1 }]);

    const invalid = await call(reopened.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'turtle-bad',
      encodingTag: 'ttl',
      content: '@prefix : <urn:x> . :s :p .',
    });
    assert.equal(invalid.status, 422, JSON.stringify(invalid.json));
    assert.equal(invalid.json!.code, 'SPARQL_PARSE_ERROR');

    const blank = await call(reopened.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'turtle-blank',
      encodingTag: 'ttl',
      content: '@prefix : <urn:x> . _:b :p :o .',
    });
    assert.equal(blank.status, 422, JSON.stringify(blank.json));
    assert.equal(blank.json!.code, 'E_SEMANTIC_UNSUPPORTED');

    for (const encodingTag of ['xml', 'nq']) {
      const bad = await call(reopened.base, 'POST', '/jobs', {
        kind: 'ONTOLOGY_LOAD',
        ruleSetId: 'codec-bad',
        encodingTag,
        content: TURTLE_DOC,
      });
      assert.equal(bad.status, 400, JSON.stringify(bad.json));
      assert.equal(bad.json!.code, 'BAD_CODEC');
    }
  } finally {
    await ts.close().catch(() => undefined);
    if (reopened !== undefined) await reopened.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});
