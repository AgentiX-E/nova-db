import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { NovaError } from '../src/errors.ts';
import { AiUsageLedger } from '@agentix-e/novadb-extension-ai';
import { EmbeddingCache } from '@agentix-e/novadb-extension-ai';
import { createAiPlane, type AiPlaneOptions } from '@agentix-e/novadb-extension-ai';
import {
  AI_STATE_FILENAME,
  AiStateStore,
  type PersistedAiState,
} from '@agentix-e/novadb-extension-ai';
import type { EmbeddingProvider, LlmCompletion, LlmProvider } from '@agentix-e/novadb-extension-ai';

/** Base snapshot and append-only journal concatenated, for raw persistence assertions. */
function readStateText(path: string): string {
  const base = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const journalPath = `${path}.journal`;
  return base + (existsSync(journalPath) ? readFileSync(journalPath, 'utf8') : '');
}

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  close(): Promise<void>;
}

interface JsonResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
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
  dir: string,
  overrides: Record<string, unknown> = {},
  ai?: AiPlaneOptions,
): Promise<TestServer> {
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
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<JsonResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if ((response.headers.get('content-type') ?? '').includes('json') && text.length > 0) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, headers: response.headers, text, json };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: JsonResult): Record<string, unknown> {
  assert.equal(result.status, 200, result.text);
  const body = asRecord(result.json);
  return asRecord(body.results);
}

function assertProblem(result: JsonResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.equal(result.headers.get('content-type'), 'application/problem+json; charset=utf-8');
  const body = asRecord(result.json);
  assert.equal(body.code, code);
  return body;
}

function assertNova(
  fn: () => unknown,
  code: string,
  detail?: string | RegExp,
): NovaError {
  let captured: unknown;
  assert.throws(fn, (error: unknown) => {
    captured = error;
    return true;
  });
  assert.ok(captured instanceof NovaError, String(captured));
  assert.equal(captured.code, code);
  if (detail !== undefined) {
    const text = captured.detail ?? '';
    if (typeof detail === 'string') assert.equal(text, detail);
    else assert.match(text, detail);
  }
  return captured;
}

function validState(): PersistedAiState {
  return {
    version: 1,
    ledger: { tenants: {} },
    cache: { entries: [], stats: {} },
    providers: { llm: [], embedding: [] },
  };
}

test('AiStateStore loads validated state, rejects corruption and writes atomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-state-'));
  try {
    const path = join(dir, 'nested', AI_STATE_FILENAME);
    const store = new AiStateStore({ enabled: true, path });
    assert.equal(store.enabled, true);
    assert.equal(store.path, path);
    assert.equal(store.load(), null);
    const state = validState();
    store.save(state);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), state);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(store.load(), state);
    const changed = {
      ...state,
      providers: {
        llm: [{ id: 'x' }],
        embedding: [{ id: 'y' }],
      },
    };
    store.save(changed);
    assert.deepEqual(store.load(), changed);

    const disabledPath = join(dir, 'disabled.json');
    const disabled = new AiStateStore({ enabled: false, path: disabledPath });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.load(), null);
    disabled.save(state);
    assert.equal(existsSync(disabledPath), false);

    const corruptCases: readonly [string, string][] = [
      ['{bad', 'state file is not valid JSON'],
      ['[]', 'state must be a JSON object'],
      [
        JSON.stringify({ ...state, extra: 1 }),
        'unknown state key extra',
      ],
      [
        JSON.stringify({ ...state, version: 2 }),
        'state version is not supported',
      ],
      [
        JSON.stringify({ ...state, providers: null }),
        'state.providers must be an object',
      ],
      [
        JSON.stringify({ ...state, providers: { llm: [], embedding: [], extra: [] } }),
        'unknown state.providers key extra',
      ],
      [
        JSON.stringify({ ...state, providers: { llm: {}, embedding: [] } }),
        'state.providers.llm and state.providers.embedding must be arrays',
      ],
      [
        JSON.stringify({ ...state, providers: { llm: [], embedding: {} } }),
        'state.providers.llm and state.providers.embedding must be arrays',
      ],
    ];
    for (const [text, detail] of corruptCases) {
      writeFileSync(path, text, 'utf8');
      assertNova(() => store.load(), 'E_AI_STATE_CORRUPT', detail);
    }

    const directoryPath = join(dir, 'state-as-directory');
    mkdirSync(directoryPath);
    assertNova(
      () => new AiStateStore({ enabled: true, path: directoryPath }).load(),
      'E_AI_STATE_CORRUPT',
      /cannot be read/,
    );

    const blockedWrite = join(dir, 'blocked-write');
    mkdirSync(join(blockedWrite, `${AI_STATE_FILENAME}.tmp`), { recursive: true });
    const blockedStore = new AiStateStore({
      enabled: true,
      path: join(blockedWrite, AI_STATE_FILENAME),
    });
    assertNova(
      () => blockedStore.save(state),
      'E_AI_STATE_PERSIST_FAILED',
      /unable to persist AI state/,
    );
    assert.ok(existsSync(join(blockedWrite, `${AI_STATE_FILENAME}.tmp`)));

    const blockedRename = join(dir, 'blocked-rename');
    const renameTarget = join(blockedRename, AI_STATE_FILENAME);
    mkdirSync(renameTarget, { recursive: true });
    const renameStore = new AiStateStore({ enabled: true, path: renameTarget });
    assertNova(
      () => renameStore.save(state),
      'E_AI_STATE_CORRUPT',
      /state file cannot be read/,
    );
    assert.equal(existsSync(`${renameTarget}.tmp`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usage ledger exports and restores tenant state with strict validation', () => {
  const config = parseUserConfig({
    dataDir: '/tmp/novadb-ai-ledger-state',
    ai: {
      budget: {
        enabled: true,
        maxTokensPerTenant: 100,
        promptPerMillionCny: 1,
        completionPerMillionCny: 2,
        embeddingPerMillionCny: 0.5,
      },
    },
  });
  const ledger = new AiUsageLedger(config.ai.budget);
  assert.deepEqual(ledger.exportState(), { tenants: {} });
  ledger.recordLlm('beta', 'r2', { promptTokens: 1, completionTokens: 2, totalTokens: 3 });
  ledger.recordEmbedding('beta', 4);
  ledger.recordEmbeddingCacheHit('beta', 2);
  ledger.recordLlm('gamma', undefined, { promptTokens: 1, completionTokens: 1, totalTokens: 2 });
  ledger.recordLlm('alpha', 'r2', { promptTokens: 5, completionTokens: 6, totalTokens: 11 });
  ledger.recordLlm('alpha', 'r1', { promptTokens: 1, completionTokens: 1, totalTokens: 2 });
  ledger.recordLlm('alpha', 'r3', { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  const exported = ledger.exportState();
  assert.deepEqual(Object.keys(exported.tenants), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(exported.tenants.alpha, {
    llm: {
      calls: 3,
      promptTokens: 6,
      completionTokens: 7,
      totalTokens: 13,
      costMicros: 20,
    },
    embedding: {
      requests: 0,
      cachedRequests: 0,
      tokens: 0,
      cachedTokensSaved: 0,
      costMicros: 0,
    },
    runs: { r1: 2, r2: 11, r3: 0 },
  });
  assert.deepEqual(exported.tenants.beta, {
    llm: { calls: 1, promptTokens: 1, completionTokens: 2, totalTokens: 3, costMicros: 5 },
    embedding: {
      requests: 1,
      cachedRequests: 1,
      tokens: 4,
      cachedTokensSaved: 2,
      costMicros: 2,
    },
    runs: { r2: 3 },
  });

  const restored = new AiUsageLedger(config.ai.budget);
  restored.recordLlm('stale', undefined, { promptTokens: 9, completionTokens: 9, totalTokens: 18 });
  restored.restoreState(exported);
  assert.deepEqual(restored.exportState(), exported);
  assert.equal(restored.snapshot('alpha').llm.totalTokens, 13);
  assert.equal(restored.snapshot('beta').embedding.cachedRequests, 1);
  assert.equal(restored.snapshot('gamma').llm.calls, 1);

  const alpha = exported.tenants.alpha as unknown as Record<string, unknown>;
  const beta = exported.tenants.beta as unknown as Record<string, unknown>;
  const alphaLlm = alpha.llm as Record<string, unknown>;
  const alphaEmbedding = alpha.embedding as Record<string, unknown>;
  const alphaRuns = alpha.runs as Record<string, unknown>;
  const badCases: readonly [unknown, string | RegExp][] = [
    [null, 'ledger must be an object'],
    [{ tenants: null }, 'ledger.tenants must be an object'],
    [{ tenants: { '': alpha } }, /ledger\.tenants key must be a non-empty string/],
    [{ tenants: { x: null } }, 'ledger.tenants.x must be an object'],
    [{ tenants: { x: { ...alpha, llm: null } } }, 'ledger.tenants.x.llm must be an object'],
    [
      { tenants: { x: { ...alpha, llm: { ...alphaLlm, calls: '1' } } } },
      'ledger.tenants.x.llm.calls must be a non-negative integer',
    ],
    [
      { tenants: { x: { ...alpha, llm: { ...alphaLlm, promptTokens: -1 } } } },
      'ledger.tenants.x.llm.promptTokens must be a non-negative integer',
    ],
    [
      { tenants: { x: { ...alpha, llm: { ...alphaLlm, completionTokens: 1.5 } } } },
      'ledger.tenants.x.llm.completionTokens must be a non-negative integer',
    ],
    [
      { tenants: { x: { ...alpha, llm: { ...alphaLlm, totalTokens: 2 ** 53 } } } },
      'ledger.tenants.x.llm.totalTokens must be a non-negative integer',
    ],
    [
      { tenants: { x: { ...alpha, llm: { ...alphaLlm, costMicros: null } } } },
      'ledger.tenants.x.llm.costMicros must be a non-negative integer',
    ],
    [
      { tenants: { x: { ...alpha, embedding: null } } },
      'ledger.tenants.x.embedding must be an object',
    ],
    [
      { tenants: { x: { ...alpha, embedding: { ...alphaEmbedding, requests: -1 } } } },
      'ledger.tenants.x.embedding.requests must be a non-negative integer',
    ],
    [
      { tenants: { x: { ...alpha, embedding: { ...alphaEmbedding, cachedRequests: 'x' } } } },
      'ledger.tenants.x.embedding.cachedRequests must be a non-negative integer',
    ],
    [
      { tenants: { x: { ...alpha, embedding: { ...alphaEmbedding, tokens: -2 } } } },
      'ledger.tenants.x.embedding.tokens must be a non-negative integer',
    ],
    [
      { tenants: { x: { ...alpha, embedding: { ...alphaEmbedding, cachedTokensSaved: 0.5 } } } },
      'ledger.tenants.x.embedding.cachedTokensSaved must be a non-negative integer',
    ],
    [
      { tenants: { x: { ...alpha, embedding: { ...alphaEmbedding, costMicros: -1 } } } },
      'ledger.tenants.x.embedding.costMicros must be a non-negative integer',
    ],
    [{ tenants: { x: { ...alpha, runs: null } } }, 'ledger.tenants.x.runs must be an object'],
    [
      { tenants: { x: { ...alpha, runs: { '': 1 } } } },
      /ledger\.tenants\.x\.runs key must be a non-empty string/,
    ],
    [
      { tenants: { x: { ...alpha, runs: { r1: -1 } } } },
      'ledger.tenants.x.runs.r1 must be a non-negative integer',
    ],
  ];
  for (const [value, detail] of badCases) {
    const target = new AiUsageLedger(config.ai.budget);
    assertNova(() => target.restoreState(value), 'E_AI_STATE_CORRUPT', detail);
  }
});

test('embedding cache exports and restores entries, stats and LRU order', () => {
  const cache = new EmbeddingCache(3);
  assert.deepEqual(cache.exportState(), { entries: [], stats: {} });
  assert.equal(cache.get('beta', 'm', 2, 'a'), null);
  cache.set('beta', 'm', 2, 'a', { vector: [1, 0], dimensions: 2, tokens: 3 });
  cache.set('alpha', 'm', 2, 'b', { vector: [0, 1], dimensions: 2, tokens: 4 });
  cache.set('alpha', 'm', 2, 'c', { vector: [0.5, 0.5], dimensions: 2, tokens: 2 });
  assert.equal(cache.get('alpha', 'm', 2, 'b')?.dimensions, 2);
  assert.equal(cache.get('gamma', 'm', 2, 'd'), null);
  const exported = cache.exportState();
  assert.deepEqual(exported.entries.map((entry) => entry.tenant), ['beta', 'alpha', 'alpha']);
  assert.deepEqual(exported.entries[0], {
    key: exported.entries[0]?.key,
    tenant: 'beta',
    vector: [1, 0],
    dimensions: 2,
    tokens: 3,
  });
  const betaKey = exported.entries[0]?.key as string;
  assert.match(betaKey, /^[0-9a-f]{64}$/);
  assert.deepEqual(exported.stats, {
    alpha: { hits: 1, misses: 0, savedTokens: 4 },
    beta: { hits: 0, misses: 1, savedTokens: 0 },
    gamma: { hits: 0, misses: 1, savedTokens: 0 },
  });

  const restored = new EmbeddingCache(3);
  restored.restoreState(exported);
  assert.deepEqual(restored.exportState(), exported);
  assert.deepEqual(restored.snapshot('alpha'), {
    enabled: true,
    scope: 'tenant',
    maxEntries: 3,
    entries: 2,
    hits: 1,
    misses: 0,
    savedTokens: 4,
  });
  assert.deepEqual(restored.snapshot('beta'), {
    enabled: true,
    scope: 'tenant',
    maxEntries: 3,
    entries: 1,
    hits: 0,
    misses: 1,
    savedTokens: 0,
  });
  assert.deepEqual(restored.get('alpha', 'm', 2, 'b'), {
    vector: [0, 1],
    dimensions: 2,
    tokens: 4,
  });

  const narrow = new EmbeddingCache(3);
  narrow.restoreState(exported);
  narrow.set('gamma', 'm', 2, 'e', { vector: [1, 1], dimensions: 2, tokens: 1 });
  assert.equal(narrow.snapshot('beta').entries, 0);
  assert.equal(narrow.snapshot('alpha').entries, 2);

  const withoutStats = new EmbeddingCache(3);
  withoutStats.restoreState({ entries: [exported.entries[0]], stats: {} });
  assert.deepEqual(withoutStats.snapshot('beta'), {
    enabled: true,
    scope: 'tenant',
    maxEntries: 3,
    entries: 1,
    hits: 0,
    misses: 0,
    savedTokens: 0,
  });

  const entry = { key: betaKey, tenant: 'beta', vector: [1, 0], dimensions: 2, tokens: 3 };
  const badCases: readonly [EmbeddingCache, unknown, string | RegExp][] = [
    [new EmbeddingCache(3), null, 'cache must be an object'],
    [new EmbeddingCache(3), { entries: null, stats: {} }, 'cache.entries must be an array'],
    [
      new EmbeddingCache(2),
      { entries: [entry, entry, entry], stats: {} },
      'cache.entries exceeds maxEntries',
    ],
    [new EmbeddingCache(3), { entries: [null], stats: {} }, 'cache.entries[0] must be an object'],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, key: 7 }], stats: {} },
      'cache.entries[0].key must be a non-empty string',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, key: '' }], stats: {} },
      'cache.entries[0].key must be a non-empty string',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, key: 'abc' }], stats: {} },
      'cache.entries[0].key must be a sha256 hex digest',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, tenant: '' }], stats: {} },
      'cache.entries[0].tenant must be a non-empty string',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, vector: null }], stats: {} },
      'cache.entries[0].vector must be a non-empty numeric array',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, vector: [] }], stats: {} },
      'cache.entries[0].vector must be a non-empty numeric array',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, vector: ['x', 0] }], stats: {} },
      'cache.entries[0].vector entries must be finite numbers',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, vector: [1, Number.POSITIVE_INFINITY] }], stats: {} },
      'cache.entries[0].vector entries must be finite numbers',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, dimensions: '2' }], stats: {} },
      'cache.entries[0].dimensions must be a non-negative integer',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, dimensions: 0 }], stats: {} },
      'cache.entries[0].dimensions must equal the vector length',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, dimensions: 3 }], stats: {} },
      'cache.entries[0].dimensions must equal the vector length',
    ],
    [
      new EmbeddingCache(3),
      { entries: [{ ...entry, tokens: -1 }], stats: {} },
      'cache.entries[0].tokens must be a non-negative integer',
    ],
    [
      new EmbeddingCache(3),
      { entries: [entry, { ...entry }], stats: {} },
      'cache.entries[1].key is duplicated',
    ],
    [new EmbeddingCache(3), { entries: [], stats: null }, 'cache.stats must be an object'],
    [
      new EmbeddingCache(3),
      { entries: [], stats: { '': { hits: 0, misses: 0, savedTokens: 0 } } },
      /cache\.stats key must be a non-empty string/,
    ],
    [
      new EmbeddingCache(3),
      { entries: [], stats: { beta: null } },
      'cache.stats.beta must be an object',
    ],
    [
      new EmbeddingCache(3),
      { entries: [], stats: { beta: { hits: -1, misses: 0, savedTokens: 0 } } },
      'cache.stats.beta.hits must be a non-negative integer',
    ],
    [
      new EmbeddingCache(3),
      { entries: [], stats: { beta: { hits: 0, misses: 1.5, savedTokens: 0 } } },
      'cache.stats.beta.misses must be a non-negative integer',
    ],
    [
      new EmbeddingCache(3),
      { entries: [], stats: { beta: { hits: 0, misses: 0, savedTokens: 'x' } } },
      'cache.stats.beta.savedTokens must be a non-negative integer',
    ],
  ];
  for (const [target, value, detail] of badCases) {
    assertNova(() => target.restoreState(value), 'E_AI_STATE_CORRUPT', detail);
  }
});

test('AI plane persists ledger, cache, providers and budgets across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-persist-http-'));
  const upstream = await startUpstream((request, response) => {
    assert.equal(request.headers.authorization, 'Bearer persist-secret');
    assert.equal(request.headers['x-test'], '1');
    if (request.method !== 'POST' || request.url !== '/chat/completions') {
      response.writeHead(404);
      response.end('missing');
      return;
    }
    const parsed = JSON.parse(request.body) as { stream?: boolean };
    if (parsed.stream === true) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        'data: {"model":"m1","choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n' +
          'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n' +
          'data: [DONE]\n\n',
      );
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        model: 'm1',
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      }),
    );
  });
  const overrides = {
    llm: { enabled: false },
    embedding: { enabled: false },
    ai: {
      transport: { maxRetries: 1, timeoutMs: 5000, retryBudgetMs: 5000 },
      budget: {
        enabled: true,
        maxTokensPerTenant: 12,
        maxTokensPerRun: 6,
        promptPerMillionCny: 10,
        completionPerMillionCny: 20,
        embeddingPerMillionCny: 5,
      },
      embedding: { cache: { enabled: true, scope: 'tenant', maxEntries: 4 } },
    },
  };
  const ai: AiPlaneOptions = {
    credentialResolver: (ref) => (ref === 'PERSIST_KEY' ? 'persist-secret' : undefined),
  };
  const statePath = join(dir, AI_STATE_FILENAME);
  try {
  const first = await start(dir, overrides, ai);
  let usageBefore: unknown;
  let firstVector: unknown;
  let streamingText = '';
  try {
    const llmRegistration = resultsOf(
      await call(first.base, 'POST', '/admin/llm/providers', {
        id: 'llm-main',
        baseUrl: upstream.url,
        model: 'm1',
        apiKeyRef: 'PERSIST_KEY',
        timeoutMs: 3000,
        headers: { 'X-Test': '1' },
        priority: 5,
      }),
    );
    assert.equal(asRecord(llmRegistration.provider).id, 'llm-main');
    resultsOf(
      await call(first.base, 'POST', '/admin/embedding/providers', {
        id: 'emb-main',
        kind: 'local-hash',
        dimensions: 3,
        priority: 9,
      }),
    );
    resultsOf(
      await call(first.base, 'POST', '/admin/embedding/providers', {
        id: 'emb-model',
        kind: 'local-hash',
        model: 'hash-v2',
        dimensions: 2,
        priority: 5,
      }),
    );
    resultsOf(
      await call(first.base, 'POST', '/admin/embedding/providers', {
        id: 'emb-http',
        kind: 'http',
        baseUrl: `${upstream.url}/v1`,
        model: 'e1',
        apiKeyRef: 'PERSIST_KEY',
        dimensions: 4,
        priority: 4,
      }),
    );

    const chat = resultsOf(
      await call(first.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        runId: 'run-1',
      }),
    );
    assert.equal(chat.content, 'ok');
    const streamResponse = await call(first.base, 'POST', '/llm/chat/stream', {
      messages: [{ role: 'user', content: 'hi' }],
      runId: 'run-1',
    });
    assert.equal(streamResponse.status, 200);
    streamingText = streamResponse.text;
    assert.match(streamingText, /"content":"hi"/);
    assert.match(streamingText, /data: \[DONE\]/);
    assertProblem(
      await call(first.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        runId: 'run-1',
      }),
      429,
      'E_AI_BUDGET_EXCEEDED',
    );

    const miss = resultsOf(
      await call(first.base, 'POST', '/embedding/embed', { input: ['alpha beta'] }),
    );
    firstVector = miss.vectors;
    assert.deepEqual(asRecord(miss.usage), { tokens: 2, requests: 1, cacheHits: 0 });
    const hit = resultsOf(
      await call(first.base, 'POST', '/embedding/embed', { input: ['alpha beta'] }),
    );
    assert.deepEqual(hit.vectors, firstVector);
    assert.deepEqual(asRecord(hit.usage), { tokens: 0, requests: 0, cacheHits: 1 });
    usageBefore = resultsOf(await call(first.base, 'GET', '/ai/usage'));
    assert.equal(existsSync(statePath), true);
    const persistedText = readStateText(statePath);
    assert.equal(persistedText.includes('PERSIST_KEY'), true);
    assert.equal(persistedText.includes('persist-secret'), false);
    assert.equal(upstream.requests.length, 2);
  } finally {
    await first.close();
  }

  const second = await start(dir, overrides, ai);
  try {
    assert.deepEqual(resultsOf(await call(second.base, 'GET', '/ai/usage')), usageBefore);
    const llmCaps = resultsOf(await call(second.base, 'GET', '/admin/llm/capabilities'));
    assert.deepEqual(
      (llmCaps.candidates as { id: string }[]).map((candidate) => candidate.id),
      ['llm-main'],
    );
    assert.equal((llmCaps.capabilities as string[]).includes('stream'), true);
    assert.equal(
      resultsOf(await call(second.base, 'POST', '/admin/llm/resolve', {})).selected,
      'llm-main',
    );
    const embeddingCaps = resultsOf(
      await call(second.base, 'GET', '/admin/embedding/capabilities'),
    );
    assert.deepEqual(
      (embeddingCaps.candidates as { id: string }[]).map((candidate) => candidate.id),
      ['emb-main', 'emb-model', 'emb-http'],
    );
    assert.equal(
      resultsOf(
        await call(second.base, 'POST', '/admin/embedding/resolve', {
          token: 'novadb.embedding.provider',
        }),
      ).selected,
      'emb-main',
    );

    const cached = resultsOf(
      await call(second.base, 'POST', '/embedding/embed', { input: ['alpha beta'] }),
    );
    assert.deepEqual(cached.vectors, firstVector);
    assert.deepEqual(asRecord(cached.usage), { tokens: 0, requests: 0, cacheHits: 1 });
    assertProblem(
      await call(second.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        runId: 'run-1',
      }),
      429,
      'E_AI_BUDGET_EXCEEDED',
    );
    assert.equal(upstream.requests.length, 2);
    const secondChat = resultsOf(
      await call(second.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        runId: 'run-2',
      }),
    );
    assert.equal(secondChat.content, 'ok');
    assert.equal(upstream.requests.length, 3);
    assertProblem(
      await call(second.base, 'POST', '/llm/chat', {
        messages: [{ role: 'user', content: 'hi' }],
        runId: 'run-3',
      }),
      429,
      'E_AI_BUDGET_EXCEEDED',
    );
    assert.equal(upstream.requests.length, 3);

    const finalUsage = resultsOf(await call(second.base, 'GET', '/ai/usage'));
    const finalEmbedding = asRecord(asRecord(finalUsage.usage).embedding);
    assert.equal(finalEmbedding.requests, 3);
    assert.equal(finalEmbedding.cachedRequests, 2);
    assert.equal(finalEmbedding.cachedTokensSaved, 4);
  } finally {
    await second.close();
  }
  } finally {
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI persistence can be disabled and rejects corrupt or colliding provider state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-persist-disabled-'));
  try {
    const disabledConfig = parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: { persistence: { enabled: false } },
    });
    const plane = createAiPlane(disabledConfig);
    plane.registerLlmProvider({
      id: 'temp-llm',
      baseUrl: 'http://127.0.0.1:1',
      model: 'm',
    });
    plane.registerEmbeddingProvider({ id: 'temp-emb', kind: 'local-hash', dimensions: 2 });
    assert.equal(existsSync(join(dir, AI_STATE_FILENAME)), false);
    assert.equal(plane.llmCapabilities().candidates.length, 1);
    const restarted = createAiPlane(disabledConfig);
    assert.equal(restarted.llmCapabilities().candidates.length, 0);
    assert.equal(restarted.embeddingCapabilities('default').candidates.length, 0);

    const persistConfig = parseUserConfig({
      dataDir: dir,
      llm: { enabled: false },
      embedding: { enabled: false },
    });
    const statePath = join(dir, AI_STATE_FILENAME);
    const valid: Record<string, unknown> = {
      version: 1,
      ledger: { tenants: {} },
      cache: { entries: [], stats: {} },
      providers: {
        llm: [
          {
            id: 'restored-llm',
            kind: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:1',
            model: 'm',
            reasoningStyle: 'generic',
            timeoutMs: 1000,
            headers: {},
            apiKeyRef: null,
            priority: 0,
          },
        ],
        embedding: [{ id: 'restored-emb', kind: 'local-hash', dimensions: 2, priority: 0 }],
      },
    };
    writeFileSync(statePath, JSON.stringify(valid), 'utf8');
    const restored = createAiPlane(persistConfig);
    assert.equal(restored.llmCapabilities().candidates[0]?.id, 'restored-llm');
    assert.equal(restored.embeddingCapabilities('default').candidates[0]?.id, 'restored-emb');

    const llmProvider = (valid.providers as { llm: unknown[] }).llm[0];
    const embeddingProvider = (
      valid.providers as { embedding: unknown[] }
    ).embedding[0];
    const badStates: readonly [unknown, string | RegExp][] = [
      [null, 'state must be a JSON object'],
      [
        { ...valid, version: 2 },
        'state version is not supported',
      ],
      [
        {
          ...valid,
          ledger: { tenants: { default: { llm: {}, embedding: {}, runs: {} } } },
        },
        'ledger.tenants.default.llm.calls must be a non-negative integer',
      ],
      [
        { ...valid, cache: { entries: 'x', stats: {} } },
        'cache.entries must be an array',
      ],
      [
        { ...valid, providers: { llm: [null], embedding: [] } },
        /providers\.llm\[0\]: body must be a JSON object/,
      ],
      [
        { ...valid, providers: { llm: [{ id: 7 }], embedding: [] } },
        /providers\.llm\[0\]: body\.id must be a non-empty string/,
      ],
      [
        { ...valid, providers: { llm: [llmProvider, { ...asRecord(llmProvider) }], embedding: [] } },
        /providers\.llm\[1\]:/,
      ],
      [
        { ...valid, providers: { llm: [], embedding: [{ id: 'bad', kind: 'bogus' }] } },
        /providers\.embedding\[0\]: body\.kind must be 'http' or 'local-hash'/,
      ],
      [
        {
          ...valid,
          providers: {
            llm: [],
            embedding: [embeddingProvider, { ...asRecord(embeddingProvider) }],
          },
        },
        /providers\.embedding\[1\]:/,
      ],
    ];
    for (const [state, detail] of badStates) {
      writeFileSync(statePath, JSON.stringify(state), 'utf8');
      assertNova(() => createAiPlane(persistConfig), 'E_AI_STATE_CORRUPT', detail);
    }

    writeFileSync(statePath, '{bad', 'utf8');
    assertNova(() => createAiPlane(persistConfig), 'E_AI_STATE_CORRUPT', 'state file is not valid JSON');

    const collideConfig = parseUserConfig({
      dataDir: dir,
      llm: {
        enabled: true,
        provider: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1',
        model: 'cfg-model',
      },
      embedding: { enabled: true, provider: 'local-hash', dimensions: 5 },
    });
    writeFileSync(
      statePath,
      JSON.stringify({
        ...valid,
        providers: {
          llm: [
            {
              ...asRecord(llmProvider),
              id: 'openai-compatible',
              priority: 99,
            },
          ],
          embedding: [
            {
              ...asRecord(embeddingProvider),
              id: 'local-hash',
              dimensions: 7,
              priority: 99,
            },
          ],
        },
      }),
      'utf8',
    );
    const collided = createAiPlane(collideConfig);
    assert.equal(collided.llmCapabilities().candidates.length, 1);
    assert.equal(collided.llmCapabilities().candidates[0]?.priority, 0);
    const collidedEmbedding = collided.embeddingCapabilities('default');
    assert.equal(collidedEmbedding.candidates.length, 1);
    assert.equal(collidedEmbedding.candidates[0]?.priority, 0);
    assert.equal(collidedEmbedding.dimensions, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI persistence write failures surface named errors without losing memory state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-persist-fail-'));
  const completion: LlmCompletion = {
    content: 'ok',
    reasoningContent: null,
    finishReason: 'stop',
    model: 'injected',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  };
  const provider: LlmProvider = {
    id: 'injected',
    kind: 'test',
    model: 'injected',
    capabilities: () => ['chat'],
    complete: async () => completion,
  };
  const server = await start(
    dir,
    {
      llm: { enabled: false },
      embedding: { enabled: true, provider: 'local-hash', dimensions: 2 },
    },
    { llmProvider: provider },
  );
  try {
    mkdirSync(join(dir, `${AI_STATE_FILENAME}.tmp`), { recursive: true });
    const chat = await call(server.base, 'POST', '/llm/chat', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assertProblem(chat, 500, 'E_AI_STATE_PERSIST_FAILED');
    const embed = await call(server.base, 'POST', '/embedding/embed', { input: ['x'] });
    assertProblem(embed, 500, 'E_AI_STATE_PERSIST_FAILED');
    const usage = resultsOf(await call(server.base, 'GET', '/ai/usage'));
    const tenant = asRecord(asRecord(usage.usage).llm);
    assert.equal(tenant.calls, 1);
    assert.equal(tenant.totalTokens, 2);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI semantic cache hits survive restarts and reject corrupt cache state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-semantic-state-'));
  try {
    let llmCalls = 0;
    const llm: LlmProvider = {
      id: 'sem-llm',
      kind: 'fake',
      model: 'm',
      capabilities: () => ['chat'],
      complete: () => {
        llmCalls += 1;
        return Promise.resolve({
          content: 'cached-answer',
          reasoningContent: null,
          finishReason: 'stop',
          model: 'm',
          usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
        });
      },
    };
    const embed: EmbeddingProvider = {
      id: 'sem-embed',
      kind: 'fake',
      model: 'e',
      dimensions: 2,
      capabilities: () => ['embed'],
      embed: (texts) =>
        Promise.resolve({
          vectors: texts.map((text) => (text.includes('ship') ? [1, 0] : [0, 1])),
          model: 'e',
          dimensions: 2,
          tokens: 1,
        }),
    };
    const overrides = {
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: { semanticCache: { enabled: true, threshold: 0.9, maxEntries: 4 } },
    };
    const first = await start(dir, overrides, { llmProvider: llm, embeddingProvider: embed });
    try {
      const chat = resultsOf(
        await call(first.base, 'POST', '/llm/chat', {
          messages: [{ role: 'user', content: 'ship order' }],
        }),
      );
      assert.equal(chat.content, 'cached-answer');
      assert.equal(chat.cached, undefined);
      assert.equal(llmCalls, 1);
    } finally {
      await first.close();
    }

    const second = await start(dir, overrides, { llmProvider: llm, embeddingProvider: embed });
    try {
      const afterRestart = resultsOf(
        await call(second.base, 'POST', '/llm/chat', {
          messages: [{ role: 'user', content: 'ship parcel' }],
        }),
      );
      assert.equal(afterRestart.content, 'cached-answer');
      assert.equal(afterRestart.cached, true);
      assert.equal(llmCalls, 1);
      const usage = resultsOf(await call(second.base, 'GET', '/ai/usage'));
      assert.deepEqual(usage.semanticCache, {
        enabled: true,
        scope: 'tenant',
        threshold: 0.9,
        maxEntries: 4,
        entries: 1,
        hits: 1,
        misses: 1,
        savedTokens: 5,
      });
    } finally {
      await second.close();
    }

    const statePath = join(dir, AI_STATE_FILENAME);
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    assert.ok('semanticCache' in persisted);
    writeFileSync(
      statePath,
      JSON.stringify({ ...persisted, semanticCache: { entries: 'x', stats: {} } }),
      'utf8',
    );
    const config = parseUserConfig({
      dataDir: dir,
      llm: { enabled: false },
      embedding: { enabled: false },
      ai: { semanticCache: { enabled: true } },
    });
    assertNova(
      () => createAiPlane(config, { llmProvider: llm, embeddingProvider: embed }),
      'E_AI_STATE_CORRUPT',
      'semanticCache.entries must be an array',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
