import { NovaError } from '../../errors.ts';
import {
  RDF_TYPE_IRI,
  normalizeTriples,
  type RdfBnode,
  type RdfLiteral,
  type RdfSubject,
  type RdfTerm,
  type RdfTriple,
} from './ontology.ts';

const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const RDF_FIRST = `${RDF_NS}first`;
const RDF_REST = `${RDF_NS}rest`;
const RDF_NIL = `${RDF_NS}nil`;
const XML_BASE = `${XML_NS}base`;
const RELATIVE_BASE_ORIGIN = 'http://document.invalid/';
const ABSOLUTE_IRI = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const XML_NAME = /^[A-Za-z_:][A-Za-z0-9_.:-]*/;
const NODE_ID = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

interface XmlState {
  readonly text: string;
  pos: number;
}

interface XmlAttribute {
  readonly name: string;
  readonly value: string;
}

interface XmlElement {
  readonly kind: 'element';
  readonly name: string;
  readonly attributes: readonly XmlAttribute[];
  readonly children: readonly XmlNode[];
  readonly namespaces: ReadonlyMap<string, string>;
}

interface XmlText {
  readonly kind: 'text';
  readonly value: string;
}

type XmlNode = XmlElement | XmlText;

interface RdfXmlSink {
  readonly triples: RdfTriple[];
  readonly anonymous: RdfBnode[];
  readonly explicitLabels: Set<string>;
  anonymousCounter: number;
}

interface XmlContext {
  readonly base: string | null;
  readonly lang: string | null;
  readonly sink: RdfXmlSink;
}

interface ResolvedAttribute {
  readonly kind: 'xml' | 'rdf' | 'property';
  readonly name: string;
  readonly iri: string;
  readonly value: string;
}

function parseFailure(state: XmlState, expected: string): never {
  const got = state.pos < state.text.length ? state.text.slice(state.pos, state.pos + 16) : '<end of input>';
  throw new NovaError('SPARQL_PARSE_ERROR', `expected ${expected} but found ${got}`, {
    expected,
    got,
  });
}

function isXmlSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function skipWhitespace(state: XmlState): void {
  while (state.pos < state.text.length && isXmlSpace(state.text[state.pos])) state.pos += 1;
}

function skipComment(state: XmlState): void {
  const end = state.text.indexOf('-->', state.pos + 4);
  if (end < 0) parseFailure(state, 'closing comment delimiter');
  state.pos = end + 3;
}

function skipProcessingInstruction(state: XmlState): void {
  const end = state.text.indexOf('?>', state.pos + 2);
  if (end < 0) parseFailure(state, 'closing processing instruction');
  state.pos = end + 2;
}

function skipMisc(state: XmlState): void {
  for (;;) {
    skipWhitespace(state);
    if (state.text.startsWith('<!--', state.pos)) {
      skipComment(state);
      continue;
    }
    if (state.text.startsWith('<?', state.pos)) {
      skipProcessingInstruction(state);
      continue;
    }
    return;
  }
}

function decodeEntities(raw: string, state: XmlState): string {
  return raw.replace(/&([^;]*);/g, (_match, body: string) => {
    if (body === 'amp') return '&';
    if (body === 'lt') return '<';
    if (body === 'gt') return '>';
    if (body === 'quot') return '"';
    if (body === 'apos') return "'";
    const hex = /^#x([0-9A-Fa-f]+)$/.exec(body);
    const decimal = /^#([0-9]+)$/.exec(body);
    const code = hex !== null ? Number.parseInt(hex[1] as string, 16) : decimal !== null ? Number.parseInt(decimal[1] as string, 10) : -1;
    if (code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
      return String.fromCodePoint(code);
    }
    return parseFailure(state, `valid entity reference for ${raw.slice(0, 16)}`);
  });
}

function readName(state: XmlState): string {
  const match = XML_NAME.exec(state.text.slice(state.pos));
  if (match === null) parseFailure(state, 'XML name');
  state.pos += match[0].length;
  return match[0];
}

function readAttributeValue(state: XmlState): string {
  const quote = state.text[state.pos];
  if (quote !== '"' && quote !== "'") parseFailure(state, 'quoted attribute value');
  state.pos += 1;
  const end = state.text.indexOf(quote, state.pos);
  if (end < 0) parseFailure(state, 'closing attribute quote');
  const raw = state.text.slice(state.pos, end);
  if (raw.includes('<')) parseFailure(state, 'attribute value without <');
  state.pos = end + 1;
  return decodeEntities(raw, state);
}

function parseAttributes(state: XmlState): { attributes: XmlAttribute[]; selfClosing: boolean } {
  const attributes: XmlAttribute[] = [];
  for (;;) {
    skipWhitespace(state);
    if (state.text.startsWith('/>', state.pos)) {
      state.pos += 2;
      return { attributes, selfClosing: true };
    }
    if (state.text[state.pos] === '>') {
      state.pos += 1;
      return { attributes, selfClosing: false };
    }
    if (state.pos >= state.text.length) parseFailure(state, 'element tag end');
    const name = readName(state);
    skipWhitespace(state);
    if (state.text[state.pos] !== '=') parseFailure(state, 'attribute equals sign');
    state.pos += 1;
    skipWhitespace(state);
    const value = readAttributeValue(state);
    if (attributes.some((attribute) => attribute.name === name)) parseFailure(state, 'unique attribute names');
    attributes.push({ name, value });
  }
}

function withNamespaces(parent: ReadonlyMap<string, string>, attributes: readonly XmlAttribute[]): Map<string, string> {
  const namespaces = new Map(parent);
  for (const attribute of attributes) {
    if (attribute.name === 'xmlns') namespaces.set('', attribute.value);
    else if (attribute.name.startsWith('xmlns:')) namespaces.set(attribute.name.slice(6), attribute.value);
  }
  return namespaces;
}

function parseElement(state: XmlState, parentNamespaces: ReadonlyMap<string, string>): XmlElement {
  state.pos += 1;
  const name = readName(state);
  const { attributes, selfClosing } = parseAttributes(state);
  const namespaces = withNamespaces(parentNamespaces, attributes);
  const children: XmlNode[] = [];
  if (!selfClosing) {
    for (;;) {
      if (state.pos >= state.text.length) parseFailure(state, `closing tag for ${name}`);
      if (state.text.startsWith('</', state.pos)) {
        state.pos += 2;
        const closing = readName(state);
        skipWhitespace(state);
        if (closing !== name) parseFailure(state, `closing tag for ${name}`);
        if (state.text[state.pos] !== '>') parseFailure(state, 'closing tag end');
        state.pos += 1;
        break;
      }
      if (state.text.startsWith('<![CDATA[', state.pos)) {
        const end = state.text.indexOf(']]>', state.pos + 9);
        if (end < 0) parseFailure(state, 'closing CDATA delimiter');
        children.push({ kind: 'text', value: state.text.slice(state.pos + 9, end) });
        state.pos = end + 3;
        continue;
      }
      if (state.text.startsWith('<!--', state.pos)) {
        skipComment(state);
        continue;
      }
      if (state.text.startsWith('<?', state.pos)) {
        skipProcessingInstruction(state);
        continue;
      }
      if (state.text[state.pos] === '<') {
        children.push(parseElement(state, namespaces));
        continue;
      }
      const end = state.text.indexOf('<', state.pos);
      const stop = end < 0 ? state.text.length : end;
      children.push({ kind: 'text', value: decodeEntities(state.text.slice(state.pos, stop), state) });
      state.pos = stop;
    }
  }
  return { kind: 'element', name, attributes, children, namespaces };
}

function resolveQName(
  name: string,
  namespaces: ReadonlyMap<string, string>,
  state: XmlState,
): { readonly namespace: string; readonly local: string } {
  const colon = name.indexOf(':');
  if (colon < 0) {
    const namespace = namespaces.get('') ?? '';
    if (namespace === '') parseFailure(state, `namespaced element name for ${name}`);
    return { namespace, local: name };
  }
  const prefix = name.slice(0, colon);
  const namespace = namespaces.get(prefix);
  if (namespace === undefined) parseFailure(state, `declared namespace prefix for ${prefix}`);
  return { namespace, local: name.slice(colon + 1) };
}

function elementIri(element: XmlElement, state: XmlState): string {
  const { namespace, local } = resolveQName(element.name, element.namespaces, state);
  return `${namespace}${local}`;
}

function classifyAttributes(element: XmlElement, state: XmlState): ResolvedAttribute[] {
  const resolved: ResolvedAttribute[] = [];
  for (const attribute of element.attributes) {
    if (attribute.name === 'xmlns' || attribute.name.startsWith('xmlns:')) continue;
    const colon = attribute.name.indexOf(':');
    if (colon < 0) parseFailure(state, `namespaced attribute name for ${attribute.name}`);
    const prefix = attribute.name.slice(0, colon);
    const local = attribute.name.slice(colon + 1);
    const namespace = element.namespaces.get(prefix);
    if (namespace === undefined) parseFailure(state, `declared namespace prefix for ${prefix}`);
    const iri = `${namespace}${local}`;
    if (namespace === XML_NS) resolved.push({ kind: 'xml', name: local, iri, value: attribute.value });
    else if (namespace === RDF_NS) resolved.push({ kind: 'rdf', name: local, iri, value: attribute.value });
    else resolved.push({ kind: 'property', name: local, iri, value: attribute.value });
  }
  return resolved;
}

function resolveXmlIri(value: string, base: string | null, state: XmlState): string {
  if (ABSOLUTE_IRI.test(value)) {
    try {
      void new URL(value);
    } catch {
      parseFailure(state, 'valid IRI');
    }
    return value;
  }
  if (base === null) return value;
  try {
    if (ABSOLUTE_IRI.test(base)) return new URL(value, base).href;
    const resolved = new URL(value, new URL(base, RELATIVE_BASE_ORIGIN));
    return resolved.href.startsWith(RELATIVE_BASE_ORIGIN)
      ? resolved.href.slice(RELATIVE_BASE_ORIGIN.length)
      : resolved.href;
  } catch {
    return parseFailure(state, 'valid IRI');
  }
}

function scopeOf(
  attributes: readonly ResolvedAttribute[],
  base: string | null,
  lang: string | null,
  state: XmlState,
  allow: readonly string[],
): { readonly base: string | null; readonly lang: string | null } {
  let nextBase = base;
  let nextLang = lang;
  for (const attribute of attributes) {
    if (attribute.kind === 'xml') {
      if (attribute.name === 'base') nextBase = resolveXmlIri(attribute.value, base, state);
      else if (attribute.name !== 'lang') parseFailure(state, `supported xml attribute, found ${attribute.name}`);
      continue;
    }
    if (attribute.kind === 'rdf' && !allow.includes(attribute.name)) {
      parseFailure(state, `supported rdf attribute, found rdf:${attribute.name}`);
    }
    if (attribute.kind === 'property') {
      if (allow.length === 0) parseFailure(state, `supported rdf:RDF attribute, found ${attribute.name}`);
      continue;
    }
  }
  const langAttr = attributes.find((attribute) => attribute.kind === 'xml' && attribute.name === 'lang');
  if (langAttr !== undefined) nextLang = langAttr.value === '' ? null : langAttr.value;
  return { base: nextBase, lang: nextLang };
}

function freshBnode(sink: RdfXmlSink): RdfBnode {
  const node: RdfBnode = { kind: 'bnode', label: `\u0000a${sink.anonymousCounter}` };
  sink.anonymousCounter += 1;
  sink.anonymous.push(node);
  return node;
}

function labelledBnode(label: string, sink: RdfXmlSink, state: XmlState): RdfBnode {
  if (!NODE_ID.test(label)) parseFailure(state, 'blank node identifier');
  sink.explicitLabels.add(label);
  return { kind: 'bnode', label };
}

function rdfAttributeOf(attributes: readonly ResolvedAttribute[], local: string): string | undefined {
  const found = attributes.find((attribute) => attribute.kind === 'rdf' && attribute.name === local);
  return found?.value;
}

function literalTerm(value: string, lang: string | null): RdfLiteral {
  return { kind: 'literal', value, datatype: null, language: lang };
}

function elementChildren(nodes: readonly XmlNode[], state: XmlState, expected: string): XmlElement[] {
  const elements: XmlElement[] = [];
  for (const node of nodes) {
    if (node.kind === 'text') {
      if (node.value.trim().length > 0) parseFailure(state, expected);
      continue;
    }
    elements.push(node);
  }
  return elements;
}

function textContent(nodes: readonly XmlNode[], state: XmlState, expected: string): string {
  let value = '';
  for (const node of nodes) {
    if (node.kind === 'element') parseFailure(state, expected);
    value += node.value;
  }
  return value;
}

function parseNodeElement(element: XmlElement, ctx: XmlContext, state: XmlState): RdfSubject {
  const attributes = classifyAttributes(element, state);
  const scope = scopeOf(attributes, ctx.base, ctx.lang, state, ['about', 'ID', 'nodeID']);
  const about = rdfAttributeOf(attributes, 'about');
  const id = rdfAttributeOf(attributes, 'ID');
  const nodeId = rdfAttributeOf(attributes, 'nodeID');
  if (Number(about !== undefined) + Number(id !== undefined) + Number(nodeId !== undefined) > 1) {
    parseFailure(state, 'single node subject attribute');
  }
  let subject: RdfSubject;
  if (about !== undefined) subject = { kind: 'iri', iri: resolveXmlIri(about, scope.base, state) };
  else if (id !== undefined) subject = { kind: 'iri', iri: resolveXmlIri(`#${id}`, scope.base, state) };
  else if (nodeId !== undefined) subject = labelledBnode(nodeId, ctx.sink, state);
  else subject = freshBnode(ctx.sink);
  const iri = elementIri(element, state);
  if (iri !== `${RDF_NS}Description`) {
    ctx.sink.triples.push({ subject, predicate: RDF_TYPE_IRI, object: { kind: 'iri', iri } });
  }
  for (const attribute of attributes) {
    if (attribute.kind !== 'property') continue;
    ctx.sink.triples.push({ subject, predicate: attribute.iri, object: literalTerm(attribute.value, scope.lang) });
  }
  const childCtx: XmlContext = { base: scope.base, lang: scope.lang, sink: ctx.sink };
  for (const child of elementChildren(element.children, state, 'property element')) {
    parsePropertyElement(child, subject, childCtx, state);
  }
  return subject;
}

function parseCollection(elements: readonly XmlElement[], ctx: XmlContext, state: XmlState): RdfSubject {
  if (elements.length === 0) return { kind: 'iri', iri: RDF_NIL };
  let head: RdfBnode | null = null;
  let previous: RdfBnode | null = null;
  for (const element of elements) {
    const cell = freshBnode(ctx.sink);
    if (head === null) head = cell;
    if (previous !== null) ctx.sink.triples.push({ subject: previous, predicate: RDF_REST, object: cell });
    ctx.sink.triples.push({ subject: cell, predicate: RDF_FIRST, object: parseNodeElement(element, ctx, state) });
    previous = cell;
  }
  ctx.sink.triples.push({
    subject: previous as RdfBnode,
    predicate: RDF_REST,
    object: { kind: 'iri', iri: RDF_NIL },
  });
  return head as RdfBnode;
}

function parsePropertyElement(element: XmlElement, subject: RdfSubject, ctx: XmlContext, state: XmlState): void {
  const attributes = classifyAttributes(element, state);
  const scope = scopeOf(attributes, ctx.base, ctx.lang, state, ['resource', 'nodeID', 'datatype', 'parseType']);
  if (attributes.some((attribute) => attribute.kind === 'property')) {
    parseFailure(state, 'supported property element attributes');
  }
  const resource = rdfAttributeOf(attributes, 'resource');
  const nodeId = rdfAttributeOf(attributes, 'nodeID');
  const datatype = rdfAttributeOf(attributes, 'datatype');
  const parseType = rdfAttributeOf(attributes, 'parseType');
  const predicate = elementIri(element, state);
  const childCtx: XmlContext = { base: scope.base, lang: scope.lang, sink: ctx.sink };
  if (parseType !== undefined) {
    if (resource !== undefined || nodeId !== undefined || datatype !== undefined) {
      parseFailure(state, 'exclusive rdf:parseType');
    }
    if (parseType === 'Literal') {
      throw new NovaError('E_SEMANTIC_UNSUPPORTED', 'rdf:parseType="Literal" is not supported', {
        feature: 'RDF_XML_LITERAL',
      });
    }
    if (parseType === 'Resource') {
      const object = freshBnode(ctx.sink);
      ctx.sink.triples.push({ subject, predicate, object });
      for (const child of elementChildren(element.children, state, 'property element')) {
        parsePropertyElement(child, object, childCtx, state);
      }
      return;
    }
    if (parseType === 'Collection') {
      const children = elementChildren(element.children, state, 'node element');
      const object = parseCollection(children, childCtx, state);
      ctx.sink.triples.push({ subject, predicate, object });
      return;
    }
    parseFailure(state, 'supported rdf:parseType value');
  }
  if (resource !== undefined) {
    if (elementChildren(element.children, state, 'empty resource property element').length > 0) {
      parseFailure(state, 'resource property element without child elements');
    }
    ctx.sink.triples.push({
      subject,
      predicate,
      object: { kind: 'iri', iri: resolveXmlIri(resource, scope.base, state) },
    });
    return;
  }
  if (nodeId !== undefined) {
    if (elementChildren(element.children, state, 'empty resource property element').length > 0) {
      parseFailure(state, 'resource property element without child elements');
    }
    ctx.sink.triples.push({ subject, predicate, object: labelledBnode(nodeId, ctx.sink, state) });
    return;
  }
  if (datatype !== undefined) {
    const value = textContent(element.children, state, 'typed literal text');
    ctx.sink.triples.push({
      subject,
      predicate,
      object: {
        kind: 'literal',
        value,
        datatype: resolveXmlIri(datatype, scope.base, state),
        language: null,
      },
    });
    return;
  }
  if (element.children.some((node) => node.kind === 'element')) {
    const children = elementChildren(element.children, state, 'single nested node element');
    if (children.length !== 1) parseFailure(state, 'single nested node element');
    ctx.sink.triples.push({ subject, predicate, object: parseNodeElement(children[0] as XmlElement, childCtx, state) });
    return;
  }
  const value = textContent(element.children, state, 'literal text');
  ctx.sink.triples.push({ subject, predicate, object: literalTerm(value, scope.lang) });
}

function initialNamespaces(): Map<string, string> {
  const namespaces = new Map<string, string>();
  namespaces.set('rdf', RDF_NS);
  namespaces.set('xml', XML_NS);
  return namespaces;
}

function relabelAnonymous(sink: RdfXmlSink): RdfTriple[] {
  const mapping = new Map<string, RdfBnode>();
  let counter = 0;
  for (const node of sink.anonymous) {
    let label = `b${counter}`;
    counter += 1;
    while (sink.explicitLabels.has(label)) {
      label = `b${counter}`;
      counter += 1;
    }
    mapping.set(node.label, { kind: 'bnode', label });
  }
  const remapTerm = (term: RdfTerm): RdfTerm => {
    if (term.kind !== 'bnode') return term;
    const mapped = mapping.get(term.label);
    return mapped === undefined ? { kind: 'bnode', label: term.label } : { ...mapped };
  };
  return sink.triples.map((triple) => ({
    subject: remapTerm(triple.subject) as RdfSubject,
    predicate: triple.predicate,
    object: remapTerm(triple.object),
  }));
}

/**
 * Parse an RDF/XML document into triples. Supports rdf:RDF, rdf:Description,
 * typed node elements, rdf:about/ID/nodeID/resource/datatype, xml:base/xml:lang,
 * xml literal property content, rdf:parseType Resource/Collection, namespaced
 * property attributes and single nested node elements. RDF/XML literals
 * (rdf:parseType="Literal") are refused by name.
 */
export function parseRdfXml(content: string, baseIri: string | null = null): RdfTriple[] {
  const state: XmlState = { text: content, pos: 0 };
  skipMisc(state);
  if (state.text[state.pos] !== '<') parseFailure(state, 'root element');
  const root = parseElement(state, initialNamespaces());
  skipMisc(state);
  if (state.pos < state.text.length) parseFailure(state, 'end of document');
  const sink: RdfXmlSink = {
    triples: [],
    anonymous: [],
    explicitLabels: new Set(),
    anonymousCounter: 0,
  };
  const ctx: XmlContext = { base: baseIri, lang: null, sink };
  const rootIri = elementIri(root, state);
  if (rootIri === `${RDF_NS}RDF`) {
    const attributes = classifyAttributes(root, state);
    const scope = scopeOf(attributes, ctx.base, ctx.lang, state, []);
    const rootCtx: XmlContext = { base: scope.base, lang: scope.lang, sink };
    for (const child of elementChildren(root.children, state, 'node element')) {
      parseNodeElement(child, rootCtx, state);
    }
  } else {
    parseNodeElement(root, ctx, state);
  }
  return normalizeTriples(relabelAnonymous(sink));
}

type StreamFrame = RdfRootFrame | NodeFrame | ResourceFrame | PropertyFrame;

interface RdfRootFrame {
  readonly kind: 'rdfRoot';
  readonly name: string;
  readonly namespaces: ReadonlyMap<string, string>;
  readonly ctx: XmlContext;
}

interface NodeFrame {
  readonly kind: 'node';
  readonly name: string;
  readonly namespaces: ReadonlyMap<string, string>;
  readonly ctx: XmlContext;
  readonly subject: RdfSubject;
}

interface ResourceFrame {
  readonly kind: 'resource';
  readonly name: string;
  readonly namespaces: ReadonlyMap<string, string>;
  readonly ctx: XmlContext;
  readonly subject: RdfSubject;
}

interface PropertyFrame {
  readonly kind: 'property';
  readonly name: string;
  readonly namespaces: ReadonlyMap<string, string>;
  readonly ctx: XmlContext;
  readonly subject: RdfSubject;
  readonly predicate: string;
  readonly mode: 'resource' | 'emptyNode' | 'typed' | 'collection' | 'default';
  readonly resource: string | undefined;
  readonly nodeId: string | undefined;
  readonly datatype: string | undefined;
  text: string;
  textNonSpace: boolean;
  hasElement: boolean;
  nestedSubject: RdfSubject | null;
  collectionHead: RdfBnode | null;
  collectionPrevious: RdfBnode | null;
}

function tagEnd(text: string): number {
  let quote: string | null = null;
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '>') return index;
  }
  return -1;
}

/**
 * Incremental RDF/XML parser for streaming multipart leaf parts. The XML
 * tokenizer consumes complete markup tokens as chunks arrive and the semantic
 * state machine emits triples when each element closes, so malformed markup,
 * entities, namespaces and RDF/XML attribute errors are reported as soon as
 * the offending token arrives instead of buffering the whole document.
 * Character data within one text node between markup tokens is held until the
 * next markup token so entity references and literal values stay exact.
 */
export class RdfXmlStreamParser {
  readonly #sink: RdfXmlSink = {
    triples: [],
    anonymous: [],
    explicitLabels: new Set(),
    anonymousCounter: 0,
  };
  readonly #base: string | null;
  readonly #stack: StreamFrame[] = [];
  #pending = '';
  #afterRoot = false;

  constructor(baseIri: string | null = null) {
    this.#base = baseIri;
  }

  push(text: string): void {
    if (text.length === 0) return;
    this.#pending += text;
    this.#drain(false);
  }

  finish(): RdfTriple[] {
    this.#drain(true);
    return normalizeTriples(relabelAnonymous(this.#sink));
  }

  #fail(expected: string): never {
    parseFailure({ text: this.#pending, pos: 0 }, expected);
  }

  #state(): XmlState {
    return { text: this.#pending, pos: 0 };
  }

  #drain(final: boolean): void {
    for (;;) {
      const open = this.#pending.indexOf('<');
      if (open < 0) {
        if (!final) return;
        this.#finishTextOnly(this.#pending);
        this.#pending = '';
        return;
      }
      if (open > 0) {
        const raw = this.#pending.slice(0, open);
        this.#pending = this.#pending.slice(open);
        this.#consumeText(raw);
        continue;
      }
      if (this.#pending.startsWith('<!--')) {
        const end = this.#pending.indexOf('-->', 4);
        if (end < 0) {
          if (final) this.#fail('closing comment delimiter');
          return;
        }
        this.#pending = this.#pending.slice(end + 3);
        continue;
      }
      if (this.#pending.startsWith('<?')) {
        const end = this.#pending.indexOf('?>', 2);
        if (end < 0) {
          if (final) this.#fail('closing processing instruction');
          return;
        }
        this.#pending = this.#pending.slice(end + 2);
        continue;
      }
      if (this.#afterRoot) {
        if (!final && (this.#pending === '<' || this.#pending === '<!' || this.#pending === '<!-')) return;
        this.#fail('end of document');
      }
      if (this.#stack.length === 0) {
        const cdata = this.#pending.startsWith('<![CDATA[');
        if (this.#pending.startsWith('</') || cdata) this.#fail('XML name');
        const end = tagEnd(this.#pending);
        if (end < 0) {
          if (final) this.#parseStartToken(this.#pending);
          return;
        }
        const token = this.#pending.slice(0, end + 1);
        this.#pending = this.#pending.slice(end + 1);
        this.#startTag(token);
        continue;
      }
      if (this.#pending.startsWith('<![CDATA[')) {
        const end = this.#pending.indexOf(']]>', 9);
        if (end < 0) {
          if (final) this.#fail('closing CDATA delimiter');
          return;
        }
        const value = this.#pending.slice(9, end);
        this.#pending = this.#pending.slice(end + 3);
        this.#handleText(value);
        continue;
      }
      if (this.#pending.startsWith('</')) {
        const end = this.#pending.indexOf('>', 2);
        if (end < 0) {
          if (final) this.#closeToken(this.#pending);
          return;
        }
        const token = this.#pending.slice(0, end + 1);
        this.#pending = this.#pending.slice(end + 1);
        this.#closeToken(token);
        continue;
      }
      const end = tagEnd(this.#pending);
      if (end < 0) {
        if (final) this.#parseStartToken(this.#pending);
        return;
      }
      const token = this.#pending.slice(0, end + 1);
      this.#pending = this.#pending.slice(end + 1);
      this.#startTag(token);
    }
  }

  #finishTextOnly(raw: string): void {
    if (this.#stack.length > 0) {
      decodeEntities(raw, this.#state());
      this.#fail(`closing tag for ${this.#stack[this.#stack.length - 1]!.name}`);
    }
    if (this.#afterRoot) {
      if (raw.trim().length > 0) this.#fail('end of document');
      return;
    }
    this.#fail('root element');
  }

  #consumeText(raw: string): void {
    if (this.#stack.length > 0) {
      this.#handleText(decodeEntities(raw, this.#state()));
      return;
    }
    if (raw.trim().length === 0) return;
    this.#fail(this.#afterRoot ? 'end of document' : 'root element');
  }

  #handleText(value: string): void {
    const frame = this.#stack[this.#stack.length - 1]!;
    if (frame.kind === 'rdfRoot') {
      if (value.trim().length > 0) this.#fail('node element');
      return;
    }
    if (frame.kind === 'node' || frame.kind === 'resource') {
      if (value.trim().length > 0) this.#fail('property element');
      return;
    }
    const nonspace = value.trim().length > 0;
    if (frame.mode === 'typed') {
      frame.text += value;
      return;
    }
    if (frame.mode === 'collection') {
      if (nonspace) this.#fail('node element');
      return;
    }
    if (frame.mode === 'resource' || frame.mode === 'emptyNode') {
      if (nonspace) this.#fail('empty resource property element');
      return;
    }
    if (frame.hasElement) {
      if (nonspace) this.#fail('single nested node element');
      return;
    }
    if (nonspace) frame.textNonSpace = true;
    frame.text += value;
  }

  #parseComplex(token: string): { readonly name: string; readonly element: XmlElement; readonly selfClosing: boolean; readonly namespaces: Map<string, string> } {
    const state: XmlState = { text: token, pos: 1 };
    const name = readName(state);
    const { attributes, selfClosing } = parseAttributes(state);
    const parentNamespaces =
      this.#stack.length === 0
        ? initialNamespaces()
        : this.#stack[this.#stack.length - 1]!.namespaces;
    const namespaces = withNamespaces(parentNamespaces, attributes);
    const element: XmlElement = {
      kind: 'element',
      name,
      attributes,
      children: [],
      namespaces,
    };
    return { name, element, selfClosing, namespaces };
  }

  #parseStartToken(token: string): void {
    const state: XmlState = { text: token, pos: 1 };
    readName(state);
    parseAttributes(state);
  }

  #startTag(token: string): void {
    const { element, selfClosing } = this.#parseComplex(token);
    const state = this.#state();
    const parent = this.#stack[this.#stack.length - 1];
    let frame: StreamFrame;
    if (parent === undefined) {
      const iri = elementIri(element, state);
      if (iri === `${RDF_NS}RDF`) {
        const attributes = classifyAttributes(element, state);
        const scope = scopeOf(attributes, this.#base, null, state, []);
        frame = {
          kind: 'rdfRoot',
          name: element.name,
          namespaces: element.namespaces,
          ctx: { base: scope.base, lang: scope.lang, sink: this.#sink },
        };
      } else {
        frame = this.#openNode(element, { base: this.#base, lang: null, sink: this.#sink }, state);
      }
    } else {
      frame = this.#openChild(parent, element, state);
    }
    this.#stack.push(frame);
    if (selfClosing) this.#closeTop(state);
  }

  #openChild(parent: StreamFrame, element: XmlElement, state: XmlState): StreamFrame {
    if (parent.kind === 'rdfRoot') {
      return this.#openNode(element, parent.ctx, state);
    }
    if (parent.kind === 'node' || parent.kind === 'resource') {
      return this.#openProperty(element, parent.subject, parent.ctx, state);
    }
    if (parent.mode === 'collection') {
      const cell = freshBnode(this.#sink);
      if (parent.collectionHead === null) parent.collectionHead = cell;
      if (parent.collectionPrevious !== null) {
        this.#sink.triples.push({
          subject: parent.collectionPrevious,
          predicate: RDF_REST,
          object: cell,
        });
      }
      parent.collectionPrevious = cell;
      parent.hasElement = true;
      const node = this.#openNode(element, parent.ctx, state);
      this.#sink.triples.push({
        subject: cell,
        predicate: RDF_FIRST,
        object: node.subject,
      });
      return node;
    }
    if (parent.mode === 'typed') parseFailure(state, 'typed literal text');
    if (parent.mode === 'resource' || parent.mode === 'emptyNode') {
      parseFailure(state, 'resource property element without child elements');
    }
    if (parent.hasElement || parent.textNonSpace) {
      parseFailure(state, 'single nested node element');
    }
    const node = this.#openNode(element, parent.ctx, state);
    parent.hasElement = true;
    parent.nestedSubject = node.subject;
    return node;
  }

  #openNode(element: XmlElement, ctx: XmlContext, state: XmlState): NodeFrame {
    const attributes = classifyAttributes(element, state);
    const scope = scopeOf(attributes, ctx.base, ctx.lang, state, ['about', 'ID', 'nodeID']);
    const about = rdfAttributeOf(attributes, 'about');
    const id = rdfAttributeOf(attributes, 'ID');
    const nodeId = rdfAttributeOf(attributes, 'nodeID');
    if (Number(about !== undefined) + Number(id !== undefined) + Number(nodeId !== undefined) > 1) {
      parseFailure(state, 'single node subject attribute');
    }
    let subject: RdfSubject;
    if (about !== undefined) subject = { kind: 'iri', iri: resolveXmlIri(about, scope.base, state) };
    else if (id !== undefined) subject = { kind: 'iri', iri: resolveXmlIri(`#${id}`, scope.base, state) };
    else if (nodeId !== undefined) subject = labelledBnode(nodeId, this.#sink, state);
    else subject = freshBnode(this.#sink);
    const iri = elementIri(element, state);
    if (iri !== `${RDF_NS}Description`) {
      this.#sink.triples.push({ subject, predicate: RDF_TYPE_IRI, object: { kind: 'iri', iri } });
    }
    for (const attribute of attributes) {
      if (attribute.kind !== 'property') continue;
      this.#sink.triples.push({
        subject,
        predicate: attribute.iri,
        object: literalTerm(attribute.value, scope.lang),
      });
    }
    return {
      kind: 'node',
      name: element.name,
      namespaces: element.namespaces,
      ctx: { base: scope.base, lang: scope.lang, sink: this.#sink },
      subject,
    };
  }

  #openProperty(
    element: XmlElement,
    subject: RdfSubject,
    ctx: XmlContext,
    state: XmlState,
  ): StreamFrame {
    const attributes = classifyAttributes(element, state);
    const scope = scopeOf(attributes, ctx.base, ctx.lang, state, [
      'resource',
      'nodeID',
      'datatype',
      'parseType',
    ]);
    if (attributes.some((attribute) => attribute.kind === 'property')) {
      parseFailure(state, 'supported property element attributes');
    }
    const resource = rdfAttributeOf(attributes, 'resource');
    const nodeId = rdfAttributeOf(attributes, 'nodeID');
    const datatype = rdfAttributeOf(attributes, 'datatype');
    const parseType = rdfAttributeOf(attributes, 'parseType');
    const predicate = elementIri(element, state);
    const childCtx: XmlContext = { base: scope.base, lang: scope.lang, sink: this.#sink };
    if (parseType !== undefined) {
      if (resource !== undefined || nodeId !== undefined || datatype !== undefined) {
        parseFailure(state, 'exclusive rdf:parseType');
      }
      if (parseType === 'Literal') {
        throw new NovaError('E_SEMANTIC_UNSUPPORTED', 'rdf:parseType="Literal" is not supported', {
          feature: 'RDF_XML_LITERAL',
        });
      }
      if (parseType === 'Resource') {
        const object = freshBnode(this.#sink);
        this.#sink.triples.push({ subject, predicate, object });
        return {
          kind: 'resource',
          name: element.name,
          namespaces: element.namespaces,
          ctx: childCtx,
          subject: object,
        };
      }
      if (parseType === 'Collection') {
        return {
          kind: 'property',
          name: element.name,
          namespaces: element.namespaces,
          ctx: childCtx,
          subject,
          predicate,
          mode: 'collection',
          resource: undefined,
          nodeId: undefined,
          datatype: undefined,
          text: '',
          textNonSpace: false,
          hasElement: false,
          nestedSubject: null,
          collectionHead: null,
          collectionPrevious: null,
        };
      }
      parseFailure(state, 'supported rdf:parseType value');
    }
    let mode: PropertyFrame['mode'];
    if (resource !== undefined) mode = 'resource';
    else if (nodeId !== undefined) mode = 'emptyNode';
    else if (datatype !== undefined) mode = 'typed';
    else mode = 'default';
    return {
      kind: 'property',
      name: element.name,
      namespaces: element.namespaces,
      ctx: childCtx,
      subject,
      predicate,
      mode,
      resource,
      nodeId,
      datatype,
      text: '',
      textNonSpace: false,
      hasElement: false,
      nestedSubject: null,
      collectionHead: null,
      collectionPrevious: null,
    };
  }

  #closeToken(token: string): void {
    const state: XmlState = { text: token, pos: 2 };
    const name = readName(state);
    skipWhitespace(state);
    const frame = this.#stack[this.#stack.length - 1]!;
    if (name !== frame.name) parseFailure(state, `closing tag for ${frame.name}`);
    if (state.text[state.pos] !== '>') parseFailure(state, 'closing tag end');
    this.#closeTop(this.#state());
  }

  #closeTop(state: XmlState): void {
    const frame = this.#stack.pop()!;
    if (frame.kind !== 'property') {
      if (this.#stack.length === 0) this.#afterRoot = true;
      return;
    }
    let object: RdfTerm;
    if (frame.mode === 'resource') {
      object = { kind: 'iri', iri: resolveXmlIri(frame.resource as string, frame.ctx.base, state) };
    } else if (frame.mode === 'emptyNode') {
      object = labelledBnode(frame.nodeId as string, this.#sink, state);
    } else if (frame.mode === 'typed') {
      object = {
        kind: 'literal',
        value: frame.text,
        datatype: resolveXmlIri(frame.datatype as string, frame.ctx.base, state),
        language: null,
      };
    } else if (frame.mode === 'collection') {
      if (frame.collectionHead === null) {
        object = { kind: 'iri', iri: RDF_NIL };
      } else {
        this.#sink.triples.push({
          subject: frame.collectionPrevious as RdfBnode,
          predicate: RDF_REST,
          object: { kind: 'iri', iri: RDF_NIL },
        });
        object = frame.collectionHead;
      }
    } else if (frame.hasElement) {
      object = frame.nestedSubject as RdfSubject;
    } else {
      object = literalTerm(frame.text, frame.ctx.lang);
    }
    this.#sink.triples.push({ subject: frame.subject, predicate: frame.predicate, object });
  }
}
