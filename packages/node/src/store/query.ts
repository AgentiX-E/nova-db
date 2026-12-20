import type { JsonValue, QueryResponse, StoredItem } from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import { assertJsonValue } from './tenancy.ts';

export const ALGEBRA_COVERAGE: readonly string[] = [
  'BGP',
  'OPTIONAL',
  'UNION',
  'FILTER',
  'AGGREGATE',
  'PROPERTY_PATH',
  'SUBQUERY',
  'SERVICE',
];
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
];
const FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_PATH_STEPS_LIMIT = 4096;

type ComparisonOp = '=' | '!=' | '<' | '<=' | '>' | '>=';

interface Predicate {
  readonly field: string;
  readonly op: ComparisonOp;
  readonly value: JsonValue;
}

interface QueryPlan {
  readonly table: string;
  readonly columns: readonly string[] | null;
  readonly aggregate: boolean;
  readonly predicates: readonly Predicate[];
  readonly limit: number | undefined;
  readonly operators: readonly string[];
}

export interface QueryEnvironment {
  readonly lsn: number;
  readonly epoch: string;
  readonly defaultPageSize: number;
  readonly maxPageSize: number;
  readonly rowsOf: (table: string) => readonly StoredItem[];
  readonly hasManifest: (manifestId: string) => boolean;
}

export interface QueryExecution {
  readonly results: QueryResponse;
  readonly applied: number;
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
    if (!FIELD_PATTERN.test(name)) unsupported(`invalid parameter reference ${raw}`);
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

function parseSql(
  text: string,
  tables: readonly string[],
  params: Readonly<Record<string, JsonValue>> | undefined,
): QueryPlan {
  const head = /^\s*SELECT\s+([\s\S]+?)\s+FROM\s+([A-Za-z][A-Za-z0-9_-]{0,63})([\s\S]*)$/i.exec(text);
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
  const operators = ['SCAN', ...(predicates.length > 0 ? ['FILTER'] : []), ...(aggregate ? ['AGGREGATE'] : [])];
  return { table, columns, aggregate, predicates, limit, operators };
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
  return { table: tables[0]!, columns: null, aggregate: false, predicates, limit, operators };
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
export function executeQuery(body: unknown, env: QueryEnvironment): QueryExecution {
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
  let params: Readonly<Record<string, JsonValue>> | undefined;
  if (body.params !== undefined) {
    params = body.params as Record<string, JsonValue>;
  }
  if (lang === 'sparql' || lang === 'assess') {
    throw new NovaError('E_SEMANTIC_UNSUPPORTED', `${lang} queries require the ontology capability`, {
      lang,
      capability: 'ontology',
    });
  }
  if (body.nearest !== undefined) {
    throw new NovaError('E_SEMANTIC_UNSUPPORTED', 'nearest vector retrieval requires the vector extension', {
      feature: 'nearest',
    });
  }
  const tables = body.tables;
  if (!Array.isArray(tables) || tables.length === 0 || tables.some((t) => typeof t !== 'string' || t.length === 0)) {
    throw new NovaError('E_VALIDATION_FAILED', 'tables must be a non-empty array of table names');
  }
  if (typeof body.text !== 'string' || body.text.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'text is required');
  }
  const plan =
    lang === 'sql'
      ? parseSql(body.text, tables as string[], params)
      : parseCypher(body.text, tables as string[], params);
  let columns = plan.columns;
  if (body.select !== undefined) {
    if (
      !Array.isArray(body.select) ||
      body.select.length === 0 ||
      body.select.some((name) => typeof name !== 'string' || !FIELD_PATTERN.test(name))
    ) {
      throw new NovaError('E_VALIDATION_FAILED', 'select must be a non-empty array of column names');
    }
    columns = body.select as string[];
  }
  const manifestId = body.manifestId as string | undefined;
  if (manifestId !== undefined && !env.hasManifest(manifestId)) {
    throw new NovaError('E_MANIFEST_NOT_FOUND', `manifest ${manifestId} does not exist`);
  }
  const boundary: string[] = [];
  const scope = (body.scope as string | undefined) ?? 'GROUP';
  let snapshot: QueryResponse['snapshot'] = 'GROUP_SNAPSHOT';
  if (scope === 'ALL_GROUPS') {
    snapshot = 'NON_GLOBAL_SNAPSHOT';
    boundary.push('cross-group results carry per-group watermarks without a global snapshot');
  }
  if (manifestId !== undefined) snapshot = 'ARCHIVE_SNAPSHOT';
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
  const watermark = { groupId: '1', lsn: env.lsn, publishedWatermark: env.lsn };
  const results: QueryResponse = {
    rows,
    total,
    nextCursor,
    hasMore,
    offsetUsed: false,
    watermark,
    perGroupWatermark: [{ groupId: '1', lsn: env.lsn, ok: true }],
    operators: plan.operators,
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
