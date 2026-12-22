import { Buffer } from 'node:buffer';
import type {
  AiEmbeddingResponse,
  LlmChatMessage,
  LlmChatResponse,
  LlmUsage,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import { normalizeEffort, parseLlmToolCalls, type LlmEffort } from './llm.ts';

const CHAT_KEYS = new Set([
  'model',
  'messages',
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'stream',
  'stream_options',
  'tools',
  'tool_choice',
  'response_format',
  'reasoning_effort',
  'n',
]);
const CHAT_MESSAGE_KEYS = new Set([
  'role',
  'content',
  'name',
  'tool_call_id',
  'tool_calls',
  'refusal',
  'reasoning_content',
]);
const CHAT_MESSAGE_ROLES: readonly string[] = [
  'system',
  'developer',
  'user',
  'assistant',
  'tool',
];
const STREAM_OPTION_KEYS = new Set(['include_usage']);
const RESPONSE_FORMAT_KEYS = new Set(['type']);
const EMBEDDING_KEYS = new Set(['model', 'input', 'encoding_format']);
const OPENAI_ERROR_TYPES: Readonly<Record<number, string>> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  409: 'invalid_request_error',
  422: 'invalid_request_error',
  429: 'rate_limit_error',
};

function bad(detail: string): NovaError {
  return new NovaError('E_AI_BAD_REQUEST', detail);
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw bad(`${what} must be a JSON object`);
  return value;
}

function checkKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  what: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw bad(`${what}.${key} is not a supported field`);
  }
}

function requireModel(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw bad('body.model must be a non-empty string');
  }
  return value;
}

function parseBoundedNumber(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw bad(`${field} must be a number in [${min}, ${max}]`);
  }
  return value;
}

function parseMessage(value: unknown, field: string): LlmChatMessage {
  const raw = asRecord(value, field);
  checkKeys(raw, CHAT_MESSAGE_KEYS, field);
  const rawRole = raw.role;
  if (typeof rawRole !== 'string' || !CHAT_MESSAGE_ROLES.includes(rawRole)) {
    throw bad(`${field}.role must be system, developer, user, assistant or tool`);
  }
  const role = (rawRole === 'developer' ? 'system' : rawRole) as LlmChatMessage['role'];
  const toolCalls = parseLlmToolCalls(raw.tool_calls, (detail) => bad(`${field}.${detail}`));
  if (toolCalls !== undefined && role !== 'assistant') {
    throw bad(`${field}.tool_calls is only valid for assistant messages`);
  }
  let content: string;
  if (typeof raw.content === 'string') {
    content = raw.content;
  } else if (
    toolCalls !== undefined &&
    (raw.content === undefined || raw.content === null)
  ) {
    content = '';
  } else {
    throw bad(`${field}.content must be a string`);
  }
  if (raw.refusal !== undefined && raw.refusal !== null && typeof raw.refusal !== 'string') {
    throw bad(`${field}.refusal must be a string or null`);
  }
  let name: string | undefined;
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || raw.name.length === 0 || raw.name.length > 256) {
      throw bad(`${field}.name must be a non-empty string`);
    }
    name = raw.name;
  }
  let toolCallId: string | undefined;
  if (raw.tool_call_id !== undefined) {
    if (
      typeof raw.tool_call_id !== 'string' ||
      raw.tool_call_id.length === 0 ||
      raw.tool_call_id.length > 256
    ) {
      throw bad(`${field}.tool_call_id must be a non-empty string`);
    }
    toolCallId = raw.tool_call_id;
  }
  let reasoningContent: string | undefined;
  if (raw.reasoning_content !== undefined) {
    if (typeof raw.reasoning_content !== 'string') {
      throw bad(`${field}.reasoning_content must be a string`);
    }
    reasoningContent = raw.reasoning_content;
  }
  return {
    role,
    content,
    ...(name === undefined ? {} : { name }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(reasoningContent === undefined ? {} : { reasoningContent }),
  };
}

function parseResponseFormat(value: unknown): 'json' | 'text' {
  const raw = asRecord(value, 'body.response_format');
  checkKeys(raw, RESPONSE_FORMAT_KEYS, 'body.response_format');
  if (raw.type === 'json_object') return 'json';
  if (raw.type === 'text') return 'text';
  throw bad("body.response_format.type must be 'text' or 'json_object'");
}

/** Parsed OpenAI-compatible chat completion request. */
export interface ParsedOpenAiChat {
  /** Requested model identifier, echoed in streamed chunks. */
  readonly model: string;
  readonly stream: boolean;
  readonly includeUsage: boolean;
  /** Camel-case body accepted by the NovaDB AI plane. */
  readonly body: Readonly<Record<string, unknown>>;
}

/** Validate an OpenAI Chat Completions request subset into the AI plane shape. */
export function parseOpenAiChat(body: unknown): ParsedOpenAiChat {
  const raw = asRecord(body, 'body');
  checkKeys(raw, CHAT_KEYS, 'body');
  const model = requireModel(raw.model);
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    throw bad('body.messages must be a non-empty array');
  }
  const messages = raw.messages.map((entry, index) =>
    parseMessage(entry, `body.messages[${index}]`),
  );
  let stream = false;
  if (raw.stream !== undefined) {
    if (typeof raw.stream !== 'boolean') throw bad('body.stream must be a boolean');
    stream = raw.stream;
  }
  let includeUsage = false;
  if (raw.stream_options !== undefined) {
    if (!stream) throw bad('body.stream_options requires body.stream to be true');
    const options = asRecord(raw.stream_options, 'body.stream_options');
    checkKeys(options, STREAM_OPTION_KEYS, 'body.stream_options');
    if (options.include_usage !== undefined) {
      if (typeof options.include_usage !== 'boolean') {
        throw bad('body.stream_options.include_usage must be a boolean');
      }
      includeUsage = options.include_usage;
    }
  }
  if (raw.n !== undefined && raw.n !== 1) {
    throw bad('body.n must be 1');
  }
  const requestBody: Record<string, unknown> = { model, messages };
  const temperature = parseBoundedNumber(raw.temperature, 'body.temperature', 0, 2);
  if (temperature !== undefined) requestBody.temperature = temperature;
  const topP = parseBoundedNumber(raw.top_p, 'body.top_p', 0, 1);
  if (topP !== undefined) requestBody.topP = topP;
  if (raw.max_tokens !== undefined && raw.max_completion_tokens !== undefined) {
    throw bad('body.max_tokens and body.max_completion_tokens cannot both be set');
  }
  const maxTokenValue = raw.max_tokens ?? raw.max_completion_tokens;
  if (maxTokenValue !== undefined) {
    if (
      typeof maxTokenValue !== 'number' ||
      !Number.isInteger(maxTokenValue) ||
      maxTokenValue < 1 ||
      maxTokenValue > 1_000_000
    ) {
      throw bad('body.max_tokens must be an integer in [1, 1000000]');
    }
    requestBody.maxTokens = maxTokenValue;
  }
  if (raw.reasoning_effort !== undefined) {
    if (typeof raw.reasoning_effort !== 'string') {
      throw bad('body.reasoning_effort must be a string');
    }
    const effort: LlmEffort = normalizeEffort(raw.reasoning_effort);
    requestBody.reasoning = { enabled: true, effort };
  }
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools) || raw.tools.some((entry) => !isPlainObject(entry))) {
      throw bad('body.tools must be an array of objects');
    }
    requestBody.tools = raw.tools;
  }
  if (raw.tool_choice !== undefined) {
    if (typeof raw.tool_choice !== 'string' && !isPlainObject(raw.tool_choice)) {
      throw bad('body.tool_choice must be a string or an object');
    }
    requestBody.toolChoice = raw.tool_choice;
  }
  if (raw.response_format !== undefined) {
    requestBody.responseFormat = parseResponseFormat(raw.response_format);
  }
  return { model, stream, includeUsage, body: requestBody };
}

/** Parsed OpenAI-compatible embeddings request. */
export interface ParsedOpenAiEmbeddings {
  readonly model: string;
  readonly input: readonly string[];
  readonly encodingFormat: 'float' | 'base64';
}

/** Validate an OpenAI Embeddings request subset into text inputs. */
export function parseOpenAiEmbeddings(body: unknown): ParsedOpenAiEmbeddings {
  const raw = asRecord(body, 'body');
  checkKeys(raw, EMBEDDING_KEYS, 'body');
  const model = requireModel(raw.model);
  const input = raw.input;
  let texts: string[];
  if (typeof input === 'string') {
    if (input.length === 0) throw bad('body.input must not be empty');
    texts = [input];
  } else if (Array.isArray(input)) {
    if (input.length === 0) throw bad('body.input must not be empty');
    texts = input.map((entry, index) => {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw bad(`body.input[${index}] must be a non-empty string`);
      }
      return entry;
    });
  } else {
    throw bad('body.input must be a string or an array of strings');
  }
  let encodingFormat: 'float' | 'base64' = 'float';
  if (raw.encoding_format !== undefined) {
    if (raw.encoding_format !== 'float' && raw.encoding_format !== 'base64') {
      throw bad("body.encoding_format must be 'float' or 'base64'");
    }
    encodingFormat = raw.encoding_format;
  }
  return { model, input: texts, encodingFormat };
}

/** Format token usage in the OpenAI chat completion shape. */
export function formatOpenAiUsage(usage: LlmUsage): Record<string, unknown> {
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
    ...(usage.reasoningTokens === undefined
      ? {}
      : { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }),
  };
}

/** Format a non-streaming chat completion response. */
export function formatOpenAiChatCompletion(
  id: string,
  created: number,
  response: LlmChatResponse,
): Record<string, unknown> {
  const message: Record<string, unknown> = {
    role: 'assistant',
    content:
      response.toolCalls !== undefined && response.content.length === 0
        ? null
        : response.content,
    refusal: null,
  };
  if (response.reasoningContent !== null) message.reasoning_content = response.reasoningContent;
  if (response.toolCalls !== undefined) message.tool_calls = response.toolCalls;
  return {
    id,
    object: 'chat.completion',
    created,
    model: response.model,
    choices: [
      {
        index: 0,
        message,
        logprobs: null,
        finish_reason: response.finishReason,
      },
    ],
    usage: formatOpenAiUsage(response.usage),
  };
}

/** Format one streaming chat completion chunk. */
export function formatOpenAiChatChunk(
  id: string,
  created: number,
  model: string,
  delta: Readonly<Record<string, unknown>>,
  finishReason: string | null,
): Record<string, unknown> {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
  };
}

/** Format the terminal usage-only streaming chunk. */
export function formatOpenAiUsageChunk(
  id: string,
  created: number,
  model: string,
  usage: LlmUsage,
): Record<string, unknown> {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [],
    usage: formatOpenAiUsage(usage),
  };
}

/** Format an embeddings response in float or base64 encoding. */
export function formatOpenAiEmbeddings(
  result: AiEmbeddingResponse,
  encodingFormat: 'float' | 'base64',
): Record<string, unknown> {
  return {
    object: 'list',
    data: result.vectors.map((vector, index) => ({
      object: 'embedding',
      index,
      embedding:
        encodingFormat === 'base64'
          ? Buffer.from(new Float32Array(vector).buffer).toString('base64')
          : [...vector],
    })),
    model: result.model,
    usage: { prompt_tokens: result.usage.tokens, total_tokens: result.usage.tokens },
  };
}

/** Format a `/v1/models` list response. */
export function formatOpenAiModels(
  modelIds: readonly string[],
  created: number,
): Record<string, unknown> {
  return {
    object: 'list',
    data: modelIds.map((id) => ({ id, object: 'model', created, owned_by: 'novadb' })),
  };
}

/** True for the native OpenAI-compatible endpoints served by the gateway. */
export function isOpenAiPath(pathname: string): boolean {
  return (
    pathname === '/v1/chat/completions' ||
    pathname === '/v1/embeddings' ||
    pathname === '/v1/models'
  );
}

/** Normalize an arbitrary thrown value into a NovaDB transport failure when needed. */
export function normalizeOpenAiError(error: unknown): NovaError {
  return error instanceof NovaError ? error : new NovaError('E_AI_LLM_TRANSPORT', String(error));
}

/** Structural problem fields needed to format an OpenAI-compatible error. */
export interface OpenAiProblem {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail?: string | undefined;
}

/** Map a NovaDB failure to the OpenAI error envelope and HTTP status. */
export function formatOpenAiError(error: OpenAiProblem): {
  readonly status: number;
  readonly body: Record<string, unknown>;
} {
  const type =
    error.status >= 500 ? 'server_error' : (OPENAI_ERROR_TYPES[error.status] ?? 'api_error');
  return {
    status: error.status,
    body: {
      error: {
        message: error.detail ?? error.title,
        type,
        param: null,
        code: error.code,
      },
    },
  };
}
