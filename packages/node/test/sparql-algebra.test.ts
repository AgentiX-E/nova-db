import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import { parseNTriples } from '../src/ontology/index.ts';
import { evaluateSparql, type SparqlEvaluation } from '../src/ontology/index.ts';

const XSD = 'http://www.w3.org/2001/XMLSchema#';

function graph(lines: readonly string[]): ReturnType<typeof parseNTriples> {
  return parseNTriples(lines.join('\n'));
}

const DATA = graph([
  `<urn:alice> <urn:name> "Alice" .`,
  `<urn:alice> <urn:age> "30"^^<${XSD}integer> .`,
  `<urn:alice> <urn:dept> <urn:eng> .`,
  `<urn:alice> <urn:knows> <urn:bob> .`,
  `<urn:bob> <urn:name> "Bob"@en .`,
  `<urn:bob> <urn:age> "25"^^<${XSD}integer> .`,
  `<urn:bob> <urn:dept> <urn:ops> .`,
  `<urn:bob> <urn:alias> "Bobby"@en .`,
  `<urn:bob> <urn:aliasFr> "Robert"@fr .`,
  `<urn:bob> <urn:knows> <urn:carol> .`,
  `<urn:carol> <urn:name> "Carol"^^<${XSD}string> .`,
  `<urn:carol> <urn:age> "35"^^<${XSD}integer> .`,
  `<urn:dave> <urn:name> "Dave" .`,
  `<urn:dave> <urn:age> "40"^^<${XSD}integer> .`,
  `<urn:dave> <urn:knows> <urn:carol> .`,
  `<urn:erin> <urn:name> "Erin"@fr .`,
  `<urn:erin> <urn:age> "not-a-number" .`,
]);

const VALUES_POOL = graph([
  `<urn:a> <urn:p> "1" .`,
  `<urn:a> <urn:q> "9" .`,
  `<urn:b> <urn:p> "2" .`,
  `<urn:c> <urn:q> "3" .`,
]);

function run(text: string, triples = DATA): SparqlEvaluation {
  return evaluateSparql(text, triples, { maxPathSteps: 100 });
}

function onlyRow(text: string, triples = DATA): Record<string, unknown> {
  const result = run(text, triples);
  assert.equal(result.rows.length, 1, text);
  return result.rows[0]!;
}

function column(text: string, name: string, triples = DATA): unknown[] {
  return run(text, triples).rows.map((row) => row[name]);
}

function expectError(action: () => unknown, code: string): NovaError {
  let captured: NovaError | undefined;
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    captured = error;
    return error.code === code;
  });
  return captured!;
}

function expectParseError(text: string): NovaError {
  return expectError(() => run(text), 'SPARQL_PARSE_ERROR');
}

test('SPARQL BIND, VALUES, MINUS and inverse paths compose with precise operator reporting', () => {
  const combined = run(
    'SELECT ?s ?x WHERE { VALUES ?s { <urn:alice> <urn:carol> <urn:erin> } ?s <urn:age> ?a . ' +
      'BIND(?a + 1 AS ?x) . MINUS { ?s <urn:dept> ?d } }',
  );
  assert.deepEqual(combined.operators, ['BGP', 'BIND', 'VALUES', 'MINUS']);
  assert.deepEqual(combined.rows, [
    { '?s': '<urn:carol>', '?x': 36 },
    { '?s': '<urn:erin>', '?x': null },
  ]);

  const inverse = run('SELECT ?x WHERE { <urn:bob> ^<urn:knows> ?x }');
  assert.deepEqual(inverse.operators, ['BGP', 'PROPERTY_PATH', 'INVERSE_PATH']);
  assert.deepEqual(inverse.rows, [{ '?x': '<urn:alice>' }]);

  const modifier = run('SELECT ?x WHERE { <urn:bob> <urn:knows>+ ?x }');
  assert.deepEqual(modifier.operators, ['BGP', 'PROPERTY_PATH']);
  assert.deepEqual(modifier.rows, [{ '?x': '<urn:carol>' }]);
});

test('SPARQL BIND arithmetic applies numeric promotion, unary operators and errors', () => {
  const base = (expression: string): Record<string, unknown> =>
    onlyRow(`SELECT ?x WHERE { <urn:alice> <urn:age> ?a . BIND(${expression} AS ?x) }`);
  assert.deepEqual(base('?a + 1'), { '?x': 31 });
  assert.deepEqual(base('?a - 25'), { '?x': 5 });
  assert.deepEqual(base('?a * 2'), { '?x': 60 });
  assert.deepEqual(base('?a / 4'), { '?x': 7.5 });
  assert.deepEqual(base('?a + 0.5'), { '?x': 30.5 });
  assert.deepEqual(base('?a / 0'), { '?x': null });
  assert.deepEqual(base('-?a'), { '?x': -30 });
  assert.deepEqual(base('+?a'), { '?x': 30 });
  assert.deepEqual(base('1 + 2 * 3'), { '?x': 7 });
  assert.deepEqual(base('(1 + 2) * 3'), { '?x': 9 });
  assert.deepEqual(base('-?missing'), { '?x': null });
  assert.deepEqual(base('?missing + 1'), { '?x': null });
  assert.deepEqual(base('-"text"'), { '?x': null });
  const compare = onlyRow(
    'SELECT ?x WHERE { <urn:alice> <urn:age> ?a . BIND(!(?a > 40) && (?a = 30 || ?a = 0) AS ?x) }',
  );
  assert.deepEqual(compare, { '?x': true });
  const falseOr = onlyRow('SELECT ?x WHERE { <urn:alice> <urn:age> ?a . BIND(?a < 1 || ?a = 30 AS ?x) }');
  assert.deepEqual(falseOr, { '?x': true });
  const failAnd = onlyRow('SELECT ?x WHERE { <urn:alice> <urn:age> ?a . BIND(?a < 1 && ?a = 30 AS ?x) }');
  assert.deepEqual(failAnd, { '?x': false });
  const notTrue = onlyRow('SELECT ?x WHERE { <urn:alice> <urn:age> ?a . BIND(!(?a = 30) AS ?x) }');
  assert.deepEqual(notTrue, { '?x': false });
});

test('SPARQL BIND string, datatype, conditional and regex functions follow SPARQL semantics', () => {
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:dept> ?d . BIND(STR(?d) AS ?v) }'),
    { '?v': 'urn:eng' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:name> ?n . BIND(STR(?n) AS ?v) }'),
    { '?v': 'Alice' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:bob> <urn:name> ?n . BIND(LANG(?n) AS ?v) }'),
    { '?v': 'en' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:name> ?n . BIND(LANG(?n) AS ?v) }'),
    { '?v': '' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:age> ?a . BIND(LANG(<urn:alice>) AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:age> ?a . BIND(DATATYPE(?a) AS ?v) }'),
    { '?v': `<${XSD}integer>` },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:bob> <urn:name> ?n . BIND(DATATYPE(?n) AS ?v) }'),
    { '?v': '<http://www.w3.org/1999/02/22-rdf-syntax-ns#langString>' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:name> ?n . BIND(DATATYPE(?n) AS ?v) }'),
    { '?v': `<${XSD}string>` },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:age> ?a . BIND(DATATYPE(<urn:alice>) AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:name> ?n . BIND(STRLEN(?n) AS ?v) }'),
    { '?v': 5 },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:name> ?n . BIND(STRLEN(<urn:alice>) AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow(
      'SELECT ?u ?l WHERE { <urn:bob> <urn:name> ?n . BIND(UCASE(?n) AS ?u) BIND(LANG(?u) AS ?l) }',
    ),
    { '?u': 'BOB', '?l': 'en' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:bob> <urn:name> ?n . BIND(LCASE(?n) AS ?v) }'),
    { '?v': 'bob' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:name> ?n . BIND(UCASE(?n) AS ?v) }'),
    { '?v': 'ALICE' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:name> ?n . BIND(LCASE(<urn:alice>) AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:dept> ?d . BIND(CONCAT(STR(?d), "!") AS ?v) }'),
    { '?v': 'urn:eng!' },
  );
  assert.deepEqual(
    onlyRow(
      'SELECT ?v ?l ?d WHERE { <urn:bob> <urn:name> ?n . <urn:bob> <urn:alias> ?a . ' +
        'BIND(CONCAT(?n, ?a) AS ?v) BIND(LANG(?v) AS ?l) BIND(DATATYPE(?v) AS ?d) }',
    ),
    {
      '?v': 'BobBobby',
      '?l': 'en',
      '?d': '<http://www.w3.org/1999/02/22-rdf-syntax-ns#langString>',
    },
  );
  assert.deepEqual(
    onlyRow(
      'SELECT ?v ?l ?d WHERE { <urn:bob> <urn:name> ?n . <urn:bob> <urn:alias> ?a . ' +
        'BIND(CONCAT(?n, " ", ?a) AS ?v) BIND(LANG(?v) AS ?l) BIND(DATATYPE(?v) AS ?d) }',
    ),
    {
      '?v': 'Bob Bobby',
      '?l': '',
      '?d': `<${XSD}string>`,
    },
  );
  assert.deepEqual(
    onlyRow(
      'SELECT ?v ?l ?d WHERE { <urn:bob> <urn:name> ?n . <urn:bob> <urn:aliasFr> ?a . ' +
        'BIND(CONCAT(?n, ?a) AS ?v) BIND(LANG(?v) AS ?l) BIND(DATATYPE(?v) AS ?d) }',
    ),
    { '?v': 'BobRobert', '?l': '', '?d': `<${XSD}string>` },
  );
  assert.deepEqual(
    onlyRow(
      'SELECT ?v ?l WHERE { <urn:bob> <urn:name> ?n . BIND(CONCAT(?n, "!") AS ?v) BIND(LANG(?v) AS ?l) }',
    ),
    { '?v': 'Bob!', '?l': '' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:bob> <urn:name> ?n . BIND(CONCAT(?n, ?missing) AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow(
      'SELECT ?v WHERE { <urn:bob> <urn:name> ?n . BIND(CONCAT(?n, "-", "x") AS ?v) }',
    ),
    { '?v': 'Bob-x' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:bob> <urn:name> ?n . BIND(CONCAT(?n, <urn:eng>) AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:age> ?a . BIND(IF(?a > 30, "old", "young") AS ?v) }'),
    { '?v': 'young' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:dave> <urn:age> ?a . BIND(IF(?a > 30, "old", "young") AS ?v) }'),
    { '?v': 'old' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:age> ?a . BIND(IF(?missing, "old", "young") AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow(
      'SELECT ?v WHERE { <urn:alice> <urn:name> ?n . BIND(COALESCE(?missing, ?n, "none") AS ?v) }',
    ),
    { '?v': 'Alice' },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:name> ?n . BIND(COALESCE(?a, ?b) AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow(
      'SELECT ?i ?l WHERE { <urn:alice> <urn:name> ?n . BIND(ISIRI(?n) AS ?i) BIND(ISLITERAL(?n) AS ?l) }',
    ),
    { '?i': false, '?l': true },
  );
  assert.deepEqual(
    onlyRow(
      'SELECT ?i ?l WHERE { <urn:alice> <urn:age> ?a . BIND(ISIRI(<urn:alice>) AS ?i) BIND(ISLITERAL(<urn:alice>) AS ?l) }',
    ),
    { '?i': true, '?l': false },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:age> ?a . BIND(ISIRI(?missing) AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow('SELECT ?v WHERE { <urn:alice> <urn:age> ?a . BIND(ISLITERAL(?missing) AS ?v) }'),
    { '?v': null },
  );
  assert.deepEqual(
    onlyRow('SELECT ?r WHERE { <urn:alice> <urn:name> ?n . BIND(REGEX(?n, "^Al") AS ?r) }'),
    { '?r': true },
  );
  assert.deepEqual(
    onlyRow('SELECT ?r WHERE { <urn:alice> <urn:name> ?n . BIND(REGEX(?missing, "x") AS ?r) }'),
    { '?r': null },
  );
});

test('SPARQL BIND enforces in-scope variable restrictions for every prior element kind', () => {
  const illegal = [
    'SELECT ?s WHERE { ?s <urn:age> ?a . BIND(?a AS ?s) }',
    'SELECT ?s WHERE { ?s ?p ?o . BIND(1 AS ?p) }',
    'SELECT ?s WHERE { ?s <urn:age> ?a . BIND(1 AS ?a) }',
    'SELECT ?s WHERE { ?s <urn:age> ?a . BIND(1 AS ?x) . BIND(2 AS ?x) }',
    'SELECT ?s WHERE { VALUES ?x { 1 } BIND(2 AS ?x) }',
    'SELECT ?s WHERE { ?s <urn:age> ?a . OPTIONAL { ?s <urn:dept> ?d } BIND(1 AS ?d) }',
    'SELECT ?s WHERE { { ?s <urn:age> ?a } UNION { ?s <urn:name> ?b } BIND(1 AS ?b) }',
    'SELECT ?s WHERE { { ?s <urn:age> ?a } BIND(1 AS ?a) }',
    'SELECT ?s WHERE { { SELECT ?s WHERE { ?s <urn:age> ?a } } BIND(1 AS ?s) }',
    'SELECT ?s WHERE { { SELECT (COUNT(*) AS ?c) WHERE { ?s ?p ?o } } BIND(1 AS ?c) }',
    'SELECT ?s WHERE { ?s <urn:age> ?a . MINUS { ?s <urn:dept> ?d } BIND(1 AS ?d) }',
    'SELECT ?s WHERE { ?s <urn:age> ?a FILTER(true) BIND(1 AS ?a) }',
    'SELECT ?s WHERE { SERVICE <urn:remote> { ?s <urn:age> ?a } BIND(1 AS ?a) }',
  ];
  for (const text of illegal) expectParseError(text);

  for (const text of [
    'SELECT ?s WHERE { BIND(1 AS ?x) }',
    'SELECT ?s WHERE { ?s <urn:age> ?a . BIND(?a AS ?b) }',
    'SELECT ?s WHERE { ?s <urn:age> ?a . BIND(1 AS ?x) . BIND(?x AS ?y) }',
    'SELECT ?s WHERE { ?s <urn:age> ?a . FILTER(true) BIND(1 AS ?x) }',
  ]) {
    assert.doesNotThrow(() => run(text), text);
  }

  const malformed = [
    'SELECT ?s WHERE { BIND(1 ?x) }',
    'SELECT ?s WHERE { BIND(1 AS ?x }',
    'SELECT ?s WHERE { BIND(1 AS 2) }',
    'SELECT ?s WHERE { BIND() }',
    'SELECT ?s WHERE { BIND 1 }',
  ];
  for (const text of malformed) expectParseError(text);
});

test('SPARQL VALUES joins inline data tables with UNDEF and arity checks', () => {
  assert.deepEqual(
    run('SELECT ?s ?v WHERE { ?s <urn:p> ?v . VALUES ?v { "1" "3" } }', VALUES_POOL).rows,
    [{ '?s': '<urn:a>', '?v': '1' }],
  );
  assert.deepEqual(
    run('SELECT ?s ?v WHERE { VALUES ?v { "1" "2" } ?s <urn:p> ?v }', VALUES_POOL).rows,
    [
      { '?s': '<urn:a>', '?v': '1' },
      { '?s': '<urn:b>', '?v': '2' },
    ],
  );
  assert.deepEqual(
    run('SELECT ?s ?v WHERE { ?s <urn:p> ?v . VALUES ?v { "9" } }', VALUES_POOL).rows,
    [],
  );
  assert.deepEqual(
    run('SELECT ?s ?v WHERE { ?s <urn:p> ?v . VALUES (?s ?v) { (<urn:a> "1") (<urn:b> "x") } }', VALUES_POOL).rows,
    [{ '?s': '<urn:a>', '?v': '1' }],
  );
  assert.deepEqual(
    run(
      'SELECT ?s ?v WHERE { VALUES (?s ?v) { (<urn:a> UNDEF) (UNDEF "2") } ?s <urn:p> ?v }',
      VALUES_POOL,
    ).rows,
    [
      { '?s': '<urn:a>', '?v': '1' },
      { '?s': '<urn:b>', '?v': '2' },
    ],
  );
  assert.deepEqual(
    run('SELECT ?s WHERE { ?s <urn:p> ?v . VALUES ?v { } }', VALUES_POOL).rows,
    [],
  );
  assert.deepEqual(
    run('SELECT ?s ?v WHERE { ?s <urn:p> ?v . VALUES () { () } }', VALUES_POOL).rows,
    [
      { '?s': '<urn:a>', '?v': '1' },
      { '?s': '<urn:b>', '?v': '2' },
    ],
  );
  assert.deepEqual(
    run('SELECT ?s WHERE { ?s <urn:p> ?v . VALUES () { } }', VALUES_POOL).rows,
    [],
  );
  assert.deepEqual(
    run('SELECT ?v WHERE { VALUES ?v { ("1") ("2") } <urn:b> <urn:p> ?v }', VALUES_POOL).rows,
    [{ '?v': '2' }],
  );
  assert.deepEqual(
    run('SELECT ?v WHERE { VALUES ?v { "2" } <urn:b> <urn:p> ?v }', VALUES_POOL).rows,
    [{ '?v': '2' }],
  );
  assert.deepEqual(
    run('SELECT ?v WHERE { VALUES ?v { -1 2 } FILTER(?v < 0) }', VALUES_POOL).rows,
    [{ '?v': -1 }],
  );
  expectParseError('SELECT ?s WHERE { VALUES ?v { -x } }');
  const operators = run('SELECT ?v WHERE { VALUES ?v { "1" } <urn:a> <urn:p> ?v }', VALUES_POOL).operators;
  assert.deepEqual(operators, ['BGP', 'VALUES']);

  const malformed = [
    'SELECT ?s WHERE { ?s <urn:p> ?v . VALUES (?a ?b) { ("1") } }',
    'SELECT ?s WHERE { ?s <urn:p> ?v . VALUES (?a ?b) { ("1" "2" "3") } }',
    'SELECT ?s WHERE { VALUES ?v { ?other } }',
    'SELECT ?s WHERE { VALUES ?v { "1" ',
    'SELECT ?s WHERE { VALUES (?a ?b) { ("1" ',
    'SELECT ?s WHERE { VALUES (?a ?b) { ',
    'SELECT ?s WHERE { VALUES ?v "1" }',
    'SELECT ?s WHERE { . ?s <urn:p> ?v }',
  ];
  for (const text of malformed) expectParseError(text);
});

test('SPARQL MINUS follows disjoint-domain and compatibility semantics', () => {
  assert.deepEqual(
    run('SELECT ?s WHERE { ?s <urn:p> ?v . MINUS { ?s <urn:q> ?qv } }', VALUES_POOL).rows,
    [{ '?s': '<urn:b>' }],
  );
  assert.deepEqual(
    run('SELECT ?s WHERE { ?s <urn:p> ?v . MINUS { ?s <urn:p> "2" } }', VALUES_POOL).rows,
    [{ '?s': '<urn:a>' }],
  );
  assert.deepEqual(
    run('SELECT ?s WHERE { ?s <urn:p> ?v . MINUS { ?s <urn:p> "9" } }', VALUES_POOL).rows,
    [{ '?s': '<urn:a>' }, { '?s': '<urn:b>' }],
  );
  assert.deepEqual(
    run('SELECT ?s WHERE { ?s <urn:p> ?v . MINUS { ?x <urn:q> ?qv } }', VALUES_POOL).rows,
    [{ '?s': '<urn:a>' }, { '?s': '<urn:b>' }],
  );
  assert.deepEqual(
    run('SELECT ?s WHERE { ?s <urn:p> ?v . MINUS { <urn:a> <urn:q> "9" } }', VALUES_POOL).rows,
    [{ '?s': '<urn:a>' }, { '?s': '<urn:b>' }],
  );
  assert.deepEqual(
    run('SELECT ?s WHERE { ?s <urn:p> ?v . MINUS { ?s <urn:q> ?v } }', VALUES_POOL).rows,
    [{ '?s': '<urn:a>' }, { '?s': '<urn:b>' }],
  );
  assert.deepEqual(
    run(
      'SELECT ?s ?v WHERE { ?s <urn:p> ?v . MINUS { <urn:c> <urn:nothing> ?z } }',
      VALUES_POOL,
    ).operators,
    ['BGP', 'MINUS'],
  );
  expectParseError('SELECT ?s WHERE { ?s <urn:p> ?v . MINUS ?s <urn:q> ?qv }');
});

test('SPARQL inverse property paths traverse incoming edges through modifiers and groups', () => {
  assert.deepEqual(
    run('SELECT ?x WHERE { <urn:carol> ^<urn:knows>+ ?x }').rows,
    [{ '?x': '<urn:alice>' }, { '?x': '<urn:bob>' }, { '?x': '<urn:dave>' }],
  );
  assert.deepEqual(
    run('SELECT ?x WHERE { <urn:carol> ^<urn:knows>* ?x }').rows,
    [
      { '?x': '<urn:alice>' },
      { '?x': '<urn:bob>' },
      { '?x': '<urn:carol>' },
      { '?x': '<urn:dave>' },
    ],
  );
  assert.deepEqual(
    run('SELECT ?x WHERE { <urn:carol> ^<urn:knows>? ?x }').rows,
    [{ '?x': '<urn:bob>' }, { '?x': '<urn:carol>' }, { '?x': '<urn:dave>' }],
  );
  assert.deepEqual(
    run('SELECT ?n WHERE { <urn:carol> ^<urn:knows>/<urn:name> ?n }').rows,
    [{ '?n': 'Bob' }, { '?n': 'Dave' }],
  );
  assert.deepEqual(
    run('SELECT ?x WHERE { <urn:carol> ^(<urn:knows>/<urn:knows>) ?x }').rows,
    [{ '?x': '<urn:alice>' }],
  );
  assert.deepEqual(
    run('SELECT ?x WHERE { <urn:eng> ^(<urn:dept>|<urn:knows>) ?x }').rows,
    [{ '?x': '<urn:alice>' }],
  );
  assert.deepEqual(
    run('SELECT ?x WHERE { <urn:alice> ^(^<urn:knows>) ?x }').rows,
    [{ '?x': '<urn:bob>' }],
  );
  assert.deepEqual(
    run('SELECT ?x ?y WHERE { ?x ^<urn:knows> ?y }').rows,
    [
      { '?x': '<urn:bob>', '?y': '<urn:alice>' },
      { '?x': '<urn:carol>', '?y': '<urn:bob>' },
      { '?x': '<urn:carol>', '?y': '<urn:dave>' },
    ],
  );
  assert.deepEqual(run('SELECT ?x WHERE { <urn:missing> ^<urn:knows> ?x }').rows, []);
  assert.deepEqual(run('SELECT ?x WHERE { <urn:alice> ^<urn:name> ?x }').rows, []);
  assert.deepEqual(
    run('SELECT ?y WHERE { ?s <urn:name> ?x . ?x ^<urn:knows> ?y }').rows,
    [],
  );

  const cycle = graph([`<urn:a> <urn:p> <urn:b> .`, `<urn:b> <urn:p> <urn:a> .`]);
  assert.deepEqual(run('SELECT ?x WHERE { <urn:a> ^<urn:p>+ ?x }', cycle).rows, [
    { '?x': '<urn:a>' },
    { '?x': '<urn:b>' },
  ]);

  const chain = graph(Array.from({ length: 6 }, (_, index) => `<urn:n${index}> <urn:p> <urn:n${index + 1}> .`));
  const budget = expectError(
    () => evaluateSparql('SELECT ?x WHERE { <urn:n5> ^<urn:p>+ ?x }', chain, { maxPathSteps: 2 }),
    'SPARQL_PATH_BUDGET_EXCEEDED',
  );
  assert.deepEqual(budget.context, { budget: 2, steps: 3 });

  const wide = graph(Array.from({ length: 1030 }, (_, index) => `<urn:w${index}> <urn:p> <urn:w${index + 1}> .`));
  const poison = expectError(
    () => evaluateSparql('SELECT ?x WHERE { <urn:w1030> ^<urn:p>* ?x }', wide, { maxPathSteps: 4096 }),
    'SPARQL_POISON_GRAPH',
  );
  assert.deepEqual(poison.context, { seen: 1025, maxNodes: 1024 });
});

test('SPARQL algebra extensions serialize through the HTTP query endpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-algebra-'));
  const config = parseUserConfig({ dataDir: dir, listen: { host: '127.0.0.1', port: 0 }, storage: { fsync: false } });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  try {
    const content = [
      `<urn:alice> <urn:age> "30"^^<${XSD}integer> .`,
      `<urn:alice> <urn:dept> <urn:eng> .`,
      `<urn:bob> <urn:age> "25"^^<${XSD}integer> .`,
      `<urn:bob> <urn:dept> <urn:ops> .`,
    ].join('\n');
    const loaded = await fetch(`${base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'ONTOLOGY_LOAD', ruleSetId: 'rs-a', encodingTag: 'nt', content }),
    });
    assert.equal(loaded.status, 202);
    const query = await fetch(`${base}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lang: 'sparql',
        text:
          'SELECT ?s ?x WHERE { VALUES ?s { <urn:alice> <urn:bob> } ?s <urn:age> ?a . ' +
          'BIND(?a + 1 AS ?x) MINUS { ?s <urn:dept> <urn:ops> } }',
      }),
    });
    assert.equal(query.status, 200);
    const body = (await query.json()) as { results: Record<string, unknown> };
    assert.deepEqual(body.results.rows, [{ '?s': '<urn:alice>', '?x': 31 }]);
    assert.deepEqual(body.results.operators, ['BGP', 'BIND', 'VALUES', 'MINUS']);
    assert.equal((body.results.algebraCoverage as unknown[]).length, 28);
    const invalid = await fetch(`${base}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lang: 'sparql',
        text: 'SELECT ?s WHERE { ?s <urn:age> ?a . BIND(1 AS ?s) }',
      }),
    });
    assert.equal(invalid.status, 422);
    const problem = (await invalid.json()) as Record<string, unknown>;
    assert.equal(problem.code, 'SPARQL_PARSE_ERROR');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
