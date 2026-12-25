import type {
  JsonValue,
  OntologyRecord,
  QueryAnchor,
  QueryEntailmentRegime,
  QueryResponse,
  StoredItem,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import { parseNTriples, type RdfTriple } from '../ontology/index.ts';
import {
  ASSESS_PROFILES,
  DEFAULT_REASONING_PROFILE,
  evaluateAssessment,
  evaluateOwlDirectQuery,
  resolveAssessmentProfile,
  resolveSparqlEntailment,
  type AssessProfile,
} from '../ontology/index.ts';
import {
  DEFAULT_SERVICE_PUSHDOWN_LIMITS,
  FEDERATED_INSTANT_BOUNDARY,
  collectSparqlDatasetClauses,
  collectSparqlServices,
  collectSparqlUpdateDatasetClauses,
  evaluateSparql,
  serializeTerm,
  serviceSliceKey,
  SPARQL_ALGEBRA_COVERAGE,
  type RdfTerm,
  type SparqlDataset,
  type SparqlDatasetSelection,
  type SparqlEvaluation,
  type SparqlRemoteSlice,
  type SparqlResult,
  type SparqlServicePushdownLimits,
  type SparqlServiceRequest,
  type SparqlServiceSeed,
} from '../ontology/index.ts';
import { assertJsonValue } from './tenancy.ts';

export const ALGEBRA_COVERAGE: readonly string[] = SPARQL_ALGEBRA_COVERAGE;
export const QUERY_LANGS: readonly string[] = ['sql', 'cypher', 'sparql', 'assess'];
const FRESHNESS: readonly string[] = ['LATEST', 'READ_YOUR_WRITES'];
const SCOPES: readonly string[] = ['GROUP', 'ALL_GROUPS'];
const CONSISTENCY_LEVELS: readonly string[] = ['EVENTUAL', 'STRONG', 'READ_YOUR_WRITES'];
const QUERY_BODY_KEYS: readonly string[] = [
  'lang',
  'text',
  'params',
  'tables',
  'select',
  'freshness',
  'manifestId',
  'scope',
  'nearest',
  'cursor',
  'limit',
  'maxPathSteps',
  'ruleSetId',
  'shapeId',
  'closureEpoch',
  'consistencyLevel',
  'profile',
  'entailment',
];
const FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_PATH_STEPS_LIMIT = 4096;

type ComparisonOp = '=' | '!=' | '<' | '<=' | '>' | '>=';

interface Predicate {
  readonly field: string;
  readonly op: ComparisonOp;
  readonly value: JsonValue;
}

interface VectorTextSpec {
  readonly field: string;
  readonly param: string;
  readonly limit: number | undefined;
}

interface QueryPlan {
  readonly table: string;
  readonly columns: readonly string[] | null;
  readonly aggregate: boolean;
  readonly predicates: readonly Predicate[];
  readonly limit: number | undefined;
  readonly operators: readonly string[];
  readonly vector: VectorTextSpec | undefined;
}

export interface QueryEnvironment {
  readonly lsn: number;
  readonly epoch: string;
  readonly defaultPageSize: number;
  readonly maxPageSize: number;
  readonly rowsOf: (table: string) => readonly StoredItem[];
  readonly hasManifest: (manifestId: string) => boolean;
  readonly ontologiesOf: (ruleSetId: string | undefined) => readonly RdfTriple[];
  readonly namedGraphsOf: (
    ruleSetId: string | undefined,
  ) => ReadonlyMap<string, readonly RdfTriple[]>;
  readonly ontologyOf: (
    ruleSetId: string,
  ) => { readonly record: OntologyRecord; readonly triples: readonly RdfTriple[] } | undefined;
}

export interface QueryExecution {
  readonly results: QueryResponse;
  readonly applied: number;
}

/** A variable SERVICE endpoint bound while probing a federated query. */
export interface ServiceEndpointBinding {
  readonly key: string;
  readonly iri: string;
}

/** Execution options supplied by the SERVICE federation orchestrator. */
export interface QueryExecuteOptions {
  readonly remote?: ReadonlyMap<string, SparqlRemoteSlice>;
  readonly collectServices?: SparqlServiceRequest[];
  /** When present, runs a deterministic discovery pass that reports bound endpoints. */
  readonly probeEndpoints?: ServiceEndpointBinding[];
  /** When present, runs a seed-discovery pass in which every SERVICE is the identity join. */
  readonly seedServices?: (
    key: string,
    seed: SparqlServiceSeed,
    endpointIri: string | null,
  ) => void;
  /**
   * Receives the term-level SPARQL result of the evaluated query. Callers that
   * run a discovery pass pass this only to the final evaluation.
   */
  readonly captureResult?: (result: SparqlResult) => void;
  /**
   * Protocol-level dataset selection. When set, the evaluation uses the
   * selected graph IRIs as its dataset and ignores query FROM clauses.
   */
  readonly dataset?: SparqlDatasetSelection;
  /**
   * Pre-resolved SPARQL dataset assembled from FROM / FROM NAMED clauses with
   * dereferenced remote graphs. Takes precedence over protocol selections.
   */
  readonly resolvedDataset?: SparqlDataset;
  /** Fetch anchors of remote graphs contributing to `resolvedDataset`. */
  readonly remoteGraphAnchors?: readonly QueryAnchor[];
  /** SERVICE pushdown chunking limits; defaults to 64 rows per chunk and 8 chunks. */
  readonly pushdown?: SparqlServicePushdownLimits;
  /**
   * Per-endpoint latency pressure in `[0, 1]` used to order joined SERVICE
   * clauses by estimated cost instead of slice cardinality alone.
   */
  readonly serviceRisk?: (endpointIri: string) => number | undefined;
}

function unsupported(message: string): never {
  throw new NovaError('E_SEMANTIC_UNSUPPORTED', message);
}

function itemId(item: StoredItem): string {
  return JSON.stringify([item.key.partitionKey, item.key.sortKey ?? null]);
}

function encodeQueryCursor(epoch: string, after: string): string {
  return Buffer.from(JSON.stringify({ v: 1, epoch, after }), 'utf8').toString('base64url');
}

function decodeQueryCursor(raw: string, epoch: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new NovaError('E_VALIDATION_FAILED', 'query cursor is malformed');
  }
  if (!isPlainObject(parsed) || parsed.v !== 1 || typeof parsed.after !== 'string') {
    throw new NovaError('E_VALIDATION_FAILED', 'query cursor is malformed');
  }
  if (parsed.epoch !== epoch) {
    throw new NovaError('E_EPOCH_FENCED', 'query cursor belongs to a fenced epoch');
  }
  return parsed.after;
}

function parseLimitValue(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw new NovaError('E_VALIDATION_FAILED', 'LIMIT must be a positive integer');
  }
  return value;
}

function parseLiteral(raw: string, params: Readonly<Record<string, JsonValue>> | undefined): JsonValue {
  if (raw.startsWith('$')) {
    const name = raw.slice(1);
    if (!/^(?:[A-Za-z_][A-Za-z0-9_]*|[1-9][0-9]*)$/.test(name)) unsupported(`invalid parameter reference ${raw}`);
    if (params === undefined || !(name in params)) {
      throw new NovaError('E_VALIDATION_FAILED', `unknown query parameter $${name}`);
    }
    return params[name]!;
  }
  if (raw === 'null') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  const quoted = /^'((?:[^']|'')*)'$/.exec(raw);
  if (quoted !== null) return quoted[1]!.replaceAll("''", "'");
  return unsupported(`unsupported literal ${raw}`);
}

function parsePredicates(
  text: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
): Predicate[] {
  const terms = text.split(/\s+AND\s+/i);
  return terms.map((term) => {
    const matched =
      /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]{0,63})\s*(!=|<=|>=|=|<|>)\s*([\s\S]+)$/.exec(
        term.trim(),
      );
    if (matched === null) unsupported(`unsupported predicate ${term.trim()}`);
    return {
      field: matched[1]!,
      op: matched[2] as ComparisonOp,
      value: parseLiteral(matched[3]!.trim(), params),
    };
  });
}

const SQL_HEAD = /^\s*SELECT\s+([\s\S]+?)\s+FROM\s+([A-Za-z][A-Za-z0-9_-]{0,63})([\s\S]*)$/i;

/** Table named by the leading SELECT ... FROM clause, shared with the SQL surface. */
export function sqlTableFor(text: string): string | null {
  const matched = SQL_HEAD.exec(text);
  return matched === null ? null : matched[2]!;
}

/** Projection names of the leading SELECT clause, or null for SELECT *. */
export function sqlColumnsFor(text: string): readonly string[] | null {
  const matched = SQL_HEAD.exec(text);
  if (matched === null) return null;
  const select = matched[1]!.trim();
  if (select === '*') return null;
  if (/^COUNT\s*\(\s*\*\s*\)$/i.test(select)) return ['count'];
  return select.split(',').map((part) => part.trim());
}

function parseSql(
  text: string,
  tables: readonly string[],
  params: Readonly<Record<string, JsonValue>> | undefined,
): QueryPlan {
  const head = SQL_HEAD.exec(text);
  if (head === null) unsupported('unsupported SQL statement');
  const selectPart = head[1]!.trim();
  const table = head[2]!;
  if (!tables.includes(table)) {
    throw new NovaError('E_VALIDATION_FAILED', `FROM table ${table} must be listed in tables`);
  }
  let columns: readonly string[] | null;
  let aggregate = false;
  if (selectPart === '*') {
    columns = null;
  } else if (/^COUNT\s*\(\s*\*\s*\)$/i.test(selectPart)) {
    columns = null;
    aggregate = true;
  } else {
    const names = selectPart.split(',').map((part) => part.trim());
    if (names.some((name) => !FIELD_PATTERN.test(name))) {
      unsupported(`unsupported SQL projection ${selectPart}`);
    }
    columns = names;
  }
  let rest = head[3]!.trim();
  let vector: VectorTextSpec | undefined;
  const orderIndex = rest.search(/\bORDER\s+BY\b/i);
  if (orderIndex >= 0) {
    const tail = rest.slice(orderIndex).trim();
    const vectorMatch =
      /^ORDER\s+BY\s+cosine\(\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*,\s*\$([A-Za-z0-9_]+)\s*\)\s+DESC(?:\s+LIMIT\s+(\d+))?\s*$/i.exec(
        tail,
      );
    if (vectorMatch === null) unsupported(`unsupported SQL clause ${tail}`);
    vector = {
      field: vectorMatch[1]!,
      param: vectorMatch[2]!,
      limit: vectorMatch[3] === undefined ? undefined : parseLimitValue(vectorMatch[3]),
    };
    rest = rest.slice(0, orderIndex).trim();
  }
  let predicates: Predicate[] = [];
  let limit: number | undefined;
  if (/^WHERE\b/i.test(rest)) {
    rest = rest.replace(/^WHERE\b/i, '').trim();
    const limitTail = /\s+LIMIT\s+(\d+)\s*$/i.exec(rest);
    let conditionText = rest;
    if (limitTail !== null) {
      limit = parseLimitValue(limitTail[1]!);
      conditionText = rest.slice(0, limitTail.index).trim();
    }
    predicates = parsePredicates(conditionText, params);
    rest = '';
  }
  if (rest.length > 0) {
    const limitOnly = /^LIMIT\s+(\d+)\s*$/i.exec(rest);
    if (limitOnly === null) unsupported(`unsupported SQL clause ${rest}`);
    limit = parseLimitValue(limitOnly[1]!);
  }
  const operators =
    vector === undefined
      ? ['SCAN', ...(predicates.length > 0 ? ['FILTER'] : []), ...(aggregate ? ['AGGREGATE'] : [])]
      : ['SCAN', 'VECTOR_SEARCH'];
  return { table, columns, aggregate, predicates, limit, operators, vector };
}

function parseCypher(
  text: string,
  tables: readonly string[],
  params: Readonly<Record<string, JsonValue>> | undefined,
): QueryPlan {
  const head = /^\s*MATCH\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)([\s\S]*)$/i.exec(text);
  if (head === null) unsupported('unsupported Cypher statement');
  const variable = head[1]!;
  const afterMatch = head[2]!;
  const ret = /\bRETURN\s+(\*|[A-Za-z_][A-Za-z0-9_]*)(?:\s+LIMIT\s+(\d+))?\s*$/i.exec(afterMatch);
  if (ret === null) unsupported('Cypher statement must end with RETURN');
  const returned = ret[1]!;
  if (returned !== '*' && returned !== variable) {
    throw new NovaError('E_VALIDATION_FAILED', `RETURN must name ${variable} or *`);
  }
  const beforeReturn = afterMatch.slice(0, ret.index).trim();
  let predicates: Predicate[] = [];
  if (beforeReturn.length > 0) {
    const where = /^WHERE\s+([\s\S]+)$/i.exec(beforeReturn);
    if (where === null) unsupported(`unsupported Cypher clause ${beforeReturn}`);
    predicates = parsePredicates(where[1]!, params);
  }
  const limit = ret[2] === undefined ? undefined : parseLimitValue(ret[2]);
  const operators = ['BGP', ...(predicates.length > 0 ? ['FILTER'] : [])];
  return { table: tables[0]!, columns: null, aggregate: false, predicates, limit, operators, vector: undefined };
}

function compareOrdering(actual: JsonValue | undefined, value: JsonValue, op: ComparisonOp): boolean {
  if (typeof actual !== 'number' && typeof actual !== 'string') return false;
  if (typeof value !== typeof actual) return false;
  const right = value as number | string;
  switch (op) {
    case '<':
      return actual < right;
    case '<=':
      return actual <= right;
    case '>':
      return actual > right;
    default:
      return actual >= right;
  }
}

function matchesPredicate(value: JsonValue, predicate: Predicate): boolean {
  const actual = isPlainObject(value) ? value[predicate.field] : undefined;
  if (predicate.op === '=') return actual === predicate.value;
  if (predicate.op === '!=') {
    return actual !== undefined && actual !== null && actual !== predicate.value;
  }
  return compareOrdering(actual, predicate.value, predicate.op);
}

function projectRow(value: JsonValue, columns: readonly string[] | null): JsonValue {
  if (columns === null) return value;
  const out: Record<string, JsonValue> = {};
  for (const column of columns) {
    out[column] = isPlainObject(value) && value[column] !== undefined ? value[column]! : null;
  }
  return out;
}

/**
 * Evaluate a validated query request against the single-node snapshot.
 * Anything outside the supported SQL/Cypher subset fails with a named 422,
 * never with a silent approximation.
 */
const NEAREST_KEYS: readonly string[] = ['field', 'vector', 'k', 'scoring'];
const NEAREST_SCORINGS: readonly string[] = ['cosine', 'l2', 'l2sq', 'dotproduct'];
const DEFAULT_NEAREST_K = 10;
const MAX_VECTOR_DIMENSION = 4096;
const DEFAULT_MAX_PATH_STEPS = 256;

interface NearestSpec {
  readonly field: string;
  readonly vector: readonly number[];
  readonly k: number;
  readonly scoring: 'cosine' | 'l2' | 'l2sq' | 'dotproduct';
}

interface VectorSearchSpec {
  readonly field: string;
  readonly vector: readonly number[];
  readonly scoring: 'cosine' | 'l2' | 'l2sq' | 'dotproduct';
}

interface PageResult {
  readonly rows: readonly JsonValue[];
  readonly total: number;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

function parseVectorValue(raw: unknown, label: string): number[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_VECTOR_DIMENSION) {
    throw new NovaError('E_VALIDATION_FAILED', `${label} must be a non-empty array of at most ${MAX_VECTOR_DIMENSION} numbers`);
  }
  const out: number[] = [];
  for (const value of raw) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new NovaError('E_VALIDATION_FAILED', `${label} must contain only finite numbers`);
    }
    out.push(value);
  }
  return out;
}

function parseNearest(raw: unknown): NearestSpec {
  if (!isPlainObject(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', 'nearest must be an object');
  }
  for (const key of Object.keys(raw)) {
    if (!NEAREST_KEYS.includes(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `nearest.${key} is not a supported field`);
    }
  }
  const field = raw.field;
  if (typeof field !== 'string' || !FIELD_PATTERN.test(field)) {
    throw new NovaError('E_VALIDATION_FAILED', 'nearest.field must be a column name');
  }
  const vector = parseVectorValue(raw.vector, 'nearest.vector');
  const k = raw.k === undefined ? DEFAULT_NEAREST_K : raw.k;
  if (typeof k !== 'number' || !Number.isInteger(k) || k < 1 || k > 10_000) {
    throw new NovaError('E_VALIDATION_FAILED', 'nearest.k must be an integer in [1, 10000]');
  }
  const scoring = raw.scoring === undefined ? 'cosine' : raw.scoring;
  if (typeof scoring !== 'string' || !NEAREST_SCORINGS.includes(scoring)) {
    throw new NovaError('E_VALIDATION_FAILED', `nearest.scoring must be one of ${NEAREST_SCORINGS.join(', ')}`);
  }
  return {
    field,
    vector,
    k,
    scoring: scoring as NearestSpec['scoring'],
  };
}

function parseSelectColumns(raw: unknown): readonly string[] | null {
  if (raw === undefined) return null;
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.some((name) => typeof name !== 'string' || !FIELD_PATTERN.test(name))
  ) {
    throw new NovaError('E_VALIDATION_FAILED', 'select must be a non-empty array of column names');
  }
  return raw as string[];
}

function similarity(left: readonly number[], right: readonly number[], scoring: VectorSearchSpec['scoring']): number {
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  let squared = 0;
  for (let index = 0; index < left.length; index += 1) {
    const x = left[index]!;
    const y = right[index]!;
    dot += x * y;
    normLeft += x * x;
    normRight += y * y;
    const diff = x - y;
    squared += diff * diff;
  }
  switch (scoring) {
    case 'cosine': {
      const denominator = Math.sqrt(normLeft) * Math.sqrt(normRight);
      return denominator === 0 ? 0 : dot / denominator;
    }
    case 'dotproduct':
      return dot;
    case 'l2sq':
      return -squared;
    default:
      return -Math.sqrt(squared);
  }
}

function vectorSearch(
  items: readonly StoredItem[],
  spec: VectorSearchSpec,
  columns: readonly string[] | null,
): JsonValue[] {
  const scored: { readonly item: StoredItem; readonly score: number }[] = [];
  for (const item of items) {
    if (!isPlainObject(item.value)) continue;
    const raw = item.value[spec.field];
    if (!Array.isArray(raw) || raw.length !== spec.vector.length) continue;
    const candidate: number[] = [];
    let valid = true;
    for (const value of raw) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        valid = false;
        break;
      }
      candidate.push(value);
    }
    if (!valid) continue;
    scored.push({ item, score: similarity(spec.vector, candidate, spec.scoring) });
  }
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    const leftId = itemId(left.item);
    const rightId = itemId(right.item);
    return leftId < rightId ? -1 : 1;
  });
  return scored.map((entry) => {
    const base = projectRow(entry.item.value, columns) as Record<string, JsonValue>;
    return { ...base, score: entry.score, match: 'EXACT', strategy: 'SCAN' };
  });
}

function parseIndexCursor(raw: string, epoch: string, total: number): number {
  const after = decodeQueryCursor(raw, epoch);
  if (!/^[0-9]+$/.test(after)) {
    throw new NovaError('E_VALIDATION_FAILED', 'query cursor is malformed');
  }
  const index = Number(after);
  if (index > total) {
    throw new NovaError('E_VALIDATION_FAILED', 'query cursor is malformed');
  }
  return index;
}

function paginateByIndex(
  rows: readonly JsonValue[],
  cursor: string | undefined,
  limit: number,
  env: QueryEnvironment,
): PageResult {
  const after = cursor === undefined ? 0 : parseIndexCursor(cursor, env.epoch, rows.length);
  const available = rows.slice(after);
  const page = available.slice(0, limit);
  const hasMore = available.length > page.length;
  return {
    rows: page,
    total: available.length,
    nextCursor: hasMore ? encodeQueryCursor(env.epoch, String(after + page.length)) : null,
    hasMore,
  };
}

function requireManifestExists(body: Record<string, unknown>, env: QueryEnvironment): string | undefined {
  const manifestId = body.manifestId as string | undefined;
  if (manifestId !== undefined && !env.hasManifest(manifestId)) {
    throw new NovaError('E_MANIFEST_NOT_FOUND', `manifest ${manifestId} does not exist`);
  }
  return manifestId;
}

function snapshotOf(body: Record<string, unknown>, manifestId: string | undefined): {
  readonly boundary: string[];
  readonly snapshot: QueryResponse['snapshot'];
} {
  const boundary: string[] = [];
  const scope = (body.scope as string | undefined) ?? 'GROUP';
  let snapshot: QueryResponse['snapshot'] = 'GROUP_SNAPSHOT';
  if (scope === 'ALL_GROUPS') {
    snapshot = 'NON_GLOBAL_SNAPSHOT';
    boundary.push('cross-group results carry per-group watermarks without a global snapshot');
  }
  if (manifestId !== undefined) snapshot = 'ARCHIVE_SNAPSHOT';
  return { boundary, snapshot };
}

function buildResponse(
  page: PageResult,
  operators: readonly string[],
  env: QueryEnvironment,
  manifestId: string | undefined,
  snapshot: QueryResponse['snapshot'],
  boundary: readonly string[],
): QueryExecution {
  const watermark = { groupId: '1', lsn: env.lsn, publishedWatermark: env.lsn };
  const results: QueryResponse = {
    rows: page.rows,
    total: page.total,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    offsetUsed: false,
    watermark,
    perGroupWatermark: [{ groupId: '1', lsn: env.lsn, ok: true }],
    operators,
    algebraCoverage: ALGEBRA_COVERAGE,
    federated: false,
    anchors: [],
    snapshot,
    manifestIds: manifestId === undefined ? [] : [manifestId],
    verdict: 'VERIFIED',
    boundary: { uncovered: boundary },
    degraded: false,
  };
  return { results, applied: env.lsn };
}

function executeVectorSql(
  body: Record<string, unknown>,
  env: QueryEnvironment,
  tables: readonly string[],
  text: string | undefined,
  params: Readonly<Record<string, JsonValue>> | undefined,
  nearest: NearestSpec | undefined,
  bodyLimit: number | undefined,
): QueryExecution {
  if (nearest !== undefined && text !== undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'text must be omitted when nearest is supplied');
  }
  const plan = nearest === undefined ? parseSql(text!, tables, params) : undefined;
  if (plan !== undefined && plan.aggregate) {
    throw new NovaError('E_SEMANTIC_UNSUPPORTED', 'vector ordering cannot be combined with aggregate projection');
  }
  let spec: VectorSearchSpec;
  let columns: readonly string[] | null;
  let requested: number;
  let source = env.rowsOf(tables[0]!);
  if (nearest !== undefined) {
    columns = parseSelectColumns(body.select) ?? null;
    spec = { field: nearest.field, vector: nearest.vector, scoring: nearest.scoring };
    requested = bodyLimit ?? nearest.k;
  } else {
    const vector = plan!.vector!;
    const rawParam = params === undefined ? undefined : params[vector.param];
    if (rawParam === undefined) {
      throw new NovaError('E_VALIDATION_FAILED', `unknown query parameter $${vector.param}`);
    }
    columns = parseSelectColumns(body.select) ?? plan!.columns;
    spec = { field: vector.field, vector: parseVectorValue(rawParam, `$${vector.param}`), scoring: 'cosine' };
    requested = bodyLimit ?? vector.limit ?? env.defaultPageSize;
    source = source.filter((item) =>
      plan!.predicates.every((predicate) => matchesPredicate(item.value, predicate)),
    );
  }
  if (requested > env.maxPageSize) {
    throw new NovaError('E_VALIDATION_FAILED', `limit must not exceed ${env.maxPageSize}`);
  }
  const manifestId = requireManifestExists(body, env);
  const { boundary, snapshot } = snapshotOf(body, manifestId);
  const allRows = vectorSearch(source, spec, columns);
  const page = paginateByIndex(allRows, body.cursor as string | undefined, requested, env);
  return buildResponse(page, ['SCAN', 'VECTOR_SEARCH'], env, manifestId, snapshot, boundary);
}

function ontologyGraphOf(
  graphs: ReadonlyMap<string, readonly RdfTriple[]>,
  iri: string,
): readonly RdfTriple[] {
  const graph = graphs.get(iri);
  if (graph === undefined) {
    throw new NovaError('E_NOT_FOUND', `named graph ${iri} is not present`, { graph: iri });
  }
  return graph;
}

function resolveDatasetOverride(
  selection: SparqlDatasetSelection | undefined,
  graphs: ReadonlyMap<string, readonly RdfTriple[]>,
): SparqlDataset | undefined {
  if (selection === undefined) return undefined;
  const defaultGraph: RdfTriple[] = [];
  for (const iri of selection.defaultGraphUris) {
    defaultGraph.push(...ontologyGraphOf(graphs, iri));
  }
  const namedGraphs = new Map<string, readonly RdfTriple[]>();
  for (const iri of selection.namedGraphUris) {
    namedGraphs.set(iri, ontologyGraphOf(graphs, iri));
  }
  return { defaultGraph, namedGraphs };
}

/** One FROM or FROM NAMED reference of a SPARQL query with local availability. */
export interface QueryDatasetReference {
  readonly iri: string;
  readonly named: boolean;
  /** Local named-graph triples; null when the graph is absent locally. */
  readonly local: readonly RdfTriple[] | null;
  /** True when the http(s) IRI is absent locally and must be dereferenced. */
  readonly dereference: boolean;
}

function isHttpIri(iri: string): boolean {
  return iri.startsWith('http://') || iri.startsWith('https://');
}

/**
 * Collect the FROM / FROM NAMED references of a SPARQL query body and classify
 * each as a local named graph, a missing graph or an http(s) resource to
 * dereference. Returns an empty list for non-SPARQL bodies and queries without
 * dataset clauses.
 */
export function collectQueryDatasetReferences(
  body: unknown,
  env: QueryEnvironment,
): readonly QueryDatasetReference[] {
  if (!isPlainObject(body) || body.lang !== 'sparql' || typeof body.text !== 'string') return [];
  const clauses = collectSparqlDatasetClauses(body.text);
  if (clauses.length === 0) return [];
  if (
    body.ruleSetId !== undefined &&
    (typeof body.ruleSetId !== 'string' || body.ruleSetId.length === 0)
  ) {
    throw new NovaError('E_VALIDATION_FAILED', 'ruleSetId must be a non-empty string');
  }
  const graphs = env.namedGraphsOf(body.ruleSetId as string | undefined);
  return clauses.map((clause) => {
    const local = graphs.get(clause.iri);
    return {
      iri: clause.iri,
      named: clause.named,
      local: local ?? null,
      dereference: local === undefined && isHttpIri(clause.iri),
    };
  });
}

/**
 * Collect the USING / USING NAMED references of a SPARQL Update request and
 * classify each as a local named graph, a missing graph or an http(s) resource
 * to dereference. A protocol-supplied USING dataset overrides update clauses,
 * so no reference is returned (and nothing is dereferenced) when it is present.
 */
export function collectUpdateDatasetReferences(
  text: string,
  protocolUsing: SparqlDatasetSelection | null,
  env: QueryEnvironment,
): readonly QueryDatasetReference[] {
  if (protocolUsing !== null) return [];
  const clauses = collectSparqlUpdateDatasetClauses(text);
  if (clauses.length === 0) return [];
  const graphs = env.namedGraphsOf(undefined);
  return clauses.map((clause) => {
    const local = graphs.get(clause.iri);
    return {
      iri: clause.iri,
      named: clause.named,
      local: local ?? null,
      dereference: local === undefined && isHttpIri(clause.iri),
    };
  });
}

/**
 * Assemble a SPARQL dataset from FROM / FROM NAMED references and the triples
 * fetched for every dereferenced reference. Local graphs win; missing non-HTTP
 * IRIs contribute no triples and do not create a named graph.
 */
export function assembleQueryDataset(
  references: readonly QueryDatasetReference[],
  remote: ReadonlyMap<string, readonly RdfTriple[]>,
): SparqlDataset {
  const defaultGraph: RdfTriple[] = [];
  const namedGraphs = new Map<string, readonly RdfTriple[]>();
  for (const reference of references) {
    const triples = reference.local ?? remote.get(reference.iri);
    if (triples === undefined) continue;
    if (reference.named) namedGraphs.set(reference.iri, triples);
    else defaultGraph.push(...triples);
  }
  return { defaultGraph, namedGraphs };
}

function entailmentServiceRefusal(text: string, entailment: QueryEntailmentRegime): void {
  if (collectSparqlServices(text).length > 0) {
    throw new NovaError(
      'E_SEMANTIC_UNSUPPORTED',
      `SERVICE clauses are not supported with entailment regime ${entailment}`,
      { feature: 'entailment-service' },
    );
  }
}

function entailmentClosure(
  triples: readonly RdfTriple[],
  entailment: QueryEntailmentRegime,
): readonly RdfTriple[] {
  return evaluateAssessment({
    ruleSetId: 'query',
    triples,
    assertions: [],
    profile: entailment === 'rdfs' ? 'rdfs' : 'owl2rl',
  }).closure;
}

function evaluateSparqlUnderEntailment(
  text: string,
  entailment: Exclude<QueryEntailmentRegime, 'none'>,
  env: QueryEnvironment,
  ruleSetId: string | undefined,
  maxPathSteps: number,
  options: QueryExecuteOptions | undefined,
): SparqlEvaluation {
  if (entailment === 'owl-direct' || entailment === 'owl-rdf-based') {
    if (options?.resolvedDataset !== undefined || options?.dataset !== undefined) {
      throw new NovaError(
        'E_SEMANTIC_UNSUPPORTED',
        `query datasets are not supported with entailment regime ${entailment}`,
        { feature: 'entailment-dataset' },
      );
    }
    const owl = evaluateOwlDirectQuery(text, env.ontologiesOf(ruleSetId), {
      regime: entailment,
      ...(options?.captureResult === undefined ? {} : { captureResult: options.captureResult }),
    });
    return {
      rows: owl.rows,
      operators: [
        'OWL_ENTAILMENT',
        entailment === 'owl-direct' ? 'OWL_DIRECT_SEMANTICS' : 'OWL_RDF_BASED_SEMANTICS',
      ],
      federated: false,
      anchors: [],
    };
  }
  const triples = entailmentClosure(env.ontologiesOf(ruleSetId), entailment);
  const namedGraphs = new Map<string, readonly RdfTriple[]>();
  for (const [iri, graph] of env.namedGraphsOf(ruleSetId)) {
    namedGraphs.set(iri, entailmentClosure(graph, entailment));
  }
  const resolved = options?.resolvedDataset;
  const closedResolved: SparqlDataset | undefined =
    resolved === undefined
      ? undefined
      : {
          defaultGraph: entailmentClosure(resolved.defaultGraph, entailment),
          namedGraphs: new Map(
            [...resolved.namedGraphs].map(([iri, graph]) => [iri, entailmentClosure(graph, entailment)]),
          ),
        };
  const dataset = closedResolved ?? resolveDatasetOverride(options?.dataset, namedGraphs);
  return evaluateSparql(text, triples, {
    maxPathSteps,
    namedGraphs,
    ...(dataset === undefined ? {} : { dataset }),
    ...(options?.captureResult === undefined ? {} : { captureResult: options.captureResult }),
  });
}

function executeSparqlQuery(
  body: Record<string, unknown>,
  env: QueryEnvironment,
  text: string | undefined,
  bodyLimit: number | undefined,
  options: QueryExecuteOptions | undefined,
): QueryExecution {
  if (body.params !== undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'params are not supported with lang sparql');
  }
  if (body.tables !== undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'tables are not accepted with lang sparql');
  }
  if (body.select !== undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'select is not supported with lang sparql');
  }
  if (body.shapeId !== undefined || body.closureEpoch !== undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'shapeId and closureEpoch are only accepted with lang assess');
  }
  if (text === undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'text is required');
  }
  let ruleSetId: string | undefined;
  if (body.ruleSetId !== undefined) {
    if (typeof body.ruleSetId !== 'string' || body.ruleSetId.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'ruleSetId must be a non-empty string');
    }
    ruleSetId = body.ruleSetId;
  }
  const manifestId = requireManifestExists(body, env);
  const { boundary, snapshot } = snapshotOf(body, manifestId);
  const entailment =
    body.entailment === undefined ? 'none' : resolveSparqlEntailment(body.entailment);
  if (entailment !== 'none') entailmentServiceRefusal(text, entailment);
  if (options?.collectServices !== undefined) {
    options.collectServices.push(...collectSparqlServices(text));
    return buildResponse(
      { rows: [], total: 0, nextCursor: null, hasMore: false },
      [],
      env,
      manifestId,
      snapshot,
      boundary,
    );
  }
  const maxPathSteps = body.maxPathSteps === undefined ? DEFAULT_MAX_PATH_STEPS : (body.maxPathSteps as number);
  const probe = options?.probeEndpoints;
  const namedGraphs = env.namedGraphsOf(ruleSetId);
  const dataset =
    options?.resolvedDataset ?? resolveDatasetOverride(options?.dataset, namedGraphs);
  const evaluation =
    entailment === 'none'
      ? evaluateSparql(text, env.ontologiesOf(ruleSetId), {
          maxPathSteps,
          namedGraphs,
          ...(dataset === undefined ? {} : { dataset }),
          ...(options?.remote === undefined ? {} : { remote: options.remote }),
          ...(probe === undefined
            ? {}
            : { probeServices: (key: string, iri: string) => probe.push({ key, iri }) }),
          ...(options?.seedServices === undefined ? {} : { seedServices: options.seedServices }),
          ...(options?.captureResult === undefined ? {} : { captureResult: options.captureResult }),
          ...(options?.pushdown === undefined ? {} : { pushdown: options.pushdown }),
          ...(options?.serviceRisk === undefined ? {} : { serviceRisk: options.serviceRisk }),
        })
      : evaluateSparqlUnderEntailment(
          text,
          entailment,
          env,
          ruleSetId,
          maxPathSteps,
          options,
        );
  const limit = bodyLimit ?? env.defaultPageSize;
  const page = paginateByIndex(evaluation.rows as readonly JsonValue[], body.cursor as string | undefined, limit, env);
  const base = buildResponse(page, evaluation.operators, env, manifestId, snapshot, boundary);
  const resulted: QueryExecution =
    entailment === 'none'
      ? base
      : { results: { ...base.results, entailmentRegime: entailment }, applied: base.applied };
  const graphAnchors = options?.remoteGraphAnchors ?? [];
  if (!evaluation.federated && graphAnchors.length === 0) return resulted;
  const results: QueryResponse = {
    ...resulted.results,
    federated: true,
    verdict: 'UNVERIFIED',
    anchors: [...graphAnchors, ...evaluation.anchors],
    boundary: {
      uncovered: [...resulted.results.boundary.uncovered, FEDERATED_INSTANT_BOUNDARY],
    },
  };
  return { results, applied: resulted.applied };
}

const ONTOLOGY_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ASSESS_BOUNDARY =
  'runtime assessment uses bounded rule saturation; OWL 2 DL entailment requires DL_CLASSIFY';

function executeAssessQuery(
  body: Record<string, unknown>,
  env: QueryEnvironment,
  bodyLimit: number | undefined,
): QueryExecution {
  if (body.params !== undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'params are not supported with lang assess');
  }
  if (body.tables !== undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'tables are not accepted with lang assess');
  }
  if (body.select !== undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'select is not supported with lang assess');
  }
  if (body.maxPathSteps !== undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'maxPathSteps is only supported with lang sparql');
  }
  const ruleSetId = body.ruleSetId;
  if (typeof ruleSetId !== 'string' || !ONTOLOGY_NAME_PATTERN.test(ruleSetId)) {
    throw new NovaError('E_VALIDATION_FAILED', 'ruleSetId must match [A-Za-z][A-Za-z0-9_-]{0,63}');
  }
  const shapeId = body.shapeId;
  if (shapeId !== undefined && (typeof shapeId !== 'string' || !ONTOLOGY_NAME_PATTERN.test(shapeId))) {
    throw new NovaError('E_VALIDATION_FAILED', 'shapeId must match [A-Za-z][A-Za-z0-9_-]{0,63}');
  }
  const closureEpoch = body.closureEpoch;
  if (
    closureEpoch !== undefined &&
    (typeof closureEpoch !== 'number' || !Number.isInteger(closureEpoch) || closureEpoch < 1)
  ) {
    throw new NovaError('E_VALIDATION_FAILED', 'closureEpoch must be a positive integer');
  }
  const requestedProfile = body.profile === undefined ? DEFAULT_REASONING_PROFILE : body.profile;
  if (
    typeof requestedProfile !== 'string' ||
    !(ASSESS_PROFILES as readonly string[]).includes(requestedProfile)
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `profile must be one of ${ASSESS_PROFILES.join(', ')}`,
    );
  }
  const profile = resolveAssessmentProfile(requestedProfile as AssessProfile, ruleSetId);
  const text = body.text;
  if (text !== undefined && (typeof text !== 'string' || text.length === 0)) {
    throw new NovaError('E_VALIDATION_FAILED', 'text must be a non-empty string when supplied');
  }
  const assertions = text === undefined ? [] : parseNTriples(text);
  const manifestId = requireManifestExists(body, env);
  const stored = env.ontologyOf(ruleSetId);
  if (stored === undefined) {
    throw new NovaError('E_NOT_FOUND', `rule set ${ruleSetId} does not exist`);
  }
  if (closureEpoch !== undefined && closureEpoch !== stored.record.closureEpoch) {
    throw new NovaError('E_STALE_RULESET', `closureEpoch ${closureEpoch} is stale`, {
      ruleSetId,
      publishedClosureEpoch: stored.record.closureEpoch,
    });
  }
  const effectiveShapeId = shapeId ?? stored.record.shapeId;
  const { boundary, snapshot } = snapshotOf(body, manifestId);
  boundary.push(ASSESS_BOUNDARY);
  const assessment = evaluateAssessment({
    ruleSetId,
    triples: stored.triples,
    assertions,
    profile,
    ...(effectiveShapeId === undefined ? {} : { shapeId: effectiveShapeId }),
  });
  const rows: JsonValue[] = assessment.violations.map((violation) => ({
    shapeId: violation.shapeId,
    focusNode: violation.focusNode,
    path: violation.path,
    constraint: violation.constraint,
    expected: violation.expected,
    actual: violation.actual,
  }));
  const limit = bodyLimit ?? env.defaultPageSize;
  const page = paginateByIndex(rows, body.cursor as string | undefined, limit, env);
  const operators = [
    'ONTOLOGY_CLOSURE',
    'DISJOINT_CHECK',
    ...(effectiveShapeId === undefined ? [] : ['SHAPE_VALIDATE']),
  ];
  const base = buildResponse(page, operators, env, manifestId, snapshot, boundary);
  const results: QueryResponse = {
    ...base.results,
    conforms: assessment.conforms,
    ruleSetId,
    ...(effectiveShapeId === undefined ? {} : { shapeId: effectiveShapeId }),
    closureEpoch: stored.record.closureEpoch,
    closureDigest: assessment.closureDigest,
    reasoningProfile: assessment.reasoningProfile,
  };
  return { results, applied: base.applied };
}

/**
 * Evaluate a validated query request against the single-node snapshot.
 * Anything outside the supported subset fails with a named error, never
 * with a silent approximation.
 */
export function executeQuery(
  body: unknown,
  env: QueryEnvironment,
  options?: QueryExecuteOptions,
): QueryExecution {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (!QUERY_BODY_KEYS.includes(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
    }
  }
  const lang = body.lang;
  if (typeof lang !== 'string' || !QUERY_LANGS.includes(lang)) {
    throw new NovaError('E_VALIDATION_FAILED', `lang must be one of ${QUERY_LANGS.join(', ')}`);
  }
  if (body.entailment !== undefined && lang !== 'sparql') {
    throw new NovaError('E_VALIDATION_FAILED', 'entailment is only supported with lang sparql');
  }
  if (body.freshness !== undefined && !FRESHNESS.includes(String(body.freshness))) {
    throw new NovaError('E_VALIDATION_FAILED', `freshness must be one of ${FRESHNESS.join(', ')}`);
  }
  if (body.scope !== undefined && !SCOPES.includes(String(body.scope))) {
    throw new NovaError('E_VALIDATION_FAILED', `scope must be one of ${SCOPES.join(', ')}`);
  }
  if (
    body.consistencyLevel !== undefined &&
    !CONSISTENCY_LEVELS.includes(String(body.consistencyLevel))
  ) {
    throw new NovaError('E_VALIDATION_FAILED', `consistencyLevel must be one of ${CONSISTENCY_LEVELS.join(', ')}`);
  }
  if (
    body.maxPathSteps !== undefined &&
    (typeof body.maxPathSteps !== 'number' ||
      !Number.isInteger(body.maxPathSteps) ||
      body.maxPathSteps < 1 ||
      body.maxPathSteps > MAX_PATH_STEPS_LIMIT)
  ) {
    throw new NovaError('E_VALIDATION_FAILED', `maxPathSteps must be an integer in [1, ${MAX_PATH_STEPS_LIMIT}]`);
  }
  if (body.manifestId !== undefined && (typeof body.manifestId !== 'string' || body.manifestId.length === 0)) {
    throw new NovaError('E_VALIDATION_FAILED', 'manifestId must be a non-empty string');
  }
  let limit: number | undefined;
  if (body.limit !== undefined) {
    if (
      typeof body.limit !== 'number' ||
      !Number.isInteger(body.limit) ||
      body.limit < 1 ||
      body.limit > env.maxPageSize
    ) {
      throw new NovaError('E_VALIDATION_FAILED', `limit must be an integer in [1, ${env.maxPageSize}]`);
    }
    limit = body.limit;
  }
  if (body.cursor !== undefined && (typeof body.cursor !== 'string' || body.cursor.length === 0)) {
    throw new NovaError('E_VALIDATION_FAILED', 'cursor must be a non-empty string');
  }
  if (body.params !== undefined) {
    if (!isPlainObject(body.params)) {
      throw new NovaError('E_VALIDATION_FAILED', 'params must be an object');
    }
    for (const [name, value] of Object.entries(body.params)) {
      assertJsonValue(value, `params.${name}`);
    }
  }
  const params = body.params as Record<string, JsonValue> | undefined;
  if (body.nearest !== undefined && lang !== 'sql') {
    throw new NovaError('E_VALIDATION_FAILED', 'nearest is only supported with lang sql');
  }
  const nearest = body.nearest === undefined ? undefined : parseNearest(body.nearest);
  if (lang === 'sparql') {
    return executeSparqlQuery(body, env, body.text as string | undefined, limit, options);
  }
  if (lang === 'assess') {
    return executeAssessQuery(body, env, limit);
  }
  const tables = body.tables;
  if (!Array.isArray(tables) || tables.length === 0 || tables.some((table) => typeof table !== 'string' || table.length === 0)) {
    throw new NovaError('E_VALIDATION_FAILED', 'tables must be a non-empty array of table names');
  }
  let text: string | undefined;
  if (body.text !== undefined) {
    if (typeof body.text !== 'string' || body.text.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'text is required');
    }
    text = body.text;
  }
  const orderedVector = text !== undefined && /ORDER\s+BY\s+cosine/i.test(text);
  if (lang === 'sql' && (nearest !== undefined || orderedVector)) {
    return executeVectorSql(body, env, tables as string[], text, params, nearest, limit);
  }
  if (text === undefined) {
    throw new NovaError('E_VALIDATION_FAILED', 'text is required');
  }
  const plan = lang === 'sql' ? parseSql(text, tables as string[], params) : parseCypher(text, tables as string[], params);
  const columns = parseSelectColumns(body.select) ?? plan.columns;
  const manifestId = requireManifestExists(body, env);
  const { boundary, snapshot } = snapshotOf(body, manifestId);
  const source = env.rowsOf(plan.table);
  const matched = source.filter((item) =>
    plan.predicates.every((predicate) => matchesPredicate(item.value, predicate)),
  );
  let effectiveLimit: number;
  if (limit !== undefined) {
    effectiveLimit = limit;
  } else if (plan.limit !== undefined) {
    if (plan.limit > env.maxPageSize) {
      throw new NovaError('E_VALIDATION_FAILED', `LIMIT must not exceed ${env.maxPageSize}`);
    }
    effectiveLimit = plan.limit;
  } else {
    effectiveLimit = env.defaultPageSize;
  }
  let rows: JsonValue[];
  let total: number;
  let nextCursor: string | null = null;
  let hasMore = false;
  if (plan.aggregate) {
    rows = [{ count: matched.length }];
    total = matched.length;
  } else {
    const after = body.cursor === undefined ? null : decodeQueryCursor(body.cursor as string, env.epoch);
    const available = after === null ? matched : matched.filter((item) => itemId(item) > after);
    total = available.length;
    const page = available.slice(0, effectiveLimit);
    hasMore = available.length > page.length;
    if (hasMore) {
      nextCursor = encodeQueryCursor(env.epoch, itemId(page.at(-1)!));
    }
    rows = page.map((item) => projectRow(item.value, columns));
  }
  return buildResponse(
    { rows, total, nextCursor, hasMore },
    plan.operators,
    env,
    manifestId,
    snapshot,
    boundary,
  );
}

/**
 * Run a deterministic discovery pass over a federated SPARQL request and return
 * every endpoint bound to a variable SERVICE clause. Constant endpoints are not
 * reported. The returned list may repeat an endpoint; callers deduplicate.
 */
export function probeQueryServices(
  body: unknown,
  env: QueryEnvironment,
  remote?: ReadonlyMap<string, SparqlRemoteSlice>,
  options?: QueryExecuteOptions,
): readonly ServiceEndpointBinding[] {
  const endpoints: ServiceEndpointBinding[] = [];
  if (!isPlainObject(body) || body.lang !== 'sparql' || typeof body.text !== 'string') {
    return endpoints;
  }
  executeQuery(body, env, {
    ...options,
    ...(remote === undefined ? {} : { remote }),
    probeEndpoints: endpoints,
  });
  return endpoints;
}

function seedRowKey(row: readonly RdfTerm[]): string {
  return row.map((term) => serializeTerm(term)).join('\u0000');
}

/**
 * Run a deterministic seed-discovery pass and return, per SERVICE slice (the
 * request key for constant endpoints, request key plus bound endpoint IRI for
 * variable endpoints), the distinct left-hand tuples that can be pushed into the
 * remote request. A slice whose observed variable sets disagree across
 * evaluations, or whose distinct tuple union exceeds `maxRows * maxChunks`
 * (default 512), is omitted. Larger sets below that cap are split into chunk
 * requests later.
 */
export function collectQueryServiceSeeds(
  body: unknown,
  env: QueryEnvironment,
  options?: QueryExecuteOptions,
): ReadonlyMap<string, SparqlServiceSeed> {
  const collected = new Map<string, SparqlServiceSeed | null>();
  if (!isPlainObject(body) || body.lang !== 'sparql' || typeof body.text !== 'string') return new Map();
  const limits = options?.pushdown ?? DEFAULT_SERVICE_PUSHDOWN_LIMITS;
  const maxSeedRows = limits.maxRows * limits.maxChunks;
  executeQuery(body, env, {
    ...options,
    seedServices: (key, seed, endpointIri) => {
      const sliceKey = serviceSliceKey(key, endpointIri);
      const previous = collected.get(sliceKey);
      if (previous === undefined) {
        collected.set(sliceKey, seed);
        return;
      }
      if (previous === null) return;
      if (
        previous.variables.length !== seed.variables.length ||
        previous.variables.some((name, index) => name !== seed.variables[index])
      ) {
        collected.set(sliceKey, null);
        return;
      }
      const seen = new Set(previous.rows.map(seedRowKey));
      const rows = [...previous.rows];
      for (const row of seed.rows) {
        const rowKey = seedRowKey(row);
        if (seen.has(rowKey)) continue;
        if (rows.length >= maxSeedRows) {
          collected.set(sliceKey, null);
          return;
        }
        seen.add(rowKey);
        rows.push(row);
      }
      collected.set(sliceKey, { variables: previous.variables, rows });
    },
  });
  const seeds = new Map<string, SparqlServiceSeed>();
  for (const [key, seed] of collected) if (seed !== null) seeds.set(key, seed);
  return seeds;
}

/**
 * Validate a query request exactly as execution would and return the SERVICE
 * endpoints that must be fetched before evaluation. Returns an empty list for
 * non-SPARQL requests and for SPARQL queries without SERVICE clauses.
 */
export function inspectQueryServices(
  body: unknown,
  env: QueryEnvironment,
): readonly SparqlServiceRequest[] {
  if (!isPlainObject(body) || body.lang !== 'sparql' || typeof body.text !== 'string') return [];
  const collected: SparqlServiceRequest[] = [];
  executeQuery(body, env, { collectServices: collected });
  return collected;
}
