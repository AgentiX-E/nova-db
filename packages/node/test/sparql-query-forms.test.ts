import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import { parseNTriples } from '../src/ontology/index.ts';
import { evaluateSparql, type SparqlEvaluation, type SparqlRemoteSlice } from '../src/ontology/index.ts';

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

function graph(lines: readonly string[]): ReturnType<typeof parseNTriples> {
  return parseNTriples(lines.join('\n'));
}

const ORDER_DATA = graph([
  `<urn:a> <urn:name> "ann" .`,
  `<urn:a> <urn:age> "30"^^<${XSD}integer> .`,
  `<urn:a> <urn:tag> "x"@en .`,
  `<urn:a> <urn:extra> "e" .`,
  `<urn:b> <urn:name> "bob" .`,
  `<urn:b> <urn:age> "4"^^<${XSD}integer> .`,
  `<urn:b> <urn:tag> "y"@fr .`,
  `<urn:b> <urn:extra> "f" .`,
  `<urn:c> <urn:name> "cat" .`,
  `<urn:c> <urn:age> "20"^^<${XSD}integer> .`,
  `<urn:c> <urn:tag> "z"@en .`,
  `<urn:d> <urn:name> "dan" .`,
  `<urn:d> <urn:age> "100"^^<${XSD}integer> .`,
  `<urn:d> <urn:tag> "z"@en .`,
  `<urn:e> <urn:name> "eve" .`,
]);

const NEGATED_DATA = graph([
  `<urn:a> <urn:p1> <urn:b> .`,
  `<urn:a> <urn:p2> <urn:c> .`,
  `<urn:a> <urn:r> <urn:d> .`,
  `<urn:a> <${RDF_TYPE}> <urn:T> .`,
  `<urn:b> <urn:p1> <urn:c> .`,
  `<urn:b> <urn:p2> <urn:d> .`,
  `<urn:c> <urn:q> <urn:a> .`,
  `<urn:e> <urn:r> <urn:a> .`,
]);

function run(text: string, triples = ORDER_DATA, maxPathSteps = 100): SparqlEvaluation {
  return evaluateSparql(text, triples, { maxPathSteps });
}

function column(result: SparqlEvaluation, name: string): unknown[] {
  return result.rows.map((row) => row[name]);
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

function expectParseError(text: string, triples = ORDER_DATA): NovaError {
  return expectError(() => run(text, triples), 'SPARQL_PARSE_ERROR');
}

test('ORDER BY sorts unbound, IRI and literal values with ASC/DESC and multiple keys', () => {
  const byAge = run(
    'SELECT ?s ?age WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:age> ?age } } ORDER BY ?age',
  );
  assert.deepEqual(column(byAge, '?age'), [null, 4, 20, 30, 100]);
  assert.deepEqual(column(byAge, '?s'), ['<urn:e>', '<urn:b>', '<urn:c>', '<urn:a>', '<urn:d>']);
  assert.deepEqual(byAge.operators, ['BGP', 'OPTIONAL', 'ORDER_BY']);

  const byAgeDesc = run(
    'SELECT ?s ?age WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:age> ?age } } ORDER BY DESC(?age)',
  );
  assert.deepEqual(column(byAgeDesc, '?age'), [100, 30, 20, 4, null]);

  const hidden = run('SELECT ?name WHERE { ?s <urn:name> ?name ; <urn:age> ?age } ORDER BY DESC(?age)');
  assert.deepEqual(column(hidden, '?name'), ['dan', 'ann', 'cat', 'bob']);

  const multiple = run(
    'SELECT ?s ?tag WHERE { ?s <urn:name> ?n ; <urn:tag> ?tag } ORDER BY DESC(?tag) ?s',
  );
  assert.deepEqual(column(multiple, '?s'), ['<urn:c>', '<urn:d>', '<urn:b>', '<urn:a>']);
  assert.deepEqual(column(multiple, '?tag'), ['z', 'z', 'y', 'x']);

  const expression = run(
    'SELECT ?s WHERE { ?s <urn:name> ?n ; <urn:age> ?age } ORDER BY ASC(?age * 2) LIMIT 2',
  );
  assert.deepEqual(column(expression, '?s'), ['<urn:b>', '<urn:c>']);

  assert.deepEqual(column(run('SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s'), '?s'), [
    '<urn:a>',
    '<urn:b>',
    '<urn:c>',
    '<urn:d>',
    '<urn:e>',
  ]);
  assert.deepEqual(column(run('SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY DESC(?s)'), '?s'), [
    '<urn:e>',
    '<urn:d>',
    '<urn:c>',
    '<urn:b>',
    '<urn:a>',
  ]);

  const mixed = run('SELECT ?k WHERE { VALUES ?k { "str" <urn:z> <urn:y> "abc" } } ORDER BY ?k');
  assert.deepEqual(column(mixed, '?k'), ['<urn:y>', '<urn:z>', 'abc', 'str']);
  const typed = run(`SELECT ?v WHERE { VALUES ?v { "10"^^<${XSD}integer> 2 "a" } } ORDER BY ?v`);
  assert.deepEqual(column(typed, '?v'), [2, 10, 'a']);
  const equalNumbers = run(
    `SELECT ?v WHERE { VALUES ?v { "1.0"^^<${XSD}decimal> "1"^^<${XSD}integer> } } ORDER BY ?v`,
  );
  assert.equal(equalNumbers.rows.length, 2);
  const ties = run('SELECT ?v WHERE { VALUES ?v { "a" "a"@en "a"^^<urn:t> } } ORDER BY ?v');
  assert.deepEqual(column(ties, '?v'), ['a', 'a', 'a']);

  const twoUnbound = graph([
    `<urn:x> <urn:p> "1"^^<${XSD}integer> .`,
    `<urn:y> <urn:p> "2"^^<${XSD}integer> .`,
  ]);
  const bothUnbound = run(
    'SELECT ?s ?k WHERE { ?s <urn:p> ?v . OPTIONAL { ?s <urn:k> ?k } } ORDER BY ?k',
    twoUnbound,
  );
  assert.deepEqual(column(bothUnbound, '?s'), ['<urn:x>', '<urn:y>']);
  const mixedBound = graph([
    `<urn:x> <urn:name> "x" .`,
    `<urn:x> <urn:age> "1"^^<${XSD}integer> .`,
    `<urn:y> <urn:name> "y" .`,
    `<urn:z> <urn:name> "z" .`,
    `<urn:z> <urn:age> "2"^^<${XSD}integer> .`,
  ]);
  const oneBound = run(
    'SELECT ?s ?age WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:age> ?age } } ORDER BY ?age',
    mixedBound,
  );
  assert.deepEqual(column(oneBound, '?s'), ['<urn:y>', '<urn:x>', '<urn:z>']);
  const oneBoundDesc = run(
    'SELECT ?s ?age WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:age> ?age } } ORDER BY DESC(?age)',
    mixedBound,
  );
  assert.deepEqual(column(oneBoundDesc, '?s'), ['<urn:z>', '<urn:x>', '<urn:y>']);
});

test('DISTINCT, REDUCED and star projection collapse duplicate solutions before slicing', () => {
  const distinctTags = run('SELECT DISTINCT ?tag WHERE { ?s <urn:tag> ?tag }');
  assert.deepEqual(distinctTags.rows, [{ '?tag': 'x' }, { '?tag': 'y' }, { '?tag': 'z' }]);
  assert.deepEqual(distinctTags.operators, ['BGP', 'DISTINCT']);

  const reduced = run('SELECT REDUCED ?tag WHERE { ?s <urn:tag> ?tag }');
  assert.deepEqual(reduced.rows, distinctTags.rows);

  const star = run('SELECT DISTINCT * WHERE { VALUES ?x { 1 1 2 } }');
  assert.deepEqual(star.rows, [{ '?x': 1 }, { '?x': 2 }]);

  const nullKey = run(
    'SELECT DISTINCT ?extra WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:extra> ?extra } }',
  );
  assert.deepEqual(column(nullKey, '?extra'), ['e', 'f', null]);

  const sliced = run('SELECT DISTINCT ?tag WHERE { ?s <urn:tag> ?tag } ORDER BY DESC(?tag) LIMIT 2');
  assert.deepEqual(sliced.rows, [{ '?tag': 'z' }, { '?tag': 'y' }]);
  const aggregate = run(
    'SELECT DISTINCT (COUNT(*) AS ?c) WHERE { VALUES (?k ?v) { (1 2) (1 3) (2 4) } } GROUP BY ?k',
  );
  assert.deepEqual(aggregate.rows, [{ '?c': 2 }, { '?c': 1 }]);
});

test('LIMIT and OFFSET slice ordered solutions in either order with strict validation', () => {
  const names = 'SELECT ?name WHERE { ?s <urn:name> ?name } ORDER BY ?name';
  assert.deepEqual(column(run(`${names} LIMIT 3`), '?name'), ['ann', 'bob', 'cat']);
  assert.deepEqual(column(run(`${names} OFFSET 2 LIMIT 2`), '?name'), ['cat', 'dan']);
  assert.deepEqual(column(run(`${names} LIMIT 2 OFFSET 2`), '?name'), ['cat', 'dan']);
  assert.deepEqual(column(run(`${names} LIMIT 3 OFFSET 1`), '?name'), ['bob', 'cat', 'dan']);
  assert.deepEqual(column(run(`${names} OFFSET 10`), '?name'), []);
  assert.deepEqual(column(run(`${names} LIMIT 0`), '?name'), []);
  assert.deepEqual(run('SELECT ?name WHERE { ?s <urn:name> ?name } ORDER BY ?name LIMIT 1').operators, [
    'BGP',
    'ORDER_BY',
    'SLICE',
  ]);

  const subquery = run(
    'SELECT ?name WHERE { { SELECT ?name WHERE { ?s <urn:name> ?name } ORDER BY ?name LIMIT 2 OFFSET 1 } } ORDER BY ?name',
  );
  assert.deepEqual(column(subquery, '?name'), ['bob', 'cat']);

  expectParseError(`${names} LIMIT 1 LIMIT 2`);
  expectParseError(`${names} OFFSET 1 OFFSET 2`);
  expectParseError(`${names} LIMIT -1`);
  expectParseError(`${names} LIMIT 1.5`);
  expectParseError(`${names} LIMIT 99999999999999999999`);
  expectParseError(`${names} OFFSET`);
  expectParseError(`${names} LIMIT x`);
  expectParseError('SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY');
  expectParseError('SELECT ?s WHERE { ?s <urn:name> ?n } ORDER BY ?s DESC(?s');
  expectParseError('SELECT (COUNT(*) AS ?c) WHERE { ?s <urn:name> ?n } ORDER BY ?n');
});

test('ASK evaluates pattern existence without binding rows and reports the ASK operator', () => {
  const yes = run('ASK { ?s <urn:name> "ann" }');
  assert.deepEqual(yes.rows, [{ boolean: true }]);
  assert.deepEqual(yes.operators, ['BGP', 'ASK']);
  const no = run('ASK WHERE { ?s <urn:name> "nobody" }');
  assert.deepEqual(no.rows, [{ boolean: false }]);
  const empty = run('ASK WHERE {}');
  assert.deepEqual(empty.rows, [{ boolean: true }]);
  expectParseError('ASK ?s');
  expectParseError('ASK { ?s <urn:name> ?n } LIMIT 1');
  expectParseError('SELECT ?s WHERE { ?s <urn:name> ?n } missing');
});

test('IN and NOT IN follow three-valued error propagation', () => {
  const inside = run(
    'SELECT ?s WHERE { ?s <urn:name> ?n ; <urn:age> ?a . FILTER(?a IN (4, 30)) }',
  );
  assert.deepEqual(column(inside, '?s'), ['<urn:a>', '<urn:b>']);
  const outside = run(
    'SELECT ?s WHERE { ?s <urn:name> ?n ; <urn:age> ?a . FILTER(?a NOT IN (4, 30)) }',
  );
  assert.deepEqual(column(outside, '?s'), ['<urn:c>', '<urn:d>']);

  const plain = run(
    'SELECT ?s ?m WHERE { ?s <urn:name> ?n ; <urn:age> ?a . OPTIONAL { ?s <urn:age> ?a } BIND(?a IN (30, 4) AS ?m) } ORDER BY ?s',
  );
  assert.deepEqual(column(plain, '?m'), [true, true, false, false]);
  const errorShortCircuit = run(
    'SELECT ?s ?m WHERE { ?s <urn:name> ?n ; <urn:age> ?a . BIND(?a IN (?missing, 30) AS ?m) } ORDER BY ?s',
  );
  assert.deepEqual(column(errorShortCircuit, '?m'), [true, null, null, null]);
  const notInError = run(
    'SELECT ?s ?m WHERE { ?s <urn:name> ?n ; <urn:age> ?a . BIND(?a NOT IN (?missing, 30) AS ?m) } ORDER BY ?s',
  );
  assert.deepEqual(column(notInError, '?m'), [false, null, null, null]);

  const unboundLeft = run(
    'SELECT ?s ?m WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:age> ?a } BIND(?a IN (1, 2) AS ?m) }',
  );
  assert.deepEqual(column(unboundLeft, '?m'), [false, false, false, false, null]);

  expectParseError('SELECT ?s WHERE { ?s <urn:name> ?n } FILTER(?n IN ())');
  expectParseError('SELECT ?s WHERE { ?s <urn:name> ?n } FILTER(?n NOT IN)');
  expectParseError('SELECT ?s WHERE { ?s <urn:name> ?n } FILTER(?n NOT ?s)');
});

test('EXISTS and NOT EXISTS correlate the enclosing solution and work in BIND', () => {
  const exists = run(
    'SELECT ?s WHERE { ?s <urn:name> ?n . FILTER EXISTS { ?s <urn:age> ?a . FILTER(?a > 25) } } ORDER BY ?s',
  );
  assert.deepEqual(column(exists, '?s'), ['<urn:a>', '<urn:d>']);
  const notExists = run(
    'SELECT ?s WHERE { ?s <urn:name> ?n . FILTER NOT EXISTS { ?s <urn:age> ?a . FILTER(?a > 25) } } ORDER BY ?s',
  );
  assert.deepEqual(column(notExists, '?s'), ['<urn:b>', '<urn:c>', '<urn:e>']);
  const noParens = run('SELECT ?s WHERE { ?s <urn:name> ?n . FILTER EXISTS { ?s <urn:age> ?a } } ORDER BY ?s');
  assert.deepEqual(column(noParens, '?s'), ['<urn:a>', '<urn:b>', '<urn:c>', '<urn:d>']);
  const parenthesized = run(
    'SELECT ?s WHERE { ?s <urn:name> ?n . FILTER (NOT EXISTS { ?s <urn:extra> ?x }) } ORDER BY ?s',
  );
  assert.deepEqual(column(parenthesized, '?s'), ['<urn:c>', '<urn:d>', '<urn:e>']);

  const bind = run(
    'SELECT ?s ?has ?missing WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:age> ?a } ' +
      'BIND(EXISTS { ?s <urn:age> ?a } AS ?has) . BIND(NOT EXISTS { ?s <urn:extra> ?x } AS ?missing) } ORDER BY ?s',
  );
  assert.deepEqual(column(bind, '?has'), [true, true, true, true, false]);
  assert.deepEqual(column(bind, '?missing'), [false, false, true, true, true]);

  const correlated = run('SELECT ?s WHERE { ?s <urn:name> ?n . FILTER EXISTS { ?s <urn:tag> "z"@en } } ORDER BY ?s');
  assert.deepEqual(column(correlated, '?s'), ['<urn:c>', '<urn:d>']);
  const always = run('SELECT ?s WHERE { ?s <urn:name> ?n . FILTER EXISTS {} } ORDER BY ?s');
  assert.deepEqual(column(always, '?s'), ['<urn:a>', '<urn:b>', '<urn:c>', '<urn:d>', '<urn:e>']);
});

test('negated property sets traverse forward and reverse predicates under the shared budget', () => {
  const forward = run('SELECT ?o WHERE { <urn:a> !<urn:p1> ?o } ORDER BY ?o', NEGATED_DATA);
  assert.deepEqual(column(forward, '?o'), ['<urn:T>', '<urn:c>', '<urn:d>']);
  assert.ok(forward.operators.includes('NEGATED_PROPERTY_SET'));

  const excludeTwo = run('SELECT ?o WHERE { <urn:a> !(<urn:p1>|<urn:p2>) ?o } ORDER BY ?o', NEGATED_DATA);
  assert.deepEqual(column(excludeTwo, '?o'), ['<urn:T>', '<urn:d>']);
  const typeSet = run('SELECT ?o WHERE { <urn:a> !a ?o } ORDER BY ?o', NEGATED_DATA);
  assert.deepEqual(column(typeSet, '?o'), ['<urn:b>', '<urn:c>', '<urn:d>']);

  const reverseOnly = run('SELECT ?s WHERE { <urn:a> !^<urn:q> ?s }', NEGATED_DATA);
  assert.deepEqual(column(reverseOnly, '?s'), ['<urn:e>']);
  const both = run('SELECT ?n WHERE { <urn:a> !(<urn:p1>|^<urn:q>) ?n } ORDER BY ?n', NEGATED_DATA);
  assert.deepEqual(column(both, '?n'), ['<urn:T>', '<urn:c>', '<urn:d>', '<urn:e>']);
  const anyDirection = run('SELECT ?n WHERE { <urn:a> !() ?n } ORDER BY ?n', NEGATED_DATA);
  assert.deepEqual(column(anyDirection, '?n'), ['<urn:T>', '<urn:b>', '<urn:c>', '<urn:c>', '<urn:d>', '<urn:e>']);
  assert.ok(both.operators.includes('INVERSE_PATH'));

  const inverted = run('SELECT ?s WHERE { <urn:a> ^(!<urn:p1>) ?s } ORDER BY ?s', NEGATED_DATA);
  assert.deepEqual(column(inverted, '?s'), ['<urn:c>', '<urn:e>']);
  const alt = run('SELECT ?o WHERE { <urn:a> !<urn:p1>|<urn:r> ?o } ORDER BY ?o', NEGATED_DATA);
  assert.deepEqual(column(alt, '?o'), ['<urn:T>', '<urn:c>', '<urn:d>', '<urn:d>']);
  const variableStart = run('SELECT ?s WHERE { ?s !<urn:p1> ?o } ORDER BY ?s', NEGATED_DATA);
  assert.deepEqual(column(variableStart, '?s'), [
    '<urn:a>',
    '<urn:a>',
    '<urn:a>',
    '<urn:b>',
    '<urn:c>',
    '<urn:e>',
  ]);
  const literalSubject = graph([`<urn:a> <urn:p1> "lit" .`, `<urn:a> <urn:p2> <urn:b> .`]);
  const fromLiteral = run('SELECT ?o WHERE { ?s !<urn:p1> ?o }', literalSubject);
  assert.deepEqual(fromLiteral.rows, [{ '?o': '<urn:b>' }]);
  const boundLiteral = run('SELECT ?o WHERE { VALUES ?s { "lit" } ?s !<urn:p1> ?o }', literalSubject);
  assert.deepEqual(boundLiteral.rows, []);
  assert.deepEqual(run('SELECT ?o WHERE { <urn:T> !<urn:p1> ?o }', NEGATED_DATA).rows, []);
  assert.deepEqual(run('SELECT ?s WHERE { <urn:e> !^<urn:p1> ?s }', NEGATED_DATA).rows, []);

  expectError(() => run('SELECT ?o WHERE { <urn:a> (!<urn:zz>)+ ?o }', NEGATED_DATA, 1), 'SPARQL_PATH_BUDGET_EXCEEDED');
  expectParseError('SELECT ?o WHERE { <urn:a> ! ?o }', NEGATED_DATA);
  expectParseError('SELECT ?o WHERE { <urn:a> !() ?o', NEGATED_DATA);
  expectParseError('SELECT ?o WHERE { <urn:a> !^ ?o }', NEGATED_DATA);
  expectParseError('SELECT ?o WHERE { <urn:a> !(<urn:p1>|) ?o }', NEGATED_DATA);
});

test('new SPARQL query forms serialize through the HTTP query endpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-sparql-forms-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const info = await server.listen();
  const base = `http://${info.host}:${info.port}`;
  const call = async (path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };
  try {
    const loaded = await call('/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rs-forms',
      encodingTag: 'nt',
      content: [`<urn:alice> <urn:name> "Alice" .`, `<urn:alice> <urn:age> "30"^^<${XSD}integer> .`].join('\n'),
    });
    assert.equal(loaded.status, 202);
    const queried = async (text: string): Promise<Record<string, unknown>> => {
      const response = await call('/queries', { lang: 'sparql', text });
      assert.equal(response.status, 200, JSON.stringify(response.json));
      return response.json.results as Record<string, unknown>;
    };
    const ask = await queried('ASK { ?s <urn:name> "Alice" }');
    assert.deepEqual(ask.rows, [{ boolean: true }]);
    assert.deepEqual(ask.operators, ['BGP', 'ASK']);
    assert.deepEqual(ask.algebraCoverage, [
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
    const ordered = await queried(
      'SELECT DISTINCT ?n WHERE { ?s !<urn:missing> ?n . FILTER(?n NOT IN ("Bob") || EXISTS { ?s <urn:age> ?a }) } ORDER BY ?n LIMIT 1 OFFSET 1',
    );
    assert.deepEqual(ordered.rows, [{ '?n': 'Alice' }]);
    assert.deepEqual(ordered.operators, [
      'BGP',
      'FILTER',
      'PROPERTY_PATH',
      'NEGATED_PROPERTY_SET',
      'DISTINCT',
      'ORDER_BY',
      'SLICE',
    ]);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('triple lists, language tags and expression edge cases parse and evaluate', () => {
  const listData = graph([
    `<urn:a> <urn:p1> <urn:b> .`,
    `<urn:a> <urn:p1> <urn:c> .`,
    `<urn:a> <urn:p2> <urn:d> .`,
  ]);
  const comma = run('SELECT ?s WHERE { ?s <urn:p1> <urn:b>, <urn:c> }', listData);
  assert.deepEqual(column(comma, '?s'), ['<urn:a>']);
  const semicolons = run('SELECT ?o ?d WHERE { <urn:a> <urn:p1> ?o ;; <urn:p2> ?d ; }', listData);
  assert.deepEqual(semicolons.rows, [
    { '?o': '<urn:b>', '?d': '<urn:d>' },
    { '?o': '<urn:c>', '?d': '<urn:d>' },
  ]);
  const trailingDot = run('SELECT ?o WHERE { <urn:a> <urn:p1> ?o ; . }', listData);
  assert.deepEqual(column(trailingDot, '?o'), ['<urn:b>', '<urn:c>']);

  const tagged = graph([`<urn:a> <urn:label> "Bonjour"@fr .`]);
  assert.deepEqual(run('SELECT ?s WHERE { ?s <urn:label> "Bonjour"@fr }', tagged).rows, [{ '?s': '<urn:a>' }]);
  assert.deepEqual(run('SELECT ?s WHERE { ?s <urn:label> "Bonjour"@en }', tagged).rows, []);

  const lengths = run(
    'SELECT ?v ?len WHERE { VALUES ?v { "abc"@en "abcd"^^<urn:t> "xy" } BIND(STRLEN(?v) AS ?len) }',
  );
  assert.deepEqual(lengths.rows, [
    { '?v': 'abc', '?len': 3 },
    { '?v': 'abcd', '?len': null },
    { '?v': 'xy', '?len': 2 },
  ]);
  const strUnbound = run('SELECT ?x WHERE { BIND(STR(?missing) AS ?x) }');
  assert.deepEqual(strUnbound.rows, [{ '?x': null }]);
  expectParseError('SELECT ?s WHERE { ?s <urn:name> ?n . FILTER(NOT ?s) }');
  expectParseError('SELECT ?s WHERE { ?s <urn:name> ?n . FILTER(REGEX(?s, 1)) }');
});

test('aggregate ORDER BY validates grouped variables across every expression kind', () => {
  const base =
    'SELECT ?k (COUNT(*) AS ?c) WHERE { VALUES (?k ?v) { (1 2) (1 3) (2 4) } } GROUP BY ?k ORDER BY ';
  const expressions: readonly string[] = [
    '1',
    '?k + 1',
    '?k = 1 || ?k != 2 && ?k >= 0',
    '!BOUND(?k)',
    '-?k',
    '+?k',
    'STR(?k)',
    'LANG(STR(?k))',
    'DATATYPE(?k)',
    'STRLEN(STR(?k))',
    'UCASE(STR(?k))',
    'LCASE(STR(?k))',
    'ISIRI(?k)',
    'ISLITERAL(?k)',
    'REGEX(STR(?k), "^[0-9]$")',
    'CONCAT(STR(?k), "x")',
    'COALESCE(?k, 0)',
    'IF(?k = 1, 0, 1)',
    '?k IN (1, 2)',
    'EXISTS { ?k <urn:x> ?y }',
    '?c',
  ];
  for (const expression of expressions) {
    const result = run(`${base}${expression}`);
    assert.equal(result.rows.length, 2, expression);
    assert.deepEqual(
      result.operators.filter((name) => name !== 'BGP'),
      ['VALUES', 'AGGREGATE', 'ORDER_BY'],
      expression,
    );
  }
  const ordered = run(`${base}DESC(?c)`);
  assert.deepEqual(column(ordered, '?k'), [1, 2]);
  expectParseError(`${base}?v`);
});

test('SERVICE failure slices without details surface the named federation error', () => {
  const remote = new Map<string, SparqlRemoteSlice>([
    ['service-1', { ok: false, error: { code: 'E_FEDERATION_UNAVAILABLE', message: 'upstream down' } }],
  ]);
  const error = expectError(
    () => evaluateSparql('SELECT ?s WHERE { SERVICE <urn:x> { ?s ?p ?o } }', [], { maxPathSteps: 10, remote }),
    'E_FEDERATION_UNAVAILABLE',
  );
  assert.equal(error.context?.degraded, false);
  const silent = expectError(
    () =>
      evaluateSparql('SELECT ?s WHERE { SERVICE SILENT <urn:x> { ?s ?p ?o } }', [], {
        maxPathSteps: 10,
        remote,
      }),
    'FEDERATED_SILENT_REJECTED',
  );
  assert.equal(silent.context?.degraded, true);
  const variableEndpoint = expectError(
    () => run('SELECT ?s WHERE { SERVICE ?endpoint { ?s ?p ?o } }'),
    'E_SEMANTIC_UNSUPPORTED',
  );
  assert.equal(variableEndpoint.context?.feature, 'SERVICE_ENDPOINT_VARIABLE');
  expectParseError('SELECT ?s WHERE { SERVICE "urn:x" { ?s ?p ?o } }');
});

test('W3C-derived semantics keep scoping, multiset paths and exact decimal sums', () => {
  const numeric = graph([
    `<urn:s> <urn:v> "5.5"^^<${XSD}decimal> .`,
    `<urn:s> <urn:v> "5.6"^^<${XSD}decimal> .`,
    `<urn:t> <urn:v> "-1.5"^^<${XSD}decimal> .`,
    `<urn:t> <urn:v> "0.25"^^<${XSD}decimal> .`,
  ]);
  const positive = run('SELECT (SUM(?v) AS ?s) WHERE { <urn:s> <urn:v> ?v }', numeric);
  assert.deepEqual(positive.rows, [{ '?s': 11.1 }]);
  const negative = run('SELECT (SUM(?v) AS ?s) WHERE { <urn:t> <urn:v> ?v }', numeric);
  assert.deepEqual(negative.rows, [{ '?s': -1.25 }]);
  const cancelling = run(
    `SELECT (SUM(?v) AS ?s) WHERE { VALUES ?v { "0.5"^^<${XSD}decimal> "-0.5"^^<${XSD}decimal> } }`,
    numeric,
  );
  assert.deepEqual(cancelling.rows, [{ '?s': 0 }]);

  const scopeData = graph([`<urn:s> <urn:p> "2"^^<${XSD}integer> .`]);
  const lateFilter = run(
    'SELECT ?s ?z WHERE { ?s <urn:p> ?o . FILTER(?z = 3) BIND(?o + 1 AS ?z) }',
    scopeData,
  );
  assert.deepEqual(lateFilter.rows, [{ '?s': '<urn:s>', '?z': 3 }]);
  const branchBind = run(
    'SELECT ?z WHERE { <urn:s> <urn:p> ?o . { BIND(1 AS ?z) } UNION { BIND(2 AS ?z) } }',
    scopeData,
  );
  assert.deepEqual(column(branchBind, '?z').sort(), [1, 2]);
  const innerScope = run(
    'SELECT ?s WHERE { BIND(4 AS ?z) { ?s <urn:p> ?v . FILTER(?v = ?z) } }',
    scopeData,
  );
  assert.deepEqual(innerScope.rows, []);

  const paths = graph([`<urn:b> <urn:p> <urn:a> .`]);
  const nullableObject = run('SELECT ?s WHERE { ?s <urn:p>* <urn:a> } ORDER BY ?s', paths);
  assert.deepEqual(column(nullableObject, '?s'), ['<urn:a>', '<urn:b>']);
  const nullableAlt = run('SELECT ?s WHERE { ?s (<urn:p>|<urn:q>?) <urn:a> } ORDER BY ?s', paths);
  assert.deepEqual(column(nullableAlt, '?s'), ['<urn:a>', '<urn:b>']);
  const nullableSeq = run('SELECT ?s WHERE { ?s (<urn:p>?/<urn:q>?) <urn:a> } ORDER BY ?s', paths);
  assert.deepEqual(column(nullableSeq, '?s'), ['<urn:a>', '<urn:b>']);
  const orphanValue = run(
    'SELECT ?v WHERE { VALUES ?v { 1 } ?v <urn:p>? ?v }',
    graph([`<urn:x> <urn:y> <urn:z> .`]),
  );
  assert.deepEqual(orphanValue.rows, []);

  const prefixed = graph([
    `<urn:ex/a.b> <urn:ex/p> <urn:ex/o> .`,
    `<urn:ex/lat%2Dlong> <urn:ex/p> <urn:ex/o> .`,
    `<urn:ex/x..y> <urn:ex/p> <urn:ex/o> .`,
    `<urn:ex/slash/x> <urn:ex/p> <urn:ex/o> .`,
    `<urn:ex/plus+1> <urn:ex/p> <urn:ex/o> .`,
    `<urn:s> <urn:p> <urn:ex/foo> .`,
  ]);
  const pnames: readonly string[] = ['ex:a\\.b', 'ex:lat%2Dlong', 'ex:x..y', 'ex:slash\\/x', 'ex:plus\\+1'];
  for (const pname of pnames) {
    const result = run(`PREFIX ex: <urn:ex/> SELECT ?o WHERE { ${pname} ex:p ?o }`, prefixed);
    assert.deepEqual(column(result, '?o'), ['<urn:ex/o>'], pname);
  }
  const trailingDot = run('PREFIX ex: <urn:ex/> SELECT ?s WHERE { ?s <urn:p> ex:foo. }', prefixed);
  assert.deepEqual(column(trailingDot, '?s'), ['<urn:s>']);
  expectParseError('PREFIX ex: <urn:ex/> SELECT ?s WHERE { ?s ex:p ex:bad\\x }', prefixed);
  expectParseError('PREFIX ex: <urn:ex/> SELECT ?s WHERE { ?s ex:p ex:bad%zz }', prefixed);
  expectParseError('PREFIX ex: <urn:ex/> SELECT ?s WHERE { ?s ex:p ex:bad\\', prefixed);
  expectParseError('PREFIX ex: <urn:ex/> SELECT ?s WHERE { ?s ex:p ex:.foo }', prefixed);
});
