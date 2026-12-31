import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER,
  MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS,
  MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_ROUTE_DEPTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES,
  buildWorkbenchOverviewAlertRepeatNotification,
  isWorkbenchOverviewAlertInhibited,
  isWorkbenchOverviewAlertReceiverName,
  selectWorkbenchOverviewAlertReceivers,
  workbenchOverviewAlertLabels,
  type WorkbenchOverviewAlertComparator,
  type WorkbenchOverviewAlertInhibition,
  type WorkbenchOverviewAlertLabels,
  type WorkbenchOverviewAlertMatcher,
  type WorkbenchOverviewAlertMetric,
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
  severity: 'warning' | 'critical' | null,
  matchers: readonly WorkbenchOverviewAlertMatcher[] = [],
  continues = false,
  children: readonly WorkbenchOverviewAlertRoute[] = [],
): WorkbenchOverviewAlertRoute {
  return { receiver, ruleId, severity, matchers, continue: continues, children };
}

function labels(
  ruleId: string,
  metric: WorkbenchOverviewAlertMetric = 'queries.errors',
  comparator: WorkbenchOverviewAlertComparator = 'gt',
  severity: 'warning' | 'critical' = 'critical',
): WorkbenchOverviewAlertLabels {
  return workbenchOverviewAlertLabels({ ruleId, metric, comparator, severity });
}

function inhibitionByRule(
  sourceRuleId: string,
  targetRuleId: string,
): WorkbenchOverviewAlertInhibition {
  return {
    sourceMatchers: [{ label: 'alertname', operator: '=', value: sourceRuleId }],
    targetMatchers: [{ label: 'alertname', operator: '=', value: targetRuleId }],
    equalLabels: [],
  };
}

test('routing limits and receiver names stay within the documented bounds', () => {
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER, 'default');
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS, 16);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES, 64);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_ROUTE_DEPTH, 4);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS, 32);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH, 32);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS, 604_800_000);
});

test('isWorkbenchOverviewAlertReceiverName accepts lowercase slug names and rejects the rest', () => {
  for (const name of ['default', 'a', 'ops-team', 'ops_team', 'a1', 'x'.repeat(32)]) {
    assert.equal(isWorkbenchOverviewAlertReceiverName(name), true, name);
  }
  for (const name of [
    '',
    'Default',
    '1abc',
    'a b',
    'a.b',
    'a/b',
    'a@b',
    '_a',
    '-a',
    'a'.repeat(33),
    'ops\t',
    5,
    null,
    undefined,
  ]) {
    assert.equal(isWorkbenchOverviewAlertReceiverName(name), false, String(name));
  }
});

test('selectWorkbenchOverviewAlertReceivers broadcasts without routes and falls back to default', () => {
  const broadcasts = selectWorkbenchOverviewAlertReceivers([...NAMES], [], CRITICAL);
  assert.deepEqual(broadcasts, ['default', 'ops', 'pager']);
  assert.equal(Object.isFrozen(broadcasts), true);

  const ruleOnly = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [route('ops', 'errors', null), route('pager', 'latency', null)],
    CRITICAL,
  );
  assert.deepEqual(ruleOnly, ['ops']);

  const severityOnly = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [route('pager', null, 'critical')],
    CRITICAL,
  );
  assert.deepEqual(severityOnly, ['pager']);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [route('pager', null, 'critical')], WARNING),
    ['default'],
  );

  const both = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [route('ops', 'errors', 'warning')],
    CRITICAL,
  );
  assert.deepEqual(both, ['default']);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [route('ops', 'errors', 'warning')], {
      ...CRITICAL,
      alertname: 'errors',
      severity: 'warning',
    }),
    ['ops'],
  );
});

test('selectWorkbenchOverviewAlertReceivers evaluates label matchers with anchored regexes', () => {
  const metricRoute = route('ops', null, null, [
    { label: 'metric', operator: '=~', value: 'queries\\.(errors|rows)' },
  ]);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [metricRoute], CRITICAL),
    ['ops'],
  );
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [metricRoute], {
      ...CRITICAL,
      metric: 'queries.rows',
    }),
    ['ops'],
  );
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [metricRoute], WARNING),
    ['default'],
  );

  const compound = route('pager', 'errors', null, [
    { label: 'comparator', operator: '!=', value: 'lt' },
    { label: 'severity', operator: '=~', value: 'crit.*' },
  ]);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [compound], CRITICAL),
    ['pager'],
  );
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [compound], { ...CRITICAL, comparator: 'lt' }),
    ['default'],
  );

  // Anchored regex `error` must not match `errors`.
  const anchored = route('ops', null, null, [
    { label: 'alertname', operator: '=~', value: 'error' },
  ]);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [anchored], CRITICAL),
    ['default'],
  );
  const negated = route('ops', null, null, [
    { label: 'metric', operator: '!~', value: 'queries\\.errors' },
  ]);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [negated], CRITICAL),
    ['default'],
  );
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [negated], WARNING),
    ['ops'],
  );
});

test('selectWorkbenchOverviewAlertReceivers stops at the first match unless continue is true', () => {
  const warning = { ...CRITICAL, severity: 'warning' as const };
  const stopped = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [
      route('ops', 'errors', null),
      route('pager', null, 'warning', [{ label: 'severity', operator: '=', value: 'warning' }]),
      route('ops', null, 'warning'),
    ],
    warning,
  );
  assert.deepEqual(stopped, ['ops']);

  const chained = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [
      route('ops', 'errors', null, [], true),
      route('pager', null, 'warning', [{ label: 'severity', operator: '=', value: 'warning' }]),
      route('ops', null, 'warning', [], true),
    ],
    warning,
  );
  assert.deepEqual(chained, ['ops', 'pager']);

  const deduped = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [
      route('ops', 'errors', null, [], true),
      route('ops', null, 'warning'),
      route('pager', 'errors', null),
    ],
    warning,
  );
  assert.deepEqual(deduped, ['ops']);

  const continuedWithoutSelection = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [route('pager', null, 'critical', [], true), route('ops', null, 'critical')],
    CRITICAL,
  );
  assert.deepEqual(continuedWithoutSelection, ['pager', 'ops']);
});

test('selectWorkbenchOverviewAlertReceivers ignores unknown receivers without stopping evaluation', () => {
  const selected = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [route('ghost', 'errors', null), route('pager', 'errors', null)],
    CRITICAL,
  );
  assert.deepEqual(selected, ['pager']);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [route('ghost', 'errors', null, [], true)], CRITICAL),
    ['default'],
  );
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(['ops'], [route('ops', 'errors', null)], WARNING),
    [],
  );
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(['ops', 'pager'], [route('pager', 'errors', null)], WARNING),
    [],
  );
});

test('selectWorkbenchOverviewAlertReceivers treats an explicit empty labels object shape', () => {
  const labels: WorkbenchOverviewAlertLabels = workbenchOverviewAlertLabels({
    ruleId: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    severity: 'critical',
  });
  const noConstraint = route('ops', null, null, []);
  // A route with neither ruleId, severity nor matchers matches every label set.
  assert.deepEqual(selectWorkbenchOverviewAlertReceivers(NAMES, [noConstraint], labels), ['ops']);
});

test('isWorkbenchOverviewAlertInhibited only suppresses firing events with a firing source', () => {
  const inhibitions = [
    inhibitionByRule('down', 'errors'),
    inhibitionByRule('saturated', 'latency'),
  ];
  const target = labels('errors');
  const down = labels('down');
  const saturated = labels('saturated', 'queries.total', 'gte', 'warning');
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, target, 'firing', [down]), true);
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, target, 'resolved', [down]), false);
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, labels('latency'), 'firing', [down]), false);
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, labels('other'), 'firing', [down]), false);
  assert.equal(isWorkbenchOverviewAlertInhibited([], target, 'firing', [down]), false);
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, target, 'firing', [saturated]), false);
  assert.equal(
    isWorkbenchOverviewAlertInhibited(inhibitions, target, 'firing', [down, saturated]),
    true,
  );
  // A firing rule never inhibits itself.
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, target, 'firing', [target]), false);
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, target, 'firing', []), false);
});

test('isWorkbenchOverviewAlertInhibited evaluates matcher sources, targets and equal labels', () => {
  const metricInhibition: WorkbenchOverviewAlertInhibition = {
    sourceMatchers: [
      { label: 'severity', operator: '=', value: 'critical' },
      { label: 'metric', operator: '=~', value: 'queries\\..*' },
    ],
    targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }],
    equalLabels: ['metric'],
  };
  const warning = labels('warn-rule', 'queries.errors', 'gt', 'warning');
  const critical = labels('crit-rule', 'queries.errors', 'gte', 'critical');
  assert.equal(isWorkbenchOverviewAlertInhibited([metricInhibition], warning, 'firing', [critical]), true);
  assert.equal(
    isWorkbenchOverviewAlertInhibited(
      [metricInhibition],
      warning,
      'firing',
      [labels('crit-rule', 'queries.total', 'gte', 'critical')],
    ),
    false,
  );
  assert.equal(
    isWorkbenchOverviewAlertInhibited([metricInhibition], warning, 'firing', [
      labels('other-rule', 'queries.errors', 'gt', 'warning'),
    ]),
    false,
  );
  assert.equal(
    isWorkbenchOverviewAlertInhibited(
      [metricInhibition],
      labels('crit-target', 'queries.errors', 'gt', 'critical'),
      'firing',
      [labels('crit-rule', 'queries.errors', 'gte', 'critical')],
    ),
    false,
  );
  assert.equal(
    isWorkbenchOverviewAlertInhibited(
      [metricInhibition],
      warning,
      'firing',
      [labels('crit-rule', 'requests.total', 'gte', 'critical')],
    ),
    false,
  );

  const comparatorInhibition: WorkbenchOverviewAlertInhibition = {
    sourceMatchers: [{ label: 'severity', operator: '=', value: 'critical' }],
    targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }],
    equalLabels: ['comparator'],
  };
  assert.equal(
    isWorkbenchOverviewAlertInhibited(
      [comparatorInhibition],
      labels('warn-rule', 'queries.errors', 'gt', 'warning'),
      'firing',
      [labels('crit-rule', 'queries.total', 'gt', 'critical')],
    ),
    true,
  );
  assert.equal(
    isWorkbenchOverviewAlertInhibited(
      [comparatorInhibition],
      labels('warn-rule', 'queries.errors', 'gte', 'warning'),
      'firing',
      [labels('crit-rule', 'queries.total', 'gt', 'critical')],
    ),
    false,
  );

  const unrestrictedSource: WorkbenchOverviewAlertInhibition = {
    sourceMatchers: [],
    targetMatchers: [{ label: 'alertname', operator: '=', value: 'errors' }],
    equalLabels: [],
  };
  assert.equal(
    isWorkbenchOverviewAlertInhibited(
      [unrestrictedSource],
      labels('errors', 'queries.errors', 'gt', 'warning'),
      'firing',
      [labels('any-rule', 'requests.total', 'gte', 'critical')],
    ),
    true,
  );
});

test('buildWorkbenchOverviewAlertRepeatNotification freezes a firing payload for a sustained rule', () => {
  const notification = buildWorkbenchOverviewAlertRepeatNotification(
    {
      id: 'errors',
      metric: 'queries.errors',
      comparator: 'gt',
      threshold: 5,
      severity: 'critical',
    },
    9,
    1234,
  );
  assert.equal(Object.isFrozen(notification), true);
  assert.deepEqual(notification, {
    event: 'firing',
    ruleId: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    threshold: 5,
    severity: 'critical',
    value: 9,
    at: 1234,
    firing: true,
  });
});

test('selectWorkbenchOverviewAlertReceivers evaluates nested routes before the parent receiver', () => {
  const nested = route('default', null, 'critical', [], false, [
    route('ops', 'errors', null),
    route('pager', null, null, [{ label: 'metric', operator: '=', value: 'queries.errors' }]),
  ]);
  // The first child matches and stops the sibling walk.
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [nested], CRITICAL),
    ['ops'],
  );
  // A child later in the list wins when earlier children do not match.
  const latency = labels('latency', 'queries.total', 'gte', 'critical');
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [nested], latency),
    ['default'],
  );
  const pagerChild = route('default', null, 'critical', [], false, [
    route('ops', 'errors', null),
    route('pager', null, null, [{ label: 'metric', operator: '=', value: 'queries.total' }]),
  ]);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [pagerChild], latency),
    ['pager'],
  );
});

test('selectWorkbenchOverviewAlertReceivers inherits parent constraints and supports grouping nodes', () => {
  const tree = [
    route('default', null, 'critical', [], false, [
      route('ops', null, null, [{ label: 'metric', operator: '=~', value: 'queries\\..*' }]),
    ]),
  ];
  // A warning alert never enters the critical parent even if the child matcher alone would hold.
  assert.deepEqual(selectWorkbenchOverviewAlertReceivers(NAMES, tree, WARNING), ['default']);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, tree, CRITICAL),
    ['ops'],
  );

  const grouping = route(null, null, 'critical', [], false, [
    route('ops', 'errors', null),
  ]);
  assert.deepEqual(selectWorkbenchOverviewAlertReceivers(NAMES, [grouping], CRITICAL), ['ops']);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [grouping], labels('latency')),
    ['default'],
  );
  // A grouping node without a matching child and without a receiver falls through to default.
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(['ops'], [grouping], labels('latency')),
    [],
  );
});

test('selectWorkbenchOverviewAlertReceivers applies continue to nested siblings and deep trees', () => {
  const deep = route('default', null, 'critical', [], true, [
    route('ops', null, null, [{ label: 'metric', operator: '=', value: 'queries.errors' }]),
  ]);
  const sibling = route('pager', null, 'critical');
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [deep, sibling], CRITICAL),
    ['ops', 'pager'],
  );

  const childContinue = route('default', null, 'critical', [], false, [
    route('ops', null, null, [{ label: 'metric', operator: '=', value: 'queries.errors' }], true),
    route('pager', null, null, [{ label: 'metric', operator: '=', value: 'queries.errors' }]),
  ]);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [childContinue], CRITICAL),
    ['ops', 'pager'],
  );

  const deepLevel = route('default', null, null, [{ label: 'severity', operator: '=', value: 'critical' }], false, [
    route(null, 'errors', null, [], false, [
      route('pager', null, null, [{ label: 'metric', operator: '=', value: 'queries.errors' }]),
    ]),
  ]);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [deepLevel], CRITICAL),
    ['pager'],
  );
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(NAMES, [deepLevel], labels('latency', 'queries.total', 'gte', 'critical')),
    ['default'],
  );
});
