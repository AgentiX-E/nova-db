import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS,
} from '@agentix-e/novadb-extension-workbench';
import { NovaError } from '../src/errors.ts';
import {
  WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_FILE,
  WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_SCHEMA,
  WorkbenchOverviewHistoryViewAuditStore,
  type WorkbenchOverviewHistoryViewAuditRecordInput,
} from '../src/http/workbench-overview-history-view-audit.ts';

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function auditInput(
  overrides: Partial<WorkbenchOverviewHistoryViewAuditRecordInput> = {},
): WorkbenchOverviewHistoryViewAuditRecordInput {
  return {
    action: 'view.saved',
    name: 'Peak rate',
    visibility: 'shared',
    owner: 'sre@ops',
    actor: 'sre@ops',
    ...overrides,
  };
}

test('view audit store records, persists, trims and pages bounded events', () => {
  const memory = new WorkbenchOverviewHistoryViewAuditStore();
  assert.equal(memory.size, 0);
  assert.deepEqual(memory.page({}), { events: [], total: 0, nextBefore: null });

  const first = memory.record(auditInput(), 1_000);
  assert.deepEqual(first, {
    sequence: 1,
    at: '1970-01-01T00:00:01.000Z',
    action: 'view.saved',
    name: 'Peak rate',
    visibility: 'shared',
    owner: 'sre@ops',
    actor: 'sre@ops',
  });
  assert.equal(first.sequence, 1);
  const second = memory.record(
    auditInput({ action: 'view.removed', name: 'Peak rate', actor: '' }),
    2_000,
  );
  assert.equal(second.sequence, 2);
  assert.equal(memory.size, 2);
  const page = memory.page({ limit: '1' });
  assert.deepEqual(page.events.map((entry) => entry.sequence), [2]);
  assert.equal(page.total, 2);
  assert.equal(page.nextBefore, 2);
  const nextPage = memory.page({ limit: '1', before: '2' });
  assert.deepEqual(nextPage.events.map((entry) => entry.sequence), [1]);
  assert.equal(nextPage.total, 2);
  assert.equal(nextPage.nextBefore, null);
  assert.equal(Object.isFrozen(page), true);
  assert.equal(Object.isFrozen(page.events), true);

  // Trim to the bound, keeping the most recent events.
  const bounded = new WorkbenchOverviewHistoryViewAuditStore();
  for (let index = 0; index < MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS + 3; index += 1) {
    bounded.record(auditInput({ name: `View ${index}` }), index + 1);
  }
  assert.equal(bounded.size, MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS);
  const newest = bounded.page({ limit: '1' });
  assert.equal(newest.events[0]!.sequence, MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS + 3);
  assert.equal(newest.events[0]!.name, `View ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS + 2}`);
  assert.equal(newest.total, MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS);
  const oldest = bounded.page({ limit: '1', before: '5' });
  assert.equal(oldest.events[0]!.sequence, 4);
  assert.equal(oldest.events[0]!.name, 'View 3');
  const beyond = bounded.page({ limit: '1', before: '1' });
  assert.deepEqual(beyond.events, []);

  // A rejected event leaves the sequence and trail untouched.
  assert.throws(
    () => memory.record(auditInput({ actor: 'a'.repeat(200) }), 3_000),
    (error: unknown) => isBadInput(error),
  );
  assert.throws(
    () => memory.record(auditInput({ visibility: 'private', owner: '' }), 3_000),
    (error: unknown) => isBadInput(error),
  );
  assert.equal(memory.size, 2);
  assert.equal(memory.record(auditInput(), 4_000).sequence, 3);

  // Malformed queries raise 422 without changing the trail.
  for (const query of [{ limit: '0' }, { before: '0' }, { action: 'view.saved' }]) {
    assert.throws(
      () => memory.page(query as never),
      (error: unknown) => isBadInput(error),
    );
  }
  assert.equal(memory.page({}).total, 3);

  const dir = mkdtempSync(join(tmpdir(), 'novadb-history-view-audit-store-'));
  try {
    const filePath = join(dir, WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_FILE);
    const stored = new WorkbenchOverviewHistoryViewAuditStore({ filePath });
    stored.record(auditInput(), 1_700_000_000_000);
    stored.record(
      auditInput({ action: 'view.removed', visibility: 'private', actor: 'bob' }),
      1_700_000_001_000,
    );
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      sequence: number;
      events: Array<{ sequence: number; action: string }>;
    };
    assert.equal(document.schema, WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_SCHEMA);
    assert.equal(document.sequence, 2);
    assert.deepEqual(document.events.map((entry) => entry.action), ['view.saved', 'view.removed']);
    const reloaded = new WorkbenchOverviewHistoryViewAuditStore({ filePath });
    assert.equal(reloaded.size, 2);
    assert.deepEqual(reloaded.page({}), stored.page({}));
    assert.equal(reloaded.record(auditInput(), 1_700_000_002_000).sequence, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('view audit store tolerates corrupt documents and unwritable paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-history-view-audit-corrupt-'));
  try {
    const valid = {
      schema: 1,
      sequence: 2,
      events: [
        {
          sequence: 1,
          at: '1970-01-01T00:00:00.000Z',
          action: 'view.saved',
          name: 'Peak rate',
          visibility: 'shared',
          owner: '',
          actor: '',
        },
        {
          sequence: 2,
          at: '1970-01-01T00:00:01.000Z',
          action: 'view.removed',
          name: 'Peak rate',
          visibility: 'shared',
          owner: '',
          actor: '',
        },
      ],
    };
    const documents: unknown[] = [
      'not json',
      null,
      [],
      { schema: 2, sequence: 0, events: [] },
      { schema: 1, sequence: 0, events: [], extra: true },
      { schema: 1, sequence: -1, events: [] },
      { schema: 1, sequence: '0', events: [] },
      { schema: 1, sequence: 0, events: 'nope' },
      { schema: 1, sequence: 0, events: [{}] },
      { schema: 1, sequence: 3, events: [] },
      { schema: 1, sequence: 2, events: valid.events.slice(0, 1) },
      { schema: 1, sequence: 3, events: valid.events },
      {
        schema: 1,
        sequence: 3,
        events: [
          valid.events[0],
          { ...valid.events[0], sequence: 1 },
          { ...valid.events[1], sequence: 3 },
        ],
      },
    ];
    for (const [index, document] of documents.entries()) {
      const filePath = join(dir, `corrupt-${index}.json`);
      writeFileSync(filePath, typeof document === 'string' ? document : JSON.stringify(document));
      const store = new WorkbenchOverviewHistoryViewAuditStore({ filePath });
      assert.equal(store.size, 0, `document ${index}`);
      assert.deepEqual(store.page({}).events, [], `document ${index}`);
    }
    const validPath = join(dir, 'valid.json');
    writeFileSync(validPath, JSON.stringify(valid));
    assert.equal(new WorkbenchOverviewHistoryViewAuditStore({ filePath: validPath }).size, 2);
    const emptyPath = join(dir, 'empty.json');
    writeFileSync(emptyPath, JSON.stringify({ schema: 1, sequence: 0, events: [] }));
    assert.equal(new WorkbenchOverviewHistoryViewAuditStore({ filePath: emptyPath }).size, 0);

    // Rename failure: the document path is an existing directory.
    const blocked = join(dir, 'blocked');
    mkdirSync(blocked);
    const blockedStore = new WorkbenchOverviewHistoryViewAuditStore({ filePath: blocked });
    assert.equal(blockedStore.record(auditInput(), 1_000).sequence, 1);
    assert.equal(blockedStore.size, 1);

    // Directory creation failure: the parent path is an existing file.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const parentBlocked = new WorkbenchOverviewHistoryViewAuditStore({
      filePath: join(blocker, 'audit.json'),
    });
    assert.equal(parentBlocked.record(auditInput(), 1_000).sequence, 1);
    assert.equal(parentBlocked.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
