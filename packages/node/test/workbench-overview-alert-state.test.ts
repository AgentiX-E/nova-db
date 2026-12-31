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
import type { WorkbenchOverviewAlertTrackerSnapshot } from '@agentix-e/novadb-extension-workbench';
import {
  WORKBENCH_OVERVIEW_ALERT_STATE_FILE,
  WORKBENCH_OVERVIEW_ALERT_STATE_SCHEMA,
  WorkbenchOverviewAlertStateStore,
} from '../src/http/workbench-overview-alert-state.ts';

const SNAPSHOT: WorkbenchOverviewAlertTrackerSnapshot = {
  rules: [
    {
      id: 'errors',
      state: 'firing',
      since: 100,
      condition: 'queries.errors|gt|5|0',
    },
  ],
  history: [
    {
      at: 100,
      ruleId: 'errors',
      from: 'inactive',
      to: 'firing',
      value: 6,
      severity: 'warning',
    },
  ],
};

test('WorkbenchOverviewAlertStateStore loads null without a path or readable document', () => {
  const memory = new WorkbenchOverviewAlertStateStore();
  assert.equal(memory.load(), null);
  memory.save(SNAPSHOT);

  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-state-load-'));
  try {
    assert.equal(
      new WorkbenchOverviewAlertStateStore({ filePath: join(dir, 'missing.json') }).load(),
      null,
    );

    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_STATE_FILE);
    const malformed: unknown[] = [
      'not-json',
      null,
      [],
      { schema: 2, rules: [], history: [] },
      { schema: 1, rules: [], history: [], extra: true },
      { schema: 1, rules: 'nope', history: [] },
      { schema: 1, rules: [], history: 'nope' },
      {
        schema: 1,
        rules: [{ id: 'errors', state: 'inactive', since: 1, condition: 'queries.errors|gt|5|0' }],
        history: [],
      },
    ];
    for (const document of malformed) {
      writeFileSync(filePath, typeof document === 'string' ? document : JSON.stringify(document));
      assert.equal(new WorkbenchOverviewAlertStateStore({ filePath }).load(), null);
    }

    writeFileSync(
      filePath,
      JSON.stringify({
        schema: WORKBENCH_OVERVIEW_ALERT_STATE_SCHEMA,
        rules: SNAPSHOT.rules,
        history: SNAPSHOT.history,
      }),
    );
    const loaded = new WorkbenchOverviewAlertStateStore({ filePath }).load();
    assert.deepEqual(loaded, SNAPSHOT);
    assert.equal(Object.isFrozen(loaded), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertStateStore persists atomically and skips identical payloads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-state-save-'));
  const nested = join(dir, 'nested');
  const filePath = join(nested, WORKBENCH_OVERVIEW_ALERT_STATE_FILE);
  try {
    const store = new WorkbenchOverviewAlertStateStore({ filePath });
    store.save(SNAPSHOT);
    assert.deepEqual(readdirSync(nested), [WORKBENCH_OVERVIEW_ALERT_STATE_FILE]);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      rules: unknown[];
      history: unknown[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_STATE_SCHEMA);
    assert.deepEqual(stored.rules, SNAPSHOT.rules);
    assert.deepEqual(stored.history, SNAPSHOT.history);

    writeFileSync(filePath, 'sentinel');
    store.save(SNAPSHOT);
    assert.equal(readFileSync(filePath, 'utf8'), 'sentinel');

    const updated: WorkbenchOverviewAlertTrackerSnapshot = {
      rules: [],
      history: [
        ...SNAPSHOT.history,
        {
          at: 200,
          ruleId: 'errors',
          from: 'firing',
          to: 'inactive',
          value: 0,
          severity: 'warning',
        },
      ],
    };
    store.save(updated);
    const reloaded = new WorkbenchOverviewAlertStateStore({ filePath }).load();
    assert.deepEqual(reloaded, updated);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertStateStore tolerates blocked parents and rename failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-state-fail-'));
  try {
    const blocked = join(dir, 'blocked');
    writeFileSync(blocked, 'not a directory');
    const blockedStore = new WorkbenchOverviewAlertStateStore({
      filePath: join(blocked, WORKBENCH_OVERVIEW_ALERT_STATE_FILE),
    });
    blockedStore.save(SNAPSHOT);
    assert.equal(existsSync(join(blocked, WORKBENCH_OVERVIEW_ALERT_STATE_FILE)), false);

    const targetDirectory = join(dir, 'target-is-directory');
    mkdirSync(targetDirectory);
    const renameFailing = new WorkbenchOverviewAlertStateStore({ filePath: targetDirectory });
    renameFailing.save(SNAPSHOT);
    assert.deepEqual(readdirSync(dir).sort(), ['blocked', 'target-is-directory']);
    assert.equal(readdirSync(targetDirectory).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
