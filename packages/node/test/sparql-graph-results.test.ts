import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import { parseNTriples, RDF_TYPE_IRI } from '@agentix-e/novadb-core-ontology';
import { evaluateSparql } from '@agentix-e/novadb-core-ontology';

const DATA = parseNTriples([
  `<urn:alice> <urn:team> "alpha" .`,
  `<urn:alice> <urn:age> "30"^^<http://www.w3.org/2001/XMLSchema#integer> .`,
  `<urn:alice> <${RDF_TYPE_IRI}> <urn:Person> .`,
  `<urn:bob> <urn:team> "alpha" .`,
  `<urn:bob> <urn:age> "25"^^<http://www.w3.org/2001/XMLSchema#integer> .`,
  `<urn:carol> <urn:team> "beta" .`,
  `<urn:carol> <urn:age> "40"^^<http://www.w3.org/2001/XMLSchema#integer> .`,
  `<urn:alice> <urn:knows> <urn:bob> .`,
  `<urn:bob> <urn:knows> <urn:carol> .`,
].join('\n'));

function run(text: string): ReturnType<typeof evaluateSparql> {
  return evaluateSparql(text, DATA, { maxPathSteps: 100 });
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

test('CONSTRUCT instantiates templates, deduplicates triples and honours solution modifiers', () => {
  const basic = run(
    `CONSTRUCT { ?s <urn:memberOf> ?team . ?s <${RDF_TYPE_IRI}> <urn:Agent> } ` +
      'WHERE { ?s <urn:team> ?team } ORDER BY ?s',
  );
  assert.deepEqual(basic.rows, [
    { subject: '<urn:alice>', predicate: `<${RDF_TYPE_IRI}>`, object: '<urn:Agent>' },
    { subject: '<urn:alice>', predicate: '<urn:memberOf>', object: 'alpha' },
    { subject: '<urn:bob>', predicate: `<${RDF_TYPE_IRI}>`, object: '<urn:Agent>' },
    { subject: '<urn:bob>', predicate: '<urn:memberOf>', object: 'alpha' },
    { subject: '<urn:carol>', predicate: `<${RDF_TYPE_IRI}>`, object: '<urn:Agent>' },
    { subject: '<urn:carol>', predicate: '<urn:memberOf>', object: 'beta' },
  ]);
  assert.deepEqual(basic.operators, ['BGP', 'ORDER_BY', 'CONSTRUCT']);

  const deduped = run(
    'CONSTRUCT { ?s <urn:team> ?team } WHERE { ?s <urn:team> ?team . ?s <urn:age> ?age }',
  );
  assert.equal(deduped.rows.length, 3);

  const sliced = run(
    'CONSTRUCT { ?s <urn:echo> ?age } WHERE { ?s <urn:age> ?age } ORDER BY DESC(?age) LIMIT 2 OFFSET 1',
  );
  assert.deepEqual(sliced.rows, [
    { subject: '<urn:alice>', predicate: '<urn:echo>', object: 30 },
    { subject: '<urn:bob>', predicate: '<urn:echo>', object: 25 },
  ]);
  assert.ok(sliced.operators.includes('SLICE'));

  const variablePredicate = run(
    'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o . FILTER(?p = <urn:team> && ?o = "beta") }',
  );
  assert.deepEqual(variablePredicate.rows, [
    { subject: '<urn:carol>', predicate: '<urn:team>', object: 'beta' },
  ]);

  const constant = run(
    'CONSTRUCT { <urn:summary> <urn:count> "3"^^<http://www.w3.org/2001/XMLSchema#integer> } WHERE {}',
  );
  assert.deepEqual(constant.rows, [
    { subject: '<urn:summary>', predicate: '<urn:count>', object: 3 },
  ]);

  const shorthand = run('CONSTRUCT WHERE { ?s <urn:team> "beta" . ?s a ?kind }');
  assert.deepEqual(shorthand.rows, []);
  const typed = run('CONSTRUCT WHERE { ?s a <urn:Person> }');
  assert.deepEqual(typed.rows, [
    { subject: '<urn:alice>', predicate: `<${RDF_TYPE_IRI}>`, object: '<urn:Person>' },
  ]);
  assert.ok(typed.operators.includes('CONSTRUCT'));
});

test('CONSTRUCT templates support predicate/object lists, blank separators and nested semicolons', () => {
  const listed = run(
    'CONSTRUCT { ?s <urn:team> ?team, ?age ; <urn:age> ?age ;; } ' +
      'WHERE { ?s <urn:team> ?team ; <urn:age> ?age }',
  );
  assert.deepEqual(listed.rows, [
    { subject: '<urn:alice>', predicate: '<urn:age>', object: 30 },
    { subject: '<urn:alice>', predicate: '<urn:team>', object: 30 },
    { subject: '<urn:alice>', predicate: '<urn:team>', object: 'alpha' },
    { subject: '<urn:bob>', predicate: '<urn:age>', object: 25 },
    { subject: '<urn:bob>', predicate: '<urn:team>', object: 25 },
    { subject: '<urn:bob>', predicate: '<urn:team>', object: 'alpha' },
    { subject: '<urn:carol>', predicate: '<urn:age>', object: 40 },
    { subject: '<urn:carol>', predicate: '<urn:team>', object: 40 },
    { subject: '<urn:carol>', predicate: '<urn:team>', object: 'beta' },
  ]);
  const sparseDots = run(
    'CONSTRUCT { ?s <urn:team> ?team . . ?s <urn:age> ?age } WHERE { ?s <urn:team> ?team ; <urn:age> ?age }',
  );
  assert.equal(sparseDots.rows.length, 6);
  const trailingSemicolon = run(
    'CONSTRUCT { ?s <urn:team> ?team ; } WHERE { ?s <urn:team> ?team } LIMIT 1',
  );
  assert.deepEqual(trailingSemicolon.rows, [
    { subject: '<urn:alice>', predicate: '<urn:team>', object: 'alpha' },
  ]);
});

test('CONSTRUCT skips unbound template variables and non-IRI subject or predicate bindings', () => {
  const missing = run(
    'CONSTRUCT { ?s <urn:name> ?name . ?s <urn:always> "x" } WHERE { ?s <urn:team> "beta" . OPTIONAL { ?s <urn:name> ?name } }',
  );
  assert.deepEqual(missing.rows, [
    { subject: '<urn:carol>', predicate: '<urn:always>', object: 'x' },
  ]);

  const literalSubject = run(
    'CONSTRUCT { ?s <urn:echo> ?v } WHERE { VALUES (?s ?v) { ("literal" 1) (<urn:ok> 2) } }',
  );
  assert.deepEqual(literalSubject.rows, [
    { subject: '<urn:ok>', predicate: '<urn:echo>', object: 2 },
  ]);

  const literalPredicate = run(
    'CONSTRUCT { ?s ?p ?o } WHERE { VALUES (?s ?p ?o) { (<urn:ok> "bad" 1) } }',
  );
  assert.deepEqual(literalPredicate.rows, []);
});

test('DESCRIBE returns outgoing triples for IRIs, bound variables and wildcard targets', () => {
  const iri = run('DESCRIBE <urn:alice>');
  assert.deepEqual(iri.rows, [
    { subject: '<urn:alice>', predicate: `<${RDF_TYPE_IRI}>`, object: '<urn:Person>' },
    { subject: '<urn:alice>', predicate: '<urn:age>', object: 30 },
    { subject: '<urn:alice>', predicate: '<urn:knows>', object: '<urn:bob>' },
    { subject: '<urn:alice>', predicate: '<urn:team>', object: 'alpha' },
  ]);
  assert.deepEqual(iri.operators, ['DESCRIBE']);

  const multiple = run('DESCRIBE <urn:bob> <urn:missing>');
  assert.equal(multiple.rows.length, 3);
  assert.ok(multiple.rows.every((row) => row.subject === '<urn:bob>'));

  const byVariable = run('DESCRIBE ?s WHERE { ?s <urn:age> 40 }');
  assert.deepEqual(byVariable.rows, [
    { subject: '<urn:carol>', predicate: '<urn:age>', object: 40 },
    { subject: '<urn:carol>', predicate: '<urn:team>', object: 'beta' },
  ]);

  const wildcard = run('DESCRIBE * WHERE { ?s <urn:knows> ?o }');
  assert.deepEqual(wildcard.rows.map((row) => row.subject), [
    '<urn:alice>',
    '<urn:alice>',
    '<urn:alice>',
    '<urn:alice>',
    '<urn:bob>',
    '<urn:bob>',
    '<urn:bob>',
    '<urn:carol>',
    '<urn:carol>',
  ]);
  const limited = run('DESCRIBE * WHERE { ?s <urn:team> ?team } ORDER BY ?s LIMIT 1');
  assert.deepEqual(limited.rows.map((row) => row.subject), [
    '<urn:alice>',
    '<urn:alice>',
    '<urn:alice>',
    '<urn:alice>',
  ]);
  const skipped = run('DESCRIBE * WHERE { ?s <urn:team> ?team } ORDER BY ?s LIMIT 1 OFFSET 1');
  assert.deepEqual(skipped.rows.map((row) => row.subject), ['<urn:bob>', '<urn:bob>', '<urn:bob>']);

  const emptyVariable = run('DESCRIBE ?s');
  assert.deepEqual(emptyVariable.rows, []);

  const noMatch = run('DESCRIBE ?s WHERE { ?s <urn:age> 99 }');
  assert.deepEqual(noMatch.rows, []);
});

test('CONSTRUCT and DESCRIBE reject malformed graph queries with named parse errors', () => {
  const malformed = [
    'CONSTRUCT { ?s <urn:p> ?o',
    'CONSTRUCT { } WHERE { ?s ?p ?o }',
    'CONSTRUCT { . } WHERE { ?s ?p ?o }',
    'CONSTRUCT { ?s <urn:p> ?o } WHERE',
    'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o } LIMIT 1 LIMIT 2',
    'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o } OFFSET 1 OFFSET 2',
    'CONSTRUCT { ?s <urn:p>/<urn:q> ?o } WHERE { ?s ?p ?o }',
    'CONSTRUCT { ?s "bad" ?o } WHERE {}',
    'CONSTRUCT { . ?s ?p ?o } WHERE {}',
    'CONSTRUCT { ?s <urn:p> "unterminated } WHERE { ?s ?p ?o }',
    'DESCRIBE',
    'DESCRIBE WHERE { ?s ?p ?o }',
    'DESCRIBE <urn:alice> LIMIT 1 LIMIT 2',
    'DESCRIBE <urn:alice> OFFSET 1 OFFSET 2',
    'DESCRIBE <urn:alice> ORDER BY',
    'DESCRIBE ?s WHERE { ?s <urn:p> ?o } VALUES ?s { <urn:a> }',
  ];
  for (const text of malformed) parseError(text);
});

test('CONSTRUCT and DESCRIBE stream through the HTTP query endpoint with graph coverage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-sparql-graph-'));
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
        ruleSetId: 'rs-graph',
        encodingTag: 'nt',
        content: [
          `<urn:alice> <urn:team> "alpha" .`,
          `<urn:alice> <urn:age> "30"^^<http://www.w3.org/2001/XMLSchema#integer> .`,
          `<urn:bob> <urn:team> "beta" .`,
        ].join('\n'),
      }),
    });
    assert.equal(loaded.status, 202);

    const construct = await fetch(`${base}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lang: 'sparql',
        ruleSetId: 'rs-graph',
        text: 'CONSTRUCT { ?s <urn:memberOf> ?team } WHERE { ?s <urn:team> ?team } ORDER BY ?s',
      }),
    });
    assert.equal(construct.status, 200);
    const body = (await construct.json()) as { results: Record<string, unknown> };
    assert.deepEqual(body.results.rows, [
      { subject: '<urn:alice>', predicate: '<urn:memberOf>', object: 'alpha' },
      { subject: '<urn:bob>', predicate: '<urn:memberOf>', object: 'beta' },
    ]);
    const coverage = body.results.algebraCoverage as string[];
    assert.equal(coverage.length, 26);
    assert.ok(coverage.includes('CONSTRUCT'));
    assert.ok(coverage.includes('DESCRIBE'));

    const describe = await fetch(`${base}/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lang: 'sparql',
        ruleSetId: 'rs-graph',
        text: 'DESCRIBE <urn:alice> LIMIT 1',
      }),
    });
    assert.equal(describe.status, 200);
    const described = (await describe.json()) as { results: Record<string, unknown> };
    assert.equal((described.results.rows as unknown[]).length, 2);
    assert.ok((described.results.operators as string[]).includes('DESCRIBE'));
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
