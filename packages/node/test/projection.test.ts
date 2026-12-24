import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  OWL2RL_COVERAGE,
  OWL2RL_DECLARED_RULES,
  OWL2RL_FALSE_HEADED_DECLARED,
  OWL2RL_FALSE_HEADED_IMPLEMENTED,
  OWL2RL_IMPLEMENTED_RULES,
  RDFS_NAMESPACE,
  OWL_NAMESPACE,
} from '../src/ontology/reasoning/reasoning.ts';
import {
  ONTOLOGY_ENTAILMENTS,
  assertProjectionEpoch,
  assertedProjectionDigest,
  buildOntologyDocument,
  buildProjectionSnapshot,
  evaluateProjectionEntail,
  evaluateProjectionQuery,
  evaluateProjectionTraverse,
  evaluateProjectionValidate,
  mapSparqlError,
  materializeProjection,
  resolveOntologyEntailment,
  type ProjectionOntologyRecord,
} from '../src/ontology/projection/projection.ts';
import { RDF_TYPE_IRI, parseNTriples, type RdfTriple } from '../src/ontology/semantics/ontology.ts';

const OWL = 'http://www.w3.org/2002/07/owl#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const SH = 'http://www.w3.org/ns/shacl#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

function tnode(subject: string, predicate: string, object: string): string {
  return `<${subject}> <${predicate}> <${object}> .`;
}

function triplesOf(lines: readonly string[]): RdfTriple[] {
  return parseNTriples(lines.join('\n'));
}

function record(
  ruleSetId: string,
  lines: readonly string[],
  overrides: Partial<ProjectionOntologyRecord> = {},
): ProjectionOntologyRecord {
  const triples = triplesOf(lines);
  return {
    ruleSetId,
    closureEpoch: 1,
    digest: `digest-${ruleSetId}`,
    triples,
    ...overrides,
  };
}

const BASE_ONTOLOGY = [
  tnode('urn:RetailOrder', RDF_TYPE_IRI, `${OWL}Class`),
  tnode('urn:RetailOrder', `${RDFS}subClassOf`, 'urn:Order'),
  tnode('urn:Order', RDF_TYPE_IRI, `${OWL}Class`),
  tnode('urn:hasSku', RDF_TYPE_IRI, `${OWL}DatatypeProperty`),
  tnode('urn:hasSku', `${RDFS}domain`, 'urn:Order'),
  tnode('urn:hasSku', `${RDFS}range`, `${XSD}string`),
  tnode('urn:o1', RDF_TYPE_IRI, 'urn:RetailOrder'),
];

test('projection snapshot orders records, sums epochs and fingerprints documents', () => {
  const second = record('zeta', [tnode('urn:b', RDF_TYPE_IRI, 'urn:B')], {
    closureEpoch: 2,
    shapeId: 'shape-b',
  });
  const first = record('alpha', [tnode('urn:a', RDF_TYPE_IRI, 'urn:A')], {
    shapeId: 'shape-a',
  });
  const snapshot = buildProjectionSnapshot([second, first]);
  assert.equal(snapshot.epoch, 3);
  assert.deepEqual(snapshot.records.map((entry) => entry.ruleSetId), ['alpha', 'zeta']);
  assert.deepEqual(snapshot.shapeIds, ['shape-a', 'shape-b']);
  assert.match(snapshot.documentFingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(snapshot.asserted.length, 2);
  const minimal = buildProjectionSnapshot([record('solo', [])]);
  assert.deepEqual(minimal.shapeIds, []);
  assert.equal(minimal.epoch, 1);
  const empty = buildProjectionSnapshot([]);
  assert.equal(empty.epoch, 0);
  assert.deepEqual(empty.asserted, []);
});

test('entailment resolution keeps a closed regime set', () => {
  assert.deepEqual([...ONTOLOGY_ENTAILMENTS], ['none', 'rdfs', 'rl']);
  for (const regime of ONTOLOGY_ENTAILMENTS) {
    assert.equal(resolveOntologyEntailment(regime), regime);
  }
  for (const bad of ['owl2rl', 5, null, undefined]) {
    assert.throws(
      () => resolveOntologyEntailment(bad),
      (error: unknown) => error instanceof NovaError && error.code === 'E_ONTOLOGY_BAD_QUERY',
    );
  }
});

test('epoch fence accepts equal epochs and fences stale or ahead reads', () => {
  assert.doesNotThrow(() => assertProjectionEpoch(5, 5));
  assert.throws(
    () => assertProjectionEpoch(4, 5),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_ONTOLOGY_EPOCH_FENCED');
      assert.equal(error.status, 409);
      assert.equal(error.retryable, true);
      assert.deepEqual(error.context, { publishedClosureEpoch: 5 });
      return true;
    },
  );
});

test('materialization reports none, rdfs and rl closure with stable digests', () => {
  const snapshot = buildProjectionSnapshot([record('rs', BASE_ONTOLOGY)]);
  const none = materializeProjection(snapshot, 'none', 64);
  assert.equal(none.derived, 0);
  assert.equal(none.iterations, 0);
  assert.equal(none.reachedFixpoint, true);
  assert.equal(none.inconsistencies, 0);
  assert.equal(none.closureDigest, assertedProjectionDigest(snapshot));
  assert.match(none.closureDigest, /^sha256:[0-9a-f]{64}$/);
  const rdfs = materializeProjection(snapshot, 'rdfs', 64);
  assert.ok(rdfs.derived > 0);
  assert.equal(rdfs.reachedFixpoint, true);
  assert.ok(rdfs.closure.some((triple) => triple.subject.kind === 'iri'
    && triple.subject.iri === 'urn:o1'
    && triple.predicate === RDF_TYPE_IRI
    && triple.object.kind === 'iri'
    && triple.object.iri === 'urn:Order'));
  const rl = materializeProjection(snapshot, 'rl', 64);
  assert.ok(rl.derived >= rdfs.derived);
  assert.equal(rl.reachedFixpoint, true);
  const again = materializeProjection(snapshot, 'rdfs', 64);
  assert.equal(again.closureDigest, rdfs.closureDigest);
  const capped = materializeProjection(
    buildProjectionSnapshot([
      record('chain', [
        tnode('urn:Sub1', `${RDFS}subClassOf`, 'urn:Sub2'),
        tnode('urn:Sub2', `${RDFS}subClassOf`, 'urn:Sub3'),
        tnode('urn:Sub3', `${RDFS}subClassOf`, 'urn:Sub4'),
        tnode('urn:x', RDF_TYPE_IRI, 'urn:Sub1'),
      ]),
    ]),
    'rdfs',
    0,
  );
  assert.equal(capped.reachedFixpoint, false);
  assert.ok(capped.iterations > 0);
});

test('reasoning inconsistency is reported rather than thrown by materialization', () => {
  const snapshot = buildProjectionSnapshot([
    record('conflict', [
      tnode('urn:Person', `${OWL}disjointWith`, 'urn:Robot'),
      tnode('urn:x', RDF_TYPE_IRI, 'urn:Person'),
      tnode('urn:x', RDF_TYPE_IRI, 'urn:Robot'),
    ]),
  ]);
  const report = evaluateProjectionEntail(snapshot, 64);
  assert.equal(report.consistent, false);
  assert.equal(report.inconsistencies, 1);
  // Vocabulary axioms (rdf1, rdfs6, rdfs10) still fire; inconsistency is only reported.
  assert.ok(report.derived > 0);
  assert.deepEqual(report.coverage, OWL2RL_COVERAGE);
  assert.equal(report.coverage.implemented, OWL2RL_IMPLEMENTED_RULES.length);
  assert.equal(report.coverage.declared, OWL2RL_DECLARED_RULES);
  assert.equal(report.coverage.falseHeadedImplemented, OWL2RL_FALSE_HEADED_IMPLEMENTED.length);
  assert.equal(report.coverage.falseHeadedDeclared, OWL2RL_FALSE_HEADED_DECLARED);
  assert.equal(report.coverage.declared, 78);
  assert.equal(report.coverage.falseHeadedDeclared, 17);
  assert.match(report.fingerprint, /^sha256:/);
  assert.match(report.closureDigest, /^sha256:/);
});

test('query face evaluates SPARQL under the chosen entailment regime', () => {
  const snapshot = buildProjectionSnapshot([record('rs', BASE_ONTOLOGY)]);
  const query = `SELECT ?c WHERE { ?c <${RDF_TYPE_IRI}> <urn:Order> }`;
  const none = evaluateProjectionQuery(snapshot, {
    query,
    entailment: 'none',
    maxIterations: 64,
  });
  assert.deepEqual(none.rows, []);
  assert.deepEqual(none.operators, ['BGP']);
  const rl = evaluateProjectionQuery(snapshot, {
    query,
    entailment: 'rl',
    maxIterations: 64,
  });
  assert.deepEqual(rl.rows, [{ '?c': '<urn:o1>' }]);
  assert.equal(rl.closure.entailment, 'rl');
  assert.throws(
    () => evaluateProjectionQuery(snapshot, { query: '', entailment: 'none', maxIterations: 64 }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_ONTOLOGY_BAD_QUERY',
  );
  assert.throws(
    () => evaluateProjectionQuery(snapshot, { query: 7, entailment: 'none', maxIterations: 64 }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_ONTOLOGY_BAD_QUERY',
  );
  assert.throws(
    () => evaluateProjectionQuery(snapshot, {
      query: 'SELECT ?c WHERE {',
      entailment: 'none',
      maxIterations: 64,
    }),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_ONTOLOGY_BAD_QUERY');
      assert.deepEqual(error.context, { cause: 'SPARQL_PARSE_ERROR' });
      return true;
    },
  );
  assert.throws(
    () => evaluateProjectionQuery(snapshot, {
      query: 'INSERT DATA { <urn:a> <urn:b> <urn:c> }',
      entailment: 'none',
      maxIterations: 64,
    }),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_ONTOLOGY_BAD_QUERY');
      assert.deepEqual(error.context, { cause: 'WRITE_STATEMENT_REJECTED' });
      return true;
    },
  );
});

test('SPARQL error mapper preserves non-SPARQL failures', () => {
  const original = new Error('internal failure');
  assert.throws(
    () => mapSparqlError(original),
    (error: unknown) => error === original,
  );
  const snapshot = buildProjectionSnapshot([record('rs', BASE_ONTOLOGY)]);
  assert.throws(
    () => evaluateProjectionQuery(snapshot, {
      query: 'SELECT ?s WHERE { ?s ?p ?o . SERVICE ?svc { ?s ?p ?o } }',
      entailment: 'none',
      maxIterations: 64,
    }),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_ONTOLOGY_BAD_QUERY');
      assert.deepEqual(error.context, { cause: 'SERVICE_IRI_NOT_ALLOWED' });
      return true;
    },
  );
  assert.throws(
    () => mapSparqlError(new NovaError('SERVICE_IRI_NOT_ALLOWED', 'blocked')),
    (error: unknown) => error instanceof NovaError && error.code === 'E_ONTOLOGY_BAD_QUERY',
  );
});

test('validate face closes over asserted facts, checks shapes and reports components', () => {
  const shapeLines = [
    ...BASE_ONTOLOGY,
    tnode('urn:novadb:shape:retail', RDF_TYPE_IRI, `${SH}NodeShape`),
    tnode('urn:novadb:shape:retail', `${SH}targetClass`, 'urn:Order'),
    tnode('urn:novadb:shape:retail', `${SH}property`, 'urn:ps-sku'),
    tnode('urn:ps-sku', `${SH}path`, 'urn:hasSku'),
    `<urn:ps-sku> <${SH}minCount> "1"^^<${XSD}integer> .`,
  ];
  const snapshot = buildProjectionSnapshot([
    record('retail', shapeLines, { shapeId: 'retail' }),
  ]);
  const missing = evaluateProjectionValidate(snapshot, [], 64);
  assert.equal(missing.conforms, false);
  assert.equal(missing.results, 1);
  assert.deepEqual(missing.byComponent, { minCount: 1 });
  assert.deepEqual(missing.focusCensus, { retail: 1 });
  assert.match(missing.closureDigest, /^sha256:/);
  const supplied = evaluateProjectionValidate(
    snapshot,
    triplesOf(['<urn:o1> <urn:hasSku> "SKU-1" .']),
    64,
  );
  assert.equal(supplied.conforms, true);
  assert.equal(supplied.results, 0);
  assert.deepEqual(supplied.byComponent, {});
  assert.deepEqual(supplied.focusCensus, { retail: 1 });
  const withoutShapes = evaluateProjectionValidate(
    buildProjectionSnapshot([record('plain', BASE_ONTOLOGY)]),
    [],
    64,
  );
  assert.equal(withoutShapes.conforms, true);
  assert.deepEqual(withoutShapes.focusCensus, {});
  const multiple = buildProjectionSnapshot([
    record('retail', shapeLines, { shapeId: 'retail' }),
    record('retail2', [
      tnode('urn:novadb:shape:other', RDF_TYPE_IRI, `${SH}NodeShape`),
      tnode('urn:novadb:shape:other', `${SH}targetClass`, 'urn:Order'),
      tnode('urn:novadb:shape:other', `${SH}property`, 'urn:ps-sku-2'),
      tnode('urn:ps-sku-2', `${SH}path`, 'urn:hasSku'),
      `<urn:ps-sku-2> <${SH}minCount> "2"^^<${XSD}integer> .`,
    ], { shapeId: 'other' }),
  ]);
  const combined = evaluateProjectionValidate(multiple, [], 64);
  assert.equal(combined.results, 2);
  assert.deepEqual(combined.byComponent, { minCount: 2 });
  assert.deepEqual(combined.focusCensus, { other: 1, retail: 1 });
});

test('document view compiles classes, labels and property kinds deterministically', () => {
  const lines = [
    tnode('urn:Z', RDF_TYPE_IRI, `${RDFS}Class`),
    tnode('urn:A', RDF_TYPE_IRI, `${OWL}Class`),
    tnode('urn:A', `${RDFS}subClassOf`, 'urn:Z'),
    tnode('urn:A', `${RDFS}subClassOf`, 'urn:B'),
    tnode('urn:B', RDF_TYPE_IRI, `${OWL}Class`),
    tnode('urn:B', `${RDFS}subClassOf`, 'urn:A'),
    '<urn:A> <' + RDFS + 'label> "Second" .',
    '<urn:A> <' + RDFS + 'label> "First" .',
    tnode('urn:A', RDF_TYPE_IRI, `${OWL}Class`),
    '<urn:labelOnly> <' + RDFS + 'label> "literal" .',
    tnode('urn:obj', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
    tnode('urn:obj', `${RDFS}domain`, 'urn:A'),
    tnode('urn:obj', `${RDFS}range`, 'urn:B'),
    tnode('urn:dt', RDF_TYPE_IRI, `${OWL}DatatypeProperty`),
    tnode('urn:dt', `${RDFS}domain`, 'urn:A'),
    tnode('urn:dt', `${RDFS}range`, `${XSD}string`),
    tnode('urn:untypedString', `${RDFS}domain`, 'urn:A'),
    tnode('urn:untypedString', `${RDFS}range`, `${XSD}string`),
    tnode('urn:untypedObject', `${RDFS}domain`, 'urn:A'),
    tnode('urn:untypedObject', `${RDFS}range`, 'urn:B'),
    tnode('urn:noRange', `${RDFS}domain`, 'urn:A'),
    tnode('urn:multiDomain', `${RDFS}domain`, 'urn:Z'),
    tnode('urn:multiDomain', `${RDFS}domain`, 'urn:A'),
    tnode('urn:multiDomain', `${RDFS}range`, 'urn:Z'),
    '<urn:ignored> <' + RDFS + 'domain> "not-an-iri" .',
    tnode('urn:badLabel', RDF_TYPE_IRI, `${OWL}Class`),
    '<urn:badLabel> <' + RDFS + 'label> "tag"@en .',
  ];
  const view = buildOntologyDocument(triplesOf(lines));
  assert.deepEqual(view.classes.map((entry) => entry.id), ['A', 'B', 'Z', 'badLabel'].map((id) => `urn:${id}`));
  const a = view.classes.find((entry) => entry.id === 'urn:A')!;
  assert.equal(a.label, 'First');
  assert.deepEqual(a.subClassOf, ['urn:B', 'urn:Z']);
  assert.equal(view.classes.find((entry) => entry.id === 'urn:B')!.label, 'urn:B');
  assert.equal(view.classes.find((entry) => entry.id === 'urn:badLabel')!.label, 'tag');
  const byId = new Map(view.properties.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('urn:obj')!.kind, 'object');
  assert.equal(byId.get('urn:obj')!.label, 'urn:obj');
  assert.equal(byId.get('urn:dt')!.kind, 'datatype');
  assert.equal(byId.get('urn:untypedString')!.kind, 'datatype');
  assert.equal(byId.get('urn:untypedObject')!.kind, 'object');
  assert.equal(byId.get('urn:noRange')!.kind, 'datatype');
  assert.equal(byId.get('urn:noRange')!.range, null);
  assert.equal(byId.get('urn:multiDomain')!.domain, 'urn:A');
  assert.deepEqual(view.properties.map((entry) => entry.id), [
    'urn:dt',
    'urn:ignored',
    'urn:multiDomain',
    'urn:noRange',
    'urn:obj',
    'urn:untypedObject',
    'urn:untypedString',
  ]);
  assert.equal(byId.get('urn:ignored')!.domain, null);
});

const TRAVERSE_ONTOLOGY = [
  tnode('urn:A', RDF_TYPE_IRI, `${OWL}Class`),
  tnode('urn:B', RDF_TYPE_IRI, `${OWL}Class`),
  tnode('urn:C', RDF_TYPE_IRI, `${OWL}Class`),
  tnode('urn:D', RDF_TYPE_IRI, `${OWL}Class`),
  tnode('urn:SubA', RDF_TYPE_IRI, `${OWL}Class`),
  tnode('urn:SubA', `${RDFS}subClassOf`, 'urn:A'),
  tnode('urn:Z', RDF_TYPE_IRI, `${OWL}Class`),
  tnode('urn:pAB', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
  tnode('urn:pAB', `${RDFS}domain`, 'urn:A'),
  tnode('urn:pAB', `${RDFS}range`, 'urn:B'),
  tnode('urn:pAX', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
  tnode('urn:pAX', `${RDFS}domain`, 'urn:A'),
  tnode('urn:pAX', `${RDFS}range`, 'urn:External'),
  tnode('urn:pBA', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
  tnode('urn:pBA', `${RDFS}domain`, 'urn:B'),
  tnode('urn:pBA', `${RDFS}range`, 'urn:A'),
  tnode('urn:pBC', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
  tnode('urn:pBC', `${RDFS}domain`, 'urn:B'),
  tnode('urn:pBC', `${RDFS}range`, 'urn:C'),
  tnode('urn:pCD', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
  tnode('urn:pCD', `${RDFS}domain`, 'urn:C'),
  tnode('urn:pCD', `${RDFS}range`, 'urn:D'),
  tnode('urn:name', RDF_TYPE_IRI, `${OWL}DatatypeProperty`),
  tnode('urn:name', `${RDFS}domain`, 'urn:B'),
  tnode('urn:pZX', RDF_TYPE_IRI, `${OWL}ObjectProperty`),
  tnode('urn:pZX', `${RDFS}domain`, 'urn:Z'),
  tnode('urn:pZX', `${RDFS}range`, 'urn:External'),
  tnode('urn:cycle1', `${RDFS}subClassOf`, 'urn:cycle2'),
  tnode('urn:cycle2', `${RDFS}subClassOf`, 'urn:cycle1'),
];

test('traverse walks licensed typed hops with deterministic census and caps', () => {
  const document = buildOntologyDocument(triplesOf(TRAVERSE_ONTOLOGY));
  const traversal = evaluateProjectionTraverse(document, { start: 'urn:A', hopCap: 2 });
  assert.equal(traversal.depth, 2);
  assert.equal(traversal.truncated, true);
  assert.deepEqual(traversal.paths, [
    { start: 'urn:A', hops: [{ property: 'urn:pAB', to: 'urn:B' }], end: 'urn:B' },
    {
      start: 'urn:A',
      hops: [
        { property: 'urn:pAB', to: 'urn:B' },
        { property: 'urn:pBC', to: 'urn:C' },
      ],
      end: 'urn:C',
    },
  ]);
  assert.deepEqual(traversal.census, { expanded: 2, refused: 1, external: 1, revisits: 1 });
  const full = evaluateProjectionTraverse(document, { start: 'urn:A', hopCap: 3 });
  assert.equal(full.depth, 3);
  assert.equal(full.truncated, false);
  assert.equal(full.paths.length, 3);
  const zero = evaluateProjectionTraverse(document, { start: 'urn:A', hopCap: 0 });
  assert.equal(zero.depth, 0);
  assert.deepEqual(zero.paths, []);
  assert.equal(zero.truncated, true);
  const zeroExternal = evaluateProjectionTraverse(document, { start: 'urn:Z', hopCap: 0 });
  assert.equal(zeroExternal.truncated, false);
  const inherited = evaluateProjectionTraverse(document, { start: 'urn:SubA', hopCap: 1 });
  assert.equal(inherited.paths[0]!.start, 'urn:SubA');
  assert.equal(inherited.paths[0]!.end, 'urn:B');
  const cycle = evaluateProjectionTraverse(document, { start: 'urn:cycle1', hopCap: 1 });
  assert.equal(cycle.depth, 0);
  assert.equal(cycle.truncated, false);
});

test('traverse rejects malformed caps and unknown start classes by name', () => {
  const document = buildOntologyDocument(triplesOf(TRAVERSE_ONTOLOGY));
  for (const hopCap of [-1, 1.5, '2', undefined]) {
    assert.throws(
      () => evaluateProjectionTraverse(document, { start: 'urn:A', hopCap }),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_ONTOLOGY_BAD_QUERY');
        assert.equal(error.status, 422);
        return true;
      },
    );
  }
  for (const start of ['', 7, undefined]) {
    assert.throws(
      () => evaluateProjectionTraverse(document, { start, hopCap: 1 }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_ONTOLOGY_BAD_QUERY',
    );
  }
  assert.throws(
    () => evaluateProjectionTraverse(document, { start: 'urn:Missing', hopCap: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_ONTOLOGY_UNKNOWN_IRI');
      assert.equal(error.status, 404);
      assert.deepEqual(error.context, { start: 'urn:Missing' });
      return true;
    },
  );
});

test('document view tolerates literals on domain and empty graphs', () => {
  const empty = buildOntologyDocument([]);
  assert.deepEqual(empty.classes, []);
  assert.deepEqual(empty.properties, []);
  const withLiteral = buildOntologyDocument(
    triplesOf(['<urn:p> <' + RDFS + 'domain> "text" .']),
  );
  assert.deepEqual(withLiteral.properties, [
    { id: 'urn:p', label: 'urn:p', domain: null, range: null, kind: 'datatype' },
  ]);
  assert.match(assertedProjectionDigest(buildProjectionSnapshot([])), /^sha256:/);
});

test('reasoning coverage tables keep declared and implemented counts explicit', () => {
  assert.equal(new Set(OWL2RL_IMPLEMENTED_RULES).size, OWL2RL_IMPLEMENTED_RULES.length);
  assert.ok(OWL2RL_COVERAGE.implemented <= OWL2RL_COVERAGE.declared);
  assert.equal(RDFS_NAMESPACE, 'http://www.w3.org/2000/01/rdf-schema#');
  assert.equal(OWL_NAMESPACE, 'http://www.w3.org/2002/07/owl#');
});
