import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type {
  QueryAnchor,
  QueryWatermark,
  ServiceFederationConfig,
} from '@agentix-e/novadb-specs';
import { NovaError } from '../../errors.ts';
import type { RdfTriple } from '../semantics/ontology.ts';
import { normalizeTriples, parseNQuads, parseNTriples } from '../semantics/ontology.ts';
import { parseTrig, parseTurtle } from '../semantics/turtle.ts';
import { parseRdfXml } from '../semantics/rdfxml.ts';
import {
  RDF_NQUADS_MEDIA_TYPE,
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
} from '../algebra/sparql-results.ts';
import {
  FederationOutboundState,
  compareGenerationTokens,
  createGenerationToken,
  normalizeInvalidationScope,
  normalizeServiceEndpoint,
  parseInvalidationPayload,
  readGenerationHighWater,
  requestInvalidationBus,
  writeGenerationHighWater,
  type FederationInvalidationPublish,
  type FederationInvalidationSync,
  type InvalidationHttpResponse,
  type ServiceFederationCacheStats,
} from './federation.ts';

/** Maximum number of HTTP redirects followed while dereferencing one graph IRI. */
export const REMOTE_GRAPH_MAX_REDIRECTS = 5;
/** RDF media types accepted when dereferencing FROM / FROM NAMED graph IRIs. */
export const REMOTE_GRAPH_MEDIA_TYPES: readonly string[] = [
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  RDF_NQUADS_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
];
/** Accept header sent to remote graph resources. */
export const REMOTE_GRAPH_ACCEPT_HEADER = `${RDF_NTRIPLES_MEDIA_TYPE}, ${RDF_TURTLE_MEDIA_TYPE};q=0.9, ${RDF_XML_MEDIA_TYPE};q=0.8, ${RDF_NQUADS_MEDIA_TYPE};q=0.7, ${RDF_TRIG_MEDIA_TYPE};q=0.7`;

/**
 * Parsed remote RDF document: graph media yield a single graph while dataset
 * media yield default and named graphs separately.
 */
export type RdfDocumentPayload =
  | { readonly kind: 'graph'; readonly triples: readonly RdfTriple[] }
  | {
      readonly kind: 'dataset';
      readonly defaultTriples: readonly RdfTriple[];
      readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
    }
  | { readonly kind: 'unsupported' };

/**
 * Parse one RDF document body by its media type. N-Triples, Turtle and
 * RDF/XML produce a single graph; N-Quads and TriG produce a dataset payload.
 * Unknown media types return `unsupported` so every caller can raise its own
 * named error with its own supported list.
 */
export function parseRdfDocument(
  mediaType: string,
  body: string,
  baseIri: string | null = null,
): RdfDocumentPayload {
  if (mediaType === RDF_NTRIPLES_MEDIA_TYPE) return { kind: 'graph', triples: parseNTriples(body) };
  if (mediaType === RDF_TURTLE_MEDIA_TYPE) {
    return { kind: 'graph', triples: parseTurtle(body, baseIri) };
  }
  if (mediaType === RDF_XML_MEDIA_TYPE) {
    return { kind: 'graph', triples: parseRdfXml(body, baseIri) };
  }
  if (mediaType === RDF_NQUADS_MEDIA_TYPE) {
    const dataset = parseNQuads(body);
    return { kind: 'dataset', defaultTriples: dataset.defaultGraph, namedGraphs: dataset.namedGraphs };
  }
  if (mediaType === RDF_TRIG_MEDIA_TYPE) {
    const dataset = parseTrig(body, baseIri);
    return { kind: 'dataset', defaultTriples: dataset.defaultGraph, namedGraphs: dataset.namedGraphs };
  }
  return { kind: 'unsupported' };
}
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

interface CachedGraphDocument {
  readonly triples: readonly RdfTriple[];
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly bodyDigest: string;
  readonly anchor: QueryAnchor;
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
  readonly storedAt: number;
}

const NO_NAMED_GRAPHS: ReadonlyMap<string, readonly RdfTriple[]> = new Map();

/**
 * Remote RDF document dereferenced for FROM / FROM NAMED, update USING and
 * LOAD plus its fetch anchor. `triples` is the union graph of the document:
 * the graph itself for graph media, or the dataset's default graph merged
 * with every named graph for dataset media (N-Quads, TriG). `namedGraphs`
 * holds the dataset named graphs and is empty for graph documents.
 */
export interface RemoteGraphDocument {
  readonly triples: readonly RdfTriple[];
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
  readonly anchor: QueryAnchor;
}

interface GraphHttpResponse {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly location: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly contentLocation: string | null;
  readonly body: string;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function headerValue(raw: string | undefined): string | null {
  return raw === undefined || raw.length === 0 ? null : raw;
}

function graphMediaType(contentType: string | undefined): string {
  if (contentType === undefined) return RDF_TURTLE_MEDIA_TYPE;
  const mediaType = contentType.split(';')[0]!.trim().toLowerCase();
  return mediaType.length === 0 ? RDF_TURTLE_MEDIA_TYPE : mediaType;
}

function resolveHttpUrl(value: string, base: URL): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

/**
 * Issue one conditional GET for a remote RDF graph document. Only the
 * documented headers are sent; validators come from the caller's cache entry.
 */
function getGraphDocument(
  url: URL,
  authToken: string | null,
  signal: AbortSignal,
  etag: string | null,
  lastModified: string | null,
): Promise<GraphHttpResponse> {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers: Record<string, string> = { accept: REMOTE_GRAPH_ACCEPT_HEADER };
  if (authToken !== null) headers.authorization = `Bearer ${authToken}`;
  if (etag !== null) headers['if-none-match'] = etag;
  else if (lastModified !== null) headers['if-modified-since'] = lastModified;
  return new Promise((resolve, reject) => {
    const request = send(url, { method: 'GET', headers, signal }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        resolve({
          status: Number(response.statusCode),
          contentType: response.headers['content-type'],
          location: headerValue(response.headers.location),
          etag: headerValue(response.headers.etag),
          lastModified: headerValue(response.headers['last-modified']),
          contentLocation: headerValue(response.headers['content-location']),
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

/**
 * Outbound dereferencer for remote RDF graphs referenced by FROM / FROM NAMED.
 * Enforces the federation allowlist before any network I/O and on every
 * redirect hop, shares the outbound quota and fetch sequence with the SERVICE
 * client when given the same state, and caches documents with ETag or
 * Last-Modified validators under `federation.cache`.
 */
export class RemoteGraphClient {
  readonly #config: ServiceFederationConfig;
  readonly #state: FederationOutboundState;
  readonly #graphCache = new Map<string, CachedGraphDocument>();
  readonly #directory: string | null;
  #busGeneration: string | null = null;
  #seenGeneration: string | null = null;
  readonly #scopedGenerations = new Map<string, string>();
  #busSynced = false;
  #lastInvalidationPollAt: number | null = null;
  #stats = { ttlHits: 0, revalidations: 0, fetches: 0, evictions: 0 };

  constructor(
    config: ServiceFederationConfig,
    state = new FederationOutboundState(config.quotaPerMinute, config.endpointQuotas),
  ) {
    this.#config = config;
    this.#state = state;
    this.#directory = config.cache.directory ?? null;
  }

  /** Snapshot of the remote graph cache counters and current entry count. */
  cacheStats(): ServiceFederationCacheStats {
    return { ...this.#stats, entries: this.#graphCache.size };
  }

  /** Drop every cached remote graph document without contacting the bus. */
  invalidateCache(): void {
    this.#graphCache.clear();
  }

  /**
   * Invalidate cached remote graph documents locally and broadcast the fresh
   * generation to the configured cross-volume invalidation bus. Optional
   * `endpoints` scopes the invalidation to those endpoint IRIs; omitted or
   * empty means a global invalidation. A bus failure still leaves the local
   * cache cleared.
   */
  async invalidateCacheEverywhere(
    endpoints?: readonly string[],
  ): Promise<FederationInvalidationPublish> {
    const scope = normalizeInvalidationScope(endpoints);
    const token = createGenerationToken();
    if (scope === null) {
      this.#graphCache.clear();
      this.#scopedGenerations.clear();
    } else {
      for (const endpointKey of scope) {
        this.#scopedGenerations.set(endpointKey, token);
        this.#dropGraphEndpoint(endpointKey);
      }
    }
    const invalidation = this.#config.invalidation;
    if (invalidation === undefined || invalidation.endpoint === null) {
      return { generation: token, published: false };
    }
    let published = false;
    try {
      const endpoint = new URL(invalidation.endpoint);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), invalidation.timeoutMs);
      try {
        const payload =
          scope === null ? { generation: token } : { generation: token, endpoints: scope };
        const response = await requestInvalidationBus(
          endpoint,
          'POST',
          JSON.stringify(payload),
          invalidation.authToken,
          controller.signal,
        );
        published = response.status >= 200 && response.status < 300;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      published = false;
    }
    if (published) {
      if (scope === null) {
        this.#busGeneration = token;
        this.#scopedGenerations.clear();
      }
      this.#seenGeneration = token;
      this.#busSynced = true;
      this.#lastInvalidationPollAt = Date.now();
      writeGenerationHighWater(this.#directory, token);
    }
    return { generation: token, published };
  }

  /**
   * Pull the shared invalidation generation from the cross-volume bus now,
   * ignoring the poll interval. A changed generation clears the affected
   * cached graph documents; generations older than the highest applied one are
   * rejected (no rollback).
   */
  syncInvalidation(): Promise<FederationInvalidationSync> {
    return this.#pullInvalidation(true);
  }

  #dropGraphEndpoint(endpointKey: string): void {
    for (const key of [...this.#graphCache.keys()]) {
      if (normalizeServiceEndpoint(key) === endpointKey) this.#graphCache.delete(key);
    }
  }

  #generationFloor(): string | null {
    const highWater = readGenerationHighWater(this.#directory);
    const seen = this.#seenGeneration;
    if (seen === null) return highWater;
    if (highWater === null) return seen;
    const order = compareGenerationTokens(highWater, seen);
    return order !== null && order > 0 ? highWater : seen;
  }

  async #pullInvalidation(force: boolean): Promise<FederationInvalidationSync> {
    const invalidation = this.#config.invalidation;
    if (invalidation === undefined || invalidation.endpoint === null) {
      return { generation: this.#seenGeneration ?? '', changed: false, synced: false };
    }
    const now = Date.now();
    if (
      !force &&
      this.#lastInvalidationPollAt !== null &&
      now - this.#lastInvalidationPollAt < invalidation.pollIntervalMs
    ) {
      return {
        generation: this.#seenGeneration ?? '',
        changed: false,
        synced: this.#busSynced,
      };
    }
    this.#lastInvalidationPollAt = now;
    let endpoint: URL;
    try {
      endpoint = new URL(invalidation.endpoint);
    } catch {
      this.#busSynced = false;
      return { generation: this.#seenGeneration ?? '', changed: false, synced: false };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), invalidation.timeoutMs);
    let response: InvalidationHttpResponse;
    try {
      response = await requestInvalidationBus(
        endpoint,
        'GET',
        null,
        invalidation.authToken,
        controller.signal,
      );
    } catch {
      this.#busSynced = false;
      return { generation: this.#seenGeneration ?? '', changed: false, synced: false };
    } finally {
      clearTimeout(timer);
    }
    const payload = response.status === 200 ? parseInvalidationPayload(response.body) : null;
    if (payload === null) {
      this.#busSynced = false;
      return { generation: this.#seenGeneration ?? '', changed: false, synced: false };
    }
    const floor = this.#generationFloor();
    if (floor !== null) {
      const order = compareGenerationTokens(payload.generation, floor);
      if (order !== null && order < 0) {
        this.#seenGeneration = floor;
        if (this.#busGeneration === null) this.#busGeneration = floor;
        this.#busSynced = true;
        return { generation: floor, changed: false, synced: true };
      }
    }
    const previous = this.#seenGeneration;
    const changed = previous !== null && previous !== payload.generation;
    this.#seenGeneration = payload.generation;
    this.#busSynced = true;
    const clearAll = previous === null || (changed && payload.endpoints === null);
    if (payload.endpoints === null) {
      this.#busGeneration = payload.generation;
      this.#scopedGenerations.clear();
    } else {
      for (const endpointKey of payload.endpoints) {
        this.#scopedGenerations.set(endpointKey, payload.generation);
      }
    }
    if (clearAll) this.#graphCache.clear();
    else if (changed) {
      for (const endpointKey of payload.endpoints!) this.#dropGraphEndpoint(endpointKey);
    }
    writeGenerationHighWater(this.#directory, payload.generation);
    return { generation: payload.generation, changed, synced: true };
  }

  /** Whether an IRI passes the federation allowlist before any network I/O. */
  isEndpointAllowed(iri: string): boolean {
    const endpointKey = normalizeServiceEndpoint(iri);
    return endpointKey !== null && this.#config.allow.includes(endpointKey);
  }

  /**
   * Dereference one remote RDF graph referenced by FROM / FROM NAMED. The IRI
   * must pass the federation allowlist before any network I/O, every redirect
   * hop must pass the same allowlist, and responses are cached with ETag or
   * Last-Modified validators under `federation.cache`.
   */
  async fetchRemoteGraph(
    iri: string,
    localWatermark: QueryWatermark,
  ): Promise<RemoteGraphDocument> {
    const endpointKey = normalizeServiceEndpoint(iri);
    if (endpointKey === null || !this.#config.allow.includes(endpointKey)) {
      throw new NovaError('SERVICE_IRI_NOT_ALLOWED', `graph source ${iri} is not allowed`, {
        allowKey: iri,
      });
    }
    const target = new URL(iri);
    target.hash = '';
    const cacheKey = target.toString();
    if (this.#config.cache.enabled) await this.#pullInvalidation(false);
    const cached = this.#config.cache.enabled ? this.#graphCache.get(cacheKey) : undefined;
    const now = Date.now();
    if (
      cached !== undefined &&
      this.#config.cache.ttlMs > 0 &&
      now - cached.storedAt < this.#config.cache.ttlMs
    ) {
      this.#stats.ttlHits += 1;
      this.#touchGraph(cacheKey, cached);
      return { triples: cached.triples, namedGraphs: cached.namedGraphs, anchor: cached.anchor };
    }
    const denial = this.#state.reserve(now, endpointKey);
    if (denial !== null) {
      const message =
        denial.scope === 'endpoint'
          ? `service quota of ${denial.limit} requests per minute for endpoint ${endpointKey} is exhausted`
          : `service quota of ${this.#config.quotaPerMinute} requests per minute is exhausted`;
      throw new NovaError('SERVICE_QUOTA_EXCEEDED', message, {
        quotaPerMinute: this.#config.quotaPerMinute,
        retryAfterSeconds: denial.retryAfterSeconds,
        ...(denial.scope === 'endpoint'
          ? { endpoint: endpointKey, endpointQuotaPerMinute: denial.limit }
          : {}),
      });
    }
    this.#stats.fetches += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#config.timeoutMs);
    let fetched: { readonly response: GraphHttpResponse; readonly finalUrl: URL };
    try {
      fetched = await this.#fetchRemoteGraphResponse(target, cached, controller.signal);
    } catch (error) {
      clearTimeout(timer);
      if (error instanceof NovaError) throw error;
      if (controller.signal.aborted) {
        throw new NovaError(
          'SERVICE_TIMEOUT',
          `graph source ${endpointKey} timed out after ${this.#config.timeoutMs} ms`,
          { timeoutMs: this.#config.timeoutMs },
        );
      }
      throw new NovaError('FEDERATED_REMOTE_FAILED', `graph source ${endpointKey} is unreachable`, {
        status: null,
        cause: String(error),
      });
    }
    clearTimeout(timer);
    const response = fetched.response;
    if (response.status === 304) {
      if (cached === undefined) {
        throw new NovaError(
          'FEDERATED_REMOTE_FAILED',
          `graph source ${endpointKey} answered 304 without a cached document`,
          { status: 304 },
        );
      }
      if (cached.etag !== null && response.etag !== null && response.etag !== cached.etag) {
        throw new NovaError(
          'BAD_FEDERATED_RESPONSE',
          `graph source ${endpointKey} returned a mismatched ETag on a 304 response`,
          { reason: 'etag-mismatch' },
        );
      }
      const fetchLsn = this.#state.nextFetchLsn();
      const anchor: QueryAnchor = {
        etag: cached.anchor.etag,
        bodyDigest: cached.bodyDigest,
        fetchSnapshotDigest: `sha256:${sha256Hex(
          JSON.stringify({
            iri: cacheKey,
            etag: cached.anchor.etag,
            bodyDigest: cached.bodyDigest,
            fetchLsn,
            localWatermark,
          }),
        )}`,
        fetchLsn,
        localWatermark,
        federated: true,
        remoteKnowsLocalWatermark: false,
      };
      this.#stats.revalidations += 1;
      this.#storeGraph(cacheKey, { ...cached, anchor, storedAt: Date.now() });
      return { triples: cached.triples, namedGraphs: cached.namedGraphs, anchor };
    }
    if (response.status === 401) {
      throw new NovaError(
        'SERVICE_UNAUTHORIZED',
        `graph source ${endpointKey} rejected the bearer token`,
        { reason: 'remote graph source answered 401' },
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new NovaError(
        'FEDERATED_REMOTE_FAILED',
        `graph source ${endpointKey} answered ${response.status}`,
        { status: response.status },
      );
    }
    const mediaType = graphMediaType(response.contentType);
    let baseIri = fetched.finalUrl.toString();
    if (response.contentLocation !== null) {
      const resolved = resolveHttpUrl(response.contentLocation, fetched.finalUrl);
      if (resolved !== null) baseIri = resolved.toString();
    }
    const parsed = parseRdfDocument(mediaType, response.body, baseIri);
    if (parsed.kind === 'unsupported') {
      throw new NovaError(
        'SPARQL_UNSUPPORTED_MEDIA_TYPE',
        `graph source ${endpointKey} media type is not supported`,
        { contentType: mediaType, supported: REMOTE_GRAPH_MEDIA_TYPES },
      );
    }
    let triples: readonly RdfTriple[];
    let namedGraphs: ReadonlyMap<string, readonly RdfTriple[]> = NO_NAMED_GRAPHS;
    if (parsed.kind === 'dataset') {
      namedGraphs = parsed.namedGraphs;
      triples = normalizeTriples([
        ...parsed.defaultTriples,
        ...[...namedGraphs.values()].flat(),
      ]);
    } else {
      triples = parsed.triples;
    }
    if (triples.length > this.#config.maxPathNodes) {
      throw new NovaError(
        'SPARQL_POISON_GRAPH',
        `graph source ${endpointKey} returned ${triples.length} triples above maxPathNodes ${this.#config.maxPathNodes}`,
        { seen: triples.length, maxNodes: this.#config.maxPathNodes },
      );
    }
    const bodyDigest = `sha256:${sha256Hex(response.body)}`;
    const anchorTag =
      response.etag ??
      response.lastModified ??
      `W/"${bodyDigest.slice('sha256:'.length, 'sha256:'.length + 16)}"`;
    const fetchLsn = this.#state.nextFetchLsn();
    const anchor: QueryAnchor = {
      etag: anchorTag,
      bodyDigest,
      fetchSnapshotDigest: `sha256:${sha256Hex(
        JSON.stringify({ iri: cacheKey, etag: anchorTag, bodyDigest, fetchLsn, localWatermark }),
      )}`,
      fetchLsn,
      localWatermark,
      federated: true,
      remoteKnowsLocalWatermark: false,
    };
    const entry: CachedGraphDocument = {
      triples,
      namedGraphs,
      etag: response.etag,
      lastModified: response.lastModified,
      bodyDigest,
      anchor,
      storedAt: Date.now(),
    };
    if (response.etag !== null || response.lastModified !== null || this.#config.cache.ttlMs > 0) {
      this.#storeGraph(cacheKey, entry);
    }
    return { triples, namedGraphs, anchor };
  }

  async #fetchRemoteGraphResponse(
    target: URL,
    cached: CachedGraphDocument | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly response: GraphHttpResponse; readonly finalUrl: URL }> {
    let current = target;
    const visited = new Set<string>([target.toString()]);
    let hops = 0;
    for (;;) {
      const reply = await getGraphDocument(
        current,
        this.#config.authToken,
        signal,
        cached === undefined ? null : cached.etag,
        cached === undefined ? null : cached.lastModified,
      );
      if (!REDIRECT_STATUSES.has(reply.status)) return { response: reply, finalUrl: current };
      if (reply.location === null) {
        throw new NovaError(
          'FEDERATED_REMOTE_FAILED',
          `graph source ${current.toString()} answered ${reply.status} without a location`,
          { status: reply.status, reason: 'redirect-without-location' },
        );
      }
      const next = resolveHttpUrl(reply.location, current);
      if (next === null) {
        throw new NovaError(
          'FEDERATED_REMOTE_FAILED',
          `graph source ${current.toString()} redirected to an invalid location`,
          { status: reply.status, reason: 'redirect-invalid-location' },
        );
      }
      if (!this.isEndpointAllowed(next.toString())) {
        throw new NovaError(
          'SERVICE_IRI_NOT_ALLOWED',
          `graph source ${next.toString()} is not allowed`,
          { allowKey: next.toString() },
        );
      }
      next.hash = '';
      const nextUrl = next.toString();
      if (visited.has(nextUrl)) {
        throw new NovaError(
          'FEDERATED_REMOTE_FAILED',
          `graph source ${current.toString()} redirects in a loop`,
          { status: reply.status, reason: 'redirect-loop' },
        );
      }
      if (hops >= REMOTE_GRAPH_MAX_REDIRECTS) {
        throw new NovaError(
          'FEDERATED_REMOTE_FAILED',
          `graph source ${current.toString()} exceeded ${REMOTE_GRAPH_MAX_REDIRECTS} redirects`,
          { status: reply.status, reason: 'redirect-limit' },
        );
      }
      visited.add(nextUrl);
      hops += 1;
      current = next;
    }
  }

  #touchGraph(cacheKey: string, entry: CachedGraphDocument): void {
    this.#graphCache.delete(cacheKey);
    this.#graphCache.set(cacheKey, entry);
  }

  #storeGraph(cacheKey: string, entry: CachedGraphDocument): void {
    if (!this.#config.cache.enabled) return;
    this.#touchGraph(cacheKey, entry);
    while (this.#graphCache.size > this.#config.cache.maxEntries) {
      const oldest = this.#graphCache.keys().next().value!;
      this.#graphCache.delete(oldest);
      this.#stats.evictions += 1;
    }
  }
}
