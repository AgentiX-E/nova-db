import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type {
  QueryWatermark,
  ServiceFederationConfig,
} from '@agentix-e/novadb-specs';
import type { NovaErrorCode } from '../../errors.ts';
import type { RdfTerm } from '../semantics/ontology.ts';
import type {
  SparqlRemoteSlice,
  SparqlServicePushdownLimits,
  SparqlServiceRequest,
} from '../algebra/sparql.ts';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Sliding window used by the outbound federation quota. */
export const SERVICE_QUOTA_WINDOW_MS = 60_000;
/** Header echoed to remote SPARQL endpoints to identify the caller. */
export const SERVICE_FEDERATION_HEADER = 'x-novadb-federation';

/**
 * Shared outbound federation state: one sliding-window request quota and one
 * monotonic fetch sequence shared by every client bound to the same state.
 */
export class FederationOutboundState {
  readonly #limit: number;
  #timestamps: number[] = [];
  #fetchLsn = 0;

  constructor(quotaPerMinute: number) {
    this.#limit = quotaPerMinute;
  }

  /**
   * Consume one outbound request slot at `now`. Returns null when a slot is
   * available, otherwise the retry-after seconds until the oldest slot expires.
   */
  reserve(now: number): number | null {
    this.#timestamps = this.#timestamps.filter(
      (timestamp) => timestamp > now - SERVICE_QUOTA_WINDOW_MS,
    );
    if (this.#timestamps.length >= this.#limit) {
      const oldest = this.#timestamps[0]!;
      return Math.max(1, Math.ceil((oldest + SERVICE_QUOTA_WINDOW_MS - now) / 1000));
    }
    this.#timestamps.push(now);
    return null;
  }

  /** Next monotonic fetch sequence number for an anchored remote read. */
  nextFetchLsn(): number {
    this.#fetchLsn += 1;
    return this.#fetchLsn;
  }
}

interface ServiceHttpResponse {
  readonly status: number;
  readonly etag: string | null;
  readonly body: string;
}

/** Cross-query SERVICE slice cache counters and current entry count. */
export interface ServiceFederationCacheStats {
  /** Queries served from the cache within its TTL without a network request. */
  readonly ttlHits: number;
  /** Conditional requests answered with `304 Not Modified` and reused from cache. */
  readonly revalidations: number;
  /** Outbound HTTP fetch attempts (successful, failed and revalidated). */
  readonly fetches: number;
  /** Cached slices evicted because the cache exceeded `cache.maxEntries`. */
  readonly evictions: number;
  /** Current number of cached entries. */
  readonly entries: number;
}

interface CachedServiceSlice {
  readonly slice: Extract<SparqlRemoteSlice, { readonly ok: true }>;
  readonly etag: string;
  readonly storedAt: number;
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
  ifNoneMatch: string | null,
): Promise<ServiceHttpResponse> {
  const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers: Record<string, string> = {
    accept: 'application/sparql-results+json',
    'content-type': 'application/sparql-query',
    [SERVICE_FEDERATION_HEADER]: '1',
  };
  if (authToken !== null) headers.authorization = `Bearer ${authToken}`;
  if (ifNoneMatch !== null) headers['if-none-match'] = ifNoneMatch;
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
  readonly #state: FederationOutboundState;
  readonly #cache = new Map<string, CachedServiceSlice>();
  #stats = { ttlHits: 0, revalidations: 0, fetches: 0, evictions: 0 };
  /** Pushdown limits applied to SERVICE seed chunking for this configuration. */
  readonly pushdownLimits: SparqlServicePushdownLimits;

  constructor(
    config: ServiceFederationConfig,
    state = new FederationOutboundState(config.quotaPerMinute),
  ) {
    this.#config = config;
    this.#state = state;
    this.pushdownLimits = config.pushdown;
  }

  /** Snapshot of the cross-query slice cache counters and current entry count. */
  cacheStats(): ServiceFederationCacheStats {
    return { ...this.#stats, entries: this.#cache.size };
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

  #touch(cacheKey: string, entry: CachedServiceSlice): void {
    this.#cache.delete(cacheKey);
    this.#cache.set(cacheKey, entry);
  }

  #store(cacheKey: string, entry: CachedServiceSlice): void {
    if (!this.#config.cache.enabled) return;
    this.#touch(cacheKey, entry);
    while (this.#cache.size > this.#config.cache.maxEntries) {
      const oldest = this.#cache.keys().next().value!;
      this.#cache.delete(oldest);
      this.#stats.evictions += 1;
    }
  }

  async #fetchOne(
    request: SparqlServiceRequest,
    localWatermark: QueryWatermark,
  ): Promise<SparqlRemoteSlice> {
    const iri = request.iri;
    if (iri === null) {
      return sliceFailure(
        'SERVICE_IRI_NOT_ALLOWED',
        `service endpoint variable ?${request.variable ?? '?'} was not resolved to an IRI`,
        { endpointVariable: request.variable },
      );
    }
    const endpointKey = normalizeServiceEndpoint(iri);
    if (endpointKey === null || !this.#config.allow.includes(endpointKey)) {
      return sliceFailure(
        'SERVICE_IRI_NOT_ALLOWED',
        `service endpoint ${iri} is not allowed`,
        { allowKey: iri },
      );
    }
    const cacheKey = `${endpointKey}\u0000${request.query}`;
    const cached = this.#config.cache.enabled ? this.#cache.get(cacheKey) : undefined;
    const now = Date.now();
    if (
      cached !== undefined &&
      this.#config.cache.ttlMs > 0 &&
      now - cached.storedAt < this.#config.cache.ttlMs
    ) {
      this.#stats.ttlHits += 1;
      this.#touch(cacheKey, cached);
      return cached.slice;
    }
    const retryAfterSeconds = this.#state.reserve(now);
    if (retryAfterSeconds !== null) {
      return sliceFailure(
        'SERVICE_QUOTA_EXCEEDED',
        `service quota of ${this.#config.quotaPerMinute} requests per minute is exhausted`,
        { quotaPerMinute: this.#config.quotaPerMinute, retryAfterSeconds },
      );
    }
    this.#stats.fetches += 1;
    const ifNoneMatch = cached === undefined ? null : cached.etag;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#config.timeoutMs);
    try {
      const response = await postSparqlQuery(
        new URL(endpointKey),
        request.query,
        this.#config.authToken,
        controller.signal,
        ifNoneMatch,
      );
      if (response.status === 304) {
        if (cached === undefined) {
          return sliceFailure(
            'FEDERATED_REMOTE_FAILED',
            `service endpoint ${endpointKey} answered 304 without a cached slice`,
            { status: 304 },
          );
        }
        if (response.etag !== null && response.etag !== cached.etag) {
          return sliceFailure(
            'BAD_FEDERATED_RESPONSE',
            `service endpoint ${endpointKey} returned a mismatched ETag on a 304 response`,
            { reason: 'etag-mismatch' },
          );
        }
        const fetchLsn = this.#state.nextFetchLsn();
        const bodyDigest = cached.slice.anchor.bodyDigest;
        const slice: Extract<SparqlRemoteSlice, { readonly ok: true }> = {
          ok: true,
          bindings: cached.slice.bindings,
          anchor: {
            etag: cached.etag,
            bodyDigest,
            fetchSnapshotDigest: `sha256:${sha256Hex(
              JSON.stringify({ iri: endpointKey, etag: cached.etag, bodyDigest, fetchLsn, localWatermark }),
            )}`,
            fetchLsn,
            localWatermark,
            federated: true,
            remoteKnowsLocalWatermark: false,
          },
        };
        this.#stats.revalidations += 1;
        this.#store(cacheKey, { slice, etag: cached.etag, storedAt: Date.now() });
        return slice;
      }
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
      const fetchLsn = this.#state.nextFetchLsn();
      const fetchSnapshotDigest = `sha256:${sha256Hex(
        JSON.stringify({ iri: endpointKey, etag: response.etag, bodyDigest, fetchLsn, localWatermark }),
      )}`;
      const slice: Extract<SparqlRemoteSlice, { readonly ok: true }> = {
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
      this.#store(cacheKey, { slice, etag: response.etag, storedAt: Date.now() });
      return slice;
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
