import type { JsonValue, QueryAnchor } from '@agentix-e/novadb-specs';
import { NovaError, type NovaErrorCode } from '../errors.ts';
import {
  RDF_TYPE_IRI,
  XSD_NAMESPACE,
  compareTerms,
  integerTerm,
  normalizeTriples,
  numericValue,
  serializeTerm,
  termEquals,
  termToJson,
  type RdfIri,
  type RdfLiteral,
  type RdfTerm,
  type RdfTriple,
} from './ontology.ts';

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
  'SUBQUERY',
  'SERVICE',
];

/** Maximum distinct path nodes visited before the poison-graph guard trips. */
export const SPARQL_MAX_PATH_NODES = 1024;

/** Boundary note attached to every federated result. */
export const SERVICE_SILENT_BOUNDARY =
  'SERVICE SILENT silent-empty semantics are rewritten to a named rejection';
export const FEDERATED_INSTANT_BOUNDARY =
  'federated live results are not guaranteed to be at the same instant as local business rows and are excluded from cross-DC sums and fan-out';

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
]);
const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);
const COMPARE_OPERATORS: ReadonlySet<string> = new Set(['=', '!=', '<', '<=', '>', '>=']);

type TokenKind = 'var' | 'iri' | 'pname' | 'string' | 'number' | 'word' | 'punct' | 'eof';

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

type SubjectTerm = VarTerm | RdfIri;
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
type ComplexPath = PathIri | PathReverseIri | PathSeq | PathAlt | PathMod;
type PathExpr = ComplexPath | PathVar;

type ValueExpr =
  | { readonly kind: 'term'; readonly term: ExprTerm }
  | { readonly kind: 'or'; readonly left: ValueExpr; readonly right: ValueExpr }
  | { readonly kind: 'and'; readonly left: ValueExpr; readonly right: ValueExpr }
  | { readonly kind: 'not'; readonly expr: ValueExpr }
  | { readonly kind: 'compare'; readonly op: ComparisonOp; readonly left: ValueExpr; readonly right: ValueExpr }
  | { readonly kind: 'bound'; readonly name: string }
  | { readonly kind: 'regex'; readonly expr: ValueExpr; readonly pattern: string }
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
  | { readonly kind: 'is-iri' | 'is-literal'; readonly expr: ValueExpr };

type GroupElement =
  | { readonly kind: 'triple'; readonly subject: SubjectTerm; readonly path: PathExpr; readonly object: ObjectTerm }
  | { readonly kind: 'filter'; readonly expr: ValueExpr }
  | { readonly kind: 'bind'; readonly expr: ValueExpr; readonly name: string }
  | {
      readonly kind: 'values';
      readonly variables: readonly string[];
      readonly rows: readonly (readonly (RdfTerm | null)[])[];
    }
  | { readonly kind: 'minus'; readonly group: PatternGroup }
  | { readonly kind: 'optional'; readonly group: PatternGroup }
  | { readonly kind: 'union'; readonly branches: readonly PatternGroup[] }
  | { readonly kind: 'group'; readonly group: PatternGroup }
  | { readonly kind: 'subquery'; readonly query: SelectQuery }
  | {
      readonly kind: 'service';
      readonly key: string;
      readonly iri: string;
      readonly silent: boolean;
      readonly scope: PatternGroup;
    };

interface PatternGroup {
  readonly elements: readonly GroupElement[];
}

type AggregateFn = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';

type ProjectionItem =
  | { readonly kind: 'var'; readonly name: string }
  | { readonly kind: 'aggregate'; readonly fn: 'COUNT'; readonly arg: string | '*'; readonly alias: string }
  | {
      readonly kind: 'aggregate';
      readonly fn: 'SUM' | 'AVG' | 'MIN' | 'MAX';
      readonly arg: string;
      readonly alias: string;
    };

interface SelectQuery {
  readonly star: boolean;
  readonly projection: readonly ProjectionItem[];
  readonly group: PatternGroup;
  readonly groupBy: readonly string[];
  readonly aggregate: boolean;
}

interface ServiceDraft {
  readonly key: string;
  readonly iri: string;
  readonly raw: string;
  readonly silent: boolean;
}

interface ParserState {
  readonly source: string;
  readonly tokens: readonly Token[];
  index: number;
  readonly prefixes: Map<string, string>;
  readonly operators: Set<string>;
  readonly services: ServiceDraft[];
  serviceCounter: number;
}

/** A SERVICE endpoint that must be fetched before deterministic evaluation. */
export interface SparqlServiceRequest {
  readonly key: string;
  readonly iri: string;
  readonly query: string;
  readonly silent: boolean;
}

/** A frozen remote solution table or a named fetch failure. */
export type SparqlRemoteSlice =
  | {
      readonly ok: true;
      readonly bindings: readonly ReadonlyMap<string, RdfTerm>[];
      readonly anchor: QueryAnchor;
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
  readonly subject: RdfIri;
}

interface GraphIndex {
  readonly triples: readonly RdfTriple[];
  readonly byPredicate: ReadonlyMap<string, readonly RdfTriple[]>;
  readonly subjects: readonly RdfIri[];
  readonly outgoing: ReadonlyMap<string, readonly PathEdge[]>;
  readonly incoming: ReadonlyMap<string, readonly IncomingEdge[]>;
}

const RDF_LANGSTRING_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';
const XSD_STRING_IRI = `${XSD_NAMESPACE}string`;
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
  readonly maxPathSteps: number;
  readonly maxPathNodes: number;
  steps: number;
  readonly visited: Set<string>;
  readonly remote: ReadonlyMap<string, SparqlRemoteSlice> | undefined;
  readonly anchors: QueryAnchor[];
}

/** Options controlling property-path evaluation budgets and frozen remote slices. */
export interface SparqlOptions {
  readonly maxPathSteps: number;
  readonly remote?: ReadonlyMap<string, SparqlRemoteSlice>;
}

/** Evaluation result: projected rows plus the operators actually exercised. */
export interface SparqlEvaluation {
  readonly rows: readonly Record<string, JsonValue>[];
  readonly operators: readonly string[];
  readonly federated: boolean;
  readonly anchors: readonly QueryAnchor[];
}

function sparqlParseError(expected: string, got: string): never {
  throw new NovaError('SPARQL_PARSE_ERROR', `expected ${expected} but found ${got}`, { expected, got });
}

function readQuoted(text: string, start: number): { value: string; next: number } {
  let i = start + 1;
  let value = '';
  for (;;) {
    if (i >= text.length) sparqlParseError('closing quote', '<end of input>');
    const ch = text[i]!;
    if (ch === '"') return { value, next: i + 1 };
    if (ch === '\n' || ch === '\r') sparqlParseError('single-line string', ch);
    if (ch === '\\') {
      const esc = text[i + 1];
      switch (esc) {
        case 't':
          value += '\t';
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
        case '"':
          value += '"';
          i += 2;
          break;
        case '\\':
          value += '\\';
          i += 2;
          break;
        default:
          sparqlParseError('escape sequence', esc === undefined ? '<end of input>' : `\\${esc}`);
      }
      continue;
    }
    value += ch;
    i += 1;
  }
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
    if (ch === '"') {
      const quoted = readQuoted(text, i);
      push('string', quoted.value, i);
      i = quoted.next;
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
    if (/[A-Za-z_]/.test(ch)) {
      const matched = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(text.slice(i))!;
      const word = matched[0];
      const after = i + word.length;
      if (text[after] === ':') {
        const local = /^[A-Za-z0-9_-]*/.exec(text.slice(after + 1))!;
        push('pname', `${word}:${local[0]}`, i);
        i = after + 1 + local[0].length;
      } else {
        push('word', word, i);
        i = after;
      }
      continue;
    }
    if (ch === ':') {
      const local = /^[A-Za-z0-9_-]*/.exec(text.slice(i + 1))!;
      push('pname', `:${local[0]}`, i);
      i += 1 + local[0].length;
      continue;
    }
    if ('{}() .,;*+/|^-'.replace(' ', '').includes(ch)) {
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

function termIri(token: Token, prefixes: ReadonlyMap<string, string>): RdfIri {
  if (token.kind === 'iri') return { kind: 'iri', iri: token.value };
  if (token.kind === 'pname') {
    const separator = token.value.indexOf(':');
    const prefix = token.value.slice(0, separator);
    const base = prefixes.get(prefix);
    if (base === undefined) sparqlParseError(`declared prefix '${prefix}:'`, token.value);
    return { kind: 'iri', iri: `${base}${token.value.slice(separator + 1)}` };
  }
  return sparqlParseError('IRI', tokenLabel(token));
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
    return termIri(token, state.prefixes);
  }
  return sparqlParseError('subject term', tokenLabel(token));
}

function quotedLiteral(state: ParserState, value: string): RdfTerm {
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
    datatype: termIri(datatypeToken, state.prefixes).iri,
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
    return termIri(token, state.prefixes);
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

function parsePathPrimary(state: ParserState): PathExpr {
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
    return { kind: 'iri', iri: termIri(token, state.prefixes).iri };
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
    return { kind: 'const', term: termIri(token, state.prefixes) };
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

function parseArgumentList(state: ParserState): ValueExpr[] {
  const args: ValueExpr[] = [parseValueExpr(state)];
  while (isPunct(current(state), ',')) {
    advance(state);
    args.push(parseValueExpr(state));
  }
  expectPunct(state, ')');
  return args;
}

function parsePrimaryValue(state: ParserState): ValueExpr {
  const token = current(state);
  if (isPunct(token, '(')) {
    advance(state);
    const inner = parseValueExpr(state);
    expectPunct(state, ')');
    return inner;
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
    expectPunct(state, ')');
    try {
      new RegExp(pattern.value);
    } catch {
      sparqlParseError('valid regular expression', pattern.value);
    }
    return { kind: 'regex', expr, pattern: pattern.value };
  }
  if (token.kind === 'word') {
    const upper = token.value.toUpperCase();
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
      const args = parseArgumentList(state);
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
  return { kind: 'term', term: parseTermExpr(state) };
}

function addPatternVars(group: PatternGroup, vars: Set<string>): void {
  for (const element of group.elements) {
    switch (element.kind) {
      case 'triple':
        if (element.subject.kind === 'var') vars.add(element.subject.name);
        if (element.path.kind === 'var') vars.add(element.path.name);
        if (element.object.kind === 'var') vars.add(element.object.name);
        break;
      case 'bind':
        vars.add(element.name);
        break;
      case 'values':
        for (const name of element.variables) vars.add(name);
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

function parseValuesElement(state: ParserState): GroupElement {
  let variables: string[];
  if (current(state).kind === 'var') {
    variables = [expectVar(state)];
  } else {
    expectPunct(state, '(');
    variables = [];
    while (current(state).kind === 'var') variables.push(expectVar(state));
    expectPunct(state, ')');
    if (variables.length === 0) sparqlParseError('VALUES variable', ')');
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

function parseGroupBody(state: ParserState): PatternGroup {
  const elements: GroupElement[] = [];
  while (!isPunct(current(state), '}')) {
    if (current(state).kind === 'eof') sparqlParseError("'}'", 'end of query');
    if (isPunct(current(state), '.')) {
      if (elements.length === 0) sparqlParseError('group element', '.');
      advance(state);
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
      expectPunct(state, '{');
      const group = parseGroupBody(state);
      expectPunct(state, '}');
      state.operators.add('MINUS');
      elements.push({ kind: 'minus', group });
      continue;
    }
    if (isWord(current(state), 'OPTIONAL')) {
      advance(state);
      expectPunct(state, '{');
      const group = parseGroupBody(state);
      expectPunct(state, '}');
      state.operators.add('OPTIONAL');
      elements.push({ kind: 'optional', group });
      continue;
    }
    if (isWord(current(state), 'FILTER')) {
      advance(state);
      expectPunct(state, '(');
      const expr = parseValueExpr(state);
      expectPunct(state, ')');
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
      if (endpointToken.kind === 'var') {
        throw new NovaError('E_SEMANTIC_UNSUPPORTED', 'SERVICE with a variable endpoint is not supported', {
          feature: 'SERVICE_ENDPOINT_VARIABLE',
        });
      }
      if (endpointToken.kind !== 'iri' && endpointToken.kind !== 'pname') {
        sparqlParseError('service endpoint IRI', tokenLabel(endpointToken));
      }
      const iri = termIri(endpointToken, state.prefixes).iri;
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
        raw: state.source.slice(open.pos + 1, close.pos),
        silent,
      });
      state.operators.add('SERVICE');
      elements.push({
        kind: 'service',
        key: `service-${state.serviceCounter}`,
        iri,
        silent,
        scope,
      });
      continue;
    }
    if (isPunct(current(state), '{')) {
      advance(state);
      if (isWord(current(state), 'SELECT')) {
        const query = parseSelectQuery(state);
        expectPunct(state, '}');
        state.operators.add('SUBQUERY');
        elements.push({ kind: 'subquery', query });
        continue;
      }
      const first = parseGroupBody(state);
      expectPunct(state, '}');
      if (isWord(current(state), 'UNION')) {
        const branches: PatternGroup[] = [first];
        while (isWord(current(state), 'UNION')) {
          advance(state);
          expectPunct(state, '{');
          branches.push(parseGroupBody(state));
          expectPunct(state, '}');
        }
        state.operators.add('UNION');
        elements.push({ kind: 'union', branches });
      } else {
        elements.push({ kind: 'group', group: first });
      }
      continue;
    }
    const subject = parseSubjectTerm(state);
    const path = parsePathExpr(state);
    const object = parseObjectTerm(state);
    if (isPunct(current(state), '.')) advance(state);
    state.operators.add('BGP');
    elements.push({ kind: 'triple', subject, path, object });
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
    const fnToken = current(state);
    if (fnToken.kind !== 'word') sparqlParseError('aggregate function', tokenLabel(fnToken));
    const fn = fnToken.value.toUpperCase();
    if (!AGGREGATE_FUNCTIONS.has(fn)) sparqlParseError('aggregate function', fnToken.value);
    advance(state);
    expectPunct(state, '(');
    let arg: string | '*';
    if (isPunct(current(state), '*')) {
      advance(state);
      arg = '*';
    } else {
      arg = expectVar(state);
    }
    expectPunct(state, ')');
    expectWord(state, 'AS');
    const alias = expectVar(state);
    expectPunct(state, ')');
    state.operators.add('AGGREGATE');
    if (fn === 'COUNT') {
      projection.push({ kind: 'aggregate', fn: 'COUNT', arg, alias });
    } else {
      if (arg === '*') sparqlParseError('variable aggregate argument', '*');
      projection.push({
        kind: 'aggregate',
        fn: fn as 'SUM' | 'AVG' | 'MIN' | 'MAX',
        arg,
        alias,
      });
    }
  }
  if (projection.length === 0) sparqlParseError('projection', tokenLabel(current(state)));
  return { star: false, projection };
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
  const { star, projection } = parseProjection(state);
  if (isWord(current(state), 'WHERE')) advance(state);
  expectPunct(state, '{');
  const group = parseGroupBody(state);
  expectPunct(state, '}');
  const groupBy: string[] = [];
  if (isWord(current(state), 'GROUP')) {
    advance(state);
    expectWord(state, 'BY');
    while (current(state).kind === 'var') groupBy.push(expectVar(state));
    if (groupBy.length === 0) sparqlParseError('group variable', tokenLabel(current(state)));
    state.operators.add('AGGREGATE');
  }
  const hasAggregate = projection.some((item) => item.kind === 'aggregate');
  const aggregate = hasAggregate || groupBy.length > 0;
  if (aggregate) {
    if (star) sparqlParseError('grouped projection', '*');
    for (const item of projection) {
      if (item.kind === 'var' && !groupBy.includes(item.name)) {
        sparqlParseError(`grouped variable ?${item.name} listed in GROUP BY`, `?${item.name}`);
      }
    }
  }
  return { star, projection, group, groupBy, aggregate };
}

interface ParsedQuery {
  readonly query: SelectQuery;
  readonly operators: readonly string[];
  readonly services: readonly SparqlServiceRequest[];
}

function parseQuery(text: string): ParsedQuery {
  const tokens = tokenize(text);
  for (const token of tokens) {
    if (token.kind === 'word' && token.value.toUpperCase() === 'OFFSET') {
      throw new NovaError('SPARQL_OFFSET_FORBIDDEN', 'OFFSET is not supported; paginate with a cursor', {
        fallback: 'use nextCursor pagination',
      });
    }
  }
  const state: ParserState = {
    source: text,
    tokens,
    index: 0,
    prefixes: new Map(),
    operators: new Set(),
    services: [],
    serviceCounter: 0,
  };
  while (isWord(current(state), 'PREFIX')) {
    advance(state);
    const prefixToken = current(state);
    if (prefixToken.kind !== 'pname') sparqlParseError('prefix declaration', tokenLabel(prefixToken));
    advance(state);
    const iriToken = current(state);
    if (iriToken.kind !== 'iri') sparqlParseError('prefix IRI', tokenLabel(iriToken));
    advance(state);
    state.prefixes.set(prefixToken.value.slice(0, prefixToken.value.indexOf(':')), iriToken.value);
  }
  const query = parseSelectQuery(state);
  if (current(state).kind !== 'eof') sparqlParseError('end of query', tokenLabel(current(state)));
  const operators = SPARQL_ALGEBRA_COVERAGE.filter((name) => state.operators.has(name));
  const prefixHeader = [...state.prefixes.entries()]
    .map(([prefix, iri]) => `PREFIX ${prefix}: <${iri}>`)
    .join('\n');
  const services: SparqlServiceRequest[] = state.services.map((draft) => ({
    key: draft.key,
    iri: draft.iri,
    silent: draft.silent,
    query: `${prefixHeader.length === 0 ? '' : `${prefixHeader}\n`}SELECT * WHERE { ${draft.raw} }`,
  }));
  return { query, operators, services };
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
  const subjectMap = new Map<string, RdfIri>();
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
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map((entry) => entry[1]);
  return { triples, byPredicate, subjects, outgoing, incoming };
}

function sortTerms(terms: readonly RdfTerm[]): RdfTerm[] {
  const unique = new Map<string, RdfTerm>();
  for (const term of terms) unique.set(serializeTerm(term), term);
  return [...unique.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((entry) => entry[1]);
}

function stepPath(nodes: readonly RdfTerm[], iri: string, ctx: EvalContext): RdfTerm[] {
  const next: RdfTerm[] = [];
  for (const node of nodes) {
    if (node.kind !== 'iri') continue;
    const edges = ctx.graph.outgoing.get(serializeTerm(node));
    if (edges === undefined) continue;
    for (const edge of edges) {
      if (edge.predicate !== iri) continue;
      ctx.steps += 1;
      if (ctx.steps > ctx.maxPathSteps) {
        throw new NovaError('SPARQL_PATH_BUDGET_EXCEEDED', `property path exceeded ${ctx.maxPathSteps} steps`, {
          budget: ctx.maxPathSteps,
          steps: ctx.steps,
        });
      }
      const key = serializeTerm(edge.object);
      if (!ctx.visited.has(key)) {
        ctx.visited.add(key);
        if (ctx.visited.size > ctx.maxPathNodes) {
          throw new NovaError('SPARQL_POISON_GRAPH', `property path visited more than ${ctx.maxPathNodes} nodes`, {
            seen: ctx.visited.size,
            maxNodes: ctx.maxPathNodes,
          });
        }
      }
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
      ctx.steps += 1;
      if (ctx.steps > ctx.maxPathSteps) {
        throw new NovaError('SPARQL_PATH_BUDGET_EXCEEDED', `property path exceeded ${ctx.maxPathSteps} steps`, {
          budget: ctx.maxPathSteps,
          steps: ctx.steps,
        });
      }
      const key = serializeTerm(edge.subject);
      if (!ctx.visited.has(key)) {
        ctx.visited.add(key);
        if (ctx.visited.size > ctx.maxPathNodes) {
          throw new NovaError('SPARQL_POISON_GRAPH', `property path visited more than ${ctx.maxPathNodes} nodes`, {
            seen: ctx.visited.size,
            maxNodes: ctx.maxPathNodes,
          });
        }
      }
      previous.push(edge.subject);
    }
  }
  return sortTerms(previous);
}

function evalComplexPath(start: RdfTerm, path: ComplexPath, ctx: EvalContext): RdfTerm[] {
  switch (path.kind) {
    case 'iri':
      return stepPath([start], path.iri, ctx);
    case 'reverse-iri':
      return stepReversePath([start], path.iri, ctx);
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
      if (path.mod === '?') {
        return sortTerms([start, ...evalComplexPath(start, path.inner, ctx)]);
      }
      const plusPath: PathMod = { kind: 'mod', mod: '+', inner: path.inner };
      const results: RdfTerm[] = [];
      const resultKeys = new Set<string>();
      const queue: RdfTerm[] = [start];
      for (;;) {
        const node = queue.shift();
        if (node === undefined) break;
        for (const reached of evalComplexPath(node, path.inner, ctx)) {
          const key = serializeTerm(reached);
          if (!resultKeys.has(key)) {
            resultKeys.add(key);
            results.push(reached);
            queue.push(reached);
          }
        }
      }
      if (path.mod === '*') return sortTerms([start, ...results]);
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
  if (pattern.kind === 'literal') return termEquals(pattern, value) ? binding : null;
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
  const out: Binding[] = [];
  for (const binding of solutions) {
    const starts: { readonly start: RdfTerm; readonly base: Binding }[] = [];
    if (subject.kind === 'var') {
      const bound = binding.get(subject.name);
      if (bound === undefined) {
        for (const start of ctx.graph.subjects) {
          const base = new Map(binding);
          base.set(subject.name, start);
          starts.push({ start, base });
        }
      } else if (bound.kind === 'iri') {
        starts.push({ start: bound, base: binding });
      }
    } else {
      starts.push({ start: subject, base: binding });
    }
    for (const candidate of starts) {
      for (const end of evalComplexPath(candidate.start, path, ctx)) {
        const bound = bindTerm(object, end, candidate.base);
        if (bound !== null) out.push(bound);
      }
    }
  }
  return out;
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

function evalValue(expr: ValueExpr, binding: Binding): RdfTerm | undefined {
  switch (expr.kind) {
    case 'term':
      return termOfExpr(expr.term, binding);
    case 'or': {
      if (effectiveBoolean(evalValue(expr.left, binding))) return booleanLiteral(true);
      return booleanLiteral(effectiveBoolean(evalValue(expr.right, binding)));
    }
    case 'and': {
      if (!effectiveBoolean(evalValue(expr.left, binding))) return booleanLiteral(false);
      return booleanLiteral(effectiveBoolean(evalValue(expr.right, binding)));
    }
    case 'not':
      return booleanLiteral(!effectiveBoolean(evalValue(expr.expr, binding)));
    case 'compare':
      return booleanLiteral(compareValues(evalValue(expr.left, binding), evalValue(expr.right, binding), expr.op));
    case 'bound':
      return booleanLiteral(binding.has(expr.name));
    case 'regex': {
      const term = evalValue(expr.expr, binding);
      if (term === undefined) return undefined;
      const lexical = term.kind === 'iri' ? term.iri : term.value;
      return booleanLiteral(new RegExp(expr.pattern).test(lexical));
    }
    case 'arith':
      return arithmeticValue(expr.op, evalValue(expr.left, binding), evalValue(expr.right, binding));
    case 'neg':
    case 'plus': {
      const term = evalValue(expr.expr, binding);
      if (term === undefined) return undefined;
      const numeric = numericValue(term);
      if (numeric === null) return undefined;
      return numericTerm(expr.kind === 'neg' ? -numeric : numeric, isIntegerTerm(term));
    }
    case 'str': {
      const term = evalValue(expr.expr, binding);
      if (term === undefined) return undefined;
      return { kind: 'literal', value: term.kind === 'iri' ? term.iri : term.value, datatype: null, language: null };
    }
    case 'lang': {
      const term = evalValue(expr.expr, binding);
      if (term === undefined || term.kind !== 'literal') return undefined;
      return { kind: 'literal', value: term.language ?? '', datatype: null, language: null };
    }
    case 'datatype': {
      const term = evalValue(expr.expr, binding);
      if (term === undefined || term.kind !== 'literal') return undefined;
      if (term.datatype !== null) return { kind: 'iri', iri: term.datatype };
      if (term.language !== null) return { kind: 'iri', iri: RDF_LANGSTRING_IRI };
      return { kind: 'iri', iri: XSD_STRING_IRI };
    }
    case 'strlen': {
      const term = evalValue(expr.expr, binding);
      if (term === undefined || !isStringLiteral(term)) return undefined;
      return integerTerm([...term.value].length);
    }
    case 'ucase':
    case 'lcase': {
      const term = evalValue(expr.expr, binding);
      if (term === undefined || !isStringLiteral(term)) return undefined;
      const value = expr.kind === 'ucase' ? term.value.toUpperCase() : term.value.toLowerCase();
      return { ...term, value };
    }
    case 'concat': {
      const parts: RdfTerm[] = [];
      for (const arg of expr.args) {
        const value = evalValue(arg, binding);
        if (value === undefined) return undefined;
        parts.push(value);
      }
      let lexical = '';
      let language: string | null = null;
      let hasTag = false;
      let mixed = false;
      for (const part of parts) {
        if (part.kind !== 'literal') return undefined;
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
      const cond = evalValue(expr.cond, binding);
      if (cond === undefined) return undefined;
      return evalValue(effectiveBoolean(cond) ? expr.then : expr.otherwise, binding);
    }
    case 'coalesce': {
      for (const arg of expr.args) {
        const value = evalValue(arg, binding);
        if (value !== undefined) return value;
      }
      return undefined;
    }
    case 'is-iri': {
      const term = evalValue(expr.expr, binding);
      if (term === undefined) return undefined;
      return booleanLiteral(term.kind === 'iri');
    }
    case 'is-literal': {
      const term = evalValue(expr.expr, binding);
      if (term === undefined) return undefined;
      return booleanLiteral(term.kind === 'literal');
    }
  }
}

function evalExpr(expr: ValueExpr, binding: Binding): boolean {
  return effectiveBoolean(evalValue(expr, binding));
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

function evaluateGroup(group: PatternGroup, initial: readonly Binding[], ctx: EvalContext): Binding[] {
  let solutions: Binding[] = [...initial];
  for (const element of group.elements) {
    switch (element.kind) {
      case 'triple':
        solutions = joinTriple(solutions, element.subject, element.path, element.object, ctx);
        break;
      case 'filter':
        solutions = solutions.filter((solution) => evalExpr(element.expr, solution));
        break;
      case 'bind': {
        const out: Binding[] = [];
        for (const solution of solutions) {
          const value = evalValue(element.expr, solution);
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
      case 'values': {
        const out: Binding[] = [];
        for (const solution of solutions) {
          for (const row of element.rows) {
            let candidate: Binding | null = new Map(solution);
            let index = 0;
            for (const value of row) {
              const name = element.variables[index]!;
              index += 1;
              if (value === null) continue;
              const existing = candidate.get(name);
              if (existing === undefined) {
                candidate.set(name, value);
              } else if (!termEquals(existing, value)) {
                candidate = null;
                break;
              }
            }
            if (candidate !== null) out.push(candidate);
          }
        }
        solutions = out;
        break;
      }
      case 'minus': {
        const right = evaluateGroup(element.group, [new Map()], ctx);
        solutions = solutions.filter((left) => !right.some((candidate) => minusCompatible(left, candidate)));
        break;
      }
      case 'optional': {
        const out: Binding[] = [];
        for (const solution of solutions) {
          const extended = evaluateGroup(element.group, [solution], ctx);
          if (extended.length === 0) out.push(solution);
          else out.push(...extended);
        }
        solutions = out;
        break;
      }
      case 'union': {
        const out: Binding[] = [];
        for (const solution of solutions) {
          for (const branch of element.branches) {
            out.push(...evaluateGroup(branch, [solution], ctx));
          }
        }
        solutions = out;
        break;
      }
      case 'group': {
        const out: Binding[] = [];
        for (const solution of solutions) {
          out.push(...evaluateGroup(element.group, [solution], ctx));
        }
        solutions = out;
        break;
      }
      case 'subquery': {
        const projected = selectSolutions(element.query, ctx);
        const out: Binding[] = [];
        for (const left of solutions) {
          for (const right of projected) {
            let compatible = true;
            for (const [name, value] of right) {
              const existing = left.get(name);
              if (existing !== undefined && !termEquals(existing, value)) {
                compatible = false;
                break;
              }
            }
            if (!compatible) continue;
            const merged = new Map(left);
            for (const [name, value] of right) merged.set(name, value);
            out.push(merged);
          }
        }
        solutions = out;
        break;
      }
      case 'service': {
        const slice = ctx.remote?.get(element.key);
        if (slice === undefined) {
          throw new NovaError('SERVICE_IRI_NOT_ALLOWED', `service endpoint ${element.iri} is not allowed`, {
            allowKey: element.iri,
          });
        }
        if (!slice.ok) {
          const failure = slice.error;
          if (element.silent) {
            throw new NovaError(
              'FEDERATED_SILENT_REJECTED',
              `SERVICE SILENT ${element.iri} failed: ${failure.message}`,
              {
                iri: element.iri,
                cause: failure.code,
                degraded: true,
                boundaryUncovered: [SERVICE_SILENT_BOUNDARY],
              },
            );
          }
          throw new NovaError(failure.code, failure.message, {
            ...(failure.details ?? {}),
            iri: element.iri,
            degraded: failure.details?.degraded === true,
          });
        }
        if (!ctx.anchors.some((anchor) => anchor.fetchSnapshotDigest === slice.anchor.fetchSnapshotDigest)) {
          ctx.anchors.push(slice.anchor);
        }
        const joined: Binding[] = [];
        for (const left of solutions) {
          for (const right of slice.bindings) {
            let compatible = true;
            for (const [name, value] of right) {
              const existing = left.get(name);
              if (existing !== undefined && !termEquals(existing, value)) {
                compatible = false;
                break;
              }
            }
            if (!compatible) continue;
            const merged = new Map(left);
            for (const [name, value] of right) merged.set(name, value);
            joined.push(merged);
          }
        }
        solutions = joined;
        break;
      }
    }
  }
  return solutions;
}

type AggregateItem = Extract<ProjectionItem, { readonly kind: 'aggregate' }>;

function aggregateValue(item: AggregateItem, members: readonly Binding[]): RdfTerm | undefined {
  if (item.fn === 'COUNT') {
    if (item.arg === '*') return integerTerm(members.length);
    return integerTerm(members.filter((member) => member.has(item.arg)).length);
  }
  const terms: RdfTerm[] = [];
  for (const member of members) {
    const term = member.get(item.arg);
    if (term !== undefined) terms.push(term);
  }
  if (item.fn === 'MIN' || item.fn === 'MAX') {
    if (terms.length === 0) return undefined;
    let best = terms[0]!;
    for (const term of terms.slice(1)) {
      const order = compareTerms(term, best);
      if (item.fn === 'MIN' ? order < 0 : order > 0) best = term;
    }
    return best;
  }
  const numbers: number[] = [];
  for (const term of terms) {
    const numeric = numericValue(term);
    if (numeric !== null) numbers.push(numeric);
  }
  if (item.fn === 'SUM') {
    const total = numbers.reduce((sum, value) => sum + value, 0);
    return { kind: 'literal', value: String(total), datatype: `${XSD_NAMESPACE}decimal`, language: null };
  }
  if (numbers.length === 0) return undefined;
  const average = numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
  return { kind: 'literal', value: String(average), datatype: `${XSD_NAMESPACE}decimal`, language: null };
}

function groupMembers(query: SelectQuery, solutions: readonly Binding[]): { binding: Binding; members: Binding[] }[] {
  if (query.groupBy.length === 0) {
    const first = solutions[0];
    return [{ binding: new Map(first === undefined ? [] : first), members: [...solutions] }];
  }
  const groups = new Map<string, { binding: Binding; members: Binding[] }>();
  for (const solution of solutions) {
    const key = query.groupBy
      .map((name) => {
        const term = solution.get(name);
        return term === undefined ? '\u0000' : serializeTerm(term);
      })
      .join('\u0001');
    let group = groups.get(key);
    if (group === undefined) {
      const binding: Binding = new Map();
      for (const name of query.groupBy) {
        const term = solution.get(name);
        if (term !== undefined) binding.set(name, term);
      }
      group = { binding, members: [] };
      groups.set(key, group);
    }
    group.members.push(solution);
  }
  return [...groups.values()];
}

function projectSolutions(query: SelectQuery, solutions: readonly Binding[]): Binding[] {
  if (query.star) return [...solutions];
  const out: Binding[] = [];
  for (const solution of solutions) {
    const projected: Binding = new Map();
    for (const item of query.projection) {
      const variable = item as Extract<ProjectionItem, { readonly kind: 'var' }>;
      const term = solution.get(variable.name);
      if (term !== undefined) projected.set(variable.name, term);
    }
    out.push(projected);
  }
  return out;
}

function selectSolutions(query: SelectQuery, ctx: EvalContext): Binding[] {
  const solutions = evaluateGroup(query.group, [new Map()], ctx);
  if (!query.aggregate) return projectSolutions(query, solutions);
  const out: Binding[] = [];
  for (const group of groupMembers(query, solutions)) {
    const binding = new Map(group.binding);
    for (const item of query.projection) {
      if (item.kind !== 'aggregate') continue;
      const value = aggregateValue(item, group.members);
      if (value === undefined) binding.delete(item.alias);
      else binding.set(item.alias, value);
    }
    out.push(binding);
  }
  return out;
}

function bindingToRow(query: SelectQuery, binding: Binding): Record<string, JsonValue> {
  const row: Record<string, JsonValue> = {};
  if (query.star) {
    const names = [...binding.keys()].sort((a, b) => (a < b ? -1 : 1));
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
 * Parse and deterministically evaluate a SPARQL 1.1 SELECT query over an
 * in-memory RDF graph. Unsupported algebra fails with named errors.
 */
export function evaluateSparql(
  text: string,
  triples: readonly RdfTriple[],
  options: SparqlOptions,
): SparqlEvaluation {
  const parsed = parseQuery(text);
  const graph = buildGraph(triples);
  const ctx: EvalContext = {
    graph,
    maxPathSteps: options.maxPathSteps,
    maxPathNodes: SPARQL_MAX_PATH_NODES,
    steps: 0,
    visited: new Set(),
    remote: options.remote,
    anchors: [],
  };
  const bindings = selectSolutions(parsed.query, ctx);
  return {
    rows: bindings.map((binding) => bindingToRow(parsed.query, binding)),
    operators: parsed.operators,
    federated: ctx.anchors.length > 0,
    anchors: ctx.anchors,
  };
}
