import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import OpenAI from 'openai';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import type { AiPlaneOptions } from '@agentix-e/novadb-extension-ai';
import type {
  LlmCompletion,
  LlmProvider,
  LlmStreamDelta,
  LlmStreamHandle,
} from '@agentix-e/novadb-extension-ai';

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  close(): Promise<void>;
}

interface UpstreamRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

interface Upstream {
  readonly url: string;
  readonly requests: UpstreamRequest[];
  close(): Promise<void>;
}

type UpstreamHandler = (request: UpstreamRequest, response: ServerResponse) => void;

async function startUpstream(handler: UpstreamHandler): Promise<Upstream> {
  const requests: UpstreamRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const record: UpstreamRequest = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(record);
      handler(record, response);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function start(
  overrides: Record<string, unknown> = {},
  ai?: AiPlaneOptions,
): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-openai-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...overrides,
  });
  const server = createNovaServer(config, ai === undefined ? {} : { ai });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function sdkClient(base: string): OpenAI {
  return new OpenAI({
    baseURL: `${base}/v1`,
    apiKey: 'novadb-sdk-client-key',
    maxRetries: 0,
    timeout: 10_000,
  });
}

function providerConfig(baseUrl: string): Record<string, unknown> {
  return {
    llm: {
      enabled: true,
      provider: 'openai-compatible',
      baseUrl: `${baseUrl}/v1`,
      apiKeyRef: 'SDK_LLM_KEY',
      model: 'deepseek-chat',
      reasoningStyle: 'deepseek',
      timeoutMs: 5000,
      headers: { 'X-Org': 'sdk' },
      priority: 1,
    },
    embedding: {
      enabled: true,
      provider: 'http',
      baseUrl: `${baseUrl}/v1`,
      apiKeyRef: 'SDK_EMB_KEY',
      model: 'embed-1',
      dimensions: 2,
      batchSize: 64,
      priority: 1,
    },
    ai: {
      routing: { enabled: true, strongModel: 'deepseek-reasoner', weakModel: 'deepseek-chat' },
      transport: { maxRetries: 0, timeoutMs: 5000, retryBudgetMs: 5000 },
    },
  };
}

function credentialResolver(ref: string): string | undefined {
  if (ref === 'SDK_LLM_KEY') return 'llm-secret';
  if (ref === 'SDK_EMB_KEY') return 'embed-secret';
  return undefined;
}

test('official OpenAI SDK runs chat completions, embeddings and model listing', async () => {
  const upstream = await startUpstream((request, response) => {
    if (request.url.endsWith('/chat/completions')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'up-chat-1',
          model: 'served-model',
          choices: [
            {
              message: { content: 'answer', reasoning_content: 'why' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 2,
            completion_tokens: 3,
            total_tokens: 5,
            completion_tokens_details: { reasoning_tokens: 1 },
          },
        }),
      );
      return;
    }
    if (request.url.endsWith('/embeddings')) {
      const body = JSON.parse(request.body) as { input: string[] };
      const data = body.input.map((text, index) => ({
        object: 'embedding',
        index,
        embedding: [text.length, 1],
      }));
      const tokens = body.input.join(' ').length;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          object: 'list',
          model: 'served-embed',
          data,
          usage: { prompt_tokens: tokens, total_tokens: tokens },
        }),
      );
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const ts = await start(providerConfig(upstream.url), { credentialResolver });
  try {
    const client = sdkClient(ts.base);

    const models = await client.models.list();
    assert.equal(models.object, 'list');
    assert.deepEqual(
      models.data.map((model) => [model.id, model.object, model.owned_by]),
      [
        ['deepseek-chat', 'model', 'novadb'],
        ['deepseek-reasoner', 'model', 'novadb'],
        ['embed-1', 'model', 'novadb'],
      ],
    );

    const completion = await client.chat.completions.create({
      model: 'deepseek-chat',
      messages: [
        { role: 'developer', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      temperature: 0.2,
      max_completion_tokens: 32,
      reasoning_effort: 'medium',
    });
    assert.match(completion.id, /^chatcmpl-[0-9a-f]{32}$/);
    assert.equal(completion.object, 'chat.completion');
    assert.equal(typeof completion.created, 'number');
    assert.equal(completion.model, 'served-model');
    assert.equal(completion.choices.length, 1);
    const choice = completion.choices[0];
    assert.ok(choice !== undefined);
    assert.equal(choice.finish_reason, 'stop');
    assert.equal(choice.index, 0);
    const message = choice.message as unknown as Record<string, unknown>;
    assert.equal(message.role, 'assistant');
    assert.equal(message.content, 'answer');
    assert.equal(message.reasoning_content, 'why');
    assert.equal(message.refusal, null);
    assert.deepEqual(completion.usage, {
      prompt_tokens: 2,
      completion_tokens: 3,
      total_tokens: 5,
      completion_tokens_details: { reasoning_tokens: 1 },
    });
    assert.equal(upstream.requests.length, 1);
    const chatRequest = upstream.requests[0];
    assert.ok(chatRequest !== undefined);
    assert.equal(chatRequest.url, '/v1/chat/completions');
    assert.equal(chatRequest.headers.authorization, 'Bearer llm-secret');
    assert.equal(chatRequest.headers['x-org'], 'sdk');
    const chatBody = JSON.parse(chatRequest.body) as Record<string, unknown>;
    assert.equal(chatBody.model, 'deepseek-chat');
    assert.deepEqual(chatBody.thinking, { type: 'enabled' });
    assert.equal(chatBody.reasoning_effort, 'high');
    assert.equal(chatBody.max_tokens, 32);
    assert.ok(!('temperature' in chatBody));
    assert.deepEqual(chatBody.messages, [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ]);

    const embeddings = await client.embeddings.create({
      model: 'embed-1',
      input: ['alpha', 'beta'],
    });
    assert.equal(embeddings.object, 'list');
    assert.equal(embeddings.model, 'served-embed');
    assert.deepEqual(
      embeddings.data.map((entry) => [entry.index, entry.embedding]),
      [
        [0, [5, 1]],
        [1, [4, 1]],
      ],
    );
    assert.deepEqual(embeddings.usage, { prompt_tokens: 10, total_tokens: 10 });
    const embedRequest = upstream.requests[1];
    assert.ok(embedRequest !== undefined);
    assert.equal(embedRequest.url, '/v1/embeddings');
    assert.equal(embedRequest.headers.authorization, 'Bearer embed-secret');
    assert.deepEqual(JSON.parse(embedRequest.body), {
      model: 'embed-1',
      input: ['alpha', 'beta'],
    });

    const cached = await client.embeddings.create({
      model: 'embed-1',
      input: ['alpha', 'beta'],
    });
    assert.deepEqual(
      cached.data.map((entry) => entry.embedding),
      [
        [5, 1],
        [4, 1],
      ],
    );
    assert.deepEqual(cached.usage, { prompt_tokens: 0, total_tokens: 0 });
    assert.equal(upstream.requests.length, 2);

    const single = await client.embeddings.create({ model: 'embed-1', input: 'gamma' });
    assert.deepEqual(single.data.map((entry) => entry.embedding), [[5, 1]]);
    assert.equal(upstream.requests.length, 3);

    const encoded = await client.embeddings.create({
      model: 'embed-1',
      input: ['epsilon'],
      encoding_format: 'base64',
    });
    const encodedEntry = encoded.data[0];
    assert.ok(encodedEntry !== undefined);
    assert.equal(typeof encodedEntry.embedding, 'string');
    const raw = Buffer.from(encodedEntry.embedding as unknown as string, 'base64');
    const decoded = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    assert.deepEqual(Array.from(decoded), Array.from(Float32Array.from([7, 1])));
    assert.equal(upstream.requests.length, 4);

    await assert.rejects(
      async () => {
        await client.chat.completions.create({ model: 'deepseek-chat', messages: [] });
      },
      (error: unknown) => {
        assert.ok(error instanceof OpenAI.APIError);
        assert.equal(error.status, 422);
        assert.equal(error.code, 'E_AI_BAD_REQUEST');
        assert.equal(error.type, 'invalid_request_error');
        assert.equal(error.param, null);
        assert.match(error.message, /body\.messages must be a non-empty array/);
        return true;
      },
    );
    await assert.rejects(
      async () => {
        await client.embeddings.create({ model: 'embed-1', input: 7 as never });
      },
      (error: unknown) => {
        assert.ok(error instanceof OpenAI.APIError);
        assert.equal(error.status, 422);
        assert.equal(error.code, 'E_AI_BAD_REQUEST');
        return true;
      },
    );
    assert.equal(upstream.requests.length, 4);
  } finally {
    await ts.close();
    await upstream.close();
  }
});

test('official OpenAI SDK streams chat completions with usage and without it', async () => {
  const upstream = await startUpstream((request, response) => {
    if (request.url.endsWith('/chat/completions')) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: {"id":"up-1","model":"served-stream","choices":[{"delta":{"reasoning_content":"think "},"finish_reason":null}]}\n\n',
      );
      response.write(
        'data: {"id":"up-1","model":"served-stream","choices":[{"delta":{"content":"hel"},"finish_reason":null}]}\n\n',
      );
      response.write(
        'data: {"id":"up-1","model":"served-stream","choices":[{"delta":{"content":"lo"},"finish_reason":null}]}\n\n',
      );
      response.write(
        'data: {"id":"up-1","model":"served-stream","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      );
      response.write(
        'data: {"id":"up-1","model":"served-stream","choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6,"completion_tokens_details":{"reasoning_tokens":1}}}\n\n',
      );
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const ts = await start(providerConfig(upstream.url), { credentialResolver });
  try {
    const client = sdkClient(ts.base);
    const stream = await client.chat.completions.create({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'stream please' }],
      stream: true,
      stream_options: { include_usage: true },
    });
    let role = '';
    let content = '';
    let reasoning = '';
    let finish: string | null = null;
    let usage: Record<string, unknown> | null = null;
    let chunks = 0;
    for await (const chunk of stream) {
      chunks += 1;
      assert.match(chunk.id, /^chatcmpl-[0-9a-f]{32}$/);
      assert.equal(chunk.object, 'chat.completion.chunk');
      assert.equal(chunk.model, 'deepseek-chat');
      assert.equal(typeof chunk.created, 'number');
      const choice = chunk.choices[0];
      if (choice !== undefined) {
        const delta = choice.delta as unknown as Record<string, unknown>;
        if (typeof delta.role === 'string') role = delta.role;
        if (typeof delta.content === 'string') content += delta.content;
        if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
        if (typeof choice.finish_reason === 'string') finish = choice.finish_reason;
      }
      if (chunk.usage !== undefined) {
        usage = chunk.usage as unknown as Record<string, unknown>;
      }
    }
    assert.equal(role, 'assistant');
    assert.equal(content, 'hello');
    assert.equal(reasoning, 'think ');
    assert.equal(finish, 'stop');
    assert.deepEqual(usage, {
      prompt_tokens: 4,
      completion_tokens: 2,
      total_tokens: 6,
      completion_tokens_details: { reasoning_tokens: 1 },
    });
    assert.equal(chunks, 6);
    const streamRequest = upstream.requests[0];
    assert.ok(streamRequest !== undefined);
    const streamBody = JSON.parse(streamRequest.body) as Record<string, unknown>;
    assert.equal(streamBody.stream, true);
    assert.deepEqual(streamBody.stream_options, { include_usage: true });

    const lightweight = await client.chat.completions.create({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'no usage' }],
      stream: true,
    });
    let lightweightContent = '';
    let lightweightUsage = false;
    for await (const chunk of lightweight) {
      if (chunk.usage !== undefined) lightweightUsage = true;
      const choice = chunk.choices[0];
      if (choice !== undefined && typeof choice.delta.content === 'string') {
        lightweightContent += choice.delta.content;
      }
    }
    assert.equal(lightweightContent, 'hello');
    assert.equal(lightweightUsage, false);
  } finally {
    await ts.close();
    await upstream.close();
  }
});

test('OpenAI facade returns empty model list and OpenAI errors for mid-stream failures', async () => {
  const ts = await start();
  try {
    const models = await fetch(`${ts.base}/v1/models`);
    assert.equal(models.status, 200);
    assert.equal(models.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await models.json(), { object: 'list', data: [] });

    const invalid = await fetch(`${ts.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(invalid.status, 503);
    assert.equal(invalid.headers.get('content-type'), 'application/json; charset=utf-8');
    const invalidBody = (await invalid.json()) as { error: Record<string, unknown> };
    assert.equal(invalidBody.error.code, 'E_AI_LLM_NOT_CONFIGURED');
    assert.equal(invalidBody.error.type, 'server_error');
    assert.equal(invalidBody.error.param, null);
  } finally {
    await ts.close();
  }

  const failingProvider: LlmProvider = {
    id: 'failing-llm',
    kind: 'fake',
    model: 'fake-model',
    capabilities: () => ['chat', 'stream'],
    complete: async (): Promise<LlmCompletion> => {
      throw new Error('unused');
    },
    stream: async (): Promise<LlmStreamHandle> => {
      let emitted = false;
      return {
        async next(): Promise<LlmStreamDelta | null> {
          if (emitted) throw new Error('upstream exploded');
          emitted = true;
          return { content: 'partial' };
        },
        completion(): LlmCompletion {
          return {
            content: 'partial',
            reasoningContent: null,
            finishReason: 'stop',
            model: 'fake-model',
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          };
        },
        async cancel(): Promise<void> {},
      };
    },
  };
  const failing = await start({}, { llmProvider: failingProvider });
  try {
    const response = await fetch(`${failing.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        messages: [{ role: 'user', content: 'x' }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    const frames = text
      .split('\n\n')
      .filter((frame) => frame.startsWith('data: '))
      .map((frame) => frame.slice('data: '.length));
    assert.equal(frames.at(-1), '[DONE]');
    assert.equal(frames.length, 4);
    const roleFrame = JSON.parse(frames[0] as string) as {
      choices: { delta: Record<string, unknown>; finish_reason: null }[];
    };
    assert.equal(roleFrame.choices[0]?.delta.role, 'assistant');
    assert.equal(roleFrame.choices[0]?.finish_reason, null);
    const deltaFrame = JSON.parse(frames[1] as string) as {
      choices: { delta: Record<string, unknown>; finish_reason: null }[];
    };
    assert.equal(deltaFrame.choices[0]?.delta.content, 'partial');
    const errorFrame = JSON.parse(frames[2] as string) as { error: Record<string, unknown> };
    assert.equal(errorFrame.error.code, 'E_AI_LLM_TRANSPORT');
    assert.equal(errorFrame.error.type, 'server_error');
    const usage = await (await fetch(`${failing.base}/ai/usage`)).json() as {
      results: { usage: { llm: { calls: number } } };
    };
    assert.equal(usage.results.usage.llm.calls, 0);
  } finally {
    await failing.close();
  }
});

test('OpenAI streaming facade falls back to single-shot providers with usage', async () => {
  const singleShot: LlmProvider = {
    id: 'single-llm',
    kind: 'fake',
    model: 'single-model',
    capabilities: () => ['chat'],
    complete: async (): Promise<LlmCompletion> => ({
      content: 'single',
      reasoningContent: null,
      finishReason: 'stop',
      model: 'single-model',
      usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
    }),
  };
  const ts = await start({}, { llmProvider: singleShot });
  try {
    const client = sdkClient(ts.base);
    const stream = await client.chat.completions.create({
      model: 'single-model',
      messages: [{ role: 'user', content: 'fallback' }],
      stream: true,
      stream_options: { include_usage: true },
    });
    let content = '';
    let finish: string | null = null;
    let usage: Record<string, unknown> | null = null;
    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      if (choice !== undefined) {
        if (typeof choice.delta.content === 'string') content += choice.delta.content;
        if (typeof choice.finish_reason === 'string') finish = choice.finish_reason;
      }
      if (chunk.usage !== undefined) usage = chunk.usage as unknown as Record<string, unknown>;
    }
    assert.equal(content, 'single');
    assert.equal(finish, 'stop');
    assert.deepEqual(usage, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
  } finally {
    await ts.close();
  }
});

test('official OpenAI SDK round-trips tool calls, tool results and streamed tool deltas', async () => {
  const upstream = await startUpstream((request, response) => {
    if (!request.url.endsWith('/chat/completions')) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    const body = JSON.parse(request.body) as {
      stream?: boolean;
      messages?: readonly { role?: string }[];
    };
    if (body.stream === true) {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const send = (value: unknown): void => {
        response.write(`data: ${JSON.stringify(value)}\n\n`);
      };
      send({
        id: 'up-tool-stream',
        model: 'deepseek-chat',
        choices: [{ delta: { role: 'assistant' }, finish_reason: null }],
      });
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_weather_stream',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
      send({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '{"city":' } }],
            },
            finish_reason: null,
          },
        ],
      });
      send({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }],
            },
            finish_reason: null,
          },
        ],
      });
      send({
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
      });
      send({
        choices: [],
        usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 },
      });
      response.end('data: [DONE]\n\n');
      return;
    }
    const hasToolResult = body.messages?.some((message) => message.role === 'tool') ?? false;
    response.writeHead(200, { 'content-type': 'application/json' });
    if (hasToolResult) {
      response.end(
        JSON.stringify({
          model: 'deepseek-chat',
          choices: [
            {
              message: { role: 'assistant', content: 'The weather is sunny.' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        model: 'deepseek-chat',
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_weather_1',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }),
    );
  });
  const ts = await start(providerConfig(upstream.url), { credentialResolver });
  try {
    const client = sdkClient(ts.base);
    const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Read the current weather for a city',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      },
    ];
    const first = await client.chat.completions.create({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'Weather in Paris?' }],
      tools,
      tool_choice: 'auto',
    });
    assert.equal(first.choices[0]?.finish_reason, 'tool_calls');
    const assistant = first.choices[0]?.message;
    assert.ok(assistant !== undefined);
    assert.equal(assistant.role, 'assistant');
    assert.equal(assistant.content, null);
    assert.deepEqual(assistant.tool_calls, [
      {
        id: 'call_weather_1',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
      },
    ]);
    const firstRequest = JSON.parse(upstream.requests[0]?.body ?? '{}') as Record<string, unknown>;
    assert.deepEqual(firstRequest.tools, tools);
    assert.equal(firstRequest.tool_choice, 'auto');

    const callId = assistant.tool_calls?.[0]?.id as string;
    const second = await client.chat.completions.create({
      model: 'deepseek-chat',
      messages: [
        { role: 'user', content: 'Weather in Paris?' },
        assistant as OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam,
        { role: 'tool', tool_call_id: callId, content: 'sunny' },
      ],
    });
    assert.equal(second.choices[0]?.message.content, 'The weather is sunny.');
    const secondRequest = JSON.parse(upstream.requests[1]?.body ?? '{}') as {
      messages: readonly Record<string, unknown>[];
    };
    assert.equal(secondRequest.messages[1]?.role, 'assistant');
    assert.deepEqual(secondRequest.messages[1]?.tool_calls, assistant.tool_calls);
    assert.equal(secondRequest.messages[2]?.role, 'tool');
    assert.equal(secondRequest.messages[2]?.tool_call_id, callId);
    assert.equal(secondRequest.messages[2]?.content, 'sunny');

    const stream = await client.chat.completions.create({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'Weather in Paris?' }],
      tools,
      stream: true,
      stream_options: { include_usage: true },
    });
    let role = '';
    let finish: string | null = null;
    const streamedCalls: {
      index: number;
      id?: string;
      type?: string;
      name?: string;
      arguments?: string;
    }[] = [];
    let usage: Record<string, unknown> | null = null;
    let chunks = 0;
    for await (const chunk of stream) {
      chunks += 1;
      const choice = chunk.choices[0];
      if (choice !== undefined) {
        const delta = choice.delta as unknown as Record<string, unknown>;
        if (typeof delta.role === 'string') role = delta.role;
        if (typeof choice.finish_reason === 'string') finish = choice.finish_reason;
        const toolDeltas = choice.delta.tool_calls;
        if (toolDeltas !== undefined) {
          for (const toolDelta of toolDeltas) {
            streamedCalls.push({
              index: toolDelta.index,
              ...(toolDelta.id === undefined ? {} : { id: toolDelta.id }),
              ...(toolDelta.type === undefined ? {} : { type: toolDelta.type }),
              ...(toolDelta.function?.name === undefined
                ? {}
                : { name: toolDelta.function.name }),
              ...(toolDelta.function?.arguments === undefined
                ? {}
                : { arguments: toolDelta.function.arguments }),
            });
          }
        }
      }
      if (chunk.usage !== undefined) {
        usage = chunk.usage as unknown as Record<string, unknown>;
      }
    }
    assert.equal(role, 'assistant');
    assert.equal(finish, 'tool_calls');
    assert.deepEqual(streamedCalls, [
      { index: 0, id: 'call_weather_stream', type: 'function', name: 'get_weather', arguments: '' },
      { index: 0, arguments: '{"city":' },
      { index: 0, arguments: '"Paris"}' },
    ]);
    assert.deepEqual(usage, { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 });
    assert.equal(chunks, 6);
    const streamRequest = JSON.parse(upstream.requests[2]?.body ?? '{}') as Record<string, unknown>;
    assert.equal(streamRequest.stream, true);
  } finally {
    await ts.close();
    await upstream.close();
  }
});
