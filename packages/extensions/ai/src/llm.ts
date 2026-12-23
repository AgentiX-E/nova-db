import type {
  LlmChatMessage,
  LlmReasoningStyle,
  LlmToolCall,
  LlmToolCallDelta,
  LlmUsage,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import {
  postJson,
  postJsonStream,
  TransportFailure,
  type AiRetryOptions,
} from './transport.ts';
import { sseDataFrames } from './sse.ts';

export type LlmEffort = 'low' | 'high' | 'max';

const EFFORT_ALIASES: Readonly<Record<string, LlmEffort>> = {
  minimal: 'low',
  low: 'low',
  medium: 'high',
  high: 'high',
  xhigh: 'high',
  max: 'max',
  ultra: 'max',
};

/** Normalize a friendly reasoning effort alias into a provider value. */
export function normalizeEffort(value: string): LlmEffort {
  const mapped = EFFORT_ALIASES[value];
  if (mapped === undefined) {
    throw new NovaError('E_AI_BAD_REQUEST', `unknown reasoning effort: ${value}`);
  }
  return mapped;
}

export interface NormalizedLlmMessage {
  readonly role: LlmChatMessage['role'];
  readonly content: string;
  readonly name?: string;
  readonly toolCallId?: string;
  readonly toolCalls?: readonly LlmToolCall[];
  readonly reasoningContent?: string;
}

export interface NormalizedLlmRequest {
  readonly messages: readonly NormalizedLlmMessage[];
  readonly model?: string;
  readonly reasoningStyle: LlmReasoningStyle;
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
  readonly reasoning: { readonly enabled: boolean; readonly effort: LlmEffort };
  readonly tools?: readonly unknown[];
  readonly toolChoice?: unknown;
  readonly responseFormat?: 'json' | 'text';
}

export interface LlmCompletion {
  readonly content: string;
  readonly reasoningContent: string | null;
  readonly finishReason: string;
  readonly model: string;
  readonly toolCalls?: readonly LlmToolCall[];
  readonly usage: LlmUsage;
}

export interface LlmStreamDelta {
  readonly content?: string;
  readonly reasoningContent?: string;
  readonly finishReason?: string;
  readonly toolCalls?: readonly LlmToolCallDelta[];
  /** True when the delta replays a chat response served from the semantic cache. */
  readonly cached?: boolean;
}

export interface LlmStreamHandle {
  next(): Promise<LlmStreamDelta | null>;
  completion(): LlmCompletion;
  cancel(): Promise<void>;
}

export interface LlmProvider {
  readonly id: string;
  readonly kind: string;
  readonly model: string | null;
  readonly reasoningStyle?: LlmReasoningStyle;
  capabilities(): readonly string[];
  complete(request: NormalizedLlmRequest): Promise<LlmCompletion>;
  stream?(request: NormalizedLlmRequest): Promise<LlmStreamHandle>;
}

/** Translate a normalized request into the OpenAI-compatible wire body. */
export function toWireBody(
  request: NormalizedLlmRequest,
  fallbackModel: string,
): Record<string, unknown> {
  const model = request.model ?? fallbackModel;
  const messages = request.messages.map((message) => {
    const out: Record<string, unknown> = { role: message.role, content: message.content };
    if (message.name !== undefined) out.name = message.name;
    if (message.toolCallId !== undefined) out.tool_call_id = message.toolCallId;
    if (message.toolCalls !== undefined) out.tool_calls = message.toolCalls;
    if (
      request.reasoningStyle === 'deepseek' &&
      message.role === 'assistant' &&
      message.reasoningContent !== undefined
    ) {
      out.reasoning_content = message.reasoningContent;
    }
    return out;
  });
  const body: Record<string, unknown> = { model, messages };
  if (request.reasoningStyle === 'deepseek') {
    body.thinking = { type: request.reasoning.enabled ? 'enabled' : 'disabled' };
    if (request.reasoning.enabled) body.reasoning_effort = request.reasoning.effort;
  } else if (request.reasoning.enabled) {
    body.reasoning_effort = request.reasoning.effort;
  }
  if (!request.reasoning.enabled && request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
  if (request.tools !== undefined && request.tools.length > 0) {
    body.tools = request.tools;
    if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice;
  }
  if (request.responseFormat !== undefined) {
    body.response_format = { type: request.responseFormat };
  }
  return body;
}

function badLlmResponse(detail: string): NovaError {
  return new NovaError('E_AI_LLM_BAD_RESPONSE', detail);
}

/** Validate an OpenAI-compatible non-streaming `tool_calls` array. */
export function parseLlmToolCalls(
  value: unknown,
  fail: (detail: string) => NovaError = badLlmResponse,
): LlmToolCall[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw fail('tool_calls must be an array');
  const calls: LlmToolCall[] = [];
  for (const [index, raw] of value.entries()) {
    const base = `tool_calls[${index}]`;
    if (!isPlainObject(raw)) throw fail(`${base} must be an object`);
    if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 256) {
      throw fail(`${base}.id must be a non-empty string`);
    }
    if (raw.type !== 'function') throw fail(`${base}.type must be 'function'`);
    const fn = raw.function;
    if (!isPlainObject(fn)) throw fail(`${base}.function must be an object`);
    if (typeof fn.name !== 'string' || fn.name.length === 0 || fn.name.length > 256) {
      throw fail(`${base}.function.name must be a non-empty string`);
    }
    if (typeof fn.arguments !== 'string') {
      throw fail(`${base}.function.arguments must be a string`);
    }
    calls.push({
      id: raw.id,
      type: 'function',
      function: { name: fn.name, arguments: fn.arguments },
    });
  }
  return calls.length === 0 ? undefined : calls;
}

/** Validate an OpenAI-compatible streaming `tool_calls` delta array. */
export function parseLlmToolCallDeltas(
  value: unknown,
  fail: (detail: string) => NovaError = badLlmResponse,
): LlmToolCallDelta[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw fail('tool_calls delta must be an array');
  const deltas: LlmToolCallDelta[] = [];
  for (const [position, raw] of value.entries()) {
    const base = `tool_calls[${position}]`;
    if (!isPlainObject(raw)) throw fail(`${base} must be an object`);
    if (typeof raw.index !== 'number' || !Number.isInteger(raw.index) || raw.index < 0) {
      throw fail(`${base}.index must be a non-negative integer`);
    }
    let id: string | undefined;
    if (raw.id !== undefined) {
      if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 256) {
        throw fail(`${base}.id must be a non-empty string`);
      }
      id = raw.id;
    }
    if (raw.type !== undefined && raw.type !== 'function') {
      throw fail(`${base}.type must be 'function'`);
    }
    let fn: { readonly name?: string; readonly arguments?: string } | undefined;
    if (raw.function !== undefined) {
      if (!isPlainObject(raw.function)) throw fail(`${base}.function must be an object`);
      for (const key of Object.keys(raw.function)) {
        if (key !== 'name' && key !== 'arguments') {
          throw fail(`${base}.function.${key} is not a supported field`);
        }
      }
      let name: string | undefined;
      if (raw.function.name !== undefined) {
        if (
          typeof raw.function.name !== 'string' ||
          raw.function.name.length === 0 ||
          raw.function.name.length > 256
        ) {
          throw fail(`${base}.function.name must be a non-empty string`);
        }
        name = raw.function.name;
      }
      let args: string | undefined;
      if (raw.function.arguments !== undefined) {
        if (typeof raw.function.arguments !== 'string') {
          throw fail(`${base}.function.arguments must be a string`);
        }
        args = raw.function.arguments;
      }
      fn = {
        ...(name === undefined ? {} : { name }),
        ...(args === undefined ? {} : { arguments: args }),
      };
    }
    if (id === undefined && raw.type === undefined && fn === undefined) {
      throw fail(`${base} must carry id, type or function`);
    }
    deltas.push({
      index: raw.index,
      ...(id === undefined ? {} : { id }),
      ...(raw.type === undefined ? {} : { type: 'function' as const }),
      ...(fn === undefined ? {} : { function: fn }),
    });
  }
  return deltas.length === 0 ? undefined : deltas;
}

function tokenCount(value: unknown, field: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw badLlmResponse(`usage.${field} must be a non-negative integer`);
  }
  return value;
}

function parseUsage(value: unknown): LlmUsage {
  if (value === undefined || value === null) {
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  }
  if (!isPlainObject(value)) throw badLlmResponse('usage must be an object');
  const promptTokens = tokenCount(value.prompt_tokens, 'prompt_tokens');
  const completionTokens = tokenCount(value.completion_tokens, 'completion_tokens');
  const totalTokens =
    value.total_tokens === undefined
      ? promptTokens + completionTokens
      : tokenCount(value.total_tokens, 'total_tokens');
  let reasoningTokens: number | undefined;
  const details = value.completion_tokens_details;
  if (details !== undefined && details !== null) {
    if (!isPlainObject(details)) throw badLlmResponse('usage.completion_tokens_details must be an object');
    if (details.reasoning_tokens !== undefined) {
      reasoningTokens = tokenCount(details.reasoning_tokens, 'completion_tokens_details.reasoning_tokens');
    }
  } else if (value.reasoning_tokens !== undefined) {
    reasoningTokens = tokenCount(value.reasoning_tokens, 'reasoning_tokens');
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

/** Normalize an OpenAI-compatible completion payload into the shared shape. */
export function fromWireResponse(value: unknown, fallbackModel: string): LlmCompletion {
  if (!isPlainObject(value)) throw badLlmResponse('completion body must be a JSON object');
  const choices = value.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw badLlmResponse('response.choices must be a non-empty array');
  }
  const choice = choices[0];
  if (!isPlainObject(choice)) throw badLlmResponse('response.choices[0] must be an object');
  const message = choice.message;
  if (!isPlainObject(message)) throw badLlmResponse('response message must be an object');
  const toolCalls = parseLlmToolCalls(message.tool_calls);
  let content: string;
  if (typeof message.content === 'string') {
    content = message.content;
  } else if (
    toolCalls !== undefined &&
    (message.content === undefined || message.content === null)
  ) {
    content = '';
  } else {
    throw badLlmResponse('response message content must be a string');
  }
  const rawReasoning = message.reasoning_content;
  if (rawReasoning !== undefined && rawReasoning !== null && typeof rawReasoning !== 'string') {
    throw badLlmResponse('message.reasoning_content must be a string');
  }
  const reasoningContent =
    typeof rawReasoning === 'string' && rawReasoning.length > 0 ? rawReasoning : null;
  const finishReason =
    typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0
      ? choice.finish_reason
      : 'stop';
  const model =
    typeof value.model === 'string' && value.model.length > 0 ? value.model : fallbackModel;
  return {
    content,
    reasoningContent,
    finishReason,
    model,
    ...(toolCalls === undefined ? {} : { toolCalls }),
    usage: parseUsage(value.usage),
  };
}

export interface ParsedStreamChunk {
  readonly content?: string;
  readonly reasoningContent?: string;
  readonly finishReason?: string;
  readonly toolCalls?: readonly LlmToolCallDelta[];
  readonly model: string;
  readonly usage?: LlmUsage;
}

/** Normalize one OpenAI-compatible SSE chunk without losing deltas. */
export function parseStreamChunk(data: string, fallbackModel: string): ParsedStreamChunk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw badLlmResponse('stream chunk is not valid JSON');
  }
  if (!isPlainObject(parsed)) throw badLlmResponse('stream chunk must be a JSON object');
  const choices = parsed.choices;
  if (!Array.isArray(choices)) throw badLlmResponse('stream chunk choices must be an array');
  let content: string | undefined;
  let reasoningContent: string | undefined;
  let finishReason: string | undefined;
  let toolCalls: LlmToolCallDelta[] | undefined;
  if (choices.length > 0) {
    const choice = choices[0];
    if (!isPlainObject(choice)) throw badLlmResponse('stream choice must be an object');
    const delta = choice.delta;
    if (delta !== undefined) {
      if (!isPlainObject(delta)) throw badLlmResponse('stream choice delta must be an object');
      const rawContent = delta.content;
      if (rawContent !== undefined && rawContent !== null) {
        if (typeof rawContent !== 'string') {
          throw badLlmResponse('stream delta content must be a string');
        }
        if (rawContent.length > 0) content = rawContent;
      }
      const rawReasoning = delta.reasoning_content;
      if (rawReasoning !== undefined && rawReasoning !== null) {
        if (typeof rawReasoning !== 'string') {
          throw badLlmResponse('stream delta reasoning_content must be a string');
        }
        if (rawReasoning.length > 0) reasoningContent = rawReasoning;
      }
      toolCalls = parseLlmToolCallDeltas(delta.tool_calls);
    }
    const rawFinish = choice.finish_reason;
    if (rawFinish !== undefined && rawFinish !== null) {
      if (typeof rawFinish !== 'string') {
        throw badLlmResponse('stream choice finish_reason must be a string');
      }
      if (rawFinish.length > 0) finishReason = rawFinish;
    }
  }
  const model =
    typeof parsed.model === 'string' && parsed.model.length > 0 ? parsed.model : fallbackModel;
  const usage =
    parsed.usage === undefined || parsed.usage === null ? undefined : parseUsage(parsed.usage);
  return {
    ...(content === undefined ? {} : { content }),
    ...(reasoningContent === undefined ? {} : { reasoningContent }),
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    model,
    ...(usage === undefined ? {} : { usage }),
  };
}

class OpenAiLlmStream implements LlmStreamHandle {
  readonly #frames: AsyncGenerator<string>;
  readonly #fallbackModel: string;
  #content = '';
  #reasoning = '';
  #finishReason: string | undefined;
  #model: string;
  #usage: LlmUsage | undefined;
  #done = false;
  readonly #toolCalls = new Map<
    number,
    { id: string; name: string; arguments: string }
  >();

  constructor(frames: AsyncGenerator<string>, fallbackModel: string) {
    this.#frames = frames;
    this.#fallbackModel = fallbackModel;
    this.#model = fallbackModel;
  }

  async next(): Promise<LlmStreamDelta | null> {
    if (this.#done) return null;
    for (;;) {
      const step = await this.#frames.next();
      if (step.done) throw badLlmResponse('provider stream ended before [DONE]');
      const data = step.value;
      if (data === '[DONE]') {
        this.#done = true;
        return null;
      }
      const parsed = parseStreamChunk(data, this.#fallbackModel);
      this.#model = parsed.model;
      if (parsed.usage !== undefined) this.#usage = parsed.usage;
      if (parsed.content !== undefined) this.#content += parsed.content;
      if (parsed.reasoningContent !== undefined) this.#reasoning += parsed.reasoningContent;
      if (parsed.finishReason !== undefined) this.#finishReason = parsed.finishReason;
      if (parsed.toolCalls !== undefined) {
        for (const call of parsed.toolCalls) {
          let state = this.#toolCalls.get(call.index);
          if (state === undefined) {
            state = { id: '', name: '', arguments: '' };
            this.#toolCalls.set(call.index, state);
          }
          if (call.id !== undefined) state.id = call.id;
          if (call.function?.name !== undefined) state.name += call.function.name;
          if (call.function?.arguments !== undefined) state.arguments += call.function.arguments;
        }
      }
      const delta: LlmStreamDelta = {
        ...(parsed.content === undefined ? {} : { content: parsed.content }),
        ...(parsed.reasoningContent === undefined
          ? {}
          : { reasoningContent: parsed.reasoningContent }),
        ...(parsed.finishReason === undefined ? {} : { finishReason: parsed.finishReason }),
        ...(parsed.toolCalls === undefined ? {} : { toolCalls: parsed.toolCalls }),
      };
      if (
        parsed.content !== undefined ||
        parsed.reasoningContent !== undefined ||
        parsed.finishReason !== undefined ||
        parsed.toolCalls !== undefined
      ) {
        return delta;
      }
    }
  }

  completion(): LlmCompletion {
    const toolCalls: LlmToolCall[] = [...this.#toolCalls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, state]) => ({
        id: state.id,
        type: 'function' as const,
        function: { name: state.name, arguments: state.arguments },
      }));
    return {
      content: this.#content,
      reasoningContent: this.#reasoning.length > 0 ? this.#reasoning : null,
      finishReason: this.#finishReason ?? 'stop',
      model: this.#model,
      ...(toolCalls.length === 0 ? {} : { toolCalls }),
      usage: this.#usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    };
  }

  async cancel(): Promise<void> {
    await this.#frames.return(undefined);
  }
}

function mapLlmTransportFailure(error: TransportFailure): NovaError {
  switch (error.kind) {
    case 'timeout':
      return new NovaError('E_AI_LLM_TIMEOUT', error.message, { attempts: error.attempts });
    case 'quota':
      return new NovaError('E_AI_LLM_QUOTA_EXHAUSTED', error.message, {
        attempts: error.attempts,
        status: 429,
        ...(error.retryAfterSeconds === undefined
          ? {}
          : { retryAfterSeconds: error.retryAfterSeconds }),
      });
    case 'http':
      return new NovaError('E_AI_LLM_HTTP_STATUS', error.message, {
        attempts: error.attempts,
        status: error.status,
        upstreamBody: error.body,
      });
    case 'transport':
      return new NovaError('E_AI_LLM_TRANSPORT', error.message, { attempts: error.attempts });
    case 'bad_response':
      return new NovaError('E_AI_LLM_BAD_RESPONSE', error.message, { attempts: error.attempts });
  }
}

export type CredentialResolver = (
  ref: string,
) => string | undefined | Promise<string | undefined>;

export interface OpenAiLlmOptions {
  readonly id: string;
  readonly kind?: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly reasoningStyle: LlmReasoningStyle;
  readonly apiKeyRef: string | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly credentialResolver: CredentialResolver;
  readonly retry: AiRetryOptions;
}

/** OpenAI-compatible chat provider with DeepSeek reasoning translation. */
export class OpenAiCompatibleLlmProvider implements LlmProvider {
  readonly id: string;
  readonly kind: string;
  readonly model: string;
  readonly reasoningStyle: LlmReasoningStyle;
  readonly #baseUrl: string;
  readonly #apiKeyRef: string | null;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #credentialResolver: CredentialResolver;
  readonly #retry: AiRetryOptions;

  constructor(options: OpenAiLlmOptions) {
    this.id = options.id;
    this.kind = options.kind ?? 'openai-compatible';
    this.model = options.model;
    this.reasoningStyle = options.reasoningStyle;
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.#apiKeyRef = options.apiKeyRef;
    this.#headers = options.headers;
    this.#credentialResolver = options.credentialResolver;
    this.#retry = options.retry;
  }

  capabilities(): readonly string[] {
    return ['chat', 'reasoning', 'tools', 'stream', 'json'];
  }

  async #resolveApiKey(): Promise<string> {
    if (this.#apiKeyRef === null) return '';
    const value = await this.#credentialResolver(this.#apiKeyRef);
    if (typeof value !== 'string' || value.length === 0) {
      throw new NovaError(
        'E_AI_LLM_NOT_CONFIGURED',
        `credential reference ${this.#apiKeyRef} did not resolve to a secret`,
        { apiKeyRef: this.#apiKeyRef },
      );
    }
    return value;
  }

  #requestHeaders(apiKey: string): Record<string, string> {
    return {
      ...this.#headers,
      'content-type': 'application/json',
      ...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
    };
  }

  async complete(request: NormalizedLlmRequest): Promise<LlmCompletion> {
    const headers = this.#requestHeaders(await this.#resolveApiKey());
    const body = toWireBody(request, this.model);
    let result;
    try {
      result = await postJson(
        `${this.#baseUrl}/chat/completions`,
        headers,
        body,
        this.#retry,
      );
    } catch (error) {
      if (error instanceof TransportFailure) throw mapLlmTransportFailure(error);
      throw new NovaError('E_AI_LLM_TRANSPORT', String(error));
    }
    return fromWireResponse(result.body, this.model);
  }

  async stream(request: NormalizedLlmRequest): Promise<LlmStreamHandle> {
    const headers = this.#requestHeaders(await this.#resolveApiKey());
    const body = {
      ...toWireBody(request, this.model),
      stream: true,
      stream_options: { include_usage: true },
    };
    let result;
    try {
      result = await postJsonStream(
        `${this.#baseUrl}/chat/completions`,
        headers,
        body,
        this.#retry,
      );
    } catch (error) {
      if (error instanceof TransportFailure) throw mapLlmTransportFailure(error);
      throw new NovaError('E_AI_LLM_TRANSPORT', String(error));
    }
    return new OpenAiLlmStream(sseDataFrames(result.body), this.model);
  }
}
