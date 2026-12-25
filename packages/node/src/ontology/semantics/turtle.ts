import { NovaError } from '../../errors.ts';
import {
  RDF_TYPE_IRI,
  XSD_NAMESPACE,
  normalizeTriples,
  type RdfBnode,
  type RdfLiteral,
  type RdfSubject,
  type RdfTerm,
  type RdfTriple,
} from './ontology.ts';

const XSD_INTEGER = `${XSD_NAMESPACE}integer`;
const XSD_DECIMAL = `${XSD_NAMESPACE}decimal`;
const XSD_DOUBLE = `${XSD_NAMESPACE}double`;
const XSD_BOOLEAN = `${XSD_NAMESPACE}boolean`;
const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDF_FIRST = `${RDF_NS}first`;
const RDF_REST = `${RDF_NS}rest`;
const RDF_NIL = `${RDF_NS}nil`;

const PN_CHAR = /[A-Za-z0-9_-]|[^\x00-\x7f]/;
const PN_START = /[A-Za-z]|[^\x00-\x7f]/;
const PN_LOCAL_START = /[A-Za-z0-9_:]|[^\x00-\x7f]/;
const NAME_CHAR = /[A-Za-z0-9_:-]|[^\x00-\x7f]/;
const NUMERIC_PATTERN = /^[+-]?(?:(?:[0-9]+\.[0-9]*|\.[0-9]+|[0-9]+)[eE][+-]?[0-9]+|[0-9]*\.[0-9]+|[0-9]+)/;
const LANGTAG_PATTERN = /^@([A-Za-z]+(?:-[A-Za-z0-9]+)*)/;
const LOCAL_ESCAPES = "_~.-!$&'()*+,;=/?@%";
const IRI_FORBIDDEN = '<"{}|^`';

interface TurtleState {
  readonly text: string;
  pos: number;
  base: string | null;
  readonly prefixes: Map<string, string>;
  readonly bnodes: Map<string, RdfBnode>;
  readonly anonymous: RdfBnode[];
  /**
   * True when `text` is the complete input. While streaming, a failure at the
   * end of the buffered text is reported as {@link TurtleTruncated} so the
   * incremental parser can wait for the next chunk instead of rejecting input
   * that is merely incomplete.
   */
  readonly final: boolean;
}

/** Signals that the input ended in the middle of a statement while streaming. */
class TurtleTruncated extends Error {
  readonly reason: NovaError;

  constructor(reason: NovaError) {
    super(reason.message);
    this.reason = reason;
  }
}

function parseErrorMessage(expected: string, got: string): NovaError {
  return new NovaError('SPARQL_PARSE_ERROR', `expected ${expected} but found ${got}`, {
    expected,
    got,
  });
}

function parseFailure(state: TurtleState, expected: string): never {
  const atEnd = state.pos >= state.text.length;
  const got = atEnd ? '<end of input>' : state.text.slice(state.pos, state.pos + 16);
  const error = parseErrorMessage(expected, got);
  if (!state.final && atEnd) throw new TurtleTruncated(error);
  throw error;
}

/**
 * Report an incomplete construct: a streaming parser waits for more input,
 * while a complete document reports the same error as {@link parseFailure}.
 */
function truncated(state: TurtleState, expected: string): never {
  const error = parseErrorMessage(expected, '<end of input>');
  if (state.final) throw error;
  throw new TurtleTruncated(error);
}

function labelledBnode(state: TurtleState, label: string): RdfBnode {
  const existing = state.bnodes.get(label);
  if (existing !== undefined) return existing;
  const node: RdfBnode = { kind: 'bnode', label };
  state.bnodes.set(label, node);
  return node;
}

function freshBnode(state: TurtleState): RdfBnode {
  const node: RdfBnode = { kind: 'bnode', label: '' };
  state.anonymous.push(node);
  return node;
}

function readBlankNodeLabel(state: TurtleState): RdfBnode {
  const text = state.text;
  let i = state.pos + 2;
  const start = text[i];
  if (start === undefined) truncated(state, 'blank node label');
  if (!/[A-Za-z0-9_:]|[^\x00-\x7f]/.test(start)) {
    parseFailure(state, 'blank node label');
  }
  i += 1;
  while (i < text.length && /[A-Za-z0-9_:.-]|[^\x00-\x7f]/.test(text[i]!)) i += 1;
  if (i >= text.length && !state.final) truncated(state, 'blank node label');
  while (i > state.pos + 3 && text[i - 1] === '.') i -= 1;
  const label = text.slice(state.pos + 2, i);
  state.pos = i;
  return labelledBnode(state, label);
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function skipWs(state: TurtleState): void {
  for (;;) {
    while (state.pos < state.text.length && isWhitespace(state.text[state.pos])) state.pos += 1;
    if (state.text[state.pos] !== '#') return;
    while (state.pos < state.text.length && state.text[state.pos] !== '\n') state.pos += 1;
  }
}

function readHex(state: TurtleState, start: number, digits: number): number {
  if (start + digits > state.text.length && !state.final) truncated(state, 'unicode escape');
  const hex = state.text.slice(start, start + digits);
  if (hex.length !== digits || !/^[0-9A-Fa-f]+$/.test(hex)) parseFailure(state, 'unicode escape');
  const code = Number.parseInt(hex, 16);
  if (code > 0x10ffff) parseFailure(state, 'unicode scalar value');
  return code;
}

const RELATIVE_BASE_ORIGIN = 'http://document.invalid/';
const ABSOLUTE_IRI = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function resolveIri(state: TurtleState, ref: string): string {
  if (ABSOLUTE_IRI.test(ref)) {
    try {
      void new URL(ref);
    } catch {
      parseFailure(state, 'valid IRI');
    }
    return ref;
  }
  if (state.base === null) return ref;
  try {
    if (state.base.includes('://')) return new URL(ref, state.base).href;
    const resolved = new URL(ref, new URL(state.base, RELATIVE_BASE_ORIGIN));
    return resolved.href.startsWith(RELATIVE_BASE_ORIGIN) ? resolved.href.slice(RELATIVE_BASE_ORIGIN.length) : resolved.href;
  } catch {
    return parseFailure(state, 'valid IRI');
  }
}

function setBase(state: TurtleState, ref: string): void {
  if (state.base === null) {
    if (!ABSOLUTE_IRI.test(ref)) {
      try {
        state.base = new URL(ref, RELATIVE_BASE_ORIGIN).href.slice(RELATIVE_BASE_ORIGIN.length);
        return;
      } catch {
        parseFailure(state, 'absolute base IRI');
      }
    }
    try {
      void new URL(ref);
    } catch {
      parseFailure(state, 'absolute base IRI');
    }
    state.base = ref;
    return;
  }
  state.base = resolveIri(state, ref);
}

function readIriRef(state: TurtleState, resolve: boolean): string {
  const text = state.text;
  let i = state.pos + 1;
  let raw = '';
  for (;;) {
    const ch = text[i];
    if (ch === undefined) {
      if (!state.final) truncated(state, 'closing >');
      parseFailure(state, 'closing >');
    }
    if (ch === '>') {
      i += 1;
      break;
    }
    if (ch === '\\') {
      const marker = text[i + 1];
      if (marker === undefined) {
        if (!state.final) truncated(state, 'unicode escape');
        parseFailure(state, 'unicode escape');
      }
      const digits = marker === 'u' ? 4 : marker === 'U' ? 8 : 0;
      if (digits === 0) parseFailure(state, 'unicode escape');
      raw += String.fromCodePoint(readHex(state, i + 2, digits));
      i += 2 + digits;
      continue;
    }
    if (ch.charCodeAt(0) <= 0x20 || IRI_FORBIDDEN.includes(ch)) {
      parseFailure(state, 'valid IRI character');
    }
    raw += ch;
    i += 1;
  }
  state.pos = i;
  return resolve ? resolveIri(state, raw) : raw;
}

function readStringEscape(state: TurtleState): string {
  const text = state.text;
  const marker = text[state.pos + 1];
  if (marker === undefined) {
    if (!state.final) truncated(state, 'escape sequence');
    return parseFailure(state, 'escape sequence');
  }
  switch (marker) {
    case 't':
      state.pos += 2;
      return '\t';
    case 'b':
      state.pos += 2;
      return '\b';
    case 'n':
      state.pos += 2;
      return '\n';
    case 'r':
      state.pos += 2;
      return '\r';
    case 'f':
      state.pos += 2;
      return '\f';
    case '"':
      state.pos += 2;
      return '"';
    case "'":
      state.pos += 2;
      return "'";
    case '\\':
      state.pos += 2;
      return '\\';
    case 'u':
    case 'U': {
      const digits = marker === 'u' ? 4 : 8;
      const code = readHex(state, state.pos + 2, digits);
      state.pos += 2 + digits;
      return String.fromCodePoint(code);
    }
    default:
      return parseFailure(state, 'escape sequence');
  }
}

function readString(state: TurtleState): string {
  const text = state.text;
  const quote = text[state.pos];
  const triple = `${quote}${quote}${quote}`;
  const long = text.startsWith(triple, state.pos);
  state.pos += long ? 3 : 1;
  let value = '';
  for (;;) {
    if (state.pos >= text.length) parseFailure(state, 'closing quote');
    if (long && text.startsWith(triple, state.pos)) {
      state.pos += 3;
      return value;
    }
    const ch = text[state.pos]!;
    if (!long && ch === quote) {
      state.pos += 1;
      return value;
    }
    if (ch === '\\') {
      value += readStringEscape(state);
      continue;
    }
    if (!long && (ch === '\n' || ch === '\r')) parseFailure(state, 'single-line string');
    value += ch;
    state.pos += 1;
  }
}

function readPrefixName(state: TurtleState): string {
  const text = state.text;
  const start = state.pos;
  let end = start;
  while (end < text.length && text[end] !== ':') {
    const ch = text[end]!;
    if (!PN_CHAR.test(ch) && ch !== '.') break;
    end += 1;
  }
  if (text[end] !== ':') {
    if (end >= text.length && !state.final) truncated(state, 'prefix name');
    parseFailure(state, 'prefix name');
  }
  const prefix = text.slice(start, end);
  if (prefix.length > 0 && (!PN_START.test(prefix[0]!) || prefix.endsWith('.'))) {
    parseFailure(state, 'prefix name');
  }
  state.pos = end + 1;
  return prefix;
}

function hasLocalContinuation(text: string, index: number): boolean {
  const ch = text[index]!;
  return PN_CHAR.test(ch) || ch === ':' || ch === '%' || ch === '\\';
}

function readPrefixedName(state: TurtleState): string {
  const text = state.text;
  const prefix = readPrefixName(state);
  let local = '';
  let continueLocal = true;
  while (continueLocal) {
    continueLocal = false;
    const ch = text[state.pos];
    if (ch === undefined) break;
    if (ch === '\\') {
      const escaped = text[state.pos + 1];
      if (escaped === undefined) {
        if (!state.final) truncated(state, 'prefixed name escape');
        parseFailure(state, 'prefixed name escape');
      }
      if (!LOCAL_ESCAPES.includes(escaped)) {
        parseFailure(state, 'prefixed name escape');
      }
      local += escaped;
      state.pos += 2;
      continueLocal = true;
      continue;
    }
    if (ch === '%') {
      if (state.pos + 3 > text.length && !state.final) truncated(state, 'percent escape');
      const hex = text.slice(state.pos + 1, state.pos + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) parseFailure(state, 'percent escape');
      local += `%${hex}`;
      state.pos += 3;
      continueLocal = true;
      continue;
    }
    if (ch === '.' && local.length > 0) {
      let lookahead = state.pos + 1;
      while (text[lookahead] === '.') lookahead += 1;
      if (lookahead >= text.length) {
        if (!state.final) truncated(state, 'prefixed name');
        break;
      }
      if (!hasLocalContinuation(text, lookahead)) break;
      local += '.';
      state.pos += 1;
      continueLocal = true;
      continue;
    }
    if (local.length === 0) {
      if (!PN_LOCAL_START.test(ch)) break;
    } else if (!PN_CHAR.test(ch) && ch !== ':') {
      break;
    }
    local += ch;
    state.pos += 1;
    continueLocal = true;
  }
  if (state.pos >= text.length && !state.final) truncated(state, 'prefixed name');
  const namespace = state.prefixes.get(prefix);
  if (namespace === undefined) parseFailure(state, `declared prefix ${prefix}`);
  return `${namespace}${local}`;
}

function readIriOrPrefixedName(state: TurtleState): string {
  if (state.text[state.pos] === '<') return readIriRef(state, true);
  return readPrefixedName(state);
}

function readLiteral(state: TurtleState): RdfLiteral {
  const value = readString(state);
  const text = state.text;
  if (text[state.pos] === '@') {
    const rest = text.slice(state.pos);
    const match = LANGTAG_PATTERN.exec(rest);
    if (!state.final) {
      if (match === null) {
        if (/^@[A-Za-z]*(?:-[A-Za-z0-9]*)?$/.test(rest)) truncated(state, 'language tag');
      } else {
        const remainder = rest.slice(match[0].length);
        if (remainder.length === 0 || remainder === '-') truncated(state, 'language tag');
      }
    }
    if (match === null) parseFailure(state, 'language tag');
    state.pos += match[0].length;
    return { kind: 'literal', value, datatype: null, language: match[1]! };
  }
  if (text.startsWith('^^', state.pos)) {
    state.pos += 2;
    skipWs(state);
    return { kind: 'literal', value, datatype: readIriOrPrefixedName(state), language: null };
  }
  if (!state.final && text[state.pos] === '^' && state.pos + 1 >= text.length) {
    truncated(state, 'datatype');
  }
  return { kind: 'literal', value, datatype: null, language: null };
}

function readNumeric(state: TurtleState): RdfLiteral {
  const rest = state.text.slice(state.pos);
  const match = NUMERIC_PATTERN.exec(rest);
  if (match === null) {
    if (!state.final && /^[+-]?(?:[0-9]*\.?[0-9]*)(?:[eE][+-]?[0-9]*)?$/.test(rest)) {
      truncated(state, 'numeric literal');
    }
    parseFailure(state, 'numeric literal');
  }
  const raw = match[0];
  const nextIndex = state.pos + raw.length;
  if (nextIndex >= state.text.length && !state.final) truncated(state, 'numeric literal');
  const next = state.text[nextIndex];
  if (next !== undefined && NAME_CHAR.test(next)) {
    if (!state.final && /^[eE][+-]?[0-9]*$/.test(rest.slice(raw.length))) {
      truncated(state, 'numeric literal');
    }
    parseFailure(state, 'numeric literal');
  }
  // An integer at the end of a stream chunk followed by "." may still grow
  // into a decimal or exponent literal (for example `1.` followed by `5`).
  if (
    !state.final &&
    next === '.' &&
    /^\.[0-9]*(?:[eE][+-]?[0-9]*)?$/.test(rest.slice(raw.length))
  ) {
    truncated(state, 'numeric literal');
  }
  state.pos = nextIndex;
  const datatype = /[eE]/.test(raw)
    ? XSD_DOUBLE
    : raw.includes('.')
      ? XSD_DECIMAL
      : XSD_INTEGER;
  return { kind: 'literal', value: raw, datatype, language: null };
}

function readPredicate(state: TurtleState): string {
  skipWs(state);
  const text = state.text;
  const ch = text[state.pos];
  if (ch === 'a' && !NAME_CHAR.test(text[state.pos + 1] ?? '')) {
    state.pos += 1;
    return RDF_TYPE_IRI;
  }
  if (ch === '<') return readIriRef(state, true);
  return readPrefixedName(state);
}

function readSubject(state: TurtleState, triples: RdfTriple[]): { subject: RdfSubject; standalone: boolean } {
  skipWs(state);
  const text = state.text;
  const ch = text[state.pos];
  if (ch === '<') return { subject: { kind: 'iri', iri: readIriRef(state, true) }, standalone: false };
  if (ch === '[') return { subject: readBlankPropertyList(state, triples), standalone: true };
  if (ch === '(') return { subject: readCollection(state, triples), standalone: false };
  if (ch === '_' && text[state.pos + 1] === ':') {
    return { subject: readBlankNodeLabel(state), standalone: false };
  }
  return { subject: { kind: 'iri', iri: readPrefixedName(state) }, standalone: false };
}

function readBlankPropertyList(state: TurtleState, triples: RdfTriple[]): RdfBnode {
  skipWs(state);
  state.pos += 1;
  skipWs(state);
  if (state.text[state.pos] === ']') {
    state.pos += 1;
    return freshBnode(state);
  }
  const node = freshBnode(state);
  readPredicateObjectList(state, node, triples);
  skipWs(state);
  if (state.text[state.pos] !== ']') parseFailure(state, "']'");
  state.pos += 1;
  return node;
}

function readCollection(state: TurtleState, triples: RdfTriple[]): RdfSubject {
  skipWs(state);
  state.pos += 1;
  const items: RdfTerm[] = [];
  for (;;) {
    skipWs(state);
    if (state.text[state.pos] === ')') {
      state.pos += 1;
      break;
    }
    items.push(readObject(state, triples));
  }
  if (items.length === 0) return { kind: 'iri', iri: RDF_NIL };
  const head = freshBnode(state);
  let previous = head;
  for (let index = 0; index < items.length; index += 1) {
    triples.push({ subject: previous, predicate: RDF_FIRST, object: items[index]! });
    const next: RdfSubject =
      index === items.length - 1 ? { kind: 'iri', iri: RDF_NIL } : freshBnode(state);
    triples.push({ subject: previous, predicate: RDF_REST, object: next });
    if (next.kind === 'bnode') previous = next;
  }
  return head;
}

function readObject(state: TurtleState, triples: RdfTriple[]): RdfTerm {
  skipWs(state);
  const text = state.text;
  const ch = text[state.pos];
  if (ch === '<') return { kind: 'iri', iri: readIriRef(state, true) };
  if (ch === '"' || ch === "'") return readLiteral(state);
  if (ch === '[') return readBlankPropertyList(state, triples);
  if (ch === '(') return readCollection(state, triples);
  if (ch === '_' && text[state.pos + 1] === ':') return readBlankNodeLabel(state);
  if (ch === 't' || ch === 'f') {
    const word = ch === 't' ? 'true' : 'false';
    if (text.startsWith(word, state.pos) && !NAME_CHAR.test(text[state.pos + word.length] ?? '')) {
      state.pos += word.length;
      return { kind: 'literal', value: word, datatype: XSD_BOOLEAN, language: null };
    }
  }
  if (ch === '+' || ch === '-' || (ch !== undefined && ch >= '0' && ch <= '9')) {
    return readNumeric(state);
  }
  if (ch === '.' && text[state.pos + 1] !== undefined && text[state.pos + 1]! >= '0' && text[state.pos + 1]! <= '9') {
    return readNumeric(state);
  }
  return { kind: 'iri', iri: readPrefixedName(state) };
}

function readObjectList(
  state: TurtleState,
  subject: RdfSubject,
  predicate: string,
  triples: RdfTriple[],
): void {
  for (;;) {
    triples.push({ subject, predicate, object: readObject(state, triples) });
    skipWs(state);
    if (state.text[state.pos] !== ',') return;
    state.pos += 1;
  }
}

function readPredicateObjectList(state: TurtleState, subject: RdfSubject, triples: RdfTriple[]): void {
  for (;;) {
    const predicate = readPredicate(state);
    readObjectList(state, subject, predicate, triples);
    skipWs(state);
    if (state.text[state.pos] !== ';') return;
    do {
      state.pos += 1;
      skipWs(state);
    } while (state.text[state.pos] === ';');
    const next = state.text[state.pos];
    if (next === '.' || next === ']' || next === ')' || state.pos >= state.text.length) return;
  }
}

function readPrefixDeclaration(state: TurtleState, requireDot: boolean): void {
  skipWs(state);
  const prefix = readPrefixName(state);
  skipWs(state);
  if (state.text[state.pos] !== '<') parseFailure(state, 'namespace IRI');
  const namespace = readIriRef(state, true);
  state.prefixes.set(prefix, namespace);
  if (requireDot) {
    skipWs(state);
    if (state.text[state.pos] !== '.') parseFailure(state, "'.'");
    state.pos += 1;
  }
}

function readBaseDeclaration(state: TurtleState, requireDot: boolean): void {
  skipWs(state);
  if (state.text[state.pos] !== '<') parseFailure(state, 'base IRI');
  setBase(state, readIriRef(state, false));
  if (requireDot) {
    skipWs(state);
    if (state.text[state.pos] !== '.') parseFailure(state, "'.'");
    state.pos += 1;
  }
}

function readDirective(state: TurtleState): boolean {
  const text = state.text;
  const rest = text.slice(state.pos);
  if (rest.startsWith('@prefix') && isWhitespace(text[state.pos + 7])) {
    state.pos += 7;
    readPrefixDeclaration(state, true);
    return true;
  }
  if (rest.startsWith('@base') && isWhitespace(text[state.pos + 5])) {
    state.pos += 5;
    readBaseDeclaration(state, true);
    return true;
  }
  if (rest.slice(0, 6).toUpperCase() === 'PREFIX' && isWhitespace(text[state.pos + 6])) {
    state.pos += 6;
    readPrefixDeclaration(state, false);
    return true;
  }
  if (rest.slice(0, 4).toUpperCase() === 'BASE' && isWhitespace(text[state.pos + 4])) {
    state.pos += 4;
    readBaseDeclaration(state, false);
    return true;
  }
  if (
    !state.final &&
    rest.length > 0 &&
    (rest.startsWith('@') ? '@prefix'.startsWith(rest) || '@base'.startsWith(rest) : false)
  ) {
    truncated(state, 'directive');
  }
  return false;
}

function readTriplesStatement(state: TurtleState, triples: RdfTriple[]): void {
  const { subject, standalone } = readSubject(state, triples);
  skipWs(state);
  if (standalone && state.text[state.pos] === '.') {
    state.pos += 1;
    return;
  }
  readPredicateObjectList(state, subject, triples);
  skipWs(state);
  if (state.text[state.pos] !== '.') parseFailure(state, "'.'");
  state.pos += 1;
}

/**
 * Parse Turtle (RDF 1.1 Turtle without quoted triples) into a sorted,
 * duplicate-free triple list. The profile covers prefixes, base IRIs,
 * predicate/object lists, all literal forms, numeric and boolean shorthand,
 * blank-node labels, `[...]` property lists and `(...)` RDF collections. Blank
 * nodes use document-local labels: explicit labels keep their spelling and
 * anonymous nodes are assigned fresh `bN` labels that never collide with
 * explicit ones.
 */
export function parseTurtle(content: string, baseIri: string | null = null): RdfTriple[] {
  const state: TurtleState = {
    text: content,
    pos: 0,
    base: baseIri,
    prefixes: new Map<string, string>(),
    bnodes: new Map<string, RdfBnode>(),
    anonymous: [],
    final: true,
  };
  const triples: RdfTriple[] = [];
  for (;;) {
    skipWs(state);
    if (state.pos >= content.length) break;
    if (readDirective(state)) continue;
    readTriplesStatement(state, triples);
  }
  return normalizeTriples(remapAnonymousNodes(state, triples));
}

/** Mutable parser state carried across incremental Turtle/TriG pushes. */
interface TurtleStreamCore {
  base: string | null;
  readonly prefixes: Map<string, string>;
  readonly bnodes: Map<string, RdfBnode>;
  readonly anonymous: RdfBnode[];
}

/** Snapshot used to roll an incomplete trailing item back before the next chunk. */
interface TurtleCheckpoint {
  readonly pos: number;
  readonly base: string | null;
  readonly prefixes: number;
  readonly bnodes: number;
  readonly anonymous: number;
}

function streamState(core: TurtleStreamCore, text: string, final: boolean): TurtleState {
  return {
    text,
    pos: 0,
    base: core.base,
    prefixes: core.prefixes,
    bnodes: core.bnodes,
    anonymous: core.anonymous,
    final,
  };
}

function checkpoint(state: TurtleState): TurtleCheckpoint {
  return {
    pos: state.pos,
    base: state.base,
    prefixes: state.prefixes.size,
    bnodes: state.bnodes.size,
    anonymous: state.anonymous.length,
  };
}

function shrinkMap<K, V>(map: Map<K, V>, size: number): void {
  while (map.size > size) {
    let last: K | undefined;
    for (const key of map.keys()) last = key;
    map.delete(last as K);
  }
}

function restoreCheckpoint(state: TurtleState, mark: TurtleCheckpoint): void {
  state.pos = mark.pos;
  state.base = mark.base;
  shrinkMap(state.prefixes, mark.prefixes);
  shrinkMap(state.bnodes, mark.bnodes);
  state.anonymous.length = mark.anonymous;
}

/**
 * Skip whitespace and comments at the top level of a streamed document. An
 * unterminated trailing comment while streaming leaves the position at the
 * `#` marker and returns false so the caller keeps it pending.
 */
function skipStreamTrivia(state: TurtleState): boolean {
  for (;;) {
    while (state.pos < state.text.length && isWhitespace(state.text[state.pos])) state.pos += 1;
    if (state.text[state.pos] !== '#') return true;
    const newline = state.text.indexOf('\n', state.pos);
    if (newline < 0) {
      if (state.final) {
        state.pos = state.text.length;
        return true;
      }
      return false;
    }
    state.pos = newline + 1;
  }
}

/**
 * Incremental Turtle parser: each pushed chunk is validated and parsed as far
 * as complete statements allow, and an incomplete trailing statement (or
 * unterminated trailing comment) is rolled back and kept pending for the next
 * chunk. `finish` parses the remainder with end-of-input semantics and returns
 * the normalized triples.
 */
export class TurtleStreamParser {
  readonly #core: TurtleStreamCore = {
    base: null,
    prefixes: new Map<string, string>(),
    bnodes: new Map<string, RdfBnode>(),
    anonymous: [],
  };
  readonly #triples: RdfTriple[] = [];
  #pending = '';

  constructor(baseIri: string | null = null) {
    this.#core.base = baseIri;
  }

  /** Feed the next decoded text slice; throws as soon as syntax is invalid. */
  push(text: string): void {
    if (text.length === 0) return;
    this.#drain(text, false);
  }

  /** Finish the stream, validate the remainder and return normalized triples. */
  finish(): RdfTriple[] {
    this.#drain('', true);
    return normalizeTriples(remapAnonymousNodes(streamState(this.#core, '', true), this.#triples));
  }

  #drain(text: string, final: boolean): void {
    const state = streamState(this.#core, this.#pending + text, final);
    for (;;) {
      if (!skipStreamTrivia(state)) {
        this.#core.base = state.base;
        this.#pending = state.text.slice(state.pos);
        return;
      }
      if (state.pos >= state.text.length) break;
      const mark = checkpoint(state);
      const triplesBefore = this.#triples.length;
      try {
        if (readDirective(state)) continue;
        readTriplesStatement(state, this.#triples);
      } catch (error) {
        if (!(error instanceof TurtleTruncated)) throw error;
        restoreCheckpoint(state, mark);
        this.#triples.length = triplesBefore;
        this.#core.base = state.base;
        this.#pending = state.text.slice(state.pos);
        return;
      }
    }
    this.#core.base = state.base;
    this.#pending = '';
  }
}

function anonymousLabelMapping(state: TurtleState): Map<RdfBnode, RdfBnode> {
  const mapping = new Map<RdfBnode, RdfBnode>();
  let counter = 0;
  for (const node of state.anonymous) {
    let label: string;
    do {
      counter += 1;
      label = `b${counter}`;
    } while (state.bnodes.has(label));
    mapping.set(node, { kind: 'bnode', label });
  }
  return mapping;
}

function remapAnonymousNodes(
  state: TurtleState,
  triples: readonly RdfTriple[],
  mapping: Map<RdfBnode, RdfBnode> = anonymousLabelMapping(state),
): RdfTriple[] {
  if (mapping.size === 0) {
    return triples.map((triple) => ({
      subject: triple.subject.kind === 'bnode' ? { kind: 'bnode', label: triple.subject.label } : triple.subject,
      predicate: triple.predicate,
      object: triple.object.kind === 'bnode' ? { kind: 'bnode', label: triple.object.label } : triple.object,
    }));
  }
  const remap = (term: RdfTerm): RdfTerm => {
    if (term.kind !== 'bnode') return term;
    const mapped = mapping.get(term) ?? term;
    return { kind: 'bnode', label: mapped.label };
  };
  return triples.map((triple) => ({
    subject: remap(triple.subject) as RdfSubject,
    predicate: triple.predicate,
    object: remap(triple.object),
  }));
}

/** A TriG dataset: default-graph triples plus named graphs keyed by graph IRI. */
export interface TrigDataset {
  readonly defaultGraph: readonly RdfTriple[];
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
}

function peekWord(state: TurtleState, word: string): boolean {
  const rest = state.text.slice(state.pos, state.pos + word.length);
  if (rest.toUpperCase() !== word) return false;
  const next = state.text[state.pos + word.length] ?? '';
  return next === '' || !NAME_CHAR.test(next);
}

function readGraphLabel(state: TurtleState): string | null {
  skipWs(state);
  const ch = state.text[state.pos];
  if (ch === undefined) return null;
  if (ch === '{' || ch === '.' || ch === '}') return null;
  if (ch === '<') return readIriRef(state, true);
  if (ch === '_' && state.text[state.pos + 1] === ':') {
    return `_:${readBlankNodeLabel(state).label}`;
  }
  return readPrefixedName(state);
}

function trigGraphTarget(named: Map<string, RdfTriple[]>, iri: string): RdfTriple[] {
  const existing = named.get(iri);
  if (existing !== undefined) return existing;
  const created: RdfTriple[] = [];
  named.set(iri, created);
  return created;
}

function parseTrigBlock(state: TurtleState, target: RdfTriple[]): void {
  skipWs(state);
  if (state.text[state.pos] !== '{') parseFailure(state, "'{'");
  state.pos += 1;
  for (;;) {
    skipWs(state);
    if (state.pos >= state.text.length) parseFailure(state, "'}'");
    if (state.text[state.pos] === '}') {
      state.pos += 1;
      return;
    }
    const { subject } = readSubject(state, target);
    readPredicateObjectList(state, subject, target);
    skipWs(state);
    if (state.text[state.pos] === '.') {
      state.pos += 1;
    } else if (state.text[state.pos] !== '}') {
      parseFailure(state, "'.' or '}'");
    }
  }
}

/** Parse one top-level TriG item: a directive, a graph block or bare triples. */
/**
 * Consume the optional `.` that may follow a graph block. While streaming,
 * reaching the end of the buffered text after the block is ambiguous: a `.`
 * may still arrive in the next chunk, so wait for it instead of treating the
 * block as finished and rejecting the dot as a fresh statement.
 */
function finishTrigBlock(state: TurtleState): void {
  skipWs(state);
  if (state.text[state.pos] === '.') {
    state.pos += 1;
    return;
  }
  if (state.pos >= state.text.length && !state.final) truncated(state, "'.' or next item");
}

function readTrigItem(
  state: TurtleState,
  defaultTriples: RdfTriple[],
  named: Map<string, RdfTriple[]>,
): void {
  if (readDirective(state)) return;
  if (peekWord(state, 'GRAPH')) {
    state.pos += 5;
    const label = readGraphLabel(state);
    if (label === null) parseFailure(state, 'graph label');
    parseTrigBlock(state, trigGraphTarget(named, label));
    finishTrigBlock(state);
    return;
  }
  if (state.text[state.pos] === '{') {
    parseTrigBlock(state, defaultTriples);
    finishTrigBlock(state);
    return;
  }
  const saved = state.pos;
  let label: string | null = null;
  try {
    label = readGraphLabel(state);
  } catch (error) {
    if (error instanceof TurtleTruncated) throw error;
    label = null;
  }
  if (label !== null) {
    skipWs(state);
    if (state.text[state.pos] === '{') {
      parseTrigBlock(state, trigGraphTarget(named, label));
      finishTrigBlock(state);
      return;
    }
  }
  state.pos = saved;
  readTriplesStatement(state, defaultTriples);
}

function finalizeTrig(
  state: TurtleState,
  defaultTriples: readonly RdfTriple[],
  named: ReadonlyMap<string, readonly RdfTriple[]>,
): TrigDataset {
  const mapping = anonymousLabelMapping(state);
  const namedOut = new Map<string, readonly RdfTriple[]>();
  for (const [iri, triples] of named) {
    namedOut.set(iri, normalizeTriples(remapAnonymousNodes(state, triples, mapping)));
  }
  return {
    defaultGraph: normalizeTriples(remapAnonymousNodes(state, defaultTriples, mapping)),
    namedGraphs: namedOut,
  };
}

/**
 * Parse TriG content (named graph blocks over the same Turtle statement
 * syntax). Graph labels are resolved against the document base or prefixes;
 * `GRAPH` keywords and bare `label { ... }` blocks are both accepted, and
 * unlabelled blocks or bare triples populate the default graph.
 */
export function parseTrig(content: string, baseIri: string | null = null): TrigDataset {
  const state: TurtleState = {
    text: content,
    pos: 0,
    base: baseIri,
    prefixes: new Map<string, string>(),
    bnodes: new Map<string, RdfBnode>(),
    anonymous: [],
    final: true,
  };
  const defaultTriples: RdfTriple[] = [];
  const named = new Map<string, RdfTriple[]>();
  for (;;) {
    skipWs(state);
    if (state.pos >= content.length) break;
    readTrigItem(state, defaultTriples, named);
  }
  return finalizeTrig(state, defaultTriples, named);
}

/** Checkpoint of a TriG push, covering the dataset graphs in addition to state. */
interface TrigCheckpoint extends TurtleCheckpoint {
  readonly defaultTriples: number;
  readonly named: ReadonlyMap<string, number>;
}

function trigCheckpoint(
  state: TurtleState,
  defaultTriples: readonly RdfTriple[],
  named: ReadonlyMap<string, readonly RdfTriple[]>,
): TrigCheckpoint {
  const lengths = new Map<string, number>();
  for (const [iri, triples] of named) lengths.set(iri, triples.length);
  return { ...checkpoint(state), defaultTriples: defaultTriples.length, named: lengths };
}

function restoreTrigCheckpoint(
  state: TurtleState,
  defaultTriples: RdfTriple[],
  named: Map<string, RdfTriple[]>,
  mark: TrigCheckpoint,
): void {
  restoreCheckpoint(state, mark);
  defaultTriples.length = mark.defaultTriples;
  for (const [iri, triples] of named) {
    const length = mark.named.get(iri);
    if (length === undefined) named.delete(iri);
    else triples.length = length;
  }
}

/**
 * Incremental TriG parser with the same rollback model as
 * {@link TurtleStreamParser}: complete top-level items are parsed eagerly and
 * the incomplete trailing item is retried when the next chunk arrives.
 */
export class TrigStreamParser {
  readonly #core: TurtleStreamCore = {
    base: null,
    prefixes: new Map<string, string>(),
    bnodes: new Map<string, RdfBnode>(),
    anonymous: [],
  };
  readonly #defaultTriples: RdfTriple[] = [];
  readonly #named = new Map<string, RdfTriple[]>();
  #pending = '';

  constructor(baseIri: string | null = null) {
    this.#core.base = baseIri;
  }

  /** Feed the next decoded text slice; throws as soon as syntax is invalid. */
  push(text: string): void {
    if (text.length === 0) return;
    this.#drain(text, false);
  }

  /** Finish the stream, validate the remainder and return the dataset. */
  finish(): TrigDataset {
    this.#drain('', true);
    return finalizeTrig(streamState(this.#core, '', true), this.#defaultTriples, this.#named);
  }

  #drain(text: string, final: boolean): void {
    const state = streamState(this.#core, this.#pending + text, final);
    for (;;) {
      if (!skipStreamTrivia(state)) {
        this.#core.base = state.base;
        this.#pending = state.text.slice(state.pos);
        return;
      }
      if (state.pos >= state.text.length) break;
      const mark = trigCheckpoint(state, this.#defaultTriples, this.#named);
      try {
        readTrigItem(state, this.#defaultTriples, this.#named);
      } catch (error) {
        if (!(error instanceof TurtleTruncated)) throw error;
        restoreTrigCheckpoint(state, this.#defaultTriples, this.#named, mark);
        this.#core.base = state.base;
        this.#pending = state.text.slice(state.pos);
        return;
      }
    }
    this.#core.base = state.base;
    this.#pending = '';
  }
}
