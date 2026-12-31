import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_RULES,
  NovaError,
  createWorkbenchGateway,
  evaluateWorkbenchOverviewAlerts,
  parseWorkbenchOverviewAlertRules,
  summarizeWorkbenchOverview,
  type WorkbenchGatewayHost,
  type WorkbenchHttpReply,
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
    { id: 'errors', metric: 'queries.errors', comparator: 'gt', threshold: 5, severity: 'warning' },
    { id: 'pending-approvals', metric: 'approvals.pending', comparator: 'gte', threshold: 2, severity: 'critical' },
    { id: 'conflicts.v1', metric: 'replication.conflicts', comparator: 'eq', threshold: 0, severity: 'warning' },
  ]);

  const empty = parseWorkbenchOverviewAlertRules({ rules: [] });
  assert.equal(Object.isFrozen(empty), true);
  assert.deepEqual(empty, []);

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
    value: 5,
    firing: true,
  });

  const empty = evaluateWorkbenchOverviewAlerts([], richOverview(), 0);
  assert.equal(empty.rules, 0);
  assert.equal(empty.firing, 0);
  assert.deepEqual(empty.alerts, []);
});

async function callRoute(
  options: {
    readonly overview?: () => WorkbenchOverviewMetrics;
    readonly overviewAlertRules?: () => readonly WorkbenchOverviewAlertRule[];
    readonly saveOverviewAlertRules?: (rules: readonly WorkbenchOverviewAlertRule[]) => void;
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
