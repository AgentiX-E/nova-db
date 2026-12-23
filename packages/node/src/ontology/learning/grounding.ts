import { NovaError } from '../../errors.ts';
import type {
  GroundingColumnDefinition,
  GroundingDocument,
  GroundingMetricDefinition,
  GroundingTableDefinition,
  GroundingTermDefinition,
} from '../grounding/model.ts';
import type { LearningAxiom } from './axioms.ts';

/** Grounding compilers accepted by `POST /ontology/ground`. */
export const GROUND_COMPILERS = ['ossie'] as const;

/** One supported grounding compiler name. */
export type GroundCompiler = (typeof GROUND_COMPILERS)[number];

/** Default grounding compiler applied when the request omits `compiler`. */
export const DEFAULT_GROUND_COMPILER: GroundCompiler = 'ossie';

const GROUND_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'ontologyRef',
  'connectorId',
  'model',
  'compiler',
  'metrics',
]);
const METRIC_KEYS: ReadonlySet<string> = new Set(['name', 'expression', 'grain']);

/** Validated body of `POST /ontology/ground`. */
export interface GroundRequest {
  readonly ontologyRef: string;
  readonly connectorId: string;
  readonly model: string;
  readonly compiler: GroundCompiler;
  readonly metrics: readonly GroundingMetricDefinition[];
}

/** One existing tenant table sampled while compiling a grounding model. */
export interface GroundTableSample {
  readonly name: string;
  readonly primaryKey: readonly string[];
  readonly rows: readonly unknown[];
}

/** Input for one deterministic grounding model composition. */
export interface GroundComposeInput {
  readonly sourceId: string;
  readonly axioms: readonly LearningAxiom[];
  readonly model: string;
  readonly connectorId: string;
  readonly tables: readonly GroundTableSample[];
  readonly metrics: readonly GroundingMetricDefinition[];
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

function parseMetrics(value: unknown): readonly GroundingMetricDefinition[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) bad('body.metrics must be an array');
  const metrics: GroundingMetricDefinition[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const label = `body.metrics[${index}]`;
    const raw = value[index];
    if (!isRecord(raw)) bad(`${label} must be an object`);
    rejectUnknownKeys(raw, METRIC_KEYS, label);
    const name = requireText(raw['name'], `${label}.name`);
    if (seen.has(name)) bad(`metric ${name} is declared more than once`);
    seen.add(name);
    const expression = requireText(raw['expression'], `${label}.expression`);
    let grain: readonly string[] = [];
    if (raw['grain'] !== undefined) {
      const rawGrain = raw['grain'];
      if (!Array.isArray(rawGrain)) bad(`${label}.grain must be an array of strings`);
      grain = rawGrain.map((entry, position) => requireText(entry, `${label}.grain[${position}]`));
    }
    metrics.push({ name, expression, grain });
  }
  return metrics;
}

/**
 * Validate a `POST /ontology/ground` body. `ontologyRef` and `connectorId` are
 * required; `model` defaults to the referenced candidate id, `compiler` is
 * closed to `ossie`, and metrics are declared inline with unique names.
 */
export function parseGroundRequest(body: unknown): GroundRequest {
  if (!isRecord(body)) bad('body must be an object');
  rejectUnknownKeys(body, GROUND_REQUEST_KEYS, 'body');
  const ontologyRef = requireText(body['ontologyRef'], 'body.ontologyRef');
  const connectorId = requireText(body['connectorId'], 'body.connectorId');
  const model = body['model'] === undefined ? ontologyRef : requireText(body['model'], 'body.model');
  const compilerRaw = body['compiler'] ?? DEFAULT_GROUND_COMPILER;
  if (typeof compilerRaw !== 'string' || !(GROUND_COMPILERS as readonly string[]).includes(compilerRaw)) {
    bad(`body.compiler must be one of ${GROUND_COMPILERS.join(', ')}`);
  }
  return {
    ontologyRef,
    connectorId,
    model,
    compiler: compilerRaw as GroundCompiler,
    metrics: parseMetrics(body['metrics']),
  };
}

function jsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'object';
}

function inferColumns(rows: readonly unknown[]): readonly GroundingColumnDefinition[] {
  const types = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    for (const key of Object.keys(row)) {
      const observed = types.get(key) ?? new Set<string>();
      observed.add(jsonType(row[key]));
      types.set(key, observed);
    }
  }
  return [...types.keys()]
    .sort()
    .map((name) => ({ name, type: [...types.get(name)!].sort().join('|') }));
}

/** Deterministic physical location of one table behind a connector binding. */
export function groundingLocation(connectorId: string, table: string): string {
  return `novadb://${encodeURIComponent(connectorId)}/${encodeURIComponent(table)}`;
}

/**
 * Compose a grounding model document from an approved candidate's axioms and
 * the current rows of its learned tables. Tables with no observable column are
 * omitted rather than invented, so their property terms surface as compiler
 * rejections on the stored model. Learned `class` and `term` axioms become
 * unbound vocabulary terms of kind `class`; learned `property` axioms bind
 * their table column when provenance names both.
 */
export function composeGroundingDocument(input: GroundComposeInput): GroundingDocument {
  const tableNames = [
    ...new Set(
      input.axioms
        .filter((axiom) => axiom.kind === 'class')
        .map((axiom) => axiom.provenance.table)
        .filter((table): table is string => table !== undefined),
    ),
  ].sort();
  const samples = new Map(input.tables.map((table) => [table.name, table] as const));
  const tables: GroundingTableDefinition[] = [];
  for (const name of tableNames) {
    const sample = samples.get(name);
    if (sample === undefined) continue;
    const columns = inferColumns(sample.rows);
    if (columns.length === 0) continue;
    tables.push({
      name,
      location: groundingLocation(input.connectorId, name),
      primaryKey: [...sample.primaryKey],
      columns,
      foreignKeys: [],
    });
  }
  const terms: GroundingTermDefinition[] = input.axioms.map((axiom) => {
    const table = axiom.provenance.table;
    const field = axiom.provenance.field;
    if (axiom.kind === 'property' && table !== undefined && field !== undefined) {
      return { iri: axiom.iri, label: axiom.label, synonyms: [], kind: 'property', table, column: field };
    }
    return {
      iri: axiom.iri,
      label: axiom.label,
      synonyms: [],
      kind: axiom.kind === 'property' ? 'property' : 'class',
      table: null,
      column: null,
    };
  });
  return {
    name: input.model,
    sourceId: input.sourceId,
    tables,
    terms,
    metrics: input.metrics,
    entities: [],
  };
}
