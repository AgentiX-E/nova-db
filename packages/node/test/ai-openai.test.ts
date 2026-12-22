import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LlmChatResponse } from '@agentix-e/novadb-specs';
import { NovaError } from '../src/errors.ts';
import {
  formatOpenAiChatChunk,
  formatOpenAiChatCompletion,
  formatOpenAiEmbeddings,
  formatOpenAiError,
  formatOpenAiModels,
  formatOpenAiUsage,
  formatOpenAiUsageChunk,
  isOpenAiPath,
  normalizeOpenAiError,
  parseOpenAiChat,
  parseOpenAiEmbeddings,
} from '@agentix-e/novadb-extension-ai';

function expectBadRequest(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_AI_BAD_REQUEST');
    assert.match(error.message, pattern);
    return true;
  });
}

test('parseOpenAiChat maps the supported chat completion subset', () => {
  assert.deepEqual(
    parseOpenAiChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    {
      model: 'm',
      stream: false,
      includeUsage: false,
      body: { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
    },
  );

  const full = parseOpenAiChat({
    model: 'deepseek-chat',
    messages: [
      { role: 'developer', content: 'sys', name: 'dev', reasoning_content: 'r' },
      { role: 'tool', content: 'out', tool_call_id: 'call-1' },
    ],
    temperature: 0.7,
    top_p: 0.9,
    max_completion_tokens: 128,
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: 'medium',
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    response_format: { type: 'json_object' },
    n: 1,
  });
  assert.equal(full.model, 'deepseek-chat');
  assert.equal(full.stream, true);
  assert.equal(full.includeUsage, true);
  assert.deepEqual(full.body, {
    model: 'deepseek-chat',
    messages: [
      {
        role: 'system',
        content: 'sys',
        name: 'dev',
        reasoningContent: 'r',
      },
      { role: 'tool', content: 'out', toolCallId: 'call-1' },
    ],
    temperature: 0.7,
    topP: 0.9,
    maxTokens: 128,
    reasoning: { enabled: true, effort: 'high' },
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    toolChoice: { type: 'function', function: { name: 'lookup' } },
    responseFormat: 'json',
  });

  const alternative = parseOpenAiChat({
    model: 'm',
    messages: [{ role: 'assistant', content: 'prev' }],
    max_tokens: 16,
    stream: false,
    tools: [],
    tool_choice: 'auto',
    response_format: { type: 'text' },
    reasoning_effort: 'low',
  });
  assert.deepEqual(alternative.body, {
    model: 'm',
    messages: [{ role: 'assistant', content: 'prev' }],
    maxTokens: 16,
    reasoning: { enabled: true, effort: 'low' },
    tools: [],
    toolChoice: 'auto',
    responseFormat: 'text',
  });
  assert.equal(alternative.stream, false);
  assert.equal(alternative.includeUsage, false);

  const streamOnly = parseOpenAiChat({
    model: 'm',
    messages: [{ role: 'system', content: 's' }],
    stream: true,
  });
  assert.equal(streamOnly.stream, true);
  assert.equal(streamOnly.includeUsage, false);

  const explicitFalse = parseOpenAiChat({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
    stream_options: { include_usage: false },
  });
  assert.equal(explicitFalse.includeUsage, false);

  const noOptions = parseOpenAiChat({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
    stream_options: {},
  });
  assert.equal(noOptions.includeUsage, false);
});

test('parseOpenAiChat rejects malformed chat completion requests', () => {
  const message = [{ role: 'user', content: 'hi' }];
  for (const body of [null, [], 'x']) {
    expectBadRequest(() => parseOpenAiChat(body), /body must be a JSON object/);
  }
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: message, stop: ['x'] }),
    /body\.stop is not a supported field/,
  );
  for (const model of [undefined, '', 7, 'x'.repeat(257)]) {
    expectBadRequest(() => parseOpenAiChat({ model, messages: message }), /body\.model/);
  }
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: 'x' }),
    /body\.messages must be a non-empty array/,
  );
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: [] }),
    /body\.messages must be a non-empty array/,
  );
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: [7] }),
    /body\.messages\[0\] must be a JSON object/,
  );
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: [{ role: 'user', content: 'x', extra: 1 }] }),
    /body\.messages\[0\]\.extra is not a supported field/,
  );
  for (const role of [undefined, 7, 'bot']) {
    expectBadRequest(
      () => parseOpenAiChat({ model: 'm', messages: [{ role, content: 'x' }] }),
      /body\.messages\[0\]\.role/,
    );
  }
  for (const content of [undefined, null, [{ type: 'text', text: 'x' }]]) {
    expectBadRequest(
      () => parseOpenAiChat({ model: 'm', messages: [{ role: 'user', content }] }),
      /body\.messages\[0\]\.content must be a string/,
    );
  }
  for (const name of [7, '', 'n'.repeat(257)]) {
    expectBadRequest(
      () => parseOpenAiChat({ model: 'm', messages: [{ role: 'user', content: 'x', name }] }),
      /body\.messages\[0\]\.name/,
    );
  }
  for (const toolCallId of [7, '', 't'.repeat(257)]) {
    expectBadRequest(
      () =>
        parseOpenAiChat({
          model: 'm',
          messages: [{ role: 'tool', content: 'x', tool_call_id: toolCallId }],
        }),
      /body\.messages\[0\]\.tool_call_id/,
    );
  }
  expectBadRequest(
    () =>
      parseOpenAiChat({
        model: 'm',
        messages: [{ role: 'assistant', content: 'x', reasoning_content: 7 }],
      }),
    /body\.messages\[0\]\.reasoning_content must be a string/,
  );
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: message, stream: 'yes' }),
    /body\.stream must be a boolean/,
  );
  expectBadRequest(
    () =>
      parseOpenAiChat({
        model: 'm',
        messages: message,
        stream: false,
        stream_options: { include_usage: true },
      }),
    /body\.stream_options requires body\.stream to be true/,
  );
  expectBadRequest(
    () =>
      parseOpenAiChat({
        model: 'm',
        messages: message,
        stream: true,
        stream_options: 'x',
      }),
    /body\.stream_options must be a JSON object/,
  );
  expectBadRequest(
    () =>
      parseOpenAiChat({
        model: 'm',
        messages: message,
        stream: true,
        stream_options: { include_obfuscation: true },
      }),
    /body\.stream_options\.include_obfuscation is not a supported field/,
  );
  expectBadRequest(
    () =>
      parseOpenAiChat({
        model: 'm',
        messages: message,
        stream: true,
        stream_options: { include_usage: 'yes' },
      }),
    /body\.stream_options\.include_usage must be a boolean/,
  );
  for (const n of [2, '1']) {
    expectBadRequest(
      () => parseOpenAiChat({ model: 'm', messages: message, n }),
      /body\.n must be 1/,
    );
  }
  for (const temperature of ['x', Number.NaN, -0.1, 2.1]) {
    expectBadRequest(
      () => parseOpenAiChat({ model: 'm', messages: message, temperature }),
      /body\.temperature must be a number in \[0, 2\]/,
    );
  }
  for (const topP of ['x', Number.POSITIVE_INFINITY, -0.1, 1.1]) {
    expectBadRequest(
      () => parseOpenAiChat({ model: 'm', messages: message, top_p: topP }),
      /body\.top_p must be a number in \[0, 1\]/,
    );
  }
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: message, max_tokens: 3, max_completion_tokens: 4 }),
    /cannot both be set/,
  );
  for (const maxTokens of ['x', 0, 1.5, 1_000_001]) {
    expectBadRequest(
      () => parseOpenAiChat({ model: 'm', messages: message, max_tokens: maxTokens }),
      /body\.max_tokens must be an integer/,
    );
  }
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: message, reasoning_effort: 7 }),
    /body\.reasoning_effort must be a string/,
  );
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: message, reasoning_effort: 'turbo' }),
    /unknown reasoning effort: turbo/,
  );
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: message, tools: {} }),
    /body\.tools must be an array of objects/,
  );
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: message, tools: [1] }),
    /body\.tools must be an array of objects/,
  );
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: message, tool_choice: 7 }),
    /body\.tool_choice must be a string or an object/,
  );
  expectBadRequest(
    () => parseOpenAiChat({ model: 'm', messages: message, response_format: 'json' }),
    /body\.response_format must be a JSON object/,
  );
  expectBadRequest(
    () =>
      parseOpenAiChat({
        model: 'm',
        messages: message,
        response_format: { type: 'json_object', strict: true },
      }),
    /body\.response_format\.strict is not a supported field/,
  );
  for (const type of [undefined, 'json_schema', 1]) {
    expectBadRequest(
      () => parseOpenAiChat({ model: 'm', messages: message, response_format: { type } }),
      /body\.response_format\.type must be 'text' or 'json_object'/,
    );
  }
});

test('parseOpenAiEmbeddings maps string and array inputs and encodings', () => {
  assert.deepEqual(parseOpenAiEmbeddings({ model: 'e', input: 'hello' }), {
    model: 'e',
    input: ['hello'],
    encodingFormat: 'float',
  });
  assert.deepEqual(
    parseOpenAiEmbeddings({
      model: 'e',
      input: ['a', 'b'],
      encoding_format: 'base64',
    }),
    { model: 'e', input: ['a', 'b'], encodingFormat: 'base64' },
  );
  assert.deepEqual(
    parseOpenAiEmbeddings({ model: 'e', input: ['a'], encoding_format: 'float' }),
    { model: 'e', input: ['a'], encodingFormat: 'float' },
  );

  for (const body of [null, []]) {
    expectBadRequest(() => parseOpenAiEmbeddings(body), /body must be a JSON object/);
  }
  expectBadRequest(
    () => parseOpenAiEmbeddings({ model: 'e', input: 'x', encoding_format: 'int32' }),
    /body\.encoding_format must be 'float' or 'base64'/,
  );
  expectBadRequest(
    () => parseOpenAiEmbeddings({ model: 'e', input: 'x', dimensions: 2 }),
    /body\.dimensions is not a supported field/,
  );
  for (const model of [undefined, '', 'm'.repeat(257)]) {
    expectBadRequest(() => parseOpenAiEmbeddings({ model, input: 'x' }), /body\.model/);
  }
  expectBadRequest(() => parseOpenAiEmbeddings({ model: 'e', input: '' }), /body\.input must not be empty/);
  expectBadRequest(() => parseOpenAiEmbeddings({ model: 'e', input: [] }), /body\.input must not be empty/);
  expectBadRequest(() => parseOpenAiEmbeddings({ model: 'e', input: 7 }), /body\.input must be a string/);
  expectBadRequest(
    () => parseOpenAiEmbeddings({ model: 'e', input: ['ok', 7] }),
    /body\.input\[1\] must be a non-empty string/,
  );
  expectBadRequest(
    () => parseOpenAiEmbeddings({ model: 'e', input: [''] }),
    /body\.input\[0\] must be a non-empty string/,
  );
});

test('OpenAI response formatters emit the wire shapes', () => {
  const response: LlmChatResponse = {
    content: 'answer',
    reasoningContent: 'why',
    finishReason: 'stop',
    model: 'served-model',
    usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5, reasoningTokens: 1 },
  };
  const formatted = formatOpenAiChatCompletion('chatcmpl-1', 1700000000, response);
  assert.deepEqual(formatted, {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1700000000,
    model: 'served-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'answer', refusal: null, reasoning_content: 'why' },
        logprobs: null,
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: 2,
      completion_tokens: 3,
      total_tokens: 5,
      completion_tokens_details: { reasoning_tokens: 1 },
    },
  });

  const plain = formatOpenAiChatCompletion('chatcmpl-2', 7, {
    content: '',
    reasoningContent: null,
    finishReason: 'length',
    model: 'm',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  });
  const choice = ((plain.choices as unknown[])[0] as Record<string, unknown>);
  assert.deepEqual(choice.message, { role: 'assistant', content: '', refusal: null });
  assert.deepEqual(plain.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
  assert.deepEqual(formatOpenAiUsage({ promptTokens: 1, completionTokens: 2, totalTokens: 3 }), {
    prompt_tokens: 1,
    completion_tokens: 2,
    total_tokens: 3,
  });

  assert.deepEqual(formatOpenAiChatChunk('id', 5, 'm', { content: 'hi' }, null), {
    id: 'id',
    object: 'chat.completion.chunk',
    created: 5,
    model: 'm',
    choices: [{ index: 0, delta: { content: 'hi' }, logprobs: null, finish_reason: null }],
  });
  assert.deepEqual(
    formatOpenAiUsageChunk('id', 5, 'm', {
      promptTokens: 1,
      completionTokens: 2,
      totalTokens: 3,
    }),
    {
      id: 'id',
      object: 'chat.completion.chunk',
      created: 5,
      model: 'm',
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
  );

  const vectors = [
    [0.5, -1.25],
    [0, 2],
  ];
  const float = formatOpenAiEmbeddings(
    {
      vectors,
      model: 'embed-model',
      dimensions: 2,
      usage: { tokens: 4, requests: 1, cacheHits: 0 },
    },
    'float',
  );
  assert.deepEqual(float, {
    object: 'list',
    data: [
      { object: 'embedding', index: 0, embedding: [0.5, -1.25] },
      { object: 'embedding', index: 1, embedding: [0, 2] },
    ],
    model: 'embed-model',
    usage: { prompt_tokens: 4, total_tokens: 4 },
  });
  const encoded = formatOpenAiEmbeddings(
    {
      vectors,
      model: 'embed-model',
      dimensions: 2,
      usage: { tokens: 4, requests: 1, cacheHits: 0 },
    },
    'base64',
  );
  const data = encoded.data as readonly { readonly embedding: string }[];
  assert.equal(data.length, 2);
  const bytes = new Uint8Array(Buffer.from(data[0]?.embedding as string, 'base64'));
  const decoded = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  assert.deepEqual(Array.from(decoded), Array.from(Float32Array.from([0.5, -1.25])));

  assert.deepEqual(formatOpenAiModels(['a', 'b'], 9), {
    object: 'list',
    data: [
      { id: 'a', object: 'model', created: 9, owned_by: 'novadb' },
      { id: 'b', object: 'model', created: 9, owned_by: 'novadb' },
    ],
  });
});

test('OpenAI path detection and error formatting cover status classes', () => {
  assert.equal(isOpenAiPath('/v1/chat/completions'), true);
  assert.equal(isOpenAiPath('/v1/embeddings'), true);
  assert.equal(isOpenAiPath('/v1/models'), true);
  assert.equal(isOpenAiPath('/v1/llm/chat'), false);
  assert.equal(isOpenAiPath('/v1/embedding/embed'), false);
  assert.equal(isOpenAiPath('/llm/chat'), false);

  const cases: readonly [NovaError, number, string, RegExp][] = [
    [new NovaError('E_AI_BAD_REQUEST', 'bad input'), 422, 'invalid_request_error', /bad input/],
    [new NovaError('E_AI_PROVIDER_NOT_FOUND'), 404, 'not_found_error', /no provider/i],
    [new NovaError('E_AI_PROVIDER_TIE', 'tie'), 409, 'invalid_request_error', /tie/],
    [new NovaError('E_UNAUTHORIZED', 'token'), 401, 'authentication_error', /token/],
    [new NovaError('E_AUTHZ_FORBIDDEN', 'forbidden'), 403, 'permission_error', /forbidden/],
    [new NovaError('E_AI_BUDGET_EXCEEDED', 'budget'), 429, 'rate_limit_error', /budget/],
    [new NovaError('E_AI_PROVIDER_NOT_FOUND', 'gone'), 404, 'not_found_error', /gone/],
    [new NovaError('E_AI_STATE_CORRUPT', 'corrupt'), 500, 'server_error', /corrupt/],
    [new NovaError('E_PAYLOAD_TOO_LARGE', 'large'), 413, 'api_error', /large/],
  ];
  for (const [error, status, type, message] of cases) {
    const formatted = formatOpenAiError(error);
    assert.equal(formatted.status, status);
    const body = formatted.body as { error: Record<string, unknown> };
    assert.equal(body.error.type, type);
    assert.equal(body.error.code, error.code);
    assert.equal(body.error.param, null);
    assert.match(String(body.error.message), message);
  }
  const titleOnly = formatOpenAiError(new NovaError('E_AI_PROVIDER_NOT_FOUND'));
  assert.equal(
    ((titleOnly.body as { error: Record<string, unknown> }).error).message,
    'No provider is registered for the token',
  );
  const existing = new NovaError('E_AI_BAD_REQUEST', 'bad');
  assert.equal(normalizeOpenAiError(existing), existing);
  const wrapped = normalizeOpenAiError(new Error('boom'));
  assert.equal(wrapped.code, 'E_AI_LLM_TRANSPORT');
  assert.equal(wrapped.message, 'Error: boom');
});

test('parseOpenAiChat maps assistant tool calls and rejects malformed tool call messages', () => {
  const toolCall = {
    id: 'call_1',
    type: 'function',
    function: { name: 'lookup', arguments: '{"q":"x"}' },
  };
  const parsed = parseOpenAiChat({
    model: 'deepseek-chat',
    messages: [
      { role: 'assistant', content: null, tool_calls: [toolCall] },
      { role: 'tool', content: 'result', tool_call_id: 'call_1' },
      { role: 'assistant', tool_calls: [toolCall] },
    ],
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    tool_choice: 'auto',
  });
  assert.deepEqual(parsed.body.messages, [
    { role: 'assistant', content: '', toolCalls: [toolCall] },
    { role: 'tool', content: 'result', toolCallId: 'call_1' },
    { role: 'assistant', content: '', toolCalls: [toolCall] },
  ]);
  assert.deepEqual(parsed.body.tools, [{ type: 'function', function: { name: 'lookup' } }]);
  assert.equal(parsed.body.toolChoice, 'auto');

  for (const tool_calls of [
    'x',
    [7],
    [{ id: 'c', type: 'function', function: 7 }],
  ]) {
    expectBadRequest(
      () =>
        parseOpenAiChat({
          model: 'm',
          messages: [{ role: 'assistant', content: null, tool_calls }],
        }),
      /body\.messages\[0\]\.tool_calls/,
    );
  }
  expectBadRequest(
    () =>
      parseOpenAiChat({
        model: 'm',
        messages: [
          {
            role: 'user',
            content: 'x',
            tool_calls: [toolCall],
          },
        ],
      }),
    /body\.messages\[0\]\.tool_calls is only valid for assistant messages/,
  );
  expectBadRequest(
    () =>
      parseOpenAiChat({
        model: 'm',
        messages: [{ role: 'assistant', content: null }],
      }),
    /body\.messages\[0\]\.content must be a string/,
  );
});

test('formatOpenAiChatCompletion emits assistant tool calls with null content and keeps text content', () => {
  const toolCalls = [
    {
      id: 'call_1',
      type: 'function' as const,
      function: { name: 'lookup', arguments: '{"q":"x"}' },
    },
  ];
  const toolResponse = formatOpenAiChatCompletion('id', 5, {
    content: '',
    reasoningContent: null,
    finishReason: 'tool_calls',
    model: 'm',
    toolCalls,
    usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
  });
  const choices = toolResponse.choices as { message: Record<string, unknown>; finish_reason: string }[];
  assert.deepEqual(choices[0]?.message, {
    role: 'assistant',
    content: null,
    refusal: null,
    tool_calls: toolCalls,
  });
  assert.equal(choices[0]?.finish_reason, 'tool_calls');

  const textWithTools = formatOpenAiChatCompletion('id', 5, {
    content: 'calling',
    reasoningContent: null,
    finishReason: 'tool_calls',
    model: 'm',
    toolCalls,
    usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
  });
  const textChoices = textWithTools.choices as { message: Record<string, unknown> }[];
  assert.equal(textChoices[0]?.message.content, 'calling');
  assert.deepEqual(textChoices[0]?.message.tool_calls, toolCalls);
});

test('parseOpenAiChat accepts assistant refusal metadata from SDK round-trips', () => {
  const parsed = parseOpenAiChat({
    model: 'm',
    messages: [
      { role: 'assistant', content: 'partial', refusal: null },
      { role: 'assistant', content: 'no', refusal: 'declined' },
    ],
  });
  assert.deepEqual(parsed.body.messages, [
    { role: 'assistant', content: 'partial' },
    { role: 'assistant', content: 'no' },
  ]);
  expectBadRequest(
    () =>
      parseOpenAiChat({
        model: 'm',
        messages: [{ role: 'assistant', content: 'x', refusal: 7 }],
      }),
    /body\.messages\[0\]\.refusal must be a string or null/,
  );
});
