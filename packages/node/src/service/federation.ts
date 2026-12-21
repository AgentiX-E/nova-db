import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type {
  QueryWatermark,
  ServiceFederationConfig,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';
import type { NovaErrorCode } from '../errors.ts';
import type { Engine } from '../store/engine.ts';
import type { RdfTerm } from '../store/ontology.ts';
import type { QueryExecution } from '../store/query.ts';
import type { SparqlRemoteSlice, SparqlServiceRequest } from '../store/sparql.ts';

/** Sliding window used by the outbound SERVICE quota. */
export const SERVICE_QUOTA_WINDOW_MS = 60_000;
/** Header echoed to remote SPARQL endpoints to identify the caller. */
export const SERVICE_FEDERATION_HEADER = 'x-novadb-federation';

interface ServiceHttpResponse {
  readonly status: number;
  readonly etag: string | null;
  readonly body: string;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Normalize a SERVICE endpoint IRI to the `${origin}${pathname}` allowlist key.
 * Returns null for malformed, non-HTTP or credential-bearing IRIs.
 */
export function normalizeServiceEndpoint(iri: string): string | null {
  let url: URL;
  try {
    url = new URL(iri);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  return `${url.origin}${url.pathname}`;
}

/**
 * Issue a SPARQL Protocol query over POST with only the documented headers.
 * Local watermark, manifest and epoch values never leave the process.
 */
function postSparqlQuery(
  endpoint: URL,
  query: string,
  authToken: string | null,
  signal: AbortSignal,
): Promise<ServiceHttpResponse> {
  const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers: Record<string, string> = {
    accept: 'application/sparql-results+json',
    'content-type': 'application/sparql-query',
    [SERVICE_FEDERATION_HEADER]: '1',
  };
  if (authToken !== null) headers.authorization = `Bearer ${authToken}`;
  return new Promise((resolve, reject) => {
    const request = send(endpoint, { method: 'POST', headers, signal }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const etag = response.headers.etag;
        resolve({
          status: Number(response.statusCode),
          etag: typeof etag === 'string' && etag.length > 0 ? etag : null,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    request.on('error', reject);
    request.end(query);
  });
}

function parseRemoteTerm(raw: unknown, variable: string): RdfTerm | string {
  if (!isPlainObject(raw)) return `binding ${variable} is not an object`;
  const type = raw.type;
  const value = raw.value;
  if (typeof type !== 'string' || typeof value !== 'string') {
    return `binding ${variable} must carry string type and value`;
  }
  if (type === 'uri') {
    if (value.length === 0) return `binding ${variable} has an empty IRI`;
    return { kind: 'iri', iri: value };
  }
  if (type === 'literal' || type === 'typed-literal') {
    const datatype = raw.datatype;
    if (datatype !== undefined && typeof datatype !== 'string') {
      return `binding ${variable} has a non-string datatype`;
    }
    const language = raw['xml:lang'];
    if (language !== undefined && typeof language !== 'string') {
      return `binding ${variable} has a non-string language tag`;
    }
    return {
      kind: 'literal',
      value,
      datatype: datatype ?? null,
      language: language ?? null,
    };
  }
  return `binding ${variable} uses unsupported term type ${type}`;
}

type ParsedRemoteBindings =
  | { readonly ok: true; readonly bindings: readonly ReadonlyMap<string, RdfTerm>[] }
  | { readonly ok: false; readonly reason: string };

function parseRemoteBindings(payload: unknown): ParsedRemoteBindings {
  if (!isPlainObject(payload)) return { ok: false, reason: 'response body must be a JSON object' };
  const results = payload.results;
  if (!isPlainObject(results)) return { ok: false, reason: 'response body has no results object' };
  const bindings = results.bindings;
  if (!Array.isArray(bindings)) {
    return { ok: false, reason: 'response body has no results.bindings array' };
  }
  const rows: ReadonlyMap<string, RdfTerm>[] = [];
  for (const row of bindings) {
    if (!isPlainObject(row)) return { ok: false, reason: 'binding row must be an object' };
    const parsed = new Map<string, RdfTerm>();
    for (const [variable, term] of Object.entries(row)) {
      const parsedTerm = parseRemoteTerm(term, variable);
      if (typeof parsedTerm === 'string') return { ok: false, reason: parsedTerm };
      parsed.set(variable, parsedTerm);
    }
    rows.push(parsed);
  }
  return { ok: true, bindings: rows };
}

function sliceFailure(
  code: NovaErrorCode,
  message: string,
  details: Readonly<Record<string, unknown>>,
): SparqlRemoteSlice {
  return { ok: false, error: { code, message, details } };
}

/**
 * Outbound SPARQL SERVICE client: enforces the endpoint allowlist, a sliding
 * quota window, a per-fetch timeout and ETag snapshot anchoring, and returns
 * frozen immutable slices keyed by request key. All remote jitter is contained
 * here; the deterministic evaluator only sees the frozen slices.
 */
export class ServiceFederationClient {
  readonly #config: ServiceFederationConfig;
  #timestamps: number[] = [];
  #fetchLsn = 0;

  constructor(config: ServiceFederationConfig) {
    this.#config = config;
  }

  async fetchAll(
    requests: readonly SparqlServiceRequest[],
    localWatermark: QueryWatermark,
  ): Promise<ReadonlyMap<string, SparqlRemoteSlice>> {
    const slices = new Map<string, SparqlRemoteSlice>();
    const shared = new Map<string, SparqlRemoteSlice>();
    for (const request of requests) {
      const shareKey = `${request.iri}\u0000${request.query}`;
      let slice = shared.get(shareKey);
      if (slice === undefined) {
        slice = await this.#fetchOne(request, localWatermark);
        shared.set(shareKey, slice);
      }
      slices.set(request.key, slice);
    }
    return slices;
  }

  async #fetchOne(
    request: SparqlServiceRequest,
    localWatermark: QueryWatermark,
  ): Promise<SparqlRemoteSlice> {
    const endpointKey = normalizeServiceEndpoint(request.iri);
    if (endpointKey === null || !this.#config.allow.includes(endpointKey)) {
      return sliceFailure(
        'SERVICE_IRI_NOT_ALLOWED',
        `service endpoint ${request.iri} is not allowed`,
        { allowKey: request.iri },
      );
    }
    const now = Date.now();
    this.#timestamps = this.#timestamps.filter(
      (timestamp) => timestamp > now - SERVICE_QUOTA_WINDOW_MS,
    );
    if (this.#timestamps.length >= this.#config.quotaPerMinute) {
      const oldest = this.#timestamps[0]!;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + SERVICE_QUOTA_WINDOW_MS - now) / 1000),
      );
      return sliceFailure(
        'SERVICE_QUOTA_EXCEEDED',
        `service quota of ${this.#config.quotaPerMinute} requests per minute is exhausted`,
        { quotaPerMinute: this.#config.quotaPerMinute, retryAfterSeconds },
      );
    }
    this.#timestamps.push(now);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#config.timeoutMs);
    try {
      const response = await postSparqlQuery(
        new URL(endpointKey),
        request.query,
        this.#config.authToken,
        controller.signal,
      );
      if (response.status === 401) {
        return sliceFailure(
          'SERVICE_UNAUTHORIZED',
          `service endpoint ${endpointKey} rejected the bearer token`,
          { reason: 'remote endpoint answered 401' },
        );
      }
      if (response.status !== 200) {
        return sliceFailure(
          'FEDERATED_REMOTE_FAILED',
          `service endpoint ${endpointKey} answered ${response.status}`,
          { status: response.status },
        );
      }
      if (response.etag === null) {
        return sliceFailure(
          'FEDERATED_SNAPSHOT_UNANCHORED',
          `service endpoint ${endpointKey} did not provide an ETag snapshot anchor`,
          { detail: 'endpoint did not provide a freezeable version identifier' },
        );
      }
      let payload: unknown;
      try {
        payload = JSON.parse(response.body) as unknown;
      } catch {
        return sliceFailure(
          'BAD_FEDERATED_RESPONSE',
          `service endpoint ${endpointKey} returned invalid JSON`,
          { reason: 'body is not valid JSON' },
        );
      }
      const parsed = parseRemoteBindings(payload);
      if (!parsed.ok) {
        return sliceFailure(
          'BAD_FEDERATED_RESPONSE',
          `service endpoint ${endpointKey} returned a malformed SPARQL result: ${parsed.reason}`,
          { reason: parsed.reason },
        );
      }
      const bindings = parsed.bindings;
      if (bindings.length > this.#config.maxPathNodes) {
        return sliceFailure(
          'SPARQL_POISON_GRAPH',
          `service endpoint ${endpointKey} returned ${bindings.length} bindings above maxPathNodes ${this.#config.maxPathNodes}`,
          { seen: bindings.length, maxNodes: this.#config.maxPathNodes },
        );
      }
      const bodyDigest = `sha256:${sha256Hex(response.body)}`;
      this.#fetchLsn += 1;
      const fetchLsn = this.#fetchLsn;
      const fetchSnapshotDigest = `sha256:${sha256Hex(
        JSON.stringify({ iri: endpointKey, etag: response.etag, bodyDigest, fetchLsn, localWatermark }),
      )}`;
      return {
        ok: true,
        bindings,
        anchor: {
          etag: response.etag,
          bodyDigest,
          fetchSnapshotDigest,
          fetchLsn,
          localWatermark,
          federated: true,
          remoteKnowsLocalWatermark: false,
        },
      };
    } catch (error) {
      if (controller.signal.aborted) {
        return sliceFailure(
          'SERVICE_TIMEOUT',
          `service endpoint ${endpointKey} timed out after ${this.#config.timeoutMs} ms`,
          { timeoutMs: this.#config.timeoutMs },
        );
      }
      return sliceFailure(
        'FEDERATED_REMOTE_FAILED',
        `service endpoint ${endpointKey} is unreachable`,
        { status: null, cause: String(error) },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Execute a query request, prefetching frozen SERVICE slices when the request
 * is a validated SPARQL query that references one or more remote endpoints.
 */
export async function queryWithServiceFederation(
  engine: Engine,
  client: ServiceFederationClient,
  body: unknown,
  tenant: string,
): Promise<QueryExecution> {
  const requests = engine.inspectServices(body, tenant);
  if (requests.length === 0) return engine.query(body, tenant);
  const localWatermark: QueryWatermark = {
    groupId: '1',
    lsn: engine.lsn,
    publishedWatermark: engine.lsn,
  };
  const remote = await client.fetchAll(requests, localWatermark);
  return engine.query(body, tenant, { remote });
}
