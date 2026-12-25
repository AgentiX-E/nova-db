import type { JsonValue } from '@agentix-e/novadb-specs';
import { NovaError } from '../../errors.ts';
import {
  parseSparqlDlQuery,
  type SparqlAskResult,
  type SparqlDlFilter,
  type SparqlDlPattern,
  type SparqlDlQuery,
  type SparqlDlSlot,
  type SparqlResult,
  type SparqlSelectResult,
} from '../algebra/sparql.ts';
import {
  RDF_TYPE_IRI,
  normalizeTriples,
  ontologyDigest,
  termEquals,
  termToJson,
  type RdfBnode,
  type RdfIri,
  type RdfLiteral,
  type RdfSubject,
  type RdfTerm,
  type RdfTriple,
} from '../semantics/ontology.ts';
import { OWL_NAMESPACE, RDF_NAMESPACE, RDFS_NAMESPACE } from './reasoning.ts';
import { closeOwlRdfBased } from './owl-rdf-based.ts';

const RDF = RDF_NAMESPACE;
const RDFS = RDFS_NAMESPACE;
const OWL = OWL_NAMESPACE;

const IRI = {
  type: RDF_TYPE_IRI,
  first: `${RDF}first`,
  rest: `${RDF}rest`,
  nil: `${RDF}nil`,
  subClassOf: `${RDFS}subClassOf`,
  subPropertyOf: `${RDFS}subPropertyOf`,
  domain: `${RDFS}domain`,
  range: `${RDFS}range`,
  equivalentClass: `${OWL}equivalentClass`,
  disjointWith: `${OWL}disjointWith`,
  inverseOf: `${OWL}inverseOf`,
  sameAs: `${OWL}sameAs`,
  differentFrom: `${OWL}differentFrom`,
  intersectionOf: `${OWL}intersectionOf`,
  unionOf: `${OWL}unionOf`,
  complementOf: `${OWL}complementOf`,
  oneOf: `${OWL}oneOf`,
  onProperty: `${OWL}onProperty`,
  someValuesFrom: `${OWL}someValuesFrom`,
  allValuesFrom: `${OWL}allValuesFrom`,
  hasValue: `${OWL}hasValue`,
  onClass: `${OWL}onClass`,
  minCardinality: `${OWL}minCardinality`,
  maxCardinality: `${OWL}maxCardinality`,
  cardinality: `${OWL}cardinality`,
  minQualifiedCardinality: `${OWL}minQualifiedCardinality`,
  maxQualifiedCardinality: `${OWL}maxQualifiedCardinality`,
  qualifiedCardinality: `${OWL}qualifiedCardinality`,
  thing: `${OWL}Thing`,
  nothing: `${OWL}Nothing`,
  class: `${OWL}Class`,
  rdfsClass: `${RDFS}Class`,
  objectProperty: `${OWL}ObjectProperty`,
  datatypeProperty: `${OWL}DatatypeProperty`,
  annotationProperty: `${OWL}AnnotationProperty`,
  namedIndividual: `${OWL}NamedIndividual`,
  ontology: `${OWL}Ontology`,
  restriction: `${OWL}Restriction`,
  functionalProperty: `${OWL}FunctionalProperty`,
  inverseFunctionalProperty: `${OWL}InverseFunctionalProperty`,
} as const;

/** Entailment regimes served by the rule-based OWL evaluator. */
export const OWL_ENTAILMENT_REGIMES = ['owl-direct', 'owl-rdf-based'] as const;
/** Entailment regime names accepted by {@link evaluateOwlDirectQuery}. */
export type OwlEntailmentRegime = (typeof OWL_ENTAILMENT_REGIMES)[number];

/** Node bound on completion-graph nodes for one entailment check. */
export const OWL_DIRECT_MAX_NODES = 64;
/** Step bound on completion-graph saturation for one entailment check. */
export const OWL_DIRECT_MAX_STEPS = 20_000;

/** Resource limits for one entailment evaluation. */
export interface OwlDirectLimits {
  readonly maxNodes: number;
  readonly maxSteps: number;
}

/** Default limits used when a caller does not override them. */
export const DEFAULT_OWL_DIRECT_LIMITS: OwlDirectLimits = Object.freeze({
  maxNodes: OWL_DIRECT_MAX_NODES,
  maxSteps: OWL_DIRECT_MAX_STEPS,
});

/** Options accepted by {@link evaluateOwlDirectQuery}. */
export interface OwlDirectQueryOptions {
  /** Declared entailment regime; both regimes share the supported DL fragment. */
  readonly regime?: OwlEntailmentRegime;
  /** Resource limits for each entailment check. */
  readonly limits?: Partial<OwlDirectLimits>;
  /** Receives the term-level SELECT or ASK result before JSON row encoding. */
  readonly captureResult?: (result: SparqlResult) => void;
  /**
   * Classification cache reused across queries. Defaults to the process-wide
   * cache; pass an isolated cache for deterministic accounting or `null` to
   * disable caching.
   */
  readonly classificationCache?: OwlClassificationCache | null;
}

/** Entailment query result: projected rows encoded like SPARQL JSON rows. */
export interface OwlEntailmentQueryResult {
  readonly variables: readonly string[];
  readonly rows: readonly Record<string, JsonValue>[];
}

const DECLARATION_TYPES: ReadonlySet<string> = new Set([
  IRI.class,
  IRI.rdfsClass,
  IRI.objectProperty,
  IRI.datatypeProperty,
  IRI.annotationProperty,
  IRI.namedIndividual,
  IRI.ontology,
  IRI.restriction,
  IRI.functionalProperty,
  IRI.inverseFunctionalProperty,
]);

const VOCABULARY_PREDICATES: ReadonlySet<string> = new Set([
  IRI.type,
  IRI.first,
  IRI.rest,
  IRI.subClassOf,
  IRI.subPropertyOf,
  IRI.domain,
  IRI.range,
  IRI.equivalentClass,
  IRI.disjointWith,
  IRI.inverseOf,
  IRI.sameAs,
  IRI.differentFrom,
  IRI.intersectionOf,
  IRI.unionOf,
  IRI.complementOf,
  IRI.oneOf,
  IRI.onProperty,
  IRI.someValuesFrom,
  IRI.allValuesFrom,
  IRI.hasValue,
  IRI.onClass,
  IRI.minCardinality,
  IRI.maxCardinality,
  IRI.cardinality,
  IRI.minQualifiedCardinality,
  IRI.maxQualifiedCardinality,
  IRI.qualifiedCardinality,
]);

interface Role {
  readonly iri: string;
  readonly inverse: boolean;
}

type Concept =
  | { readonly kind: 'top' }
  | { readonly kind: 'bottom' }
  | { readonly kind: 'named'; readonly iri: string }
  | { readonly kind: 'complement'; readonly iri: string }
  | { readonly kind: 'and'; readonly items: readonly Concept[] }
  | { readonly kind: 'or'; readonly items: readonly Concept[] }
  | { readonly kind: 'some'; readonly role: Role; readonly filler: Concept }
  | { readonly kind: 'all'; readonly role: Role; readonly filler: Concept }
  | { readonly kind: 'min'; readonly role: Role; readonly n: number; readonly filler: Concept }
  | { readonly kind: 'max'; readonly role: Role; readonly n: number; readonly filler: Concept }
  | { readonly kind: 'oneOf'; readonly values: readonly string[] }
  | { readonly kind: 'notOneOf'; readonly values: readonly string[] };

const TOP: Concept = { kind: 'top' };
const BOTTOM: Concept = { kind: 'bottom' };
const TOP_KEY = 'T';

function unsupportedOwl(feature: string, message: string): never {
  throw new NovaError('E_SEMANTIC_UNSUPPORTED', message, { feature });
}

function conceptOfIri(iri: string): Concept {
  if (iri === IRI.thing) return TOP;
  if (iri === IRI.nothing) return BOTTOM;
  return { kind: 'named', iri };
}

function conceptKey(concept: Concept): string {
  switch (concept.kind) {
    case 'top':
      return TOP_KEY;
    case 'bottom':
      return 'B';
    case 'named':
      return `N(${concept.iri})`;
    case 'complement':
      return `C(${concept.iri})`;
    case 'and':
      return `A(${concept.items.map(conceptKey).join(',')})`;
    case 'or':
      return `O(${concept.items.map(conceptKey).join(',')})`;
    case 'some':
      return `S(${roleKey(concept.role)},${conceptKey(concept.filler)})`;
    case 'all':
      return `U(${roleKey(concept.role)},${conceptKey(concept.filler)})`;
    case 'min':
      return `G(${concept.n},${roleKey(concept.role)},${conceptKey(concept.filler)})`;
    case 'max':
      return `L(${concept.n},${roleKey(concept.role)},${conceptKey(concept.filler)})`;
    case 'oneOf':
      return `I(${[...concept.values].sort().join(',')})`;
    case 'notOneOf':
      return `J(${[...concept.values].sort().join(',')})`;
  }
}

function roleKey(role: Role): string {
  return `${role.inverse ? '^' : ''}${role.iri}`;
}

function roleAtomKey(role: Role): string {
  return `${role.inverse ? '-' : '+'}${role.iri}`;
}

/** Negation normal form: assumes the input is already in NNF. */
function negate(concept: Concept): Concept {
  switch (concept.kind) {
    case 'top':
      return BOTTOM;
    case 'bottom':
      return TOP;
    case 'named':
      return { kind: 'complement', iri: concept.iri };
    case 'complement':
      return { kind: 'named', iri: concept.iri };
    case 'and':
      return { kind: 'or', items: concept.items.map(negate) };
    case 'or':
      return { kind: 'and', items: concept.items.map(negate) };
    case 'some':
      return { kind: 'all', role: concept.role, filler: negate(concept.filler) };
    case 'all':
      return { kind: 'some', role: concept.role, filler: negate(concept.filler) };
    case 'min':
      if (concept.n === 0) return BOTTOM;
      return { kind: 'max', role: concept.role, n: concept.n - 1, filler: concept.filler };
    case 'max':
      return { kind: 'min', role: concept.role, n: concept.n + 1, filler: concept.filler };
    case 'oneOf':
      return { kind: 'notOneOf', values: concept.values };
    case 'notOneOf':
      return { kind: 'oneOf', values: concept.values };
  }
}

function termKey(term: RdfIri | RdfLiteral | RdfBnode): string {
  if (term.kind === 'iri') return `i:${term.iri}`;
  if (term.kind === 'bnode') return `b:${term.label}`;
  return `l:${term.value}:${term.datatype ?? ''}:${term.language ?? ''}`;
}

function iriTerm(iri: string): RdfIri {
  return { kind: 'iri', iri };
}

const BNODE_INDIVIDUAL_PREFIX = '\u0000b:';

function individualKey(subject: RdfSubject): string {
  return subject.kind === 'iri' ? subject.iri : `${BNODE_INDIVIDUAL_PREFIX}${subject.label}`;
}

function individualTerm(key: string): RdfIri | RdfBnode {
  if (key.startsWith(BNODE_INDIVIDUAL_PREFIX)) {
    return { kind: 'bnode', label: key.slice(BNODE_INDIVIDUAL_PREFIX.length) };
  }
  return iriTerm(key);
}

function namedClassesOf(concept: Concept, out: Set<string>): void {
  switch (concept.kind) {
    case 'top':
    case 'bottom':
      return;
    case 'named':
    case 'complement':
      out.add(concept.iri);
      return;
    case 'and':
    case 'or':
      for (const item of concept.items) namedClassesOf(item, out);
      return;
    case 'some':
    case 'all':
    case 'min':
    case 'max':
      namedClassesOf(concept.filler, out);
      return;
    case 'oneOf':
    case 'notOneOf':
      return;
  }
}

function rolesOf(concept: Concept, out: Set<string>): void {
  switch (concept.kind) {
    case 'top':
    case 'bottom':
    case 'named':
    case 'complement':
    case 'oneOf':
    case 'notOneOf':
      return;
    case 'and':
    case 'or':
      for (const item of concept.items) rolesOf(item, out);
      return;
    case 'some':
    case 'all':
    case 'min':
    case 'max':
      out.add(concept.role.iri);
      rolesOf(concept.filler, out);
      return;
  }
}

/* ------------------------------------------------------------------------- *
 * Class expression reader (shared by data graphs and query patterns)
 * ------------------------------------------------------------------------- */

interface ClassNodeRef {
  readonly kind: 'iri' | 'anon';
  readonly value: string;
}

type ClassRef =
  | ClassNodeRef
  | { readonly kind: 'literal'; readonly term: RdfTerm }
  | { readonly kind: 'var'; readonly name: string };

interface ClassEdge {
  readonly predicate: string;
  readonly target: ClassRef;
}

type ClassReader = (ref: ClassNodeRef) => readonly ClassEdge[];

function readList(head: ClassRef, read: ClassReader, label: string): readonly ClassRef[] {
  const items: ClassRef[] = [];
  let current = head;
  const seen = new Set<string>();
  while (!(current.kind === 'iri' && current.value === IRI.nil)) {
    if (current.kind !== 'iri' && current.kind !== 'anon') {
      unsupportedOwl('owl-direct-list', `owl:${label} list cell is not a node`);
    }
    const key = `${current.kind}:${current.value}`;
    if (seen.has(key)) unsupportedOwl('owl-direct-list', `owl:${label} list is cyclic`);
    seen.add(key);
    const edges = read(current);
    const first = edges.find((edge) => edge.predicate === IRI.first);
    const rest = edges.find((edge) => edge.predicate === IRI.rest);
    if (first === undefined || rest === undefined) {
      unsupportedOwl('owl-direct-list', `owl:${label} list cell lacks rdf:first/rdf:rest`);
    }
    items.push(first.target);
    current = rest.target;
  }
  return items;
}

function cardinalityOf(ref: ClassRef): number {
  if (ref.kind !== 'literal' || ref.term.kind !== 'literal') {
    unsupportedOwl('owl-direct-concept', 'cardinality restriction requires a literal value');
  }
  const value = Number(ref.term.value);
  if (!Number.isInteger(value) || value < 0) {
    unsupportedOwl('owl-direct-concept', `cardinality value ${ref.term.value} is not a non-negative integer`);
  }
  return value;
}

function conceptFromRef(
  ref: ClassRef,
  read: ClassReader,
  repOf: (iri: string) => string,
  visiting: Set<string>,
): Concept {
  if (ref.kind === 'iri') return conceptOfIri(ref.value);
  if (ref.kind === 'var') {
    return unsupportedOwl('owl-direct-concept', 'class expression references a query variable');
  }
  if (ref.kind === 'literal') {
    return unsupportedOwl('owl-direct-concept', 'literal cannot appear as a class expression');
  }
  const visitKey = `${ref.kind}:${ref.value}`;
  if (visiting.has(visitKey)) unsupportedOwl('owl-direct-concept', 'cyclic class expression');
  visiting.add(visitKey);
  try {
    const edges = read(ref);
    const targetOf = (predicate: string): ClassRef | undefined =>
      edges.find((edge) => edge.predicate === predicate)?.target;
    const intersection = targetOf(IRI.intersectionOf);
    if (intersection !== undefined) {
      return {
        kind: 'and',
        items: readList(intersection, read, 'intersectionOf').map((item) =>
          conceptFromRef(item, read, repOf, visiting),
        ),
      };
    }
    const union = targetOf(IRI.unionOf);
    if (union !== undefined) {
      return {
        kind: 'or',
        items: readList(union, read, 'unionOf').map((item) => conceptFromRef(item, read, repOf, visiting)),
      };
    }
    const complement = targetOf(IRI.complementOf);
    if (complement !== undefined) {
      return negate(conceptFromRef(complement, read, repOf, visiting));
    }
    const oneOf = targetOf(IRI.oneOf);
    if (oneOf !== undefined) {
      return {
        kind: 'oneOf',
        values: readList(oneOf, read, 'oneOf').map((item) => {
          if (item.kind !== 'iri') {
            unsupportedOwl('owl-direct-concept', 'owl:oneOf members must be IRIs');
          }
          return repOf(item.value);
        }),
      };
    }
    const onProperty = targetOf(IRI.onProperty);
    if (onProperty !== undefined) {
      if (onProperty.kind !== 'iri') {
        unsupportedOwl('owl-direct-concept', 'owl:onProperty must be an IRI');
      }
      const role: Role = { iri: onProperty.value, inverse: false };
      const some = targetOf(IRI.someValuesFrom);
      if (some !== undefined) {
        return { kind: 'some', role, filler: conceptFromRef(some, read, repOf, visiting) };
      }
      const all = targetOf(IRI.allValuesFrom);
      if (all !== undefined) {
        return { kind: 'all', role, filler: conceptFromRef(all, read, repOf, visiting) };
      }
      const hasValue = targetOf(IRI.hasValue);
      if (hasValue !== undefined) {
        if (hasValue.kind !== 'iri') {
          unsupportedOwl('owl-direct-concept', 'owl:hasValue must be an IRI');
        }
        return { kind: 'some', role, filler: { kind: 'oneOf', values: [repOf(hasValue.value)] } };
      }
      const onClass = targetOf(IRI.onClass);
      const fillerOf = (): Concept => {
        if (onClass === undefined) return TOP;
        if (onClass.kind === 'literal') {
          unsupportedOwl('owl-direct-concept', 'owl:onClass cannot be a literal');
        }
        return conceptFromRef(onClass, read, repOf, visiting);
      };
      const minQualified = targetOf(IRI.minQualifiedCardinality);
      if (minQualified !== undefined) {
        return { kind: 'min', role, n: cardinalityOf(minQualified), filler: fillerOf() };
      }
      const maxQualified = targetOf(IRI.maxQualifiedCardinality);
      if (maxQualified !== undefined) {
        return { kind: 'max', role, n: cardinalityOf(maxQualified), filler: fillerOf() };
      }
      const exactQualified = targetOf(IRI.qualifiedCardinality);
      if (exactQualified !== undefined) {
        const n = cardinalityOf(exactQualified);
        const filler = fillerOf();
        return {
          kind: 'and',
          items: [
            { kind: 'min', role, n, filler },
            { kind: 'max', role, n, filler },
          ],
        };
      }
      const minUnqualified = targetOf(IRI.minCardinality);
      if (minUnqualified !== undefined) {
        return { kind: 'min', role, n: cardinalityOf(minUnqualified), filler: TOP };
      }
      const maxUnqualified = targetOf(IRI.maxCardinality);
      if (maxUnqualified !== undefined) {
        return { kind: 'max', role, n: cardinalityOf(maxUnqualified), filler: TOP };
      }
      const exactUnqualified = targetOf(IRI.cardinality);
      if (exactUnqualified !== undefined) {
        const n = cardinalityOf(exactUnqualified);
        return {
          kind: 'and',
          items: [
            { kind: 'min', role, n, filler: TOP },
            { kind: 'max', role, n, filler: TOP },
          ],
        };
      }
    }
    return unsupportedOwl('owl-direct-concept', 'anonymous class expression has no supported constructor');
  } finally {
    visiting.delete(visitKey);
  }
}

/* ------------------------------------------------------------------------- *
 * Knowledge base
 * ------------------------------------------------------------------------- */

interface RoleAssertion {
  readonly subject: string;
  readonly role: string;
  readonly object: { readonly kind: 'individual'; readonly rep: string } | { readonly kind: 'literal'; readonly term: RdfLiteral };
}

interface Gci {
  readonly lhs: Concept;
  readonly rhs: Concept;
}

interface EntailmentLimits {
  readonly maxNodes: number;
  readonly maxSteps: number;
}

class OwlKnowledgeBase {
  readonly individuals: readonly string[];
  readonly classSignature: readonly string[];
  readonly roleIris: readonly string[];
  readonly #repOf: Map<string, string>;
  readonly #membersOf: Map<string, string[]>;
  readonly #individuals: Set<string>;
  readonly #typesOf: Map<string, Concept[]>;
  readonly #assertions: readonly RoleAssertion[];
  readonly #gcis: readonly Gci[];
  readonly #functionalRoles: readonly Role[];
  readonly #domainByAtom: Map<string, Concept[]>;
  readonly #rangeByAtom: Map<string, Concept[]>;
  readonly #roleImplications: Map<string, Set<string>>;
  readonly #instanceCache: Map<string, boolean>;
  readonly #subsumptionCache: Map<string, boolean>;
  readonly #relations: Map<string, readonly RolePair[]>;
  readonly limits: EntailmentLimits;

  constructor(triples: readonly RdfTriple[], limits: EntailmentLimits) {
    this.limits = limits;
    const normalized = normalizeTriples(triples);
    const edgesBySubject = new Map<string, ClassEdge[]>();
    const pushEdge = (subject: ClassNodeRef, predicate: string, target: ClassRef): void => {
      const key = `${subject.kind}:${subject.value}`;
      const bucket = edgesBySubject.get(key);
      const edge: ClassEdge = { predicate, target };
      if (bucket === undefined) edgesBySubject.set(key, [edge]);
      else bucket.push(edge);
    };
    for (const triple of normalized) {
      const subject: ClassNodeRef =
        triple.subject.kind === 'iri'
          ? { kind: 'iri', value: triple.subject.iri }
          : { kind: 'anon', value: triple.subject.label };
      const target: ClassRef =
        triple.object.kind === 'iri'
          ? { kind: 'iri', value: triple.object.iri }
          : triple.object.kind === 'bnode'
            ? { kind: 'anon', value: triple.object.label }
            : { kind: 'literal', term: triple.object };
      pushEdge(subject, triple.predicate, target);
    }
    const read: ClassReader = (ref) => edgesBySubject.get(`${ref.kind}:${ref.value}`) ?? [];

    const sameAsPairs: [string, string][] = [];
    const declaredClasses = new Set<string>();
    const declaredIndividuals = new Set<string>();
    const functionalIris = new Set<string>();
    const inverseFunctionalIris = new Set<string>();
    const roleIris = new Set<string>();
    const inversePairs: [string, string][] = [];
    const subPropertyPairs: [string, string][] = [];
    const classIris = new Set<string>([IRI.thing, IRI.nothing]);
    const typeAssertions: RdfTriple[] = [];
    const roleAssertions: { readonly subject: string; readonly triple: RdfTriple }[] = [];
    const domainTriples: RdfTriple[] = [];
    const rangeTriples: RdfTriple[] = [];
    const tboxTriples: RdfTriple[] = [];

    for (const triple of normalized) {
      const subjectIri = triple.subject.kind === 'iri' ? triple.subject.iri : null;
      const objectIri = triple.object.kind === 'iri' ? triple.object.iri : null;
      if (triple.predicate === IRI.type) {
        if (objectIri !== null && DECLARATION_TYPES.has(objectIri)) {
          if (subjectIri === null) continue;
          if (objectIri === IRI.class || objectIri === IRI.rdfsClass) declaredClasses.add(subjectIri);
          else if (objectIri === IRI.namedIndividual) declaredIndividuals.add(subjectIri);
          else if (objectIri === IRI.functionalProperty) functionalIris.add(subjectIri);
          else if (objectIri === IRI.inverseFunctionalProperty) inverseFunctionalIris.add(subjectIri);
          else if (
            objectIri === IRI.objectProperty ||
            objectIri === IRI.datatypeProperty ||
            objectIri === IRI.annotationProperty
          ) {
            roleIris.add(subjectIri);
          }
          continue;
        }
        typeAssertions.push(triple);
        continue;
      }
      if (triple.predicate === IRI.sameAs) {
        if (subjectIri !== null && objectIri !== null) sameAsPairs.push([subjectIri, objectIri]);
        continue;
      }
      if (triple.predicate === IRI.differentFrom) continue;
      if (triple.predicate === IRI.inverseOf) {
        if (subjectIri !== null && objectIri !== null) {
          inversePairs.push([subjectIri, objectIri]);
          roleIris.add(subjectIri);
          roleIris.add(objectIri);
        }
        continue;
      }
      if (triple.predicate === IRI.subPropertyOf) {
        if (subjectIri !== null && objectIri !== null) {
          subPropertyPairs.push([subjectIri, objectIri]);
          roleIris.add(subjectIri);
          roleIris.add(objectIri);
        }
        continue;
      }
      if (triple.predicate === IRI.domain) {
        domainTriples.push(triple);
        continue;
      }
      if (triple.predicate === IRI.range) {
        rangeTriples.push(triple);
        continue;
      }
      if (triple.predicate === IRI.subClassOf || triple.predicate === IRI.equivalentClass || triple.predicate === IRI.disjointWith) {
        tboxTriples.push(triple);
        continue;
      }
      if (triple.predicate === IRI.complementOf) {
        tboxTriples.push(triple);
        continue;
      }
      if (VOCABULARY_PREDICATES.has(triple.predicate)) continue;
      roleAssertions.push({ subject: individualKey(triple.subject), triple });
      roleIris.add(triple.predicate);
    }

    const individualSet = new Set<string>(declaredIndividuals);
    for (const entry of roleAssertions) {
      individualSet.add(entry.subject);
      if (entry.triple.object.kind !== 'literal') {
        individualSet.add(individualKey(entry.triple.object));
      }
    }
    for (const triple of typeAssertions) {
      if (triple.object.kind === 'bnode' || (triple.object.kind === 'iri' && !DECLARATION_TYPES.has(triple.object.iri))) {
        individualSet.add(individualKey(triple.subject));
      }
    }
    for (const [left, right] of sameAsPairs) {
      individualSet.add(left);
      individualSet.add(right);
    }
    for (const triple of normalized) {
      if (triple.predicate === IRI.oneOf || triple.predicate === IRI.hasValue) {
        if (triple.object.kind === 'iri') individualSet.add(triple.object.iri);
      }
    }
    const individuals = [...individualSet].sort();
    this.#individuals = individualSet;
    this.individuals = individuals;

    const parent = new Map<string, string>();
    for (const iri of individuals) parent.set(iri, iri);
    const find = (iri: string): string => {
      let current = iri;
      while (parent.get(current) !== current) current = parent.get(current)!;
      return current;
    };
    for (const [left, right] of sameAsPairs) {
      const leftRoot = find(left);
      const rightRoot = find(right);
      if (leftRoot === rightRoot) continue;
      if (leftRoot < rightRoot) parent.set(rightRoot, leftRoot);
      else parent.set(leftRoot, rightRoot);
    }
    const repOfMap = new Map<string, string>();
    const membersOf = new Map<string, string[]>();
    for (const iri of individuals) {
      const rep = find(iri);
      repOfMap.set(iri, rep);
      const bucket = membersOf.get(rep);
      if (bucket === undefined) membersOf.set(rep, [iri]);
      else bucket.push(iri);
    }
    for (const members of membersOf.values()) members.sort();
    this.#repOf = repOfMap;
    this.#membersOf = membersOf;
    const repOf = (iri: string): string => repOfMap.get(iri) ?? iri;

    const gcis: Gci[] = [];
    const parseRef = (term: RdfTerm): ClassRef => {
      if (term.kind === 'iri') return { kind: 'iri', value: term.iri };
      if (term.kind === 'bnode') return { kind: 'anon', value: term.label };
      return { kind: 'literal', term };
    };
    const conceptOf = (ref: ClassRef): Concept => conceptFromRef(ref, read, repOf, new Set());
    for (const triple of tboxTriples) {
      const left = parseRef(triple.subject);
      const right = parseRef(triple.object);
      if (triple.predicate === IRI.subClassOf) {
        gcis.push({ lhs: conceptOf(left), rhs: conceptOf(right) });
      } else if (triple.predicate === IRI.equivalentClass) {
        const leftConcept = conceptOf(left);
        const rightConcept = conceptOf(right);
        gcis.push({ lhs: leftConcept, rhs: rightConcept });
        gcis.push({ lhs: rightConcept, rhs: leftConcept });
      } else if (triple.predicate === IRI.disjointWith) {
        gcis.push({ lhs: { kind: 'and', items: [conceptOf(left), conceptOf(right)] }, rhs: BOTTOM });
      } else if (triple.predicate === IRI.complementOf) {
        if (left.kind === 'iri') {
          const leftClass = conceptOf(left);
          const rightConcept = conceptOf(right);
          gcis.push({ lhs: leftClass, rhs: negate(rightConcept) });
          gcis.push({ lhs: rightConcept, rhs: negate(leftClass) });
        } else {
          gcis.push({ lhs: conceptOf(left), rhs: negate(conceptOf(right)) });
        }
      }
    }

    const domainByAtom = new Map<string, Concept[]>();
    const rangeByAtom = new Map<string, Concept[]>();
    const pushAtomConcept = (map: Map<string, Concept[]>, key: string, concept: Concept): void => {
      const bucket = map.get(key);
      if (bucket === undefined) map.set(key, [concept]);
      else bucket.push(concept);
    };
    for (const triple of domainTriples) {
      if (triple.subject.kind !== 'iri') continue;
      roleIris.add(triple.subject.iri);
      const concept = conceptOf(parseRef(triple.object));
      pushAtomConcept(domainByAtom, roleAtomKey({ iri: triple.subject.iri, inverse: false }), concept);
      pushAtomConcept(rangeByAtom, roleAtomKey({ iri: triple.subject.iri, inverse: true }), concept);
    }
    for (const triple of rangeTriples) {
      if (triple.subject.kind !== 'iri') continue;
      roleIris.add(triple.subject.iri);
      const concept = conceptOf(parseRef(triple.object));
      pushAtomConcept(rangeByAtom, roleAtomKey({ iri: triple.subject.iri, inverse: false }), concept);
      pushAtomConcept(domainByAtom, roleAtomKey({ iri: triple.subject.iri, inverse: true }), concept);
    }
    for (const [atom, concepts] of domainByAtom) {
      const inverse = atom.startsWith('-');
      const iri = atom.slice(1);
      for (const concept of concepts) {
        gcis.push({
          lhs: { kind: 'some', role: { iri, inverse }, filler: TOP },
          rhs: concept,
        });
      }
    }
    this.#domainByAtom = domainByAtom;
    this.#rangeByAtom = rangeByAtom;

    const typesOf = new Map<string, Concept[]>();
    for (const triple of typeAssertions) {
      const rep = repOf(individualKey(triple.subject));
      const concept = conceptOf(parseRef(triple.object));
      const bucket = typesOf.get(rep);
      if (bucket === undefined) typesOf.set(rep, [concept]);
      else bucket.push(concept);
      namedClassesOf(concept, classIris);
    }
    for (const gci of gcis) {
      namedClassesOf(gci.lhs, classIris);
      namedClassesOf(gci.rhs, classIris);
    }
    for (const iri of declaredClasses) classIris.add(iri);
    for (const list of typesOf.values()) {
      for (const concept of list) namedClassesOf(concept, classIris);
    }
    this.#typesOf = typesOf;

    for (const gci of gcis) {
      rolesOf(gci.lhs, roleIris);
      rolesOf(gci.rhs, roleIris);
    }
    for (const list of typesOf.values()) {
      for (const concept of list) rolesOf(concept, roleIris);
    }
    for (const bucket of domainByAtom.values()) {
      for (const concept of bucket) rolesOf(concept, roleIris);
    }
    for (const bucket of rangeByAtom.values()) {
      for (const concept of bucket) rolesOf(concept, roleIris);
    }

    const roleImplications = new Map<string, Set<string>>();
    const ensureAtom = (key: string): Set<string> => {
      let set = roleImplications.get(key);
      if (set === undefined) {
        set = new Set([key]);
        roleImplications.set(key, set);
      }
      return set;
    };
    for (const iri of roleIris) {
      ensureAtom(roleAtomKey({ iri, inverse: false }));
      ensureAtom(roleAtomKey({ iri, inverse: true }));
    }
    const addImplication = (from: string, to: string): void => {
      ensureAtom(from).add(to);
      ensureAtom(to);
    };
    for (const [left, right] of inversePairs) {
      addImplication(roleAtomKey({ iri: left, inverse: false }), roleAtomKey({ iri: right, inverse: true }));
      addImplication(roleAtomKey({ iri: right, inverse: true }), roleAtomKey({ iri: left, inverse: false }));
      addImplication(roleAtomKey({ iri: right, inverse: false }), roleAtomKey({ iri: left, inverse: true }));
      addImplication(roleAtomKey({ iri: left, inverse: true }), roleAtomKey({ iri: right, inverse: false }));
    }
    for (const [left, right] of subPropertyPairs) {
      addImplication(roleAtomKey({ iri: left, inverse: false }), roleAtomKey({ iri: right, inverse: false }));
      addImplication(roleAtomKey({ iri: left, inverse: true }), roleAtomKey({ iri: right, inverse: true }));
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const [key, targets] of roleImplications) {
        for (const target of [...targets]) {
          const follow = roleImplications.get(target)!;
          for (const next of follow) {
            if (!targets.has(next)) {
              targets.add(next);
              changed = true;
            }
          }
        }
      }
    }
    this.#roleImplications = roleImplications;

    const assertions: RoleAssertion[] = [];
    for (const entry of roleAssertions) {
      const triple = entry.triple;
      const subject = repOf(entry.subject);
      if (triple.object.kind === 'literal') {
        assertions.push({ subject, role: triple.predicate, object: { kind: 'literal', term: triple.object } });
      } else {
        assertions.push({
          subject,
          role: triple.predicate,
          object: { kind: 'individual', rep: repOf(individualKey(triple.object)) },
        });
      }
    }
    this.#assertions = assertions;
    this.#gcis = gcis;
    this.roleIris = [...roleIris].sort();
    this.#functionalRoles = [
      ...[...functionalIris].sort().map((iri): Role => ({ iri, inverse: false })),
      ...[...inverseFunctionalIris].sort().map((iri): Role => ({ iri, inverse: true })),
    ];
    this.classSignature = [...classIris].sort();
    this.#instanceCache = new Map();
    this.#subsumptionCache = new Map();
    this.#relations = new Map();
  }

  isIndividual(iri: string): boolean {
    return this.#individuals.has(iri);
  }

  representative(iri: string): string {
    return this.#repOf.get(iri) ?? iri;
  }

  membersOf(iri: string): readonly string[] {
    const rep = this.representative(iri);
    return this.#membersOf.get(rep)!;
  }

  roleImplies(from: Role, to: Role): boolean {
    const targets = this.#roleImplications.get(roleAtomKey(from));
    return targets !== undefined && targets.has(roleAtomKey(to));
  }

  /** Required domain/range concepts for a property atom, `[top]` when undeclared. */
  private domainRequirements(role: string, kind: 'domain' | 'range'): readonly Concept[] {
    const roleAtom: Role = { iri: role, inverse: false };
    const atoms = new Set<string>([roleAtomKey(roleAtom)]);
    const reachable = this.#roleImplications.get(roleAtomKey(roleAtom));
    if (reachable !== undefined) for (const atom of reachable) atoms.add(atom);
    const table = kind === 'domain' ? this.#domainByAtom : this.#rangeByAtom;
    const concepts: Concept[] = [];
    for (const atom of atoms) {
      const bucket = table.get(atom);
      if (bucket !== undefined) concepts.push(...bucket);
    }
    return concepts.length === 0 ? [TOP] : concepts;
  }

  /** Whether the property's domain/range entails a superclass concept. */
  domainEntails(role: string, kind: 'domain' | 'range', concept: Concept): boolean {
    return this.domainRequirements(role, kind).every((required) => this.entailsSubClass(required, concept));
  }

  /** Named classes entailed as superclasses of the domain/range restriction. */
  domainClasses(role: string, kind: 'domain' | 'range'): readonly string[] {
    return this.classSignature.filter((candidate) =>
      this.domainEntails(role, kind, conceptOfIri(candidate)),
    );
  }

  /** Entailed forward role assertion pairs for one property IRI. */
  rolePairs(role: string): readonly RolePair[] {
    const cached = this.#relations.get(role);
    if (cached !== undefined) return cached;
    const requested: Role = { iri: role, inverse: false };
    const seen = new Set<string>();
    const pairs: RolePair[] = [];
    const addPair = (subject: RdfIri | RdfLiteral | RdfBnode, object: RdfIri | RdfLiteral | RdfBnode): void => {
      const key = `${termKey(subject)}|${termKey(object)}`;
      if (seen.has(key)) return;
      seen.add(key);
      pairs.push({ subject, object });
    };
    for (const assertion of this.#assertions) {
      const assertionRole: Role = { iri: assertion.role, inverse: false };
      const inverseRole: Role = { iri: assertion.role, inverse: true };
      const subjectMembers = this.membersOf(assertion.subject);
      if (assertion.object.kind === 'literal') {
        if (!this.roleImplies(assertionRole, requested)) continue;
        for (const member of subjectMembers) addPair(individualTerm(member), assertion.object.term);
        continue;
      }
      const objectMembers = this.membersOf(assertion.object.rep);
      if (this.roleImplies(assertionRole, requested)) {
        for (const member of subjectMembers) {
          for (const target of objectMembers) addPair(individualTerm(member), individualTerm(target));
        }
      }
      if (this.roleImplies(inverseRole, requested)) {
        for (const member of objectMembers) {
          for (const target of subjectMembers) addPair(individualTerm(member), individualTerm(target));
        }
      }
    }
    this.#relations.set(role, pairs);
    return pairs;
  }

  entailsInstance(individual: string, concept: Concept): boolean {
    const rep = this.representative(individual);
    const key = `${rep}\u0000${conceptKey(concept)}`;
    const cached = this.#instanceCache.get(key);
    if (cached !== undefined) return cached;
    const state = this.initialState();
    const node = state.nodes.find((entry) => entry.individual === rep)!;
    this.addConcept(node, negate(concept));
    const result = this.saturate(state) === 'clash';
    this.#instanceCache.set(key, result);
    return result;
  }

  entailsSubClass(sub: Concept, sup: Concept): boolean {
    const key = `${conceptKey(sub)}\u0000${conceptKey(sup)}`;
    const cached = this.#subsumptionCache.get(key);
    if (cached !== undefined) return cached;
    const state = this.initialState();
    const fresh = this.createNode(state, null, null);
    this.addConcept(fresh, sub);
    this.addConcept(fresh, negate(sup));
    const result = this.saturate(state) === 'clash';
    this.#subsumptionCache.set(key, result);
    return result;
  }

  /* ----------------------------- tableau ----------------------------- */

  private initialState(): TableauState {
    const state: TableauState = { nodes: [], edges: [], distinctGroups: [], nextId: 0, steps: 0 };
    const nodeOf = new Map<string, TableauNode>();
    const reps = [...this.#membersOf.keys()].sort();
    for (const rep of reps) {
      const node = this.createNode(state, rep, null);
      nodeOf.set(rep, node);
      for (const concept of this.#typesOf.get(rep) ?? []) this.addConcept(node, concept);
    }
    for (const assertion of this.#assertions) {
      if (assertion.object.kind !== 'individual') continue;
      const from = nodeOf.get(assertion.subject)!;
      const to = nodeOf.get(assertion.object.rep)!;
      this.addEdge(state, from.id, to.id, assertion.role);
    }
    for (const node of state.nodes) {
      for (const role of this.#functionalRoles) {
        this.addConcept(node, { kind: 'max', role, n: 1, filler: TOP });
      }
    }
    return state;
  }

  private createNode(state: TableauState, individual: string | null, parent: number | null): TableauNode {
    const node: TableauNode = {
      id: state.nextId,
      label: [TOP],
      keys: new Set([TOP_KEY]),
      individual,
      parent,
      processedMin: new Set(),
    };
    state.nextId += 1;
    state.nodes.push(node);
    if (state.nodes.length > this.limits.maxNodes) {
      throw new NovaError('ONTOLOGY_CLOSURE_BUDGET_EXCEEDED', `OWL entailment exceeded ${this.limits.maxNodes} nodes`, {
        nodes: state.nodes.length,
        budget: this.limits.maxNodes,
      });
    }
    return node;
  }

  private addConcept(node: TableauNode, concept: Concept): boolean {
    if (concept.kind === 'and') {
      let changed = false;
      for (const item of concept.items) {
        if (this.addConcept(node, item)) changed = true;
      }
      return changed;
    }
    const key = conceptKey(concept);
    if (node.keys.has(key)) return false;
    node.keys.add(key);
    node.label.push(concept);
    return true;
  }

  private addEdge(state: TableauState, from: number, to: number, role: string): boolean {
    if (state.edges.some((edge) => edge.from === from && edge.to === to && edge.role === role)) return false;
    state.edges.push({ from, to, role });
    return true;
  }

  private nodeClash(node: TableauNode): boolean {
    if (node.keys.has('B')) return true;
    for (const key of node.keys) {
      if (key.startsWith('N(')) {
        const iri = key.slice(2, -1);
        if (node.keys.has(`C(${iri})`)) return true;
      } else if (key.startsWith('C(')) {
        const iri = key.slice(2, -1);
        if (node.keys.has(`N(${iri})`)) return true;
      }
    }
    if (node.individual !== null) {
      for (const concept of node.label) {
        if (concept.kind === 'notOneOf' && concept.values.includes(node.individual)) return true;
      }
    }
    return false;
  }

  private roleTargets(state: TableauState, node: TableauNode, role: Role): TableauNode[] {
    const out: TableauNode[] = [];
    const seen = new Set<number>();
    for (const edge of state.edges) {
      if (edge.from === node.id || edge.to === node.id) {
        const targets: { role: Role; id: number }[] = [];
        if (edge.from === node.id) targets.push({ role: { iri: edge.role, inverse: false }, id: edge.to });
        if (edge.to === node.id) targets.push({ role: { iri: edge.role, inverse: true }, id: edge.from });
        for (const candidate of targets) {
          if (!this.roleImplies(candidate.role, role)) continue;
          if (seen.has(candidate.id)) continue;
          seen.add(candidate.id);
          out.push(state.nodes.find((entry) => entry.id === candidate.id)!);
        }
      }
    }
    return out;
  }

  private nodeSatisfies(state: TableauState, node: TableauNode, concept: Concept): boolean {
    if (concept.kind === 'top') return true;
    if (node.keys.has(conceptKey(concept))) return true;
    switch (concept.kind) {
      case 'bottom':
        return node.keys.has('B');
      case 'named':
        return node.keys.has(`N(${concept.iri})`);
      case 'complement':
        return node.keys.has(`C(${concept.iri})`);
      case 'and':
        return concept.items.every((item) => this.nodeSatisfies(state, node, item));
      case 'or':
        return concept.items.some((item) => this.nodeSatisfies(state, node, item));
      case 'oneOf':
        return node.individual !== null && concept.values.includes(node.individual);
      case 'notOneOf':
        return node.individual !== null && !concept.values.includes(node.individual);
      case 'some':
      case 'all':
      case 'min':
      case 'max': {
        const targets = this.roleTargets(state, node, concept.role);
        if (concept.kind === 'some') {
          return targets.some((target) => this.nodeSatisfies(state, target, concept.filler));
        }
        if (concept.kind === 'all') {
          return targets.every((target) => this.nodeSatisfies(state, target, concept.filler));
        }
        const count = targets.filter((target) => this.nodeSatisfies(state, target, concept.filler)).length;
        return concept.kind === 'min' ? count >= concept.n : count <= concept.n;
      }
    }
  }

  private isBlocked(state: TableauState, node: TableauNode): boolean {
    if (node.individual !== null) return false;
    let parentId = node.parent;
    while (parentId !== null) {
      const ancestor = state.nodes.find((entry) => entry.id === parentId)!;
      let subset = true;
      for (const key of node.keys) {
        if (!ancestor.keys.has(key)) {
          subset = false;
          break;
        }
      }
      if (subset) return true;
      parentId = ancestor.parent;
    }
    return false;
  }

  private mergeNodes(state: TableauState, keep: TableauNode, drop: TableauNode): boolean {
    for (const group of state.distinctGroups) {
      if (group.includes(keep.id) && group.includes(drop.id)) return false;
    }
    if (keep.individual !== null && drop.individual !== null && keep.individual !== drop.individual) {
      return false;
    }
    if (keep.individual === null) keep.individual = drop.individual;
    for (const concept of drop.label) this.addConcept(keep, concept);
    const rewritten: TableauEdge[] = [];
    const seen = new Set<string>();
    for (const edge of state.edges) {
      const from = edge.from === drop.id ? keep.id : edge.from;
      const to = edge.to === drop.id ? keep.id : edge.to;
      const key = `${from}>${to}:${edge.role}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rewritten.push({ from, to, role: edge.role });
    }
    state.edges = rewritten;
    state.nodes = state.nodes.filter((entry) => entry.id !== drop.id);
    for (const entry of state.nodes) {
      if (entry.parent === drop.id) entry.parent = keep.id;
    }
    state.distinctGroups = state.distinctGroups.map((group) =>
      group.map((id) => (id === drop.id ? keep.id : id)),
    );
    return true;
  }

  private cloneState(state: TableauState): TableauState {
    const nodes = state.nodes.map((node): TableauNode => ({
      id: node.id,
      label: [...node.label],
      keys: new Set(node.keys),
      individual: node.individual,
      parent: node.parent,
      processedMin: new Set(node.processedMin),
    }));
    return {
      nodes,
      edges: state.edges.map((edge) => ({ ...edge })),
      distinctGroups: state.distinctGroups.map((group) => [...group]),
      nextId: state.nextId,
      steps: state.steps,
    };
  }

  private saturate(state: TableauState): 'sat' | 'clash' {
    for (;;) {
      state.steps += 1;
      if (state.steps > this.limits.maxSteps) {
        throw new NovaError('ONTOLOGY_CLOSURE_BUDGET_EXCEEDED', `OWL entailment exceeded ${this.limits.maxSteps} steps`, {
          steps: state.steps,
          budget: this.limits.maxSteps,
        });
      }
      if (state.nodes.some((node) => this.nodeClash(node))) return 'clash';
      const step = this.nextStep(state);
      if (step.kind === 'none') return 'sat';
      if (step.kind === 'changed') continue;
      if (step.states.length === 0) return 'clash';
      for (const option of step.states) {
        if (this.saturate(option) === 'sat') return 'sat';
      }
      return 'clash';
    }
  }

  private nextStep(state: TableauState): StepOutcome {
    for (const node of [...state.nodes]) {
      if (this.isBlocked(state, node)) continue;
      const gciResult = this.applyGcis(state, node);
      if (gciResult !== null) return gciResult;
      for (const concept of [...node.label]) {
        if (concept.kind === 'or') {
          const handled = this.applyOr(state, node, concept);
          if (handled !== null) return handled;
        }
      }
      for (const concept of [...node.label]) {
        if (concept.kind === 'all') {
          for (const target of this.roleTargets(state, node, concept.role)) {
            if (this.addConcept(target, concept.filler)) return { kind: 'changed' };
          }
        }
      }
      for (const concept of [...node.label]) {
        if (concept.kind === 'oneOf') {
          const handled = this.applyOneOf(state, node, concept);
          if (handled !== null) return handled;
        }
      }
      for (const concept of [...node.label]) {
        if (concept.kind === 'max') {
          const targets = this.roleTargets(state, node, concept.role).filter((target) =>
            this.nodeSatisfies(state, target, concept.filler),
          );
          if (targets.length > concept.n) {
            if (concept.n === 0) {
              this.addConcept(node, BOTTOM);
              return { kind: 'changed' };
            }
            const first = targets[0]!;
            const second = targets[1]!;
            if (!this.mergeNodes(state, first, second)) {
              this.addConcept(node, BOTTOM);
              return { kind: 'changed' };
            }
            return { kind: 'changed' };
          }
        }
      }
      for (const concept of [...node.label]) {
        if (concept.kind === 'min') {
          const key = conceptKey(concept);
          if (node.processedMin.has(key)) continue;
          node.processedMin.add(key);
          const targets = this.roleTargets(state, node, concept.role).filter((target) =>
            this.nodeSatisfies(state, target, concept.filler),
          );
          if (targets.length >= concept.n) return { kind: 'changed' };
          const createdIds: number[] = targets.map((target) => target.id);
          for (let index = targets.length; index < concept.n; index += 1) {
            const witness = this.createNode(state, null, node.id);
            this.addEdge(state, ...this.edgeDirection(node.id, witness.id, concept.role));
            this.addConcept(witness, concept.filler);
            createdIds.push(witness.id);
          }
          state.distinctGroups.push(createdIds);
          return { kind: 'changed' };
        }
      }
      for (const concept of [...node.label]) {
        if (concept.kind === 'some') {
          const targets = this.roleTargets(state, node, concept.role);
          if (targets.some((target) => this.nodeSatisfies(state, target, concept.filler))) continue;
          const witness = this.createNode(state, null, node.id);
          this.addEdge(state, ...this.edgeDirection(node.id, witness.id, concept.role));
          this.addConcept(witness, concept.filler);
          return { kind: 'changed' };
        }
      }
      // A newly added concept may sit in the suffix of the label after an earlier rule
      // already scanned; re-scan once per step by looping over labels lazily is handled
      // by returning 'changed' whenever a rule mutated the node above.
      void node;
    }
    return { kind: 'none' };
  }

  private applyGcis(state: TableauState, node: TableauNode): StepOutcome | null {
    for (const gci of this.#gcis) {
      if (!this.nodeSatisfies(state, node, gci.lhs)) continue;
      if (this.addConcept(node, gci.rhs)) return { kind: 'changed' };
    }
    return null;
  }

  private applyOr(state: TableauState, node: TableauNode, concept: Concept & { kind: 'or' }): StepOutcome | null {
    const satisfied = concept.items.some(
      (item) => node.keys.has(conceptKey(item)) || this.nodeSatisfies(state, node, item),
    );
    if (satisfied) return null;
    if (concept.items.length === 0) {
      this.addConcept(node, BOTTOM);
      return { kind: 'changed' };
    }
    const states: TableauState[] = [];
    for (const item of concept.items) {
      const option = this.cloneState(state);
      const cloned = option.nodes.find((entry) => entry.id === node.id)!;
      this.addConcept(cloned, item);
      states.push(option);
    }
    return { kind: 'branch', states };
  }

  private applyOneOf(state: TableauState, node: TableauNode, concept: Concept & { kind: 'oneOf' }): StepOutcome | null {
    if (node.individual !== null) {
      if (concept.values.includes(node.individual)) return null;
      this.addConcept(node, BOTTOM);
      return { kind: 'changed' };
    }
    if (concept.values.length === 0) {
      this.addConcept(node, BOTTOM);
      return { kind: 'changed' };
    }
    const states: TableauState[] = [];
    for (const value of concept.values) {
      const option = this.cloneState(state);
      const cloned = option.nodes.find((entry) => entry.id === node.id)!;
      let target = option.nodes.find((entry) => entry.individual === value);
      if (target === undefined) {
        target = this.createNode(option, value, null);
      }
      if (this.mergeNodes(option, target, cloned)) states.push(option);
    }
    return { kind: 'branch', states };
  }

  private edgeDirection(from: number, to: number, role: Role): [number, number, string] {
    return [from, to, role.iri];
  }
}

interface TableauNode {
  id: number;
  readonly label: Concept[];
  readonly keys: Set<string>;
  individual: string | null;
  parent: number | null;
  readonly processedMin: Set<string>;
}

interface TableauEdge {
  from: number;
  to: number;
  readonly role: string;
}

interface TableauState {
  nodes: TableauNode[];
  edges: TableauEdge[];
  distinctGroups: number[][];
  nextId: number;
  steps: number;
}

type StepOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'changed' }
  | { readonly kind: 'branch'; readonly states: readonly TableauState[] };

interface RolePair {
  readonly subject: RdfIri | RdfBnode | RdfLiteral;
  readonly object: RdfIri | RdfBnode | RdfLiteral;
}

/** Default maximum number of classified knowledge bases kept by a cache. */
export const OWL_CLASSIFICATION_CACHE_ENTRIES = 8;

/** Observable counters for one {@link OwlClassificationCache}. */
export interface OwlClassificationCacheStats {
  readonly size: number;
  readonly maxEntries: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
}

/**
 * Bounded LRU cache of classified OWL knowledge bases keyed by regime, graph
 * digest and resource limits. Cached bases are immutable after construction;
 * their subsumption and instance tables are shared by later queries over the
 * same ontology.
 */
export class OwlClassificationCache {
  readonly maxEntries: number;
  readonly #entries = new Map<string, OwlKnowledgeBase>();
  #hits = 0;
  #misses = 0;
  #evictions = 0;

  constructor(maxEntries: number = OWL_CLASSIFICATION_CACHE_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(
        `OWL classification cache size must be a positive integer, got ${String(maxEntries)}`,
      );
    }
    this.maxEntries = maxEntries;
  }

  get(key: string): OwlKnowledgeBase | undefined {
    const kb = this.#entries.get(key);
    if (kb === undefined) {
      this.#misses += 1;
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, kb);
    this.#hits += 1;
    return kb;
  }

  set(key: string, kb: OwlKnowledgeBase): void {
    this.#entries.delete(key);
    if (this.#entries.size >= this.maxEntries) {
      const oldest = this.#entries.keys().next().value!;
      this.#entries.delete(oldest);
      this.#evictions += 1;
    }
    this.#entries.set(key, kb);
  }

  clear(): void {
    this.#entries.clear();
    this.#hits = 0;
    this.#misses = 0;
    this.#evictions = 0;
  }

  stats(): OwlClassificationCacheStats {
    return {
      size: this.#entries.size,
      maxEntries: this.maxEntries,
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
    };
  }
}

/** Process-wide classification cache used when callers do not pass one. */
export const DEFAULT_OWL_CLASSIFICATION_CACHE = new OwlClassificationCache();

function classificationKey(
  regime: OwlEntailmentRegime,
  triples: readonly RdfTriple[],
  limits: OwlDirectLimits,
): string {
  return `${regime}\u0000${ontologyDigest(triples)}\u0000${limits.maxNodes}\u0000${limits.maxSteps}`;
}

function buildOwlKnowledgeBase(
  regime: OwlEntailmentRegime,
  triples: readonly RdfTriple[],
  limits: OwlDirectLimits,
): OwlKnowledgeBase {
  if (regime === 'owl-direct') {
    return new OwlKnowledgeBase(normalizeTriples(triples), limits);
  }
  const closure = closeOwlRdfBased(triples, { maxDerivedFacts: limits.maxSteps }).closure;
  return new OwlKnowledgeBase(closure, limits);
}

/* ------------------------------------------------------------------------- *
 * Query evaluation
 * ------------------------------------------------------------------------- */

type ConceptTarget =
  | { readonly kind: 'concept'; readonly concept: Concept }
  | { readonly kind: 'variable'; readonly name: string };

type QueryAtom =
  | { readonly kind: 'type'; readonly subject: SparqlDlSlot; readonly target: ConceptTarget }
  | { readonly kind: 'subclass'; readonly subject: SparqlDlSlot; readonly target: ConceptTarget }
  | { readonly kind: 'domain' | 'range'; readonly subject: SparqlDlSlot; readonly target: ConceptTarget }
  | { readonly kind: 'sameAs'; readonly subject: SparqlDlSlot; readonly object: SparqlDlSlot }
  | { readonly kind: 'role'; readonly role: string; readonly subject: SparqlDlSlot; readonly object: SparqlDlSlot };

type Row = Record<string, RdfTerm>;

function isHiddenVar(slot: SparqlDlSlot): boolean {
  return slot.kind === 'var' && slot.name.startsWith('\u0000');
}

function slotToClassRef(slot: SparqlDlSlot): ClassRef {
  if (slot.kind === 'var') {
    if (isHiddenVar(slot)) return { kind: 'anon', value: slot.name };
    return { kind: 'var', name: slot.name };
  }
  if (slot.term.kind === 'iri') return { kind: 'iri', value: slot.term.iri };
  if (slot.term.kind === 'bnode') return { kind: 'anon', value: slot.term.label };
  return { kind: 'literal', term: slot.term };
}

interface PreparedQuery {
  readonly query: SparqlDlQuery;
  readonly atoms: readonly QueryAtom[];
}

function prepareQuery(query: SparqlDlQuery, kb: OwlKnowledgeBase): PreparedQuery {
  const queryEdges = new Map<string, ClassEdge[]>();
  const pushQueryEdge = (subject: ClassNodeRef, predicate: string, target: ClassRef): void => {
    const key = `${subject.kind}:${subject.value}`;
    const bucket = queryEdges.get(key);
    const edge: ClassEdge = { predicate, target };
    if (bucket === undefined) queryEdges.set(key, [edge]);
    else bucket.push(edge);
  };
  for (const pattern of query.patterns) {
    if (pattern.predicate.kind !== 'term' || pattern.predicate.term.kind !== 'iri') continue;
    const subjectRef = slotToClassRef(pattern.subject);
    if (subjectRef.kind !== 'iri' && subjectRef.kind !== 'anon') continue;
    pushQueryEdge(subjectRef, pattern.predicate.term.iri, slotToClassRef(pattern.object));
  }
  const queryRead: ClassReader = (ref) => queryEdges.get(`${ref.kind}:${ref.value}`) ?? [];

  const roots = new Set<string>();
  const CLASS_POSITION_PREDICATES: ReadonlySet<string> = new Set([
    IRI.type,
    IRI.subClassOf,
    IRI.domain,
    IRI.range,
  ]);
  for (const pattern of query.patterns) {
    if (pattern.predicate.kind !== 'term' || pattern.predicate.term.kind !== 'iri') continue;
    if (!CLASS_POSITION_PREDICATES.has(pattern.predicate.term.iri)) continue;
    if (isHiddenVar(pattern.object)) roots.add((pattern.object as { readonly name: string }).name);
  }
  const consumed = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (consumed.has(current)) continue;
    consumed.add(current);
    for (const edge of queryEdges.get(`anon:${current}`) ?? []) {
      if (edge.target.kind === 'anon' && !consumed.has(edge.target.value)) queue.push(edge.target.value);
    }
  }
  const conceptOfHidden = (name: string): Concept =>
    conceptFromRef({ kind: 'anon', value: name }, queryRead, (iri) => kb.representative(iri), new Set());
  const targetOf = (slot: SparqlDlSlot): ConceptTarget => {
    if (slot.kind === 'var') {
      if (consumed.has(slot.name)) return { kind: 'concept', concept: conceptOfHidden(slot.name) };
      return { kind: 'variable', name: slot.name };
    }
    if (slot.term.kind !== 'iri') {
      return unsupportedOwl('owl-direct-concept', 'class position must be an IRI, variable or anonymous class expression');
    }
    return { kind: 'concept', concept: conceptOfIri(slot.term.iri) };
  };
  const atoms: QueryAtom[] = [];
  for (const pattern of query.patterns) {
    if (pattern.predicate.kind === 'term' && pattern.predicate.term.kind === 'iri') {
      const predicate = pattern.predicate.term.iri;
      if (pattern.subject.kind === 'var' && consumed.has(pattern.subject.name)) continue;
      if (predicate === IRI.type) {
        atoms.push({ kind: 'type', subject: pattern.subject, target: targetOf(pattern.object) });
        continue;
      }
      if (predicate === IRI.subClassOf) {
        atoms.push({ kind: 'subclass', subject: pattern.subject, target: targetOf(pattern.object) });
        continue;
      }
      if (predicate === IRI.domain) {
        atoms.push({ kind: 'domain', subject: pattern.subject, target: targetOf(pattern.object) });
        continue;
      }
      if (predicate === IRI.range) {
        atoms.push({ kind: 'range', subject: pattern.subject, target: targetOf(pattern.object) });
        continue;
      }
      if (predicate === IRI.sameAs) {
        atoms.push({ kind: 'sameAs', subject: pattern.subject, object: pattern.object });
        continue;
      }
      atoms.push({ kind: 'role', role: predicate, subject: pattern.subject, object: pattern.object });
      continue;
    }
    return unsupportedOwl('owl-direct-predicate', 'variable predicates are not supported by the OWL evaluator');
  }
  return { query, atoms };
}

function assignTerm(row: Row, name: string, term: RdfTerm): boolean {
  const existing = row[name];
  if (existing !== undefined) return termEquals(existing, term);
  row[name] = term;
  return true;
}

function slotMatches(row: Row, slot: SparqlDlSlot, term: RdfTerm): boolean {
  if (slot.kind === 'var') return assignTerm(row, slot.name, term);
  return termEquals(slot.term, term);
}

function slotBoundTerm(slot: SparqlDlSlot, row: Row): RdfTerm | undefined {
  if (slot.kind === 'term') return slot.term;
  return row[slot.name];
}

function evaluateFilter(filter: SparqlDlFilter, row: Row): boolean {
  switch (filter.kind) {
    case 'compare': {
      const left = slotBoundTerm(filter.left, row);
      const right = slotBoundTerm(filter.right, row);
      if (left === undefined || right === undefined) return false;
      const equal = termEquals(left, right);
      return filter.op === '=' ? equal : !equal;
    }
    case 'and':
      return evaluateFilter(filter.left, row) && evaluateFilter(filter.right, row);
    case 'or':
      return evaluateFilter(filter.left, row) || evaluateFilter(filter.right, row);
    case 'not':
      return !evaluateFilter(filter.expr, row);
    case 'bound':
      return row[filter.name] !== undefined;
  }
}

function joinRows(left: readonly Row[], right: readonly Row[]): Row[] {
  const out: Row[] = [];
  for (const base of left) {
    for (const addition of right) {
      const merged: Row = { ...base };
      let compatible = true;
      for (const [name, term] of Object.entries(addition)) {
        if (!assignTerm(merged, name, term)) {
          compatible = false;
          break;
        }
      }
      if (compatible) out.push(merged);
    }
  }
  return out;
}

function typeRelation(kb: OwlKnowledgeBase, atom: QueryAtom & { readonly kind: 'type' }): Row[] {
  const rows: Row[] = [];
  const individuals =
    atom.subject.kind === 'term'
      ? atom.subject.term.kind !== 'literal' && kb.isIndividual(individualKey(atom.subject.term))
        ? [individualKey(atom.subject.term)]
        : []
      : kb.individuals;
  if (atom.target.kind === 'concept') {
    for (const individual of individuals) {
      if (!kb.entailsInstance(individual, atom.target.concept)) continue;
      const row: Row = {};
      slotMatches(row, atom.subject, individualTerm(individual));
      rows.push(row);
    }
    return rows;
  }
  for (const individual of individuals) {
    for (const candidate of kb.classSignature) {
      if (!kb.entailsInstance(individual, conceptOfIri(candidate))) continue;
      const row: Row = {};
      slotMatches(row, atom.subject, individualTerm(individual));
      if (!assignTerm(row, atom.target.name, iriTerm(candidate))) continue;
      rows.push(row);
    }
  }
  return rows;
}

function subClassRelation(kb: OwlKnowledgeBase, atom: QueryAtom & { readonly kind: 'subclass' }): Row[] {
  const rows: Row[] = [];
  const subjects =
    atom.subject.kind === 'term'
      ? atom.subject.term.kind === 'iri'
        ? [atom.subject.term.iri]
        : []
      : kb.classSignature;
  if (atom.target.kind === 'concept') {
    for (const subject of subjects) {
      if (!kb.entailsSubClass(conceptOfIri(subject), atom.target.concept)) continue;
      const row: Row = {};
      slotMatches(row, atom.subject, iriTerm(subject));
      rows.push(row);
    }
    return rows;
  }
  for (const subject of subjects) {
    for (const candidate of kb.classSignature) {
      if (!kb.entailsSubClass(conceptOfIri(subject), conceptOfIri(candidate))) continue;
      const row: Row = {};
      slotMatches(row, atom.subject, iriTerm(subject));
      if (!assignTerm(row, atom.target.name, iriTerm(candidate))) continue;
      rows.push(row);
    }
  }
  return rows;
}

function domainRangeRelation(kb: OwlKnowledgeBase, atom: QueryAtom & { readonly kind: 'domain' | 'range' }): Row[] {
  const rows: Row[] = [];
  const roles =
    atom.subject.kind === 'term'
      ? atom.subject.term.kind === 'iri'
        ? [atom.subject.term.iri]
        : []
      : [...kb.roleIris];
  for (const role of roles) {
    if (atom.target.kind === 'concept') {
      if (!kb.domainEntails(role, atom.kind, atom.target.concept)) continue;
      const row: Row = {};
      slotMatches(row, atom.subject, iriTerm(role));
      rows.push(row);
      continue;
    }
    for (const candidate of kb.domainClasses(role, atom.kind)) {
      const row: Row = {};
      slotMatches(row, atom.subject, iriTerm(role));
      if (!assignTerm(row, atom.target.name, iriTerm(candidate))) continue;
      rows.push(row);
    }
  }
  return rows;
}

function sameAsRelation(kb: OwlKnowledgeBase, atom: QueryAtom & { readonly kind: 'sameAs' }): Row[] {
  const rows: Row[] = [];
  for (const individual of kb.individuals) {
    for (const other of kb.membersOf(individual)) {
      const row: Row = {};
      if (!slotMatches(row, atom.subject, individualTerm(individual))) continue;
      if (!slotMatches(row, atom.object, individualTerm(other))) continue;
      rows.push(row);
    }
  }
  return rows;
}

function roleRelation(kb: OwlKnowledgeBase, atom: QueryAtom & { readonly kind: 'role' }): Row[] {
  const rows: Row[] = [];
  for (const pair of kb.rolePairs(atom.role)) {
    const row: Row = {};
    if (!slotMatches(row, atom.subject, pair.subject)) continue;
    if (!slotMatches(row, atom.object, pair.object)) continue;
    rows.push(row);
  }
  return rows;
}

function atomRelation(kb: OwlKnowledgeBase, atom: QueryAtom): Row[] {
  switch (atom.kind) {
    case 'type':
      return typeRelation(kb, atom);
    case 'subclass':
      return subClassRelation(kb, atom);
    case 'domain':
    case 'range':
      return domainRangeRelation(kb, atom);
    case 'sameAs':
      return sameAsRelation(kb, atom);
    case 'role':
      return roleRelation(kb, atom);
  }
}

/**
 * Evaluate a SELECT or ASK query under OWL 2 Direct or RDF-Based entailment
 * and return the term-level SPARQL result. Direct entailment uses the
 * completion-graph tableau; RDF-Based entailment first closes the graph under
 * its independent forward-chaining rule set. Both regimes share the supported
 * query fragment: class assertions (including anonymous class expressions),
 * subclass, domain/range and `owl:sameAs` patterns plus property assertions,
 * joined as a basic graph pattern and filtered by the supported filter subset.
 * Classified knowledge bases are reused through a bounded classification
 * cache. Any construct outside the fragment is refused with
 * `E_SEMANTIC_UNSUPPORTED`; budget exhaustion raises
 * `ONTOLOGY_CLOSURE_BUDGET_EXCEEDED`.
 */
export function evaluateOwlDirectResult(
  text: string,
  triples: readonly RdfTriple[],
  options: OwlDirectQueryOptions = {},
): SparqlSelectResult | SparqlAskResult {
  const regime = options.regime ?? 'owl-direct';
  if (!(OWL_ENTAILMENT_REGIMES as readonly string[]).includes(regime)) {
    return unsupportedOwl('owl-direct-regime', `entailment regime ${String(regime)} is not supported`);
  }
  const query = parseSparqlDlQuery(text);
  const limits: EntailmentLimits = {
    maxNodes: options.limits?.maxNodes ?? DEFAULT_OWL_DIRECT_LIMITS.maxNodes,
    maxSteps: options.limits?.maxSteps ?? DEFAULT_OWL_DIRECT_LIMITS.maxSteps,
  };
  const cache =
    options.classificationCache === undefined
      ? DEFAULT_OWL_CLASSIFICATION_CACHE
      : options.classificationCache;
  const key = classificationKey(regime, triples, limits);
  let kb = cache === null ? undefined : cache.get(key);
  if (kb === undefined) {
    kb = buildOwlKnowledgeBase(regime, triples, limits);
    if (cache !== null) cache.set(key, kb);
  }
  const prepared = prepareQuery(query, kb);
  let solutions: Row[] = [{}];
  for (const atom of prepared.atoms) {
    solutions = joinRows(solutions, atomRelation(kb, atom));
    if (solutions.length === 0) break;
  }
  if (query.filters.length > 0) {
    solutions = solutions.filter((row) => query.filters.every((filter) => evaluateFilter(filter, row)));
  }
  if (query.kind === 'ask') {
    return { kind: 'ask', boolean: solutions.length > 0 };
  }
  const variables = query.star
    ? [...new Set(solutions.flatMap((row) => Object.keys(row)))]
        .filter((name) => !name.startsWith('\u0000'))
        .sort()
    : query.variables;
  const rows = solutions.map((row) => variables.map((name) => row[name]));
  return { kind: 'select', variables, rows };
}

/**
 * Evaluate a SELECT or ASK query under OWL 2 Direct entailment and encode the
 * projected rows in the NovaDB query-row JSON shape.
 */
export function evaluateOwlDirectQuery(
  text: string,
  triples: readonly RdfTriple[],
  options: OwlDirectQueryOptions = {},
): OwlEntailmentQueryResult {
  const result = evaluateOwlDirectResult(text, triples, options);
  options.captureResult?.(result);
  if (result.kind === 'ask') {
    return { variables: [], rows: [{ boolean: result.boolean }] };
  }
  const variables = result.variables;
  const rows = result.rows.map((row) => {
    const encoded: Record<string, JsonValue> = {};
    variables.forEach((name, index) => {
      const term = row[index];
      encoded[`?${name}`] = term === undefined ? null : termToJson(term);
    });
    return encoded;
  });
  return { variables, rows };
}
