import type { JsonValue } from '@agentix-e/novadb-specs';
import { NovaError } from '../errors.ts';
import {
  RDF_TYPE_IRI,
  XSD_NAMESPACE,
  normalizeTriples,
  ontologyDigest,
  serializeTerm,
  serializeTriple,
  termEquals,
  type RdfIri,
  type RdfTerm,
  type RdfTriple,
} from './ontology.ts';

/** RDFS vocabulary namespace. */
export const RDFS_NAMESPACE = 'http://www.w3.org/2000/01/rdf-schema#';
/** OWL 2 vocabulary namespace. */
export const OWL_NAMESPACE = 'http://www.w3.org/2002/07/owl#';
/** SHACL vocabulary namespace. */
export const SHACL_NAMESPACE = 'http://www.w3.org/ns/shacl#';
/** RDF vocabulary namespace. */
export const RDF_NAMESPACE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';

/** Prefix that addresses a named NodeShape inside a rule set graph. */
export const ONTOLOGY_SHAPE_PREFIX = 'urn:novadb:shape:';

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

const SH = {
  nodeShape: `${SHACL_NAMESPACE}NodeShape`,
  targetClass: `${SHACL_NAMESPACE}targetClass`,
  property: `${SHACL_NAMESPACE}property`,
  path: `${SHACL_NAMESPACE}path`,
  minCount: `${SHACL_NAMESPACE}minCount`,
  maxCount: `${SHACL_NAMESPACE}maxCount`,
  datatype: `${SHACL_NAMESPACE}datatype`,
  className: `${SHACL_NAMESPACE}class`,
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
}

/** One shape constraint violation returned as an assessment row. */
export interface AssessmentViolation {
  readonly shapeId: string;
  readonly focusNode: string;
  readonly path: string;
  readonly constraint: 'minCount' | 'maxCount' | 'datatype' | 'class';
  readonly expected: JsonValue;
  readonly actual: JsonValue;
}

/** Deterministic outcome of a consistent assessment. */
export interface AssessmentResult {
  readonly conforms: boolean;
  readonly closureDigest: string;
  readonly reasoningProfile: RuntimeProfile;
  readonly factCount: number;
  readonly violations: readonly AssessmentViolation[];
  readonly closure: readonly RdfTriple[];
}

interface PropertyConstraint {
  readonly shape: string;
  readonly path: string;
  readonly minCount: number | null;
  readonly maxCount: number | null;
  readonly datatype: string | null;
  readonly className: string | null;
}

interface ShapeDefinition {
  readonly targetClasses: readonly string[];
  readonly properties: readonly PropertyConstraint[];
}

type DerivationIndex = ReadonlyMap<string, readonly RdfTriple[]>;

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

function typeTriple(subject: string, cls: string): RdfTriple {
  return { subject: iri(subject), predicate: RDF.type, object: iri(cls) };
}

function subClassTriple(child: string, parent: string): RdfTriple {
  return { subject: iri(child), predicate: RDFS.subClassOf, object: iri(parent) };
}

function subPropertyTriple(child: string, parent: string): RdfTriple {
  return { subject: iri(child), predicate: RDFS.subPropertyOf, object: iri(parent) };
}

function edgeTriple(subject: string, predicate: string, object: RdfTerm): RdfTriple {
  return { subject: iri(subject), predicate, object };
}

function subjectIri(triple: RdfTriple): string {
  return triple.subject.iri;
}

function objectIri(triple: RdfTriple): string | null {
  return triple.object.kind === 'iri' ? triple.object.iri : null;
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
    this.#noteNode(triple.subject.iri);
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

function groupByPredicate(triples: readonly RdfTriple[]): Map<string, RdfTriple[]> {
  const map = new Map<string, RdfTriple[]>();
  for (const triple of triples) {
    const list = map.get(triple.predicate);
    if (list === undefined) map.set(triple.predicate, [triple]);
    else list.push(triple);
  }
  return map;
}

function at(index: DerivationIndex, predicate: string): readonly RdfTriple[] {
  return index.get(predicate) ?? [];
}

function singleIriObject(list: readonly RdfTriple[] | undefined, subject: string): string | null {
  if (list === undefined) return null;
  const matches = list.filter((triple) => triple.subject.iri === subject);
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

function typeMaps(triples: readonly RdfTriple[]): {
  readonly byNode: Map<string, Set<string>>;
  readonly byClass: Map<string, Set<string>>;
} {
  const byNode = new Map<string, Set<string>>();
  const byClass = new Map<string, Set<string>>();
  for (const triple of triples) {
    if (triple.predicate !== RDF.type) continue;
    const cls = objectIri(triple);
    if (cls === null) continue;
    const node = subjectIri(triple);
    const classes = byNode.get(node);
    if (classes === undefined) byNode.set(node, new Set([cls]));
    else classes.add(cls);
    const nodes = byClass.get(cls);
    if (nodes === undefined) byClass.set(cls, new Set([node]));
    else nodes.add(node);
  }
  return { byNode, byClass };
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
  const domains = mapIriObjects(at(index, RDFS.domain));
  const ranges = mapIriObjects(at(index, RDFS.range));
  for (const triple of snapshot) {
    const domain = domains.get(triple.predicate);
    if (domain !== undefined) graph.add(typeTriple(subjectIri(triple), domain), iteration);
    const range = ranges.get(triple.predicate);
    if (range === undefined) continue;
    const object = objectIri(triple);
    if (object !== null) graph.add(typeTriple(object, range), iteration);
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

function assertConsistent(
  triples: readonly RdfTriple[],
  ruleSetId: string,
): void {
  const index = groupByPredicate(triples);
  const pairMap = new Map<string, [string, string]>();
  for (const triple of at(index, OWL.disjointWith)) {
    const left = subjectIri(triple);
    const right = objectIri(triple);
    if (right === null) continue;
    const ordered: [string, string] = left <= right ? [left, right] : [right, left];
    pairMap.set(`${ordered[0]}\u0000${ordered[1]}`, ordered);
  }
  if (pairMap.size === 0) return;
  const pairs = [...pairMap.keys()].sort().map((key) => pairMap.get(key)!);
  const types = typeMaps(triples);
  for (const [first, second] of pairs) {
    for (const [node, classes] of types.byNode) {
      if (classes.has(first) && classes.has(second)) {
        throw new NovaError(
          'ONTOLOGY_INCONSISTENT',
          `${node} is typed as disjoint classes ${first} and ${second}`,
          { ruleSetId, disjointPair: [first, second] },
        );
      }
    }
  }
}

function countFor(list: readonly RdfTriple[] | undefined, subject: string): readonly RdfTriple[] {
  if (list === undefined) return [];
  return list.filter((triple) => triple.subject.iri === subject);
}

function readCount(term: RdfTerm, label: string): number {
  if (
    term.kind !== 'literal' ||
    term.datatype !== `${XSD_NAMESPACE}integer` ||
    !/^\d+$/.test(term.value)
  ) {
    throw new NovaError('E_VALIDATION_FAILED', `${label} must be a non-negative integer literal`);
  }
  return Number(term.value);
}

function optionalSingleIri(
  index: DerivationIndex,
  shape: string,
  predicate: string,
  label: string,
): string | null {
  const matches = countFor(index.get(predicate), shape);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new NovaError('E_VALIDATION_FAILED', `${label} must be declared at most once`);
  }
  const value = objectIri(matches[0]!);
  if (value === null) {
    throw new NovaError('E_VALIDATION_FAILED', `${label} must be an IRI`);
  }
  return value;
}

function parseShape(index: DerivationIndex, shapeId: string): ShapeDefinition {
  const shapeNode = `${ONTOLOGY_SHAPE_PREFIX}${shapeId}`;
  const declared = at(index, RDF.type).some(
    (triple) => subjectIri(triple) === shapeNode && objectIri(triple) === SH.nodeShape,
  );
  if (!declared) {
    throw new NovaError('E_NOT_FOUND', `shape ${shapeId} does not exist`);
  }
  const targetTriples = countFor(index.get(SH.targetClass), shapeNode);
  const targetClasses: string[] = [];
  for (const triple of targetTriples) {
    const target = objectIri(triple);
    if (target === null) {
      throw new NovaError('E_VALIDATION_FAILED', `shape ${shapeId} targetClass must be an IRI`);
    }
    targetClasses.push(target);
  }
  if (targetClasses.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', `shape ${shapeId} must declare sh:targetClass`);
  }
  const properties: PropertyConstraint[] = [];
  for (const link of countFor(index.get(SH.property), shapeNode)) {
    const propertyNode = objectIri(link);
    if (propertyNode === null) {
      throw new NovaError('E_VALIDATION_FAILED', `shape ${shapeId} property link must be an IRI`);
    }
    const pathMatches = countFor(index.get(SH.path), propertyNode);
    if (pathMatches.length !== 1) {
      throw new NovaError('E_VALIDATION_FAILED', `shape ${shapeId} property must declare one sh:path`);
    }
    const path = objectIri(pathMatches[0]!);
    if (path === null) {
      throw new NovaError('E_VALIDATION_FAILED', `shape ${shapeId} sh:path must be an IRI`);
    }
    const minMatches = countFor(index.get(SH.minCount), propertyNode);
    const maxMatches = countFor(index.get(SH.maxCount), propertyNode);
    if (minMatches.length > 1 || maxMatches.length > 1) {
      throw new NovaError('E_VALIDATION_FAILED', `shape ${shapeId} cardinality must be declared once`);
    }
    const minCount = minMatches.length === 0 ? null : readCount(minMatches[0]!.object, 'sh:minCount');
    const maxCount = maxMatches.length === 0 ? null : readCount(maxMatches[0]!.object, 'sh:maxCount');
    if (minCount !== null && maxCount !== null && minCount > maxCount) {
      throw new NovaError('E_VALIDATION_FAILED', `shape ${shapeId} sh:minCount exceeds sh:maxCount`);
    }
    properties.push({
      shape: shapeId,
      path,
      minCount,
      maxCount,
      datatype: optionalSingleIri(index, propertyNode, SH.datatype, `shape ${shapeId} sh:datatype`),
      className: optionalSingleIri(index, propertyNode, SH.className, `shape ${shapeId} sh:class`),
    });
  }
  return { targetClasses, properties };
}

function datatypeMatches(term: RdfTerm, datatype: string): boolean {
  if (term.kind !== 'literal') return false;
  if (term.datatype !== null) return term.datatype === datatype;
  return term.language === null && datatype === `${XSD_NAMESPACE}string`;
}

function violationKey(violation: AssessmentViolation): string {
  return [
    violation.shapeId,
    violation.focusNode,
    violation.path,
    violation.constraint,
    String(violation.expected),
    String(violation.actual),
  ].join('\u0000');
}

function validateShapes(
  triples: readonly RdfTriple[],
  shapeId: string | undefined,
): readonly AssessmentViolation[] {
  if (shapeId === undefined) return [];
  const index = groupByPredicate(triples);
  const shape = parseShape(index, shapeId);
  const types = typeMaps(triples);
  const violations = new Map<string, AssessmentViolation>();
  const focus = new Set<string>();
  for (const target of shape.targetClasses) {
    for (const node of types.byClass.get(target) ?? []) focus.add(node);
  }
  const orderedFocus = [...focus].sort();
  for (const constraint of [...shape.properties].sort((a, b) => {
    const left = `${a.shape}\u0000${a.path}`;
    const right = `${b.shape}\u0000${b.path}`;
    return left < right ? -1 : left > right ? 1 : 0;
  })) {
    const edges = at(index, constraint.path);
    for (const node of orderedFocus) {
      const values = edges.filter((edge) => subjectIri(edge) === node).map((edge) => edge.object);
      const emit = (
        constraintName: AssessmentViolation['constraint'],
        expected: JsonValue,
        actual: JsonValue,
      ): void => {
        const violation: AssessmentViolation = {
          shapeId: constraint.shape,
          focusNode: node,
          path: constraint.path,
          constraint: constraintName,
          expected,
          actual,
        };
        violations.set(violationKey(violation), violation);
      };
      if (constraint.minCount !== null && values.length < constraint.minCount) {
        emit('minCount', constraint.minCount, values.length);
      }
      if (constraint.maxCount !== null && values.length > constraint.maxCount) {
        emit('maxCount', constraint.maxCount, values.length);
      }
      if (constraint.datatype !== null) {
        for (const value of values) {
          if (!datatypeMatches(value, constraint.datatype)) {
            emit('datatype', constraint.datatype, serializeTerm(value));
          }
        }
      }
      if (constraint.className !== null) {
        for (const value of values) {
          const typed = value.kind === 'iri' && types.byNode.get(value.iri)?.has(constraint.className) === true;
          if (!typed) {
            emit('class', constraint.className, serializeTerm(value));
          }
        }
      }
    }
  }
  return [...violations.values()].sort((a, b) => {
    const left = violationKey(a);
    const right = violationKey(b);
    return left < right ? -1 : 1;
  });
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
  for (;;) {
    const snapshot = graph.triples.slice();
    const index = groupByPredicate(snapshot);
    const before = graph.triples.length;
    derive(graph, snapshot, index, input.profile, rounds + 1);
    if (graph.triples.length === before) break;
    rounds += 1;
    if (rounds > maxIterations) {
      throw new NovaError(
        'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED',
        `closure exceeded ${maxIterations} saturation rounds`,
        { iterations: rounds, facts: graph.triples.length, budget: maxIterations },
      );
    }
  }
  assertConsistent(graph.triples, input.ruleSetId);
  const violations = validateShapes(graph.triples, input.shapeId);
  return {
    conforms: violations.length === 0,
    closureDigest: ontologyDigest(graph.triples),
    reasoningProfile: input.profile,
    factCount: graph.triples.length,
    violations,
    closure: graph.triples,
  };
}
