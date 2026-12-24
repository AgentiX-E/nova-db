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

test('SPARQL GRAPH and FROM dataset clauses evaluate named graphs and dataset selection', () => {
  const defaults = graph([`<urn:d> <urn:p> "default" .`]);
  const namedGraphs = new Map([
    ['urn:g1', graph([`<urn:a> <urn:p> "one" .`])],
    ['urn:g2', graph([`<urn:a> <urn:p> "two" .`, `<urn:b> <urn:p> "two-b" .`])],
  ]);
  const evaluate = (text: string): SparqlEvaluation =>
    evaluateSparql(text, defaults, { maxPathSteps: 100, namedGraphs });

  assert.deepEqual(
    evaluate('SELECT ?o WHERE { GRAPH <urn:g1> { ?s <urn:p> ?o } }').rows,
    [{ '?o': 'one' }],
  );
  assert.deepEqual(evaluate('SELECT * WHERE { GRAPH <urn:missing> { ?s ?p ?o } }').rows, []);
  assert.deepEqual(
    evaluate('SELECT ?g ?o WHERE { GRAPH ?g { <urn:a> <urn:p> ?o } } ORDER BY ?g').rows,
    [
      { '?g': '<urn:g1>', '?o': 'one' },
      { '?g': '<urn:g2>', '?o': 'two' },
    ],
  );
  assert.deepEqual(
    evaluate('SELECT ?o WHERE { GRAPH ?g { ?s <urn:p> ?o } FILTER(?g = <urn:g2>) } ORDER BY ?o').rows,
    [{ '?o': 'two' }, { '?o': 'two-b' }],
  );
  assert.deepEqual(
    evaluate('SELECT ?o WHERE { VALUES ?g { <urn:g1> } GRAPH ?g { ?s <urn:p> ?o } }').rows,
    [{ '?o': 'one' }],
  );
  assert.deepEqual(
    evaluate('SELECT ?o WHERE { ?s <urn:p> ?o }').rows,
    [{ '?o': 'default' }],
  );
  assert.deepEqual(
    evaluate('SELECT ?o FROM <urn:g1> WHERE { ?s <urn:p> ?o }').rows,
    [{ '?o': 'one' }],
  );
  assert.equal(
    evaluate('SELECT ?o FROM <urn:g1> FROM <urn:g2> WHERE { ?s <urn:p> ?o }').rows.length,
    3,
  );
  assert.deepEqual(
    evaluate('SELECT * FROM NAMED <urn:g2> WHERE { ?s ?p ?o }').rows,
    [],
  );
  assert.equal(
    evaluate('SELECT ?g ?o FROM NAMED <urn:g2> WHERE { GRAPH ?g { ?s <urn:p> ?o } }').rows.length,
    2,
  );
  assert.equal(
    evaluate(
      'SELECT ?o FROM <urn:g1> FROM NAMED <urn:g2> WHERE { GRAPH <urn:g2> { ?s <urn:p> ?o } }',
    ).rows.length,
    2,
  );
  assert.deepEqual(
    evaluate(
      'SELECT ?o FROM <urn:g1> FROM NAMED <urn:g2> WHERE { GRAPH <urn:g1> { ?s <urn:p> ?o } }',
    ).rows,
    [],
  );
  assert.deepEqual(evaluate('ASK FROM <urn:g1> WHERE { ?s <urn:p> ?o }').rows, [
    { boolean: true },
  ]);
  assert.equal(
    evaluate('CONSTRUCT { ?s <urn:p> ?o } FROM <urn:g1> WHERE { ?s <urn:p> ?o }').rows.length,
    1,
  );
  assert.equal(
    evaluate('DESCRIBE <urn:a> FROM <urn:g1> WHERE { ?s <urn:p> ?o }').rows.length,
    1,
  );
  assert.doesNotThrow(() =>
    collectSparqlServices('PREFIX : <urn:> SELECT (:function(?x +?y) AS ?F) ?z {}'),
  );
  expectError(() => evaluate('SELECT * WHERE { GRAPH { ?s ?p ?o } }'), 'SPARQL_PARSE_ERROR');
  expectError(() => evaluate('SELECT * FROM WHERE { ?s ?p ?o }'), 'SPARQL_PARSE_ERROR');
  expectError(
    () => evaluate('PREFIX : <urn:> SELECT (:function(?x +?y) AS ?F) ?z {}'),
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

test('SPARQL XSD casts convert literals with XPath semantics', () => {
  const evaluate = (expr: string): unknown =>
    run(`PREFIX xsd: <${XSD}> SELECT (${expr} AS ?v) {}`).rows[0]?.['?v'];
  assert.equal(evaluate('xsd:boolean("true")'), true);
  assert.equal(evaluate('xsd:boolean(" false ")'), false);
  assert.equal(evaluate('xsd:boolean(0)'), false);
  assert.equal(evaluate('xsd:boolean(2)'), true);
  assert.equal(evaluate('xsd:boolean("maybe")'), null);
  assert.equal(evaluate('xsd:boolean("NaN")'), null);
  assert.equal(evaluate('xsd:boolean("x"@en)'), null);
  assert.equal(evaluate('xsd:integer(" 42 ")'), 42);
  assert.equal(evaluate('xsd:integer("-7")'), -7);
  assert.equal(evaluate('xsd:integer("3.9"^^xsd:decimal)'), 3);
  assert.equal(evaluate('xsd:integer(3.9)'), 3);
  assert.equal(evaluate('xsd:integer("bad")'), null);
  assert.equal(evaluate('xsd:integer(true)'), 1);
  assert.equal(evaluate('xsd:integer(0.0)'), 0);
  assert.equal(evaluate('xsd:decimal("1.50")'), 1.5);
  assert.equal(evaluate('xsd:decimal("2")'), 2);
  assert.equal(evaluate('xsd:decimal(true)'), 1);
  assert.equal(evaluate('xsd:decimal("x")'), null);
  assert.equal(evaluate('xsd:double("1.5")'), 1.5);
  assert.equal(evaluate('xsd:double("INF")'), 'INF');
  assert.equal(evaluate('xsd:float("-INF")'), '-INF');
  assert.equal(evaluate('xsd:double("NaN")'), 'NaN');
  assert.equal(evaluate('xsd:double("2e2")'), 200);
  assert.equal(evaluate('xsd:double("bad")'), null);
  assert.equal(evaluate('xsd:string(2)'), '2');
  assert.equal(evaluate('xsd:string(true)'), 'true');
  assert.equal(evaluate('xsd:string(<urn:a>)'), 'urn:a');
  assert.equal(evaluate('xsd:string("lit"@en)'), 'lit');
  assert.equal(evaluate('xsd:string(BNODE())'), null);
  expectError(
    () => run(`PREFIX xsd: <${XSD}> SELECT (xsd:dateTime("2020-01-01T00:00:00Z") AS ?v) {}`),
    'E_SEMANTIC_UNSUPPORTED',
    'EXTENSION_FUNCTION',
  );
});

test('SPARQL BNODE allocates fresh nodes and reuses labels inside a solution', () => {
  const data = graph([`<urn:a> <urn:p> "1" .`, `<urn:b> <urn:p> "2" .`]);
  const result = run(
    'SELECT (BNODE() AS ?fresh1) (BNODE() AS ?fresh2) (BNODE("shared") AS ?shared1) ' +
      '(BNODE("shared") AS ?shared2) WHERE { ?s <urn:p> ?o }',
    data,
  );
  assert.equal(result.rows.length, 2);
  for (const row of result.rows) {
    const fresh1 = (row['?fresh1'] as { bnode: string }).bnode;
    const fresh2 = (row['?fresh2'] as { bnode: string }).bnode;
    const shared1 = (row['?shared1'] as { bnode: string }).bnode;
    const shared2 = (row['?shared2'] as { bnode: string }).bnode;
    assert.match(fresh1, /^q[0-9]+$/);
    assert.match(fresh2, /^q[0-9]+$/);
    assert.notEqual(fresh1, fresh2);
    assert.equal(shared1, shared2);
  }
  assert.notEqual(
    (result.rows[0]!['?shared1'] as { bnode: string }).bnode,
    (result.rows[1]!['?shared1'] as { bnode: string }).bnode,
  );
  assert.deepEqual(run('SELECT (BNODE(1) AS ?v) {}', data).rows, [{ '?v': null }]);
});

test('SPARQL matches blank-node triples and instantiates blank-node CONSTRUCT templates', () => {
  const data = graph([
    `_:b1 <urn:p> "x" .`,
    `_:b1 <urn:q> _:b1 .`,
    `<urn:s> <urn:knows> _:b1 .`,
  ]);
  assert.deepEqual(run('SELECT ?s ?o WHERE { ?s <urn:q> ?o }', data).rows, [
    { '?s': { bnode: 'b1' }, '?o': { bnode: 'b1' } },
  ]);
  assert.deepEqual(run('SELECT ?o WHERE { _:s <urn:p> ?o }', data).rows, [{ '?o': 'x' }]);
  assert.deepEqual(run('SELECT ?s WHERE { ?s <urn:knows> _:b1 }', data).rows, [
    { '?s': '<urn:s>' },
  ]);
  assert.deepEqual(run('ASK { _:a <urn:p> "x" }', data).rows, [{ boolean: true }]);

  const constructed = run(
    'PREFIX : <urn:> CONSTRUCT { _:t :p ?o ; :q [ :r ?o ] . ?s :items (?s ?o) } ' +
      'WHERE { ?s <urn:p> ?o }',
    graph([`<urn:a> <urn:p> "v" .`, `<urn:b> <urn:p> "w" .`]),
  );
  assert.equal(constructed.rows.length, 16);
  const pTriples = constructed.rows.filter((row) => row.predicate === '<urn:p>');
  assert.equal(pTriples.length, 2);
  const pSubjects = pTriples.map((row) => (row.subject as { bnode: string }).bnode);
  assert.notEqual(pSubjects[0], pSubjects[1]);
  for (const subject of pSubjects) assert.match(subject, /^c[0-9]+$/);
  const qTriples = constructed.rows.filter((row) => row.predicate === '<urn:q>');
  assert.equal(qTriples.length, 2);
  for (const [index, q] of qTriples.entries()) {
    assert.equal((q.subject as { bnode: string }).bnode, pSubjects[index]);
  }
  const rTriples = constructed.rows.filter((row) => row.predicate === '<urn:r>');
  assert.equal(rTriples.length, 2);
  assert.deepEqual(rTriples.map((row) => row.object).sort(), ['v', 'w']);
});
