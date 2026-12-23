import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { NovaError } from '../src/errors.ts';
import { createAiPlane, type AiPlaneOptions } from '@agentix-e/novadb-extension-ai';
import type { LlmCompletion, LlmProvider, NormalizedLlmRequest } from '@agentix-e/novadb-extension-ai';
import type { EmbeddingCompletion, EmbeddingProvider } from '@agentix-e/novadb-extension-ai';
import { EMBEDDING_TOKEN, LLM_TOKEN } from '@agentix-e/novadb-extension-ai';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
  text: string;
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
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-http-'));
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
    dir,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, headers: response.headers, json, text };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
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

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  const body = asRecord(result.json);
  assert.equal(body.code, code);
  assert.equal(body.engineWriteDelta, 0);
  return body;
}

function completion(overrides: Partial<LlmCompletion> = {}): LlmCompletion {
  return {
    content: 'ok',
    reasoningContent: null,
    finishReason: 'stop',
    model: 'served-model',
    usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 },
    ...overrides,
  };
}

function fakeLlmProvider(options: {
  readonly id?: string;
  readonly model?: string | null;
  readonly reasoningStyle?: 'generic' | 'deepseek';
  readonly capabilities?: readonly string[];
  readonly complete: (request: NormalizedLlmRequest) => LlmCompletion | Promise<LlmCompletion>;
}): LlmProvider {
  const provider: LlmProvider = {
    id: options.id ?? 'fake-llm',
    kind: 'fake',
    model: options.model === undefined ? 'fake-model' : options.model,
    capabilities: () => options.capabilities ?? ['chat', 'reasoning'],
    complete: async (request) => options.complete(request),
  };
  if (options.reasoningStyle !== undefined) {
    return { ...provider, reasoningStyle: options.reasoningStyle };
  }
  return provider;
}

function fakeEmbeddingProvider(options: {
  readonly id?: string;
  readonly model?: string | null;
  readonly dimensions?: number | null;
  readonly capabilities?: readonly string[];
  readonly embed: (texts: readonly string[]) => EmbeddingCompletion | Promise<EmbeddingCompletion>;
}): EmbeddingProvider {
  return {
    id: options.id ?? 'fake-embed',
    kind: 'fake',
    model: options.model === undefined ? 'fake-embed-model' : options.model,
    dimensions: options.dimensions === undefined ? null : options.dimensions,
    capabilities: () => options.capabilities ?? ['embed'],
    embed: async (texts) => options.embed(texts),
  };
}

function embeddingCompletion(overrides: Partial<EmbeddingCompletion> = {}): EmbeddingCompletion {
  return {
    vectors: [[0.5, 0.5]],
    model: 'served-embed',
    dimensions: 2,
    tokens: 2,
    ...overrides,
  };
}

test('AI HTTP admin plane exposes capabilities, validates registrations and orders providers', async () => {
  const ts = await start();
  try {
    const caps = resultsOf(await call(ts.base, 'GET', '/capabilities'));
    assert.ok((caps.capabilities as string[]).includes('ai'));

    const llmCaps = resultsOf(await call(ts.base, 'GET', '/admin/llm/capabilities'));
    assert.deepEqual(llmCaps, {
      enabled: true,
      configured: false,
      provider: 'openai-compatible',
      token: LLM_TOKEN,
      alias: 'novadb.llm.provider',
      model: null,
      reasoningStyle: 'generic',
      priority: 0,
      capabilities: [],
      candidates: [],
      routing: { enabled: false, strongModel: null, weakModel: null },
      budget: { enabled: false, maxTokensPerTenant: 0, maxTokensPerRun: 0 },
    });

    const embeddingCaps = resultsOf(
      await call(ts.base, 'GET', '/admin/embedding/capabilities'),
    );
    assert.deepEqual(embeddingCaps, {
      enabled: false,
      configured: false,
      provider: 'noop',
      token: EMBEDDING_TOKEN,
      alias: 'novadb.embedding.provider',
      model: null,
      dimensions: null,
      batchSize: 64,
      maxPending: 1024,
      priority: 0,
      capabilities: [],
      candidates: [],
      cache: { enabled: true, scope: 'tenant', maxEntries: 1024, entries: 0 },
    });

    assertProblem(
      await call(ts.base, 'POST', '/admin/llm/resolve'),
      404,
      'E_AI_PROVIDER_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/admin/embedding/resolve', {}),
      404,
      'E_AI_PROVIDER_NOT_FOUND',
    );

    const invalidLlmRegistrations: readonly unknown[] = [
      undefined,
      7,
      [],
      {},
      { extra: 1 },
      { id: '-bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' },
      { id: 'x'.repeat(65), baseUrl: 'http://127.0.0.1:9/v1', model: 'm' },
      { id: 'bad', kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' },
      { id: 'bad', baseUrl: 'ftp://127.0.0.1/v1', model: 'm' },
      { id: 'bad', baseUrl: 'not a url', model: 'm' },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: '' },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', reasoningStyle: 'o1' },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', timeoutMs: 0 },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', timeoutMs: 600001 },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', timeoutMs: 1.5 },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', headers: 'x' },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', headers: { 'Bad Header': 'v' } },
      {
        id: 'bad',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'm',
        headers: { Authorization: 'Bearer x' },
      },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', headers: { 'x-a': 7 } },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', headers: { 'x-a': '' } },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', headers: { 'x-a': 'a\nb' } },
      {
        id: 'bad',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'm',
        headers: { 'x-a': 'x'.repeat(4097) },
      },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', apiKeyRef: 'BAD-REF!' },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', apiKeyRef: 7 },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', priority: 10001 },
      { id: 'bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', priority: 1.5 },
    ];
    for (const body of invalidLlmRegistrations) {
      assertProblem(
        await call(ts.base, 'POST', '/admin/llm/providers', body),
        422,
        'E_AI_BAD_REQUEST',
      );
    }

    const minimalLlm = resultsOf(
      await call(ts.base, 'POST', '/admin/llm/providers', {
        id: 'p-min',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'm1',
      }),
    );
    assert.deepEqual(minimalLlm.provider, {
      id: 'p-min',
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'm1',
      reasoningStyle: 'generic',
      timeoutMs: 30000,
      priority: 0,
    });
    const fullLlm = resultsOf(
      await call(ts.base, 'POST', '/admin/llm/providers', {
        id: 'p-full',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKeyRef: 'env://LLM_KEY',
        model: 'm2',
        reasoningStyle: 'deepseek',
        timeoutMs: 1234,
        headers: { 'X-Trace': 'on' },
        priority: 50,
      }),
    );
    assert.deepEqual(fullLlm.provider, {
      id: 'p-full',
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'm2',
      reasoningStyle: 'deepseek',
      timeoutMs: 1234,
      priority: 50,
    });

    let resolvedLlm = resultsOf(await call(ts.base, 'POST', '/admin/llm/resolve'));
    assert.deepEqual(resolvedLlm, {
      token: LLM_TOKEN,
      selected: 'p-full',
      priority: 50,
      candidates: [
        { id: 'p-full', kind: 'openai-compatible', priority: 50 },
        { id: 'p-min', kind: 'openai-compatible', priority: 0 },
      ],
    });
    resolvedLlm = resultsOf(
      await call(ts.base, 'POST', '/admin/llm/resolve', { token: 'novadb.llm.provider' }),
    );
    assert.equal(resolvedLlm.token, LLM_TOKEN);
    assert.equal(resolvedLlm.selected, 'p-full');
    resolvedLlm = resultsOf(await call(ts.base, 'POST', '/admin/llm/resolve', {}));
    assert.equal(resolvedLlm.selected, 'p-full');
    for (const body of [null, 7, [], { extra: 1 }, { token: '' }, { token: 7 }]) {
      assertProblem(await call(ts.base, 'POST', '/admin/llm/resolve', body), 422, 'E_AI_BAD_REQUEST');
    }
    assertProblem(
      await call(ts.base, 'POST', '/admin/llm/resolve', { token: 'novadb.ai.missing' }),
      404,
      'E_AI_PROVIDER_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/admin/llm/providers', {
        id: 'p-min',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'dup',
      }),
      409,
      'E_AI_PROVIDER_DUPLICATE',
    );
    resultsOf(
      await call(ts.base, 'POST', '/admin/llm/providers', {
        id: 'p-tie',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'm3',
        priority: 50,
      }),
    );
    const tie = assertProblem(
      await call(ts.base, 'POST', '/admin/llm/resolve'),
      409,
      'E_AI_PROVIDER_TIE',
    );
    assert.equal(asRecord(tie.context).token, LLM_TOKEN);
    resultsOf(
      await call(ts.base, 'POST', '/admin/llm/providers', {
        id: 'p-top',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'm4',
        priority: 60,
      }),
    );
    const topCaps = resultsOf(await call(ts.base, 'GET', '/admin/llm/capabilities'));
    assert.equal(topCaps.configured, true);
    assert.deepEqual(topCaps.capabilities, ['chat', 'reasoning', 'tools', 'stream', 'json']);
    assert.equal((topCaps.candidates as unknown[]).length, 4);

    const invalidEmbeddingRegistrations: readonly unknown[] = [
      undefined,
      7,
      [],
      { extra: 1 },
      { id: '-bad', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' },
      { id: 'bad', kind: 'bogus', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' },
      { id: 'bad', kind: 'http', model: 'm' },
      { id: 'bad', kind: 'http', baseUrl: 'ftp://x', model: 'm' },
      { id: 'bad', kind: 'http', baseUrl: 'http://127.0.0.1:9/v1' },
      { id: 'bad', kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', apiKeyRef: 'BAD!' },
      { id: 'bad', kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', dimensions: 0 },
      { id: 'bad', kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', dimensions: 1.5 },
      { id: 'bad', kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', dimensions: '3' },
      { id: 'bad', kind: 'local-hash', baseUrl: null, apiKeyRef: 'K', dimensions: 0 },
      { id: 'bad', kind: 'local-hash', baseUrl: 'http://127.0.0.1:9/v1', dimensions: 2 },
      { id: 'bad', kind: 'local-hash', apiKeyRef: 'KEY', dimensions: 2 },
      { id: 'bad', kind: 'local-hash', dimensions: 0 },
      { id: 'bad', kind: 'local-hash', dimensions: 1.5 },
      { id: 'bad', kind: 'local-hash', model: '' },
      { id: 'bad', kind: 'local-hash', model: 7 },
      { id: 'bad', kind: 'local-hash', priority: 10001 },
    ];
    for (const body of invalidEmbeddingRegistrations) {
      assertProblem(
        await call(ts.base, 'POST', '/admin/embedding/providers', body),
        422,
        'E_AI_BAD_REQUEST',
      );
    }

    const localOne = resultsOf(
      await call(ts.base, 'POST', '/admin/embedding/providers', { id: 'lh-1', kind: 'local-hash' }),
    );
    assert.deepEqual(localOne.provider, {
      id: 'lh-1',
      kind: 'local-hash',
      model: null,
      dimensions: 384,
      priority: 0,
    });
    const localTwo = resultsOf(
      await call(ts.base, 'POST', '/admin/embedding/providers', {
        id: 'lh-2',
        kind: 'local-hash',
        model: 'hash-m',
        dimensions: 12,
        priority: 5,
      }),
    );
    assert.deepEqual(localTwo.provider, {
      id: 'lh-2',
      kind: 'local-hash',
      model: 'hash-m',
      dimensions: 12,
      priority: 5,
    });
    const httpOne = resultsOf(
      await call(ts.base, 'POST', '/admin/embedding/providers', {
        id: 'http-1',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'emb-1',
      }),
    );
    assert.deepEqual(httpOne.provider, {
      id: 'http-1',
      kind: 'http',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'emb-1',
      dimensions: null,
      priority: 0,
    });
    const httpTwo = resultsOf(
      await call(ts.base, 'POST', '/admin/embedding/providers', {
        id: 'http-2',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'emb-2',
        apiKeyRef: 'KEY',
        dimensions: 3,
        priority: -2,
      }),
    );
    assert.equal(asRecord(httpTwo.provider).dimensions, 3);
    let resolvedEmbedding = resultsOf(
      await call(ts.base, 'POST', '/admin/embedding/resolve', {}),
    );
    assert.deepEqual(resolvedEmbedding, {
      token: EMBEDDING_TOKEN,
      selected: 'lh-2',
      priority: 5,
      candidates: [
        { id: 'lh-2', kind: 'local-hash', priority: 5 },
        { id: 'lh-1', kind: 'local-hash', priority: 0 },
        { id: 'http-1', kind: 'http', priority: 0 },
        { id: 'http-2', kind: 'http', priority: -2 },
      ],
    });
    resolvedEmbedding = resultsOf(
      await call(ts.base, 'POST', '/admin/embedding/resolve', {
        token: 'novadb.embedding.provider',
      }),
    );
    assert.equal(resolvedEmbedding.token, EMBEDDING_TOKEN);
    assert.equal(resolvedEmbedding.selected, 'lh-2');
    for (const body of [null, 7, [], { extra: 1 }, { token: '' }, { token: 7 }]) {
      assertProblem(
        await call(ts.base, 'POST', '/admin/embedding/resolve', body),
        422,
        'E_AI_BAD_REQUEST',
      );
    }
    assertProblem(
      await call(ts.base, 'POST', '/admin/embedding/providers', {
        id: 'lh-1',
        kind: 'local-hash',
      }),
      409,
      'E_AI_PROVIDER_DUPLICATE',
    );
    assertProblem(
      await call(ts.base, 'POST', '/admin/embedding/providers', {
        id: 'http-1',
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'dup',
      }),
      409,
      'E_AI_PROVIDER_DUPLICATE',
    );
    const embeddingCapabilities = resultsOf(
      await call(ts.base, 'GET', '/admin/embedding/capabilities'),
    );
    assert.equal(embeddingCapabilities.configured, true);
    assert.deepEqual(embeddingCapabilities.capabilities, ['embed']);
    assert.equal((embeddingCapabilities.candidates as unknown[]).length, 4);
  } finally {
    await ts.close();
  }
});

test('AI HTTP chat requires configuration, rejects malformed requests and exposes admin state', async () => {
  const plain = await start();
  try {
    assertProblem(
      await call(plain.base, 'POST', '/llm/chat', { messages: [{ role: 'user', content: 'hi' }] }),
      503,
      'E_AI_LLM_NOT_CONFIGURED',
    );
    assertProblem(
      await call(plain.base, 'POST', '/embedding/embed', { input: 'hi' }),
      503,
      'E_AI_EMBEDDING_NOT_CONFIGURED',
    );
  } finally {
    await plain.close();
  }

  const disabled = await start({ llm: { enabled: false }, embedding: { enabled: false } });
  try {
    const caps = resultsOf(await call(disabled.base, 'GET', '/admin/llm/capabilities'));
    assert.equal(caps.enabled, false);
    assert.equal(caps.configured, false);
    const embeddingCaps = resultsOf(
      await call(disabled.base, 'GET', '/admin/embedding/capabilities'),
    );
    assert.equal(embeddingCaps.enabled, false);
    assert.equal(embeddingCaps.configured, false);
  } finally {
    await disabled.close();
  }

  let calls = 0;
  const provider = fakeLlmProvider({
    id: 'inj-llm',
    model: 'inj-model',
    capabilities: ['chat'],
    complete: () => {
      calls += 1;
      return completion();
    },
  });
  const ts = await start({}, { llmProvider: provider });
  try {
    const caps = resultsOf(await call(ts.base, 'GET', '/admin/llm/capabilities'));
    assert.equal(caps.configured, true);
    assert.equal(caps.enabled, true);
    assert.deepEqual(caps.capabilities, ['chat']);
    assert.equal(caps.reasoningStyle, 'generic');
    assert.deepEqual(caps.candidates, [{ id: 'inj-llm', kind: 'fake', priority: 0 }]);

    assertProblem(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        tier: 'strong',
      }),
      422,
      'E_AI_BAD_REQUEST',
    );
    assertProblem(
      await call(ts.base, 'POST', '/llm/chat?debug=1', {
        messages: [{ role: 'user', content: 'hi' }],
      }),
      400,
      'E_VALIDATION_FAILED',
    );

    const baseMessage = [{ role: 'user', content: 'hi' }];
    const invalidBodies: readonly unknown[] = [
      undefined,
      7,
      [],
      {},
      { messages: 'x' },
      { messages: [] },
      { messages: [7] },
      { messages: [{ role: 'bot', content: 'x' }] },
      { messages: [{ role: 'user' }] },
      { messages: [{ role: 'user', content: 7 }] },
      { messages: [{ role: 'user', content: 'x', extra: 1 }] },
      { messages: [{ role: 'user', content: 'x', name: '' }] },
      { messages: [{ role: 'user', content: 'x', name: 7 }] },
      { messages: [{ role: 'user', content: 'x', toolCallId: '' }] },
      { messages: [{ role: 'user', content: 'x', reasoningContent: 7 }] },
      { messages: baseMessage, extra: 1 },
      { messages: baseMessage, model: '' },
      { messages: baseMessage, model: 7 },
      { messages: baseMessage, tier: 'mid' },
      { messages: baseMessage, temperature: 3 },
      { messages: baseMessage, temperature: 'hot' },
      { messages: baseMessage, topP: -0.1 },
      { messages: baseMessage, maxTokens: 0 },
      { messages: baseMessage, maxTokens: 1.5 },
      { messages: baseMessage, reasoning: 'x' },
      { messages: baseMessage, reasoning: { extra: 1 } },
      { messages: baseMessage, reasoning: { enabled: 'yes' } },
      { messages: baseMessage, reasoning: { effort: 7 } },
      { messages: baseMessage, reasoning: { effort: 'bogus' } },
      { messages: baseMessage, tools: 'x' },
      { messages: baseMessage, tools: [7] },
      { messages: baseMessage, toolChoice: 7 },
      { messages: baseMessage, responseFormat: 'xml' },
      { messages: baseMessage, runId: '' },
    ];
    for (const body of invalidBodies) {
      assertProblem(await call(ts.base, 'POST', '/llm/chat', body), 422, 'E_AI_BAD_REQUEST');
    }
    assert.equal(calls, 0);

    const ok = await call(ts.base, 'POST', '/llm/chat', { messages: baseMessage });
    assert.deepEqual(resultsOf(ok), {
      content: 'ok',
      reasoningContent: null,
      finishReason: 'stop',
      model: 'served-model',
      usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 },
    });
    assert.equal(calls, 1);
  } finally {
    await ts.close();
  }
});

test('AI HTTP chat applies routing tiers, maps provider failures and validates completions', async () => {
  const requests: NormalizedLlmRequest[] = [];
  let mode: 'ok' | 'generic' | 'nova' | 'raw' = 'ok';
  let rawCompletion: unknown = null;
  const provider = fakeLlmProvider({
    id: 'routed',
    model: 'provider-model',
    reasoningStyle: 'generic',
    complete: (request) => {
      requests.push(request);
      if (mode === 'generic') return Promise.reject(new Error('socket closed'));
      if (mode === 'nova') {
        return Promise.reject(new NovaError('E_AI_LLM_TIMEOUT', 'upstream timeout', { attempts: 2 }));
      }
      if (mode === 'raw') return rawCompletion as LlmCompletion;
      return completion();
    },
  });
  const ts = await start(
    {
      llm: { provider: 'x-fake', model: 'cfg-model', priority: 4, reasoningStyle: 'deepseek' },
      ai: {
        routing: {
          enabled: true,
          strongModel: 'strong-m',
          weakModel: 'weak-m',
          strongReasoningStyle: 'deepseek',
          weakReasoningStyle: null,
        },
      },
    },
    { llmProvider: provider },
  );
  try {
    const strong = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        tier: 'strong',
      }),
    );
    assert.equal(strong.content, 'ok');
    assert.equal(requests[0]?.model, 'strong-m');
    assert.equal(requests[0]?.reasoningStyle, 'deepseek');
    assert.deepEqual(requests[0]?.reasoning, { enabled: false, effort: 'high' });

    resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        tier: 'weak',
      }),
    );
    assert.equal(requests[1]?.model, 'weak-m');
    assert.equal(requests[1]?.reasoningStyle, 'generic');

    resultsOf(
      await call(ts.base, 'POST', '/llm/chat', { messages: [{ role: 'user', content: 'hi' }] }),
    );
    assert.equal(requests[2]?.model, 'weak-m');
    assert.equal(requests[2]?.reasoningStyle, 'generic');

    resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: { enabled: true, effort: 'ultra' },
      }),
    );
    assert.equal(requests[3]?.model, 'strong-m');
    assert.equal(requests[3]?.reasoningStyle, 'deepseek');
    assert.deepEqual(requests[3]?.reasoning, { enabled: true, effort: 'max' });

    resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [
          { role: 'system', content: 'rules' },
          { role: 'assistant', content: 'prev', name: 'bot', reasoningContent: 'thought' },
          { role: 'tool', content: 'out', toolCallId: 'call-1' },
        ],
        model: 'explicit-model',
        temperature: 0.2,
        topP: 0.9,
        maxTokens: 64,
        reasoning: { enabled: true, effort: 'medium' },
        tools: [{ type: 'function' }],
        toolChoice: { type: 'auto' },
        responseFormat: 'json',
        runId: 'r1',
      }),
    );
    const detailed = requests[4] as NormalizedLlmRequest;
    assert.equal(detailed.model, 'explicit-model');
    assert.equal(detailed.reasoningStyle, 'generic');
    assert.equal(detailed.temperature, 0.2);
    assert.equal(detailed.topP, 0.9);
    assert.equal(detailed.maxTokens, 64);
    assert.deepEqual(detailed.reasoning, { enabled: true, effort: 'high' });
    assert.deepEqual(detailed.tools, [{ type: 'function' }]);
    assert.deepEqual(detailed.toolChoice, { type: 'auto' });
    assert.equal(detailed.responseFormat, 'json');
    assert.deepEqual(detailed.messages, [
      { role: 'system', content: 'rules' },
      { role: 'assistant', content: 'prev', name: 'bot', reasoningContent: 'thought' },
      { role: 'tool', content: 'out', toolCallId: 'call-1' },
    ]);

    mode = 'generic';
    assertProblem(
      await call(ts.base, 'POST', '/llm/chat', { messages: [{ role: 'user', content: 'hi' }] }),
      502,
      'E_AI_LLM_TRANSPORT',
    );
    mode = 'nova';
    const timeout = assertProblem(
      await call(ts.base, 'POST', '/llm/chat', { messages: [{ role: 'user', content: 'hi' }] }),
      504,
      'E_AI_LLM_TIMEOUT',
    );
    assert.equal(timeout.retryable, true);
    assert.equal(asRecord(timeout.context).attempts, 2);

    mode = 'raw';
    const malformedCompletions: readonly unknown[] = [
      null,
      7,
      { reasoningContent: null, finishReason: 'stop', model: 'm', usage: {} },
      {
        content: 'x',
        reasoningContent: 7,
        finishReason: 'stop',
        model: 'm',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      },
      {
        content: 'x',
        reasoningContent: null,
        finishReason: '',
        model: 'm',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      },
      {
        content: 'x',
        reasoningContent: null,
        finishReason: 7,
        model: 'm',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      },
      {
        content: 'x',
        reasoningContent: null,
        finishReason: 'stop',
        model: '',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      },
      {
        content: 'x',
        reasoningContent: null,
        finishReason: 'stop',
        model: 7,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      },
      { content: 'x', reasoningContent: null, finishReason: 'stop', model: 'm' },
      {
        content: 'x',
        reasoningContent: null,
        finishReason: 'stop',
        model: 'm',
        usage: { promptTokens: -1, completionTokens: 0, totalTokens: 0 },
      },
      {
        content: 'x',
        reasoningContent: null,
        finishReason: 'stop',
        model: 'm',
        usage: { promptTokens: 0, completionTokens: 1.5, totalTokens: 0 },
      },
      {
        content: 'x',
        reasoningContent: null,
        finishReason: 'stop',
        model: 'm',
        usage: { promptTokens: 0, completionTokens: 0 },
      },
      {
        content: 'x',
        reasoningContent: null,
        finishReason: 'stop',
        model: 'm',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: -1 },
      },
      {
        content: 'x',
        reasoningContent: null,
        finishReason: 'stop',
        model: 'm',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 1.5 },
      },
    ];
    for (const payload of malformedCompletions) {
      rawCompletion = payload;
      assertProblem(
        await call(ts.base, 'POST', '/llm/chat', { messages: [{ role: 'user', content: 'hi' }] }),
        502,
        'E_AI_LLM_BAD_RESPONSE',
      );
    }
    rawCompletion = completion({
      reasoningContent: 'why',
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, reasoningTokens: 2 },
    });
    const reasoned = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', { messages: [{ role: 'user', content: 'hi' }] }),
    );
    assert.equal(reasoned.reasoningContent, 'why');
    assert.deepEqual(reasoned.usage, {
      promptTokens: 1,
      completionTokens: 2,
      totalTokens: 3,
      reasoningTokens: 2,
    });
    rawCompletion = completion({ reasoningContent: '' });
    const emptyReasoning = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', { messages: [{ role: 'user', content: 'hi' }] }),
    );
    assert.equal(emptyReasoning.reasoningContent, null);

    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(usage.usage).tenant, 'default');
    const budget = asRecord(asRecord(usage.usage).budget);
    assert.deepEqual(budget.runs, [{ runId: 'r1', tokens: 8 }]);
  } finally {
    await ts.close();
  }

  const nullRequests: NormalizedLlmRequest[] = [];
  const nullProvider = fakeLlmProvider({
    id: 'null-target',
    model: null,
    complete: (request) => {
      nullRequests.push(request);
      return completion();
    },
  });
  const partial = await start(
    {
      llm: { reasoningStyle: 'deepseek' },
      ai: { routing: { enabled: true, weakModel: 'weak-only' } },
    },
    { llmProvider: nullProvider },
  );
  try {
    resultsOf(
      await call(partial.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        tier: 'strong',
      }),
    );
    assert.equal(nullRequests[0]?.model, undefined);
    assert.equal(nullRequests[0]?.reasoningStyle, 'deepseek');
    resultsOf(
      await call(partial.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    assert.equal(nullRequests[1]?.model, 'weak-only');
    const caps = resultsOf(await call(partial.base, 'GET', '/admin/llm/capabilities'));
    assert.deepEqual(caps.candidates, [{ id: 'null-target', kind: 'fake', priority: 0 }]);
  } finally {
    await partial.close();
  }
});

test('AI HTTP embedding uses local-hash, deduplicates, batches, caches and validates input', async () => {
  const ts = await start({
    llm: { enabled: false },
    embedding: {
      enabled: true,
      provider: 'local-hash',
      dimensions: 4,
      batchSize: 2,
      maxPending: 5,
      waitTimeMillis: 0,
      priority: 0,
    },
    ai: {
      embedding: { cache: { enabled: true, scope: 'tenant', maxEntries: 3 } },
      budget: { enabled: false },
    },
  });
  try {
    const first = resultsOf(await call(ts.base, 'POST', '/embedding/embed', { input: 'hello world' }));
    const firstVectors = first.vectors as number[][];
    assert.equal(firstVectors.length, 1);
    assert.equal((firstVectors[0] as number[]).length, 4);
    for (const value of firstVectors[0] as number[]) assert.ok(Number.isFinite(value));
    assert.equal(first.model, 'local-hash');
    assert.equal(first.dimensions, 4);
    assert.deepEqual(first.usage, { tokens: 2, requests: 1, cacheHits: 0 });

    const cached = resultsOf(
      await call(ts.base, 'POST', '/embedding/embed', { input: 'hello world' }),
    );
    assert.deepEqual(cached.vectors, firstVectors);
    assert.deepEqual(cached.usage, { tokens: 0, requests: 0, cacheHits: 1 });

    const usageAfterHit = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    const tenantUsage = asRecord(usageAfterHit.usage);
    assert.equal(tenantUsage.tenant, 'default');
    assert.deepEqual(tenantUsage.embedding, {
      requests: 2,
      cachedRequests: 1,
      tokens: 2,
      cachedTokensSaved: 2,
      costMicros: 0,
    });
    assert.deepEqual(tenantUsage.budget, {
      enabled: false,
      maxTokensPerTenant: 0,
      maxTokensPerRun: 0,
      usedTokens: 2,
      costMicros: 0,
      costCny: 0,
      remainingTokens: null,
      exhausted: false,
      runs: [],
    });
    assert.deepEqual(usageAfterHit.cache, {
      enabled: true,
      scope: 'tenant',
      maxEntries: 3,
      entries: 1,
      hits: 1,
      misses: 1,
      savedTokens: 2,
    });

    const duplicated = resultsOf(
      await call(ts.base, 'POST', '/embedding/embed', { input: ['alpha', 'beta', 'alpha'] }),
    );
    const dupVectors = duplicated.vectors as number[][];
    assert.equal(dupVectors.length, 3);
    assert.deepEqual(dupVectors[0], dupVectors[2]);
    assert.deepEqual(duplicated.usage, { tokens: 2, requests: 1, cacheHits: 0 });

    const chunked = resultsOf(
      await call(ts.base, 'POST', '/embedding/embed', {
        input: ['gamma', 'delta', 'epsilon'],
      }),
    );
    assert.equal((chunked.vectors as unknown[]).length, 3);
    assert.deepEqual(chunked.usage, { tokens: 3, requests: 2, cacheHits: 0 });

    const caps = resultsOf(await call(ts.base, 'GET', '/admin/embedding/capabilities'));
    assert.equal(caps.enabled, true);
    assert.equal(caps.configured, true);
    assert.equal(caps.provider, 'local-hash');
    assert.equal(caps.dimensions, 4);
    assert.equal(caps.batchSize, 2);
    assert.equal(caps.maxPending, 5);
    assert.deepEqual(caps.capabilities, ['embed']);
    assert.deepEqual(caps.candidates, [{ id: 'local-hash', kind: 'local-hash', priority: 0 }]);
    assert.deepEqual(caps.cache, {
      enabled: true,
      scope: 'tenant',
      maxEntries: 3,
      entries: 3,
    });

    const invalidBodies: readonly unknown[] = [
      undefined,
      5,
      [],
      {},
      { extra: 1 },
      { input: '' },
      { input: [] },
      { input: 7 },
      { input: ['ok', 7] },
      { input: ['ok', ''] },
      { input: 'ok', model: '' },
      { input: 'ok', model: 7 },
    ];
    for (const body of invalidBodies) {
      assertProblem(await call(ts.base, 'POST', '/embedding/embed', body), 422, 'E_AI_BAD_REQUEST');
    }
    const batchLimited = assertProblem(
      await call(ts.base, 'POST', '/embedding/embed', {
        input: ['a', 'b', 'c', 'd', 'e', 'f'],
      }),
      422,
      'E_AI_BATCH_LIMIT',
    );
    assert.equal(asRecord(batchLimited.context).limit, 5);
    assertProblem(
      await call(ts.base, 'POST', '/embedding/embed?x=1', { input: 'ok' }),
      400,
      'E_VALIDATION_FAILED',
    );

    const disabledCache = await start({
      llm: { enabled: false },
      embedding: { provider: 'local-hash' },
      ai: { embedding: { cache: { enabled: false } } },
    });
    try {
      const one = resultsOf(
        await call(disabledCache.base, 'POST', '/embedding/embed', { input: 'no cache' }),
      );
      const two = resultsOf(
        await call(disabledCache.base, 'POST', '/embedding/embed', { input: 'no cache' }),
      );
      assert.equal((one.vectors as number[][]).length, 1);
      assert.equal((one.vectors as number[][])[0]?.length, 384);
      assert.equal(one.dimensions, 384);
      assert.deepEqual(one.usage, { tokens: 2, requests: 1, cacheHits: 0 });
      assert.deepEqual(two.usage, { tokens: 2, requests: 1, cacheHits: 0 });
      const usage = resultsOf(await call(disabledCache.base, 'GET', '/ai/usage'));
      assert.equal(asRecord(usage.cache).enabled, false);
      assert.equal(asRecord(usage.cache).entries, 0);
      assert.equal(asRecord(asRecord(usage.usage).embedding).cachedRequests, 0);
    } finally {
      await disabledCache.close();
    }
  } finally {
    await ts.close();
  }
});

test('AI HTTP embedding validates injected completions, model fallback and provider errors', async () => {
  let mode: 'ok' | 'generic' | 'nova' | 'raw' = 'ok';
  let rawCompletion: unknown = null;
  const seen: string[] = [];
  const provider = fakeEmbeddingProvider({
    id: 'inj-embed',
    model: null,
    dimensions: null,
    capabilities: ['embed', 'custom'],
    embed: (texts) => {
      seen.push(...texts);
      if (mode === 'generic') return Promise.reject(new Error('socket closed'));
      if (mode === 'nova') {
        return Promise.reject(new NovaError('E_AI_EMBEDDING_TIMEOUT', 'upstream timeout'));
      }
      if (mode === 'raw') return rawCompletion as EmbeddingCompletion;
      return { vectors: texts.map(() => [1, 2]), dimensions: 2, tokens: 1 } as unknown as EmbeddingCompletion;
    },
  });
  const ts = await start(
    {
      llm: { enabled: false },
      embedding: { provider: 'x-injected', batchSize: 8, maxPending: 8 },
      ai: { embedding: { cache: { enabled: true, maxEntries: 10 } } },
    },
    { embeddingProvider: provider },
  );
  try {
    const caps = resultsOf(await call(ts.base, 'GET', '/admin/embedding/capabilities'));
    assert.equal(caps.enabled, true);
    assert.equal(caps.configured, true);
    assert.equal(caps.provider, 'x-injected');
    assert.deepEqual(caps.capabilities, ['embed', 'custom']);
    assert.deepEqual(caps.candidates, [{ id: 'inj-embed', kind: 'fake', priority: 0 }]);
    assert.equal(caps.model, null);

    const one = resultsOf(await call(ts.base, 'POST', '/embedding/embed', { input: 'one' }));
    assert.deepEqual(one.vectors, [[1, 2]]);
    assert.equal(one.model, 'inj-embed');
    assert.equal(one.dimensions, 2);
    assert.deepEqual(one.usage, { tokens: 1, requests: 1, cacheHits: 0 });
    const hit = resultsOf(await call(ts.base, 'POST', '/embedding/embed', { input: 'one' }));
    assert.deepEqual(hit.usage, { tokens: 0, requests: 0, cacheHits: 1 });

    const override = resultsOf(
      await call(ts.base, 'POST', '/embedding/embed', {
        input: 'override',
        model: 'my-model',
      }),
    );
    assert.equal(override.model, 'my-model');
    assert.deepEqual(override.usage, { tokens: 1, requests: 1, cacheHits: 0 });

    mode = 'generic';
    assertProblem(
      await call(ts.base, 'POST', '/embedding/embed', { input: 'fail-generic' }),
      502,
      'E_AI_EMBEDDING_TRANSPORT',
    );
    mode = 'nova';
    const timeout = assertProblem(
      await call(ts.base, 'POST', '/embedding/embed', { input: 'fail-nova' }),
      504,
      'E_AI_EMBEDDING_TIMEOUT',
    );
    assert.equal(timeout.retryable, true);

    mode = 'raw';
    const malformed: readonly unknown[] = [
      null,
      7,
      { tokens: 1 },
      { vectors: 'x', tokens: 1 },
      { vectors: [[1, 2], [3, 4]], tokens: 1 },
      { vectors: [null], tokens: 1 },
      { vectors: [[]], tokens: 1 },
      { vectors: [['x']], tokens: 1 },
      { vectors: [[Number.NaN]], tokens: 1 },
      { vectors: [[1, 2]], model: '', tokens: 1 },
      { vectors: [[1, 2]], model: 7, tokens: 1 },
      { vectors: [[1, 2]] },
      { vectors: [[1, 2]], tokens: -1 },
      { vectors: [[1, 2]], tokens: 1.5 },
    ];
    for (const payload of malformed) {
      rawCompletion = payload;
      assertProblem(
        await call(ts.base, 'POST', '/embedding/embed', { input: 'broken' }),
        502,
        'E_AI_EMBEDDING_BAD_RESPONSE',
      );
    }
    rawCompletion = { vectors: [[1, 2], [1]], tokens: 2 };
    assertProblem(
      await call(ts.base, 'POST', '/embedding/embed', { input: ['width-a', 'width-b'] }),
      422,
      'E_AI_DIMENSION_MISMATCH',
    );
    rawCompletion = { vectors: [[1, 2]], model: 'returned-model', tokens: 0 };
    const zeroTokens = resultsOf(
      await call(ts.base, 'POST', '/embedding/embed', { input: 'zero-token' }),
    );
    assert.equal(zeroTokens.model, 'returned-model');
    assert.deepEqual(zeroTokens.usage, { tokens: 0, requests: 1, cacheHits: 0 });

    const mismatch = await start(
      {
        llm: { enabled: false },
        embedding: { provider: 'x-injected', dimensions: 2 },
      },
      {
        embeddingProvider: fakeEmbeddingProvider({
          id: 'width-provider',
          embed: () => embeddingCompletion({ vectors: [[1, 2, 3]], dimensions: 3 }),
        }),
      },
    );
    try {
      assertProblem(
        await call(mismatch.base, 'POST', '/embedding/embed', { input: 'width' }),
        422,
        'E_AI_DIMENSION_MISMATCH',
      );
    } finally {
      await mismatch.close();
    }
    assert.ok(seen.includes('one'));
  } finally {
    await ts.close();
  }
});

test('AI HTTP embedding drives HTTP providers, batching and default credential resolution', async () => {
  const upstream = await startUpstream((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/embeddings') {
      response.writeHead(404);
      response.end('missing');
      return;
    }
    const payload = JSON.parse(request.body) as { model: string; input: string[] };
    const data = payload.input
      .map((_text, index) => ({ index, embedding: [index + 1, index + 2] }))
      .reverse();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        model: 'embed-served',
        data,
        usage: { total_tokens: payload.input.length },
      }),
    );
  });
  try {
    const ts = await start(
      {
        llm: { enabled: false },
        embedding: {
          enabled: true,
          provider: 'http',
          baseUrl: `${upstream.url}/v1`,
          apiKeyRef: 'EMB_KEY',
          model: 'embed-cfg',
          dimensions: null,
          batchSize: 2,
          maxPending: 8,
          waitTimeMillis: 0,
          priority: 0,
        },
        ai: {
          transport: { maxRetries: 1, timeoutMs: 1000, retryBudgetMs: 1000 },
          embedding: { cache: { enabled: true, maxEntries: 10 } },
        },
      },
      { credentialResolver: (ref) => (ref === 'EMB_KEY' ? 'embed-secret' : undefined) },
    );
    try {
      const first = resultsOf(
        await call(ts.base, 'POST', '/embedding/embed', { input: ['a', 'b', 'c'] }),
      );
      assert.deepEqual(first.vectors, [
        [1, 2],
        [2, 3],
        [1, 2],
      ]);
      assert.equal(first.model, 'embed-served');
      assert.equal(first.dimensions, 2);
      assert.deepEqual(first.usage, { tokens: 3, requests: 2, cacheHits: 0 });
      assert.equal(upstream.requests.length, 2);
      const firstPayload = JSON.parse(upstream.requests[0]?.body ?? '{}') as Record<string, unknown>;
      const secondPayload = JSON.parse(upstream.requests[1]?.body ?? '{}') as Record<string, unknown>;
      assert.deepEqual(firstPayload, { model: 'embed-cfg', input: ['a', 'b'] });
      assert.deepEqual(secondPayload, { model: 'embed-cfg', input: ['c'] });
      assert.equal(upstream.requests[0]?.headers.authorization, 'Bearer embed-secret');
      assert.equal(upstream.requests[0]?.headers['content-type'], 'application/json');

      const cached = resultsOf(
        await call(ts.base, 'POST', '/embedding/embed', { input: ['a', 'b', 'c'] }),
      );
      assert.deepEqual(cached.usage, { tokens: 0, requests: 0, cacheHits: 3 });
      assert.equal(upstream.requests.length, 2);

      const overridden = resultsOf(
        await call(ts.base, 'POST', '/embedding/embed', {
          input: ['x'],
          model: 'override-embed',
        }),
      );
      assert.equal(overridden.model, 'embed-served');
      assert.deepEqual(overridden.usage, { tokens: 1, requests: 1, cacheHits: 0 });
      const overridePayload = JSON.parse(upstream.requests[2]?.body ?? '{}') as Record<
        string,
        unknown
      >;
      assert.deepEqual(overridePayload, { model: 'embed-cfg', input: ['x'] });
    } finally {
      await ts.close();
    }

    const beforeEnv = upstream.requests.length;
    process.env.NOVADB_AI_TEST_KEY = 'env-secret';
    try {
      const envConfig = parseUserConfig({
        dataDir: mkdtempSync(join(tmpdir(), 'novadb-ai-env-')),
        llm: { enabled: false },
        embedding: {
          provider: 'http',
          baseUrl: `${upstream.url}/v1`,
          apiKeyRef: 'env://NOVADB_AI_TEST_KEY',
          model: 'm',
          dimensions: 2,
        },
      });
      const plane = createAiPlane(envConfig);
      const result = await plane.embed('default', { input: 'env' });
      assert.equal(result.model, 'embed-served');
      assert.equal(upstream.requests[beforeEnv]?.headers.authorization, 'Bearer env-secret');

      const plainConfig = parseUserConfig({
        dataDir: mkdtempSync(join(tmpdir(), 'novadb-ai-plain-')),
        llm: { enabled: false },
        embedding: {
          provider: 'http',
          baseUrl: `${upstream.url}/v1`,
          apiKeyRef: 'NOVADB_AI_TEST_KEY',
          model: 'm',
          dimensions: 2,
        },
      });
      const plainPlane = createAiPlane(plainConfig);
      await plainPlane.embed('default', { input: 'plain' });
      assert.equal(upstream.requests[beforeEnv + 1]?.headers.authorization, 'Bearer env-secret');
    } finally {
      delete process.env.NOVADB_AI_TEST_KEY;
    }
  } finally {
    await upstream.close();
  }
});

test('AI HTTP plane enforces token budgets and attributes usage per tenant', async () => {
  const provider = fakeLlmProvider({
    id: 'budget-llm',
    complete: () => completion(),
  });
  const ts = await start(
    {
      llm: { provider: 'x-test', model: 'm' },
      embedding: { provider: 'local-hash', dimensions: 2 },
      ai: {
        budget: {
          enabled: true,
          maxTokensPerTenant: 15,
          maxTokensPerRun: 8,
          promptPerMillionCny: 2,
          completionPerMillionCny: 5,
          embeddingPerMillionCny: 0.5,
        },
        embedding: { cache: { enabled: true } },
      },
    },
    { llmProvider: provider },
  );
  try {
    const embedded = resultsOf(await call(ts.base, 'POST', '/embedding/embed', { input: 'aa bb' }));
    assert.deepEqual(embedded.usage, { tokens: 2, requests: 1, cacheHits: 0 });
    const chatOne = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'one' }],
        runId: 'r1',
      }),
    );
    assert.equal(chatOne.content, 'ok');
    const cached = resultsOf(await call(ts.base, 'POST', '/embedding/embed', { input: 'aa bb' }));
    assert.deepEqual(cached.usage, { tokens: 0, requests: 0, cacheHits: 1 });

    const runLimited = assertProblem(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'repeat' }],
        runId: 'r1',
      }),
      429,
      'E_AI_BUDGET_EXCEEDED',
    );
    assert.equal(asRecord(runLimited.context).scope, 'run');
    assert.equal(asRecord(runLimited.context).runId, 'r1');

    resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'two' }],
        runId: 'r2',
      }),
    );
    const tenantLimited = assertProblem(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'three' }],
        runId: 'r3',
      }),
      429,
      'E_AI_BUDGET_EXCEEDED',
    );
    assert.equal(asRecord(tenantLimited.context).scope, 'tenant');
    const embedLimited = assertProblem(
      await call(ts.base, 'POST', '/embedding/embed', { input: 'cc' }),
      429,
      'E_AI_BUDGET_EXCEEDED',
    );
    assert.equal(asRecord(embedLimited.context).scope, 'tenant');

    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    const tenantUsage = asRecord(usage.usage);
    assert.deepEqual(tenantUsage.llm, {
      calls: 2,
      promptTokens: 6,
      completionTokens: 10,
      totalTokens: 16,
      costMicros: 62,
    });
    assert.deepEqual(tenantUsage.embedding, {
      requests: 2,
      cachedRequests: 1,
      tokens: 2,
      cachedTokensSaved: 2,
      costMicros: 1,
    });
    assert.deepEqual(tenantUsage.budget, {
      enabled: true,
      maxTokensPerTenant: 15,
      maxTokensPerRun: 8,
      usedTokens: 18,
      costMicros: 63,
      costCny: 0.000063,
      remainingTokens: 0,
      exhausted: true,
      runs: [
        { runId: 'r1', tokens: 8 },
        { runId: 'r2', tokens: 8 },
      ],
    });
  } finally {
    await ts.close();
  }
});

test('AI HTTP plane enforces per-tenant RBAC for llm and embedding operations', async () => {
  const provider = fakeLlmProvider({ id: 'rbac-llm', complete: () => completion() });
  const ts = await start(
    {
      embedding: { provider: 'local-hash', dimensions: 2 },
      llm: { provider: 'x-rbac', model: 'rbac-model' },
    },
    { llmProvider: provider },
  );
  try {
    const created = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'acme',
      displayName: 'Acme',
      quota: { concurrency: 32, rows: 100000, bytes: 268435456 },
    });
    assert.equal(created.status, 201, created.text);
    const admin = { 'X-Nova-Principal': 'u-alice' };
    const adminGrant = await call(ts.base, 'PUT', '/tenants/acme/admins/u-alice');
    assert.equal(adminGrant.status, 200, adminGrant.text);
    const role = await call(
      ts.base,
      'PUT',
      '/tenants/acme/roles/ai-user',
      { operations: ['novadb.extension.llm:invoke', 'novadb.extension.embedding:query'] },
      admin,
    );
    assert.equal(role.status, 200, role.text);
    const plain = await call(
      ts.base,
      'PUT',
      '/tenants/acme/roles/plain',
      { operations: ['novadb.table:read'] },
      admin,
    );
    assert.equal(plain.status, 200, plain.text);
    const annaGrant = await call(
      ts.base,
      'PUT',
      '/tenants/acme/bindings/u-anna/ai-user',
      {},
      admin,
    );
    assert.equal(annaGrant.status, 200, annaGrant.text);
    const bobGrant = await call(
      ts.base,
      'PUT',
      '/tenants/acme/bindings/u-bob/plain',
      {},
      admin,
    );
    assert.equal(bobGrant.status, 200, bobGrant.text);

    const anna = { 'X-Nova-Principal': 'u-anna', 'X-Nova-Tenant': 'acme' };
    const bob = { 'X-Nova-Principal': 'u-bob', 'X-Nova-Tenant': 'acme' };
    assertProblem(
      await call(ts.base, 'POST', '/llm/chat', { messages: [{ role: 'user', content: 'hi' }] }, bob),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    assertProblem(
      await call(ts.base, 'POST', '/embedding/embed', { input: 'hi' }, bob),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    assertProblem(await call(ts.base, 'GET', '/ai/usage', undefined, bob), 403, 'E_AUTHZ_FORBIDDEN');
    assertProblem(
      await call(ts.base, 'GET', '/admin/llm/capabilities', undefined, bob),
      403,
      'E_AUTHZ_FORBIDDEN',
    );
    assertProblem(
      await call(ts.base, 'GET', '/admin/embedding/capabilities', undefined, bob),
      403,
      'E_AUTHZ_FORBIDDEN',
    );

    const chat = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hello' }],
      }, anna),
    );
    assert.equal(chat.content, 'ok');
    const embedded = resultsOf(
      await call(ts.base, 'POST', '/embedding/embed', { input: 'hello' }, anna),
    );
    assert.equal((embedded.vectors as unknown[]).length, 1);
    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage', undefined, anna));
    const acmeUsage = asRecord(usage.usage);
    assert.equal(acmeUsage.tenant, 'acme');
    assert.equal(asRecord(acmeUsage.llm).calls, 1);
    assert.equal(asRecord(acmeUsage.embedding).requests, 1);
    const defaultUsage = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(defaultUsage.usage).tenant, 'default');
    assert.equal(asRecord(asRecord(defaultUsage.usage).llm).calls, 0);

    const llmCaps = resultsOf(await call(ts.base, 'GET', '/admin/llm/capabilities', undefined, anna));
    assert.equal(llmCaps.configured, true);
    const resolvedLlm = resultsOf(
      await call(ts.base, 'POST', '/admin/llm/resolve', {}, anna),
    );
    assert.equal(resolvedLlm.selected, 'rbac-llm');
    const registeredLlm = resultsOf(
      await call(
        ts.base,
        'POST',
        '/admin/llm/providers',
        { id: 'extra-llm', baseUrl: 'http://127.0.0.1:9/v1', model: 'extra', priority: -1 },
        anna,
      ),
    );
    assert.equal(asRecord(registeredLlm.provider).id, 'extra-llm');
    const embeddingCaps = resultsOf(
      await call(ts.base, 'GET', '/admin/embedding/capabilities', undefined, anna),
    );
    assert.equal(embeddingCaps.configured, true);
    const resolvedEmbedding = resultsOf(
      await call(ts.base, 'POST', '/admin/embedding/resolve', {}, anna),
    );
    assert.equal(resolvedEmbedding.selected, 'local-hash');
  } finally {
    await ts.close();
  }
});

test('AI HTTP config-driven LLM translates deepseek wire payloads and credentials', async () => {
  const upstream = await startUpstream((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404);
      response.end('missing');
      return;
    }
    const parsed = JSON.parse(request.body) as { model?: string };
    response.writeHead(200, { 'content-type': 'application/json' });
    if (parsed.model === 'override-model') {
      response.end(
        JSON.stringify({
          choices: [{ message: { content: 'second' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 1, completion_tokens: 2 },
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        model: 'up-served',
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
  });
  try {
    const ts = await start(
      {
        llm: {
          enabled: true,
          provider: 'openai-compatible',
          baseUrl: `${upstream.url}/v1`,
          apiKeyRef: 'LLM_KEY',
          model: 'cfg-llm',
          reasoningStyle: 'deepseek',
          timeoutMs: 5000,
          headers: { 'X-Org': 'acme' },
          priority: 1,
        },
        ai: { transport: { maxRetries: 1, timeoutMs: 5000, retryBudgetMs: 5000 } },
      },
      { credentialResolver: (ref) => (ref === 'LLM_KEY' ? 'llm-secret' : undefined) },
    );
    try {
      const first = resultsOf(
        await call(ts.base, 'POST', '/llm/chat', {
          messages: [
            { role: 'user', content: 'hi', name: 'caller', reasoningContent: 'ignored' },
            { role: 'assistant', content: 'prev', reasoningContent: 'old-thought' },
            { role: 'assistant', content: 'plain' },
            { role: 'tool', content: 'out', toolCallId: 'call-1' },
          ],
          temperature: 0.5,
          topP: 0.8,
          maxTokens: 64,
          reasoning: { enabled: true, effort: 'medium' },
          tools: [{ type: 'function', function: { name: 'lookup' } }],
          toolChoice: 'auto',
          responseFormat: 'json',
        }),
      );
      assert.deepEqual(first, {
        content: 'answer',
        reasoningContent: 'why',
        finishReason: 'stop',
        model: 'up-served',
        usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5, reasoningTokens: 1 },
      });
      assert.equal(upstream.requests[0]?.headers.authorization, 'Bearer llm-secret');
      assert.equal(upstream.requests[0]?.headers['x-org'], 'acme');
      assert.equal(upstream.requests[0]?.headers['content-type'], 'application/json');
      const firstBody = JSON.parse(upstream.requests[0]?.body ?? '{}') as Record<string, unknown>;
      assert.equal(firstBody.model, 'cfg-llm');
      assert.deepEqual(firstBody.thinking, { type: 'enabled' });
      assert.equal(firstBody.reasoning_effort, 'high');
      assert.ok(!('temperature' in firstBody));
      assert.equal(firstBody.top_p, 0.8);
      assert.equal(firstBody.max_tokens, 64);
      assert.deepEqual(firstBody.tools, [{ type: 'function', function: { name: 'lookup' } }]);
      assert.equal(firstBody.tool_choice, 'auto');
      assert.deepEqual(firstBody.response_format, { type: 'json' });
      assert.deepEqual(firstBody.messages, [
        { role: 'user', content: 'hi', name: 'caller' },
        { role: 'assistant', content: 'prev', reasoning_content: 'old-thought' },
        { role: 'assistant', content: 'plain' },
        { role: 'tool', content: 'out', tool_call_id: 'call-1' },
      ]);

      const second = resultsOf(
        await call(ts.base, 'POST', '/llm/chat', {
          messages: [{ role: 'user', content: 'again' }],
          model: 'override-model',
          temperature: 0.25,
          tools: [],
          toolChoice: 'auto',
          responseFormat: 'text',
        }),
      );
      assert.deepEqual(second, {
        content: 'second',
        reasoningContent: null,
        finishReason: 'length',
        model: 'cfg-llm',
        usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
      });
      const secondBody = JSON.parse(upstream.requests[1]?.body ?? '{}') as Record<string, unknown>;
      assert.equal(secondBody.model, 'override-model');
      assert.deepEqual(secondBody.thinking, { type: 'disabled' });
      assert.ok(!('reasoning_effort' in secondBody));
      assert.equal(secondBody.temperature, 0.25);
      assert.ok(!('top_p' in secondBody));
      assert.ok(!('max_tokens' in secondBody));
      assert.ok(!('tools' in secondBody));
      assert.ok(!('tool_choice' in secondBody));
      assert.deepEqual(secondBody.response_format, { type: 'text' });
    } finally {
      await ts.close();
    }

    const beforeMissing = upstream.requests.length;
    const missingKey = await start(
      {
        llm: {
          baseUrl: `${upstream.url}/v1`,
          apiKeyRef: 'MISSING_KEY',
          model: 'cfg-llm',
          reasoningStyle: 'generic',
        },
      },
      { credentialResolver: () => undefined },
    );
    try {
      assertProblem(
        await call(missingKey.base, 'POST', '/llm/chat', {
          messages: [{ role: 'user', content: 'hi' }],
        }),
        503,
        'E_AI_LLM_NOT_CONFIGURED',
      );
    } finally {
      await missingKey.close();
    }
    assert.equal(upstream.requests.length, beforeMissing);

    const noKey = await start({
      llm: {
        baseUrl: `${upstream.url}/v1`,
        model: 'noauth-model',
        reasoningStyle: 'generic',
      },
    });
    try {
      const result = resultsOf(
        await call(noKey.base, 'POST', '/llm/chat', {
          messages: [{ role: 'user', content: 'generic' }],
          reasoning: { enabled: true, effort: 'minimal' },
        }),
      );
      assert.equal(result.content, 'answer');
      const record = upstream.requests[beforeMissing] as UpstreamRequest;
      assert.equal(record.headers.authorization, undefined);
      const body = JSON.parse(record.body) as Record<string, unknown>;
      assert.equal(body.model, 'noauth-model');
      assert.ok(!('thinking' in body));
      assert.equal(body.reasoning_effort, 'low');
      assert.ok(!('temperature' in body));
    } finally {
      await noKey.close();
    }

    process.env.NOVADB_AI_TEST_KEY = 'env-llm-secret';
    try {
      const envConfig = parseUserConfig({
        dataDir: mkdtempSync(join(tmpdir(), 'novadb-ai-llm-env-')),
        llm: {
          baseUrl: `${upstream.url}/v1`,
          apiKeyRef: 'env://NOVADB_AI_TEST_KEY',
          model: 'env-model',
        },
      });
      const plane = createAiPlane(envConfig);
      await plane.chat('default', { messages: [{ role: 'user', content: 'env' }] });
      assert.equal(upstream.requests.at(-1)?.headers.authorization, 'Bearer env-llm-secret');

      const plainConfig = parseUserConfig({
        dataDir: mkdtempSync(join(tmpdir(), 'novadb-ai-llm-plain-')),
        llm: {
          baseUrl: `${upstream.url}/v1`,
          apiKeyRef: 'NOVADB_AI_TEST_KEY',
          model: 'env-model',
        },
      });
      const plainPlane = createAiPlane(plainConfig);
      await plainPlane.chat('default', { messages: [{ role: 'user', content: 'plain' }] });
      assert.equal(upstream.requests.at(-1)?.headers.authorization, 'Bearer env-llm-secret');
    } finally {
      delete process.env.NOVADB_AI_TEST_KEY;
    }
  } finally {
    await upstream.close();
  }
});

test('AI HTTP semantic cache reuses similar responses by embedding similarity', async () => {
  let llmCalls = 0;
  let embedCalls = 0;
  const llm = fakeLlmProvider({
    complete: (request) => {
      llmCalls += 1;
      const prompt = request.messages.at(-1)?.content ?? '';
      return completion({
        content: `answer:${prompt}`,
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      });
    },
  });
  const vectors = new Map<string, number[]>([
    ['hello world', [1, 0, 0]],
    ['hello there', [0.98, 0.2, 0]],
    ['unrelated topic', [0, 0, 1]],
  ]);
  const embed = fakeEmbeddingProvider({
    embed: (texts) => {
      embedCalls += 1;
      const vector = vectors.get(texts[0] as string) as number[];
      return { vectors: [vector], model: 'fake-embed-model', dimensions: 3, tokens: 2 };
    },
  });
  const ts = await start(
    {
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: { semanticCache: { enabled: true, threshold: 0.9, maxEntries: 8 } },
    },
    { llmProvider: llm, embeddingProvider: embed },
  );
  try {
    const first = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        model: 'fake-model',
        messages: [{ role: 'user', content: 'hello world' }],
      }),
    );
    assert.equal(first.content, 'answer:hello world');
    assert.equal(first.cached, undefined);
    assert.equal(llmCalls, 1);
    assert.equal(embedCalls, 1);

    const second = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        model: 'fake-model',
        messages: [{ role: 'user', content: 'hello there' }],
      }),
    );
    assert.equal(second.content, 'answer:hello world');
    assert.equal(second.cached, true);
    assert.equal(second.model, 'served-model');
    assert.equal(llmCalls, 1);
    assert.equal(embedCalls, 2);

    const facade = await call(ts.base, 'POST', '/v1/chat/completions', {
      model: 'fake-model',
      messages: [{ role: 'user', content: 'hello there' }],
    });
    assert.equal(facade.status, 200, facade.text);
    assert.match(facade.text, /answer:hello world/);
    assert.equal(llmCalls, 1);
    assert.equal(embedCalls, 2);

    const third = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'unrelated topic' }],
      }),
    );
    assert.equal(third.content, 'answer:unrelated topic');
    assert.equal(third.cached, undefined);
    assert.equal(llmCalls, 2);
    assert.equal(embedCalls, 3);

    const repeated = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'unrelated topic' }],
      }),
    );
    assert.equal(repeated.cached, true);
    assert.equal(llmCalls, 2);
    assert.equal(embedCalls, 3);

    const warmer = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hello world' }],
        temperature: 0.5,
      }),
    );
    assert.equal(warmer.cached, undefined);
    assert.equal(llmCalls, 3);
    assert.equal(embedCalls, 3);

    const tooled = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hello world' }],
        tools: [{ type: 'function' }],
      }),
    );
    assert.equal(tooled.cached, undefined);
    assert.equal(embedCalls, 3);
    assert.equal(llmCalls, 4);

    const forcedTool = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hello world' }],
        toolChoice: 'auto',
      }),
    );
    assert.equal(forcedTool.cached, undefined);
    assert.equal(embedCalls, 3);
    assert.equal(llmCalls, 5);

    const systemOnly = resultsOf(
      await call(ts.base, 'POST', '/llm/chat', {
        messages: [{ role: 'system', content: 'rules only' }],
      }),
    );
    assert.equal(systemOnly.cached, undefined);
    assert.equal(embedCalls, 3);
    assert.equal(llmCalls, 6);

    const usage = resultsOf(await call(ts.base, 'GET', '/ai/usage'));
    assert.deepEqual(usage.semanticCache, {
      enabled: true,
      scope: 'tenant',
      threshold: 0.9,
      maxEntries: 8,
      entries: 3,
      hits: 3,
      misses: 3,
      savedTokens: 30,
    });
    const tenantUsage = asRecord(usage.usage);
    assert.equal(asRecord(tenantUsage.llm).calls, 6);
    assert.equal(asRecord(tenantUsage.llm).totalTokens, 60);
  } finally {
    await ts.close();
    rmSync(ts.dir, { recursive: true, force: true });
  }
});

test('AI HTTP semantic cache stays disabled by default and fails open without embeddings', async () => {
  let calls = 0;
  const llm = fakeLlmProvider({
    complete: () => {
      calls += 1;
      return completion({ content: 'ok' });
    },
  });
  const body = { messages: [{ role: 'user', content: 'repeat me' }] };
  const disabled = await start(
    { llm: { enabled: false }, embedding: { enabled: false } },
    { llmProvider: llm },
  );
  try {
    resultsOf(await call(disabled.base, 'POST', '/llm/chat', body));
    resultsOf(await call(disabled.base, 'POST', '/llm/chat', body));
    assert.equal(calls, 2);
    const usage = resultsOf(await call(disabled.base, 'GET', '/ai/usage'));
    assert.deepEqual(usage.semanticCache, {
      enabled: false,
      scope: 'tenant',
      threshold: 0.92,
      maxEntries: 256,
      entries: 0,
      hits: 0,
      misses: 0,
      savedTokens: 0,
    });
  } finally {
    await disabled.close();
    rmSync(disabled.dir, { recursive: true, force: true });
  }

  const noEmbedding = await start(
    {
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: { semanticCache: { enabled: true } },
    },
    { llmProvider: llm },
  );
  try {
    resultsOf(await call(noEmbedding.base, 'POST', '/llm/chat', body));
    resultsOf(await call(noEmbedding.base, 'POST', '/llm/chat', body));
    assert.equal(calls, 4);
    const usage = resultsOf(await call(noEmbedding.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(usage.semanticCache).enabled, true);
    assert.equal(asRecord(usage.semanticCache).entries, 0);
  } finally {
    await noEmbedding.close();
    rmSync(noEmbedding.dir, { recursive: true, force: true });
  }

  const brokenEmbedding = fakeEmbeddingProvider({
    embed: () => Promise.reject(new NovaError('E_AI_EMBEDDING_TIMEOUT', 'embedding timeout')),
  });
  const failing = await start(
    {
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: { semanticCache: { enabled: true } },
    },
    { llmProvider: llm, embeddingProvider: brokenEmbedding },
  );
  try {
    const answered = resultsOf(await call(failing.base, 'POST', '/llm/chat', body));
    assert.equal(answered.content, 'ok');
    assert.equal(answered.cached, undefined);
    assert.equal(calls, 5);
    const usage = resultsOf(await call(failing.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(usage.semanticCache).entries, 0);
    assert.equal(asRecord(usage.semanticCache).misses, 0);
  } finally {
    await failing.close();
    rmSync(failing.dir, { recursive: true, force: true });
  }

  let probeEmbedCalls = 0;
  const constantEmbedding = fakeEmbeddingProvider({
    model: null,
    embed: (texts) => {
      probeEmbedCalls += 1;
      return {
        vectors: texts.map(() => [1, 0]),
        model: 'fake-embed',
        dimensions: 2,
        tokens: 2,
      };
    },
  });
  const uncachedProbe = await start(
    {
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: {
        embedding: { cache: { enabled: false } },
        semanticCache: { enabled: true, threshold: 0.95 },
      },
    },
    { llmProvider: llm, embeddingProvider: constantEmbedding },
  );
  try {
    resultsOf(await call(uncachedProbe.base, 'POST', '/llm/chat', body));
    const hit = resultsOf(await call(uncachedProbe.base, 'POST', '/llm/chat', body));
    assert.equal(hit.cached, true);
    assert.equal(probeEmbedCalls, 2);
    assert.equal(calls, 6);
    const usage = resultsOf(await call(uncachedProbe.base, 'GET', '/ai/usage'));
    assert.equal(asRecord(usage.semanticCache).entries, 1);
    assert.equal(asRecord(usage.semanticCache).hits, 1);
    assert.equal(asRecord(usage.semanticCache).misses, 1);
  } finally {
    await uncachedProbe.close();
    rmSync(uncachedProbe.dir, { recursive: true, force: true });
  }
});
