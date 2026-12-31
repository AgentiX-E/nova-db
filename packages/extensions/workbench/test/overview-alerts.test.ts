import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_HISTORY,
  MAX_WORKBENCH_OVERVIEW_ALERT_RULES,
  NovaError,
  WorkbenchOverviewAlertTracker,
  createWorkbenchGateway,
  evaluateWorkbenchOverviewAlerts,
  parseWorkbenchOverviewAlertRules,
  parseWorkbenchOverviewAlertTrackerSnapshot,
  summarizeWorkbenchOverview,
  type WorkbenchGatewayHost,
  type WorkbenchHttpReply,
  type WorkbenchOverviewAlertReport,
  type WorkbenchOverviewAlertRule,
  type WorkbenchOverviewMetrics,
} from '../src/index.ts';

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
    overview: { sampleIntervalMs: 0, maxSamples: 120, persistence: false },
    copy: { availableLocales: ['en'], defaultLocale: 'en', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: false,
  };
}

function richOverview() {
  const metrics: WorkbenchOverviewMetrics = {
    replication: {
      nodeId: 'node-a',
      replication: { records: 5, bytes: 100, conflicts: 3 },
      sync: { peers: [{ state: 'healthy' }, { state: 'down' }, { state: 'down' }] },
      directory: null,
    },
    storageEvents: { activeStreams: 1, openedStreams: 2, droppedFrames: 7 },
    http: { requests: [{ route: '/queries', count: 10 }] },
    queries: {
      requests: [
        { outcome: 'ok', count: 4 },
        { outcome: 'error', count: 4 },
      ],
      rows: [{ rows: 6 }],
    },
    extensions: { slots: [{ slotId: 'a' }], approvals: { total: 4, pending: 5 } },
    runProgress: {
      runs: { running: 0, succeeded: 2, failed: 1, cancelled: 0 },
      events: 3,
    },
  };
  return summarizeWorkbenchOverview(metrics);
}

function overviewWithErrorCount(error: number) {
  const metrics: WorkbenchOverviewMetrics = {
    replication: {
      nodeId: 'node-a',
      replication: { records: 5, bytes: 100, conflicts: 3 },
      sync: { peers: [{ state: 'healthy' }] },
      directory: null,
    },
    storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
    http: { requests: [] },
    queries: { requests: [{ outcome: 'error', count: error }], rows: [] },
    extensions: { slots: [], approvals: { total: 0, pending: 0 } },
    runProgress: null,
  } as WorkbenchOverviewMetrics;
  return summarizeWorkbenchOverview(metrics);
}

const EMPTY_OVERVIEW_METRICS: WorkbenchOverviewMetrics = {
  replication: null,
  storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
  http: { requests: [] },
  queries: { requests: [], rows: [] },
  extensions: null,
  runProgress: null,
};

function rule(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    threshold: 5,
    ...overrides,
  };
}

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

test('parseWorkbenchOverviewAlertRules normalizes rules, applies severity defaults and freezes output', () => {
  const parsed = parseWorkbenchOverviewAlertRules({
    rules: [
      rule({ id: 'errors' }),
      rule({ id: 'pending-approvals', metric: 'approvals.pending', comparator: 'gte', threshold: 2, severity: 'critical' }),
      rule({ id: 'conflicts.v1', metric: 'replication.conflicts', comparator: 'eq', threshold: 0, severity: 'warning' }),
    ],
  });
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed[0]), true);
  assert.deepEqual(parsed, [
    { id: 'errors', metric: 'queries.errors', comparator: 'gt', threshold: 5, severity: 'warning', for: 0 },
    { id: 'pending-approvals', metric: 'approvals.pending', comparator: 'gte', threshold: 2, severity: 'critical', for: 0 },
    { id: 'conflicts.v1', metric: 'replication.conflicts', comparator: 'eq', threshold: 0, severity: 'warning', for: 0 },
  ]);

  const empty = parseWorkbenchOverviewAlertRules({ rules: [] });
  assert.equal(Object.isFrozen(empty), true);
  assert.deepEqual(empty, []);

  const withFor = parseWorkbenchOverviewAlertRules({
    rules: [rule({ for: 86_400_000 })],
  });
  assert.equal(withFor[0]?.for, 86_400_000);

  const maxRules = parseWorkbenchOverviewAlertRules({
    rules: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_RULES }, (_, index) =>
      rule({ id: `rule-${index}` }),
    ),
  });
  assert.equal(maxRules.length, MAX_WORKBENCH_OVERVIEW_ALERT_RULES);
});

test('parseWorkbenchOverviewAlertRules rejects malformed documents and rules with E_VIEW_BAD_INPUT', () => {
  const rejected: unknown[] = [
    'not-an-object',
    null,
    [],
    { rules: [] , extra: 1 },
    {},
    { rules: 'nope' },
    { rules: [null] },
    { rules: [rule({ extra: true })] },
    { rules: [rule({ id: '' })] },
    { rules: [rule({ id: 'Upper' })] },
    { rules: [rule({ id: 'has space' })] },
    { rules: [rule({ id: 'a'.repeat(65) })] },
    { rules: [rule({ id: 7 })] },
    { rules: [rule({ metric: 'cpu' })] },
    { rules: [rule({ metric: 7 })] },
    { rules: [rule({ comparator: 'ne' })] },
    { rules: [rule({ comparator: 7 })] },
    { rules: [rule({ threshold: -1 })] },
    { rules: [rule({ threshold: 1.5 })] },
    { rules: [rule({ threshold: '5' })] },
    { rules: [rule({ threshold: Number.NaN })] },
    { rules: [rule({ severity: 'info' })] },
    { rules: [rule({ severity: 5 })] },
    { rules: [rule({ for: -1 })] },
    { rules: [rule({ for: 1.5 })] },
    { rules: [rule({ for: '5' })] },
    { rules: [rule({ for: Number.NaN })] },
    { rules: [rule({ for: null })] },
    { rules: [rule({ for: 86_400_001 })] },
    { rules: [rule({ id: 'dup' }), rule({ id: 'dup' })] },
    { rules: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_RULES + 1 }, (_, index) => rule({ id: `rule-${index}` })) },
  ];
  for (const document of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertRules(document),
      (error: unknown) => isBadInput(error),
      JSON.stringify(document),
    );
  }
});

test('evaluateWorkbenchOverviewAlerts maps every metric and comparator', () => {
  const rules: readonly WorkbenchOverviewAlertRule[] = parseWorkbenchOverviewAlertRules({
    rules: [
      { id: 'requests-gt', metric: 'requests.total', comparator: 'gt', threshold: 9 },
      { id: 'queries-gte', metric: 'queries.total', comparator: 'gte', threshold: 8 },
      { id: 'errors-lt', metric: 'queries.errors', comparator: 'lt', threshold: 4 },
      { id: 'pending-lte', metric: 'approvals.pending', comparator: 'lte', threshold: 5, severity: 'critical' },
      { id: 'conflicts-eq', metric: 'replication.conflicts', comparator: 'eq', threshold: 3 },
      { id: 'sync-down-gt', metric: 'replication.syncDown', comparator: 'gt', threshold: 2 },
      { id: 'runs-failed-gte', metric: 'runs.failed', comparator: 'gte', threshold: 2 },
      { id: 'dropped-lt', metric: 'storage.droppedFrames', comparator: 'lt', threshold: 10 },
    ],
  });
  const report = evaluateWorkbenchOverviewAlerts(rules, richOverview(), 1234);
  assert.equal(Object.isFrozen(report), true);
  assert.equal(Object.isFrozen(report.alerts), true);
  for (const alert of report.alerts) assert.equal(Object.isFrozen(alert), true);
  assert.equal(report.evaluatedAt, 1234);
  assert.equal(report.rules, 8);
  assert.equal(report.firing, 5);
  assert.equal(report.pending, 0);
  assert.deepEqual(report.history, []);
  assert.deepEqual(
    report.alerts.map((alert) => [alert.id, alert.value, alert.firing]),
    [
      ['requests-gt', 10, true],
      ['queries-gte', 8, true],
      ['errors-lt', 4, false],
      ['pending-lte', 5, true],
      ['conflicts-eq', 3, true],
      ['sync-down-gt', 2, false],
      ['runs-failed-gte', 1, false],
      ['dropped-lt', 7, true],
    ],
  );
  assert.deepEqual(report.alerts[3], {
    id: 'pending-lte',
    metric: 'approvals.pending',
    comparator: 'lte',
    threshold: 5,
    severity: 'critical',
    for: 0,
    value: 5,
    firing: true,
    state: 'firing',
    since: 1234,
  });

  const empty = evaluateWorkbenchOverviewAlerts([], richOverview(), 0);
  assert.equal(empty.rules, 0);
  assert.equal(empty.firing, 0);
  assert.equal(empty.pending, 0);
  assert.deepEqual(empty.alerts, []);
  assert.deepEqual(empty.history, []);
});

test('evaluateWorkbenchOverviewAlerts reports sustained rules as pending without history', () => {
  const rules = parseWorkbenchOverviewAlertRules({
    rules: [
      { id: 'sustained', metric: 'queries.errors', comparator: 'gt', threshold: 1, for: 500 },
      { id: 'quiet', metric: 'queries.errors', comparator: 'gt', threshold: 90, for: 500 },
    ],
  });
  const report = evaluateWorkbenchOverviewAlerts(rules, richOverview(), 9000);
  assert.equal(report.firing, 0);
  assert.equal(report.pending, 1);
  assert.deepEqual(
    report.alerts.map((alert) => [alert.id, alert.state, alert.since, alert.firing, alert.for]),
    [
      ['sustained', 'pending', 9000, false, 500],
      ['quiet', 'inactive', null, false, 500],
    ],
  );
  assert.deepEqual(report.history, []);
});

test('parseWorkbenchOverviewAlertTrackerSnapshot validates and freezes snapshots', () => {
  const valid = parseWorkbenchOverviewAlertTrackerSnapshot({
    rules: [
      {
        id: 'errors',
        state: 'pending',
        since: 10,
        condition: 'queries.errors|gt|5|50',
      },
    ],
    history: [
      {
        at: 10,
        ruleId: 'errors',
        from: 'inactive',
        to: 'pending',
        value: 6,
        severity: 'warning',
      },
    ],
  });
  assert.equal(Object.isFrozen(valid), true);
  assert.equal(Object.isFrozen(valid.rules), true);
  assert.equal(Object.isFrozen(valid.rules[0]), true);
  assert.equal(Object.isFrozen(valid.history), true);
  assert.equal(Object.isFrozen(valid.history[0]), true);
  assert.deepEqual(valid.rules, [
    { id: 'errors', state: 'pending', since: 10, condition: 'queries.errors|gt|5|50' },
  ]);
  assert.deepEqual(valid.history, [
    {
      at: 10,
      ruleId: 'errors',
      from: 'inactive',
      to: 'pending',
      value: 6,
      severity: 'warning',
    },
  ]);
  assert.deepEqual(parseWorkbenchOverviewAlertTrackerSnapshot({ rules: [], history: [] }), {
    rules: [],
    history: [],
  });

  const ruleEntry = {
    id: 'errors',
    state: 'pending',
    since: 10,
    condition: 'queries.errors|gt|5|50',
  };
  const transition = {
    at: 10,
    ruleId: 'errors',
    from: 'inactive',
    to: 'pending',
    value: 6,
    severity: 'warning',
  };
  const rejected: unknown[] = [
    'not-an-object',
    null,
    [],
    { rules: [], history: [], extra: true },
    { history: [] },
    { rules: [] },
    { rules: 'nope', history: [] },
    { rules: [], history: 'nope' },
    {
      rules: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_RULES + 1 }, (_, index) => ({
        ...ruleEntry,
        id: `rule-${index}`,
      })),
      history: [],
    },
    {
      rules: [],
      history: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_HISTORY + 1 }, (_, index) => ({
        ...transition,
        at: index,
      })),
    },
    { rules: [null], history: [] },
    { rules: [{ ...ruleEntry, extra: 1 }], history: [] },
    { rules: [{ ...ruleEntry, id: '' }], history: [] },
    { rules: [{ ...ruleEntry, id: 'BAD' }], history: [] },
    { rules: [ruleEntry, ruleEntry], history: [] },
    { rules: [{ ...ruleEntry, state: 'inactive' }], history: [] },
    { rules: [{ ...ruleEntry, state: 'other' }], history: [] },
    { rules: [{ ...ruleEntry, since: -1 }], history: [] },
    { rules: [{ ...ruleEntry, since: 1.5 }], history: [] },
    { rules: [{ ...ruleEntry, since: '1' }], history: [] },
    { rules: [{ ...ruleEntry, condition: '' }], history: [] },
    { rules: [{ ...ruleEntry, condition: 'bad condition' }], history: [] },
    { rules: [{ ...ruleEntry, condition: 5 }], history: [] },
    { rules: [], history: [null] },
    { rules: [], history: [{ ...transition, extra: 1 }] },
    { rules: [], history: [{ ...transition, at: -1 }] },
    { rules: [], history: [{ ...transition, at: 1.5 }] },
    { rules: [], history: [{ ...transition, ruleId: 'BAD' }] },
    { rules: [], history: [{ ...transition, ruleId: 5 }] },
    { rules: [], history: [{ ...transition, from: 'other' }] },
    { rules: [], history: [{ ...transition, from: 5 }] },
    { rules: [], history: [{ ...transition, to: 'other' }] },
    { rules: [], history: [{ ...transition, to: 5 }] },
    { rules: [], history: [{ ...transition, to: 'inactive' }] },
    { rules: [], history: [{ ...transition, value: -1 }] },
    { rules: [], history: [{ ...transition, value: 1.5 }] },
    { rules: [], history: [{ ...transition, severity: 'info' }] },
    { rules: [], history: [{ ...transition, severity: 5 }] },
  ];
  for (const document of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertTrackerSnapshot(document),
      (error: unknown) => isBadInput(error),
      JSON.stringify(document),
    );
  }
});

test('WorkbenchOverviewAlertTracker fires immediately and records only state changes', () => {
  const tracker = new WorkbenchOverviewAlertTracker();
  const rules = parseWorkbenchOverviewAlertRules({
    rules: [{ id: 'errors', metric: 'queries.errors', comparator: 'gt', threshold: 3 }],
  });
  const firingOver: WorkbenchOverviewMetrics = {
    replication: null,
    storageEvents: { activeStreams: 0, openedStreams: 0, droppedFrames: 0 },
    http: { requests: [] },
    queries: { requests: [{ outcome: 'error', count: 4 }], rows: [] },
    extensions: null,
    runProgress: null,
  };
  const on = summarizeWorkbenchOverview(firingOver);
  const off = overviewWithErrorCount(0);

  const idle = tracker.evaluate(rules, off, 100);
  assert.equal(idle.firing, 0);
  assert.equal(idle.pending, 0);
  assert.equal(idle.alerts[0]?.state, 'inactive');
  assert.equal(idle.alerts[0]?.since, null);
  assert.equal(idle.alerts[0]?.firing, false);
  assert.deepEqual(idle.history, []);

  const first = tracker.evaluate(rules, on, 200);
  assert.equal(first.firing, 1);
  assert.equal(first.alerts[0]?.state, 'firing');
  assert.equal(first.alerts[0]?.since, 200);
  assert.equal(first.alerts[0]?.firing, true);
  assert.deepEqual(first.history, [
    {
      at: 200,
      ruleId: 'errors',
      from: 'inactive',
      to: 'firing',
      value: 4,
      severity: 'warning',
    },
  ]);

  const held = tracker.evaluate(rules, on, 300);
  assert.equal(held.alerts[0]?.state, 'firing');
  assert.equal(held.alerts[0]?.since, 200);
  assert.equal(held.history.length, 1);

  const resolved = tracker.evaluate(rules, off, 400);
  assert.equal(resolved.firing, 0);
  assert.equal(resolved.alerts[0]?.state, 'inactive');
  assert.equal(resolved.alerts[0]?.since, null);
  assert.equal(resolved.history.length, 2);
  assert.deepEqual(resolved.history[1], {
    at: 400,
    ruleId: 'errors',
    from: 'firing',
    to: 'inactive',
    value: 0,
    severity: 'warning',
  });

  const stillIdle = tracker.evaluate(rules, off, 500);
  assert.equal(stillIdle.history.length, 2);
});

test('WorkbenchOverviewAlertTracker requires sustained duration before firing and cancels pending', () => {
  const tracker = new WorkbenchOverviewAlertTracker();
  const rules = parseWorkbenchOverviewAlertRules({
    rules: [
      { id: 'sustained', metric: 'queries.errors', comparator: 'gt', threshold: 3, for: 50 },
    ],
  });
  const on = overviewWithErrorCount(4);
  const off = overviewWithErrorCount(0);

  const pending = tracker.evaluate(rules, on, 100);
  assert.equal(pending.firing, 0);
  assert.equal(pending.pending, 1);
  assert.equal(pending.alerts[0]?.state, 'pending');
  assert.equal(pending.alerts[0]?.since, 100);
  assert.deepEqual(pending.history, [
    {
      at: 100,
      ruleId: 'sustained',
      from: 'inactive',
      to: 'pending',
      value: 4,
      severity: 'warning',
    },
  ]);

  const stillPending = tracker.evaluate(rules, on, 149);
  assert.equal(stillPending.pending, 1);
  assert.equal(stillPending.alerts[0]?.since, 100);
  assert.equal(stillPending.history.length, 1);

  const fired = tracker.evaluate(rules, on, 150);
  assert.equal(fired.firing, 1);
  assert.equal(fired.pending, 0);
  assert.equal(fired.alerts[0]?.state, 'firing');
  assert.equal(fired.alerts[0]?.since, 150);
  assert.equal(fired.history.length, 2);
  assert.deepEqual(fired.history[1], {
    at: 150,
    ruleId: 'sustained',
    from: 'pending',
    to: 'firing',
    value: 4,
    severity: 'warning',
  });

  const resolved = tracker.evaluate(rules, off, 250);
  assert.equal(resolved.firing, 0);
  assert.equal(resolved.history.length, 3);
  assert.equal(resolved.history[2]?.from, 'firing');
  assert.equal(resolved.history[2]?.to, 'inactive');

  const repending = tracker.evaluate(rules, on, 300);
  assert.equal(repending.pending, 1);
  assert.equal(repending.alerts[0]?.since, 300);
  const cancelled = tracker.evaluate(rules, off, 320);
  assert.equal(cancelled.pending, 0);
  assert.equal(cancelled.history.length, 5);
  assert.equal(cancelled.history[4]?.from, 'pending');
  assert.equal(cancelled.history[4]?.to, 'inactive');
});

test('WorkbenchOverviewAlertTracker restores state, reconciles changed conditions and caps history', () => {
  const rule = { id: 'errors', metric: 'queries.errors', comparator: 'gt', threshold: 3 };
  const initialRules = parseWorkbenchOverviewAlertRules({ rules: [rule] });
  const on = overviewWithErrorCount(4);
  const tracker = new WorkbenchOverviewAlertTracker();
  tracker.evaluate(initialRules, on, 10);
  const snapshot = tracker.exportState();
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.rules), true);
  assert.equal(Object.isFrozen(snapshot.history), true);
  assert.deepEqual(snapshot.rules, [
    { id: 'errors', state: 'firing', since: 10, condition: 'queries.errors|gt|3|0' },
  ]);

  const restored = new WorkbenchOverviewAlertTracker(snapshot);
  const severityChanged = parseWorkbenchOverviewAlertRules({
    rules: [{ ...rule, severity: 'critical' }],
  });
  const continued = restored.evaluate(severityChanged, on, 20);
  assert.equal(continued.alerts[0]?.state, 'firing');
  assert.equal(continued.alerts[0]?.since, 10);
  assert.equal(continued.alerts[0]?.severity, 'critical');
  assert.equal(continued.history.length, 1);

  const forChanged = parseWorkbenchOverviewAlertRules({ rules: [{ ...rule, for: 5 }] });
  const reprocessed = restored.evaluate(forChanged, on, 30);
  assert.equal(reprocessed.alerts[0]?.state, 'pending');
  assert.equal(reprocessed.alerts[0]?.since, 30);
  assert.equal(reprocessed.history.length, 2);
  assert.equal(reprocessed.history[1]?.from, 'inactive');

  restored.reconcile([]);
  assert.deepEqual(restored.exportState().rules, []);

  const pendingTracker = new WorkbenchOverviewAlertTracker();
  const sustained = parseWorkbenchOverviewAlertRules({ rules: [{ ...rule, for: 50 }] });
  pendingTracker.evaluate(sustained, on, 100);
  const restoredPending = new WorkbenchOverviewAlertTracker(pendingTracker.exportState());
  const eventuallyFired = restoredPending.evaluate(sustained, on, 200);
  assert.equal(eventuallyFired.firing, 1);
  assert.equal(eventuallyFired.history.at(-1)?.from, 'pending');
  assert.equal(eventuallyFired.history.at(-1)?.to, 'firing');

  const capped = new WorkbenchOverviewAlertTracker();
  const immediate = parseWorkbenchOverviewAlertRules({ rules: [rule] });
  const off = overviewWithErrorCount(0);
  for (let index = 0; index < 60; index += 1) {
    capped.evaluate(immediate, on, index * 2);
    capped.evaluate(immediate, off, index * 2 + 1);
  }
  const cappedState = capped.exportState();
  assert.equal(cappedState.history.length, MAX_WORKBENCH_OVERVIEW_ALERT_HISTORY);
  assert.equal(cappedState.history[0]?.at, 20);
  assert.equal(cappedState.history.at(-1)?.at, 119);
});

async function callRoute(
  options: {
    readonly overview?: () => WorkbenchOverviewMetrics;
    readonly overviewAlertRules?: () => readonly WorkbenchOverviewAlertRule[];
    readonly saveOverviewAlertRules?: (rules: readonly WorkbenchOverviewAlertRule[]) => void;
    readonly evaluateOverviewAlerts?: () => WorkbenchOverviewAlertReport | null;
  },
  method: string,
  url = 'http://localhost/workbench/overview/alerts',
  body?: unknown,
): Promise<WorkbenchHttpReply> {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-overview-alerts-'));
  try {
    const gateway = createWorkbenchGateway({
      workbench: workbenchConfig(),
      dataDir,
      ...options,
    });
    const routes: {
      method: string;
      pattern: string;
      handler: (params: Record<string, string>, ctx: never) => WorkbenchHttpReply | Promise<WorkbenchHttpReply>;
    }[] = [];
    const host: WorkbenchGatewayHost = {
      add(routeMethod, routePattern, handler) {
        routes.push({ method: routeMethod, pattern: routePattern, handler: handler as never });
      },
      addStaticAsset() {},
      engine: { query: () => ({ results: { rows: [] } }) },
      lsn: () => 7,
    };
    gateway.register(host);
    const route = routes.find(
      (candidate) => candidate.method === method && candidate.pattern === '/workbench/overview/alerts',
    );
    assert.ok(route !== undefined, `missing route ${method}`);
    const ctx = { url: new URL(url), body } as never;
    return await route.handler({}, ctx);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('overview alert routes return null without host sources and evaluate with them', async () => {
  const rules: readonly WorkbenchOverviewAlertRule[] = parseWorkbenchOverviewAlertRules({ rules: [rule()] });
  const withoutOverview = await callRoute({ overviewAlertRules: () => rules }, 'GET');
  assert.deepEqual(withoutOverview, { status: 200, results: null, applied: 7 });

  const withoutRules = await callRoute({ overview: () => EMPTY_OVERVIEW_METRICS }, 'GET');
  assert.deepEqual(withoutRules, { status: 200, results: null, applied: 7 });

  const evaluated = await callRoute(
    { overview: () => EMPTY_OVERVIEW_METRICS, overviewAlertRules: () => rules },
    'GET',
  );
  assert.equal(evaluated.status, 200);
  const report = (evaluated as { results: { evaluatedAt: number; rules: number; firing: number; alerts: { id: string; value: number; firing: boolean }[] } }).results;
  assert.equal(report.rules, 1);
  assert.equal(report.firing, 0);
  assert.equal(report.alerts[0]?.id, 'errors');
  assert.equal(report.alerts[0]?.value, 0);
  assert.equal(report.alerts[0]?.firing, false);
  assert.equal(typeof report.evaluatedAt, 'number');

  await assert.rejects(
    callRoute({ overview: () => EMPTY_OVERVIEW_METRICS }, 'GET', 'http://localhost/workbench/overview/alerts?limit=1'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
  );

  const statefulReport = evaluateWorkbenchOverviewAlerts(rules, summarizeWorkbenchOverview(EMPTY_OVERVIEW_METRICS), 99);
  const stateful = await callRoute({ evaluateOverviewAlerts: () => statefulReport }, 'GET');
  assert.deepEqual(stateful, { status: 200, results: statefulReport, applied: 7 });

  const unavailable = await callRoute(
    {
      overview: () => EMPTY_OVERVIEW_METRICS,
      overviewAlertRules: () => rules,
      evaluateOverviewAlerts: () => null,
    },
    'GET',
  );
  assert.deepEqual(unavailable, { status: 200, results: null, applied: 7 });
});

test('overview alert PUT stores validated rules and rejects missing writers or malformed bodies', async () => {
  await assert.rejects(
    callRoute({}, 'PUT', undefined, { rules: [] }),
    (error: unknown) => isBadInput(error),
  );

  const captured: (readonly WorkbenchOverviewAlertRule[])[] = [];
  const reply = await callRoute(
    {
      saveOverviewAlertRules: (rules) => {
        captured.push(rules);
      },
    },
    'PUT',
    undefined,
    { rules: [rule(), rule({ id: 'critical-pending', metric: 'approvals.pending', comparator: 'gte', threshold: 1, severity: 'critical' })] },
  );
  assert.equal(reply.status, 200);
  assert.equal(captured.length, 1);
  const saved = captured[0]!;
  assert.equal(Object.isFrozen(saved), true);
  assert.equal(saved.length, 2);
  assert.equal(saved[0]?.severity, 'warning');
  const results = (reply as { results: { count: number; rules: readonly WorkbenchOverviewAlertRule[] } }).results;
  assert.equal(results.count, 2);
  assert.deepEqual(results.rules, saved);

  await assert.rejects(
    callRoute({ saveOverviewAlertRules: () => undefined }, 'PUT', undefined, { rules: [rule({ id: 'BAD ID' })] }),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute({ saveOverviewAlertRules: () => undefined }, 'PUT', 'http://localhost/workbench/overview/alerts?x=1', { rules: [] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
  );
});
