import { join } from 'node:path';
import type {
  AiEmbeddingCapabilities,
  AiEmbeddingResponse,
  AiLlmCapabilities,
  AiUsageResponse,
  EmbeddingConfig,
  LlmChatResponse,
  LlmConfig,
  LlmReasoningStyle,
  LlmTier,
  LlmUsage,
  UserConfig,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import {
  AiUsageLedger,
  mergeLedgerState,
  parseLedgerState,
  type PersistedLedgerState,
} from './budget.ts';
import {
  EmbeddingCache,
  HttpEmbeddingProvider,
  LocalHashEmbeddingProvider,
  type EmbeddingCompletion,
  type EmbeddingProvider,
} from './embedding.ts';
import {
  normalizeEffort,
  OpenAiCompatibleLlmProvider,
  parseLlmToolCallDeltas,
  parseLlmToolCalls,
  type CredentialResolver,
  type LlmCompletion,
  type LlmEffort,
  type LlmProvider,
  type LlmStreamDelta,
  type LlmStreamHandle,
  type NormalizedLlmMessage,
  type NormalizedLlmRequest,
} from './llm.ts';
import { SemanticCache, type PersistedSemanticCacheState } from './semantic-cache.ts';
import {
  AI_STATE_FILENAME,
  AI_STATE_VERSION,
  AiStateStore,
  stateCorrupt,
  stateRecord,
  type PersistedAiState,
} from './state.ts';
import type { PersistedEmbeddingCacheState } from './embedding.ts';
import {
  EMBEDDING_TOKEN,
  EMBEDDING_TOKEN_ALIAS,
  LLM_TOKEN,
  LLM_TOKEN_ALIAS,
  ProviderRegistry,
} from './registry.ts';

export interface AiPlaneOptions {
  readonly credentialResolver?: CredentialResolver;
  readonly llmProvider?: LlmProvider;
  readonly embeddingProvider?: EmbeddingProvider;
}

const MESSAGE_KEYS = new Set([
  'role',
  'content',
  'name',
  'toolCallId',
  'toolCalls',
  'reasoningContent',
]);
const CHAT_KEYS = new Set([
  'messages',
  'model',
  'tier',
  'temperature',
  'topP',
  'maxTokens',
  'reasoning',
  'tools',
  'toolChoice',
  'responseFormat',
  'runId',
]);
const REASONING_KEYS = new Set(['enabled', 'effort']);
const EMBED_KEYS = new Set(['input', 'model']);
const RESOLVE_KEYS = new Set(['token']);
const REGISTER_LLM_KEYS = new Set([
  'id',
  'kind',
  'baseUrl',
  'apiKeyRef',
  'model',
  'reasoningStyle',
  'timeoutMs',
  'headers',
  'priority',
]);
const REGISTER_EMBEDDING_KEYS = new Set([
  'id',
  'kind',
  'baseUrl',
  'apiKeyRef',
  'model',
  'dimensions',
  'priority',
]);
const ROLES: readonly string[] = ['system', 'user', 'assistant', 'tool'];
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/;
const API_KEY_REF = /^(?:env:\/\/)?[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const FORBIDDEN_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
]);

function bad(detail: string): NovaError {
  return new NovaError('E_AI_BAD_REQUEST', detail);
}

function restoreFailure(section: string, index: number, error: unknown): NovaError {
  const message = String(error).replace(/^NovaError:\s+/, '');
  return stateCorrupt(`${section}[${index}]: ${message}`);
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw bad(`${what} must be a JSON object`);
  return value;
}

function checkKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, what: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw bad(`${what}.${key} is not a supported field`);
  }
}

function optionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw bad(`${field} must be a non-empty string`);
  }
  return value;
}

function requireString(value: unknown, field: string, maxLength: number): string {
  const parsed = optionalString(value, field, maxLength);
  if (parsed === undefined) throw bad(`${field} is required`);
  return parsed;
}

function optionalNumber(
  value: unknown,
  field: string,
  min: number,
  max: number,
  integer: boolean,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (integer && !Number.isInteger(value)) ||
    value < min ||
    value > max
  ) {
    throw bad(`${field} must be ${integer ? 'an integer' : 'a number'} in [${min}, ${max}]`);
  }
  return value;
}

function requireHttpUrl(value: unknown, field: string): string {
  const text = requireString(value, field, 2048);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw bad(`${field} must be an http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw bad(`${field} must be an http(s) URL`);
  }
  return text;
}

function optionalApiKeyRef(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !API_KEY_REF.test(value)) {
    throw bad(`${field} must be an environment variable reference name`);
  }
  return value;
}

function parseStyle(value: unknown, field: string, fallback: LlmReasoningStyle): LlmReasoningStyle {
  if (value === undefined) return fallback;
  if (value !== 'generic' && value !== 'deepseek') {
    throw bad(`${field} must be 'generic' or 'deepseek'`);
  }
  return value;
}

function parseHeaders(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({});
  if (!isPlainObject(value)) throw bad('body.headers must be an object of header entries');
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!HEADER_NAME.test(name)) throw bad(`body.headers.${name} must be a valid header name`);
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw bad(`body.headers.${name} is a credential header and is forbidden`);
    }
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096 || /[\r\n]/.test(raw)) {
      throw bad(`body.headers.${name} must be a single-line non-empty string`);
    }
    out[name] = raw;
  }
  return Object.freeze(out);
}

function parseMessage(value: unknown, field: string): NormalizedLlmMessage {
  const record = asRecord(value, field);
  checkKeys(record, MESSAGE_KEYS, field);
  const role = record.role;
  if (typeof role !== 'string' || !ROLES.includes(role)) {
    throw bad(`${field}.role must be system, user, assistant or tool`);
  }
  if (typeof record.content !== 'string') throw bad(`${field}.content must be a string`);
  const toolCalls = parseLlmToolCalls(record.toolCalls, (detail) => bad(`${field}.${detail}`));
  if (toolCalls !== undefined && role !== 'assistant') {
    throw bad(`${field}.toolCalls is only valid for assistant messages`);
  }
  const name = optionalString(record.name, `${field}.name`, 256);
  const toolCallId = optionalString(record.toolCallId, `${field}.toolCallId`, 256);
  let reasoningContent: string | undefined;
  if (record.reasoningContent !== undefined) {
    if (typeof record.reasoningContent !== 'string') {
      throw bad(`${field}.reasoningContent must be a string`);
    }
    reasoningContent = record.reasoningContent;
  }
  return {
    role: role as NormalizedLlmMessage['role'],
    content: record.content,
    ...(name === undefined ? {} : { name }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(reasoningContent === undefined ? {} : { reasoningContent }),
  };
}

interface ParsedChat {
  readonly messages: readonly NormalizedLlmMessage[];
  readonly model?: string;
  readonly tier?: LlmTier;
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
  readonly reasoning: { readonly enabled: boolean; readonly effort: LlmEffort };
  readonly tools?: readonly unknown[];
  readonly toolChoice?: unknown;
  readonly responseFormat?: 'json' | 'text';
  readonly runId?: string;
}

function parseChatRequest(body: unknown): ParsedChat {
  const raw = asRecord(body, 'body');
  checkKeys(raw, CHAT_KEYS, 'body');
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    throw bad('body.messages must be a non-empty array');
  }
  const messages = raw.messages.map((entry, index) =>
    parseMessage(entry, `body.messages[${index}]`),
  );
  const model = optionalString(raw.model, 'body.model', 256);
  let tier: LlmTier | undefined;
  if (raw.tier !== undefined) {
    if (raw.tier !== 'strong' && raw.tier !== 'weak') {
      throw bad("body.tier must be 'strong' or 'weak'");
    }
    tier = raw.tier;
  }
  const temperature = optionalNumber(raw.temperature, 'body.temperature', 0, 2, false);
  const topP = optionalNumber(raw.topP, 'body.topP', 0, 1, false);
  const maxTokens = optionalNumber(raw.maxTokens, 'body.maxTokens', 1, 1_000_000, true);
  let reasoning: { readonly enabled: boolean; readonly effort: LlmEffort } = {
    enabled: false,
    effort: 'high',
  };
  if (raw.reasoning !== undefined) {
    const reasoningRaw = asRecord(raw.reasoning, 'body.reasoning');
    checkKeys(reasoningRaw, REASONING_KEYS, 'body.reasoning');
    const enabled = reasoningRaw.enabled ?? false;
    if (typeof enabled !== 'boolean') throw bad('body.reasoning.enabled must be a boolean');
    let effortRaw = 'high';
    if (reasoningRaw.effort !== undefined) {
      if (typeof reasoningRaw.effort !== 'string') {
        throw bad('body.reasoning.effort must be a string');
      }
      effortRaw = reasoningRaw.effort;
    }
    reasoning = { enabled, effort: normalizeEffort(effortRaw) };
  }
  let tools: readonly unknown[] | undefined;
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) throw bad('body.tools must be an array');
    if (raw.tools.some((entry) => !isPlainObject(entry))) {
      throw bad('body.tools entries must be objects');
    }
    tools = raw.tools;
  }
  let toolChoice: unknown;
  if (raw.toolChoice !== undefined) {
    if (typeof raw.toolChoice !== 'string' && !isPlainObject(raw.toolChoice)) {
      throw bad('body.toolChoice must be a string or an object');
    }
    toolChoice = raw.toolChoice;
  }
  let responseFormat: 'json' | 'text' | undefined;
  if (raw.responseFormat !== undefined) {
    if (raw.responseFormat !== 'json' && raw.responseFormat !== 'text') {
      throw bad("body.responseFormat must be 'json' or 'text'");
    }
    responseFormat = raw.responseFormat;
  }
  const runId = optionalString(raw.runId, 'body.runId', 128);
  return {
    messages,
    ...(model === undefined ? {} : { model }),
    ...(tier === undefined ? {} : { tier }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    reasoning,
    ...(tools === undefined ? {} : { tools }),
    ...(toolChoice === undefined ? {} : { toolChoice }),
    ...(responseFormat === undefined ? {} : { responseFormat }),
    ...(runId === undefined ? {} : { runId }),
  };
}

function parseEmbedRequest(
  body: unknown,
  maxPending: number,
): { readonly texts: readonly string[]; readonly model?: string } {
  const raw = asRecord(body, 'body');
  checkKeys(raw, EMBED_KEYS, 'body');
  const input = raw.input;
  let texts: string[];
  if (typeof input === 'string') {
    if (input.length === 0) throw bad('body.input must not be empty');
    texts = [input];
  } else if (Array.isArray(input)) {
    if (input.length === 0) throw bad('body.input must not be empty');
    if (input.length > maxPending) {
      throw new NovaError(
        'E_AI_BATCH_LIMIT',
        `embedding batch of ${input.length} exceeds maxPending ${maxPending}`,
        { count: input.length, limit: maxPending },
      );
    }
    texts = input.map((entry, index) => {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw bad(`body.input[${index}] must be a non-empty string`);
      }
      return entry;
    });
  } else {
    throw bad('body.input must be a string or an array of strings');
  }
  const model = optionalString(raw.model, 'body.model', 256);
  return { texts, ...(model === undefined ? {} : { model }) };
}

function parseResolveToken(body: unknown, fallback: string): string {
  if (body === undefined) return fallback;
  const raw = asRecord(body, 'body');
  checkKeys(raw, RESOLVE_KEYS, 'body');
  return optionalString(raw.token, 'body.token', 256) ?? fallback;
}

function validateLlmCompletion(value: unknown): LlmChatResponse {
  if (!isPlainObject(value)) {
    throw new NovaError('E_AI_LLM_BAD_RESPONSE', 'provider completion must be an object');
  }
  if (typeof value.content !== 'string') {
    throw new NovaError('E_AI_LLM_BAD_RESPONSE', 'provider completion content must be a string');
  }
  const toolCalls = parseLlmToolCalls(value.toolCalls, (detail) => {
    return new NovaError('E_AI_LLM_BAD_RESPONSE', `provider ${detail}`);
  });
  let reasoningContent: string | null = null;
  if (value.reasoningContent !== undefined && value.reasoningContent !== null) {
    if (typeof value.reasoningContent !== 'string') {
      throw new NovaError('E_AI_LLM_BAD_RESPONSE', 'provider reasoningContent must be a string or null');
    }
    if (value.reasoningContent.length > 0) reasoningContent = value.reasoningContent;
  }
  if (typeof value.finishReason !== 'string' || value.finishReason.length === 0) {
    throw new NovaError('E_AI_LLM_BAD_RESPONSE', 'provider finishReason must be a non-empty string');
  }
  if (typeof value.model !== 'string' || value.model.length === 0) {
    throw new NovaError('E_AI_LLM_BAD_RESPONSE', 'provider model must be a non-empty string');
  }
  const usage = value.usage;
  if (!isPlainObject(usage)) {
    throw new NovaError('E_AI_LLM_BAD_RESPONSE', 'provider usage must be an object');
  }
  const promptTokens = requireUsageTokens(usage, 'promptTokens', 'E_AI_LLM_BAD_RESPONSE');
  const completionTokens = requireUsageTokens(usage, 'completionTokens', 'E_AI_LLM_BAD_RESPONSE');
  const totalTokens = requireUsageTokens(usage, 'totalTokens', 'E_AI_LLM_BAD_RESPONSE');
  let reasoningTokens: number | undefined;
  if (usage.reasoningTokens !== undefined) {
    reasoningTokens = requireUsageTokens(usage, 'reasoningTokens', 'E_AI_LLM_BAD_RESPONSE');
  }
  const normalized: LlmUsage = {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
  return {
    content: value.content,
    reasoningContent,
    finishReason: value.finishReason,
    model: value.model,
    ...(toolCalls === undefined ? {} : { toolCalls }),
    usage: normalized,
  };
}

type NovaErrorCodeArg = 'E_AI_LLM_BAD_RESPONSE' | 'E_AI_EMBEDDING_BAD_RESPONSE';

function requireUsageTokens(
  usage: Record<string, unknown>,
  field: string,
  code: NovaErrorCodeArg,
): number {
  const value = usage[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new NovaError(code, `usage.${field} must be a non-negative integer`);
  }
  return value;
}

const STREAM_DELTA_KEYS = new Set(['content', 'reasoningContent', 'finishReason', 'toolCalls']);

function streamDeltaField(
  record: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_AI_LLM_BAD_RESPONSE', `stream delta ${field} must be a non-empty string`);
  }
  return value;
}

function validateStreamDelta(value: unknown): LlmStreamDelta {
  if (!isPlainObject(value)) {
    throw new NovaError('E_AI_LLM_BAD_RESPONSE', 'stream delta must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!STREAM_DELTA_KEYS.has(key)) {
      throw new NovaError('E_AI_LLM_BAD_RESPONSE', `stream delta field ${key} is not supported`);
    }
  }
  const content = streamDeltaField(value, 'content');
  const reasoningContent = streamDeltaField(value, 'reasoningContent');
  const finishReason = streamDeltaField(value, 'finishReason');
  const toolCalls = parseLlmToolCallDeltas(value.toolCalls, (detail) => {
    return new NovaError('E_AI_LLM_BAD_RESPONSE', `stream delta ${detail}`);
  });
  if (
    content === undefined &&
    reasoningContent === undefined &&
    finishReason === undefined &&
    toolCalls === undefined
  ) {
    throw new NovaError(
      'E_AI_LLM_BAD_RESPONSE',
      'stream delta must carry content, reasoningContent, finishReason or toolCalls',
    );
  }
  return {
    ...(content === undefined ? {} : { content }),
    ...(reasoningContent === undefined ? {} : { reasoningContent }),
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
  };
}

/** Incremental chat stream exposed by the product AI plane. */
export interface ChatStreamSession {
  next(): Promise<LlmStreamDelta | null>;
  close(): Promise<void>;
  usage(): LlmUsage;
}

class SingleShotChatStream implements ChatStreamSession {
  readonly #completion: LlmChatResponse;
  #emitted = false;

  constructor(completion: LlmChatResponse) {
    this.#completion = completion;
  }

  next(): Promise<LlmStreamDelta | null> {
    if (this.#emitted) return Promise.resolve(null);
    this.#emitted = true;
    const delta: LlmStreamDelta = {
      ...(this.#completion.content.length > 0 ? { content: this.#completion.content } : {}),
      ...(this.#completion.reasoningContent === null
        ? {}
        : { reasoningContent: this.#completion.reasoningContent }),
      ...(this.#completion.toolCalls === undefined
        ? {}
        : {
            toolCalls: this.#completion.toolCalls.map((call, index) => ({
              index,
              id: call.id,
              type: call.type,
              function: call.function,
            })),
          }),
      finishReason: this.#completion.finishReason,
      ...(this.#completion.cached === true ? { cached: true } : {}),
    };
    return Promise.resolve(delta);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  usage(): LlmUsage {
    return this.#completion.usage;
  }
}

class ProviderChatStream implements ChatStreamSession {
  readonly #handle: LlmStreamHandle;
  readonly #onUsage: (usage: LlmUsage) => void;
  readonly #onComplete: (completion: LlmChatResponse) => void;
  #finished = false;
  #usage: LlmUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  constructor(
    handle: LlmStreamHandle,
    onUsage: (usage: LlmUsage) => void,
    onComplete: (completion: LlmChatResponse) => void,
  ) {
    this.#handle = handle;
    this.#onUsage = onUsage;
    this.#onComplete = onComplete;
  }

  async next(): Promise<LlmStreamDelta | null> {
    if (this.#finished) return null;
    let delta: LlmStreamDelta | null;
    try {
      delta = await this.#handle.next();
    } catch (error) {
      if (error instanceof NovaError) throw error;
      throw new NovaError('E_AI_LLM_TRANSPORT', String(error));
    }
    if (delta === null) {
      this.#finished = true;
      const completion = validateLlmCompletion(this.#handle.completion());
      this.#onComplete(completion);
      this.#usage = completion.usage;
      this.#onUsage(completion.usage);
      return null;
    }
    return validateStreamDelta(delta);
  }

  close(): Promise<void> {
    return this.#handle.cancel();
  }

  usage(): LlmUsage {
    return this.#usage;
  }
}

function validateEmbeddingCompletion(
  value: unknown,
  expectedCount: number,
  expectedDimensions: number | null,
  fallbackModel: string,
): { vectors: number[][]; model: string; dimensions: number; tokens: number } {
  if (!isPlainObject(value)) {
    throw new NovaError('E_AI_EMBEDDING_BAD_RESPONSE', 'provider result must be an object');
  }
  if (!Array.isArray(value.vectors) || value.vectors.length !== expectedCount) {
    throw new NovaError(
      'E_AI_EMBEDDING_BAD_RESPONSE',
      `provider vectors must contain ${expectedCount} entries`,
    );
  }
  const vectors: number[][] = [];
  let width = expectedDimensions;
  for (const rawVector of value.vectors) {
    if (
      !Array.isArray(rawVector) ||
      rawVector.length === 0 ||
      rawVector.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry))
    ) {
      throw new NovaError('E_AI_EMBEDDING_BAD_RESPONSE', 'provider vector must be numeric');
    }
    if (width === null) {
      width = rawVector.length;
    } else if (rawVector.length !== width) {
      throw new NovaError(
        'E_AI_DIMENSION_MISMATCH',
        `embedding width ${rawVector.length} differs from expected ${width}`,
        { expected: width, actual: rawVector.length },
      );
    }
    vectors.push([...(rawVector as number[])]);
  }
  let model: string;
  if (value.model === undefined) model = fallbackModel;
  else if (typeof value.model === 'string' && value.model.length > 0) model = value.model;
  else throw new NovaError('E_AI_EMBEDDING_BAD_RESPONSE', 'provider model must be a non-empty string');
  const tokens = requireUsageTokens(
    { tokens: value.tokens },
    'tokens',
    'E_AI_EMBEDDING_BAD_RESPONSE',
  );
  return { vectors, model, dimensions: width as number, tokens };
}

function defaultCredentialResolver(ref: string): string | undefined {
  const name = ref.startsWith('env://') ? ref.slice(6) : ref;
  return process.env[name];
}

function shippingEmbeddingRetry(config: UserConfig) {
  return {
    timeoutMs: config.ai.transport.timeoutMs,
    maxRetries: config.ai.transport.maxRetries,
    retryBudgetMs: config.ai.transport.retryBudgetMs,
  };
}

function shippingLlmRetry(config: UserConfig) {
  return {
    timeoutMs: config.llm.timeoutMs,
    maxRetries: config.ai.transport.maxRetries,
    retryBudgetMs: config.ai.transport.retryBudgetMs,
  };
}

interface PersistedLlmRegistration {
  readonly id: string;
  readonly kind: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly reasoningStyle: LlmReasoningStyle;
  readonly timeoutMs: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly apiKeyRef: string | null;
  readonly priority: number;
}

interface PersistedEmbeddingRegistration {
  readonly id: string;
  readonly kind: 'http' | 'local-hash';
  readonly baseUrl?: string;
  readonly model?: string;
  readonly apiKeyRef?: string;
  readonly dimensions?: number;
  readonly priority: number;
}

function mergeProviderRegistrations(
  current: readonly unknown[],
  pending: readonly unknown[],
): readonly unknown[] {
  const result: unknown[] = [];
  const indexById = new Map<string, number>();
  for (const entry of [...current, ...pending]) {
    if (isPlainObject(entry) && typeof entry.id === 'string') {
      const existingIndex = indexById.get(entry.id);
      if (existingIndex !== undefined) {
        result[existingIndex] = entry;
        continue;
      }
      indexById.set(entry.id, result.length);
    }
    result.push(entry);
  }
  return result;
}

/** One journal record: pending ledger, cache and provider increments. */
interface AiStateDelta {
  readonly ledger: PersistedLedgerState;
  readonly cache: PersistedEmbeddingCacheState;
  readonly semanticCache: PersistedSemanticCacheState;
  readonly providers: {
    readonly llm: readonly unknown[];
    readonly embedding: readonly unknown[];
  };
}

function parseAiStateDelta(value: unknown): AiStateDelta {
  const record = stateRecord(value, 'delta');
  for (const key of Object.keys(record)) {
    if (key !== 'ledger' && key !== 'cache' && key !== 'semanticCache' && key !== 'providers') {
      throw stateCorrupt(`unknown delta key ${key}`);
    }
  }
  if (!('ledger' in record) || !('cache' in record) || !('providers' in record)) {
    throw stateCorrupt('delta requires ledger, cache and providers');
  }
  const providers = stateRecord(record.providers, 'delta.providers');
  for (const key of Object.keys(providers)) {
    if (key !== 'llm' && key !== 'embedding') {
      throw stateCorrupt(`unknown delta.providers key ${key}`);
    }
  }
  const llm = providers.llm;
  const embedding = providers.embedding;
  if (!Array.isArray(llm) || !Array.isArray(embedding)) {
    throw stateCorrupt('delta.providers.llm and delta.providers.embedding must be arrays');
  }
  return {
    ledger: parseLedgerState(record.ledger),
    cache: record.cache as PersistedEmbeddingCacheState,
    semanticCache: (record.semanticCache ?? {
      entries: [],
      stats: {},
    }) as PersistedSemanticCacheState,
    providers: { llm, embedding },
  };
}

/** Product AI extension plane: providers, routing, budgets, cache and HTTP use cases. */
export class AiPlane {
  readonly #config: UserConfig;
  readonly #registry = new ProviderRegistry();
  readonly #ledger: AiUsageLedger;
  readonly #cache: EmbeddingCache;
  readonly #semanticCache: SemanticCache;
  readonly #credentialResolver: CredentialResolver;
  readonly #store: AiStateStore;
  readonly #persistedLlm: PersistedLlmRegistration[] = [];
  readonly #persistedEmbedding: PersistedEmbeddingRegistration[] = [];
  readonly #pendingLlm: PersistedLlmRegistration[] = [];
  readonly #pendingEmbedding: PersistedEmbeddingRegistration[] = [];
  readonly #configuredLlmIds: ReadonlySet<string>;
  readonly #configuredEmbeddingIds: ReadonlySet<string>;

  constructor(config: UserConfig, options: AiPlaneOptions = {}) {
    this.#config = config;
    this.#ledger = new AiUsageLedger(config.ai.budget);
    this.#cache = new EmbeddingCache(config.ai.embedding.cache.maxEntries);
    this.#semanticCache = new SemanticCache(config.ai.semanticCache.maxEntries);
    this.#credentialResolver = options.credentialResolver ?? defaultCredentialResolver;
    this.#store = new AiStateStore({
      enabled: config.ai.persistence.enabled,
      path: join(config.dataDir, AI_STATE_FILENAME),
      applyDelta: (current, delta) => this.#applyDelta(current, delta),
    });
    this.#registerInitialLlm(config.llm, options.llmProvider);
    this.#registerInitialEmbedding(config.embedding, options.embeddingProvider);
    this.#configuredLlmIds = new Set(
      this.#registry.candidates(LLM_TOKEN).map((candidate) => candidate.id),
    );
    this.#configuredEmbeddingIds = new Set(
      this.#registry.candidates(EMBEDDING_TOKEN).map((candidate) => candidate.id),
    );
    this.#restoreState();
  }

  /**
   * Reload the persisted AI state when another process replaced the state
   * file since this plane last read or wrote it, merging local pending
   * deltas so usage, caches and registrations see shared state on read.
   */
  #syncState(): void {
    const loaded = this.#store.snapshot();
    if (loaded === null) return;
    this.#applyState(this.#mergeState(loaded));
  }

  #restoreState(): void {
    const loaded = this.#store.load();
    if (loaded === null) return;
    this.#applyState(loaded);
  }

  #applyState(loaded: PersistedAiState): void {
    this.#ledger.restoreState(loaded.ledger);
    this.#cache.restoreState(loaded.cache);
    if (loaded.semanticCache !== undefined) {
      this.#semanticCache.restoreState(loaded.semanticCache);
    }
    this.#restoreLlmRegistrations(loaded.providers.llm);
    this.#restoreEmbeddingRegistrations(loaded.providers.embedding);
  }

  #restoreLlmRegistrations(entries: readonly unknown[]): void {
    const known = new Set(
      this.#registry.candidates(LLM_TOKEN).map((candidate) => candidate.id),
    );
    const restored: PersistedLlmRegistration[] = [];
    for (const [index, raw] of entries.entries()) {
      if (isPlainObject(raw) && typeof raw.id === 'string') {
        if (this.#configuredLlmIds.has(raw.id)) continue;
        if (known.has(raw.id)) {
          const existing = this.#persistedLlm.find((entry) => entry.id === raw.id);
          if (existing !== undefined) {
            restored.push(existing);
            continue;
          }
        }
      }
      let applied: { readonly provider: Readonly<Record<string, unknown>>; readonly persisted: PersistedLlmRegistration };
      try {
        applied = this.#applyLlmRegistration(raw);
      } catch (error) {
        throw restoreFailure('providers.llm', index, error);
      }
      restored.push(applied.persisted);
    }
    this.#persistedLlm.length = 0;
    for (const entry of restored) this.#persistedLlm.push(entry);
  }

  #restoreEmbeddingRegistrations(entries: readonly unknown[]): void {
    const known = new Set(
      this.#registry.candidates(EMBEDDING_TOKEN).map((candidate) => candidate.id),
    );
    const restored: PersistedEmbeddingRegistration[] = [];
    for (const [index, raw] of entries.entries()) {
      if (isPlainObject(raw) && typeof raw.id === 'string') {
        if (this.#configuredEmbeddingIds.has(raw.id)) continue;
        if (known.has(raw.id)) {
          const existing = this.#persistedEmbedding.find((entry) => entry.id === raw.id);
          if (existing !== undefined) {
            restored.push(existing);
            continue;
          }
        }
      }
      let applied: { readonly provider: Readonly<Record<string, unknown>>; readonly persisted: PersistedEmbeddingRegistration };
      try {
        applied = this.#applyEmbeddingRegistration(raw);
      } catch (error) {
        throw restoreFailure('providers.embedding', index, error);
      }
      restored.push(applied.persisted);
    }
    this.#persistedEmbedding.length = 0;
    for (const entry of restored) this.#persistedEmbedding.push(entry);
  }

  #pendingDelta(): AiStateDelta {
    return {
      ledger: this.#ledger.exportPendingState(),
      cache: this.#cache.exportPendingState(),
      semanticCache: this.#semanticCache.exportPendingState(),
      providers: {
        llm: [...this.#pendingLlm],
        embedding: [...this.#pendingEmbedding],
      },
    };
  }

  /**
   * Apply a validated delta record from the journal (or the local pending
   * delta) onto the base snapshot. Counters accumulate, cache entries replay
   * in LRU order within their bounds and provider registrations merge by id.
   */
  #applyDelta(current: PersistedAiState | null, rawDelta: unknown): PersistedAiState {
    const delta = parseAiStateDelta(rawDelta);
    const base: PersistedAiState = current ?? {
      version: AI_STATE_VERSION,
      ledger: { tenants: {} },
      cache: { entries: [], stats: {} },
      semanticCache: { entries: [], stats: {} },
      providers: { llm: [], embedding: [] },
    };
    return {
      version: AI_STATE_VERSION,
      ledger: mergeLedgerState(base.ledger, delta.ledger),
      cache: this.#cache.mergeState(base.cache, delta.cache),
      semanticCache: this.#semanticCache.mergeState(base.semanticCache, delta.semanticCache),
      providers: {
        llm: mergeProviderRegistrations(base.providers.llm, delta.providers.llm),
        embedding: mergeProviderRegistrations(
          base.providers.embedding,
          delta.providers.embedding,
        ),
      },
    };
  }

  #mergeState(current: PersistedAiState): PersistedAiState {
    return this.#applyDelta(current, this.#pendingDelta());
  }

  #clearPending(): void {
    this.#ledger.clearPending();
    this.#cache.clearPending();
    this.#semanticCache.clearPending();
    this.#pendingLlm.length = 0;
    this.#pendingEmbedding.length = 0;
  }

  #persist(): void {
    if (!this.#store.enabled) {
      this.#clearPending();
      return;
    }
    const merged = this.#store.append(this.#pendingDelta());
    this.#applyState(merged);
    this.#clearPending();
  }

  #registerInitialLlm(llm: LlmConfig, injected: LlmProvider | undefined): void {
    if (injected !== undefined) {
      this.#registry.register<LlmProvider>(LLM_TOKEN, {
        id: injected.id,
        kind: injected.kind,
        priority: llm.priority,
        summary: {
          id: injected.id,
          kind: injected.kind,
          model: injected.model,
          priority: llm.priority,
          ...(injected.reasoningStyle === undefined ? {} : { reasoningStyle: injected.reasoningStyle }),
        },
        instance: injected,
      });
      return;
    }
    if (!llm.enabled || llm.provider !== 'openai-compatible' || llm.baseUrl === null) {
      return;
    }
    const provider = new OpenAiCompatibleLlmProvider({
      id: 'openai-compatible',
      kind: 'openai-compatible',
      baseUrl: llm.baseUrl,
      model: llm.model as string,
      reasoningStyle: llm.reasoningStyle,
      apiKeyRef: llm.apiKeyRef,
      headers: llm.headers,
      credentialResolver: this.#credentialResolver,
      retry: shippingLlmRetry(this.#config),
    });
    this.#registry.register<LlmProvider>(LLM_TOKEN, {
      id: provider.id,
      kind: provider.kind,
      priority: llm.priority,
      summary: {
        id: provider.id,
        kind: provider.kind,
        model: provider.model,
        reasoningStyle: provider.reasoningStyle,
        priority: llm.priority,
      },
      instance: provider,
    });
  }

  #registerInitialEmbedding(
    embedding: EmbeddingConfig,
    injected: EmbeddingProvider | undefined,
  ): void {
    if (injected !== undefined) {
      this.#registry.register<EmbeddingProvider>(EMBEDDING_TOKEN, {
        id: injected.id,
        kind: injected.kind,
        priority: embedding.priority,
        summary: {
          id: injected.id,
          kind: injected.kind,
          model: injected.model,
          dimensions: injected.dimensions,
          priority: embedding.priority,
        },
        instance: injected,
      });
      return;
    }
    if (!embedding.enabled) return;
    if (embedding.provider === 'local-hash') {
      const dimensions = embedding.dimensions ?? 384;
      const provider = new LocalHashEmbeddingProvider({
        id: 'local-hash',
        kind: 'local-hash',
        model: embedding.model,
        dimensions,
      });
      this.#registry.register<EmbeddingProvider>(EMBEDDING_TOKEN, {
        id: provider.id,
        kind: provider.kind,
        priority: embedding.priority,
        summary: {
          id: provider.id,
          kind: provider.kind,
          model: provider.model,
          dimensions: provider.dimensions,
          priority: embedding.priority,
        },
        instance: provider,
      });
      return;
    }
    if (embedding.provider !== 'http' || embedding.baseUrl === null) {
      return;
    }
    const provider = new HttpEmbeddingProvider({
      id: 'http',
      kind: 'http',
      baseUrl: embedding.baseUrl,
      model: embedding.model as string,
      apiKeyRef: embedding.apiKeyRef,
      dimensions: embedding.dimensions,
      credentialResolver: this.#credentialResolver,
      retry: shippingEmbeddingRetry(this.#config),
    });
    this.#registry.register<EmbeddingProvider>(EMBEDDING_TOKEN, {
      id: provider.id,
      kind: provider.kind,
      priority: embedding.priority,
      summary: {
        id: provider.id,
        kind: provider.kind,
        model: provider.model,
        dimensions: provider.dimensions,
        priority: embedding.priority,
      },
      instance: provider,
    });
  }

  llmCapabilities(): AiLlmCapabilities {
    this.#syncState();
    const top = this.#registry.first<LlmProvider>(LLM_TOKEN);
    return {
      enabled: this.#config.llm.enabled && this.#config.llm.provider !== 'noop',
      configured: top !== null,
      provider: this.#config.llm.provider,
      token: LLM_TOKEN,
      alias: LLM_TOKEN_ALIAS,
      model: this.#config.llm.model,
      reasoningStyle: this.#config.llm.reasoningStyle,
      priority: this.#config.llm.priority,
      capabilities: top === null ? [] : top.capabilities(),
      candidates: this.#registry.candidates(LLM_TOKEN),
      routing: {
        enabled: this.#config.ai.routing.enabled,
        strongModel: this.#config.ai.routing.strongModel,
        weakModel: this.#config.ai.routing.weakModel,
      },
      budget: {
        enabled: this.#config.ai.budget.enabled,
        maxTokensPerTenant: this.#config.ai.budget.maxTokensPerTenant,
        maxTokensPerRun: this.#config.ai.budget.maxTokensPerRun,
      },
    };
  }

  embeddingCapabilities(tenant: string): AiEmbeddingCapabilities {
    this.#syncState();
    const top = this.#registry.first<EmbeddingProvider>(EMBEDDING_TOKEN);
    const cache = this.#cache.snapshot(tenant);
    return {
      enabled: this.#config.embedding.enabled && this.#config.embedding.provider !== 'noop',
      configured: top !== null,
      provider: this.#config.embedding.provider,
      token: EMBEDDING_TOKEN,
      alias: EMBEDDING_TOKEN_ALIAS,
      model: this.#config.embedding.model,
      dimensions: this.#config.embedding.dimensions,
      batchSize: this.#config.embedding.batchSize,
      maxPending: this.#config.embedding.maxPending,
      priority: this.#config.embedding.priority,
      capabilities: top === null ? [] : top.capabilities(),
      candidates: this.#registry.candidates(EMBEDDING_TOKEN),
      cache: {
        enabled: this.#config.ai.embedding.cache.enabled,
        scope: 'tenant',
        maxEntries: this.#config.ai.embedding.cache.maxEntries,
        entries: cache.entries,
      },
    };
  }

  resolveLlm(body: unknown): {
    token: string;
    selected: string;
    priority: number;
    candidates: readonly { id: string; kind: string; priority: number }[];
  } {
    this.#syncState();
    const token = parseResolveToken(body, LLM_TOKEN);
    const resolved = this.#registry.resolve<LlmProvider>(token);
    return {
      token: resolved.record.token,
      selected: resolved.record.id,
      priority: resolved.record.priority,
      candidates: resolved.candidates,
    };
  }

  resolveEmbedding(body: unknown): {
    token: string;
    selected: string;
    priority: number;
    candidates: readonly { id: string; kind: string; priority: number }[];
  } {
    this.#syncState();
    const token = parseResolveToken(body, EMBEDDING_TOKEN);
    const resolved = this.#registry.resolve<EmbeddingProvider>(token);
    return {
      token: resolved.record.token,
      selected: resolved.record.id,
      priority: resolved.record.priority,
      candidates: resolved.candidates,
    };
  }

  registerLlmProvider(body: unknown): { provider: Readonly<Record<string, unknown>> } {
    const applied = this.#applyLlmRegistration(body);
    this.#persistedLlm.push(applied.persisted);
    this.#pendingLlm.push(applied.persisted);
    this.#persist();
    return { provider: applied.provider };
  }

  #applyLlmRegistration(body: unknown): {
    readonly provider: Readonly<Record<string, unknown>>;
    readonly persisted: PersistedLlmRegistration;
  } {
    const raw = asRecord(body, 'body');
    checkKeys(raw, REGISTER_LLM_KEYS, 'body');
    const id = requireString(raw.id, 'body.id', 64);
    if (!PROVIDER_ID.test(id)) throw bad('body.id is malformed');
    const kind = raw.kind ?? 'openai-compatible';
    if (kind !== 'openai-compatible') throw bad('body.kind must be openai-compatible');
    const baseUrl = requireHttpUrl(raw.baseUrl, 'body.baseUrl');
    const model = requireString(raw.model, 'body.model', 256);
    const reasoningStyle = parseStyle(
      raw.reasoningStyle,
      'body.reasoningStyle',
      this.#config.llm.reasoningStyle,
    );
    const timeoutMs =
      optionalNumber(raw.timeoutMs, 'body.timeoutMs', 1, 600_000, true) ??
      this.#config.llm.timeoutMs;
    const headers = parseHeaders(raw.headers);
    const apiKeyRef = optionalApiKeyRef(raw.apiKeyRef, 'body.apiKeyRef');
    const priority =
      optionalNumber(raw.priority, 'body.priority', -10_000, 10_000, true) ??
      this.#config.llm.priority;
    const provider = new OpenAiCompatibleLlmProvider({
      id,
      kind,
      baseUrl,
      model,
      reasoningStyle,
      apiKeyRef,
      headers,
      credentialResolver: this.#credentialResolver,
      retry: {
        timeoutMs,
        maxRetries: this.#config.ai.transport.maxRetries,
        retryBudgetMs: this.#config.ai.transport.retryBudgetMs,
      },
    });
    const summary = Object.freeze({
      id: provider.id,
      kind: provider.kind,
      baseUrl,
      model: provider.model,
      reasoningStyle: provider.reasoningStyle,
      timeoutMs,
      priority,
    });
    this.#registry.register<LlmProvider>(LLM_TOKEN, {
      id,
      kind,
      priority,
      summary,
      instance: provider,
    });
    const persisted: PersistedLlmRegistration = {
      id,
      kind,
      baseUrl,
      model,
      reasoningStyle,
      timeoutMs,
      headers: { ...headers },
      apiKeyRef,
      priority,
    };
    return { provider: summary, persisted };
  }

  registerEmbeddingProvider(body: unknown): { provider: Readonly<Record<string, unknown>> } {
    const applied = this.#applyEmbeddingRegistration(body);
    this.#persistedEmbedding.push(applied.persisted);
    this.#pendingEmbedding.push(applied.persisted);
    this.#persist();
    return { provider: applied.provider };
  }

  #applyEmbeddingRegistration(body: unknown): {
    readonly provider: Readonly<Record<string, unknown>>;
    readonly persisted: PersistedEmbeddingRegistration;
  } {
    const raw = asRecord(body, 'body');
    checkKeys(raw, REGISTER_EMBEDDING_KEYS, 'body');
    const id = requireString(raw.id, 'body.id', 64);
    if (!PROVIDER_ID.test(id)) throw bad('body.id is malformed');
    const kind = raw.kind ?? 'http';
    const priority =
      optionalNumber(raw.priority, 'body.priority', -10_000, 10_000, true) ??
      this.#config.embedding.priority;
    if (kind === 'local-hash') {
      if (raw.baseUrl !== undefined && raw.baseUrl !== null) {
        throw bad('body.baseUrl is not supported for local-hash');
      }
      if (raw.apiKeyRef !== undefined && raw.apiKeyRef !== null) {
        throw bad('body.apiKeyRef is not supported for local-hash');
      }
      const dimensions =
        optionalNumber(raw.dimensions, 'body.dimensions', 1, 65_536, true) ?? 384;
      const model = optionalString(raw.model, 'body.model', 256) ?? null;
      const provider = new LocalHashEmbeddingProvider({ id, kind, model, dimensions });
      const summary = Object.freeze({
        id: provider.id,
        kind: provider.kind,
        model: provider.model,
        dimensions: provider.dimensions,
        priority,
      });
      this.#registry.register<EmbeddingProvider>(EMBEDDING_TOKEN, {
        id,
        kind,
        priority,
        summary,
        instance: provider,
      });
      const persisted: PersistedEmbeddingRegistration = {
        id,
        kind,
        ...(model === null ? {} : { model }),
        dimensions,
        priority,
      };
      return { provider: summary, persisted };
    }
    if (kind !== 'http') throw bad("body.kind must be 'http' or 'local-hash'");
    const baseUrl = requireHttpUrl(raw.baseUrl, 'body.baseUrl');
    const model = requireString(raw.model, 'body.model', 256);
    const apiKeyRef = optionalApiKeyRef(raw.apiKeyRef, 'body.apiKeyRef');
    let dimensions: number | null = null;
    if (raw.dimensions !== undefined && raw.dimensions !== null) {
      dimensions = optionalNumber(raw.dimensions, 'body.dimensions', 1, 65_536, true) as number;
    }
    const provider = new HttpEmbeddingProvider({
      id,
      kind,
      baseUrl,
      model,
      apiKeyRef,
      dimensions,
      credentialResolver: this.#credentialResolver,
      retry: shippingEmbeddingRetry(this.#config),
    });
    const summary = Object.freeze({
      id: provider.id,
      kind: provider.kind,
      baseUrl,
      model: provider.model,
      dimensions: provider.dimensions,
      priority,
    });
    this.#registry.register<EmbeddingProvider>(EMBEDDING_TOKEN, {
      id,
      kind,
      priority,
      summary,
      instance: provider,
    });
    const persisted: PersistedEmbeddingRegistration = {
      id,
      kind,
      baseUrl,
      model,
      ...(apiKeyRef === null ? {} : { apiKeyRef }),
      ...(dimensions === null ? {} : { dimensions }),
      priority,
    };
    return { provider: summary, persisted };
  }

  #resolveLlmProvider(): LlmProvider {
    if (!this.#registry.has(LLM_TOKEN)) {
      throw new NovaError(
        'E_AI_LLM_NOT_CONFIGURED',
        'no LLM provider is configured or registered',
      );
    }
    return this.#registry.resolve<LlmProvider>(LLM_TOKEN).record.instance;
  }

  #resolveEmbeddingProvider(): EmbeddingProvider {
    if (!this.#registry.has(EMBEDDING_TOKEN)) {
      throw new NovaError(
        'E_AI_EMBEDDING_NOT_CONFIGURED',
        'no embedding provider is configured or registered',
      );
    }
    return this.#registry.resolve<EmbeddingProvider>(EMBEDDING_TOKEN).record.instance;
  }

  #prepareChat(body: unknown): {
    readonly provider: LlmProvider;
    readonly request: NormalizedLlmRequest;
    readonly runId: string | undefined;
  } {
    const parsed = parseChatRequest(body);
    const provider = this.#resolveLlmProvider();
    const routing = this.#config.ai.routing;
    if (parsed.tier !== undefined && !routing.enabled) {
      throw bad('body.tier requires ai.routing.enabled');
    }
    let model = parsed.model;
    let reasoningStyle: LlmReasoningStyle =
      provider.reasoningStyle ?? this.#config.llm.reasoningStyle;
    if (routing.enabled && parsed.model === undefined) {
      const target = parsed.tier ?? (parsed.reasoning.enabled ? 'strong' : 'weak');
      const targetModel = target === 'strong' ? routing.strongModel : routing.weakModel;
      const targetStyle =
        target === 'strong' ? routing.strongReasoningStyle : routing.weakReasoningStyle;
      if (targetModel !== null) {
        model = targetModel;
        if (targetStyle !== null) reasoningStyle = targetStyle;
      }
    }
    const request: NormalizedLlmRequest = {
      messages: parsed.messages,
      ...(model === undefined ? {} : { model }),
      reasoningStyle,
      ...(parsed.temperature === undefined ? {} : { temperature: parsed.temperature }),
      ...(parsed.topP === undefined ? {} : { topP: parsed.topP }),
      ...(parsed.maxTokens === undefined ? {} : { maxTokens: parsed.maxTokens }),
      reasoning: parsed.reasoning,
      ...(parsed.tools === undefined ? {} : { tools: parsed.tools }),
      ...(parsed.toolChoice === undefined ? {} : { toolChoice: parsed.toolChoice }),
      ...(parsed.responseFormat === undefined ? {} : { responseFormat: parsed.responseFormat }),
    };
    return { provider, request, runId: parsed.runId };
  }

  #semanticBucket(
    request: NormalizedLlmRequest,
    embeddingModel: string,
    widthKey: number | null,
  ): string {
    return JSON.stringify([
      request.model ?? null,
      request.reasoningStyle,
      request.temperature ?? null,
      request.topP ?? null,
      request.maxTokens ?? null,
      request.responseFormat ?? null,
      request.reasoning.enabled,
      request.reasoning.effort,
      embeddingModel,
      widthKey,
    ]);
  }

  async #semanticProbe(
    tenant: string,
    request: NormalizedLlmRequest,
  ): Promise<{ readonly bucket: string; readonly text: string; readonly vector: readonly number[] } | null> {
    let text: string | null = null;
    for (let index = request.messages.length - 1; index >= 0; index -= 1) {
      const message = request.messages[index] as NormalizedLlmMessage;
      if (message.role === 'user') {
        text = message.content;
        break;
      }
    }
    if (text === null) return null;
    const provider = this.#resolveEmbeddingProvider();
    const effectiveModel = provider.model ?? provider.id;
    const widthKey = this.#config.embedding.dimensions ?? provider.dimensions;
    const cacheEnabled = this.#config.ai.embedding.cache.enabled;
    let vector: readonly number[] | null = null;
    if (cacheEnabled) {
      const cached = this.#cache.get(tenant, effectiveModel, widthKey, text);
      if (cached !== null) {
        vector = [...cached.vector];
        this.#ledger.recordEmbeddingCacheHit(tenant, cached.tokens);
      }
    }
    if (vector === null) {
      try {
        const completion = await provider.embed([text]);
        const validated = validateEmbeddingCompletion(completion, 1, widthKey, effectiveModel);
        const raw = validated.vectors[0] as number[];
        this.#ledger.recordEmbedding(tenant, validated.tokens);
        if (cacheEnabled) {
          this.#cache.set(tenant, effectiveModel, widthKey, text, {
            vector: raw,
            dimensions: validated.dimensions,
            tokens: validated.tokens,
          });
        }
        vector = raw;
      } catch {
        return null;
      }
    }
    return { bucket: this.#semanticBucket(request, effectiveModel, widthKey), text, vector };
  }

  #semanticEligible(request: NormalizedLlmRequest): boolean {
    return (
      this.#config.ai.semanticCache.enabled &&
      this.#registry.has(EMBEDDING_TOKEN) &&
      request.tools === undefined &&
      request.toolChoice === undefined
    );
  }

  async chat(tenant: string, body: unknown): Promise<LlmChatResponse> {
    this.#syncState();
    const prepared = this.#prepareChat(body);
    this.#ledger.check(tenant, prepared.runId);
    const semanticConfig = this.#config.ai.semanticCache;
    const probe = this.#semanticEligible(prepared.request)
      ? await this.#semanticProbe(tenant, prepared.request)
      : null;
    if (probe !== null) {
      const hit = this.#semanticCache.lookup(
        tenant,
        probe.bucket,
        probe.vector,
        semanticConfig.threshold,
      );
      if (hit !== null) {
        this.#persist();
        return { ...hit.response, cached: true };
      }
    }
    let completion: LlmCompletion;
    try {
      completion = await prepared.provider.complete(prepared.request);
    } catch (error) {
      if (error instanceof NovaError) throw error;
      throw new NovaError('E_AI_LLM_TRANSPORT', String(error));
    }
    const validated = validateLlmCompletion(completion);
    if (probe !== null) {
      this.#semanticCache.set(tenant, probe.bucket, probe.text, probe.vector, validated);
    }
    this.#ledger.recordLlm(tenant, prepared.runId, validated.usage);
    this.#persist();
    return validated;
  }

  async chatStream(tenant: string, body: unknown): Promise<ChatStreamSession> {
    this.#syncState();
    const prepared = this.#prepareChat(body);
    this.#ledger.check(tenant, prepared.runId);
    const semanticConfig = this.#config.ai.semanticCache;
    const probe = this.#semanticEligible(prepared.request)
      ? await this.#semanticProbe(tenant, prepared.request)
      : null;
    if (probe !== null) {
      const hit = this.#semanticCache.lookup(
        tenant,
        probe.bucket,
        probe.vector,
        semanticConfig.threshold,
      );
      if (hit !== null) {
        this.#persist();
        return new SingleShotChatStream({ ...hit.response, cached: true });
      }
    }
    const remember = (completion: LlmChatResponse): void => {
      if (probe !== null) {
        this.#semanticCache.set(tenant, probe.bucket, probe.text, probe.vector, completion);
      }
    };
    const stream = prepared.provider.stream;
    if (stream === undefined) {
      let completion: LlmCompletion;
      try {
        completion = await prepared.provider.complete(prepared.request);
      } catch (error) {
        if (error instanceof NovaError) throw error;
        throw new NovaError('E_AI_LLM_TRANSPORT', String(error));
      }
      const validated = validateLlmCompletion(completion);
      remember(validated);
      this.#ledger.recordLlm(tenant, prepared.runId, validated.usage);
      this.#persist();
      return new SingleShotChatStream(validated);
    }
    let handle: LlmStreamHandle;
    try {
      handle = await stream.call(prepared.provider, prepared.request);
    } catch (error) {
      if (error instanceof NovaError) throw error;
      throw new NovaError('E_AI_LLM_TRANSPORT', String(error));
    }
    return new ProviderChatStream(
      handle,
      (usage) => {
        this.#ledger.recordLlm(tenant, prepared.runId, usage);
        this.#persist();
      },
      remember,
    );
  }

  async embed(tenant: string, body: unknown): Promise<AiEmbeddingResponse> {
    this.#syncState();
    const parsed = parseEmbedRequest(body, this.#config.embedding.maxPending);
    const provider = this.#resolveEmbeddingProvider();
    this.#ledger.check(tenant, undefined);
    const effectiveModel = parsed.model ?? provider.model ?? provider.id;
    const widthKey = this.#config.embedding.dimensions ?? provider.dimensions;
    const cacheEnabled = this.#config.ai.embedding.cache.enabled;
    const uniqueTexts: string[] = [];
    const indexByText = new Map<string, number>();
    const inputIndices: number[] = [];
    for (const text of parsed.texts) {
      let index = indexByText.get(text);
      if (index === undefined) {
        index = uniqueTexts.length;
        indexByText.set(text, index);
        uniqueTexts.push(text);
      }
      inputIndices.push(index);
    }
    const vectorsByUnique = new Array<number[] | null>(uniqueTexts.length).fill(null);
    const missing: { readonly index: number; readonly text: string }[] = [];
    let hits = 0;
    let resultDimensions = widthKey ?? 0;
    let model = effectiveModel;
    for (let index = 0; index < uniqueTexts.length; index += 1) {
      if (!cacheEnabled) {
        missing.push({ index, text: uniqueTexts[index] as string });
        continue;
      }
      const cached = this.#cache.get(tenant, effectiveModel, widthKey, uniqueTexts[index] as string);
      if (cached === null) {
        missing.push({ index, text: uniqueTexts[index] as string });
      } else {
        vectorsByUnique[index] = [...cached.vector];
        resultDimensions = cached.dimensions;
        hits += 1;
        this.#ledger.recordEmbeddingCacheHit(tenant, cached.tokens);
      }
    }
    let totalTokens = 0;
    let providerRequests = 0;
    const batchSize = this.#config.embedding.batchSize;
    for (let offset = 0; offset < missing.length; offset += batchSize) {
      const chunk = missing.slice(offset, offset + batchSize);
      let completion: EmbeddingCompletion;
      try {
        completion = await provider.embed(chunk.map((entry) => entry.text));
      } catch (error) {
        if (error instanceof NovaError) throw error;
        throw new NovaError('E_AI_EMBEDDING_TRANSPORT', String(error));
      }
      const validated = validateEmbeddingCompletion(
        completion,
        chunk.length,
        widthKey,
        effectiveModel,
      );
      totalTokens += validated.tokens;
      providerRequests += 1;
      model = validated.model;
      resultDimensions = validated.dimensions;
      const perTextTokens =
        validated.tokens > 0 ? Math.ceil(validated.tokens / chunk.length) : 0;
      for (let index = 0; index < chunk.length; index += 1) {
        const target = chunk[index] as { readonly index: number; readonly text: string };
        const vector = validated.vectors[index] as number[];
        vectorsByUnique[target.index] = vector;
        if (cacheEnabled) {
          this.#cache.set(tenant, effectiveModel, widthKey, target.text, {
            vector,
            dimensions: validated.dimensions,
            tokens: perTextTokens,
          });
        }
      }
    }
    this.#ledger.recordEmbedding(tenant, totalTokens);
    this.#persist();
    const vectors = inputIndices.map((index) => vectorsByUnique[index] as number[]);
    return {
      vectors,
      model,
      dimensions: resultDimensions,
      usage: { tokens: totalTokens, requests: providerRequests, cacheHits: hits },
    };
  }

  openAiModels(): readonly string[] {
    this.#syncState();
    const llm = this.#registry.first<LlmProvider>(LLM_TOKEN);
    const embedding = this.#registry.first<EmbeddingProvider>(EMBEDDING_TOKEN);
    const routing = this.#config.ai.routing;
    const candidates: readonly (string | null | undefined)[] = [
      this.#config.llm.model,
      llm?.model,
      routing.enabled ? routing.strongModel : null,
      routing.enabled ? routing.weakModel : null,
      this.#config.embedding.model,
      embedding?.model,
    ];
    const ids = new Set<string>();
    for (const candidate of candidates) {
      if (candidate) ids.add(candidate);
    }
    return [...ids];
  }

  usage(tenant: string): AiUsageResponse {
    this.#syncState();
    const snapshot = this.#cache.snapshot(tenant);
    const semanticSnapshot = this.#semanticCache.snapshot(tenant);
    const semanticConfig = this.#config.ai.semanticCache;
    return {
      usage: this.#ledger.snapshot(tenant),
      cache: {
        ...snapshot,
        enabled: this.#config.ai.embedding.cache.enabled,
      },
      semanticCache: {
        enabled: semanticConfig.enabled,
        scope: semanticConfig.scope,
        threshold: semanticConfig.threshold,
        maxEntries: semanticConfig.maxEntries,
        entries: semanticSnapshot.entries,
        hits: semanticSnapshot.hits,
        misses: semanticSnapshot.misses,
        savedTokens: semanticSnapshot.savedTokens,
      },
    };
  }
}

/** Create the product AI extension plane from validated configuration. */
export function createAiPlane(config: UserConfig, options: AiPlaneOptions = {}): AiPlane {
  return new AiPlane(config, options);
}
