import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { sseDataFrames } from '@agentix-e/novadb-extension-ai';
import {
  OpenAiCompatibleLlmProvider,
  parseStreamChunk,
  type LlmCompletion,
  type LlmProvider,
  type LlmStreamDelta,
  type LlmStreamHandle,
  type NormalizedLlmRequest,
} from '@agentix-e/novadb-extension-ai';
import { createAiPlane } from '@agentix-e/novadb-extension-ai';

const encoder = new TextEncoder();

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function collect(stream: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const frame of stream) out.push(frame);
  return out;
}

function errorCode(error: unknown): string {
  assert.ok(error instanceof NovaError);
  return error.code;
}

function validCompletion(): LlmCompletion {
  return {
    content: 'ar',
    reasoningContent: 'r',
    finishReason: 'stop',
    model: 'custom-model',
    usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
  };
}

function baseRequest(overrides: Partial<NormalizedLlmRequest> = {}): NormalizedLlmRequest {
  return {
    messages: [{ role: 'user', content: 'hello' }],
    reasoningStyle: 'deepseek',
    reasoning: { enabled: true, effort: 'high' },
    temperature: 0.2,
    ...overrides,
  };
}

test('sseDataFrames parses chunked frames, comments, multiline data and EOF tails', async () => {
  const frames = await collect(
    sseDataFrames(
      streamOf([
        encoder.encode(': comment\r\n'),
        encoder.encode('event: delta\n'),
        encoder.encode('id: 7\n'),
        encoder.encode('\n'),
        encoder.encode('data: hel'),
        encoder.encode('lo\r\n'),
        encoder.encode('\r\n'),
        encoder.encode('data:no-space\n'),
        encoder.encode('data: second\n'),
        encoder.encode('\n'),
        encoder.encode('data: tail'),
      ]),
    ),
  );
  assert.deepEqual(frames, ['hello', 'no-space\nsecond', 'tail']);
  assert.deepEqual(await collect(sseDataFrames(streamOf([]))), []);
  assert.deepEqual(await collect(sseDataFrames(streamOf([encoder.encode('data: eol\n')]))), ['eol']);
  assert.deepEqual(
    await collect(sseDataFrames(streamOf([encoder.encode('data: x\n\n: trailing')]))),
    ['x'],
  );
  assert.deepEqual(await collect(sseDataFrames(streamOf([encoder.encode('data: y\n\r')]))), ['y']);
  assert.deepEqual(
    await collect(
      sseDataFrames(
        streamOf([
          encoder.encode('data: '),
          new Uint8Array([0xc3]),
          new Uint8Array([0xa9]),
          encoder.encode('\n\n'),
        ]),
      ),
    ),
    ['\u00e9'],
  );
});

test('parseStreamChunk normalizes valid chunks and rejects malformed fields', () => {
  assert.deepEqual(
    parseStreamChunk(
      JSON.stringify({
        model: 'deepseek-reasoner',
        choices: [{ delta: { content: 'hi', reasoning_content: 'why' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 3,
          completion_tokens: 4,
          total_tokens: 7,
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      }),
      'fallback',
    ),
    {
      content: 'hi',
      reasoningContent: 'why',
      finishReason: 'stop',
      model: 'deepseek-reasoner',
      usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7, reasoningTokens: 2 },
    },
  );
  assert.deepEqual(parseStreamChunk('{"choices":[],"model":"","usage":null}', 'fallback'), {
    model: 'fallback',
  });
  assert.deepEqual(
    parseStreamChunk(
      '{"choices":[{"delta":{"content":"","reasoning_content":null},"finish_reason":""}],"model":7}',
      'fallback',
    ),
    { model: 'fallback' },
  );
  assert.deepEqual(
    parseStreamChunk('{"choices":[{"finish_reason":null}]}', 'fallback'),
    { model: 'fallback' },
  );
  assert.deepEqual(
    parseStreamChunk('{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}', 'm'),
    { model: 'm', usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } },
  );
  const badChunks = [
    'not-json',
    '[]',
    '{}',
    '{"choices":[7]}',
    '{"choices":[{"delta":7}]}',
    '{"choices":[{"delta":{"content":7}}]}',
    '{"choices":[{"delta":{"reasoning_content":7}}]}',
    '{"choices":[{"finish_reason":7}]}',
    '{"choices":[],"usage":7}',
  ];
  for (const chunk of badChunks) {
    assert.throws(
      () => parseStreamChunk(chunk, 'm'),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
      chunk,
    );
  }
});

test('OpenAI-compatible provider streams SSE completions over real HTTP', async () => {
  let mode = 'success';
  let lastBody: Record<string, unknown> = {};
  let lastAuth: string | undefined;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      lastAuth = request.headers.authorization;
      lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const send = (value: unknown): void => {
        response.write(`data: ${JSON.stringify(value)}\n\n`);
      };
      if (mode === 'success') {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(': keep-alive\n\n');
        send({ model: 'upstream-model', choices: [{ delta: { role: 'assistant' } }] });
        send({ choices: [{ delta: { reasoning_content: 'think-1' }, finish_reason: null }] });
        send({ choices: [{ delta: { content: 'hel' } }] });
        send({ choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] });
        send({ choices: [{ delta: { content: '' } }] });
        send({
          model: 'upstream-model',
          choices: [],
          usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
        });
        response.end('data: [DONE]\n\n');
        return;
      }
      if (mode === 'minimal') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end('data: {"choices":[{}]}\n\ndata: [DONE]\n\n');
        return;
      }
      if (mode === 'truncated') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: {"choices":[{"delta":{"content":"cut"}}]}\n\n');
        response.end();
        return;
      }
      if (mode === 'empty') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end();
        return;
      }
      if (mode === 'badjson') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end('data: not-json\n\ndata: [DONE]\n\n');
        return;
      }
      if (mode === 'json') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
        return;
      }
      if (mode === 'nctype') {
        response.writeHead(200);
        response.end('{}');
        return;
      }
      if (mode === 'nocontent') {
        response.writeHead(204, { 'content-type': 'text/event-stream' });
        response.end();
        return;
      }
      if (mode === 'quota') {
        response.writeHead(429, { 'retry-after': '2' });
        response.end('slow');
        return;
      }
      response.writeHead(500);
      response.end('broken');
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const makeProvider = (
    apiKeyRef: string | null = 'env://STREAM_KEY',
    resolver: (ref: string) => string | undefined = (ref) =>
      ref === 'env://STREAM_KEY' ? 'stream-secret' : undefined,
  ): OpenAiCompatibleLlmProvider =>
    new OpenAiCompatibleLlmProvider({
      id: 'ds',
      kind: 'openai-compatible',
      baseUrl: `${baseUrl}/v1/`,
      model: 'fallback-model',
      reasoningStyle: 'deepseek',
      apiKeyRef,
      headers: { 'x-custom': 'yes' },
      credentialResolver: resolver,
      retry: { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
    });

  try {
    const provider = makeProvider();
    assert.deepEqual(provider.capabilities(), ['chat', 'reasoning', 'tools', 'stream', 'json']);
    const handle = await provider.stream(baseRequest());
    assert.equal(lastAuth, 'Bearer stream-secret');
    assert.equal(lastBody.model, 'fallback-model');
    assert.equal(lastBody.stream, true);
    assert.deepEqual(lastBody.stream_options, { include_usage: true });
    assert.deepEqual(lastBody.thinking, { type: 'enabled' });
    assert.equal(lastBody.reasoning_effort, 'high');
    assert.equal(lastBody.temperature, undefined);
    const deltas: (LlmStreamDelta | null)[] = [];
    for (;;) {
      const delta = await handle.next();
      deltas.push(delta);
      if (delta === null) break;
    }
    assert.deepEqual(deltas, [
      { reasoningContent: 'think-1' },
      { content: 'hel' },
      { content: 'lo', finishReason: 'stop' },
      null,
    ]);
    assert.equal(await handle.next(), null);
    assert.deepEqual(handle.completion(), {
      content: 'hello',
      reasoningContent: 'think-1',
      finishReason: 'stop',
      model: 'upstream-model',
      usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
    });

    const cancelHandle = await provider.stream(baseRequest());
    await cancelHandle.cancel();

    mode = 'minimal';
    const minimal = await provider.stream(baseRequest());
    assert.equal(await minimal.next(), null);
    assert.deepEqual(minimal.completion(), {
      content: '',
      reasoningContent: null,
      finishReason: 'stop',
      model: 'fallback-model',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });

    mode = 'truncated';
    const truncated = await provider.stream(baseRequest());
    assert.deepEqual(await truncated.next(), { content: 'cut' });
    await assert.rejects(
      () => truncated.next(),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
    );

    mode = 'empty';
    const empty = await provider.stream(baseRequest());
    await assert.rejects(
      () => empty.next(),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
    );

    mode = 'badjson';
    const badjson = await provider.stream(baseRequest());
    await assert.rejects(
      () => badjson.next(),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
    );

    for (const badMode of ['json', 'nctype', 'nocontent']) {
      mode = badMode;
      await assert.rejects(
        () => provider.stream(baseRequest()),
        (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
        badMode,
      );
    }

    mode = 'quota';
    await assert.rejects(
      () => provider.stream(baseRequest()),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_AI_LLM_QUOTA_EXHAUSTED');
        assert.equal(error.context?.retryAfterSeconds, 2);
        return true;
      },
    );

    mode = 'http500';
    await assert.rejects(
      () => provider.stream(baseRequest()),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_HTTP_STATUS',
    );

    const missing = makeProvider('env://STREAM_KEY', () => undefined);
    await assert.rejects(
      () => missing.stream(baseRequest()),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_NOT_CONFIGURED',
    );

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await assert.rejects(
      () => provider.stream(baseRequest({ tools: [circular] })),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_TRANSPORT',
    );
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

function makePlane(
  overrides: Record<string, unknown> = {},
  options: Parameters<typeof createAiPlane>[1] = {},
): ReturnType<typeof createAiPlane> {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-ai-stream-'));
  const config = parseUserConfig({ dataDir, ...overrides });
  return createAiPlane(config, options);
}

function streamingProvider(
  deltas: readonly unknown[],
  completion: unknown,
  onRequest?: (request: NormalizedLlmRequest) => void,
): {
  readonly provider: LlmProvider;
  readonly state: { cancelled: number; nextCalls: number };
} {
  const state = { cancelled: 0, nextCalls: 0 };
  const provider: LlmProvider = {
    id: 'custom-stream',
    kind: 'custom',
    model: 'custom-model',
    reasoningStyle: 'deepseek',
    capabilities: () => ['chat', 'stream'],
    complete: async () => {
      throw new Error('complete must not be called');
    },
    stream: async (request) => {
      if (onRequest !== undefined) onRequest(request);
      let index = 0;
      return {
        next: async () => {
          state.nextCalls += 1;
          if (index >= deltas.length) return null;
          const value = deltas[index];
          index += 1;
          return value as LlmStreamDelta | null;
        },
        completion: () => completion as LlmCompletion,
        cancel: async () => {
          state.cancelled += 1;
        },
      };
    },
  };
  return { provider, state };
}

test('AiPlane.chatStream streams injected providers, validates deltas and applies routing', async () => {
  const seen: NormalizedLlmRequest[] = [];
  const built = streamingProvider(
    [{ content: 'a' }, { reasoningContent: 'r' }, { finishReason: 'stop' }],
    validCompletion(),
    (request) => seen.push(request),
  );
  const plane = makePlane({}, { llmProvider: built.provider });
  const session = await plane.chatStream('acme', {
    messages: [{ role: 'user', content: 'hi' }],
    runId: 'run-1',
    reasoning: { enabled: true, effort: 'medium' },
    temperature: 0.1,
  });
  assert.deepEqual(await session.next(), { content: 'a' });
  assert.deepEqual(await session.next(), { reasoningContent: 'r' });
  assert.deepEqual(await session.next(), { finishReason: 'stop' });
  assert.equal(await session.next(), null);
  assert.equal(await session.next(), null);
  await session.close();
  assert.equal(built.state.cancelled, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.reasoningStyle, 'deepseek');
  assert.equal(seen[0]?.reasoning.effort, 'high');
  assert.equal(seen[0]?.temperature, 0.1);
  const usage = plane.usage('acme').usage.llm;
  assert.equal(usage.calls, 1);
  assert.equal(usage.totalTokens, 3);

  const badDeltas: unknown[] = ['x', { foo: 'bar' }, { content: 7 }, { content: '' }, {}];
  for (const bad of badDeltas) {
    const malformed = streamingProvider([bad], validCompletion());
    const badPlane = makePlane({}, { llmProvider: malformed.provider });
    const badSession = await badPlane.chatStream('acme', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    await assert.rejects(
      () => badSession.next(),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
    );
    await badSession.close();
  }

  const brokenCompletion = streamingProvider([], { content: 7 });
  const brokenPlane = makePlane({}, { llmProvider: brokenCompletion.provider });
  const brokenSession = await brokenPlane.chatStream('acme', {
    messages: [{ role: 'user', content: 'hi' }],
  });
  await assert.rejects(
    () => brokenSession.next(),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
  );
  assert.equal(brokenPlane.usage('acme').usage.llm.calls, 0);

  const failingNext: LlmStreamHandle = {
    next: async () => {
      throw new Error('socket reset');
    },
    completion: () => validCompletion(),
    cancel: async () => {},
  };
  const failingNextProvider: LlmProvider = {
    id: 'failing-next',
    kind: 'custom',
    model: null,
    capabilities: () => ['chat'],
    complete: async () => validCompletion(),
    stream: async () => failingNext,
  };
  const failingNextPlane = makePlane({}, { llmProvider: failingNextProvider });
  const failingNextSession = await failingNextPlane.chatStream('acme', {
    messages: [{ role: 'user', content: 'hi' }],
  });
  await assert.rejects(
    () => failingNextSession.next(),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_TRANSPORT',
  );

  const typedNext: LlmStreamHandle = {
    next: async () => {
      throw new NovaError('E_AI_LLM_TIMEOUT', 'slow upstream');
    },
    completion: () => validCompletion(),
    cancel: async () => {},
  };
  const typedNextProvider: LlmProvider = {
    id: 'typed-next',
    kind: 'custom',
    model: null,
    capabilities: () => ['chat'],
    complete: async () => validCompletion(),
    stream: async () => typedNext,
  };
  const typedNextPlane = makePlane({}, { llmProvider: typedNextProvider });
  const typedNextSession = await typedNextPlane.chatStream('acme', {
    messages: [{ role: 'user', content: 'hi' }],
  });
  await assert.rejects(
    () => typedNextSession.next(),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_TIMEOUT',
  );

  const streamFails: LlmProvider = {
    id: 'stream-fails',
    kind: 'custom',
    model: null,
    capabilities: () => ['chat'],
    complete: async () => validCompletion(),
    stream: async () => {
      throw new Error('connect failed');
    },
  };
  await assert.rejects(
    () => makePlane({}, { llmProvider: streamFails }).chatStream('acme', {
      messages: [{ role: 'user', content: 'hi' }],
    }),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_TRANSPORT',
  );

  const streamTypedFail: LlmProvider = {
    id: 'stream-typed-fails',
    kind: 'custom',
    model: null,
    capabilities: () => ['chat'],
    complete: async () => validCompletion(),
    stream: async () => {
      throw new NovaError('E_AI_LLM_TIMEOUT', 'slow start');
    },
  };
  await assert.rejects(
    () => makePlane({}, { llmProvider: streamTypedFail }).chatStream('acme', {
      messages: [{ role: 'user', content: 'hi' }],
    }),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_TIMEOUT',
  );

  const routedSeen: NormalizedLlmRequest[] = [];
  const routedProvider = streamingProvider([{ finishReason: 'stop' }], validCompletion(), (request) =>
    routedSeen.push(request),
  );
  const routedPlane = makePlane(
    {
      ai: {
        routing: {
          enabled: true,
          strongModel: 'strong-m',
          weakModel: 'weak-m',
          strongReasoningStyle: 'generic',
          weakReasoningStyle: 'deepseek',
        },
      },
    },
    { llmProvider: routedProvider.provider },
  );
  const strongSession = await routedPlane.chatStream('acme', {
    messages: [{ role: 'user', content: 'hi' }],
    tier: 'strong',
  });
  assert.deepEqual(await strongSession.next(), { finishReason: 'stop' });
  assert.equal(await strongSession.next(), null);
  const weakSession = await routedPlane.chatStream('acme', {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(await weakSession.next(), { finishReason: 'stop' });
  assert.equal(await weakSession.next(), null);
  assert.equal(routedSeen[0]?.model, 'strong-m');
  assert.equal(routedSeen[0]?.reasoningStyle, 'generic');
  assert.equal(routedSeen[1]?.model, 'weak-m');
  assert.equal(routedSeen[1]?.reasoningStyle, 'deepseek');
});

test('AiPlane.chatStream falls back to complete and enforces budgets', async () => {
  let completeCalls = 0;
  const fallback: LlmProvider = {
    id: 'fallback',
    kind: 'test',
    model: 'fb',
    capabilities: () => ['chat'],
    complete: async () => {
      completeCalls += 1;
      return {
        content: 'done',
        reasoningContent: 'think',
        finishReason: 'stop',
        model: 'fb',
        usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
      };
    },
  };
  const plane = makePlane({}, { llmProvider: fallback });
  const session = await plane.chatStream('acme', {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(await session.next(), {
    content: 'done',
    reasoningContent: 'think',
    finishReason: 'stop',
  });
  assert.equal(await session.next(), null);
  assert.equal(await session.next(), null);
  await session.close();
  assert.equal(plane.usage('acme').usage.llm.calls, 1);
  assert.equal(plane.usage('acme').usage.llm.totalTokens, 5);

  const emptyCompletion: LlmProvider = {
    id: 'empty',
    kind: 'test',
    model: 'fb',
    capabilities: () => ['chat'],
    complete: async () => ({
      content: '',
      reasoningContent: null,
      finishReason: 'stop',
      model: 'fb',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    }),
  };
  const emptyPlane = makePlane({}, { llmProvider: emptyCompletion });
  const emptySession = await emptyPlane.chatStream('acme', {
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(await emptySession.next(), { finishReason: 'stop' });
  assert.equal(await emptySession.next(), null);
  await emptySession.close();

  const plainFailure: LlmProvider = {
    ...fallback,
    id: 'plain-failure',
    complete: async () => {
      throw new Error('boom');
    },
  };
  await assert.rejects(
    () => makePlane({}, { llmProvider: plainFailure }).chatStream('acme', {
      messages: [{ role: 'user', content: 'hi' }],
    }),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_TRANSPORT',
  );

  const typedFailure: LlmProvider = {
    ...fallback,
    id: 'typed-failure',
    complete: async () => {
      throw new NovaError('E_AI_LLM_TIMEOUT', 'slow');
    },
  };
  await assert.rejects(
    () => makePlane({}, { llmProvider: typedFailure }).chatStream('acme', {
      messages: [{ role: 'user', content: 'hi' }],
    }),
    (error: unknown) => errorCode(error) === 'E_AI_LLM_TIMEOUT',
  );

  const budgeted = makePlane(
    { ai: { budget: { enabled: true, maxTokensPerRun: 4 } } },
    { llmProvider: fallback },
  );
  const before = completeCalls;
  const first = await budgeted.chatStream('acme', {
    messages: [{ role: 'user', content: 'hi' }],
    runId: 'r1',
  });
  await first.next();
  assert.equal(await first.next(), null);
  await first.close();
  assert.equal(completeCalls, before + 1);
  await assert.rejects(
    () => budgeted.chatStream('acme', {
      messages: [{ role: 'user', content: 'hi' }],
      runId: 'r1',
    }),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_AI_BUDGET_EXCEEDED');
      assert.equal(error.context?.scope, 'run');
      return true;
    },
  );
  assert.equal(completeCalls, before + 1);
});
