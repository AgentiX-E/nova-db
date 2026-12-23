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
import { NovaError } from '../src/errors.ts';
import {
  WORKBENCH_STATE_FILENAME,
  WORKBENCH_STATE_VERSION,
  WorkbenchService,
  WorkbenchStateStore,
  workbenchStateCorrupt,
  type PersistedWorkbenchState,
} from '@agentix-e/novadb-extension-workbench';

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

/** Minimal workbench state used by store-level tests, with a counter under tenant t1. */
function stateWithCalls(calls: number): PersistedWorkbenchState {
  return {
    version: WORKBENCH_STATE_VERSION,
    tenants: { t1: { calls } },
  };
}

function applyCalls(current: PersistedWorkbenchState | null, delta: unknown): PersistedWorkbenchState {
  if (typeof delta !== 'number' || !Number.isInteger(delta) || delta <= 0) {
    throw workbenchStateCorrupt('delta must be a positive integer');
  }
  const currentCalls =
    current === null ? 0 : Number((current.tenants.t1 as { calls: number } | undefined)?.calls ?? 0);
  return stateWithCalls(currentCalls + delta);
}

function callsOf(state: PersistedWorkbenchState | null): number {
  assert.ok(state !== null);
  return Number((state.tenants.t1 as { calls: number }).calls);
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

function journalStore(
  path: string,
  options: { compactBytes?: number; apply?: boolean } = {},
): WorkbenchStateStore {
  return new WorkbenchStateStore({
    enabled: true,
    path,
    ...(options.apply === false ? {} : { applyDelta: applyCalls }),
    ...(options.compactBytes === undefined ? {} : { journalCompactBytes: options.compactBytes }),
  });
}

test('workbench state journal rejects appends when disabled or without an applier', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-disabled-'));
  try {
    const path = join(dir, WORKBENCH_STATE_FILENAME);
    assertNova(
      () => new WorkbenchStateStore({ enabled: false, path }).append(1),
      'E_WORKBENCH_STATE_PERSIST_FAILED',
      'workbench state persistence is disabled; journal deltas cannot be stored',
    );
    assertNova(
      () => new WorkbenchStateStore({ enabled: true, path }).append(1),
      'E_WORKBENCH_STATE_PERSIST_FAILED',
      'workbench state journal requires a delta applier',
    );
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench state journal appends deltas without rewriting the base snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-append-'));
  try {
    const path = join(dir, WORKBENCH_STATE_FILENAME);
    const store = journalStore(path);
    assert.equal(callsOf(store.append(1)), 1);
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

    rmSync(journalPath);
    const withoutJournal = journalStore(path);
    assert.equal(callsOf(withoutJournal.snapshot()), 1);
    rmSync(path);
    assert.equal(withoutJournal.snapshot(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench state journal compacts at the threshold and survives compaction failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-compact-'));
  try {
    const path = join(dir, WORKBENCH_STATE_FILENAME);
    const store = journalStore(path, { compactBytes: 32 });
    store.append(1);
    assert.equal(callsOf(store.append(2)), 3);
    assert.equal(existsSync(`${path}.journal`), false);
    const compacted = readBase(path);
    assert.equal(callsOf(compacted as unknown as PersistedWorkbenchState), 3);
    assert.equal((compacted.journal as { seq: number }).seq, 2);
    assert.equal(callsOf(journalStore(path, { compactBytes: 32 }).append(4)), 7);
    assert.equal(existsSync(`${path}.journal`), false);
    assert.equal(callsOf(store.load()), 7);

    const blockedDir = join(dir, 'blocked');
    const blockedPath = join(blockedDir, WORKBENCH_STATE_FILENAME);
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
    assert.equal(callsOf(recovered as unknown as PersistedWorkbenchState), 6);
    assert.equal((recovered.journal as { seq: number }).seq, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench state journal ignores torn tails and foreign lineages, then rewrites cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-torn-'));
  try {
    const path = join(dir, WORKBENCH_STATE_FILENAME);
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

    const legacyPath = join(dir, 'legacy', WORKBENCH_STATE_FILENAME);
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

    const orphanPath = join(dir, 'orphan', WORKBENCH_STATE_FILENAME);
    mkdirSync(join(dir, 'orphan'));
    writeJournal(orphanPath, [{ seq: 1, id: 'orphan', delta: 3 }]);
    assert.equal(journalStore(orphanPath).load(), null);
    const orphanStore = journalStore(orphanPath);
    assert.equal(callsOf(orphanStore.append(2)), 2);
    assert.equal(existsSync(`${orphanPath}.journal`), false);
    assert.equal(callsOf(journalStore(orphanPath).load()), 2);

    const windowPath = join(dir, 'window', WORKBENCH_STATE_FILENAME);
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

test('workbench state journal rejects malformed records and journal replay without an applier', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-corrupt-'));
  try {
    const path = join(dir, WORKBENCH_STATE_FILENAME);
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
      assertNova(() => journalStore(path).load(), 'E_WORKBENCH_STATE_CORRUPT', detail);
    }
    base();
    writeJournal(path, [{ seq: 2, id: 'L', delta: 1 }]);
    assertNova(
      () => journalStore(path, { apply: false }).load(),
      'E_WORKBENCH_STATE_CORRUPT',
      'journal replay requires a delta applier',
    );
    writeFileSync(path, `${JSON.stringify(stateWithCalls(1))}\n`, 'utf8');
    writeJournal(path, [{ seq: 2, id: 'L', delta: 1 }]);
    assert.equal(callsOf(journalStore(path, { apply: false }).load()), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench state envelopes reject malformed journal metadata and unreadable journals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-envelope-'));
  try {
    const path = join(dir, WORKBENCH_STATE_FILENAME);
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
      assertNova(() => journalStore(path).load(), 'E_WORKBENCH_STATE_CORRUPT', detail);
    }

    writeEnvelope(path, 1, { id: 'L', seq: 1 });
    mkdirSync(`${path}.journal`, { recursive: true });
    assertNova(
      () => journalStore(path).load(),
      'E_WORKBENCH_STATE_CORRUPT',
      /journal file cannot be read/,
    );
    assertNova(
      () => journalStore(path).append(1),
      'E_WORKBENCH_STATE_CORRUPT',
      /journal file cannot be read/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench state save materializes the journal and hands the merged state to the merge callback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-save-'));
  try {
    const path = join(dir, WORKBENCH_STATE_FILENAME);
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

const CHANNELS = [
  { channel: 'selection.class', type: 'id' as const },
  { channel: 'filter.region', type: 'filter' as const },
];

function fakeEngine(): never {
  return { query: () => ({ results: { rows: [] } }) } as never;
}

test('workbench service writes journal deltas and replays them on restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-service-'));
  try {
    const statePath = join(dir, WORKBENCH_STATE_FILENAME);
    const options = { statePath, linkChannels: CHANNELS, auditEnabled: true };
    const first = new WorkbenchService(fakeEngine(), options);
    first.storeDescriptor('t1', {
      viewId: 'view-a',
      kind: 'chart.board',
      payload: { queryRef: 'query:a' },
    });
    const baseBefore = readFileSync(statePath, 'utf8');
    const baseStat = statSync(statePath);
    first.linkPublish('t1', { channel: 'selection.class', value: 'one', viewId: 'view-a' });
    first.stream('t1', 'view-a');
    assert.equal(readFileSync(statePath, 'utf8'), baseBefore);
    assert.equal(statSync(statePath).mtimeMs, baseStat.mtimeMs);
    const journalPath = `${statePath}.journal`;
    assert.equal(existsSync(journalPath), true);
    assert.equal(statSync(journalPath).mode & 0o777, 0o600);

    const second = new WorkbenchService(fakeEngine(), options);
    assert.deepEqual(
      second.listViews('t1').map((view) => view.viewId),
      ['view-a'],
    );
    const snapshot = second.linkSnapshot('t1');
    assert.equal(snapshot.seq, 1);
    assert.deepEqual(snapshot.channels.map((entry) => [entry.channel, entry.value]).sort(), [
      ['filter.region', null],
      ['selection.class', 'one'],
    ]);
    const audit = second.audit('t1');
    assert.equal(audit.length, 1);
    assert.deepEqual(audit.verification, { ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench service rejects malformed journal deltas with named corruption errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-delta-'));
  try {
    const statePath = join(dir, WORKBENCH_STATE_FILENAME);
    const view = { viewId: 'view-a', kind: 'chart.board', payload: { queryRef: 'query:a' } };
    const base = (): void => {
      writeFileSync(
        statePath,
        `${JSON.stringify({
          version: WORKBENCH_STATE_VERSION,
          tenants: {},
          journal: { id: 'L', seq: 1 },
        })}\n`,
        'utf8',
      );
    };
    const cases: readonly [unknown, string | RegExp][] = [
      [7, 'delta must be an object'],
      [{ tenants: {}, extra: 1 }, 'unknown delta key extra'],
      [{ tenants: 5 }, 'delta.tenants must be an object'],
      [{ tenants: { '': {} } }, 'delta.tenants key must be a non-empty string'],
      [{ tenants: { t1: 5 } }, 'delta.tenants.t1 must be an object'],
      [{ tenants: { t1: { bogus: 1 } } }, 'unknown delta.tenants.t1 key bogus'],
      [{ tenants: { t1: { links: 5 } } }, 'delta.tenants.t1.links must be an array'],
      [{ tenants: { t1: { links: [7] } } }, 'delta.tenants.t1.links[0] must be an object'],
      [
        { tenants: { t1: { links: [{ kind: 'publish', channel: 'a', value: 1, extra: 1 }] } } },
        'unknown delta.tenants.t1.links[0] key extra',
      ],
      [
        { tenants: { t1: { links: [{ kind: 'publish', value: 1 }] } } },
        'delta.tenants.t1.links[0].channel must be a non-empty string',
      ],
      [
        { tenants: { t1: { links: [{ kind: 'publish', channel: 'a' }] } } },
        'delta.tenants.t1.links[0] is missing value',
      ],
      [
        { tenants: { t1: { links: [{ kind: 'rebase', epoch: 1, extra: 1 }] } } },
        'unknown delta.tenants.t1.links[0] key extra',
      ],
      [
        { tenants: { t1: { links: [{ kind: 'rebase', epoch: -1 }] } } },
        'delta.tenants.t1.links[0].epoch must be a non-negative integer',
      ],
      [
        { tenants: { t1: { links: [{ kind: 'other' }] } } },
        'delta.tenants.t1.links[0].kind must be publish or rebase',
      ],
      [{ tenants: { t1: { views: 5 } } }, 'delta.tenants.t1.views must be an array'],
      [{ tenants: { t1: { views: [7] } } }, 'delta.tenants.t1.views[0] must be an object'],
      [
        { tenants: { t1: { views: [{ viewId: 'v', view: null, extra: 1 }] } } },
        'unknown delta.tenants.t1.views[0] key extra',
      ],
      [
        { tenants: { t1: { views: [{ viewId: '', view: null }] } } },
        'delta.tenants.t1.views[0].viewId must be a non-empty string',
      ],
      [
        { tenants: { t1: { views: [{ viewId: 'v' }] } } },
        'delta.tenants.t1.views[0] is missing view',
      ],
      [
        {
          tenants: {
            t1: {
              views: [
                { viewId: 'v', view: null },
                { viewId: 'v', view: null },
              ],
            },
          },
        },
        'delta.tenants.t1.views[1].viewId is duplicated',
      ],
      [
        { tenants: { t1: { views: [{ viewId: 'v', view: {} }] } } },
        /delta\.tenants\.t1\.views\[0\]\.view:/,
      ],
      [
        { tenants: { t1: { views: [{ viewId: 'v', view }] } } },
        'delta.tenants.t1.views[0].view.viewId must match viewId',
      ],
      [{ tenants: { t1: { data: 5 } } }, 'delta.tenants.t1.data must be an array'],
      [{ tenants: { t1: { data: [7] } } }, 'delta.tenants.t1.data[0] must be an object'],
      [
        { tenants: { t1: { data: [{ queryRef: 'q', result: null, extra: 1 }] } } },
        'unknown delta.tenants.t1.data[0] key extra',
      ],
      [
        { tenants: { t1: { data: [{ queryRef: '', result: null }] } } },
        'delta.tenants.t1.data[0].queryRef must be a non-empty string',
      ],
      [
        { tenants: { t1: { data: [{ queryRef: 'q' }] } } },
        'delta.tenants.t1.data[0] is missing result',
      ],
      [
        {
          tenants: {
            t1: {
              data: [
                { queryRef: 'q', result: null },
                { queryRef: 'q', result: null },
              ],
            },
          },
        },
        'delta.tenants.t1.data[1].queryRef is duplicated',
      ],
      [
        { tenants: { t1: { data: [{ queryRef: 'q', result: 5 }] } } },
        'delta.tenants.t1.data[0].result must be an object',
      ],
      [
        { tenants: { t1: { data: [{ queryRef: 'q', result: { columns: [], rows: [], extra: 1 } }] } } },
        'unknown delta.tenants.t1.data[0].result key extra',
      ],
      [
        { tenants: { t1: { data: [{ queryRef: 'q', result: { columns: 'x', rows: [] } }] } } },
        /delta\.tenants\.t1\.data\[0\]\.result:/,
      ],
      [{ tenants: { t1: { audit: 5 } } }, 'delta.tenants.t1.audit must be an array'],
      [{ tenants: { t1: { audit: [7] } } }, 'delta.tenants.t1.audit[0] must be an object'],
      [
        { tenants: { t1: { audit: [{ tick: 0, op: 'a', target: 'b', result: 1, extra: 1 }] } } },
        'unknown delta.tenants.t1.audit[0] key extra',
      ],
      [
        { tenants: { t1: { audit: [{ tick: -1, op: 'a', target: 'b', result: 1 }] } } },
        'delta.tenants.t1.audit[0].tick must be a non-negative integer',
      ],
      [
        { tenants: { t1: { audit: [{ tick: 0, op: '', target: 'b', result: 1 }] } } },
        'delta.tenants.t1.audit[0].op must be a non-empty string',
      ],
      [
        { tenants: { t1: { audit: [{ tick: 0, op: 'a', target: '', result: 1 }] } } },
        'delta.tenants.t1.audit[0].target must be a non-empty string',
      ],
      [
        { tenants: { t1: { audit: [{ tick: 0, op: 'a', target: 'b', subject: '', result: 1 }] } } },
        'delta.tenants.t1.audit[0].subject must be a non-empty string',
      ],
      [
        { tenants: { t1: { audit: [{ tick: 0, op: 'a', target: 'b', roles: 'x', result: 1 }] } } },
        'delta.tenants.t1.audit[0].roles must be an array of strings',
      ],
      [
        { tenants: { t1: { audit: [{ tick: 0, op: 'a', target: 'b', roles: [7], result: 1 }] } } },
        'delta.tenants.t1.audit[0].roles must be an array of strings',
      ],
      [
        { tenants: { t1: { audit: [{ tick: 0, op: 'a', target: 'b' }] } } },
        'delta.tenants.t1.audit[0] is missing result',
      ],
    ];
    for (const [delta, detail] of cases) {
      base();
      writeJournal(statePath, [{ seq: 2, id: 'L', delta }]);
      assertNova(
        () => new WorkbenchService(fakeEngine(), { statePath, linkChannels: CHANNELS, auditEnabled: true }),
        'E_WORKBENCH_STATE_CORRUPT',
        detail,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench service replays valid journal deltas for links, views, data and audit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-delta-valid-'));
  try {
    const statePath = join(dir, WORKBENCH_STATE_FILENAME);
    const view = { viewId: 'view-a', kind: 'chart.board', payload: { queryRef: 'query:a' } };
    writeFileSync(
      statePath,
      `${JSON.stringify({
        version: WORKBENCH_STATE_VERSION,
        tenants: {},
        journal: { id: 'L', seq: 1 },
      })}\n`,
      'utf8',
    );
    writeJournal(statePath, [
      {
        seq: 2,
        id: 'L',
        delta: {
          tenants: {
            t1: {
              links: [
                { kind: 'rebase', epoch: 2 },
                { kind: 'publish', channel: 'selection.class', value: 'one' },
              ],
              views: [
                { viewId: 'view-a', view },
                { viewId: 'view-gone', view: null },
              ],
              data: [
                {
                  queryRef: 'query:a',
                  result: { columns: ['region'], rows: [{ region: 'East' }] },
                },
                { queryRef: 'query-gone', result: null },
              ],
              audit: [
                { tick: 0, op: 'view.stream', target: 'view-a', result: { ok: true } },
                {
                  tick: 1,
                  op: 'view.stream',
                  target: 'view-a',
                  subject: 'sub',
                  roles: ['admin', 'viewer'],
                  result: { ok: true },
                },
              ],
            },
          },
        },
      },
    ]);
    const service = new WorkbenchService(fakeEngine(), {
      statePath,
      linkChannels: CHANNELS,
      auditEnabled: true,
    });
    const snapshot = service.linkSnapshot('t1');
    assert.equal(snapshot.epoch, 2);
    assert.equal(snapshot.seq, 1);
    assert.deepEqual(snapshot.channels.map((entry) => [entry.channel, entry.value]).sort(), [
      ['filter.region', null],
      ['selection.class', 'one'],
    ]);
    assert.deepEqual(
      service.listViews('t1').map((entry) => entry.viewId),
      ['view-a'],
    );
    assert.deepEqual(service.getData('t1', 'query:a'), {
      queryRef: 'query:a',
      columns: ['region'],
      rows: [{ region: 'East' }],
      rowCount: 1,
    });
    assertNova(
      () => service.getData('t1', 'query-gone'),
      'E_NOT_FOUND',
      /query-gone is not cached/,
    );
    const audit = service.audit('t1');
    assert.equal(audit.length, 2);
    assert.deepEqual(audit.entries[1]?.roles, ['admin', 'viewer']);
    assert.equal(audit.entries[1]?.subject, 'sub');
    assert.deepEqual(audit.verification, { ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench journal append cleans torn journals on service-level writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-journal-service-torn-'));
  try {
    const statePath = join(dir, WORKBENCH_STATE_FILENAME);
    const options = { statePath, linkChannels: CHANNELS, auditEnabled: true };
    const first = new WorkbenchService(fakeEngine(), options);
    first.storeDescriptor('t1', {
      viewId: 'view-a',
      kind: 'chart.board',
      payload: { queryRef: 'query:a' },
    });
    appendFileSync(`${statePath}.journal`, '{"seq":', 'utf8');
    first.linkPublish('t1', { channel: 'selection.class', value: 'one', viewId: 'view-a' });
    appendFileSync(`${statePath}.journal`, '{"seq":', 'utf8');
    first.linkPublish('t1', { channel: 'selection.class', value: 'two', viewId: 'view-a' });
    const journal = readJournal(statePath);
    assert.equal(journal.length, 2);
    assert.equal(readFileSync(`${statePath}.journal`, 'utf8').endsWith('\n'), true);
    const second = new WorkbenchService(fakeEngine(), options);
    const settled = second.linkSnapshot('t1');
    assert.equal(settled.seq, 2);
    assert.equal(
      settled.channels.find((entry) => entry.channel === 'selection.class')?.value,
      'two',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
