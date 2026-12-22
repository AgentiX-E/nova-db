import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import {
  fromWireResponse,
  OpenAiCompatibleLlmProvider,
  parseLlmToolCallDeltas,
  parseLlmToolCalls,
  parseStreamChunk,
  toWireBody,
  type LlmCompletion,
  type LlmProvider,
  type LlmStreamDelta,
  type LlmStreamHandle,
  type NormalizedLlmRequest,
} from '@agentix-e/novadb-extension-ai';
import { createAiPlane } from '@agentix-e/novadb-extension-ai';

interface UpstreamRequest {
  readonly url: string;
  readonly body: string;
}

interface Upstream {
  readonly url: string;
  readonly requests: UpstreamRequest[];
  close(): Promise<void>;
}

async function startUpstream(
  handler: (request: UpstreamRequest, response: ServerResponse) => void,
): Promise<Upstream> {
  const requests: UpstreamRequest[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const record: UpstreamRequest = {
        url: request.url ?? '',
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

function errorCode(error: unknown): string {
  assert.ok(error instanceof NovaError);
  return error.code;
}

function baseRequest(overrides: Partial<NormalizedLlmRequest> = {}): NormalizedLlmRequest {
  return {
    messages: [{ role: 'user', content: 'hello' }],
    reasoningStyle: 'generic',
    reasoning: { enabled: false, effort: 'high' },
    ...overrides,
  };
}

function toolCompletion(): LlmCompletion {
  return {
    content: '',
    reasoningContent: null,
    finishReason: 'tool_calls',
    model: 'served-model',
    toolCalls: [
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
      },
    ],
    usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
  };
}

function makePlane(provider: LlmProvider): ReturnType<typeof createAiPlane> {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-ai-tools-'));
  const config = parseUserConfig({ dataDir });
  return createAiPlane(config, { llmProvider: provider });
}

test('OpenAI-compatible provider preserves tool calls in requests, responses and streams', async () => {
  let streamCalls = 0;
  const upstream = await startUpstream((request, response) => {
    const body = JSON.parse(request.body) as Record<string, unknown>;
    if (body.stream === true) {
      streamCalls += 1;
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const send = (value: unknown): void => {
        response.write(`data: ${JSON.stringify(value)}\n\n`);
      };
      send({ model: 'served-stream', choices: [{ delta: { role: 'assistant' } }] });
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'lookup', arguments: '' },
                },
              ],
            },
          },
        ],
      });
      send({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":' } }] } }],
      });
      send({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 1, id: 'call_2', type: 'function', function: { name: 'calc', arguments: '1' } },
              ],
            },
          },
        ],
      });
      send({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }],
      });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      send({
        model: 'served-stream',
        choices: [],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      });
      response.end('data: [DONE]\n\n');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        model: 'served-model',
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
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
  const provider = new OpenAiCompatibleLlmProvider({
    id: 'tools',
    baseUrl: upstream.url,
    model: 'fallback-model',
    reasoningStyle: 'generic',
    apiKeyRef: null,
    headers: {},
    credentialResolver: () => '',
    retry: { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
  });
  try {
    const request = baseRequest({
      messages: [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'call_0', type: 'function', function: { name: 'prior', arguments: '{}' } },
          ],
        },
        { role: 'tool', content: 'ok', toolCallId: 'call_0' },
        { role: 'user', content: 'weather?' },
      ],
      tools: [{ type: 'function', function: { name: 'get_weather' } }],
    });
    const completion = await provider.complete(request);
    assert.deepEqual(completion, toolCompletion());
    const sent = JSON.parse(upstream.requests[0]?.body ?? '{}') as Record<string, unknown>;
    assert.deepEqual(sent.messages, [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_0', type: 'function', function: { name: 'prior', arguments: '{}' } },
        ],
      },
      { role: 'tool', content: 'ok', tool_call_id: 'call_0' },
      { role: 'user', content: 'weather?' },
    ]);
    assert.deepEqual(sent.tools, [{ type: 'function', function: { name: 'get_weather' } }]);

    const handle = await provider.stream(request);
    const deltas: (LlmStreamDelta | null)[] = [];
    for (;;) {
      const delta = await handle.next();
      deltas.push(delta);
      if (delta === null) break;
    }
    assert.deepEqual(deltas, [
      {
        toolCalls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: 'lookup', arguments: '' },
          },
        ],
      },
      { toolCalls: [{ index: 0, function: { arguments: '{"q":' } }] },
      {
        toolCalls: [
          { index: 1, id: 'call_2', type: 'function', function: { name: 'calc', arguments: '1' } },
        ],
      },
      { toolCalls: [{ index: 0, function: { arguments: '"x"}' } }] },
      { finishReason: 'tool_calls' },
      null,
    ]);
    assert.deepEqual(handle.completion(), {
      content: '',
      reasoningContent: null,
      finishReason: 'tool_calls',
      model: 'served-stream',
      toolCalls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'lookup', arguments: '{"q":"x"}' },
        },
        { id: 'call_2', type: 'function', function: { name: 'calc', arguments: '1' } },
      ],
      usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
    });
    assert.equal(streamCalls, 1);
    assert.equal(
      toWireBody(
        baseRequest({
          messages: [
            {
              role: 'assistant',
              content: '',
              toolCalls: [
                { id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } },
              ],
            },
          ],
        }),
        'm',
      ).messages instanceof Array,
      true,
    );
  } finally {
    await upstream.close();
  }
});

test('tool call validators reject malformed provider payloads', () => {
  const fail = (detail: string): NovaError => new NovaError('E_AI_LLM_BAD_RESPONSE', detail);
  assert.equal(parseLlmToolCalls(undefined), undefined);
  assert.equal(parseLlmToolCalls(null), undefined);
  assert.equal(parseLlmToolCalls([]), undefined);
  assert.deepEqual(
    parseLlmToolCalls(
      [{ id: 'c', type: 'function', function: { name: 'f', arguments: '' }, extra: true }],
      fail,
    ),
    [{ id: 'c', type: 'function', function: { name: 'f', arguments: '' } }],
  );
  const badCalls: readonly unknown[] = [
    {},
    [null],
    [[1]],
    [{ id: 7, type: 'function', function: { name: 'f', arguments: '' } }],
    [{ id: '', type: 'function', function: { name: 'f', arguments: '' } }],
    [{ id: 'x'.repeat(257), type: 'function', function: { name: 'f', arguments: '' } }],
    [{ id: 'c', type: 'tool', function: { name: 'f', arguments: '' } }],
    [{ id: 'c', type: 'function', function: 7 }],
    [{ id: 'c', type: 'function', function: { name: '', arguments: '' } }],
    [{ id: 'c', type: 'function', function: { name: 'f', arguments: 7 } }],
  ];
  for (const value of badCalls) {
    assert.throws(
      () => parseLlmToolCalls(value),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
      JSON.stringify(value),
    );
  }

  assert.equal(parseLlmToolCallDeltas(undefined), undefined);
  assert.equal(parseLlmToolCallDeltas(null, fail), undefined);
  assert.equal(parseLlmToolCallDeltas([], fail), undefined);
  assert.deepEqual(parseLlmToolCallDeltas([{ index: 0, id: 'call' }], fail), [
    { index: 0, id: 'call' },
  ]);
  assert.deepEqual(parseLlmToolCallDeltas([{ index: 1, type: 'function' }], fail), [
    { index: 1, type: 'function' },
  ]);
  assert.deepEqual(
    parseLlmToolCallDeltas([{ index: 2, function: { arguments: 'x' } }], fail),
    [{ index: 2, function: { arguments: 'x' } }],
  );
  assert.deepEqual(
    parseLlmToolCallDeltas([{ index: 0, function: { name: 'f', arguments: '' } }], fail),
    [{ index: 0, function: { name: 'f', arguments: '' } }],
  );
  const badDeltas: readonly unknown[] = [
    {},
    [7],
    [{}],
    [{ index: -1 }],
    [{ index: 1.5, id: 'c' }],
    [{ index: 0, id: 7 }],
    [{ index: 0, id: '' }],
    [{ index: 0, id: 'x'.repeat(257) }],
    [{ index: 0, type: 'other' }],
    [{ index: 0, function: 7 }],
    [{ index: 0, function: { other: 1 } }],
    [{ index: 0, function: { name: 7 } }],
    [{ index: 0, function: { name: '' } }],
    [{ index: 0, function: { name: 'x'.repeat(257) } }],
    [{ index: 0, function: { arguments: 7 } }],
    [{ index: 0 }],
  ];
  for (const value of badDeltas) {
    assert.throws(
      () => parseLlmToolCallDeltas(value, fail),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
      JSON.stringify(value),
    );
  }

  const raw = {
    choices: [
      {
        message: {
          content: null,
          tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  };
  const parsed = fromWireResponse(raw, 'fallback');
  assert.equal(parsed.content, '');
  assert.deepEqual(parsed.toolCalls, [
    { id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } },
  ]);
  assert.equal(
    fromWireResponse(
      {
        choices: [
          {
            message: {
              tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }],
            },
          },
        ],
      },
      'fallback',
    ).content,
    '',
  );
  assert.throws(
    () => fromWireResponse({ choices: [{ message: 7 }] }, 'm'),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
  );
  assert.throws(
    () => fromWireResponse({ choices: [{ message: { content: null } }] }, 'm'),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
  );
  assert.throws(
    () =>
      fromWireResponse(
        { choices: [{ message: { content: 'x', tool_calls: [{ id: 'c' }] } }] },
        'm',
      ),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
  );
  const streamed = parseStreamChunk(
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'f' } }],
          },
          finish_reason: null,
        },
      ],
    }),
    'fallback',
  );
  assert.deepEqual(streamed.toolCalls, [
    { index: 0, id: 'c', type: 'function', function: { name: 'f' } },
  ]);
  assert.deepEqual(
    parseStreamChunk(
      JSON.stringify({ choices: [{ delta: { tool_calls: [] } }] }),
      'fallback',
    ),
    { model: 'fallback' },
  );
  assert.throws(
    () =>
      parseStreamChunk(
        JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }),
        'm',
      ),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
  );
});

test('AI plane validates and emits tool calls for chat and streaming', async () => {
  let seen: NormalizedLlmRequest | undefined;
  const provider: LlmProvider = {
    id: 'tool-provider',
    kind: 'custom',
    model: 'm',
    capabilities: () => ['chat', 'tools', 'stream'],
    complete: async (request) => {
      seen = request;
      return toolCompletion();
    },
  };
  const plane = makePlane(provider);
  const result = await plane.chat('acme', {
    messages: [
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call_0', type: 'function', function: { name: 'prior', arguments: '{}' } },
        ],
      },
      { role: 'tool', content: 'done', toolCallId: 'call_0' },
      { role: 'user', content: 'go' },
    ],
    tools: [{ type: 'function', function: { name: 'get_weather' } }],
  });
  assert.deepEqual(result.toolCalls, toolCompletion().toolCalls);
  assert.deepEqual(seen?.messages[0]?.toolCalls, [
    { id: 'call_0', type: 'function', function: { name: 'prior', arguments: '{}' } },
  ]);
  assert.equal(plane.usage('acme').usage.llm.calls, 1);

  for (const body of [
    {
      messages: [
        {
          role: 'user',
          content: 'x',
          toolCalls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '' } }],
        },
      ],
    },
    { messages: [{ role: 'assistant', content: 'x', toolCalls: [{ id: 'c' }] }] },
  ]) {
    await assert.rejects(
      () => plane.chat('acme', body),
      (error: unknown) => errorCode(error) === 'E_AI_BAD_REQUEST',
    );
  }

  const malformedProvider: LlmProvider = {
    id: 'bad-tool-provider',
    kind: 'custom',
    model: 'm',
    capabilities: () => ['chat'],
    complete: async () => ({ ...toolCompletion(), toolCalls: [{ id: 'c' }] as never }),
  };
  await assert.rejects(
    () => makePlane(malformedProvider).chat('acme', { messages: [{ role: 'user', content: 'x' }] }),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
  );

  const singleShot = makePlane(provider);
  const session = await singleShot.chatStream('acme', {
    messages: [{ role: 'user', content: 'x' }],
  });
  assert.deepEqual(await session.next(), {
    toolCalls: [
      {
        index: 0,
        id: 'call_1',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
      },
    ],
    finishReason: 'tool_calls',
  });
  assert.equal(await session.next(), null);
  await session.close();
  assert.equal(singleShot.usage('acme').usage.llm.calls, 1);

  const streamingProvider: LlmProvider = {
    id: 'stream-tool-provider',
    kind: 'custom',
    model: 'm',
    capabilities: () => ['chat', 'stream'],
    complete: async () => {
      throw new Error('unused');
    },
    stream: async () => {
      const deltas: LlmStreamDelta[] = [
        {
          toolCalls: [
            { index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":' } },
          ],
        },
        { toolCalls: [{ index: 0, function: { arguments: '1}' } }] },
        { finishReason: 'tool_calls' },
      ];
      let index = 0;
      const handle: LlmStreamHandle = {
        next: async () => {
          if (index >= deltas.length) return null;
          const delta = deltas[index] ?? null;
          index += 1;
          return delta;
        },
        completion: () => toolCompletion(),
        cancel: async () => {},
      };
      return handle;
    },
  };
  const streamPlane = makePlane(streamingProvider);
  const streamSession = await streamPlane.chatStream('acme', {
    messages: [{ role: 'user', content: 'x' }],
  });
  assert.deepEqual(await streamSession.next(), {
    toolCalls: [
      { index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":' } },
    ],
  });
  assert.deepEqual(await streamSession.next(), {
    toolCalls: [{ index: 0, function: { arguments: '1}' } }],
  });
  assert.deepEqual(await streamSession.next(), { finishReason: 'tool_calls' });
  assert.equal(await streamSession.next(), null);
  assert.deepEqual(streamSession.usage(), toolCompletion().usage);

  for (const delta of [
    { toolCalls: [{ index: -1 }] },
    { toolCalls: [] },
    { toolCalls: [{ index: 0 }] },
  ]) {
    const badProvider: LlmProvider = {
      id: 'bad-delta',
      kind: 'custom',
      model: 'm',
      capabilities: () => ['chat'],
      complete: async () => toolCompletion(),
      stream: async () => ({
        next: async () => delta as LlmStreamDelta,
        completion: () => toolCompletion(),
        cancel: async () => {},
      }),
    };
    const badSession = await makePlane(badProvider).chatStream('acme', {
      messages: [{ role: 'user', content: 'x' }],
    });
    await assert.rejects(
      () => badSession.next(),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
    );
  }
});
