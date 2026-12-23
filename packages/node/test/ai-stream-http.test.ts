import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { NovaError } from '../src/errors.ts';
import type { AiPlaneOptions } from '@agentix-e/novadb-extension-ai';
import type {
  EmbeddingCompletion,
  EmbeddingProvider,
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

interface TextResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

interface JsonResult extends TextResult {
  readonly json: Record<string, unknown> | null;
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

async function startUpstream(
  handler: (request: UpstreamRequest, response: ServerResponse) => void,
): Promise<Upstream> {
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
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-stream-http-'));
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

async function callText(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<TextResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, headers: response.headers, text };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<JsonResult> {
  const result = await callText(base, method, path, body, headers);
  let json: Record<string, unknown> | null = null;
  if (result.text.length > 0) json = JSON.parse(result.text) as Record<string, unknown>;
  return { ...result, json };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: JsonResult): Record<string, unknown> {
  assert.equal(result.status, 200, result.text);
  const body = asRecord(result.json);
  assert.deepEqual(Object.keys(body).sort(), [
    'applied',
    'checks',
    'degraded',
    'explain',
    'results',
  ]);
  return asRecord(body.results);
}

function assertProblem(result: TextResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.equal(result.headers.get('content-type'), 'application/problem+json; charset=utf-8');
  const body = asRecord(JSON.parse(result.text) as unknown);
  assert.equal(body.code, code);
  return body;
}

function ssePayloads(text: string): string[] {
  const frames: string[] = [];
  for (const part of text.split('\n\n')) {
    if (part.length === 0) continue;
    assert.ok(part.startsWith('data: '), part);
    frames.push(part.slice('data: '.length));
  }
  return frames;
}

const validCompletion: LlmCompletion = {
  content: 'hello',
  reasoningContent: 'why',
  finishReason: 'stop',
  model: 'm',
  usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
};

test('AI HTTP streaming emits SSE deltas and maps pre-stream and mid-stream errors', async () => {
  let scenario = 'ok';
  const provider: LlmProvider = {
    id: 'sse-provider',
    kind: 'custom',
    model: 'm',
    capabilities: () => ['chat', 'stream'],
    complete: async () => validCompletion,
    stream: async (): Promise<LlmStreamHandle> => {
      if (scenario === 'stream-plain-error') throw new Error('connect fail');
      if (scenario === 'stream-typed-error') throw new NovaError('E_AI_LLM_TIMEOUT');
      if (scenario === 'ok') {
        const deltas: LlmStreamDelta[] = [
          { content: 'hel' },
          { reasoningContent: 'why' },
          { content: 'lo', finishReason: 'stop' },
        ];
        let index = 0;
        return {
          next: async () => {
            if (index >= deltas.length) return null;
            const value = deltas[index];
            index += 1;
            return value ?? null;
          },
          completion: () => validCompletion,
          cancel: async () => {},
        };
      }
      if (scenario === 'mid-typed-no-detail') {
        return {
          next: async () => {
            throw new NovaError('E_AI_LLM_TIMEOUT');
          },
          completion: () => validCompletion,
          cancel: async () => {},
        };
      }
      if (scenario === 'mid-plain-error') {
        let first = true;
        return {
          next: async () => {
            if (first) {
              first = false;
              return { content: 'partial' };
            }
            throw new Error('dropped');
          },
          completion: () => validCompletion,
          cancel: async () => {},
        };
      }
      if (scenario === 'mid-bad-delta') {
        return {
          next: async () => ({ content: '' }) as unknown as LlmStreamDelta,
          completion: () => validCompletion,
          cancel: async () => {},
        };
      }
      if (scenario === 'cancel-fails') {
        let first = true;
        return {
          next: async () => {
            if (first) {
              first = false;
              return { content: 'kept' };
            }
            return null;
          },
          completion: () => ({
            content: 'kept',
            reasoningContent: null,
            finishReason: 'stop',
            model: 'm',
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          }),
          cancel: async () => {
            throw new Error('already closed');
          },
        };
      }
      return {
        next: async () => null,
        completion: () => ({ content: 7 }) as unknown as LlmCompletion,
        cancel: async () => {},
      };
    },
  };
  const ts = await start({}, { llmProvider: provider });
  try {
    const ok = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'hi' }],
      runId: 'sse-1',
    });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal(ok.headers.get('x-accel-buffering'), 'no');
    assert.deepEqual(ssePayloads(ok.text), [
      '{"content":"hel"}',
      '{"reasoningContent":"why"}',
      '{"content":"lo","finishReason":"stop"}',
      '[DONE]',
    ]);
    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(asRecord(usage.usage).llm).calls, 1);
    assert.equal(asRecord(asRecord(usage.usage).llm).totalTokens, 5);

    assertProblem(
      await callText(ts.base, 'POST', '/llm/chat/stream?x=1', {
        messages: [{ role: 'user', content: 'hi' }],
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await callText(ts.base, 'POST', '/llm/chat/stream', { messages: [] }),
      422,
      'E_AI_BAD_REQUEST',
    );
    assertProblem(
      await callText(ts.base, 'GET', '/llm/chat/stream'),
      405,
      'E_METHOD_NOT_ALLOWED',
    );

    scenario = 'stream-plain-error';
    assertProblem(
      await callText(ts.base, 'POST', '/llm/chat/stream', {
        messages: [{ role: 'user', content: 'hi' }],
      }),
      502,
      'E_AI_LLM_TRANSPORT',
    );
    scenario = 'stream-typed-error';
    assertProblem(
      await callText(ts.base, 'POST', '/llm/chat/stream', {
        messages: [{ role: 'user', content: 'hi' }],
      }),
      504,
      'E_AI_LLM_TIMEOUT',
    );

    scenario = 'mid-typed-no-detail';
    const midTyped = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(midTyped.status, 200);
    assert.deepEqual(ssePayloads(midTyped.text), [
      '{"error":{"code":"E_AI_LLM_TIMEOUT","retryable":true}}',
      '[DONE]',
    ]);

    scenario = 'mid-plain-error';
    const midPlain = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(midPlain.status, 200);
    assert.deepEqual(ssePayloads(midPlain.text), [
      '{"content":"partial"}',
      '{"error":{"code":"E_AI_LLM_TRANSPORT","detail":"Error: dropped","retryable":true}}',
      '[DONE]',
    ]);

    scenario = 'mid-bad-delta';
    const midBad = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(midBad.status, 200);
    assert.deepEqual(ssePayloads(midBad.text), [
      '{"error":{"code":"E_AI_LLM_BAD_RESPONSE","detail":"stream delta content must be a non-empty string","retryable":true}}',
      '[DONE]',
    ]);

    scenario = 'bad-completion';
    const badCompletion = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(badCompletion.status, 200);
    assert.deepEqual(ssePayloads(badCompletion.text), [
      '{"error":{"code":"E_AI_LLM_BAD_RESPONSE","detail":"provider completion content must be a string","retryable":true}}',
      '[DONE]',
    ]);

    scenario = 'cancel-fails';
    const cancelFails = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(cancelFails.status, 200, cancelFails.text);
    assert.deepEqual(ssePayloads(cancelFails.text), ['{"content":"kept"}', '[DONE]']);
    const afterCancel = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(asRecord(afterCancel.usage).llm).calls, 2);

    const noProvider = await start();
    try {
      assertProblem(
        await callText(noProvider.base, 'POST', '/llm/chat/stream', {
          messages: [{ role: 'user', content: 'hi' }],
        }),
        503,
        'E_AI_LLM_NOT_CONFIGURED',
      );
    } finally {
      await noProvider.close();
    }
  } finally {
    await ts.close();
  }
});

test('AI HTTP streaming drives config-driven SSE upstream, v1 alias and budgets', async () => {
  let mode = 'success';
  const upstream = await startUpstream((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404);
      response.end('missing');
      return;
    }
    const parsed = JSON.parse(request.body) as { stream?: boolean };
    if (parsed.stream !== true) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model: 'cfg-stream',
          choices: [{ message: { content: 'plain' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        }),
      );
      return;
    }
    if (mode === 'json') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const send = (value: unknown): void => {
      response.write(`data: ${JSON.stringify(value)}\n\n`);
    };
    if (mode === 'truncated') {
      send({ choices: [{ delta: { content: 'cut' } }] });
      response.end();
      return;
    }
    send({ choices: [{ delta: { reasoning_content: 'step' } }] });
    send({ choices: [{ delta: { content: 'final' } }] });
    send({ choices: [{ delta: { content: ' answer' }, finish_reason: 'stop' }] });
    send({
      model: 'cfg-stream',
      choices: [],
      usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
    });
    response.end('data: [DONE]\n\n');
  });
  const ts = await start(
    {
      llm: {
        provider: 'openai-compatible',
        baseUrl: `${upstream.url}/v1`,
        apiKeyRef: 'STREAM_HTTP_KEY',
        model: 'cfg-stream',
        reasoningStyle: 'deepseek',
        timeoutMs: 5000,
      },
      ai: { budget: { enabled: true, maxTokensPerRun: 5 } },
    },
    {
      credentialResolver: (ref) => (ref === 'STREAM_HTTP_KEY' ? 'stream-secret' : undefined),
    },
  );
  try {
    const streamed = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'stream please' }],
      reasoning: { enabled: true, effort: 'low' },
      temperature: 0.3,
      runId: 'run-a',
    });
    assert.equal(streamed.status, 200, streamed.text);
    assert.deepEqual(ssePayloads(streamed.text), [
      '{"reasoningContent":"step"}',
      '{"content":"final"}',
      '{"content":" answer","finishReason":"stop"}',
      '[DONE]',
    ]);
    assert.equal(upstream.requests.length, 1);
    const firstRequest = upstream.requests[0] as UpstreamRequest;
    assert.equal(firstRequest.headers.authorization, 'Bearer stream-secret');
    const sent = JSON.parse(firstRequest.body) as Record<string, unknown>;
    assert.equal(sent.model, 'cfg-stream');
    assert.equal(sent.stream, true);
    assert.deepEqual(sent.stream_options, { include_usage: true });
    assert.deepEqual(sent.thinking, { type: 'enabled' });
    assert.equal(sent.reasoning_effort, 'low');
    assert.equal(sent.temperature, undefined);

    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    const llmUsage = asRecord(asRecord(usage.usage).llm);
    assert.equal(llmUsage.calls, 1);
    assert.equal(llmUsage.totalTokens, 10);
    assert.deepEqual(asRecord(asRecord(usage.usage).budget).runs, [
      { runId: 'run-a', tokens: 10 },
    ]);

    const budgeted = await callText(ts.base, 'POST', '/v1/llm/chat/stream', {
      messages: [{ role: 'user', content: 'again' }],
      runId: 'run-a',
    });
    assertProblem(budgeted, 429, 'E_AI_BUDGET_EXCEEDED');
    assert.equal(upstream.requests.length, 1);

    const aliased = await callText(ts.base, 'POST', '/v1/llm/chat/stream', {
      messages: [{ role: 'user', content: 'again' }],
      runId: 'run-b',
    });
    assert.equal(aliased.status, 200, aliased.text);
    assert.deepEqual(ssePayloads(aliased.text), [
      '{"reasoningContent":"step"}',
      '{"content":"final"}',
      '{"content":" answer","finishReason":"stop"}',
      '[DONE]',
    ]);
    assert.equal(upstream.requests.length, 2);

    const plain = resultsOf(
      await call(ts.base, 'POST', '/v1/llm/chat', {
        messages: [{ role: 'user', content: 'plain' }],
        runId: 'run-c',
      }),
    );
    assert.equal(plain.content, 'plain');
    assert.equal(upstream.requests.length, 3);

    mode = 'truncated';
    const truncated = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'cut' }],
      runId: 'run-d',
    });
    assert.equal(truncated.status, 200);
    assert.deepEqual(ssePayloads(truncated.text), [
      '{"content":"cut"}',
      '{"error":{"code":"E_AI_LLM_BAD_RESPONSE","detail":"provider stream ended before [DONE]","retryable":true}}',
      '[DONE]',
    ]);

    mode = 'json';
    assertProblem(
      await callText(ts.base, 'POST', '/llm/chat/stream', {
        messages: [{ role: 'user', content: 'bad type' }],
        runId: 'run-e',
      }),
      502,
      'E_AI_LLM_BAD_RESPONSE',
    );

    const after = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(asRecord(after.usage).llm).calls, 3);
  } finally {
    await ts.close();
    await upstream.close();
  }
});

test('AI HTTP v1 prefix aliases cover embedding and per-tenant RBAC', async () => {
  let completeCalls = 0;
  const fallback: LlmProvider = {
    id: 'fallback',
    kind: 'test',
    model: 'fb',
    capabilities: () => ['chat'],
    complete: async () => {
      completeCalls += 1;
      return {
        content: 'ok',
        reasoningContent: 'why',
        finishReason: 'stop',
        model: 'fb',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  };
  const ts = await start(
    {
      embedding: { provider: 'local-hash', dimensions: 2 },
      llm: { provider: 'x-fallback', model: 'fb' },
    },
    { llmProvider: fallback },
  );
  try {
    const chat = resultsOf(
      await call(ts.base, 'POST', '/v1/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    assert.equal(chat.content, 'ok');
    assert.equal(chat.reasoningContent, 'why');
    const streamed = await callText(ts.base, 'POST', '/v1/llm/chat/stream', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(streamed.status, 200, streamed.text);
    assert.deepEqual(ssePayloads(streamed.text), [
      '{"content":"ok","reasoningContent":"why","finishReason":"stop"}',
      '[DONE]',
    ]);
    const embedded = resultsOf(
      await call(ts.base, 'POST', '/v1/embedding/embed', { input: ['a', 'b'] }),
    );
    assert.equal((embedded.vectors as unknown[]).length, 2);
    assert.equal(embedded.dimensions, 2);

    assertProblem(await callText(ts.base, 'GET', '/v1/llm/chat'), 405, 'E_METHOD_NOT_ALLOWED');
    assertProblem(await callText(ts.base, 'GET', '/v1/unknown'), 404, 'E_NOT_FOUND');
    assertProblem(
      await callText(ts.base, 'POST', '/v1/embedding/embed?x=1', { input: 'a' }),
      400,
      'E_VALIDATION_FAILED',
    );

    const created = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'acme',
      displayName: 'Acme',
      quota: { concurrency: 32, rows: 100000, bytes: 268435456 },
    });
    assert.equal(created.status, 201, created.text);
    const admin = { 'X-Nova-Principal': 'u-alice' };
    assert.equal((await call(ts.base, 'PUT', '/tenants/acme/admins/u-alice')).status, 200);
    assert.equal(
      (await call(
        ts.base,
        'PUT',
        '/tenants/acme/roles/ai-user',
        { operations: ['novadb.extension.llm:invoke', 'novadb.extension.embedding:query'] },
        admin,
      )).status,
      200,
    );
    assert.equal(
      (await call(
        ts.base,
        'PUT',
        '/tenants/acme/roles/plain',
        { operations: ['novadb.table:read'] },
        admin,
      )).status,
      200,
    );
    assert.equal(
      (await call(ts.base, 'PUT', '/tenants/acme/bindings/u-anna/ai-user', {}, admin)).status,
      200,
    );
    assert.equal(
      (await call(ts.base, 'PUT', '/tenants/acme/bindings/u-bob/plain', {}, admin)).status,
      200,
    );
    const anna = { 'X-Nova-Principal': 'u-anna', 'X-Nova-Tenant': 'acme' };
    const bob = { 'X-Nova-Principal': 'u-bob', 'X-Nova-Tenant': 'acme' };
    assertProblem(
      await callText(
        ts.base,
        'POST',
        '/v1/llm/chat',
        { messages: [{ role: 'user', content: 'hi' }] },
        bob,
      ),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    assertProblem(
      await callText(
        ts.base,
        'POST',
        '/v1/llm/chat/stream',
        { messages: [{ role: 'user', content: 'hi' }] },
        bob,
      ),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    assertProblem(
      await callText(ts.base, 'POST', '/v1/embedding/embed', { input: 'hi' }, bob),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    const annaChat = resultsOf(
      await call(
        ts.base,
        'POST',
        '/v1/llm/chat',
        { messages: [{ role: 'user', content: 'hello' }] },
        anna,
      ),
    );
    assert.equal(annaChat.content, 'ok');
    const annaStream = await callText(
      ts.base,
      'POST',
      '/v1/llm/chat/stream',
      { messages: [{ role: 'user', content: 'hello' }] },
      anna,
    );
    assert.equal(annaStream.status, 200, annaStream.text);
    assert.deepEqual(ssePayloads(annaStream.text), [
      '{"content":"ok","reasoningContent":"why","finishReason":"stop"}',
      '[DONE]',
    ]);
    const annaEmbed = resultsOf(
      await call(ts.base, 'POST', '/v1/embedding/embed', { input: 'hello' }, anna),
    );
    assert.equal((annaEmbed.vectors as unknown[]).length, 1);
    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage', undefined, anna));
    assert.equal(asRecord(asRecord(usage.usage).llm).calls, 2);
    assert.equal(asRecord(asRecord(usage.usage).embedding).requests, 1);
    assert.equal(completeCalls, 4);
  } finally {
    await ts.close();
  }
});

test('AI HTTP streaming semantic cache stores completed streams and replays hits', async () => {
  let streamCalls = 0;
  let embedCalls = 0;
  const provider: LlmProvider = {
    id: 'cache-stream',
    kind: 'custom',
    model: 'm',
    capabilities: () => ['chat', 'stream'],
    complete: async () => validCompletion,
    stream: async (): Promise<LlmStreamHandle> => {
      streamCalls += 1;
      const deltas: LlmStreamDelta[] = [
        { content: 'hel' },
        { reasoningContent: 'why' },
        { content: 'lo', finishReason: 'stop' },
      ];
      let index = 0;
      return {
        next: async () => {
          if (index >= deltas.length) return null;
          const value = deltas[index] as LlmStreamDelta;
          index += 1;
          return value;
        },
        completion: () => validCompletion,
        cancel: async () => {},
      };
    },
  };
  const vectors = new Map<string, number[]>([
    ['hello world', [1, 0, 0]],
    ['hello there', [0.99, 0.1, 0]],
  ]);
  const embed: EmbeddingProvider = {
    id: 'cache-embed',
    kind: 'fake',
    model: 'fake-embed-model',
    dimensions: null,
    capabilities: () => ['embed'],
    embed: async (texts): Promise<EmbeddingCompletion> => {
      embedCalls += 1;
      return {
        vectors: texts.map((text) => [...(vectors.get(text) as number[])]),
        model: 'fake-embed-model',
        dimensions: 3,
        tokens: 2,
      };
    },
  };
  const ts = await start(
    {
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: { semanticCache: { enabled: true, threshold: 0.9, maxEntries: 8 } },
    },
    { llmProvider: provider, embeddingProvider: embed },
  );
  try {
    const first = await callText(ts.base, 'POST', '/llm/chat/stream', {
      model: 'm',
      messages: [{ role: 'user', content: 'hello world' }],
    });
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(ssePayloads(first.text), [
      '{"content":"hel"}',
      '{"reasoningContent":"why"}',
      '{"content":"lo","finishReason":"stop"}',
      '[DONE]',
    ]);
    assert.equal(streamCalls, 1);
    assert.equal(embedCalls, 1);

    const hit = await callText(ts.base, 'POST', '/llm/chat/stream', {
      model: 'm',
      messages: [{ role: 'user', content: 'hello there' }],
    });
    assert.equal(hit.status, 200, hit.text);
    assert.deepEqual(ssePayloads(hit.text), [
      '{"content":"hello","reasoningContent":"why","finishReason":"stop","cached":true}',
      '[DONE]',
    ]);
    assert.equal(streamCalls, 1);
    assert.equal(embedCalls, 2);

    const nonStreamHit = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        model: 'm',
        messages: [{ role: 'user', content: 'hello there' }],
      }),
    );
    assert.equal(nonStreamHit.cached, true);
    assert.equal(nonStreamHit.content, 'hello');
    assert.equal(streamCalls, 1);
    assert.equal(embedCalls, 2);

    const facade = await callText(ts.base, 'POST', '/v1/chat/completions', {
      model: 'm',
      stream: true,
      messages: [{ role: 'user', content: 'hello there' }],
    });
    assert.equal(facade.status, 200, facade.text);
    const frames = ssePayloads(facade.text);
    assert.equal(frames.length, 3);
    const chunk = JSON.parse(frames[1] as string) as Record<string, unknown>;
    const choice = (chunk.choices as Record<string, unknown>[])[0] as Record<string, unknown>;
    assert.deepEqual(choice.delta, { content: 'hello', reasoning_content: 'why' });
    assert.equal(choice.finish_reason, 'stop');
    assert.equal(streamCalls, 1);
    assert.equal(embedCalls, 2);

    const tooled = await callText(ts.base, 'POST', '/llm/chat/stream', {
      model: 'm',
      messages: [{ role: 'user', content: 'hello world' }],
      tools: [{ type: 'function' }],
    });
    assert.equal(tooled.status, 200, tooled.text);
    assert.equal(embedCalls, 2);
    assert.equal(streamCalls, 2);

    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(usage.semanticCache).entries, 1);
    assert.equal(asRecord(usage.semanticCache).hits, 3);
    assert.equal(asRecord(usage.semanticCache).misses, 1);
    assert.equal(asRecord(usage.semanticCache).savedTokens, 15);
    assert.equal(asRecord(asRecord(usage.usage).llm).calls, 2);
    assert.equal(asRecord(asRecord(usage.usage).llm).totalTokens, 10);
  } finally {
    await ts.close();
  }
});

test('AI HTTP streaming semantic cache covers complete-only providers and failures', async () => {
  let calls = 0;
  let embedCalls = 0;
  let fail = false;
  const provider: LlmProvider = {
    id: 'cache-complete',
    kind: 'custom',
    model: 'm',
    capabilities: () => ['chat'],
    complete: async () => {
      calls += 1;
      if (fail) throw new Error('upstream down');
      return {
        content: 'whole',
        reasoningContent: null,
        finishReason: 'stop',
        model: 'm',
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  };
  const embedVectors = new Map<string, number[]>([
    ['alpha', [1, 0]],
    ['beta', [0.99, 0.1]],
    ['gamma', [0, 1]],
  ]);
  const embed: EmbeddingProvider = {
    id: 'constant-embed',
    kind: 'fake',
    model: 'constant-model',
    dimensions: null,
    capabilities: () => ['embed'],
    embed: async (texts): Promise<EmbeddingCompletion> => {
      embedCalls += 1;
      return {
        vectors: texts.map((text) => [...(embedVectors.get(text) as number[])]),
        model: 'constant-model',
        dimensions: 2,
        tokens: 2,
      };
    },
  };
  const ts = await start(
    {
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: {
        embedding: { cache: { enabled: false } },
        semanticCache: { enabled: true, threshold: 0.95 },
      },
    },
    { llmProvider: provider, embeddingProvider: embed },
  );
  try {
    const first = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'alpha' }],
    });
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(ssePayloads(first.text), [
      '{"content":"whole","finishReason":"stop"}',
      '[DONE]',
    ]);
    assert.equal(calls, 1);
    assert.equal(embedCalls, 1);

    const hit = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'beta' }],
    });
    assert.equal(hit.status, 200, hit.text);
    assert.deepEqual(ssePayloads(hit.text), [
      '{"content":"whole","finishReason":"stop","cached":true}',
      '[DONE]',
    ]);
    assert.equal(calls, 1);
    assert.equal(embedCalls, 2);

    fail = true;
    assertProblem(
      await callText(ts.base, 'POST', '/llm/chat/stream', {
        messages: [{ role: 'user', content: 'gamma' }],
      }),
      502,
      'E_AI_LLM_TRANSPORT',
    );
    assert.equal(calls, 2);
    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(usage.semanticCache).entries, 1);
    assert.equal(asRecord(usage.semanticCache).hits, 1);
    assert.equal(asRecord(usage.semanticCache).misses, 2);
    assert.equal(asRecord(usage.semanticCache).savedTokens, 10);
    assert.equal(asRecord(asRecord(usage.usage).llm).calls, 1);
    assert.equal(asRecord(asRecord(usage.usage).llm).totalTokens, 10);
  } finally {
    await ts.close();
  }
});

test('AI HTTP streaming semantic cache skips storage when the completed stream is invalid', async () => {
  let streamCalls = 0;
  const provider: LlmProvider = {
    id: 'broken-stream',
    kind: 'custom',
    model: 'm',
    capabilities: () => ['chat', 'stream'],
    complete: async () => validCompletion,
    stream: async (): Promise<LlmStreamHandle> => {
      streamCalls += 1;
      let emitted = false;
      return {
        next: async () => {
          if (emitted) return null;
          emitted = true;
          return { content: 'part' };
        },
        completion: () => ({ content: 7 }) as unknown as LlmCompletion,
        cancel: async () => {},
      };
    },
  };
  const embed: EmbeddingProvider = {
    id: 'broken-embed',
    kind: 'fake',
    model: 'broken-model',
    dimensions: null,
    capabilities: () => ['embed'],
    embed: async (texts): Promise<EmbeddingCompletion> => ({
      vectors: texts.map(() => [1, 0]),
      model: 'broken-model',
      dimensions: 2,
      tokens: 2,
    }),
  };
  const ts = await start(
    {
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: { semanticCache: { enabled: true, threshold: 0.9 } },
    },
    { llmProvider: provider, embeddingProvider: embed },
  );
  try {
    const bad = await callText(ts.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'alpha' }],
    });
    assert.equal(bad.status, 200, bad.text);
    assert.deepEqual(ssePayloads(bad.text), [
      '{"content":"part"}',
      '{"error":{"code":"E_AI_LLM_BAD_RESPONSE","detail":"provider completion content must be a string","retryable":true}}',
      '[DONE]',
    ]);
    assert.equal(streamCalls, 1);
    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(usage.semanticCache).entries, 0);
    assert.equal(asRecord(usage.semanticCache).hits, 0);
    assert.equal(asRecord(usage.semanticCache).misses, 1);
    assert.equal(asRecord(asRecord(usage.usage).llm).calls, 0);
  } finally {
    await ts.close();
  }
});
