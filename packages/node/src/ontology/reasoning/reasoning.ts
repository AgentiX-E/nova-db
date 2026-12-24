import type { JsonValue } from '@agentix-e/novadb-specs';
import { NovaError } from '../../errors.ts';
import {
  RDF_TYPE_IRI,
  XSD_NAMESPACE,
  normalizeTriples,
  ontologyDigest,
  serializeTerm,
  serializeTriple,
  termEquals,
  type RdfIri,
  type RdfSubject,
  type RdfTerm,
  type RdfTriple,
} from '../semantics/ontology.ts';
import { at, groupByPredicate, objectIri, subjectIri, typeMaps, type DerivationIndex } from '../support/rdf-index.ts';
import { validateShapes, type AssessmentViolation } from '../shacl/shacl.ts';

export type { AssessmentViolation };

/** RDFS vocabulary namespace. */
export const RDFS_NAMESPACE = 'http://www.w3.org/2000/01/rdf-schema#';
/** OWL 2 vocabulary namespace. */
export const OWL_NAMESPACE = 'http://www.w3.org/2002/07/owl#';
/** RDF vocabulary namespace. */
export const RDF_NAMESPACE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';


const RDF = {
  type: RDF_TYPE_IRI,
  first: `${RDF_NAMESPACE}first`,
  rest: `${RDF_NAMESPACE}rest`,
  nil: `${RDF_NAMESPACE}nil`,
} as const;

const RDFS = {
  subClassOf: `${RDFS_NAMESPACE}subClassOf`,
  subPropertyOf: `${RDFS_NAMESPACE}subPropertyOf`,
  domain: `${RDFS_NAMESPACE}domain`,
  range: `${RDFS_NAMESPACE}range`,
} as const;

const OWL = {
  equivalentClass: `${OWL_NAMESPACE}equivalentClass`,
  equivalentProperty: `${OWL_NAMESPACE}equivalentProperty`,
  disjointWith: `${OWL_NAMESPACE}disjointWith`,
  transitiveProperty: `${OWL_NAMESPACE}TransitiveProperty`,
  propertyChainAxiom: `${OWL_NAMESPACE}propertyChainAxiom`,
  restriction: `${OWL_NAMESPACE}Restriction`,
  onProperty: `${OWL_NAMESPACE}onProperty`,
  someValuesFrom: `${OWL_NAMESPACE}someValuesFrom`,
  allValuesFrom: `${OWL_NAMESPACE}allValuesFrom`,
  hasValue: `${OWL_NAMESPACE}hasValue`,
  intersectionOf: `${OWL_NAMESPACE}intersectionOf`,
} as const;

/** Profiles accepted by the `profile` request member. */
export const ASSESS_PROFILES = ['rdfs', 'owl2rl', 'owl2el', 'owl2dl-frozen', 'owl2dl'] as const;
export type AssessProfile = (typeof ASSESS_PROFILES)[number];
/** Profiles executed synchronously by the bounded rule saturator. */
export type RuntimeProfile = 'rdfs' | 'owl2rl' | 'owl2el';
/** Default runtime profile when the request omits `profile`. */
export const DEFAULT_REASONING_PROFILE: RuntimeProfile = 'owl2el';
/** Bound on productive saturation rounds. */
export const ONTOLOGY_MAX_ITERATIONS = 64;
/** Bound on closure facts, including rule set and assertions. */
export const ONTOLOGY_MAX_FACTS = 10_000;
/** Bound on distinct IRI nodes before the poison-graph guard trips. */
export const ONTOLOGY_MAX_NODES = 4_096;
/** OWL 2 RL rules declared by the specification table. */
export const OWL2RL_DECLARED_RULES = 78;
/** False-headed OWL 2 RL witnesses declared by the specification table. */
export const OWL2RL_FALSE_HEADED_DECLARED = 17;
/**
 * OWL 2 RL rule identifiers the bounded saturator implements today, in
 * specification order. The projection reports this list verbatim instead of
 * claiming full table coverage; the remaining rules require the Cortex RL
 * engine once its package is published.
 */
export const OWL2RL_IMPLEMENTED_RULES = [
  'prp-dom',
  'prp-rng',
  'prp-trp',
  'prp-spo1',
  'prp-spo2',
  'prp-eqp1',
  'prp-eqp2',
  'cls-int1',
  'cls-int2',
  'cls-svf1',
  'cls-avf',
  'cls-hv1',
  'cls-hv2',
  'cax-sco',
  'cax-eqc1',
  'cax-eqc2',
  'cax-dw',
] as const;
/** False-headed witnesses the bounded saturator detects today. */
export const OWL2RL_FALSE_HEADED_IMPLEMENTED = ['cax-dw'] as const;

/** Coverage report carried by the reasoning face. */
export interface RuleCoverage {
  readonly implemented: number;
  readonly declared: number;
  readonly falseHeadedImplemented: number;
  readonly falseHeadedDeclared: number;
}

/** Rule coverage of the bounded saturator, counted from the exported tables. */
export const OWL2RL_COVERAGE: RuleCoverage = Object.freeze({
  implemented: OWL2RL_IMPLEMENTED_RULES.length,
  declared: OWL2RL_DECLARED_RULES,
  falseHeadedImplemented: OWL2RL_FALSE_HEADED_IMPLEMENTED.length,
  falseHeadedDeclared: OWL2RL_FALSE_HEADED_DECLARED,
});

/** Limits that can be lowered by direct callers; HTTP queries use the defaults. */
export interface AssessmentLimits {
  readonly maxIterations: number;
  readonly maxFacts: number;
  readonly maxNodes: number;
}

/** Input for one deterministic ontology assessment. */
export interface AssessmentInput {
  readonly ruleSetId: string;
  readonly triples: readonly RdfTriple[];
  readonly assertions: readonly RdfTriple[];
  readonly profile: RuntimeProfile;
  readonly shapeId?: string;
  readonly limits?: Partial<AssessmentLimits>;
  /** Throw on iteration exhaustion (default) or stop and report partial closure. */
  readonly onBudgetExhausted?: 'throw' | 'stop';
  /** Throw on a disjointness conflict (default) or report it in the result. */
  readonly onInconsistency?: 'throw' | 'report';
}

/** Deterministic outcome of a consistent assessment. */
export interface AssessmentResult {
  readonly conforms: boolean;
  readonly closureDigest: string;
  readonly reasoningProfile: RuntimeProfile;
  readonly factCount: number;
  readonly violations: readonly AssessmentViolation[];
  readonly closure: readonly RdfTriple[];
  readonly iterations: number;
  readonly reachedFixpoint: boolean;
  readonly inconsistencies: number;
}


/** Resolve a requested profile to its execution path or named refusal. */
export function resolveAssessmentProfile(profile: AssessProfile, ruleSetId: string): RuntimeProfile {
  if (profile === 'owl2dl') {
    throw new NovaError(
      'OWL_DL_FULL_REASONING_UNSUPPORTED',
      'online OWL 2 DL tableau is not supported at query time',
      {
        ruleSetId,
        hint: 'DL semantics use POST /jobs kind=DL_CLASSIFY with profile owl2dl-frozen',
      },
    );
  }
  if (profile === 'owl2dl-frozen') {
    throw new NovaError(
      'DL_CLASSIFICATION_PENDING',
      `rule set ${ruleSetId} has no completed DL_CLASSIFY frozen entailment set`,
      { ruleSetId, hint: 'GET /jobs/{jobId} until DL_CLASSIFY completes' },
    );
  }
  return profile;
}

function iri(value: string): RdfIri {
  return { kind: 'iri', iri: value };
}

function node(value: string): RdfSubject {
  if (value.startsWith('_:')) return { kind: 'bnode', label: value.slice(2) };
  return iri(value);
}

function typeTriple(subject: string, cls: string): RdfTriple {
  return { subject: node(subject), predicate: RDF.type, object: iri(cls) };
}

function subClassTriple(child: string, parent: string): RdfTriple {
  return { subject: node(child), predicate: RDFS.subClassOf, object: iri(parent) };
}

function subPropertyTriple(child: string, parent: string): RdfTriple {
  return { subject: node(child), predicate: RDFS.subPropertyOf, object: iri(parent) };
}

function edgeTriple(subject: string, predicate: string, object: RdfTerm): RdfTriple {
  return { subject: node(subject), predicate, object };
}

class FactGraph {
  readonly triples: RdfTriple[] = [];
  readonly #keys = new Set<string>();
  readonly #nodes = new Set<string>();
  readonly #maxFacts: number;
  readonly #maxNodes: number;

  constructor(maxFacts: number, maxNodes: number) {
    this.#maxFacts = maxFacts;
    this.#maxNodes = maxNodes;
  }

  add(triple: RdfTriple, iterations: number): boolean {
    const key = serializeTriple(triple).join('\u0000');
    if (this.#keys.has(key)) return false;
    this.#keys.add(key);
    this.triples.push(triple);
    this.#noteNode(subjectIri(triple));
    if (triple.object.kind === 'iri') this.#noteNode(triple.object.iri);
    if (this.triples.length > this.#maxFacts) {
      throw new NovaError(
        'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED',
        `closure exceeded ${this.#maxFacts} facts`,
        { iterations, facts: this.triples.length, budget: this.#maxFacts },
      );
    }
    return true;
  }

  #noteNode(node: string): void {
    if (this.#nodes.has(node)) return;
    this.#nodes.add(node);
    if (this.#nodes.size > this.#maxNodes) {
      throw new NovaError(
        'ONTOLOGY_POISON_GRAPH',
        `closure exceeded ${this.#maxNodes} distinct nodes`,
        { seen: this.#nodes.size, maxNodes: this.#maxNodes },
      );
    }
  }
}

function singleIriObject(list: readonly RdfTriple[] | undefined, subject: string): string | null {
  if (list === undefined) return null;
  const matches = list.filter((triple) => triple.subject.kind === 'iri' && triple.subject.iri === subject);
  if (matches.length !== 1) return null;
  const value = matches[0]!.object;
  return value.kind === 'iri' ? value.iri : null;
}

function readIriList(index: DerivationIndex, head: string): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  let current = head;
  while (current !== RDF.nil) {
    if (seen.has(current)) return [];
    seen.add(current);
    const first = singleIriObject(index.get(RDF.first), current);
    const rest = singleIriObject(index.get(RDF.rest), current);
    if (first === null || rest === null) return [];
    items.push(first);
    current = rest;
  }
  return items;
}

function iriPairs(triples: readonly RdfTriple[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (const triple of triples) {
    const object = objectIri(triple);
    if (object !== null) pairs.push([subjectIri(triple), object]);
  }
  return pairs;
}

function mapIriObjects(triples: readonly RdfTriple[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const triple of triples) {
    const object = objectIri(triple);
    if (object === null) continue;
    if (!map.has(subjectIri(triple))) map.set(subjectIri(triple), object);
  }
  return map;
}

/**
 * Group every IRI object per subject without collapsing duplicates, so rules
 * that can fire once per statement (rdfs2, rdfs3) see all declarations.
 */
function mapIriObjectLists(triples: readonly RdfTriple[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const triple of triples) {
    const object = objectIri(triple);
    if (object === null) continue;
    const subject = subjectIri(triple);
    const list = map.get(subject);
    if (list === undefined) map.set(subject, [object]);
    else list.push(object);
  }
  return map;
}

const RDF_PROPERTY_IRI = `${RDF_NAMESPACE}Property`;

/**
 * Vocabulary closure shared by every runtime profile: rdf1 (every predicate is
 * an rdf:Property), rdfs6 (a property is its own sub-property) and rdfs10 (a
 * class is its own subclass). These are the reflexive and typing axioms that
 * W3C RDF/RDFS entailment tests expect and that keep the saturation fixed
 * point closed under the remaining rules.
 */
function applyVocabularyRules(
  graph: FactGraph,
  snapshot: readonly RdfTriple[],
  iteration: number,
): void {
  const classes = new Set<string>();
  const properties = new Set<string>();
  for (const triple of snapshot) {
    properties.add(triple.predicate);
    if (triple.object.kind !== 'iri') continue;
    if (triple.predicate === RDF.type) {
      classes.add(triple.object.iri);
    } else if (triple.predicate === RDFS.subClassOf) {
      classes.add(triple.object.iri);
      if (triple.subject.kind === 'iri') classes.add(triple.subject.iri);
    } else if (triple.predicate === RDFS.domain || triple.predicate === RDFS.range) {
      classes.add(triple.object.iri);
    } else if (triple.predicate === RDFS.subPropertyOf) {
      properties.add(triple.object.iri);
      if (triple.subject.kind === 'iri') properties.add(triple.subject.iri);
    }
  }
  for (const property of properties) {
    graph.add(typeTriple(property, RDF_PROPERTY_IRI), iteration);
    graph.add(subPropertyTriple(property, property), iteration);
  }
  for (const cls of classes) graph.add(subClassTriple(cls, cls), iteration);
}

function applySubClassRules(
  graph: FactGraph,
  snapshot: readonly RdfTriple[],
  pairs: readonly [string, string][],
  iteration: number,
): void {
  for (const [child, parent] of pairs) {
    for (const [other, top] of pairs) {
      if (other === parent) graph.add(subClassTriple(child, top), iteration);
    }
  }
  for (const triple of snapshot) {
    if (triple.predicate !== RDF.type) continue;
    const cls = objectIri(triple);
    if (cls === null) continue;
    for (const [child, parent] of pairs) {
      if (child === cls) graph.add(typeTriple(subjectIri(triple), parent), iteration);
    }
  }
}

function applySubPropertyRules(
  graph: FactGraph,
  snapshot: readonly RdfTriple[],
  pairs: readonly [string, string][],
  iteration: number,
): void {
  for (const [child, parent] of pairs) {
    for (const [other, top] of pairs) {
      if (other === parent) graph.add(subPropertyTriple(child, top), iteration);
    }
  }
  for (const triple of snapshot) {
    for (const [child, parent] of pairs) {
      if (child === triple.predicate) {
        graph.add(edgeTriple(subjectIri(triple), parent, triple.object), iteration);
      }
    }
  }
}

function applyDomainRangeRules(
  graph: FactGraph,
  snapshot: readonly RdfTriple[],
  index: DerivationIndex,
  iteration: number,
): void {
  const domains = mapIriObjectLists(at(index, RDFS.domain));
  const ranges = mapIriObjectLists(at(index, RDFS.range));
  for (const triple of snapshot) {
    for (const domain of domains.get(triple.predicate) ?? []) {
      graph.add(typeTriple(subjectIri(triple), domain), iteration);
    }
    const object = objectIri(triple);
    if (object === null) continue;
    for (const range of ranges.get(triple.predicate) ?? []) {
      graph.add(typeTriple(object, range), iteration);
    }
  }
}

function applyTransitiveProperties(
  graph: FactGraph,
  index: DerivationIndex,
  iteration: number,
): void {
  const transitive = new Set<string>();
  for (const triple of at(index, RDF.type)) {
    if (objectIri(triple) === OWL.transitiveProperty) transitive.add(subjectIri(triple));
  }
  for (const property of transitive) {
    const edges = at(index, property);
    for (const left of edges) {
      const middle = objectIri(left);
      if (middle === null) continue;
      for (const right of edges) {
        if (subjectIri(right) === middle) {
          graph.add(edgeTriple(subjectIri(left), property, right.object), iteration);
        }
      }
    }
  }
}

function applyPropertyChains(
  graph: FactGraph,
  index: DerivationIndex,
  iteration: number,
): void {
  for (const triple of at(index, OWL.propertyChainAxiom)) {
    const head = objectIri(triple);
    if (head === null) continue;
    const chain = readIriList(index, head);
    if (chain.length === 0) continue;
    let bindings: { start: string; end: RdfTerm }[] = at(index, chain[0]!).map((edge) => ({
      start: subjectIri(edge),
      end: edge.object,
    }));
    for (let step = 1; step < chain.length; step += 1) {
      const bySubject = new Map<string, RdfTerm[]>();
      for (const edge of at(index, chain[step]!)) {
        const list = bySubject.get(subjectIri(edge));
        if (list === undefined) bySubject.set(subjectIri(edge), [edge.object]);
        else list.push(edge.object);
      }
      const next: { start: string; end: RdfTerm }[] = [];
      for (const binding of bindings) {
        if (binding.end.kind !== 'iri') continue;
        for (const object of bySubject.get(binding.end.iri) ?? []) {
          next.push({ start: binding.start, end: object });
        }
      }
      bindings = next;
    }
    for (const binding of bindings) {
      graph.add(edgeTriple(binding.start, subjectIri(triple), binding.end), iteration);
    }
  }
}

function applyRestrictionRules(
  graph: FactGraph,
  index: DerivationIndex,
  subClassPairs: readonly [string, string][],
  types: ReturnType<typeof typeMaps>,
  profile: RuntimeProfile,
  iteration: number,
): void {
  const onProperty = mapIriObjects(at(index, OWL.onProperty));
  const someValues = mapIriObjects(at(index, OWL.someValuesFrom));
  const allValues = mapIriObjects(at(index, OWL.allValuesFrom));
  const hasValue = new Map<string, RdfTerm>();
  for (const triple of at(index, OWL.hasValue)) {
    if (!hasValue.has(subjectIri(triple))) hasValue.set(subjectIri(triple), triple.object);
  }
  for (const [cls, restriction] of subClassPairs) {
    const property = onProperty.get(restriction);
    if (property === undefined) continue;
    const some = someValues.get(restriction);
    if (some !== undefined) {
      for (const edge of at(index, property)) {
        const target = objectIri(edge);
        if (target === null) continue;
        if (types.byNode.get(target)?.has(some) === true) {
          graph.add(typeTriple(subjectIri(edge), cls), iteration);
        }
      }
    }
    const literal = hasValue.get(restriction);
    if (literal !== undefined) {
      for (const node of types.byClass.get(cls) ?? []) {
        graph.add(edgeTriple(node, property, literal), iteration);
      }
      for (const edge of at(index, property)) {
        if (termEquals(edge.object, literal)) {
          graph.add(typeTriple(subjectIri(edge), cls), iteration);
        }
      }
    }
    if (profile !== 'owl2rl') continue;
    const all = allValues.get(restriction);
    if (all === undefined) continue;
    for (const node of types.byClass.get(cls) ?? []) {
      for (const edge of at(index, property)) {
        if (subjectIri(edge) !== node) continue;
        const target = objectIri(edge);
        if (target !== null) graph.add(typeTriple(target, all), iteration);
      }
    }
  }
}

function applyIntersectionRules(
  graph: FactGraph,
  index: DerivationIndex,
  types: ReturnType<typeof typeMaps>,
  iteration: number,
): void {
  for (const triple of at(index, OWL.intersectionOf)) {
    const head = objectIri(triple);
    if (head === null) continue;
    const members = readIriList(index, head);
    if (members.length === 0) continue;
    const cls = subjectIri(triple);
    for (const member of members) graph.add(subClassTriple(cls, member), iteration);
    for (const [node, classes] of types.byNode) {
      if (members.every((member) => classes.has(member))) {
        graph.add(typeTriple(node, cls), iteration);
      }
    }
  }
}

function derive(
  graph: FactGraph,
  snapshot: readonly RdfTriple[],
  index: DerivationIndex,
  profile: RuntimeProfile,
  iteration: number,
): void {
  const subClassPairs = iriPairs(at(index, RDFS.subClassOf));
  const subPropertyPairs = iriPairs(at(index, RDFS.subPropertyOf));
  applyVocabularyRules(graph, snapshot, iteration);
  if (profile !== 'rdfs') {
    for (const triple of at(index, OWL.equivalentClass)) {
      const other = objectIri(triple);
      if (other === null) continue;
      graph.add(subClassTriple(subjectIri(triple), other), iteration);
      graph.add(subClassTriple(other, subjectIri(triple)), iteration);
    }
    for (const triple of at(index, OWL.equivalentProperty)) {
      const other = objectIri(triple);
      if (other === null) continue;
      graph.add(subPropertyTriple(subjectIri(triple), other), iteration);
      graph.add(subPropertyTriple(other, subjectIri(triple)), iteration);
    }
  }
  applySubClassRules(graph, snapshot, subClassPairs, iteration);
  applySubPropertyRules(graph, snapshot, subPropertyPairs, iteration);
  applyDomainRangeRules(graph, snapshot, index, iteration);
  if (profile === 'rdfs') return;
  applyTransitiveProperties(graph, index, iteration);
  applyPropertyChains(graph, index, iteration);
  const types = typeMaps(snapshot);
  applyRestrictionRules(graph, index, subClassPairs, types, profile, iteration);
  applyIntersectionRules(graph, index, types, iteration);
}

interface DisjointnessConflict {
  readonly node: string;
  readonly disjointPair: readonly [string, string];
}

function findInconsistencies(triples: readonly RdfTriple[]): DisjointnessConflict[] {
  const index = groupByPredicate(triples);
  const pairMap = new Map<string, [string, string]>();
  for (const triple of at(index, OWL.disjointWith)) {
    const left = subjectIri(triple);
    const right = objectIri(triple);
    if (right === null) continue;
    const ordered: [string, string] = left <= right ? [left, right] : [right, left];
    pairMap.set(`${ordered[0]}\u0000${ordered[1]}`, ordered);
  }
  if (pairMap.size === 0) return [];
  const pairs = [...pairMap.keys()].sort().map((key) => pairMap.get(key)!);
  const types = typeMaps(triples);
  const conflicts: DisjointnessConflict[] = [];
  for (const [first, second] of pairs) {
    for (const [node, classes] of types.byNode) {
      if (classes.has(first) && classes.has(second)) {
        conflicts.push({ node, disjointPair: [first, second] });
      }
    }
  }
  return conflicts;
}

/**
 * Saturate a rule set with optional assertions under bounded budgets, then
 * detect disjointness conflicts and validate a named node shape.
 */
export function evaluateAssessment(input: AssessmentInput): AssessmentResult {
  const maxIterations = input.limits?.maxIterations ?? ONTOLOGY_MAX_ITERATIONS;
  const maxFacts = input.limits?.maxFacts ?? ONTOLOGY_MAX_FACTS;
  const maxNodes = input.limits?.maxNodes ?? ONTOLOGY_MAX_NODES;
  const graph = new FactGraph(maxFacts, maxNodes);
  for (const triple of normalizeTriples([...input.triples, ...input.assertions])) {
    graph.add(triple, 0);
  }
  let rounds = 0;
  let reachedFixpoint = false;
  for (;;) {
    const snapshot = graph.triples.slice();
    const index = groupByPredicate(snapshot);
    const before = graph.triples.length;
    derive(graph, snapshot, index, input.profile, rounds + 1);
    if (graph.triples.length === before) {
      reachedFixpoint = true;
      break;
    }
    rounds += 1;
    if (rounds > maxIterations) {
      if (input.onBudgetExhausted === 'stop') break;
      throw new NovaError(
        'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED',
        `closure exceeded ${maxIterations} saturation rounds`,
        { iterations: rounds, facts: graph.triples.length, budget: maxIterations },
      );
    }
  }
  const conflicts = findInconsistencies(graph.triples);
  if (conflicts.length > 0 && input.onInconsistency !== 'report') {
    const first = conflicts[0]!;
    throw new NovaError(
      'ONTOLOGY_INCONSISTENT',
      `${first.node} is typed as disjoint classes ${first.disjointPair[0]} and ${first.disjointPair[1]}`,
      { ruleSetId: input.ruleSetId, disjointPair: [first.disjointPair[0], first.disjointPair[1]] },
    );
  }
  const violations = validateShapes(graph.triples, input.shapeId);
  return {
    conforms: violations.length === 0,
    closureDigest: ontologyDigest(graph.triples),
    reasoningProfile: input.profile,
    factCount: graph.triples.length,
    violations,
    closure: graph.triples,
    iterations: rounds,
    reachedFixpoint,
    inconsistencies: conflicts.length,
  };
}
