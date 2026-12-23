import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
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
import { NovaError } from '../src/errors.ts';
import {
  AI_STATE_FILENAME,
  AI_STATE_VERSION,
  AiStateStore,
  createAiPlane,
  stateCorrupt,
  type EmbeddingProvider,
  type LlmProvider,
  type PersistedAiState,
} from '@agentix-e/novadb-extension-ai';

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

/** Minimal AI state used by store-level tests, with the call counter stored in the opaque ledger slot. */
function stateWithCalls(calls: number): PersistedAiState {
  return {
    version: AI_STATE_VERSION,
    ledger: { calls },
    cache: { entries: [], stats: {} },
    providers: { llm: [], embedding: [] },
  };
}

function applyCalls(current: PersistedAiState | null, delta: unknown): PersistedAiState {
  if (typeof delta !== 'number' || !Number.isInteger(delta) || delta <= 0) {
    throw stateCorrupt('delta must be a positive integer');
  }
  const calls = current === null ? 0 : Number((current.ledger as { calls: number }).calls);
  return stateWithCalls(calls + delta);
}

function callsOf(state: PersistedAiState | null): number {
  assert.ok(state !== null);
  return Number((state.ledger as { calls: number }).calls);
}

function writeEnvelope(path: string, calls: number, journal?: { id: string; seq: number }): void {
  const envelope: Record<string, unknown> = { ...stateWithCalls(calls) };
  if (journal !== undefined) envelope.journal = journal;
  writeFileSync(path, `${JSON.stringify(envelope)}\n`, 'utf8');
}

function writeJournal(path: string, lines: readonly unknown[]): void {
  writeFileSync(
    `${path}.journal`,
    lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
    'utf8',
  );
}

function readBase(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function readJournal(path: string): Record<string, unknown>[] {
  const text = readFileSync(`${path}.journal`, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function journalStore(path: string, options: { compactBytes?: number; apply?: boolean } = {}): AiStateStore {
  return new AiStateStore({
    enabled: true,
    path,
    ...(options.apply === false ? {} : { applyDelta: applyCalls }),
    ...(options.compactBytes === undefined ? {} : { journalCompactBytes: options.compactBytes }),
  });
}

test('AI state journal rejects appends when disabled or without an applier', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-disabled-'));
  try {
    const path = join(dir, AI_STATE_FILENAME);
    assertNova(
      () => new AiStateStore({ enabled: false, path }).append(1),
      'E_AI_STATE_PERSIST_FAILED',
      'AI state persistence is disabled; journal deltas cannot be stored',
    );
    assertNova(
      () => new AiStateStore({ enabled: true, path }).append(1),
      'E_AI_STATE_PERSIST_FAILED',
      'AI state journal requires a delta applier',
    );
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI state journal appends deltas without rewriting the base snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-append-'));
  try {
    const path = join(dir, AI_STATE_FILENAME);
    const store = journalStore(path);
    const first = store.append(1);
    assert.deepEqual(first, stateWithCalls(1));
    assert.equal(callsOf(store.load()), 1);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(existsSync(`${path}.journal`), false);
    const baseText = readFileSync(path, 'utf8');
    const baseStat = statSync(path);
    const meta = readBase(path).journal as { id: string; seq: number };
    assert.equal(meta.seq, 1);
    assert.equal(typeof meta.id, 'string');

    for (let index = 0; index < 40; index += 1) store.append(1);
    assert.equal(readFileSync(path, 'utf8'), baseText);
    assert.equal(statSync(path).mtimeMs, baseStat.mtimeMs);
    const journalPath = `${path}.journal`;
    assert.equal(statSync(journalPath).mode & 0o777, 0o600);
    const lines = readJournal(path);
    assert.equal(lines.length, 40);
    assert.equal(lines[0]?.seq, 2);
    assert.equal(lines[39]?.seq, 41);
    assert.equal(lines[0]?.id, meta.id);
    assert.equal(callsOf(store.load()), 41);
    assert.equal(callsOf(journalStore(path).load()), 41);

    assert.equal(store.snapshot(), null);
    const other = journalStore(path);
    assert.equal(callsOf(other.snapshot()), 41);
    assert.equal(other.snapshot(), null);
    store.append(1);
    assert.equal(callsOf(other.snapshot()), 42);

    writeFileSync(journalPath, '', 'utf8');
    rmSync(journalPath);
    const withoutJournal = journalStore(path);
    assert.equal(callsOf(withoutJournal.snapshot()), 1);
    rmSync(path);
    rmSync(journalPath, { force: true });
    assert.equal(withoutJournal.snapshot(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI state journal compacts at the threshold and survives compaction failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-compact-'));
  try {
    const path = join(dir, AI_STATE_FILENAME);
    const store = journalStore(path, { compactBytes: 32 });
    store.append(1);
    assert.equal(callsOf(store.append(2)), 3);
    assert.equal(existsSync(`${path}.journal`), false);
    const compacted = readBase(path);
    assert.equal(callsOf(compacted as unknown as PersistedAiState), 3);
    assert.equal((compacted.journal as { seq: number }).seq, 2);
    assert.equal(callsOf(journalStore(path, { compactBytes: 32 }).append(4)), 7);
    assert.equal(existsSync(`${path}.journal`), false);
    assert.equal(callsOf(store.load()), 7);

    const blockedDir = join(dir, 'blocked');
    const blockedPath = join(blockedDir, AI_STATE_FILENAME);
    const blockedStore = journalStore(blockedPath, { compactBytes: 32 });
    blockedStore.append(1);
    const blockedBaseText = readFileSync(blockedPath, 'utf8');
    mkdirSync(`${blockedPath}.tmp`, { recursive: true });
    assert.equal(callsOf(blockedStore.append(2)), 3);
    assert.equal(existsSync(`${blockedPath}.journal`), true);
    assert.equal(readFileSync(blockedPath, 'utf8'), blockedBaseText);
    assert.equal(callsOf(journalStore(blockedPath).load()), 3);
    rmSync(`${blockedPath}.tmp`, { recursive: true, force: true });
    assert.equal(callsOf(blockedStore.append(3)), 6);
    assert.equal(existsSync(`${blockedPath}.journal`), false);
    const recovered = readBase(blockedPath);
    assert.equal(callsOf(recovered as unknown as PersistedAiState), 6);
    assert.equal((recovered.journal as { seq: number }).seq, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI state journal ignores torn tails and foreign lineages, then rewrites cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-torn-'));
  try {
    const path = join(dir, AI_STATE_FILENAME);
    const store = journalStore(path);
    store.append(1);
    store.append(2);
    appendFileSync(`${path}.journal`, '{"seq":3,"id":"', 'utf8');
    assert.equal(callsOf(journalStore(path).load()), 3);
    assert.equal(callsOf(store.append(4)), 7);
    const rewritten = readJournal(path);
    assert.equal(rewritten.length, 2);
    assert.deepEqual(
      rewritten.map((line) => line.seq),
      [2, 3],
    );
    assert.equal(readFileSync(`${path}.journal`, 'utf8').endsWith('\n'), true);
    assert.equal(callsOf(journalStore(path).load()), 7);

    writeJournal(path, [{ seq: 2, id: 'foreign', delta: 5 }]);
    assert.equal(callsOf(journalStore(path).load()), 1);
    const staleStore = journalStore(path);
    assert.equal(callsOf(staleStore.append(2)), 3);
    const rewrittenStale = readJournal(path);
    assert.equal(rewrittenStale.length, 1);
    const lineage = (readBase(path).journal as { id: string }).id;
    assert.equal(rewrittenStale[0]?.id, lineage);
    assert.equal(rewrittenStale[0]?.seq, 2);
    assert.equal(callsOf(journalStore(path).load()), 3);

    const legacyPath = join(dir, 'legacy', AI_STATE_FILENAME);
    mkdirSync(join(dir, 'legacy'));
    writeEnvelope(legacyPath, 4);
    writeJournal(legacyPath, [{ seq: 2, id: 'foreign', delta: 9 }]);
    assert.equal(callsOf(journalStore(legacyPath).load()), 4);
    const legacyStore = journalStore(legacyPath);
    assert.equal(callsOf(legacyStore.append(1)), 5);
    assert.equal(existsSync(`${legacyPath}.journal`), false);
    const upgraded = readBase(legacyPath);
    assert.equal((upgraded.journal as { seq: number }).seq, 1);
    assert.equal(callsOf(journalStore(legacyPath).load()), 5);

    const orphanPath = join(dir, 'orphan', AI_STATE_FILENAME);
    mkdirSync(join(dir, 'orphan'));
    writeJournal(orphanPath, [{ seq: 1, id: 'orphan', delta: 3 }]);
    assert.equal(journalStore(orphanPath).load(), null);
    const orphanStore = journalStore(orphanPath);
    assert.equal(callsOf(orphanStore.append(2)), 2);
    assert.equal(existsSync(`${orphanPath}.journal`), false);
    assert.equal(callsOf(journalStore(orphanPath).load()), 2);

    const windowPath = join(dir, 'window', AI_STATE_FILENAME);
    mkdirSync(join(dir, 'window'));
    const windowStore = journalStore(windowPath);
    windowStore.append(1);
    windowStore.append(2);
    const meta = readBase(windowPath).journal as { id: string; seq: number };
    writeEnvelope(windowPath, 3, { id: meta.id, seq: 2 });
    assert.equal(callsOf(journalStore(windowPath).load()), 3);
    assert.equal(callsOf(journalStore(windowPath).snapshot()), 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI state journal rejects malformed records and journal replay without an applier', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-corrupt-'));
  try {
    const path = join(dir, AI_STATE_FILENAME);
    const base = (): void => writeEnvelope(path, 1, { id: 'L', seq: 1 });
    const cases: readonly [string, string][] = [
      ['\n', 'journal line 1 is empty'],
      ['nope\n', 'journal line 1 is not valid JSON'],
      ['7\n', 'journal line 1 must be an object'],
      ['{"seq":2,"id":"L","delta":1,"extra":1}\n', 'unknown journal line 1 key extra'],
      ['{"seq":0,"id":"L","delta":1}\n', 'journal line 1.seq must be positive'],
      ['{"seq":"x","id":"L","delta":1}\n', 'journal line 1.seq must be a non-negative integer'],
      ['{"seq":2,"id":"","delta":1}\n', 'journal line 1.id must be a non-empty string'],
      ['{"seq":2,"id":"L"}\n', 'journal line 1 is missing delta'],
      [
        '{"seq":2,"id":"L","delta":1}\n{"seq":3,"id":"F","delta":1}\n',
        'journal mixes lineages',
      ],
      [
        '{"seq":2,"id":"L","delta":1}\n{"seq":2,"id":"L","delta":1}\n',
        'journal line 2.seq must increase',
      ],
      ['{"seq":3,"id":"L","delta":1}\n', 'journal line 1 skips sequence 2'],
      ['{"seq":2,"id":"L","delta":"x"}\n', 'delta must be a positive integer'],
    ];
    for (const [text, detail] of cases) {
      base();
      writeFileSync(`${path}.journal`, text, 'utf8');
      assertNova(() => journalStore(path).load(), 'E_AI_STATE_CORRUPT', detail);
    }
    base();
    writeJournal(path, [{ seq: 2, id: 'L', delta: 1 }]);
    assertNova(
      () => journalStore(path, { apply: false }).load(),
      'E_AI_STATE_CORRUPT',
      'journal replay requires a delta applier',
    );
    writeFileSync(path, `${JSON.stringify(stateWithCalls(1))}\n`, 'utf8');
    writeJournal(path, [{ seq: 2, id: 'L', delta: 1 }]);
    assert.equal(callsOf(journalStore(path, { apply: false }).load()), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI state envelopes reject malformed journal metadata and unreadable journals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-envelope-'));
  try {
    const path = join(dir, AI_STATE_FILENAME);
    const cases: readonly [Record<string, unknown>, string][] = [
      [{ ...stateWithCalls(1), journal: 5 }, 'state.journal must be an object'],
      [{ ...stateWithCalls(1), journal: { id: 'L', seq: 1, extra: 1 } }, 'unknown state.journal key extra'],
      [{ ...stateWithCalls(1), journal: { seq: 1 } }, 'state.journal.id must be a non-empty string'],
      [
        { ...stateWithCalls(1), journal: { id: 'L', seq: -1 } },
        'state.journal.seq must be a non-negative integer',
      ],
    ];
    for (const [envelope, detail] of cases) {
      writeFileSync(path, `${JSON.stringify(envelope)}\n`, 'utf8');
      assertNova(() => journalStore(path).load(), 'E_AI_STATE_CORRUPT', detail);
    }

    writeEnvelope(path, 1, { id: 'L', seq: 1 });
    mkdirSync(`${path}.journal`, { recursive: true });
    assertNova(
      () => journalStore(path).load(),
      'E_AI_STATE_CORRUPT',
      /journal file cannot be read/,
    );
    assertNova(
      () => journalStore(path).append(1),
      'E_AI_STATE_CORRUPT',
      /journal file cannot be read/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI state save materializes the journal and hands the merged state to the merge callback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-save-'));
  try {
    const path = join(dir, AI_STATE_FILENAME);
    const store = journalStore(path);
    store.append(1);
    store.append(2);
    let observed = -1;
    const merged = store.save(stateWithCalls(100), (current, incoming) => {
      observed = callsOf(current);
      return stateWithCalls(callsOf(current) + callsOf(incoming));
    });
    assert.equal(observed, 3);
    assert.equal(callsOf(merged), 103);
    assert.equal(existsSync(`${path}.journal`), false);
    const base = readBase(path);
    assert.equal('journal' in base, false);
    assert.equal(callsOf(journalStore(path).load()), 103);

    const upgraded = journalStore(path);
    assert.equal(callsOf(upgraded.append(5)), 108);
    const saved = upgraded.save(stateWithCalls(200));
    assert.equal(callsOf(saved), 200);
    assert.equal(existsSync(`${path}.journal`), false);
    assert.equal(callsOf(journalStore(path).load()), 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeProviders(counters: { llm: number; embedding: number }): {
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
        vectors: texts.map((text) => {
          const angle = ((text.charCodeAt(0) % 4) * Math.PI) / 2;
          return [Math.round(Math.cos(angle)), Math.round(Math.sin(angle))];
        }),
        model: 'e1',
        dimensions: 2,
        tokens: texts.length * 2,
      });
    },
  };
  return { llmProvider, embeddingProvider };
}

function aiConfig(dir: string) {
  return parseUserConfig({
    dataDir: dir,
    llm: { enabled: false },
    embedding: { enabled: false },
    ai: {
      semanticCache: { enabled: true, threshold: 0.92, maxEntries: 4 },
      embedding: { cache: { enabled: true, maxEntries: 8 } },
    },
  });
}

test('AI plane writes journal deltas and replays them on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-plane-'));
  try {
    const counters = { llm: 0, embedding: 0 };
    const injections = fakeProviders(counters);
    const config = aiConfig(dir);
    const first = createAiPlane(config, injections);
    await first.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    const statePath = join(dir, AI_STATE_FILENAME);
    const baseBefore = readFileSync(statePath, 'utf8');
    const baseStat = statSync(statePath);
    await first.chat('t1', { messages: [{ role: 'user', content: 'beta' }] });
    await first.embed('t1', { input: ['gamma'] });
    assert.equal(readFileSync(statePath, 'utf8'), baseBefore);
    assert.equal(statSync(statePath).mtimeMs, baseStat.mtimeMs);
    const journalPath = `${statePath}.journal`;
    assert.equal(existsSync(journalPath), true);
    assert.equal(statSync(journalPath).mode & 0o777, 0o600);

    const second = createAiPlane(config, injections);
    assert.equal(second.usage('t1').usage.llm.calls, 2);
    assert.equal(counters.llm, 2);
    const hit = await second.chat('t1', { messages: [{ role: 'user', content: 'beta' }] });
    assert.equal(hit.cached, true);
    assert.equal(counters.llm, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI plane rejects malformed journal deltas with named corruption errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-delta-'));
  try {
    const path = join(dir, AI_STATE_FILENAME);
    const ledgerZero = { tenants: {} };
    const cacheZero = { entries: [], stats: {} };
    const providersZero = { llm: [], embedding: [] };
    const base = (): void => {
      writeFileSync(
        path,
        `${JSON.stringify({
          ...stateWithCalls(1),
          ledger: ledgerZero,
          providers: providersZero,
          journal: { id: 'L', seq: 1 },
        })}\n`,
        'utf8',
      );
    };
    const cases: readonly [unknown, string | RegExp][] = [
      [7, 'delta must be an object'],
      [
        { ledger: ledgerZero, cache: cacheZero, providers: providersZero, extra: 1 },
        'unknown delta key extra',
      ],
      [{ ledger: ledgerZero, cache: cacheZero }, 'delta requires ledger, cache and providers'],
      [
        { ledger: ledgerZero, cache: cacheZero, providers: 5 },
        'delta.providers must be an object',
      ],
      [
        {
          ledger: ledgerZero,
          cache: cacheZero,
          providers: { llm: [], embedding: [], extra: [] },
        },
        'unknown delta.providers key extra',
      ],
      [
        { ledger: ledgerZero, cache: cacheZero, providers: { llm: {}, embedding: [] } },
        'delta.providers.llm and delta.providers.embedding must be arrays',
      ],
      [
        { ledger: { tenants: { t1: {} } }, cache: cacheZero, providers: providersZero },
        'ledger.tenants.t1.llm must be an object',
      ],
      [
        { ledger: { tenants: 'x' }, cache: cacheZero, providers: providersZero },
        'ledger.tenants must be an object',
      ],
      [
        { ledger: ledgerZero, cache: { entries: 'x', stats: {} }, providers: providersZero },
        'cache.entries must be an array',
      ],
      [
        {
          ledger: ledgerZero,
          cache: cacheZero,
          semanticCache: { entries: [7], stats: {} },
          providers: providersZero,
        },
        'semanticCache.entries[0] must be an object',
      ],
      [
        {
          ledger: ledgerZero,
          cache: cacheZero,
          providers: { llm: [{ id: 'p' }], embedding: [] },
        },
        /providers\.llm\[0\]:/,
      ],
    ];
    for (const [delta, detail] of cases) {
      base();
      writeJournal(path, [{ seq: 2, id: 'L', delta }]);
      assertNova(() => createAiPlane(aiConfig(dir)), 'E_AI_STATE_CORRUPT', detail);
    }

    base();
    writeJournal(path, [
      {
        seq: 2,
        id: 'L',
        delta: {
          ledger: {
            tenants: {
              t1: {
                llm: {
                  calls: 1,
                  promptTokens: 2,
                  completionTokens: 3,
                  totalTokens: 5,
                  costMicros: 7,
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
          },
          cache: cacheZero,
          providers: providersZero,
        },
      },
    ]);
    const plane = createAiPlane(aiConfig(dir));
    const usage = plane.usage('t1');
    assert.equal(usage.usage.llm.calls, 1);
    assert.equal(usage.usage.llm.totalTokens, 5);
    assert.equal(usage.usage.llm.costMicros, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI journal append cleans torn journals on service-level writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ai-journal-service-torn-'));
  try {
    const counters = { llm: 0, embedding: 0 };
    const injections = fakeProviders(counters);
    const config = aiConfig(dir);
    const first = createAiPlane(config, injections);
    await first.chat('t1', { messages: [{ role: 'user', content: 'alpha' }] });
    const statePath = join(dir, AI_STATE_FILENAME);
    appendFileSync(`${statePath}.journal`, '', 'utf8');
    await first.chat('t1', { messages: [{ role: 'user', content: 'beta' }] });
    appendFileSync(`${statePath}.journal`, '{"seq":', 'utf8');
    await first.chat('t1', { messages: [{ role: 'user', content: 'gamma' }] });
    const second = createAiPlane(config, injections);
    assert.equal(second.usage('t1').usage.llm.calls, 3);
    assert.equal(counters.llm, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
