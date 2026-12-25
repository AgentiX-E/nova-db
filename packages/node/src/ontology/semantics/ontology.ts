import { chainDigest } from '@agentix-e/db-node/audit';
import type { JsonValue, OntologyTripleTuple } from '@agentix-e/novadb-specs';
import { canonicalJson } from '@agentix-e/db-node/audit';
import { NovaError } from '../../errors.ts';

/** XML Schema namespace used by typed literal datatypes. */
export const XSD_NAMESPACE = 'http://www.w3.org/2001/XMLSchema#';
/** RDF type IRI used by SPARQL `a` shorthand. */
export const RDF_TYPE_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

const NUMERIC_DATATYPES: ReadonlySet<string> = new Set([
  `${XSD_NAMESPACE}integer`,
  `${XSD_NAMESPACE}decimal`,
  `${XSD_NAMESPACE}double`,
  `${XSD_NAMESPACE}float`,
  `${XSD_NAMESPACE}int`,
  `${XSD_NAMESPACE}long`,
  `${XSD_NAMESPACE}short`,
  `${XSD_NAMESPACE}byte`,
  `${XSD_NAMESPACE}nonNegativeInteger`,
  `${XSD_NAMESPACE}positiveInteger`,
  `${XSD_NAMESPACE}negativeInteger`,
  `${XSD_NAMESPACE}nonPositiveInteger`,
  `${XSD_NAMESPACE}unsignedInt`,
  `${XSD_NAMESPACE}unsignedLong`,
  `${XSD_NAMESPACE}unsignedShort`,
  `${XSD_NAMESPACE}unsignedByte`,
]);
const NUMERIC_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const BOOLEAN_DATATYPE = `${XSD_NAMESPACE}boolean`;
const INTEGER_DATATYPE = `${XSD_NAMESPACE}integer`;
const STRING_DATATYPE = `${XSD_NAMESPACE}string`;

/** An RDF IRI node. */
export interface RdfIri {
  readonly kind: 'iri';
  readonly iri: string;
}

/** An RDF literal node with optional datatype or language tag. */
export interface RdfLiteral {
  readonly kind: 'literal';
  readonly value: string;
  readonly datatype: string | null;
  readonly language: string | null;
}

/** An RDF blank node identified by its document-local label. */
export interface RdfBnode {
  readonly kind: 'bnode';
  readonly label: string;
}

/** An RDF term: IRI, literal or blank node. */
export type RdfTerm = RdfIri | RdfLiteral | RdfBnode;

/** An RDF subject: IRI or blank node. */
export type RdfSubject = RdfIri | RdfBnode;

/** An RDF triple with an IRI or blank-node subject and an IRI predicate. */
export interface RdfTriple {
  readonly subject: RdfSubject;
  readonly predicate: string;
  readonly object: RdfTerm;
}

interface ScanState {
  readonly text: string;
  pos: number;
}

function parseFailure(expected: string, text: string, pos: number): never {
  const got = pos < text.length ? text.slice(pos, pos + 16) : '<end of input>';
  throw new NovaError('SPARQL_PARSE_ERROR', `expected ${expected} but found ${got}`, { expected, got });
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t');
}

function skipSpace(state: ScanState): void {
  for (;;) {
    while (state.pos < state.text.length && isWhitespace(state.text[state.pos])) state.pos += 1;
    if (state.text[state.pos] === '#') {
      while (state.pos < state.text.length && state.text[state.pos] !== '\n') state.pos += 1;
      continue;
    }
    return;
  }
}

function readHexEscape(text: string, pos: number, digits: number): { code: number; next: number } {
  const hex = text.slice(pos + 2, pos + 2 + digits);
  if (hex.length !== digits || !/^[0-9A-Fa-f]+$/.test(hex)) {
    parseFailure('unicode escape', text, pos);
  }
  const code = Number.parseInt(hex, 16);
  if (code > 0x10ffff) parseFailure('unicode scalar value', text, pos);
  return { code, next: pos + 2 + digits };
}

function parseIriAt(text: string, pos: number): { iri: string; next: number } {
  if (text[pos] !== '<') parseFailure('IRI', text, pos);
  let i = pos + 1;
  let iri = '';
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '>') {
      if (iri.length === 0) parseFailure('non-empty IRI', text, pos);
      return { iri, next: i + 1 };
    }
    if (ch === '\\') {
      const marker = text[i + 1];
      const digits = marker === 'u' ? 4 : marker === 'U' ? 8 : 0;
      if (digits === 0) parseFailure('unicode escape', text, i);
      const esc = readHexEscape(text, i, digits);
      iri += String.fromCodePoint(esc.code);
      i = esc.next;
      continue;
    }
    if (/[\s<>"{}|^`]/.test(ch)) parseFailure('valid IRI character', text, i);
    iri += ch;
    i += 1;
  }
  return parseFailure('closing >', text, pos);
}

function parseLiteralAt(text: string, pos: number): { term: RdfLiteral; next: number } {
  let i = pos + 1;
  let value = '';
  for (;;) {
    if (i >= text.length) parseFailure('closing quote', text, pos);
    const ch = text[i]!;
    if (ch === '"') {
      i += 1;
      break;
    }
    if (ch === '\n' || ch === '\r') parseFailure('single-line literal', text, i);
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
          const digits = esc === 'u' ? 4 : 8;
          const hexEsc = readHexEscape(text, i, digits);
          value += String.fromCodePoint(hexEsc.code);
          i = hexEsc.next;
          break;
        }
        default:
          parseFailure('escape sequence', text, i);
      }
      continue;
    }
    value += ch;
    i += 1;
  }
  let datatype: string | null = null;
  let language: string | null = null;
  if (text[i] === '@') {
    const tag = /^[A-Za-z]+(?:-[A-Za-z0-9]+)*/.exec(text.slice(i + 1));
    if (tag === null) parseFailure('language tag', text, i);
    language = tag[0];
    i += 1 + language.length;
  } else if (text[i] === '^' && text[i + 1] === '^') {
    const parsed = parseIriAt(text, i + 2);
    datatype = parsed.iri;
    i = parsed.next;
  }
  return { term: { kind: 'literal', value, datatype, language }, next: i };
}

const BLANK_LABEL_START = /^[A-Za-z0-9_\u00c0-\uffff]/;
const BLANK_LABEL_BODY = /^[A-Za-z0-9_.\-\u00c0-\uffff]/;

function parseBnodeAt(text: string, pos: number): { term: RdfBnode; next: number } | null {
  if (text[pos] !== '_' || text[pos + 1] !== ':') return null;
  let i = pos + 2;
  if (i >= text.length || !BLANK_LABEL_START.test(text[i]!)) {
    return parseFailure('blank node label', text, pos);
  }
  i += 1;
  while (i < text.length && BLANK_LABEL_BODY.test(text[i]!)) i += 1;
  while (i > pos + 3 && text[i - 1] === '.') i -= 1;
  return { term: { kind: 'bnode', label: text.slice(pos + 2, i) }, next: i };
}

function parseObjectAt(text: string, pos: number): { term: RdfTerm; next: number } {
  if (text[pos] === '"') return parseLiteralAt(text, pos);
  if (text[pos] === '<') {
    const parsed = parseIriAt(text, pos);
    return { term: { kind: 'iri', iri: parsed.iri }, next: parsed.next };
  }
  const blank = parseBnodeAt(text, pos);
  if (blank !== null) return blank;
  return parseFailure('RDF term', text, pos);
}

function parseSubjectAt(text: string, pos: number): { term: RdfSubject; next: number } {
  if (text[pos] === '<') {
    const parsed = parseIriAt(text, pos);
    return { term: { kind: 'iri', iri: parsed.iri }, next: parsed.next };
  }
  const blank = parseBnodeAt(text, pos);
  if (blank !== null) return blank;
  return parseFailure('IRI or blank node subject', text, pos);
}

function parsePredicateAt(text: string, pos: number): { iri: string; next: number } {
  if (text[pos] !== '<') parseFailure('IRI predicate', text, pos);
  return parseIriAt(text, pos);
}

function escapeLiteral(value: string): string {
  let out = '';
  for (const ch of value) {
    switch (ch) {
      case '\\':
        out += '\\\\';
        break;
      case '"':
        out += '\\"';
        break;
      case '\n':
        out += '\\n';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\t':
        out += '\\t';
        break;
      case '\b':
        out += '\\b';
        break;
      case '\f':
        out += '\\f';
        break;
      default: {
        const code = ch.codePointAt(0)!;
        out += code < 0x20 ? `\\u${code.toString(16).padStart(4, '0').toUpperCase()}` : ch;
      }
    }
  }
  return out;
}

/** Serialize an RDF term to its canonical N-Triples token form. */
export function serializeTerm(term: RdfTerm): string {
  if (term.kind === 'iri') return `<${term.iri}>`;
  if (term.kind === 'bnode') return `_:${term.label}`;
  const base = `"${escapeLiteral(term.value)}"`;
  if (term.language !== null) return `${base}@${term.language}`;
  if (term.datatype !== null) return `${base}^^<${term.datatype}>`;
  return base;
}

/** Serialize one triple to the persisted tuple form. */
export function serializeTriple(triple: RdfTriple): OntologyTripleTuple {
  return [serializeTerm(triple.subject), `<${triple.predicate}>`, serializeTerm(triple.object)];
}

/** Parse a single canonical term token, rejecting trailing characters. */
export function parseTermString(raw: string): RdfTerm {
  const parsed = parseObjectAt(raw, 0);
  if (parsed.next !== raw.length) parseFailure('end of term', raw, parsed.next);
  return parsed.term;
}

function parseIriString(raw: string): string {
  const parsed = parseIriAt(raw, 0);
  if (parsed.next !== raw.length) parseFailure('end of IRI', raw, parsed.next);
  return parsed.iri;
}

/** Parse N-Triples content into a sorted, duplicate-free triple list. */
export function parseNTriples(content: string): RdfTriple[] {
  const state: ScanState = { text: content, pos: 0 };
  const triples: RdfTriple[] = [];
  for (;;) {
    skipSpace(state);
    if (state.pos >= content.length) break;
    const subject = parseSubjectAt(content, state.pos);
    state.pos = subject.next;
    skipSpace(state);
    const predicate = parsePredicateAt(content, state.pos);
    state.pos = predicate.next;
    skipSpace(state);
    const object = parseObjectAt(content, state.pos);
    state.pos = object.next;
    skipSpace(state);
    if (content[state.pos] !== '.') parseFailure("'.'", content, state.pos);
    state.pos += 1;
    triples.push({ subject: subject.term, predicate: predicate.iri, object: object.term });
  }
  return normalizeTriples(triples);
}

/**
 * Parse N-Quads content into a dataset: statements without a graph label
 * populate the default graph and statements with an IRI graph label populate
 * that named graph. Blank-node graph labels are outside this profile and are
 * rejected as parse errors.
 */
export function parseNQuads(content: string): {
  readonly defaultGraph: readonly RdfTriple[];
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
} {
  const state: ScanState = { text: content, pos: 0 };
  const defaultTriples: RdfTriple[] = [];
  const named = new Map<string, RdfTriple[]>();
  for (;;) {
    skipSpace(state);
    if (state.pos >= content.length) break;
    const subject = parseSubjectAt(content, state.pos);
    state.pos = subject.next;
    skipSpace(state);
    const predicate = parsePredicateAt(content, state.pos);
    state.pos = predicate.next;
    skipSpace(state);
    const object = parseObjectAt(content, state.pos);
    state.pos = object.next;
    skipSpace(state);
    let target = defaultTriples;
    if (content[state.pos] === '<') {
      const graph = parseIriAt(content, state.pos);
      state.pos = graph.next;
      const existing = named.get(graph.iri);
      if (existing === undefined) {
        const created: RdfTriple[] = [];
        named.set(graph.iri, created);
        target = created;
      } else {
        target = existing;
      }
      skipSpace(state);
    }
    if (content[state.pos] !== '.') parseFailure("'.'", content, state.pos);
    state.pos += 1;
    target.push({ subject: subject.term, predicate: predicate.iri, object: object.term });
  }
  const namedOut = new Map<string, readonly RdfTriple[]>();
  for (const [iri, triples] of named) namedOut.set(iri, normalizeTriples(triples));
  return { defaultGraph: normalizeTriples(defaultTriples), namedGraphs: namedOut };
}

interface StatementScan {
  readonly start: number;
  readonly end: number;
}

/**
 * Locate the next complete N-Triples/N-Quads statement starting at `from`.
 * Returns `empty` when only whitespace and complete comments remain,
 * `incomplete` when a token or the terminating `.` is truncated by the end of
 * the buffered text, or the slice bounds of a statement ending in `.`.
 */
function scanStatement(text: string, from: number): StatementScan | 'incomplete' | 'empty' {
  let i = from;
  for (;;) {
    while (i < text.length && isWhitespace(text[i])) i += 1;
    if (text[i] === '#') {
      const newline = text.indexOf('\n', i);
      if (newline < 0) return 'incomplete';
      i = newline + 1;
      continue;
    }
    break;
  }
  const start = i;
  if (i >= text.length) return 'empty';
  for (;;) {
    if (i >= text.length) return 'incomplete';
    const ch = text[i]!;
    if (ch === '#') {
      const newline = text.indexOf('\n', i);
      if (newline < 0) return 'incomplete';
      i = newline + 1;
      continue;
    }
    if (ch === '<') {
      i += 1;
      let closed = false;
      while (i < text.length) {
        const current = text[i]!;
        if (current === '>') {
          i += 1;
          closed = true;
          break;
        }
        if (current === '\\') {
          if (i + 1 >= text.length) return 'incomplete';
          i += 2;
          continue;
        }
        if (isWhitespace(current)) break;
        i += 1;
      }
      if (!closed && i >= text.length) return 'incomplete';
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < text.length) {
        const current = text[i]!;
        if (current === '"') {
          i += 1;
          closed = true;
          break;
        }
        if (current === '\\') {
          if (i + 1 >= text.length) return 'incomplete';
          i += 2;
          continue;
        }
        if (current === '\n' || current === '\r') break;
        i += 1;
      }
      if (!closed && i >= text.length) return 'incomplete';
      continue;
    }
    if (ch === '_' && text[i + 1] === ':') {
      let end = i + 2;
      while (end < text.length && BLANK_LABEL_BODY.test(text[end]!)) end += 1;
      if (end >= text.length) return 'incomplete';
      while (end > i + 2 && text[end - 1] === '.') end -= 1;
      if (end === i + 2) {
        i += 1;
        continue;
      }
      i = end;
      continue;
    }
    if (ch === '.') return { start, end: i + 1 };
    i += 1;
  }
}

/** Incremental N-Triples parser: complete statements are parsed as they arrive. */
export class NTriplesStreamParser {
  readonly #triples: RdfTriple[] = [];
  #pending = '';
  #offset = 0;

  /** Feed the next decoded text slice; malformed statements throw immediately. */
  push(text: string): void {
    if (text.length === 0) return;
    this.#drain(text, false);
  }

  /** Finish the stream, validate the remainder and return normalized triples. */
  finish(): RdfTriple[] {
    this.#drain('', true);
    return normalizeTriples(this.#triples);
  }

  #drain(text: string, final: boolean): void {
    if (this.#offset > 0) {
      this.#pending = this.#pending.slice(this.#offset);
      this.#offset = 0;
    }
    this.#pending += text;
    for (;;) {
      const scan = scanStatement(this.#pending, this.#offset);
      if (scan === 'empty') {
        this.#pending = '';
        this.#offset = 0;
        return;
      }
      if (scan === 'incomplete') {
        if (final) {
          this.#triples.push(...parseNTriples(this.#pending.slice(this.#offset)));
          this.#pending = '';
          this.#offset = 0;
        }
        return;
      }
      this.#triples.push(...parseNTriples(this.#pending.slice(scan.start, scan.end)));
      this.#offset = scan.end;
    }
  }
}

/** Incremental N-Quads parser: complete statements are parsed as they arrive. */
export class NQuadsStreamParser {
  readonly #defaultTriples: RdfTriple[] = [];
  readonly #named = new Map<string, RdfTriple[]>();
  #pending = '';
  #offset = 0;

  /** Feed the next decoded text slice; malformed statements throw immediately. */
  push(text: string): void {
    if (text.length === 0) return;
    this.#drain(text, false);
  }

  /** Finish the stream, validate the remainder and return the dataset. */
  finish(): { readonly defaultGraph: readonly RdfTriple[]; readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]> } {
    this.#drain('', true);
    const namedGraphs = new Map<string, readonly RdfTriple[]>();
    for (const [iri, triples] of this.#named) namedGraphs.set(iri, normalizeTriples(triples));
    return { defaultGraph: normalizeTriples(this.#defaultTriples), namedGraphs };
  }

  #absorb(statement: string): void {
    const parsed = parseNQuads(statement);
    this.#defaultTriples.push(...parsed.defaultGraph);
    for (const [iri, triples] of parsed.namedGraphs) {
      const bucket = this.#named.get(iri);
      if (bucket === undefined) this.#named.set(iri, [...triples]);
      else bucket.push(...triples);
    }
  }

  #drain(text: string, final: boolean): void {
    if (this.#offset > 0) {
      this.#pending = this.#pending.slice(this.#offset);
      this.#offset = 0;
    }
    this.#pending += text;
    for (;;) {
      const scan = scanStatement(this.#pending, this.#offset);
      if (scan === 'empty') {
        this.#pending = '';
        this.#offset = 0;
        return;
      }
      if (scan === 'incomplete') {
        if (final) {
          this.#absorb(this.#pending.slice(this.#offset));
          this.#pending = '';
          this.#offset = 0;
        }
        return;
      }
      this.#absorb(this.#pending.slice(scan.start, scan.end));
      this.#offset = scan.end;
    }
  }
}

/** Restore a persisted ontology record's tuple list, rejecting corruption. */
export function parseStoredTriples(tuples: readonly OntologyTripleTuple[]): RdfTriple[] {
  const out: RdfTriple[] = [];
  for (const tuple of tuples) {
    if (!Array.isArray(tuple) || tuple.length !== 3) {
      throw new Error('stored ontology triple is malformed');
    }
    const [rawSubject, rawPredicate, rawObject] = tuple as readonly [unknown, unknown, unknown];
    if (typeof rawSubject !== 'string' || typeof rawPredicate !== 'string' || typeof rawObject !== 'string') {
      throw new Error('stored ontology triple is malformed');
    }
    const subject = parseTermString(rawSubject);
    if (subject.kind === 'literal') throw new Error('stored ontology subject is not a node');
    out.push({
      subject,
      predicate: parseIriString(rawPredicate),
      object: parseTermString(rawObject),
    });
  }
  return normalizeTriples(out);
}

/** Sort triples by canonical serialization and drop duplicates. */
export function normalizeTriples(triples: readonly RdfTriple[]): RdfTriple[] {
  const tagged = triples.map((triple) => ({
    key: serializeTriple(triple).join('\u0000'),
    triple,
  }));
  tagged.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const out: RdfTriple[] = [];
  let previous: string | null = null;
  for (const item of tagged) {
    if (item.key === previous) continue;
    previous = item.key;
    out.push(item.triple);
  }
  return out;
}

/**
 * Standardize the blank nodes of one RDF graph apart from other graphs by
 * prefixing every blank-node label. Term identity within the graph is kept:
 * triples that share one blank node map to the same prefixed label.
 */
export function relabelBlankNodes(triples: readonly RdfTriple[], prefix: string): RdfTriple[] {
  const relabelSubject = (subject: RdfSubject): RdfSubject =>
    subject.kind === 'bnode' ? { kind: 'bnode', label: `${prefix}${subject.label}` } : subject;
  const relabelObject = (object: RdfTerm): RdfTerm =>
    object.kind === 'bnode' ? { kind: 'bnode', label: `${prefix}${object.label}` } : object;
  return triples.map((triple) => ({
    subject: relabelSubject(triple.subject),
    predicate: triple.predicate,
    object: relabelObject(triple.object),
  }));
}

/** Content digest over the canonical triple serialization. */
export function ontologyDigest(triples: readonly RdfTriple[]): string {
  return `sha256:${chainDigest(canonicalJson(normalizeTriples(triples).map((triple) => serializeTriple(triple))))}`;
}

/** Parse persisted named graph records back into a dataset keyed by graph IRI. */
export function parseStoredNamedGraphs(
  graphs:
    | readonly {
        readonly iri: string;
        readonly triples: readonly OntologyTripleTuple[];
      }[]
    | undefined,
): Map<string, RdfTriple[]> {
  const out = new Map<string, RdfTriple[]>();
  if (graphs === undefined) return out;
  for (const graph of graphs) {
    if (!Array.isArray(graph.triples) || typeof graph.iri !== 'string') {
      throw new Error('stored named graph is malformed');
    }
    parseIriString(`<${graph.iri}>`);
    out.set(graph.iri, parseStoredTriples(graph.triples));
  }
  return out;
}

/** Content digest over the canonical default graph and named graph dataset. */
export function ontologyDatasetDigest(
  defaultTriples: readonly RdfTriple[],
  namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>,
): string {
  const named = [...namedGraphs.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([iri, triples]) => [iri, normalizeTriples(triples).map((triple) => serializeTriple(triple))]);
  const payload = [
    normalizeTriples(defaultTriples).map((triple) => serializeTriple(triple)),
    named,
  ];
  return `sha256:${chainDigest(canonicalJson(payload))}`;
}

/** Parse a lexical value as a finite number when its term is numeric. */
export function numericValue(term: RdfTerm): number | null {
  if (term.kind !== 'literal' || term.language !== null || term.datatype === null) return null;
  if (!NUMERIC_DATATYPES.has(term.datatype) || !NUMERIC_PATTERN.test(term.value)) return null;
  const value = Number(term.value);
  return Number.isFinite(value) ? value : null;
}

/** Convert an RDF term to the JSON form used in query rows. */
export function termToJson(term: RdfTerm): JsonValue {
  if (term.kind === 'iri') return `<${term.iri}>`;
  if (term.kind === 'bnode') return { bnode: term.label };
  if (term.language !== null) return term.value;
  if (term.datatype !== null) {
    if (term.datatype === BOOLEAN_DATATYPE) {
      if (term.value === 'true' || term.value === '1') return true;
      if (term.value === 'false' || term.value === '0') return false;
      return term.value;
    }
    const numeric = numericValue(term);
    if (numeric !== null) return numeric;
  }
  return term.value;
}

/** RDF term equality (kind, lexical value, datatype and language). */
export function termEquals(a: RdfTerm, b: RdfTerm): boolean {
  if (a.kind === 'iri' && b.kind === 'iri') return a.iri === b.iri;
  if (a.kind === 'bnode' && b.kind === 'bnode') return a.label === b.label;
  if (a.kind === 'literal' && b.kind === 'literal') {
    const langA = a.language === null ? null : a.language.toLowerCase();
    const langB = b.language === null ? null : b.language.toLowerCase();
    const datatypeA = a.language === null ? (a.datatype ?? STRING_DATATYPE) : a.datatype;
    const datatypeB = b.language === null ? (b.datatype ?? STRING_DATATYPE) : b.datatype;
    return a.value === b.value && datatypeA === datatypeB && langA === langB;
  }
  return false;
}

/** Deterministic total ordering over RDF terms for MIN/MAX and sorting. */
export function compareTerms(a: RdfTerm, b: RdfTerm): number {
  const numericA = numericValue(a);
  const numericB = numericValue(b);
  if (numericA !== null && numericB !== null) {
    return numericA < numericB ? -1 : numericA > numericB ? 1 : 0;
  }
  const left = serializeTerm(a);
  const right = serializeTerm(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Build a typed integer literal term for aggregate results. */
export function integerTerm(value: number): RdfLiteral {
  return { kind: 'literal', value: String(value), datatype: INTEGER_DATATYPE, language: null };
}
