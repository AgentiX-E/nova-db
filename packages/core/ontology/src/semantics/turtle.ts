import { NovaError } from '../support/errors.ts';
import {
  RDF_TYPE_IRI,
  XSD_NAMESPACE,
  normalizeTriples,
  type RdfIri,
  type RdfLiteral,
  type RdfTerm,
  type RdfTriple,
} from './ontology.ts';

const XSD_INTEGER = `${XSD_NAMESPACE}integer`;
const XSD_DECIMAL = `${XSD_NAMESPACE}decimal`;
const XSD_DOUBLE = `${XSD_NAMESPACE}double`;
const XSD_BOOLEAN = `${XSD_NAMESPACE}boolean`;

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
}

function parseFailure(state: TurtleState, expected: string): never {
  const got =
    state.pos < state.text.length ? state.text.slice(state.pos, state.pos + 16) : '<end of input>';
  throw new NovaError('SPARQL_PARSE_ERROR', `expected ${expected} but found ${got}`, {
    expected,
    got,
  });
}

function unsupportedBlankNode(): never {
  throw new NovaError(
    'E_SEMANTIC_UNSUPPORTED',
    'Turtle blank nodes are not representable in the NovaDB ontology model',
    { feature: 'RDF_BLANK_NODE' },
  );
}

function unsupportedCollection(): never {
  throw new NovaError(
    'E_SEMANTIC_UNSUPPORTED',
    'Turtle collections expand to blank nodes and are not representable in the NovaDB ontology model',
    { feature: 'RDF_COLLECTION' },
  );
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
  const hex = state.text.slice(start, start + digits);
  if (hex.length !== digits || !/^[0-9A-Fa-f]+$/.test(hex)) parseFailure(state, 'unicode escape');
  const code = Number.parseInt(hex, 16);
  if (code > 0x10ffff) parseFailure(state, 'unicode scalar value');
  return code;
}

function resolveIri(state: TurtleState, ref: string): string {
  if (state.base === null) return ref;
  try {
    return new URL(ref, state.base).href;
  } catch {
    return parseFailure(state, 'valid IRI');
  }
}

function setBase(state: TurtleState, ref: string): void {
  if (state.base === null) {
    try {
      state.base = new URL(ref).href;
    } catch {
      parseFailure(state, 'absolute base IRI');
    }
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
    if (ch === undefined) parseFailure(state, 'closing >');
    if (ch === '>') {
      i += 1;
      break;
    }
    if (ch === '\\') {
      const marker = text[i + 1];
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
  if (text[end] !== ':') parseFailure(state, 'prefix name');
  const prefix = text.slice(start, end);
  if (prefix.length > 0 && (!PN_START.test(prefix[0]!) || prefix.endsWith('.'))) {
    parseFailure(state, 'prefix name');
  }
  state.pos = end + 1;
  return prefix;
}

function hasLocalContinuation(text: string, index: number): boolean {
  const ch = text[index];
  if (ch === undefined) return false;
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
      if (escaped === undefined || !LOCAL_ESCAPES.includes(escaped)) {
        parseFailure(state, 'prefixed name escape');
      }
      local += escaped;
      state.pos += 2;
      continueLocal = true;
      continue;
    }
    if (ch === '%') {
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
    const match = LANGTAG_PATTERN.exec(text.slice(state.pos));
    if (match === null) parseFailure(state, 'language tag');
    state.pos += match[0].length;
    return { kind: 'literal', value, datatype: null, language: match[1]! };
  }
  if (text.startsWith('^^', state.pos)) {
    state.pos += 2;
    skipWs(state);
    return { kind: 'literal', value, datatype: readIriOrPrefixedName(state), language: null };
  }
  return { kind: 'literal', value, datatype: null, language: null };
}

function readNumeric(state: TurtleState): RdfLiteral {
  const match = NUMERIC_PATTERN.exec(state.text.slice(state.pos));
  if (match === null) parseFailure(state, 'numeric literal');
  const raw = match[0];
  const next = state.text[state.pos + raw.length];
  if (next !== undefined && NAME_CHAR.test(next)) parseFailure(state, 'numeric literal');
  state.pos += raw.length;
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
  if (ch === '_' && text[state.pos + 1] === ':') return unsupportedBlankNode();
  return readPrefixedName(state);
}

function readSubject(state: TurtleState): RdfIri {
  skipWs(state);
  const text = state.text;
  const ch = text[state.pos];
  if (ch === '<') return { kind: 'iri', iri: readIriRef(state, true) };
  if (ch === '[') return unsupportedBlankNode();
  if (ch === '(') return unsupportedCollection();
  if (ch === '_' && text[state.pos + 1] === ':') return unsupportedBlankNode();
  return { kind: 'iri', iri: readPrefixedName(state) };
}

function readObject(state: TurtleState): RdfTerm {
  skipWs(state);
  const text = state.text;
  const ch = text[state.pos];
  if (ch === '<') return { kind: 'iri', iri: readIriRef(state, true) };
  if (ch === '"' || ch === "'") return readLiteral(state);
  if (ch === '[') return unsupportedBlankNode();
  if (ch === '(') return unsupportedCollection();
  if (ch === '_' && text[state.pos + 1] === ':') return unsupportedBlankNode();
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
  subject: RdfIri,
  predicate: string,
  triples: RdfTriple[],
): void {
  for (;;) {
    triples.push({ subject, predicate, object: readObject(state) });
    skipWs(state);
    if (state.text[state.pos] !== ',') return;
    state.pos += 1;
  }
}

function readPredicateObjectList(state: TurtleState, subject: RdfIri, triples: RdfTriple[]): void {
  for (;;) {
    const predicate = readPredicate(state);
    readObjectList(state, subject, predicate, triples);
    skipWs(state);
    if (state.text[state.pos] !== ';') return;
    do {
      state.pos += 1;
      skipWs(state);
    } while (state.text[state.pos] === ';');
    if (state.text[state.pos] === '.' || state.pos >= state.text.length) return;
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
  return false;
}

function readTriplesStatement(state: TurtleState, triples: RdfTriple[]): void {
  const subject = readSubject(state);
  readPredicateObjectList(state, subject, triples);
  skipWs(state);
  if (state.text[state.pos] !== '.') parseFailure(state, "'.'");
  state.pos += 1;
}

/**
 * Parse Turtle (RDF 1.1 Turtle subset without blank nodes, collections or
 * quoted triples) into a sorted, duplicate-free triple list. The profile
 * covers prefixes, base IRIs, predicate/object lists, all literal forms and
 * numeric/boolean shorthand; blank-node constructs are refused by name.
 */
export function parseTurtle(content: string): RdfTriple[] {
  const state: TurtleState = {
    text: content,
    pos: 0,
    base: null,
    prefixes: new Map<string, string>(),
  };
  const triples: RdfTriple[] = [];
  for (;;) {
    skipWs(state);
    if (state.pos >= content.length) break;
    if (readDirective(state)) continue;
    readTriplesStatement(state, triples);
  }
  return normalizeTriples(triples);
}
