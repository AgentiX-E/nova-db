import type { QueryEntailmentRegime } from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  RDF_NQUADS_MEDIA_TYPE,
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  SPARQL_ENTAILMENT_REGIMES,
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
  NQuadsStreamParser,
  NTriplesStreamParser,
  parseRdfDocument,
  RdfXmlStreamParser,
  parseTurtle,
  TrigStreamParser,
  TurtleStreamParser,
  type RdfBnode,
  type RdfDataset,
  type RdfDocumentPayload,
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
  'entailment',
]);
const DATASET_PARAMS: ReadonlySet<string> = new Set(['default-graph-uri', 'named-graph-uri']);
const USING_PARAMS: ReadonlySet<string> = new Set(['using-graph-uri', 'using-named-graph-uri']);
const SPARQL_UPDATE_PARAMS: ReadonlySet<string> = new Set([...USING_PARAMS, 'entailment']);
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

function nonEmptyUpdate(text: string, source: string): string {
  if (text.trim().length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', `SPARQL update from ${source} must not be empty`);
  }
  return text;
}

function mediaTypeOf(contentType: string | undefined): string {
  if (contentType === undefined) return '';
  return contentType.split(';')[0]!.trim().toLowerCase();
}

/** Resolved SPARQL Protocol query: text plus optional dataset and entailment. */
export interface ResolvedSparqlQuery {
  readonly text: string;
  readonly dataset: SparqlDatasetSelection | null;
  readonly entailment?: QueryEntailmentRegime;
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

function entailmentValue(raw: string): QueryEntailmentRegime {
  if (!(SPARQL_ENTAILMENT_REGIMES as readonly string[]).includes(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `entailment must be one of ${SPARQL_ENTAILMENT_REGIMES.join(', ')}`,
      { parameter: 'entailment' },
    );
  }
  return raw as QueryEntailmentRegime;
}

function urlEntailment(params: URLSearchParams): QueryEntailmentRegime | undefined {
  const values = params.getAll('entailment');
  if (values.length === 0) return undefined;
  if (values.length > 1) {
    throw new NovaError('E_VALIDATION_FAILED', 'entailment must be supplied at most once', {
      parameter: 'entailment',
    });
  }
  return entailmentValue(values[0]!);
}

function formEntailment(raw: unknown): QueryEntailmentRegime | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new NovaError('E_VALIDATION_FAILED', 'form field entailment must be a string', {
      parameter: 'entailment',
    });
  }
  return entailmentValue(raw);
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
  const urlEntailmentRegime = urlEntailment(request.url.searchParams);
  if (request.method === 'GET' || request.method === 'HEAD') {
    const query = request.url.searchParams.get('query');
    if (query === null) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL Protocol query parameter is required');
    }
    return {
      text: nonEmptyQuery(query, 'query parameter'),
      dataset: datasetSelection(urlDefaults, urlNamed),
      ...(urlEntailmentRegime === undefined ? {} : { entailment: urlEntailmentRegime }),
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
      ...(urlEntailmentRegime === undefined ? {} : { entailment: urlEntailmentRegime }),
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
    if (urlEntailmentRegime !== undefined) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'SPARQL form requests must carry entailment in the form body',
        { parameter: 'entailment' },
      );
    }
    if (!isPlainObject(request.body)) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL form body is required');
    }
    for (const name of Object.keys(request.body)) {
      if (
        name === 'query' ||
        name === 'update' ||
        name === 'entailment' ||
        DATASET_PARAMS.has(name)
      ) {
        continue;
      }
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
    const formEntailmentRegime = formEntailment(request.body['entailment']);
    return {
      text: nonEmptyQuery(query, 'query form field'),
      dataset: datasetSelection(formDefaults, formNamed),
      ...(formEntailmentRegime === undefined ? {} : { entailment: formEntailmentRegime }),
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

/** Resolved SPARQL Protocol update request: update text plus optional USING dataset. */
export interface ResolvedSparqlUpdate {
  readonly text: string;
  readonly using: SparqlDatasetSelection | null;
  readonly entailment?: QueryEntailmentRegime;
}

/**
 * Classify a SPARQL Protocol request as a read-only query or a SPARQL Update.
 * Only POST requests carrying application/sparql-update or a form body with an
 * `update` field are update requests.
 */
export function sparqlProtocolOperation(request: SparqlProtocolRequest): 'query' | 'update' {
  if (request.method !== 'POST') return 'query';
  const mediaType = mediaTypeOf(request.contentType);
  if (mediaType === SPARQL_UPDATE_MEDIA_TYPE) return 'update';
  if (
    mediaType === FORM_MEDIA_TYPE &&
    isPlainObject(request.body) &&
    Object.prototype.hasOwnProperty.call(request.body, 'update')
  ) {
    return 'update';
  }
  return 'query';
}

/**
 * Resolve a SPARQL Protocol update request: POST with application/sparql-update
 * or a urlencoded form update field, with optional using-graph-uri and
 * using-named-graph-uri parameters that select the WHERE dataset.
 */
export function resolveSparqlUpdateRequest(request: SparqlProtocolRequest): ResolvedSparqlUpdate {
  if (request.method !== 'POST') {
    throw new NovaError(
      'E_METHOD_NOT_ALLOWED',
      `${request.method} is not allowed for SPARQL Update`,
      { allowed: ['POST'] },
    );
  }
  for (const name of request.url.searchParams.keys()) {
    if (!SPARQL_UPDATE_PARAMS.has(name)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  const urlUsing = datasetValues(
    'using-graph-uri',
    request.url.searchParams.getAll('using-graph-uri'),
  );
  const urlUsingNamed = datasetValues(
    'using-named-graph-uri',
    request.url.searchParams.getAll('using-named-graph-uri'),
  );
  const urlEntailmentRegime = urlEntailment(request.url.searchParams);
  const mediaType = mediaTypeOf(request.contentType);
  if (mediaType === SPARQL_UPDATE_MEDIA_TYPE) {
    if (!(request.body instanceof Buffer)) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL update body is required');
    }
    return {
      text: nonEmptyUpdate(request.body.toString('utf8'), 'application/sparql-update body'),
      using: datasetSelection(urlUsing, urlUsingNamed),
      ...(urlEntailmentRegime === undefined ? {} : { entailment: urlEntailmentRegime }),
    };
  }
  if (mediaType === FORM_MEDIA_TYPE) {
    if (urlUsing.length > 0 || urlUsingNamed.length > 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'SPARQL Update form requests must carry using parameters in the form body',
      );
    }
    if (urlEntailmentRegime !== undefined) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'SPARQL Update form requests must carry entailment in the form body',
        { parameter: 'entailment' },
      );
    }
    if (!isPlainObject(request.body)) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL form body is required');
    }
    for (const name of Object.keys(request.body)) {
      if (name === 'update' || name === 'entailment' || USING_PARAMS.has(name)) continue;
      throw new NovaError('E_VALIDATION_FAILED', `form field ${name} is not supported here`);
    }
    const formUsing = datasetValues(
      'using-graph-uri',
      formDatasetValues('using-graph-uri', request.body['using-graph-uri']),
    );
    const formUsingNamed = datasetValues(
      'using-named-graph-uri',
      formDatasetValues('using-named-graph-uri', request.body['using-named-graph-uri']),
    );
    const update = request.body['update'];
    if (typeof update !== 'string') {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL form field update is required');
    }
    const formEntailmentRegime = formEntailment(request.body['entailment']);
    return {
      text: nonEmptyUpdate(update, 'update form field'),
      using: datasetSelection(formUsing, formUsingNamed),
      ...(formEntailmentRegime === undefined ? {} : { entailment: formEntailmentRegime }),
    };
  }
  throw new NovaError(
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    'SPARQL Update request media type is not supported',
    {
      contentType: request.contentType ?? null,
      supported: [SPARQL_UPDATE_MEDIA_TYPE, FORM_MEDIA_TYPE],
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

/** Media types accepted as a Graph Store request body. */
const GRAPH_STORE_INPUT_TYPES: readonly string[] = [
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  RDF_NQUADS_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
];

/** Graph Store write operation applied to the target graph. */
export type GraphStoreWriteMode = 'replace' | 'merge' | 'delete' | 'insert' | 'remove';

/** Resolved Graph Store write request. */
export interface ResolvedGraphStoreWrite {
  readonly target: string | null;
  readonly mode: GraphStoreWriteMode;
  readonly triples: readonly RdfTriple[];
}

function unsupportedGraphStoreMedia(
  contentType: string | undefined,
  supported: readonly string[],
): never {
  throw new NovaError(
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    'Graph Store request media type is not supported',
    { contentType: contentType ?? null, supported },
  );
}

function graphStoreTargetMismatch(mediaType: string): never {
  throw new NovaError(
    'E_VALIDATION_FAILED',
    'four-tuple Graph Store payload must only describe the target graph',
    { mediaType },
  );
}

function skipGraphStoreSpace(text: string, start: number): number {
  let index = start;
  for (;;) {
    const ch = text[index];
    if (ch === undefined) return index;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      index += 1;
      continue;
    }
    if (ch !== '#') return index;
    while (index < text.length && text[index] !== '\n') index += 1;
  }
}

function matchGraphStoreKeyword(text: string, start: number, word: string): number | null {
  if (text.slice(start, start + word.length).toUpperCase() !== word) return null;
  const next = text[start + word.length];
  if (next !== undefined && /[A-Za-z0-9_]/.test(next)) return null;
  return start + word.length;
}

const PREFIX_LABEL_PATTERN = /^([A-Za-z][A-Za-z0-9_-]*)?:\s*<([^>]*)>/;

function closingGraphStoreBrace(text: string, open: number): number | null {
  let depth = 0;
  let index = open;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '#') {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '<') {
      index += 1;
      while (index < text.length && text[index] !== '>') index += 1;
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const delimiter = text.startsWith(ch.repeat(3), index) ? ch.repeat(3) : ch;
      index += delimiter.length;
      while (index < text.length && !text.startsWith(delimiter, index)) {
        index += text[index] === '\\' ? 2 : 1;
      }
      index += delimiter.length;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return null;
}

function graphStoreBodyText(request: SparqlProtocolRequest): string {
  return request.body instanceof Buffer ? request.body.toString('utf8') : '';
}

/**
 * Parse one Graph Store PATCH payload: optional PREFIX/BASE declarations
 * followed by exactly one INSERT DATA or DELETE DATA block over the target
 * graph. Other SPARQL Update forms are rejected with SPARQL_UPDATE_UNSUPPORTED.
 */
function parseGraphStorePatch(text: string): {
  readonly mode: 'insert' | 'remove';
  readonly triples: readonly RdfTriple[];
} {
  const directives: string[] = [];
  let pos = skipGraphStoreSpace(text, 0);
  for (;;) {
    const prefixAt = matchGraphStoreKeyword(text, pos, 'PREFIX');
    if (prefixAt !== null) {
      const rest = text.slice(skipGraphStoreSpace(text, prefixAt));
      const match = PREFIX_LABEL_PATTERN.exec(rest);
      if (match === null) parseFailureText('prefix declaration');
      directives.push(`@prefix ${match[1] ?? ''}: <${match[2]!}> .`);
      pos = skipGraphStoreSpace(text, skipGraphStoreSpace(text, prefixAt) + match[0].length);
      continue;
    }
    const baseAt = matchGraphStoreKeyword(text, pos, 'BASE');
    if (baseAt === null) break;
    const rest = text.slice(skipGraphStoreSpace(text, baseAt));
    const match = /^<([^>]*)>/.exec(rest);
    if (match === null) parseFailureText('base declaration');
    directives.push(`@base <${match[1]!}> .`);
    pos = skipGraphStoreSpace(text, skipGraphStoreSpace(text, baseAt) + match[0].length);
  }
  const insertAt = matchGraphStoreKeyword(text, pos, 'INSERT');
  const deleteAt = insertAt === null ? matchGraphStoreKeyword(text, pos, 'DELETE') : null;
  if (insertAt === null && deleteAt === null) {
    throw new NovaError(
      'SPARQL_UPDATE_UNSUPPORTED',
      'Graph Store PATCH only supports INSERT DATA and DELETE DATA',
      { update: text.slice(pos, pos + 16) },
    );
  }
  const mode = insertAt === null ? 'remove' : 'insert';
  const dataAt = matchGraphStoreKeyword(
    text,
    skipGraphStoreSpace(text, insertAt ?? deleteAt!),
    'DATA',
  );
  const open = dataAt === null ? -1 : skipGraphStoreSpace(text, dataAt);
  if (open < 0 || text[open] !== '{') {
    throw new NovaError(
      'SPARQL_UPDATE_UNSUPPORTED',
      'Graph Store PATCH only supports INSERT DATA and DELETE DATA',
      { update: mode === 'insert' ? 'INSERT' : 'DELETE' },
    );
  }
  const close = closingGraphStoreBrace(text, open);
  if (close === null) parseFailureText("'}'");
  if (skipGraphStoreSpace(text, close + 1) !== text.length) parseFailureText('end of update');
  const triples = parseTurtle(`${directives.join('\n')}\n${text.slice(open + 1, close)}`);
  if (
    mode === 'remove' &&
    triples.some((triple) => triple.subject.kind === 'bnode' || triple.object.kind === 'bnode')
  ) {
    throw new NovaError('SPARQL_PARSE_ERROR', 'DELETE DATA does not allow blank nodes', {
      reason: 'blank-node',
    });
  }
  return { mode, triples };
}

function parseFailureText(expected: string): never {
  throw new NovaError('SPARQL_PARSE_ERROR', `expected ${expected}`, { expected });
}

/**
 * Pick the target graph out of a dataset payload. A four-tuple document may
 * only describe the target graph: the default graph for a null target, or
 * exactly one named graph whose IRI equals the named target with an empty
 * default graph.
 */
function selectGraphStoreGraph(
  payload: Extract<RdfDocumentPayload, { readonly kind: 'dataset' }>,
  mediaType: string,
  target: string | null,
): readonly RdfTriple[] {
  if (target === null) {
    if (payload.namedGraphs.size > 0) graphStoreTargetMismatch(mediaType);
    return payload.defaultTriples;
  }
  for (const iri of payload.namedGraphs.keys()) {
    if (iri !== target) graphStoreTargetMismatch(mediaType);
  }
  if (payload.defaultTriples.length > 0) graphStoreTargetMismatch(mediaType);
  return payload.namedGraphs.get(target) ?? [];
}

function parseGraphStoreDocument(
  contentType: string | undefined,
  text: string,
  target: string | null,
): readonly RdfTriple[] {
  const mediaType = mediaTypeOf(contentType);
  const parsed = parseRdfDocument(mediaType, text);
  if (parsed.kind === 'unsupported') unsupportedGraphStoreMedia(contentType, GRAPH_STORE_INPUT_TYPES);
  return parsed.kind === 'graph' ? parsed.triples : selectGraphStoreGraph(parsed, mediaType, target);
}

/**
 * Resolve a Graph Store write request into its target graph and edit: PUT
 * replaces the target graph, POST merges triples into it, DELETE removes a
 * named graph or empties the default graph, and PATCH applies INSERT DATA or
 * DELETE DATA to the target graph. Four-tuple payloads (N-Quads/TriG) may only
 * describe the target graph.
 */
export function resolveGraphStoreWrite(request: SparqlProtocolRequest): ResolvedGraphStoreWrite {
  const target = resolveGraphStoreTarget(request.url);
  if (request.method === 'DELETE') return { target, mode: 'delete', triples: [] };
  if (request.method === 'PATCH') {
    if (mediaTypeOf(request.contentType) !== SPARQL_UPDATE_MEDIA_TYPE) {
      unsupportedGraphStoreMedia(request.contentType, [SPARQL_UPDATE_MEDIA_TYPE]);
    }
    return { target, ...parseGraphStorePatch(graphStoreBodyText(request)) };
  }
  if (request.method !== 'PUT' && request.method !== 'POST') {
    throw new NovaError('E_METHOD_NOT_ALLOWED', `Graph Store ${request.method} is not allowed`, {
      allowed: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    });
  }
  return {
    target,
    mode: request.method === 'PUT' ? 'replace' : 'merge',
    triples: parseGraphStoreDocument(
      request.contentType,
      graphStoreBodyText(request),
      target,
    ),
  };
}

/** One RDF graph part of a multipart Graph Store POST request. */
export interface ResolvedGraphStorePart {
  readonly target: string | null;
  readonly triples: readonly RdfTriple[];
}

const GRAPH_STORE_MULTIPART_TYPES: readonly string[] = [
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  RDF_NQUADS_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
];

const GRAPH_STORE_MULTIPART_CONTAINERS: readonly string[] = [
  'multipart/form-data',
  'multipart/related',
  'multipart/mixed',
];

/** True for a POST /sparql/graph request carrying a multipart container body. */
export function isGraphStoreMultipart(request: SparqlProtocolRequest): boolean {
  return (
    request.method === 'POST' &&
    GRAPH_STORE_MULTIPART_CONTAINERS.includes(mediaTypeOf(request.contentType))
  );
}

function multipartMalformed(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', `malformed multipart Graph Store body: ${detail}`);
}

const MULTIPART_TRANSFER_ENCODINGS: readonly string[] = [
  '7bit',
  '8bit',
  'binary',
  'base64',
  'quoted-printable',
];
const IDENTITY_TRANSFER_ENCODINGS: ReadonlySet<string> = new Set(['7bit', '8bit', 'binary']);
const MULTIPART_CHARSETS: readonly string[] = [
  'utf-8',
  'utf-16le',
  'utf-16be',
  'iso-8859-1',
  'windows-1252',
  'us-ascii',
];
const MULTIPART_CHARSET_ALIASES: ReadonlyMap<string, string> = new Map([
  ['utf-8', 'utf-8'],
  ['utf8', 'utf-8'],
  ['utf-16le', 'utf-16le'],
  ['utf16le', 'utf-16le'],
  ['utf-16be', 'utf-16be'],
  ['utf16be', 'utf-16be'],
  ['iso-8859-1', 'iso-8859-1'],
  ['latin1', 'iso-8859-1'],
  ['windows-1252', 'windows-1252'],
  ['cp1252', 'windows-1252'],
  ['us-ascii', 'us-ascii'],
  ['ascii', 'us-ascii'],
]);
const MULTIPART_NESTED_TYPES: readonly string[] = [
  'multipart/mixed',
  'multipart/form-data',
  'multipart/related',
];
const MULTIPART_DISPOSITIONS: readonly string[] = ['form-data', 'attachment', 'inline'];
const MULTIPART_WORD_DECODED_PARAMETERS: ReadonlySet<string> = new Set(['name', 'filename']);
const MAX_MULTIPART_NESTING = 8;

function hexNibble(byte: number): number | null {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57;
  return null;
}

function charsetCodec(label: string, subject: string): string {
  const codec = MULTIPART_CHARSET_ALIASES.get(label);
  if (codec === undefined) {
    throw new NovaError(
      'SPARQL_UNSUPPORTED_MEDIA_TYPE',
      `multipart ${subject} charset ${label} is not supported`,
      { charset: label, supported: MULTIPART_CHARSETS },
    );
  }
  return codec;
}

function decodeCharsetBytes(bytes: Buffer, label: string, subject: string): string {
  const codec = charsetCodec(label, subject);
  if (codec === 'iso-8859-1') return bytes.toString('latin1');
  if (codec === 'us-ascii') {
    for (const byte of bytes) {
      if (byte > 0x7f) multipartMalformed(`multipart ${subject} is not valid us-ascii text`);
    }
    return bytes.toString('latin1');
  }
  try {
    return new TextDecoder(codec, { fatal: true }).decode(bytes);
  } catch {
    multipartMalformed(`multipart ${subject} is not valid ${codec} text`);
  }
}

function decodeBase64Strict(compact: string, subject: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) {
    multipartMalformed(`invalid base64 ${subject}`);
  }
  return Buffer.from(compact, 'base64');
}

/** Incremental charset decoder for one multipart part body. */
interface PartCharsetDecoder {
  push(bytes: Buffer): string;
  end(): string;
}

function createPartCharsetDecoder(contentType: string | undefined): PartCharsetDecoder {
  const codec = charsetCodec(multipartPartCharset(contentType), 'part');
  if (codec === 'iso-8859-1') {
    return { push: (bytes) => bytes.toString('latin1'), end: () => '' };
  }
  if (codec === 'us-ascii') {
    return {
      push: (bytes) => {
        for (const byte of bytes) {
          if (byte > 0x7f) multipartMalformed('multipart part is not valid us-ascii text');
        }
        return bytes.toString('latin1');
      },
      end: () => '',
    };
  }
  const decoder = new TextDecoder(codec, { fatal: true });
  const decode = (bytes: Buffer, stream: boolean): string => {
    try {
      return decoder.decode(bytes, { stream });
    } catch {
      multipartMalformed(`multipart part is not valid ${codec} text`);
    }
  };
  return {
    push: (bytes) => decode(bytes, true),
    end: () => decode(Buffer.alloc(0), false),
  };
}

/** Incremental Content-Transfer-Encoding decoder for one multipart part body. */
interface PartTransferDecoder {
  push(chunk: Buffer): Buffer;
  end(): void;
}

function isBase64Byte(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b ||
    code === 0x2f ||
    code === 0x3d
  );
}

function createBase64TransferDecoder(): PartTransferDecoder {
  let group = '';
  let finished = false;
  return {
    push(chunk) {
      const out: Buffer[] = [];
      for (const byte of chunk) {
        if (byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a) continue;
        if (!isBase64Byte(byte) || finished) {
          multipartMalformed('invalid base64 Content-Transfer-Encoding');
        }
        group += String.fromCharCode(byte);
        if (group.length === 4) {
          if (!/^(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)$/.test(group)) {
            multipartMalformed('invalid base64 Content-Transfer-Encoding');
          }
          out.push(Buffer.from(group, 'base64'));
          finished = group.includes('=');
          group = '';
        }
      }
      return out.length === 0 ? Buffer.alloc(0) : Buffer.concat(out);
    },
    end() {
      if (group.length > 0) multipartMalformed('invalid base64 Content-Transfer-Encoding');
    },
  };
}

function createQuotedPrintableTransferDecoder(): PartTransferDecoder {
  let pending: Buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      const input = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      const out: number[] = [];
      pending = Buffer.alloc(0);
      let index = 0;
      while (index < input.length) {
        const byte = input[index]!;
        if (byte !== 0x3d) {
          out.push(byte);
          index += 1;
          continue;
        }
        const first = input[index + 1];
        if (first === undefined) {
          pending = input.subarray(index);
          break;
        }
        if (first === 0x0d) {
          const second = input[index + 2];
          if (second === undefined) {
            pending = input.subarray(index);
            break;
          }
          if (second !== 0x0a) multipartMalformed('invalid quoted-printable Content-Transfer-Encoding');
          index += 3;
          continue;
        }
        if (first === 0x0a) {
          index += 2;
          continue;
        }
        const second = input[index + 2];
        if (second === undefined) {
          pending = input.subarray(index);
          break;
        }
        const high = hexNibble(first);
        const low = hexNibble(second);
        if (high === null || low === null) multipartMalformed('invalid quoted-printable Content-Transfer-Encoding');
        out.push(high * 16 + low);
        index += 3;
      }
      return out.length === 0 ? Buffer.alloc(0) : Buffer.from(out);
    },
    end() {
      if (pending.length > 0) multipartMalformed('invalid quoted-printable Content-Transfer-Encoding');
    },
  };
}

const IDENTITY_TRANSFER_DECODER: PartTransferDecoder = {
  push: (chunk) => chunk,
  end: () => undefined,
};

function createPartTransferDecoder(encoding: string | undefined): PartTransferDecoder {
  if (encoding === undefined) return IDENTITY_TRANSFER_DECODER;
  const normalized = encoding.trim().toLowerCase();
  if (IDENTITY_TRANSFER_ENCODINGS.has(normalized)) return IDENTITY_TRANSFER_DECODER;
  if (normalized === 'base64') return createBase64TransferDecoder();
  if (normalized === 'quoted-printable') return createQuotedPrintableTransferDecoder();
  throw new NovaError(
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    `multipart part transfer encoding ${encoding} is not supported`,
    { transferEncoding: encoding, supported: MULTIPART_TRANSFER_ENCODINGS },
  );
}

function decodeTransferEncoding(raw: Buffer, encoding: string | undefined): Buffer {
  const decoder = createPartTransferDecoder(encoding);
  const decoded = decoder.push(raw);
  decoder.end();
  return decoded;
}

/** Incremental RDF document decoder for one Graph Store multipart leaf part. */
interface PartRdfDecoder {
  push(text: string): void;
  finish(): readonly RdfTriple[];
}

type PartRdfFactory = (base: string | null, target: string | null) => PartRdfDecoder;

const PART_RDF_FACTORIES: ReadonlyMap<string, PartRdfFactory> = new Map<string, PartRdfFactory>([
  [
    RDF_NTRIPLES_MEDIA_TYPE,
    () => {
      const parser = new NTriplesStreamParser();
      return { push: (text) => parser.push(text), finish: () => parser.finish() };
    },
  ],
  [
    RDF_TURTLE_MEDIA_TYPE,
    (base) => {
      const parser = new TurtleStreamParser(base);
      return { push: (text) => parser.push(text), finish: () => parser.finish() };
    },
  ],
  [
    RDF_NQUADS_MEDIA_TYPE,
    (_base, target) => {
      const parser = new NQuadsStreamParser();
      return {
        push: (text) => parser.push(text),
        finish: () => {
          const dataset = parser.finish();
          return selectGraphStoreGraph(
            {
              kind: 'dataset',
              defaultTriples: dataset.defaultGraph,
              namedGraphs: dataset.namedGraphs,
            },
            RDF_NQUADS_MEDIA_TYPE,
            target,
          );
        },
      };
    },
  ],
  [
    RDF_TRIG_MEDIA_TYPE,
    (base, target) => {
      const parser = new TrigStreamParser(base);
      return {
        push: (text) => parser.push(text),
        finish: () => {
          const dataset = parser.finish();
          return selectGraphStoreGraph(
            {
              kind: 'dataset',
              defaultTriples: dataset.defaultGraph,
              namedGraphs: dataset.namedGraphs,
            },
            RDF_TRIG_MEDIA_TYPE,
            target,
          );
        },
      };
    },
  ],
  [
    RDF_XML_MEDIA_TYPE,
    (base) => {
      const parser = new RdfXmlStreamParser(base);
      return { push: (text) => parser.push(text), finish: () => parser.finish() };
    },
  ],
]);

/**
 * Split a header value on semicolons that are outside quoted strings. An
 * unterminated quoted string is malformed.
 */
function splitHeaderValue(header: string): readonly string[] {
  const segments: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (const char of header) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (quoted && char === '\\') {
      current += char;
      escaped = true;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      current += char;
      continue;
    }
    if (char === ';' && !quoted) {
      segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (quoted) multipartMalformed('unterminated quoted parameter value');
  segments.push(current);
  return segments;
}

function headerMainValue(header: string): string {
  return splitHeaderValue(header)[0]!.trim().toLowerCase();
}

function decodeParameterValue(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  let out = '';
  let index = 1;
  for (; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (char === '\\') {
      index += 1;
      out += raw[index]!;
      continue;
    }
    if (char === '"') break;
    out += char;
  }
  if (raw.slice(index + 1).trim().length > 0) {
    multipartMalformed('unexpected characters after quoted parameter value');
  }
  return out;
}

type ParameterKey =
  | { readonly kind: 'plain'; readonly name: string }
  | { readonly kind: 'extended'; readonly name: string }
  | {
      readonly kind: 'section';
      readonly name: string;
      readonly index: number;
      readonly encoded: boolean;
    };

function parseParameterKey(raw: string): ParameterKey {
  const star = raw.indexOf('*');
  if (star < 0) return { kind: 'plain', name: raw };
  const name = raw.slice(0, star).trim();
  if (name.length === 0) multipartMalformed('empty RFC 2231 parameter name');
  const rest = raw.slice(star + 1);
  if (rest.length === 0) return { kind: 'extended', name };
  const encoded = rest.endsWith('*');
  const digits = encoded ? rest.slice(0, -1) : rest;
  if (!/^\d+$/.test(digits)) multipartMalformed(`invalid RFC 2231 parameter name ${raw}`);
  return { kind: 'section', name, index: Number(digits), encoded };
}

function splitExtendedValue(value: string): {
  readonly charset: string;
  readonly encoded: string;
} {
  const first = value.indexOf("'");
  const second = first < 0 ? -1 : value.indexOf("'", first + 1);
  if (first < 0 || second < 0) {
    multipartMalformed('RFC 2231 parameter value requires charset and language');
  }
  const charset = value.slice(0, first).trim().toLowerCase();
  return {
    charset: charset.length === 0 ? 'us-ascii' : charset,
    encoded: value.slice(second + 1),
  };
}

function percentDecode(value: string, subject: string): Buffer {
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code > 0x7e || code < 0x20) {
      multipartMalformed(`${subject} contains a non-ASCII character`);
    }
    if (value[index] === '%') {
      const high = hexNibble(value.charCodeAt(index + 1));
      const low = hexNibble(value.charCodeAt(index + 2));
      if (high === null || low === null) {
        multipartMalformed(`invalid percent escape in ${subject}`);
      }
      bytes.push(high * 16 + low);
      index += 2;
      continue;
    }
    bytes.push(code);
  }
  return Buffer.from(bytes);
}

function decodeQEncodedWord(text: string): Buffer {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '_') {
      bytes.push(0x20);
      continue;
    }
    if (char === '=') {
      const high = hexNibble(text.charCodeAt(index + 1));
      const low = hexNibble(text.charCodeAt(index + 2));
      if (index + 2 >= text.length || high === null || low === null) {
        multipartMalformed('invalid Q encoded-word');
      }
      bytes.push(high * 16 + low);
      index += 2;
      continue;
    }
    const code = text.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) multipartMalformed('invalid Q encoded-word');
    bytes.push(code);
  }
  return Buffer.from(bytes);
}

/**
 * Decode RFC 2047 encoded-words (`=?charset?B?...?=` and `=?charset?Q?...?=`)
 * in a parameter value. Whitespace between adjacent encoded-words is dropped
 * and any other text is preserved literally.
 */
function decodeEncodedWords(value: string): string {
  if (!value.includes('=?')) return value;
  const pattern = /=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g;
  let out = '';
  let cursor = 0;
  let previousEnd: number | null = null;
  for (let match = pattern.exec(value); match !== null; match = pattern.exec(value)) {
    const between = value.slice(cursor, match.index);
    if (previousEnd === null || between.trim().length > 0) out += between;
    const charset = match[1]!.split('*')[0]!.trim().toLowerCase();
    if (charset.length === 0) multipartMalformed('encoded-word requires a charset');
    const encoding = match[2]!.toLowerCase();
    const text = match[3]!;
    const bytes =
      encoding === 'b'
        ? decodeBase64Strict(text.replace(/\s+/g, ''), 'encoded-word')
        : decodeQEncodedWord(text);
    out += decodeCharsetBytes(bytes, charset, 'encoded-word');
    cursor = match.index + match[0].length;
    previousEnd = cursor;
  }
  out += value.slice(cursor);
  return out;
}

interface MimeParameterBuilder {
  plain?: string;
  single?: { readonly charset: string; readonly encoded: string };
  readonly sections: Map<number, { readonly value: string; readonly encoded: boolean }>;
}

/**
 * Parse the parameters of a header value, resolving RFC 2231 charset/language
 * extended values and continuation sections, and decoding RFC 2047 encoded
 * words in `name` and `filename`. For a parameter that carries both a plain
 * and an extended form, the extended form wins; duplicate plain values keep
 * the first occurrence.
 */
function mimeParameters(header: string | undefined): ReadonlyMap<string, string> {
  const params = new Map<string, string>();
  if (header === undefined) return params;
  const builders = new Map<string, MimeParameterBuilder>();
  const segments = splitHeaderValue(header);
  for (const segment of segments.slice(1)) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) continue;
    const equals = trimmed.indexOf('=');
    if (equals < 0) continue;
    const rawKey = trimmed.slice(0, equals).trim().toLowerCase();
    if (rawKey.length === 0) multipartMalformed('empty parameter name');
    const rawValue = decodeParameterValue(trimmed.slice(equals + 1).trim());
    const key = parseParameterKey(rawKey);
    let builder = builders.get(key.name);
    if (builder === undefined) {
      builder = { sections: new Map() };
      builders.set(key.name, builder);
    }
    if (key.kind === 'plain') {
      if (builder.plain === undefined) builder.plain = rawValue;
    } else if (key.kind === 'extended') {
      if (builder.single !== undefined) {
        multipartMalformed(`duplicate RFC 2231 parameter ${key.name}`);
      }
      builder.single = splitExtendedValue(rawValue);
    } else {
      if (builder.sections.has(key.index)) {
        multipartMalformed(`duplicate RFC 2231 section for ${key.name}`);
      }
      builder.sections.set(key.index, { value: rawValue, encoded: key.encoded });
    }
  }
  for (const [name, builder] of builders) {
    const resolved = resolveParameter(name, builder);
    params.set(
      name,
      MULTIPART_WORD_DECODED_PARAMETERS.has(name) ? decodeEncodedWords(resolved) : resolved,
    );
  }
  return params;
}

function resolveParameter(name: string, builder: MimeParameterBuilder): string {
  if (builder.single !== undefined) {
    if (builder.sections.size > 0) {
      multipartMalformed(`conflicting RFC 2231 parameters for ${name}`);
    }
    const bytes = percentDecode(builder.single.encoded, `RFC 2231 parameter ${name}`);
    return decodeCharsetBytes(bytes, builder.single.charset, 'part charset');
  }
  if (builder.sections.size > 0) {
    const indexes = [...builder.sections.keys()].sort((left, right) => left - right);
    for (const [position, index] of indexes.entries()) {
      if (index !== position) {
        multipartMalformed(`RFC 2231 parameter ${name} sections must start at 0 and be contiguous`);
      }
    }
    const chunks: Buffer[] = [];
    let charset = 'us-ascii';
    for (const index of indexes) {
      const section = builder.sections.get(index)!;
      if (section.encoded) {
        if (index === 0) {
          const parsed = splitExtendedValue(section.value);
          charset = parsed.charset;
          chunks.push(percentDecode(parsed.encoded, `RFC 2231 parameter ${name}`));
        } else {
          chunks.push(percentDecode(section.value, `RFC 2231 parameter ${name}`));
        }
      } else {
        chunks.push(Buffer.from(section.value, 'latin1'));
      }
    }
    return decodeCharsetBytes(Buffer.concat(chunks), charset, 'part charset');
  }
  return builder.plain!;
}

function multipartBoundary(contentType: string | undefined): string {
  const boundary = mimeParameters(contentType).get('boundary');
  if (boundary === undefined || boundary.length === 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'multipart body requires a boundary parameter',
    );
  }
  return boundary;
}

interface MultipartRawPart {
  readonly headers: string;
  readonly body: Buffer;
}

interface MultipartContainer {
  readonly mediaType: string;
  readonly boundary: string;
  readonly start: string | null;
  readonly type: string | null;
}

function normalizeContentId(value: string | null, header: string): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  const inner =
    trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed;
  if (inner.length === 0 || /\s/.test(inner)) multipartMalformed(`invalid ${header} value`);
  return inner;
}

function parseMultipartContainer(contentType: string | undefined): MultipartContainer {
  const mediaType = mediaTypeOf(contentType);
  const boundary = multipartBoundary(contentType);
  const params = mimeParameters(contentType);
  const startInfo = params.get('start-info');
  if (startInfo !== undefined) {
    if (mediaType !== 'multipart/related') {
      multipartMalformed('start-info is only valid on multipart/related');
    }
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaTypeOf(startInfo))) {
      multipartMalformed('multipart/related start-info must be a media type');
    }
    mimeParameters(startInfo);
  }
  if (mediaType !== 'multipart/related') {
    return { mediaType, boundary, start: null, type: null };
  }
  const typeParameter = params.get('type');
  const type = typeParameter === undefined ? '' : mediaTypeOf(typeParameter);
  if (type.length === 0) multipartMalformed('multipart/related requires a type parameter');
  const startRaw = params.get('start');
  return {
    mediaType,
    boundary,
    start: startRaw === undefined ? null : normalizeContentId(startRaw, 'start parameter'),
    type,
  };
}

/** NUL, C0 controls other than HTAB, and DEL are forbidden inside a part header line. */
function isPartHeaderControlByte(byte: number): boolean {
  return (byte < 0x20 && byte !== 0x09) || byte === 0x7f;
}

/**
 * Decode one raw part header line into text. Raw NUL, other C0 controls except
 * HTAB and DEL are rejected before decoding because a header line carries only
 * printable characters, folding whitespace and raw UTF-8/ISO-8859-1 text.
 * Header field bodies are US-ASCII with RFC 2047 encoded-words for non-ASCII,
 * but senders also emit raw UTF-8 (RFC 6532) or legacy ISO-8859-1 octets. Each
 * line decodes as strict UTF-8 when every octet forms a valid UTF-8 sequence
 * and falls back to ISO-8859-1 otherwise, so raw non-ASCII names and filenames
 * survive verbatim instead of collapsing into U+FFFD replacement characters.
 */
function decodeHeaderLineBytes(line: Buffer): string {
  for (const byte of line) {
    if (isPartHeaderControlByte(byte)) {
      multipartMalformed('part header contains a control character');
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(line);
  } catch {
    return line.toString('latin1');
  }
}

/**
 * Decode the raw bytes of one part header block, splitting CRLF-terminated
 * lines at the byte level so mixed UTF-8 and ISO-8859-1 lines in the same
 * block each decode losslessly.
 */
function decodePartHeaders(bytes: Buffer): string {
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0x0d && bytes[index + 1] === 0x0a) {
      lines.push(decodeHeaderLineBytes(bytes.subarray(start, index)));
      start = index + 2;
      index += 1;
    }
  }
  lines.push(decodeHeaderLineBytes(bytes.subarray(start)));
  return lines.join('\r\n');
}

function splitMultipartBody(body: Buffer, boundary: string): readonly MultipartRawPart[] {
  if (body.length === 0) return [];
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const parts: MultipartRawPart[] = [];
  let cursor = body.indexOf(delimiter);
  if (cursor < 0) multipartMalformed('missing boundary delimiter');
  cursor += delimiter.length;
  for (;;) {
    const marker = body.subarray(cursor, cursor + 2).toString('latin1');
    if (marker === '--') break;
    if (marker !== '\r\n') multipartMalformed('expected CRLF after boundary');
    cursor += 2;
    const headerEnd = body.indexOf('\r\n\r\n', cursor);
    if (headerEnd < 0) multipartMalformed('unterminated part headers');
    const headers = decodePartHeaders(body.subarray(cursor, headerEnd));
    const bodyStart = headerEnd + 4;
    const next = body.indexOf(delimiter, bodyStart);
    if (next < 0) multipartMalformed('unterminated part body');
    let bodyEnd = next;
    if (bodyEnd >= bodyStart + 2 && body.subarray(bodyEnd - 2, bodyEnd).toString('latin1') === '\r\n') {
      bodyEnd -= 2;
    }
    parts.push({ headers, body: body.subarray(bodyStart, bodyEnd) });
    cursor = next + delimiter.length;
  }
  return parts;
}

interface ParsedPartHeaders {
  readonly disposition: string | undefined;
  readonly contentType: string | undefined;
  readonly transferEncoding: string | undefined;
  readonly contentId: string | undefined;
  readonly contentLocation: string | undefined;
}

function parseMultipartHeaders(text: string): ParsedPartHeaders {
  const lines: string[] = [];
  for (const rawLine of text.split('\r\n')) {
    if (rawLine.startsWith(' ') || rawLine.startsWith('\t')) {
      if (lines.length === 0) multipartMalformed('header continuation without a header');
      lines[lines.length - 1] = `${lines[lines.length - 1]} ${rawLine.trim()}`;
      continue;
    }
    lines.push(rawLine);
  }
  let disposition: string | undefined;
  let contentType: string | undefined;
  let transferEncoding: string | undefined;
  let contentId: string | undefined;
  let contentLocation: string | undefined;
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === 'content-disposition') disposition = value;
    else if (name === 'content-type') contentType = value;
    else if (name === 'content-transfer-encoding') transferEncoding = value;
    else if (name === 'content-id') contentId = value;
    else if (name === 'content-location') contentLocation = value;
  }
  return { disposition, contentType, transferEncoding, contentId, contentLocation };
}

function multipartPartName(
  headers: ParsedPartHeaders,
  containerMediaType: string,
  depth: number,
): string | null {
  if (headers.disposition === undefined) return null;
  const kind = headerMainValue(headers.disposition);
  if (!MULTIPART_DISPOSITIONS.includes(kind)) {
    if (depth > 0) return null;
    multipartMalformed('Content-Disposition must be form-data');
  }
  if (kind !== 'form-data' && depth === 0 && containerMediaType === 'multipart/form-data') {
    multipartMalformed('Content-Disposition must be form-data');
  }
  return mimeParameters(headers.disposition).get('name') ?? null;
}

function multipartPartCharset(contentType: string | undefined): string {
  const raw = mimeParameters(contentType).get('charset');
  if (raw === undefined) return 'utf-8';
  const charset = raw.trim().toLowerCase();
  if (charset.length === 0) multipartMalformed('empty charset parameter');
  return charset;
}

function decodeMultipartText(bytes: Buffer, contentType: string | undefined): string {
  return decodeCharsetBytes(bytes, multipartPartCharset(contentType), 'part');
}

function multipartPartMediaType(
  contentType: string | undefined,
  disposition: string | undefined,
  fallback: string | null,
): string {
  const declared = mediaTypeOf(contentType);
  if (declared.length > 0) return declared;
  if (fallback !== null) return fallback;
  const filename = mimeParameters(disposition).get('filename') ?? '';
  const lower = filename.toLowerCase();
  if (lower.endsWith('.ttl')) return RDF_TURTLE_MEDIA_TYPE;
  if (lower.endsWith('.nt')) return RDF_NTRIPLES_MEDIA_TYPE;
  if (lower.endsWith('.nq') || lower.endsWith('.nquads')) return RDF_NQUADS_MEDIA_TYPE;
  if (lower.endsWith('.trig')) return RDF_TRIG_MEDIA_TYPE;
  return RDF_XML_MEDIA_TYPE;
}

function parseMultipartRdf(
  mediaType: string,
  text: string,
  contentType: string | undefined,
  target: string | null,
  base: string | null,
): readonly RdfTriple[] {
  const parsed = parseRdfDocument(mediaType, text, base);
  if (parsed.kind === 'unsupported') {
    unsupportedGraphStoreMedia(contentType, GRAPH_STORE_MULTIPART_TYPES);
  }
  return parsed.kind === 'graph' ? parsed.triples : selectGraphStoreGraph(parsed, mediaType, target);
}

function separatePartBlankNodes(triples: readonly RdfTriple[], partIndex: number): readonly RdfTriple[] {
  const mapping = new Map<string, RdfBnode>();
  const remap = (term: RdfIri | RdfBnode | RdfLiteral): RdfIri | RdfBnode | RdfLiteral => {
    if (term.kind !== 'bnode') return term;
    let mapped = mapping.get(term.label);
    if (mapped === undefined) {
      mapped = { kind: 'bnode', label: `mp${partIndex}_${term.label}` };
      mapping.set(term.label, mapped);
    }
    return mapped;
  };
  return triples.map((triple) => ({
    subject: remap(triple.subject) as RdfIri | RdfBnode,
    predicate: triple.predicate,
    object: remap(triple.object),
  }));
}

function resolveMultipartTarget(name: string | null, inheritedTarget: string | null): string | null {
  if (name === null) return inheritedTarget;
  if (name === '' || name.toLowerCase() === 'default') return null;
  if (!ABSOLUTE_IRI_PATTERN.test(name)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'multipart Graph Store part name must be an absolute graph IRI or default',
      { name },
    );
  }
  return name;
}

function unsupportedNestedMultipart(contentType: string): never {
  throw new NovaError(
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    'nested multipart Graph Store part media type is not supported',
    { contentType, supported: MULTIPART_NESTED_TYPES },
  );
}

function resolvePartBase(
  location: string | undefined,
  inheritedBase: string | null,
  requestUrl: URL,
): string | null {
  if (location === undefined) return inheritedBase;
  const trimmed = location.trim();
  if (trimmed.length === 0) multipartMalformed('empty Content-Location header');
  let resolved: URL;
  try {
    resolved = new URL(trimmed, inheritedBase ?? requestUrl);
  } catch {
    multipartMalformed('invalid Content-Location header');
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    multipartMalformed('Content-Location must be an HTTP URL');
  }
  return resolved.toString();
}

function orderRelatedParts<T extends { readonly headers: string }>(
  rawParts: readonly T[],
  container: MultipartContainer,
): readonly T[] {
  if (container.start === null) return rawParts;
  const rootIndex = rawParts.findIndex((raw) => {
    const contentId = normalizeContentId(
      parseMultipartHeaders(raw.headers).contentId ?? null,
      'Content-ID',
    );
    return contentId === container.start;
  });
  if (rootIndex < 0) multipartMalformed('multipart/related start part is missing');
  if (rootIndex === 0) return rawParts;
  const root = rawParts[rootIndex]!;
  return [root, ...rawParts.slice(0, rootIndex), ...rawParts.slice(rootIndex + 1)];
}

interface MultipartWalk {
  readonly requestUrl: URL;
  readonly out: ResolvedGraphStorePart[];
}

function collectMultipartParts(
  rawParts: readonly MultipartRawPart[],
  inheritedTarget: string | null,
  inheritedBase: string | null,
  depth: number,
  container: MultipartContainer,
  walk: MultipartWalk,
): void {
  if (depth > MAX_MULTIPART_NESTING) multipartMalformed('multipart nesting is too deep');
  const ordered = orderRelatedParts(rawParts, container);
  for (const [index, raw] of ordered.entries()) {
    const headers = parseMultipartHeaders(raw.headers);
    const name = multipartPartName(headers, container.mediaType, depth);
    const target = resolveMultipartTarget(name, inheritedTarget);
    const body = decodeTransferEncoding(raw.body, headers.transferEncoding);
    const partBase = resolvePartBase(headers.contentLocation, inheritedBase, walk.requestUrl);
    const mediaType = mediaTypeOf(headers.contentType);
    if (mediaType.startsWith('multipart/')) {
      if (!MULTIPART_NESTED_TYPES.includes(mediaType)) {
        unsupportedNestedMultipart(headers.contentType!);
      }
      const nested = parseMultipartContainer(headers.contentType);
      const children = splitMultipartBody(body, nested.boundary);
      collectMultipartParts(children, target, partBase, depth + 1, nested, walk);
      continue;
    }
    const fallback = container.mediaType === 'multipart/related' && index === 0 ? container.type : null;
    const rdfMediaType = multipartPartMediaType(headers.contentType, headers.disposition, fallback);
    const text = decodeMultipartText(body, headers.contentType);
    const triples = parseMultipartRdf(rdfMediaType, text, headers.contentType, target, partBase);
    walk.out.push({ target, triples: separatePartBlankNodes(triples, walk.out.length) });
  }
}

/**
 * Resolve a multipart Graph Store POST into one RDF merge edit per leaf part.
 *
 * The request body may be `multipart/form-data`, `multipart/related`,
 * `multipart/mixed` or nested containers of those types. A part targets the
 * default graph when its Content-Disposition `name` is absent (at the top
 * level), empty or `default`, an absolute graph IRI otherwise; nested parts
 * inherit the enclosing target graph unless they name their own. Header
 * fields may be folded across lines, and parameter values accept RFC 2231
 * charset/language extended values and continuation sections as well as RFC
 * 2047 encoded words in `name` and `filename`. A `multipart/related` container
 * requires a `type` parameter, uses it as the default media type of the root
 * part and moves the part selected by its `start` Content-ID parameter to the
 * front. Each part may declare a `Content-Type` charset (UTF-8 by default,
 * plus UTF-16LE/BE, ISO-8859-1, Windows-1252 and US-ASCII), a
 * `Content-Transfer-Encoding` (`7bit`, `8bit`, `binary`, `base64` or
 * `quoted-printable`) and a `Content-Location` (absolute or relative to the
 * request URL, inherited by child parts) that serves as the base IRI for
 * relative IRI references. A `multipart/related` container may also carry an
 * RFC 2387 `start-info` parameter, which must be a valid media type with valid
 * nested parameters and is rejected on other container types. Parts are
 * flattened in document order and blank nodes are standardized apart per leaf
 * part. All parts must parse before the caller commits a revision.
 */
export function resolveGraphStoreMultipart(
  request: SparqlProtocolRequest,
): readonly ResolvedGraphStorePart[] {
  if (!isGraphStoreMultipart(request)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'Graph Store multipart requests must be POST with multipart/form-data, multipart/related or multipart/mixed',
    );
  }
  for (const name of request.url.searchParams.keys()) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query parameter ${name} is not supported with multipart Graph Store requests`,
    );
  }
  const container = parseMultipartContainer(request.contentType);
  const body = request.body instanceof Buffer ? request.body : Buffer.alloc(0);
  const rawParts = splitMultipartBody(body, container.boundary);
  const walk: MultipartWalk = { requestUrl: request.url, out: [] };
  collectMultipartParts(rawParts, null, null, 0, container, walk);
  return walk.out;
}

/** Incremental consumer for a multipart Graph Store request body. */
export interface GraphStoreMultipartStream {
  /** Feed the next slice of request bytes; malformed input throws immediately. */
  push(chunk: Uint8Array): void;
  /** Finish the body and return the resolved leaf parts in document order. */
  finish(): readonly ResolvedGraphStorePart[];
}

type MultipartStreamState = 'preamble' | 'boundary-tail' | 'headers' | 'body' | 'done';

interface StreamLeafPart {
  readonly kind: 'leaf';
  readonly headers: string;
  readonly target: string | null;
  readonly decoder: StreamLeafDecoder;
}

interface StreamContainerPart {
  readonly kind: 'container';
  readonly headers: string;
  readonly transfer: PartTransferDecoder;
  readonly frame: StreamFrame;
}

type ActiveStreamPart = StreamLeafPart | StreamContainerPart;

type StreamNode =
  | {
      readonly kind: 'leaf';
      readonly headers: string;
      readonly target: string | null;
      readonly triples: readonly RdfTriple[];
    }
  | {
      readonly kind: 'container';
      readonly headers: string;
      readonly children: readonly StreamNode[];
    };

/** Decode one leaf part body: transfer encoding, charset and RDF incrementally. */
class StreamLeafDecoder {
  readonly #transfer: PartTransferDecoder;
  readonly #charset: PartCharsetDecoder;
  readonly #rdf: PartRdfDecoder;

  constructor(
    mediaType: string,
    contentType: string | undefined,
    transferEncoding: string | undefined,
    base: string | null,
    target: string | null,
  ) {
    this.#transfer = createPartTransferDecoder(transferEncoding);
    this.#charset = createPartCharsetDecoder(contentType);
    this.#rdf = PART_RDF_FACTORIES.get(mediaType)!(base, target);
  }

  push(bytes: Buffer): void {
    const decoded = this.#transfer.push(bytes);
    if (decoded.length > 0) this.#rdf.push(this.#charset.push(decoded));
  }

  finish(): readonly RdfTriple[] {
    this.#transfer.end();
    this.#charset.end();
    return this.#rdf.finish();
  }
}

/**
 * Streaming state machine for one multipart container. Every container level
 * has its own frame, so nested multipart containers stream their leaf parts
 * incrementally instead of buffering the nested body until `finish`.
 */
class StreamFrame {
  readonly #container: MultipartContainer;
  readonly #requestUrl: URL;
  readonly #depth: number;
  readonly #inheritedTarget: string | null;
  readonly #inheritedBase: string | null;
  readonly #delimiter: Buffer;
  readonly #nodes: StreamNode[] = [];
  #part: ActiveStreamPart | null = null;
  #partCount = 0;
  #rootSeen = false;
  #pending: Buffer = Buffer.alloc(0);
  #state: MultipartStreamState = 'preamble';
  #sawBytes = false;

  constructor(
    container: MultipartContainer,
    requestUrl: URL,
    depth: number,
    inheritedTarget: string | null,
    inheritedBase: string | null,
  ) {
    this.#container = container;
    this.#requestUrl = requestUrl;
    this.#depth = depth;
    this.#inheritedTarget = inheritedTarget;
    this.#inheritedBase = inheritedBase;
    this.#delimiter = Buffer.from(`--${container.boundary}`, 'latin1');
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.#sawBytes = true;
    const incoming = Buffer.from(chunk);
    this.#pending =
      this.#pending.length === 0 ? incoming : Buffer.concat([this.#pending, incoming]);
    this.#advance();
  }

  finish(): readonly StreamNode[] {
    if (!this.#sawBytes) return [];
    if (this.#state === 'preamble') multipartMalformed('missing boundary delimiter');
    if (this.#state === 'boundary-tail') multipartMalformed('expected CRLF after boundary');
    if (this.#state === 'headers') multipartMalformed('unterminated part headers');
    if (this.#state === 'body') multipartMalformed('unterminated part body');
    return orderRelatedParts(this.#nodes, this.#container);
  }

  #beginPart(headersText: string): ActiveStreamPart {
    const headers = parseMultipartHeaders(headersText);
    const name = multipartPartName(headers, this.#container.mediaType, this.#depth);
    const target = resolveMultipartTarget(name, this.#inheritedTarget);
    const base = resolvePartBase(headers.contentLocation, this.#inheritedBase, this.#requestUrl);
    const first = this.#partCount === 0;
    this.#partCount += 1;
    const mediaType = mediaTypeOf(headers.contentType);
    if (mediaType.startsWith('multipart/')) {
      if (!MULTIPART_NESTED_TYPES.includes(mediaType)) {
        unsupportedNestedMultipart(headers.contentType!);
      }
      const nested = parseMultipartContainer(headers.contentType);
      if (this.#depth + 1 > MAX_MULTIPART_NESTING) {
        multipartMalformed('multipart nesting is too deep');
      }
      return {
        kind: 'container',
        headers: headersText,
        transfer: createPartTransferDecoder(headers.transferEncoding),
        frame: new StreamFrame(nested, this.#requestUrl, this.#depth + 1, target, base),
      };
    }
    let isRoot = false;
    if (this.#container.mediaType === 'multipart/related') {
      if (this.#container.start === null) {
        isRoot = first;
      } else if (
        !this.#rootSeen &&
        normalizeContentId(headers.contentId ?? null, 'Content-ID') === this.#container.start
      ) {
        isRoot = true;
        this.#rootSeen = true;
      }
    }
    const fallback = isRoot ? this.#container.type : null;
    const rdfMediaType = multipartPartMediaType(headers.contentType, headers.disposition, fallback);
    if (!GRAPH_STORE_MULTIPART_TYPES.includes(rdfMediaType)) {
      unsupportedGraphStoreMedia(headers.contentType, GRAPH_STORE_MULTIPART_TYPES);
    }
    const decoder = new StreamLeafDecoder(
      rdfMediaType,
      headers.contentType,
      headers.transferEncoding,
      base,
      target,
    );
    return { kind: 'leaf', headers: headersText, target, decoder };
  }

  #feed(bytes: Buffer): void {
    const active = this.#part!;
    if (active.kind === 'leaf') {
      active.decoder.push(bytes);
      return;
    }
    const decoded = active.transfer.push(bytes);
    if (decoded.length > 0) active.frame.push(decoded);
  }

  #completePart(body: Buffer): void {
    const active = this.#part!;
    this.#part = null;
    if (active.kind === 'leaf') {
      if (body.length > 0) active.decoder.push(body);
      this.#nodes.push({
        kind: 'leaf',
        headers: active.headers,
        target: active.target,
        triples: active.decoder.finish(),
      });
      return;
    }
    if (body.length > 0) {
      const decoded = active.transfer.push(body);
      if (decoded.length > 0) active.frame.push(decoded);
    }
    active.transfer.end();
    this.#nodes.push({
      kind: 'container',
      headers: active.headers,
      children: active.frame.finish(),
    });
  }

  #advance(): void {
    for (;;) {
      if (this.#state === 'preamble') {
        const index = this.#pending.indexOf(this.#delimiter);
        if (index < 0) {
          const keep = Math.min(this.#pending.length, this.#delimiter.length - 1);
          this.#pending = this.#pending.subarray(this.#pending.length - keep);
          return;
        }
        this.#pending = this.#pending.subarray(index + this.#delimiter.length);
        this.#state = 'boundary-tail';
        continue;
      }
      if (this.#state === 'boundary-tail') {
        if (this.#pending.length < 2) return;
        const marker = this.#pending.subarray(0, 2).toString('latin1');
        if (marker === '--') {
          this.#state = 'done';
          this.#pending = Buffer.alloc(0);
          return;
        }
        if (marker !== '\r\n') multipartMalformed('expected CRLF after boundary');
        this.#pending = this.#pending.subarray(2);
        this.#state = 'headers';
        continue;
      }
      if (this.#state === 'headers') {
        const end = this.#pending.indexOf('\r\n\r\n');
        if (end < 0) return;
        const headers = decodePartHeaders(this.#pending.subarray(0, end));
        this.#pending = this.#pending.subarray(end + 4);
        this.#part = this.#beginPart(headers);
        this.#state = 'body';
        continue;
      }
      if (this.#state === 'body') {
        const index = this.#pending.indexOf(this.#delimiter);
        if (index < 0) {
          const keep = Math.min(this.#pending.length, this.#delimiter.length + 1);
          const flush = this.#pending.length - keep;
          if (flush > 0) {
            this.#feed(this.#pending.subarray(0, flush));
            this.#pending = this.#pending.subarray(flush);
          }
          return;
        }
        let body = this.#pending.subarray(0, index);
        if (body.length >= 2 && body[body.length - 2] === 0x0d && body[body.length - 1] === 0x0a) {
          body = body.subarray(0, body.length - 2);
        }
        this.#completePart(body);
        this.#pending = this.#pending.subarray(index + this.#delimiter.length);
        this.#state = 'boundary-tail';
        continue;
      }
      return;
    }
  }
}

function walkStreamNodes(nodes: readonly StreamNode[], walk: MultipartWalk): void {
  for (const node of nodes) {
    if (node.kind === 'leaf') {
      walk.out.push({
        target: node.target,
        triples: separatePartBlankNodes(node.triples, walk.out.length),
      });
      continue;
    }
    walkStreamNodes(node.children, walk);
  }
}

/**
 * Streaming multipart Graph Store body parser. Leaf part bodies at every
 * nesting level are decoded incrementally as they arrive, including leaves
 * inside nested multipart containers; only `multipart/related` ordering and
 * blank-node separation wait for `finish`.
 */
class GraphStoreMultipartParser implements GraphStoreMultipartStream {
  readonly #requestUrl: URL;
  readonly #frame: StreamFrame;

  constructor(container: MultipartContainer, requestUrl: URL) {
    this.#requestUrl = requestUrl;
    this.#frame = new StreamFrame(container, requestUrl, 0, null, null);
  }

  push(chunk: Uint8Array): void {
    this.#frame.push(chunk);
  }

  finish(): readonly ResolvedGraphStorePart[] {
    const walk: MultipartWalk = { requestUrl: this.#requestUrl, out: [] };
    walkStreamNodes(this.#frame.finish(), walk);
    return walk.out;
  }
}

/**
 * Create an incremental parser for a multipart Graph Store request body. The
 * container type, query-parameter rejection and each part's headers are
 * validated as bytes arrive, so a malformed body fails before the request
 * completes. Each leaf part body at every nesting level is decoded
 * incrementally through its Content-Transfer-Encoding, charset and RDF parser,
 * so malformed content is reported as soon as the offending bytes arrive
 * (RDF/XML streams complete markup tokens and element semantics incrementally;
 * character data inside one text node is held until the next markup token so
 * entities and literals stay exact). Nested multipart container parts use recursive frames
 * with their own boundary state, inherited target graph and base IRI, transfer
 * decoding and nesting cap, so nested leaves fail as soon as they arrive and
 * the result is identical to {@link resolveGraphStoreMultipart}. Only
 * `multipart/related` start ordering and blank-node separation wait for
 * {@link GraphStoreMultipartStream.finish}.
 */
export function createGraphStoreMultipartStream(
  contentType: string | undefined,
  requestUrl: URL,
): GraphStoreMultipartStream {
  if (!GRAPH_STORE_MULTIPART_CONTAINERS.includes(mediaTypeOf(contentType))) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'Graph Store multipart requests must be POST with multipart/form-data, multipart/related or multipart/mixed',
    );
  }
  for (const name of requestUrl.searchParams.keys()) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query parameter ${name} is not supported with multipart Graph Store requests`,
    );
  }
  return new GraphStoreMultipartParser(parseMultipartContainer(contentType), requestUrl);
}

const SD_NAMESPACE = 'http://www.w3.org/ns/sparql-service-description#';
const ENTAILMENT_NAMESPACE = 'http://www.w3.org/ns/entailment/';
const OWL_PROFILE_NAMESPACE = 'http://www.w3.org/ns/owl-profile/';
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
/**
 * Entailment regimes and OWL 2 RL profile selectable per request through the
 * NovaDB `entailment` extension. Simple entailment stays the endpoint default,
 * so sd:defaultEntailmentRegime and sd:defaultSupportedEntailmentProfile are
 * intentionally not declared and sd:feature advertises the selectable ones.
 */
const SD_ENTAILMENT_FEATURES = [
  `${ENTAILMENT_NAMESPACE}RDFS`,
  `${ENTAILMENT_NAMESPACE}OWL-Direct`,
  `${ENTAILMENT_NAMESPACE}OWL-RDF-Based`,
  `${OWL_PROFILE_NAMESPACE}RL`,
] as const;

/** Inputs describing a tenant dataset in a SPARQL Service Description document. */
export interface SparqlServiceDescriptor {
  readonly endpoint: string;
  readonly defaultTriples: number;
  readonly namedGraphs: readonly { readonly iri: string; readonly triples: number }[];
  /** True when the federation allowlist enables FROM / USING URI dereferencing. */
  readonly dereferencesUris?: boolean;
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
 * Build the sd:Service description graph for one tenant: supported languages
 * and formats, federated query and optional URI dereferencing features, the
 * request-selectable entailment regimes and OWL 2 RL profile, dataset default
 * graph and named graph triple counts. Simple entailment stays the default so
 * default entailment properties are intentionally omitted.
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
      predicate: `${SD_NAMESPACE}supportedLanguage`,
      object: iriNode(`${SD_NAMESPACE}SPARQL11Update`),
    },
    {
      subject: service,
      predicate: `${SD_NAMESPACE}feature`,
      object: iriNode(`${SD_NAMESPACE}BasicFederatedQuery`),
    },
    ...(descriptor.dereferencesUris === true
      ? [
          {
            subject: service,
            predicate: `${SD_NAMESPACE}feature`,
            object: iriNode(`${SD_NAMESPACE}DereferencesURIs`),
          },
        ]
      : []),
    ...SD_ENTAILMENT_FEATURES.map((iri) => ({
      subject: service,
      predicate: `${SD_NAMESPACE}feature`,
      object: iriNode(iri),
    })),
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
