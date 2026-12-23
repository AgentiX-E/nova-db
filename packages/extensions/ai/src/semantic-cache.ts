import { createHash } from 'node:crypto';
import type { LlmChatResponse, LlmToolCall, LlmUsage } from '@agentix-e/novadb-specs';
import { l2Normalize } from './embedding.ts';
import { stateCorrupt, stateCount, stateRecord, stateText } from './state.ts';

/** Result of a semantic cache lookup that met the similarity threshold. */
export interface SemanticCacheHit {
  readonly response: LlmChatResponse;
  readonly similarity: number;
}

/** Per-tenant counters reported through the usage snapshot. */
export interface SemanticCacheSnapshot {
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly savedTokens: number;
}

export interface PersistedSemanticCacheEntry {
  readonly key: string;
  readonly tenant: string;
  readonly bucket: string;
  readonly vector: readonly number[];
  readonly response: LlmChatResponse;
}

export interface PersistedSemanticCacheState {
  readonly entries: readonly PersistedSemanticCacheEntry[];
  readonly stats: Readonly<
    Record<string, { readonly hits: number; readonly misses: number; readonly savedTokens: number }>
  >;
}

interface CacheCounters {
  hits: number;
  misses: number;
  savedTokens: number;
  entries: number;
}

interface StoredResponse {
  readonly tenant: string;
  readonly bucket: string;
  readonly vector: readonly number[];
  readonly response: LlmChatResponse;
}

const RESPONSE_KEYS = new Set([
  'content',
  'reasoningContent',
  'finishReason',
  'model',
  'toolCalls',
  'usage',
]);
const USAGE_KEYS = new Set([
  'promptTokens',
  'completionTokens',
  'totalTokens',
  'reasoningTokens',
]);
const TOOL_CALL_KEYS = new Set(['id', 'type', 'function']);
const TOOL_FUNCTION_KEYS = new Set(['name', 'arguments']);
const SHA256_HEX = /^[0-9a-f]{64}$/;

function cloneUsage(usage: LlmUsage): LlmUsage {
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
  };
}

function cloneToolCall(call: LlmToolCall): LlmToolCall {
  return {
    id: call.id,
    type: call.type,
    function: { name: call.function.name, arguments: call.function.arguments },
  };
}

/** Deep-copy one chat response without transient cache markers. */
export function cloneChatResponse(response: LlmChatResponse): LlmChatResponse {
  return {
    content: response.content,
    reasoningContent: response.reasoningContent,
    finishReason: response.finishReason,
    model: response.model,
    ...(response.toolCalls === undefined
      ? {}
      : { toolCalls: response.toolCalls.map(cloneToolCall) }),
    usage: cloneUsage(response.usage),
  };
}

function restoreUsage(value: unknown, field: string): LlmUsage {
  const raw = stateRecord(value, field);
  for (const key of Object.keys(raw)) {
    if (!USAGE_KEYS.has(key)) throw stateCorrupt(`unknown ${field} key ${key}`);
  }
  const promptTokens = stateCount(raw.promptTokens, `${field}.promptTokens`);
  const completionTokens = stateCount(raw.completionTokens, `${field}.completionTokens`);
  const totalTokens = stateCount(raw.totalTokens, `${field}.totalTokens`);
  const reasoningTokens =
    raw.reasoningTokens === undefined
      ? undefined
      : stateCount(raw.reasoningTokens, `${field}.reasoningTokens`);
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

function restoreToolCalls(value: unknown, field: string): readonly LlmToolCall[] {
  if (!Array.isArray(value)) throw stateCorrupt(`${field} must be an array`);
  const calls: LlmToolCall[] = [];
  for (const [index, rawCall] of value.entries()) {
    const base = `${field}[${index}]`;
    const record = stateRecord(rawCall, base);
    for (const key of Object.keys(record)) {
      if (!TOOL_CALL_KEYS.has(key)) throw stateCorrupt(`unknown ${base} key ${key}`);
    }
    const id = stateText(record.id, `${base}.id`);
    if (record.type !== 'function') throw stateCorrupt(`${base}.type must be 'function'`);
    const rawFunction = stateRecord(record.function, `${base}.function`);
    for (const key of Object.keys(rawFunction)) {
      if (!TOOL_FUNCTION_KEYS.has(key)) {
        throw stateCorrupt(`unknown ${base}.function key ${key}`);
      }
    }
    calls.push({
      id,
      type: 'function',
      function: {
        name: stateText(rawFunction.name, `${base}.function.name`),
        arguments: stateText(rawFunction.arguments, `${base}.function.arguments`),
      },
    });
  }
  return calls;
}

function restoreResponse(value: unknown, field: string): LlmChatResponse {
  const raw = stateRecord(value, field);
  for (const key of Object.keys(raw)) {
    if (!RESPONSE_KEYS.has(key)) throw stateCorrupt(`unknown ${field} key ${key}`);
  }
  const content = raw.content;
  if (typeof content !== 'string') throw stateCorrupt(`${field}.content must be a string`);
  const reasoningContent = raw.reasoningContent;
  if (typeof reasoningContent !== 'string' && reasoningContent !== null) {
    throw stateCorrupt(`${field}.reasoningContent must be a string or null`);
  }
  const finishReason = stateText(raw.finishReason, `${field}.finishReason`);
  const model = stateText(raw.model, `${field}.model`);
  const toolCalls =
    raw.toolCalls === undefined
      ? undefined
      : restoreToolCalls(raw.toolCalls, `${field}.toolCalls`);
  return {
    content,
    reasoningContent,
    finishReason,
    model,
    ...(toolCalls === undefined ? {} : { toolCalls }),
    usage: restoreUsage(raw.usage, `${field}.usage`),
  };
}

function similarityOf(
  left: readonly number[],
  right: readonly number[],
): number | null {
  if (left.length !== right.length) return null;
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) {
    sum += (left[index] as number) * (right[index] as number);
  }
  return sum;
}

function compareCacheTenants(
  left: readonly [string, unknown],
  right: readonly [string, unknown],
): number {
  return left[0] < right[0] ? -1 : 1;
}

/**
 * Tenant-scoped semantic response cache. Entries are bucketed by request
 * attributes that must match exactly (model, sampling, response format) and
 * matched inside a bucket by cosine similarity of unit-normalised query
 * embeddings. The most recent entry above the threshold wins; hits refresh the
 * global LRU order and accumulate saved-token counters per tenant.
 */
export class SemanticCache {
  readonly #maxEntries: number;
  readonly #entries = new Map<string, StoredResponse>();
  readonly #stats = new Map<string, CacheCounters>();
  readonly #pendingEntries = new Map<string, StoredResponse>();
  readonly #pendingCounters = new Map<string, { hits: number; misses: number; savedTokens: number }>();

  constructor(maxEntries: number) {
    this.#maxEntries = maxEntries;
  }

  #stat(tenant: string): CacheCounters {
    let counters = this.#stats.get(tenant);
    if (counters === undefined) {
      counters = { hits: 0, misses: 0, savedTokens: 0, entries: 0 };
      this.#stats.set(tenant, counters);
    }
    return counters;
  }

  #tally(tenant: string): { hits: number; misses: number; savedTokens: number } {
    let counters = this.#pendingCounters.get(tenant);
    if (counters === undefined) {
      counters = { hits: 0, misses: 0, savedTokens: 0 };
      this.#pendingCounters.set(tenant, counters);
    }
    return counters;
  }

  #recordPendingEntry(key: string, stored: StoredResponse): void {
    this.#pendingEntries.delete(key);
    this.#pendingEntries.set(key, stored);
  }

  #key(tenant: string, bucket: string, text: string): string {
    return createHash('sha256')
      .update(JSON.stringify([tenant, bucket, text]))
      .digest('hex');
  }

  lookup(
    tenant: string,
    bucket: string,
    vector: readonly number[],
    threshold: number,
  ): SemanticCacheHit | null {
    const query = l2Normalize(vector);
    let match: { readonly key: string; readonly stored: StoredResponse; readonly similarity: number } | null =
      null;
    for (const [key, stored] of this.#entries) {
      if (stored.tenant !== tenant || stored.bucket !== bucket) continue;
      const similarity = similarityOf(query, stored.vector);
      if (similarity !== null && (match === null || similarity > match.similarity)) {
        match = { key, stored, similarity };
      }
    }
    const counters = this.#stat(tenant);
    const pending = this.#tally(tenant);
    if (match === null || match.similarity < threshold) {
      counters.misses += 1;
      pending.misses += 1;
      return null;
    }
    counters.hits += 1;
    counters.savedTokens += match.stored.response.usage.totalTokens;
    pending.hits += 1;
    pending.savedTokens += match.stored.response.usage.totalTokens;
    this.#entries.delete(match.key);
    this.#entries.set(match.key, match.stored);
    this.#recordPendingEntry(match.key, match.stored);
    return { response: cloneChatResponse(match.stored.response), similarity: match.similarity };
  }

  set(
    tenant: string,
    bucket: string,
    text: string,
    vector: readonly number[],
    response: LlmChatResponse,
  ): void {
    const key = this.#key(tenant, bucket, text);
    const stored: StoredResponse = {
      tenant,
      bucket,
      vector: l2Normalize(vector),
      response: cloneChatResponse(response),
    };
    const existing = this.#entries.get(key);
    if (existing !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, stored);
    } else {
      if (this.#entries.size >= this.#maxEntries) {
        const oldestKey = this.#entries.keys().next().value as string;
        const oldest = this.#entries.get(oldestKey) as StoredResponse;
        this.#entries.delete(oldestKey);
        this.#stat(oldest.tenant).entries -= 1;
      }
      this.#entries.set(key, stored);
      this.#stat(tenant).entries += 1;
    }
    this.#recordPendingEntry(key, stored);
  }

  snapshot(tenant: string): SemanticCacheSnapshot {
    const counters = this.#stat(tenant);
    return {
      entries: counters.entries,
      hits: counters.hits,
      misses: counters.misses,
      savedTokens: counters.savedTokens,
    };
  }

  #exportFrom(
    entriesMap: ReadonlyMap<string, StoredResponse>,
    statsMap: ReadonlyMap<string, { readonly hits: number; readonly misses: number; readonly savedTokens: number }>,
  ): PersistedSemanticCacheState {
    const entries: PersistedSemanticCacheEntry[] = [];
    for (const [key, stored] of entriesMap) {
      entries.push({
        key,
        tenant: stored.tenant,
        bucket: stored.bucket,
        vector: [...stored.vector],
        response: cloneChatResponse(stored.response),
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

  exportState(): PersistedSemanticCacheState {
    return this.#exportFrom(this.#entries, this.#stats);
  }

  exportPendingState(): PersistedSemanticCacheState {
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
    readonly entries: Map<string, StoredResponse>;
    readonly stats: Map<string, CacheCounters>;
  } {
    const root = stateRecord(value, 'semanticCache');
    const rawEntries = root.entries;
    if (!Array.isArray(rawEntries)) {
      throw stateCorrupt('semanticCache.entries must be an array');
    }
    if (maxEntries !== null && rawEntries.length > maxEntries) {
      throw stateCorrupt('semanticCache.entries exceeds maxEntries');
    }
    const entries = new Map<string, StoredResponse>();
    const counts = new Map<string, number>();
    for (const [index, rawEntry] of rawEntries.entries()) {
      const base = `semanticCache.entries[${index}]`;
      const record = stateRecord(rawEntry, base);
      const key = stateText(record.key, `${base}.key`);
      if (!SHA256_HEX.test(key)) {
        throw stateCorrupt(`${base}.key must be a sha256 hex digest`);
      }
      const tenant = stateText(record.tenant, `${base}.tenant`);
      const bucket = stateText(record.bucket, `${base}.bucket`);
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
      if (entries.has(key)) throw stateCorrupt(`${base}.key is duplicated`);
      entries.set(key, {
        tenant,
        bucket,
        vector,
        response: restoreResponse(record.response, `${base}.response`),
      });
      counts.set(tenant, (counts.get(tenant) ?? 0) + 1);
    }
    const rawStats = stateRecord(root.stats, 'semanticCache.stats');
    const stats = new Map<string, CacheCounters>();
    for (const [tenant, rawStatsEntry] of Object.entries(rawStats)) {
      stateText(tenant, 'semanticCache.stats key');
      const base = `semanticCache.stats.${tenant}`;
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
   * persisted. A legacy state file without semantic cache data is treated as
   * empty. Pending entries replay in LRU order within the entry bound. The
   * pending delta is strictly validated first so corrupt journal records are
   * rejected instead of merged.
   */
  mergeState(
    current: unknown,
    pending: PersistedSemanticCacheState,
  ): PersistedSemanticCacheState {
    this.#parse(pending, null);
    const base = this.#parse(current === undefined ? { entries: [], stats: {} } : current);
    for (const raw of pending.entries) {
      base.entries.delete(raw.key);
      base.entries.set(raw.key, {
        tenant: raw.tenant,
        bucket: raw.bucket,
        vector: [...raw.vector],
        response: cloneChatResponse(raw.response),
      });
    }
    while (base.entries.size > this.#maxEntries) {
      const oldestKey = base.entries.keys().next().value as string;
      base.entries.delete(oldestKey);
    }
    const stats = new Map<
      string,
      { readonly hits: number; readonly misses: number; readonly savedTokens: number }
    >();
    for (const [tenant, counters] of base.stats) {
      stats.set(tenant, {
        hits: counters.hits,
        misses: counters.misses,
        savedTokens: counters.savedTokens,
      });
    }
    for (const [tenant, delta] of Object.entries(pending.stats)) {
      const existing = stats.get(tenant);
      stats.set(tenant, {
        hits: (existing?.hits ?? 0) + delta.hits,
        misses: (existing?.misses ?? 0) + delta.misses,
        savedTokens: (existing?.savedTokens ?? 0) + delta.savedTokens,
      });
    }
    return this.#exportFrom(base.entries, stats);
  }
}
