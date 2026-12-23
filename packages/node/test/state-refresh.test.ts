import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { Engine, type EngineLimits } from '../src/store/engine.ts';
import type { LlmChatResponse } from '@agentix-e/novadb-specs';
import {
  AI_STATE_FILENAME,
  AI_STATE_VERSION,
  AiStateStore,
  createAiPlane,
  type EmbeddingProvider,
  type LlmProvider,
  type PersistedAiState,
} from '@agentix-e/novadb-extension-ai';
import {
  WORKBENCH_STATE_FILENAME,
  WORKBENCH_STATE_VERSION,
  WorkbenchService,
  WorkbenchStateStore,
  type PersistedWorkbenchState,
} from '@agentix-e/novadb-extension-workbench';

const LIMITS: EngineLimits = {
  maxItemBytes: 262_144,
  maxBatchItems: 1000,
  defaultPageSize: 100,
  maxPageSize: 1000,
};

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

function assertNova(fn: () => unknown, code: string, detail?: string | RegExp): void {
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
}

function aiState(ledger: unknown): PersistedAiState {
  return {
    version: AI_STATE_VERSION,
    ledger,
    cache: { entries: [], stats: {} },
    semanticCache: { entries: [], stats: {} },
    providers: { llm: [], embedding: [] },
  };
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

function aiConfig(dir: string, maxTokensPerTenant = 1000) {
  return parseUserConfig({
    dataDir: dir,
    llm: { enabled: false },
    embedding: { enabled: false },
    ai: {
      semanticCache: { enabled: true, threshold: 0.92, maxEntries: 4 },
      embedding: { cache: { enabled: true, maxEntries: 8 } },
      budget: {
        enabled: true,
        maxTokensPerTenant,
        maxTokensPerRun: 0,
        promptPerMillionCny: 10,
        completionPerMillionCny: 20,
        embeddingPerMillionCny: 5,
      },
    },
  });
}

test('AI state store snapshot reports external changes and skips unchanged files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-snapshot-'));
  try {
    const disabled = new AiStateStore({ enabled: false, path: join(dir, 'disabled.json') });
    assert.equal(disabled.snapshot(), null);

    const path = join(dir, AI_STATE_FILENAME);
    const store = new AiStateStore({ enabled: true, path });
    assert.equal(store.snapshot(), null);
    assert.equal(store.snapshot(), null);

    const stateA = aiState({ tenants: { t1: { calls: 1 } } });
    new AiStateStore({ enabled: true, path }).save(stateA);
    assert.deepEqual(store.snapshot(), stateA);
    assert.equal(store.snapshot(), null);

    const stateB = aiState({ tenants: { t1: { calls: 2 } } });
    store.save(stateB);
    assert.equal(store.snapshot(), null);
    const reader = new AiStateStore({ enabled: true, path });
    assert.deepEqual(reader.snapshot(), stateB);
    assert.equal(reader.snapshot(), null);
    assert.deepEqual(new AiStateStore({ enabled: true, path }).load(), stateB);

    unlinkSync(path);
    assert.equal(store.snapshot(), null);
    writeFileSync(path, `${JSON.stringify(stateA)}\n`, 'utf8');
    assert.deepEqual(store.snapshot(), stateA);

    unlinkSync(path);
    mkdirSync(path);
    assertNova(
      () => store.snapshot(),
      'E_AI_STATE_CORRUPT',
      /state file cannot be read/,
    );

    const blockedParent = join(dir, 'plain-file');
    writeFileSync(blockedParent, 'not a directory', 'utf8');
    const blocked = new AiStateStore({ enabled: true, path: join(blockedParent, 'state.json') });
    assert.equal(blocked.snapshot(), null);
    assert.equal(blocked.load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench state store snapshot reports external changes and rejects unreadable files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-snapshot-'));
  try {
    const disabled = new WorkbenchStateStore({ enabled: false, path: join(dir, 'disabled.json') });
    assert.equal(disabled.snapshot(), null);

    const path = join(dir, WORKBENCH_STATE_FILENAME);
    const store = new WorkbenchStateStore({ enabled: true, path });
    assert.equal(store.snapshot(), null);

    const first: PersistedWorkbenchState = {
      version: WORKBENCH_STATE_VERSION,
      tenants: { t1: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } },
    };
    new WorkbenchStateStore({ enabled: true, path }).save(first);
    assert.deepEqual(store.snapshot(), first);
    assert.equal(store.snapshot(), null);

    const second: PersistedWorkbenchState = {
      version: WORKBENCH_STATE_VERSION,
      tenants: { t1: { links: { epoch: 1, seq: 2, channels: [] }, audit: [] } },
    };
    store.save(second);
    assert.equal(store.snapshot(), null);
    const reader = new WorkbenchStateStore({ enabled: true, path });
    assert.deepEqual(reader.snapshot(), second);
    assert.deepEqual(new WorkbenchStateStore({ enabled: true, path }).load(), second);

    unlinkSync(path);
    assert.equal(store.snapshot(), null);
    mkdirSync(path);
    assertNova(
      () => store.snapshot(),
      'E_WORKBENCH_STATE_CORRUPT',
      /state file cannot be read/,
    );

    const blockedParent = join(dir, 'plain-file');
    writeFileSync(blockedParent, 'not a directory', 'utf8');
    const blocked = new WorkbenchStateStore({
      enabled: true,
      path: join(blockedParent, 'state.json'),
    });
    assert.equal(blocked.snapshot(), null);
    assert.equal(blocked.load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI planes refresh shared state on reads and enforce the shared budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-refresh-'));
  try {
    const counters: Counters = { llm: 0, embedding: 0 };
    const injections = fakeProviders(counters);
    const config = aiConfig(dir);
    const first = createAiPlane(config, injections);
    const second = createAiPlane(config, injections);

    const answer = await first.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    assert.equal(answer.content, 'alpha-answer');
    assert.equal(counters.llm, 1);
    assert.equal(counters.embedding, 1);

    const statePath = join(dir, AI_STATE_FILENAME);
    const beforeRead = readFileSync(statePath, 'utf8');
    const seen = second.usage('t1');
    assert.deepEqual(seen, first.usage('t1'));
    assert.equal(seen.usage.llm.calls, 1);
    assert.equal(seen.semanticCache.entries, 1);
    assert.equal(readFileSync(statePath, 'utf8'), beforeRead);

    const reused = await second.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    assert.equal(reused.content, 'alpha-answer');
    assert.equal(reused.cached, true);
    assert.equal(counters.llm, 1);
    assert.equal(counters.embedding, 1);

    const embedded = await second.embed('t1', { input: ['alpha'] });
    assert.deepEqual(embedded.usage, { tokens: 0, requests: 0, cacheHits: 1 });
    assert.equal(counters.embedding, 1);

    writeFileSync(statePath, '{bad', 'utf8');
    assertNova(
      () => first.usage('t1'),
      'E_AI_STATE_CORRUPT',
      'state file is not valid JSON',
    );
    writeFileSync(statePath, beforeRead, 'utf8');
    assert.equal(first.usage('t1').usage.llm.calls, 1);
    unlinkSync(statePath);
    assert.equal(first.usage('t1').usage.llm.calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const budgetDir = mkdtempSync(join(tmpdir(), 'novadb-ai-refresh-budget-'));
  try {
    const counters: Counters = { llm: 0, embedding: 0 };
    const injections = fakeProviders(counters);
    const config = aiConfig(budgetDir, 5);
    const first = createAiPlane(config, injections);
    const second = createAiPlane(config, injections);
    await first.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    assert.equal(counters.llm, 1);
    await assert.rejects(
      second.chat('t1', { messages: [{ role: 'user', content: 'beta' }] }),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_AI_BUDGET_EXCEEDED');
        return true;
      },
    );
    assert.equal(counters.llm, 1);
  } finally {
    rmSync(budgetDir, { recursive: true, force: true });
  }
});

test('workbench services refresh shared views, result sets, links and audit on reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-refresh-'));
  const engineDir = join(dir, 'engine');
  mkdirSync(engineDir);
  const statePath = join(dir, 'state.json');
  const channels = [{ channel: 'selection.class', type: 'id' as const }];
  const options = { statePath, linkChannels: channels, auditEnabled: true };
  try {
    const engine = Engine.open({ dataDir: engineDir, fsync: false, limits: LIMITS });
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } }, undefined, 't1');
    engine.putItem('sales', { partitionKey: 'East' }, { region: 'East', revenue: 120 }, { tenant: 't1' });
    engine.putItem('sales', { partitionKey: 'West' }, { region: 'West', revenue: 80 }, { tenant: 't1' });
    const first = new WorkbenchService(engine, options);
    const second = new WorkbenchService(engine, options);

    first.storeDescriptor('t1', {
      viewId: 'view-a',
      kind: 'chart.board',
      payload: { queryRef: 'query:a' },
    });
    assert.deepEqual(second.listViews('t1').map((view) => view.viewId), ['view-a']);
    assert.equal(second.getView('t1', 'view-a', {}, []).view.kind, 'chart.board');
    first.linkPublish('t1', { channel: 'selection.class', value: 'one', viewId: 'view-a' });
    assert.deepEqual(second.linkSnapshot('t1'), {
      epoch: 0,
      seq: 1,
      channels: [{ channel: 'selection.class', type: 'id', value: 'one' }],
    });

    const compiled = first.compileChart('t1', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    const chartId = compiled.view.viewId;
    const queryRef = String(compiled.view.payload.queryRef);
    assert.deepEqual(second.listViews('t1').map((view) => view.viewId), ['view-a', chartId]);
    assert.equal(second.getData('t1', queryRef).rowCount, 2);

    const settled = readFileSync(statePath, 'utf8');
    second.listViews('t1');
    second.getView('t1', chartId, {}, []);
    second.linkSnapshot('t1');
    second.audit('t1');
    assert.equal(readFileSync(statePath, 'utf8'), settled);

    const streamed = second.stream('t1', chartId);
    assert.equal(streamed.includes('RUN_FINISHED'), true);
    const audit = first.audit('t1');
    assert.equal(audit.length, 1);
    assert.deepEqual(audit.verification, { ok: true });
    assert.equal(first.replay('t1').applied, 1);

    assert.deepEqual(second.deleteView('t1', 'view-a'), { removed: 'view-a', evictedQueryRefs: [] });
    assert.deepEqual(first.listViews('t1').map((view) => view.viewId), [chartId]);

    writeFileSync(statePath, '{bad', 'utf8');
    assertNova(
      () => first.listViews('t1'),
      'E_WORKBENCH_STATE_CORRUPT',
      'state file is not valid JSON',
    );
    const snapshot = JSON.parse(settled) as Record<string, unknown>;
    delete snapshot.journal;
    writeFileSync(statePath, JSON.stringify(snapshot), 'utf8');
    assert.deepEqual(
      first.listViews('t1').map((view) => view.viewId),
      ['view-a'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real subprocess state writes become visible to long-lived planes without writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-state-refresh-child-'));
  try {
    const counters: Counters = { llm: 0, embedding: 0 };
    const injections = fakeProviders(counters);
    const config = aiConfig(dir);
    const plane = createAiPlane(config, injections);
    assert.equal(plane.usage('t1').usage.llm.calls, 0);
    const configUrl = new URL('../src/config.ts', import.meta.url).href;
    const script = `
import { parseUserConfig } from ${JSON.stringify(configUrl)};
import { createAiPlane } from '@agentix-e/novadb-extension-ai';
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
const llmProvider = {
  id: 'child-llm',
  kind: 'fake',
  model: 'm1',
  capabilities: () => ['chat'],
  complete: (request) =>
    Promise.resolve({
      content: (request.messages[0]?.content ?? 'none') + '-answer',
      reasoningContent: null,
      finishReason: 'stop',
      model: 'm1',
      usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
    }),
};
const embeddingProvider = {
  id: 'child-embed',
  kind: 'fake',
  model: 'e1',
  dimensions: 2,
  capabilities: () => ['embed'],
  embed: (texts) => Promise.resolve({ vectors: texts.map(() => [1, 0]), model: 'e1', dimensions: 2, tokens: texts.length * 2 }),
};
const child = createAiPlane(config, { llmProvider, embeddingProvider });
const answer = await child.chat('t1', { messages: [{ role: 'user', content: 'gamma' }] });
process.stdout.write(JSON.stringify({ content: answer.content, calls: child.usage('t1').usage.llm.calls }) + '\\n');
`;
    const child = spawn(
      process.execPath,
      ['--conditions=development', '--input-type=module', '-e', script, dir],
      { cwd: resolve(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const exitCode = await new Promise<number | null>((resolvePromise) => {
      child.once('exit', (code) => resolvePromise(code));
    });
    assert.equal(exitCode, 0, stderr);
    const result = asRecord(JSON.parse(stdout.trim()));
    assert.equal(result.content, 'gamma-answer');
    assert.equal(result.calls, 1);

    const statePath = join(dir, AI_STATE_FILENAME);
    const written = readFileSync(statePath, 'utf8');
    const usage = plane.usage('t1');
    assert.equal(usage.usage.llm.calls, 1);
    assert.equal(usage.semanticCache.entries, 1);
    assert.equal(readFileSync(statePath, 'utf8'), written);

    const cached = await plane.chat('t1', { messages: [{ role: 'user', content: 'gamma' }] });
    assert.equal(cached.content, 'gamma-answer');
    assert.equal(cached.cached, true);
    assert.equal(counters.llm, 0);
    assert.equal(counters.embedding, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real subprocess reads observe workbench views written after startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-refresh-child-'));
  const statePath = join(dir, WORKBENCH_STATE_FILENAME);
  const channels = [{ channel: 'selection.class', type: 'id' as const }];
  const script = `
import { WorkbenchService } from '@agentix-e/novadb-extension-workbench';
import { createInterface } from 'node:readline';
const service = new WorkbenchService({ query() { return { results: { rows: [] } }; } }, {
  statePath: process.argv[1],
  linkChannels: ${JSON.stringify(channels)},
  auditEnabled: true,
});
process.stdout.write(JSON.stringify({ ready: true, views: service.listViews('t1').map((view) => view.viewId) }) + '\\n');
const lines = createInterface({ input: process.stdin });
lines.once('line', () => {
  process.stdout.write(JSON.stringify({
    done: true,
    views: service.listViews('t1').map((view) => view.viewId),
    link: service.linkSnapshot('t1').channels.map((channel) => channel.value),
  }) + '\\n');
  process.exit(0);
});
`;
  try {
    const seed = new WorkbenchService(
      { query: () => ({ results: { rows: [] } }) } as never,
      { statePath, linkChannels: channels, auditEnabled: true },
    );
    seed.storeDescriptor('t1', {
      viewId: 'view-base',
      kind: 'chart.board',
      payload: { queryRef: 'query:base' },
    });
    const child = spawn(
      process.execPath,
      ['--conditions=development', '--input-type=module', '-e', script, statePath],
      { cwd: resolve(import.meta.dirname, '..'), stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let buffer = '';
    const waiters: ((message: Record<string, unknown>) => void)[] = [];
    const nextMessage = (): Promise<Record<string, unknown>> =>
      new Promise((resolvePromise) => {
        waiters.push(resolvePromise);
      });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim().length === 0) continue;
        waiters.shift()?.(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const ready = await nextMessage();
    assert.deepEqual(ready.views, ['view-base']);

    const paused = readStateText(statePath);
    seed.storeDescriptor('t1', {
      viewId: 'view-late',
      kind: 'chart.board',
      payload: { queryRef: 'query:late' },
    });
    seed.linkPublish('t1', { channel: 'selection.class', value: 'late', viewId: 'view-late' });
    const updated = readStateText(statePath);
    assert.notEqual(updated, paused);

    const donePromise = nextMessage();
    child.stdin.write('go\n');
    const done = await donePromise;
    const exitCode = await new Promise<number | null>((resolvePromise) => {
      child.once('exit', (code) => resolvePromise(code));
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(done.views, ['view-base', 'view-late']);
    assert.deepEqual(done.link, ['late']);
    assert.equal(readStateText(statePath), updated);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench pending merges re-bound shared result caches and reject malformed base tenants', () => {
  const row = (region: string, revenue: number): Record<string, unknown> => ({ region, revenue });
  const fakeEngine = {
    query: () => ({ results: { rows: [row('A', 1)] } }),
  } as never;
  const compileBody = {
    question: 'Rows by region',
    query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
  };

  const rowsDir = mkdtempSync(join(tmpdir(), 'novadb-wb-merge-rows-'));
  try {
    const statePath = join(rowsDir, 'state.json');
    const service = new WorkbenchService(fakeEngine, {
      statePath,
      maxCachedRowsPerTenant: 2,
      maxCachedResultsPerTenant: 2,
      linkChannels: [],
    });
    const tmpPath = `${statePath}.tmp`;
    mkdirSync(tmpPath);
    assertNova(
      () => service.compileChart('t1', compileBody),
      'E_WORKBENCH_STATE_PERSIST_FAILED',
      /unable to persist workbench state/,
    );
    writeFileSync(
      statePath,
      JSON.stringify({
        version: WORKBENCH_STATE_VERSION,
        tenants: {
          t1: {
            links: { epoch: 0, seq: 0, channels: [] },
            audit: [],
            data: [
              { queryRef: 'query:base-a', columns: ['region', 'revenue'], rows: [row('B', 2)] },
              { queryRef: 'query:base-b', columns: ['region', 'revenue'], rows: [row('C', 3)] },
            ],
          },
        },
      }),
      'utf8',
    );
    rmSync(tmpPath, { recursive: true, force: true });
    service.storeDescriptor('t1', {
      viewId: 'view-after',
      kind: 'chart.board',
      payload: { queryRef: 'query:after' },
    });
    const saved = asRecord(JSON.parse(readFileSync(statePath, 'utf8')));
    const tenant = asRecord(asRecord(saved.tenants).t1);
    const data = tenant.data as Record<string, unknown>[];
    assert.equal(data.length, 2);
    assert.deepEqual(
      data.map((entry) => entry.queryRef),
      ['query:base-b', data[1]?.queryRef],
    );
    assert.notEqual(data[0]?.queryRef, 'query:base-a');
  } finally {
    rmSync(rowsDir, { recursive: true, force: true });
  }

  const countDir = mkdtempSync(join(tmpdir(), 'novadb-wb-merge-count-'));
  try {
    const statePath = join(countDir, 'state.json');
    const service = new WorkbenchService(fakeEngine, {
      statePath,
      maxCachedRowsPerTenant: 2,
      maxCachedResultsPerTenant: 1,
      linkChannels: [],
    });
    const tmpPath = `${statePath}.tmp`;
    mkdirSync(tmpPath);
    assertNova(
      () => service.compileChart('t1', compileBody),
      'E_WORKBENCH_STATE_PERSIST_FAILED',
      /unable to persist workbench state/,
    );
    writeFileSync(
      statePath,
      JSON.stringify({
        version: WORKBENCH_STATE_VERSION,
        tenants: {
          t1: {
            links: { epoch: 0, seq: 0, channels: [] },
            audit: [],
            data: [{ queryRef: 'query:base', columns: [], rows: [] }],
          },
        },
      }),
      'utf8',
    );
    rmSync(tmpPath, { recursive: true, force: true });
    assert.equal(service.listViews('t1').length, 1);
    service.storeDescriptor('t1', {
      viewId: 'view-after',
      kind: 'chart.board',
      payload: { queryRef: 'query:after' },
    });
    const saved = asRecord(JSON.parse(readFileSync(statePath, 'utf8')));
    const tenant = asRecord(asRecord(saved.tenants).t1);
    const data = tenant.data as Record<string, unknown>[];
    assert.equal(data.length, 1);
    assert.notEqual(data[0]?.queryRef, 'query:base');
  } finally {
    rmSync(countDir, { recursive: true, force: true });
  }

  const brokenDir = mkdtempSync(join(tmpdir(), 'novadb-wb-merge-broken-'));
  try {
    const statePath = join(brokenDir, 'state.json');
    const service = new WorkbenchService(fakeEngine, { statePath, linkChannels: [] });
    const tmpPath = `${statePath}.tmp`;
    mkdirSync(tmpPath);
    assertNova(
      () =>
        service.storeDescriptor('t1', {
          viewId: 'view-pending',
          kind: 'chart.board',
          payload: { queryRef: 'query:pending' },
        }),
      'E_WORKBENCH_STATE_PERSIST_FAILED',
      /unable to persist workbench state/,
    );
    rmSync(tmpPath, { recursive: true, force: true });

    const variants: readonly [Record<string, unknown>, RegExp][] = [
      [{ links: { epoch: 0, seq: 0, channels: [] }, audit: [], bogus: 1 }, /tenants\.t1: unknown tenant key bogus/],
      [{ audit: [] }, /tenants\.t1: links is required/],
      [{ links: { epoch: 0, seq: 0, channels: [] }, audit: 'x' }, /tenants\.t1: audit must be an array/],
    ];
    for (const [tenant, detail] of variants) {
      writeFileSync(
        statePath,
        JSON.stringify({ version: WORKBENCH_STATE_VERSION, tenants: { t1: tenant } }),
        'utf8',
      );
      assertNova(() => service.listViews('t1'), 'E_WORKBENCH_STATE_CORRUPT', detail);
    }
    writeFileSync(
      statePath,
      JSON.stringify({
        version: WORKBENCH_STATE_VERSION,
        tenants: { t1: { links: { epoch: 0, seq: 0, channels: [] }, audit: [] } },
      }),
      'utf8',
    );
    assert.deepEqual(
      service.listViews('t1').map((view) => view.viewId),
      ['view-pending'],
    );
  } finally {
    rmSync(brokenDir, { recursive: true, force: true });
  }
});
