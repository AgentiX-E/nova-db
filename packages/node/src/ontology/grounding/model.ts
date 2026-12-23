import { createHash } from 'node:crypto';
import { canonicalJson } from '@agentix-e/db-node/audit';
import { NovaError } from '../../errors.ts';
import { declareIds, type DeclaredIdentity } from './vocabulary.ts';

/** Tenant-scoped table storing semantic grounding model documents. */
export const GROUNDING_MODEL_TABLE = 'novadb_grounding_models';

/** Closed vocabulary term kinds accepted by the semantic model compiler. */
export const GROUNDING_TERM_KINDS = ['class', 'property', 'metric'] as const;
/** One kind of vocabulary term. */
export type GroundingTermKind = (typeof GROUNDING_TERM_KINDS)[number];

const DOCUMENT_KEYS: ReadonlySet<string> = new Set([
  'name',
  'sourceId',
  'tables',
  'terms',
  'metrics',
  'entities',
]);
const TABLE_KEYS: ReadonlySet<string> = new Set([
  'name',
  'location',
  'primaryKey',
  'columns',
  'foreignKeys',
]);
const COLUMN_KEYS: ReadonlySet<string> = new Set(['name', 'type']);
const FOREIGN_KEY_KEYS: ReadonlySet<string> = new Set(['columns', 'refTable', 'refColumns']);
const TERM_KEYS: ReadonlySet<string> = new Set([
  'iri',
  'label',
  'synonyms',
  'kind',
  'table',
  'column',
]);
const METRIC_KEYS: ReadonlySet<string> = new Set(['name', 'expression', 'grain']);

/** One physical column of a catalog table. */
export interface GroundingColumnDefinition {
  readonly name: string;
  readonly type: string;
}

/** One foreign key declared on a catalog table. */
export interface GroundingForeignKeyDefinition {
  readonly columns: readonly string[];
  readonly refTable: string;
  readonly refColumns: readonly string[];
}

/** One table in the grounding catalog with its physical location. */
export interface GroundingTableDefinition {
  readonly name: string;
  readonly location: string;
  readonly primaryKey: readonly string[];
  readonly columns: readonly GroundingColumnDefinition[];
  readonly foreignKeys: readonly GroundingForeignKeyDefinition[];
}

/** One vocabulary term; property terms may bind a logical IRI to a physical column. */
export interface GroundingTermDefinition {
  readonly iri: string;
  readonly label: string;
  readonly synonyms: readonly string[];
  readonly kind: GroundingTermKind;
  readonly table: string | null;
  readonly column: string | null;
}

/** One metric compiled over the semantic model. */
export interface GroundingMetricDefinition {
  readonly name: string;
  readonly expression: string;
  readonly grain: readonly string[];
}

/** One declared entity instance used for mention grounding. */
export type GroundingEntityDefinition = DeclaredIdentity;

/** Normalized semantic-model document persisted for a tenant. */
export interface GroundingDocument {
  readonly name: string;
  readonly sourceId: string;
  readonly tables: readonly GroundingTableDefinition[];
  readonly terms: readonly GroundingTermDefinition[];
  readonly metrics: readonly GroundingMetricDefinition[];
  readonly entities: readonly GroundingEntityDefinition[];
}

/** Resolved physical address of a vocabulary term. */
export interface GroundingPhysicalColumn {
  readonly table: string;
  readonly column: string;
  readonly columnType: string;
}

/** A compiled term together with an optional binding failure. */
export interface CompiledGroundingField {
  readonly iri: string;
  readonly label: string;
  readonly synonyms: readonly string[];
  readonly kind: GroundingTermKind;
  readonly physical: GroundingPhysicalColumn | null;
  readonly bindingError: string | null;
}

/** One foreign-key relationship extracted from the catalog. */
export interface GroundingRelationship {
  readonly leftTable: string;
  readonly leftColumns: readonly string[];
  readonly rightTable: string;
  readonly rightColumns: readonly string[];
}

/** A term the compiler refused to bind, reported rather than dropped. */
export interface GroundingRejection {
  readonly code: 'E_MAPPING_UNKNOWN_TERM';
  readonly subject: string;
  readonly detail: string;
}

/** Compiled semantic model produced from a catalog and vocabulary. */
export interface CompiledGroundingModel {
  readonly name: string;
  readonly sourceId: string;
  readonly datasets: readonly GroundingTableDefinition[];
  readonly fields: readonly CompiledGroundingField[];
  readonly relationships: readonly GroundingRelationship[];
  readonly metrics: readonly GroundingMetricDefinition[];
  readonly entities: readonly GroundingEntityDefinition[];
  readonly rejected: readonly GroundingRejection[];
  readonly catalogDigest: string;
  readonly fingerprint: string;
}

/** The model object returned by the control-plane grounding endpoint. */
export interface GroundingModelView {
  readonly name: string;
  readonly sourceId: string;
  readonly datasets: readonly GroundingDatasetView[];
  readonly fields: readonly GroundingFieldView[];
  readonly relationships: readonly GroundingRelationship[];
  readonly metrics: readonly GroundingMetricDefinition[];
}

/** One dataset entry of a semantic-model view. */
export interface GroundingDatasetView {
  readonly table: string;
  readonly location: string;
  readonly primaryKey: readonly string[];
  readonly columns: readonly GroundingColumnDefinition[];
}

/** One field entry of a semantic-model view. */
export interface GroundingFieldView {
  readonly iri: string;
  readonly label: string;
  readonly synonyms: readonly string[];
  readonly kind: GroundingTermKind;
  readonly physical: GroundingPhysicalColumn | null;
}

/** Resolution answer for a single vocabulary term IRI. */
export interface ResolvedGroundingTerm {
  readonly iri: string;
  readonly label: string;
  readonly synonyms: readonly string[];
  readonly kind: GroundingTermKind;
  readonly physical: GroundingPhysicalColumn | null;
  readonly modelFingerprint: string;
}

/** Closed reason set explaining a table's bridge verdict. */
export type BridgeReason =
  | 'composite-key-of-two-foreign-keys'
  | 'no-foreign-key'
  | 'single-foreign-key'
  | 'three-or-more-foreign-keys'
  | 'foreign-keys-overlap'
  | 'same-table-pair'
  | 'surrogate-primary-key'
  | 'composite-key-not-covered';

/** One table's bridge verdict in the bridges enumeration. */
export interface BridgeVerdict {
  readonly table: string;
  readonly verdict: 'bridge' | 'not-a-bridge';
  readonly reason: BridgeReason;
  readonly left: string | null;
  readonly right: string | null;
  readonly links: readonly string[];
  readonly provenance: 'foreign-keys';
}

/** Outcome of rebinding physical locations while keeping logical IRIs stable. */
export interface RebindOutcome {
  readonly document: GroundingDocument;
  readonly unbound: readonly string[];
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

function requireStringList(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) bad(`${label} must be an array of strings`);
  const items: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    items.push(requireText(value[index], `${label}[${index}]`));
  }
  return items;
}

function optionalStringList(value: unknown, label: string): readonly string[] {
  return value === undefined ? [] : requireStringList(value, label);
}

function parseColumn(raw: unknown, label: string): GroundingColumnDefinition {
  if (!isRecord(raw)) bad(`${label} must be an object`);
  rejectUnknownKeys(raw, COLUMN_KEYS, label);
  return {
    name: requireText(raw['name'], `${label}.name`),
    type: requireText(raw['type'], `${label}.type`),
  };
}

function parseForeignKey(raw: unknown, label: string): GroundingForeignKeyDefinition {
  if (!isRecord(raw)) bad(`${label} must be an object`);
  rejectUnknownKeys(raw, FOREIGN_KEY_KEYS, label);
  const columns = requireStringList(raw['columns'], `${label}.columns`);
  if (columns.length === 0) bad(`${label}.columns must not be empty`);
  const refColumns = requireStringList(raw['refColumns'], `${label}.refColumns`);
  if (refColumns.length !== columns.length) {
    bad(`${label}.refColumns must align with columns`);
  }
  return {
    columns,
    refTable: requireText(raw['refTable'], `${label}.refTable`),
    refColumns,
  };
}

function parseTable(raw: unknown, label: string): GroundingTableDefinition {
  if (!isRecord(raw)) bad(`${label} must be an object`);
  rejectUnknownKeys(raw, TABLE_KEYS, label);
  const rawColumns = raw['columns'];
  if (!Array.isArray(rawColumns) || rawColumns.length === 0) {
    bad(`${label}.columns must be a non-empty array`);
  }
  const columns = rawColumns.map((column, index) => parseColumn(column, `${label}.columns[${index}]`));
  const rawForeignKeys = raw['foreignKeys'];
  if (rawForeignKeys !== undefined && !Array.isArray(rawForeignKeys)) {
    bad(`${label}.foreignKeys must be an array`);
  }
  const foreignKeys = (rawForeignKeys ?? []).map((foreignKey, index) =>
    parseForeignKey(foreignKey, `${label}.foreignKeys[${index}]`),
  );
  return {
    name: requireText(raw['name'], `${label}.name`),
    location: requireText(raw['location'], `${label}.location`),
    primaryKey: raw['primaryKey'] === undefined ? [] : requireStringList(raw['primaryKey'], `${label}.primaryKey`),
    columns,
    foreignKeys,
  };
}

function parseTermKind(value: unknown, label: string): GroundingTermKind {
  const kind = value === undefined ? 'property' : value;
  if (typeof kind !== 'string' || !(GROUNDING_TERM_KINDS as readonly string[]).includes(kind)) {
    bad(`${label} must be one of ${GROUNDING_TERM_KINDS.join(', ')}`);
  }
  return kind as GroundingTermKind;
}

function parseTerm(raw: unknown, label: string): GroundingTermDefinition {
  if (!isRecord(raw)) bad(`${label} must be an object`);
  rejectUnknownKeys(raw, TERM_KEYS, label);
  const tableRaw = raw['table'];
  const columnRaw = raw['column'];
  const table = tableRaw === undefined || tableRaw === null ? null : requireText(tableRaw, `${label}.table`);
  const column =
    columnRaw === undefined || columnRaw === null ? null : requireText(columnRaw, `${label}.column`);
  if ((table === null) !== (column === null)) {
    bad(`${label}.table and ${label}.column must appear together`);
  }
  return {
    iri: requireText(raw['iri'], `${label}.iri`),
    label: requireText(raw['label'], `${label}.label`),
    synonyms: optionalStringList(raw['synonyms'], `${label}.synonyms`),
    kind: parseTermKind(raw['kind'], `${label}.kind`),
    table,
    column,
  };
}

function parseMetric(raw: unknown, label: string): GroundingMetricDefinition {
  if (!isRecord(raw)) bad(`${label} must be an object`);
  rejectUnknownKeys(raw, METRIC_KEYS, label);
  return {
    name: requireText(raw['name'], `${label}.name`),
    expression: requireText(raw['expression'], `${label}.expression`),
    grain: raw['grain'] === undefined ? [] : requireStringList(raw['grain'], `${label}.grain`),
  };
}

/**
 * Validate a raw semantic-model document and fill optional collections with
 * empty defaults. Duplicate table names, term IRIs, metrics and entity ids are
 * rejected so downstream resolution is deterministic.
 */
export function parseGroundingDocument(raw: unknown): GroundingDocument {
  if (!isRecord(raw)) bad('grounding model must be an object');
  rejectUnknownKeys(raw, DOCUMENT_KEYS, 'model');
  const name = requireText(raw['name'], 'model.name');
  const sourceId = requireText(raw['sourceId'], 'model.sourceId');
  const rawTables = raw['tables'];
  if (!Array.isArray(rawTables)) bad('model.tables must be an array');
  const tables = rawTables.map((table, index) => parseTable(table, `model.tables[${index}]`));
  const tableNames = new Set<string>();
  for (const table of tables) {
    if (tableNames.has(table.name)) bad(`table ${table.name} is declared more than once`);
    tableNames.add(table.name);
  }
  const rawTerms = raw['terms'];
  if (rawTerms !== undefined && !Array.isArray(rawTerms)) bad('model.terms must be an array');
  const terms = (rawTerms ?? []).map((term, index) => parseTerm(term, `model.terms[${index}]`));
  const termIris = new Set<string>();
  for (const term of terms) {
    if (termIris.has(term.iri)) bad(`term ${term.iri} is declared more than once`);
    termIris.add(term.iri);
  }
  const rawMetrics = raw['metrics'];
  if (rawMetrics !== undefined && !Array.isArray(rawMetrics)) bad('model.metrics must be an array');
  const metrics = (rawMetrics ?? []).map((metric, index) => parseMetric(metric, `model.metrics[${index}]`));
  const metricNames = new Set<string>();
  for (const metric of metrics) {
    if (metricNames.has(metric.name)) bad(`metric ${metric.name} is declared more than once`);
    metricNames.add(metric.name);
  }
  const entities = raw['entities'] === undefined ? [] : declareIds(raw['entities']);
  return { name, sourceId, tables, terms, metrics, entities };
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 16);
}

/**
 * Compile a catalog plus vocabulary into a semantic model. Terms whose physical
 * binding cannot be resolved are kept with a binding error and reported in
 * `rejected`; the rest of the model compiles unchanged.
 */
export function compileModel(raw: unknown): CompiledGroundingModel {
  const document = parseGroundingDocument(raw);
  const tablesByName = new Map(document.tables.map((table) => [table.name, table] as const));
  const fields: CompiledGroundingField[] = [];
  const rejected: GroundingRejection[] = [];
  for (const term of document.terms) {
    let physical: GroundingPhysicalColumn | null = null;
    let bindingError: string | null = null;
    if (term.table !== null && term.column !== null) {
      const table = tablesByName.get(term.table);
      if (table === undefined) {
        bindingError = `table ${term.table} is not in the catalog`;
      } else {
        const column = table.columns.find((entry) => entry.name === term.column);
        if (column === undefined) {
          bindingError = `column ${term.table}.${term.column} is not in the catalog`;
        } else {
          physical = { table: term.table, column: term.column, columnType: column.type };
        }
      }
      if (bindingError !== null) {
        rejected.push({ code: 'E_MAPPING_UNKNOWN_TERM', subject: term.iri, detail: bindingError });
      }
    }
    fields.push({
      iri: term.iri,
      label: term.label,
      synonyms: term.synonyms,
      kind: term.kind,
      physical,
      bindingError,
    });
  }
  const relationships: GroundingRelationship[] = [];
  for (const table of document.tables) {
    for (const foreignKey of table.foreignKeys) {
      relationships.push({
        leftTable: table.name,
        leftColumns: foreignKey.columns,
        rightTable: foreignKey.refTable,
        rightColumns: foreignKey.refColumns,
      });
    }
  }
  return {
    name: document.name,
    sourceId: document.sourceId,
    datasets: document.tables,
    fields,
    relationships,
    metrics: document.metrics,
    entities: document.entities,
    rejected,
    catalogDigest: digestOf(document.tables),
    fingerprint: digestOf({
      name: document.name,
      sourceId: document.sourceId,
      tables: document.tables,
      terms: document.terms,
      metrics: document.metrics,
      entities: document.entities,
    }),
  };
}

/** Project a compiled model to the control-plane model view shape. */
export function modelView(compiled: CompiledGroundingModel): GroundingModelView {
  return {
    name: compiled.name,
    sourceId: compiled.sourceId,
    datasets: compiled.datasets.map((table) => ({
      table: table.name,
      location: table.location,
      primaryKey: table.primaryKey,
      columns: table.columns,
    })),
    fields: compiled.fields.map((field) => ({
      iri: field.iri,
      label: field.label,
      synonyms: field.synonyms,
      kind: field.kind,
      physical: field.physical,
    })),
    relationships: compiled.relationships,
    metrics: compiled.metrics,
  };
}

/**
 * Resolve a logical term IRI to its physical table and column. Unknown terms
 * fail with 404 and terms whose declared column disappeared fail with 422.
 */
export function resolveTerm(compiled: CompiledGroundingModel, iri: string): ResolvedGroundingTerm {
  const field = compiled.fields.find((entry) => entry.iri === iri);
  if (field === undefined) {
    throw new NovaError('E_ONTOLOGY_UNKNOWN_IRI', `term ${iri} is not declared in model ${compiled.name}`, {
      iri,
      model: compiled.name,
    });
  }
  if (field.physical === null && field.bindingError !== null) {
    throw new NovaError('E_MAPPING_UNKNOWN_TERM', field.bindingError, { iri: field.iri });
  }
  return {
    iri: field.iri,
    label: field.label,
    synonyms: field.synonyms,
    kind: field.kind,
    physical: field.physical,
    modelFingerprint: compiled.fingerprint,
  };
}

/**
 * Rebind dataset physical locations by longest matching prefix. Datasets whose
 * location matches no prefix are reported in `unbound` and kept unchanged;
 * logical IRIs, metrics and relationships are not touched.
 */
export function rebindDocument(document: GroundingDocument, prefixMap: unknown): RebindOutcome {
  if (!isRecord(prefixMap)) bad('prefixMap must be an object of non-empty prefixes');
  const entries: { readonly prefix: string; readonly replacement: string }[] = [];
  for (const [prefix, replacement] of Object.entries(prefixMap)) {
    if (prefix.length === 0) bad('prefixMap keys must be non-empty');
    entries.push({ prefix, replacement: requireText(replacement, `prefixMap.${prefix}`) });
  }
  if (entries.length === 0) bad('prefixMap must contain at least one prefix');
  entries.sort((left, right) => {
    if (left.prefix.length !== right.prefix.length) return right.prefix.length - left.prefix.length;
    return left.prefix < right.prefix ? -1 : 1;
  });
  const unbound: string[] = [];
  const tables = document.tables.map((table) => {
    const match = entries.find((entry) => table.location.startsWith(entry.prefix));
    if (match === undefined) {
      unbound.push(table.name);
      return table;
    }
    return {
      ...table,
      location: `${match.replacement}${table.location.slice(match.prefix.length)}`,
    };
  });
  return { document: { ...document, tables }, unbound };
}

function columnOverlap(left: readonly string[], right: readonly string[]): boolean {
  return left.some((column) => right.includes(column));
}

function classifyBridge(table: GroundingTableDefinition): BridgeVerdict {
  const foreignKeys = table.foreignKeys;
  const base = {
    table: table.name,
    links: foreignKeys.map((foreignKey) => foreignKey.refTable),
    provenance: 'foreign-keys' as const,
  };
  if (foreignKeys.length === 0) {
    return { ...base, verdict: 'not-a-bridge', reason: 'no-foreign-key', left: null, right: null };
  }
  const first = foreignKeys[0]!;
  if (foreignKeys.length === 1) {
    return {
      ...base,
      verdict: 'not-a-bridge',
      reason: 'single-foreign-key',
      left: first.refTable,
      right: null,
    };
  }
  const second = foreignKeys[1]!;
  if (foreignKeys.length > 2) {
    return {
      ...base,
      verdict: 'not-a-bridge',
      reason: 'three-or-more-foreign-keys',
      left: first.refTable,
      right: second.refTable,
    };
  }
  if (first.refTable === second.refTable) {
    return {
      ...base,
      verdict: 'not-a-bridge',
      reason: 'same-table-pair',
      left: first.refTable,
      right: second.refTable,
    };
  }
  if (columnOverlap(first.columns, second.columns)) {
    return {
      ...base,
      verdict: 'not-a-bridge',
      reason: 'foreign-keys-overlap',
      left: first.refTable,
      right: second.refTable,
    };
  }
  const union = new Set([...first.columns, ...second.columns]);
  const primaryKey = new Set(table.primaryKey);
  if (table.primaryKey.length === 1 && !union.has(table.primaryKey[0]!)) {
    return {
      ...base,
      verdict: 'not-a-bridge',
      reason: 'surrogate-primary-key',
      left: first.refTable,
      right: second.refTable,
    };
  }
  const covered =
    union.size === primaryKey.size && [...union].every((column) => primaryKey.has(column));
  if (covered) {
    return {
      ...base,
      verdict: 'bridge',
      reason: 'composite-key-of-two-foreign-keys',
      left: first.refTable,
      right: second.refTable,
    };
  }
  return {
    ...base,
    verdict: 'not-a-bridge',
    reason: 'composite-key-not-covered',
    left: first.refTable,
    right: second.refTable,
  };
}

/**
 * Classify every catalog table as a bridge table or not, each with a closed
 * reason code so join planning never mistakes a plain foreign key for a bridge.
 */
export function enumerateBridges(
  tables: readonly GroundingTableDefinition[],
): readonly BridgeVerdict[] {
  return tables.map(classifyBridge);
}
