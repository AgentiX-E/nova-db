import {
  serializeTerm,
  serializeTriple,
  type RdfTerm,
  type RdfTriple,
} from '../semantics/ontology.ts';
import type { SparqlAskResult, SparqlSelectResult } from './sparql.ts';

/** SPARQL 1.1 Query Results JSON media type. */
export const SPARQL_RESULTS_JSON_MEDIA_TYPE = 'application/sparql-results+json';
/** SPARQL 1.1 Query Results TSV media type. */
export const SPARQL_RESULTS_TSV_MEDIA_TYPE = 'application/sparql-results+tsv';
/** Legacy TSV media type still accepted by SPARQL 1.1 Protocol clients. */
export const SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE = 'text/tab-separated-values';
/** RDF N-Triples media type for graph results and Graph Store payloads. */
export const RDF_NTRIPLES_MEDIA_TYPE = 'application/n-triples';
/** RDF Turtle media type for graph results (N-Triples is a Turtle subset). */
export const RDF_TURTLE_MEDIA_TYPE = 'text/turtle';

/** Serialization format selected for a solutions result. */
export type SparqlResultsFormat = 'json' | 'tsv';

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

/**
 * Serialize an RDF graph as deterministic N-Triples: duplicate triples are
 * collapsed and lines are sorted lexicographically. The output is also valid
 * Turtle because N-Triples is a subset of Turtle.
 */
export function formatNTriplesGraph(triples: readonly RdfTriple[]): string {
  const lines = new Set<string>();
  for (const triple of triples) {
    lines.add(`${serializeTriple(triple).join(' ')} .`);
  }
  const sorted = [...lines].sort((left, right) => (left < right ? -1 : 1));
  return sorted.length === 0 ? '' : `${sorted.join('\n')}\n`;
}
