import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  SPARQL_RESULTS_JSON_MEDIA_TYPE,
  SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE,
  SPARQL_RESULTS_TSV_MEDIA_TYPE,
  formatNTriplesGraph,
  formatSparqlResultsJson,
  formatSparqlResultsTsv,
  type RdfTriple,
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
  { mediaType: SPARQL_RESULTS_TSV_MEDIA_TYPE, format: 'tsv' },
  { mediaType: SPARQL_RESULTS_TEXT_TSV_MEDIA_TYPE, format: 'tsv' },
];
const ASK_CANDIDATES: readonly MediaChoice[] = [
  { mediaType: SPARQL_RESULTS_JSON_MEDIA_TYPE, format: 'json' },
];
const GRAPH_CANDIDATES: readonly MediaChoice[] = [
  { mediaType: RDF_NTRIPLES_MEDIA_TYPE, format: 'ntriples' },
  { mediaType: RDF_TURTLE_MEDIA_TYPE, format: 'turtle' },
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
 * Negotiate and render a SPARQL query result: SELECT answers JSON or TSV,
 * ASK answers JSON, and CONSTRUCT/DESCRIBE answers N-Triples or Turtle.
 */
export function renderSparqlResult(
  result: SparqlResult,
  accept: string | undefined,
): SparqlProtocolResponse {
  if (result.kind === 'graph') {
    const choice = chooseMedia(accept, GRAPH_CANDIDATES);
    return response(choice.mediaType, formatNTriplesGraph(result.triples));
  }
  if (result.kind === 'ask') {
    const choice = chooseMedia(accept, ASK_CANDIDATES);
    return response(choice.mediaType, formatSparqlResultsJson(result));
  }
  const choice = chooseMedia(accept, SELECT_CANDIDATES);
  const format: SparqlResultsFormat = choice.format === 'tsv' ? 'tsv' : 'json';
  const body = format === 'tsv' ? formatSparqlResultsTsv(result) : formatSparqlResultsJson(result);
  return response(choice.mediaType, body);
}

/** Negotiate and render a Graph Store GET payload. */
export function renderGraphStoreGraph(
  triples: readonly RdfTriple[],
  accept: string | undefined,
): SparqlProtocolResponse {
  const choice = chooseMedia(accept, GRAPH_CANDIDATES);
  return response(choice.mediaType, formatNTriplesGraph(triples));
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

function rejectDatasetParameter(name: string): never {
  throw new NovaError(
    'E_SEMANTIC_UNSUPPORTED',
    `SPARQL Protocol dataset parameter ${name} is not supported`,
    { feature: 'PROTOCOL_DATASET_PARAMS', parameter: name },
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

/** Inputs needed to resolve a SPARQL Protocol query or update request. */
export interface SparqlProtocolRequest {
  readonly method: string;
  readonly url: URL;
  readonly contentType: string | undefined;
  readonly body: unknown;
}

/**
 * Resolve the SPARQL query text of a GET or POST protocol request. Update
 * requests are refused with WRITE_STATEMENT_REJECTED on every channel:
 * application/sparql-update bodies, form update fields and update query
 * parameters. Dataset parameters are refused by name.
 */
export function resolveSparqlQueryRequest(request: SparqlProtocolRequest): string {
  for (const name of request.url.searchParams.keys()) {
    if (!SPARQL_QUERY_PARAMS.has(name)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
    if (DATASET_PARAMS.has(name)) rejectDatasetParameter(name);
  }
  if (request.url.searchParams.has('update')) {
    rejectSparqlWrite('update-parameter', { method: request.method });
  }
  if (request.method === 'GET') {
    const query = request.url.searchParams.get('query');
    if (query === null) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL Protocol query parameter is required');
    }
    return nonEmptyQuery(query, 'query parameter');
  }
  if (request.url.searchParams.has('query')) {
    throw new NovaError('E_VALIDATION_FAILED', 'POST requests must carry the query in the request body');
  }
  const mediaType = mediaTypeOf(request.contentType);
  if (mediaType === SPARQL_QUERY_MEDIA_TYPE) {
    if (!(request.body instanceof Buffer)) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL query body is required');
    }
    return nonEmptyQuery(request.body.toString('utf8'), 'application/sparql-query body');
  }
  if (mediaType === SPARQL_UPDATE_MEDIA_TYPE) {
    rejectSparqlWrite('update-body', { contentType: mediaType });
  }
  if (mediaType === FORM_MEDIA_TYPE) {
    if (!isPlainObject(request.body)) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL form body is required');
    }
    for (const name of Object.keys(request.body)) {
      if (name === 'query' || name === 'update') continue;
      if (DATASET_PARAMS.has(name)) rejectDatasetParameter(name);
      throw new NovaError('E_VALIDATION_FAILED', `form field ${name} is not supported here`);
    }
    if (Object.prototype.hasOwnProperty.call(request.body, 'update')) {
      rejectSparqlWrite('update-form', {});
    }
    const query = request.body['query'];
    if (typeof query !== 'string') {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL form field query is required');
    }
    return nonEmptyQuery(query, 'query form field');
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
