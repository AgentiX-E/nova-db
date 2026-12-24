import { canonicalJson, chainDigest } from '@agentix-e/db-node/audit';
import type { JsonValue } from '@agentix-e/novadb-specs';
import { NovaError } from '../../errors.ts';
import {
  RDF_TYPE_IRI,
  XSD_NAMESPACE,
  normalizeTriples,
  ontologyDigest,
  type RdfTriple,
} from '../semantics/ontology.ts';
import {
  OWL2RL_COVERAGE,
  RDFS_NAMESPACE,
  OWL_NAMESPACE,
  evaluateAssessment,
  type RuleCoverage,
  type RuntimeProfile,
} from '../reasoning/reasoning.ts';
import { collectSparqlServices, evaluateSparql } from '../algebra/sparql.ts';
import { validateShapeSet } from '../shacl/shacl.ts';
import { at, groupByPredicate, objectIri, subjectIri } from '../support/rdf-index.ts';

/** Entailment regimes accepted by the ontology query face. */
export const ONTOLOGY_ENTAILMENTS = ['none', 'rdfs', 'rl'] as const;
export type OntologyEntailment = (typeof ONTOLOGY_ENTAILMENTS)[number];
/** Default regime when a deployment does not configure one. */
export const DEFAULT_ONTOLOGY_ENTAILMENT: OntologyEntailment = 'none';
/** Deterministic path-step budget for projection SPARQL queries. */
export const ONTOLOGY_QUERY_MAX_PATH_STEPS = 256;

const RDF_TYPE = RDF_TYPE_IRI;
const RDFS_SUBCLASS = `${RDFS_NAMESPACE}subClassOf`;
const RDFS_LABEL = `${RDFS_NAMESPACE}label`;
const RDFS_DOMAIN = `${RDFS_NAMESPACE}domain`;
const RDFS_RANGE = `${RDFS_NAMESPACE}range`;
const RDFS_CLASS = `${RDFS_NAMESPACE}Class`;
const OWL_CLASS = `${OWL_NAMESPACE}Class`;
const OWL_OBJECT_PROPERTY = `${OWL_NAMESPACE}ObjectProperty`;
const OWL_DATATYPE_PROPERTY = `${OWL_NAMESPACE}DatatypeProperty`;

const SPARQL_BAD_QUERY_CODES: ReadonlySet<string> = new Set([
  'SPARQL_PARSE_ERROR',
  'SPARQL_OFFSET_FORBIDDEN',
  'SPARQL_PATH_BUDGET_EXCEEDED',
  'SPARQL_POISON_GRAPH',
  'WRITE_STATEMENT_REJECTED',
  'SERVICE_IRI_NOT_ALLOWED',
  'FEDERATED_SNAPSHOT_UNANCHORED',
]);

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** One committed ontology revision read by the projection. */
export interface ProjectionOntologyRecord {
  readonly ruleSetId: string;
  readonly shapeId?: string;
  readonly closureEpoch: number;
  readonly digest: string;
  readonly triples: readonly RdfTriple[];
}

/** Deterministic projection snapshot derived from committed ontology records. */
export interface ProjectionSnapshot {
  readonly epoch: number;
  readonly asserted: readonly RdfTriple[];
  readonly records: readonly ProjectionOntologyRecord[];
  readonly shapeIds: readonly string[];
  readonly documentFingerprint: string;
}

/** Materialized closure of a snapshot under one entailment regime. */
export interface ProjectionClosure {
  readonly entailment: OntologyEntailment;
  readonly asserted: readonly RdfTriple[];
  readonly closure: readonly RdfTriple[];
  readonly derived: number;
  readonly iterations: number;
  readonly reachedFixpoint: boolean;
  readonly inconsistencies: number;
  readonly closureFingerprint: string;
  readonly closureDigest: string;
}

/** One ontology class in the document view. */
export interface OntologyDocumentClass {
  readonly id: string;
  readonly label: string;
  readonly subClassOf: readonly string[];
}

/** One ontology property in the document view. */
export interface OntologyDocumentProperty {
  readonly id: string;
  readonly label: string;
  readonly domain: string | null;
  readonly range: string | null;
  readonly kind: 'object' | 'datatype';
}

/** Compiled read-only view of the current ontology document. */
export interface OntologyDocumentView {
  readonly classes: readonly OntologyDocumentClass[];
  readonly properties: readonly OntologyDocumentProperty[];
}

/** Result of the query face. */
export interface ProjectionQueryOutcome {
  readonly rows: readonly Record<string, JsonValue>[];
  readonly operators: readonly string[];
  readonly closure: ProjectionClosure;
}

/** Result of the entail face. */
export interface ProjectionEntailReport {
  readonly consistent: boolean;
  readonly derived: number;
  readonly asserted: number;
  readonly iterations: number;
  readonly reachedFixpoint: boolean;
  readonly inconsistencies: number;
  readonly coverage: RuleCoverage;
  readonly fingerprint: string;
  readonly closureDigest: string;
}

/** Result of the validate face. */
export interface ProjectionValidateReport {
  readonly conforms: boolean;
  readonly results: number;
  readonly byComponent: Readonly<Record<string, number>>;
  readonly focusCensus: Readonly<Record<string, number>>;
  readonly closureDigest: string;
}

/** Request members of the traverse face. */
export interface ProjectionTraverseRequest {
  readonly start: unknown;
  readonly hopCap: unknown;
}

/** One licensed hop. */
export interface TraversalHop {
  readonly property: string;
  readonly to: string;
}

/** One licensed path from the start class to a reached class. */
export interface TraversalPath {
  readonly start: string;
  readonly hops: readonly TraversalHop[];
  readonly end: string;
}

/** Census of why a hop was or was not taken. */
export interface TraversalCensus {
  readonly expanded: number;
  readonly refused: number;
  readonly external: number;
  readonly revisits: number;
}

/** Result of the typed traversal face. */
export interface ProjectionTraverseResult {
  readonly start: string;
  readonly hopCap: number;
  readonly depth: number;
  readonly paths: readonly TraversalPath[];
  readonly truncated: boolean;
  readonly census: TraversalCensus;
}

/** Compute the projection epoch as the sum of committed ontology revisions. */
export function buildProjectionSnapshot(
  records: readonly ProjectionOntologyRecord[],
): ProjectionSnapshot {
  const ordered = [...records].sort((left, right) =>
    compareStrings(left.ruleSetId, right.ruleSetId),
  );
  let epoch = 0;
  for (const record of ordered) epoch += record.closureEpoch;
  const shapeSet = new Set<string>();
  for (const record of ordered) {
    if (record.shapeId !== undefined) shapeSet.add(record.shapeId);
  }
  const shapeIds = [...shapeSet].sort(compareStrings);
  const manifest = ordered.map((record) => ({
    ruleSetId: record.ruleSetId,
    shapeId: record.shapeId ?? null,
    closureEpoch: record.closureEpoch,
    digest: record.digest,
  }));
  return {
    epoch,
    asserted: normalizeTriples(ordered.flatMap((record) => record.triples)),
    records: ordered,
    shapeIds,
    documentFingerprint: `sha256:${chainDigest(canonicalJson(manifest))}`,
  };
}

/** Parse and validate an entailment regime name. */
export function resolveOntologyEntailment(raw: unknown): OntologyEntailment {
  if (
    typeof raw !== 'string' ||
    !(ONTOLOGY_ENTAILMENTS as readonly string[]).includes(raw)
  ) {
    throw new NovaError(
      'E_ONTOLOGY_BAD_QUERY',
      `entailment must be one of ${ONTOLOGY_ENTAILMENTS.join(', ')}`,
    );
  }
  return raw as OntologyEntailment;
}

function runtimeProfileOf(entailment: OntologyEntailment): RuntimeProfile | null {
  if (entailment === 'none') return null;
  return entailment === 'rdfs' ? 'rdfs' : 'owl2rl';
}

function projectionClosureDigest(
  snapshot: ProjectionSnapshot,
  closureFingerprint: string,
  derivedCount: number,
): string {
  return `sha256:${chainDigest(
    canonicalJson({
      epoch: snapshot.epoch,
      closureFingerprint,
      derivedCount,
      documentFingerprint: snapshot.documentFingerprint,
    }),
  )}`;
}

/** Enforce the projection epoch fence against a published epoch. */
export function assertProjectionEpoch(epoch: number, published: number): void {
  if (epoch !== published) {
    throw new NovaError(
      'E_ONTOLOGY_EPOCH_FENCED',
      `projection epoch ${epoch} is behind published ${published}`,
      { publishedClosureEpoch: published },
    );
  }
}

/**
 * Materialize the snapshot under the requested entailment regime. `none`
 * returns the asserted graph unchanged; `rdfs` and `rl` run the bounded
 * saturator. Iteration exhaustion stops and reports `reachedFixpoint:false`
 * instead of returning a truncated closure as if it were complete.
 */
export function materializeProjection(
  snapshot: ProjectionSnapshot,
  entailment: OntologyEntailment,
  maxIterations: number,
): ProjectionClosure {
  const profile = runtimeProfileOf(entailment);
  if (profile === null) {
    const fingerprint = ontologyDigest(snapshot.asserted);
    return {
      entailment,
      asserted: snapshot.asserted,
      closure: snapshot.asserted,
      derived: 0,
      iterations: 0,
      reachedFixpoint: true,
      inconsistencies: 0,
      closureFingerprint: fingerprint,
      closureDigest: projectionClosureDigest(snapshot, fingerprint, 0),
    };
  }
  const assessment = evaluateAssessment({
    ruleSetId: 'projection',
    triples: snapshot.asserted,
    assertions: [],
    profile,
    limits: { maxIterations },
    onBudgetExhausted: 'stop',
    onInconsistency: 'report',
  });
  const derived = assessment.closure.length - snapshot.asserted.length;
  return {
    entailment,
    asserted: snapshot.asserted,
    closure: assessment.closure,
    derived,
    iterations: assessment.iterations,
    reachedFixpoint: assessment.reachedFixpoint,
    inconsistencies: assessment.inconsistencies,
    closureFingerprint: assessment.closureDigest,
    closureDigest: projectionClosureDigest(snapshot, assessment.closureDigest, derived),
  };
}

/** Translate a SPARQL algebra refusal into the projection query error code. */
export function mapSparqlError(error: unknown): never {
  if (error instanceof NovaError && SPARQL_BAD_QUERY_CODES.has(error.code)) {
    throw new NovaError('E_ONTOLOGY_BAD_QUERY', error.message, { cause: error.code });
  }
  throw error;
}

/** Evaluate a SPARQL SELECT query under the requested entailment regime. */
export function evaluateProjectionQuery(
  snapshot: ProjectionSnapshot,
  request: {
    readonly query: unknown;
    readonly entailment: OntologyEntailment;
    readonly maxIterations: number;
  },
): ProjectionQueryOutcome {
  if (typeof request.query !== 'string' || request.query.length === 0) {
    throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'query must be a non-empty string');
  }
  const closure = materializeProjection(snapshot, request.entailment, request.maxIterations);
  let evaluation: ReturnType<typeof evaluateSparql>;
  try {
    if (collectSparqlServices(request.query).length > 0) {
      throw new NovaError('SERVICE_IRI_NOT_ALLOWED', 'projection queries do not allow SERVICE clauses', {
        allowKey: null,
      });
    }
    evaluation = evaluateSparql(request.query, closure.closure, {
      maxPathSteps: ONTOLOGY_QUERY_MAX_PATH_STEPS,
    });
  } catch (error) {
    mapSparqlError(error);
  }
  return { rows: evaluation.rows, operators: evaluation.operators, closure };
}

/** Run OWL 2 RL materialization and report closure counts and coverage. */
export function evaluateProjectionEntail(
  snapshot: ProjectionSnapshot,
  maxIterations: number,
): ProjectionEntailReport {
  const closure = materializeProjection(snapshot, 'rl', maxIterations);
  return {
    consistent: closure.inconsistencies === 0,
    derived: closure.derived,
    asserted: snapshot.asserted.length,
    iterations: closure.iterations,
    reachedFixpoint: closure.reachedFixpoint,
    inconsistencies: closure.inconsistencies,
    coverage: OWL2RL_COVERAGE,
    fingerprint: closure.closureFingerprint,
    closureDigest: closure.closureDigest,
  };
}

/** Materialize RL over asserted data plus request quads, then validate shapes. */
export function evaluateProjectionValidate(
  snapshot: ProjectionSnapshot,
  data: readonly RdfTriple[],
  maxIterations: number,
): ProjectionValidateReport {
  const combined: ProjectionSnapshot = {
    ...snapshot,
    asserted: normalizeTriples([...snapshot.asserted, ...data]),
  };
  const closure = materializeProjection(combined, 'rl', maxIterations);
  const shapeReport = validateShapeSet(closure.closure, snapshot.shapeIds);
  const counts: Record<string, number> = {};
  for (const violation of shapeReport.violations) {
    counts[violation.constraint] = (counts[violation.constraint] ?? 0) + 1;
  }
  const byComponent: Record<string, number> = {};
  for (const key of Object.keys(counts).sort(compareStrings)) {
    byComponent[key] = counts[key]!;
  }
  return {
    conforms: shapeReport.conforms,
    results: shapeReport.violations.length,
    byComponent,
    focusCensus: shapeReport.focusCensus,
    closureDigest: closure.closureDigest,
  };
}

function labelFor(index: ReturnType<typeof groupByPredicate>, id: string): string {
  const labels: string[] = [];
  for (const triple of at(index, RDFS_LABEL)) {
    if (subjectIri(triple) !== id) continue;
    if (triple.object.kind !== 'literal') continue;
    labels.push(triple.object.value);
  }
  labels.sort(compareStrings);
  return labels[0] ?? id;
}

function firstIriObject(
  index: ReturnType<typeof groupByPredicate>,
  predicate: string,
  subject: string,
): string | null {
  const values: string[] = [];
  for (const triple of at(index, predicate)) {
    if (subjectIri(triple) !== subject) continue;
    const object = objectIri(triple);
    if (object !== null) values.push(object);
  }
  values.sort(compareStrings);
  return values[0] ?? null;
}

/** Compile the read-only class and property document from asserted triples. */
export function buildOntologyDocument(triples: readonly RdfTriple[]): OntologyDocumentView {
  const normalized = normalizeTriples(triples);
  const index = groupByPredicate(normalized);
  const classSet = new Set<string>();
  for (const triple of at(index, RDF_TYPE)) {
    const object = objectIri(triple);
    if (object === OWL_CLASS || object === RDFS_CLASS) classSet.add(subjectIri(triple));
  }
  for (const triple of at(index, RDFS_SUBCLASS)) {
    classSet.add(subjectIri(triple));
    const parent = objectIri(triple);
    if (parent !== null) classSet.add(parent);
  }
  const classIds = [...classSet].sort(compareStrings);
  const classes: OntologyDocumentClass[] = classIds.map((id) => {
    const parents = new Set<string>();
    for (const triple of at(index, RDFS_SUBCLASS)) {
      if (subjectIri(triple) !== id) continue;
      const parent = objectIri(triple);
      if (parent !== null) parents.add(parent);
    }
    return { id, label: labelFor(index, id), subClassOf: [...parents].sort(compareStrings) };
  });

  const objectTyped = new Set<string>();
  const datatypeTyped = new Set<string>();
  for (const triple of at(index, RDF_TYPE)) {
    const object = objectIri(triple);
    if (object === OWL_OBJECT_PROPERTY) objectTyped.add(subjectIri(triple));
    if (object === OWL_DATATYPE_PROPERTY) datatypeTyped.add(subjectIri(triple));
  }
  const propertySet = new Set<string>([...objectTyped, ...datatypeTyped]);
  for (const predicate of [RDFS_DOMAIN, RDFS_RANGE]) {
    for (const triple of at(index, predicate)) propertySet.add(subjectIri(triple));
  }
  const propertyIds = [...propertySet].sort(compareStrings);
  const properties: OntologyDocumentProperty[] = propertyIds.map((id) => {
    const domain = firstIriObject(index, RDFS_DOMAIN, id);
    const range = firstIriObject(index, RDFS_RANGE, id);
    let kind: 'object' | 'datatype';
    if (objectTyped.has(id)) kind = 'object';
    else if (datatypeTyped.has(id)) kind = 'datatype';
    else if (range !== null && !range.startsWith(XSD_NAMESPACE)) kind = 'object';
    else kind = 'datatype';
    return { id, label: labelFor(index, id), domain, range, kind };
  });
  return { classes, properties };
}

/** Compute the closure digest of the asserted graph under `entailment: none`. */
export function assertedProjectionDigest(snapshot: ProjectionSnapshot): string {
  return materializeProjection(snapshot, 'none', 0).closureDigest;
}

/**
 * Typed breadth-first traversal over the document view. A hop is licensed
 * only when the property's domain is the current class or one of its
 * ancestors; hops to undeclared ranges are counted as external and refused.
 */
export function evaluateProjectionTraverse(
  document: OntologyDocumentView,
  request: ProjectionTraverseRequest,
): ProjectionTraverseResult {
  const hopCap = request.hopCap;
  if (typeof hopCap !== 'number' || !Number.isInteger(hopCap) || hopCap < 0) {
    throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'hopCap must be a non-negative integer');
  }
  const start = request.start;
  if (typeof start !== 'string' || start.length === 0) {
    throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'start must be a non-empty IRI string');
  }
  const declared = new Set(document.classes.map((entry) => entry.id));
  if (!declared.has(start)) {
    throw new NovaError('E_ONTOLOGY_UNKNOWN_IRI', `class ${start} is not declared`, { start });
  }
  const parentsById = new Map<string, readonly string[]>();
  for (const entry of document.classes) parentsById.set(entry.id, entry.subClassOf);
  const ancestorCache = new Map<string, ReadonlySet<string>>();
  const ancestorsOf = (cls: string): ReadonlySet<string> => {
    const cached = ancestorCache.get(cls);
    if (cached !== undefined) return cached;
    const seen = new Set<string>([cls]);
    const stack = [cls];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      for (const parent of parentsById.get(current) ?? []) {
        if (seen.has(parent)) continue;
        seen.add(parent);
        stack.push(parent);
      }
    }
    ancestorCache.set(cls, seen);
    return seen;
  };
  const objectProperties = document.properties.filter(
    (entry) => entry.kind === 'object' && entry.domain !== null && entry.range !== null,
  );
  const datatypeProperties = document.properties.filter(
    (entry) => entry.kind === 'datatype' && entry.domain !== null,
  );
  const hopsFrom = (
    cls: string,
  ): readonly { readonly property: string; readonly to: string; readonly external: boolean }[] => {
    const inherited = ancestorsOf(cls);
    const licensed = objectProperties
      .filter((entry) => entry.domain !== null && inherited.has(entry.domain))
      .map((entry) => ({
        property: entry.id,
        to: entry.range as string,
        external: !declared.has(entry.range as string),
      }));
    return [...licensed].sort(
      (left, right) =>
        compareStrings(left.property, right.property) || compareStrings(left.to, right.to),
    );
  };
  const refusedCount = (cls: string): number => {
    const inherited = ancestorsOf(cls);
    return datatypeProperties.filter(
      (entry) => entry.domain !== null && inherited.has(entry.domain),
    ).length;
  };

  const reached = new Set<string>([start]);
  const paths: TraversalPath[] = [];
  let expanded = 0;
  let refused = 0;
  let external = 0;
  let revisits = 0;
  let truncated = false;
  let frontier: { readonly cls: string; readonly hops: readonly TraversalHop[] }[] = [
    { cls: start, hops: [] },
  ];
  for (let depth = 1; depth <= hopCap; depth += 1) {
    const next: { readonly cls: string; readonly hops: readonly TraversalHop[] }[] = [];
    for (const node of frontier) {
      expanded += 1;
      refused += refusedCount(node.cls);
      for (const hop of hopsFrom(node.cls)) {
        if (hop.external) {
          external += 1;
          continue;
        }
        if (reached.has(hop.to)) {
          revisits += 1;
          continue;
        }
        reached.add(hop.to);
        const hops = [...node.hops, { property: hop.property, to: hop.to }];
        paths.push({ start, hops, end: hop.to });
        next.push({ cls: hop.to, hops });
      }
    }
    if (depth === hopCap) {
      truncated = next.some((node) =>
        hopsFrom(node.cls).some((hop) => !hop.external && !reached.has(hop.to)),
      );
    }
    frontier = next;
    if (frontier.length === 0) break;
  }
  if (hopCap === 0) {
    truncated = hopsFrom(start).some((hop) => !hop.external);
  }
  const depthReached = paths.reduce(
    (deepest, path) => Math.max(deepest, path.hops.length),
    0,
  );
  return {
    start,
    hopCap,
    depth: depthReached,
    paths,
    truncated,
    census: { expanded, refused, external, revisits },
  };
}
