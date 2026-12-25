import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_OWL_CLASSIFICATION_CACHE,
  OWL_CLASSIFICATION_CACHE_ENTRIES,
  OWL_RDF_BASED_MAX_DERIVATIONS,
  OWL_RDF_BASED_RULES,
  OwlClassificationCache,
  closeOwlRdfBased,
  evaluateOwlDirectQuery,
  parseNTriples,
  serializeTriple,
  type RdfTriple,
} from '../src/ontology/index.ts';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL = 'http://www.w3.org/2002/07/owl#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

function graph(lines: readonly string[]): RdfTriple[] {
  return parseNTriples(lines.join('\n'));
}

function iri(value: string): string {
  return `<${value}>`;
}

function t(subject: string, predicate: string, object: string): string {
  const iriPredicate = predicate.startsWith('<') ? predicate : `<${predicate}>`;
  return `${subject} ${iriPredicate} ${object} .`;
}

function lists(head: string, items: readonly string[], tail = iri(`${RDF}nil`)): string[] {
  const out: string[] = [];
  let current = head;
  items.forEach((item, index) => {
    const next = index === items.length - 1 ? tail : `${head}_${index + 1}`;
    out.push(t(current, `${RDF}first`, item));
    out.push(t(current, `${RDF}rest`, next));
    current = next;
  });
  if (items.length === 0) out.push(t(head, `${RDF}rest`, tail));
  return out;
}

function predicateIri(predicate: string): string {
  return predicate.startsWith('<') ? predicate : `<${predicate}>`;
}

function has(triples: readonly RdfTriple[], subject: string, predicate: string, object: string): boolean {
  const wanted = [subject, predicateIri(predicate), object];
  return triples.some((triple) => {
    const actual = serializeTriple(triple);
    return actual[0] === wanted[0] && actual[1] === wanted[1] && actual[2] === wanted[2];
  });
}

function assertHas(
  triples: readonly RdfTriple[],
  subject: string,
  predicate: string,
  object: string,
): void {
  assert.ok(
    has(triples, subject, predicate, object),
    `missing ${subject} ${predicateIri(predicate)} ${object}`,
  );
}

function prefixes(): string {
  return [
    `PREFIX rdf: <${RDF}>`,
    `PREFIX rdfs: <${RDFS}>`,
    `PREFIX owl: <${OWL}>`,
    `PREFIX xsd: <${XSD}>`,
    '',
  ].join('\n');
}

function ask(query: string, triples: readonly RdfTriple[], regime: 'owl-direct' | 'owl-rdf-based' = 'owl-rdf-based'): boolean {
  const result = evaluateOwlDirectQuery(`${prefixes()}ASK { ${query} }`, triples, { regime });
  assert.deepEqual(result.variables, []);
  assert.equal(result.rows.length, 1);
  return result.rows[0]!.boolean === true;
}

test('OWL RDF-based closure exports its rule set and normalizes derived triples', () => {
  assert.equal(OWL_RDF_BASED_MAX_DERIVATIONS, 20_000);
  assert.equal(OWL_RDF_BASED_RULES.length, 35);
  assert.equal(new Set(OWL_RDF_BASED_RULES).size, OWL_RDF_BASED_RULES.length);
  assert.ok(OWL_RDF_BASED_RULES.includes('prp-symp'));
  assert.ok(OWL_RDF_BASED_RULES.includes('eq-rep-o'));
  assert.deepEqual(closeOwlRdfBased([]), { closure: [], derived: 0, iterations: 0 });

  const single = closeOwlRdfBased(graph([t(iri('urn:a'), `${OWL}sameAs`, iri('urn:b'))]));
  assert.equal(single.derived, single.closure.length - 1);
  assert.ok(single.iterations >= 1);
  assertHas(single.closure, iri('urn:b'), `${OWL}sameAs`, iri('urn:a'));
  for (let index = 1; index < single.closure.length; index += 1) {
    const previous = serializeTriple(single.closure[index - 1]!);
    const current = serializeTriple(single.closure[index]!);
    assert.ok(previous.join('\u0000') < current.join('\u0000'));
  }
});

test('OWL RDF-based closure saturates RDFS, schema and domain/range rules', () => {
  const data = graph([
    t(iri('urn:C'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:D'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:E'), `${RDF}type`, iri(`${RDF}Class`)),
    t(iri('urn:C'), `${RDFS}subClassOf`, iri('urn:D')),
    t(iri('urn:D'), `${RDFS}subClassOf`, iri('urn:E')),
    t(iri('urn:F'), `${RDF}type`, iri(`${RDFS}Class`)),
    t(iri('urn:F'), `${OWL}equivalentClass`, iri('urn:C')),
    t(iri('urn:p'), `${RDF}type`, iri(`${OWL}ObjectProperty`)),
    t(iri('urn:p'), `${RDFS}subPropertyOf`, iri('urn:q')),
    t(iri('urn:q'), `${RDFS}subPropertyOf`, iri('urn:r')),
    t(iri('urn:p'), `${RDFS}domain`, iri('urn:C')),
    t(iri('urn:p'), `${RDFS}domain`, iri('urn:F')),
    t(iri('urn:p'), `${RDFS}range`, iri('urn:D')),
    t(iri('urn:p'), `${RDFS}range`, iri('urn:F')),
    t(iri('urn:p'), `${OWL}equivalentProperty`, iri('urn:p2')),
    t(iri('urn:p2'), `${RDFS}subPropertyOf`, iri('urn:p3')),
    t(iri('urn:p3'), `${RDFS}subPropertyOf`, iri('urn:p2')),
    t(iri('urn:x'), `${RDF}type`, iri('urn:C')),
    t(iri('urn:x'), iri('urn:p'), iri('urn:y')),
    t(iri('urn:y'), `${RDF}type`, iri('urn:D')),
  ]);
  const closed = closeOwlRdfBased(data).closure;
  assertHas(closed, iri('urn:C'), `${RDFS}subClassOf`, iri('urn:E'));
  assertHas(closed, iri('urn:F'), `${RDFS}subClassOf`, iri('urn:C'));
  assertHas(closed, iri('urn:C'), `${RDFS}subClassOf`, iri('urn:F'));
  assertHas(closed, iri('urn:C'), `${OWL}equivalentClass`, iri('urn:F'));
  assertHas(closed, iri('urn:C'), `${RDFS}subClassOf`, iri('urn:C'));
  assertHas(closed, iri('urn:C'), `${RDFS}subClassOf`, iri(`${OWL}Thing`));
  assertHas(closed, iri(`${OWL}Nothing`), `${RDFS}subClassOf`, iri('urn:C'));
  assertHas(closed, iri('urn:C'), `${RDF}type`, iri(`${RDFS}Class`));
  assertHas(closed, iri('urn:p'), `${RDFS}subPropertyOf`, iri('urn:r'));
  assertHas(closed, iri('urn:p2'), `${RDFS}subPropertyOf`, iri('urn:p'));
  assertHas(closed, iri('urn:p'), `${RDFS}subPropertyOf`, iri('urn:p2'));
  assertHas(closed, iri('urn:p2'), `${OWL}equivalentProperty`, iri('urn:p3'));
  assertHas(closed, iri('urn:p'), iri(`${RDF}type`), iri(`${RDF}Property`));
  assertHas(closed, iri('urn:x'), iri(`${RDF}type`), iri('urn:D'));
  assertHas(closed, iri('urn:x'), iri(`${RDF}type`), iri('urn:E'));
  assertHas(closed, iri('urn:x'), iri('urn:q'), iri('urn:y'));
  assertHas(closed, iri('urn:x'), iri('urn:r'), iri('urn:y'));
  assertHas(closed, iri('urn:y'), iri(`${RDF}type`), iri('urn:D'));
  assert.equal(ask(`<urn:x> a <urn:E>`, data), true);
  assert.equal(ask(`<urn:x> <urn:r> <urn:y>`, data), true);
});

test('OWL RDF-based closure derives inverse, symmetric, transitive, chain, functional and inverse-functional facts', () => {
  const data = graph([
    t(iri('urn:p'), `${OWL}inverseOf`, iri('urn:q')),
    t(iri('urn:s'), `${RDF}type`, iri(`${OWL}SymmetricProperty`)),
    t(iri('urn:t'), `${RDF}type`, iri(`${OWL}TransitiveProperty`)),
    t(iri('urn:grand'), `${OWL}propertyChainAxiom`, '_:chain'),
    ...lists('_:chain', [iri('urn:p1'), iri('urn:p2')]),
    t(iri('urn:f'), `${RDF}type`, iri(`${OWL}FunctionalProperty`)),
    t(iri('urn:g'), `${RDF}type`, iri(`${OWL}InverseFunctionalProperty`)),
    t(iri('urn:a'), iri('urn:p'), iri('urn:b')),
    t(iri('urn:c'), iri('urn:q'), iri('urn:d')),
    t(iri('urn:e'), iri('urn:s'), iri('urn:sf')),
    t(iri('urn:g1'), iri('urn:t'), iri('urn:h')),
    t(iri('urn:h'), iri('urn:t'), iri('urn:i')),
    t(iri('urn:j'), iri('urn:p1'), iri('urn:k')),
    t(iri('urn:k'), iri('urn:p2'), iri('urn:l')),
    t(iri('urn:k'), iri('urn:p2'), iri('urn:m2')),
    t(iri('urn:m'), iri('urn:f'), iri('urn:n')),
    t(iri('urn:m'), iri('urn:f'), iri('urn:o')),
    t(iri('urn:u'), iri('urn:g'), iri('urn:v')),
    t(iri('urn:w'), iri('urn:g'), iri('urn:v')),
    t(iri('urn:lit'), iri('urn:s'), `"literal"`),
    t(iri('urn:lit'), iri('urn:p'), `"literal"`),
    t(iri('urn:lit'), iri('urn:t'), `"literal"`),
    t(iri('urn:m'), iri('urn:f'), `"literal"`),
  ]);
  const closed = closeOwlRdfBased(data).closure;
  assertHas(closed, iri('urn:b'), iri('urn:q'), iri('urn:a'));
  assertHas(closed, iri('urn:d'), iri('urn:p'), iri('urn:c'));
  assertHas(closed, iri('urn:sf'), iri('urn:s'), iri('urn:e'));
  assertHas(closed, iri('urn:g1'), iri('urn:t'), iri('urn:i'));
  assertHas(closed, iri('urn:j'), iri('urn:grand'), iri('urn:l'));
  assertHas(closed, iri('urn:j'), iri('urn:grand'), iri('urn:m2'));
  assertHas(closed, iri('urn:n'), `${OWL}sameAs`, iri('urn:o'));
  assertHas(closed, iri('urn:u'), `${OWL}sameAs`, iri('urn:w'));
  assert.equal(ask(`<urn:sf> <urn:s> <urn:e>`, data), true);
  assert.equal(ask(`<urn:j> <urn:grand> <urn:l>`, data), true);
  assert.equal(ask(`<urn:n> owl:sameAs <urn:o>`, data), true);
  assert.equal(ask(`<urn:sf> <urn:s> <urn:e>`, data, 'owl-direct'), false);
});

test('OWL RDF-based closure materializes intersection, union, restriction and oneOf class rules', () => {
  const data = graph([
    t(iri('urn:A'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:B'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:D'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:C'), `${OWL}intersectionOf`, '_:int'),
    ...lists('_:int', [iri('urn:A'), iri('urn:B')]),
    t(iri('urn:U'), `${OWL}unionOf`, '_:uni'),
    ...lists('_:uni', [iri('urn:A'), iri('urn:B')]),
    t(iri('urn:R1'), `${OWL}onProperty`, iri('urn:p')),
    t(iri('urn:R1'), `${OWL}someValuesFrom`, iri('urn:D')),
    t(iri('urn:R2'), `${OWL}onProperty`, iri('urn:p')),
    t(iri('urn:R2'), `${OWL}someValuesFrom`, iri(`${OWL}Thing`)),
    t(iri('urn:R3'), `${OWL}onProperty`, iri('urn:p')),
    t(iri('urn:R3'), `${OWL}allValuesFrom`, iri('urn:D')),
    t(iri('urn:R4'), `${OWL}onProperty`, iri('urn:p')),
    t(iri('urn:R4'), `${OWL}hasValue`, iri('urn:fixed')),
    t(iri('urn:R5'), `${OWL}onProperty`, iri('urn:p')),
    t(iri('urn:R5'), `${OWL}someValuesFrom`, iri('urn:Unused')),
    t(iri('urn:R6'), `${OWL}onProperty`, iri('urn:p')),
    t(iri('urn:R6'), `${OWL}allValuesFrom`, iri('urn:D')),
    t(iri('urn:R7'), `${OWL}onProperty`, iri('urn:p')),
    t(iri('urn:R7'), `${OWL}hasValue`, iri('urn:fixed')),
    t(iri('urn:O'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:O'), `${OWL}oneOf`, '_:one'),
    ...lists('_:one', [iri('urn:a'), iri('urn:b')]),
    t(iri('urn:OEmpty'), `${OWL}oneOf`, iri(`${RDF}nil`)),
    t(iri('urn:X'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:Y'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:X'), `${OWL}disjointWith`, iri('urn:Y')),
    t(iri('urn:Comp'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:Comp'), `${OWL}complementOf`, iri('urn:D')),
    t(iri('urn:xi'), `${RDF}type`, iri('urn:A')),
    t(iri('urn:xi'), `${RDF}type`, iri('urn:B')),
    t(iri('urn:xu'), `${RDF}type`, iri('urn:A')),
    t(iri('urn:xs'), iri('urn:p'), iri('urn:yd')),
    t(iri('urn:yd'), `${RDF}type`, iri('urn:D')),
    t(iri('urn:xt'), iri('urn:p'), iri('urn:z')),
    t(iri('urn:xv'), `${RDF}type`, iri('urn:R3')),
    t(iri('urn:xv'), iri('urn:p'), iri('urn:w')),
    t(iri('urn:xv'), iri('urn:p'), `"literal"`),
    t(iri('urn:xh'), `${RDF}type`, iri('urn:R4')),
    t(iri('urn:xh2'), iri('urn:p'), iri('urn:fixed')),
    t(iri('urn:xd'), `${RDF}type`, iri('urn:X')),
    t(iri('urn:xd'), `${RDF}type`, iri('urn:Y')),
    t(iri('urn:xc'), `${RDF}type`, iri('urn:Comp')),
    t(iri('urn:xc'), `${RDF}type`, iri('urn:D')),
    t(iri('urn:xl'), iri('urn:p'), `"literal"`),
    t(iri('urn:xnot'), iri('urn:p'), iri('urn:other')),
  ]);
  const closed = closeOwlRdfBased(data).closure;
  assertHas(closed, iri('urn:C'), `${RDFS}subClassOf`, iri('urn:A'));
  assertHas(closed, iri('urn:C'), `${RDFS}subClassOf`, iri('urn:B'));
  assertHas(closed, iri('urn:xi'), `${RDF}type`, iri('urn:C'));
  assertHas(closed, iri('urn:xu'), `${RDF}type`, iri('urn:U'));
  assertHas(closed, iri('urn:xs'), `${RDF}type`, iri('urn:R1'));
  assertHas(closed, iri('urn:xs'), `${RDF}type`, iri('urn:R2'));
  assertHas(closed, iri('urn:xt'), `${RDF}type`, iri('urn:R2'));
  assertHas(closed, iri('urn:w'), `${RDF}type`, iri('urn:D'));
  assertHas(closed, iri('urn:xh'), iri('urn:p'), iri('urn:fixed'));
  assertHas(closed, iri('urn:xh2'), `${RDF}type`, iri('urn:R4'));
  assertHas(closed, iri('urn:a'), `${RDF}type`, iri('urn:O'));
  assertHas(closed, iri('urn:b'), `${RDF}type`, iri('urn:O'));
  assertHas(closed, iri('urn:xd'), `${RDF}type`, iri(`${OWL}Nothing`));
  assertHas(closed, iri('urn:xd'), `${RDF}type`, iri('urn:A'));
  assertHas(closed, iri('urn:xc'), `${RDF}type`, iri(`${OWL}Nothing`));
  assert.equal(ask(`<urn:xi> a <urn:C>`, data), true);
  assert.equal(ask(`<urn:xd> a <urn:A>`, data), true);
});

test('OWL RDF-based sameAs closure propagates equality through subjects, predicates and objects', () => {
  const data = graph([
    t(iri('urn:a'), `${OWL}sameAs`, iri('urn:b')),
    t(iri('urn:b'), `${OWL}sameAs`, iri('urn:c')),
    t(iri('urn:b'), iri('urn:p'), `"literal"`),
    t(iri('urn:q'), iri('urn:r'), iri('urn:b')),
    t(iri('urn:p'), `${OWL}sameAs`, iri('urn:p2')),
    t(iri('urn:z'), iri('urn:p2'), iri('urn:o')),
    t('_:bn', `${OWL}sameAs`, iri('urn:a')),
    t(iri('urn:a'), `${OWL}sameAs`, '_:bn'),
    t(iri('urn:a'), `${OWL}sameAs`, `"literal"`),
  ]);
  const closed = closeOwlRdfBased(data).closure;
  assertHas(closed, iri('urn:b'), `${OWL}sameAs`, iri('urn:a'));
  assertHas(closed, iri('urn:a'), `${OWL}sameAs`, iri('urn:c'));
  assertHas(closed, iri('urn:b'), `${OWL}sameAs`, iri('urn:b'));
  assertHas(closed, iri('urn:a'), iri('urn:p'), `"literal"`);
  assertHas(closed, iri('urn:q'), iri('urn:r'), iri('urn:a'));
  assertHas(closed, iri('urn:z'), iri('urn:p'), iri('urn:o'));
  assert.equal(ask(`<urn:a> owl:sameAs <urn:c>`, data), true);
  assert.equal(ask(`<urn:a> <urn:p> "literal"`, data), true);
});

test('OWL RDF-based closure ignores malformed lists, restrictions and non-node roles', () => {
  const data = graph([
    // Malformed property chains: bnode subject, literal head, empty, bnode member, missing link, literal member, cycle.
    t('_:bp', `${OWL}propertyChainAxiom`, iri('_:ignored')),
    t(iri('urn:headLit'), `${OWL}propertyChainAxiom`, `"literal"`),
    t(iri('urn:emptyChain'), `${OWL}propertyChainAxiom`, iri(`${RDF}nil`)),
    t(iri('urn:bnodeChain'), `${OWL}propertyChainAxiom`, '_:bnChain'),
    ...lists('_:bnChain', ['_:member']),
    t(iri('urn:missingChain'), `${OWL}propertyChainAxiom`, '_:missingHead'),
    t(iri('urn:literalChain'), `${OWL}propertyChainAxiom`, '_:literalHead'),
    t('_:literalHead', `${RDF}first`, `"member"`),
    t('_:literalHead', `${RDF}rest`, iri(`${RDF}nil`)),
    t(iri('urn:cycleChain'), `${OWL}propertyChainAxiom`, '_:cycleHead'),
    t('_:cycleHead', `${RDF}first`, iri('urn:p')),
    t('_:cycleHead', `${RDF}rest`, '_:cycleHead'),
    t(iri('urn:singleChain'), `${OWL}propertyChainAxiom`, '_:singleHead'),
    t('_:singleHead', `${RDF}first`, iri('urn:p')),
    t('_:singleHead', `${RDF}rest`, iri(`${RDF}nil`)),
    t(iri('urn:c1'), iri('urn:p'), iri('urn:c2')),
    // Malformed class lists.
    t(iri('urn:badInt'), `${OWL}intersectionOf`, iri(`${RDF}nil`)),
    t(iri('urn:badInt2'), `${OWL}intersectionOf`, `"literal"`),
    t(iri('urn:badInt3'), `${OWL}intersectionOf`, '_:badHead'),
    t(iri('urn:badUni'), `${OWL}unionOf`, iri(`${RDF}nil`)),
    t(iri('urn:badUni2'), `${OWL}unionOf`, `"literal"`),
    t(iri('urn:badOne'), `${OWL}oneOf`, `"literal"`),
    t(iri('urn:badOne2'), `${OWL}oneOf`, '_:badHead'),
    // Malformed restrictions.
    t(iri('urn:badOn'), `${OWL}onProperty`, `"literal"`),
    t(iri('urn:badSome'), `${OWL}someValuesFrom`, `"literal"`),
    t(iri('urn:badAll'), `${OWL}allValuesFrom`, `"literal"`),
    t(iri('urn:RNoProp'), `${OWL}someValuesFrom`, iri('urn:A')),
    t(iri('urn:RNoProp2'), `${OWL}allValuesFrom`, iri('urn:A')),
    t(iri('urn:RNoProp3'), `${OWL}hasValue`, iri('urn:a')),
    // Bnode property declarations and literal-valued edges.
    t('_:bs', `${RDF}type`, iri(`${OWL}SymmetricProperty`)),
    t('_:bt', `${RDF}type`, iri(`${OWL}TransitiveProperty`)),
    t('_:bf', `${RDF}type`, iri(`${OWL}FunctionalProperty`)),
    t('_:bi', `${RDF}type`, iri(`${OWL}InverseFunctionalProperty`)),
    t('_:bi2', iri('_:bi2'), iri('urn:o')),
    t(iri('urn:iv'), iri('urn:p'), iri('urn:o')),
    t(iri('urn:litType'), `${RDF}type`, `"literal"`),
    t(iri('urn:p'), `${OWL}inverseOf`, iri('urn:q')),
    t(iri('urn:invLit'), iri('urn:q'), `"literal"`),
    t(iri('urn:chainLit'), iri('urn:p1'), `"literal"`),
    t(iri('urn:j'), iri('urn:p1'), iri('urn:u')),
    t(iri('urn:validChainHead'), `${OWL}propertyChainAxiom`, '_:validChain'),
    t('_:validChain', `${RDF}first`, iri('urn:p1')),
    t('_:validChain', `${RDF}rest`, '_:validChain2'),
    t('_:validChain2', `${RDF}first`, iri('urn:p2')),
    t('_:validChain2', `${RDF}rest`, iri(`${RDF}nil`)),
    t(iri('urn:gi'), `${RDF}type`, iri(`${OWL}InverseFunctionalProperty`)),
    t('_:bnf', iri('urn:gi'), iri('urn:v2')),
    t(iri('urn:ifLit'), iri('urn:gi'), `"literal"`),
  ]);
  const closed = closeOwlRdfBased(data);
  assert.ok(closed.closure.length >= data.length);
  assertHas(closed.closure, iri('urn:c1'), iri('urn:p'), iri('urn:c2'));
});

test('OWL RDF-based queries keep blank-node individuals through closure and joins', () => {
  const data = graph([
    t(iri('urn:p'), `${RDF}type`, iri(`${OWL}ObjectProperty`)),
    t(iri('urn:c'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:x'), `${RDF}type`, iri(`${OWL}NamedIndividual`)),
    t(iri('urn:y'), `${RDF}type`, iri(`${OWL}NamedIndividual`)),
    t(iri('urn:x'), iri('urn:p'), iri('urn:y')),
    t(iri('urn:y'), `${RDF}type`, iri('urn:c')),
    t(iri('urn:x'), iri('urn:p'), '_:y'),
    t('_:y', `${RDF}type`, iri('urn:c')),
    t('_:y', iri('urn:p'), iri('urn:q')),
    t(iri('urn:q'), `${RDF}type`, iri('urn:c')),
    // An anonymous restriction stays a class expression, not an individual.
    t(iri('urn:z'), `${RDF}type`, '_:r'),
    t('_:r', `${RDF}type`, iri(`${OWL}Restriction`)),
    t('_:r', `${OWL}onProperty`, iri('urn:p')),
    t('_:r', `${OWL}someValuesFrom`, iri('urn:c')),
  ]);
  const result = evaluateOwlDirectQuery(
    `${prefixes()}SELECT ?x ?y WHERE { ?x <urn:p> ?y . ?y a <urn:c> }`,
    data,
    { regime: 'owl-rdf-based' },
  );
  assert.deepEqual(result.variables, ['x', 'y']);
  assert.deepEqual(
    result.rows.map((row) => JSON.stringify(row)).sort(),
    [
      { '?x': '<urn:x>', '?y': '<urn:y>' },
      { '?x': '<urn:x>', '?y': { bnode: 'y' } },
      { '?x': { bnode: 'y' }, '?y': '<urn:q>' },
    ]
      .map((row) => JSON.stringify(row))
      .sort(),
  );
  assert.equal(ask('<urn:y> <urn:p> <urn:q>', data), false);
  assert.equal(ask('_:y <urn:p> <urn:q>', data), true);
});

test('OWL RDF-based closure fails closed on its derivation budget', () => {
  const data = graph([
    t(iri('urn:A'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:B'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:A'), `${RDFS}subClassOf`, iri('urn:B')),
  ]);
  assert.throws(
    () => closeOwlRdfBased(data, { maxDerivedFacts: 2 }),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED');
      assert.equal(error.context?.ruleSet, 'owl-rdf-based');
      assert.equal(error.context?.budget, 2);
      return true;
    },
  );
  assert.throws(
    () => evaluateOwlDirectQuery(`${prefixes()}ASK { ?s ?p ?o }`, data, { regime: 'owl-rdf-based', limits: { maxSteps: 1 } }),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED');
      return true;
    },
  );
});

test('OWL classification cache reuses bases and accounts hits, misses and evictions', () => {
  const none = new OwlClassificationCache(2);
  assert.deepEqual(none.stats(), { size: 0, maxEntries: 2, hits: 0, misses: 0, evictions: 0 });
  assert.equal(OWL_CLASSIFICATION_CACHE_ENTRIES, 8);
  assert.throws(() => new OwlClassificationCache(0), RangeError);
  assert.throws(() => new OwlClassificationCache(1.5), RangeError);
  assert.throws(() => new OwlClassificationCache(-2), RangeError);

  const all = graph([
    t(iri('urn:C'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:a'), `${RDF}type`, iri('urn:C')),
  ]);
  const extra = graph([
    t(iri('urn:D'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:b'), `${RDF}type`, iri('urn:D')),
  ]);
  const third = graph([
    t(iri('urn:E'), `${RDF}type`, iri(`${OWL}Class`)),
    t(iri('urn:c'), `${RDF}type`, iri('urn:E')),
  ]);
  const query = `${prefixes()}ASK { ?x a <urn:C> }`;

  const cache = new OwlClassificationCache(2);
  const first = evaluateOwlDirectQuery(query, all, { regime: 'owl-rdf-based', classificationCache: cache });
  const second = evaluateOwlDirectQuery(query, all, { regime: 'owl-rdf-based', classificationCache: cache });
  assert.deepEqual(first, second);
  assert.deepEqual(cache.stats(), { size: 1, maxEntries: 2, hits: 1, misses: 1, evictions: 0 });

  evaluateOwlDirectQuery(query, all, { regime: 'owl-direct', classificationCache: cache });
  assert.deepEqual(cache.stats(), { size: 2, maxEntries: 2, hits: 1, misses: 2, evictions: 0 });

  evaluateOwlDirectQuery(query, all, { regime: 'owl-rdf-based', limits: { maxSteps: 19_999 }, classificationCache: cache });
  assert.deepEqual(cache.stats(), { size: 2, maxEntries: 2, hits: 1, misses: 3, evictions: 1 });

  const lru = new OwlClassificationCache(2);
  evaluateOwlDirectQuery(`${prefixes()}ASK { ?x a <urn:C> }`, all, { regime: 'owl-rdf-based', classificationCache: lru });
  evaluateOwlDirectQuery(`${prefixes()}ASK { ?x a <urn:D> }`, extra, { regime: 'owl-rdf-based', classificationCache: lru });
  evaluateOwlDirectQuery(`${prefixes()}ASK { ?x a <urn:C> }`, all, { regime: 'owl-rdf-based', classificationCache: lru });
  assert.deepEqual(lru.stats(), { size: 2, maxEntries: 2, hits: 1, misses: 2, evictions: 0 });
  evaluateOwlDirectQuery(`${prefixes()}ASK { ?x a <urn:E> }`, third, { regime: 'owl-rdf-based', classificationCache: lru });
  assert.deepEqual(lru.stats(), { size: 2, maxEntries: 2, hits: 1, misses: 3, evictions: 1 });
  evaluateOwlDirectQuery(`${prefixes()}ASK { ?x a <urn:C> }`, all, { regime: 'owl-rdf-based', classificationCache: lru });
  assert.deepEqual(lru.stats(), { size: 2, maxEntries: 2, hits: 2, misses: 3, evictions: 1 });
  evaluateOwlDirectQuery(`${prefixes()}ASK { ?x a <urn:D> }`, extra, { regime: 'owl-rdf-based', classificationCache: lru });
  assert.deepEqual(lru.stats(), { size: 2, maxEntries: 2, hits: 2, misses: 4, evictions: 2 });

  const bypass = new OwlClassificationCache(1);
  evaluateOwlDirectQuery(query, all, { regime: 'owl-rdf-based', classificationCache: null });
  assert.deepEqual(bypass.stats(), { size: 0, maxEntries: 1, hits: 0, misses: 0, evictions: 0 });
  bypass.clear();
  assert.deepEqual(bypass.stats(), { size: 0, maxEntries: 1, hits: 0, misses: 0, evictions: 0 });

  DEFAULT_OWL_CLASSIFICATION_CACHE.clear();
  evaluateOwlDirectQuery(query, all, { regime: 'owl-rdf-based' });
  evaluateOwlDirectQuery(query, all, { regime: 'owl-rdf-based' });
  assert.equal(DEFAULT_OWL_CLASSIFICATION_CACHE.stats().hits, 1);
  DEFAULT_OWL_CLASSIFICATION_CACHE.clear();
});
