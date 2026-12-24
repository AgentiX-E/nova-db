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
