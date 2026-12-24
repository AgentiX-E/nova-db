import { NovaError } from '../../errors.ts';
import {
  serializeTerm,
  serializeTriple,
  type RdfTerm,
  type RdfTriple,
} from '../semantics/ontology.ts';
import type { SparqlAskResult, SparqlSelectResult } from './sparql.ts';

/** SPARQL 1.1 Query Results JSON media type. */
export const SPARQL_RESULTS_JSON_MEDIA_TYPE = 'application/sparql-results+json';
/** SPARQL 1.1 Query Results XML media type. */
export const SPARQL_RESULTS_XML_MEDIA_TYPE = 'application/sparql-results+xml';
/** SPARQL 1.1 Query Results CSV media type. */
export const SPARQL_RESULTS_CSV_MEDIA_TYPE = 'text/csv';
/** SPARQL 1.1 Query Results TSV media type. */
export const SPARQL_RESULTS_TSV_MEDIA_TYPE = 'application/sparql-results+tsv';
/** Legacy TSV media type still accepted by SPARQL 1.1 Protocol clients. */
export const SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE = 'text/tab-separated-values';
/** RDF N-Triples media type for graph results and Graph Store payloads. */
export const RDF_NTRIPLES_MEDIA_TYPE = 'application/n-triples';
/** RDF Turtle media type for graph results (N-Triples is a Turtle subset). */
export const RDF_TURTLE_MEDIA_TYPE = 'text/turtle';
/** RDF/XML media type for graph results, Graph Store payloads and service descriptions. */
export const RDF_XML_MEDIA_TYPE = 'application/rdf+xml';
/** RDF N-Quads media type for dataset exports. */
export const RDF_NQUADS_MEDIA_TYPE = 'application/n-quads';
/** RDF TriG media type for dataset exports. */
export const RDF_TRIG_MEDIA_TYPE = 'application/trig';

/** An RDF dataset: a default graph plus named graphs keyed by absolute IRI. */
export interface RdfDataset {
  readonly defaultGraph: readonly RdfTriple[];
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
}

/** Serialization format selected for a solutions result. */
export type SparqlResultsFormat = 'json' | 'xml' | 'csv' | 'tsv';

function termToSparqlJson(term: RdfTerm): Record<string, string> {
  if (term.kind === 'iri') return { type: 'uri', value: term.iri };
  if (term.kind === 'bnode') return { type: 'bnode', value: term.label };
  if (term.language !== null) {
    return { type: 'literal', value: term.value, 'xml:lang': term.language };
  }
  if (term.datatype !== null) {
    return { type: 'literal', value: term.value, datatype: term.datatype };
  }
  return { type: 'literal', value: term.value };
}

/**
 * Serialize a SELECT or ASK result as a SPARQL 1.1 Query Results JSON
 * document. Unbound cells are omitted from their binding object.
 */
export function formatSparqlResultsJson(result: SparqlSelectResult | SparqlAskResult): string {
  if (result.kind === 'ask') {
    return JSON.stringify({ head: {}, boolean: result.boolean });
  }
  const bindings = result.rows.map((row) => {
    const entry: Record<string, Record<string, string>> = {};
    result.variables.forEach((name, index) => {
      const term = row[index];
      if (term !== undefined) entry[name] = termToSparqlJson(term);
    });
    return entry;
  });
  return JSON.stringify({
    head: { vars: [...result.variables] },
    results: { bindings },
  });
}

function escapeXmlText(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (code < 0x20 && code !== 0x09 && code !== 0x0a) out += `&#${code};`;
    else out += ch;
  }
  return out;
}

function escapeXmlAttribute(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else if (code < 0x20) out += `&#${code};`;
    else out += ch;
  }
  return out;
}

function termToXml(term: RdfTerm): string {
  if (term.kind === 'iri') return `<uri>${escapeXmlText(term.iri)}</uri>`;
  if (term.kind === 'bnode') return `<bnode>${escapeXmlText(term.label)}</bnode>`;
  let attributes = '';
  if (term.language !== null) attributes = ` xml:lang="${escapeXmlAttribute(term.language)}"`;
  else if (term.datatype !== null) attributes = ` datatype="${escapeXmlAttribute(term.datatype)}"`;
  return `<literal${attributes}>${escapeXmlText(term.value)}</literal>`;
}

/**
 * Serialize a SELECT or ASK result as a SPARQL Query Results XML document.
 * Unbound cells omit their binding element and variable order is preserved.
 */
export function formatSparqlResultsXml(result: SparqlSelectResult | SparqlAskResult): string {
  const lines = ['<?xml version="1.0"?>', '<sparql xmlns="http://www.w3.org/2005/sparql-results#">'];
  if (result.kind === 'ask') {
    lines.push('  <head/>', `  <boolean>${result.boolean ? 'true' : 'false'}</boolean>`);
  } else {
    if (result.variables.length === 0) {
      lines.push('  <head/>');
    } else {
      lines.push('  <head>');
      for (const name of result.variables) {
        lines.push(`    <variable name="${escapeXmlAttribute(name)}"/>`);
      }
      lines.push('  </head>');
    }
    if (result.rows.length === 0) {
      lines.push('  <results/>');
    } else {
      lines.push('  <results>');
      for (const row of result.rows) {
        lines.push('    <result>');
        result.variables.forEach((name, index) => {
          const term = row[index];
          if (term === undefined) return;
          lines.push(`      <binding name="${escapeXmlAttribute(name)}">${termToXml(term)}</binding>`);
        });
        lines.push('    </result>');
      }
      lines.push('  </results>');
    }
  }
  lines.push('</sparql>');
  return `${lines.join('\n')}\n`;
}

function csvField(value: string): string {
  if (!/["\r\n,]/.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

function termToCsv(term: RdfTerm): string {
  if (term.kind === 'iri') return term.iri;
  if (term.kind === 'bnode') return `_:${term.label}`;
  return term.value;
}

/**
 * Serialize a SELECT result as SPARQL Results CSV: a header line without
 * question marks, one CRLF-terminated line per solution, unbound cells empty
 * and lossy term text (IRI, lexical literal value or `_:label`) quoted per
 * RFC 4180 when needed.
 */
export function formatSparqlResultsCsv(result: SparqlSelectResult): string {
  const lines = [result.variables.join(',')];
  for (const row of result.rows) {
    lines.push(
      result.variables
        .map((_, index) => {
          const term = row[index];
          return term === undefined ? '' : csvField(termToCsv(term));
        })
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Serialize a SELECT result as a SPARQL 1.1 Query Results TSV table: a
 * `?var` header line followed by one line per solution, with unbound cells
 * left empty and terms written in N-Triples lexical form.
 */
export function formatSparqlResultsTsv(result: SparqlSelectResult): string {
  const lines = [result.variables.map((name) => `?${name}`).join('\t')];
  for (const row of result.rows) {
    const cells = result.variables.map((_, index) => {
      const term = row[index];
      return term === undefined ? '' : serializeTerm(term);
    });
    lines.push(cells.join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

const RDF_NAMESPACE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const KNOWN_XML_PREFIXES: ReadonlyMap<string, string> = new Map([
  [RDF_NAMESPACE, 'rdf'],
  ['http://www.w3.org/2000/01/rdf-schema#', 'rdfs'],
  ['http://www.w3.org/2001/XMLSchema#', 'xsd'],
  ['http://www.w3.org/2002/07/owl#', 'owl'],
  ['http://www.w3.org/ns/sparql-service-description#', 'sd'],
  ['http://rdfs.org/ns/void#', 'void'],
]);
const XML_NCNAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function splitQName(iri: string): { readonly namespace: string; readonly local: string } | null {
  for (let index = 1; index < iri.length; index += 1) {
    const local = iri.slice(index);
    if (XML_NCNAME_PATTERN.test(local)) return { namespace: iri.slice(0, index), local };
  }
  return null;
}

function rdfXmlNodeIds(triples: readonly RdfTriple[]): ReadonlyMap<string, string> {
  const labels = new Set<string>();
  for (const triple of triples) {
    if (triple.subject.kind === 'bnode') labels.add(triple.subject.label);
    if (triple.object.kind === 'bnode') labels.add(triple.object.label);
  }
  const sorted = [...labels].sort((left, right) => (left < right ? -1 : 1));
  const ids = new Map<string, string>();
  const used = new Set<string>();
  for (const label of sorted) {
    if (XML_NCNAME_PATTERN.test(label) && !used.has(label)) {
      ids.set(label, label);
      used.add(label);
    }
  }
  let next = 0;
  for (const label of sorted) {
    if (ids.has(label)) continue;
    let candidate = `nb${next}`;
    next += 1;
    while (used.has(candidate)) {
      candidate = `nb${next}`;
      next += 1;
    }
    ids.set(label, candidate);
    used.add(candidate);
  }
  return ids;
}

interface SortedTripleEntry {
  readonly key: string;
  readonly triple: RdfTriple;
}

function sortedTripleEntries(triples: readonly RdfTriple[]): readonly SortedTripleEntry[] {
  const unique = new Map<string, RdfTriple>();
  for (const triple of triples) {
    const key = serializeTriple(triple).join(' ');
    if (!unique.has(key)) unique.set(key, triple);
  }
  return [...unique.entries()]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([key, triple]) => ({ key, triple }));
}

/**
 * Serialize an RDF graph as deterministic RDF/XML: subjects become
 * rdf:Description node elements, predicates become QName property elements
 * with namespace declarations, IRIs and blank nodes use rdf:resource and
 * rdf:nodeID, and literals carry xml:lang or rdf:datatype. Labels that are not
 * valid XML NCNames are relabeled consistently; a predicate that cannot be
 * split into a namespace and NCName is refused with SPARQL_NOT_ACCEPTABLE.
 */
export function formatRdfXmlGraph(triples: readonly RdfTriple[]): string {
  const entries = sortedTripleEntries(triples);
  const nodeIds = rdfXmlNodeIds(triples);
  const items: { readonly triple: RdfTriple; readonly namespace: string; readonly local: string }[] = [];
  for (const entry of entries) {
    const qname = splitQName(entry.triple.predicate);
    if (qname === null) {
      throw new NovaError(
        'SPARQL_NOT_ACCEPTABLE',
        `RDF/XML cannot represent predicate ${entry.triple.predicate} as an XML QName`,
        { mediaType: RDF_XML_MEDIA_TYPE, predicate: entry.triple.predicate },
      );
    }
    items.push({ triple: entry.triple, namespace: qname.namespace, local: qname.local });
  }
  const usedNamespaces = [...new Set(items.map((item) => item.namespace))];
  const prefixes = new Map<string, string>();
  const unknown = usedNamespaces
    .filter((namespace) => !KNOWN_XML_PREFIXES.has(namespace))
    .sort((left, right) => (left < right ? -1 : 1));
  unknown.forEach((namespace, index) => prefixes.set(namespace, `ns${index + 1}`));
  for (const [namespace, prefix] of KNOWN_XML_PREFIXES) prefixes.set(namespace, prefix);
  const declared = usedNamespaces
    .filter((namespace) => namespace !== RDF_NAMESPACE)
    .map((namespace) => ({ namespace, prefix: prefixes.get(namespace)! }));
  const lines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}"${declared
      .map(({ namespace, prefix }) => ` xmlns:${prefix}="${escapeXmlAttribute(namespace)}"`)
      .join('')}>`,
  ];
  let currentSubject: string | null = null;
  for (const item of items) {
    const subject = item.triple.subject;
    const subjectKey = serializeTerm(subject);
    if (subjectKey !== currentSubject) {
      if (currentSubject !== null) lines.push('  </rdf:Description>');
      currentSubject = subjectKey;
      const subjectAttribute =
        subject.kind === 'iri'
          ? `rdf:about="${escapeXmlAttribute(subject.iri)}"`
          : `rdf:nodeID="${escapeXmlAttribute(nodeIds.get(subject.label)!)}"`;
      lines.push(`  <rdf:Description ${subjectAttribute}>`);
    }
    const element = `${prefixes.get(item.namespace)!}:${item.local}`;
    const object = item.triple.object;
    if (object.kind === 'iri') {
      lines.push(`    <${element} rdf:resource="${escapeXmlAttribute(object.iri)}"/>`);
    } else if (object.kind === 'bnode') {
      lines.push(`    <${element} rdf:nodeID="${escapeXmlAttribute(nodeIds.get(object.label)!)}"/>`);
    } else {
      const attributes =
        object.language !== null
          ? ` xml:lang="${escapeXmlAttribute(object.language)}"`
          : object.datatype !== null
            ? ` rdf:datatype="${escapeXmlAttribute(object.datatype)}"`
            : '';
      lines.push(`    <${element}${attributes}>${escapeXmlText(object.value)}</${element}>`);
    }
  }
  if (currentSubject !== null) lines.push('  </rdf:Description>');
  lines.push('</rdf:RDF>');
  return `${lines.join('\n')}\n`;
}

function graphTripleLines(triples: readonly RdfTriple[]): string[] {
  return sortedTripleEntries(triples).map((entry) => `${entry.key} .`);
}

/**
 * Serialize an RDF dataset as deterministic N-Quads: default-graph triples
 * carry no graph label, named-graph triples append the graph IRI, duplicate
 * quads are collapsed and lines are sorted lexicographically.
 */
export function formatNQuadsDataset(dataset: RdfDataset): string {
  const lines = new Set<string>();
  for (const line of graphTripleLines(dataset.defaultGraph)) lines.add(line);
  for (const [graph, triples] of dataset.namedGraphs) {
    const graphTerm = serializeTerm({ kind: 'iri', iri: graph });
    for (const entry of sortedTripleEntries(triples)) lines.add(`${entry.key} ${graphTerm} .`);
  }
  const sorted = [...lines].sort((left, right) => (left < right ? -1 : 1));
  return sorted.length === 0 ? '' : `${sorted.join('\n')}\n`;
}

/**
 * Serialize an RDF dataset as deterministic TriG: default-graph triples first,
 * then one named graph block per sorted graph IRI with N-Triples statements
 * indented inside braces.
 */
export function formatTrigDataset(dataset: RdfDataset): string {
  const blocks: string[] = [];
  const defaultLines = graphTripleLines(dataset.defaultGraph);
  if (defaultLines.length > 0) blocks.push(defaultLines.join('\n'));
  const graphs = [...dataset.namedGraphs.entries()].sort(([left], [right]) =>
    left < right ? -1 : 1,
  );
  for (const [graph, triples] of graphs) {
    const header = `${serializeTerm({ kind: 'iri', iri: graph })} {`;
    const inner = graphTripleLines(triples)
      .map((line) => `  ${line}`)
      .join('\n');
    blocks.push(inner.length === 0 ? `${header}\n}` : `${header}\n${inner}\n}`);
  }
  return blocks.length === 0 ? '' : `${blocks.join('\n')}\n`;
}

/**
 * Serialize an RDF graph as deterministic N-Triples: duplicate triples are
 * collapsed and lines are sorted lexicographically. The output is also valid
 * Turtle because N-Triples is a subset of Turtle.
 */
export function formatNTriplesGraph(triples: readonly RdfTriple[]): string {
  const lines = graphTripleLines(triples);
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}
