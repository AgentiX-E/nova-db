import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_WAIT_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS,
  WORKBENCH_OVERVIEW_ALERT_BATCH_EVENTS,
  WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS,
  buildWorkbenchOverviewAlertGroupBatch,
  isWorkbenchOverviewAlertGroupByLabel,
  workbenchOverviewAlertGroupBatchEvent,
  workbenchOverviewAlertGroupKey,
  workbenchOverviewAlertGroupLabels,
  type WorkbenchOverviewAlertNotification,
} from '../src/index.ts';
import {
  selectWorkbenchOverviewAlertDeliveryTargets,
  selectWorkbenchOverviewAlertReceivers,
  workbenchOverviewAlertLabels,
  type WorkbenchOverviewAlertRoute,
} from '../src/index.ts';

const NAMES = ['default', 'ops', 'pager'] as const;
const CRITICAL = workbenchOverviewAlertLabels({
  ruleId: 'errors',
  metric: 'queries.errors',
  comparator: 'gt',
  severity: 'critical',
});
const WARNING = workbenchOverviewAlertLabels({
  ruleId: 'latency',
  metric: 'queries.total',
  comparator: 'gte',
  severity: 'warning',
});

function route(
  receiver: string | null,
  ruleId: string | null,
  severity: 'warning' | 'critical' | null = null,
  children: readonly WorkbenchOverviewAlertRoute[] = [],
  extra: Partial<WorkbenchOverviewAlertRoute> = {},
): WorkbenchOverviewAlertRoute {
  return {
    receiver,
    ruleId,
    severity,
    matchers: [],
    continue: false,
    children,
    ...extra,
  };
}

function notification(
  overrides: Partial<WorkbenchOverviewAlertNotification> = {},
): WorkbenchOverviewAlertNotification {
  return {
    event: 'firing',
    ruleId: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    threshold: 5,
    severity: 'critical',
    value: 6,
    at: 100,
    firing: true,
    ...overrides,
  };
}

test('grouping limits, labels and defaults stay within the documented bounds', () => {
  assert.deepEqual(WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS, [
    'alertname',
    'metric',
    'comparator',
    'severity',
  ]);
  assert.deepEqual(WORKBENCH_OVERVIEW_ALERT_BATCH_EVENTS, ['firing', 'resolved', 'mixed']);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_WAIT_MS, 300_000);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_INTERVAL_MS, 3_600_000);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS, 64);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS, 64);
  assert.deepEqual(DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING, {
    groupBy: [],
    groupWaitMs: 0,
    groupIntervalMs: 0,
    repeatIntervalMs: null,
  });
  assert.equal(Object.isFrozen(DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING), true);
  assert.equal(Object.isFrozen(DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING.groupBy), true);
});

test('isWorkbenchOverviewAlertGroupByLabel accepts only the four alert labels', () => {
  for (const label of ['alertname', 'metric', 'comparator', 'severity']) {
    assert.equal(isWorkbenchOverviewAlertGroupByLabel(label), true);
  }
  for (const value of ['ruleId', 'receiver', '', 'Alertname', 'severity ', 5, null, undefined, {}, []]) {
    assert.equal(isWorkbenchOverviewAlertGroupByLabel(value), false, String(value));
  }
});

test('workbenchOverviewAlertGroupLabels projects labels in canonical order', () => {
  const selected = workbenchOverviewAlertGroupLabels(['severity', 'alertname'], CRITICAL);
  assert.deepEqual(selected, { alertname: 'errors', severity: 'critical' });
  assert.deepEqual(Object.keys(selected), ['alertname', 'severity']);
  assert.equal(Object.isFrozen(selected), true);

  assert.deepEqual(workbenchOverviewAlertGroupLabels([], CRITICAL), {});
  assert.deepEqual(Object.isFrozen(workbenchOverviewAlertGroupLabels(['metric'], WARNING)), true);
  assert.deepEqual(workbenchOverviewAlertGroupLabels(['metric'], WARNING), {
    metric: 'queries.total',
  });
  assert.deepEqual(
    workbenchOverviewAlertGroupLabels(['severity', 'severity'], CRITICAL),
    { severity: 'critical' },
  );
});

test('workbenchOverviewAlertGroupKey is deterministic and readable', () => {
  assert.equal(
    workbenchOverviewAlertGroupKey('ops', { severity: 'critical', alertname: 'errors' }),
    'ops|alertname=errors,severity=critical',
  );
  assert.equal(
    workbenchOverviewAlertGroupKey('ops', { alertname: 'errors', severity: 'critical' }),
    'ops|alertname=errors,severity=critical',
  );
  assert.equal(workbenchOverviewAlertGroupKey('default', {}), 'default|');
});

test('workbenchOverviewAlertGroupBatchEvent derives firing, resolved and mixed batches', () => {
  const firing = notification();
  const resolved = notification({
    event: 'resolved',
    firing: false,
    at: 120,
  });
  assert.equal(workbenchOverviewAlertGroupBatchEvent([firing]), 'firing');
  assert.equal(workbenchOverviewAlertGroupBatchEvent([resolved]), 'resolved');
  assert.equal(workbenchOverviewAlertGroupBatchEvent([firing, firing]), 'firing');
  assert.equal(workbenchOverviewAlertGroupBatchEvent([resolved, resolved]), 'resolved');
  assert.equal(workbenchOverviewAlertGroupBatchEvent([firing, resolved]), 'mixed');
  assert.throws(
    () => workbenchOverviewAlertGroupBatchEvent([]),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT',
  );
});

test('buildWorkbenchOverviewAlertGroupBatch freezes a multi-alert payload', () => {
  const alerts = [notification(), notification({ ruleId: 'latency', severity: 'warning' })];
  const batch = buildWorkbenchOverviewAlertGroupBatch(
    'ops|severity=critical',
    'ops',
    { severity: 'critical' },
    alerts,
    250,
  );
  assert.equal(Object.isFrozen(batch), true);
  assert.equal(Object.isFrozen(batch.alerts), true);
  assert.notEqual(batch.alerts, alerts);
  assert.deepEqual(batch, {
    groupKey: 'ops|severity=critical',
    receiver: 'ops',
    groupLabels: { severity: 'critical' },
    event: 'firing',
    alerts,
    sentAt: 250,
  });
  assert.equal(workbenchOverviewAlertGroupBatchEvent(alerts), 'firing');
});

test('selectWorkbenchOverviewAlertDeliveryTargets broadcasts root grouping without routes', () => {
  const defaults = {
    groupBy: ['alertname'] as const,
    groupWaitMs: 100,
    groupIntervalMs: 200,
    repeatIntervalMs: 300,
  };
  const targets = selectWorkbenchOverviewAlertDeliveryTargets(
    [...NAMES],
    [],
    CRITICAL,
    defaults,
  );
  assert.equal(Object.isFrozen(targets), true);
  assert.deepEqual(targets, [
    { receiver: 'default', groupBy: ['alertname'], groupWaitMs: 100, groupIntervalMs: 200, repeatIntervalMs: 300 },
    { receiver: 'ops', groupBy: ['alertname'], groupWaitMs: 100, groupIntervalMs: 200, repeatIntervalMs: 300 },
    { receiver: 'pager', groupBy: ['alertname'], groupWaitMs: 100, groupIntervalMs: 200, repeatIntervalMs: 300 },
  ]);
  for (const target of targets) {
    assert.equal(Object.isFrozen(target), true);
    assert.equal(Object.isFrozen(target.groupBy), true);
  }
});

test('selectWorkbenchOverviewAlertDeliveryTargets inherits and overrides grouping per route', () => {
  const defaults = {
    groupBy: ['alertname'] as const,
    groupWaitMs: 50,
    groupIntervalMs: 60,
    repeatIntervalMs: null,
  };
  const routes: readonly WorkbenchOverviewAlertRoute[] = [
    route('pager', 'errors', 'critical', [], {
      groupBy: ['severity', 'metric'],
      groupWaitMs: 500,
    }),
    route('ops', null, null, [], {
      groupIntervalMs: 900,
      repeatIntervalMs: 1200,
    }),
  ];
  const targets = selectWorkbenchOverviewAlertDeliveryTargets(NAMES, routes, CRITICAL, defaults);
  assert.deepEqual(targets, [
    {
      receiver: 'pager',
      groupBy: ['severity', 'metric'],
      groupWaitMs: 500,
      groupIntervalMs: 60,
      repeatIntervalMs: null,
    },
  ]);

  const warningTargets = selectWorkbenchOverviewAlertDeliveryTargets(NAMES, routes, WARNING, defaults);
  assert.deepEqual(warningTargets, [
    {
      receiver: 'ops',
      groupBy: ['alertname'],
      groupWaitMs: 50,
      groupIntervalMs: 900,
      repeatIntervalMs: 1200,
    },
  ]);
});

test('selectWorkbenchOverviewAlertDeliveryTargets applies child overrides and clears groupBy', () => {
  const defaults = {
    groupBy: ['alertname'] as const,
    groupWaitMs: 0,
    groupIntervalMs: 0,
    repeatIntervalMs: null,
  };
  const child = route('default', 'errors', null, [], {
    groupBy: [],
    repeatIntervalMs: 0,
  });
  const routes: readonly WorkbenchOverviewAlertRoute[] = [
    route(null, 'errors', null, [child], {
      groupBy: ['severity'],
      groupWaitMs: 400,
      groupIntervalMs: 600,
    }),
  ];
  const targets = selectWorkbenchOverviewAlertDeliveryTargets(NAMES, routes, CRITICAL, defaults);
  assert.deepEqual(targets, [
    {
      receiver: 'default',
      groupBy: [],
      groupWaitMs: 400,
      groupIntervalMs: 600,
      repeatIntervalMs: 0,
    },
  ]);

  const resolvingRoutes: readonly WorkbenchOverviewAlertRoute[] = [
    route('ops', 'errors', null, [], {
      groupBy: ['severity'],
      groupWaitMs: 400,
      groupIntervalMs: 600,
      repeatIntervalMs: 700,
    }),
  ];
  const downstream = selectWorkbenchOverviewAlertDeliveryTargets(
    NAMES,
    resolvingRoutes,
    CRITICAL,
    defaults,
  );
  assert.deepEqual(downstream, [
    {
      receiver: 'ops',
      groupBy: ['severity'],
      groupWaitMs: 400,
      groupIntervalMs: 600,
      repeatIntervalMs: 700,
    },
  ]);
});

test('selectWorkbenchOverviewAlertDeliveryTargets gives fallback receivers the root grouping', () => {
  const defaults = {
    groupBy: ['metric'] as const,
    groupWaitMs: 75,
    groupIntervalMs: 150,
    repeatIntervalMs: 225,
  };
  const routes: readonly WorkbenchOverviewAlertRoute[] = [
    route('ops', 'errors', null, [], { groupBy: ['severity'] }),
  ];
  const targets = selectWorkbenchOverviewAlertDeliveryTargets(NAMES, routes, WARNING, defaults);
  assert.deepEqual(targets, [
    {
      receiver: 'default',
      groupBy: ['metric'],
      groupWaitMs: 75,
      groupIntervalMs: 150,
      repeatIntervalMs: 225,
    },
  ]);
  const names = selectWorkbenchOverviewAlertReceivers(NAMES, routes, WARNING);
  assert.deepEqual(names, ['default']);
  assert.deepEqual(selectWorkbenchOverviewAlertReceivers(NAMES, [], WARNING), [
    'default',
    'ops',
    'pager',
  ]);
});

test('selectWorkbenchOverviewAlertDeliveryTargets deduplicates receivers and keeps first settings', () => {
  const defaults = {
    groupBy: [] as const,
    groupWaitMs: 0,
    groupIntervalMs: 0,
    repeatIntervalMs: null,
  };
  const routes: readonly WorkbenchOverviewAlertRoute[] = [
    route('ops', 'errors', null, [], { groupWaitMs: 10, continue: true }),
    route('ops', null, null, [], { groupWaitMs: 20, continue: true }),
    route('pager', null, null, [], { groupWaitMs: 30 }),
  ];
  const targets = selectWorkbenchOverviewAlertDeliveryTargets(NAMES, routes, CRITICAL, defaults);
  assert.deepEqual(
    targets.map((target) => [target.receiver, target.groupWaitMs]),
    [
      ['ops', 10],
      ['pager', 30],
    ],
  );
  assert.deepEqual(selectWorkbenchOverviewAlertReceivers(NAMES, routes, CRITICAL), ['ops', 'pager']);
});

test('selectWorkbenchOverviewAlertDeliveryTargets ignores unknown receivers and unnamed leaves', () => {
  const defaults = {
    groupBy: ['alertname'] as const,
    groupWaitMs: 5,
    groupIntervalMs: 6,
    repeatIntervalMs: null,
  };
  const routes: readonly WorkbenchOverviewAlertRoute[] = [
    route('ghost', 'errors', null, [], { groupBy: ['severity'], continue: true }),
    route(null, 'errors', null, [], { groupBy: ['severity'], continue: true }),
    route('ops', 'errors', null, [], { groupBy: ['metric'] }),
  ];
  const targets = selectWorkbenchOverviewAlertDeliveryTargets(NAMES, routes, CRITICAL, defaults);
  assert.deepEqual(targets, [
    {
      receiver: 'ops',
      groupBy: ['metric'],
      groupWaitMs: 5,
      groupIntervalMs: 6,
      repeatIntervalMs: null,
    },
  ]);
});
