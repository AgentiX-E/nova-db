import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_OWL_DIRECT_LIMITS,
  OWL_DIRECT_MAX_NODES,
  OWL_DIRECT_MAX_STEPS,
  OWL_ENTAILMENT_REGIMES,
  evaluateOwlDirectQuery,
  evaluateOwlDirectResult,
  parseNTriples,
  parseSparqlDlQuery,
  type OwlEntailmentQueryResult,
  type RdfTriple,
  type SparqlResult,
} from '../src/ontology/index.ts';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL = 'http://www.w3.org/2002/07/owl#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const EX = 'urn:ex:';

function ex(name: string): string {
  return `<${EX}${name}>`;
}

function t(subject: string, predicate: string, object: string): string {
  const iri = predicate.startsWith('<') ? predicate : `<${predicate}>`;
  return `${subject} ${iri} ${object} .`;
}

function graph(lines: readonly string[]): RdfTriple[] {
  return parseNTriples(lines.join('\n'));
}

function listLines(head: string, items: readonly string[], tail = `<${RDF}nil>`): string[] {
  const lines: string[] = [];
  let current = head;
  for (let index = 0; index < items.length; index += 1) {
    const next = index === items.length - 1 ? tail : `${head}_${index + 1}`;
    lines.push(t(current, `${RDF}first`, items[index]!));
    lines.push(t(current, `${RDF}rest`, next));
    current = next;
  }
  return lines;
}

const STANDARD_PREFIXES = [
  `PREFIX rdf: <${RDF}>`,
  `PREFIX rdfs: <${RDFS}>`,
  `PREFIX owl: <${OWL}>`,
  `PREFIX xsd: <${XSD}>`,
  `PREFIX ex: <${EX}>`,
  '',
].join('\n');

function run(query: string, triples: readonly RdfTriple[] = []): OwlEntailmentQueryResult {
  return evaluateOwlDirectQuery(`${STANDARD_PREFIXES}${query}`, triples);
}

function expectError(action: () => unknown, code: string, feature?: string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, code);
    if (feature !== undefined) assert.equal(error.context?.feature, feature);
    return true;
  });
}

test('parseSparqlDlQuery flattens SELECT and ASK patterns plus supported filters', () => {
  const select = parseSparqlDlQuery(`PREFIX ex: <urn:ex:>
    SELECT * WHERE {
      ?x a ex:C .
      ?x ex:p ?y .
      FILTER (?y != ex:a && bound(?x))
    }`);
  assert.equal(select.kind, 'select');
  assert.equal(select.star, true);
  assert.deepEqual(select.variables, []);
  assert.equal(select.patterns.length, 2);
  assert.deepEqual(select.patterns[0]?.subject, { kind: 'var', name: 'x' });
  assert.deepEqual(select.patterns[1]?.predicate, { kind: 'term', term: { kind: 'iri', iri: `${EX}p` } });
  assert.deepEqual(select.filters, [
    {
      kind: 'and',
      left: {
        kind: 'compare',
        op: '!=',
        left: { kind: 'var', name: 'y' },
        right: { kind: 'term', term: { kind: 'iri', iri: `${EX}a` } },
      },
      right: { kind: 'bound', name: 'x' },
    },
  ]);

  const ask = parseSparqlDlQuery(
    'ASK WHERE { ?s ?p ?o . FILTER (!(?s = ?o) || ?o != "x") }',
  );
  assert.equal(ask.kind, 'ask');
  assert.equal(ask.star, false);
  assert.deepEqual(ask.patterns[0]?.predicate, { kind: 'var', name: 'p' });
  assert.deepEqual(ask.filters, [
    {
      kind: 'or',
      left: {
        kind: 'not',
        expr: {
          kind: 'compare',
          op: '=',
          left: { kind: 'var', name: 's' },
          right: { kind: 'var', name: 'o' },
        },
      },
      right: {
        kind: 'compare',
        op: '!=',
        left: { kind: 'var', name: 'o' },
        right: {
          kind: 'term',
          term: { kind: 'literal', value: 'x', datatype: null, language: null },
        },
      },
    },
  ]);

  const explicit = parseSparqlDlQuery('SELECT ?x ?y WHERE { ?x <urn:p> ?y }');
  assert.equal(explicit.star, false);
  assert.deepEqual(explicit.variables, ['x', 'y']);
  assert.deepEqual(parseSparqlDlQuery('ASK {}').patterns, []);
});

test('parseSparqlDlQuery refuses datasets, modifiers, projections and paths', () => {
  const refused: [string, string][] = [
    ['ASK FROM <urn:g> { ?s ?p ?o }', 'owl-direct-query'],
    ['ASK { ?s ?p ?o } VALUES ?s { <urn:a> }', 'owl-direct-query'],
    [`SELECT ?s FROM <urn:g> WHERE { ?s ?p ?o }`, 'owl-direct-query'],
    ['SELECT ?s WHERE { ?s ?p ?o } GROUP BY ?s', 'owl-direct-query'],
    ['SELECT ?s WHERE { ?s ?p ?o } GROUP BY ?s HAVING (COUNT(?s) > 0)', 'owl-direct-query'],
    ['SELECT (COUNT(?s) AS ?c) WHERE { ?s ?p ?o }', 'owl-direct-query'],
    ['SELECT DISTINCT ?s WHERE { ?s ?p ?o }', 'owl-direct-query'],
    ['SELECT ?s WHERE { ?s ?p ?o } ORDER BY ?s', 'owl-direct-query'],
    ['SELECT ?s WHERE { ?s ?p ?o } LIMIT 1', 'owl-direct-query'],
    ['SELECT ?s WHERE { ?s ?p ?o } OFFSET 1', 'owl-direct-query'],
    ['SELECT ?s WHERE { ?s ?p ?o } VALUES ?s { <urn:a> }', 'owl-direct-query'],
    ['SELECT (?s AS ?y) WHERE { ?s ?p ?o }', 'owl-direct-projection'],
    ['SELECT ?y WHERE { ?s <urn:p>/<urn:q> ?y }', 'owl-direct-path'],
    ['SELECT ?y WHERE { ?s <urn:p>+ ?y }', 'owl-direct-path'],
    ['CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', 'owl-direct-query'],
    ['DESCRIBE ?s WHERE { ?s ?p ?o }', 'owl-direct-query'],
  ];
  for (const [query, feature] of refused) {
    expectError(() => parseSparqlDlQuery(query), 'E_SEMANTIC_UNSUPPORTED', feature);
  }
});

test('parseSparqlDlQuery refuses unsupported group elements and filter expressions', () => {
  const groups: [string, string][] = [
    ['SELECT ?s WHERE { ?s ?p ?o OPTIONAL { ?s <urn:q> ?r } }', 'owl-direct-query'],
    ['SELECT ?s WHERE { { ?s ?p ?o } UNION { ?s ?q ?o } }', 'owl-direct-query'],
    ['SELECT ?s WHERE { ?s ?p ?o BIND(1 AS ?z) }', 'owl-direct-query'],
    ['SELECT ?s WHERE { ?s ?p ?o VALUES ?z { 1 } }', 'owl-direct-query'],
    ['SELECT ?s WHERE { ?s ?p ?o MINUS { ?s <urn:q> ?r } }', 'owl-direct-query'],
    ['SELECT ?s WHERE { GRAPH <urn:g> { ?s ?p ?o } }', 'owl-direct-query'],
    ['SELECT ?s WHERE { SERVICE <urn:s> { ?s ?p ?o } }', 'owl-direct-query'],
    ['SELECT ?s WHERE { { SELECT ?s WHERE { ?s ?p ?o } } }', 'owl-direct-query'],
  ];
  for (const [query, feature] of groups) {
    expectError(() => parseSparqlDlQuery(query), 'E_SEMANTIC_UNSUPPORTED', feature);
  }
  const filters = [
    'SELECT ?s WHERE { ?s ?p ?o FILTER (?o > 1) }',
    'SELECT ?s WHERE { ?s ?p ?o FILTER (regex(?o, "a")) }',
    'SELECT ?s WHERE { ?s ?p ?o FILTER (?o + 1 = 2) }',
    'SELECT ?s WHERE { ?s ?p ?o FILTER (isIRI(?o)) }',
  ];
  for (const query of filters) {
    expectError(() => parseSparqlDlQuery(query), 'E_SEMANTIC_UNSUPPORTED', 'owl-direct-filter');
  }
});

test('evaluateOwlDirectQuery validates regime and exposes default limits', () => {
  assert.deepEqual([...OWL_ENTAILMENT_REGIMES], ['owl-direct', 'owl-rdf-based']);
  assert.equal(OWL_DIRECT_MAX_NODES, 64);
  assert.equal(OWL_DIRECT_MAX_STEPS, 20_000);
  assert.deepEqual(DEFAULT_OWL_DIRECT_LIMITS, { maxNodes: 64, maxSteps: 20_000 });
  expectError(
    () => evaluateOwlDirectQuery('ASK {}', [], { regime: 'rdfs' as never }),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-regime',
  );
  assert.deepEqual(evaluateOwlDirectQuery('ASK {}', [], { regime: 'owl-rdf-based' }), {
    variables: [],
    rows: [{ boolean: true }],
  });
});

test('evaluateOwlDirectQuery answers type, subclass, domain and range patterns', () => {
  const data = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('E'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, ex('D')),
    t(ex('D'), `${RDFS}subClassOf`, ex('E')),
    t(ex('a'), `${RDF}type`, ex('C')),
    t(ex('p'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('p'), `${RDFS}domain`, ex('C')),
    t(ex('p'), `${RDFS}range`, ex('E')),
    t(ex('a'), ex('p'), ex('b')),
    t(ex('b'), `${RDF}type`, ex('D')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('a')} a ${ex('D')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('a')} a ${ex('E')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('a')} a ${ex('Nothing')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('unknown')} a ${ex('C')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`SELECT ?x WHERE { ?x a ${ex('C')} }`, data), {
    variables: ['x'],
    rows: [{ '?x': ex('a') }],
  });
  assert.deepEqual(run(`SELECT * WHERE { ${ex('a')} a ${ex('D')} }`, data), {
    variables: [],
    rows: [{}],
  });
  assert.deepEqual(run(`SELECT ?x ?missing WHERE { ?x a ${ex('C')} }`, data), {
    variables: ['x', 'missing'],
    rows: [{ '?x': ex('a'), '?missing': null }],
  });
  assert.deepEqual(run(`SELECT * WHERE { ?x a ?C }`, graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), `${RDF}type`, ex('C')),
  ])).rows, [
    { '?C': `<${OWL}Thing>`, '?x': ex('a') },
    { '?C': ex('C'), '?x': ex('a') },
  ]);
  assert.deepEqual(run(`ASK { ${ex('C')} rdfs:subClassOf ${ex('E')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('E')} rdfs:subClassOf ${ex('C')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`SELECT ?C WHERE { ?C rdfs:subClassOf ${ex('E')} }`, data).rows, [
    { '?C': `<${OWL}Nothing>` },
    { '?C': ex('C') },
    { '?C': ex('D') },
    { '?C': ex('E') },
  ]);
  const pairs = run(`SELECT ?C ?D WHERE { ?C rdfs:subClassOf ?D }`, data).rows;
  assert.equal(pairs.some((row) => row['?C'] === ex('C') && row['?D'] === ex('E')), true);
  assert.equal(pairs.some((row) => row['?C'] === `<${OWL}Thing>` && row['?D'] === ex('C')), false);
  assert.deepEqual(run(`SELECT ?p WHERE { ?p rdfs:domain ${ex('C')} }`, data).rows, [
    { '?p': ex('p') },
  ]);
  assert.deepEqual(run(`SELECT ?p WHERE { ?p rdfs:range ${ex('E')} }`, data).rows, [
    { '?p': ex('p') },
  ]);
  const domains = run(`SELECT ?p ?C WHERE { ?p rdfs:domain ?C }`, data).rows;
  assert.equal(domains.some((row) => row['?p'] === ex('p') && row['?C'] === ex('C')), true);
  assert.equal(domains.some((row) => row['?p'] === ex('p') && row['?C'] === ex('D')), true);
  assert.equal(domains.some((row) => row['?p'] === ex('p') && row['?C'] === ex('E')), true);
  assert.deepEqual(run(`ASK { ${ex('p')} rdfs:range ${ex('C')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`SELECT * WHERE { ${ex('C')} rdfs:subClassOf ?missing }`, graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
  ])).rows, [
    { '?missing': `<${OWL}Thing>` },
    { '?missing': ex('C') },
  ]);
  assert.deepEqual(run(`SELECT ?x WHERE { ?x a ${ex('C')} . ?x rdfs:subClassOf ${ex('C')} }`, data), {
    variables: ['x'],
    rows: [],
  });
});

test('domain and range queries cover inverse properties and role assertions', () => {
  const data = graph([
    t(ex('p'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('inv'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('q'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('p'), `${OWL}inverseOf`, ex('inv')),
    t(ex('q'), `${RDFS}subPropertyOf`, ex('p')),
    t(ex('p'), `${RDFS}domain`, ex('C')),
    t(ex('p'), `${RDFS}range`, ex('E')),
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('E'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), ex('p'), ex('b')),
    t(ex('b'), ex('inv'), ex('c')),
    t(ex('a'), ex('p'), '"literal"'),
    t(ex('a'), ex('q'), ex('d')),
  ]);
  const domains = run('SELECT ?p WHERE { ?p rdfs:domain ?C }', data).rows;
  assert.equal(domains.some((row) => row['?p'] === ex('inv')), true);
  assert.equal(domains.some((row) => row['?p'] === ex('q')), true);
  const pairs = run(`SELECT ?s ?o WHERE { ?s ${ex('p')} ?o }`, data).rows;
  assert.equal(pairs.some((row) => row['?s'] === ex('a') && row['?o'] === ex('b')), true);
  assert.equal(pairs.some((row) => row['?s'] === ex('c') && row['?o'] === ex('b')), true);
  assert.equal(pairs.some((row) => row['?s'] === ex('a') && row['?o'] === ex('d')), true);
  assert.equal(pairs.some((row) => row['?o'] === 'literal'), true);
  const invPairs = run(`SELECT ?s ?o WHERE { ?s ${ex('inv')} ?o }`, data).rows;
  assert.equal(invPairs.some((row) => row['?s'] === ex('b') && row['?o'] === ex('a')), true);
  assert.equal(invPairs.some((row) => row['?o'] === 'literal'), false);
  assert.deepEqual(run(`ASK { ${ex('a')} ${ex('p')} ${ex('b')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('a')} ${ex('p')} ${ex('c')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  expectError(() => run('SELECT ?s WHERE { ?s ?p ?o }', data), 'E_SEMANTIC_UNSUPPORTED', 'owl-direct-predicate');
});

test('sameAs joins representatives and expands reflexive equality rows', () => {
  const data = graph([
    t(ex('a'), `${OWL}sameAs`, ex('b')),
    t(ex('b'), `${OWL}sameAs`, ex('c')),
    t(ex('c'), `${OWL}sameAs`, ex('a')),
    t(ex('z'), `${OWL}sameAs`, ex('a')),
    t(ex('a'), `${RDF}type`, ex('C')),
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), `${OWL}sameAs`, '"literal"'),
    t(ex('a'), `${OWL}sameAs`, '_:bn'),
  ]);
  const rows = run(`SELECT * WHERE { ?x owl:sameAs ?y }`, data).rows;
  assert.equal(rows.length, 16);
  assert.equal(rows.some((row) => row['?x'] === ex('a') && row['?y'] === ex('z')), true);
  assert.equal(rows.some((row) => row['?x'] === ex('z') && row['?y'] === ex('z')), true);
  assert.deepEqual(run(`ASK { ${ex('a')} owl:sameAs ${ex('z')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('a')} owl:sameAs ${ex('missing')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('missing')} owl:sameAs ?y }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`SELECT ?x WHERE { ?x owl:sameAs ${ex('a')} . ?x a ${ex('C')} }`, data).rows, [
    { '?x': ex('a') },
    { '?x': ex('b') },
    { '?x': ex('c') },
    { '?x': ex('z') },
  ]);
});

test('anonymous class expressions in queries cover constructors, restrictions and filters', () => {
  const data = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('E'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, ex('D')),
    t(ex('C'), `${OWL}disjointWith`, ex('E')),
    t(ex('x'), `${RDF}type`, ex('C')),
    t(ex('p'), `${RDFS}range`, ex('D')),
    t(ex('x'), ex('p'), ex('a')),
    t(ex('x'), ex('p'), ex('b')),
    t(ex('a'), `${RDF}type`, ex('D')),
    t(ex('b'), `${RDF}type`, ex('D')),
    t(ex('a'), ex('name'), '"A"'),
    t(ex('b'), ex('name'), '"B"'),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:intersectionOf ( ${ex('C')} ${ex('D')} ) ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:intersectionOf ( ${ex('C')} ${ex('E')} ) ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:unionOf ( ${ex('E')} ${ex('D')} ) ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:unionOf ( ${ex('E')} ${ex('a')} ) ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:complementOf ${ex('E')} ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:complementOf ${ex('D')} ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:someValuesFrom ${ex('D')} ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:someValuesFrom ${ex('E')} ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:allValuesFrom ${ex('D')} ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:hasValue ${ex('a')} ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:hasValue ${ex('missing')} ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:minCardinality 2 ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:minCardinality 3 ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:maxCardinality 2 ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:maxCardinality 1 ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:cardinality 2 ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:minQualifiedCardinality 2 ; owl:onClass ${ex('D')} ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:minQualifiedCardinality 2 ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:maxQualifiedCardinality 1 ; owl:onClass ${ex('D')} ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:qualifiedCardinality 2 ; owl:onClass ${ex('D')} ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a [ a owl:Restriction ; owl:onProperty ${ex('p')} ; owl:someValuesFrom owl:Thing ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`SELECT ?x WHERE { ?x a ${ex('C')} . ?x a ${ex('D')} }`, data), {
    variables: ['x'],
    rows: [{ '?x': ex('x') }],
  });
  assert.deepEqual(run(`SELECT ?x WHERE { ?x a [ owl:onProperty ${ex('p')} ; owl:someValuesFrom ${ex('D')} ] . FILTER (?x != ${ex('missing')}) }`, data), {
    variables: ['x'],
    rows: [{ '?x': ex('x') }],
  });
  assert.deepEqual(run(`SELECT ?x WHERE { ?x a ${ex('C')} . FILTER (bound(?missing)) }`, data), {
    variables: ['x'],
    rows: [],
  });
  assert.deepEqual(run(`SELECT ?x WHERE { ?x a ${ex('C')} . FILTER (!bound(?x) || ?x = ${ex('missing')}) }`, data), {
    variables: ['x'],
    rows: [],
  });
  assert.deepEqual(run(`SELECT ?x WHERE { ?x a [ owl:complementOf ${ex('E')} ] . FILTER (?missing != ${ex('x')}) }`, data), {
    variables: ['x'],
    rows: [],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('C')} . FILTER ("a" = "a") }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('C')} . FILTER ("a" = "b") }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
});

test('query class expressions refuse malformed shapes and unsupported filters', () => {
  expectError(() => run(`ASK { ${ex('x')} a 5 }`), 'E_SEMANTIC_UNSUPPORTED', 'owl-direct-concept');
  assert.deepEqual(
    run(
      `ASK { ${ex('x')} a [ owl:oneOf ( ${ex('x')} ) ] }`,
      graph([
        t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
        t(ex('x'), `${RDF}type`, ex('C')),
      ]),
    ),
    { variables: [], rows: [{ boolean: true }] },
  );
  assert.deepEqual(
    run(
      `ASK { ${ex('x')} a [ owl:oneOf ( ${ex('missing')} ) ] }`,
      graph([
        t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
        t(ex('x'), `${RDF}type`, ex('C')),
      ]),
    ),
    { variables: [], rows: [{ boolean: false }] },
  );
  expectError(
    () => run(`ASK { ${ex('x')} a [ owl:oneOf ( "x" ) ] }`),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a [ owl:onProperty ?p ; owl:someValuesFrom ${ex('C')} ] }`),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:hasValue "x" ] }`),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:minQualifiedCardinality 1 ; owl:onClass "x" ] }`),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:minCardinality ${ex('two')} ] }`),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:maxCardinality "-1" ] }`),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a [ owl:onProperty ${ex('p')} ; owl:someValuesFrom ?y ] }`),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a [ ${ex('p')} ${ex('c')} ] }`),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a [ owl:intersectionOf ?list ] }`),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-list',
  );
});

test('data graphs cover declarations, complex TBox axioms and malformed expressions', () => {
  const data = graph([
    t(ex('c1'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('c2'), `${RDF}type`, `<${RDFS}Class>`),
    t(ex('i'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t(ex('f'), `${RDF}type`, `<${OWL}FunctionalProperty>`),
    t(ex('inf'), `${RDF}type`, `<${OWL}InverseFunctionalProperty>`),
    t(ex('op'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('dp'), `${RDF}type`, `<${OWL}DatatypeProperty>`),
    t(ex('ap'), `${RDF}type`, `<${OWL}AnnotationProperty>`),
    t(ex('ont'), `${RDF}type`, `<${OWL}Ontology>`),
    t(ex('res'), `${RDF}type`, `<${OWL}Restriction>`),
    t('_:decl', `${RDF}type`, `<${OWL}Class>`),
    t('_:typed', `${RDF}type`, ex('c1')),
    t(ex('i'), `${RDF}type`, ex('c1')),
    t(ex('c1'), `${OWL}equivalentClass`, ex('c2')),
    t(ex('c1'), `${OWL}disjointWith`, ex('c3')),
    t(ex('c2'), `${OWL}complementOf`, ex('c4')),
    t(ex('x'), ex('p'), ex('y')),
    t('_:anon', ex('p'), ex('y')),
    t(ex('i'), ex('p'), '_:objectBnode'),
    t(ex('i'), `${OWL}differentFrom`, ex('i')),
    t(ex('c3'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('c4'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('c5'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('c5'), `${RDFS}subClassOf`, `<${OWL}Thing>`),
    t(ex('c5'), `${RDFS}subClassOf`, `<${OWL}Nothing>`),
    t(ex('c5'), `${RDFS}subClassOf`, ex('c1')),
  ]);
  const rows = run(`SELECT ?x WHERE { ?x a ${ex('c1')} }`, data).rows;
  assert.equal(rows.some((row) => row['?x'] === ex('i')), true);
  assert.deepEqual(run(`ASK { ${ex('i')} a ${ex('c2')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('c1')} a ${ex('c5')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  const q = run(`SELECT ?p WHERE { ?p rdfs:domain ${ex('c1')} }`, data);
  assert.equal(q.rows.some((row) => row['?p'] === `<${OWL}Thing>`), false);
  expectError(
    () => run(`ASK { ${ex('x')} a [] }`, graph([
      t(ex('x'), `${RDF}type`, '_:empty'),
    ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a ${ex('C')} }`, graph([
      t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
      t('_:c', `${OWL}intersectionOf`, '_:cell'),
      ...listLines('_:cell', ['_:c']),
      t(ex('D'), `${OWL}equivalentClass`, '_:c'),
    ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a ${ex('C')} }`, graph([
      t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
      t('_:l', `${RDF}first`, ex('C')),
      t('_:r', `${OWL}intersectionOf`, '_:l'),
      t(ex('D'), `${OWL}equivalentClass`, '_:r'),
    ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-list',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a ${ex('C')} }`, graph([
      t('_:l', `${OWL}intersectionOf`, '"literal"'),
      t(ex('D'), `${OWL}equivalentClass`, '_:l'),
    ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-list',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a ${ex('C')} }`, graph([
      t('_:head', `${OWL}intersectionOf`, '_:l'),
      t('_:l', `${RDF}first`, ex('C')),
      t('_:l', `${RDF}rest`, '_:l'),
      t(ex('D'), `${OWL}equivalentClass`, '_:head'),
    ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-list',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a ${ex('C')} }`, graph([
      t(ex('C'), `${RDFS}subClassOf`, '"x"'),
    ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  assert.deepEqual(
    run(
      `ASK { ${ex('x')} a ${ex('C')} }`,
      graph([
        t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
        t(ex('x'), `${RDF}type`, `<${OWL}NamedIndividual>`),
        t(ex('C'), `${OWL}complementOf`, '_:y'),
        t('_:y', `${OWL}oneOf`, '_:list'),
        ...listLines('_:list', [ex('x')]),
      ]),
    ),
    { variables: [], rows: [{ boolean: false }] },
  );
});

test('negation normal form covers complement wrappers for every constructor', () => {
  const wrappers: [string, string[]][] = [
    ['top', [t('_:a', `${OWL}complementOf`, `<${OWL}Thing>`)]],
    ['bottom', [t('_:a', `${OWL}complementOf`, `<${OWL}Nothing>`)]],
    ['named', [t('_:a', `${OWL}complementOf`, ex('C'))]],
    ['double', [
      t('_:a', `${OWL}complementOf`, '_:b'),
      t('_:b', `${OWL}complementOf`, ex('C')),
    ]],
    ['and', [
      t('_:a', `${OWL}complementOf`, '_:r'),
      t('_:r', `${OWL}intersectionOf`, '_:l'),
      ...listLines('_:l', [ex('C'), ex('D')]),
    ]],
    ['or', [
      t('_:a', `${OWL}complementOf`, '_:r'),
      t('_:r', `${OWL}unionOf`, '_:l'),
      ...listLines('_:l', [ex('C'), ex('D')]),
    ]],
    ['some', [
      t('_:a', `${OWL}complementOf`, '_:r'),
      t('_:r', `${OWL}onProperty`, ex('p')),
      t('_:r', `${OWL}someValuesFrom`, ex('C')),
    ]],
    ['all', [
      t('_:a', `${OWL}complementOf`, '_:r'),
      t('_:r', `${OWL}onProperty`, ex('p')),
      t('_:r', `${OWL}allValuesFrom`, ex('C')),
    ]],
    ['min0', [
      t('_:a', `${OWL}complementOf`, '_:r'),
      t('_:r', `${OWL}onProperty`, ex('p')),
      t('_:r', `${OWL}minCardinality`, `"0"^^<${XSD}nonNegativeInteger>`),
    ]],
    ['min2', [
      t('_:a', `${OWL}complementOf`, '_:r'),
      t('_:r', `${OWL}onProperty`, ex('p')),
      t('_:r', `${OWL}minCardinality`, `"2"^^<${XSD}nonNegativeInteger>`),
    ]],
    ['max1', [
      t('_:a', `${OWL}complementOf`, '_:r'),
      t('_:r', `${OWL}onProperty`, ex('p')),
      t('_:r', `${OWL}maxCardinality`, `"1"^^<${XSD}nonNegativeInteger>`),
    ]],
  ];
  for (const [label, lines] of wrappers) {
    const triples = graph([
      t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
      t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
      t(ex('p'), `${RDF}type`, `<${OWL}ObjectProperty>`),
      ...lines,
      t(ex('x'), `${RDF}type`, ex('D')),
    ]);
    const result = run(`ASK { ${ex('x')} a ${ex('C')} }`, triples);
    assert.equal(result.rows.length, 1, label);
  }
});

test('tableau features cover oneOf, disjointness, functionality and cardinality', () => {
  const oneOfData = graph([
    t(ex('A'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), ex('p'), ex('b')),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}allValuesFrom`, '_:o'),
    t('_:o', `${OWL}oneOf`, '_:l'),
    ...listLines('_:l', [ex('a'), ex('b')]),
    t(ex('A'), `${RDFS}subClassOf`, '_:r'),
    t(ex('x'), `${RDF}type`, ex('A')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('A')} }`, oneOfData), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const oneOfBranch = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t(ex('b'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t(ex('x'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t('_:o', `${OWL}oneOf`, '_:l'),
    ...listLines('_:l', [ex('a'), ex('b')]),
    t('_:o', `${RDFS}subClassOf`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('a')} a ${ex('C')} }`, oneOfBranch), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('C')} }`, oneOfBranch), {
    variables: [],
    rows: [{ boolean: false }],
  });
  const disjoint = graph([
    t(ex('P'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('Q'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('P'), `${OWL}disjointWith`, ex('Q')),
    t(ex('a'), `${RDF}type`, ex('P')),
    t(ex('b'), `${RDF}type`, ex('Q')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('a')} a ${ex('Q')} }`, disjoint), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('a')} a ${ex('P')} }`, disjoint), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const functional = graph([
    t(ex('f'), `${RDF}type`, `<${OWL}FunctionalProperty>`),
    t(ex('a'), ex('f'), ex('b')),
    t(ex('a'), ex('f'), ex('c')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('a')} a owl:Nothing }`, functional), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const inverseFunctional = graph([
    t(ex('g'), `${RDF}type`, `<${OWL}InverseFunctionalProperty>`),
    t(ex('a'), ex('g'), ex('c')),
    t(ex('b'), ex('g'), ex('c')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('a')} a owl:Nothing }`, inverseFunctional), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const merged = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('f'), `${RDF}type`, `<${OWL}FunctionalProperty>`),
    t(ex('a'), ex('f'), ex('b')),
    t(ex('a'), `${RDF}type`, ex('C')),
    t('_:s', `${OWL}onProperty`, ex('f')),
    t('_:s', `${OWL}someValuesFrom`, ex('D')),
    t(ex('C'), `${RDFS}subClassOf`, '_:s'),
    t(ex('b'), ex('f'), ex('c')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('b')} a ${ex('D')} }`, merged), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const cyclic = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}someValuesFrom`, ex('C')),
    t(ex('a'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('C')} rdfs:subClassOf ${ex('D')} }`, cyclic), {
    variables: [],
    rows: [{ boolean: false }],
  });
  const minWitness = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}minCardinality`, '"2"'),
    t(ex('a'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('a')} a [ owl:onProperty ${ex('p')} ; owl:minCardinality 2 ] }`, minWitness), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const exact = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}qualifiedCardinality`, '"1"'),
    t('_:r', `${OWL}onClass`, `<${OWL}Thing>`),
    t(ex('a'), `${RDF}type`, ex('C')),
    t(ex('a'), ex('p'), ex('b')),
  ]);
  assert.deepEqual(
    run(
      `ASK { ${ex('a')} a [ owl:onProperty ${ex('p')} ; owl:qualifiedCardinality 1 ; owl:onClass owl:Thing ] }`,
      exact,
    ),
    { variables: [], rows: [{ boolean: true }] },
  );
  const functionalSingle = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('f'), `${RDF}type`, `<${OWL}FunctionalProperty>`),
    t(ex('a'), ex('f'), ex('b')),
    t(ex('a'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(
    run(`ASK { ${ex('a')} a [ owl:onProperty ${ex('f')} ; owl:maxCardinality 1 ] }`, functionalSingle),
    { variables: [], rows: [{ boolean: true }] },
  );
  assert.deepEqual(
    run(`ASK { ${ex('a')} a [ owl:onProperty ${ex('f')} ; owl:cardinality 1 ] }`, functionalSingle),
    { variables: [], rows: [{ boolean: true }] },
  );
  assert.deepEqual(
    run(
      `ASK { ${ex('a')} a [ owl:onProperty ${ex('f')} ; owl:qualifiedCardinality 1 ; owl:onClass owl:Thing ] }`,
      functionalSingle,
    ),
    { variables: [], rows: [{ boolean: true }] },
  );
  assert.deepEqual(
    run(`ASK { ${ex('a')} a [ owl:onProperty ${ex('f')} ; owl:minCardinality 2 ] }`, functionalSingle),
    { variables: [], rows: [{ boolean: false }] },
  );
  const maxZero = graph([
    t(ex('M'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('M'), `${RDFS}subClassOf`, '_:r'),
    t('_:r', `${OWL}onProperty`, ex('q')),
    t('_:r', `${OWL}maxCardinality`, '"0"'),
    t(ex('m'), `${RDF}type`, ex('M')),
  ]);
  assert.deepEqual(
    run(`ASK { ${ex('m')} a [ owl:onProperty ${ex('q')} ; owl:maxCardinality 0 ] }`, maxZero),
    { variables: [], rows: [{ boolean: true }] },
  );
  const allLiteral = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}allValuesFrom`, ex('D')),
    t(ex('a'), `${RDF}type`, ex('C')),
    t(ex('a'), ex('p'), '"lit"'),
  ]);
  assert.deepEqual(run(`ASK { ${ex('a')} a ${ex('C')} }`, allLiteral), {
    variables: [],
    rows: [{ boolean: true }],
  });
});

test('budget limits reject oversized completion graphs and runs', () => {
  const chain = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}someValuesFrom`, ex('C')),
    t(ex('a'), `${RDF}type`, ex('C')),
  ]);
  const witnessQuery = `${STANDARD_PREFIXES}ASK { ${ex('a')} a [ owl:onProperty ${ex('p')} ; owl:someValuesFrom ${ex('C')} ] }`;
  expectError(
    () => evaluateOwlDirectQuery(witnessQuery, chain, { limits: { maxNodes: 1 } }),
    'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED',
  );
  expectError(
    () => evaluateOwlDirectQuery(witnessQuery, chain, { limits: { maxSteps: 1 } }),
    'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED',
  );
  const tight = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(
    evaluateOwlDirectQuery(`ASK { ${ex('a')} a ${ex('C')} }`, tight, { limits: { maxNodes: 10 } }),
    { variables: [], rows: [{ boolean: true }] },
  );
  assert.deepEqual(
    evaluateOwlDirectQuery(`ASK { ${ex('a')} a ${ex('C')} }`, tight, { limits: { maxSteps: 100 } }),
    { variables: [], rows: [{ boolean: true }] },
  );
});

test('type assertions with complex class expressions and sameAs collapse types', () => {
  const data = graph([
    t(ex('a'), `${RDF}type`, '_:and'),
    t('_:and', `${OWL}intersectionOf`, '_:l'),
    ...listLines('_:l', [ex('C'), ex('D')]),
    t(ex('a'), `${OWL}sameAs`, ex('b')),
    t(ex('b'), ex('p'), ex('c')),
    t(ex('x'), `${RDF}type`, ex('C')),
    t(ex('y'), `${RDF}type`, '_:litClass'),
    t('_:litClass', `${OWL}complementOf`, ex('D')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('b')} a ${ex('C')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('b')} a ${ex('D')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`SELECT ?s ?o WHERE { ?s ${ex('p')} ?o }`, data).rows, [
    { '?s': ex('a'), '?o': ex('c') },
    { '?s': ex('b'), '?o': ex('c') },
  ]);
  assert.deepEqual(run(`ASK { ${ex('a')} a [ owl:complementOf ${ex('D')} ] }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('y')} a [ owl:complementOf ${ex('D')} ] }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('y')} a ${ex('D')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
});

test('literal and bnode malformed data surfaces named refusals', () => {
  expectError(
    () => run(`ASK { ${ex('x')} a ${ex('D')} }`, graph([
      t('_:r', `${OWL}onProperty`, '"p"'),
      t('_:r', `${OWL}someValuesFrom`, ex('C')),
      t(ex('D'), `${OWL}equivalentClass`, '_:r'),
    ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
  expectError(
    () => run(`ASK { ${ex('x')} a ${ex('D')} }`, graph([
      t('_:r', `${OWL}onProperty`, ex('p')),
      t('_:r', `${OWL}qualifiedCardinality`, ex('one')),
      t('_:r', `${OWL}onClass`, `<${OWL}Thing>`),
      t(ex('D'), `${OWL}equivalentClass`, '_:r'),
    ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
});

test('multiple types, duplicate axioms and edge-order branches saturate correctly', () => {
  const data = graph([
    t(ex('c1'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('c2'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('p'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('a'), `${RDF}type`, ex('c1')),
    t(ex('a'), `${RDF}type`, ex('c2')),
    t(ex('c2'), `${RDFS}subClassOf`, ex('c1')),
    t(ex('p'), `${RDFS}domain`, ex('c1')),
    t(ex('p'), `${RDFS}domain`, ex('c2')),
    t(ex('p'), `${RDFS}range`, ex('c1')),
    t(ex('p'), `${RDFS}range`, ex('c2')),
    t('_:bd', `${RDFS}domain`, ex('c1')),
    t('_:br', `${RDFS}range`, ex('c2')),
    t(ex('x'), `${RDF}type`, ex('c1')),
    t(ex('p'), `${RDFS}domain`, ex('c1')),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}hasValue`, ex('a')),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('x'), `${RDF}type`, ex('C')),
    t(ex('x'), ex('p'), ex('a')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('a')} a ${ex('c2')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const domains = run(`SELECT ?p WHERE { ?p rdfs:domain ${ex('c1')} }`, data).rows;
  assert.equal(domains.some((row) => row['?p'] === ex('p')), true);
  assert.deepEqual(run(`SELECT * WHERE { ${ex('unknownRole')} rdfs:domain ${ex('c1')} }`, data).rows, []);
  assert.deepEqual(run(`SELECT * WHERE { ?s ${ex('unknownRole')} ?o }`, data).rows, []);
  assert.deepEqual(run(`ASK { ${ex('a')} ${ex('p')} ${ex('c1')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
});

test('oneOf handling covers named, anonymous, nominal and empty-union branches', () => {
  const namedSatisfied = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t(ex('b'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t('_:o', `${OWL}oneOf`, '_:l'),
    ...listLines('_:l', [ex('a'), ex('b')]),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}allValuesFrom`, '_:o'),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t(ex('x'), `${RDF}type`, ex('C')),
    t(ex('x'), ex('p'), ex('a')),
    t(ex('x'), ex('p'), ex('b')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('D')} }`, namedSatisfied), {
    variables: [],
    rows: [{ boolean: false }],
  });
  const namedRejected = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t(ex('b'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t(ex('c'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t('_:o', `${OWL}oneOf`, '_:l'),
    ...listLines('_:l', [ex('a'), ex('b')]),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}allValuesFrom`, '_:o'),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t(ex('x'), `${RDF}type`, ex('C')),
    t(ex('x'), ex('p'), ex('c')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('Nothing')} }`, namedRejected), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const anonymousExisting = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t(ex('b'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t('_:o', `${OWL}oneOf`, '_:l'),
    ...listLines('_:l', [ex('a'), ex('b')]),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}someValuesFrom`, '_:o'),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t(ex('x'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('D')} }`, anonymousExisting), {
    variables: [],
    rows: [{ boolean: false }],
  });
  const anonymousFresh = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t('_:o', `${OWL}oneOf`, '_:l'),
    ...listLines('_:l', [ex('a'), ex('b')]),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}someValuesFrom`, '_:o'),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t(ex('x'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('D')} }`, anonymousFresh), {
    variables: [],
    rows: [{ boolean: false }],
  });
  const conflicting = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('b'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t(ex('C'), `${RDFS}subClassOf`, '_:min'),
    t('_:min', `${OWL}onProperty`, ex('p')),
    t('_:min', `${OWL}minCardinality`, '"2"'),
    t(ex('C'), `${RDFS}subClassOf`, '_:all'),
    t('_:all', `${OWL}onProperty`, ex('p')),
    t('_:all', `${OWL}allValuesFrom`, '_:o'),
    t('_:o', `${OWL}oneOf`, '_:l'),
    ...listLines('_:l', [ex('b')]),
    t(ex('x'), `${RDF}type`, ex('C')),
    t(ex('x'), ex('p'), ex('b')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('Nothing')} }`, conflicting), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const emptyUnion = graph([
    t('_:u', `${OWL}unionOf`, `<${RDF}nil>`),
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('x'), `${RDF}type`, '_:u'),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('C')} }`, emptyUnion), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const satisfiedUnion = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t('_:u', `${OWL}unionOf`, '_:l'),
    ...listLines('_:l', [ex('C'), ex('D')]),
    t(ex('C'), `${RDFS}subClassOf`, '_:u'),
    t(ex('x'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('D')} }`, satisfiedUnion), {
    variables: [],
    rows: [{ boolean: false }],
  });
});

test('double complement and notOneOf GCIs cover nominal negation paths', () => {
  const double = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t('_:one', `${OWL}oneOf`, '_:l'),
    ...listLines('_:l', [ex('x')]),
    t('_:in', `${OWL}complementOf`, '_:one'),
    t('_:out', `${OWL}complementOf`, '_:in'),
    t(ex('C'), `${OWL}equivalentClass`, '_:out'),
    t(ex('x'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('C')} }`, double), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const notNominal = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('a'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t(ex('x'), `${RDF}type`, `<${OWL}NamedIndividual>`),
    t('_:one', `${OWL}oneOf`, '_:l'),
    ...listLines('_:l', [ex('a')]),
    t('_:neg', `${OWL}complementOf`, '_:one'),
    t('_:neg', `${RDFS}subClassOf`, ex('C')),
    t(ex('D'), `${RDFS}subClassOf`, '_:r'),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}someValuesFrom`, ex('D')),
    t(ex('y'), `${RDF}type`, ex('D')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('C')} }`, notNominal), {
    variables: [],
    rows: [{ boolean: true }],
  });
  assert.deepEqual(run(`ASK { ${ex('a')} a ${ex('C')} }`, notNominal), {
    variables: [],
    rows: [{ boolean: false }],
  });
});

test('role pairs dedupe, cache and const mismatches are covered', () => {
  const data = graph([
    t(ex('p'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('q'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('q'), `${RDFS}subPropertyOf`, ex('p')),
    t(ex('a'), `${OWL}sameAs`, ex('b')),
    t(ex('a'), ex('p'), ex('c')),
    t(ex('b'), ex('p'), ex('c')),
    t(ex('a'), ex('q'), ex('c')),
  ]);
  const rows = run(`SELECT ?s ?o WHERE { ?s ${ex('p')} ?o . ?s ${ex('p')} ?o }`, data).rows;
  assert.deepEqual(rows, [
    { '?s': ex('a'), '?o': ex('c') },
    { '?s': ex('b'), '?o': ex('c') },
  ]);
  assert.deepEqual(run(`ASK { ${ex('missing')} ${ex('p')} ?o }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('a')} ${ex('p')} ${ex('missing')} }`, data), {
    variables: [],
    rows: [{ boolean: false }],
  });
  assert.deepEqual(run(`ASK { ${ex('a')} ${ex('p')} ${ex('c')} }`, data), {
    variables: [],
    rows: [{ boolean: true }],
  });
});

test('self-joined variables and anonymous query edges cover closures and filters', () => {
  const data = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, ex('D')),
    t(ex('a'), `${RDF}type`, ex('C')),
    t(ex('p'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('p'), `${RDFS}domain`, ex('C')),
  ]);
  assert.deepEqual(run(`SELECT * WHERE { ?x a ?x }`, data).rows, []);
  assert.deepEqual(run(`SELECT * WHERE { ?p rdfs:domain ?p }`, data).rows, []);
  assert.equal(run(`SELECT ?C WHERE { ?C rdfs:subClassOf ?C }`, data).rows.length > 0, true);
  assert.deepEqual(run(`SELECT ?x WHERE { ?x a ${ex('C')} . FILTER (?x = ?x && bound(?x)) }`, data), {
    variables: ['x'],
    rows: [{ '?x': ex('a') }],
  });
  assert.deepEqual(run(`SELECT ?x WHERE { ?x a ${ex('C')} . FILTER (?x = ${ex('a')} && !(?x != ${ex('a')})) }`, data), {
    variables: ['x'],
    rows: [{ '?x': ex('a') }],
  });
  expectError(() => run('ASK { <urn:ex:x> a [] }'), 'E_SEMANTIC_UNSUPPORTED', 'owl-direct-concept');
  const labeled = run(`ASK {
    ${ex('a')} a _:c .
    _:c owl:onProperty ${ex('p')} .
    _:c owl:someValuesFrom _:f .
    _:c owl:allValuesFrom _:f .
    _:f owl:intersectionOf ( ${ex('C')} ${ex('D')} )
  }`, data);
  assert.equal(labeled.rows.length, 1);
  expectError(
    () =>
      run(`ASK { ${ex('a')} a ${ex('C')} }`, graph([
        t('_:l', `${OWL}intersectionOf`, '_:head'),
        t('_:head', `${RDF}first`, ex('C')),
        t('_:head', `${RDF}rest`, '"bad"'),
        t(ex('D'), `${OWL}equivalentClass`, '_:l'),
      ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-list',
  );
  expectError(
    () =>
      run(`ASK { ${ex('a')} a ${ex('C')} }`, graph([
        t('_:r', `${OWL}onProperty`, ex('p')),
        t('_:r', `${OWL}maxCardinality`, '"abc"'),
        t(ex('D'), `${RDFS}subClassOf`, '_:r'),
      ])),
    'E_SEMANTIC_UNSUPPORTED',
    'owl-direct-concept',
  );
});

test('empty oneOf, merged anonymous witnesses and duplicate role targets are covered', () => {
  const emptyOneOf = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t('_:o', `${OWL}oneOf`, `<${RDF}nil>`),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}someValuesFrom`, '_:o'),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t(ex('x'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('D')} }`, emptyOneOf), {
    variables: [],
    rows: [{ boolean: true }],
  });
  const duplicateTargets = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('p'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('q'), `${RDF}type`, `<${OWL}ObjectProperty>`),
    t(ex('q'), `${RDFS}subPropertyOf`, ex('p')),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}someValuesFrom`, `<${OWL}Thing>`),
    t(ex('x'), `${RDF}type`, ex('C')),
    t(ex('x'), ex('p'), ex('y')),
    t(ex('x'), ex('q'), ex('y')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('D')} }`, duplicateTargets), {
    variables: [],
    rows: [{ boolean: false }],
  });
  const mergedAnonymous = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D1'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D2'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('E'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('f'), `${RDF}type`, `<${OWL}FunctionalProperty>`),
    t(ex('C'), `${RDFS}subClassOf`, '_:r1'),
    t('_:r1', `${OWL}onProperty`, ex('f')),
    t('_:r1', `${OWL}someValuesFrom`, ex('D1')),
    t(ex('C'), `${RDFS}subClassOf`, '_:r2'),
    t('_:r2', `${OWL}onProperty`, ex('f')),
    t('_:r2', `${OWL}someValuesFrom`, ex('D2')),
    t(ex('x'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('E')} }`, mergedAnonymous), {
    variables: [],
    rows: [{ boolean: false }],
  });
  const topWitness = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, '_:r'),
    t('_:r', `${OWL}onProperty`, ex('p')),
    t('_:r', `${OWL}someValuesFrom`, `<${OWL}Thing>`),
    t(ex('x'), `${RDF}type`, ex('C')),
  ]);
  assert.deepEqual(run(`ASK { ${ex('x')} a ${ex('D')} }`, topWitness), {
    variables: [],
    rows: [{ boolean: false }],
  });
});

test('evaluateOwlDirectResult returns term rows and captureResult mirrors encoded rows', () => {
  const triples = graph([
    t(ex('C'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('D'), `${RDF}type`, `<${OWL}Class>`),
    t(ex('C'), `${RDFS}subClassOf`, ex('D')),
    t(ex('a'), `${RDF}type`, ex('C')),
  ]);
  const selectQuery = `${STANDARD_PREFIXES}SELECT ?x WHERE { ?x a ex:D }`;
  const select = evaluateOwlDirectResult(selectQuery, triples);
  assert.equal(select.kind, 'select');
  if (select.kind === 'select') {
    assert.deepEqual(select.variables, ['x']);
    assert.equal(select.rows.length, 1);
    assert.deepEqual(select.rows[0]?.[0], { kind: 'iri', iri: `${EX}a` });
  }
  const ask = evaluateOwlDirectResult(`${STANDARD_PREFIXES}ASK { ex:a a ex:D }`, triples);
  assert.deepEqual(ask, { kind: 'ask', boolean: true });

  let captured: SparqlResult | undefined;
  const encoded = evaluateOwlDirectQuery(selectQuery, triples, {
    captureResult: (result) => {
      captured = result;
    },
  });
  assert.deepEqual(captured, select);
  assert.deepEqual(encoded, { variables: ['x'], rows: [{ '?x': `<${EX}a>` }] });

  const captures: SparqlResult[] = [];
  const encodedAsk = evaluateOwlDirectQuery(`${STANDARD_PREFIXES}ASK { ex:a a ex:C }`, triples, {
    captureResult: (result) => captures.push(result),
  });
  assert.deepEqual(captures, [{ kind: 'ask', boolean: true }]);
  assert.deepEqual(encodedAsk, { variables: [], rows: [{ boolean: true }] });
});
