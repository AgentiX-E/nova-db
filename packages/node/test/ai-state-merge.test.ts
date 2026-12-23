import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import type { LlmChatResponse } from '@agentix-e/novadb-specs';
import {
  AI_STATE_FILENAME,
  AI_STATE_VERSION,
  AiStateStore,
  AiUsageLedger,
  EmbeddingCache,
  SemanticCache,
  createAiPlane,
  mergeLedgerState,
  type EmbeddingProvider,
  type LlmProvider,
  type PersistedAiState,
} from '@agentix-e/novadb-extension-ai';

/** Base snapshot and append-only journal concatenated, for raw persistence assertions. */
function readStateText(path: string): string {
  const base = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const journalPath = `${path}.journal`;
  return base + (existsSync(journalPath) ? readFileSync(journalPath, 'utf8') : '');
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertNova(fn: () => unknown, code: string, detail?: string | RegExp): NovaError {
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

async function assertNovaRejects(
  promise: Promise<unknown>,
  code: string,
  detail?: string | RegExp,
): Promise<NovaError> {
  let captured: unknown;
  await assert.rejects(promise, (error: unknown) => {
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

interface Counters {
  llm: number;
  embedding: number;
}

function fakeProviders(counters: Counters): {
  readonly llmProvider: LlmProvider;
  readonly embeddingProvider: EmbeddingProvider;
} {
  const llmProvider: LlmProvider = {
    id: 'fake-llm',
    kind: 'fake',
    model: 'm1',
    capabilities: () => ['chat'],
    complete: (request) => {
      counters.llm += 1;
      const lastUser = [...request.messages].reverse().find((message) => message.role === 'user');
      return Promise.resolve({
        content: `${lastUser?.content ?? 'none'}-answer`,
        reasoningContent: null,
        finishReason: 'stop',
        model: 'm1',
        usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
      });
    },
  };
  const embeddingProvider: EmbeddingProvider = {
    id: 'fake-embed',
    kind: 'fake',
    model: 'e1',
    dimensions: 2,
    capabilities: () => ['embed'],
    embed: (texts) => {
      counters.embedding += 1;
      return Promise.resolve({
        vectors: texts.map((text) => (text.includes('alpha') ? [1, 0] : [0, 1])),
        model: 'e1',
        dimensions: 2,
        tokens: texts.length * 2,
      });
    },
  };
  return { llmProvider, embeddingProvider };
}

function aiConfig(dir: string, semanticEnabled = true) {
  return parseUserConfig({
    dataDir: dir,
    llm: { enabled: false },
    embedding: { enabled: false },
    ai: {
      semanticCache: { enabled: semanticEnabled, threshold: 0.92, maxEntries: 4 },
      embedding: { cache: { enabled: true, maxEntries: 8 } },
      budget: {
        enabled: true,
        maxTokensPerTenant: 1000,
        maxTokensPerRun: 0,
        promptPerMillionCny: 10,
        completionPerMillionCny: 20,
        embeddingPerMillionCny: 5,
      },
    },
  });
}

function ledgerLlm(value: unknown, tenant: string): Record<string, unknown> {
  const tenants = asRecord(asRecord(asRecord(value).ledger).tenants);
  return asRecord(asRecord(tenants[tenant]).llm);
}

function validState(): PersistedAiState {
  return {
    version: AI_STATE_VERSION,
    ledger: { tenants: {} },
    cache: { entries: [], stats: {} },
    semanticCache: { entries: [], stats: {} },
    providers: { llm: [], embedding: [] },
  };
}

function response(content: string, totalTokens: number): LlmChatResponse {
  return {
    content,
    reasoningContent: null,
    finishReason: 'stop',
    model: 'm',
    usage: { promptTokens: 1, completionTokens: totalTokens - 1, totalTokens },
  };
}

test('AI state store serializes writers with a cross-process file lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-lock-'));
  const path = join(dir, AI_STATE_FILENAME);
  const lockPath = `${path}.lock`;
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(lockPath)}, JSON.stringify({ pid: process.pid, at: Date.now() })); process.stdout.write('locked'); setTimeout(() => {}, 15000);`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      child.once('error', reject);
    });
    const store = new AiStateStore({ enabled: true, path, lockTimeoutMs: 40, lockRetryMs: 5 });
    const started = Date.now();
    assertNova(
      () => store.save(validState()),
      'E_AI_STATE_LOCKED',
      'ai state file is locked by another process',
    );
    assert.equal(Date.now() - started >= 30, true);
    assert.equal(existsSync(lockPath), true);
    assert.equal(existsSync(path), false);
    child.kill();
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    rmSync(lockPath, { force: true });
    store.save(validState());
    assert.equal(existsSync(lockPath), false);
    assert.deepEqual(store.load(), validState());

    const lockedContents = [
      JSON.stringify({ pid: 1, at: Date.now() - 60_000 }),
      'not json',
      '[]',
      JSON.stringify({ pid: 1 }),
      JSON.stringify({ at: null }),
      '{"at":1e999}',
    ];
    const reclaim = new AiStateStore({
      enabled: true,
      path,
      lockStaleMs: 1000,
      lockTimeoutMs: 60,
      lockRetryMs: 5,
    });
    for (const content of lockedContents) {
      writeFileSync(lockPath, content, 'utf8');
      reclaim.save(validState());
      assert.equal(existsSync(lockPath), false);
    }
    writeFileSync(lockPath, JSON.stringify({ pid: 1, at: Date.now() }), 'utf8');
    assertNova(
      () => reclaim.save(validState()),
      'E_AI_STATE_LOCKED',
      'ai state file is locked by another process',
    );
    rmSync(lockPath, { force: true });

    const directoryLock = join(dir, 'dir-lock.json.lock');
    mkdirSync(directoryLock);
    const dirLockStore = new AiStateStore({
      enabled: true,
      path: join(dir, 'dir-lock.json'),
      lockTimeoutMs: 20,
      lockRetryMs: 5,
    });
    assertNova(
      () => dirLockStore.save(validState()),
      'E_AI_STATE_LOCKED',
      'ai state file is locked by another process',
    );

    const longPath = join(dir, `${'x'.repeat(252)}.json`);
    const longStore = new AiStateStore({ enabled: true, path: longPath, lockTimeoutMs: 10 });
    assertNova(
      () => longStore.save(validState()),
      'E_AI_STATE_PERSIST_FAILED',
      /unable to acquire AI state lock|unable to persist AI state/,
    );

    const fileParent = join(dir, 'not-a-directory');
    writeFileSync(fileParent, 'x', 'utf8');
    const parentStore = new AiStateStore({
      enabled: true,
      path: join(fileParent, AI_STATE_FILENAME),
    });
    assertNova(
      () => parentStore.save(validState()),
      'E_AI_STATE_PERSIST_FAILED',
      /unable to persist AI state/,
    );
  } finally {
    if (child.exitCode === null) child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI state store merge runs under lock and never clobbers corrupt state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-merge-store-'));
  try {
    const path = join(dir, AI_STATE_FILENAME);
    const store = new AiStateStore({ enabled: true, path });
    const base = validState();
    let calls = 0;
    const created = store.save(base, () => {
      calls += 1;
      return base;
    });
    assert.equal(calls, 0);
    assert.deepEqual(created, base);

    const incoming: PersistedAiState = {
      ...validState(),
      ledger: { tenants: { beta: {} } },
    };
    const mergedOutcome = store.save(incoming, (current, next) => {
      calls += 1;
      assert.deepEqual(current, base);
      assert.deepEqual(next, incoming);
      return { ...validState(), ledger: { tenants: { alpha: {}, beta: {} } } };
    });
    assert.equal(calls, 1);
    assert.deepEqual(store.load(), mergedOutcome);

    const disabled = new AiStateStore({ enabled: false, path: join(dir, 'off.json') });
    const passthrough = disabled.save(incoming, () => {
      calls += 1;
      return base;
    });
    assert.equal(calls, 1);
    assert.deepEqual(passthrough, incoming);

    writeFileSync(path, '{bad', 'utf8');
    assertNova(
      () => store.save(incoming, (current) => current),
      'E_AI_STATE_CORRUPT',
      'state file is not valid JSON',
    );
    assert.equal(readFileSync(path, 'utf8'), '{bad');
    assert.equal(existsSync(`${path}.tmp`), false);

    writeFileSync(path, JSON.stringify(base), 'utf8');
    assertNova(
      () =>
        store.save(incoming, () => {
          throw new NovaError('E_AI_BAD_REQUEST', 'merge failed');
        }),
      'E_AI_BAD_REQUEST',
      'merge failed',
    );
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), base);
    assert.equal(existsSync(`${path}.tmp`), false);

    const unreadableDir = join(dir, 'dir-current');
    mkdirSync(unreadableDir);
    const unreadable = new AiStateStore({ enabled: true, path: unreadableDir });
    assertNova(
      () => unreadable.save(incoming, (current) => current),
      'E_AI_STATE_CORRUPT',
      /state file cannot be read/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usage ledger merges pending tenant deltas onto persisted totals', () => {
  const config = parseUserConfig({
    dataDir: '/tmp/novadb-ai-ledger-merge',
    ai: {
      budget: {
        enabled: true,
        maxTokensPerTenant: 100000,
        promptPerMillionCny: 1,
        completionPerMillionCny: 2,
        embeddingPerMillionCny: 0.5,
      },
    },
  });
  const ledger = new AiUsageLedger(config.ai.budget);
  ledger.recordLlm('acme', 'r1', { promptTokens: 1, completionTokens: 2, totalTokens: 3 });
  ledger.recordLlm('acme', 'r1', { promptTokens: 2, completionTokens: 1, totalTokens: 3 });
  ledger.recordEmbedding('acme', 4);
  ledger.recordEmbeddingCacheHit('acme', 2);
  ledger.recordLlm('beta', undefined, { promptTokens: 1, completionTokens: 1, totalTokens: 2 });
  const pending = ledger.exportPendingState();
  assert.deepEqual(pending, ledger.exportState());
  ledger.clearPending();
  assert.deepEqual(ledger.exportPendingState(), { tenants: {} });

  const current = {
    tenants: {
      acme: {
        llm: {
          calls: 5,
          promptTokens: 10,
          completionTokens: 20,
          totalTokens: 30,
          costMicros: 50,
        },
        embedding: {
          requests: 4,
          cachedRequests: 1,
          tokens: 8,
          cachedTokensSaved: 2,
          costMicros: 4,
        },
        runs: { r1: 9 },
      },
    },
  };
  const merged = mergeLedgerState(current, {
    tenants: {
      acme: {
        llm: {
          calls: 2,
          promptTokens: 3,
          completionTokens: 3,
          totalTokens: 6,
          costMicros: 9,
        },
        embedding: {
          requests: 1,
          cachedRequests: 1,
          tokens: 4,
          cachedTokensSaved: 2,
          costMicros: 2,
        },
        runs: { r1: 6 },
      },
      beta: {
        llm: {
          calls: 1,
          promptTokens: 1,
          completionTokens: 1,
          totalTokens: 2,
          costMicros: 3,
        },
        embedding: {
          requests: 0,
          cachedRequests: 0,
          tokens: 0,
          cachedTokensSaved: 0,
          costMicros: 0,
        },
        runs: {},
      },
    },
  });
  assert.deepEqual(merged, {
    tenants: {
      acme: {
        llm: {
          calls: 7,
          promptTokens: 13,
          completionTokens: 23,
          totalTokens: 36,
          costMicros: 59,
        },
        embedding: {
          requests: 5,
          cachedRequests: 2,
          tokens: 12,
          cachedTokensSaved: 4,
          costMicros: 6,
        },
        runs: { r1: 15 },
      },
      beta: {
        llm: {
          calls: 1,
          promptTokens: 1,
          completionTokens: 1,
          totalTokens: 2,
          costMicros: 3,
        },
        embedding: {
          requests: 0,
          cachedRequests: 0,
          tokens: 0,
          cachedTokensSaved: 0,
          costMicros: 0,
        },
        runs: {},
      },
    },
  });
  assertNova(
    () => mergeLedgerState(null, { tenants: {} }),
    'E_AI_STATE_CORRUPT',
    'ledger must be an object',
  );
});

test('embedding cache merges pending entries, counters, LRU order and bounds', () => {
  const base = new EmbeddingCache(3);
  base.set('t1', 'm', 2, 'a', { vector: [1, 0], dimensions: 2, tokens: 1 });
  base.set('t1', 'm', 2, 'b', { vector: [0, 1], dimensions: 2, tokens: 2 });
  const current = base.exportState();
  const writer = new EmbeddingCache(3);
  writer.set('t1', 'm', 2, 'b', { vector: [0, 1], dimensions: 2, tokens: 20 });
  writer.get('t1', 'm', 2, 'missing');
  writer.set('t2', 'm', 2, 'c', { vector: [1, 1], dimensions: 2, tokens: 3 });
  writer.get('t2', 'm', 2, 'c');
  const pending = writer.exportPendingState();
  assert.equal(pending.entries.length, 2);
  const merged = writer.mergeState(current, pending);
  assert.equal(merged.entries.length, 3);
  assert.deepEqual(
    merged.entries.map((entry) => entry.tokens),
    [1, 20, 3],
  );
  assert.deepEqual(merged.stats, {
    t1: { hits: 0, misses: 1, savedTokens: 0 },
    t2: { hits: 1, misses: 0, savedTokens: 3 },
  });
  const reader = new EmbeddingCache(3);
  reader.restoreState(merged);
  assert.deepEqual(reader.snapshot('t1'), {
    enabled: true,
    scope: 'tenant',
    maxEntries: 3,
    entries: 2,
    hits: 0,
    misses: 1,
    savedTokens: 0,
  });
  assert.equal(reader.snapshot('t2').entries, 1);

  const bounded = new EmbeddingCache(2);
  bounded.set('t1', 'm', 2, 'c', { vector: [1, 1], dimensions: 2, tokens: 4 });
  const boundedMerge = bounded.mergeState(current, bounded.exportPendingState());
  assert.equal(boundedMerge.entries.length, 2);
  assert.deepEqual(
    boundedMerge.entries.map((entry) => entry.tokens),
    [2, 4],
  );
  writer.clearPending();
  assert.deepEqual(writer.exportPendingState(), { entries: [], stats: {} });
  assertNova(
    () => new EmbeddingCache(2).mergeState(null, { entries: [], stats: {} }),
    'E_AI_STATE_CORRUPT',
    'cache must be an object',
  );
});

test('semantic cache merges pending entries, counters, LRU order and bounds', () => {
  const base = new SemanticCache(3);
  base.set('t1', 'b1', 'alpha', [1, 0], response('a', 5));
  const current = base.exportState();
  const writer = new SemanticCache(3);
  writer.restoreState(current);
  writer.set('t1', 'b1', 'alpha', [1, 0], response('a2', 6));
  writer.set('t2', 'b2', 'beta', [0, 1], response('b', 7));
  const hit = writer.lookup('t1', 'b1', [1, 0], 0.9);
  assert.equal(hit?.similarity, 1);
  assert.equal(writer.lookup('t1', 'b1', [0, 1], 0.9), null);
  assert.equal(writer.lookup('t3', 'b3', [1, 0], 0.9), null);
  const merged = writer.mergeState(current, writer.exportPendingState());
  assert.equal(merged.entries.length, 2);
  assert.deepEqual(
    merged.entries.map((entry) => entry.tenant),
    ['t2', 't1'],
  );
  assert.equal(merged.entries[1]?.response.content, 'a2');
  assert.deepEqual(merged.stats, {
    t1: { hits: 1, misses: 1, savedTokens: 6 },
    t3: { hits: 0, misses: 1, savedTokens: 0 },
  });
  const reader = new SemanticCache(3);
  reader.restoreState(merged);
  assert.deepEqual(reader.snapshot('t2'), {
    entries: 1,
    hits: 0,
    misses: 0,
    savedTokens: 0,
  });

  const boundedBase = new SemanticCache(2);
  boundedBase.set('t1', 'b', 'alpha', [1, 0], response('a', 1));
  const boundedCurrent = boundedBase.exportState();
  const boundedWriter = new SemanticCache(2);
  boundedWriter.set('t1', 'b', 'beta', [0, 1], response('b', 2));
  boundedWriter.set('t1', 'b', 'gamma', [1, 1], response('g', 3));
  const boundedMerge = boundedWriter.mergeState(
    boundedCurrent,
    boundedWriter.exportPendingState(),
  );
  assert.equal(boundedMerge.entries.length, 2);
  assert.deepEqual(
    boundedMerge.entries.map((entry) => entry.response.content),
    ['b', 'g'],
  );
  const legacy = boundedWriter.mergeState(undefined, { entries: [], stats: {} });
  assert.deepEqual(legacy, { entries: [], stats: {} });
  writer.clearPending();
  assert.deepEqual(writer.exportPendingState(), { entries: [], stats: {} });
  assertNova(
    () => new SemanticCache(2).mergeState(null, { entries: [], stats: {} }),
    'E_AI_STATE_CORRUPT',
    'semanticCache must be an object',
  );
});

test('concurrent AI planes merge semantic cache, embedding cache and ledger deltas', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-plane-merge-'));
  try {
    const counters: Counters = { llm: 0, embedding: 0 };
    const injections = fakeProviders(counters);
    const config = aiConfig(dir);
    const first = createAiPlane(config, injections);
    const second = createAiPlane(config, injections);

    const chatA = await first.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    assert.equal(chatA.content, 'alpha-answer');
    assert.equal(chatA.cached, undefined);
    assert.equal(counters.llm, 1);

    const chatB = await second.chat('t1', { messages: [{ role: 'user', content: 'beta' }] });
    assert.equal(chatB.content, 'beta-answer');
    assert.equal(counters.llm, 2);

    const shared = await second.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    assert.equal(shared.content, 'alpha-answer');
    assert.equal(shared.cached, true);
    assert.equal(counters.llm, 2);

    const probe = createAiPlane(config, injections);
    assert.equal(probe.usage('t1').semanticCache.entries, 2);

    const stale = await first.chat('t1', { messages: [{ role: 'user', content: 'beta' }] });
    assert.equal(stale.content, 'beta-answer');
    assert.equal(stale.cached, true);
    assert.equal(counters.llm, 2);

    const hitBeta = await first.chat('t1', { messages: [{ role: 'user', content: 'beta' }] });
    assert.equal(hitBeta.content, 'beta-answer');
    assert.equal(hitBeta.cached, true);
    assert.equal(counters.llm, 2);

    const hitAlpha = await first.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    assert.equal(hitAlpha.content, 'alpha-answer');
    assert.equal(hitAlpha.cached, true);
    assert.equal(counters.llm, 2);

    const reader = createAiPlane(config, injections);
    const usage = reader.usage('t1');
    assert.deepEqual(usage.usage.llm, {
      calls: 2,
      promptTokens: 4,
      completionTokens: 6,
      totalTokens: 10,
      costMicros: 160,
    });
    assert.deepEqual(usage.usage.embedding, {
      requests: 2,
      cachedRequests: 4,
      tokens: 4,
      cachedTokensSaved: 8,
      costMicros: 20,
    });
    assert.deepEqual(usage.cache, {
      enabled: true,
      scope: 'tenant',
      maxEntries: 8,
      entries: 2,
      hits: 4,
      misses: 2,
      savedTokens: 8,
    });
    assert.deepEqual(usage.semanticCache, {
      enabled: true,
      scope: 'tenant',
      threshold: 0.92,
      maxEntries: 4,
      entries: 2,
      hits: 4,
      misses: 2,
      savedTokens: 20,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI planes merge runtime provider registrations and deduplicate conflicting ids', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-provider-merge-'));
  try {
    const config = aiConfig(dir, false);
    const first = createAiPlane(config);
    const second = createAiPlane(config);
    first.registerLlmProvider({
      id: 'llm-a',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'ma',
      priority: 2,
      timeoutMs: 1000,
    });
    second.registerLlmProvider({
      id: 'llm-b',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'mb',
      priority: 5,
      timeoutMs: 1000,
    });
    first.registerEmbeddingProvider({ id: 'emb-a', kind: 'local-hash', dimensions: 3, priority: 1 });
    second.registerEmbeddingProvider({
      id: 'emb-b',
      kind: 'http',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'eb',
      dimensions: 2,
      priority: 4,
    });
    const reader = createAiPlane(config);
    assert.deepEqual(
      reader.llmCapabilities().candidates.map((candidate) => candidate.id),
      ['llm-b', 'llm-a'],
    );
    assert.deepEqual(
      reader.embeddingCapabilities('default').candidates.map((candidate) => candidate.id),
      ['emb-b', 'emb-a'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const conflictDir = mkdtempSync(join(tmpdir(), 'novadb-ai-provider-conflict-'));
  try {
    const config = aiConfig(conflictDir, false);
    const first = createAiPlane(config);
    const second = createAiPlane(config);
    first.registerLlmProvider({
      id: 'shared-llm',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'old',
      priority: 1,
    });
    second.registerLlmProvider({
      id: 'shared-llm',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'new',
      priority: 2,
    });
    first.registerEmbeddingProvider({ id: 'shared-emb', kind: 'local-hash', dimensions: 2 });
    second.registerEmbeddingProvider({ id: 'shared-emb', kind: 'local-hash', dimensions: 5 });
    const persistedText = readStateText(join(conflictDir, AI_STATE_FILENAME));
    assert.equal(persistedText.includes('"model":"new"'), true);
    assert.equal(persistedText.includes('"dimensions":5'), true);
    const reader = createAiPlane(config);
    assert.equal(reader.llmCapabilities().candidates.length, 1);
    assert.equal(reader.embeddingCapabilities('default').candidates.length, 1);
  } finally {
    rmSync(conflictDir, { recursive: true, force: true });
  }
});

test('AI persist failures keep pending deltas for the next successful merge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-pending-retry-'));
  try {
    const counters: Counters = { llm: 0, embedding: 0 };
    const injections = fakeProviders(counters);
    const config = aiConfig(dir, false);
    const first = createAiPlane(config, injections);
    const statePath = join(dir, AI_STATE_FILENAME);
    const journalPath = `${statePath}.journal`;
    await first.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    assert.equal(counters.llm, 1);
    // A dangling journal symlink makes the read look empty while the append fails.
    symlinkSync(join(dir, 'missing-dir', 'journal-target'), journalPath);
    await assertNovaRejects(
      first.chat('t1', { messages: [{ role: 'user', content: 'beta' }] }),
      'E_AI_STATE_PERSIST_FAILED',
      /unable to persist AI state/,
    );
    assert.equal(counters.llm, 2);
    assert.equal(
      ledgerLlm(JSON.parse(readFileSync(statePath, 'utf8')), 't1').calls,
      1,
    );
    assert.equal(first.usage('t1').usage.llm.calls, 2);
    rmSync(journalPath, { force: true });

    const second = createAiPlane(config, injections);
    await second.chat('t1', { messages: [{ role: 'user', content: 'gamma' }] });
    assert.equal(counters.llm, 3);
    assert.equal(createAiPlane(config, injections).usage('t1').usage.llm.calls, 2);

    await first.chat('t1', { messages: [{ role: 'user', content: 'delta' }] });
    assert.equal(counters.llm, 4);
    const persisted = createAiPlane(config, injections).usage('t1').usage.llm;
    assert.equal(persisted.calls, 4);
    assert.equal(persisted.promptTokens, 8);
    assert.equal(persisted.completionTokens, 12);
    assert.equal(persisted.totalTokens, 20);
    assert.equal(first.usage('t1').usage.llm.calls, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('separate AI plane processes merge concurrent state without clobbering', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-multiproc-'));
  try {
    const counters: Counters = { llm: 0, embedding: 0 };
    const injections = fakeProviders(counters);
    const config = aiConfig(dir);
    const parent = createAiPlane(config, injections);
    const configUrl = pathToFileURL(resolve(import.meta.dirname, '../src/config.ts')).href;
    const script = `
import { parseUserConfig } from ${JSON.stringify(configUrl)};
import { createAiPlane } from '@agentix-e/novadb-extension-ai';
import { createInterface } from 'node:readline';
const counters = { llm: 0, embedding: 0 };
const llmProvider = {
  id: 'child-llm',
  kind: 'fake',
  model: 'm1',
  capabilities: () => ['chat'],
  complete: (request) => {
    counters.llm += 1;
    const lastUser = [...request.messages].reverse().find((message) => message.role === 'user');
    return Promise.resolve({
      content: (lastUser ? lastUser.content : 'none') + '-answer',
      reasoningContent: null,
      finishReason: 'stop',
      model: 'm1',
      usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
    });
  },
};
const embeddingProvider = {
  id: 'child-embed',
  kind: 'fake',
  model: 'e1',
  dimensions: 2,
  capabilities: () => ['embed'],
  embed: (texts) =>
    Promise.resolve({
      vectors: texts.map((text) => (text.includes('alpha') ? [1, 0] : [0, 1])),
      model: 'e1',
      dimensions: 2,
      tokens: texts.length * 2,
    }),
};
const config = parseUserConfig({
  dataDir: process.argv[1],
  llm: { enabled: false },
  embedding: { enabled: false },
  ai: {
    semanticCache: { enabled: true, threshold: 0.92, maxEntries: 4 },
    embedding: { cache: { enabled: true, maxEntries: 8 } },
    budget: { enabled: true, maxTokensPerTenant: 1000, maxTokensPerRun: 0, promptPerMillionCny: 10, completionPerMillionCny: 20, embeddingPerMillionCny: 5 },
  },
});
const plane = createAiPlane(config, { llmProvider, embeddingProvider });
const first = await plane.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
process.stdout.write(JSON.stringify({ ready: true, content: first.content, cached: first.cached === true, calls: counters.llm }) + '\\n');
const lines = createInterface({ input: process.stdin });
lines.once('line', async () => {
  const second = await plane.chat('t1', { messages: [{ role: 'user', content: 'beta' }] });
  const usage = plane.usage('t1');
  process.stdout.write(JSON.stringify({
    done: true,
    content: second.content,
    cached: second.cached === true,
    calls: counters.llm,
    llmCalls: usage.usage.llm.calls,
    entries: usage.semanticCache.entries,
    hits: usage.semanticCache.hits,
    misses: usage.semanticCache.misses,
  }) + '\\n');
  process.exit(0);
});
`;
    const child = spawn(
      process.execPath,
      ['--conditions=development', '--input-type=module', '-e', script, dir],
      { cwd: resolve(import.meta.dirname, '..'), stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    let buffer = '';
    const waiters = new Map<string, (message: Record<string, unknown>) => void>();
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim().length === 0) continue;
        const message = JSON.parse(line) as Record<string, unknown>;
        const kind = message.ready === true ? 'ready' : 'done';
        waiters.get(kind)?.(message);
        waiters.delete(kind);
      }
    });
    const ready = await new Promise<Record<string, unknown>>((resolvePromise, reject) => {
      waiters.set('ready', resolvePromise);
      child.once('error', reject);
      child.once('exit', (code) => {
        if (code !== null && code !== 0) reject(new Error(`child exited ${code}: ${stderr}`));
      });
    });
    assert.equal(ready.content, 'alpha-answer');
    assert.equal(ready.calls, 1);

    const parentChat = await parent.chat('t1', { messages: [{ role: 'user', content: 'beta' }] });
    assert.equal(parentChat.content, 'beta-answer');
    const parentUsage = parent.usage('t1');
    assert.equal(parentUsage.usage.llm.calls, 2);
    assert.equal(parentUsage.semanticCache.entries, 2);

    const donePromise = new Promise<Record<string, unknown>>((resolvePromise) => {
      waiters.set('done', resolvePromise);
    });
    child.stdin.write('go\n');
    const done = await donePromise;
    const exitCode = await new Promise<number | null>((resolvePromise) => {
      child.once('exit', (code) => resolvePromise(code));
    });
    assert.equal(exitCode, 0, stderr);
    assert.equal(done.content, 'beta-answer');
    assert.equal(done.cached, true);
    assert.equal(done.calls, 1);
    assert.equal(done.llmCalls, 2);
    assert.equal(done.entries, 2);
    assert.equal(done.hits, 1);
    assert.equal(done.misses, 2);

    const hit = await parent.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    assert.equal(hit.content, 'alpha-answer');
    assert.equal(hit.cached, true);
    assert.equal(counters.llm, 1);

    const reader = createAiPlane(config, injections);
    const usage = reader.usage('t1');
    assert.equal(usage.usage.llm.calls, 2);
    assert.equal(usage.semanticCache.entries, 2);
    assert.equal(usage.semanticCache.hits, 2);
    assert.equal(usage.semanticCache.misses, 2);
    assert.equal(usage.semanticCache.savedTokens, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
