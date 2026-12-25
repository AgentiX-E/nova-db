import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  SERVICE_PUSHDOWN_MAX_CHUNKS,
  SERVICE_PUSHDOWN_MAX_ROWS,
  SERVICE_PUSHDOWN_MAX_SEED_ROWS,
  applyServiceSeedChunks,
  applyServiceSeeds,
  evaluateSparql,
  parseNTriples,
  parseTrig,
  serializeTerm,
  type RdfTerm,
  type RdfTriple,
  type SparqlServiceSeed,
} from '../src/ontology/index.ts';
import { collectQueryServiceSeeds, type QueryEnvironment } from '../src/store/query.ts';

function iri(value: string): RdfTerm {
  return { kind: 'iri', iri: value };
}

function triple(subject: string, predicate: string, object: string): RdfTriple {
  return { subject: { kind: 'iri', iri: subject }, predicate, object: iri(object) };
}

function environment(
  defaultTriples: readonly RdfTriple[],
  namedGraphs: ReadonlyMap<string, readonly RdfTriple[]> = new Map(),
): QueryEnvironment {
  return {
    lsn: 4,
    epoch: 'e0',
    defaultPageSize: 100,
    maxPageSize: 1000,
    rowsOf: () => [],
    hasManifest: () => false,
    ontologiesOf: () => defaultTriples,
    namedGraphsOf: () => namedGraphs,
    ontologyOf: () => undefined,
  };
}

function seedsFor(
  text: string,
  defaultTriples: readonly RdfTriple[] = [],
  namedGraphs: ReadonlyMap<string, readonly RdfTriple[]> = new Map(),
): readonly SparqlServiceSeed[] {
  return [...collectQueryServiceSeeds({ lang: 'sparql', text }, environment(defaultTriples, namedGraphs)).values()];
}

interface UnitSeedCall {
  readonly key: string;
  readonly endpointIri: string | null;
  readonly seeds: readonly SparqlServiceSeed[];
}

function unitSeeds(
  text: string,
  triples: readonly RdfTriple[] = [],
  namedGraphs?: ReadonlyMap<string, readonly RdfTriple[]>,
): UnitSeedCall[] {
  const calls: { key: string; endpointIri: string | null; seeds: SparqlServiceSeed[] }[] = [];
  evaluateSparql(text, triples, {
    maxPathSteps: 64,
    ...(namedGraphs === undefined ? {} : { namedGraphs }),
    seedServices: (key, seed, endpointIri) => {
      const existing = calls.find(
        (entry) => entry.key === key && entry.endpointIri === endpointIri,
      );
      if (existing === undefined) calls.push({ key, endpointIri, seeds: [seed] });
      else existing.seeds.push(seed);
    },
  });
  return calls;
}

test('applyServiceSeeds appends a deterministic trailing VALUES clause', () => {
  const base = 'SELECT * WHERE { ?s <urn:p> ?o }';
  assert.equal(applyServiceSeeds(base, undefined), base);
  assert.equal(applyServiceSeeds(base, { variables: [], rows: [] }), base);
  assert.equal(applyServiceSeeds(base, { variables: ['s'], rows: [] }), base);
  const literal: RdfTerm = { kind: 'literal', value: 'x"y', datatype: null, language: null };
  assert.equal(
    applyServiceSeeds(base, { variables: ['s', 'o'], rows: [[iri('urn:a'), literal]] }),
    `${base}\nVALUES (?s ?o) { (<urn:a> ${serializeTerm(literal)}) }`,
  );
});

test('certain variable analysis covers triples, VALUES, GRAPH, UNION and subqueries', () => {
  // Plain triple left side binds ?s for the inner group's ?s ?r.
  const plain = unitSeeds(
    'SELECT * WHERE { ?s <urn:p> ?o . SERVICE <urn:ep> { ?s <urn:q> ?r } }',
    [triple('urn:a', 'urn:p', 'urn:b'), triple('urn:a', 'urn:p', 'urn:c')],
  );
  assert.equal(plain.length, 1);
  assert.deepEqual(plain[0]!.seeds[0]!.variables, ['s']);
  assert.deepEqual(plain[0]!.seeds[0]!.rows, [[iri('urn:a')]]);

  // VALUES: fully bound columns are pushed; an UNDEF column is not.
  const values = unitSeeds(
    'SELECT * WHERE { VALUES (?a ?b ?c) { (<urn:x> <urn:y> UNDEF) } SERVICE <urn:ep> { ?a ?b ?c } }',
  );
  assert.deepEqual(values[0]!.seeds[0]!.variables, ['a', 'b']);
  assert.deepEqual(values[0]!.seeds[0]!.rows, [[iri('urn:x'), iri('urn:y')]]);

  const allBound = unitSeeds(
    'SELECT * WHERE { VALUES (?a ?b) { (<urn:x> <urn:y>) } SERVICE <urn:ep> { ?a ?b ?d } }',
  );
  assert.deepEqual(allBound[0]!.seeds[0]!.variables, ['a', 'b']);

  // GRAPH binds the graph variable in every solution.
  const trig = parseTrig('<urn:g> { <urn:a> <urn:p> <urn:b> . }');
  const graph = unitSeeds(
    'SELECT * WHERE { GRAPH ?g { ?s <urn:p> ?o } SERVICE <urn:ep> { ?g ?s ?o } }',
    trig.defaultGraph,
    trig.namedGraphs,
  );
  assert.deepEqual(graph[0]!.seeds[0]!.variables, ['g', 'o', 's']);
  assert.deepEqual(graph[0]!.seeds[0]!.rows, [[iri('urn:g'), iri('urn:b'), iri('urn:a')]]);

  // UNION only guarantees variables present in every branch.
  const union = unitSeeds(
    'SELECT * WHERE { { ?a <urn:p> ?b } UNION { ?a <urn:q> ?c } SERVICE <urn:ep> { ?a ?b ?c } }',
    [triple('urn:a', 'urn:p', 'urn:b'), triple('urn:a', 'urn:q', 'urn:c'), triple('urn:z', 'urn:p', 'urn:y')],
  );
  assert.deepEqual(union[0]!.seeds[0]!.variables, ['a']);
  assert.deepEqual(union[0]!.seeds[0]!.rows, [[iri('urn:a')], [iri('urn:z')]]);

  // Constant terms bind no variable; nested groups and fixed GRAPH blocks still expose their variables.
  const constantSubject = unitSeeds(
    'SELECT * WHERE { <urn:a> <urn:p> ?o . SERVICE <urn:ep> { ?o <urn:q> ?r } }',
    [triple('urn:a', 'urn:p', 'urn:b')],
  );
  assert.deepEqual(constantSubject[0]!.seeds[0]!.variables, ['o']);
  const constantObject = unitSeeds(
    'SELECT * WHERE { ?s <urn:p> <urn:b> . SERVICE <urn:ep> { ?s <urn:q> ?r } }',
    [triple('urn:a', 'urn:p', 'urn:b')],
  );
  assert.deepEqual(constantObject[0]!.seeds[0]!.variables, ['s']);
  const nestedGroup = unitSeeds(
    'SELECT * WHERE { { ?s <urn:p> ?o } SERVICE <urn:ep> { ?s <urn:q> ?r } }',
    [triple('urn:a', 'urn:p', 'urn:b')],
  );
  assert.deepEqual(nestedGroup[0]!.seeds[0]!.variables, ['s']);
  const fixedGraph = unitSeeds(
    'SELECT * WHERE { GRAPH <urn:g> { ?s <urn:p> ?o } SERVICE <urn:ep> { ?s <urn:q> ?o } }',
    trig.defaultGraph,
    trig.namedGraphs,
  );
  assert.deepEqual(fixedGraph[0]!.seeds[0]!.variables, ['o', 's']);

  // Subquery projections: plain variables keep certainty, expression aliases do not.
  const projected = unitSeeds(
    'SELECT * WHERE { { SELECT ?x WHERE { ?x <urn:p> ?y } } SERVICE <urn:ep> { ?x <urn:q> ?z } }',
    [triple('urn:a', 'urn:p', 'urn:b')],
  );
  assert.deepEqual(projected[0]!.seeds[0]!.variables, ['x']);

  const starProjected = unitSeeds(
    'SELECT * WHERE { { SELECT * WHERE { ?x <urn:p> ?y } } SERVICE <urn:ep> { ?x ?y ?z } }',
    [triple('urn:a', 'urn:p', 'urn:b')],
  );
  assert.deepEqual(starProjected[0]!.seeds[0]!.variables, ['x', 'y']);

  const aliased = unitSeeds(
    'SELECT * WHERE { { SELECT (?x AS ?y) WHERE { ?x <urn:p> ?z } } SERVICE <urn:ep> { ?x ?y ?w } }',
    [triple('urn:a', 'urn:p', 'urn:b')],
  );
  assert.deepEqual(aliased[0]!.seeds[0]!.variables, ['y']);

  const optionalInner = unitSeeds(
    'SELECT * WHERE { { SELECT ?x WHERE { OPTIONAL { ?x <urn:p> ?y } } } SERVICE <urn:ep> { ?x ?y ?w } }',
    [triple('urn:a', 'urn:p', 'urn:b')],
  );
  assert.deepEqual(optionalInner[0]!.seeds[0]!.variables, ['x']);
});

test('applyServiceSeedChunks splits large seeds into bounded deterministic chunks', () => {
  const base = 'SELECT * WHERE { ?s <urn:p> ?o }';
  assert.deepEqual(applyServiceSeedChunks(base, undefined), [base]);
  assert.deepEqual(applyServiceSeedChunks(base, { variables: ['s'], rows: [] }), [base]);

  const rows: RdfTerm[][] = Array.from({ length: SERVICE_PUSHDOWN_MAX_SEED_ROWS }, (_, index) => [
    iri(`urn:s${String(index).padStart(3, '0')}`),
  ]);
  const chunks = applyServiceSeedChunks(base, { variables: ['s'], rows });
  assert.equal(chunks.length, SERVICE_PUSHDOWN_MAX_CHUNKS);
  const pushed = chunks.map((chunk) => readPushedValues(chunk)!);
  assert.deepEqual(pushed.map((entry) => entry.tuples.length), Array.from({ length: SERVICE_PUSHDOWN_MAX_CHUNKS }, () => SERVICE_PUSHDOWN_MAX_ROWS));
  assert.deepEqual(pushed[0]!.tuples[0], ['<urn:s000>']);
  assert.deepEqual(pushed.at(-1)!.tuples.at(-1), ['<urn:s511>']);
  assert.equal(chunks.every((chunk) => readPushedValues(chunk)!.variables[0] === 's'), true);
});

test('join reordering runs local triples and VALUES ahead of adjacent SERVICE clauses', () => {
  const data = [triple('urn:a', 'urn:p', 'urn:b')];
  const serviceFirst = unitSeeds(
    'SELECT * WHERE { SERVICE <urn:ep> { ?s <urn:q> ?r } ?s <urn:p> ?o }',
    data,
  );
  assert.equal(serviceFirst.length, 1);
  assert.deepEqual(serviceFirst[0]!.seeds[0]!.variables, ['s']);
  assert.deepEqual(serviceFirst[0]!.seeds[0]!.rows, [[iri('urn:a')]]);

  const valuesAfter = unitSeeds(
    'SELECT * WHERE { SERVICE <urn:ep> { ?s <urn:q> ?r } VALUES ?s { <urn:x> } }',
  );
  assert.equal(valuesAfter.length, 1);
  assert.deepEqual(valuesAfter[0]!.seeds[0]!.rows, [[iri('urn:x')]]);

  // Order-sensitive operators stay barriers: a SERVICE never moves across them.
  assert.deepEqual(
    unitSeeds(
      'SELECT * WHERE { SERVICE <urn:ep> { ?s <urn:q> ?r } BIND(?r AS ?label) ?s <urn:p> ?o }',
      data,
    ),
    [],
  );
  assert.deepEqual(
    unitSeeds(
      'SELECT * WHERE { SERVICE <urn:ep> { ?s <urn:q> ?r } OPTIONAL { ?s <urn:p> ?o } }',
      data,
    ),
    [],
  );

  // Adjacent service clauses keep their relative order after the local triple.
  const pair = unitSeeds(
    'SELECT * WHERE { SERVICE <urn:ep1> { ?s <urn:q> ?r } SERVICE <urn:ep2> { ?s <urn:z> ?w } ?s <urn:p> ?o }',
    data,
  );
  assert.equal(pair.length, 2);
  assert.deepEqual(pair.map((call) => call.key), ['service-1', 'service-2']);
  assert.deepEqual(pair[0]!.seeds[0]!.rows, [[iri('urn:a')]]);
});

test('certainty excludes OPTIONAL, BIND and MINUS bindings and skips empty or blank-node seeds', () => {
  const mixed = unitSeeds(
    [
      'SELECT * WHERE {',
      '  ?s <urn:p> ?o .',
      '  OPTIONAL { ?s <urn:opt> ?x }',
      '  BIND(?o AS ?b)',
      '  MINUS { ?s <urn:bad> ?m }',
      '  FILTER(BOUND(?s))',
      '  SERVICE <urn:ep> { ?b ?x ?m . ?s <urn:r> ?o }',
      '}',
    ].join('\n'),
    [triple('urn:a', 'urn:p', 'urn:b')],
  );
  assert.deepEqual(mixed[0]!.seeds[0]!.variables, ['b', 'o', 's']);
  assert.deepEqual(mixed[0]!.seeds[0]!.rows, [[iri('urn:b'), iri('urn:b'), iri('urn:a')]]);

  // No variable in scope of the inner group.
  assert.deepEqual(
    unitSeeds(
      'SELECT * WHERE { ?s <urn:p> ?o . SERVICE <urn:ep> { <urn:a> <urn:b> <urn:c> } }',
      [triple('urn:a', 'urn:p', 'urn:b')],
    ),
    [],
  );

  // SERVICE first: the left side is only the empty binding.
  assert.deepEqual(unitSeeds('SELECT * WHERE { SERVICE <urn:ep> { ?s <urn:q> ?r } }'), []);

  // A variable SERVICE endpoint is reported per bound endpoint IRI, seeded only from
  // the left solutions that bind that IRI.
  const variable = unitSeeds(
    'SELECT * WHERE { VALUES ?ep { <urn:ep> } ?s <urn:p> ?o . SERVICE ?ep { ?s <urn:q> ?r } }',
    [triple('urn:a', 'urn:p', 'urn:b')],
  );
  assert.equal(variable.length, 1);
  assert.equal(variable[0]!.endpointIri, 'urn:ep');

  // Empty left side and empty VALUES table.
  assert.deepEqual(
    unitSeeds('SELECT * WHERE { ?s <urn:none> ?o . SERVICE <urn:ep> { ?s <urn:q> ?r } }', [triple('urn:a', 'urn:p', 'urn:b')]),
    [],
  );
  assert.deepEqual(unitSeeds('SELECT * WHERE { VALUES ?z { } SERVICE <urn:ep> { ?z ?x ?y } }'), []);

  // A blank-node binding is not pushable.
  const blank = parseNTriples('<urn:a> <urn:link> _:b1 .\n');
  assert.deepEqual(
    unitSeeds('SELECT * WHERE { ?s <urn:link> ?o . SERVICE <urn:ep> { ?o <urn:q> ?r } }', blank),
    [],
  );

  // More than SERVICE_PUSHDOWN_MAX_ROWS tuples stay pushable as several chunks;
  // only a set above SERVICE_PUSHDOWN_MAX_SEED_ROWS disables the pushdown.
  const many = Array.from({ length: SERVICE_PUSHDOWN_MAX_ROWS + 1 }, (_, index) =>
    triple(`urn:s${String(index).padStart(3, '0')}`, 'urn:p', 'urn:o'),
  );
  const chunked = unitSeeds('SELECT * WHERE { ?s <urn:p> ?o . SERVICE <urn:ep> { ?s <urn:q> ?r } }', many);
  assert.equal(chunked.length, 1);
  assert.deepEqual(chunked[0]!.seeds[0]!.variables, ['s']);
  assert.equal(chunked[0]!.seeds[0]!.rows.length, SERVICE_PUSHDOWN_MAX_ROWS + 1);
  const tooMany = Array.from({ length: SERVICE_PUSHDOWN_MAX_SEED_ROWS + 1 }, (_, index) =>
    triple(`urn:s${String(index).padStart(3, '0')}`, 'urn:p', 'urn:o'),
  );
  assert.deepEqual(unitSeeds('SELECT * WHERE { ?s <urn:p> ?o . SERVICE <urn:ep> { ?s <urn:q> ?r } }', tooMany), []);
});

test('collectQueryServiceSeeds merges repeated service evaluations across named graphs', () => {
  const merged = parseTrig(
    [
      '<urn:g1> { <urn:a> <urn:p> <urn:x> . }',
      '<urn:g2> { <urn:b> <urn:p> <urn:y> . }',
    ].join('\n'),
  );
  const mergedSeeds = seedsFor(
    'SELECT * WHERE { GRAPH ?g { ?s <urn:p> ?x } SERVICE <urn:ep> { ?s <urn:q> ?x } }',
    merged.defaultGraph,
    merged.namedGraphs,
  );
  assert.equal(mergedSeeds.length, 1);
  assert.deepEqual(mergedSeeds[0]!.variables, ['s', 'x']);
  assert.deepEqual(mergedSeeds[0]!.rows, [
    [iri('urn:a'), iri('urn:x')],
    [iri('urn:b'), iri('urn:y')],
  ]);

  // Identical tuples across graphs are deduplicated.
  const repeated = parseTrig(
    ['<urn:g1> { <urn:a> <urn:p> <urn:x> . }', '<urn:g2> { <urn:a> <urn:p> <urn:x> . }'].join('\n'),
  );
  const repeatedSeeds = seedsFor(
    'SELECT * WHERE { GRAPH ?g { ?s <urn:p> ?x } SERVICE <urn:ep> { ?s <urn:q> ?x } }',
    repeated.defaultGraph,
    repeated.namedGraphs,
  );
  assert.deepEqual(repeatedSeeds[0]!.rows, [[iri('urn:a'), iri('urn:x')]]);

  // Different variable sets disable pushdown for the clause.
  const mismatch = parseTrig(
    [
      '<urn:g1> { <urn:a> <urn:p> <urn:x> . }',
      '<urn:g2> { <urn:b> <urn:q> <urn:y> . }',
      '<urn:g3> { <urn:c> <urn:p> <urn:z> . }',
    ].join('\n'),
  );
  const mismatchSeeds = seedsFor(
    'SELECT * WHERE { GRAPH ?g { { ?s <urn:p> ?x } UNION { ?s <urn:q> ?y } SERVICE <urn:ep> { ?x <urn:r> ?y } } }',
    mismatch.defaultGraph,
    mismatch.namedGraphs,
  );
  assert.deepEqual(mismatchSeeds, []);

  // Union across evaluations exceeding the seed cap disables pushdown.
  const rowsPerGraph = SERVICE_PUSHDOWN_MAX_SEED_ROWS / 2 + 1;
  const half = (prefix: string): string =>
    Array.from({ length: rowsPerGraph }, (_, index) =>
      `<urn:${prefix}${String(index).padStart(3, '0')}> <urn:p> <urn:x> .`,
    ).join(' ');
  const capped = parseTrig([`<urn:g1> { ${half('a')} }`, `<urn:g2> { ${half('b')} }`].join('\n'));
  const cappedSeeds = seedsFor(
    'SELECT * WHERE { GRAPH ?g { ?s <urn:p> ?x } SERVICE <urn:ep> { ?s <urn:q> ?x } }',
    capped.defaultGraph,
    capped.namedGraphs,
  );
  assert.deepEqual(cappedSeeds, []);
});

test('collectQueryServiceSeeds ignores non-SPARQL requests', () => {
  assert.deepEqual([...collectQueryServiceSeeds(null, environment([])).values()], []);
  assert.deepEqual([...collectQueryServiceSeeds({ lang: 'sql', text: 'SELECT * FROM t' }, environment([])).values()], []);
  assert.deepEqual([...collectQueryServiceSeeds({ lang: 'sparql' }, environment([])).values()], []);
});

test('variable SERVICE endpoints are seeded per bound endpoint IRI', () => {
  const data = [
    triple('urn:a', 'urn:endpoint', 'urn:ep1'),
    triple('urn:b', 'urn:endpoint', 'urn:ep1'),
    triple('urn:c', 'urn:endpoint', 'urn:ep2'),
    triple('urn:d', 'urn:endpoint', 'urn:ep3'),
  ];
  const seeded = unitSeeds(
    'SELECT * WHERE { ?s <urn:endpoint> ?ep . SERVICE ?ep { ?s <urn:q> ?r } }',
    data,
  );
  assert.equal(seeded.length, 3);
  assert.deepEqual(
    seeded.map((call) => [call.endpointIri, call.seeds[0]!.variables, call.seeds[0]!.rows]),
    [
      ['urn:ep1', ['s'], [[iri('urn:a')], [iri('urn:b')]]],
      ['urn:ep2', ['s'], [[iri('urn:c')]]],
      ['urn:ep3', ['s'], [[iri('urn:d')]]],
    ],
  );

  // Solutions with an unbound or non-IRI endpoint never produce a seed; optional
  // variables stay out of the pushed columns.
  const mixed = unitSeeds(
    [
      'SELECT * WHERE {',
      '  ?s <urn:endpoint> ?ep .',
      '  OPTIONAL { ?s <urn:maybe> ?m }',
      '  SERVICE ?ep { ?s <urn:q> ?m }',
      '}',
    ].join('\n'),
    [
      triple('urn:a', 'urn:endpoint', 'urn:ep1'),
      triple('urn:b', 'urn:endpoint', 'urn:ep1'),
      triple('urn:b', 'urn:maybe', 'urn:ep2'),
      { subject: { kind: 'iri', iri: 'urn:c' }, predicate: 'urn:endpoint', object: { kind: 'literal', value: 'ep2', datatype: null, language: null } },
    ],
  );
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0]!.endpointIri, 'urn:ep1');
  assert.deepEqual(mixed[0]!.seeds[0]!.variables, ['s']);
  assert.deepEqual(mixed[0]!.seeds[0]!.rows, [[iri('urn:a')], [iri('urn:b')]]);

  // No shared certainly-bound variable: the clause is not seeded.
  assert.deepEqual(
    unitSeeds(
      'SELECT * WHERE { ?s <urn:endpoint> ?ep . SERVICE ?ep { <urn:a> <urn:b> <urn:c> } }',
      [triple('urn:a', 'urn:endpoint', 'urn:ep1')],
    ),
    [],
  );

  // Per-endpoint seed cap: a bucket above SERVICE_PUSHDOWN_MAX_ROWS still
  // chunks, and only a bucket above SERVICE_PUSHDOWN_MAX_SEED_ROWS loses its seed.
  const many = Array.from({ length: SERVICE_PUSHDOWN_MAX_ROWS + 1 }, (_, index) =>
    triple(`urn:s${String(index).padStart(3, '0')}`, 'urn:endpoint', 'urn:ep1'),
  );
  const chunked = unitSeeds(
    'SELECT * WHERE { ?s <urn:endpoint> ?ep . SERVICE ?ep { ?s <urn:q> ?r } }',
    [...many, triple('urn:other', 'urn:endpoint', 'urn:ep2')],
  );
  assert.equal(chunked.length, 2);
  const chunkedByEndpoint = new Map(chunked.map((call) => [call.endpointIri, call.seeds[0]!]));
  assert.equal(chunkedByEndpoint.get('urn:ep1')!.rows.length, SERVICE_PUSHDOWN_MAX_ROWS + 1);
  assert.deepEqual(chunkedByEndpoint.get('urn:ep2')!.rows, [[iri('urn:other')]]);
  const tooMany = Array.from({ length: SERVICE_PUSHDOWN_MAX_SEED_ROWS + 1 }, (_, index) =>
    triple(`urn:s${String(index).padStart(3, '0')}`, 'urn:endpoint', 'urn:ep1'),
  );
  const capped = unitSeeds(
    'SELECT * WHERE { ?s <urn:endpoint> ?ep . SERVICE ?ep { ?s <urn:q> ?r } }',
    [...tooMany, triple('urn:other', 'urn:endpoint', 'urn:ep2')],
  );
  assert.equal(capped.length, 1);
  assert.equal(capped[0]!.endpointIri, 'urn:ep2');
  assert.deepEqual(capped[0]!.seeds[0]!.rows, [[iri('urn:other')]]);
});

test('collectQueryServiceSeeds keys variable endpoint seeds by request key and endpoint IRI', () => {
  const merged = parseTrig(
    [
      '<urn:g1> { <urn:a> <urn:p> <urn:ep1> . <urn:c> <urn:p> <urn:ep2> . }',
      '<urn:g2> { <urn:b> <urn:p> <urn:ep1> . }',
    ].join('\n'),
  );
  const seeds = collectQueryServiceSeeds(
    {
      lang: 'sparql',
      text: 'SELECT * WHERE { GRAPH ?g { ?s <urn:p> ?ep } SERVICE ?ep { ?s <urn:q> ?r } }',
    },
    environment(merged.defaultGraph, merged.namedGraphs),
  );
  assert.equal(seeds.size, 2);
  const entries = [...seeds.entries()].map(([key, seed]) => [key, seed.variables, seed.rows]);
  assert.deepEqual(entries, [
    ['service-1\u0000urn:ep1', ['s'], [[iri('urn:a')], [iri('urn:b')]]],
    ['service-1\u0000urn:ep2', ['s'], [[iri('urn:c')]]],
  ]);

  // Disagreeing variable sets across graph evaluations disable only that endpoint slice.
  const mismatch = parseTrig(
    [
      '<urn:g1> { <urn:a> <urn:p> <urn:x> . }',
      '<urn:g2> { <urn:b> <urn:q> <urn:y> . }',
      '<urn:g3> { <urn:c> <urn:p> <urn:z> . }',
    ].join('\n'),
  );
  const mismatchSeeds = collectQueryServiceSeeds(
    {
      lang: 'sparql',
      text: [
        'SELECT * WHERE {',
        '  VALUES (?ep ?g) { (<urn:ep1> <urn:g1>) (<urn:ep1> <urn:g2>) (<urn:ep2> <urn:g3>) }',
        '  GRAPH ?g { { ?s <urn:p> ?x } UNION { ?s <urn:q> ?y } }',
        '  SERVICE ?ep { ?x <urn:r> ?y }',
        '}',
      ].join('\n'),
    },
    environment(mismatch.defaultGraph, mismatch.namedGraphs),
  );
  assert.deepEqual(
    [...mismatchSeeds.entries()].map(([key, seed]) => [key, seed.variables, seed.rows]),
    [['service-1\u0000urn:ep2', ['x'], [[iri('urn:z')]]]],
  );
});

interface RemoteRow {
  readonly terms: Readonly<Record<string, RdfTerm>>;
  readonly json: Readonly<Record<string, unknown>>;
}

interface RemoteRequest {
  readonly body: string;
}

interface RemoteServer {
  readonly url: string;
  readonly requests: RemoteRequest[];
  readonly servedRows: { count: number }[];
  close(): Promise<void>;
}

function termToRemoteJson(term: RdfTerm): Record<string, unknown> {
  if (term.kind === 'iri') return { type: 'uri', value: term.iri };
  if (term.kind === 'literal') {
    const out: Record<string, unknown> = { type: 'literal', value: term.value };
    if (term.language !== null) out['xml:lang'] = term.language;
    if (term.datatype !== null) out.datatype = term.datatype;
    return out;
  }
  return { type: 'bnode', value: term.label };
}

function splitTerms(text: string): string[] {
  const terms: string[] = [];
  let index = 0;
  while (index < text.length) {
    while (text[index] === ' ') index += 1;
    if (index >= text.length) break;
    if (text[index] === '<') {
      const end = text.indexOf('>', index);
      terms.push(text.slice(index, end + 1));
      index = end + 1;
    } else if (text[index] === '"') {
      let cursor = index + 1;
      while (cursor < text.length) {
        if (text[cursor] === '\\') {
          cursor += 2;
          continue;
        }
        if (text[cursor] === '"') {
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      while (cursor < text.length && text[cursor] !== ' ') cursor += 1;
      terms.push(text.slice(index, cursor));
      index = cursor;
    } else {
      throw new Error(`unexpected term in VALUES: ${text.slice(index)}`);
    }
  }
  return terms;
}

function readPushedValues(body: string): { variables: string[]; tuples: string[][] } | null {
  const matched = /\nVALUES \(([^)]+)\) \{ (.*) \}$/s.exec(body);
  if (matched === null) return null;
  const variables = matched[1]!.split(/\s+/).map((name) => name.replace(/^\?/, ''));
  const tuples: string[][] = [];
  for (const row of matched[2]!.matchAll(/\(([^()]*)\)/g)) tuples.push(splitTerms(row[1]!.trim()));
  return { variables, tuples };
}

function remoteRow(values: Readonly<Record<string, RdfTerm>>): RemoteRow {
  const json: Record<string, unknown> = {};
  for (const [name, term] of Object.entries(values)) json[name] = termToRemoteJson(term);
  return { terms: values, json };
}

async function startRemote(
  rows: readonly RemoteRow[],
  etagFor: (index: number) => string = () => '"pushdown-1"',
): Promise<RemoteServer> {
  const requests: RemoteRequest[] = [];
  const servedRows: { count: number }[] = [];
  const server: Server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ body });
      const pushed = readPushedValues(body);
      const filtered = pushed === null
        ? [...rows]
        : rows.filter((row) =>
            pushed.tuples.some((tuple) =>
              pushed.variables.every((name, column) => {
                const term = row.terms[name];
                return term !== undefined && serializeTerm(term) === tuple[column];
              }),
            ),
          );
      servedRows.push({ count: filtered.length });
      const vars = [...new Set(filtered.flatMap((row) => Object.keys(row.terms)))].sort();
      response.setHeader('etag', etagFor(requests.length - 1));
      response.writeHead(200, { 'content-type': 'application/sparql-results+json' });
      response.end(
        JSON.stringify({
          head: { vars },
          results: { bindings: filtered.map((row) => row.json) },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    servedRows,
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  readonly dir: string;
  close(): Promise<void>;
}

async function start(federation: Record<string, unknown>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-pushdown-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    federation,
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

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null };
}

const LOCAL_GRAPH = [
  '<urn:alice> <urn:name> "Alice" .',
  '<urn:alice> <urn:name> "Alice Two" .',
  '<urn:bob> <urn:name> "Bob" .',
  '<urn:carol> <urn:name> "Carol" .',
  '<urn:carol> <urn:maybe> <urn:m> .',
].join('\n');

const REMOTE_ROWS: readonly RemoteRow[] = [
  remoteRow({ s: iri('urn:alice'), rn: { kind: 'literal', value: 'Remote Alice', datatype: null, language: null } }),
  remoteRow({ s: iri('urn:bob'), rn: { kind: 'literal', value: '7', datatype: 'http://www.w3.org/2001/XMLSchema#integer', language: null } }),
  remoteRow({ s: iri('urn:carol'), rn: { kind: 'literal', value: 'Ciao', datatype: null, language: 'it' } }),
  remoteRow({ s: iri('urn:dave'), rn: { kind: 'literal', value: 'Remote Dave', datatype: null, language: null } }),
];

async function loadLocal(ts: TestServer): Promise<void> {
  const result = await call(ts.base, 'POST', '/jobs', {
    kind: 'ONTOLOGY_LOAD',
    ruleSetId: 'rs-p',
    encodingTag: 'nt',
    content: LOCAL_GRAPH,
  });
  assert.equal(result.status, 202, JSON.stringify(result.json));
}

async function sparql(ts: TestServer, text: string): Promise<{ status: number; json: Record<string, unknown> | null }> {
  return call(ts.base, 'POST', '/queries', { lang: 'sparql', text, ruleSetId: 'rs-p' });
}

test('SERVICE binding pushdown filters remote rows with identical query results', async () => {
  const remote = await startRemote(REMOTE_ROWS);
  const ts = await start({ allow: [`${remote.url}/sparql`], timeoutMs: 2000, quotaPerMinute: 50 });
  try {
    await loadLocal(ts);
    const pushedQuery = [
      'SELECT ?s ?rn ?n WHERE {',
      '  ?s <urn:name> ?n .',
      `  SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn }`,
      '}',
    ].join('\n');
    const pushed = await sparql(ts, pushedQuery);
    assert.equal(pushed.status, 200, JSON.stringify(pushed.json));
    const pushedBody = remote.requests[0]!.body;
    assert.deepEqual(readPushedValues(pushedBody)?.variables, ['s']);
    assert.deepEqual(readPushedValues(pushedBody)?.tuples, [['<urn:alice>'], ['<urn:bob>'], ['<urn:carol>']]);
    assert.equal(remote.servedRows[0]!.count, 3);
    const pushedRows = (pushed.json!.results as Record<string, unknown>).rows as unknown[];

    // Same join with the remote clause first behind a FILTER barrier: no seed is pushed.
    const unscopedQuery = [
      'SELECT ?s ?rn ?n WHERE {',
      `  SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn }`,
      '  FILTER(BOUND(?s))',
      '  ?s <urn:name> ?n .',
      '}',
    ].join('\n');
    const unscoped = await sparql(ts, unscopedQuery);
    assert.equal(unscoped.status, 200, JSON.stringify(unscoped.json));
    assert.equal(readPushedValues(remote.requests[1]!.body), null);
    assert.equal(remote.servedRows[1]!.count, 4);
    const unscopedRows = (unscoped.json!.results as Record<string, unknown>).rows as unknown[];

    assert.equal(pushedRows.length, 4);
    assert.deepEqual(pushedRows, unscopedRows);
    assert.equal(remote.requests[1]!.body.includes('VALUES'), false);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('SERVICE pushdown preserves multiset duplicates and never pushes unbound or unconditioned variables', async () => {
  const remote = await startRemote(REMOTE_ROWS);
  const ts = await start({ allow: [`${remote.url}/sparql`], timeoutMs: 2000, quotaPerMinute: 50 });
  try {
    await loadLocal(ts);
    // Alice has two name rows, so the join must keep two copies of her remote row.
    const duplicateRows = await sparql(
      ts,
      `SELECT ?s ?rn WHERE { ?s <urn:name> ?n . SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn } }`,
    );
    assert.equal(duplicateRows.status, 200, JSON.stringify(duplicateRows.json));
    const rows = (duplicateRows.json!.results as Record<string, unknown>).rows as unknown[];
    assert.equal(rows.length, 4);
    assert.equal(rows.filter((row) => (row as Record<string, unknown>)['?s'] === '<urn:alice>').length, 2);

    // An OPTIONAL variable is not bound by every left solution and must not be pushed.
    const optional = await sparql(
      ts,
      `SELECT ?s ?rn WHERE { ?s <urn:name> ?n . OPTIONAL { ?s <urn:maybe> ?e } SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn . OPTIONAL { ?e <urn:q> ?q } } }`,
    );
    assert.equal(optional.status, 200, JSON.stringify(optional.json));
    assert.deepEqual(readPushedValues(remote.requests[1]!.body)?.variables, ['s']);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('SERVICE pushdown stays disabled when graph evaluations disagree on pushed variables', async () => {
  const remote = await startRemote(REMOTE_ROWS);
  const ts = await start({ allow: [`${remote.url}/sparql`], timeoutMs: 2000, quotaPerMinute: 50 });
  try {
    await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rs-p',
      encodingTag: 'trig',
      content: [
        '<urn:g1> { <urn:alice> <urn:name> <urn:alice> . }',
        '<urn:g2> { <urn:bob> <urn:maybe> <urn:bob> . }',
      ].join('\n'),
    });
    const result = await sparql(
      ts,
      `SELECT ?s WHERE { GRAPH ?g { { ?s <urn:name> ?x } UNION { ?s <urn:maybe> ?y } SERVICE <${remote.url}/sparql> { ?x <urn:r> ?y } } }`,
    );
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(readPushedValues(remote.requests[0]!.body), null);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('SERVICE pushdown keeps remote admission under maxPathNodes on large remote result sets', async () => {
  const rows: RemoteRow[] = [];
  for (let index = 0; index < 80; index += 1) {
    const who = index < 2 ? ['alice', 'bob'][index]! : `other${String(index).padStart(3, '0')}`;
    rows.push(remoteRow({ s: iri(`urn:${who}`), rn: { kind: 'literal', value: `Remote ${who}`, datatype: null, language: null } }));
  }
  const remote = await startRemote(rows);
  const ts = await start({ allow: [`${remote.url}/sparql`], timeoutMs: 2000, quotaPerMinute: 50 });
  try {
    await loadLocal(ts);
    const pushed = await sparql(
      ts,
      `SELECT ?s ?rn WHERE { ?s <urn:name> ?n . SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn } }`,
    );
    assert.equal(pushed.status, 200, JSON.stringify(pushed.json));
    const pushedRows = (pushed.json!.results as Record<string, unknown>).rows as unknown[];
    assert.equal(pushedRows.length, 3);
    assert.equal(remote.servedRows[0]!.count, 2);

    const unscoped = await sparql(
      ts,
      `SELECT ?s ?rn WHERE { SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn } FILTER(BOUND(?s)) ?s <urn:name> ?n }`,
    );
    assert.equal(unscoped.status, 422);
    assert.equal(unscoped.json!.code, 'SPARQL_POISON_GRAPH');
    assert.deepEqual(unscoped.json!.context, { seen: 80, maxNodes: 64, iri: `${remote.url}/sparql`, degraded: false });
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('variable SERVICE endpoint pushdown seeds each endpoint slice from its own left bindings', async () => {
  const remoteOne = await startRemote([
    remoteRow({ s: iri('urn:alice'), rn: { kind: 'literal', value: 'Remote Alice', datatype: null, language: null } }),
    remoteRow({ s: iri('urn:bob'), rn: { kind: 'literal', value: 'Remote Bob', datatype: null, language: null } }),
    remoteRow({ s: iri('urn:dave'), rn: { kind: 'literal', value: 'Remote Dave', datatype: null, language: null } }),
  ]);
  const remoteTwo = await startRemote([
    remoteRow({ s: iri('urn:carol'), rn: { kind: 'literal', value: 'Remote Carol', datatype: null, language: null } }),
    remoteRow({ s: iri('urn:frank'), rn: { kind: 'literal', value: 'Remote Frank', datatype: null, language: null } }),
  ]);
  const endpointOne = `${remoteOne.url}/sparql`;
  const endpointTwo = `${remoteTwo.url}/sparql`;
  const ts = await start({ allow: [endpointOne, endpointTwo], timeoutMs: 2000, quotaPerMinute: 50 });
  try {
    const loaded = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rs-p',
      encodingTag: 'nt',
      content: [
        `<urn:alice> <urn:endpoint> <${endpointOne}> .`,
        `<urn:bob> <urn:endpoint> <${endpointOne}> .`,
        `<urn:carol> <urn:endpoint> <${endpointTwo}> .`,
      ].join('\n'),
    });
    assert.equal(loaded.status, 202, JSON.stringify(loaded.json));

    const result = await sparql(
      ts,
      'SELECT ?s ?rn WHERE { ?s <urn:endpoint> ?ep . SERVICE ?ep { ?s <urn:remoteName> ?rn } }',
    );
    assert.equal(result.status, 200, JSON.stringify(result.json));
    const rows = (result.json!.results as Record<string, unknown>).rows as Record<string, unknown>[];
    assert.deepEqual(
      rows.map((row) => row['?s']).sort(),
      ['<urn:alice>', '<urn:bob>', '<urn:carol>'],
    );

    // One request per endpoint; each carries only the left bindings for that endpoint.
    assert.equal(remoteOne.requests.length, 1);
    assert.equal(remoteTwo.requests.length, 1);
    assert.deepEqual(readPushedValues(remoteOne.requests[0]!.body), {
      variables: ['s'],
      tuples: [['<urn:alice>'], ['<urn:bob>']],
    });
    assert.deepEqual(readPushedValues(remoteTwo.requests[0]!.body), {
      variables: ['s'],
      tuples: [['<urn:carol>']],
    });
    assert.equal(remoteOne.servedRows[0]!.count, 2);
    assert.equal(remoteTwo.servedRows[0]!.count, 1);
  } finally {
    await ts.close();
    await remoteOne.close();
    await remoteTwo.close();
  }
});

test('variable SERVICE endpoints discovered from remote data fall back to unscoped requests', async () => {
  const remoteTwo = await startRemote([
    remoteRow({ s: iri('urn:alice'), rn: { kind: 'literal', value: 'Remote Alice', datatype: null, language: null } }),
    remoteRow({ s: iri('urn:dave'), rn: { kind: 'literal', value: 'Remote Dave', datatype: null, language: null } }),
  ]);
  const endpointTwo = `${remoteTwo.url}/sparql`;
  const remoteOne = await startRemote([
    remoteRow({ s: iri('urn:alice'), ep: iri(endpointTwo) }),
    remoteRow({ s: iri('urn:dave'), ep: iri(endpointTwo) }),
  ]);
  const endpointOne = `${remoteOne.url}/sparql`;
  const ts = await start({ allow: [endpointOne, endpointTwo], timeoutMs: 2000, quotaPerMinute: 50 });
  try {
    await loadLocal(ts);
    const result = await sparql(
      ts,
      [
        'SELECT ?s ?rn WHERE {',
        '  ?s <urn:name> ?n .',
        `  SERVICE <${endpointOne}> { ?s <urn:target> ?ep }`,
        '  SERVICE ?ep { ?s <urn:remoteName> ?rn }',
        '}',
      ].join('\n'),
    );
    assert.equal(result.status, 200, JSON.stringify(result.json));
    const rows = (result.json!.results as Record<string, unknown>).rows as Record<string, unknown>[];
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row['?s']), ['<urn:alice>', '<urn:alice>']);
    // The seed pass never sees an endpoint IRI bound only by the earlier remote slice.
    assert.equal(remoteTwo.requests.length, 1);
    assert.equal(readPushedValues(remoteTwo.requests[0]!.body), null);
    assert.equal(remoteTwo.servedRows[0]!.count, 2);
  } finally {
    await ts.close();
    await remoteOne.close();
    await remoteTwo.close();
  }
});

function literal(value: string): RdfTerm {
  return { kind: 'literal', value, datatype: null, language: null };
}

test('chunked SERVICE pushdown filters seeds above one chunk and records every chunk anchor', async () => {
  const subjects = Array.from({ length: SERVICE_PUSHDOWN_MAX_ROWS + 6 }, (_, index) =>
    `urn:cs${String(index).padStart(3, '0')}`,
  );
  const remoteRows: RemoteRow[] = [
    remoteRow({ s: iri(subjects[3]!), rn: literal('Chunk three') }),
    remoteRow({ s: iri(subjects[66]!), rn: literal('Chunk forty') }),
  ];
  for (let index = 0; index < 98; index += 1) {
    remoteRows.push(remoteRow({ s: iri(`urn:other${String(index).padStart(3, '0')}`), rn: literal(`Other ${index}`) }));
  }
  const remote = await startRemote(remoteRows, (index) => `"chunk-${index}"`);
  const ts = await start({ allow: [`${remote.url}/sparql`], timeoutMs: 2000, quotaPerMinute: 10, maxPathNodes: 128 });
  try {
    const loaded = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rs-p',
      encodingTag: 'nt',
      content: subjects.map((subject, index) => `<${subject}> <urn:name> "name-${index}" .`).join('\n'),
    });
    assert.equal(loaded.status, 202, JSON.stringify(loaded.json));
    const pushed = await sparql(
      ts,
      `SELECT ?s ?rn WHERE { ?s <urn:name> ?n . SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn } }`,
    );
    assert.equal(pushed.status, 200, JSON.stringify(pushed.json));
    const pushedRows = ((pushed.json!.results as Record<string, unknown>).rows as Record<string, unknown>[])
      .map((row) => [row['?s'], row['?rn']])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    assert.deepEqual(pushedRows, [
      ['<urn:cs003>', 'Chunk three'],
      ['<urn:cs066>', 'Chunk forty'],
    ]);

    // 70 distinct seeds split into a full 64-row chunk and a 6-row remainder.
    assert.equal(remote.requests.length, 2);
    const first = readPushedValues(remote.requests[0]!.body)!;
    const second = readPushedValues(remote.requests[1]!.body)!;
    assert.equal(first.tuples.length, SERVICE_PUSHDOWN_MAX_ROWS);
    assert.deepEqual(first.tuples[0], ['<urn:cs000>']);
    assert.deepEqual(first.tuples.at(-1), ['<urn:cs063>']);
    assert.equal(second.tuples.length, 6);
    assert.deepEqual(second.tuples[0], ['<urn:cs064>']);
    assert.deepEqual(second.tuples.at(-1), ['<urn:cs069>']);
    assert.deepEqual(remote.servedRows.map((entry) => entry.count), [1, 1]);

    // Every chunk keeps its own snapshot anchor instead of hiding the second fetch.
    const anchors = (pushed.json!.results as Record<string, unknown>).anchors as Record<string, unknown>[];
    assert.equal(anchors.length, 2);
    assert.deepEqual(anchors.map((anchor) => anchor.fetchLsn), [1, 2]);
    assert.deepEqual(anchors.map((anchor) => anchor.etag), ['"chunk-0"', '"chunk-1"']);
    assert.notEqual(anchors[0]!.bodyDigest, anchors[1]!.bodyDigest);

    // Ablation: a FILTER barrier keeps the SERVICE first, so no seed is pushed
    // and the remote returns every row while the local join result is identical.
    const baseline = await sparql(
      ts,
      [
        'SELECT ?s ?rn WHERE {',
        `  SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn }`,
        '  FILTER(BOUND(?s))',
        '  ?s <urn:name> ?n',
        '}',
      ].join('\n'),
    );
    assert.equal(baseline.status, 200, JSON.stringify(baseline.json));
    const baselineRows = ((baseline.json!.results as Record<string, unknown>).rows as Record<string, unknown>[])
      .map((row) => [row['?s'], row['?rn']])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    assert.deepEqual(baselineRows, pushedRows);
    assert.equal(remote.requests.length, 3);
    assert.equal(readPushedValues(remote.requests[2]!.body), null);
    assert.equal(remote.servedRows[2]!.count, 100);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('SERVICE clauses ahead of local triples are reordered into pushed slices with identical results', async () => {
  const remote = await startRemote(REMOTE_ROWS);
  const ts = await start({ allow: [`${remote.url}/sparql`], timeoutMs: 2000, quotaPerMinute: 50 });
  try {
    await loadLocal(ts);
    const reordered = await sparql(
      ts,
      [
        'SELECT ?s ?rn ?n WHERE {',
        `  SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn }`,
        '  ?s <urn:name> ?n',
        '}',
      ].join('\n'),
    );
    assert.equal(reordered.status, 200, JSON.stringify(reordered.json));
    assert.deepEqual(readPushedValues(remote.requests[0]!.body)?.tuples, [
      ['<urn:alice>'],
      ['<urn:bob>'],
      ['<urn:carol>'],
    ]);
    assert.equal(remote.servedRows[0]!.count, 3);

    // Same query with the SERVICE already last: identical result rows.
    const explicit = await sparql(
      ts,
      [
        'SELECT ?s ?rn ?n WHERE {',
        '  ?s <urn:name> ?n',
        `  SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn }`,
        '}',
      ].join('\n'),
    );
    assert.equal(explicit.status, 200, JSON.stringify(explicit.json));
    assert.deepEqual(
      (reordered.json!.results as Record<string, unknown>).rows,
      (explicit.json!.results as Record<string, unknown>).rows,
    );

    // BIND is not commutative: the SERVICE stays unscoped instead of moving past it.
    const bindBarrier = await sparql(
      ts,
      [
        'SELECT ?s ?rn WHERE {',
        `  SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn }`,
        '  BIND(?rn AS ?label)',
        '  ?s <urn:name> ?n',
        '}',
      ].join('\n'),
    );
    assert.equal(bindBarrier.status, 200, JSON.stringify(bindBarrier.json));
    assert.equal(readPushedValues(remote.requests[2]!.body), null);
    assert.equal(remote.servedRows[2]!.count, 4);
    const bindRows = (bindBarrier.json!.results as Record<string, unknown>).rows as Record<string, unknown>[];
    assert.equal(bindRows.length, 4);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('chunked SERVICE pushdown fails closed when the quota cannot admit every chunk', async () => {
  const subjects = Array.from({ length: SERVICE_PUSHDOWN_MAX_ROWS + 2 }, (_, index) =>
    `urn:qs${String(index).padStart(3, '0')}`,
  );
  const remoteRows = subjects.map((subject) => remoteRow({ s: iri(subject), rn: literal('Quota row') }));
  const remote = await startRemote(remoteRows);
  const ts = await start({ allow: [`${remote.url}/sparql`], timeoutMs: 2000, quotaPerMinute: 1 });
  try {
    const loaded = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rs-p',
      encodingTag: 'nt',
      content: subjects.map((subject) => `<${subject}> <urn:name> "q" .`).join('\n'),
    });
    assert.equal(loaded.status, 202, JSON.stringify(loaded.json));
    const result = await sparql(
      ts,
      `SELECT ?s ?rn WHERE { ?s <urn:name> ?n . SERVICE <${remote.url}/sparql> { ?s <urn:remoteName> ?rn } }`,
    );
    assert.equal(result.status, 429, JSON.stringify(result.json));
    assert.equal(result.json!.code, 'SERVICE_QUOTA_EXCEEDED');
    assert.equal((result.json!.context as Record<string, unknown>).quotaPerMinute, 1);
    // The second chunk is rejected by the local quota before any HTTP request.
    assert.equal(remote.requests.length, 1);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('variable SERVICE endpoints chunk each endpoint bucket independently', async () => {
  const subjects = Array.from({ length: SERVICE_PUSHDOWN_MAX_ROWS + 3 }, (_, index) =>
    `urn:vs${String(index).padStart(3, '0')}`,
  );
  const remoteRows: RemoteRow[] = subjects.map((subject) =>
    remoteRow({ s: iri(subject), rn: literal('Variable chunk') }),
  );
  remoteRows.push(remoteRow({ s: iri('urn:outside'), rn: literal('Outside') }));
  const remote = await startRemote(remoteRows);
  const endpoint = `${remote.url}/sparql`;
  const ts = await start({ allow: [endpoint], timeoutMs: 2000, quotaPerMinute: 10 });
  try {
    const loaded = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rs-p',
      encodingTag: 'nt',
      content: subjects.map((subject) => `<${subject}> <urn:endpoint> <${endpoint}> .`).join('\n'),
    });
    assert.equal(loaded.status, 202, JSON.stringify(loaded.json));
    const result = await sparql(
      ts,
      'SELECT ?s ?rn WHERE { ?s <urn:endpoint> ?ep . SERVICE ?ep { ?s <urn:remoteName> ?rn } }',
    );
    assert.equal(result.status, 200, JSON.stringify(result.json));
    const rows = (result.json!.results as Record<string, unknown>).rows as Record<string, unknown>[];
    assert.equal(rows.length, subjects.length);
    assert.equal(remote.requests.length, 2);
    assert.deepEqual(remote.requests.map((request) => readPushedValues(request.body)!.tuples.length), [
      SERVICE_PUSHDOWN_MAX_ROWS,
      3,
    ]);
    assert.deepEqual(remote.servedRows.map((entry) => entry.count), [
      SERVICE_PUSHDOWN_MAX_ROWS,
      3,
    ]);
    assert.equal((((result.json!.results as Record<string, unknown>).anchors as unknown[]).length), 2);
  } finally {
    await ts.close();
    await remote.close();
  }
});

test('configured SERVICE pushdown limits bound chunks, seed collection and the seed cap', () => {
  const base = 'SELECT * WHERE { ?s <urn:p> ?o }';
  const five: RdfTerm[][] = Array.from({ length: 5 }, (_, index) => [iri(`urn:s${index}`)]);
  const limits = { maxRows: 2, maxChunks: 2 };
  const chunks = applyServiceSeedChunks(base, { variables: ['s'], rows: five }, limits);
  assert.deepEqual(chunks.map((chunk) => readPushedValues(chunk)!.tuples.length), [2, 2, 1]);
  assert.deepEqual(chunks.map((chunk) => readPushedValues(chunk)!.tuples[0]), [['<urn:s0>'], ['<urn:s2>'], ['<urn:s4>']]);

  const data = Array.from({ length: 5 }, (_, index) => triple(`urn:s${index}`, 'urn:p', 'urn:o'));
  const text = 'SELECT * WHERE { ?s <urn:p> ?o . SERVICE <urn:ep> { ?s <urn:q> ?r } }';
  const body = { lang: 'sparql', text };
  // Five distinct seeds exceed maxRows * maxChunks = 4, so the slice is omitted.
  assert.equal(collectQueryServiceSeeds(body, environment(data), { pushdown: limits }).size, 0);
  const four = data.slice(0, 4);
  const collected = collectQueryServiceSeeds(body, environment(four), { pushdown: limits });
  assert.equal(collected.get('service-1')!.rows.length, 4);

  const reported: SparqlServiceSeed[] = [];
  evaluateSparql(text, data, {
    maxPathSteps: 64,
    pushdown: limits,
    seedServices: (_key, seed) => reported.push(seed),
  });
  assert.equal(reported.length, 0);
  evaluateSparql(text, four, {
    maxPathSteps: 64,
    pushdown: limits,
    seedServices: (_key, seed) => reported.push(seed),
  });
  assert.equal(reported.length, 1);
  assert.equal(reported[0]!.rows.length, 4);
});

test('federation.pushdown configuration chunks and caps real SERVICE seed fetches', async () => {
  const remote = await startRemote(REMOTE_ROWS);
  const endpoint = `${remote.url}/sparql`;
  const ts = await start({
    allow: [endpoint],
    timeoutMs: 2000,
    quotaPerMinute: 50,
    pushdown: { maxRows: 2, maxChunks: 2 },
  });
  try {
    await loadLocal(ts);
    const text = `SELECT ?s ?rn ?n WHERE { ?s <urn:name> ?n . SERVICE <${endpoint}> { ?s <urn:remoteName> ?rn } }`;
    const pushed = await sparql(ts, text);
    assert.equal(pushed.status, 200, JSON.stringify(pushed.json));
    const rows = (pushed.json!.results as Record<string, unknown>).rows as unknown[];
    assert.equal(rows.length, 4);
    // Three distinct seeds at maxRows 2 split into one 2-tuple and one 1-tuple request.
    assert.deepEqual(remote.requests.map((request) => readPushedValues(request.body)!.tuples.length), [2, 1]);
    assert.deepEqual(remote.servedRows.map((entry) => entry.count), [2, 1]);

    // Five distinct seeds exceed maxRows * maxChunks = 4, so pushdown is skipped.
    const extra = Array.from(
      { length: 5 },
      (_, index) => `<urn:extra${index}> <urn:name> "extra" .`,
    ).join('\n');
    const loaded = await call(ts.base, 'POST', '/jobs', {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rs-p2',
      encodingTag: 'nt',
      content: extra,
    });
    assert.equal(loaded.status, 202, JSON.stringify(loaded.json));
    const before = remote.requests.length;
    const unscoped = await call(ts.base, 'POST', '/queries', { lang: 'sparql', text, ruleSetId: 'rs-p2' });
    assert.equal(unscoped.status, 200, JSON.stringify(unscoped.json));
    assert.equal(remote.requests.length, before + 1);
    assert.equal(readPushedValues(remote.requests.at(-1)!.body), null);
    assert.equal(remote.servedRows.at(-1)!.count, 4);
  } finally {
    await ts.close();
    await remote.close();
  }
});
