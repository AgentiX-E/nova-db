import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  RDF_NQUADS_MEDIA_TYPE,
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  SPARQL_RESULTS_CSV_MEDIA_TYPE,
  SPARQL_RESULTS_JSON_MEDIA_TYPE,
  SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE,
  SPARQL_RESULTS_TSV_MEDIA_TYPE,
  SPARQL_RESULTS_XML_MEDIA_TYPE,
  formatNQuadsDataset,
  formatNTriplesGraph,
  formatRdfXmlGraph,
  formatSparqlResultsCsv,
  formatSparqlResultsJson,
  formatSparqlResultsTsv,
  formatSparqlResultsXml,
  formatTrigDataset,
  type RdfBnode,
  type RdfDataset,
  type RdfIri,
  type RdfLiteral,
  type RdfTriple,
  type SparqlDatasetSelection,
  type SparqlResult,
  type SparqlResultsFormat,
} from '../ontology/index.ts';

/** Route name echoed in the x-novadb-route header of SPARQL protocol responses. */
export const SPARQL_PROTOCOL_ROUTE = 'novadb/sparql';
/** Header identifying the product route that served a SPARQL protocol request. */
export const SPARQL_PROTOCOL_ROUTE_HEADER = 'x-novadb-route';

const SPARQL_QUERY_MEDIA_TYPE = 'application/sparql-query';
const SPARQL_UPDATE_MEDIA_TYPE = 'application/sparql-update';
const FORM_MEDIA_TYPE = 'application/x-www-form-urlencoded';

const SPARQL_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'query',
  'update',
  'default-graph-uri',
  'named-graph-uri',
]);
const DATASET_PARAMS: ReadonlySet<string> = new Set(['default-graph-uri', 'named-graph-uri']);
const GRAPH_STORE_PARAMS: ReadonlySet<string> = new Set(['default', 'graph']);
const ABSOLUTE_IRI_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"]*$/;

const MEDIA_RANGE_TOKEN_PATTERN = /^(?:\*|[a-z0-9!#$&^_.+-]+)$/;
const QUALITY_PATTERN = /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/;

interface MediaChoice {
  readonly mediaType: string;
  readonly format: string;
}

interface MediaRange {
  readonly type: string;
  readonly subtype: string;
  readonly quality: number;
  readonly order: number;
}

interface MatchScore {
  readonly quality: number;
  readonly specificity: number;
  readonly order: number;
}

const SELECT_CANDIDATES: readonly MediaChoice[] = [
  { mediaType: SPARQL_RESULTS_JSON_MEDIA_TYPE, format: 'json' },
  { mediaType: SPARQL_RESULTS_XML_MEDIA_TYPE, format: 'xml' },
  { mediaType: SPARQL_RESULTS_TSV_MEDIA_TYPE, format: 'tsv' },
  { mediaType: SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE, format: 'tsv' },
  { mediaType: SPARQL_RESULTS_CSV_MEDIA_TYPE, format: 'csv' },
];
const ASK_CANDIDATES: readonly MediaChoice[] = [
  { mediaType: SPARQL_RESULTS_JSON_MEDIA_TYPE, format: 'json' },
  { mediaType: SPARQL_RESULTS_XML_MEDIA_TYPE, format: 'xml' },
];
const GRAPH_CANDIDATES: readonly MediaChoice[] = [
  { mediaType: RDF_NTRIPLES_MEDIA_TYPE, format: 'ntriples' },
  { mediaType: RDF_TURTLE_MEDIA_TYPE, format: 'turtle' },
  { mediaType: RDF_XML_MEDIA_TYPE, format: 'rdfxml' },
];
const SERVICE_DESCRIPTION_CANDIDATES: readonly MediaChoice[] = [
  { mediaType: RDF_TURTLE_MEDIA_TYPE, format: 'turtle' },
  { mediaType: RDF_NTRIPLES_MEDIA_TYPE, format: 'ntriples' },
  { mediaType: RDF_XML_MEDIA_TYPE, format: 'rdfxml' },
];
const DATASET_CANDIDATES: readonly MediaChoice[] = [
  { mediaType: RDF_NQUADS_MEDIA_TYPE, format: 'nquads' },
  { mediaType: RDF_TRIG_MEDIA_TYPE, format: 'trig' },
];

/** Rendered SPARQL protocol response: media type, headers and exact body text. */
export interface SparqlProtocolResponse {
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** True when the pathname belongs to the SPARQL 1.1 Protocol surface. */
export function isSparqlProtocolPath(pathname: string): boolean {
  return pathname === '/sparql' || pathname.startsWith('/sparql/');
}

function parseMediaRanges(header: string): MediaRange[] {
  const ranges: MediaRange[] = [];
  header.split(',').forEach((part, order) => {
    const pieces = part.split(';');
    const range = pieces[0]!.trim().toLowerCase();
    const slash = range.indexOf('/');
    if (slash <= 0 || slash === range.length - 1) return;
    const type = range.slice(0, slash);
    const subtype = range.slice(slash + 1);
    if (!MEDIA_RANGE_TOKEN_PATTERN.test(type) || !MEDIA_RANGE_TOKEN_PATTERN.test(subtype)) return;
    let quality = 1;
    for (const param of pieces.slice(1)) {
      const equals = param.indexOf('=');
      if (equals < 0) continue;
      if (param.slice(0, equals).trim().toLowerCase() !== 'q') continue;
      const raw = param.slice(equals + 1).trim();
      if (!QUALITY_PATTERN.test(raw)) return;
      quality = Number(raw);
    }
    ranges.push({ type, subtype, quality, order });
  });
  return ranges;
}

function matchScore(ranges: readonly MediaRange[], mediaType: string): MatchScore | null {
  const separator = mediaType.indexOf('/');
  const type = mediaType.slice(0, separator);
  const subtype = mediaType.slice(separator + 1);
  let best: MatchScore | null = null;
  for (const range of ranges) {
    let specificity: number;
    if (range.type === '*' && range.subtype === '*') specificity = 0;
    else if (range.type === type && range.subtype === '*') specificity = 1;
    else if (range.type === type && range.subtype === subtype) specificity = 2;
    else continue;
    const score: MatchScore = { quality: range.quality, specificity, order: range.order };
    if (best === null || specificity > best.specificity) best = score;
    else if (
      specificity === best.specificity &&
      (score.quality > best.quality ||
        (score.quality === best.quality && score.order < best.order))
    ) {
      best = score;
    }
  }
  return best;
}

function isBetterScore(candidate: MatchScore, current: MatchScore): boolean {
  if (candidate.quality !== current.quality) return candidate.quality > current.quality;
  if (candidate.specificity !== current.specificity) {
    return candidate.specificity > current.specificity;
  }
  return candidate.order < current.order;
}

function chooseMedia(
  accept: string | undefined,
  candidates: readonly MediaChoice[],
): MediaChoice {
  if (accept === undefined || accept.trim().length === 0) return candidates[0]!;
  const ranges = parseMediaRanges(accept);
  let bestChoice: MediaChoice | null = null;
  let bestScore: MatchScore | null = null;
  for (const candidate of candidates) {
    const score = matchScore(ranges, candidate.mediaType);
    if (score === null || score.quality === 0) continue;
    if (bestScore === null || isBetterScore(score, bestScore)) {
      bestChoice = candidate;
      bestScore = score;
    }
  }
  if (bestChoice === null) {
    throw new NovaError(
      'SPARQL_NOT_ACCEPTABLE',
      'no acceptable representation matches the Accept header',
      { accept, supported: candidates.map((candidate) => candidate.mediaType) },
    );
  }
  return bestChoice;
}

function response(contentType: string, body: string): SparqlProtocolResponse {
  return {
    contentType: `${contentType}; charset=utf-8`,
    headers: {
      [SPARQL_PROTOCOL_ROUTE_HEADER]: SPARQL_PROTOCOL_ROUTE,
      vary: 'accept',
    },
    body,
  };
}

/**
 * Negotiate and render a SPARQL query result: SELECT answers JSON, XML, TSV
 * or CSV, ASK answers JSON or XML, and CONSTRUCT/DESCRIBE answers N-Triples,
 * Turtle or RDF/XML.
 */
export function renderSparqlResult(
  result: SparqlResult,
  accept: string | undefined,
): SparqlProtocolResponse {
  if (result.kind === 'graph') {
    const choice = chooseMedia(accept, GRAPH_CANDIDATES);
    return response(
      choice.mediaType,
      choice.format === 'rdfxml'
        ? formatRdfXmlGraph(result.triples)
        : formatNTriplesGraph(result.triples),
    );
  }
  if (result.kind === 'ask') {
    const choice = chooseMedia(accept, ASK_CANDIDATES);
    const body =
      choice.format === 'xml'
        ? formatSparqlResultsXml(result)
        : formatSparqlResultsJson(result);
    return response(choice.mediaType, body);
  }
  const choice = chooseMedia(accept, SELECT_CANDIDATES);
  const format: SparqlResultsFormat = choice.format as SparqlResultsFormat;
  const body =
    format === 'xml'
      ? formatSparqlResultsXml(result)
      : format === 'tsv'
        ? formatSparqlResultsTsv(result)
        : format === 'csv'
          ? formatSparqlResultsCsv(result)
          : formatSparqlResultsJson(result);
  return response(choice.mediaType, body);
}

/** Negotiate and render a Graph Store GET payload as N-Triples, Turtle or RDF/XML. */
export function renderGraphStoreGraph(
  triples: readonly RdfTriple[],
  accept: string | undefined,
): SparqlProtocolResponse {
  const choice = chooseMedia(accept, GRAPH_CANDIDATES);
  return response(
    choice.mediaType,
    choice.format === 'rdfxml' ? formatRdfXmlGraph(triples) : formatNTriplesGraph(triples),
  );
}

/** Negotiate and render a tenant RDF dataset as N-Quads or TriG. */
export function renderRdfDataset(
  dataset: RdfDataset,
  accept: string | undefined,
): SparqlProtocolResponse {
  const choice = chooseMedia(accept, DATASET_CANDIDATES);
  return response(
    choice.mediaType,
    choice.format === 'trig' ? formatTrigDataset(dataset) : formatNQuadsDataset(dataset),
  );
}

function rejectSparqlWrite(
  channel: string,
  details: Readonly<Record<string, unknown>>,
): never {
  throw new NovaError(
    'WRITE_STATEMENT_REJECTED',
    'SPARQL Update is refused; mutate items through the item API',
    { protocol: 'sparql', channel, ...details },
  );
}

function nonEmptyQuery(text: string, source: string): string {
  if (text.trim().length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', `SPARQL query from ${source} must not be empty`);
  }
  return text;
}

function mediaTypeOf(contentType: string | undefined): string {
  if (contentType === undefined) return '';
  return contentType.split(';')[0]!.trim().toLowerCase();
}

/** Resolved SPARQL Protocol query: text plus optional protocol dataset selection. */
export interface ResolvedSparqlQuery {
  readonly text: string;
  readonly dataset: SparqlDatasetSelection | null;
}

/** Inputs needed to resolve a SPARQL Protocol query or update request. */
export interface SparqlProtocolRequest {
  readonly method: string;
  readonly url: URL;
  readonly contentType: string | undefined;
  readonly body: unknown;
}

function datasetValues(name: string, values: readonly string[]): string[] {
  for (const value of values) {
    if (!ABSOLUTE_IRI_PATTERN.test(value)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `SPARQL Protocol parameter ${name} must be an absolute IRI`,
        { parameter: name },
      );
    }
  }
  return [...values];
}

function datasetSelection(
  defaultGraphs: readonly string[],
  namedGraphs: readonly string[],
): SparqlDatasetSelection | null {
  if (defaultGraphs.length === 0 && namedGraphs.length === 0) return null;
  return { defaultGraphUris: defaultGraphs, namedGraphUris: namedGraphs };
}

function formDatasetValues(name: string, raw: unknown): string[] {
  if (raw === undefined) return [];
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw) && raw.every((entry) => typeof entry === 'string')) {
    return raw as string[];
  }
  throw new NovaError('E_VALIDATION_FAILED', `form field ${name} must be a string`);
}

/**
 * Resolve the SPARQL query text and optional dataset selection of a GET, HEAD
 * or POST protocol request. Update requests are refused with
 * WRITE_STATEMENT_REJECTED on every channel: application/sparql-update
 * bodies, form update fields and update query parameters. Dataset parameters
 * are accepted on GET, on direct POST via the query string and on form POST
 * via form fields; they replace the dataset named by FROM clauses.
 */
export function resolveSparqlQueryRequest(request: SparqlProtocolRequest): ResolvedSparqlQuery {
  for (const name of request.url.searchParams.keys()) {
    if (!SPARQL_QUERY_PARAMS.has(name)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  if (request.url.searchParams.has('update')) {
    rejectSparqlWrite('update-parameter', { method: request.method });
  }
  const urlDefaults = datasetValues(
    'default-graph-uri',
    request.url.searchParams.getAll('default-graph-uri'),
  );
  const urlNamed = datasetValues(
    'named-graph-uri',
    request.url.searchParams.getAll('named-graph-uri'),
  );
  if (request.method === 'GET' || request.method === 'HEAD') {
    const query = request.url.searchParams.get('query');
    if (query === null) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL Protocol query parameter is required');
    }
    return {
      text: nonEmptyQuery(query, 'query parameter'),
      dataset: datasetSelection(urlDefaults, urlNamed),
    };
  }
  if (request.url.searchParams.has('query')) {
    throw new NovaError('E_VALIDATION_FAILED', 'POST requests must carry the query in the request body');
  }
  const mediaType = mediaTypeOf(request.contentType);
  if (mediaType === SPARQL_QUERY_MEDIA_TYPE) {
    if (!(request.body instanceof Buffer)) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL query body is required');
    }
    return {
      text: nonEmptyQuery(request.body.toString('utf8'), 'application/sparql-query body'),
      dataset: datasetSelection(urlDefaults, urlNamed),
    };
  }
  if (mediaType === SPARQL_UPDATE_MEDIA_TYPE) {
    rejectSparqlWrite('update-body', { contentType: mediaType });
  }
  if (mediaType === FORM_MEDIA_TYPE) {
    if (urlDefaults.length > 0 || urlNamed.length > 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'SPARQL form requests must carry dataset parameters in the form body',
      );
    }
    if (!isPlainObject(request.body)) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL form body is required');
    }
    for (const name of Object.keys(request.body)) {
      if (name === 'query' || name === 'update' || DATASET_PARAMS.has(name)) continue;
      throw new NovaError('E_VALIDATION_FAILED', `form field ${name} is not supported here`);
    }
    if (Object.prototype.hasOwnProperty.call(request.body, 'update')) {
      rejectSparqlWrite('update-form', {});
    }
    const formDefaults = datasetValues(
      'default-graph-uri',
      formDatasetValues('default-graph-uri', request.body['default-graph-uri']),
    );
    const formNamed = datasetValues(
      'named-graph-uri',
      formDatasetValues('named-graph-uri', request.body['named-graph-uri']),
    );
    const query = request.body['query'];
    if (typeof query !== 'string') {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL form field query is required');
    }
    return {
      text: nonEmptyQuery(query, 'query form field'),
      dataset: datasetSelection(formDefaults, formNamed),
    };
  }
  throw new NovaError(
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    'SPARQL Protocol request media type is not supported',
    {
      contentType: request.contentType ?? null,
      supported: [SPARQL_QUERY_MEDIA_TYPE, FORM_MEDIA_TYPE, SPARQL_UPDATE_MEDIA_TYPE],
    },
  );
}

/**
 * Resolve the Graph Store target of a request: null for the default graph,
 * otherwise the absolute IRI of the selected named graph.
 */
export function resolveGraphStoreTarget(url: URL): string | null {
  for (const name of url.searchParams.keys()) {
    if (!GRAPH_STORE_PARAMS.has(name)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  const hasDefault = url.searchParams.has('default');
  const hasGraph = url.searchParams.has('graph');
  if (hasDefault === hasGraph) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'Graph Store requests require exactly one of ?default or ?graph=<iri>',
    );
  }
  if (hasDefault) return null;
  const graph = url.searchParams.get('graph')!;
  if (!ABSOLUTE_IRI_PATTERN.test(graph)) {
    throw new NovaError('E_VALIDATION_FAILED', 'Graph Store graph parameter must be an absolute IRI');
  }
  return graph;
}

/** Refuse every Graph Store write method by name without touching engine state. */
export function rejectGraphStoreWrite(method: string): never {
  throw new NovaError(
    'WRITE_STATEMENT_REJECTED',
    'Graph Store writes are refused; mutate items through the item API',
    { protocol: 'graph-store', method },
  );
}

const SD_NAMESPACE = 'http://www.w3.org/ns/sparql-service-description#';
const RDF_TYPE_IRI = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const VOID_TRIPLES_IRI = 'http://rdfs.org/ns/void#triples';
const FORMATS_NAMESPACE = 'http://www.w3.org/ns/formats/';
const XSD_INTEGER_IRI = 'http://www.w3.org/2001/XMLSchema#integer';
const RESULT_FORMAT_NAMES = [
  'SPARQL_Results_JSON',
  'SPARQL_Results_XML',
  'SPARQL_Results_TSV',
  'SPARQL_Results_CSV',
  'RDF_XML',
  'Turtle',
  'N-Triples',
] as const;
const INPUT_FORMAT_NAMES = ['Turtle', 'TriG', 'RDF_XML', 'N-Triples', 'N-Quads'] as const;

/** Inputs describing a tenant dataset in a SPARQL Service Description document. */
export interface SparqlServiceDescriptor {
  readonly endpoint: string;
  readonly defaultTriples: number;
  readonly namedGraphs: readonly { readonly iri: string; readonly triples: number }[];
}

function iriNode(iri: string): RdfIri {
  return { kind: 'iri', iri };
}

function bnodeNode(label: string): RdfBnode {
  return { kind: 'bnode', label };
}

function countLiteral(value: number): RdfLiteral {
  return { kind: 'literal', value: String(value), datatype: XSD_INTEGER_IRI, language: null };
}

/**
 * Build the sd:Service description graph for one tenant: supported language
 * and formats, federated query feature, dataset default graph and named graph
 * triple counts.
 */
export function describeSparqlService(descriptor: SparqlServiceDescriptor): readonly RdfTriple[] {
  const service = bnodeNode('service');
  const dataset = bnodeNode('dataset');
  const defaultGraph = bnodeNode('defaultGraph');
  const triples: RdfTriple[] = [
    { subject: service, predicate: RDF_TYPE_IRI, object: iriNode(`${SD_NAMESPACE}Service`) },
    { subject: service, predicate: `${SD_NAMESPACE}endpoint`, object: iriNode(descriptor.endpoint) },
    {
      subject: service,
      predicate: `${SD_NAMESPACE}supportedLanguage`,
      object: iriNode(`${SD_NAMESPACE}SPARQL11Query`),
    },
    {
      subject: service,
      predicate: `${SD_NAMESPACE}feature`,
      object: iriNode(`${SD_NAMESPACE}BasicFederatedQuery`),
    },
  ];
  for (const name of RESULT_FORMAT_NAMES) {
    triples.push({
      subject: service,
      predicate: `${SD_NAMESPACE}resultFormat`,
      object: iriNode(`${FORMATS_NAMESPACE}${name}`),
    });
  }
  for (const name of INPUT_FORMAT_NAMES) {
    triples.push({
      subject: service,
      predicate: `${SD_NAMESPACE}inputFormat`,
      object: iriNode(`${FORMATS_NAMESPACE}${name}`),
    });
  }
  triples.push(
    { subject: service, predicate: `${SD_NAMESPACE}defaultDataset`, object: dataset },
    { subject: dataset, predicate: RDF_TYPE_IRI, object: iriNode(`${SD_NAMESPACE}Dataset`) },
    { subject: dataset, predicate: `${SD_NAMESPACE}defaultGraph`, object: defaultGraph },
    { subject: defaultGraph, predicate: RDF_TYPE_IRI, object: iriNode(`${SD_NAMESPACE}Graph`) },
    {
      subject: defaultGraph,
      predicate: VOID_TRIPLES_IRI,
      object: countLiteral(descriptor.defaultTriples),
    },
  );
  descriptor.namedGraphs.forEach((graph, index) => {
    const namedGraph = bnodeNode(`namedGraph${index}`);
    const graphNode = bnodeNode(`graph${index}`);
    triples.push(
      { subject: dataset, predicate: `${SD_NAMESPACE}namedGraph`, object: namedGraph },
      {
        subject: namedGraph,
        predicate: RDF_TYPE_IRI,
        object: iriNode(`${SD_NAMESPACE}NamedGraph`),
      },
      { subject: namedGraph, predicate: `${SD_NAMESPACE}name`, object: iriNode(graph.iri) },
      { subject: namedGraph, predicate: `${SD_NAMESPACE}graph`, object: graphNode },
      { subject: graphNode, predicate: RDF_TYPE_IRI, object: iriNode(`${SD_NAMESPACE}Graph`) },
      { subject: graphNode, predicate: VOID_TRIPLES_IRI, object: countLiteral(graph.triples) },
    );
  });
  return triples;
}

/** Negotiate and render a Service Description graph as Turtle, N-Triples or RDF/XML. */
export function renderSparqlServiceDescription(
  descriptor: SparqlServiceDescriptor,
  accept: string | undefined,
): SparqlProtocolResponse {
  const choice = chooseMedia(accept, SERVICE_DESCRIPTION_CANDIDATES);
  const triples = describeSparqlService(descriptor);
  return response(
    choice.mediaType,
    choice.format === 'rdfxml' ? formatRdfXmlGraph(triples) : formatNTriplesGraph(triples),
  );
}
