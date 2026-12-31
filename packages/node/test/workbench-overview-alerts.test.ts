import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseWorkbenchOverviewAlertRules,
  type WorkbenchOverviewAlertRule,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RULES_FILE,
  WORKBENCH_OVERVIEW_ALERT_RULES_SCHEMA,
  WorkbenchOverviewAlertStore,
} from '../src/http/workbench-overview-alerts.ts';

const RULES: readonly WorkbenchOverviewAlertRule[] = parseWorkbenchOverviewAlertRules({
  rules: [
    { id: 'always-on', metric: 'requests.total', comparator: 'gte', threshold: 0, severity: 'critical' },
    { id: 'errors-high', metric: 'queries.errors', comparator: 'gt', threshold: 99 },
  ],
});

test('WorkbenchOverviewAlertStore keeps frozen empty rules in memory without a file path', () => {
  const store = new WorkbenchOverviewAlertStore();
  assert.equal(store.size, 0);
  assert.equal(Object.isFrozen(store.list()), true);
  assert.deepEqual(store.list(), []);

  const stored = store.replace(RULES);
  assert.equal(Object.isFrozen(stored), true);
  assert.equal(store.size, 2);
  assert.deepEqual(store.list(), RULES);
  assert.equal(store.list()[0]?.severity, 'critical');
  assert.equal(store.list()[1]?.severity, 'warning');

  const empty = store.replace([]);
  assert.deepEqual(empty, []);
  assert.equal(store.size, 0);
});

test('WorkbenchOverviewAlertStore rejects invalid replacements without disturbing stored rules', () => {
  const store = new WorkbenchOverviewAlertStore();
  store.replace(RULES);
  const invalid = [
    [{ id: 'dup', metric: 'queries.errors', comparator: 'gt', threshold: 1 }, { id: 'dup', metric: 'queries.errors', comparator: 'gt', threshold: 2 }],
    [{ id: 'BAD ID', metric: 'queries.errors', comparator: 'gt', threshold: 1 }],
    [{ id: 'negative', metric: 'queries.errors', comparator: 'gt', threshold: -1 }],
  ];
  for (const rules of invalid) {
    assert.throws(
      () => store.replace(rules as unknown as readonly WorkbenchOverviewAlertRule[]),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'E_VIEW_BAD_INPUT',
    );
    assert.equal(store.size, 2);
    assert.deepEqual(store.list(), RULES);
  }
});

test('WorkbenchOverviewAlertStore persists one schema document and restores it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-rules-persist-'));
  const filePath = join(dir, 'nested', WORKBENCH_OVERVIEW_ALERT_RULES_FILE);
  try {
    const store = new WorkbenchOverviewAlertStore({ filePath });
    assert.equal(store.size, 0);
    assert.equal(existsSync(filePath), false);

    store.replace(RULES);
    assert.equal(existsSync(filePath), true);
    assert.deepEqual(readdirSync(join(dir, 'nested')), [WORKBENCH_OVERVIEW_ALERT_RULES_FILE]);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      rules: WorkbenchOverviewAlertRule[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_RULES_SCHEMA);
    assert.deepEqual(stored.rules, RULES);

    const restored = new WorkbenchOverviewAlertStore({ filePath });
    assert.equal(restored.size, 2);
    assert.deepEqual(restored.list(), RULES);
    assert.equal(Object.isFrozen(restored.list()), true);

    restored.replace([]);
    const cleared = JSON.parse(readFileSync(filePath, 'utf8')) as { rules: unknown[] };
    assert.deepEqual(cleared.rules, []);
    assert.equal(new WorkbenchOverviewAlertStore({ filePath }).size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertStore ignores malformed documents and tolerates write failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-rules-malformed-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RULES_FILE);
  const valid = { schema: 1, rules: RULES };
  const malformed: unknown[] = [
    'not-json',
    [],
    { ...valid, schema: 2 },
    { schema: 1 },
    { schema: 1, rules: 'not-array' },
    { schema: 1, rules: [null] },
    { schema: 1, rules: [{ id: 'ok', metric: 'cpu', comparator: 'gt', threshold: 1 }] },
    { schema: 1, rules: [{ id: 'dup', metric: 'queries.errors', comparator: 'gt', threshold: 1 }, { id: 'dup', metric: 'queries.errors', comparator: 'gt', threshold: 1 }] },
  ];
  try {
    for (const document of malformed) {
      writeFileSync(filePath, typeof document === 'string' ? document : JSON.stringify(document));
      const store = new WorkbenchOverviewAlertStore({ filePath });
      assert.equal(store.size, 0);
      assert.deepEqual(store.list(), []);
    }
    writeFileSync(filePath, JSON.stringify(valid));
    const loaded = new WorkbenchOverviewAlertStore({ filePath });
    assert.equal(loaded.size, 2);
    assert.deepEqual(loaded.list(), RULES);

    const blocked = join(dir, 'blocked');
    writeFileSync(blocked, 'not a directory');
    const store = new WorkbenchOverviewAlertStore({
      filePath: join(blocked, WORKBENCH_OVERVIEW_ALERT_RULES_FILE),
    });
    const replaced = store.replace([RULES[0]!]);
    assert.equal(replaced.length, 1);
    assert.deepEqual(store.list(), [RULES[0]]);
    assert.equal(existsSync(join(blocked, WORKBENCH_OVERVIEW_ALERT_RULES_FILE)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alerts route evaluates, persists and survives a server restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-rules-http-'));
  const startServer = async () => {
    const config = parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    const server = createNovaServer(config);
    const listen = await server.listen();
    return { server, base: `http://${listen.host}:${listen.port}` };
  };
  try {
    const first = await startServer();
    try {
      const emptyResponse = await fetch(`${first.base}/workbench/overview/alerts`);
      assert.equal(emptyResponse.status, 200);
      const emptyBody = (await emptyResponse.json()) as {
        results: { evaluatedAt: number; rules: number; firing: number; alerts: unknown[] };
      };
      assert.equal(typeof emptyBody.results.evaluatedAt, 'number');
      assert.equal(emptyBody.results.rules, 0);
      assert.equal(emptyBody.results.firing, 0);
      assert.deepEqual(emptyBody.results.alerts, []);

      const unknownKey = await fetch(`${first.base}/workbench/overview/alerts?limit=1`);
      assert.equal(unknownKey.status, 400);
      assert.equal(((await unknownKey.json()) as { code: string }).code, 'E_VALIDATION_FAILED');

      const invalidResponse = await fetch(`${first.base}/workbench/overview/alerts`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rules: [{ id: 'BAD ID', metric: 'queries.errors', comparator: 'gt', threshold: 1 }] }),
      });
      assert.equal(invalidResponse.status, 422);
      assert.equal(((await invalidResponse.json()) as { code: string }).code, 'E_VIEW_BAD_INPUT');

      const putResponse = await fetch(`${first.base}/workbench/overview/alerts`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rules: [
            { id: 'always-on', metric: 'requests.total', comparator: 'gte', threshold: 0, severity: 'critical' },
            { id: 'errors-high', metric: 'queries.errors', comparator: 'gt', threshold: 99 },
          ],
        }),
      });
      assert.equal(putResponse.status, 200);
      const putBody = (await putResponse.json()) as {
        results: { count: number; rules: WorkbenchOverviewAlertRule[] };
      };
      assert.equal(putBody.results.count, 2);
      assert.deepEqual(putBody.results.rules, RULES);
      assert.equal(putBody.results.rules[1]?.severity, 'warning');

      const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RULES_FILE);
      assert.equal(existsSync(filePath), true);
      const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
        schema: number;
        rules: WorkbenchOverviewAlertRule[];
      };
      assert.equal(stored.schema, 1);
      assert.deepEqual(stored.rules, RULES);

      const evaluatedResponse = await fetch(`${first.base}/workbench/overview/alerts`);
      assert.equal(evaluatedResponse.status, 200);
      const evaluated = (await evaluatedResponse.json()) as {
        results: {
          rules: number;
          firing: number;
          alerts: { id: string; value: number; firing: boolean; severity: string }[];
        };
      };
      assert.equal(evaluated.results.rules, 2);
      assert.equal(evaluated.results.firing, 1);
      assert.equal(evaluated.results.alerts[0]?.id, 'always-on');
      assert.equal(evaluated.results.alerts[0]?.firing, true);
      assert.equal(evaluated.results.alerts[0]?.severity, 'critical');
      assert.equal(evaluated.results.alerts[0]!.value >= 0, true);
      assert.equal(evaluated.results.alerts[1]?.id, 'errors-high');
      assert.equal(evaluated.results.alerts[1]?.firing, false);
    } finally {
      await first.server.close();
    }

    const second = await startServer();
    try {
      const restoredResponse = await fetch(`${second.base}/workbench/overview/alerts`);
      assert.equal(restoredResponse.status, 200);
      const restored = (await restoredResponse.json()) as {
        results: { rules: number; firing: number; alerts: { id: string; firing: boolean }[] };
      };
      assert.equal(restored.results.rules, 2);
      assert.equal(restored.results.firing, 1);
      assert.deepEqual(
        restored.results.alerts.map((alert) => [alert.id, alert.firing]),
        [
          ['always-on', true],
          ['errors-high', false],
        ],
      );

      const clearedResponse = await fetch(`${second.base}/workbench/overview/alerts`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rules: [] }),
      });
      assert.equal(clearedResponse.status, 200);
      assert.equal(((await clearedResponse.json()) as { results: { count: number } }).results.count, 0);

      const afterClear = await fetch(`${second.base}/workbench/overview/alerts`);
      const cleared = (await afterClear.json()) as { results: { rules: number; firing: number } };
      assert.equal(cleared.results.rules, 0);
      assert.equal(cleared.results.firing, 0);
    } finally {
      await second.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
