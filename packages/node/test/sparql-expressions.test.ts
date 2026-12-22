import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import { parseNTriples } from '@agentix-e/novadb-core-ontology';
import { evaluateSparql, type SparqlEvaluation } from '@agentix-e/novadb-core-ontology';

const XSD = 'http://www.w3.org/2001/XMLSchema#';

function graph(lines: readonly string[]): ReturnType<typeof parseNTriples> {
  return parseNTriples(lines.join('\n'));
}

const DATA = graph([
  `<urn:a> <urn:team> "alpha" .`,
  `<urn:a> <urn:age> "30"^^<${XSD}integer> .`,
  `<urn:a> <urn:name> "Alice"@en .`,
  `<urn:a> <urn:tag> "x" .`,
  `<urn:a> <urn:tag> "x" .`,
  `<urn:a> <urn:score> "1.5"^^<${XSD}decimal> .`,
  `<urn:b> <urn:team> "alpha" .`,
  `<urn:b> <urn:age> "25"^^<${XSD}integer> .`,
  `<urn:b> <urn:name> "Bob"@en .`,
  `<urn:b> <urn:tag> "y" .`,
  `<urn:b> <urn:score> "2.5"^^<${XSD}decimal> .`,
  `<urn:c> <urn:team> "beta" .`,
  `<urn:c> <urn:age> "40"^^<${XSD}integer> .`,
  `<urn:c> <urn:name> "Cara"@fr .`,
  `<urn:c> <urn:tag> "x" .`,
  `<urn:c> <urn:score> "3.5"^^<${XSD}decimal> .`,
  `<urn:d> <urn:team> "beta" .`,
  `<urn:d> <urn:age> "30"^^<${XSD}integer> .`,
  `<urn:d> <urn:tag> "z" .`,
  `<urn:d> <urn:score> "4.5"^^<${XSD}decimal> .`,
]);

function run(text: string, triples = DATA): SparqlEvaluation {
  return evaluateSparql(text, triples, { maxPathSteps: 100 });
}

function column(result: SparqlEvaluation, name: string): unknown[] {
  return result.rows.map((row) => row[name]);
}

function ok(text: string, triples = DATA): SparqlEvaluation {
  return run(text, triples);
}

function parseError(text: string): NovaError {
  let captured: NovaError | undefined;
  assert.throws(() => run(text), (error: unknown) => {
    assert.ok(error instanceof NovaError);
    captured = error;
    return error.code === 'SPARQL_PARSE_ERROR';
  });
  return captured!;
}

test('SELECT expression projections evaluate variables, functions and arithmetic', () => {
  const rows = ok(
    'SELECT ?s (?age + 1 AS ?next) (UCASE(?team) AS ?upper) (?missing AS ?none) WHERE { ?s <urn:team> ?team ; <urn:age> ?age } ORDER BY ?s',
  );
  assert.deepEqual(rows.rows[0], { '?s': '<urn:a>', '?next': 31, '?upper': 'ALPHA', '?none': null });
  assert.deepEqual(rows.operators, ['BGP', 'ORDER_BY', 'EXPRESSION_PROJECTION']);

  const constant = ok('SELECT (1 + 2 * 3 AS ?n) WHERE { <urn:a> <urn:team> "alpha" }');
  assert.deepEqual(constant.rows, [{ '?n': 7 }]);

  const literal = ok('SELECT (?s AS ?alias) WHERE { VALUES ?s { <urn:x> } }');
  assert.deepEqual(literal.rows, [{ '?alias': '<urn:x>' }]);

  const hiddenOrder = ok(
    'SELECT ?s (?age * 2 AS ?double) WHERE { ?s <urn:team> "alpha" ; <urn:age> ?age } ORDER BY DESC(?double)',
  );
  assert.deepEqual(column(hiddenOrder, '?s'), ['<urn:a>', '<urn:b>']);

  const distinct = ok(
    'SELECT DISTINCT (?team AS ?group) WHERE { ?s <urn:team> ?team } ORDER BY ?group',
  );
  assert.deepEqual(distinct.rows, [{ '?group': 'alpha' }, { '?group': 'beta' }]);
  assert.ok(distinct.operators.includes('DISTINCT'));
});

test('aggregate DISTINCT, GROUP_CONCAT, SAMPLE and HAVING operate per group', () => {
  const distinct = ok(
    'SELECT ?team (COUNT(*) AS ?rows) (COUNT(DISTINCT ?tag) AS ?tags) ' +
      '(SUM(DISTINCT ?age) AS ?sum) (AVG(?age) AS ?avg) (MIN(?age) AS ?min) (MAX(?age) AS ?max) ' +
      '(GROUP_CONCAT(DISTINCT ?tag; SEPARATOR = "|") AS ?joined) (SAMPLE(?age) AS ?sample) ' +
      'WHERE { ?s <urn:team> ?team ; <urn:age> ?age ; <urn:tag> ?tag } GROUP BY ?team ORDER BY ?team',
  );
  assert.equal(distinct.rows.length, 2);
  const alpha = distinct.rows[0] as Record<string, unknown>;
  assert.equal(alpha['?team'], 'alpha');
  assert.equal(alpha['?rows'], 2);
  assert.equal(alpha['?tags'], 2);
  assert.equal(alpha['?sum'], 55);
  assert.equal(alpha['?avg'], 27.5);
  assert.equal(alpha['?min'], 25);
  assert.equal(alpha['?max'], 30);
  assert.equal(alpha['?sample'], 30);
  assert.equal(alpha['?joined'], 'x|y');

  const countStarDistinct = ok(
    'SELECT ?team (COUNT(DISTINCT *) AS ?unique) WHERE { ?s <urn:team> ?team ; <urn:tag> ?tag } GROUP BY ?team ORDER BY ?team',
  );
  assert.deepEqual(countStarDistinct.rows, [
    { '?team': 'alpha', '?unique': 2 },
    { '?team': 'beta', '?unique': 2 },
  ]);

  const defaultSeparator = ok(
    'SELECT (GROUP_CONCAT(?tag) AS ?joined) WHERE { ?s <urn:team> "beta" ; <urn:tag> ?tag }',
  );
  assert.deepEqual(defaultSeparator.rows, [{ '?joined': 'x z' }]);

  const having = ok(
    'SELECT ?team (COUNT(*) AS ?members) WHERE { ?s <urn:team> ?team ; <urn:age> ?age } GROUP BY ?team ' +
      'HAVING (COUNT(*) > 1 && MAX(?age) = 30) ORDER BY ?team',
  );
  assert.deepEqual(having.rows, [{ '?team': 'alpha', '?members': 2 }]);
  assert.ok(having.operators.includes('HAVING'));

  const havingAggregate = ok(
    'SELECT ?team (MAX(?age) AS ?oldest) WHERE { ?s <urn:team> ?team ; <urn:age> ?age } GROUP BY ?team HAVING MAX(?age) >= 40',
  );
  assert.deepEqual(havingAggregate.rows, [{ '?team': 'beta', '?oldest': 40 }]);

  const orderAggregate = ok(
    'SELECT ?team (SUM(?age) AS ?total) WHERE { ?s <urn:team> ?team ; <urn:age> ?age } GROUP BY ?team ORDER BY DESC(SUM(?age))',
  );
  assert.deepEqual(column(orderAggregate, '?team'), ['beta', 'alpha']);

  const empty = ok('SELECT (AVG(?missing) AS ?avg) (MIN(?missing) AS ?min) WHERE { ?s <urn:team> ?t }');
  assert.deepEqual(empty.rows, [{ '?avg': null, '?min': null }]);

  const countVar = ok('SELECT (COUNT(?missing) AS ?n) WHERE { <urn:a> <urn:team> ?t }');
  assert.deepEqual(countVar.rows, [{ '?n': 0 }]);

  const implicitGroup = ok(
    'SELECT (IF(COUNT(*) > 0, MAX(?age), MIN(?age)) AS ?pick) ' +
      'WHERE { ?s <urn:team> ?team ; <urn:age> ?age }',
  );
  assert.deepEqual(implicitGroup.rows, [{ '?pick': 40 }]);
  const implicitIn = ok(
    'SELECT (COUNT(*) IN (1, 2) AS ?listed) WHERE { ?s <urn:team> ?team ; <urn:age> ?age }',
  );
  assert.deepEqual(implicitIn.rows, [{ '?listed': false }]);
});

test('GROUP BY expressions and trailing VALUES bind keys and filter joined rows', () => {
  const grouped = ok(
    'SELECT ?bucket (COUNT(*) AS ?n) WHERE { ?s <urn:age> ?age } GROUP BY (?age / 10 AS ?bucket) ORDER BY ?bucket',
  );
  assert.deepEqual(grouped.rows, [
    { '?bucket': 2.5, '?n': 1 },
    { '?bucket': 3, '?n': 2 },
    { '?bucket': 4, '?n': 1 },
  ]);
  assert.ok(grouped.operators.includes('GROUP_EXPRESSION'));

  const plainExpr = ok(
    'SELECT (COUNT(*) AS ?n) WHERE { ?s <urn:age> ?age } GROUP BY STR(?age)',
  );
  assert.deepEqual(plainExpr.rows, [{ '?n': 2 }, { '?n': 1 }, { '?n': 1 }]);

  const unboundKey = ok(
    'SELECT (COUNT(*) AS ?n) WHERE { ?s <urn:team> "alpha" . OPTIONAL { ?s <urn:missing> ?x } } GROUP BY ?x',
  );
  assert.deepEqual(unboundKey.rows, [{ '?n': 2 }]);

  const expressionUnbound = ok(
    'SELECT (COUNT(*) AS ?n) WHERE { ?s <urn:team> "alpha" . OPTIONAL { ?s <urn:missing> ?x } } GROUP BY (STR(?x) AS ?k)',
  );
  assert.deepEqual(expressionUnbound.rows, [{ '?n': 2 }]);

  const trailing = ok(
    'SELECT ?s ?extra WHERE { ?s <urn:team> ?team } ORDER BY ?s VALUES (?s ?extra) { (<urn:a> "A") (<urn:c> "C") }',
  );
  assert.deepEqual(trailing.rows, [
    { '?s': '<urn:a>', '?extra': 'A' },
    { '?s': '<urn:c>', '?extra': 'C' },
  ]);
  assert.ok(trailing.operators.includes('VALUES'));

  const expressionAggregates = ok(
    'SELECT ?team ((COUNT(*) > 1 && COUNT(*) < 5) || COUNT(*) = 5 AS ?flag) ' +
      '(IF(COUNT(*) > 0, MAX(?age), MIN(?age)) AS ?branch) (COUNT(*) IN (2, 3) AS ?member) ' +
      '(SUM(?age) = 55 AS ?summed) WHERE { ?s <urn:team> ?team ; <urn:age> ?age } GROUP BY ?team ORDER BY ?team',
  );
  assert.deepEqual(expressionAggregates.rows, [
    { '?team': 'alpha', '?flag': true, '?branch': 30, '?member': true, '?summed': true },
    { '?team': 'beta', '?flag': true, '?branch': 40, '?member': true, '?summed': false },
  ]);

  const aggregateDistinct = ok(
    'SELECT DISTINCT ?team (COUNT(*) AS ?n) WHERE { ?s <urn:team> ?team } GROUP BY ?team ORDER BY ?team',
  );
  assert.deepEqual(aggregateDistinct.rows, [
    { '?team': 'alpha', '?n': 2 },
    { '?team': 'beta', '?n': 2 },
  ]);
});

test('BASE resolves relative IRIs and prefixes without disturbing absolute IRIs', () => {
  const triples = graph([
    `<http://example.org/base/a> <http://example.org/p> "one" .`,
    `<http://other.example/b> <http://example.org/p> "two" .`,
  ]);
  const result = evaluateSparql(
    'BASE <http://example.org/> PREFIX ex: <base/> SELECT ?s WHERE { ?s <p> "one" }',
    triples,
    { maxPathSteps: 100 },
  );
  assert.deepEqual(result.rows, [{ '?s': '<http://example.org/base/a>' }]);
  const relative = evaluateSparql(
    'BASE <http://example.org/> PREFIX ex: <base/> SELECT ?s WHERE { ?s <p> "one" . ?x <urn:nothere> ?z }',
    triples,
    { maxPathSteps: 100 },
  );
  assert.deepEqual(relative.rows, []);
  const prefixed = evaluateSparql(
    'BASE <http://example.org/base/> SELECT ?s WHERE { ?s <../p> "one" }',
    triples,
    { maxPathSteps: 100 },
  );
  assert.deepEqual(prefixed.rows, [{ '?s': '<http://example.org/base/a>' }]);
  const fallback = evaluateSparql(
    'BASE <urn:opaque> SELECT ?s WHERE { ?s <relative> "x" }',
    triples,
    { maxPathSteps: 100 },
  );
  assert.deepEqual(fallback.rows, []);
  assert.ok(prefixed.operators.includes('BASE'));
  const error = parseError('BASE <http://example.org/> SELECT ?s WHERE { ?s <urn:p> "x }');
  assert.equal(error.code, 'SPARQL_PARSE_ERROR');
});

test('SPARQL string, numeric and term built-in functions follow XPath-style semantics', () => {
  const strings = ok(
    'SELECT (STRLANG("chat", "fr") AS ?lang) (STRDT("12", <urn:num>) AS ?typed) ' +
      '(STRSTARTS("hello"@en, "he") AS ?starts) (STRENDS("hello", "lo") AS ?ends) ' +
      '(CONTAINS("hello", "ell") AS ?has) (STRBEFORE("abc-def", "-") AS ?before) ' +
      '(STRAFTER("abc-def", "-") AS ?after) (STRBEFORE("abc", "z") AS ?none) ' +
      '(SUBSTR("abcdef", 2, 3) AS ?sub) (SUBSTR("abcdef", 4) AS ?tail) ' +
      '(SUBSTR("abcdef", 0, 3) AS ?head) (REPLACE("a-b-c", "-", ":") AS ?rep) ' +
      '(REPLACE("AbA", "a", "x", "i") AS ?caseRep) (ENCODE_FOR_URI("a b!*") AS ?uri) ' +
      '(LANGMATCHES("en-US", "en") AS ?lm) (LANGMATCHES("en", "*") AS ?star) ' +
      '(LANGMATCHES("fr", "en") AS ?no) (SAMETERM("1"^^<urn:t>, "1"^^<urn:t>) AS ?same) ' +
      'WHERE { <urn:a> <urn:team> "alpha" }',
  );
  const row = strings.rows[0] as Record<string, unknown>;
  assert.equal(row['?lang'], 'chat');
  assert.equal(row['?typed'], '12');
  assert.equal(row['?starts'], true);
  assert.equal(row['?ends'], true);
  assert.equal(row['?has'], true);
  assert.equal(row['?before'], 'abc');
  assert.equal(row['?after'], 'def');
  assert.equal(row['?none'], '');
  assert.equal(row['?sub'], 'bcd');
  assert.equal(row['?tail'], 'def');
  assert.equal(row['?head'], 'ab');
  assert.equal(row['?rep'], 'a:b:c');
  assert.equal(row['?caseRep'], 'xbx');
  assert.equal(row['?uri'], 'a%20b%21%2A');
  assert.equal(row['?lm'], true);
  assert.equal(row['?star'], true);
  assert.equal(row['?no'], false);
  assert.equal(row['?same'], true);

  const numbers = ok(
    'SELECT (ISNUMERIC("12"^^<urn:t>) AS ?a) (ISNUMERIC(12) AS ?b) ' +
      '(ABS(-3) AS ?abs) (ABS(-2.5) AS ?absDec) (CEIL(1.2) AS ?ceil) ' +
      '(FLOOR(-1.2) AS ?floor) (ROUND(2.5) AS ?round) (ROUND(-2.5) AS ?roundNeg) ' +
      'WHERE { <urn:a> <urn:team> "alpha" }',
  );
  assert.deepEqual(numbers.rows[0], {
    '?a': false,
    '?b': true,
    '?abs': 3,
    '?absDec': 2.5,
    '?ceil': 2,
    '?floor': -2,
    '?round': 3,
    '?roundNeg': -2,
  });

  const errors = ok(
    'SELECT (STRDT(1, <urn:t>) AS ?a) (STRDT("x", "not-iri") AS ?b) (STRLANG("x", "") AS ?c) ' +
      '(STRLANG("x"@en, "en") AS ?d) (STRSTARTS("x"@en, "x"@fr) AS ?e) ' +
      '(CONTAINS("x", 1) AS ?f) (SUBSTR("abc", "x") AS ?g) (SUBSTR("abc", 1, "x") AS ?h) ' +
      '(REPLACE("abc", "[", "x") AS ?i) (REPLACE("abc", "a", "b", "z") AS ?j) ' +
      '(REPLACE("abc", "a", 1) AS ?k) (ENCODE_FOR_URI(1) AS ?l) (LANGMATCHES(1, "*") AS ?m) ' +
      '(ABS("x") AS ?n) (ROUND(?missing) AS ?o) WHERE { <urn:a> <urn:team> "alpha" }',
  );
  for (const value of Object.values(errors.rows[0] as Record<string, unknown>)) assert.equal(value, null);

  const compat = ok(
    'SELECT (STRBEFORE("Hello"@en, "l"@en) AS ?a) (STRAFTER("Hello"@en, "l") AS ?b) ' +
      '(STRSTARTS("plain"@en, "p"^^<http://www.w3.org/2001/XMLSchema#string>) AS ?c) ' +
      '(CONTAINS("121"^^<http://www.w3.org/2001/XMLSchema#string>, "2"@en) AS ?d) ' +
      '(CONTAINS("x"^^<urn:custom>, "x") AS ?e) ' +
      '(CONTAINS("x"^^<http://www.w3.org/2001/XMLSchema#string>, "x"^^<urn:custom>) AS ?f) ' +
      'WHERE { <urn:a> <urn:team> "alpha" }',
  );
  assert.deepEqual(compat.rows[0], { '?a': 'He', '?b': 'lo', '?c': true, '?d': null, '?e': null, '?f': null });
  const regexFlags = ok(
    'SELECT ?s WHERE { ?s <urn:name> ?n . FILTER(REGEX(?n, "alice", "i")) }',
  );
  assert.deepEqual(regexFlags.rows, [{ '?s': '<urn:a>' }]);

  const decimalSum = ok(
    `SELECT (SUM(?v) AS ?s) (AVG(?v) AS ?avg) WHERE { VALUES ?v { "0.1"^^<${XSD}decimal> "0.2"^^<${XSD}decimal> } }`,
  );
  assert.deepEqual(decimalSum.rows, [{ '?s': 0.3, '?avg': 0.15 }]);
  const floatSum = ok(
    `SELECT (SUM(?v) AS ?s) WHERE { VALUES ?v { "1.5"^^<${XSD}double> "2.5"^^<${XSD}double> } }`,
  );
  assert.deepEqual(floatSum.rows, [{ '?s': 4 }]);
  const distinctAvg = ok(
    'SELECT (AVG(DISTINCT ?v) AS ?avg) WHERE { VALUES ?v { 2 2 4 } }',
  );
  assert.deepEqual(distinctAvg.rows, [{ '?avg': 3 }]);
});

test('aggregate functions accept typed value expressions with DISTINCT and separators', () => {
  const result = ok(
    'SELECT ?team (SUM(?age + 1) AS ?sum) (AVG(?age * 2) AS ?avg) (COUNT(?tag) AS ?tags) ' +
      '(COUNT(DISTINCT ?tag) AS ?uniqueTags) (GROUP_CONCAT(UCASE(?tag); SEPARATOR = "/") AS ?joined) ' +
      '(MIN(?age + 1) AS ?min) (MAX(?age * 2) AS ?max) (SAMPLE(?age - 1) AS ?sample) ' +
      'WHERE { ?s <urn:team> ?team ; <urn:age> ?age ; <urn:tag> ?tag } GROUP BY ?team ORDER BY ?team',
  );
  assert.deepEqual(result.rows, [
    {
      '?team': 'alpha',
      '?sum': 57,
      '?avg': 55,
      '?tags': 2,
      '?uniqueTags': 2,
      '?joined': 'X/Y',
      '?min': 26,
      '?max': 60,
      '?sample': 29,
    },
    {
      '?team': 'beta',
      '?sum': 72,
      '?avg': 70,
      '?tags': 2,
      '?uniqueTags': 2,
      '?joined': 'X/Z',
      '?min': 31,
      '?max': 80,
      '?sample': 39,
    },
  ]);
  const filtered = ok(
    'SELECT (SUM(IF(?tag = "x", ?age, 0)) AS ?xsum) (COUNT(?missing + 1) AS ?none) ' +
      'WHERE { ?s <urn:team> "alpha" ; <urn:age> ?age ; <urn:tag> ?tag }',
  );
  assert.deepEqual(filtered.rows, [{ '?xsum': 30, '?none': 0 }]);
});

test('SPARQL rejects malformed expression projections, aggregates and HAVING by name', () => {
  const badQueries = [
    'SELECT (STR(?x) ?alias) WHERE { ?s <urn:p> ?x }',
    'SELECT (SUM(*) AS ?s) WHERE { ?s <urn:p> ?x }',
    'SELECT (GROUP_CONCAT(?x; SEPARATOR = 1) AS ?g) WHERE { ?s <urn:p> ?x }',
    'SELECT (SUM(?x; SEPARATOR = ",") AS ?s) WHERE { ?s <urn:p> ?x }',
    'SELECT (STRDT(?x) AS ?t) WHERE { ?s <urn:p> ?x }',
    'SELECT (ABS(?x, 1) AS ?a) WHERE { ?s <urn:p> ?x }',
    'SELECT ?s WHERE { ?s <urn:p> ?x } GROUP BY',
    'SELECT ?s WHERE { ?s <urn:p> ?x } GROUP BY 1',
    'SELECT ?s WHERE { ?s <urn:p> ?x } GROUP BY ?x',
    'SELECT (COUNT(*) AS ?c) WHERE { ?s <urn:p> ?x } GROUP BY ?x HAVING ?s',
    'SELECT (COUNT(*) AS ?c) WHERE { ?s <urn:p> ?x } GROUP BY ?x ORDER BY ?s',
    'SELECT ?x WHERE { ?s <urn:p> ?x } GROUP BY ?x HAVING (COUNT(?x) > 0',
    'SELECT (STR(?s) AS ?t) WHERE { ?s <urn:p> ?x } GROUP BY ?x',
    'SELECT ?s WHERE { ?s <urn:p> ?x } VALUES',
    'SELECT * WHERE { ?s <urn:p> ?x } VALUES (?a) { (1 2) }',
    'SELECT ?s WHERE { ?s <urn:name> ?n . FILTER(REGEX(?n, "a", 1)) }',
    'SELECT ?s WHERE { ?s <urn:name> ?n . FILTER(REGEX(?n, "a", "i", "extra")) }',
  ];
  for (const text of badQueries) parseError(text);
});

test('new SPARQL operators serialize through the HTTP query endpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-sparql-expressions-'));
  const config = parseUserConfig({ dataDir: dir, listen: { host: '127.0.0.1', port: 0 }, storage: { fsync: false } });
  const server = createNovaServer(config);
  const info = await server.listen();
  const base = `http://${info.host}:${info.port}`;
  try {
    const loaded = await fetch(`${base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'ONTOLOGY_LOAD',
        ruleSetId: 'rs-expressions',
        encodingTag: 'nt',
        content: [
          `<urn:a> <urn:team> "alpha" .`,
          `<urn:a> <urn:age> "30"^^<${XSD}integer> .`,
          `<urn:b> <urn:team> "beta" .`,
          `<urn:b> <urn:age> "40"^^<${XSD}integer> .`,
        ].join('\n'),
      }),
    });
    assert.equal(loaded.status, 202);
    const response = await fetch(`${base}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lang: 'sparql',
        text:
          'BASE <http://example.org/> PREFIX : <urn:> ' +
          'SELECT ?team (COUNT(*) AS ?n) (GROUP_CONCAT(?age; SEPARATOR = ",") AS ?ages) ' +
          'WHERE { ?s :team ?team ; :age ?age } GROUP BY ?team HAVING (COUNT(*) > 0) ORDER BY ?team ' +
          'VALUES ?team { "alpha" "beta" }',
      }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { results: Record<string, unknown> };
    assert.deepEqual(body.results.rows, [
      { '?team': 'alpha', '?n': 1, '?ages': '30' },
      { '?team': 'beta', '?n': 1, '?ages': '40' },
    ]);
    for (const operator of [
      'EXPRESSION_PROJECTION',
      'HAVING',
      'AGGREGATE_DISTINCT',
      'GROUP_CONCAT',
      'SAMPLE',
      'GROUP_EXPRESSION',
      'BASE',
      'CONSTRUCT',
      'DESCRIBE',
    ]) {
      assert.ok((body.results.algebraCoverage as string[]).includes(operator), operator);
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
