import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { RDF_TYPE_IRI, XSD_NAMESPACE, serializeTerm } from '../src/ontology/index.ts';
import { parseNTriples, parseTrig, parseTurtle } from '../src/ontology/index.ts';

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

  const relativeBase = terms(['@base <rel/> .', '<x> <urn:p> <urn:o> .']);
  assert.deepEqual(relativeBase, ['<rel/x> <urn:p> <urn:o>']);

  const empty = parseTurtle('# only comments\n\n  # trailing\n');
  assert.deepEqual(empty, []);
});

test('Turtle preserves absolute IRIs verbatim and resolves relative ones against a document base', () => {
  assert.deepEqual(terms(['@prefix : <http://www.example.org> .', ':a :p :o .']), [
    '<http://www.example.orga> <http://www.example.orgp> <http://www.example.orgo>',
  ]);
  const withBase = parseTurtle('@prefix : <http://www.example.org> .\n:a :p <rel> .', 'doc.ttl');
  assert.equal(serializeTerm(withBase[0]!.subject), '<http://www.example.orga>');
  assert.equal(serializeTerm(withBase[0]!.object), '<rel>');
  const absoluteBase = parseTurtle('<http://www.example.org/> <urn:p> <urn:o> .', 'doc.ttl');
  assert.equal(serializeTerm(absoluteBase[0]!.subject), '<http://www.example.org/>');
  const schemeRelative = parseTurtle('<urn:s> <urn:p> <//other.example/x> .', 'doc.ttl');
  assert.equal(serializeTerm(schemeRelative[0]!.object), '<http://other.example/x>');
  expectError(() => parseTurtle('<x> <urn:p> <urn:o> .', 'http://[bad'), 'SPARQL_PARSE_ERROR');
});

test('Turtle and TriG parse blank-node records and named graph datasets', () => {
  const nt = parseNTriples('_:b1 <urn:p> "x" .\n_:b1 <urn:q> _:b1 .');
  assert.deepEqual(nt, [
    {
      subject: { kind: 'bnode', label: 'b1' },
      predicate: 'urn:p',
      object: { kind: 'literal', value: 'x', datatype: null, language: null },
    },
    {
      subject: { kind: 'bnode', label: 'b1' },
      predicate: 'urn:q',
      object: { kind: 'bnode', label: 'b1' },
    },
  ]);

  const dataset = parseTrig(
    [
      '@prefix : <urn:x> .',
      ':g1 { :a :p :o ; :q "lit" }',
      'GRAPH <urn:g2> { _:b :p ( 1 2 ) . }',
      '{ :d :p :o . }',
      'GRAPH :empty { }',
      'GRAPH <urn:g3> { :c :p :o . }',
    ].join('\n'),
    'http://base.example/doc.ttl',
  );
  assert.equal(dataset.defaultGraph.length, 1);
  assert.equal(serializeTerm(dataset.defaultGraph[0]!.subject), '<urn:xd>');
  assert.equal(dataset.namedGraphs.get('urn:xg1')?.length, 2);
  assert.equal(dataset.namedGraphs.get('urn:g2')?.length, 5);
  assert.deepEqual(dataset.namedGraphs.get('urn:xempty'), []);
  assert.equal(dataset.namedGraphs.get('urn:g3')?.length, 1);

  const reopened = parseTrig(
    [
      '@prefix : <urn:x> .',
      ':g1 { :a :p :o . } .',
      ':g1 { :b :p :o }',
      ':d :p :o .',
      '_:g { :x :p :o . }',
    ].join('\n'),
  );
  assert.equal(reopened.namedGraphs.get('urn:xg1')?.length, 2);
  assert.equal(reopened.defaultGraph.length, 1);
  assert.equal(reopened.namedGraphs.get('_:g')?.length, 1);

  const emptyProperty = parseTurtle('@prefix : <urn:x> . :s :p [] .');
  assert.equal(emptyProperty.length, 1);
  assert.equal(emptyProperty[0]!.object.kind, 'bnode');
  const emptySubject = parseTurtle('@prefix : <urn:x> . [] :p :o . :s :p _:b1.');
  assert.equal(emptySubject.length, 2);
  assert.ok(emptySubject.some((triple) => triple.subject.kind === 'bnode'));
  const trailing = emptySubject.find((triple) => triple.object.kind === 'bnode')?.object;
  assert.ok(trailing !== undefined && trailing.kind === 'bnode' && trailing.label === 'b1');
});

test('TriG rejects malformed graph blocks with named parse failures', () => {
  for (const doc of [
    'GRAPH { :a :p :o }',
    'GRAPH <urn:g> :a :p :o .',
    '@prefix : <urn:x> .\n:g { :a :p :o .',
    '@prefix : <urn:x> .\n:g { :a :p :o :b :p :o }',
    '<bad space> { :a :p :o }',
    '@base <http://[bad> .',
    '@base <//[bad> .',
  ]) {
    expectError(() => parseTrig(doc), 'SPARQL_PARSE_ERROR');
  }
});

test('Turtle predicate and object lists expand with a, separators and trailing semicolons', () => {
  const triples = terms([
    '@prefix : <http://example.org/> .',
    '@prefix a: <http://example.org/a/> .',
    'a:s a:p a:o .',
    ':end :p :tail.',
    ':s a :Type ; :p :o1 , :o2 ; ; :q :o3 ;; :r "x" ; .',
    ':s2 :p :o . # trailing comment',
    ':pl :rel [ :p :o1 ; ] .',
    ':s3 :rel [ :inner [ :deep :value ; ] ; ] .',
  ]);
  assert.deepEqual(triples, [
    '<http://example.org/a/s> <http://example.org/a/p> <http://example.org/a/o>',
    '<http://example.org/end> <http://example.org/p> <http://example.org/tail>',
    '<http://example.org/pl> <http://example.org/rel> _:b1',
    '<http://example.org/s2> <http://example.org/p> <http://example.org/o>',
    '<http://example.org/s3> <http://example.org/rel> _:b2',
    '<http://example.org/s> <http://example.org/p> <http://example.org/o1>',
    '<http://example.org/s> <http://example.org/p> <http://example.org/o2>',
    '<http://example.org/s> <http://example.org/q> <http://example.org/o3>',
    '<http://example.org/s> <http://example.org/r> "x"',
    `<http://example.org/s> <${RDF_TYPE_IRI}> <http://example.org/Type>`,
    '_:b1 <http://example.org/p> <http://example.org/o1>',
    '_:b2 <http://example.org/inner> _:b3',
    '_:b3 <http://example.org/deep> <http://example.org/value>',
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
    ['@prefix : <urn:x> . :s _:b :o .', 'blank node predicate'],
    ['@prefix : <urn:x> . :s :p _: .', 'empty blank node label'],
    ['@prefix : <urn:x> . :s :p _:. .', 'dot-only blank node label'],
    ['@prefix : <urn:x> . :s :p [ :q :o ]', 'missing final dot'],
    ['@prefix : <urn:x> . :s :p ( :a .', 'unterminated collection'],
    ['@prefix : <urn:x> . @prefix a.: <urn:y> .', 'bad prefix inside document'],
    ['@prefix : <urn:x> .\n<bad sp> <urn:p> <urn:o> .', 'space inside IRI'],
    ['@base <urn:x>', 'base without dot'],
    ['@base : <urn:x> .', 'base without IRI'],
    ['@base <http://base.example/> .\n<http://[bad> <urn:p> <urn:o> .', 'unresolvable IRI'],
    ['@prefix : <urn:x> .\n:s :p "a\\', 'trailing backslash string'],
    ['@prefix : <urn:x> .\n:s :p ex:a\\ .', 'dangling local escape'],
    ['@prefix : <urn:x> .\n:s :p ex:a%zz .', 'bad percent escape'],
    ['@prefix : <urn:x> .\n:s :p :o }', 'stray close brace'],
    ['@prefix : <urn:x> .\n:s :p "x"@ .', 'empty language tag'],
  ];
  for (const [doc, label] of bad) {
    const error = expectError(() => parseTurtle(doc), 'SPARQL_PARSE_ERROR');
    assert.ok(error.message.length > 0, label);
  }
});

test('Turtle parses blank-node labels, property lists and collections deterministically', () => {
  const labelled = parseTurtle('@prefix : <urn:x> . _:b1 :p _:b1 ; :q :o .');
  assert.deepEqual(labelled, [
    { subject: { kind: 'bnode', label: 'b1' }, predicate: 'urn:xp', object: { kind: 'bnode', label: 'b1' } },
    { subject: { kind: 'bnode', label: 'b1' }, predicate: 'urn:xq', object: { kind: 'iri', iri: 'urn:xo' } },
  ]);

  const list = parseTurtle('@prefix : <urn:x> . :s :p ( :a "b" 3 ) .');
  const first = list.find((triple) => triple.predicate.endsWith('#first') && triple.subject.kind === 'bnode');
  assert.ok(first !== undefined);
  assert.equal(serializeTerm(first.object), '<urn:xa>');
  const rest = list.find((triple) => triple.predicate.endsWith('#rest'));
  assert.ok(rest !== undefined && rest.object.kind === 'bnode');
  const tailRest = list.find(
    (triple) => triple.predicate.endsWith('#rest') && triple.object.kind === 'iri',
  );
  assert.equal(serializeTerm(tailRest!.object), '<http://www.w3.org/1999/02/22-rdf-syntax-ns#nil>');
  assert.equal(list.length, 7);

  assert.deepEqual(parseTurtle('@prefix : <urn:x> . :s :p () .'), [
    {
      subject: { kind: 'iri', iri: 'urn:xs' },
      predicate: 'urn:xp',
      object: { kind: 'iri', iri: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#nil' },
    },
  ]);

  const propertyList = parseTurtle('@prefix : <urn:x> . :s :p [ :q :o ] . [ :r :t ] .');
  const anonymousSubjects = propertyList.filter((triple) => triple.subject.kind === 'bnode');
  assert.equal(anonymousSubjects.length, 2);
  const labels = new Set(propertyList.flatMap((triple) => [
    triple.subject.kind === 'bnode' ? triple.subject.label : null,
    triple.object.kind === 'bnode' ? triple.object.label : null,
  ].filter((label): label is string => label !== null)));
  assert.equal(labels.size, 2);

  const collision = parseTurtle('@prefix : <urn:x> . :s :p [ :q :o ] . _:b1 :r :t .');
  const collisionLabels = new Set(collision.flatMap((triple) => [
    triple.subject.kind === 'bnode' ? triple.subject.label : null,
    triple.object.kind === 'bnode' ? triple.object.label : null,
  ].filter((label): label is string => label !== null)));
  assert.equal(collisionLabels.size, 2);
  assert.ok(collisionLabels.has('b1'));
  for (const label of collisionLabels) {
    if (label !== 'b1') assert.notEqual(label, 'b1');
  }

  const nested = parseTurtle('@prefix : <urn:x> . :s :p [ :q ( 1 2 ) ] .');
  assert.equal(nested.length, 6);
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
      content: '@prefix : <urn:x> . _:b :p [ :q :o ] ; :r ( 1 2 ) .',
    });
    assert.equal(blank.status, 202, JSON.stringify(blank.json));
    const blankQuery = await call(reopened.base, 'POST', '/queries', {
      lang: 'sparql',
      ruleSetId: 'turtle-blank',
      text: 'SELECT ?v WHERE { ?s <urn:xr> ?v . ?v <http://www.w3.org/1999/02/22-rdf-syntax-ns#rest> ?tail }',
    });
    assert.equal(blankQuery.status, 200, JSON.stringify(blankQuery.json));
    const blankRows = asRecord(asRecord(blankQuery.json!.results)).rows as Record<string, unknown>[];
    assert.equal(blankRows.length, 1);
    assert.match(JSON.stringify(blankRows[0]!['?v']), /^\{"bnode":"b[0-9]+"\}$/);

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

test('ONTOLOGY_LOAD accepts TriG named graphs, serves GRAPH/FROM and replays them', async () => {
  const trig = [
    '@prefix : <urn:x> .',
    ':g1 { :a :p "one" . }',
    'GRAPH :g2 { :b :p "two" . }',
    ':default :p "d" .',
  ].join('\n');
  const ts = await start();
  let reopened: TestServer | undefined;
  try {
    const loaded = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'trig-rs',
      encodingTag: 'trig',
      content: trig,
    });
    assert.equal(loaded.status, 202, JSON.stringify(loaded.json));
    const jobId = asRecord(asRecord(loaded.json!.results)).jobId as string;
    const job = asRecord(
      asRecord((await call(ts.base, 'GET', `/jobs/${jobId}`)).json).results,
    ).job as Record<string, unknown>;
    const result = asRecord(job.result);
    assert.equal(result.tripleCount, 3);
    assert.equal(result.namedGraphCount, 2);

    const graphQuery = async (base: string, text: string): Promise<Record<string, unknown>[]> => {
      const response = await call(base, 'POST', '/queries', {
        lang: 'sparql',
        ruleSetId: 'trig-rs',
        text,
      });
      assert.equal(response.status, 200, JSON.stringify(response.json));
      return asRecord(asRecord(response.json!.results)).rows as Record<string, unknown>[];
    };

    assert.deepEqual(
      await graphQuery(ts.base, 'SELECT ?o WHERE { GRAPH <urn:xg1> { ?s <urn:xp> ?o } }'),
      [{ '?o': 'one' }],
    );
    assert.deepEqual(
      await graphQuery(
        ts.base,
        'SELECT ?g ?o WHERE { GRAPH ?g { ?s <urn:xp> ?o } } ORDER BY ?g',
      ),
      [
        { '?g': '<urn:xg1>', '?o': 'one' },
        { '?g': '<urn:xg2>', '?o': 'two' },
      ],
    );
    assert.deepEqual(
      await graphQuery(ts.base, 'SELECT ?o WHERE { ?s <urn:xp> ?o }'),
      [{ '?o': 'd' }],
    );
    assert.deepEqual(
      await graphQuery(ts.base, 'SELECT ?o FROM <urn:xg2> WHERE { ?s <urn:xp> ?o }'),
      [{ '?o': 'two' }],
    );
    assert.deepEqual(
      await graphQuery(
        ts.base,
        'SELECT ?g ?o FROM NAMED <urn:xg1> WHERE { GRAPH ?g { ?s <urn:xp> ?o } }',
      ),
      [{ '?g': '<urn:xg1>', '?o': 'one' }],
    );
    const second = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'trig-rs-2',
      encodingTag: 'trig',
      content: '@prefix : <urn:x> . :g2 { :c :p "three" . }',
    });
    assert.equal(second.status, 202, JSON.stringify(second.json));
    const merged = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      text: 'SELECT ?o WHERE { GRAPH <urn:xg2> { ?s <urn:xp> ?o } } ORDER BY ?o',
    });
    assert.equal(merged.status, 200, JSON.stringify(merged.json));
    assert.deepEqual(asRecord(asRecord(merged.json!.results)).rows, [
      { '?o': 'three' },
      { '?o': 'two' },
    ]);

    await ts.close();
    reopened = await start(ts.dir);
    assert.deepEqual(
      await graphQuery(reopened.base, 'SELECT ?o WHERE { GRAPH <urn:xg2> { ?s <urn:xp> ?o } }'),
      [{ '?o': 'two' }],
    );
  } finally {
    await ts.close().catch(() => undefined);
    if (reopened !== undefined) await reopened.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});

test('ONTOLOGY_LOAD accepts RDF/XML documents and serves them through SPARQL', async () => {
  const rdfxml = [
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="urn:rx#">',
    '  <rdf:Description rdf:about="urn:rx#a">',
    '    <ex:name>Ada</ex:name>',
    '    <ex:child rdf:resource="urn:rx#b"/>',
    '  </rdf:Description>',
    '</rdf:RDF>',
  ].join('\n');
  const ts = await start();
  try {
    const loaded = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rdfxml-rs',
      encodingTag: 'rdfxml',
      content: rdfxml,
    });
    assert.equal(loaded.status, 202, JSON.stringify(loaded.json));
    const jobId = asRecord(asRecord(loaded.json!.results)).jobId as string;
    const job = asRecord(
      asRecord((await call(ts.base, 'GET', `/jobs/${jobId}`)).json).results,
    ).job as Record<string, unknown>;
    assert.equal(asRecord(job.result).tripleCount, 2);

    const response = await call(ts.base, 'POST', '/queries', {
      lang: 'sparql',
      ruleSetId: 'rdfxml-rs',
      text: 'SELECT ?name WHERE { ?s <urn:rx#child> ?c . ?s <urn:rx#name> ?name }',
    });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(asRecord(asRecord(response.json!.results)).rows, [{ '?name': 'Ada' }]);

    const bad = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rdfxml-bad',
      encodingTag: 'rdfxml',
      content: '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description></rdf:RDF>',
    });
    assert.equal(bad.status, 422, JSON.stringify(bad.json));
    assert.equal(bad.json!.code, 'SPARQL_PARSE_ERROR');
  } finally {
    await ts.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});
