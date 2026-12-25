import { NovaError } from '../../errors.ts';
import {
  RDF_TYPE_IRI,
  normalizeTriples,
  serializeTriple,
  termEquals,
  type RdfSubject,
  type RdfTerm,
  type RdfTriple,
} from '../semantics/ontology.ts';
import { at, groupByPredicate, objectIri, subjectIri, type DerivationIndex } from '../support/rdf-index.ts';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL = 'http://www.w3.org/2002/07/owl#';
const RDF_FIRST = `${RDF}first`;
const RDF_REST = `${RDF}rest`;
const RDF_NIL = `${RDF}nil`;
const RDF_PROPERTY = `${RDF}Property`;
const RDFS_SUBCLASS = `${RDFS}subClassOf`;
const RDFS_SUBPROPERTY = `${RDFS}subPropertyOf`;
const RDFS_DOMAIN = `${RDFS}domain`;
const RDFS_RANGE = `${RDFS}range`;
const OWL_THING = `${OWL}Thing`;
const OWL_NOTHING = `${OWL}Nothing`;
const OWL_CLASS = `${OWL}Class`;
const RDFS_CLASS = `${RDFS}Class`;
const OWL_EQUIVALENT_CLASS = `${OWL}equivalentClass`;
const OWL_EQUIVALENT_PROPERTY = `${OWL}equivalentProperty`;
const OWL_DISJOINT_WITH = `${OWL}disjointWith`;
const OWL_COMPLEMENT_OF = `${OWL}complementOf`;
const OWL_INVERSE_OF = `${OWL}inverseOf`;
const OWL_SYMMETRIC_PROPERTY = `${OWL}SymmetricProperty`;
const OWL_TRANSITIVE_PROPERTY = `${OWL}TransitiveProperty`;
const OWL_FUNCTIONAL_PROPERTY = `${OWL}FunctionalProperty`;
const OWL_INVERSE_FUNCTIONAL_PROPERTY = `${OWL}InverseFunctionalProperty`;
const OWL_PROPERTY_CHAIN_AXIOM = `${OWL}propertyChainAxiom`;
const OWL_SAME_AS = `${OWL}sameAs`;
const OWL_ON_PROPERTY = `${OWL}onProperty`;
const OWL_SOME_VALUES_FROM = `${OWL}someValuesFrom`;
const OWL_ALL_VALUES_FROM = `${OWL}allValuesFrom`;
const OWL_HAS_VALUE = `${OWL}hasValue`;
const OWL_INTERSECTION_OF = `${OWL}intersectionOf`;
const OWL_UNION_OF = `${OWL}unionOf`;
const OWL_ONE_OF = `${OWL}oneOf`;

/** Default derivation bound for one OWL 2 RDF-Based closure. */
export const OWL_RDF_BASED_MAX_DERIVATIONS = 20_000;

/** Rule identifiers implemented by the OWL 2 RDF-Based forward-chaining rule set. */
export const OWL_RDF_BASED_RULES = [
  'rdf1',
  'rdfs2',
  'rdfs3',
  'rdfs5',
  'rdfs7',
  'rdfs9',
  'rdfs11',
  'scm-cls',
  'scm-eqc1',
  'scm-eqc2',
  'scm-eqp1',
  'scm-eqp2',
  'prp-inv1',
  'prp-inv2',
  'prp-symp',
  'prp-trp',
  'prp-spo2',
  'prp-fp',
  'prp-ifp',
  'cax-dw',
  'cls-com',
  'cls-int1',
  'cls-int2',
  'cls-uni',
  'cls-svf1',
  'cls-svf2',
  'cls-avf',
  'cls-hv1',
  'cls-hv2',
  'cls-oo',
  'eq-sym',
  'eq-trans',
  'eq-rep-s',
  'eq-rep-p',
  'eq-rep-o',
] as const;

/** Rule identifier implemented by the forward-chaining OWL RDF-Based closure. */
export type OwlRdfBasedRule = (typeof OWL_RDF_BASED_RULES)[number];

/** Options accepted by {@link closeOwlRdfBased}. */
export interface OwlRdfBasedOptions {
  /** Maximum number of derived triples before the closure fails closed. */
  readonly maxDerivedFacts?: number;
}

/** Deterministic closure result. */
export interface OwlRdfBasedClosure {
  /** Normalized input triples followed by every derived triple, sorted canonically. */
  readonly closure: readonly RdfTriple[];
  /** Number of triples derived by the rule set (input triples are not counted). */
  readonly derived: number;
  /** Number of productive saturation rounds. */
  readonly iterations: number;
}

interface RuleGraph {
  readonly triples: RdfTriple[];
  readonly keys: Set<string>;
  derived: number;
  readonly maxDerived: number;
}

interface RuleContext {
  readonly graph: RuleGraph;
  readonly terms: Map<string, RdfTerm>;
}

interface TypeIndex {
  readonly byNode: Map<string, Set<string>>;
  readonly byClass: Map<string, Set<string>>;
}

function nodeKey(term: RdfTerm): string | null {
  if (term.kind === 'iri') return term.iri;
  if (term.kind === 'bnode') return `_:${term.label}`;
  return null;
}

function subjectKey(subject: RdfSubject): string {
  return subject.kind === 'iri' ? subject.iri : `_:${subject.label}`;
}

function tripleKey(triple: RdfTriple): string {
  return serializeTriple(triple).join('\u0000');
}

function addTriple(ctx: RuleContext, triple: RdfTriple): boolean {
  const key = tripleKey(triple);
  if (ctx.graph.keys.has(key)) return false;
  if (ctx.graph.derived >= ctx.graph.maxDerived) {
    throw new NovaError(
      'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED',
      `OWL RDF-based closure exceeded ${ctx.graph.maxDerived} derived facts`,
      {
        ruleSet: 'owl-rdf-based',
        derivations: ctx.graph.derived + 1,
        budget: ctx.graph.maxDerived,
      },
    );
  }
  ctx.graph.keys.add(key);
  ctx.graph.triples.push(triple);
  ctx.graph.derived += 1;
  return true;
}

function termOf(ctx: RuleContext, key: string): RdfTerm {
  return ctx.terms.get(key) ?? { kind: 'iri', iri: key };
}

function subjectOf(ctx: RuleContext, key: string): RdfSubject {
  return termOf(ctx, key) as RdfSubject;
}

function addType(ctx: RuleContext, node: string, cls: string): boolean {
  return addTriple(ctx, { subject: subjectOf(ctx, node), predicate: RDF_TYPE_IRI, object: termOf(ctx, cls) });
}

function addNodeTriple(
  ctx: RuleContext,
  subject: string,
  predicate: string,
  object: string,
): boolean {
  return addTriple(ctx, {
    subject: subjectOf(ctx, subject),
    predicate,
    object: termOf(ctx, object),
  });
}

function addEdge(ctx: RuleContext, subject: string, predicate: string, object: RdfTerm): boolean {
  return addTriple(ctx, { subject: subjectOf(ctx, subject), predicate, object });
}

function nodePairs(index: DerivationIndex, predicate: string): [string, string][] {
  const pairs: [string, string][] = [];
  for (const triple of at(index, predicate)) {
    const object = nodeKey(triple.object);
    if (object !== null) pairs.push([subjectKey(triple.subject), object]);
  }
  return pairs;
}

function iriPairs(index: DerivationIndex, predicate: string): [string, string][] {
  const pairs: [string, string][] = [];
  for (const triple of at(index, predicate)) {
    const object = objectIri(triple);
    if (triple.subject.kind === 'iri' && object !== null) {
      pairs.push([triple.subject.iri, object]);
    }
  }
  return pairs;
}

function buildTypes(snapshot: readonly RdfTriple[]): TypeIndex {
  const byNode = new Map<string, Set<string>>();
  const byClass = new Map<string, Set<string>>();
  for (const triple of snapshot) {
    if (triple.predicate !== RDF_TYPE_IRI) continue;
    const cls = nodeKey(triple.object);
    if (cls === null) continue;
    const node = subjectKey(triple.subject);
    const classes = byNode.get(node);
    if (classes === undefined) byNode.set(node, new Set([cls]));
    else classes.add(cls);
    const nodes = byClass.get(cls);
    if (nodes === undefined) byClass.set(cls, new Set([node]));
    else nodes.add(node);
  }
  return { byNode, byClass };
}

function buildTerms(triples: readonly RdfTriple[]): Map<string, RdfTerm> {
  const terms = new Map<string, RdfTerm>();
  const remember = (term: RdfTerm): void => {
    const key = nodeKey(term);
    if (key !== null && !terms.has(key)) terms.set(key, term);
  };
  for (const triple of triples) {
    remember(triple.subject);
    remember(triple.object);
  }
  return terms;
}

function readNodeList(index: DerivationIndex, head: string): string[] | null {
  if (head === RDF_NIL) return [];
  const first = new Map<string, RdfTerm>();
  for (const triple of at(index, RDF_FIRST)) first.set(subjectKey(triple.subject), triple.object);
  const rest = new Map<string, RdfTerm>();
  for (const triple of at(index, RDF_REST)) rest.set(subjectKey(triple.subject), triple.object);
  const seen = new Set<string>();
  const out: string[] = [];
  let current = head;
  while (current !== RDF_NIL) {
    if (seen.has(current)) return null;
    seen.add(current);
    const firstTerm = first.get(current);
    const restTerm = rest.get(current);
    if (firstTerm === undefined || restTerm === undefined) return null;
    const member = nodeKey(firstTerm);
    const next = nodeKey(restTerm);
    if (member === null || next === null) return null;
    out.push(member);
    current = next;
  }
  return out;
}

function applyVocabularyRules(ctx: RuleContext, snapshot: readonly RdfTriple[], index: DerivationIndex, types: TypeIndex): void {
  for (const triple of snapshot) {
    addTriple(ctx, {
      subject: { kind: 'iri', iri: triple.predicate },
      predicate: RDF_TYPE_IRI,
      object: { kind: 'iri', iri: RDF_PROPERTY },
    });
  }
  const classKeys = new Set<string>();
  for (const key of types.byClass.keys()) classKeys.add(key);
  const classPositionPredicates = new Set([
    RDFS_SUBCLASS,
    OWL_EQUIVALENT_CLASS,
    OWL_DISJOINT_WITH,
    OWL_COMPLEMENT_OF,
  ]);
  const classObjectPredicates = new Set([RDFS_DOMAIN, RDFS_RANGE]);
  for (const triple of snapshot) {
    if (classPositionPredicates.has(triple.predicate)) {
      classKeys.add(subjectKey(triple.subject));
      const object = nodeKey(triple.object);
      if (object !== null) classKeys.add(object);
    } else if (classObjectPredicates.has(triple.predicate)) {
      const object = nodeKey(triple.object);
      if (object !== null) classKeys.add(object);
    } else if (triple.predicate === RDF_TYPE_IRI && (objectIri(triple) === OWL_CLASS || objectIri(triple) === RDFS_CLASS)) {
      classKeys.add(subjectKey(triple.subject));
    }
  }
  for (const cls of classKeys) {
    addNodeTriple(ctx, cls, RDFS_SUBCLASS, cls);
    addNodeTriple(ctx, cls, RDFS_SUBCLASS, OWL_THING);
    addNodeTriple(ctx, OWL_NOTHING, RDFS_SUBCLASS, cls);
  }
}

function applyDomainRangeRules(ctx: RuleContext, snapshot: readonly RdfTriple[], index: DerivationIndex): void {
  const domains = new Map<string, string[]>();
  for (const [property, cls] of iriPairs(index, RDFS_DOMAIN)) {
    const list = domains.get(property);
    if (list === undefined) domains.set(property, [cls]);
    else list.push(cls);
  }
  const ranges = new Map<string, string[]>();
  for (const [property, cls] of iriPairs(index, RDFS_RANGE)) {
    const list = ranges.get(property);
    if (list === undefined) ranges.set(property, [cls]);
    else list.push(cls);
  }
  for (const triple of snapshot) {
    for (const cls of domains.get(triple.predicate) ?? []) addType(ctx, subjectKey(triple.subject), cls);
    const target = nodeKey(triple.object);
    if (target === null) continue;
    for (const cls of ranges.get(triple.predicate) ?? []) addType(ctx, target, cls);
  }
}

function applySubPropertyRules(ctx: RuleContext, snapshot: readonly RdfTriple[], pairs: readonly [string, string][]): void {
  for (const [child, parent] of pairs) {
    for (const [other, top] of pairs) {
      if (other === parent) addNodeTriple(ctx, child, RDFS_SUBPROPERTY, top);
    }
  }
  const superOf = new Map<string, string[]>();
  for (const [child, parent] of pairs) {
    const list = superOf.get(child);
    if (list === undefined) superOf.set(child, [parent]);
    else list.push(parent);
  }
  for (const triple of snapshot) {
    for (const parent of superOf.get(triple.predicate) ?? []) {
      addEdge(ctx, subjectKey(triple.subject), parent, triple.object);
    }
  }
}

function applySubClassRules(ctx: RuleContext, snapshot: readonly RdfTriple[], index: DerivationIndex, pairs: readonly [string, string][]): void {
  for (const [child, parent] of pairs) {
    for (const [other, top] of pairs) {
      if (other === parent) addNodeTriple(ctx, child, RDFS_SUBCLASS, top);
    }
  }
  const superOf = new Map<string, string[]>();
  for (const [child, parent] of pairs) {
    const list = superOf.get(child);
    if (list === undefined) superOf.set(child, [parent]);
    else list.push(parent);
  }
  for (const triple of at(index, RDF_TYPE_IRI)) {
    const cls = nodeKey(triple.object);
    if (cls === null) continue;
    const node = subjectKey(triple.subject);
    for (const parent of superOf.get(cls) ?? []) addType(ctx, node, parent);
  }
}

function applySchemaRules(
  ctx: RuleContext,
  snapshot: readonly RdfTriple[],
  index: DerivationIndex,
  subClassPairs: readonly [string, string][],
  subPropertyPairs: readonly [string, string][],
): void {
  for (const [left, right] of nodePairs(index, OWL_EQUIVALENT_CLASS)) {
    addNodeTriple(ctx, left, RDFS_SUBCLASS, right);
    addNodeTriple(ctx, right, RDFS_SUBCLASS, left);
  }
  const subClassSet = new Set(subClassPairs.map(([child, parent]) => `${child}\u0000${parent}`));
  for (const [left, right] of subClassPairs) {
    if (subClassSet.has(`${right}\u0000${left}`)) {
      addNodeTriple(ctx, left, OWL_EQUIVALENT_CLASS, right);
    }
  }
  for (const [left, right] of iriPairs(index, OWL_EQUIVALENT_PROPERTY)) {
    addNodeTriple(ctx, left, RDFS_SUBPROPERTY, right);
    addNodeTriple(ctx, right, RDFS_SUBPROPERTY, left);
  }
  const subPropertySet = new Set(subPropertyPairs.map(([child, parent]) => `${child}\u0000${parent}`));
  for (const [left, right] of subPropertyPairs) {
    if (subPropertySet.has(`${right}\u0000${left}`)) {
      addNodeTriple(ctx, left, OWL_EQUIVALENT_PROPERTY, right);
    }
  }
  for (const triple of snapshot) {
    if (triple.predicate === RDF_TYPE_IRI && objectIri(triple) === OWL_CLASS) {
      addType(ctx, subjectKey(triple.subject), RDFS_CLASS);
    }
  }
}

function applyInverseRules(ctx: RuleContext, index: DerivationIndex): void {
  for (const [left, right] of iriPairs(index, OWL_INVERSE_OF)) {
    for (const triple of at(index, left)) {
      const target = nodeKey(triple.object);
      if (target === null) continue;
      addEdge(ctx, target, right, triple.subject);
    }
    for (const triple of at(index, right)) {
      const target = nodeKey(triple.object);
      if (target === null) continue;
      addEdge(ctx, target, left, triple.subject);
    }
  }
}

function applySymmetricRules(ctx: RuleContext, index: DerivationIndex, types: TypeIndex): void {
  for (const node of types.byClass.get(OWL_SYMMETRIC_PROPERTY) ?? []) {
    if (node.startsWith('_:')) continue;
    for (const triple of at(index, node)) {
      const target = nodeKey(triple.object);
      if (target === null) continue;
      addEdge(ctx, target, node, triple.subject);
    }
  }
}

function applyTransitiveRules(ctx: RuleContext, index: DerivationIndex, types: TypeIndex): void {
  for (const property of types.byClass.get(OWL_TRANSITIVE_PROPERTY) ?? []) {
    if (property.startsWith('_:')) continue;
    const edges = at(index, property);
    for (const left of edges) {
      const middle = nodeKey(left.object);
      if (middle === null) continue;
      for (const right of edges) {
        if (subjectKey(right.subject) === middle) {
          addEdge(ctx, subjectKey(left.subject), property, right.object);
        }
      }
    }
  }
}

function applyPropertyChainRules(ctx: RuleContext, index: DerivationIndex): void {
  for (const triple of at(index, OWL_PROPERTY_CHAIN_AXIOM)) {
    if (triple.subject.kind !== 'iri') continue;
    const head = nodeKey(triple.object);
    if (head === null) continue;
    const chain = readNodeList(index, head);
    if (chain === null || chain.length === 0 || chain.some((member) => member.startsWith('_:'))) continue;
    const first = chain[0]!;
    let bindings: { readonly start: string; readonly end: RdfTerm }[] = at(index, first).map((edge) => ({
      start: subjectKey(edge.subject),
      end: edge.object,
    }));
    for (let step = 1; step < chain.length; step += 1) {
      const edgesBySubject = new Map<string, RdfTerm[]>();
      for (const edge of at(index, chain[step]!)) {
        const list = edgesBySubject.get(subjectKey(edge.subject));
        if (list === undefined) edgesBySubject.set(subjectKey(edge.subject), [edge.object]);
        else list.push(edge.object);
      }
      const next: { readonly start: string; readonly end: RdfTerm }[] = [];
      for (const binding of bindings) {
        const middle = nodeKey(binding.end);
        if (middle === null) continue;
        for (const object of edgesBySubject.get(middle) ?? []) {
          next.push({ start: binding.start, end: object });
        }
      }
      bindings = next;
    }
    for (const binding of bindings) {
      addEdge(ctx, binding.start, triple.subject.iri, binding.end);
    }
  }
}

function applyFunctionalRules(ctx: RuleContext, index: DerivationIndex, types: TypeIndex): void {
  for (const property of types.byClass.get(OWL_FUNCTIONAL_PROPERTY) ?? []) {
    if (property.startsWith('_:')) continue;
    const bySubject = new Map<string, string[]>();
    for (const triple of at(index, property)) {
      if (triple.object.kind !== 'iri') continue;
      const list = bySubject.get(subjectKey(triple.subject));
      if (list === undefined) bySubject.set(subjectKey(triple.subject), [triple.object.iri]);
      else list.push(triple.object.iri);
    }
    for (const objects of bySubject.values()) {
      for (let index_ = 1; index_ < objects.length; index_ += 1) {
        if (objects[0] !== objects[index_]) {
          addNodeTriple(ctx, objects[0]!, OWL_SAME_AS, objects[index_]!);
        }
      }
    }
  }
  for (const property of types.byClass.get(OWL_INVERSE_FUNCTIONAL_PROPERTY) ?? []) {
    if (property.startsWith('_:')) continue;
    const byObject = new Map<string, string[]>();
    for (const triple of at(index, property)) {
      const object = objectIri(triple);
      if (triple.subject.kind !== 'iri' || object === null) continue;
      const list = byObject.get(object);
      if (list === undefined) byObject.set(object, [triple.subject.iri]);
      else list.push(triple.subject.iri);
    }
    for (const subjects of byObject.values()) {
      for (let index_ = 1; index_ < subjects.length; index_ += 1) {
        if (subjects[0] !== subjects[index_]) {
          addNodeTriple(ctx, subjects[0]!, OWL_SAME_AS, subjects[index_]!);
        }
      }
    }
  }
}

function applyDisjointRules(ctx: RuleContext, index: DerivationIndex, types: TypeIndex): void {
  const disjoint = new Set<string>();
  for (const [left, right] of nodePairs(index, OWL_DISJOINT_WITH)) {
    disjoint.add(`${left}\u0000${right}`);
    disjoint.add(`${right}\u0000${left}`);
  }
  for (const [left, right] of nodePairs(index, OWL_COMPLEMENT_OF)) {
    disjoint.add(`${left}\u0000${right}`);
    disjoint.add(`${right}\u0000${left}`);
  }
  if (disjoint.size === 0) return;
  for (const [node, classes] of types.byNode) {
    for (const cls of classes) {
      for (const other of classes) {
        if (disjoint.has(`${cls}\u0000${other}`)) {
          addType(ctx, node, OWL_NOTHING);
        }
      }
    }
  }
}

function applyIntersectionRules(ctx: RuleContext, index: DerivationIndex, types: TypeIndex): void {
  for (const triple of at(index, OWL_INTERSECTION_OF)) {
    const head = nodeKey(triple.object);
    if (head === null) continue;
    const members = readNodeList(index, head);
    if (members === null || members.length === 0) continue;
    const cls = subjectKey(triple.subject);
    for (const member of members) addNodeTriple(ctx, cls, RDFS_SUBCLASS, member);
    for (const [node, classes] of types.byNode) {
      if (members.every((member) => classes.has(member))) addType(ctx, node, cls);
    }
  }
}

function applyUnionRules(ctx: RuleContext, index: DerivationIndex): void {
  for (const triple of at(index, OWL_UNION_OF)) {
    const head = nodeKey(triple.object);
    if (head === null) continue;
    const members = readNodeList(index, head);
    if (members === null || members.length === 0) continue;
    const cls = subjectKey(triple.subject);
    for (const member of members) addNodeTriple(ctx, member, RDFS_SUBCLASS, cls);
  }
}

function applyRestrictionRules(ctx: RuleContext, index: DerivationIndex, types: TypeIndex): void {
  const onProperty = new Map<string, string>();
  for (const triple of at(index, OWL_ON_PROPERTY)) {
    const object = objectIri(triple);
    if (object !== null) onProperty.set(subjectKey(triple.subject), object);
  }
  const someValues = new Map<string, string>();
  for (const triple of at(index, OWL_SOME_VALUES_FROM)) {
    const object = nodeKey(triple.object);
    if (object !== null) someValues.set(subjectKey(triple.subject), object);
  }
  for (const [restriction, filler] of someValues) {
    const property = onProperty.get(restriction);
    if (property === undefined) continue;
    for (const triple of at(index, property)) {
      const target = nodeKey(triple.object);
      if (target === null) continue;
      if (filler === OWL_THING || types.byClass.get(filler)?.has(target) === true) {
        addType(ctx, subjectKey(triple.subject), restriction);
      }
    }
  }
  const allValues = new Map<string, string>();
  for (const triple of at(index, OWL_ALL_VALUES_FROM)) {
    const object = nodeKey(triple.object);
    if (object !== null) allValues.set(subjectKey(triple.subject), object);
  }
  for (const [restriction, filler] of allValues) {
    const property = onProperty.get(restriction);
    if (property === undefined) continue;
    for (const node of types.byClass.get(restriction) ?? []) {
      for (const triple of at(index, property)) {
        if (subjectKey(triple.subject) !== node) continue;
        const target = nodeKey(triple.object);
        if (target !== null) addType(ctx, target, filler);
      }
    }
  }
  const hasValue = new Map<string, RdfTerm>();
  for (const triple of at(index, OWL_HAS_VALUE)) {
    hasValue.set(subjectKey(triple.subject), triple.object);
  }
  for (const [restriction, value] of hasValue) {
    const property = onProperty.get(restriction);
    if (property === undefined) continue;
    for (const node of types.byClass.get(restriction) ?? []) {
      addEdge(ctx, node, property, value);
    }
    for (const triple of at(index, property)) {
      if (termEquals(triple.object, value)) {
        addType(ctx, subjectKey(triple.subject), restriction);
      }
    }
  }
  for (const triple of at(index, OWL_ONE_OF)) {
    const head = nodeKey(triple.object);
    if (head === null) continue;
    const members = readNodeList(index, head);
    if (members === null) continue;
    const cls = subjectKey(triple.subject);
    for (const member of members) addType(ctx, member, cls);
  }
}

function applySameAsRules(ctx: RuleContext, snapshot: readonly RdfTriple[], index: DerivationIndex): void {
  const pairs = iriPairs(index, OWL_SAME_AS);
  for (const [left, right] of pairs) {
    addNodeTriple(ctx, right, OWL_SAME_AS, left);
  }
  for (const [left, middle] of pairs) {
    for (const [other, right] of pairs) {
      if (other === middle) addNodeTriple(ctx, left, OWL_SAME_AS, right);
    }
  }
  for (const [left, right] of pairs) {
    for (const triple of snapshot) {
      if (triple.subject.kind === 'iri' && triple.subject.iri === right) {
        addTriple(ctx, { subject: { kind: 'iri', iri: left }, predicate: triple.predicate, object: triple.object });
      }
      if (triple.object.kind === 'iri' && triple.object.iri === right) {
        addTriple(ctx, { subject: triple.subject, predicate: triple.predicate, object: { kind: 'iri', iri: left } });
      }
      if (triple.predicate === right) {
        addTriple(ctx, { subject: triple.subject, predicate: left, object: triple.object });
      }
    }
  }
}

function derive(
  ctx: RuleContext,
  snapshot: readonly RdfTriple[],
  index: DerivationIndex,
  types: TypeIndex,
): void {
  const subClassPairs = nodePairs(index, RDFS_SUBCLASS);
  const subPropertyPairs = iriPairs(index, RDFS_SUBPROPERTY);
  applyVocabularyRules(ctx, snapshot, index, types);
  applySchemaRules(ctx, snapshot, index, subClassPairs, subPropertyPairs);
  applyDomainRangeRules(ctx, snapshot, index);
  applySubPropertyRules(ctx, snapshot, subPropertyPairs);
  applySubClassRules(ctx, snapshot, index, subClassPairs);
  applyInverseRules(ctx, index);
  applySymmetricRules(ctx, index, types);
  applyTransitiveRules(ctx, index, types);
  applyPropertyChainRules(ctx, index);
  applyFunctionalRules(ctx, index, types);
  applyDisjointRules(ctx, index, types);
  applyIntersectionRules(ctx, index, types);
  applyUnionRules(ctx, index);
  applyRestrictionRules(ctx, index, types);
  applySameAsRules(ctx, snapshot, index);
}

/**
 * Close an RDF graph under the OWL 2 RDF-Based forward-chaining rule set.
 * The closure only derives triples over terms present in the input graph and
 * fails closed with `ONTOLOGY_CLOSURE_BUDGET_EXCEEDED` past the derivation
 * budget. A graph that derives an instance of `owl:Nothing` is inconsistent
 * under classical semantics and derives every type through the `scm-cls`
 * axioms without throwing.
 */
export function closeOwlRdfBased(
  triples: readonly RdfTriple[],
  options: OwlRdfBasedOptions = {},
): OwlRdfBasedClosure {
  const normalized = normalizeTriples(triples);
  const maxDerived = options.maxDerivedFacts ?? OWL_RDF_BASED_MAX_DERIVATIONS;
  const graph: RuleGraph = {
    triples: [...normalized],
    keys: new Set(normalized.map(tripleKey)),
    derived: 0,
    maxDerived,
  };
  const ctx: RuleContext = { graph, terms: buildTerms(normalized) };
  let iterations = 0;
  for (;;) {
    const snapshot = graph.triples.slice();
    const index = groupByPredicate(snapshot);
    const types = buildTypes(snapshot);
    const before = graph.triples.length;
    derive(ctx, snapshot, index, types);
    if (graph.triples.length === before) break;
    iterations += 1;
  }
  return {
    closure: normalizeTriples(graph.triples),
    derived: graph.derived,
    iterations,
  };
}
