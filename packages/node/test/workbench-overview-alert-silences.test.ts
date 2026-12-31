import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES,
  parseWorkbenchOverviewAlertSilence,
  type WorkbenchOverviewAlertSilence,
} from '@agentix-e/novadb-extension-workbench';
import {
  WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE,
  WORKBENCH_OVERVIEW_ALERT_SILENCES_SCHEMA,
  WorkbenchOverviewAlertSilenceStore,
} from '../src/http/workbench-overview-alert-silences.ts';

function silence(id: string, startsAt = 1000, endsAt = 2000, ruleId: string | null = 'errors') {
  return parseWorkbenchOverviewAlertSilence(
    { id, ruleId, startsAt, endsAt, reason: `${id} window` },
    500,
  );
}

test('WorkbenchOverviewAlertSilenceStore adds, lists, prunes and removes silences in memory', () => {
  const store = new WorkbenchOverviewAlertSilenceStore();
  assert.deepEqual(store.list(0), []);
  assert.equal(Object.isFrozen(store.list(0)), true);

  const first = store.add(silence('first'), 100);
  assert.equal(Object.isFrozen(first), true);
  assert.deepEqual(first.map((entry) => entry.id), ['first']);

  const second = store.add(silence('second', 4000, 6000, null), 100);
  assert.deepEqual(second.map((entry) => entry.id), ['first', 'second']);

  assert.throws(
    () => store.add(silence('first'), 100),
    (error: unknown) =>
      (error as { code?: string; status?: number }).code === 'E_VIEW_ALREADY_EXISTS' &&
      (error as { status?: number }).status === 409,
  );
  assert.deepEqual(store.list(100).map((entry) => entry.id), ['first', 'second']);

  assert.equal(store.remove('missing', 1500), false);
  assert.equal(store.remove('first', 1500), true);
  assert.deepEqual(store.list(1500).map((entry) => entry.id), ['second']);

  // `second` starts at 4000 but expires at 6000; before 6000 it is active.
  assert.equal(store.remove('second', 5999), true);
  assert.deepEqual(store.list(5999), []);

  store.add(silence('expired', 10, 20), 0);
  assert.deepEqual(store.list(20), []);
  assert.equal(store.remove('expired', 20), false);
});

test('WorkbenchOverviewAlertSilenceStore enforces the active silence ceiling', () => {
  const store = new WorkbenchOverviewAlertSilenceStore();
  for (let index = 0; index < MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES; index += 1) {
    store.add(silence(`s${index}`, 0, 100_000), 10);
  }
  const full = store.list(10);
  assert.equal(full.length, MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES);
  assert.throws(
    () => store.add(silence('overflow', 0, 100_000), 10),
    (error: unknown) =>
      (error as { code?: string; status?: number }).code === 'E_VIEW_BAD_INPUT' &&
      (error as { status?: number }).status === 422,
  );

  // Expired silences are pruned before the ceiling applies.
  assert.equal(store.list(100_000).length, 0);
  assert.equal(store.add(silence('replacement', 100_000, 200_000), 100_000).length, 1);
});

test('WorkbenchOverviewAlertSilenceStore persists schema documents and restores active silences', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silences-save-'));
  const nested = join(dir, 'nested');
  const filePath = join(nested, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE);
  try {
    const store = new WorkbenchOverviewAlertSilenceStore({ filePath });
    store.add(silence('maintenance', 1000, 5000), 500);
    store.add(silence('all-rules', 1000, 5000, null), 600);
    assert.deepEqual(readdirSync(nested), [WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE]);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      silences: WorkbenchOverviewAlertSilence[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_SILENCES_SCHEMA);
    assert.deepEqual(stored.silences, store.list(600));

    const restored = new WorkbenchOverviewAlertSilenceStore({ filePath });
    assert.deepEqual(restored.list(600), store.list(600));
    assert.equal(Object.isFrozen(restored.list(600)), true);

    assert.equal(restored.remove('maintenance', 700), true);
    const afterRemove = JSON.parse(readFileSync(filePath, 'utf8')) as { silences: unknown[] };
    assert.equal(afterRemove.silences.length, 1);
    assert.equal(new WorkbenchOverviewAlertSilenceStore({ filePath }).list(700).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertSilenceStore ignores malformed documents and missing files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silences-load-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE);
  try {
    assert.deepEqual(
      new WorkbenchOverviewAlertSilenceStore({ filePath }).list(0),
      [],
    );
    const valid = { id: 'maintenance', ruleId: 'errors', startsAt: 1000, endsAt: 2000, reason: '', createdAt: 500 };
    const malformed: unknown[] = [
      'not-json',
      null,
      [],
      { schema: 4, silences: [] },
      { schema: 1, silences: [], extra: true },
      { schema: 1, silences: 'nope' },
      { schema: 1, silences: [null] },
      { schema: 1, silences: [{ ...valid, extra: true }] },
      { schema: 1, silences: [{ ...valid, endsAt: 1 }] },
      { schema: 1, silences: [valid, valid] },
      { schema: 2, silences: [{ ...valid, createdBy: 5 }] },
      { schema: 3, silences: [{ ...valid, createdBy: 'x'.repeat(129) }] },
    ];
    for (const document of malformed) {
      writeFileSync(filePath, typeof document === 'string' ? document : JSON.stringify(document));
      assert.deepEqual(new WorkbenchOverviewAlertSilenceStore({ filePath }).list(1500), []);
    }
    writeFileSync(filePath, JSON.stringify({ schema: 1, silences: [valid] }));
    const loaded = new WorkbenchOverviewAlertSilenceStore({ filePath });
    assert.deepEqual(loaded.list(1500), [{ ...valid, matchers: [], createdBy: '' }]);
    assert.equal(Object.isFrozen(loaded.list(1500)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertSilenceStore upgrades schema 2 documents and persists creators', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silences-legacy-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE);
  try {
    const legacy = {
      id: 'maintenance',
      ruleId: 'errors',
      startsAt: 1000,
      endsAt: 5000,
      reason: 'legacy window',
      createdAt: 500,
      matchers: [],
    };
    writeFileSync(filePath, JSON.stringify({ schema: 2, silences: [legacy] }));
    const restored = new WorkbenchOverviewAlertSilenceStore({ filePath });
    assert.deepEqual(restored.list(600), [{ ...legacy, createdBy: '' }]);

    const owned = parseWorkbenchOverviewAlertSilence(
      { id: 'owned', ruleId: null, startsAt: 1000, endsAt: 5000, reason: 'owned window' },
      600,
      'alice@ops',
    );
    restored.add(owned, 600);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      silences: WorkbenchOverviewAlertSilence[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_SILENCES_SCHEMA);
    assert.equal(stored.silences[1]?.createdBy, 'alice@ops');
    assert.equal(new WorkbenchOverviewAlertSilenceStore({ filePath }).list(700)[1]?.createdBy, 'alice@ops');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertSilenceStore tolerates blocked parents and rename failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silences-fail-'));
  try {
    const blocked = join(dir, 'blocked');
    writeFileSync(blocked, 'not a directory');
    const blockedStore = new WorkbenchOverviewAlertSilenceStore({
      filePath: join(blocked, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE),
    });
    blockedStore.add(silence('maintenance'), 500);
    assert.equal(existsSync(join(blocked, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE)), false);
    assert.deepEqual(blockedStore.list(600).map((entry) => entry.id), ['maintenance']);

    const targetDirectory = join(dir, 'target-is-directory');
    mkdirSync(targetDirectory);
    const renameFailing = new WorkbenchOverviewAlertSilenceStore({ filePath: targetDirectory });
    renameFailing.add(silence('maintenance'), 500);
    assert.deepEqual(readdirSync(dir).sort(), ['blocked', 'target-is-directory']);
    assert.equal(readdirSync(targetDirectory).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertSilenceStore replaces existing silences and ignores missing ids', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silences-update-'));
  try {
    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE);
    const store = new WorkbenchOverviewAlertSilenceStore({ filePath });
    const original = parseWorkbenchOverviewAlertSilence(
      { id: 'maintenance', ruleId: 'errors', startsAt: 1000, endsAt: 2000, reason: 'first' },
      500,
      'alice@ops',
    );
    store.add(original, 100);
    const storedOriginal = store.update(original, 900);
    assert.deepEqual(storedOriginal, original);
    assert.deepEqual(store.list(900), [original]);

    const updated = parseWorkbenchOverviewAlertSilence(
      { id: 'maintenance', ruleId: null, startsAt: 1000, endsAt: 9000, reason: 'extended' },
      500,
      'alice@ops',
    );
    const stored = store.update(updated, 1000);
    assert.deepEqual(stored, updated);
    assert.deepEqual(store.list(1000), [updated]);
    const restored = new WorkbenchOverviewAlertSilenceStore({ filePath });
    assert.deepEqual(restored.list(1000), [updated]);

    const missing = parseWorkbenchOverviewAlertSilence(
      { id: 'missing', ruleId: null, startsAt: 1000, endsAt: 9000, reason: 'nope' },
      500,
    );
    assert.equal(store.update(missing, 1000), null);

    // Expired silences are pruned before the lookup, so updating them returns null.
    assert.equal(store.list(9000).length, 0);
    assert.equal(store.update(updated, 9000), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
