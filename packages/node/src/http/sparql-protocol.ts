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
  parseNQuads,
  parseNTriples,
  parseRdfXml,
  parseTrig,
  parseTurtle,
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
const USING_PARAMS: ReadonlySet<string> = new Set(['using-graph-uri', 'using-named-graph-uri']);
const SPARQL_UPDATE_PARAMS: ReadonlySet<string> = USING_PARAMS;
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

/** Resolved SPARQL Protocol update request: update text plus optional USING dataset. */
export interface ResolvedSparqlUpdate {
  readonly text: string;
  readonly using: SparqlDatasetSelection | null;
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
  const mediaType = mediaTypeOf(request.contentType);
  if (mediaType === SPARQL_UPDATE_MEDIA_TYPE) {
    if (!(request.body instanceof Buffer)) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL update body is required');
    }
    return {
      text: nonEmptyUpdate(request.body.toString('utf8'), 'application/sparql-update body'),
      using: datasetSelection(urlUsing, urlUsingNamed),
    };
  }
  if (mediaType === FORM_MEDIA_TYPE) {
    if (urlUsing.length > 0 || urlUsingNamed.length > 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'SPARQL Update form requests must carry using parameters in the form body',
      );
    }
    if (!isPlainObject(request.body)) {
      throw new NovaError('E_VALIDATION_FAILED', 'SPARQL form body is required');
    }
    for (const name of Object.keys(request.body)) {
      if (name === 'update' || USING_PARAMS.has(name)) continue;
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
    return {
      text: nonEmptyUpdate(update, 'update form field'),
      using: datasetSelection(formUsing, formUsingNamed),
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

function parseGraphStoreDocument(
  contentType: string | undefined,
  text: string,
  target: string | null,
): readonly RdfTriple[] {
  const mediaType = mediaTypeOf(contentType);
  if (mediaType === RDF_NTRIPLES_MEDIA_TYPE) return parseNTriples(text);
  if (mediaType === RDF_TURTLE_MEDIA_TYPE) return parseTurtle(text);
  if (mediaType === RDF_XML_MEDIA_TYPE) return parseRdfXml(text);
  if (mediaType === RDF_NQUADS_MEDIA_TYPE || mediaType === RDF_TRIG_MEDIA_TYPE) {
    const dataset = mediaType === RDF_NQUADS_MEDIA_TYPE ? parseNQuads(text) : parseTrig(text);
    if (target === null) {
      if (dataset.namedGraphs.size > 0) graphStoreTargetMismatch(mediaType);
      return dataset.defaultGraph;
    }
    for (const iri of dataset.namedGraphs.keys()) {
      if (iri !== target) graphStoreTargetMismatch(mediaType);
    }
    if (dataset.defaultGraph.length > 0) graphStoreTargetMismatch(mediaType);
    return dataset.namedGraphs.get(target) ?? [];
  }
  unsupportedGraphStoreMedia(contentType, GRAPH_STORE_INPUT_TYPES);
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
];

/** True for a POST /sparql/graph request carrying multipart/form-data. */
export function isGraphStoreMultipart(request: SparqlProtocolRequest): boolean {
  return request.method === 'POST' && mediaTypeOf(request.contentType) === 'multipart/form-data';
}

function multipartMalformed(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', `malformed multipart Graph Store body: ${detail}`);
}

function multipartBoundary(contentType: string | undefined): string {
  const match = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? '');
  const boundary = match?.[1] ?? match?.[2];
  if (boundary === undefined || boundary.length === 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'multipart/form-data requires a boundary parameter',
    );
  }
  return boundary;
}

interface MultipartRawPart {
  readonly headers: string;
  readonly body: Buffer;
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
    const headers = body.subarray(cursor, headerEnd).toString('utf8');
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

function parseMultipartHeaders(text: string): {
  readonly disposition: string | undefined;
  readonly contentType: string | undefined;
} {
  let disposition: string | undefined;
  let contentType: string | undefined;
  for (const line of text.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === 'content-disposition') disposition = value;
    else if (name === 'content-type') contentType = value;
  }
  return { disposition, contentType };
}

function multipartPartName(disposition: string | undefined): string | null {
  if (disposition === undefined) return null;
  if (!/^form-data\b/i.test(disposition)) {
    multipartMalformed('Content-Disposition must be form-data');
  }
  const match = /;\s*name=(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(disposition);
  if (match === null) return null;
  const raw = match[1] ?? match[2]!;
  return raw.replace(/\\(.)/g, '$1');
}

function multipartPartMediaType(
  contentType: string | undefined,
  disposition: string | undefined,
): string {
  const declared = mediaTypeOf(contentType);
  if (declared.length > 0) return declared;
  const filename = /filename=(?:"([^"]*)"|([^;\s]+))/i.exec(disposition ?? '');
  const lower = (filename?.[1] ?? filename?.[2] ?? '').toLowerCase();
  if (lower.endsWith('.ttl')) return RDF_TURTLE_MEDIA_TYPE;
  if (lower.endsWith('.nt')) return RDF_NTRIPLES_MEDIA_TYPE;
  return RDF_XML_MEDIA_TYPE;
}

function parseMultipartRdf(mediaType: string, text: string, contentType: string | undefined): readonly RdfTriple[] {
  if (mediaType === RDF_NTRIPLES_MEDIA_TYPE) return parseNTriples(text);
  if (mediaType === RDF_TURTLE_MEDIA_TYPE) return parseTurtle(text);
  if (mediaType === RDF_XML_MEDIA_TYPE) return parseRdfXml(text);
  unsupportedGraphStoreMedia(contentType, GRAPH_STORE_MULTIPART_TYPES);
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

/**
 * Resolve a multipart/form-data Graph Store POST into one RDF merge edit per
 * part. Each part is an RDF document identified by the Content-Disposition
 * `name` parameter: an absolute graph IRI, `default` or an absent name for the
 * default graph. Parts are merged in order and blank nodes are standardized
 * apart per part. All parts must parse before the caller commits a revision.
 */
export function resolveGraphStoreMultipart(
  request: SparqlProtocolRequest,
): readonly ResolvedGraphStorePart[] {
  if (!isGraphStoreMultipart(request)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'Graph Store multipart requests must be POST with multipart/form-data',
    );
  }
  for (const name of request.url.searchParams.keys()) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query parameter ${name} is not supported with multipart Graph Store requests`,
    );
  }
  const boundary = multipartBoundary(request.contentType);
  const body = request.body instanceof Buffer ? request.body : Buffer.alloc(0);
  const rawParts = splitMultipartBody(body, boundary);
  const parts: ResolvedGraphStorePart[] = [];
  for (let index = 0; index < rawParts.length; index += 1) {
    const raw = rawParts[index]!;
    const headers = parseMultipartHeaders(raw.headers);
    const name = multipartPartName(headers.disposition);
    let target: string | null = null;
    if (name !== null && name !== '' && name.toLowerCase() !== 'default') {
      if (!ABSOLUTE_IRI_PATTERN.test(name)) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'multipart Graph Store part name must be an absolute graph IRI or default',
          { name },
        );
      }
      target = name;
    }
    const mediaType = multipartPartMediaType(headers.contentType, headers.disposition);
    const triples = parseMultipartRdf(mediaType, raw.body.toString('utf8'), headers.contentType);
    parts.push({ target, triples: separatePartBlankNodes(triples, index) });
  }
  return parts;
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
