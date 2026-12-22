import type { JsonValue } from '@agentix-e/novadb-specs';
import { NovaError } from '../../errors.ts';
import { RDF_TYPE_IRI, XSD_NAMESPACE, serializeTerm, type RdfTerm, type RdfTriple } from '../semantics/ontology.ts';
import { at, countFor, groupByPredicate, objectIri, subjectIri, typeMaps, type DerivationIndex } from '../support/rdf-index.ts';

/** SHACL vocabulary namespace. */
export const SHACL_NAMESPACE = 'http://www.w3.org/ns/shacl#';
/** Prefix that addresses a named NodeShape inside a rule set graph. */
export const ONTOLOGY_SHAPE_PREFIX = 'urn:novadb:shape:';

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

/** One shape constraint violation returned as an assessment row. */
export interface AssessmentViolation {
  readonly shapeId: string;
  readonly focusNode: string;
  readonly path: string;
  readonly constraint: 'minCount' | 'maxCount' | 'datatype' | 'class';
  readonly expected: JsonValue;
  readonly actual: JsonValue;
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
  const declared = at(index, RDF_TYPE_IRI).some(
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

/** Aggregate shape validation report including focus-node census per shape. */
export interface ShapeValidationReport {
  readonly conforms: boolean;
  readonly violations: readonly AssessmentViolation[];
  readonly focusCensus: Readonly<Record<string, number>>;
}

interface ShapeOutcome {
  readonly violations: readonly AssessmentViolation[];
  readonly focusCount: number;
}

function validateOneShape(
  triples: readonly RdfTriple[],
  shapeId: string,
): ShapeOutcome {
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
  return {
    violations: [...violations.values()].sort((a, b) => {
      const left = violationKey(a);
      const right = violationKey(b);
      return left < right ? -1 : 1;
    }),
    focusCount: focus.size,
  };
}

export function validateShapes(
  triples: readonly RdfTriple[],
  shapeId: string | undefined,
): readonly AssessmentViolation[] {
  if (shapeId === undefined) return [];
  return validateOneShape(triples, shapeId).violations;
}

/**
 * Validate every named shape in the sorted id set and return the combined
 * report. `conforms` is true only when no shape produces any result.
 */
export function validateShapeSet(
  triples: readonly RdfTriple[],
  shapeIds: readonly string[],
): ShapeValidationReport {
  const violations: AssessmentViolation[] = [];
  const focusCensus: Record<string, number> = {};
  for (const shapeId of [...shapeIds].sort()) {
    const outcome = validateOneShape(triples, shapeId);
    violations.push(...outcome.violations);
    focusCensus[shapeId] = outcome.focusCount;
  }
  return {
    conforms: violations.length === 0,
    violations,
    focusCensus,
  };
}
