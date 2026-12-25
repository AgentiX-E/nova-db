import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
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
/** Lock directory guarding shared cache maintenance across processes. */
export const SERVICE_CACHE_LOCK_FILE = '.lock';
/** File carrying the shared cache invalidation generation token. */
export const SERVICE_CACHE_GENERATION_FILE = '.generation';
/**
 * File carrying the highest sortable invalidation generation ever applied in a
 * shared cache directory, so a restarted client rejects bus rollbacks.
 */
export const SERVICE_CACHE_HIGH_WATER_FILE = '.high-water';
/** Prefix of locally minted, timestamp-ordered invalidation generations. */
const GENERATION_TOKEN_PREFIX = 'novadb-gen:';
/** `novadb-gen:<14-digit epoch ms>:<16 hex nonce>` */
const GENERATION_TOKEN_PATTERN = /^novadb-gen:(\d{14}):[0-9a-f]{16}$/;
/** Age after which a leftover shared cache lock is considered stale. */
export const SERVICE_CACHE_LOCK_STALE_MS = 30_000;

/**
 * Mint a locally ordered invalidation generation token. The embedded epoch
 * millisecond prefix lets peers detect and ignore older, rolled-back tokens.
 */
export function createGenerationToken(now = Date.now()): string {
  return `${GENERATION_TOKEN_PREFIX}${String(now).padStart(14, '0')}:${randomBytes(8).toString('hex')}`;
}

/**
 * Compare the embedded timestamps of two minted generation tokens. Returns
 * `-1`, `0` or `1`, or `null` when either token is opaque (external bus tokens
 * are compared by equality only).
 */
export function compareGenerationTokens(left: string, right: string): number | null {
  const leftMatch = GENERATION_TOKEN_PATTERN.exec(left);
  const rightMatch = GENERATION_TOKEN_PATTERN.exec(right);
  if (leftMatch === null || rightMatch === null) return null;
  const leftMs = Number(leftMatch[1]);
  const rightMs = Number(rightMatch[1]);
  if (leftMs < rightMs) return -1;
  if (leftMs > rightMs) return 1;
  return 0;
}

/**
 * Normalize an optional invalidation endpoint scope. An absent or empty scope
 * means a global invalidation (`null`); otherwise every entry is normalized to
 * its allowlist key, invalid entries are dropped and duplicates removed. A
 * non-empty input with no valid entries yields an empty scope, which matches
 * nothing.
 */
export function normalizeInvalidationScope(
  endpoints?: readonly string[],
): readonly string[] | null {
  if (endpoints === undefined || endpoints.length === 0) return null;
  const keys: string[] = [];
  for (const entry of endpoints) {
    const key = normalizeServiceEndpoint(entry);
    if (key !== null && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/**
 * Parse a bus payload `{generation, endpoints?}`. Returns null for malformed
 * payloads; `endpoints` is null for a global invalidation or the normalized
 * endpoint scope when present.
 */
export function parseInvalidationPayload(
  body: string,
): { readonly generation: string; readonly endpoints: readonly string[] | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || typeof parsed.generation !== 'string') return null;
  if (parsed.endpoints === undefined) return { generation: parsed.generation, endpoints: null };
  if (!Array.isArray(parsed.endpoints)) return null;
  const endpoints: string[] = [];
  for (const entry of parsed.endpoints) {
    if (typeof entry !== 'string') return null;
    const key = normalizeServiceEndpoint(entry);
    if (key === null) return null;
    if (!endpoints.includes(key)) endpoints.push(key);
  }
  return { generation: parsed.generation, endpoints };
}

/** Read the persisted high-water generation token from a shared cache directory. */
export function readGenerationHighWater(directory: string | null): string | null {
  if (directory === null) return null;
  try {
    const raw = readFileSync(join(directory, SERVICE_CACHE_HIGH_WATER_FILE), 'utf8').trim();
    return raw.length === 0 ? null : raw;
  } catch {
    return null;
  }
}

/**
 * Persist a generation token as the directory high-water mark when it is newer
 * than the stored token. Opaque tokens never advance the mark; filesystem
 * errors are ignored because invalidation is best effort.
 */
export function writeGenerationHighWater(directory: string | null, token: string): void {
  if (directory === null) return;
  if (!GENERATION_TOKEN_PATTERN.test(token)) return;
  const current = readGenerationHighWater(directory);
  if (current !== null) {
    const order = compareGenerationTokens(token, current);
    if (order !== null && order <= 0) return;
  }
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, SERVICE_CACHE_HIGH_WATER_FILE);
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmp, token, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // High-water persistence is best effort.
  }
}

/** Denial returned when a global or per-endpoint federation quota window is full. */
export interface FederationQuotaDenial {
  /** Seconds until a slot in the blocking window expires. */
  readonly retryAfterSeconds: number;
  /** Which window blocked the request. */
  readonly scope: 'global' | 'endpoint';
  /** Requests-per-minute limit of the blocking window. */
  readonly limit: number;
}

/**
 * Shared outbound federation state: one sliding-window request quota, optional
 * per-endpoint sliding windows layered under the global quota, and one
 * monotonic fetch sequence shared by every client bound to the same state.
 */
export class FederationOutboundState {
  readonly #limit: number;
  readonly #endpointLimits: ReadonlyMap<string, number>;
  #timestamps: number[] = [];
  readonly #endpointTimestamps = new Map<string, number[]>();
  #fetchLsn = 0;

  constructor(quotaPerMinute: number, endpointQuotas: Readonly<Record<string, number>> = {}) {
    this.#limit = quotaPerMinute;
    this.#endpointLimits = new Map(Object.entries(endpointQuotas));
  }

  /**
   * Consume one outbound request slot at `now` for an optional endpoint. Both
   * the global window and the endpoint window must have room; a denied request
   * consumes no slot from either window. Returns null when a slot is available,
   * otherwise the retry-after seconds until the oldest slot in the blocking
   * window expires.
   */
  reserve(now: number, endpointKey?: string): FederationQuotaDenial | null {
    this.#timestamps = this.#timestamps.filter(
      (timestamp) => timestamp > now - SERVICE_QUOTA_WINDOW_MS,
    );
    if (this.#timestamps.length >= this.#limit) {
      const oldest = this.#timestamps[0]!;
      return {
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + SERVICE_QUOTA_WINDOW_MS - now) / 1000)),
        scope: 'global',
        limit: this.#limit,
      };
    }
    const endpointLimit =
      endpointKey === undefined ? undefined : this.#endpointLimits.get(endpointKey);
    if (endpointKey !== undefined && endpointLimit !== undefined) {
      const window = (this.#endpointTimestamps.get(endpointKey) ?? []).filter(
        (timestamp) => timestamp > now - SERVICE_QUOTA_WINDOW_MS,
      );
      this.#endpointTimestamps.set(endpointKey, window);
      if (window.length >= endpointLimit) {
        const oldest = window[0]!;
        return {
          retryAfterSeconds: Math.max(1, Math.ceil((oldest + SERVICE_QUOTA_WINDOW_MS - now) / 1000)),
          scope: 'endpoint',
          limit: endpointLimit,
        };
      }
      window.push(now);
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
  readonly body: string;
}

/** Observed per-endpoint cost samples driving adaptive SERVICE pushdown. */
export interface ServiceFederationCostStats {
  readonly samples: number;
  readonly avgLatencyMs: number;
  /** Nearest-rank 50th percentile latency across all retained endpoint samples. */
  readonly latencyP50Ms: number;
  /** Nearest-rank 95th percentile latency across all retained endpoint samples. */
  readonly latencyP95Ms: number;
  /** Nearest-rank 99th percentile latency across all retained endpoint samples. */
  readonly latencyP99Ms: number;
  readonly avgRows: number;
  readonly errorRate: number;
}

interface EndpointCostAccumulator {
  samples: number;
  avgLatencyMs: number;
  avgRows: number;
  errorRate: number;
  /** Sliding window of raw latency samples retained for percentile estimates. */
  readonly latencies: number[];
}

const COST_EWMA_WEIGHT = 0.3;
/** Maximum raw latency samples retained per endpoint for percentile estimates. */
export const SERVICE_COST_LATENCY_WINDOW = 64;

function nearestRankPercentile(sorted: readonly number[], percentile: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}

/**
 * Select pushdown chunk rows for the next request from observed endpoint cost
 * samples. Risk is the maximum of p95-latency-to-timeout, rows-to-path-node
 * and error-rate ratios; the configured chunk rows shrink by `1 - risk` down
 * to a quarter of the configured value. Tail latency (nearest-rank p95) drives
 * the latency term so sporadic slow responses bound the pushed chunk size even
 * when the EWMA average stays low. Samples are empty before the first fetch,
 * in which case the configured limits are returned unchanged.
 */
export function adaptivePushdownLimits(
  configured: SparqlServicePushdownLimits,
  stats: ServiceFederationCostStats,
  timeoutMs: number,
  maxPathNodes: number,
): SparqlServicePushdownLimits {
  if (stats.samples === 0) return { maxRows: configured.maxRows, maxChunks: configured.maxChunks };
  const latencyRisk = stats.latencyP95Ms / Math.max(1, timeoutMs);
  const rowRisk = stats.avgRows / Math.max(1, maxPathNodes);
  const risk = Math.min(1, Math.max(latencyRisk, rowRisk, stats.errorRate));
  const factor = Math.max(0.25, 1 - risk);
  const maxRows = Math.max(
    1,
    Math.min(configured.maxRows, Math.ceil(configured.maxRows * factor)),
  );
  return { maxRows, maxChunks: configured.maxChunks };
}

/** Result of pulling the cross-volume invalidation generation before a fetch. */
export interface FederationInvalidationSync {
  /** Bus generation known after the pull (empty when none was ever synced). */
  readonly generation: string;
  /** True when the pulled generation differed from the previously synced one. */
  readonly changed: boolean;
  /** False when the protocol is unconfigured or the bus call failed. */
  readonly synced: boolean;
}

/** Result of broadcasting a local invalidation to the cross-volume bus. */
export interface FederationInvalidationPublish {
  /** Fresh local invalidation token written before the broadcast. */
  readonly generation: string;
  /** True when the invalidation bus accepted the published generation. */
  readonly published: boolean;
}

/** Raw status and body of an invalidation bus call. */
export interface InvalidationHttpResponse {
  readonly status: number;
  readonly body: string;
}

/** Upper bound on the JSON acknowledgement read from the invalidation bus. */
const INVALIDATION_MAX_BODY_BYTES = 64 * 1024;

/** Issue one authenticated JSON request to the cross-volume invalidation bus. */
export function requestInvalidationBus(
  endpoint: URL,
  method: 'GET' | 'POST',
  payload: string | null,
  authToken: string | null,
  signal: AbortSignal,
): Promise<InvalidationHttpResponse> {
  const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers: Record<string, string> = {
    accept: 'application/json',
    [SERVICE_FEDERATION_HEADER]: '1',
  };
  if (payload !== null) headers['content-type'] = 'application/json';
  if (authToken !== null) headers.authorization = `Bearer ${authToken}`;
  return new Promise((resolve, reject) => {
    const request = send(endpoint, { method, headers, signal }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > INVALIDATION_MAX_BODY_BYTES) {
          response.destroy();
          reject(new Error('invalidation bus response exceeds the body limit'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        resolve({
          status: Number(response.statusCode),
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    request.on('error', reject);
    if (payload === null) request.end();
    else request.end(payload);
  });
}

function emptyCostStats(): ServiceFederationCostStats {
  return {
    samples: 0,
    avgLatencyMs: 0,
    latencyP50Ms: 0,
    latencyP95Ms: 0,
    latencyP99Ms: 0,
    avgRows: 0,
    errorRate: 0,
  };
}

function aggregateCostStats(entries: Iterable<EndpointCostAccumulator>): ServiceFederationCostStats {
  let samples = 0;
  let latency = 0;
  let rows = 0;
  let errors = 0;
  const latencies: number[] = [];
  for (const entry of entries) {
    samples += entry.samples;
    latency += entry.avgLatencyMs * entry.samples;
    rows += entry.avgRows * entry.samples;
    errors += entry.errorRate * entry.samples;
    latencies.push(...entry.latencies);
  }
  if (samples === 0) return emptyCostStats();
  latencies.sort((left, right) => left - right);
  return {
    samples,
    avgLatencyMs: latency / samples,
    latencyP50Ms: nearestRankPercentile(latencies, 50),
    latencyP95Ms: nearestRankPercentile(latencies, 95),
    latencyP99Ms: nearestRankPercentile(latencies, 99),
    avgRows: rows / samples,
    errorRate: errors / samples,
  };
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
  readonly #cost = new Map<string, EndpointCostAccumulator>();
  readonly #directory: string | null;
  readonly #monotonic: () => number;
  #generation = '';
  #generationLoaded = false;
  #busGeneration: string | null = null;
  #seenGeneration: string | null = null;
  readonly #scopedGenerations = new Map<string, string>();
  #busSynced = false;
  #lastInvalidationPollAt: number | null = null;
  #stats = { ttlHits: 0, revalidations: 0, fetches: 0, evictions: 0 };

  constructor(
    config: ServiceFederationConfig,
    state = new FederationOutboundState(config.quotaPerMinute, config.endpointQuotas),
    monotonic: () => number = () => performance.now(),
  ) {
    this.#config = config;
    this.#state = state;
    this.#directory = config.cache.directory ?? null;
    this.#monotonic = monotonic;
  }

  /**
   * Pushdown limits applied to SERVICE seed chunking. With adaptive pushdown
   * enabled the chunk rows shrink when observed latency, row counts or error
   * rates approach the configured budgets; the configured values are upper
   * bounds and are returned unchanged before the first sample.
   */
  get pushdownLimits(): SparqlServicePushdownLimits {
    const configured: SparqlServicePushdownLimits = {
      maxRows: this.#config.pushdown.maxRows,
      maxChunks: this.#config.pushdown.maxChunks,
    };
    if (this.#config.pushdown.adaptive !== true) return configured;
    return adaptivePushdownLimits(
      configured,
      this.#aggregateCost(),
      this.#config.timeoutMs,
      this.#config.maxPathNodes,
    );
  }

  /** Snapshot of the cross-query slice cache counters and current entry count. */
  cacheStats(): ServiceFederationCacheStats {
    return { ...this.#stats, entries: this.#cache.size };
  }

  /**
   * Snapshot of observed per-endpoint cost aggregates, including nearest-rank
   * latency percentiles over the retained sample window of each endpoint.
   */
  costStats(): ServiceFederationCostStats {
    return this.#aggregateCost();
  }

  /**
   * Cost snapshot for one endpoint IRI, normalized to its allowlist key.
   * Endpoints without samples return zeroed stats.
   */
  endpointCost(iri: string): ServiceFederationCostStats {
    const key = normalizeServiceEndpoint(iri) ?? iri;
    const entry = this.#cost.get(key);
    return entry === undefined ? emptyCostStats() : aggregateCostStats([entry]);
  }

  /**
   * Latency pressure of one endpoint: nearest-rank p95 latency divided by the
   * configured request timeout, clamped to `[0, 1]`. Undefined before the first
   * sample so callers can fall back to a neutral cost.
   */
  endpointRisk(iri: string): number | undefined {
    const stats = this.endpointCost(iri);
    if (stats.samples === 0) return undefined;
    return Math.min(1, stats.latencyP95Ms / Math.max(1, this.#config.timeoutMs));
  }

  /**
   * Drop cached SERVICE slices. A shared cache directory receives a new
   * invalidation generation atomically, so every client sharing the directory
   * clears its in-memory entries on its next lookup and ignores slices
   * persisted under older generations. Process-local caches are cleared
   * directly. This never contacts the cross-volume bus; use
   * `invalidateCacheEverywhere()` to also publish the generation.
   */
  invalidateCache(): void {
    this.#clearLocal(createGenerationToken());
  }

  /**
   * Invalidate locally and broadcast the fresh generation to the configured
   * cross-volume invalidation bus. Returns the token and whether the bus
   * accepted it; a bus failure still leaves the local cache cleared. Optional
   * `endpoints` scopes the invalidation to those endpoint IRIs (normalized to
   * allowlist keys); omitted or empty means a global invalidation.
   */
  async invalidateCacheEverywhere(
    endpoints?: readonly string[],
  ): Promise<FederationInvalidationPublish> {
    const scope = normalizeInvalidationScope(endpoints);
    const token = createGenerationToken();
    if (scope === null) this.#clearLocal(token);
    else this.#clearScopedLocal(token, scope);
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
   * in-memory cache entries and makes persisted slices from the older bus
   * generation ignored; a scoped generation only affects its listed endpoints.
   * Generations older than the highest applied one are rejected (no rollback).
   */
  syncInvalidation(): Promise<FederationInvalidationSync> {
    return this.#pullInvalidation(true);
  }

  #clearLocal(token: string): void {
    this.#cache.clear();
    this.#scopedGenerations.clear();
    if (this.#directory === null) return;
    try {
      mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
      const file = join(this.#directory, SERVICE_CACHE_GENERATION_FILE);
      const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      writeFileSync(tmp, token, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, file);
      this.#syncGeneration();
    } catch {
      // Invalidation is best effort; the local in-memory cache is already cleared.
    }
  }

  #clearScopedLocal(token: string, scope: readonly string[]): void {
    for (const endpointKey of scope) {
      this.#scopedGenerations.set(endpointKey, token);
      this.#dropEndpoint(endpointKey);
    }
  }

  #dropEndpoint(endpointKey: string): void {
    const prefix = `${endpointKey}\u0000`;
    for (const key of [...this.#cache.keys()]) {
      if (key.startsWith(prefix)) this.#cache.delete(key);
    }
  }

  #effectiveGeneration(endpointKey: string): string | null {
    return this.#scopedGenerations.get(endpointKey) ?? this.#busGeneration;
  }

  #generationFloor(): string | null {
    const highWater = readGenerationHighWater(this.#directory);
    const seen = this.#seenGeneration;
    if (seen === null) return highWater;
    if (highWater === null) return seen;
    const order = compareGenerationTokens(highWater, seen);
    return order !== null && order > 0 ? highWater : seen;
  }

  #rejectRollback(generation: string): string | null {
    const floor = this.#generationFloor();
    if (floor === null) return null;
    const order = compareGenerationTokens(generation, floor);
    if (order === null || order >= 0) return null;
    this.#seenGeneration = floor;
    if (this.#busGeneration === null) this.#busGeneration = floor;
    return floor;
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
    const floor = this.#rejectRollback(payload.generation);
    if (floor !== null) {
      this.#busSynced = true;
      return { generation: floor, changed: false, synced: true };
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
    if (clearAll) this.#cache.clear();
    else if (changed) {
      for (const endpointKey of payload.endpoints!) this.#dropEndpoint(endpointKey);
    }
    writeGenerationHighWater(this.#directory, payload.generation);
    return { generation: payload.generation, changed, synced: true };
  }

  #syncGeneration(): void {
    if (this.#directory === null) return;
    let current = '';
    try {
      current = readFileSync(join(this.#directory, SERVICE_CACHE_GENERATION_FILE), 'utf8');
    } catch {
      current = '';
    }
    if (!this.#generationLoaded) {
      this.#generationLoaded = true;
      this.#generation = current;
      return;
    }
    if (current !== this.#generation) {
      this.#generation = current;
      this.#cache.clear();
    }
  }

  #observe(endpointKey: string, latencyMs: number, rows: number, failed: boolean): void {
    const prior = this.#cost.get(endpointKey);
    if (prior === undefined) {
      this.#cost.set(endpointKey, {
        samples: 1,
        avgLatencyMs: latencyMs,
        avgRows: rows,
        errorRate: failed ? 1 : 0,
        latencies: [latencyMs],
      });
      return;
    }
    prior.samples += 1;
    prior.avgLatencyMs =
      prior.avgLatencyMs * (1 - COST_EWMA_WEIGHT) + latencyMs * COST_EWMA_WEIGHT;
    prior.avgRows = prior.avgRows * (1 - COST_EWMA_WEIGHT) + rows * COST_EWMA_WEIGHT;
    prior.errorRate = prior.errorRate * (1 - COST_EWMA_WEIGHT) + (failed ? 1 : 0) * COST_EWMA_WEIGHT;
    prior.latencies.push(latencyMs);
    if (prior.latencies.length > SERVICE_COST_LATENCY_WINDOW) prior.latencies.shift();
  }

  #aggregateCost(): ServiceFederationCostStats {
    return aggregateCostStats(this.#cost.values());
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

  #remember(cacheKey: string, entry: CachedServiceSlice): void {
    this.#touch(cacheKey, entry);
    while (this.#cache.size > this.#config.cache.maxEntries) {
      const oldest = this.#cache.keys().next().value!;
      this.#cache.delete(oldest);
      this.#stats.evictions += 1;
    }
  }

  #cacheFile(cacheKey: string): string {
    return join(this.#directory!, `${sha256Hex(cacheKey)}.json`);
  }

  #readPersisted(cacheKey: string, endpointKey: string): CachedServiceSlice | undefined {
    if (this.#directory === null) return undefined;
    let raw: string;
    try {
      raw = readFileSync(this.#cacheFile(cacheKey), 'utf8');
    } catch {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
    const effectiveGeneration = this.#effectiveGeneration(endpointKey);
    if (
      !isPlainObject(parsed) ||
      parsed.cacheKey !== cacheKey ||
      parsed.generation !== this.#generation ||
      (effectiveGeneration !== null && parsed.networkGeneration !== effectiveGeneration) ||
      typeof parsed.etag !== 'string' ||
      typeof parsed.body !== 'string' ||
      typeof parsed.storedAt !== 'number' ||
      !Number.isFinite(parsed.storedAt) ||
      typeof parsed.fetchLsn !== 'number' ||
      !Number.isInteger(parsed.fetchLsn)
    ) {
      return undefined;
    }
    const watermark = parsed.localWatermark;
    if (
      !isPlainObject(watermark) ||
      typeof watermark.groupId !== 'string' ||
      typeof watermark.lsn !== 'number' ||
      typeof watermark.publishedWatermark !== 'number'
    ) {
      return undefined;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(parsed.body) as unknown;
    } catch {
      return undefined;
    }
    const parsedBindings = parseRemoteBindings(payload);
    if (!parsedBindings.ok) return undefined;
    const bodyDigest = `sha256:${sha256Hex(parsed.body)}`;
    const localWatermark: QueryWatermark = {
      groupId: watermark.groupId,
      lsn: watermark.lsn,
      publishedWatermark: watermark.publishedWatermark,
    };
    const fetchSnapshotDigest = `sha256:${sha256Hex(
      JSON.stringify({
        iri: endpointKey,
        etag: parsed.etag,
        bodyDigest,
        fetchLsn: parsed.fetchLsn,
        localWatermark,
      }),
    )}`;
    const slice: Extract<SparqlRemoteSlice, { readonly ok: true }> = {
      ok: true,
      bindings: parsedBindings.bindings,
      anchor: {
        etag: parsed.etag,
        bodyDigest,
        fetchSnapshotDigest,
        fetchLsn: parsed.fetchLsn,
        localWatermark,
        federated: true,
        remoteKnowsLocalWatermark: false,
      },
    };
    return { slice, etag: parsed.etag, storedAt: parsed.storedAt, body: parsed.body };
  }

  #writePersisted(cacheKey: string, endpointKey: string, entry: CachedServiceSlice): void {
    if (this.#directory === null) return;
    const file = this.#cacheFile(cacheKey);
    const effectiveGeneration = this.#effectiveGeneration(endpointKey);
    const payload = JSON.stringify({
      cacheKey,
      generation: this.#generation,
      ...(effectiveGeneration === null ? {} : { networkGeneration: effectiveGeneration }),
      etag: entry.etag,
      storedAt: entry.storedAt,
      body: entry.body,
      fetchLsn: entry.slice.anchor.fetchLsn,
      localWatermark: entry.slice.anchor.localWatermark,
    });
    try {
      mkdirSync(this.#directory!, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, file);
      this.#maintainPersisted();
    } catch {
      // Shared caching is best effort; a filesystem error must not fail a query.
    }
  }

  #maintainPersisted(): void {
    const lockPath = join(this.#directory!, SERVICE_CACHE_LOCK_FILE);
    if (!this.#acquireCacheLock(lockPath)) return;
    try {
      this.#prunePersisted();
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }
  }

  #acquireCacheLock(lockPath: string): boolean {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      return true;
    } catch {
      // An existing lock is stolen only after it has gone stale.
    }
    try {
      if (Date.now() - statSync(lockPath).mtimeMs <= SERVICE_CACHE_LOCK_STALE_MS) return false;
      rmSync(lockPath, { recursive: true, force: true });
      mkdirSync(lockPath, { mode: 0o700 });
      return true;
    } catch {
      return false;
    }
  }

  #prunePersisted(): void {
    const names = readdirSync(this.#directory!).filter((name) => name.endsWith('.json'));
    const excess = names.length - this.#config.cache.maxEntries;
    if (excess <= 0) return;
    const aged = names
      .map((name) => {
        const path = join(this.#directory!, name);
        return { path, mtime: statSync(path).mtimeMs };
      })
      .sort((left, right) => left.mtime - right.mtime);
    for (let index = 0; index < excess; index += 1) {
      unlinkSync(aged[index]!.path);
    }
  }

  #lookup(cacheKey: string, endpointKey: string): CachedServiceSlice | undefined {
    this.#syncGeneration();
    const memory = this.#cache.get(cacheKey);
    if (memory !== undefined) {
      this.#touch(cacheKey, memory);
      return memory;
    }
    const persisted = this.#readPersisted(cacheKey, endpointKey);
    if (persisted === undefined) return undefined;
    this.#remember(cacheKey, persisted);
    return persisted;
  }

  #store(cacheKey: string, endpointKey: string, entry: CachedServiceSlice): void {
    if (!this.#config.cache.enabled) return;
    this.#syncGeneration();
    this.#remember(cacheKey, entry);
    this.#writePersisted(cacheKey, endpointKey, entry);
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
    if (this.#config.cache.enabled) await this.#pullInvalidation(false);
    const cached = this.#config.cache.enabled ? this.#lookup(cacheKey, endpointKey) : undefined;
    const now = Date.now();
    if (
      cached !== undefined &&
      this.#config.cache.ttlMs > 0 &&
      now - cached.storedAt < this.#config.cache.ttlMs
    ) {
      this.#stats.ttlHits += 1;
      return cached.slice;
    }
    const denial = this.#state.reserve(now, endpointKey);
    if (denial !== null) {
      const message =
        denial.scope === 'endpoint'
          ? `service quota of ${denial.limit} requests per minute for endpoint ${endpointKey} is exhausted`
          : `service quota of ${this.#config.quotaPerMinute} requests per minute is exhausted`;
      return sliceFailure('SERVICE_QUOTA_EXCEEDED', message, {
        quotaPerMinute: this.#config.quotaPerMinute,
        retryAfterSeconds: denial.retryAfterSeconds,
        ...(denial.scope === 'endpoint'
          ? { endpoint: endpointKey, endpointQuotaPerMinute: denial.limit }
          : {}),
      });
    }
    this.#stats.fetches += 1;
    const ifNoneMatch = cached === undefined ? null : cached.etag;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#config.timeoutMs);
    const startedAt = this.#monotonic();
    let observedRows = 0;
    let observedFailed = true;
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
        observedRows = cached.slice.bindings.length;
        observedFailed = false;
        this.#store(cacheKey, endpointKey, {
          slice,
          etag: cached.etag,
          storedAt: Date.now(),
          body: cached.body,
        });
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
      observedRows = bindings.length;
      observedFailed = false;
      this.#store(cacheKey, endpointKey, {
        slice,
        etag: response.etag,
        storedAt: Date.now(),
        body: response.body,
      });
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
      this.#observe(
        endpointKey,
        Math.max(0, this.#monotonic() - startedAt),
        observedRows,
        observedFailed,
      );
    }
  }
}
