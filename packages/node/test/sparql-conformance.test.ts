import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import { parseNTriples } from '../src/ontology/index.ts';
import {
  collectSparqlServices,
  evaluateSparql,
  type SparqlEvaluation,
} from '../src/ontology/index.ts';

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF_FIRST = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#first';
const RDF_REST = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#rest';
const RDF_NIL = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#nil';

function graph(lines: readonly string[]): ReturnType<typeof parseNTriples> {
  return parseNTriples(lines.join('\n'));
}

const DATA = graph([
  `<urn:a> <urn:p> <urn:b> .`,
  `<urn:a> <urn:q> "x" .`,
  `<urn:a> <urn:knows> <urn:b> .`,
  `<urn:b> <urn:name> "Bob" .`,
  `<urn:b> <urn:p> "2"^^<${XSD}integer> .`,
  `<urn:c> <urn:name> "Carol" .`,
  `<urn:items> <urn:list> <urn:l1> .`,
  `<urn:l1> <${RDF_FIRST}> <urn:a> .`,
  `<urn:l1> <${RDF_REST}> <urn:l2> .`,
  `<urn:l2> <${RDF_FIRST}> <urn:b> .`,
  `<urn:l2> <${RDF_REST}> <${RDF_NIL}> .`,
  `<urn:nil> <urn:empty> <${RDF_NIL}> .`,
]);

function run(text: string, triples = DATA): SparqlEvaluation {
  return evaluateSparql(text, triples, { maxPathSteps: 100 });
}

function expectError(action: () => unknown, code: string, feature?: string): NovaError {
  let captured: NovaError | undefined;
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, code);
    if (feature !== undefined) assert.equal(error.context?.feature, feature);
    captured = error;
    return true;
  });
  return captured!;
}

test('SPARQL strings decode short, single-quoted, long and unicode escapes', () => {
  const escaped = run(
    'SELECT ("\\b\\t\\n\\r\\f\\"\\\'\\\\\\u0041\\U0001F46A" AS ?v) {}',
  ).rows[0]?.['?v'];
  assert.equal(escaped, '\b\t\n\r\f"\'\\A\u{1F46A}');
  assert.deepEqual(run("SELECT ('it\\'s' AS ?v) {}").rows, [{ '?v': "it's" }]);
  assert.deepEqual(run('SELECT ("""line1\nline2""" AS ?v) {}').rows, [{ '?v': 'line1\nline2' }]);
  assert.deepEqual(run("SELECT ('''single multi\nline''' AS ?v) {}").rows, [
    { '?v': 'single multi\nline' },
  ]);
  assert.deepEqual(run("SELECT ('plain' AS ?v) {}").rows, [{ '?v': 'plain' }]);
  assert.deepEqual(run('SELECT ("quoted \\"inner\\"" AS ?v) {}').rows, [
    { '?v': 'quoted "inner"' },
  ]);
  for (const text of [
    'SELECT ("\\u12" AS ?v) {}',
    'SELECT ("\\uGGGG" AS ?v) {}',
    'SELECT ("\\U00110000" AS ?v) {}',
    'SELECT ("\\uD800" AS ?v) {}',
    "SELECT ('unterminated AS ?v) {}",
    'SELECT ("line\nbreak" AS ?v) {}',
    'SELECT ("\\q" AS ?v) {}',
  ]) {
    expectError(() => run(text), 'SPARQL_PARSE_ERROR');
  }
});

test('SPARQL blank node property lists and collections match existential patterns', () => {
  const propertyList = run('PREFIX : <urn:> SELECT ?X WHERE { [ :p|:q ?X ] }');
  assert.deepEqual(
    propertyList.rows.map((row) => row['?X']).sort(),
    ['<urn:b>', 'x', 2].sort(),
  );
  assert.equal(propertyList.operators.includes('BGP'), true);
  assert.deepEqual(
    run('PREFIX : <urn:> SELECT ?s WHERE { ?s :knows [ :name "Bob" ] }').rows,
    [{ '?s': '<urn:a>' }],
  );
  assert.deepEqual(
    run('PREFIX : <urn:> SELECT ?s WHERE { [ :p ?o ; :q "x" ; ] . ?s :knows ?o }').rows,
    [{ '?s': '<urn:a>' }],
  );
  assert.deepEqual(
    run('PREFIX : <urn:> SELECT ?x ?y WHERE { :items :list ( ?x ?y ) }').rows,
    [{ '?x': '<urn:a>', '?y': '<urn:b>' }],
  );
  assert.deepEqual(
    run('PREFIX : <urn:> SELECT ?v WHERE { :items :list ( [ :name ?v ] [ :p "2" ] ) }').rows,
    [],
  );
  assert.deepEqual(
    run(`PREFIX : <urn:> SELECT ?s WHERE { ?s :empty () }`).rows,
    [{ '?s': '<urn:nil>' }],
  );
  assert.deepEqual(run('PREFIX : <urn:> SELECT * WHERE { :a :p [] }').rows, [{}]);
  assert.deepEqual(run('PREFIX : <urn:> SELECT * WHERE { [ :p ?o ] }').rows, [
    { '?o': '<urn:b>' },
    { '?o': 2 },
  ]);
  assert.deepEqual(run('PREFIX : <urn:> SELECT DISTINCT * WHERE { [ :p ?o ] }').rows, [
    { '?o': '<urn:b>' },
    { '?o': 2 },
  ]);
  const labelled = run(
    'PREFIX : <urn:> SELECT ?s ?o WHERE { _:a :p ?o . ?s :knows _:a }',
  );
  assert.deepEqual(labelled.rows, [{ '?s': '<urn:a>', '?o': 2 }]);
  assert.deepEqual(
    run('PREFIX : <urn:> SELECT ?o WHERE { ?s :p ( [ :name ?o ] ) }').rows,
    [],
  );
  expectError(() => run('PREFIX : <urn:> SELECT * WHERE { _: :p ?o }'), 'SPARQL_PARSE_ERROR');
});

test('SPARQL subqueries work braced, nested, optional and union scoped', () => {
  assert.deepEqual(
    run('SELECT ?s WHERE { { SELECT ?s WHERE { ?s <urn:p> <urn:b> } } }').rows.map((row) => row['?s']).sort(),
    ['<urn:a>'],
  );
  assert.deepEqual(
    run('SELECT * WHERE { SELECT ?s WHERE { ?s <urn:p> <urn:b> } }').rows.map((row) => row['?s']).sort(),
    ['<urn:a>'],
  );
  const union = run(
    'SELECT ?s WHERE { { SELECT ?s WHERE { ?s <urn:p> <urn:b> } } UNION { SELECT ?s WHERE { ?s <urn:name> "Carol" } } }',
  );
  assert.deepEqual(union.rows.map((row) => row['?s']).sort(), ['<urn:a>', '<urn:c>'].sort());
  assert.deepEqual(
    run('SELECT ?s WHERE { { SELECT ?s WHERE { ?s <urn:p> <urn:b> } } }').operators.includes('SUBQUERY'),
    true,
  );
  expectError(() => run('SELECT * { {} SELECT * { ?s ?p ?o } }'), 'SPARQL_PARSE_ERROR');
  expectError(() => run('SELECT (1 AS ?X) { SELECT (2 AS ?X) {} }'), 'SPARQL_PARSE_ERROR');
  expectError(() => run('SELECT (1 AS ?X) (2 AS ?X) {}'), 'SPARQL_PARSE_ERROR');
  expectError(() => run('SELECT ?x (1 AS ?x) {}'), 'SPARQL_PARSE_ERROR');
  expectError(() => run('SELECT (1 AS ?x) WHERE { ?s ?p ?x }'), 'SPARQL_PARSE_ERROR');
});

test('SPARQL IN empty lists, zero-variable VALUES and GROUP_CONCAT separators', () => {
  assert.deepEqual(
    run('SELECT ?v WHERE { ?s <urn:p> ?v FILTER(?v NOT IN()) }').rows,
    [{ '?v': '<urn:b>' }, { '?v': 2 }],
  );
  assert.deepEqual(run('SELECT ?v WHERE { ?s <urn:p> ?v FILTER(?v IN()) }').rows, []);
  assert.deepEqual(
    run('SELECT ?s WHERE { ?s <urn:p> ?o . VALUES () { () } }').rows.map((row) => row['?s']).sort(),
    ['<urn:a>', '<urn:b>'],
  );
  assert.deepEqual(run('SELECT ?s WHERE { ?s <urn:p> ?o . VALUES () { } }').rows, []);
  assert.deepEqual(
    run("SELECT (GROUP_CONCAT(?v; SEPARATOR=';') AS ?joined) WHERE { ?s <urn:p> ?v }").rows,
    [{ '?joined': 'urn:b;2' }],
  );
});

test('SPARQL GRAPH and dataset clauses parse but reject unsupported evaluation', () => {
  for (const query of [
    'SELECT * WHERE { GRAPH ?g { ?s ?p ?o } }',
    'SELECT * WHERE { GRAPH SILENT <urn:g> { ?s ?p ?o } }',
    'SELECT * FROM <urn:g> WHERE { ?s ?p ?o }',
    'SELECT * FROM NAMED <urn:g> WHERE { ?s ?p ?o }',
    'ASK FROM <urn:g> WHERE { ?s ?p ?o }',
    'CONSTRUCT { ?s ?p ?o } FROM <urn:g> WHERE { ?s ?p ?o }',
    'CONSTRUCT FROM <urn:g> WHERE { ?s ?p ?o }',
    'DESCRIBE ?s FROM <urn:g> WHERE { ?s ?p ?o }',
  ]) {
    assert.doesNotThrow(() => collectSparqlServices(query), query);
    const feature = query.includes('GRAPH') ? 'NAMED_GRAPH' : 'DATASET_CLAUSE';
    expectError(() => run(query), 'E_SEMANTIC_UNSUPPORTED', feature);
  }
  expectError(
    () => run('SELECT * WHERE { GRAPH <urn:g> { ?s ?p ?o } }'),
    'E_SEMANTIC_UNSUPPORTED',
    'NAMED_GRAPH',
  );
  expectError(() => run('SELECT * WHERE { GRAPH { ?s ?p ?o } }'), 'SPARQL_PARSE_ERROR');
  expectError(() => run('SELECT * FROM WHERE { ?s ?p ?o }'), 'SPARQL_PARSE_ERROR');
  assert.doesNotThrow(() =>
    collectSparqlServices('PREFIX : <urn:> SELECT (:function(?x +?y) AS ?F) ?z {}'),
  );
  expectError(
    () => run('PREFIX : <urn:> SELECT (:function(?x +?y) AS ?F) ?z {}'),
    'E_SEMANTIC_UNSUPPORTED',
    'EXTENSION_FUNCTION',
  );
});

test('SPARQL hash, date-time, UUID and IRI builtins follow W3C semantics', () => {
  const mixed = graph([
    `<urn:s1> <urn:str> "foo" .`,
    `<urn:s2> <urn:str> "1"^^<${XSD}integer> .`,
    `<urn:s3> <urn:str> <urn:x> .`,
  ]);
  const hashes = run(
    'SELECT ?s (MD5(?v) AS ?md5) (SHA1(?v) AS ?sha1) ' +
      'WHERE { ?s <urn:str> ?v } ORDER BY ?s',
    mixed,
  );
  assert.deepEqual(hashes.rows, [
    {
      '?s': '<urn:s1>',
      '?md5': 'acbd18db4cc2f85cedef654fccc4a4d8',
      '?sha1': '0beec7b5ea3f0fdbc95d0dd47f3c5bc275da8a33',
    },
    { '?s': '<urn:s2>', '?md5': null, '?sha1': null },
    { '?s': '<urn:s3>', '?md5': null, '?sha1': null },
  ]);
  assert.deepEqual(
    run(
      'SELECT (SHA256("foo") AS ?a) (SHA384("foo") AS ?b) (SHA512("foo") AS ?c) {}',
    ).rows,
    [
      {
        '?a': '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae',
        '?b': '98c11ffdfdd540676b1a137cb1a22b2a70350c9a44171d6b1180c6be5cbb2ee3f79d532c8a1dd9ef2e8e08e752a3babb',
        '?c': 'f7fbba6e0636f890e56fbbf3283e524c6fa3204ae298382d624741d0dc6638326e282c41be5e4254d8820772c5518a2c5a8c0c7f7eda19594a7eb539453e1ed7',
      },
    ],
  );
  assert.deepEqual(run('SELECT (MD5(1) AS ?h) {}').rows, [{ '?h': null }]);

  const dates = graph([
    `<urn:d1> <urn:date> "2010-06-21T11:28:01Z"^^<${XSD}dateTime> .`,
    `<urn:d2> <urn:date> "2010-12-21T15:38:02-08:00"^^<${XSD}dateTime> .`,
    `<urn:d3> <urn:date> "2010-06-21T11:28:01+05:30"^^<${XSD}dateTime> .`,
    `<urn:d4> <urn:date> "2010-06-21T11:28:01+00:00"^^<${XSD}dateTime> .`,
    `<urn:d5> <urn:date> "2011-02-01T01:02:03.5"^^<${XSD}dateTime> .`,
    `<urn:d6> <urn:date> "not-a-date"^^<${XSD}dateTime> .`,
  ]);
  assert.deepEqual(
    run(
      'SELECT ?s (YEAR(?d) AS ?y) (MONTH(?d) AS ?m) (DAY(?d) AS ?day) ' +
        '(HOURS(?d) AS ?h) (MINUTES(?d) AS ?min) (SECONDS(?d) AS ?sec) WHERE { ?s <urn:date> ?d } ORDER BY ?s',
      dates,
    ).rows,
    [
      { '?s': '<urn:d1>', '?y': 2010, '?m': 6, '?day': 21, '?h': 11, '?min': 28, '?sec': 1 },
      { '?s': '<urn:d2>', '?y': 2010, '?m': 12, '?day': 21, '?h': 15, '?min': 38, '?sec': 2 },
      { '?s': '<urn:d3>', '?y': 2010, '?m': 6, '?day': 21, '?h': 11, '?min': 28, '?sec': 1 },
      { '?s': '<urn:d4>', '?y': 2010, '?m': 6, '?day': 21, '?h': 11, '?min': 28, '?sec': 1 },
      { '?s': '<urn:d5>', '?y': 2011, '?m': 2, '?day': 1, '?h': 1, '?min': 2, '?sec': 3.5 },
      { '?s': '<urn:d6>', '?y': null, '?m': null, '?day': null, '?h': null, '?min': null, '?sec': null },
    ],
  );
  assert.deepEqual(
    run(
      'SELECT ?s (TIMEZONE(?d) AS ?tz1) (TZ(?d) AS ?tz2) WHERE { ?s <urn:date> ?d } ORDER BY ?s',
      dates,
    ).rows,
    [
      { '?s': '<urn:d1>', '?tz1': 'PT0S', '?tz2': 'Z' },
      { '?s': '<urn:d2>', '?tz1': '-PT8H', '?tz2': '-08:00' },
      { '?s': '<urn:d3>', '?tz1': 'PT5H30M', '?tz2': '+05:30' },
      { '?s': '<urn:d4>', '?tz1': 'PT0S', '?tz2': '+00:00' },
      { '?s': '<urn:d5>', '?tz1': null, '?tz2': '' },
      { '?s': '<urn:d6>', '?tz1': null, '?tz2': null },
    ],
  );
  assert.deepEqual(run('SELECT (YEAR(<urn:x>) AS ?y) (TIMEZONE(1) AS ?z) (TZ(1) AS ?t) {}').rows, [
    { '?y': null, '?z': null, '?t': null },
  ]);

  const now = run('SELECT (NOW() AS ?a) (NOW() AS ?b) (RAND() AS ?r) (UUID() AS ?u) (STRUUID() AS ?s) {}').rows[0]!;
  assert.equal(typeof now['?a'], 'string');
  assert.equal(now['?a'], now['?b']);
  assert.equal(typeof now['?r'], 'number');
  assert.ok((now['?r'] as number) >= 0 && (now['?r'] as number) < 1);
  assert.match(String(now['?u']), /^<urn:uuid:[0-9a-f-]{36}>$/);
  assert.match(String(now['?s']), /^[0-9a-f-]{36}$/);

  assert.deepEqual(
    run(
      `BASE <http://example.org/>
       SELECT (IRI("uri") AS ?a) (URI(<x>) AS ?b) (IRI("typed"^^<${XSD}string>) AS ?c)
              (IRI("bad"@en) AS ?d) (IRI("1"^^<${XSD}integer>) AS ?e) {}`,
    ).rows,
    [
      {
        '?a': '<http://example.org/uri>',
        '?b': '<http://example.org/x>',
        '?c': '<http://example.org/typed>',
        '?d': null,
        '?e': null,
      },
    ],
  );
});

test('SPARQL zero-argument CONCAT and COALESCE, multiple HAVING and ASK trailing VALUES', () => {
  assert.deepEqual(run('SELECT (CONCAT() AS ?c) (COALESCE() AS ?e) {}').rows, [
    { '?c': '', '?e': null },
  ]);
  const having = run(
    'SELECT ?s WHERE { ?s ?p ?o } GROUP BY ?s HAVING (COUNT(*) > 0) (COUNT(*) < 3) ORDER BY ?s',
  );
  assert.deepEqual(having.rows.map((row) => row['?s']), ['<urn:b>', '<urn:c>', '<urn:items>', '<urn:l1>', '<urn:l2>', '<urn:nil>']);
  const subquery = run(
    'SELECT (COUNT(*) AS ?c) { { SELECT ?p (COUNT(?o) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p } FILTER(?n > 0) }',
  );
  assert.deepEqual(subquery.rows, [{ '?c': 8 }]);
  assert.deepEqual(
    run('ASK { ?s <urn:p> ?o } VALUES ?o { <urn:b> }').rows,
    [{ boolean: true }],
  );
  assert.deepEqual(
    run('ASK { ?s <urn:p> ?o } VALUES ?o { <urn:missing> }').rows,
    [{ boolean: false }],
  );
  for (const query of ['SELECT (MD5() AS ?h) {}', 'SELECT (YEAR(1, 2) AS ?y) {}', 'SELECT (NOW(1) AS ?n) {}']) {
    expectError(() => run(query), 'SPARQL_PARSE_ERROR');
  }
});

test('SPARQL CONSTRUCT supports trailing VALUES, grouping and HAVING modifiers', () => {
  const data = graph([
    `<urn:a> <urn:p> <urn:b> .`,
    `<urn:b> <urn:p> <urn:c> .`,
  ]);
  const sorted = (rows: SparqlEvaluation['rows']) =>
    [...rows].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

  assert.deepEqual(
    sorted(
      run(
        'CONSTRUCT { ?s <urn:rank> ?rank } WHERE { ?s <urn:p> ?o } ' +
          'VALUES (?s ?rank) { (<urn:a> 1) (<urn:b> 2) }',
        data,
      ).rows,
    ),
    sorted([
      { subject: '<urn:a>', predicate: '<urn:rank>', object: 1 },
      { subject: '<urn:b>', predicate: '<urn:rank>', object: 2 },
    ]),
  );
  assert.deepEqual(
    sorted(
      run(
        'CONSTRUCT { ?s <urn:rank> ?rank } WHERE { ?s <urn:p> ?o } GROUP BY ?s ' +
          'HAVING (COUNT(*) > 0) (COUNT(*) < 5) VALUES (?s ?rank) { (<urn:a> 1) (<urn:b> 2) }',
        data,
      ).rows,
    ),
    sorted([
      { subject: '<urn:a>', predicate: '<urn:rank>', object: 1 },
      { subject: '<urn:b>', predicate: '<urn:rank>', object: 2 },
    ]),
  );
  assert.deepEqual(
    run(
      'CONSTRUCT { ?s <urn:rank> ?rank } WHERE { ?s <urn:p> ?o } GROUP BY ?s ' +
        'HAVING (COUNT(*) > 5) VALUES (?s ?rank) { (<urn:a> 1) (<urn:b> 2) }',
      data,
    ).rows,
    [],
  );
  assert.deepEqual(
    sorted(run('CONSTRUCT { ?s <urn:seen> ?s } WHERE { ?s <urn:p> ?o } GROUP BY ?s', data).rows),
    sorted([
      { subject: '<urn:a>', predicate: '<urn:seen>', object: '<urn:a>' },
      { subject: '<urn:b>', predicate: '<urn:seen>', object: '<urn:b>' },
    ]),
  );
  assert.deepEqual(
    sorted(
      run(
        'CONSTRUCT { ?k <urn:seen> ?k } WHERE { ?s <urn:p> ?o } GROUP BY (IRI(?s) AS ?k)',
        data,
      ).rows,
    ),
    sorted([
      { subject: '<urn:a>', predicate: '<urn:seen>', object: '<urn:a>' },
      { subject: '<urn:b>', predicate: '<urn:seen>', object: '<urn:b>' },
    ]),
  );
  assert.deepEqual(
    run('CONSTRUCT { ?s <urn:seen> ?s } WHERE { ?s <urn:p> ?o } GROUP BY STR(?s)', data).rows,
    [],
  );
  expectError(
    () => run('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o } GROUP BY <urn:x>', data),
    'SPARQL_PARSE_ERROR',
  );
  expectError(
    () => run('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o } GROUP BY }', data),
    'SPARQL_PARSE_ERROR',
  );
});
