import { createHash } from 'node:crypto';
import type { AiEmbeddingCacheSnapshot } from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import {
  postJson,
  TransportFailure,
  type AiRetryOptions,
} from './transport.ts';
import type { CredentialResolver } from './llm.ts';
import { stateCount, stateCorrupt, stateRecord, stateText } from './state.ts';

export interface EmbeddingCompletion {
  readonly vectors: readonly number[][];
  readonly model: string;
  readonly dimensions: number;
  readonly tokens: number;
}

export interface EmbeddingProvider {
  readonly id: string;
  readonly kind: string;
  readonly model: string | null;
  readonly dimensions: number | null;
  capabilities(): readonly string[];
  embed(texts: readonly string[]): Promise<EmbeddingCompletion>;
}

/** Normalize a vector to unit L2 length (zero vectors stay zero). */
export function l2Normalize(vector: readonly number[]): number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (norm === 0) return [...vector];
  return vector.map((value) => value / norm);
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Deterministic offline feature-hashing embedding provider. */
export class LocalHashEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly kind: string;
  readonly model: string | null;
  readonly dimensions: number;
  readonly #model: string;
  readonly #dimensions: number;

  constructor(options: {
    readonly id: string;
    readonly kind?: string;
    readonly model?: string | null;
    readonly dimensions: number;
  }) {
    this.id = options.id;
    this.kind = options.kind ?? 'local-hash';
    this.model = options.model ?? null;
    this.#model = options.model ?? options.id;
    this.dimensions = options.dimensions;
    this.#dimensions = options.dimensions;
  }

  capabilities(): readonly string[] {
    return ['embed'];
  }

  async embed(texts: readonly string[]): Promise<EmbeddingCompletion> {
    let tokens = 0;
    const vectors = texts.map((text) => {
      const raw = new Array<number>(this.#dimensions).fill(0);
      const pieces = tokenize(text);
      tokens += pieces.length;
      for (const piece of pieces) {
        const digest = createHash('sha256').update(piece).digest();
        const bucket = digest.readUInt32BE(0) % this.#dimensions;
        const sign = ((digest[4] as number) & 1) === 0 ? 1 : -1;
        raw[bucket] = (raw[bucket] as number) + sign;
      }
      for (let index = 0; index < raw.length; index += 1) {
        const value = raw[index] as number;
        if (value > 0) raw[index] = 1 + Math.log(value);
        else if (value < 0) raw[index] = -1 - Math.log(-value);
      }
      return l2Normalize(raw);
    });
    return { vectors, model: this.#model, dimensions: this.#dimensions, tokens };
  }
}

function badEmbeddingResponse(detail: string): NovaError {
  return new NovaError('E_AI_EMBEDDING_BAD_RESPONSE', detail);
}

function embeddingTokenCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw badEmbeddingResponse(`usage.${field} must be a non-negative integer`);
  }
  return value;
}

function parseEmbeddingTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (!isPlainObject(value)) throw badEmbeddingResponse('usage must be an object');
  if (value.total_tokens !== undefined) return embeddingTokenCount(value.total_tokens, 'total_tokens');
  if (value.prompt_tokens !== undefined) return embeddingTokenCount(value.prompt_tokens, 'prompt_tokens');
  return 0;
}

function mapEmbeddingTransportFailure(error: TransportFailure): NovaError {
  switch (error.kind) {
    case 'timeout':
      return new NovaError('E_AI_EMBEDDING_TIMEOUT', error.message, { attempts: error.attempts });
    case 'quota':
      return new NovaError('E_AI_EMBEDDING_QUOTA_EXHAUSTED', error.message, {
        attempts: error.attempts,
        status: 429,
        ...(error.retryAfterSeconds === undefined
          ? {}
          : { retryAfterSeconds: error.retryAfterSeconds }),
      });
    case 'http':
      return new NovaError('E_AI_EMBEDDING_HTTP_STATUS', error.message, {
        attempts: error.attempts,
        status: error.status,
        upstreamBody: error.body,
      });
    case 'transport':
      return new NovaError('E_AI_EMBEDDING_TRANSPORT', error.message, {
        attempts: error.attempts,
      });
    case 'bad_response':
      return new NovaError('E_AI_EMBEDDING_BAD_RESPONSE', error.message, {
        attempts: error.attempts,
      });
  }
}

export interface HttpEmbeddingOptions {
  readonly id: string;
  readonly kind?: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyRef: string | null;
  readonly dimensions: number | null;
  readonly credentialResolver: CredentialResolver;
  readonly retry: AiRetryOptions;
}

/** OpenAI-compatible embeddings provider over HTTP with width enforcement. */
export class HttpEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly kind: string;
  readonly model: string;
  readonly dimensions: number | null;
  readonly #baseUrl: string;
  readonly #apiKeyRef: string | null;
  readonly #credentialResolver: CredentialResolver;
  readonly #retry: AiRetryOptions;

  constructor(options: HttpEmbeddingOptions) {
    this.id = options.id;
    this.kind = options.kind ?? 'http';
    this.model = options.model;
    this.dimensions = options.dimensions;
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.#apiKeyRef = options.apiKeyRef;
    this.#credentialResolver = options.credentialResolver;
    this.#retry = options.retry;
  }

  capabilities(): readonly string[] {
    return ['embed'];
  }

  async #resolveApiKey(): Promise<string> {
    if (this.#apiKeyRef === null) return '';
    const value = await this.#credentialResolver(this.#apiKeyRef);
    if (typeof value !== 'string' || value.length === 0) {
      throw new NovaError(
        'E_AI_EMBEDDING_NOT_CONFIGURED',
        `credential reference ${this.#apiKeyRef} did not resolve to a secret`,
        { apiKeyRef: this.#apiKeyRef },
      );
    }
    return value;
  }

  async embed(texts: readonly string[]): Promise<EmbeddingCompletion> {
    const apiKey = await this.#resolveApiKey();
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
    };
    let result;
    try {
      result = await postJson(
        `${this.#baseUrl}/embeddings`,
        headers,
        { model: this.model, input: texts },
        this.#retry,
      );
    } catch (error) {
      if (error instanceof TransportFailure) throw mapEmbeddingTransportFailure(error);
      throw new NovaError('E_AI_EMBEDDING_TRANSPORT', String(error));
    }
    return parseEmbeddingResponse(result.body, this.model, this.dimensions, texts.length);
  }
}

/** Validate and normalize an OpenAI-compatible embeddings payload. */
export function parseEmbeddingResponse(
  value: unknown,
  fallbackModel: string,
  expectedDimensions: number | null,
  expectedCount: number,
): EmbeddingCompletion {
  if (!isPlainObject(value)) throw badEmbeddingResponse('embeddings body must be a JSON object');
  const data = value.data;
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw badEmbeddingResponse(`response.data must contain exactly ${expectedCount} entries`);
  }
  const vectors = new Array<number[] | undefined>(expectedCount);
  let dimensions = expectedDimensions;
  for (const raw of data) {
    if (!isPlainObject(raw)) throw badEmbeddingResponse('response.data entries must be objects');
    const index = raw.index;
    if (
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= expectedCount ||
      vectors[index] !== undefined
    ) {
      throw badEmbeddingResponse('response.data index is invalid or duplicated');
    }
    const row = raw.embedding;
    if (
      !Array.isArray(row) ||
      row.length === 0 ||
      row.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry))
    ) {
      throw badEmbeddingResponse('response.data embedding must be a numeric array');
    }
    const width = row.length;
    if (dimensions === null) {
      dimensions = width;
    } else if (width !== dimensions) {
      throw new NovaError(
        'E_AI_DIMENSION_MISMATCH',
        `embedding width ${width} differs from expected ${dimensions}`,
        { expected: dimensions, actual: width },
      );
    }
    vectors[index] = row as number[];
  }
  if (value.model !== undefined && value.model !== null && typeof value.model !== 'string') {
    throw badEmbeddingResponse('response.model must be a string');
  }
  const model =
    typeof value.model === 'string' && value.model.length > 0 ? value.model : fallbackModel;
  return {
    vectors: vectors as number[][],
    model,
    dimensions: dimensions ?? 0,
    tokens: parseEmbeddingTokens(value.usage),
  };
}

export interface EmbeddingCacheEntry {
  readonly vector: readonly number[];
  readonly dimensions: number;
  readonly tokens: number;
}

interface CacheCounters {
  hits: number;
  misses: number;
  savedTokens: number;
  entries: number;
}

export interface PersistedEmbeddingCacheEntry {
  readonly key: string;
  readonly tenant: string;
  readonly vector: readonly number[];
  readonly dimensions: number;
  readonly tokens: number;
}

export interface PersistedEmbeddingCacheState {
  readonly entries: readonly PersistedEmbeddingCacheEntry[];
  readonly stats: Readonly<
    Record<string, { readonly hits: number; readonly misses: number; readonly savedTokens: number }>
  >;
}

function compareCacheTenants(
  left: readonly [string, unknown],
  right: readonly [string, unknown],
): number {
  return left[0] < right[0] ? -1 : 1;
}

/** Content-addressed, tenant-scoped LRU cache for embedding vectors. */
export class EmbeddingCache {
  readonly #maxEntries: number;
  readonly #entries = new Map<
    string,
    { readonly tenant: string; readonly entry: EmbeddingCacheEntry }
  >();
  readonly #stats = new Map<string, CacheCounters>();
  readonly #pendingEntries = new Map<
    string,
    { readonly tenant: string; readonly entry: EmbeddingCacheEntry }
  >();
  readonly #pendingCounters = new Map<string, { hits: number; misses: number; savedTokens: number }>();

  constructor(maxEntries: number) {
    this.#maxEntries = maxEntries;
  }

  #tally(tenant: string): { hits: number; misses: number; savedTokens: number } {
    let counters = this.#pendingCounters.get(tenant);
    if (counters === undefined) {
      counters = { hits: 0, misses: 0, savedTokens: 0 };
      this.#pendingCounters.set(tenant, counters);
    }
    return counters;
  }

  #recordPendingEntry(
    key: string,
    stored: { readonly tenant: string; readonly entry: EmbeddingCacheEntry },
  ): void {
    this.#pendingEntries.delete(key);
    this.#pendingEntries.set(key, stored);
  }

  #stat(tenant: string): CacheCounters {
    let counters = this.#stats.get(tenant);
    if (counters === undefined) {
      counters = { hits: 0, misses: 0, savedTokens: 0, entries: 0 };
      this.#stats.set(tenant, counters);
    }
    return counters;
  }

  #key(tenant: string, model: string, dimensions: number | null, text: string): string {
    return createHash('sha256')
      .update(JSON.stringify([tenant, model, dimensions, text]))
      .digest('hex');
  }

  get(
    tenant: string,
    model: string,
    dimensions: number | null,
    text: string,
  ): EmbeddingCacheEntry | null {
    const key = this.#key(tenant, model, dimensions, text);
    const stored = this.#entries.get(key);
    const counters = this.#stat(tenant);
    const pending = this.#tally(tenant);
    if (stored === undefined) {
      counters.misses += 1;
      pending.misses += 1;
      return null;
    }
    counters.hits += 1;
    counters.savedTokens += stored.entry.tokens;
    pending.hits += 1;
    pending.savedTokens += stored.entry.tokens;
    this.#entries.delete(key);
    this.#entries.set(key, stored);
    this.#recordPendingEntry(key, stored);
    return stored.entry;
  }

  set(
    tenant: string,
    model: string,
    dimensions: number | null,
    text: string,
    entry: EmbeddingCacheEntry,
  ): void {
    const key = this.#key(tenant, model, dimensions, text);
    const existing = this.#entries.get(key);
    if (existing !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, { tenant, entry });
      this.#recordPendingEntry(key, { tenant, entry });
      return;
    }
    if (this.#entries.size >= this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value as string;
      const oldest = this.#entries.get(oldestKey) as {
        readonly tenant: string;
        readonly entry: EmbeddingCacheEntry;
      };
      this.#entries.delete(oldestKey);
      this.#stat(oldest.tenant).entries -= 1;
    }
    this.#entries.set(key, { tenant, entry });
    this.#stat(tenant).entries += 1;
    this.#recordPendingEntry(key, { tenant, entry });
  }

  #exportFrom(
    entriesMap: ReadonlyMap<string, { readonly tenant: string; readonly entry: EmbeddingCacheEntry }>,
    statsMap: ReadonlyMap<string, { readonly hits: number; readonly misses: number; readonly savedTokens: number }>,
  ): PersistedEmbeddingCacheState {
    const entries: PersistedEmbeddingCacheEntry[] = [];
    for (const [key, stored] of entriesMap) {
      entries.push({
        key,
        tenant: stored.tenant,
        vector: [...stored.entry.vector],
        dimensions: stored.entry.dimensions,
        tokens: stored.entry.tokens,
      });
    }
    const stats: Record<string, { hits: number; misses: number; savedTokens: number }> = {};
    for (const [tenant, counters] of [...statsMap.entries()].sort(compareCacheTenants)) {
      stats[tenant] = {
        hits: counters.hits,
        misses: counters.misses,
        savedTokens: counters.savedTokens,
      };
    }
    return { entries, stats };
  }

  exportState(): PersistedEmbeddingCacheState {
    return this.#exportFrom(this.#entries, this.#stats);
  }

  exportPendingState(): PersistedEmbeddingCacheState {
    return this.#exportFrom(this.#pendingEntries, this.#pendingCounters);
  }

  clearPending(): void {
    this.#pendingEntries.clear();
    this.#pendingCounters.clear();
  }

  #parse(
    value: unknown,
    maxEntries: number | null = this.#maxEntries,
  ): {
    readonly entries: Map<string, { readonly tenant: string; readonly entry: EmbeddingCacheEntry }>;
    readonly stats: Map<string, CacheCounters>;
  } {
    const root = stateRecord(value, 'cache');
    const rawEntries = root.entries;
    if (!Array.isArray(rawEntries)) throw stateCorrupt('cache.entries must be an array');
    if (maxEntries !== null && rawEntries.length > maxEntries) {
      throw stateCorrupt('cache.entries exceeds maxEntries');
    }
    const entries = new Map<
      string,
      { readonly tenant: string; readonly entry: EmbeddingCacheEntry }
    >();
    const counts = new Map<string, number>();
    for (const [index, rawEntry] of rawEntries.entries()) {
      const base = `cache.entries[${index}]`;
      const record = stateRecord(rawEntry, base);
      const key = stateText(record.key, `${base}.key`);
      if (!/^[0-9a-f]{64}$/.test(key)) {
        throw stateCorrupt(`${base}.key must be a sha256 hex digest`);
      }
      const tenant = stateText(record.tenant, `${base}.tenant`);
      const rawVector = record.vector;
      if (!Array.isArray(rawVector) || rawVector.length === 0) {
        throw stateCorrupt(`${base}.vector must be a non-empty numeric array`);
      }
      const vector: number[] = [];
      for (const item of rawVector) {
        if (typeof item !== 'number' || !Number.isFinite(item)) {
          throw stateCorrupt(`${base}.vector entries must be finite numbers`);
        }
        vector.push(item);
      }
      const dimensions = stateCount(record.dimensions, `${base}.dimensions`);
      if (dimensions === 0 || dimensions !== vector.length) {
        throw stateCorrupt(`${base}.dimensions must equal the vector length`);
      }
      const tokens = stateCount(record.tokens, `${base}.tokens`);
      if (entries.has(key)) throw stateCorrupt(`${base}.key is duplicated`);
      entries.set(key, { tenant, entry: { vector, dimensions, tokens } });
      counts.set(tenant, (counts.get(tenant) ?? 0) + 1);
    }
    const rawStats = stateRecord(root.stats, 'cache.stats');
    const stats = new Map<string, CacheCounters>();
    for (const [tenant, rawStatsEntry] of Object.entries(rawStats)) {
      stateText(tenant, 'cache.stats key');
      const base = `cache.stats.${tenant}`;
      const record = stateRecord(rawStatsEntry, base);
      stats.set(tenant, {
        hits: stateCount(record.hits, `${base}.hits`),
        misses: stateCount(record.misses, `${base}.misses`),
        savedTokens: stateCount(record.savedTokens, `${base}.savedTokens`),
        entries: 0,
      });
    }
    for (const [tenant, count] of counts) {
      const existing = stats.get(tenant);
      if (existing === undefined) {
        stats.set(tenant, { hits: 0, misses: 0, savedTokens: 0, entries: count });
      } else {
        existing.entries = count;
      }
    }
    return { entries, stats };
  }

  restoreState(value: unknown): void {
    const parsed = this.#parse(value);
    this.#entries.clear();
    this.#stats.clear();
    for (const [key, stored] of parsed.entries) this.#entries.set(key, stored);
    for (const [tenant, counters] of parsed.stats) this.#stats.set(tenant, counters);
  }

  /**
   * Merge pending local entries and counter deltas onto the state currently
   * persisted. Pending entries replay in LRU order, evicting the oldest merged
   * entries when the bound is exceeded. The pending delta is strictly
   * validated first so corrupt journal records are rejected instead of merged.
   */
  mergeState(
    current: unknown,
    pending: PersistedEmbeddingCacheState,
  ): PersistedEmbeddingCacheState {
    this.#parse(pending, null);
    const base = this.#parse(current);
    for (const raw of pending.entries) {
      base.entries.delete(raw.key);
      base.entries.set(raw.key, {
        tenant: raw.tenant,
        entry: { vector: [...raw.vector], dimensions: raw.dimensions, tokens: raw.tokens },
      });
    }
    while (base.entries.size > this.#maxEntries) {
      const oldestKey = base.entries.keys().next().value as string;
      base.entries.delete(oldestKey);
    }
    const pendingStats = new Map<
      string,
      { readonly hits: number; readonly misses: number; readonly savedTokens: number }
    >();
    for (const [tenant, delta] of Object.entries(pending.stats)) {
      const existing = base.stats.get(tenant);
      pendingStats.set(tenant, {
        hits: (existing?.hits ?? 0) + delta.hits,
        misses: (existing?.misses ?? 0) + delta.misses,
        savedTokens: (existing?.savedTokens ?? 0) + delta.savedTokens,
      });
    }
    for (const [tenant, counters] of base.stats) {
      if (!pendingStats.has(tenant)) pendingStats.set(tenant, counters);
    }
    return this.#exportFrom(base.entries, pendingStats);
  }

  snapshot(tenant: string): AiEmbeddingCacheSnapshot {
    const counters = this.#stat(tenant);
    return {
      enabled: true,
      scope: 'tenant',
      maxEntries: this.#maxEntries,
      entries: counters.entries,
      hits: counters.hits,
      misses: counters.misses,
      savedTokens: counters.savedTokens,
    };
  }
}
