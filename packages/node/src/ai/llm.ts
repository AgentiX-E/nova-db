import type { LlmChatMessage, LlmReasoningStyle, LlmUsage } from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  postJson,
  TransportFailure,
  type AiRetryOptions,
} from './transport.ts';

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
  readonly usage: LlmUsage;
}

export interface LlmProvider {
  readonly id: string;
  readonly kind: string;
  readonly model: string | null;
  readonly reasoningStyle?: LlmReasoningStyle;
  capabilities(): readonly string[];
  complete(request: NormalizedLlmRequest): Promise<LlmCompletion>;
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
  if (!isPlainObject(message) || typeof message.content !== 'string') {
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
    content: message.content,
    reasoningContent,
    finishReason,
    model,
    usage: parseUsage(value.usage),
  };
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
    return ['chat', 'reasoning', 'tools', 'json'];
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

  async complete(request: NormalizedLlmRequest): Promise<LlmCompletion> {
    const apiKey = await this.#resolveApiKey();
    const headers: Record<string, string> = {
      ...this.#headers,
      'content-type': 'application/json',
      ...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
    };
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
}
