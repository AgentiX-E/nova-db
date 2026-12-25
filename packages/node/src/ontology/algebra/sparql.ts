import { createHash, randomUUID } from 'node:crypto';
import type { JsonValue, QueryAnchor, QueryEntailmentRegime } from '@agentix-e/novadb-specs';
import { NovaError, type NovaErrorCode } from '../../errors.ts';
import {
  RDF_TYPE_IRI,
  XSD_NAMESPACE,
  compareTerms,
  integerTerm,
  normalizeTriples,
  numericValue,
  serializeTerm,
  serializeTriple,
  termEquals,
  termToJson,
  type RdfBnode,
  type RdfIri,
  type RdfLiteral,
  type RdfTerm,
  type RdfTriple,
} from '../semantics/ontology.ts';
import { evaluateAssessment } from '../reasoning/reasoning.ts';

/** Full-closure SPARQL algebra operator list echoed by every query response. */
export const SPARQL_ALGEBRA_COVERAGE: readonly string[] = [
  'BGP',
  'OPTIONAL',
  'UNION',
  'FILTER',
  'BIND',
  'VALUES',
  'MINUS',
  'AGGREGATE',
  'PROPERTY_PATH',
  'INVERSE_PATH',
  'NEGATED_PROPERTY_SET',
  'SUBQUERY',
  'SERVICE',
  'DISTINCT',
  'ORDER_BY',
  'SLICE',
  'ASK',
  'EXPRESSION_PROJECTION',
  'HAVING',
  'AGGREGATE_DISTINCT',
  'GROUP_CONCAT',
  'SAMPLE',
  'GROUP_EXPRESSION',
  'BASE',
  'DATASET',
  'GRAPH',
  'CONSTRUCT',
  'DESCRIBE',
];

/**
 * Entailment regimes accepted by the query faces. `none` is simple graph
 * matching, `rdfs` and `rl` materialize the RDFS / OWL 2 RL closure, and
 * `owl-direct` / `owl-rdf-based` evaluate the flat SPARQL-DL fragment with the
 * query-time completion-graph tableau.
 */
export const SPARQL_ENTAILMENT_REGIMES: readonly QueryEntailmentRegime[] = [
  'none',
  'rdfs',
  'rl',
  'owl-direct',
  'owl-rdf-based',
];

/** Parse and validate an entailment regime name accepted by the query faces. */
export function resolveSparqlEntailment(raw: unknown): QueryEntailmentRegime {
  if (
    typeof raw !== 'string' ||
    !(SPARQL_ENTAILMENT_REGIMES as readonly string[]).includes(raw)
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `entailment must be one of ${SPARQL_ENTAILMENT_REGIMES.join(', ')}`,
    );
  }
  return raw as QueryEntailmentRegime;
}

/** Maximum distinct path nodes visited before the poison-graph guard trips. */
export const SPARQL_MAX_PATH_NODES = 1024;

/** Boundary note attached to every federated result. */
export const FEDERATED_INSTANT_BOUNDARY =
  'federated live results are not guaranteed to be at the same instant as local business rows and are excluded from cross-DC sums and fan-out';

const RDF_FIRST_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#first';
const RDF_REST_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#rest';
const RDF_NIL_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#nil';

const WRITE_KEYWORDS: ReadonlySet<string> = new Set([
  'INSERT',
  'DELETE',
  'LOAD',
  'CLEAR',
  'CREATE',
  'DROP',
  'COPY',
  'MOVE',
  'ADD',
  'WITH',
]);
const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set([
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'GROUP_CONCAT',
  'SAMPLE',
]);
const BUILTIN_ARITY: ReadonlyMap<string, readonly [number, number]> = new Map([
  ['STRDT', [2, 2]],
  ['STRLANG', [2, 2]],
  ['STRSTARTS', [2, 2]],
  ['STRENDS', [2, 2]],
  ['CONTAINS', [2, 2]],
  ['STRBEFORE', [2, 2]],
  ['STRAFTER', [2, 2]],
  ['SUBSTR', [2, 3]],
  ['REPLACE', [3, 4]],
  ['ENCODE_FOR_URI', [1, 1]],
  ['LANGMATCHES', [2, 2]],
  ['SAMETERM', [2, 2]],
  ['ISNUMERIC', [1, 1]],
  ['ABS', [1, 1]],
  ['CEIL', [1, 1]],
  ['FLOOR', [1, 1]],
  ['ROUND', [1, 1]],
  ['MD5', [1, 1]],
  ['SHA1', [1, 1]],
  ['SHA256', [1, 1]],
  ['SHA384', [1, 1]],
  ['SHA512', [1, 1]],
  ['YEAR', [1, 1]],
  ['MONTH', [1, 1]],
  ['DAY', [1, 1]],
  ['HOURS', [1, 1]],
  ['MINUTES', [1, 1]],
  ['SECONDS', [1, 1]],
  ['TIMEZONE', [1, 1]],
  ['TZ', [1, 1]],
  ['NOW', [0, 0]],
  ['RAND', [0, 0]],
  ['UUID', [0, 0]],
  ['STRUUID', [0, 0]],
  ['IRI', [1, 1]],
  ['URI', [1, 1]],
  ['BNODE', [0, 1]],
]);
const COMPARE_OPERATORS: ReadonlySet<string> = new Set(['=', '!=', '<', '<=', '>', '>=']);

type TokenKind = 'var' | 'iri' | 'pname' | 'string' | 'number' | 'word' | 'lang' | 'blank' | 'punct' | 'eof';

interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly pos: number;
}

type ComparisonOp = '=' | '!=' | '<' | '<=' | '>' | '>=';

interface VarTerm {
  readonly kind: 'var';
  readonly name: string;
}

type SubjectTerm = VarTerm | RdfIri | RdfBnode;
type ObjectTerm = VarTerm | RdfTerm;
type ExprTerm =
  | { readonly kind: 'var'; readonly name: string }
  | { readonly kind: 'const'; readonly term: RdfTerm };

interface PathIri {
  readonly kind: 'iri';
  readonly iri: string;
}
interface PathReverseIri {
  readonly kind: 'reverse-iri';
  readonly iri: string;
}
interface PathNegated {
  readonly kind: 'negated';
  readonly forward: readonly string[];
  readonly reverse: readonly string[];
}
interface PathVar {
  readonly kind: 'var';
  readonly name: string;
}
interface PathSeq {
  readonly kind: 'seq';
  readonly items: readonly ComplexPath[];
}
interface PathAlt {
  readonly kind: 'alt';
  readonly items: readonly ComplexPath[];
}
interface PathMod {
  readonly kind: 'mod';
  readonly mod: '+' | '*' | '?';
  readonly inner: ComplexPath;
}
type ComplexPath = PathIri | PathReverseIri | PathNegated | PathSeq | PathAlt | PathMod;
type PathExpr = ComplexPath | PathVar;

type BuiltinName =
  | 'STRDT'
  | 'STRLANG'
  | 'STRSTARTS'
  | 'STRENDS'
  | 'CONTAINS'
  | 'STRBEFORE'
  | 'STRAFTER'
  | 'SUBSTR'
  | 'REPLACE'
  | 'ENCODE_FOR_URI'
  | 'LANGMATCHES'
  | 'SAMETERM'
  | 'ISNUMERIC'
  | 'ABS'
  | 'CEIL'
  | 'FLOOR'
  | 'ROUND'
  | 'MD5'
  | 'SHA1'
  | 'SHA256'
  | 'SHA384'
  | 'SHA512'
  | 'YEAR'
  | 'MONTH'
  | 'DAY'
  | 'HOURS'
  | 'MINUTES'
  | 'SECONDS'
  | 'TIMEZONE'
  | 'TZ'
  | 'NOW'
  | 'RAND'
  | 'UUID'
  | 'STRUUID'
  | 'IRI'
  | 'URI'
  | 'BNODE';

type AggregateFn = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'GROUP_CONCAT' | 'SAMPLE';

interface AggregateCall {
  readonly fn: AggregateFn;
  readonly arg: ValueExpr | '*';
  readonly distinct: boolean;
  readonly separator: string | null;
}

type ValueExpr =
  | { readonly kind: 'term'; readonly term: ExprTerm }
  | { readonly kind: 'or'; readonly left: ValueExpr; readonly right: ValueExpr }
  | { readonly kind: 'and'; readonly left: ValueExpr; readonly right: ValueExpr }
  | { readonly kind: 'not'; readonly expr: ValueExpr }
  | { readonly kind: 'compare'; readonly op: ComparisonOp; readonly left: ValueExpr; readonly right: ValueExpr }
  | { readonly kind: 'bound'; readonly name: string }
  | { readonly kind: 'regex'; readonly expr: ValueExpr; readonly pattern: string; readonly flags: string }
  | {
      readonly kind: 'arith';
      readonly op: '+' | '-' | '*' | '/';
      readonly left: ValueExpr;
      readonly right: ValueExpr;
    }
  | { readonly kind: 'neg'; readonly expr: ValueExpr }
  | { readonly kind: 'plus'; readonly expr: ValueExpr }
  | { readonly kind: 'str' | 'lang' | 'datatype' | 'strlen' | 'ucase' | 'lcase'; readonly expr: ValueExpr }
  | { readonly kind: 'concat'; readonly args: readonly ValueExpr[] }
  | { readonly kind: 'if'; readonly cond: ValueExpr; readonly then: ValueExpr; readonly otherwise: ValueExpr }
  | { readonly kind: 'coalesce'; readonly args: readonly ValueExpr[] }
  | { readonly kind: 'is-iri' | 'is-literal'; readonly expr: ValueExpr }
  | { readonly kind: 'in'; readonly expr: ValueExpr; readonly args: readonly ValueExpr[]; readonly negated: boolean }
  | { readonly kind: 'exists'; readonly group: PatternGroup; readonly negated: boolean }
  | { readonly kind: 'builtin'; readonly name: BuiltinName; readonly args: readonly ValueExpr[] }
  | { readonly kind: 'call'; readonly iri: string; readonly args: readonly ValueExpr[] }
  | ({ readonly kind: 'agg' } & AggregateCall);

type GroupElement =
  | { readonly kind: 'triple'; readonly subject: SubjectTerm; readonly path: PathExpr; readonly object: ObjectTerm }
  | { readonly kind: 'filter'; readonly expr: ValueExpr }
  | { readonly kind: 'bind'; readonly expr: ValueExpr; readonly name: string }
  | ValuesElement
  | { readonly kind: 'minus'; readonly group: PatternGroup }
  | { readonly kind: 'optional'; readonly group: PatternGroup }
  | { readonly kind: 'union'; readonly branches: readonly PatternGroup[] }
  | { readonly kind: 'group'; readonly group: PatternGroup }
  | { readonly kind: 'subquery'; readonly query: SelectQuery }
  | {
      readonly kind: 'graph';
      readonly name: { readonly kind: 'iri'; readonly iri: string } | { readonly kind: 'var'; readonly name: string };
      readonly silent: boolean;
      readonly group: PatternGroup;
    }
  | {
      readonly kind: 'service';
      readonly key: string;
      readonly iri: string | null;
      readonly variable: string | null;
      readonly silent: boolean;
      readonly scope: PatternGroup;
    };

interface PatternGroup {
  readonly elements: readonly GroupElement[];
}

type ProjectionItem =
  | { readonly kind: 'var'; readonly name: string }
  | { readonly kind: 'expr'; readonly expr: ValueExpr; readonly alias: string };

type GroupKey =
  | { readonly kind: 'var'; readonly name: string }
  | { readonly kind: 'expr'; readonly expr: ValueExpr; readonly alias: string | null };

interface OrderCondition {
  readonly expr: ValueExpr;
  readonly descending: boolean;
}

interface ValuesElement {
  readonly kind: 'values';
  readonly variables: readonly string[];
  readonly rows: readonly (readonly (RdfTerm | null)[])[];
}

/** Dataset clause of a SPARQL query: one FROM or FROM NAMED reference. */
export interface DatasetClause {
  readonly named: boolean;
  readonly iri: string;
}

/** Parse a SPARQL query and return its FROM / FROM NAMED clauses in source order. */
export function collectSparqlDatasetClauses(text: string): readonly DatasetClause[] {
  const parsed = parseQuery(text).parsed;
  if (parsed.kind === 'ask') return parsed.dataset;
  return parsed.query.dataset;
}

/** Slot in a flat rule-entailment triple pattern: variable or concrete term. */
export type SparqlDlSlot =
  | { readonly kind: 'var'; readonly name: string }
  | { readonly kind: 'term'; readonly term: RdfTerm };

/** Flat triple pattern handed to a rule-based entailment evaluator. */
export interface SparqlDlPattern {
  readonly subject: SparqlDlSlot;
  readonly predicate: SparqlDlSlot;
  readonly object: SparqlDlSlot;
}

/** Filter expression subset handed to a rule-based entailment evaluator. */
export type SparqlDlFilter =
  | {
      readonly kind: 'compare';
      readonly op: '=' | '!=';
      readonly left: SparqlDlSlot;
      readonly right: SparqlDlSlot;
    }
  | { readonly kind: 'and'; readonly left: SparqlDlFilter; readonly right: SparqlDlFilter }
  | { readonly kind: 'or'; readonly left: SparqlDlFilter; readonly right: SparqlDlFilter }
  | { readonly kind: 'not'; readonly expr: SparqlDlFilter }
  | { readonly kind: 'bound'; readonly name: string };

/** SELECT or ASK query reduced to the flat fragment used by entailment. */
export interface SparqlDlQuery {
  readonly kind: 'select' | 'ask';
  readonly star: boolean;
  readonly variables: readonly string[];
  readonly patterns: readonly SparqlDlPattern[];
  readonly filters: readonly SparqlDlFilter[];
}

function sparqlDlRefusal(feature: string, message: string): never {
  throw new NovaError('E_SEMANTIC_UNSUPPORTED', message, { feature });
}

function sparqlDlTermSlot(term: { readonly kind: 'var'; readonly name: string } | { readonly kind: 'const'; readonly term: RdfTerm }): SparqlDlSlot {
  if (term.kind === 'var') return { kind: 'var', name: term.name };
  return { kind: 'term', term: term.term };
}

function sparqlDlFilter(expr: ValueExpr): SparqlDlFilter {
  if (expr.kind === 'and') {
    return { kind: 'and', left: sparqlDlFilter(expr.left), right: sparqlDlFilter(expr.right) };
  }
  if (expr.kind === 'or') {
    return { kind: 'or', left: sparqlDlFilter(expr.left), right: sparqlDlFilter(expr.right) };
  }
  if (expr.kind === 'not') return { kind: 'not', expr: sparqlDlFilter(expr.expr) };
  if (expr.kind === 'bound') return { kind: 'bound', name: expr.name };
  if (
    expr.kind === 'compare' &&
    (expr.op === '=' || expr.op === '!=') &&
    expr.left.kind === 'term' &&
    expr.right.kind === 'term'
  ) {
    return {
      kind: 'compare',
      op: expr.op,
      left: sparqlDlTermSlot(expr.left.term),
      right: sparqlDlTermSlot(expr.right.term),
    };
  }
  return sparqlDlRefusal('owl-direct-filter', 'filter expression is outside the rule-entailment fragment');
}

function sparqlDlPatternSlot(term: VarTerm | RdfTerm): SparqlDlSlot {
  if (term.kind === 'var') return { kind: 'var', name: term.name };
  return { kind: 'term', term };
}

/**
 * Parse a SELECT or ASK query and expose its triple patterns and filters in
 * the flat fragment accepted by rule-based entailment evaluators. Dataset
 * clauses, solution modifiers, aggregates, property paths, BIND, VALUES,
 * OPTIONAL, UNION, MINUS, GRAPH, SERVICE, subqueries and expression
 * projections are refused with `E_SEMANTIC_UNSUPPORTED`.
 */
export function parseSparqlDlQuery(text: string): SparqlDlQuery {
  const parsed = parseQuery(text).parsed;
  let kind: 'select' | 'ask';
  let star = false;
  const variables: string[] = [];
  let group: PatternGroup;
  if (parsed.kind === 'ask') {
    if (parsed.dataset.length > 0 || parsed.trailingValues !== null) {
      sparqlDlRefusal('owl-direct-query', 'ASK datasets and trailing VALUES are outside the rule-entailment fragment');
    }
    kind = 'ask';
    group = parsed.group;
  } else if (parsed.kind === 'select') {
    const query = parsed.query;
    if (
      query.dataset.length > 0 ||
      query.groupBy.length > 0 ||
      query.having.length > 0 ||
      query.aggregate ||
      query.distinct ||
      query.orderBy.length > 0 ||
      query.limit !== null ||
      query.offset !== null ||
      query.trailingValues !== null
    ) {
      sparqlDlRefusal('owl-direct-query', 'solution modifiers and datasets are outside the rule-entailment fragment');
    }
    kind = 'select';
    group = query.group;
    star = query.star;
    if (!star) {
      for (const item of query.projection) {
        if (item.kind !== 'var') {
          sparqlDlRefusal('owl-direct-projection', 'expression projections are outside the rule-entailment fragment');
        }
        variables.push(item.name);
      }
    }
  } else {
    sparqlDlRefusal('owl-direct-query', `query kind ${parsed.kind} is outside the rule-entailment fragment`);
  }
  const patterns: SparqlDlPattern[] = [];
  const filters: SparqlDlFilter[] = [];
  for (const element of group.elements) {
    if (element.kind === 'triple') {
      if (element.path.kind !== 'iri' && element.path.kind !== 'var') {
        sparqlDlRefusal('owl-direct-path', 'complex property paths are outside the rule-entailment fragment');
      }
      patterns.push({
        subject: sparqlDlPatternSlot(element.subject),
        predicate: sparqlDlPatternSlot(element.path),
        object: sparqlDlPatternSlot(element.object),
      });
    } else if (element.kind === 'filter') {
      filters.push(sparqlDlFilter(element.expr));
    } else {
      sparqlDlRefusal('owl-direct-query', `group element ${element.kind} is outside the rule-entailment fragment`);
    }
  }
  return { kind, star, variables, patterns, filters };
}

interface TemplateTriple {
  readonly subject: SubjectTerm;
  readonly predicate: PathIri | PathVar;
  readonly object: ObjectTerm;
}

interface ConstructQuery {
  readonly template: readonly TemplateTriple[];
  readonly group: PatternGroup;
  readonly dataset: readonly DatasetClause[];
  readonly groupBy: readonly GroupKey[];
  readonly having: readonly ValueExpr[];
  readonly trailingValues: ValuesElement | null;
  readonly orderBy: readonly OrderCondition[];
  readonly limit: number | null;
  readonly offset: number | null;
}

type DescribeTarget =
  | { readonly kind: 'star' }
  | {
      readonly kind: 'terms';
      readonly terms: readonly ({ readonly kind: 'iri'; readonly iri: RdfIri } | { readonly kind: 'var'; readonly name: string })[];
    };

interface DescribeQuery {
  readonly targets: DescribeTarget;
  readonly group: PatternGroup | null;
  readonly dataset: readonly DatasetClause[];
  readonly orderBy: readonly OrderCondition[];
  readonly limit: number | null;
  readonly offset: number | null;
}

interface SelectQuery {
  readonly star: boolean;
  readonly dataset: readonly DatasetClause[];
  readonly projection: readonly ProjectionItem[];
  readonly group: PatternGroup;
  readonly groupBy: readonly GroupKey[];
  readonly having: readonly ValueExpr[];
  readonly trailingValues: ValuesElement | null;
  readonly aggregate: boolean;
  readonly distinct: boolean;
  readonly orderBy: readonly OrderCondition[];
  readonly limit: number | null;
  readonly offset: number | null;
}

interface ServiceDraft {
  readonly key: string;
  readonly iri: string | null;
  readonly variable: string | null;
  readonly raw: string;
  readonly silent: boolean;
}

interface ParserState {
  readonly source: string;
  readonly tokens: readonly Token[];
  index: number;
  readonly prefixes: Map<string, string>;
  baseIri: string | null;
  readonly operators: Set<string>;
  readonly services: ServiceDraft[];
  serviceCounter: number;
  blankCounter: number;
  readonly blankLabels: Map<string, string>;
}

/** A SERVICE endpoint that must be fetched before deterministic evaluation. */
export interface SparqlServiceRequest {
  readonly key: string;
  /** Static endpoint IRI, or null when the endpoint is a variable bound per solution. */
  readonly iri: string | null;
  /** Endpoint variable name for `SERVICE ?var { ... }`; null for constant endpoints. */
  readonly variable: string | null;
  readonly query: string;
  readonly silent: boolean;
}

/**
 * Key of a frozen remote slice in the evaluator's remote table. Constant
 * endpoints use the request key; variable endpoints append the bound IRI.
 */
export function serviceSliceKey(requestKey: string, endpointIri: string | null): string {
  return endpointIri === null ? requestKey : `${requestKey}\u0000${endpointIri}`;
}

/**
 * Upper bound on distinct seed tuples carried by one pushed VALUES chunk.
 * A larger seed set is split into several requests instead of being truncated.
 */
export const SERVICE_PUSHDOWN_MAX_ROWS = 64;

/** Upper bound on chunk requests for one SERVICE slice. */
export const SERVICE_PUSHDOWN_MAX_CHUNKS = 8;

/**
 * Upper bound on distinct seed tuples pushed for one SERVICE slice. Larger
 * sets skip the pushdown instead of truncating, because dropping a tuple could
 * drop a locally reachable remote row.
 */
export const SERVICE_PUSHDOWN_MAX_SEED_ROWS = SERVICE_PUSHDOWN_MAX_ROWS * SERVICE_PUSHDOWN_MAX_CHUNKS;

/** Configurable limits controlling SERVICE seed chunking and the seed cap. */
export interface SparqlServicePushdownLimits {
  readonly maxRows: number;
  readonly maxChunks: number;
}

/** Default chunking limits matching the historical fixed constants. */
export const DEFAULT_SERVICE_PUSHDOWN_LIMITS: SparqlServicePushdownLimits = Object.freeze({
  maxRows: SERVICE_PUSHDOWN_MAX_ROWS,
  maxChunks: SERVICE_PUSHDOWN_MAX_CHUNKS,
});

/**
 * Pushdown seed for one SERVICE clause: variables that every remote solution
 * is guaranteed to bind and the distinct tuples of those variables observed on
 * the left-hand side of the join.
 */
export interface SparqlServiceSeed {
  readonly variables: readonly string[];
  readonly rows: readonly (readonly RdfTerm[])[];
}

/**
 * Append a trailing VALUES clause carrying left-hand join seeds to a cached
 * SERVICE request query. The evaluator only pushes variables that the inner
 * group always binds, so the added join is a filter on remote solutions that
 * the local join would discard anyway.
 */
export function applyServiceSeeds(query: string, seed: SparqlServiceSeed | undefined): string {
  if (seed === undefined || seed.variables.length === 0 || seed.rows.length === 0) return query;
  const columns = seed.variables.map((name) => `?${name}`).join(' ');
  const rows = seed.rows
    .map((row) => `(${row.map((term) => serializeTerm(term)).join(' ')})`)
    .join(' ');
  return `${query}\nVALUES (${columns}) { ${rows} }`;
}

/**
 * Split one pushdown seed into bounded chunk requests of at most `maxRows`
 * tuples (default SERVICE_PUSHDOWN_MAX_ROWS). Chunk tuples are disjoint, so a
 * compliant remote returns each matching solution in at most one chunk. An
 * absent seed or an empty seed set returns the unmodified query as a single
 * request. Seeds are never truncated here: the seed collector caps them at
 * `maxRows * maxChunks` before chunking.
 */
export function applyServiceSeedChunks(
  query: string,
  seed: SparqlServiceSeed | undefined,
  limits: SparqlServicePushdownLimits = DEFAULT_SERVICE_PUSHDOWN_LIMITS,
): readonly string[] {
  if (seed === undefined || seed.variables.length === 0 || seed.rows.length === 0) return [query];
  const chunks: string[] = [];
  for (let offset = 0; offset < seed.rows.length; offset += limits.maxRows) {
    chunks.push(
      applyServiceSeeds(query, {
        variables: seed.variables,
        rows: seed.rows.slice(offset, offset + limits.maxRows),
      }),
    );
  }
  return chunks;
}

/** A frozen remote solution table or a named fetch failure. */
export type SparqlRemoteSlice =
  | {
      readonly ok: true;
      readonly bindings: readonly ReadonlyMap<string, RdfTerm>[];
      readonly anchor: QueryAnchor;
      /**
       * Per-request snapshot anchors when the slice was fetched as several
       * chunks; the merged anchor is a deterministic composition of them.
       */
      readonly chunkAnchors?: readonly QueryAnchor[];
    }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: NovaErrorCode;
        readonly message: string;
        readonly details?: Readonly<Record<string, unknown>>;
      };
    };

interface PathEdge {
  readonly predicate: string;
  readonly object: RdfTerm;
}

interface IncomingEdge {
  readonly predicate: string;
  readonly subject: RdfTerm;
}

interface GraphIndex {
  readonly triples: readonly RdfTriple[];
  readonly byPredicate: ReadonlyMap<string, readonly RdfTriple[]>;
  readonly subjects: readonly RdfTerm[];
  readonly nodes: readonly RdfTerm[];
  readonly outgoing: ReadonlyMap<string, readonly PathEdge[]>;
  readonly incoming: ReadonlyMap<string, readonly IncomingEdge[]>;
}

const RDF_LANGSTRING_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';
const XSD_STRING_IRI = `${XSD_NAMESPACE}string`;
const XSD_DATETIME_IRI = `${XSD_NAMESPACE}dateTime`;
const XSD_DAYTIME_DURATION_IRI = `${XSD_NAMESPACE}dayTimeDuration`;
const XSD_DECIMAL_IRI = `${XSD_NAMESPACE}decimal`;
const XSD_DOUBLE_IRI = `${XSD_NAMESPACE}double`;
const UNARY_VALUE_FUNCTIONS: ReadonlySet<string> = new Set([
  'STR',
  'LANG',
  'DATATYPE',
  'STRLEN',
  'UCASE',
  'LCASE',
  'ISIRI',
  'ISLITERAL',
]);

type Binding = Map<string, RdfTerm>;

interface EvalContext {
  readonly graph: GraphIndex;
  readonly namedGraphs: ReadonlyMap<string, GraphIndex>;
  readonly baseIri: string | null;
  now: string | null;
  readonly maxPathSteps: number;
  readonly maxPathNodes: number;
  readonly pushdown: SparqlServicePushdownLimits;
  steps: number;
  readonly visited: Set<string>;
  readonly remote: ReadonlyMap<string, SparqlRemoteSlice> | undefined;
  /**
   * Per-endpoint latency pressure in `[0, 1]` (nearest-rank p95 divided by the
   * request timeout); undefined falls back to a neutral multiplier of one.
   */
  readonly serviceRisk: ((endpointIri: string) => number | undefined) | undefined;
  readonly probeServices: ((key: string, endpointIri: string) => void) | undefined;
  /** Seed collector; when set, every SERVICE clause evaluates as the identity join. */
  readonly seedServices:
    | ((key: string, seed: SparqlServiceSeed, endpointIri: string | null) => void)
    | undefined;
  readonly anchors: QueryAnchor[];
  readonly federatedVariables: Set<string>;
  readonly aggregateMembers?: readonly Binding[];
  bnodeCounter: number;
  readonly bnodeScopes: WeakMap<Binding, Map<string, RdfBnode>>;
}

/** Options controlling property-path evaluation budgets, named graphs and frozen remote slices. */
export interface SparqlOptions {
  readonly maxPathSteps: number;
  readonly remote?: ReadonlyMap<string, SparqlRemoteSlice>;
  readonly namedGraphs?: ReadonlyMap<string, readonly RdfTriple[]>;
  /**
   * Discovery callback for variable SERVICE endpoints. When set, evaluation is
   * a deterministic probe: bound endpoints are reported and slices that are not
   * yet frozen are treated as the identity join instead of raising.
   */
  readonly probeServices?: (key: string, endpointIri: string) => void;
  /**
   * Discovery callback for pushdown seeds. When set, evaluation runs a
   * deterministic pass in which every SERVICE clause is the identity join and
   * reports the left-hand seed tuples it observes. Constant clauses report
   * `endpointIri: null`; variable clauses report one seed per bound endpoint
   * IRI, computed only from the left solutions that bind that IRI.
   */
  readonly seedServices?: (
    key: string,
    seed: SparqlServiceSeed,
    endpointIri: string | null,
  ) => void;
  /** Receives the term-level result of the evaluation that produced this return value. */
  readonly captureResult?: (result: SparqlResult) => void;
  /**
   * Resolved dataset override. When set, the evaluation ignores FROM and
   * FROM NAMED clauses and uses these graphs as the query dataset.
   */
  readonly dataset?: SparqlDataset;
  /**
   * SERVICE pushdown limits used by the deterministic seed pass. Defaults to
   * DEFAULT_SERVICE_PUSHDOWN_LIMITS (64 rows per chunk, 8 chunks).
   */
  readonly pushdown?: SparqlServicePushdownLimits;
  /**
   * Optional per-endpoint latency pressure in `[0, 1]` used as a multiplier on
   * the joined slice cardinality when ordering constant SERVICE clauses.
   */
  readonly serviceRisk?: (endpointIri: string) => number | undefined;
}

/** Protocol-level dataset selection: graph IRIs that replace query FROM clauses. */
export interface SparqlDatasetSelection {
  readonly defaultGraphUris: readonly string[];
  readonly namedGraphUris: readonly string[];
}

/** Resolved dataset override: graphs used regardless of query FROM clauses. */
export interface SparqlDataset {
  readonly defaultGraph: readonly RdfTriple[];
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
}

/** Evaluation result: projected rows plus the operators actually exercised. */
export interface SparqlEvaluation {
  readonly rows: readonly Record<string, JsonValue>[];
  readonly operators: readonly string[];
  readonly federated: boolean;
  readonly anchors: readonly QueryAnchor[];
}

/** Term-level SELECT result: projected variable order plus one optional cell per row. */
export interface SparqlSelectResult {
  readonly kind: 'select';
  readonly variables: readonly string[];
  readonly rows: readonly (readonly (RdfTerm | undefined)[])[];
}

/** Term-level ASK result. */
export interface SparqlAskResult {
  readonly kind: 'ask';
  readonly boolean: boolean;
}

/** Term-level graph result for CONSTRUCT and DESCRIBE queries. */
export interface SparqlGraphResult {
  readonly kind: 'graph';
  readonly triples: readonly RdfTriple[];
}

/** Term-level query result before NovaDB row projection and pagination. */
export type SparqlResult = SparqlSelectResult | SparqlAskResult | SparqlGraphResult;

function sparqlParseError(expected: string, got: string): never {
  throw new NovaError('SPARQL_PARSE_ERROR', `expected ${expected} but found ${got}`, { expected, got });
}

function resolveOverrideDataset(
  dataset: SparqlDataset,
): { readonly defaultGraph: GraphIndex; readonly namedGraphs: Map<string, GraphIndex> } {
  const named = new Map<string, GraphIndex>();
  for (const [iri, triples] of dataset.namedGraphs) named.set(iri, buildGraph(triples));
  return { defaultGraph: buildGraph(dataset.defaultGraph), namedGraphs: named };
}

function resolveDataset(
  clauses: readonly DatasetClause[],
  defaultTriples: readonly RdfTriple[],
  providedNamed: ReadonlyMap<string, readonly RdfTriple[]> | undefined,
): { readonly defaultGraph: GraphIndex; readonly namedGraphs: Map<string, GraphIndex> } {
  const named = new Map<string, GraphIndex>();
  if (clauses.length === 0) {
    if (providedNamed !== undefined) {
      for (const [iri, triples] of providedNamed) named.set(iri, buildGraph(triples));
    }
    return { defaultGraph: buildGraph(defaultTriples), namedGraphs: named };
  }
  const defaultParts: RdfTriple[] = [];
  const fromNamed = new Set<string>();
  for (const clause of clauses) {
    if (clause.named) {
      fromNamed.add(clause.iri);
      continue;
    }
    const graph = providedNamed?.get(clause.iri);
    if (graph !== undefined) defaultParts.push(...graph);
  }
  for (const iri of fromNamed) {
    const graph = providedNamed?.get(iri);
    if (graph !== undefined) named.set(iri, buildGraph(graph));
  }
  return { defaultGraph: buildGraph(defaultParts), namedGraphs: named };
}

function readString(text: string, start: number): { value: string; next: number } {
  const quote = text[start]!;
  const triple = text.slice(start, start + 3) === quote.repeat(3);
  let i = start + (triple ? 3 : 1);
  let value = '';
  for (;;) {
    if (i >= text.length) sparqlParseError('closing quote', '<end of input>');
    const ch = text[i]!;
    if (triple) {
      if (text.slice(i, i + 3) === quote.repeat(3)) return { value, next: i + 3 };
    } else if (ch === quote) {
      return { value, next: i + 1 };
    }
    if (!triple && (ch === '\n' || ch === '\r')) sparqlParseError('single-line string', ch);
    if (ch === '\\') {
      const esc = text[i + 1];
      switch (esc) {
        case 't':
          value += '\t';
          i += 2;
          break;
        case 'b':
          value += '\b';
          i += 2;
          break;
        case 'n':
          value += '\n';
          i += 2;
          break;
        case 'r':
          value += '\r';
          i += 2;
          break;
        case 'f':
          value += '\f';
          i += 2;
          break;
        case '"':
          value += '"';
          i += 2;
          break;
        case "'":
          value += "'";
          i += 2;
          break;
        case '\\':
          value += '\\';
          i += 2;
          break;
        case 'u':
        case 'U': {
          const width = esc === 'u' ? 4 : 8;
          const hex = text.slice(i + 2, i + 2 + width);
          if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) {
            sparqlParseError('unicode escape', text.slice(i, i + 2 + width));
          }
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
            sparqlParseError('valid unicode escape', `\\${esc}${hex}`);
          }
          value += String.fromCodePoint(codePoint);
          i += 2 + width;
          break;
        }
        default:
          sparqlParseError('escape sequence', esc === undefined ? '<end of input>' : `\\${esc}`);
      }
      continue;
    }
    value += ch;
    i += 1;
  }
}

const SPARQL_PN_CHAR = /[A-Za-z0-9_-]|[^\x00-\x7f]/;
const SPARQL_PN_START = /[A-Za-z]|[^\x00-\x7f]/;
const SPARQL_PN_LOCAL_START = /[A-Za-z0-9_:]|[^\x00-\x7f]/;
const SPARQL_LOCAL_ESCAPES = "_~.-!$&'()*+,;=?/#@%";

function scanPrefixedName(text: string, start: number): { value: string; next: number } | null {
  let i = start;
  while (i < text.length && text[i] !== ':') {
    const ch = text[i]!;
    if (!SPARQL_PN_CHAR.test(ch) && ch !== '.') return null;
    i += 1;
  }
  if (text[i] !== ':') return null;
  const prefix = text.slice(start, i);
  if (prefix.length > 0 && (prefix.endsWith('.') || !SPARQL_PN_START.test(prefix[0]!))) return null;
  let j = i + 1;
  let local = '';
  while (j < text.length) {
    const ch = text[j]!;
    if (ch === '\\') {
      const escaped = text[j + 1];
      if (escaped === undefined || !SPARQL_LOCAL_ESCAPES.includes(escaped)) {
        sparqlParseError('prefixed name escape', text.slice(j, j + 8));
      }
      local += escaped;
      j += 2;
      continue;
    }
    if (ch === '%') {
      const hex = text.slice(j + 1, j + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) sparqlParseError('percent escape', text.slice(j, j + 8));
      local += `%${hex}`;
      j += 3;
      continue;
    }
    if (ch === '.') {
      if (local.length === 0) break;
      let look = j + 1;
      while (text[look] === '.') look += 1;
      const after = text[look];
      if (
        after === undefined ||
        !(SPARQL_PN_CHAR.test(after) || after === ':' || after === '%' || after === '\\')
      ) {
        break;
      }
      local += '.';
      j += 1;
      continue;
    }
    if (local.length === 0) {
      if (!SPARQL_PN_LOCAL_START.test(ch)) break;
    } else if (!SPARQL_PN_CHAR.test(ch) && ch !== ':') {
      break;
    }
    local += ch;
    j += 1;
  }
  return { value: `${prefix}:${local}`, next: j };
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const push = (kind: TokenKind, value: string, pos: number): void => {
    tokens.push({ kind, value, pos });
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '?' || ch === '$') {
      const matched = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1));
      if (matched !== null) {
        push('var', matched[0], i);
        i += 1 + matched[0].length;
        continue;
      }
      if (ch === '?') {
        push('punct', '?', i);
        i += 1;
        continue;
      }
      sparqlParseError('variable name', text.slice(i, i + 8));
    }
    if (ch === '<') {
      if (text[i + 1] === '=') {
        push('punct', '<=', i);
        i += 2;
        continue;
      }
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        const candidate = text[j]!;
        if (candidate === '>') {
          closed = true;
          break;
        }
        if (/[\s<>"{}|^`]/.test(candidate)) break;
        j += 1;
      }
      if (closed) {
        const iri = text.slice(i + 1, j);
        if (iri.length === 0) sparqlParseError('non-empty IRI', '<>');
        push('iri', iri, i);
        i = j + 1;
        continue;
      }
      push('punct', '<', i);
      i += 1;
      continue;
    }
    if (ch === '>') {
      if (text[i + 1] === '=') {
        push('punct', '>=', i);
        i += 2;
      } else {
        push('punct', '>', i);
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quoted = readString(text, i);
      push('string', quoted.value, i);
      i = quoted.next;
      continue;
    }
    if (ch === '_' && text[i + 1] === ':') {
      let j = i + 2;
      while (j < text.length) {
        const next = text[j]!;
        if (next === '.') {
          const look = text[j + 1];
          if (look === undefined || !SPARQL_PN_CHAR.test(look)) break;
          j += 1;
          continue;
        }
        if (!SPARQL_PN_CHAR.test(next)) break;
        j += 1;
      }
      const label = text.slice(i + 2, j);
      if (label.length === 0 || label.startsWith('.') || label.endsWith('.')) {
        sparqlParseError('blank node label', text.slice(i, j + 1));
      }
      push('blank', label, i);
      i = j;
      continue;
    }
    if (ch === '@') {
      const tag = /^@[A-Za-z]+(?:-[A-Za-z0-9]+)*/.exec(text.slice(i));
      if (tag === null) sparqlParseError('language tag', text.slice(i, i + 8));
      push('lang', tag[0].slice(1), i);
      i += tag[0].length;
      continue;
    }
    if (ch === '!' || ch === '=') {
      if (text[i + 1] === '=') {
        push('punct', `${ch}=`, i);
        i += 2;
      } else if (ch === '!') {
        push('punct', '!', i);
        i += 1;
      } else {
        push('punct', '=', i);
        i += 1;
      }
      continue;
    }
    if (ch === '&' && text[i + 1] === '&') {
      push('punct', '&&', i);
      i += 2;
      continue;
    }
    if (ch === '^' && text[i + 1] === '^') {
      push('punct', '^^', i);
      i += 2;
      continue;
    }
    if (ch === '|' && text[i + 1] === '|') {
      push('punct', '||', i);
      i += 2;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const matched = /^[0-9]+(?:\.[0-9]+)?/.exec(text.slice(i))!;
      push('number', matched[0], i);
      i += matched[0].length;
      continue;
    }
    if (/[A-Za-z_]|[^\x00-\x7f]/.test(ch)) {
      const scanned = scanPrefixedName(text, i);
      if (scanned !== null) {
        push('pname', scanned.value, i);
        i = scanned.next;
        continue;
      }
      const matched = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(text.slice(i));
      if (matched === null) sparqlParseError('valid query token', text.slice(i, i + 8));
      push('word', matched[0], i);
      i += matched[0].length;
      continue;
    }
    if (ch === ':') {
      const scanned = scanPrefixedName(text, i)!;
      push('pname', scanned.value, i);
      i = scanned.next;
      continue;
    }
    if ('{}()[] .,;*+/|^-'.replace(' ', '').includes(ch)) {
      push('punct', ch, i);
      i += 1;
      continue;
    }
    sparqlParseError('valid query token', text.slice(i, i + 8));
  }
  tokens.push({ kind: 'eof', value: '', pos: text.length });
  return tokens;
}

function current(state: ParserState): Token {
  return state.tokens[state.index]!;
}

function advance(state: ParserState): Token {
  const token = current(state);
  state.index += 1;
  return token;
}

function isWord(token: Token, word: string): boolean {
  return token.kind === 'word' && token.value.toUpperCase() === word;
}

function isPunct(token: Token, value: string): boolean {
  return token.kind === 'punct' && token.value === value;
}

function tokenLabel(token: Token): string {
  return token.kind === 'eof' ? 'end of query' : token.value;
}

function expectPunct(state: ParserState, value: string): Token {
  const token = current(state);
  if (!isPunct(token, value)) sparqlParseError(`'${value}'`, tokenLabel(token));
  return advance(state);
}

function expectWord(state: ParserState, word: string): Token {
  const token = current(state);
  if (!isWord(token, word)) sparqlParseError(word, tokenLabel(token));
  return advance(state);
}

function expectVar(state: ParserState): string {
  const token = current(state);
  if (token.kind !== 'var') sparqlParseError('variable', tokenLabel(token));
  advance(state);
  return token.value;
}

function resolveIri(iri: string, baseIri: string | null): string {
  if (baseIri === null || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(iri)) return iri;
  try {
    return new URL(iri, baseIri).href;
  } catch {
    return iri;
  }
}

function termIri(token: Token, prefixes: ReadonlyMap<string, string>, baseIri: string | null = null): RdfIri {
  if (token.kind !== 'pname') return { kind: 'iri', iri: resolveIri(token.value, baseIri) };
  const separator = token.value.indexOf(':');
  const prefix = token.value.slice(0, separator);
  const base = prefixes.get(prefix);
  if (base === undefined) sparqlParseError(`declared prefix '${prefix}:'`, token.value);
  return { kind: 'iri', iri: `${base}${token.value.slice(separator + 1)}` };
}

function numberLiteral(lexical: string): RdfTerm {
  return {
    kind: 'literal',
    value: lexical,
    datatype: /^-?[0-9]+$/.test(lexical) ? `${XSD_NAMESPACE}integer` : `${XSD_NAMESPACE}decimal`,
    language: null,
  };
}

function parseSubjectTerm(state: ParserState): SubjectTerm {
  const token = current(state);
  if (token.kind === 'var') {
    advance(state);
    return { kind: 'var', name: token.value };
  }
  if (token.kind === 'iri' || token.kind === 'pname') {
    advance(state);
    return termIri(token, state.prefixes, state.baseIri);
  }
  return sparqlParseError('subject term', tokenLabel(token));
}

function quotedLiteral(state: ParserState, value: string): RdfTerm {
  if (current(state).kind === 'lang') {
    const tag = advance(state).value;
    return { kind: 'literal', value, datatype: null, language: tag };
  }
  if (!isPunct(current(state), '^^')) {
    return { kind: 'literal', value, datatype: null, language: null };
  }
  advance(state);
  const datatypeToken = current(state);
  if (datatypeToken.kind !== 'iri' && datatypeToken.kind !== 'pname') {
    return sparqlParseError('datatype IRI', tokenLabel(datatypeToken));
  }
  advance(state);
  return {
    kind: 'literal',
    value,
    datatype: termIri(datatypeToken, state.prefixes, state.baseIri).iri,
    language: null,
  };
}

function parseObjectTerm(state: ParserState): ObjectTerm {
  const token = current(state);
  if (token.kind === 'var') {
    advance(state);
    return { kind: 'var', name: token.value };
  }
  if (isPunct(token, '-')) {
    advance(state);
    const numeric = current(state);
    if (numeric.kind !== 'number') sparqlParseError('numeric literal', tokenLabel(numeric));
    advance(state);
    return numberLiteral(`-${numeric.value}`);
  }
  if (token.kind === 'iri' || token.kind === 'pname') {
    advance(state);
    return termIri(token, state.prefixes, state.baseIri);
  }
  if (token.kind === 'string') {
    advance(state);
    return quotedLiteral(state, token.value);
  }
  if (token.kind === 'number') {
    advance(state);
    return numberLiteral(token.value);
  }
  if (isWord(token, 'TRUE') || isWord(token, 'FALSE')) {
    advance(state);
    return { kind: 'literal', value: token.value.toLowerCase(), datatype: `${XSD_NAMESPACE}boolean`, language: null };
  }
  return sparqlParseError('object term', tokenLabel(token));
}

function requireComplex(path: PathExpr): ComplexPath {
  if (path.kind === 'var') sparqlParseError('IRI property path', `?${path.name}`);
  return path;
}

function parseOneInPropertySet(state: ParserState): { readonly iri: string; readonly reverse: boolean } {
  let reverse = false;
  if (isPunct(current(state), '^')) {
    advance(state);
    reverse = true;
  }
  const token = current(state);
  if (isWord(token, 'A')) {
    advance(state);
    return { iri: RDF_TYPE_IRI, reverse };
  }
  if (token.kind !== 'iri' && token.kind !== 'pname') {
    sparqlParseError('property IRI', tokenLabel(token));
  }
  advance(state);
  return { iri: termIri(token, state.prefixes, state.baseIri).iri, reverse };
}

function parseNegatedPropertySet(state: ParserState): PathNegated {
  const items: { readonly iri: string; readonly reverse: boolean }[] = [];
  if (isPunct(current(state), '(')) {
    advance(state);
    if (!isPunct(current(state), ')')) {
      items.push(parseOneInPropertySet(state));
      while (isPunct(current(state), '|')) {
        advance(state);
        items.push(parseOneInPropertySet(state));
      }
    }
    expectPunct(state, ')');
  } else {
    items.push(parseOneInPropertySet(state));
  }
  const forward = items.filter((item) => !item.reverse).map((item) => item.iri);
  const reverse = items.filter((item) => item.reverse).map((item) => item.iri);
  state.operators.add('PROPERTY_PATH');
  state.operators.add('NEGATED_PROPERTY_SET');
  if (reverse.length > 0) state.operators.add('INVERSE_PATH');
  return { kind: 'negated', forward, reverse };
}

function parsePathPrimary(state: ParserState): PathExpr {
  const token = current(state);
  if (token.kind === 'var') {
    advance(state);
    return { kind: 'var', name: token.value };
  }
  if (isPunct(token, '!')) {
    advance(state);
    return parseNegatedPropertySet(state);
  }
  if (isWord(token, 'A')) {
    advance(state);
    return { kind: 'iri', iri: RDF_TYPE_IRI };
  }
  if (token.kind === 'iri' || token.kind === 'pname') {
    advance(state);
    return { kind: 'iri', iri: termIri(token, state.prefixes, state.baseIri).iri };
  }
  if (isPunct(token, '(')) {
    advance(state);
    const inner = parsePathExpr(state);
    expectPunct(state, ')');
    return requireComplex(inner);
  }
  return sparqlParseError('predicate', tokenLabel(token));
}

function invertComplexPath(path: ComplexPath): ComplexPath {
  switch (path.kind) {
    case 'iri':
      return { kind: 'reverse-iri', iri: path.iri };
    case 'reverse-iri':
      return { kind: 'iri', iri: path.iri };
    case 'negated':
      return { kind: 'negated', forward: path.reverse, reverse: path.forward };
    case 'seq':
      return { kind: 'seq', items: [...path.items].reverse().map(invertComplexPath) };
    case 'alt':
      return { kind: 'alt', items: path.items.map(invertComplexPath) };
    case 'mod':
      return { kind: 'mod', mod: path.mod, inner: invertComplexPath(path.inner) };
  }
}

function parsePathPostfix(state: ParserState): PathExpr {
  let inverse = false;
  if (isPunct(current(state), '^')) {
    advance(state);
    inverse = true;
  }
  const primary = parsePathPrimary(state);
  const token = current(state);
  let result: PathExpr = primary;
  if (isPunct(token, '+') || isPunct(token, '*') || isPunct(token, '?')) {
    advance(state);
    const inner = requireComplex(primary);
    state.operators.add('PROPERTY_PATH');
    result = { kind: 'mod', mod: token.value as '+' | '*' | '?', inner };
  }
  if (!inverse) return result;
  const inner = requireComplex(result);
  state.operators.add('PROPERTY_PATH');
  state.operators.add('INVERSE_PATH');
  return invertComplexPath(inner);
}

function parsePathSequence(state: ParserState): PathExpr {
  const first = parsePathPostfix(state);
  if (!isPunct(current(state), '/')) return first;
  const items: ComplexPath[] = [requireComplex(first)];
  while (isPunct(current(state), '/')) {
    advance(state);
    items.push(requireComplex(parsePathPostfix(state)));
  }
  state.operators.add('PROPERTY_PATH');
  return { kind: 'seq', items };
}

function parsePathExpr(state: ParserState): PathExpr {
  const first = parsePathSequence(state);
  if (!isPunct(current(state), '|')) return first;
  const items: ComplexPath[] = [requireComplex(first)];
  while (isPunct(current(state), '|')) {
    advance(state);
    items.push(requireComplex(parsePathSequence(state)));
  }
  state.operators.add('PROPERTY_PATH');
  return { kind: 'alt', items };
}

function parseTermExpr(state: ParserState): ExprTerm {
  const token = current(state);
  if (token.kind === 'var') {
    advance(state);
    return { kind: 'var', name: token.value };
  }
  if (token.kind === 'iri' || token.kind === 'pname') {
    advance(state);
    return { kind: 'const', term: termIri(token, state.prefixes, state.baseIri) };
  }
  if (token.kind === 'string') {
    advance(state);
    return { kind: 'const', term: quotedLiteral(state, token.value) };
  }
  if (token.kind === 'number') {
    advance(state);
    return { kind: 'const', term: numberLiteral(token.value) };
  }
  if (isWord(token, 'TRUE') || isWord(token, 'FALSE')) {
    advance(state);
    return {
      kind: 'const',
      term: { kind: 'literal', value: token.value.toLowerCase(), datatype: `${XSD_NAMESPACE}boolean`, language: null },
    };
  }
  return sparqlParseError('term', tokenLabel(token));
}

function parseValueExpr(state: ParserState): ValueExpr {
  let left = parseAndValue(state);
  while (isPunct(current(state), '||')) {
    advance(state);
    left = { kind: 'or', left, right: parseAndValue(state) };
  }
  return left;
}

function parseAndValue(state: ParserState): ValueExpr {
  let left = parseRelational(state);
  while (isPunct(current(state), '&&')) {
    advance(state);
    left = { kind: 'and', left, right: parseRelational(state) };
  }
  return left;
}

function parseRelational(state: ParserState): ValueExpr {
  const left = parseAdditive(state);
  const opToken = current(state);
  if (opToken.kind === 'punct' && COMPARE_OPERATORS.has(opToken.value)) {
    advance(state);
    return { kind: 'compare', op: opToken.value as ComparisonOp, left, right: parseAdditive(state) };
  }
  const notIn = isWord(opToken, 'NOT') && isWord(state.tokens[state.index + 1]!, 'IN');
  if (isWord(opToken, 'IN') || notIn) {
    const negated = isWord(opToken, 'NOT');
    advance(state);
    if (negated) advance(state);
    expectPunct(state, '(');
    const args: ValueExpr[] = [];
    if (!isPunct(current(state), ')')) {
      args.push(parseValueExpr(state));
      while (isPunct(current(state), ',')) {
        advance(state);
        args.push(parseValueExpr(state));
      }
    }
    expectPunct(state, ')');
    return { kind: 'in', expr: left, args, negated };
  }
  return left;
}

function parseAdditive(state: ParserState): ValueExpr {
  let left = parseMultiplicative(state);
  while (isPunct(current(state), '+') || isPunct(current(state), '-')) {
    const op = advance(state).value as '+' | '-';
    left = { kind: 'arith', op, left, right: parseMultiplicative(state) };
  }
  return left;
}

function parseMultiplicative(state: ParserState): ValueExpr {
  let left = parseUnaryValue(state);
  while (isPunct(current(state), '*') || isPunct(current(state), '/')) {
    const op = advance(state).value as '*' | '/';
    left = { kind: 'arith', op, left, right: parseUnaryValue(state) };
  }
  return left;
}

function parseUnaryValue(state: ParserState): ValueExpr {
  if (isPunct(current(state), '!')) {
    advance(state);
    return { kind: 'not', expr: parseUnaryValue(state) };
  }
  if (isPunct(current(state), '-')) {
    advance(state);
    return { kind: 'neg', expr: parseUnaryValue(state) };
  }
  if (isPunct(current(state), '+')) {
    advance(state);
    return { kind: 'plus', expr: parseUnaryValue(state) };
  }
  return parsePrimaryValue(state);
}

function parseExistsGroup(state: ParserState): PatternGroup {
  expectPunct(state, '{');
  const group = parseGroupBody(state);
  expectPunct(state, '}');
  return group;
}

function parseArgumentList(state: ParserState, allowEmpty = false): ValueExpr[] {
  if (allowEmpty && isPunct(current(state), ')')) {
    advance(state);
    return [];
  }
  const args: ValueExpr[] = [parseValueExpr(state)];
  while (isPunct(current(state), ',')) {
    advance(state);
    args.push(parseValueExpr(state));
  }
  expectPunct(state, ')');
  return args;
}

function parseBuiltinCall(state: ParserState, name: BuiltinName): ValueExpr {
  expectPunct(state, '(');
  const bounds = BUILTIN_ARITY.get(name)!;
  const args = parseArgumentList(state, bounds[0] === 0);
  if (args.length < bounds[0] || args.length > bounds[1]) {
    sparqlParseError(`${bounds[0]}..${bounds[1]} arguments for ${name}`, String(args.length));
  }
  return { kind: 'builtin', name, args };
}

function parseAggregateCall(state: ParserState): AggregateCall {
  const fnToken = current(state);
  if (fnToken.kind !== 'word') sparqlParseError('aggregate function', tokenLabel(fnToken));
  const fn = fnToken.value.toUpperCase();
  if (!AGGREGATE_FUNCTIONS.has(fn)) sparqlParseError('aggregate function', fnToken.value);
  advance(state);
  expectPunct(state, '(');
  let distinct = false;
  if (isWord(current(state), 'DISTINCT')) {
    advance(state);
    distinct = true;
    state.operators.add('AGGREGATE_DISTINCT');
  }
  let arg: ValueExpr | '*';
  if (isPunct(current(state), '*')) {
    if (fn !== 'COUNT') sparqlParseError('variable aggregate argument', '*');
    advance(state);
    arg = '*';
  } else {
    arg = parseValueExpr(state);
    if (containsAggregate(arg)) sparqlParseError('non-nested aggregate argument', 'aggregate');
  }
  let separator: string | null = null;
  if (isPunct(current(state), ';')) {
    if (fn !== 'GROUP_CONCAT') sparqlParseError('GROUP_CONCAT separator', ';');
    advance(state);
    expectWord(state, 'SEPARATOR');
    expectPunct(state, '=');
    const sepToken = current(state);
    if (sepToken.kind !== 'string') sparqlParseError('separator string', tokenLabel(sepToken));
    advance(state);
    separator = sepToken.value;
  }
  expectPunct(state, ')');
  state.operators.add('AGGREGATE');
  if (fn === 'GROUP_CONCAT') state.operators.add('GROUP_CONCAT');
  if (fn === 'SAMPLE') state.operators.add('SAMPLE');
  return { fn: fn as AggregateFn, arg, distinct, separator };
}

function parsePrimaryValue(state: ParserState): ValueExpr {
  const token = current(state);
  if (isPunct(token, '(')) {
    advance(state);
    const inner = parseValueExpr(state);
    expectPunct(state, ')');
    return inner;
  }
  if (isWord(token, 'EXISTS')) {
    advance(state);
    return { kind: 'exists', group: parseExistsGroup(state), negated: false };
  }
  if (isWord(token, 'NOT') && isWord(state.tokens[state.index + 1]!, 'EXISTS')) {
    advance(state);
    advance(state);
    return { kind: 'exists', group: parseExistsGroup(state), negated: true };
  }
  if (isWord(token, 'BOUND')) {
    advance(state);
    expectPunct(state, '(');
    const name = expectVar(state);
    expectPunct(state, ')');
    return { kind: 'bound', name };
  }
  if (isWord(token, 'REGEX')) {
    advance(state);
    expectPunct(state, '(');
    const expr = parseValueExpr(state);
    expectPunct(state, ',');
    const pattern = current(state);
    if (pattern.kind !== 'string') sparqlParseError('string pattern', tokenLabel(pattern));
    advance(state);
    let flags = '';
    if (isPunct(current(state), ',')) {
      advance(state);
      const flagToken = current(state);
      if (flagToken.kind !== 'string') sparqlParseError('regex flags string', tokenLabel(flagToken));
      advance(state);
      flags = flagToken.value;
    }
    expectPunct(state, ')');
    try {
      new RegExp(pattern.value, flags);
    } catch {
      sparqlParseError('valid regular expression', pattern.value);
    }
    return { kind: 'regex', expr, pattern: pattern.value, flags };
  }
  if (token.kind === 'word') {
    const upper = token.value.toUpperCase();
    if (AGGREGATE_FUNCTIONS.has(upper)) {
      return { kind: 'agg', ...parseAggregateCall(state) };
    }
    if (BUILTIN_ARITY.has(upper)) {
      advance(state);
      return parseBuiltinCall(state, upper as BuiltinName);
    }
    if (UNARY_VALUE_FUNCTIONS.has(upper)) {
      advance(state);
      expectPunct(state, '(');
      const expr = parseValueExpr(state);
      expectPunct(state, ')');
      if (upper === 'ISIRI') return { kind: 'is-iri', expr };
      if (upper === 'ISLITERAL') return { kind: 'is-literal', expr };
      return { kind: upper.toLowerCase() as 'str' | 'lang' | 'datatype' | 'strlen' | 'ucase' | 'lcase', expr };
    }
    if (upper === 'CONCAT' || upper === 'COALESCE') {
      advance(state);
      expectPunct(state, '(');
      const args = parseArgumentList(state, true);
      return { kind: upper === 'CONCAT' ? 'concat' : 'coalesce', args };
    }
    if (upper === 'IF') {
      advance(state);
      expectPunct(state, '(');
      const cond = parseValueExpr(state);
      expectPunct(state, ',');
      const thenExpr = parseValueExpr(state);
      expectPunct(state, ',');
      const otherwise = parseValueExpr(state);
      expectPunct(state, ')');
      return { kind: 'if', cond, then: thenExpr, otherwise };
    }
  }
  if ((token.kind === 'iri' || token.kind === 'pname') && isPunct(state.tokens[state.index + 1]!, '(')) {
    const iri = termIri(token, state.prefixes, state.baseIri).iri;
    advance(state);
    expectPunct(state, '(');
    const args = parseArgumentList(state);
    return { kind: 'call', iri, args };
  }
  return { kind: 'term', term: parseTermExpr(state) };
}

function addVar(vars: Set<string>, name: string): void {
  if (!isInternalVar(name)) vars.add(name);
}

function addPatternVars(group: PatternGroup, vars: Set<string>): void {
  for (const element of group.elements) {
    switch (element.kind) {
      case 'triple':
        if (element.subject.kind === 'var') addVar(vars, element.subject.name);
        if (element.path.kind === 'var') addVar(vars, element.path.name);
        if (element.object.kind === 'var') addVar(vars, element.object.name);
        break;
      case 'bind':
        addVar(vars, element.name);
        break;
      case 'values':
        for (const name of element.variables) addVar(vars, name);
        break;
      case 'optional':
      case 'minus':
      case 'group':
        addPatternVars(element.group, vars);
        break;
      case 'union':
        for (const branch of element.branches) addPatternVars(branch, vars);
        break;
      case 'subquery':
        for (const item of element.query.projection) {
          vars.add(item.kind === 'var' ? item.name : item.alias);
        }
        break;
      case 'service':
        addPatternVars(element.scope, vars);
        break;
      case 'graph':
        if (element.name.kind === 'var') addVar(vars, element.name.name);
        addPatternVars(element.group, vars);
        break;
      case 'filter':
        break;
    }
  }
}

function parseDataBlockValue(state: ParserState): RdfTerm | null {
  if (isWord(current(state), 'UNDEF')) {
    advance(state);
    return null;
  }
  const term = parseObjectTerm(state);
  if (term.kind === 'var') sparqlParseError('data block value', `?${term.name}`);
  return term;
}

function parseValuesElement(state: ParserState): ValuesElement {
  let variables: string[];
  if (current(state).kind === 'var') {
    variables = [expectVar(state)];
  } else {
    expectPunct(state, '(');
    variables = [];
    while (current(state).kind === 'var') variables.push(expectVar(state));
    expectPunct(state, ')');
  }
  expectPunct(state, '{');
  const rows: (RdfTerm | null)[][] = [];
  if (variables.length === 1 && !isPunct(current(state), '(')) {
    while (!isPunct(current(state), '}')) {
      if (current(state).kind === 'eof') sparqlParseError("'}'", 'end of query');
      rows.push([parseDataBlockValue(state)]);
    }
  } else {
    while (!isPunct(current(state), '}')) {
      if (current(state).kind === 'eof') sparqlParseError("'}'", 'end of query');
      expectPunct(state, '(');
      const row: (RdfTerm | null)[] = [];
      while (!isPunct(current(state), ')')) {
        if (current(state).kind === 'eof') sparqlParseError("')'", 'end of query');
        row.push(parseDataBlockValue(state));
      }
      expectPunct(state, ')');
      if (row.length !== variables.length) {
        sparqlParseError(`${variables.length} VALUES values`, String(row.length));
      }
      rows.push(row);
    }
  }
  expectPunct(state, '}');
  return { kind: 'values', variables, rows };
}

interface NodeParseResult<T> {
  readonly term: T;
  readonly extras: readonly TriplePatternElement[];
}

type TriplePatternElement = {
  readonly kind: 'triple';
  readonly subject: SubjectTerm;
  readonly path: PathExpr;
  readonly object: ObjectTerm;
};

function isInternalVar(name: string): boolean {
  return name.startsWith('\u0000');
}

function freshBlankVar(state: ParserState): VarTerm {
  state.blankCounter += 1;
  return { kind: 'var', name: `\u0000b${state.blankCounter}` };
}

function blankLabelVar(state: ParserState, label: string): VarTerm {
  const existing = state.blankLabels.get(label);
  if (existing !== undefined) return { kind: 'var', name: existing };
  const fresh = freshBlankVar(state);
  state.blankLabels.set(label, fresh.name);
  return fresh;
}

function parseObjectNode(state: ParserState): NodeParseResult<ObjectTerm> {
  const token = current(state);
  if (token.kind === 'blank') {
    advance(state);
    return { term: blankLabelVar(state, token.value), extras: [] };
  }
  if (isPunct(token, '[')) return parseBlankPropertyList(state);
  if (isPunct(token, '(')) {
    const collection = parseCollection(state);
    return { term: collection.term, extras: collection.extras };
  }
  return { term: parseObjectTerm(state), extras: [] };
}

function parseSubjectNode(state: ParserState): NodeParseResult<SubjectTerm> {
  const token = current(state);
  if (token.kind === 'blank') {
    advance(state);
    return { term: blankLabelVar(state, token.value), extras: [] };
  }
  if (isPunct(token, '[')) return parseBlankPropertyList(state);
  if (isPunct(token, '(')) return parseCollection(state);
  return { term: parseSubjectTerm(state), extras: [] };
}

function parseBlankPropertyList(state: ParserState): NodeParseResult<VarTerm> {
  expectPunct(state, '[');
  const subject = freshBlankVar(state);
  const extras: TriplePatternElement[] = [];
  if (isPunct(current(state), ']')) {
    advance(state);
    return { term: subject, extras };
  }
  for (;;) {
    const path = parsePathExpr(state);
    for (;;) {
      const object = parseObjectNode(state);
      extras.push(...object.extras);
      extras.push({ kind: 'triple', subject, path, object: object.term });
      if (!isPunct(current(state), ',')) break;
      advance(state);
    }
    if (!isPunct(current(state), ';')) break;
    while (isPunct(current(state), ';')) advance(state);
    if (isPunct(current(state), ']') || isPunct(current(state), '.') || isPunct(current(state), '}')) break;
  }
  expectPunct(state, ']');
  return { term: subject, extras };
}

function parseCollection(state: ParserState): NodeParseResult<SubjectTerm> {
  expectPunct(state, '(');
  if (isPunct(current(state), ')')) {
    advance(state);
    return { term: { kind: 'iri', iri: RDF_NIL_IRI }, extras: [] };
  }
  const items: NodeParseResult<ObjectTerm>[] = [];
  while (!isPunct(current(state), ')')) {
    if (current(state).kind === 'eof') sparqlParseError("')'", 'end of query');
    items.push(parseObjectNode(state));
  }
  expectPunct(state, ')');
  const cells = items.map(() => freshBlankVar(state));
  const extras: TriplePatternElement[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const cell = cells[index]!;
    const item = items[index]!;
    extras.push(...item.extras);
    extras.push({
      kind: 'triple',
      subject: cell,
      path: { kind: 'iri', iri: RDF_FIRST_IRI },
      object: item.term,
    });
    const rest: ObjectTerm = index + 1 < cells.length ? cells[index + 1]! : { kind: 'iri', iri: RDF_NIL_IRI };
    extras.push({
      kind: 'triple',
      subject: cell,
      path: { kind: 'iri', iri: RDF_REST_IRI },
      object: rest,
    });
  }
  return { term: cells[0]!, extras };
}

function parseBraceGroup(state: ParserState): PatternGroup {
  expectPunct(state, '{');
  if (isPunct(current(state), '}')) {
    advance(state);
    return { elements: [] };
  }
  if (isWord(current(state), 'SELECT')) {
    const query = parseSelectQuery(state);
    expectPunct(state, '}');
    state.operators.add('SUBQUERY');
    return { elements: [{ kind: 'subquery', query }] };
  }
  const group = parseGroupBody(state);
  expectPunct(state, '}');
  return group;
}

function parseGroupBody(state: ParserState): PatternGroup {
  const elements: GroupElement[] = [];
  while (!isPunct(current(state), '}')) {
    if (current(state).kind === 'eof') sparqlParseError("'}'", 'end of query');
    if (isPunct(current(state), '.')) {
      if (elements.length === 0) sparqlParseError('group element', '.');
      advance(state);
      continue;
    }
    if (isWord(current(state), 'SELECT')) {
      if (elements.length > 0) sparqlParseError('group element', tokenLabel(current(state)));
      const query = parseSelectQuery(state);
      if (!isPunct(current(state), '}')) sparqlParseError("'}'", tokenLabel(current(state)));
      state.operators.add('SUBQUERY');
      elements.push({ kind: 'subquery', query });
      continue;
    }
    if (isWord(current(state), 'GRAPH')) {
      advance(state);
      let silent = false;
      if (isWord(current(state), 'SILENT')) {
        advance(state);
        silent = true;
      }
      const target = current(state);
      let name: { readonly kind: 'iri'; readonly iri: string } | { readonly kind: 'var'; readonly name: string };
      if (target.kind === 'var') {
        advance(state);
        name = { kind: 'var', name: target.value };
      } else if (target.kind === 'iri' || target.kind === 'pname') {
        advance(state);
        name = { kind: 'iri', iri: termIri(target, state.prefixes, state.baseIri).iri };
      } else {
        return sparqlParseError('graph name', tokenLabel(target));
      }
      const group = parseBraceGroup(state);
      state.operators.add('GRAPH');
      elements.push({ kind: 'graph', name, silent, group });
      continue;
    }
    if (isWord(current(state), 'BIND')) {
      advance(state);
      expectPunct(state, '(');
      const expr = parseValueExpr(state);
      expectWord(state, 'AS');
      const name = expectVar(state);
      expectPunct(state, ')');
      const priorVars = new Set<string>();
      addPatternVars({ elements }, priorVars);
      if (priorVars.has(name)) {
        sparqlParseError(`unused BIND variable ?${name}`, `?${name}`);
      }
      state.operators.add('BIND');
      elements.push({ kind: 'bind', expr, name });
      continue;
    }
    if (isWord(current(state), 'VALUES')) {
      advance(state);
      state.operators.add('VALUES');
      elements.push(parseValuesElement(state));
      continue;
    }
    if (isWord(current(state), 'MINUS')) {
      advance(state);
      const group = parseBraceGroup(state);
      state.operators.add('MINUS');
      elements.push({ kind: 'minus', group });
      continue;
    }
    if (isWord(current(state), 'OPTIONAL')) {
      advance(state);
      const group = parseBraceGroup(state);
      state.operators.add('OPTIONAL');
      elements.push({ kind: 'optional', group });
      continue;
    }
    if (isWord(current(state), 'FILTER')) {
      advance(state);
      let expr: ValueExpr;
      if (isPunct(current(state), '(')) {
        advance(state);
        expr = parseValueExpr(state);
        expectPunct(state, ')');
      } else {
        expr = parsePrimaryValue(state);
      }
      state.operators.add('FILTER');
      elements.push({ kind: 'filter', expr });
      continue;
    }
    if (isWord(current(state), 'SERVICE')) {
      advance(state);
      let silent = false;
      if (isWord(current(state), 'SILENT')) {
        advance(state);
        silent = true;
      }
      const endpointToken = current(state);
      let iri: string | null = null;
      let variable: string | null = null;
      if (endpointToken.kind === 'var') {
        variable = endpointToken.value;
      } else {
        if (endpointToken.kind !== 'iri' && endpointToken.kind !== 'pname') {
          sparqlParseError('service endpoint IRI or variable', tokenLabel(endpointToken));
        }
        iri = termIri(endpointToken, state.prefixes, state.baseIri).iri;
      }
      advance(state);
      const open = expectPunct(state, '{');
      const savedOperators = new Set(state.operators);
      const savedServices = state.services.length;
      const scope = parseGroupBody(state);
      const close = expectPunct(state, '}');
      state.operators.clear();
      for (const operator of savedOperators) state.operators.add(operator);
      state.services.length = savedServices;
      state.serviceCounter += 1;
      state.services.push({
        key: `service-${state.serviceCounter}`,
        iri,
        variable,
        raw: state.source.slice(open.pos + 1, close.pos),
        silent,
      });
      state.operators.add('SERVICE');
      elements.push({
        kind: 'service',
        key: `service-${state.serviceCounter}`,
        iri,
        variable,
        silent,
        scope,
      });
      continue;
    }
    if (isPunct(current(state), '{')) {
      const first = parseBraceGroup(state);
      if (isWord(current(state), 'UNION')) {
        const branches: PatternGroup[] = [first];
        while (isWord(current(state), 'UNION')) {
          advance(state);
          branches.push(parseBraceGroup(state));
        }
        state.operators.add('UNION');
        elements.push({ kind: 'union', branches });
      } else {
        elements.push({ kind: 'group', group: first });
      }
      continue;
    }
    const subjectNode = parseSubjectNode(state);
    state.operators.add('BGP');
    for (const extra of subjectNode.extras) elements.push(extra);
    if (subjectNode.extras.length > 0 && (isPunct(current(state), '.') || isPunct(current(state), '}'))) {
      if (isPunct(current(state), '.')) advance(state);
      continue;
    }
    const path = parsePathExpr(state);
    const firstObject = parseObjectNode(state);
    for (const extra of firstObject.extras) elements.push(extra);
    elements.push({ kind: 'triple', subject: subjectNode.term, path, object: firstObject.term });
    for (;;) {
      if (isPunct(current(state), ',')) {
        advance(state);
        const next = parseObjectNode(state);
        for (const extra of next.extras) elements.push(extra);
        elements.push({ kind: 'triple', subject: subjectNode.term, path, object: next.term });
        continue;
      }
      if (!isPunct(current(state), ';')) break;
      advance(state);
      if (isPunct(current(state), ';')) continue;
      if (isPunct(current(state), '.') || isPunct(current(state), '}')) break;
      const predicate = parsePathExpr(state);
      const nextObject = parseObjectNode(state);
      for (const extra of nextObject.extras) elements.push(extra);
      elements.push({ kind: 'triple', subject: subjectNode.term, path: predicate, object: nextObject.term });
    }
    if (isPunct(current(state), '.')) advance(state);
  }
  return { elements };
}

function parseProjection(state: ParserState): { star: boolean; projection: ProjectionItem[] } {
  if (isPunct(current(state), '*')) {
    advance(state);
    return { star: true, projection: [] };
  }
  const projection: ProjectionItem[] = [];
  while (current(state).kind === 'var' || isPunct(current(state), '(')) {
    if (current(state).kind === 'var') {
      const token = advance(state);
      projection.push({ kind: 'var', name: token.value });
      continue;
    }
    advance(state);
    const expr = parseValueExpr(state);
    if (expr.kind !== 'agg') state.operators.add('EXPRESSION_PROJECTION');
    expectWord(state, 'AS');
    const alias = expectVar(state);
    expectPunct(state, ')');
    projection.push({ kind: 'expr', expr, alias });
  }
  if (projection.length === 0) sparqlParseError('projection', tokenLabel(current(state)));
  return { star: false, projection };
}

function collectExprVars(expr: ValueExpr, vars: Set<string>): void {
  switch (expr.kind) {
    case 'term':
      if (expr.term.kind === 'var') vars.add(expr.term.name);
      return;
    case 'or':
    case 'and':
    case 'compare':
    case 'arith':
      collectExprVars(expr.left, vars);
      collectExprVars(expr.right, vars);
      return;
    case 'not':
    case 'neg':
    case 'plus':
    case 'str':
    case 'lang':
    case 'datatype':
    case 'strlen':
    case 'ucase':
    case 'lcase':
    case 'is-iri':
    case 'is-literal':
    case 'regex':
      collectExprVars(expr.expr, vars);
      return;
    case 'bound':
      vars.add(expr.name);
      return;
    case 'concat':
    case 'coalesce':
    case 'builtin':
    case 'call':
      for (const arg of expr.args) collectExprVars(arg, vars);
      return;
    case 'if':
      collectExprVars(expr.cond, vars);
      collectExprVars(expr.then, vars);
      collectExprVars(expr.otherwise, vars);
      return;
    case 'in':
      collectExprVars(expr.expr, vars);
      for (const arg of expr.args) collectExprVars(arg, vars);
      return;
    case 'exists':
    case 'agg':
      return;
  }
}

function containsAggregate(expr: ValueExpr): boolean {
  switch (expr.kind) {
    case 'agg':
      return true;
    case 'term':
    case 'bound':
    case 'exists':
      return false;
    case 'or':
    case 'and':
    case 'compare':
    case 'arith':
      return containsAggregate(expr.left) || containsAggregate(expr.right);
    case 'not':
    case 'neg':
    case 'plus':
    case 'str':
    case 'lang':
    case 'datatype':
    case 'strlen':
    case 'ucase':
    case 'lcase':
    case 'is-iri':
    case 'is-literal':
    case 'regex':
      return containsAggregate(expr.expr);
    case 'concat':
    case 'coalesce':
    case 'builtin':
    case 'call':
      return expr.args.some(containsAggregate);
    case 'if':
      return containsAggregate(expr.cond) || containsAggregate(expr.then) || containsAggregate(expr.otherwise);
    case 'in':
      return containsAggregate(expr.expr) || expr.args.some(containsAggregate);
  }
}

function parseOrderBy(state: ParserState): OrderCondition[] {
  if (!isWord(current(state), 'ORDER')) return [];
  advance(state);
  expectWord(state, 'BY');
  const conditions: OrderCondition[] = [];
  for (;;) {
    const token = current(state);
    if (token.kind === 'eof' || isPunct(token, '}')) break;
    if (isWord(token, 'LIMIT') || isWord(token, 'OFFSET') || isWord(token, 'VALUES')) break;
    if (isWord(token, 'ASC') || isWord(token, 'DESC')) {
      const descending = isWord(token, 'DESC');
      advance(state);
      expectPunct(state, '(');
      const expr = parseValueExpr(state);
      expectPunct(state, ')');
      conditions.push({ expr, descending });
      continue;
    }
    conditions.push({ expr: parseValueExpr(state), descending: false });
  }
  if (conditions.length === 0) sparqlParseError('order condition', tokenLabel(current(state)));
  state.operators.add('ORDER_BY');
  return conditions;
}

function parseSliceBound(state: ParserState): number {
  const token = current(state);
  if (token.kind !== 'number' || !/^[0-9]+$/.test(token.value)) {
    sparqlParseError('non-negative integer', tokenLabel(token));
  }
  advance(state);
  const value = Number(token.value);
  if (!Number.isSafeInteger(value)) sparqlParseError('non-negative integer', token.value);
  return value;
}

function parseTemplatePredicate(state: ParserState): PathIri | PathVar {
  const token = current(state);
  if (token.kind === 'var') {
    advance(state);
    return { kind: 'var', name: token.value };
  }
  if (isWord(token, 'A')) {
    advance(state);
    return { kind: 'iri', iri: RDF_TYPE_IRI };
  }
  if (token.kind === 'iri' || token.kind === 'pname') {
    advance(state);
    return { kind: 'iri', iri: termIri(token, state.prefixes, state.baseIri).iri };
  }
  return sparqlParseError('template predicate', tokenLabel(token));
}

function freshTemplateBnode(state: ParserState): RdfBnode {
  state.blankCounter += 1;
  return { kind: 'bnode', label: `\u0000t${state.blankCounter}` };
}

function parseTemplateSubjectTerm(state: ParserState, triples: TemplateTriple[]): SubjectTerm {
  const token = current(state);
  if (token.kind === 'blank') {
    advance(state);
    return { kind: 'bnode', label: token.value };
  }
  if (isPunct(token, '[')) return parseTemplatePropertyList(state, triples);
  if (isPunct(token, '(')) return parseTemplateCollection(state, triples);
  return parseSubjectTerm(state);
}

function parseTemplateObjectTerm(state: ParserState, triples: TemplateTriple[]): ObjectTerm {
  const token = current(state);
  if (token.kind === 'blank') {
    advance(state);
    return { kind: 'bnode', label: token.value };
  }
  if (isPunct(token, '[')) return parseTemplatePropertyList(state, triples);
  if (isPunct(token, '(')) return parseTemplateCollection(state, triples);
  return parseObjectTerm(state);
}

function parseTemplatePropertyList(state: ParserState, triples: TemplateTriple[]): RdfBnode {
  expectPunct(state, '[');
  const node = freshTemplateBnode(state);
  if (isPunct(current(state), ']')) {
    advance(state);
    return node;
  }
  parseTemplatePredicateObjectList(state, node, triples);
  expectPunct(state, ']');
  return node;
}

function parseTemplateCollection(state: ParserState, triples: TemplateTriple[]): RdfIri | RdfBnode {
  expectPunct(state, '(');
  const items: ObjectTerm[] = [];
  while (!isPunct(current(state), ')')) {
    if (current(state).kind === 'eof') sparqlParseError("')'", 'end of query');
    items.push(parseTemplateObjectTerm(state, triples));
  }
  advance(state);
  if (items.length === 0) return { kind: 'iri', iri: RDF_NIL_IRI };
  const head = freshTemplateBnode(state);
  let previous = head;
  for (let index = 0; index < items.length; index += 1) {
    triples.push({
      subject: previous,
      predicate: { kind: 'iri', iri: RDF_FIRST_IRI },
      object: items[index]!,
    });
    const next: RdfIri | RdfBnode =
      index === items.length - 1 ? { kind: 'iri', iri: RDF_NIL_IRI } : freshTemplateBnode(state);
    triples.push({ subject: previous, predicate: { kind: 'iri', iri: RDF_REST_IRI }, object: next });
    if (next.kind === 'bnode') previous = next;
  }
  return head;
}

function parseTemplatePredicateObjectList(
  state: ParserState,
  subject: SubjectTerm,
  triples: TemplateTriple[],
): void {
  for (;;) {
    const predicate = parseTemplatePredicate(state);
    for (;;) {
      triples.push({ subject, predicate, object: parseTemplateObjectTerm(state, triples) });
      if (!isPunct(current(state), ',')) break;
      advance(state);
    }
    if (!isPunct(current(state), ';')) return;
    while (isPunct(current(state), ';')) advance(state);
    if (
      isPunct(current(state), '.') ||
      isPunct(current(state), '}') ||
      isPunct(current(state), ']')
    ) {
      return;
    }
  }
}

function parseTemplateBody(state: ParserState): TemplateTriple[] {
  const triples: TemplateTriple[] = [];
  while (!isPunct(current(state), '}')) {
    if (current(state).kind === 'eof') sparqlParseError("'}'", 'end of query');
    if (isPunct(current(state), '.')) {
      if (triples.length === 0) sparqlParseError('template triple', '.');
      advance(state);
      continue;
    }
    const standalone = isPunct(current(state), '[') || isPunct(current(state), '(');
    const subject = parseTemplateSubjectTerm(state, triples);
    if (standalone && (isPunct(current(state), '.') || isPunct(current(state), '}'))) {
      if (isPunct(current(state), '.')) advance(state);
      continue;
    }
    parseTemplatePredicateObjectList(state, subject, triples);
    if (isPunct(current(state), '.')) advance(state);
  }
  if (triples.length === 0) sparqlParseError('template triple', '}');
  return triples;
}

function parseDatasetClauses(state: ParserState): DatasetClause[] {
  const dataset: DatasetClause[] = [];
  while (isWord(current(state), 'FROM')) {
    advance(state);
    let named = false;
    if (isWord(current(state), 'NAMED')) {
      advance(state);
      named = true;
    }
    const token = current(state);
    if (token.kind !== 'iri' && token.kind !== 'pname') sparqlParseError('dataset IRI', tokenLabel(token));
    advance(state);
    dataset.push({ named, iri: termIri(token, state.prefixes, state.baseIri).iri });
    state.operators.add('DATASET');
  }
  return dataset;
}

function parseQueryModifiers(state: ParserState): {
  orderBy: OrderCondition[];
  limit: number | null;
  offset: number | null;
} {
  const orderBy = parseOrderBy(state);
  let limit: number | null = null;
  let offset: number | null = null;
  while (isWord(current(state), 'LIMIT') || isWord(current(state), 'OFFSET')) {
    const keyword = current(state).value.toUpperCase();
    advance(state);
    if (keyword === 'LIMIT') {
      if (limit !== null) sparqlParseError('single LIMIT clause', 'LIMIT');
      limit = parseSliceBound(state);
    } else {
      if (offset !== null) sparqlParseError('single OFFSET clause', 'OFFSET');
      offset = parseSliceBound(state);
    }
    state.operators.add('SLICE');
  }
  return { orderBy, limit, offset };
}

function parseConstructQuery(state: ParserState): ConstructQuery {
  expectWord(state, 'CONSTRUCT');
  let template: TemplateTriple[];
  let group: PatternGroup;
  let dataset: DatasetClause[];
  if (isWord(current(state), 'WHERE') || isWord(current(state), 'FROM')) {
    if (isWord(current(state), 'WHERE')) advance(state);
    dataset = parseDatasetClauses(state);
    if (isWord(current(state), 'WHERE')) advance(state);
    expectPunct(state, '{');
    template = parseTemplateBody(state);
    expectPunct(state, '}');
    group = {
      elements: template.map((triple) => ({
        kind: 'triple',
        subject: triple.subject,
        path: triple.predicate,
        object: triple.object,
      })),
    };
    state.operators.add('BGP');
  } else {
    expectPunct(state, '{');
    template = parseTemplateBody(state);
    expectPunct(state, '}');
    dataset = parseDatasetClauses(state);
    if (isWord(current(state), 'WHERE')) advance(state);
    expectPunct(state, '{');
    group = parseGroupBody(state);
    expectPunct(state, '}');
  }
  state.operators.add('CONSTRUCT');
  const groupBy: GroupKey[] = [];
  if (isWord(current(state), 'GROUP')) {
    advance(state);
    expectWord(state, 'BY');
    while (!isWord(current(state), 'HAVING') && !isWord(current(state), 'ORDER') && !isWord(current(state), 'LIMIT') && !isWord(current(state), 'OFFSET') && !isWord(current(state), 'VALUES') && current(state).kind !== 'eof') {
      if (current(state).kind === 'var') {
        groupBy.push({ kind: 'var', name: expectVar(state) });
        continue;
      }
      if (isPunct(current(state), '(')) {
        advance(state);
        const expr = parseValueExpr(state);
        let alias: string | null = null;
        if (isWord(current(state), 'AS')) {
          advance(state);
          alias = expectVar(state);
          state.operators.add('GROUP_EXPRESSION');
        }
        expectPunct(state, ')');
        groupBy.push({ kind: 'expr', expr, alias });
        continue;
      }
      if (current(state).kind !== 'word') {
        sparqlParseError('group condition', tokenLabel(current(state)));
      }
      groupBy.push({ kind: 'expr', expr: parseValueExpr(state), alias: null });
    }
    if (groupBy.length === 0) sparqlParseError('group condition', tokenLabel(current(state)));
    state.operators.add('AGGREGATE');
  }
  const having: ValueExpr[] = [];
  while (isWord(current(state), 'HAVING')) {
    advance(state);
    having.push(parseValueExpr(state));
    while (isPunct(current(state), '(')) {
      having.push(parseValueExpr(state));
    }
    state.operators.add('HAVING');
  }
  const modifiers = parseQueryModifiers(state);
  let trailingValues: ValuesElement | null = null;
  if (isWord(current(state), 'VALUES')) {
    advance(state);
    trailingValues = parseValuesElement(state);
    state.operators.add('VALUES');
  }
  return { template, group, dataset, groupBy, having, trailingValues, ...modifiers };
}

function parseDescribeQuery(state: ParserState): DescribeQuery {
  expectWord(state, 'DESCRIBE');
  let targets: DescribeTarget;
  if (isPunct(current(state), '*')) {
    advance(state);
    targets = { kind: 'star' };
  } else {
    const terms: ({ kind: 'iri'; iri: RdfIri } | { kind: 'var'; name: string })[] = [];
    for (;;) {
      const token = current(state);
      if (token.kind === 'var') {
        advance(state);
        terms.push({ kind: 'var', name: token.value });
        continue;
      }
      if (token.kind === 'iri' || token.kind === 'pname') {
        advance(state);
        terms.push({ kind: 'iri', iri: termIri(token, state.prefixes, state.baseIri) });
        continue;
      }
      break;
    }
    if (terms.length === 0) sparqlParseError('DESCRIBE target', tokenLabel(current(state)));
    targets = { kind: 'terms', terms };
  }
  const dataset = parseDatasetClauses(state);
  if (isWord(current(state), 'WHERE')) advance(state);
  let group: PatternGroup | null = null;
  if (isPunct(current(state), '{')) {
    advance(state);
    group = parseGroupBody(state);
    expectPunct(state, '}');
  }
  state.operators.add('DESCRIBE');
  return { targets, group, dataset, ...parseQueryModifiers(state) };
}

function parseSelectQuery(state: ParserState): SelectQuery {
  const start = current(state);
  if (start.kind === 'word' && WRITE_KEYWORDS.has(start.value.toUpperCase())) {
    throw new NovaError('WRITE_STATEMENT_REJECTED', 'SPARQL update statements are not accepted by the read-only query endpoint', {
      hint: 'mutate items through the item API',
    });
  }
  if (!isWord(start, 'SELECT')) sparqlParseError('SELECT', tokenLabel(start));
  advance(state);
  let distinct = false;
  if (isWord(current(state), 'DISTINCT') || isWord(current(state), 'REDUCED')) {
    advance(state);
    distinct = true;
    state.operators.add('DISTINCT');
  }
  const { star, projection } = parseProjection(state);
  const dataset = parseDatasetClauses(state);
  if (isWord(current(state), 'WHERE')) advance(state);
  expectPunct(state, '{');
  const group = parseGroupBody(state);
  expectPunct(state, '}');
  const groupBy: GroupKey[] = [];
  if (isWord(current(state), 'GROUP')) {
    advance(state);
    expectWord(state, 'BY');
    while (!isWord(current(state), 'HAVING') && !isWord(current(state), 'ORDER') && !isWord(current(state), 'LIMIT') && !isWord(current(state), 'OFFSET') && !isWord(current(state), 'VALUES') && !isPunct(current(state), '}') && current(state).kind !== 'eof') {
      if (current(state).kind === 'var') {
        groupBy.push({ kind: 'var', name: expectVar(state) });
        continue;
      }
      if (isPunct(current(state), '(')) {
        advance(state);
        const expr = parseValueExpr(state);
        let alias: string | null = null;
        if (isWord(current(state), 'AS')) {
          advance(state);
          alias = expectVar(state);
          state.operators.add('GROUP_EXPRESSION');
        }
        expectPunct(state, ')');
        groupBy.push({ kind: 'expr', expr, alias });
        continue;
      }
      if (current(state).kind !== 'word') {
        sparqlParseError('group condition', tokenLabel(current(state)));
      }
      const expr = parseValueExpr(state);
      groupBy.push({ kind: 'expr', expr, alias: null });
    }
    if (groupBy.length === 0) sparqlParseError('group condition', tokenLabel(current(state)));
    state.operators.add('AGGREGATE');
  }
  const having: ValueExpr[] = [];
  while (isWord(current(state), 'HAVING')) {
    advance(state);
    having.push(parseValueExpr(state));
    while (isPunct(current(state), '(')) {
      having.push(parseValueExpr(state));
    }
    state.operators.add('HAVING');
  }
  const orderBy = parseOrderBy(state);
  let limit: number | null = null;
  let offset: number | null = null;
  while (isWord(current(state), 'LIMIT') || isWord(current(state), 'OFFSET')) {
    const keyword = current(state).value.toUpperCase();
    advance(state);
    if (keyword === 'LIMIT') {
      if (limit !== null) sparqlParseError('single LIMIT clause', 'LIMIT');
      limit = parseSliceBound(state);
    } else {
      if (offset !== null) sparqlParseError('single OFFSET clause', 'OFFSET');
      offset = parseSliceBound(state);
    }
    state.operators.add('SLICE');
  }
  let trailingValues: ValuesElement | null = null;
  if (isWord(current(state), 'VALUES')) {
    advance(state);
    trailingValues = parseValuesElement(state);
    state.operators.add('VALUES');
  }
  const outputNames = new Set<string>();
  const valueVars = new Set(trailingValues?.variables ?? []);
  const inScope = new Set<string>(valueVars);
  addPatternVars(group, inScope);
  for (const item of projection) {
    if (item.kind === 'var') {
      outputNames.add(item.name);
      continue;
    }
    if (outputNames.has(item.alias) || inScope.has(item.alias)) {
      sparqlParseError(`unused projection alias ?${item.alias}`, `?${item.alias}`);
    }
    outputNames.add(item.alias);
  }
  const hasAggregate =
    groupBy.length > 0 ||
    having.length > 0 ||
    projection.some((item) => item.kind === 'expr' && containsAggregate(item.expr));
  const aggregate = hasAggregate;
  if (aggregate) {
    if (star) sparqlParseError('grouped projection', '*');
    const grouped = new Set<string>();
    for (const key of groupBy) {
      if (key.kind === 'var') grouped.add(key.name);
      else if (key.alias !== null) grouped.add(key.alias);
    }
    const groupedOrValues = new Set<string>([...grouped, ...valueVars]);
    const aliases = new Set(projection.map((item) => (item.kind === 'var' ? item.name : item.alias)));
    for (const item of projection) {
      if (item.kind === 'var') {
        if (!groupedOrValues.has(item.name)) {
          sparqlParseError(`grouped variable ?${item.name} listed in GROUP BY`, `?${item.name}`);
        }
        continue;
      }
      const exprVars = new Set<string>();
      collectExprVars(item.expr, exprVars);
      for (const name of exprVars) {
        if (!groupedOrValues.has(name)) {
          sparqlParseError(`grouped variable ?${name} listed in GROUP BY`, `?${name}`);
        }
      }
    }
    const allowedAfter = new Set<string>([...groupedOrValues, ...aliases]);
    for (const expr of having) {
      const vars = new Set<string>();
      collectExprVars(expr, vars);
      for (const name of vars) {
        if (!allowedAfter.has(name)) {
          sparqlParseError(`grouped variable ?${name} listed in GROUP BY`, `?${name}`);
        }
      }
    }
    for (const condition of orderBy) {
      const orderVars = new Set<string>();
      collectExprVars(condition.expr, orderVars);
      for (const name of orderVars) {
        if (!allowedAfter.has(name)) {
          sparqlParseError(`grouped variable ?${name} listed in GROUP BY`, `?${name}`);
        }
      }
    }
  }
  return { star, dataset, projection, group, groupBy, having, trailingValues, aggregate, distinct, orderBy, limit, offset };
}

type ParsedQuery =
  | { readonly kind: 'select'; readonly query: SelectQuery }
  | { readonly kind: 'ask'; readonly group: PatternGroup; readonly dataset: readonly DatasetClause[]; readonly trailingValues: ValuesElement | null }
  | { readonly kind: 'construct'; readonly query: ConstructQuery }
  | { readonly kind: 'describe'; readonly query: DescribeQuery };

interface ParsedProgram {
  readonly parsed: ParsedQuery;
  readonly operators: readonly string[];
  readonly services: readonly SparqlServiceRequest[];
  readonly baseIri: string | null;
}

function newParserState(text: string): ParserState {
  return {
    source: text,
    tokens: tokenize(text),
    index: 0,
    prefixes: new Map(),
    baseIri: null,
    operators: new Set(),
    services: [],
    serviceCounter: 0,
    blankCounter: 0,
    blankLabels: new Map(),
  };
}

function parsePrologue(state: ParserState): void {
  while (isWord(current(state), 'PREFIX') || isWord(current(state), 'BASE')) {
    if (isWord(current(state), 'BASE')) {
      advance(state);
      const baseToken = current(state);
      if (baseToken.kind !== 'iri') sparqlParseError('base IRI', tokenLabel(baseToken));
      advance(state);
      state.baseIri = resolveIri(baseToken.value, state.baseIri);
      state.operators.add('BASE');
      continue;
    }
    advance(state);
    const prefixToken = current(state);
    if (prefixToken.kind !== 'pname' || prefixToken.value.indexOf(':') !== prefixToken.value.length - 1) {
      sparqlParseError('prefix declaration', tokenLabel(prefixToken));
    }
    advance(state);
    const iriToken = current(state);
    if (iriToken.kind !== 'iri') sparqlParseError('prefix IRI', tokenLabel(iriToken));
    advance(state);
    state.prefixes.set(prefixToken.value.slice(0, -1), resolveIri(iriToken.value, state.baseIri));
  }
}

function parseQuery(text: string): ParsedProgram {
  const state = newParserState(text);
  parsePrologue(state);
  let parsed: ParsedQuery;
  if (isWord(current(state), 'ASK')) {
    advance(state);
    const dataset = parseDatasetClauses(state);
    if (isWord(current(state), 'WHERE')) advance(state);
    expectPunct(state, '{');
    const group = parseGroupBody(state);
    expectPunct(state, '}');
    let trailingValues: ValuesElement | null = null;
    if (isWord(current(state), 'VALUES')) {
      advance(state);
      trailingValues = parseValuesElement(state);
      state.operators.add('VALUES');
    }
    state.operators.add('ASK');
    parsed = { kind: 'ask', group, dataset, trailingValues };
  } else if (isWord(current(state), 'CONSTRUCT')) {
    parsed = { kind: 'construct', query: parseConstructQuery(state) };
  } else if (isWord(current(state), 'DESCRIBE')) {
    parsed = { kind: 'describe', query: parseDescribeQuery(state) };
  } else {
    parsed = { kind: 'select', query: parseSelectQuery(state) };
  }
  if (current(state).kind !== 'eof') sparqlParseError('end of query', tokenLabel(current(state)));
  const operators = SPARQL_ALGEBRA_COVERAGE.filter((name) => state.operators.has(name));
  return { parsed, operators, services: serviceRequests(state), baseIri: state.baseIri };
}

/** Rebuild the BASE and PREFIX prologue declared by a request. */
function prologueHeader(state: ParserState): string {
  return [
    ...(state.baseIri === null ? [] : [`BASE <${state.baseIri}>`]),
    ...[...state.prefixes.entries()].map(([prefix, iri]) => `PREFIX ${prefix}: <${iri}>`),
  ].join('\n');
}

function serviceRequests(state: ParserState): readonly SparqlServiceRequest[] {
  const prefixHeader = prologueHeader(state);
  return state.services.map((draft) => ({
    key: draft.key,
    iri: draft.iri,
    variable: draft.variable,
    silent: draft.silent,
    query: `${prefixHeader.length === 0 ? '' : `${prefixHeader}\n`}SELECT * WHERE { ${draft.raw} }`,
  }));
}

/** Parse a SPARQL query and return the SERVICE endpoints it must fetch. */
export function collectSparqlServices(text: string): readonly SparqlServiceRequest[] {
  return parseQuery(text).services;
}

function buildGraph(input: readonly RdfTriple[]): GraphIndex {
  const triples = normalizeTriples(input);
  const byPredicate = new Map<string, RdfTriple[]>();
  const outgoing = new Map<string, PathEdge[]>();
  const incoming = new Map<string, IncomingEdge[]>();
  const subjectMap = new Map<string, RdfTerm>();
  for (const triple of triples) {
    const bucket = byPredicate.get(triple.predicate);
    if (bucket === undefined) byPredicate.set(triple.predicate, [triple]);
    else bucket.push(triple);
    const subjectKey = serializeTerm(triple.subject);
    subjectMap.set(subjectKey, triple.subject);
    const edges = outgoing.get(subjectKey);
    const edge: PathEdge = { predicate: triple.predicate, object: triple.object };
    if (edges === undefined) outgoing.set(subjectKey, [edge]);
    else edges.push(edge);
    const objectKey = serializeTerm(triple.object);
    const inbound = incoming.get(objectKey);
    const incomingEdge: IncomingEdge = { predicate: triple.predicate, subject: triple.subject };
    if (inbound === undefined) incoming.set(objectKey, [incomingEdge]);
    else inbound.push(incomingEdge);
  }
  const subjects = [...subjectMap.entries()]
    .sort((a, b) => compareStrings(a[0], b[0]))
    .map((entry) => entry[1]);
  const nodeMap = new Map<string, RdfTerm>();
  for (const triple of triples) {
    nodeMap.set(serializeTerm(triple.subject), triple.subject);
    nodeMap.set(serializeTerm(triple.object), triple.object);
  }
  const nodes = [...nodeMap.entries()]
    .sort((a, b) => compareStrings(a[0], b[0]))
    .map((entry) => entry[1]);
  return { triples, byPredicate, subjects, nodes, outgoing, incoming };
}

function sortTerms(terms: readonly RdfTerm[]): RdfTerm[] {
  const tagged = terms.map((term) => ({ key: serializeTerm(term), term }));
  tagged.sort((a, b) => compareStrings(a.key, b.key));
  return tagged.map((entry) => entry.term);
}

function pathNullable(path: ComplexPath): boolean {
  switch (path.kind) {
    case 'iri':
    case 'reverse-iri':
    case 'negated':
      return false;
    case 'alt':
      return path.items.some((item) => pathNullable(item));
    case 'seq':
      return path.items.every((item) => pathNullable(item));
    case 'mod':
      return path.mod === '?' || path.mod === '*';
  }
}

function accountPathStep(node: RdfTerm, ctx: EvalContext): void {
  ctx.steps += 1;
  if (ctx.steps > ctx.maxPathSteps) {
    throw new NovaError('SPARQL_PATH_BUDGET_EXCEEDED', `property path exceeded ${ctx.maxPathSteps} steps`, {
      budget: ctx.maxPathSteps,
      steps: ctx.steps,
    });
  }
  const key = serializeTerm(node);
  if (!ctx.visited.has(key)) {
    ctx.visited.add(key);
    if (ctx.visited.size > ctx.maxPathNodes) {
      throw new NovaError('SPARQL_POISON_GRAPH', `property path visited more than ${ctx.maxPathNodes} nodes`, {
        seen: ctx.visited.size,
        maxNodes: ctx.maxPathNodes,
      });
    }
  }
}

function stepPath(nodes: readonly RdfTerm[], iri: string, ctx: EvalContext): RdfTerm[] {
  const next: RdfTerm[] = [];
  for (const node of nodes) {
    if (node.kind !== 'iri') continue;
    const edges = ctx.graph.outgoing.get(serializeTerm(node));
    if (edges === undefined) continue;
    for (const edge of edges) {
      if (edge.predicate !== iri) continue;
      accountPathStep(edge.object, ctx);
      next.push(edge.object);
    }
  }
  return sortTerms(next);
}

function stepReversePath(nodes: readonly RdfTerm[], iri: string, ctx: EvalContext): RdfTerm[] {
  const previous: RdfTerm[] = [];
  for (const node of nodes) {
    const edges = ctx.graph.incoming.get(serializeTerm(node));
    if (edges === undefined) continue;
    for (const edge of edges) {
      if (edge.predicate !== iri) continue;
      accountPathStep(edge.subject, ctx);
      previous.push(edge.subject);
    }
  }
  return sortTerms(previous);
}

function stepNegatedPath(nodes: readonly RdfTerm[], path: PathNegated, ctx: EvalContext): RdfTerm[] {
  const forward = path.forward.length > 0 || path.reverse.length === 0;
  const reverse = path.reverse.length > 0 || path.forward.length === 0;
  const reached: RdfTerm[] = [];
  for (const node of nodes) {
    if (forward && node.kind === 'iri') {
      for (const edge of ctx.graph.outgoing.get(serializeTerm(node)) ?? []) {
        if (path.forward.includes(edge.predicate)) continue;
        accountPathStep(edge.object, ctx);
        reached.push(edge.object);
      }
    }
    if (reverse) {
      for (const edge of ctx.graph.incoming.get(serializeTerm(node)) ?? []) {
        if (path.reverse.includes(edge.predicate)) continue;
        accountPathStep(edge.subject, ctx);
        reached.push(edge.subject);
      }
    }
  }
  return sortTerms(reached);
}

function evalComplexPath(start: RdfTerm, path: ComplexPath, ctx: EvalContext): RdfTerm[] {
  switch (path.kind) {
    case 'iri':
      return stepPath([start], path.iri, ctx);
    case 'reverse-iri':
      return stepReversePath([start], path.iri, ctx);
    case 'negated':
      return stepNegatedPath([start], path, ctx);
    case 'alt': {
      const out: RdfTerm[] = [];
      for (const item of path.items) out.push(...evalComplexPath(start, item, ctx));
      return sortTerms(out);
    }
    case 'seq': {
      let currentTerms: RdfTerm[] = [start];
      for (const item of path.items) {
        const next: RdfTerm[] = [];
        for (const node of currentTerms) next.push(...evalComplexPath(node, item, ctx));
        currentTerms = sortTerms(next);
        if (currentTerms.length === 0) break;
      }
      return currentTerms;
    }
    case 'mod': {
      const results: RdfTerm[] = [];
      const seen = new Set<string>();
      const queue: RdfTerm[] = [start];
      if (path.mod === '*' || path.mod === '?') {
        seen.add(serializeTerm(start));
        results.push(start);
      }
      while (queue.length > 0) {
        const node = queue.shift()!;
        for (const reached of evalComplexPath(node, path.inner, ctx)) {
          const key = serializeTerm(reached);
          if (seen.has(key)) continue;
          seen.add(key);
          results.push(reached);
          queue.push(reached);
        }
        if (path.mod === '?') break;
      }
      return sortTerms(results);
    }
  }
}

function bindTerm(pattern: SubjectTerm | ObjectTerm, value: RdfTerm, binding: Binding): Binding | null {
  if (pattern.kind === 'var') {
    const existing = binding.get(pattern.name);
    if (existing !== undefined) return termEquals(existing, value) ? binding : null;
    const next = new Map(binding);
    next.set(pattern.name, value);
    return next;
  }
  if (pattern.kind === 'literal' || pattern.kind === 'bnode') {
    return termEquals(pattern, value) ? binding : null;
  }
  return pattern.iri === (value.kind === 'iri' ? value.iri : null) ? binding : null;
}

function joinSimpleTriple(
  solutions: readonly Binding[],
  subject: SubjectTerm,
  predicate: string,
  object: ObjectTerm,
  graph: GraphIndex,
): Binding[] {
  const matches = graph.byPredicate.get(predicate) ?? [];
  const out: Binding[] = [];
  for (const binding of solutions) {
    for (const triple of matches) {
      const withSubject = bindTerm(subject, triple.subject, binding);
      if (withSubject === null) continue;
      const withObject = bindTerm(object, triple.object, withSubject);
      if (withObject !== null) out.push(withObject);
    }
  }
  return out;
}

function joinVariablePredicate(
  solutions: readonly Binding[],
  subject: SubjectTerm,
  predicateName: string,
  object: ObjectTerm,
  graph: GraphIndex,
): Binding[] {
  const out: Binding[] = [];
  for (const binding of solutions) {
    for (const triple of graph.triples) {
      const withSubject = bindTerm(subject, triple.subject, binding);
      if (withSubject === null) continue;
      const withPredicate = bindTerm({ kind: 'var', name: predicateName }, { kind: 'iri', iri: triple.predicate }, withSubject);
      if (withPredicate === null) continue;
      const withObject = bindTerm(object, triple.object, withPredicate);
      if (withObject !== null) out.push(withObject);
    }
  }
  return out;
}

function joinComplexTriple(
  solutions: readonly Binding[],
  subject: SubjectTerm,
  path: ComplexPath,
  object: ObjectTerm,
  ctx: EvalContext,
): Binding[] {
  const starts: { readonly start: RdfTerm; readonly binding: Binding }[] = [];
  const seenStarts = new Set<string>();
  const addStart = (term: RdfTerm): void => {
    const key = serializeTerm(term);
    if (seenStarts.has(key)) return;
    seenStarts.add(key);
    if (subject.kind === 'var') {
      const binding: Binding = new Map();
      binding.set(subject.name, term);
      starts.push({ start: term, binding });
    } else {
      starts.push({ start: term, binding: new Map() });
    }
  };
  if (subject.kind === 'var') {
    for (const node of ctx.graph.nodes) addStart(node);
    if (pathNullable(path) && object.kind !== 'var') addStart(object);
  } else {
    addStart(subject);
  }
  const matched: Binding[] = [];
  for (const candidate of starts) {
    for (const end of evalComplexPath(candidate.start, path, ctx)) {
      const bound = bindTerm(object, end, candidate.binding);
      if (bound !== null) matched.push(bound);
    }
  }
  return joinSolutionSets(solutions, matched);
}

function joinTriple(
  solutions: readonly Binding[],
  subject: SubjectTerm,
  path: PathExpr,
  object: ObjectTerm,
  ctx: EvalContext,
): Binding[] {
  if (path.kind === 'iri') return joinSimpleTriple(solutions, subject, path.iri, object, ctx.graph);
  if (path.kind === 'var') return joinVariablePredicate(solutions, subject, path.name, object, ctx.graph);
  return joinComplexTriple(solutions, subject, path, object, ctx);
}

function termOfExpr(term: ExprTerm, binding: Binding): RdfTerm | undefined {
  if (term.kind === 'const') return term.term;
  return binding.get(term.name);
}

function valueEquals(left: RdfTerm, right: RdfTerm): boolean {
  const numericLeft = numericValue(left);
  const numericRight = numericValue(right);
  if (numericLeft !== null && numericRight !== null) return numericLeft === numericRight;
  return termEquals(left, right);
}

function compareValues(left: RdfTerm | undefined, right: RdfTerm | undefined, op: ComparisonOp): boolean {
  if (left === undefined || right === undefined) return false;
  if (op === '=') return valueEquals(left, right);
  if (op === '!=') return !valueEquals(left, right);
  const numericLeft = numericValue(left);
  const numericRight = numericValue(right);
  let order: number;
  if (numericLeft !== null && numericRight !== null) {
    order = numericLeft < numericRight ? -1 : numericLeft > numericRight ? 1 : 0;
  } else if (left.kind === 'literal' && right.kind === 'literal') {
    order = left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
  } else {
    return false;
  }
  if (op === '<') return order < 0;
  if (op === '<=') return order <= 0;
  if (op === '>') return order > 0;
  return order >= 0;
}

function booleanLiteral(value: boolean): RdfTerm {
  return { kind: 'literal', value: value ? 'true' : 'false', datatype: `${XSD_NAMESPACE}boolean`, language: null };
}

function numericTerm(value: number, integer: boolean): RdfTerm {
  return {
    kind: 'literal',
    value: String(value),
    datatype: `${XSD_NAMESPACE}${integer ? 'integer' : 'decimal'}`,
    language: null,
  };
}

function effectiveBoolean(term: RdfTerm | undefined): boolean {
  if (term === undefined || term.kind !== 'literal') return false;
  const numeric = numericValue(term);
  if (numeric !== null) return numeric !== 0;
  if (term.datatype === `${XSD_NAMESPACE}boolean`) return term.value === 'true' || term.value === '1';
  return term.value.length > 0;
}

function isIntegerTerm(term: RdfTerm): boolean {
  return term.kind === 'literal' && term.datatype === `${XSD_NAMESPACE}integer`;
}

function isStringLiteral(term: RdfTerm): term is RdfLiteral {
  return (
    term.kind === 'literal' &&
    (term.datatype === null || term.datatype === XSD_STRING_IRI || term.language !== null)
  );
}

function arithmeticValue(
  op: '+' | '-' | '*' | '/',
  left: RdfTerm | undefined,
  right: RdfTerm | undefined,
): RdfTerm | undefined {
  if (left === undefined || right === undefined) return undefined;
  const a = numericValue(left);
  const b = numericValue(right);
  if (a === null || b === null) return undefined;
  const bothInteger = isIntegerTerm(left) && isIntegerTerm(right);
  if (op === '/') {
    if (b === 0) return undefined;
    return numericTerm(a / b, false);
  }
  if (op === '+') return numericTerm(a + b, bothInteger);
  if (op === '-') return numericTerm(a - b, bothInteger);
  return numericTerm(a * b, bothInteger);
}

function evalValue(expr: ValueExpr, binding: Binding, ctx: EvalContext): RdfTerm | undefined {
  switch (expr.kind) {
    case 'term':
      return termOfExpr(expr.term, binding);
    case 'or': {
      if (effectiveBoolean(evalValue(expr.left, binding, ctx))) return booleanLiteral(true);
      return booleanLiteral(effectiveBoolean(evalValue(expr.right, binding, ctx)));
    }
    case 'and': {
      if (!effectiveBoolean(evalValue(expr.left, binding, ctx))) return booleanLiteral(false);
      return booleanLiteral(effectiveBoolean(evalValue(expr.right, binding, ctx)));
    }
    case 'not':
      return booleanLiteral(!effectiveBoolean(evalValue(expr.expr, binding, ctx)));
    case 'compare':
      return booleanLiteral(
        compareValues(evalValue(expr.left, binding, ctx), evalValue(expr.right, binding, ctx), expr.op),
      );
    case 'in': {
      const left = evalValue(expr.expr, binding, ctx);
      if (left === undefined) return undefined;
      let errored = false;
      for (const arg of expr.args) {
        const right = evalValue(arg, binding, ctx);
        if (right === undefined) {
          errored = true;
          continue;
        }
        if (valueEquals(left, right)) return booleanLiteral(!expr.negated);
      }
      if (errored) return undefined;
      return booleanLiteral(expr.negated);
    }
    case 'exists': {
      const found = evaluateGroup(expr.group, [new Map(binding)], ctx).length > 0;
      return booleanLiteral(expr.negated ? !found : found);
    }
    case 'bound':
      return booleanLiteral(binding.has(expr.name));
    case 'regex': {
      const term = evalValue(expr.expr, binding, ctx);
      if (term === undefined) return undefined;
      if (term.kind === 'bnode') return undefined;
      const lexical = term.kind === 'iri' ? term.iri : term.value;
      return booleanLiteral(new RegExp(expr.pattern, expr.flags).test(lexical));
    }
    case 'arith':
      return arithmeticValue(
        expr.op,
        evalValue(expr.left, binding, ctx),
        evalValue(expr.right, binding, ctx),
      );
    case 'neg':
    case 'plus': {
      const term = evalValue(expr.expr, binding, ctx);
      if (term === undefined) return undefined;
      const numeric = numericValue(term);
      if (numeric === null) return undefined;
      return numericTerm(expr.kind === 'neg' ? -numeric : numeric, isIntegerTerm(term));
    }
    case 'str': {
      const term = evalValue(expr.expr, binding, ctx);
      if (term === undefined || term.kind === 'bnode') return undefined;
      return { kind: 'literal', value: term.kind === 'iri' ? term.iri : term.value, datatype: null, language: null };
    }
    case 'lang': {
      const term = evalValue(expr.expr, binding, ctx);
      if (term === undefined || term.kind !== 'literal') return undefined;
      return { kind: 'literal', value: term.language ?? '', datatype: null, language: null };
    }
    case 'datatype': {
      const term = evalValue(expr.expr, binding, ctx);
      if (term === undefined || term.kind !== 'literal') return undefined;
      if (term.datatype !== null) return { kind: 'iri', iri: term.datatype };
      if (term.language !== null) return { kind: 'iri', iri: RDF_LANGSTRING_IRI };
      return { kind: 'iri', iri: XSD_STRING_IRI };
    }
    case 'strlen': {
      const term = evalValue(expr.expr, binding, ctx);
      if (term === undefined || !isStringLiteral(term)) return undefined;
      return integerTerm([...term.value].length);
    }
    case 'ucase':
    case 'lcase': {
      const term = evalValue(expr.expr, binding, ctx);
      if (term === undefined || !isStringLiteral(term)) return undefined;
      const value = expr.kind === 'ucase' ? term.value.toUpperCase() : term.value.toLowerCase();
      return { ...term, value };
    }
    case 'concat': {
      const parts: RdfTerm[] = [];
      for (const arg of expr.args) {
        const value = evalValue(arg, binding, ctx);
        if (value === undefined) return undefined;
        parts.push(value);
      }
      let lexical = '';
      let language: string | null = null;
      let hasTag = false;
      let mixed = false;
      for (const part of parts) {
        if (!isStringLiteral(part)) return undefined;
        lexical += part.value;
        if (part.language === null) {
          mixed = true;
        } else if (!hasTag) {
          hasTag = true;
          language = part.language;
        } else if (language !== part.language) {
          mixed = true;
        }
      }
      const resultLanguage = hasTag && !mixed ? language : null;
      return {
        kind: 'literal',
        value: lexical,
        datatype: resultLanguage === null ? XSD_STRING_IRI : null,
        language: resultLanguage,
      };
    }
    case 'if': {
      const cond = evalValue(expr.cond, binding, ctx);
      if (cond === undefined) return undefined;
      return evalValue(effectiveBoolean(cond) ? expr.then : expr.otherwise, binding, ctx);
    }
    case 'coalesce': {
      for (const arg of expr.args) {
        const value = evalValue(arg, binding, ctx);
        if (value !== undefined) return value;
      }
      return undefined;
    }
    case 'is-iri': {
      const term = evalValue(expr.expr, binding, ctx);
      if (term === undefined) return undefined;
      return booleanLiteral(term.kind === 'iri');
    }
    case 'is-literal': {
      const term = evalValue(expr.expr, binding, ctx);
      if (term === undefined) return undefined;
      return booleanLiteral(term.kind === 'literal');
    }
    case 'builtin': {
      if (expr.name === 'BNODE') {
        if (expr.args.length === 0) {
          ctx.bnodeCounter += 1;
          return { kind: 'bnode', label: `q${ctx.bnodeCounter}` };
        }
        const arg = evalValue(expr.args[0]!, binding, ctx);
        if (arg === undefined || !isSimpleStringLiteral(arg)) return undefined;
        let scope = ctx.bnodeScopes.get(binding);
        if (scope === undefined) {
          scope = new Map<string, RdfBnode>();
          ctx.bnodeScopes.set(binding, scope);
        }
        let node = scope.get(arg.value);
        if (node === undefined) {
          ctx.bnodeCounter += 1;
          node = { kind: 'bnode', label: `q${ctx.bnodeCounter}` };
          scope.set(arg.value, node);
        }
        return node;
      }
      const args: (RdfTerm | undefined)[] = expr.args.map((arg) => evalValue(arg, binding, ctx));
      if (args.some((arg) => arg === undefined)) return undefined;
      return evaluateBuiltin(expr.name, args as RdfTerm[], ctx);
    }
    case 'call': {
      const cast = castFunction(expr.iri);
      if (cast === null) {
        throw new NovaError('E_SEMANTIC_UNSUPPORTED', `extension function ${expr.iri} is not supported`, {
          feature: 'EXTENSION_FUNCTION',
          function: expr.iri,
        });
      }
      const args: (RdfTerm | undefined)[] = expr.args.map((arg) => evalValue(arg, binding, ctx));
      if (args.length !== 1 || args[0] === undefined) return undefined;
      return evaluateCast(cast, args[0]);
    }
    case 'agg':
      return aggregateValue(expr, ctx.aggregateMembers ?? [], ctx);
  }
}

function termLexical(term: RdfTerm): string {
  if (term.kind === 'iri') return term.iri;
  if (term.kind === 'bnode') return serializeTerm(term);
  return term.value;
}

const XSD_CASTS: ReadonlySet<string> = new Set([
  'boolean',
  'integer',
  'decimal',
  'double',
  'float',
  'string',
]);

function castFunction(iri: string): string | null {
  if (!iri.startsWith(XSD_NAMESPACE)) return null;
  const local = iri.slice(XSD_NAMESPACE.length);
  return XSD_CASTS.has(local) ? local : null;
}

const XSD_INTEGER_LEXICAL = /^[+-]?[0-9]+$/;
const XSD_DECIMAL_LEXICAL = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;
const XSD_DOUBLE_LEXICAL = /^(?:[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|[+-]?INF|NaN)$/;
const NUMERIC_CAST_IRIS: ReadonlySet<string> = new Set([
  `${XSD_NAMESPACE}integer`,
  `${XSD_NAMESPACE}decimal`,
  `${XSD_NAMESPACE}double`,
  `${XSD_NAMESPACE}float`,
]);

function canonicalDouble(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return 'INF';
  if (value === Number.NEGATIVE_INFINITY) return '-INF';
  if (value === 0) return '0.0E0';
  const [mantissa, exponent] = value.toExponential().split('e') as [string, string];
  const normalized = mantissa.includes('.') ? mantissa : `${mantissa}.0`;
  return `${normalized}E${Number(exponent)}`;
}

function canonicalDecimal(value: number): string {
  if (Number.isInteger(value)) return `${value}.0`;
  return String(value);
}

function castFromString(raw: string, target: string): number | null {
  const lexical = raw.trim();
  switch (target) {
    case 'integer':
      return XSD_INTEGER_LEXICAL.test(lexical) ? Number(lexical) : null;
    case 'decimal':
      return XSD_DECIMAL_LEXICAL.test(lexical) ? Number(lexical) : null;
    default:
      if (!XSD_DOUBLE_LEXICAL.test(lexical)) return null;
      if (lexical === 'INF' || lexical === '+INF') return Number.POSITIVE_INFINITY;
      if (lexical === '-INF') return Number.NEGATIVE_INFINITY;
      if (lexical === 'NaN') return Number.NaN;
      return Number(lexical);
  }
}

function evaluateCast(target: string, term: RdfTerm): RdfTerm | undefined {
  const literalCast = (value: string, datatype: string | null): RdfTerm => ({
    kind: 'literal',
    value,
    datatype,
    language: null,
  });
  if (target === 'string') {
    if (term.kind === 'iri') return literalCast(term.iri, null);
    if (term.kind === 'bnode') return undefined;
    if (term.datatype === `${XSD_NAMESPACE}boolean`) {
      const truthy = term.value === 'true' || term.value === '1';
      return literalCast(truthy ? 'true' : 'false', null);
    }
    if (term.datatype !== null && NUMERIC_CAST_IRIS.has(term.datatype)) {
      const numeric = Number(term.value);
      if (!Number.isFinite(numeric)) return literalCast(term.value, null);
      return literalCast(String(numeric), null);
    }
    return literalCast(term.value, null);
  }
  if (term.kind !== 'literal' || term.language !== null) return undefined;
  if (term.datatype === `${XSD_NAMESPACE}boolean`) {
    const truthy = term.value === 'true' || term.value === '1';
    if (target === 'boolean') return booleanLiteral(truthy);
    const numeric = truthy ? 1 : 0;
    if (target === 'integer') return literalCast(String(numeric), `${XSD_NAMESPACE}integer`);
    if (target === 'decimal') return literalCast(canonicalDecimal(numeric), `${XSD_NAMESPACE}decimal`);
    return literalCast(canonicalDouble(numeric), `${XSD_NAMESPACE}${target}`);
  }
  if (term.datatype === null || term.datatype === XSD_STRING_IRI) {
    if (target === 'boolean') {
      const lexical = term.value.trim();
      if (lexical === 'true' || lexical === '1') return booleanLiteral(true);
      if (lexical === 'false' || lexical === '0') return booleanLiteral(false);
      return undefined;
    }
    const parsed = castFromString(term.value, target);
    if (parsed === null) return undefined;
    if (target === 'integer') return literalCast(String(parsed), `${XSD_NAMESPACE}integer`);
    if (target === 'decimal') return literalCast(canonicalDecimal(parsed), `${XSD_NAMESPACE}decimal`);
    return literalCast(canonicalDouble(parsed), `${XSD_NAMESPACE}${target}`);
  }
  if (term.datatype === null || !NUMERIC_CAST_IRIS.has(term.datatype)) return undefined;
  const lexical = term.value.trim();
  const numeric =
    lexical === 'INF' || lexical === '+INF'
      ? Number.POSITIVE_INFINITY
      : lexical === '-INF'
        ? Number.NEGATIVE_INFINITY
        : lexical === 'NaN'
          ? Number.NaN
          : Number(lexical);
  if (Number.isNaN(numeric) && lexical !== 'NaN') return undefined;
  if (target === 'boolean') return booleanLiteral(numeric !== 0 && !Number.isNaN(numeric));
  if (target === 'integer') {
    if (!Number.isFinite(numeric)) return undefined;
    const truncated = Math.trunc(numeric);
    return literalCast(String(truncated === 0 ? 0 : truncated), `${XSD_NAMESPACE}integer`);
  }
  if (target === 'decimal') {
    if (!Number.isFinite(numeric)) return undefined;
    return literalCast(canonicalDecimal(numeric), `${XSD_NAMESPACE}decimal`);
  }
  return literalCast(canonicalDouble(numeric), `${XSD_NAMESPACE}${target}`);
}

function isSimpleStringLiteral(term: RdfTerm): term is RdfLiteral {
  return (
    term.kind === 'literal' &&
    term.language === null &&
    (term.datatype === null || term.datatype === XSD_STRING_IRI)
  );
}

function simpleString(term: RdfTerm): string | null {
  if (term.kind !== 'literal' || term.language !== null) return null;
  if (term.datatype !== null && term.datatype !== XSD_STRING_IRI) return null;
  return term.value;
}

function stringTerm(term: RdfTerm): RdfLiteral | null {
  if (term.kind !== 'literal') return null;
  if (term.datatype !== null && term.datatype !== XSD_STRING_IRI && term.language === null) return null;
  return term;
}

function stringResultLike(source: RdfLiteral, value: string): RdfTerm {
  return { kind: 'literal', value, datatype: source.datatype, language: source.language };
}

function compatibleStringPair(
  left: RdfTerm,
  right: RdfTerm,
): { readonly left: RdfLiteral; readonly right: RdfLiteral } | null {
  const a = stringTerm(left);
  const b = stringTerm(right);
  if (a === null || b === null) return null;
  if (b.language !== null && (a.language === null || a.language.toLowerCase() !== b.language.toLowerCase())) {
    return null;
  }
  return { left: a, right: b };
}

function evaluateBuiltin(name: BuiltinName, args: readonly RdfTerm[], ctx: EvalContext): RdfTerm | undefined {
  const first = args[0]!;
  switch (name) {
    case 'STRDT': {
      const lexical = simpleString(first);
      const datatype = args[1]!;
      if (lexical === null || datatype.kind !== 'iri') return undefined;
      return { kind: 'literal', value: lexical, datatype: datatype.iri, language: null };
    }
    case 'STRLANG': {
      const lexical = simpleString(first);
      const tag = simpleString(args[1]!);
      if (lexical === null || tag === null || tag.length === 0) return undefined;
      return { kind: 'literal', value: lexical, datatype: null, language: tag };
    }
    case 'STRSTARTS':
    case 'STRENDS':
    case 'CONTAINS': {
      const pair = compatibleStringPair(first, args[1]!);
      if (pair === null) return undefined;
      if (name === 'STRSTARTS') return booleanLiteral(pair.left.value.startsWith(pair.right.value));
      if (name === 'STRENDS') return booleanLiteral(pair.left.value.endsWith(pair.right.value));
      return booleanLiteral(pair.left.value.includes(pair.right.value));
    }
    case 'STRBEFORE':
    case 'STRAFTER': {
      const pair = compatibleStringPair(first, args[1]!);
      if (pair === null) return undefined;
      const index = pair.left.value.indexOf(pair.right.value);
      if (index < 0) return { kind: 'literal', value: '', datatype: null, language: null };
      const value =
        name === 'STRBEFORE'
          ? pair.left.value.slice(0, index)
          : pair.left.value.slice(index + pair.right.value.length);
      return stringResultLike(pair.left, value);
    }
    case 'SUBSTR': {
      const source = stringTerm(first);
      const start = args[1]!.kind === 'literal' ? numericValue(args[1]!) : null;
      if (source === null || start === null) return undefined;
      let length: number | null = null;
      if (args.length === 3) {
        length = args[2]!.kind === 'literal' ? numericValue(args[2]!) : null;
        if (length === null) return undefined;
      }
      const startRounded = Math.round(start);
      const endRounded = length === null ? Number.POSITIVE_INFINITY : startRounded + Math.round(length);
      let position = 1;
      let out = '';
      for (const ch of [...source.value]) {
        if (position >= startRounded && position < endRounded) out += ch;
        position += 1;
      }
      return stringResultLike(source, out);
    }
    case 'REPLACE': {
      const source = stringTerm(first);
      const pattern = simpleString(args[1]!);
      const replacement = simpleString(args[2]!);
      let flags = '';
      if (args.length === 4) {
        const rawFlags = simpleString(args[3]!);
        if (rawFlags === null) return undefined;
        for (const flag of rawFlags) {
          if (flag !== 'i' && flag !== 'm' && flag !== 's' && flag !== 'x') return undefined;
          if (flag === 'x') continue;
          if (!flags.includes(flag)) flags += flag;
        }
      }
      if (source === null || pattern === null || replacement === null) return undefined;
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, `${flags}g`);
      } catch {
        return undefined;
      }
      return stringResultLike(source, source.value.replace(regex, replacement));
    }
    case 'ENCODE_FOR_URI': {
      const source = stringTerm(first);
      if (source === null) return undefined;
      const encoded = encodeURIComponent(source.value).replace(/[!'()*]/g, (ch) => {
        return `%${ch.charCodeAt(0).toString(16).toUpperCase()}`;
      });
      return { kind: 'literal', value: encoded, datatype: XSD_STRING_IRI, language: null };
    }
    case 'LANGMATCHES': {
      const tag = simpleString(first);
      const range = simpleString(args[1]!);
      if (tag === null || range === null) return undefined;
      if (range === '*') return booleanLiteral(tag.length > 0);
      const lowerTag = tag.toLowerCase();
      const lowerRange = range.toLowerCase();
      return booleanLiteral(lowerTag === lowerRange || lowerTag.startsWith(`${lowerRange}-`));
    }
    case 'SAMETERM':
      return booleanLiteral(termEquals(first, args[1]!));
    case 'ISNUMERIC':
      return booleanLiteral(first.kind === 'literal' && numericValue(first) !== null);
    case 'ABS': {
      const value = first.kind === 'literal' ? numericValue(first) : null;
      if (value === null) return undefined;
      return numericTerm(Math.abs(value), isIntegerTerm(first));
    }
    case 'CEIL':
    case 'FLOOR':
    case 'ROUND': {
      const value = first.kind === 'literal' ? numericValue(first) : null;
      if (value === null) return undefined;
      const rounded = name === 'CEIL' ? Math.ceil(value) : name === 'FLOOR' ? Math.floor(value) : Math.round(value);
      return numericTerm(rounded, isIntegerTerm(first));
    }
    case 'MD5':
    case 'SHA1':
    case 'SHA256':
    case 'SHA384':
    case 'SHA512': {
      const source = stringTerm(first);
      if (source === null) return undefined;
      const algorithm = name.toLowerCase();
      return {
        kind: 'literal',
        value: createHash(algorithm).update(source.value, 'utf8').digest('hex'),
        datatype: null,
        language: null,
      };
    }
    case 'YEAR':
    case 'MONTH':
    case 'DAY':
    case 'HOURS':
    case 'MINUTES':
    case 'SECONDS': {
      const parts = dateTimeParts(first);
      if (parts === null) return undefined;
      switch (name) {
        case 'YEAR':
          return integerTerm(Number(parts.year));
        case 'MONTH':
          return integerTerm(Number(parts.month));
        case 'DAY':
          return integerTerm(Number(parts.day));
        case 'HOURS':
          return integerTerm(Number(parts.hours));
        case 'MINUTES':
          return integerTerm(Number(parts.minutes));
        default:
          return { kind: 'literal', value: String(Number(parts.seconds)), datatype: XSD_DECIMAL_IRI, language: null };
      }
    }
    case 'TIMEZONE': {
      const parts = dateTimeParts(first);
      if (parts === null || parts.zone === undefined) return undefined;
      if (parts.zone === 'Z') {
        return { kind: 'literal', value: 'PT0S', datatype: XSD_DAYTIME_DURATION_IRI, language: null };
      }
      const sign = parts.zone[0] === '-' ? '-' : '';
      const hours = Number(parts.zone.slice(1, 3));
      const minutes = Number(parts.zone.slice(4, 6));
      let body = '';
      if (hours > 0) body += `${hours}H`;
      if (minutes > 0) body += `${minutes}M`;
      const value = body === '' ? 'PT0S' : `${sign}PT${body}`;
      return { kind: 'literal', value, datatype: XSD_DAYTIME_DURATION_IRI, language: null };
    }
    case 'TZ': {
      const parts = dateTimeParts(first);
      if (parts === null) return undefined;
      return { kind: 'literal', value: parts.zone ?? '', datatype: null, language: null };
    }
    case 'NOW': {
      if (ctx.now === null) ctx.now = new Date().toISOString();
      return { kind: 'literal', value: ctx.now, datatype: XSD_DATETIME_IRI, language: null };
    }
    case 'RAND':
      return { kind: 'literal', value: String(Math.random()), datatype: XSD_DOUBLE_IRI, language: null };
    case 'UUID':
      return { kind: 'iri', iri: `urn:uuid:${randomUUID()}` };
    case 'STRUUID':
      return { kind: 'literal', value: randomUUID(), datatype: null, language: null };
    case 'IRI':
    case 'URI': {
      if (first.kind === 'iri') return first;
      if (first.kind !== 'literal') return undefined;
      if (first.language !== null) return undefined;
      if (first.datatype !== null && first.datatype !== XSD_STRING_IRI) return undefined;
      return { kind: 'iri', iri: resolveIri(first.value, ctx.baseIri) };
    }
  }
}

const DATE_TIME_PATTERN = /^(-?\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:\d{2})?$/;

function dateTimeParts(term: RdfTerm): {
  readonly year: string;
  readonly month: string;
  readonly day: string;
  readonly hours: string;
  readonly minutes: string;
  readonly seconds: string;
  readonly zone: string | undefined;
} | null {
  if (term.kind !== 'literal' || term.datatype !== XSD_DATETIME_IRI) return null;
  const match = DATE_TIME_PATTERN.exec(term.value);
  if (match === null) return null;
  return {
    year: match[1]!,
    month: match[2]!,
    day: match[3]!,
    hours: match[4]!,
    minutes: match[5]!,
    seconds: match[6]!,
    zone: match[7],
  };
}

function evalExpr(expr: ValueExpr, binding: Binding, ctx: EvalContext): boolean {
  return effectiveBoolean(evalValue(expr, binding, ctx));
}

function minusCompatible(left: Binding, right: Binding): boolean {
  let shared = false;
  for (const [name, value] of right) {
    const existing = left.get(name);
    if (existing === undefined) continue;
    if (!termEquals(existing, value)) return false;
    shared = true;
  }
  return shared;
}

function joinSolutionSets(
  left: readonly ReadonlyMap<string, RdfTerm>[],
  right: readonly ReadonlyMap<string, RdfTerm>[],
): Binding[] {
  const out: Binding[] = [];
  for (const l of left) {
    for (const r of right) {
      let compatible = true;
      for (const [name, value] of r) {
        const existing = l.get(name);
        if (existing !== undefined && !termEquals(existing, value)) {
          compatible = false;
          break;
        }
      }
      if (!compatible) continue;
      const merged = new Map(l);
      for (const [name, value] of r) merged.set(name, value);
      out.push(merged);
    }
  }
  return out;
}

/**
 * Collect variables that every solution of a group graph pattern is guaranteed
 * to bind. Used to decide which SERVICE variables can be pushed down safely:
 * filtering a remote solution that leaves a variable unbound would lose rows
 * that the local join keeps. UNION keeps only the intersection of its branches;
 * OPTIONAL, MINUS, FILTER, BIND (whose expression may error) and nested SERVICE
 * clauses contribute nothing.
 */
function certainPatternVars(group: PatternGroup, out: Set<string>): void {
  for (const element of group.elements) {
    switch (element.kind) {
      case 'triple':
        if (element.subject.kind === 'var') out.add(element.subject.name);
        if (element.path.kind === 'var') out.add(element.path.name);
        if (element.object.kind === 'var') out.add(element.object.name);
        break;
      case 'values':
        for (let column = 0; column < element.variables.length; column += 1) {
          if (element.rows.length === 0) break;
          if (element.rows.every((row) => row[column] !== null)) out.add(element.variables[column]!);
        }
        break;
      case 'group':
        certainPatternVars(element.group, out);
        break;
      case 'graph':
        if (element.name.kind === 'var') out.add(element.name.name);
        certainPatternVars(element.group, out);
        break;
      case 'union': {
        if (element.branches.length === 0) break;
        const branches = element.branches.map((branch) => {
          const vars = new Set<string>();
          certainPatternVars(branch, vars);
          return vars;
        });
        for (const name of branches[0]!) {
          if (branches.every((vars) => vars.has(name))) out.add(name);
        }
        break;
      }
      case 'subquery': {
        const inner = new Set<string>();
        certainPatternVars(element.query.group, inner);
        if (element.query.star) {
          for (const name of inner) out.add(name);
        }
        for (const item of element.query.projection) {
          if (item.kind === 'var' && inner.has(item.name)) out.add(item.name);
        }
        break;
      }
      default:
        break;
    }
  }
}

/**
 * Build the pushdown seed for one constant SERVICE clause from the left-hand
 * solutions at the join point. Returns null when nothing can be pushed without
 * risking lost rows or unbounded query growth: empty left side, no shared
 * certainly-bound variable, a blank-node term, or more than
 * `maxRows * maxChunks` distinct tuples (larger sets are chunked up to that cap).
 */
function computeServiceSeed(
  scope: PatternGroup,
  solutions: readonly ReadonlyMap<string, RdfTerm>[],
  limits: SparqlServicePushdownLimits,
): SparqlServiceSeed | null {
  if (solutions.length === 0) return null;
  const certain = new Set<string>();
  certainPatternVars(scope, certain);
  if (certain.size === 0) return null;
  const variables = [...certain]
    .filter((name) =>
      solutions.every((solution) => {
        const term = solution.get(name);
        return term !== undefined && term.kind !== 'bnode';
      }),
    )
    .sort();
  if (variables.length === 0) return null;
  const seen = new Set<string>();
  const rows: (readonly RdfTerm[])[] = [];
  for (const solution of solutions) {
    const tuple = variables.map((name) => solution.get(name)!);
    const key = tuple.map((term) => serializeTerm(term)).join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    if (rows.length >= limits.maxRows * limits.maxChunks) return null;
    rows.push(tuple);
  }
  return { variables, rows };
}

function isCommutativeJoin(element: GroupElement): boolean {
  return element.kind === 'triple' || element.kind === 'values' || element.kind === 'service';
}

/**
 * Estimated join cost of one constant-endpoint SERVICE clause: the number of
 * prefetched slice bindings multiplied by `1 + risk`, where `risk` is the
 * endpoint's observed p95 latency pressure in `[0, 1]` when a `serviceRisk`
 * callback supplies one. Missing, failed or variable-endpoint slices return
 * null so the scheduler keeps the source order for that segment.
 */
function serviceJoinCost(
  element: GroupElement,
  remote: ReadonlyMap<string, SparqlRemoteSlice> | undefined,
  serviceRisk?: (endpointIri: string) => number | undefined,
): number | null {
  if (element.kind !== 'service' || element.iri === null || remote === undefined) return null;
  const slice = remote.get(element.key);
  if (slice === undefined || !slice.ok) return null;
  const rows = slice.bindings.length;
  const rawRisk = serviceRisk?.(element.iri);
  if (rawRisk === undefined || !Number.isFinite(rawRisk)) return rows;
  const risk = Math.min(1, Math.max(0, rawRisk));
  return rows * (1 + risk);
}

/**
 * Within each contiguous commutative-join segment (triples, VALUES and SERVICE
 * clauses), run triples and VALUES before SERVICE clauses. Constant-endpoint
 * SERVICE clauses are then ordered by ascending join cost (ties keep source
 * order), so the smaller and less latent remote result participates in the
 * multi-set join first and intermediate solutions stay bounded. The cost
 * model only applies when every SERVICE clause in the segment is a constant
 * endpoint with a successful slice; otherwise the source order is preserved.
 * Multi-set join is commutative, so the resulting multiset is unchanged;
 * order-sensitive operators (FILTER, BIND, OPTIONAL, MINUS, UNION, GRAPH,
 * groups and subqueries) terminate a segment and are never crossed. This lets
 * pushdown seeds and endpoint probes observe local left-hand bindings even
 * when the SERVICE clause appears first in the query text.
 */
function reorderServiceJoins(
  elements: readonly GroupElement[],
  remote?: ReadonlyMap<string, SparqlRemoteSlice>,
  serviceRisk?: (endpointIri: string) => number | undefined,
): readonly GroupElement[] {
  const ordered: GroupElement[] = [];
  let index = 0;
  while (index < elements.length) {
    let end = index;
    while (end < elements.length && isCommutativeJoin(elements[end]!)) end += 1;
    if (end === index) {
      ordered.push(elements[index]!);
      index += 1;
      continue;
    }
    const segment = elements.slice(index, end);
    if (segment.some((element) => element.kind === 'service')) {
      const plain = segment.filter((element) => element.kind !== 'service');
      const services = segment.filter((element) => element.kind === 'service');
      const costs = services.map((element) => serviceJoinCost(element, remote, serviceRisk));
      if (services.length > 1 && costs.every((cost) => cost !== null)) {
        ordered.push(
          ...plain,
          ...services
            .map((element, order) => ({ element, cost: costs[order]!, order }))
            .sort((left, right) => left.cost - right.cost || left.order - right.order)
            .map((entry) => entry.element),
        );
      } else {
        ordered.push(...plain, ...services);
      }
    } else {
      ordered.push(...segment);
    }
    index = end;
  }
  return ordered;
}

function evaluateGroup(group: PatternGroup, initial: readonly Binding[], ctx: EvalContext): Binding[] {
  let solutions: Binding[] = [...initial];
  const filters: ValueExpr[] = [];
  for (const element of reorderServiceJoins(group.elements, ctx.remote, ctx.serviceRisk)) {
    switch (element.kind) {
      case 'triple':
        solutions = joinTriple(solutions, element.subject, element.path, element.object, ctx);
        break;
      case 'filter':
        filters.push(element.expr);
        break;
      case 'bind': {
        const out: Binding[] = [];
        for (const solution of solutions) {
          const value = evalValue(element.expr, solution, ctx);
          if (value === undefined) {
            out.push(solution);
            continue;
          }
          const extended = new Map(solution);
          extended.set(element.name, value);
          out.push(extended);
        }
        solutions = out;
        break;
      }
      case 'values':
        solutions = joinSolutionSets(solutions, evaluateValues(element));
        break;
      case 'minus': {
        const right = evaluateGroup(element.group, [new Map()], ctx);
        solutions = solutions.filter((left) => !right.some((candidate) => minusCompatible(left, candidate)));
        break;
      }
      case 'optional': {
        const right = evaluateGroup(element.group, [new Map()], ctx);
        const out: Binding[] = [];
        for (const solution of solutions) {
          const matches = joinSolutionSets([solution], right);
          if (matches.length === 0) out.push(solution);
          else out.push(...matches);
        }
        solutions = out;
        break;
      }
      case 'union': {
        const branches: Binding[] = [];
        for (const branch of element.branches) {
          branches.push(...evaluateGroup(branch, [new Map()], ctx));
        }
        solutions = joinSolutionSets(solutions, branches);
        break;
      }
      case 'group': {
        const nested = evaluateGroup(element.group, [new Map()], ctx);
        solutions = joinSolutionSets(solutions, nested);
        break;
      }
      case 'subquery': {
        const projected = selectSolutions(element.query, ctx);
        solutions = joinSolutionSets(solutions, projected);
        break;
      }
      case 'service': {
        if (ctx.seedServices !== undefined) {
          if (element.iri !== null) {
            const seed = computeServiceSeed(element.scope, solutions, ctx.pushdown);
            if (seed !== null) ctx.seedServices(element.key, seed, null);
            break;
          }
          // The parser guarantees exactly one of iri or variable is set.
          const endpointVariable = element.variable!;
          const byEndpoint = new Map<string, Binding[]>();
          for (const solution of solutions) {
            const endpoint = solution.get(endpointVariable);
            if (endpoint === undefined || endpoint.kind !== 'iri') continue;
            const bucket = byEndpoint.get(endpoint.iri);
            if (bucket === undefined) byEndpoint.set(endpoint.iri, [solution]);
            else bucket.push(solution);
          }
          for (const [endpointIri, bucket] of byEndpoint) {
            const seed = computeServiceSeed(element.scope, bucket, ctx.pushdown);
            if (seed !== null) ctx.seedServices(element.key, seed, endpointIri);
          }
          break;
        }
        if (element.iri !== null) {
          const slice = ctx.remote?.get(element.key);
          if (slice === undefined) {
            if (element.silent) break;
            throw new NovaError('SERVICE_IRI_NOT_ALLOWED', `service endpoint ${element.iri} is not allowed`, {
              allowKey: element.iri,
            });
          }
          if (!slice.ok) {
            if (element.silent) break;
            const failure = slice.error;
            throw new NovaError(failure.code, failure.message, {
              ...(failure.details ?? {}),
              iri: element.iri,
              degraded: failure.details?.degraded === true,
            });
          }
          for (const binding of slice.bindings) {
            for (const name of binding.keys()) ctx.federatedVariables.add(name);
          }
          for (const anchor of slice.chunkAnchors ?? [slice.anchor]) {
            if (!ctx.anchors.some((existing) => existing.fetchSnapshotDigest === anchor.fetchSnapshotDigest)) {
              ctx.anchors.push(anchor);
            }
          }
          solutions = joinSolutionSets(solutions, slice.bindings);
          break;
        }
        const variable = element.variable;
        if (variable === null) break;
        const joined: Binding[] = [];
        for (const solution of solutions) {
          const endpoint = solution.get(variable);
          if (endpoint === undefined || endpoint.kind !== 'iri') {
            if (element.silent) joined.push(solution);
            continue;
          }
          const endpointIri = endpoint.iri;
          ctx.probeServices?.(element.key, endpointIri);
          const slice = ctx.remote?.get(serviceSliceKey(element.key, endpointIri));
          if (slice === undefined) {
            if (element.silent || ctx.probeServices !== undefined) {
              joined.push(solution);
              continue;
            }
            throw new NovaError('SERVICE_IRI_NOT_ALLOWED', `service endpoint ${endpointIri} is not allowed`, {
              allowKey: endpointIri,
              iri: endpointIri,
              degraded: false,
            });
          }
          if (!slice.ok) {
            if (element.silent || ctx.probeServices !== undefined) {
              joined.push(solution);
              continue;
            }
            const failure = slice.error;
            throw new NovaError(failure.code, failure.message, {
              ...(failure.details ?? {}),
              iri: endpointIri,
              degraded: failure.details?.degraded === true,
            });
          }
          for (const binding of slice.bindings) {
            for (const name of binding.keys()) ctx.federatedVariables.add(name);
          }
          for (const anchor of slice.chunkAnchors ?? [slice.anchor]) {
            if (!ctx.anchors.some((existing) => existing.fetchSnapshotDigest === anchor.fetchSnapshotDigest)) {
              ctx.anchors.push(anchor);
            }
          }
          joined.push(...joinSolutionSets([solution], slice.bindings));
        }
        solutions = joined;
        break;
      }
      case 'graph': {
        if (element.name.kind === 'iri') {
          const target = ctx.namedGraphs.get(element.name.iri);
          if (target === undefined) {
            solutions = [];
            break;
          }
          solutions = evaluateGroup(element.group, solutions, { ...ctx, graph: target });
          break;
        }
        const variable = element.name.name;
        const combined: Binding[] = [];
        for (const [iri, target] of ctx.namedGraphs) {
          const seeded: Binding[] = [];
          for (const solution of solutions) {
            const bound = solution.get(variable);
            if (bound !== undefined) {
              if (bound.kind === 'iri' && bound.iri === iri) seeded.push(solution);
              continue;
            }
            const extended = new Map(solution);
            extended.set(variable, { kind: 'iri', iri });
            seeded.push(extended);
          }
          if (seeded.length === 0) continue;
          combined.push(...evaluateGroup(element.group, seeded, { ...ctx, graph: target }));
        }
        solutions = combined;
        break;
      }
    }
  }
  if (filters.length > 0) {
    solutions = solutions.filter((solution) => filters.every((expr) => evalExpr(expr, solution, ctx)));
  }
  return solutions;
}

interface ExactNumber {
  readonly units: bigint;
  readonly scale: number;
  readonly integer: boolean;
}

function parseExactNumber(term: RdfTerm): ExactNumber | null {
  if (term.kind !== 'literal' || term.language !== null || term.datatype === null) return null;
  if (numericValue(term) === null) return null;
  if (term.datatype === `${XSD_NAMESPACE}double` || term.datatype === `${XSD_NAMESPACE}float`) return null;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(term.value);
  if (match === null) return null;
  const sign = match[1] === '-' ? -1n : 1n;
  const fraction = match[3] ?? '';
  const units = sign * BigInt(`${match[2]}${fraction}`);
  const integer = fraction.length === 0 && term.datatype !== `${XSD_NAMESPACE}decimal`;
  return { units, scale: fraction.length, integer };
}

function formatScaledDecimal(total: bigint, scale: number): string {
  if (scale === 0) return total.toString();
  const negative = total < 0n;
  const absolute = negative ? -total : total;
  const raw = absolute.toString().padStart(scale + 1, '0');
  const whole = raw.slice(0, raw.length - scale);
  const fraction = raw.slice(raw.length - scale).replace(/0+$/, '');
  const body = fraction.length === 0 ? whole : `${whole}.${fraction}`;
  return negative && body !== '0' ? `-${body}` : body;
}

function sumTerms(terms: readonly RdfTerm[]): RdfTerm {
  const parsed = terms.map(parseExactNumber);
  if (parsed.every((entry) => entry !== null)) {
    const entries = parsed as ExactNumber[];
    const maxScale = entries.reduce((maximum, entry) => Math.max(maximum, entry.scale), 0);
    let total = 0n;
    let allInteger = entries.length > 0;
    for (const entry of entries) {
      if (entry.scale < maxScale) total += entry.units * 10n ** BigInt(maxScale - entry.scale);
      else total += entry.units;
      if (!entry.integer) allInteger = false;
    }
    if (allInteger) {
      return { kind: 'literal', value: total.toString(), datatype: `${XSD_NAMESPACE}integer`, language: null };
    }
    return {
      kind: 'literal',
      value: formatScaledDecimal(total, maxScale),
      datatype: `${XSD_NAMESPACE}decimal`,
      language: null,
    };
  }
  const numbers: number[] = [];
  for (const term of terms) {
    const numeric = numericValue(term);
    if (numeric !== null) numbers.push(numeric);
  }
  const total = numbers.reduce((sum, value) => sum + value, 0);
  return { kind: 'literal', value: String(total), datatype: `${XSD_NAMESPACE}decimal`, language: null };
}

function distinctBindings(members: readonly Binding[]): Binding[] {
  const seen = new Set<string>();
  const out: Binding[] = [];
  for (const member of members) {
    const key = JSON.stringify(
      [...member.entries()]
        .sort(([left], [right]) => compareStrings(left, right))
        .map(([name, term]) => [name, serializeTerm(term)]),
    );
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(member);
  }
  return out;
}

function aggregateArgumentTerms(
  call: AggregateCall,
  members: readonly Binding[],
  ctx: EvalContext,
): RdfTerm[] {
  if (call.arg === '*') return [];
  const terms: RdfTerm[] = [];
  for (const member of members) {
    const value = evalValue(call.arg, member, ctx);
    if (value !== undefined) terms.push(value);
  }
  if (!call.distinct) return terms;
  const unique = new Map<string, RdfTerm>();
  for (const term of terms) unique.set(serializeTerm(term), term);
  return [...unique.values()];
}

function aggregateValue(
  call: AggregateCall,
  members: readonly Binding[],
  ctx: EvalContext,
): RdfTerm | undefined {
  if (call.fn === 'COUNT') {
    if (call.arg === '*') {
      return integerTerm(call.distinct ? distinctBindings(members).length : members.length);
    }
    return integerTerm(aggregateArgumentTerms(call, members, ctx).length);
  }
  const terms = aggregateArgumentTerms(call, members, ctx);
  if (call.fn === 'SAMPLE') return terms.length === 0 ? undefined : terms[0];
  if (call.fn === 'GROUP_CONCAT') {
    const separator = call.separator ?? ' ';
    const joined = terms.map(termLexical).join(separator);
    return { kind: 'literal', value: joined, datatype: XSD_STRING_IRI, language: null };
  }
  if (call.fn === 'MIN' || call.fn === 'MAX') {
    if (terms.length === 0) return undefined;
    let best = terms[0]!;
    for (const term of terms.slice(1)) {
      const order = compareTerms(term, best);
      if (call.fn === 'MIN' ? order < 0 : order > 0) best = term;
    }
    return best;
  }
  if (call.fn === 'SUM') {
    const joinedFromFanout =
      ctx.federatedVariables.size > 0 &&
      members.some((member) => [...ctx.federatedVariables].some((name) => member.has(name)));
    if (joinedFromFanout) {
      throw new NovaError(
        'FANOUT_SUM_REJECTED',
        'SUM cannot aggregate rows joined from cross-DC SERVICE fan-out',
        {
          function: 'SUM',
          federatedVariables: [...ctx.federatedVariables].sort(compareStrings),
          boundary: FEDERATED_INSTANT_BOUNDARY,
        },
      );
    }
    return sumTerms(terms);
  }
  return averageTerms(terms);
}

const AVERAGE_EXTRA_SCALE = 6n;

function averageTerms(terms: readonly RdfTerm[]): RdfTerm | undefined {
  if (terms.length === 0) return integerTerm(0);
  const parsed = terms.map(parseExactNumber);
  if (parsed.every((entry) => entry !== null)) {
    const entries = parsed as ExactNumber[];
    const maxScale = entries.reduce((maximum, entry) => Math.max(maximum, entry.scale), 0);
    let total = 0n;
    for (const entry of entries) {
      total += entry.scale < maxScale ? entry.units * 10n ** BigInt(maxScale - entry.scale) : entry.units;
    }
    const count = BigInt(entries.length);
    const scale = maxScale + Number(AVERAGE_EXTRA_SCALE);
    const scaled = (total * 10n ** AVERAGE_EXTRA_SCALE) / count;
    return {
      kind: 'literal',
      value: formatScaledDecimal(scaled, scale),
      datatype: `${XSD_NAMESPACE}decimal`,
      language: null,
    };
  }
  const numbers: number[] = [];
  for (const term of terms) {
    const numeric = numericValue(term);
    if (numeric !== null) numbers.push(numeric);
  }
  if (numbers.length === 0) return undefined;
  const average = numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
  return { kind: 'literal', value: String(average), datatype: `${XSD_NAMESPACE}decimal`, language: null };
}

function groupMembers(
  groupBy: readonly GroupKey[],
  solutions: readonly Binding[],
  ctx: EvalContext,
): { binding: Binding; members: Binding[] }[] {
  if (groupBy.length === 0) {
    const first = solutions[0];
    return [{ binding: new Map(first === undefined ? [] : first), members: [...solutions] }];
  }
  const groups = new Map<string, { binding: Binding; members: Binding[] }>();
  for (const solution of solutions) {
    const keyParts: string[] = [];
    const values: [string, RdfTerm][] = [];
    for (const groupKey of groupBy) {
      if (groupKey.kind === 'var') {
        const term = solution.get(groupKey.name);
        keyParts.push(term === undefined ? '\u0000' : serializeTerm(term));
        if (term !== undefined) values.push([groupKey.name, term]);
        continue;
      }
      const term = evalValue(groupKey.expr, solution, ctx);
      keyParts.push(term === undefined ? '\u0000' : serializeTerm(term));
      if (term !== undefined && groupKey.alias !== null) values.push([groupKey.alias, term]);
    }
    const key = keyParts.join('\u0001');
    let group = groups.get(key);
    if (group === undefined) {
      const binding: Binding = new Map();
      for (const [name, term] of values) binding.set(name, term);
      group = { binding, members: [] };
      groups.set(key, group);
    }
    group.members.push(solution);
  }
  return [...groups.values()];
}

function evaluateValues(element: ValuesElement): Binding[] {
  const out: Binding[] = [];
  for (const row of element.rows) {
    const binding: Binding = new Map();
    let index = 0;
    for (const value of row) {
      const name = element.variables[index]!;
      index += 1;
      if (value !== null) binding.set(name, value);
    }
    out.push(binding);
  }
  return out;
}

function extendSolutions(query: SelectQuery, solutions: readonly Binding[], ctx: EvalContext): Binding[] {
  const out: Binding[] = [];
  for (const solution of solutions) {
    const extended = new Map(solution);
    for (const item of query.projection) {
      if (item.kind !== 'expr') continue;
      const value = evalValue(item.expr, extended, ctx);
      if (value === undefined) extended.delete(item.alias);
      else extended.set(item.alias, value);
    }
    out.push(extended);
  }
  return out;
}

function projectSolutions(query: SelectQuery, solutions: readonly Binding[]): Binding[] {
  if (query.star) {
    return solutions.map((solution) => {
      const stripped: Binding = new Map();
      for (const [name, term] of solution) {
        if (!isInternalVar(name)) stripped.set(name, term);
      }
      return stripped;
    });
  }
  const out: Binding[] = [];
  for (const solution of solutions) {
    const projected: Binding = new Map();
    for (const item of query.projection) {
      const name = item.kind === 'var' ? item.name : item.alias;
      const term = solution.get(name);
      if (term !== undefined) projected.set(name, term);
    }
    out.push(projected);
  }
  return out;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareLiteralOrder(left: RdfLiteral, right: RdfLiteral): number {
  const numericLeft = numericValue(left);
  const numericRight = numericValue(right);
  if (numericLeft !== null && numericRight !== null) {
    return numericLeft < numericRight ? -1 : numericLeft > numericRight ? 1 : 0;
  }
  if (left.value !== right.value) return left.value < right.value ? -1 : 1;
  return compareStrings(serializeTerm(left), serializeTerm(right));
}

/** SPARQL ORDER BY comparison: unbound < IRI < literal, numeric-aware within literals. */
function compareOrderTerms(left: RdfTerm | undefined, right: RdfTerm | undefined): number {
  if (left === undefined) return right === undefined ? 0 : -1;
  if (right === undefined) return 1;
  const rank = (term: RdfTerm): number => (term.kind === 'bnode' ? 0 : term.kind === 'iri' ? 1 : 2);
  if (rank(left) !== rank(right)) return rank(left) - rank(right);
  if (left.kind === 'bnode' && right.kind === 'bnode') return compareStrings(left.label, right.label);
  if (left.kind === 'iri' && right.kind === 'iri') return compareStrings(left.iri, right.iri);
  if (left.kind === 'literal' && right.kind === 'literal') return compareLiteralOrder(left, right);
  return 0;
}

function orderSolutions(solutions: readonly Binding[], orderBy: readonly OrderCondition[], ctx: EvalContext): Binding[] {
  if (orderBy.length === 0) return [...solutions];
  const keyed = solutions.map((binding, index) => ({
    binding,
    index,
    keys: orderBy.map((condition) => evalValue(condition.expr, binding, ctx)),
  }));
  keyed.sort((left, right) => {
    for (let position = 0; position < orderBy.length; position += 1) {
      const condition = orderBy[position]!;
      const order = compareOrderTerms(left.keys[position], right.keys[position]);
      if (order !== 0) return condition.descending ? -order : order;
    }
    return left.index - right.index;
  });
  return keyed.map((entry) => entry.binding);
}

function projectionNames(query: SelectQuery, binding: Binding): readonly string[] {
  if (query.star) return [...binding.keys()].filter((name) => !isInternalVar(name)).sort(compareStrings);
  return query.projection.map((item) => (item.kind === 'var' ? item.name : item.alias));
}

function distinctSolutions(query: SelectQuery, solutions: readonly Binding[]): Binding[] {
  const seen = new Set<string>();
  const out: Binding[] = [];
  for (const solution of solutions) {
    const key = JSON.stringify(
      projectionNames(query, solution).map((name) => {
        const term = solution.get(name);
        return term === undefined ? null : serializeTerm(term);
      }),
    );
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(solution);
  }
  return out;
}

interface AggregateRow {
  readonly binding: Binding;
  readonly members: readonly Binding[];
}

function aggregateSolutions(
  query: SelectQuery,
  solutions: readonly Binding[],
  ctx: EvalContext,
): AggregateRow[] {
  const rows: AggregateRow[] = [];
  for (const group of groupMembers(query.groupBy, solutions, ctx)) {
    const groupCtx: EvalContext = { ...ctx, aggregateMembers: group.members };
    const starts =
      query.trailingValues === null
        ? [group.binding]
        : joinSolutionSets([group.binding], evaluateValues(query.trailingValues));
    for (const start of starts) {
      const base = new Map(start);
      for (const item of query.projection) {
        if (item.kind !== 'expr') continue;
        const value = evalValue(item.expr, base, groupCtx);
        if (value === undefined) base.delete(item.alias);
        else base.set(item.alias, value);
      }
      if (query.having.some((expr) => !effectiveBoolean(evalValue(expr, base, groupCtx)))) continue;
      rows.push({ binding: base, members: group.members });
    }
  }
  return rows;
}

function orderAggregateRows(
  query: SelectQuery,
  rows: readonly AggregateRow[],
  ctx: EvalContext,
): AggregateRow[] {
  if (query.orderBy.length === 0) return [...rows];
  const keyed = rows.map((row, index) => ({
    row,
    index,
    keys: query.orderBy.map((condition) =>
      evalValue(condition.expr, row.binding, { ...ctx, aggregateMembers: row.members }),
    ),
  }));
  keyed.sort((left, right) => {
    for (let position = 0; position < query.orderBy.length; position += 1) {
      const condition = query.orderBy[position]!;
      const order = compareOrderTerms(left.keys[position], right.keys[position]);
      if (order !== 0) return condition.descending ? -order : order;
    }
    return left.index - right.index;
  });
  return keyed.map((entry) => entry.row);
}

function sliceSolutions(query: SelectQuery, solutions: readonly Binding[]): Binding[] {
  const offset = query.offset ?? 0;
  const end = query.limit === null ? undefined : offset + query.limit;
  return solutions.slice(offset, end);
}

function selectSolutions(query: SelectQuery, ctx: EvalContext): Binding[] {
  let matched = evaluateGroup(query.group, [new Map()], ctx);
  if (query.trailingValues !== null && !query.aggregate) {
    matched = joinSolutionSets(matched, evaluateValues(query.trailingValues));
  }
  let solutions: Binding[];
  if (query.aggregate) {
    const rows = orderAggregateRows(query, aggregateSolutions(query, matched, ctx), ctx);
    solutions = rows.map((row) => row.binding);
  } else {
    const extended = extendSolutions(query, matched, ctx);
    const ordered = orderSolutions(extended, query.orderBy, ctx);
    if (query.distinct) solutions = distinctSolutions(query, ordered);
    else solutions = ordered;
    return sliceSolutions(query, solutions).map((binding) => projectSolutions(query, [binding])[0]!);
  }
  if (query.distinct) solutions = distinctSolutions(query, solutions);
  return sliceSolutions(query, solutions).map((binding) => projectSolutions(query, [binding])[0]!);
}

function bindingToRow(query: SelectQuery, binding: Binding): Record<string, JsonValue> {
  const row: Record<string, JsonValue> = {};
  if (query.star) {
    const names = [...binding.keys()].filter((name) => !isInternalVar(name)).sort(compareStrings);
    for (const name of names) row[`?${name}`] = termToJson(binding.get(name)!);
    return row;
  }
  for (const item of query.projection) {
    const name = item.kind === 'var' ? item.name : item.alias;
    const term = binding.get(name);
    row[`?${name}`] = term === undefined ? null : termToJson(term);
  }
  return row;
}

/**
 * Build the term-level SELECT result. Explicit projections keep their declared
 * order (first occurrence wins for duplicate names); `SELECT *` reports the
 * sorted union of variables bound by at least one solution.
 */
function selectProjection(
  query: SelectQuery,
  bindings: readonly Binding[],
): { readonly variables: readonly string[]; readonly rows: readonly (readonly (RdfTerm | undefined)[])[] } {
  let variables: string[];
  if (query.star) {
    const names = new Set<string>();
    for (const binding of bindings) {
      for (const name of binding.keys()) if (!isInternalVar(name)) names.add(name);
    }
    variables = [...names].sort(compareStrings);
  } else {
    const seen = new Set<string>();
    variables = [];
    for (const item of query.projection) {
      const name = item.kind === 'var' ? item.name : item.alias;
      if (seen.has(name)) continue;
      seen.add(name);
      variables.push(name);
    }
  }
  const rows = bindings.map((binding) => variables.map((name) => binding.get(name)));
  return { variables, rows };
}

function applySolutionModifiers(
  solutions: readonly Binding[],
  orderBy: readonly OrderCondition[],
  limit: number | null,
  offset: number | null,
  ctx: EvalContext,
): Binding[] {
  const ordered = orderSolutions(solutions, orderBy, ctx);
  const start = offset ?? 0;
  const end = limit === null ? undefined : start + limit;
  return ordered.slice(start, end);
}

function instantiateTemplateTerm(
  term: SubjectTerm | ObjectTerm,
  solution: Binding,
  nodes: Map<string, RdfBnode>,
  alloc: () => RdfBnode,
): RdfTerm | undefined {
  if (term.kind === 'var') return solution.get(term.name);
  if (term.kind === 'bnode') {
    let mapped = nodes.get(term.label);
    if (mapped === undefined) {
      mapped = alloc();
      nodes.set(term.label, mapped);
    }
    return mapped;
  }
  return term;
}

function constructPredicateValue(predicate: PathIri | PathVar, solution: Binding): string | undefined {
  if (predicate.kind === 'iri') return predicate.iri;
  const value = solution.get(predicate.name);
  return value !== undefined && value.kind === 'iri' ? value.iri : undefined;
}

function evaluateConstruct(query: ConstructQuery, ctx: EvalContext): RdfTriple[] {
  const matched = evaluateGroup(query.group, [new Map()], ctx);
  let solutions: Binding[];
  if (query.groupBy.length > 0 || query.having.length > 0) {
    solutions = [];
    for (const group of groupMembers(query.groupBy, matched, ctx)) {
      const groupCtx: EvalContext = { ...ctx, aggregateMembers: group.members };
      if (query.having.some((expr) => !effectiveBoolean(evalValue(expr, group.binding, groupCtx)))) continue;
      const starts =
        query.trailingValues === null
          ? [group.binding]
          : joinSolutionSets([group.binding], evaluateValues(query.trailingValues));
      solutions.push(...starts);
    }
  } else {
    solutions =
      query.trailingValues === null
        ? [...matched]
        : joinSolutionSets(matched, evaluateValues(query.trailingValues));
  }
  solutions = applySolutionModifiers(solutions, query.orderBy, query.limit, query.offset, ctx);
  const triples: RdfTriple[] = [];
  let counter = 0;
  for (const solution of solutions) {
    const nodes = new Map<string, RdfBnode>();
    const alloc = (): RdfBnode => {
      counter += 1;
      return { kind: 'bnode', label: `c${counter}` };
    };
    for (const template of query.template) {
      const subject = instantiateTemplateTerm(template.subject, solution, nodes, alloc);
      const predicate = constructPredicateValue(template.predicate, solution);
      const object = instantiateTemplateTerm(template.object, solution, nodes, alloc);
      if (subject === undefined || predicate === undefined || object === undefined) continue;
      if (subject.kind === 'literal') continue;
      triples.push({ subject, predicate, object });
    }
  }
  return normalizeTriples(triples);
}

function describeFromBindings(
  targets: DescribeTarget,
  bindings: readonly Binding[],
): Map<string, RdfIri> {
  const resources = new Map<string, RdfIri>();
  if (targets.kind === 'star') {
    for (const binding of bindings) {
      for (const term of binding.values()) {
        if (term.kind === 'iri') resources.set(serializeTerm(term), term);
      }
    }
    return resources;
  }
  for (const target of targets.terms) {
    if (target.kind === 'iri') {
      const term: RdfIri = { kind: 'iri', iri: target.iri.iri };
      resources.set(serializeTerm(term), term);
      continue;
    }
    for (const binding of bindings) {
      const term = binding.get(target.name);
      if (term !== undefined && term.kind === 'iri') resources.set(serializeTerm(term), term);
    }
  }
  return resources;
}

function evaluateDescribe(query: DescribeQuery, ctx: EvalContext): RdfTriple[] {
  let bindings: Binding[];
  if (query.group === null) {
    bindings = applySolutionModifiers([new Map()], query.orderBy, query.limit, query.offset, ctx);
  } else {
    const matched = evaluateGroup(query.group, [new Map()], ctx);
    bindings = applySolutionModifiers(matched, query.orderBy, query.limit, query.offset, ctx);
  }
  const resources = describeFromBindings(query.targets, bindings);
  return normalizeTriples(
    ctx.graph.triples.filter((triple) => resources.has(serializeTerm(triple.subject))),
  );
}

function triplesToRows(triples: readonly RdfTriple[]): Record<string, JsonValue>[] {
  return triples.map((triple) => ({
    subject: termToJson(triple.subject),
    predicate: termToJson({ kind: 'iri', iri: triple.predicate }),
    object: termToJson(triple.object),
  }));
}

/**
 * Parse and deterministically evaluate a SPARQL 1.1 SELECT, ASK, CONSTRUCT or
 * DESCRIBE query over an in-memory RDF graph. Unsupported algebra fails with
 * named errors.
 */
export function evaluateSparql(
  text: string,
  triples: readonly RdfTriple[],
  options: SparqlOptions,
): SparqlEvaluation {
  const parsed = parseQuery(text);
  const dataset =
    options.dataset !== undefined
      ? resolveOverrideDataset(options.dataset)
      : resolveDataset(
          parsed.parsed.kind === 'ask'
            ? parsed.parsed.dataset
            : parsed.parsed.kind === 'construct'
              ? parsed.parsed.query.dataset
              : parsed.parsed.kind === 'describe'
                ? parsed.parsed.query.dataset
                : parsed.parsed.query.dataset,
          triples,
          options.namedGraphs,
        );
  const ctx: EvalContext = {
    graph: dataset.defaultGraph,
    namedGraphs: dataset.namedGraphs,
    baseIri: parsed.baseIri,
    now: null,
    maxPathSteps: options.maxPathSteps,
    maxPathNodes: SPARQL_MAX_PATH_NODES,
    pushdown: options.pushdown ?? DEFAULT_SERVICE_PUSHDOWN_LIMITS,
    steps: 0,
    visited: new Set(),
    remote: options.remote,
    serviceRisk: options.serviceRisk,
    probeServices: options.probeServices,
    seedServices: options.seedServices,
    anchors: [],
    federatedVariables: new Set(),
    bnodeCounter: 0,
    bnodeScopes: new WeakMap(),
  };
  if (parsed.parsed.kind === 'ask') {
    const base = evaluateGroup(parsed.parsed.group, [new Map()], ctx);
    const bound = parsed.parsed.trailingValues === null ? base : joinSolutionSets(base, evaluateValues(parsed.parsed.trailingValues));
    const found = bound.length > 0;
    options.captureResult?.({ kind: 'ask', boolean: found });
    return {
      rows: [{ boolean: found }],
      operators: parsed.operators,
      federated: ctx.anchors.length > 0,
      anchors: ctx.anchors,
    };
  }
  if (parsed.parsed.kind === 'construct') {
    const triples = evaluateConstruct(parsed.parsed.query, ctx);
    options.captureResult?.({ kind: 'graph', triples });
    return {
      rows: triplesToRows(triples),
      operators: parsed.operators,
      federated: ctx.anchors.length > 0,
      anchors: ctx.anchors,
    };
  }
  if (parsed.parsed.kind === 'describe') {
    const triples = evaluateDescribe(parsed.parsed.query, ctx);
    options.captureResult?.({ kind: 'graph', triples });
    return {
      rows: triplesToRows(triples),
      operators: parsed.operators,
      federated: ctx.anchors.length > 0,
      anchors: ctx.anchors,
    };
  }
  const query = parsed.parsed.query;
  const bindings = selectSolutions(query, ctx);
  const projection = selectProjection(query, bindings);
  options.captureResult?.({
    kind: 'select',
    variables: projection.variables,
    rows: projection.rows,
  });
  return {
    rows: bindings.map((binding) => bindingToRow(query, binding)),
    operators: parsed.operators,
    federated: ctx.anchors.length > 0,
    anchors: ctx.anchors,
  };
}

/* ------------------------------------------------------------------------- *
 * SPARQL 1.1 Update
 * ------------------------------------------------------------------------- */

const SPARQL_UPDATE_MAX_PATH_STEPS = 256;

type UpdateGraphName =
  | { readonly kind: 'iri'; readonly iri: string }
  | { readonly kind: 'var'; readonly name: string };

interface UpdateQuadGroup {
  readonly graph: UpdateGraphName | null;
  readonly triples: readonly TemplateTriple[];
}

type UpdateGraphTarget =
  | { readonly kind: 'default' }
  | { readonly kind: 'named' }
  | { readonly kind: 'all' }
  | { readonly kind: 'iri'; readonly iri: string };

type UpdateEndpoint = { readonly kind: 'default' } | { readonly kind: 'iri'; readonly iri: string };

type UpdateOperation =
  | { readonly kind: 'insert-data'; readonly quads: readonly UpdateQuadGroup[] }
  | { readonly kind: 'delete-data'; readonly quads: readonly UpdateQuadGroup[] }
  | {
      readonly kind: 'modify';
      readonly with: string | null;
      readonly deleteQuads: readonly UpdateQuadGroup[];
      readonly insertQuads: readonly UpdateQuadGroup[];
      readonly using: readonly DatasetClause[];
      readonly group: PatternGroup;
      /**
       * Source text of the WHERE group including its braces, sliced from the
       * update request. OWL entailment regimes wrap it into a flat SPARQL-DL
       * SELECT query so the completion-graph evaluator sees the same syntax as
       * a query; the other regimes evaluate the parsed group directly.
       */
      readonly patternText: string;
    }
  | { readonly kind: 'clear'; readonly silent: boolean; readonly target: UpdateGraphTarget }
  | { readonly kind: 'drop'; readonly silent: boolean; readonly target: UpdateGraphTarget }
  | { readonly kind: 'create'; readonly silent: boolean; readonly iri: string }
  | {
      readonly kind: 'transfer';
      readonly transfer: 'copy' | 'move' | 'add';
      readonly silent: boolean;
      readonly source: UpdateEndpoint;
      readonly destination: UpdateEndpoint;
    }
  | {
      readonly kind: 'load';
      readonly silent: boolean;
      readonly source: string;
      readonly target: string | null;
    };

/** Mutable working dataset accepted by {@link applySparqlUpdate}. */
export interface SparqlUpdateDataset {
  readonly defaultGraph: readonly RdfTriple[];
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
}

/**
 * Dataset payload of one pre-fetched LOAD document. When present with a
 * non-empty `namedGraphs` map, a `LOAD` without `INTO GRAPH` targets the Graph
 * Store and imports the dataset as a dataset: `defaultTriples` merge into the
 * default graph and every named graph merges into the store graph of the same
 * name. Single-graph targets (`LOAD ... INTO GRAPH`) and graph documents use
 * `SparqlLoadResult.triples` (the union graph).
 */
export interface SparqlLoadedDataset {
  readonly defaultTriples: readonly RdfTriple[];
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
}

/**
 * One resolved LOAD document: the union graph in `triples` plus the dataset
 * split in `defaultTriples`/`namedGraphs` (a graph document reports its graph
 * as both `triples` and `defaultTriples` with no named graphs).
 */
export interface SparqlLoadedDocument extends SparqlLoadedDataset {
  readonly triples: readonly RdfTriple[];
}

/** Outcome of pre-fetching one LOAD document. */
export type SparqlLoadResult =
  | {
      readonly ok: true;
      readonly triples: readonly RdfTriple[];
      readonly dataset?: SparqlLoadedDataset;
    }
  | { readonly ok: false; readonly error: unknown };

/** Options controlling SPARQL Update execution. */
export interface SparqlUpdateOptions {
  /** Protocol-supplied USING dataset; overrides USING clauses in the update text. */
  readonly using?: SparqlDatasetSelection;
  /** Pre-fetched LOAD documents keyed by their source IRI. */
  readonly loaded?: ReadonlyMap<string, SparqlLoadResult>;
  /**
   * Pre-fetched USING / USING NAMED graphs keyed by graph IRI. Evaluation-only:
   * local named graphs take precedence and these graphs are never committed.
   */
  readonly usingGraphs?: ReadonlyMap<string, readonly RdfTriple[]>;
  /**
   * Pre-fetched SERVICE slices keyed by slice key. Constant endpoints use the
   * request key and bound variable endpoints use `serviceSliceKey(key, iri)`.
   * Update-time SERVICE endpoints are fetched without pushdown seeds because
   * earlier operations of the same program may change the local join dataset
   * before a later WHERE group is evaluated.
   */
  readonly remote?: ReadonlyMap<string, SparqlRemoteSlice>;
  /**
   * Discovery hook for `SERVICE ?var` clauses in update WHERE groups. When set,
   * evaluation records every endpoint IRI bound to a variable endpoint and
   * treats a missing or failed slice as the identity join, so a caller can run
   * fixed-point discovery over a program whose earlier operations mutate the
   * working dataset. Normal evaluation leaves this unset.
   */
  readonly probeServices?: (key: string, endpointIri: string) => void;
  /**
   * Entailment regime applied to the dataset observed by every WHERE group.
   * `rdfs` and `rl` materialize the corresponding closure before matching;
   * `none` (default) matches explicit triples only. `owl-direct` and
   * `owl-rdf-based` evaluate each WHERE group in the flat SPARQL-DL query
   * fragment through {@link SparqlUpdateOptions.evaluateOwl} over the current
   * default graph; they refuse WITH, USING, protocol dataset selection and
   * SERVICE clauses.
   */
  readonly entailment?: QueryEntailmentRegime;
  /**
   * Completion-graph evaluator injected by the runtime for `owl-direct` and
   * `owl-rdf-based` update WHERE groups. It receives a self-contained
   * `SELECT * WHERE { ... }` query text built from the group source and the
   * request prologue, the current default graph triples, and the regime. When
   * omitted the two OWL regimes stay refused with
   * `422 E_SEMANTIC_UNSUPPORTED {feature:"update-entailment-owl"}`.
   */
  readonly evaluateOwl?: SparqlOwlUpdateEvaluator;
}

/**
 * Completion-graph evaluator used by SPARQL Update under the OWL entailment
 * regimes. It must parse and evaluate the wrapped flat SPARQL-DL SELECT query
 * and return a term-level SELECT result.
 */
export type SparqlOwlUpdateEvaluator = (
  queryText: string,
  triples: readonly RdfTriple[],
  regime: 'owl-direct' | 'owl-rdf-based',
) => SparqlResult;

/** Resulting dataset and operator summary of one SPARQL Update request. */
export interface SparqlUpdateResult {
  readonly defaultGraph: readonly RdfTriple[];
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
  readonly operators: readonly string[];
}

function parseUpdateIri(state: ParserState): string {
  const token = current(state);
  if (token.kind !== 'iri' && token.kind !== 'pname') {
    return sparqlParseError('IRI', tokenLabel(token));
  }
  advance(state);
  return termIri(token, state.prefixes, state.baseIri).iri;
}

function parseUpdateGraphName(state: ParserState, allowVar: boolean): UpdateGraphName {
  const token = current(state);
  if (allowVar && token.kind === 'var') {
    advance(state);
    return { kind: 'var', name: token.value };
  }
  if (token.kind === 'iri' || token.kind === 'pname') {
    advance(state);
    return { kind: 'iri', iri: termIri(token, state.prefixes, state.baseIri).iri };
  }
  return sparqlParseError('graph name', tokenLabel(token));
}

function parseUpdateTriples(state: ParserState, stopAtGraph: boolean): TemplateTriple[] {
  const triples: TemplateTriple[] = [];
  while (
    !isPunct(current(state), '}') &&
    !(stopAtGraph && isWord(current(state), 'GRAPH'))
  ) {
    if (current(state).kind === 'eof') sparqlParseError("'}'", 'end of update');
    if (isPunct(current(state), '.')) {
      if (triples.length === 0) sparqlParseError('triple template', '.');
      advance(state);
      continue;
    }
    const standalone = isPunct(current(state), '[') || isPunct(current(state), '(');
    const subject = parseTemplateSubjectTerm(state, triples);
    if (standalone && (isPunct(current(state), '.') || isPunct(current(state), '}'))) {
      if (isPunct(current(state), '.')) advance(state);
      continue;
    }
    parseTemplatePredicateObjectList(state, subject, triples);
    if (isPunct(current(state), '.')) advance(state);
  }
  return triples;
}

function tripleHasVariable(triple: TemplateTriple): boolean {
  return triple.subject.kind === 'var' || triple.predicate.kind === 'var' || triple.object.kind === 'var';
}

function tripleHasBlankNode(triple: TemplateTriple): boolean {
  return triple.subject.kind === 'bnode' || triple.object.kind === 'bnode';
}

function parseUpdateQuadBlock(
  state: ParserState,
  allowVariables: boolean,
  allowBlankNodes: boolean,
): UpdateQuadGroup[] {
  expectPunct(state, '{');
  const groups: UpdateQuadGroup[] = [];
  let pending: TemplateTriple[] = [];
  while (!isPunct(current(state), '}')) {
    if (current(state).kind === 'eof') sparqlParseError("'}'", 'end of update');
    if (isWord(current(state), 'GRAPH')) {
      if (pending.length > 0) {
        groups.push({ graph: null, triples: pending });
        pending = [];
      }
      advance(state);
      const graph = parseUpdateGraphName(state, allowVariables);
      expectPunct(state, '{');
      const triples = parseUpdateTriples(state, false);
      expectPunct(state, '}');
      if (isPunct(current(state), '.')) advance(state);
      groups.push({ graph, triples });
      continue;
    }
    pending.push(...parseUpdateTriples(state, true));
  }
  expectPunct(state, '}');
  if (pending.length > 0) groups.push({ graph: null, triples: pending });
  for (const group of groups) {
    for (const triple of group.triples) {
      if (!allowVariables && tripleHasVariable(triple)) sparqlParseError('ground triple', 'variable');
      if (!allowBlankNodes && tripleHasBlankNode(triple)) {
        throw new NovaError('SPARQL_PARSE_ERROR', 'blank nodes are not allowed in this update template', {
          reason: 'blank-node',
        });
      }
    }
  }
  return groups;
}

function quadGroupsToPattern(groups: readonly UpdateQuadGroup[]): PatternGroup {
  const elements: GroupElement[] = [];
  for (const group of groups) {
    const triples: GroupElement[] = group.triples.map((triple) => ({
      kind: 'triple',
      subject: triple.subject,
      path: triple.predicate,
      object: triple.object,
    }));
    if (group.graph === null) elements.push(...triples);
    else {
      elements.push({
        kind: 'graph',
        name: group.graph,
        silent: false,
        group: { elements: triples },
      });
    }
  }
  return { elements };
}

function finishUpdateModify(
  state: ParserState,
  withIri: string | null,
  deleteQuads: readonly UpdateQuadGroup[],
  insertQuads: readonly UpdateQuadGroup[],
): UpdateOperation {
  const using: DatasetClause[] = [];
  while (isWord(current(state), 'USING')) {
    advance(state);
    let named = false;
    if (isWord(current(state), 'NAMED')) {
      advance(state);
      named = true;
    }
    using.push({ named, iri: parseUpdateIri(state) });
  }
  if (isWord(current(state), 'WHERE')) advance(state);
  const start = current(state).pos;
  const group = parseBraceGroup(state);
  return {
    kind: 'modify',
    with: withIri,
    deleteQuads,
    insertQuads,
    using,
    group,
    patternText: state.source.slice(start, current(state).pos),
  };
}

function parseUpdateEndpoint(state: ParserState): UpdateEndpoint {
  if (isWord(current(state), 'DEFAULT')) {
    advance(state);
    return { kind: 'default' };
  }
  if (isWord(current(state), 'GRAPH')) advance(state);
  return { kind: 'iri', iri: parseUpdateIri(state) };
}

function parseUpdateTarget(state: ParserState): UpdateGraphTarget {
  if (isWord(current(state), 'GRAPH')) {
    advance(state);
    return { kind: 'iri', iri: parseUpdateIri(state) };
  }
  const token = current(state);
  if (isWord(token, 'DEFAULT')) {
    advance(state);
    return { kind: 'default' };
  }
  if (isWord(token, 'NAMED')) {
    advance(state);
    return { kind: 'named' };
  }
  if (isWord(token, 'ALL')) {
    advance(state);
    return { kind: 'all' };
  }
  return sparqlParseError('graph target', tokenLabel(token));
}

function parseUpdateOperation(state: ParserState): UpdateOperation {
  let withIri: string | null = null;
  if (isWord(current(state), 'WITH')) {
    advance(state);
    withIri = parseUpdateIri(state);
  }
  const head = current(state);
  if (head.kind !== 'word') return sparqlParseError('update operation', tokenLabel(head));
  const keyword = head.value.toUpperCase();
  if (keyword === 'INSERT' || keyword === 'DELETE') {
    advance(state);
    if (isWord(current(state), 'DATA')) {
      if (withIri !== null) return sparqlParseError('DELETE or INSERT clause after WITH', 'WITH');
      advance(state);
      const quads = parseUpdateQuadBlock(state, false, keyword === 'INSERT');
      return keyword === 'INSERT' ? { kind: 'insert-data', quads } : { kind: 'delete-data', quads };
    }
    if (keyword === 'DELETE' && isWord(current(state), 'WHERE')) {
      if (withIri !== null) return sparqlParseError('DELETE clause after WITH', 'DELETE WHERE');
      advance(state);
      const start = current(state).pos;
      const quads = parseUpdateQuadBlock(state, true, false);
      return {
        kind: 'modify',
        with: null,
        deleteQuads: quads,
        insertQuads: [],
        using: [],
        group: quadGroupsToPattern(quads),
        patternText: state.source.slice(start, current(state).pos),
      };
    }
    if (keyword === 'DELETE') {
      const deleteQuads = parseUpdateQuadBlock(state, true, false);
      const insertQuads: UpdateQuadGroup[] = [];
      if (isWord(current(state), 'INSERT')) {
        advance(state);
        insertQuads.push(...parseUpdateQuadBlock(state, true, true));
      }
      return finishUpdateModify(state, withIri, deleteQuads, insertQuads);
    }
    const insertQuads = parseUpdateQuadBlock(state, true, true);
    return finishUpdateModify(state, withIri, [], insertQuads);
  }
  if (withIri !== null) return sparqlParseError('INSERT or DELETE clause after WITH', tokenLabel(head));
  if (keyword === 'LOAD') {
    advance(state);
    let silent = false;
    if (isWord(current(state), 'SILENT')) {
      advance(state);
      silent = true;
    }
    const source = parseUpdateIri(state);
    let target: string | null = null;
    if (isWord(current(state), 'INTO')) {
      advance(state);
      expectWord(state, 'GRAPH');
      target = parseUpdateIri(state);
    }
    return { kind: 'load', silent, source, target };
  }
  if (keyword === 'CLEAR' || keyword === 'DROP') {
    advance(state);
    let silent = false;
    if (isWord(current(state), 'SILENT')) {
      advance(state);
      silent = true;
    }
    const target = parseUpdateTarget(state);
    return { kind: keyword === 'CLEAR' ? 'clear' : 'drop', silent, target };
  }
  if (keyword === 'CREATE') {
    advance(state);
    let silent = false;
    if (isWord(current(state), 'SILENT')) {
      advance(state);
      silent = true;
    }
    expectWord(state, 'GRAPH');
    const iri = parseUpdateIri(state);
    return { kind: 'create', silent, iri };
  }
  if (keyword === 'COPY' || keyword === 'MOVE' || keyword === 'ADD') {
    advance(state);
    let silent = false;
    if (isWord(current(state), 'SILENT')) {
      advance(state);
      silent = true;
    }
    const source = parseUpdateEndpoint(state);
    expectWord(state, 'TO');
    const destination = parseUpdateEndpoint(state);
    const transfer = keyword.toLowerCase() as 'copy' | 'move' | 'add';
    return { kind: 'transfer', transfer, silent, source, destination };
  }
  return sparqlParseError('update operation', tokenLabel(head));
}

function groundTriple(triple: TemplateTriple): RdfTriple {
  return {
    subject: triple.subject as RdfIri | RdfBnode,
    predicate: (triple.predicate as PathIri).iri,
    object: triple.object as RdfTerm,
  };
}

/**
 * Refuse SERVICE and dataset clauses that the OWL entailment regimes cannot
 * observe. `WITH`/`USING` select a graph dataset, while OWL regimes evaluate
 * the flat SPARQL-DL WHERE group against the current default graph only;
 * SERVICE joins are outside the fragment. Reports the same feature names as
 * the query faces.
 */
function checkOwlUpdateEntailment(
  state: ParserState,
  operations: readonly UpdateOperation[],
  entailment: QueryEntailmentRegime,
): void {
  if (state.services.length > 0) {
    throw new NovaError(
      'E_SEMANTIC_UNSUPPORTED',
      `SERVICE clauses are not supported with entailment regime ${entailment}`,
      { feature: 'entailment-service' },
    );
  }
  for (const operation of operations) {
    if (operation.kind !== 'modify') continue;
    if (operation.with !== null || operation.using.length > 0) {
      throw new NovaError(
        'E_SEMANTIC_UNSUPPORTED',
        `update dataset clauses are not supported with entailment regime ${entailment}`,
        { feature: 'entailment-dataset' },
      );
    }
  }
}

/**
 * Validate an update request against the OWL entailment restrictions before
 * any remote dataset or SERVICE fetch happens. Non-OWL regimes return without
 * parsing; `owl-direct` and `owl-rdf-based` reject WITH, USING and SERVICE
 * with `422 E_SEMANTIC_UNSUPPORTED` (`entailment-dataset` / `entailment-service`).
 */
export function validateSparqlUpdateEntailment(
  text: string,
  entailment: QueryEntailmentRegime,
): void {
  if (entailment !== 'owl-direct' && entailment !== 'owl-rdf-based') return;
  const { state, operations } = parseUpdateProgram(text);
  checkOwlUpdateEntailment(state, operations, entailment);
}

function owlBindings(result: SparqlResult): Binding[] {
  if (result.kind !== 'select') {
    throw new NovaError(
      'E_SEMANTIC_UNSUPPORTED',
      'update WHERE OWL evaluator must return a SELECT result',
      { feature: 'update-entailment-owl' },
    );
  }
  const bindings: Binding[] = [];
  for (const row of result.rows) {
    const binding: Binding = new Map();
    result.variables.forEach((name, index) => {
      const term = row[index];
      if (term !== undefined) binding.set(name, term);
    });
    bindings.push(binding);
  }
  return bindings;
}

function evaluateUpdateGroup(
  group: PatternGroup,
  defaultGraph: readonly RdfTriple[],
  namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>,
  withIri: string | null,
  clauses: readonly DatasetClause[],
  protocolUsing: SparqlDatasetSelection | undefined,
  usingGraphs: ReadonlyMap<string, readonly RdfTriple[]> | undefined,
  baseIri: string | null,
  remote: ReadonlyMap<string, SparqlRemoteSlice> | undefined,
  probeServices: ((key: string, endpointIri: string) => void) | undefined,
  entailment: QueryEntailmentRegime,
  patternText: string,
  prologue: string,
  evaluateOwl: SparqlOwlUpdateEvaluator | undefined,
): Binding[] {
  if (entailment === 'owl-direct' || entailment === 'owl-rdf-based') {
    if (protocolUsing !== undefined) {
      throw new NovaError(
        'E_SEMANTIC_UNSUPPORTED',
        `update dataset clauses are not supported with entailment regime ${entailment}`,
        { feature: 'entailment-dataset' },
      );
    }
    const queryText = `${prologue.length === 0 ? '' : `${prologue}\n`}SELECT * WHERE ${patternText}`;
    return owlBindings(evaluateOwl!(queryText, defaultGraph, entailment));
  }
  const close =
    entailment === 'rdfs' || entailment === 'rl'
      ? (triples: readonly RdfTriple[]): readonly RdfTriple[] =>
          evaluateAssessment({
            ruleSetId: 'query',
            triples,
            assertions: [],
            profile: entailment === 'rdfs' ? 'rdfs' : 'owl2rl',
          }).closure
      : (triples: readonly RdfTriple[]): readonly RdfTriple[] => triples;
  const effectiveDefault = close(defaultGraph);
  const effectiveNamed = new Map<string, readonly RdfTriple[]>();
  for (const [iri, triples] of namedGraphs) effectiveNamed.set(iri, close(triples));
  const effectiveUsing =
    usingGraphs === undefined
      ? undefined
      : new Map<string, readonly RdfTriple[]>(
          [...usingGraphs].map(([iri, triples]) => [iri, close(triples)]),
        );
  let graph: GraphIndex;
  let named: Map<string, GraphIndex>;
  if (protocolUsing !== undefined) {
    const defaults: RdfTriple[] = [];
    for (const iri of protocolUsing.defaultGraphUris) {
      const found = effectiveNamed.get(iri);
      if (found === undefined) {
        throw new NovaError('E_NOT_FOUND', `named graph ${iri} is not present`, { graph: iri });
      }
      defaults.push(...found);
    }
    graph = buildGraph(defaults);
    named = new Map();
    for (const iri of protocolUsing.namedGraphUris) {
      const found = effectiveNamed.get(iri);
      if (found === undefined) {
        throw new NovaError('E_NOT_FOUND', `named graph ${iri} is not present`, { graph: iri });
      }
      named.set(iri, buildGraph(found));
    }
  } else if (clauses.length > 0) {
    const provided =
      effectiveUsing === undefined || effectiveUsing.size === 0
        ? effectiveNamed
        : new Map<string, readonly RdfTriple[]>([...effectiveUsing, ...effectiveNamed]);
    const resolved = resolveDataset(clauses, effectiveDefault, provided);
    graph = resolved.defaultGraph;
    named = resolved.namedGraphs;
  } else {
    graph = buildGraph(withIri === null ? effectiveDefault : (effectiveNamed.get(withIri) ?? []));
    named = new Map();
    for (const [iri, triples] of effectiveNamed) named.set(iri, buildGraph(triples));
  }
  const ctx: EvalContext = {
    graph,
    namedGraphs: named,
    baseIri,
    now: null,
    maxPathSteps: SPARQL_UPDATE_MAX_PATH_STEPS,
    maxPathNodes: SPARQL_MAX_PATH_NODES,
    pushdown: DEFAULT_SERVICE_PUSHDOWN_LIMITS,
    steps: 0,
    visited: new Set(),
    remote,
    serviceRisk: undefined,
    probeServices,
    seedServices: undefined,
    anchors: [],
    federatedVariables: new Set(),
    bnodeCounter: 0,
    bnodeScopes: new WeakMap(),
  };
  return evaluateGroup(group, [new Map()], ctx);
}

function parseUpdateProgram(text: string): {
  readonly state: ParserState;
  readonly operations: readonly UpdateOperation[];
} {
  const state = newParserState(text);
  parsePrologue(state);
  const operations: UpdateOperation[] = [];
  if (current(state).kind !== 'eof') {
    for (;;) {
      operations.push(parseUpdateOperation(state));
      if (!isPunct(current(state), ';')) break;
      advance(state);
      if (current(state).kind === 'eof') break;
    }
    if (current(state).kind !== 'eof') sparqlParseError('end of update', tokenLabel(current(state)));
  }
  const claimedBlankNodes = new Set<string>();
  for (const operation of operations) {
    if (operation.kind !== 'insert-data') continue;
    const local = new Set<string>();
    for (const group of operation.quads) {
      for (const triple of group.triples) {
        for (const term of [triple.subject, triple.object]) {
          if (term.kind !== 'bnode') continue;
          if (claimedBlankNodes.has(term.label)) {
            sparqlParseError('fresh blank node label across INSERT DATA operations', term.label);
          }
          local.add(term.label);
        }
      }
    }
    for (const label of local) claimedBlankNodes.add(label);
  }
  return { state, operations };
}

/**
 * List the distinct LOAD source IRIs referenced by a SPARQL 1.1 Update
 * request, in request order. Parsing errors surface before any fetch happens.
 */
export function collectSparqlUpdateLoads(text: string): readonly string[] {
  const { operations } = parseUpdateProgram(text);
  const sources: string[] = [];
  for (const operation of operations) {
    if (operation.kind === 'load' && !sources.includes(operation.source)) {
      sources.push(operation.source);
    }
  }
  return sources;
}

/**
 * List the USING / USING NAMED clauses referenced by the modify operations of
 * a SPARQL 1.1 Update request, in request order. Parsing errors surface
 * before any fetch happens.
 */
export function collectSparqlUpdateDatasetClauses(text: string): readonly DatasetClause[] {
  const { operations } = parseUpdateProgram(text);
  const clauses: DatasetClause[] = [];
  for (const operation of operations) {
    if (operation.kind === 'modify') clauses.push(...operation.using);
  }
  return clauses;
}

/**
 * List every SERVICE clause referenced in the WHERE groups of a SPARQL 1.1
 * Update request, in source order. Constant endpoints carry their IRI and
 * variable endpoints carry the endpoint variable name. Parsing errors surface
 * before any fetch happens.
 */
export function collectSparqlUpdateServices(text: string): readonly SparqlServiceRequest[] {
  const { state } = parseUpdateProgram(text);
  return serviceRequests(state);
}

/**
 * Parse and atomically apply a SPARQL 1.1 Update request over a working copy
 * of the supplied dataset. Supported operations are INSERT DATA, DELETE DATA,
 * DELETE/INSERT WHERE (with optional WITH, USING and USING NAMED), DELETE
 * WHERE, LOAD, CLEAR, CREATE, DROP, COPY, MOVE and ADD. Any failing operation
 * aborts the request without returning a partial dataset.
 */
export function applySparqlUpdate(
  text: string,
  dataset: SparqlUpdateDataset,
  options: SparqlUpdateOptions = {},
): SparqlUpdateResult {
  const entailment = options.entailment ?? 'none';
  if (!(SPARQL_ENTAILMENT_REGIMES as readonly string[]).includes(entailment)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `entailment must be one of ${SPARQL_ENTAILMENT_REGIMES.join(', ')}`,
      { parameter: 'entailment' },
    );
  }
  const owlRegime = entailment === 'owl-direct' || entailment === 'owl-rdf-based';
  if (owlRegime && options.evaluateOwl === undefined) {
    throw new NovaError(
      'E_SEMANTIC_UNSUPPORTED',
      `update WHERE entailment regime ${entailment} requires an OWL evaluator`,
      { feature: 'update-entailment-owl', regime: entailment },
    );
  }
  const { state, operations } = parseUpdateProgram(text);
  if (owlRegime) checkOwlUpdateEntailment(state, operations, entailment);
  const prologue = prologueHeader(state);

  let defaultGraph = normalizeTriples(dataset.defaultGraph);
  const namedGraphs = new Map<string, RdfTriple[]>();
  for (const [iri, triples] of dataset.namedGraphs) {
    namedGraphs.set(iri, normalizeTriples(triples));
  }
  const usedBnodes = new Set<string>();
  const rememberBnodes = (triples: readonly RdfTriple[]): void => {
    for (const triple of triples) {
      if (triple.subject.kind === 'bnode') usedBnodes.add(triple.subject.label);
      if (triple.object.kind === 'bnode') usedBnodes.add(triple.object.label);
    }
  };
  rememberBnodes(defaultGraph);
  for (const triples of namedGraphs.values()) rememberBnodes(triples);
  let freshCounter = 0;
  const freshBnode = (): RdfBnode => {
    let label: string;
    do {
      freshCounter += 1;
      label = `u${freshCounter}`;
    } while (usedBnodes.has(label));
    usedBnodes.add(label);
    return { kind: 'bnode', label };
  };
  const freshenTriples = (
    triples: readonly RdfTriple[],
    mapping: Map<string, RdfBnode> = new Map<string, RdfBnode>(),
  ): RdfTriple[] => {
    const remap = (term: RdfTerm): RdfTerm => {
      if (term.kind !== 'bnode') return term;
      let mapped = mapping.get(term.label);
      if (mapped === undefined) {
        mapped = freshBnode();
        mapping.set(term.label, mapped);
      }
      return mapped;
    };
    return triples.map((triple) => ({
      subject: remap(triple.subject) as RdfIri | RdfBnode,
      predicate: triple.predicate,
      object: remap(triple.object),
    }));
  };
  const normalizeAll = (): void => {
    defaultGraph = normalizeTriples(defaultGraph);
    for (const [iri, triples] of [...namedGraphs]) {
      namedGraphs.set(iri, normalizeTriples(triples));
    }
  };
  const tripleKey = (triple: RdfTriple): string => serializeTriple(triple).join('\u0000');
  const updateFailed = (operation: string, iri: string, reason: string): never => {
    throw new NovaError('SPARQL_UPDATE_FAILED', `SPARQL Update ${operation} failed for graph ${iri}`, {
      operation,
      graph: iri,
      reason,
    });
  };
  const operators = new Set<string>(['UPDATE']);
  for (const operation of operations) {
    operators.add(operation.kind.toUpperCase().replace('-', '_'));
    switch (operation.kind) {
      case 'insert-data': {
        const blanks = new Map<string, RdfBnode>();
        for (const group of operation.quads) {
          const fresh = freshenTriples(group.triples.map(groundTriple), blanks);
          if (fresh.length === 0) continue;
          if (group.graph === null) defaultGraph.push(...fresh);
          else {
            const iri = (group.graph as { readonly kind: 'iri'; readonly iri: string }).iri;
            namedGraphs.set(iri, [...(namedGraphs.get(iri) ?? []), ...fresh]);
          }
        }
        normalizeAll();
        break;
      }
      case 'delete-data': {
        for (const group of operation.quads) {
          const keys = new Set(group.triples.map((triple) => tripleKey(groundTriple(triple))));
          if (keys.size === 0) continue;
          if (group.graph === null) {
            defaultGraph = defaultGraph.filter((triple) => !keys.has(tripleKey(triple)));
          } else {
            const iri = (group.graph as { readonly kind: 'iri'; readonly iri: string }).iri;
            const existing = namedGraphs.get(iri);
            if (existing !== undefined) {
              namedGraphs.set(iri, existing.filter((triple) => !keys.has(tripleKey(triple))));
            }
          }
        }
        normalizeAll();
        break;
      }
      case 'modify': {
        const bindings = evaluateUpdateGroup(
          operation.group,
          defaultGraph,
          namedGraphs,
          operation.with,
          operation.using,
          options.using,
          options.usingGraphs,
          state.baseIri,
          options.remote,
          options.probeServices,
          entailment,
          operation.patternText,
          prologue,
          options.evaluateOwl,
        );
        const deletions: { graph: string | null; triples: RdfTriple[] }[] = [];
        const insertions: { graph: string | null; triples: RdfTriple[] }[] = [];
        const instantiate = (
          out: { graph: string | null; triples: RdfTriple[] }[],
          quads: readonly UpdateQuadGroup[],
          solution: Binding,
        ): void => {
          const nodes = new Map<string, RdfBnode>();
          const alloc = (): RdfBnode => freshBnode();
          for (const group of quads) {
            let graph: string | null;
            if (group.graph === null) graph = operation.with;
            else if (group.graph.kind === 'iri') graph = group.graph.iri;
            else {
              const term = solution.get(group.graph.name);
              if (term === undefined || term.kind !== 'iri') continue;
              graph = term.iri;
            }
            let bucket = out.find((edit) => edit.graph === graph);
            if (bucket === undefined) {
              bucket = { graph, triples: [] };
              out.push(bucket);
            }
            for (const template of group.triples) {
              const subject = instantiateTemplateTerm(template.subject, solution, nodes, alloc);
              const predicate = constructPredicateValue(template.predicate, solution);
              const object = instantiateTemplateTerm(template.object, solution, nodes, alloc);
              if (subject === undefined || predicate === undefined || object === undefined) continue;
              bucket.triples.push({ subject: subject as RdfIri | RdfBnode, predicate, object });
            }
          }
        };
        for (const solution of bindings) {
          instantiate(deletions, operation.deleteQuads, solution);
          instantiate(insertions, operation.insertQuads, solution);
        }
        for (const edit of deletions) {
          const keys = new Set(edit.triples.map(tripleKey));
          if (edit.graph === null) {
            defaultGraph = defaultGraph.filter((triple) => !keys.has(tripleKey(triple)));
          } else {
            const existing = namedGraphs.get(edit.graph);
            if (existing !== undefined) {
              namedGraphs.set(edit.graph, existing.filter((triple) => !keys.has(tripleKey(triple))));
            }
          }
        }
        for (const edit of insertions) {
          if (edit.triples.length === 0) continue;
          if (edit.graph === null) defaultGraph.push(...edit.triples);
          else namedGraphs.set(edit.graph, [...(namedGraphs.get(edit.graph) ?? []), ...edit.triples]);
        }
        normalizeAll();
        break;
      }
      case 'clear': {
        if (operation.target.kind === 'default') defaultGraph = [];
        else if (operation.target.kind === 'named') {
          for (const iri of [...namedGraphs.keys()]) namedGraphs.set(iri, []);
        } else if (operation.target.kind === 'all') {
          defaultGraph = [];
          for (const iri of [...namedGraphs.keys()]) namedGraphs.set(iri, []);
        } else if (!namedGraphs.has(operation.target.iri)) {
          if (!operation.silent) updateFailed('clear', operation.target.iri, 'missing');
        } else namedGraphs.set(operation.target.iri, []);
        normalizeAll();
        break;
      }
      case 'create': {
        if (namedGraphs.has(operation.iri)) {
          if (!operation.silent) updateFailed('create', operation.iri, 'exists');
        } else namedGraphs.set(operation.iri, []);
        break;
      }
      case 'drop': {
        const target = operation.target;
        if (target.kind === 'default') defaultGraph = [];
        else if (target.kind === 'named') namedGraphs.clear();
        else if (target.kind === 'all') {
          defaultGraph = [];
          namedGraphs.clear();
        } else if (!namedGraphs.has(target.iri)) {
          if (!operation.silent) updateFailed('drop', target.iri, 'missing');
        } else namedGraphs.delete(target.iri);
        break;
      }
      case 'transfer': {
        const source = operation.source;
        const destination = operation.destination;
        if (source.kind === 'default' && destination.kind === 'default') break;
        if (
          source.kind === 'iri' &&
          destination.kind === 'iri' &&
          source.iri === destination.iri
        ) {
          break;
        }
        if (source.kind === 'iri' && !namedGraphs.has(source.iri)) {
          if (!operation.silent) updateFailed(operation.transfer, source.iri, 'missing');
          break;
        }
        const sourceTriples = [
          ...(source.kind === 'default' ? defaultGraph : namedGraphs.get(source.iri)!),
        ];
        if (operation.transfer === 'add') {
          if (destination.kind === 'default') defaultGraph.push(...sourceTriples);
          else {
            namedGraphs.set(destination.iri, [
              ...(namedGraphs.get(destination.iri) ?? []),
              ...sourceTriples,
            ]);
          }
        } else {
          if (destination.kind === 'default') defaultGraph = [...sourceTriples];
          else namedGraphs.set(destination.iri, [...sourceTriples]);
          if (operation.transfer === 'move') {
            if (source.kind === 'default') defaultGraph = [];
            else namedGraphs.delete(source.iri);
          }
        }
        normalizeAll();
        break;
      }
      case 'load': {
        const entry = options.loaded?.get(operation.source);
        if (entry === undefined) {
          if (!operation.silent) updateFailed('load', operation.source, 'loader-unavailable');
          break;
        }
        if (!entry.ok) {
          if (operation.silent) break;
          if (entry.error instanceof NovaError) throw entry.error;
          throw new NovaError('SPARQL_UPDATE_FAILED', `SPARQL Update load failed for ${operation.source}`, {
            operation: 'load',
            iri: operation.source,
            reason: 'load-failed',
          });
        }
        const mapping = new Map<string, RdfBnode>();
        const dataset = entry.dataset;
        if (operation.target === null && dataset !== undefined && dataset.namedGraphs.size > 0) {
          defaultGraph.push(...freshenTriples(normalizeTriples(dataset.defaultTriples), mapping));
          for (const [iri, triples] of dataset.namedGraphs) {
            namedGraphs.set(iri, [
              ...(namedGraphs.get(iri) ?? []),
              ...freshenTriples(normalizeTriples(triples), mapping),
            ]);
          }
        } else {
          const fresh = freshenTriples(normalizeTriples(entry.triples), mapping);
          if (operation.target === null) defaultGraph.push(...fresh);
          else {
            namedGraphs.set(operation.target, [
              ...(namedGraphs.get(operation.target) ?? []),
              ...fresh,
            ]);
          }
        }
        normalizeAll();
        break;
      }
    }
  }
  return { defaultGraph, namedGraphs, operators: [...operators] };
}
