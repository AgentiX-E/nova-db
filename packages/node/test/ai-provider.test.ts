import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import {
  parseRetryAfterMs,
  postJson,
  TransportFailure,
} from '@agentix-e/novadb-extension-ai';
import {
  EMBEDDING_TOKEN,
  EMBEDDING_TOKEN_ALIAS,
  LLM_TOKEN,
  LLM_TOKEN_ALIAS,
  ProviderRegistry,
} from '@agentix-e/novadb-extension-ai';
import {
  fromWireResponse,
  normalizeEffort,
  OpenAiCompatibleLlmProvider,
  toWireBody,
  type NormalizedLlmRequest,
} from '@agentix-e/novadb-extension-ai';
import {
  EmbeddingCache,
  HttpEmbeddingProvider,
  l2Normalize,
  LocalHashEmbeddingProvider,
  parseEmbeddingResponse,
} from '@agentix-e/novadb-extension-ai';
import { AiUsageLedger } from '@agentix-e/novadb-extension-ai';

interface TestServer {
  readonly url: string;
  close(): Promise<void>;
}

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<TestServer> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      handler(request, response, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

async function closedPortUrl(): Promise<string> {
  const server = await startServer((_request, response) => response.end('{}'));
  const url = server.url;
  await server.close();
  return url;
}

function errorCode(error: unknown): string {
  assert.ok(error instanceof NovaError);
  return error.code;
}

function baseLlmRequest(overrides: Partial<NormalizedLlmRequest> = {}): NormalizedLlmRequest {
  return {
    messages: [{ role: 'user', content: 'hello' }],
    reasoningStyle: 'generic',
    reasoning: { enabled: false, effort: 'high' },
    ...overrides,
  };
}

test('parseRetryAfterMs handles seconds, dates and invalid values', () => {
  assert.equal(parseRetryAfterMs(null), null);
  assert.equal(parseRetryAfterMs('   '), null);
  assert.equal(parseRetryAfterMs('2'), 2000);
  assert.equal(parseRetryAfterMs('0.25'), 250);
  const now = Date.parse('2026-12-21T00:00:00Z');
  assert.equal(parseRetryAfterMs('Mon, 21 Dec 2026 00:00:05 GMT', now), 4000 - 4000 + 5000);
  assert.equal(parseRetryAfterMs('Mon, 21 Dec 2026 00:00:00 GMT', now + 1000), 0);
  assert.equal(parseRetryAfterMs('not-a-date', now), null);
});

test('postJson succeeds and retries 429 and 5xx with budgets', async () => {
  let attempts = 0;
  const server = await startServer((request, response, body) => {
    attempts += 1;
    if (request.url === '/ok') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ echoed: JSON.parse(body), header: request.headers['x-test'] }));
      return;
    }
    if (request.url === '/retry429') {
      if (attempts === 1) {
        response.writeHead(429, { 'retry-after': '0' });
        response.end('slow down');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    if (request.url === '/retry5xx') {
      if (attempts === 1) {
        response.writeHead(503);
        response.end('busy');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    if (request.url === '/retry429-no-header') {
      if (attempts === 1) {
        response.writeHead(429);
        response.end('slow');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    if (request.url === '/retry5xx-header') {
      if (attempts === 1) {
        response.writeHead(503, { 'retry-after': '0' });
        response.end('busy');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    if (request.url === '/broken-body') {
      response.writeHead(500, { 'content-length': '100' });
      response.write('partial');
      setTimeout(() => {
        response.socket?.destroy();
      }, 5);
      return;
    }
    if (request.url === '/unauthorized-empty') {
      response.writeHead(401);
      response.end('');
      return;
    }
    if (request.url === '/quota-date') {
      response.writeHead(429, { 'retry-after': '1' });
      response.end('');
      return;
    }
    if (request.url === '/quota-empty') {
      response.writeHead(429);
      response.end('');
      return;
    }
    if (request.url === '/http-long') {
      response.writeHead(500);
      response.end('x'.repeat(300));
      return;
    }
    if (request.url === '/unauthorized') {
      response.writeHead(401);
      response.end('bad key');
      return;
    }
    if (request.url === '/bad-json') {
      response.writeHead(200);
      response.end('not json');
      return;
    }
    if (request.url === '/slow') {
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      }, 60);
      return;
    }
    response.writeHead(404);
    response.end('missing');
  });
  try {
    const ok = await postJson(
      `${server.url}/ok`,
      { 'content-type': 'application/json', 'x-test': 'yes' },
      { a: 1 },
      { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
    );
    assert.deepEqual(ok, {
      status: 200,
      body: { echoed: { a: 1 }, header: 'yes' },
      attempts: 1,
    });
    attempts = 0;
    const retried = await postJson(
      `${server.url}/retry429`,
      { 'content-type': 'application/json' },
      {},
      { timeoutMs: 1000, maxRetries: 2, retryBudgetMs: 1000 },
    );
    assert.deepEqual(retried, { status: 200, body: { ok: true }, attempts: 2 });
    attempts = 0;
    const retried5xx = await postJson(
      `${server.url}/retry5xx`,
      { 'content-type': 'application/json' },
      {},
      { timeoutMs: 1000, maxRetries: 1, retryBudgetMs: 1000 },
    );
    assert.deepEqual(retried5xx, { status: 200, body: { ok: true }, attempts: 2 });
    attempts = 0;
    const retried429NoHeader = await postJson(
      `${server.url}/retry429-no-header`,
      { 'content-type': 'application/json' },
      {},
      { timeoutMs: 1000, maxRetries: 1, retryBudgetMs: 1000 },
    );
    assert.deepEqual(retried429NoHeader, { status: 200, body: { ok: true }, attempts: 2 });
    attempts = 0;
    const retried5xxHeader = await postJson(
      `${server.url}/retry5xx-header`,
      { 'content-type': 'application/json' },
      {},
      { timeoutMs: 1000, maxRetries: 1, retryBudgetMs: 1000 },
    );
    assert.deepEqual(retried5xxHeader, { status: 200, body: { ok: true }, attempts: 2 });
    await assert.rejects(
      () =>
        postJson(
          `${server.url}/broken-body`,
          {},
          {},
          { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof TransportFailure);
        assert.equal(error.kind, 'http');
        assert.equal(error.status, 500);
        assert.equal(error.body, '');
        assert.equal(error.message, 'provider returned HTTP 500');
        return true;
      },
    );
    await assert.rejects(
      () =>
        postJson(
          `${server.url}/unauthorized-empty`,
          {},
          {},
          { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof TransportFailure);
        assert.equal(error.kind, 'http');
        assert.equal(error.status, 401);
        assert.equal(error.body, '');
        assert.equal(error.message, 'provider returned HTTP 401');
        return true;
      },
    );
    await assert.rejects(
      () =>
        postJson(
          `${server.url}/quota-date`,
          {},
          {},
          { timeoutMs: 1000, maxRetries: 3, retryBudgetMs: 10 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof TransportFailure);
        assert.equal(error.kind, 'quota');
        assert.equal(error.retryAfterSeconds, 1);
        assert.equal(error.status, 429);
        return true;
      },
    );
    await assert.rejects(
      () =>
        postJson(
          `${server.url}/quota-empty`,
          {},
          {},
          { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof TransportFailure);
        assert.equal(error.kind, 'quota');
        assert.equal(error.retryAfterSeconds, undefined);
        return true;
      },
    );
    await assert.rejects(
      () =>
        postJson(
          `${server.url}/http-long`,
          {},
          {},
          { timeoutMs: 1000, maxRetries: 1, retryBudgetMs: 1000 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof TransportFailure);
        assert.equal(error.kind, 'http');
        assert.equal(error.status, 500);
        assert.equal(error.attempts, 2);
        assert.equal(error.body?.length, 200);
        return true;
      },
    );
    await assert.rejects(
      () =>
        postJson(
          `${server.url}/unauthorized`,
          {},
          {},
          { timeoutMs: 1000, maxRetries: 2, retryBudgetMs: 1000 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof TransportFailure);
        assert.equal(error.kind, 'http');
        assert.equal(error.status, 401);
        assert.equal(error.attempts, 1);
        return true;
      },
    );
    await assert.rejects(
      () =>
        postJson(
          `${server.url}/bad-json`,
          {},
          {},
          { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof TransportFailure);
        assert.equal(error.kind, 'bad_response');
        return true;
      },
    );
    await assert.rejects(
      () =>
        postJson(
          `${server.url}/slow`,
          {},
          {},
          { timeoutMs: 5, maxRetries: 0, retryBudgetMs: 1000 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof TransportFailure);
        assert.equal(error.kind, 'timeout');
        return true;
      },
    );
    const closed = await closedPortUrl();
    await assert.rejects(
      () => postJson(`${closed}/x`, {}, {}, { timeoutMs: 500, maxRetries: 0, retryBudgetMs: 1000 }),
      (error: unknown) => {
        assert.ok(error instanceof TransportFailure);
        assert.equal(error.kind, 'transport');
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test('ProviderRegistry resolves priorities, aliases, ties and duplicates', () => {
  const registry = new ProviderRegistry();
  assert.equal(registry.canonical(LLM_TOKEN_ALIAS), LLM_TOKEN);
  assert.equal(registry.canonical(EMBEDDING_TOKEN_ALIAS), EMBEDDING_TOKEN);
  assert.equal(registry.canonical('custom.token'), 'custom.token');
  assert.equal(registry.has(LLM_TOKEN), false);
  assert.equal(registry.first(LLM_TOKEN), null);
  assert.deepEqual(registry.candidates(LLM_TOKEN), []);
  assert.throws(
    () => registry.resolve(LLM_TOKEN),
    (error: unknown) => errorCode(error) === 'E_AI_PROVIDER_NOT_FOUND',
  );
  const low = { id: 'low' };
  const high = { id: 'high' };
  registry.register(LLM_TOKEN, { id: 'low', kind: 'k', priority: 5, instance: low });
  const entry = registry.register(LLM_TOKEN_ALIAS, {
    id: 'high',
    kind: 'k',
    priority: 10,
    summary: { id: 'high' },
    instance: high,
  });
  assert.equal(entry.token, LLM_TOKEN);
  assert.equal(registry.has(LLM_TOKEN_ALIAS), true);
  assert.equal(registry.first<{ id: string }>(LLM_TOKEN)?.id, 'high');
  assert.deepEqual(registry.candidates(LLM_TOKEN), [
    { id: 'high', kind: 'k', priority: 10 },
    { id: 'low', kind: 'k', priority: 5 },
  ]);
  const resolved = registry.resolve<{ id: string }>(LLM_TOKEN_ALIAS);
  assert.equal(resolved.record.id, 'high');
  assert.equal(resolved.candidates.length, 2);
  assert.throws(
    () => registry.register(LLM_TOKEN, { id: 'low', kind: 'k', priority: 1, instance: {} }),
    (error: unknown) => errorCode(error) === 'E_AI_PROVIDER_DUPLICATE',
  );
  registry.register(LLM_TOKEN, { id: 'same', kind: 'k', priority: 10, instance: {} });
  assert.throws(
    () => registry.resolve(LLM_TOKEN),
    (error: unknown) => errorCode(error) === 'E_AI_PROVIDER_TIE',
  );
});

test('LLM wire translation covers styles, reasoning and optional fields', () => {
  assert.equal(normalizeEffort('minimal'), 'low');
  assert.equal(normalizeEffort('medium'), 'high');
  assert.equal(normalizeEffort('ultra'), 'max');
  assert.throws(
    () => normalizeEffort('extreme'),
    (error: unknown) => errorCode(error) === 'E_AI_BAD_REQUEST',
  );
  const messages = [
    { role: 'system' as const, content: 'rules', name: 'sys' },
    {
      role: 'assistant' as const,
      content: 'prior',
      toolCallId: 'call-1',
      reasoningContent: 'thought',
    },
    { role: 'user' as const, content: 'question' },
  ];
  const deepseekDisabled = toWireBody(
    baseLlmRequest({
      messages,
      reasoningStyle: 'deepseek',
      temperature: 0.2,
      topP: 0.9,
      maxTokens: 256,
      tools: [{ type: 'function' }],
      toolChoice: 'auto',
      responseFormat: 'json',
    }),
    'fallback-model',
  );
  assert.equal(deepseekDisabled.model, 'fallback-model');
  assert.deepEqual(deepseekDisabled.thinking, { type: 'disabled' });
  assert.equal(deepseekDisabled.temperature, 0.2);
  assert.equal(deepseekDisabled.top_p, 0.9);
  assert.equal(deepseekDisabled.max_tokens, 256);
  assert.deepEqual(deepseekDisabled.tools, [{ type: 'function' }]);
  assert.equal(deepseekDisabled.tool_choice, 'auto');
  assert.deepEqual(deepseekDisabled.response_format, { type: 'json' });
  const wireMessages = deepseekDisabled.messages as Record<string, unknown>[];
  assert.equal(wireMessages[0]?.name, 'sys');
  assert.equal(wireMessages[1]?.tool_call_id, 'call-1');
  assert.equal(wireMessages[1]?.reasoning_content, 'thought');
  assert.equal(wireMessages[2]?.reasoning_content, undefined);

  const deepseekEnabled = toWireBody(
    baseLlmRequest({
      model: 'explicit-model',
      reasoningStyle: 'deepseek',
      reasoning: { enabled: true, effort: 'max' },
      temperature: 0.9,
      tools: [],
    }),
    'ignored',
  );
  assert.equal(deepseekEnabled.model, 'explicit-model');
  assert.deepEqual(deepseekEnabled.thinking, { type: 'enabled' });
  assert.equal(deepseekEnabled.reasoning_effort, 'max');
  assert.equal(deepseekEnabled.temperature, undefined);
  assert.equal(deepseekEnabled.tools, undefined);

  const genericEnabled = toWireBody(
    baseLlmRequest({
      reasoningStyle: 'generic',
      reasoning: { enabled: true, effort: 'low' },
      temperature: 0.5,
    }),
    'm',
  );
  assert.equal(genericEnabled.thinking, undefined);
  assert.equal(genericEnabled.reasoning_effort, 'low');
  assert.equal(genericEnabled.temperature, undefined);

  const genericDisabled = toWireBody(
    baseLlmRequest({
      reasoningStyle: 'generic',
      tools: [{ id: 't' }],
    }),
    'm',
  );
  assert.equal(genericDisabled.reasoning_effort, undefined);
  assert.deepEqual(genericDisabled.tools, [{ id: 't' }]);
});

test('fromWireResponse normalizes usage and rejects malformed payloads', () => {
  const valid = fromWireResponse(
    {
      model: 'served-model',
      choices: [{ finish_reason: 'length', message: { content: 'hi', reasoning_content: 'why' } }],
      usage: {
        prompt_tokens: 3,
        completion_tokens: 4,
        total_tokens: 7,
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    },
    'fallback',
  );
  assert.deepEqual(valid, {
    content: 'hi',
    reasoningContent: 'why',
    finishReason: 'length',
    model: 'served-model',
    usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7, reasoningTokens: 2 },
  });
  const minimal = fromWireResponse(
    {
      choices: [{ message: { content: 'ok', reasoning_content: '' } }],
      usage: { prompt_tokens: 2, completion_tokens: 3, reasoning_tokens: 1 },
    },
    'fallback',
  );
  assert.equal(minimal.reasoningContent, null);
  assert.equal(minimal.finishReason, 'stop');
  assert.equal(minimal.model, 'fallback');
  assert.deepEqual(minimal.usage, {
    promptTokens: 2,
    completionTokens: 3,
    totalTokens: 5,
    reasoningTokens: 1,
  });
  const noUsage = fromWireResponse(
    { choices: [{ message: { content: 'x' }, finish_reason: '' }], usage: null },
    'f',
  );
  assert.deepEqual(noUsage.usage, { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  assert.equal(noUsage.finishReason, 'stop');
  const missingUsage = fromWireResponse({ choices: [{ message: { content: 'x' } }] }, 'f');
  assert.equal(missingUsage.usage.totalTokens, 0);
  const badCases: unknown[] = [
    null,
    [],
    { choices: 'nope' },
    { choices: [] },
    { choices: [null] },
    { choices: [{ message: null }] },
    { choices: [{ message: { content: 5 } }] },
    { choices: [{ message: { content: 'x', reasoning_content: 7 } }] },
    { choices: [{ message: { content: 'x' } }], usage: 'bad' },
    { choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: -1 } },
    { choices: [{ message: { content: 'x' } }], usage: { completion_tokens: 1.5 } },
    { choices: [{ message: { content: 'x' } }], usage: { total_tokens: 'x' } },
    {
      choices: [{ message: { content: 'x' } }],
      usage: { completion_tokens_details: 'bad' },
    },
    {
      choices: [{ message: { content: 'x' } }],
      usage: { completion_tokens_details: { reasoning_tokens: -2 } },
    },
  ];
  for (const payload of badCases) {
    assert.throws(
      () => fromWireResponse(payload, 'f'),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
    );
  }
});

test('OpenAI-compatible provider maps wire calls, credentials and failures', async () => {
  let lastAuth: string | undefined;
  let lastBody: Record<string, unknown> = {};
  let mode = 'ok';
  const server = await startServer((request, response, body) => {
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404);
      response.end('missing');
      return;
    }
    lastAuth = request.headers.authorization;
    lastBody = JSON.parse(body) as Record<string, unknown>;
    if (mode === 'ok') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model: 'served',
          choices: [{ finish_reason: 'stop', message: { content: 'answer', reasoning_content: 'trace' } }],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        }),
      );
      return;
    }
    if (mode === 'malformed') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"choices":[]}');
      return;
    }
    if (mode === 'quota') {
      response.writeHead(429, { 'retry-after': '0' });
      response.end('limit');
      return;
    }
    if (mode === 'quota-no-header') {
      response.writeHead(429);
      response.end('limit');
      return;
    }
    if (mode === 'badjson') {
      response.writeHead(200);
      response.end('oops');
      return;
    }
    if (mode === 'timeout') {
      setTimeout(() => {
        response.writeHead(200);
        response.end('{}');
      }, 60);
      return;
    }
    if (mode === 'http500') {
      response.writeHead(500);
      response.end('broken');
      return;
    }
    response.writeHead(400);
    response.end('bad');
  });
  try {
    const provider = new OpenAiCompatibleLlmProvider({
      id: 'ds',
      kind: 'openai-compatible',
      baseUrl: `${server.url}/v1/`,
      model: 'deepseek-flash',
      reasoningStyle: 'deepseek',
      apiKeyRef: 'env://MODEL_KEY',
      headers: { 'x-custom': '1' },
      credentialResolver: (ref) => (ref === 'env://MODEL_KEY' ? 'secret-token' : undefined),
      retry: { timeoutMs: 1000, maxRetries: 1, retryBudgetMs: 1000 },
    });
    assert.deepEqual(provider.capabilities(), ['chat', 'reasoning', 'tools', 'stream', 'json']);
    assert.equal(provider.reasoningStyle, 'deepseek');
    const result = await provider.complete(
      baseLlmRequest({ reasoningStyle: 'deepseek', reasoning: { enabled: true, effort: 'high' } }),
    );
    assert.equal(result.content, 'answer');
    assert.equal(result.reasoningContent, 'trace');
    assert.equal(lastAuth, 'Bearer secret-token');
    assert.equal(lastBody.model, 'deepseek-flash');
    assert.deepEqual(lastBody.thinking, { type: 'enabled' });

    const noKeyProvider = new OpenAiCompatibleLlmProvider({
      id: 'local',
      baseUrl: `${server.url}/v1`,
      model: 'local-model',
      reasoningStyle: 'generic',
      apiKeyRef: null,
      headers: {},
      credentialResolver: () => undefined,
      retry: { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
    });
    assert.equal(noKeyProvider.kind, 'openai-compatible');
    await noKeyProvider.complete(baseLlmRequest());
    assert.equal(lastAuth, undefined);

    const missingCredential = new OpenAiCompatibleLlmProvider({
      id: 'missing',
      baseUrl: `${server.url}/v1`,
      model: 'm',
      reasoningStyle: 'generic',
      apiKeyRef: 'MODEL_KEY',
      headers: {},
      credentialResolver: () => undefined,
      retry: { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
    });
    await assert.rejects(
      () => missingCredential.complete(baseLlmRequest()),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_NOT_CONFIGURED',
    );

    mode = 'malformed';
    await assert.rejects(
      () => noKeyProvider.complete(baseLlmRequest()),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
    );
    mode = 'http500';
    await assert.rejects(
      () => noKeyProvider.complete(baseLlmRequest()),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_HTTP_STATUS',
    );
    mode = 'bad400';
    await assert.rejects(
      () => noKeyProvider.complete(baseLlmRequest()),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_HTTP_STATUS',
    );
    mode = 'quota';
    const quotaProvider = new OpenAiCompatibleLlmProvider({
      id: 'q',
      baseUrl: `${server.url}/v1`,
      model: 'm',
      reasoningStyle: 'generic',
      apiKeyRef: null,
      headers: {},
      credentialResolver: () => undefined,
      retry: { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
    });
    await assert.rejects(
      () => quotaProvider.complete(baseLlmRequest()),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_AI_LLM_QUOTA_EXHAUSTED');
        assert.equal(error.context?.retryAfterSeconds, 0);
        return true;
      },
    );
    mode = 'quota-no-header';
    await assert.rejects(
      () => quotaProvider.complete(baseLlmRequest()),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_AI_LLM_QUOTA_EXHAUSTED');
        assert.equal(error.context?.retryAfterSeconds, undefined);
        return true;
      },
    );
    mode = 'badjson';
    await assert.rejects(
      () => quotaProvider.complete(baseLlmRequest()),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_BAD_RESPONSE',
    );
    mode = 'timeout';
    await assert.rejects(
      () =>
        new OpenAiCompatibleLlmProvider({
          id: 't',
          baseUrl: `${server.url}/v1`,
          model: 'm',
          reasoningStyle: 'generic',
          apiKeyRef: null,
          headers: {},
          credentialResolver: () => undefined,
          retry: { timeoutMs: 5, maxRetries: 0, retryBudgetMs: 1000 },
        }).complete(baseLlmRequest()),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_TIMEOUT',
    );
    const closed = await closedPortUrl();
    await assert.rejects(
      () =>
        new OpenAiCompatibleLlmProvider({
          id: 'c',
          baseUrl: closed,
          model: 'm',
          reasoningStyle: 'generic',
          apiKeyRef: null,
          headers: {},
          credentialResolver: () => undefined,
          retry: { timeoutMs: 500, maxRetries: 0, retryBudgetMs: 1000 },
        }).complete(baseLlmRequest()),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_TRANSPORT',
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await assert.rejects(
      () => noKeyProvider.complete(baseLlmRequest({ tools: [circular] })),
      (error: unknown) => errorCode(error) === 'E_AI_LLM_TRANSPORT',
    );
    const badJsonProvider = new OpenAiCompatibleLlmProvider({
      id: 'badjson',
      baseUrl: `${server.url}/v1`,
      model: 'm',
      reasoningStyle: 'generic',
      apiKeyRef: null,
      headers: {},
      credentialResolver: () => undefined,
      retry: { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
    });
    mode = 'ok';
    await badJsonProvider.complete(baseLlmRequest());
  } finally {
    await server.close();
  }
});

test('local hash embeddings are deterministic, normalized and handle empty text', async () => {
  assert.deepEqual(l2Normalize([0, 0]), [0, 0]);
  const local = new LocalHashEmbeddingProvider({ id: 'hash', dimensions: 16 });
  assert.equal(local.kind, 'local-hash');
  assert.equal(local.model, null);
  const first = await local.embed(['alpha beta gamma delta epsilon zeta eta theta']);
  assert.equal(first.vectors.length, 1);
  assert.equal(first.vectors[0]?.length, 16);
  assert.equal(first.model, 'hash');
  assert.equal(first.dimensions, 16);
  assert.equal(first.tokens, 8);
  const norm = Math.sqrt((first.vectors[0] ?? []).reduce((sum, value) => sum + value * value, 0));
  assert.ok(Math.abs(norm - 1) < 1e-9);
  const repeat = await local.embed(['alpha beta gamma delta epsilon zeta eta theta']);
  assert.deepEqual(repeat.vectors, first.vectors);
  const named = new LocalHashEmbeddingProvider({
    id: 'named',
    model: 'named-model',
    dimensions: 8,
  });
  const empty = await named.embed(['!!!']);
  assert.equal(empty.model, 'named-model');
  assert.equal(empty.tokens, 0);
  assert.deepEqual(empty.vectors, [[0, 0, 0, 0, 0, 0, 0, 0]]);
  const signs = await local.embed(['a b c d e f g h i j k l m n o p']);
  assert.ok((signs.vectors[0] ?? []).some((value) => value > 0));
  assert.ok((signs.vectors[0] ?? []).some((value) => value < 0));
});

test('embedding response parsing enforces shape, indices and dimensions', () => {
  const parsed = parseEmbeddingResponse(
    {
      model: 'm2',
      data: [
        { index: 1, embedding: [0.5, 0.5] },
        { index: 0, embedding: [1, 0] },
      ],
      usage: { total_tokens: 9 },
    },
    'fallback',
    null,
    2,
  );
  assert.deepEqual(parsed.vectors, [[1, 0], [0.5, 0.5]]);
  assert.equal(parsed.model, 'm2');
  assert.equal(parsed.dimensions, 2);
  assert.equal(parsed.tokens, 9);
  const viaPrompt = parseEmbeddingResponse(
    { data: [{ index: 0, embedding: [1, 0] }], model: '', usage: { prompt_tokens: 4 } },
    'fallback',
    2,
    1,
  );
  assert.equal(viaPrompt.model, 'fallback');
  assert.equal(viaPrompt.tokens, 4);
  const emptyUsage = parseEmbeddingResponse(
    { data: [{ index: 0, embedding: [1, 0] }], usage: {} },
    'fallback',
    2,
    1,
  );
  assert.equal(emptyUsage.tokens, 0);
  const empty = parseEmbeddingResponse({ data: [] }, 'fallback', null, 0);
  assert.equal(empty.dimensions, 0);
  const noUsage = parseEmbeddingResponse(
    { data: [{ index: 0, embedding: [1, 0] }] },
    'fallback',
    2,
    1,
  );
  assert.equal(noUsage.tokens, 0);
  assert.throws(
    () =>
      parseEmbeddingResponse(
        { data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [1] }] },
        'fallback',
        null,
        2,
      ),
    (error: unknown) => errorCode(error) === 'E_AI_DIMENSION_MISMATCH',
  );
  const badCases: unknown[] = [
    null,
    {},
    { data: [{ index: 0, embedding: [1] }] },
    { data: [{ index: 0, embedding: [1] }, null] },
    { data: [{ index: 2, embedding: [1] }, { index: 0, embedding: [1] }] },
    { data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }] },
    { data: [{ index: -1, embedding: [1] }, { index: 1, embedding: [1] }] },
    { data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [] }] },
    { data: [{ index: 0, embedding: null }, { index: 1, embedding: [1] }] },
    { data: [{ index: 0, embedding: ['x'] }, { index: 1, embedding: [1] }] },
    { data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [1] }], model: 7 },
    { data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [1] }], usage: 'x' },
    { data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [1] }], usage: { total_tokens: -1 } },
    { data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [1] }], usage: { prompt_tokens: 1.5 } },
  ];
  for (const payload of badCases) {
    assert.throws(
      () => parseEmbeddingResponse(payload, 'fallback', null, 2),
      (error: unknown) => errorCode(error) === 'E_AI_EMBEDDING_BAD_RESPONSE',
    );
  }
  assert.throws(
    () =>
      parseEmbeddingResponse(
        { data: [{ index: 0, embedding: [1, 2] }] },
        'fallback',
        3,
        1,
      ),
    (error: unknown) => errorCode(error) === 'E_AI_DIMENSION_MISMATCH',
  );
});

test('HTTP embedding provider maps credentials, batching payloads and failures', async () => {
  let auth: string | undefined;
  let payload: Record<string, unknown> = {};
  let mode = 'ok';
  const server = await startServer((request, response, body) => {
    if (request.url !== '/v1/embeddings') {
      response.writeHead(404);
      response.end('missing');
      return;
    }
    auth = request.headers.authorization;
    payload = JSON.parse(body) as Record<string, unknown>;
    if (mode === 'ok') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model: 'embed-served',
          data: [
            { index: 1, embedding: [0, 1, 0] },
            { index: 0, embedding: [1, 0, 0] },
          ],
          usage: { total_tokens: 6 },
        }),
      );
      return;
    }
    if (mode === 'drop') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"data":[]}');
      return;
    }
    if (mode === 'quota') {
      response.writeHead(429, { 'retry-after': '0' });
      response.end('slow');
      return;
    }
    if (mode === 'quota-no-header') {
      response.writeHead(429);
      response.end('slow');
      return;
    }
    if (mode === 'timeout') {
      setTimeout(() => {
        response.writeHead(200);
        response.end('{}');
      }, 60);
      return;
    }
    if (mode === 'badjson') {
      response.writeHead(200);
      response.end('oops');
      return;
    }
    if (mode === 'fail') {
      response.writeHead(500);
      response.end('bad');
      return;
    }
    response.writeHead(403);
    response.end('denied');
  });
  try {
    const provider = new HttpEmbeddingProvider({
      id: 'emb',
      baseUrl: `${server.url}/v1/`,
      model: 'embed-1',
      apiKeyRef: 'EMBED_KEY',
      dimensions: null,
      credentialResolver: () => 'embed-secret',
      retry: { timeoutMs: 1000, maxRetries: 1, retryBudgetMs: 1000 },
    });
    const result = await provider.embed(['one', 'two']);
    assert.deepEqual(provider.capabilities(), ['embed']);
    assert.equal(auth, 'Bearer embed-secret');
    assert.deepEqual(payload, { model: 'embed-1', input: ['one', 'two'] });
    assert.deepEqual(result.vectors, [[1, 0, 0], [0, 1, 0]]);
    assert.equal(result.model, 'embed-served');
    assert.equal(result.dimensions, 3);
    assert.equal(result.tokens, 6);
    assert.equal(provider.dimensions, null);

    const noKey = new HttpEmbeddingProvider({
      id: 'emb2',
      kind: 'http',
      baseUrl: `${server.url}/v1`,
      model: 'embed-2',
      apiKeyRef: null,
      dimensions: 3,
      credentialResolver: () => undefined,
      retry: { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
    });
    await noKey.embed(['one', 'two']);
    assert.equal(auth, undefined);
    const missing = new HttpEmbeddingProvider({
      id: 'emb3',
      baseUrl: `${server.url}/v1`,
      model: 'embed-2',
      apiKeyRef: 'MISSING',
      dimensions: 3,
      credentialResolver: () => undefined,
      retry: { timeoutMs: 1000, maxRetries: 0, retryBudgetMs: 1000 },
    });
    await assert.rejects(
      () => missing.embed(['one']),
      (error: unknown) => errorCode(error) === 'E_AI_EMBEDDING_NOT_CONFIGURED',
    );
    mode = 'drop';
    await assert.rejects(
      () => noKey.embed(['one', 'two']),
      (error: unknown) => errorCode(error) === 'E_AI_EMBEDDING_BAD_RESPONSE',
    );
    mode = 'quota';
    await assert.rejects(
      () => noKey.embed(['one', 'two']),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_AI_EMBEDDING_QUOTA_EXHAUSTED');
        assert.equal(error.context?.retryAfterSeconds, 0);
        return true;
      },
    );
    mode = 'quota-no-header';
    await assert.rejects(
      () => noKey.embed(['one', 'two']),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_AI_EMBEDDING_QUOTA_EXHAUSTED');
        assert.equal(error.context?.retryAfterSeconds, undefined);
        return true;
      },
    );
    mode = 'timeout';
    await assert.rejects(
      () =>
        new HttpEmbeddingProvider({
          id: 't',
          baseUrl: `${server.url}/v1`,
          model: 'embed-2',
          apiKeyRef: null,
          dimensions: 3,
          credentialResolver: () => undefined,
          retry: { timeoutMs: 5, maxRetries: 0, retryBudgetMs: 1000 },
        }).embed(['one']),
      (error: unknown) => errorCode(error) === 'E_AI_EMBEDDING_TIMEOUT',
    );
    mode = 'badjson';
    await assert.rejects(
      () => noKey.embed(['one', 'two']),
      (error: unknown) => errorCode(error) === 'E_AI_EMBEDDING_BAD_RESPONSE',
    );
    mode = 'fail';
    await assert.rejects(
      () => noKey.embed(['one', 'two']),
      (error: unknown) => errorCode(error) === 'E_AI_EMBEDDING_HTTP_STATUS',
    );
    mode = 'forbidden';
    await assert.rejects(
      () => noKey.embed(['one', 'two']),
      (error: unknown) => errorCode(error) === 'E_AI_EMBEDDING_HTTP_STATUS',
    );
    const closed = await closedPortUrl();
    await assert.rejects(
      () =>
        new HttpEmbeddingProvider({
          id: 'c',
          baseUrl: closed,
          model: 'embed-2',
          apiKeyRef: null,
          dimensions: 3,
          credentialResolver: () => undefined,
          retry: { timeoutMs: 500, maxRetries: 0, retryBudgetMs: 1000 },
        }).embed(['one']),
      (error: unknown) => errorCode(error) === 'E_AI_EMBEDDING_TRANSPORT',
    );
    await assert.rejects(
      () =>
        noKey.embed([{ toJSON(): never { throw new Error('serialize'); } } as unknown as string]),
      (error: unknown) => errorCode(error) === 'E_AI_EMBEDDING_TRANSPORT',
    );
  } finally {
    await server.close();
  }
});

test('embedding cache tracks hits, saved tokens, LRU eviction and tenant isolation', () => {
  const cache = new EmbeddingCache(2);
  const entry = { vector: [1, 0], dimensions: 2, tokens: 5 };
  assert.equal(cache.get('acme', 'm', 2, 'a'), null);
  cache.set('acme', 'm', 2, 'a', entry);
  cache.set('acme', 'm', 2, 'a', entry);
  assert.equal(cache.get('acme', 'm', 2, 'a')?.dimensions, 2);
  assert.equal(cache.get('globex', 'm', 2, 'a'), null);
  cache.set('globex', 'm', 2, 'a', entry);
  cache.set('acme', 'm', 2, 'b', entry);
  assert.equal(cache.get('globex', 'm', 2, 'a')?.dimensions, 2);
  const acme = cache.snapshot('acme');
  assert.deepEqual(acme, {
    enabled: true,
    scope: 'tenant',
    maxEntries: 2,
    entries: 1,
    hits: 1,
    misses: 1,
    savedTokens: 5,
  });
  const globex = cache.snapshot('globex');
  assert.equal(globex.entries, 1);
  assert.equal(globex.misses, 1);
  assert.equal(globex.hits, 1);
  assert.equal(globex.savedTokens, 5);
  cache.set('globex', 'm', 2, 'a', entry);
  cache.set('globex', 'm', 2, 'b', entry);
  assert.equal(cache.snapshot('acme').entries, 0);
  assert.equal(cache.snapshot('globex').entries, 2);
});

test('usage ledger enforces tenant and run budgets and prices tokens', () => {
  const config = parseUserConfig({
    dataDir: '/tmp/novadb-ai-ledger',
    ai: {
      budget: {
        enabled: true,
        maxTokensPerTenant: 10,
        maxTokensPerRun: 5,
        promptPerMillionCny: 1.5,
        completionPerMillionCny: 4,
        embeddingPerMillionCny: 0.5,
      },
    },
  });
  const ledger = new AiUsageLedger(config.ai.budget);
  ledger.check('acme', undefined);
  ledger.recordLlm('acme', 'run-1', {
    promptTokens: 2,
    completionTokens: 4,
    totalTokens: 6,
  });
  const afterLlm = ledger.snapshot('acme');
  assert.equal(afterLlm.llm.calls, 1);
  assert.equal(afterLlm.llm.costMicros, 19);
  assert.equal(afterLlm.budget.remainingTokens, 4);
  assert.equal(afterLlm.budget.exhausted, false);
  assert.deepEqual(afterLlm.budget.runs, [{ runId: 'run-1', tokens: 6 }]);
  assert.throws(
    () => ledger.check('acme', 'run-1'),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_AI_BUDGET_EXCEEDED');
      assert.equal(error.context?.scope, 'run');
      assert.equal(error.context?.runId, 'run-1');
      return true;
    },
  );
  ledger.check('acme', 'run-2');
  ledger.recordLlm('acme', 'run-1', {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  });
  assert.deepEqual(ledger.snapshot('acme').budget.runs, [{ runId: 'run-1', tokens: 6 }]);
  ledger.check('other', 'run-1');
  ledger.recordEmbedding('acme', 4);
  ledger.recordEmbeddingCacheHit('acme', 3);
  const complete = ledger.snapshot('acme');
  assert.equal(complete.embedding.requests, 1);
  assert.equal(complete.embedding.tokens, 4);
  assert.equal(complete.embedding.cachedRequests, 1);
  assert.equal(complete.embedding.cachedTokensSaved, 3);
  assert.equal(complete.embedding.costMicros, 2);
  assert.equal(complete.budget.usedTokens, 10);
  assert.equal(complete.budget.costMicros, 21);
  assert.equal(complete.budget.costCny, 0.000021);
  assert.equal(complete.budget.remainingTokens, 0);
  assert.equal(complete.budget.exhausted, true);
  assert.throws(
    () => ledger.check('acme', undefined),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_AI_BUDGET_EXCEEDED');
      assert.equal(error.context?.scope, 'tenant');
      return true;
    },
  );

  const runOnly = parseUserConfig({
    dataDir: '/tmp/novadb-ai-ledger-run',
    ai: {
      budget: {
        enabled: true,
        maxTokensPerTenant: 0,
        maxTokensPerRun: 5,
      },
    },
  });
  const runLedger = new AiUsageLedger(runOnly.ai.budget);
  runLedger.recordLlm('acme', 'r1', {
    promptTokens: 1,
    completionTokens: 4,
    totalTokens: 5,
  });
  assert.equal(runLedger.snapshot('acme').budget.remainingTokens, null);
  assert.equal(runLedger.snapshot('acme').budget.exhausted, false);
  runLedger.check('acme', undefined);
  runLedger.check('acme', 'r2');
  assert.throws(
    () => runLedger.check('acme', 'r1'),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.context?.scope, 'run');
      assert.equal(error.context?.runId, 'r1');
      return true;
    },
  );

  const disabled = new AiUsageLedger(
    parseUserConfig({ dataDir: '/tmp/novadb-ai-ledger-off' }).ai.budget,
  );
  disabled.recordLlm('a', undefined, { promptTokens: 1, completionTokens: 1, totalTokens: 2 });
  disabled.check('a', 'r');
  const snapshot = disabled.snapshot('a');
  assert.equal(snapshot.budget.enabled, false);
  assert.equal(snapshot.budget.costMicros, 0);
  assert.deepEqual(snapshot.budget.runs, []);
});
