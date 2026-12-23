import { NovaError } from '../../errors.ts';

/** Closed set of axiom kinds a learning candidate may propose. */
export const LEARNING_AXIOM_KINDS = ['class', 'property', 'term'] as const;

/** One kind of learning axiom. */
export type LearningAxiomKind = (typeof LEARNING_AXIOM_KINDS)[number];

const AXIOM_KEYS: ReadonlySet<string> = new Set(['kind', 'iri', 'label', 'provenance']);
const PROVENANCE_KEYS: ReadonlySet<string> = new Set([
  'sourceId',
  'table',
  'field',
  'tables',
  'count',
]);

/** Where a learning axiom was observed: source snapshot plus optional schema or text evidence. */
export interface LearningAxiomProvenance {
  readonly sourceId: string;
  readonly table?: string;
  readonly field?: string;
  readonly tables?: readonly string[];
  readonly count?: number;
}

/** One proposed axiom of a learning candidate. */
export interface LearningAxiom {
  readonly kind: LearningAxiomKind;
  readonly iri: string;
  readonly label: string;
  readonly provenance: LearningAxiomProvenance;
}

function bad(message: string): never {
  throw new NovaError('E_ONTOLOGY_BAD_QUERY', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) bad(`${label}.${key} is not a supported field`);
  }
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    bad(`${label} must be a non-empty string`);
  }
  return value;
}

function parseProvenance(value: unknown, label: string): LearningAxiomProvenance {
  if (!isRecord(value)) bad(`${label} must be an object`);
  rejectUnknownKeys(value, PROVENANCE_KEYS, label);
  const sourceId = requireText(value['sourceId'], `${label}.sourceId`);
  const table =
    value['table'] === undefined ? undefined : requireText(value['table'], `${label}.table`);
  const field =
    value['field'] === undefined ? undefined : requireText(value['field'], `${label}.field`);
  if (field !== undefined && table === undefined) {
    bad(`${label}.field requires ${label}.table`);
  }
  let tables: readonly string[] | undefined;
  if (value['tables'] !== undefined) {
    const raw = value['tables'];
    if (!Array.isArray(raw) || raw.length === 0) {
      bad(`${label}.tables must be a non-empty array of strings`);
    }
    tables = raw.map((entry, index) => requireText(entry, `${label}.tables[${index}]`));
  }
  let count: number | undefined;
  if (value['count'] !== undefined) {
    const raw = value['count'];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
      bad(`${label}.count must be a non-negative integer`);
    }
    count = raw;
  }
  return {
    sourceId,
    ...(table === undefined ? {} : { table }),
    ...(field === undefined ? {} : { field }),
    ...(tables === undefined ? {} : { tables }),
    ...(count === undefined ? {} : { count }),
  };
}

function parseAxiom(value: unknown, label: string): LearningAxiom {
  if (!isRecord(value)) bad(`${label} must be an object`);
  rejectUnknownKeys(value, AXIOM_KEYS, label);
  const kind = value['kind'];
  if (typeof kind !== 'string' || !(LEARNING_AXIOM_KINDS as readonly string[]).includes(kind)) {
    bad(`${label}.kind must be one of ${LEARNING_AXIOM_KINDS.join(', ')}`);
  }
  return {
    kind: kind as LearningAxiomKind,
    iri: requireText(value['iri'], `${label}.iri`),
    label: requireText(value['label'], `${label}.label`),
    provenance: parseProvenance(value['provenance'], `${label}.provenance`),
  };
}

/**
 * Validate an edited axiom list supplied by a reviewer. The list must be a
 * non-empty array; duplicate IRIs are refused with the learning duplicate
 * entity error so a proposal never carries two axioms for one identifier.
 */
export function parseAxioms(value: unknown, label: string): readonly LearningAxiom[] {
  if (!Array.isArray(value) || value.length === 0) {
    bad(`${label} must be a non-empty array of axioms`);
  }
  const seen = new Set<string>();
  const axioms: LearningAxiom[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const axiom = parseAxiom(value[index], `${label}[${index}]`);
    if (seen.has(axiom.iri)) {
      throw new NovaError('E_LEARNING_DUPLICATE_ENTITY', `duplicate axiom iri ${axiom.iri}`, {
        iri: axiom.iri,
      });
    }
    seen.add(axiom.iri);
    axioms.push(axiom);
  }
  return axioms;
}
