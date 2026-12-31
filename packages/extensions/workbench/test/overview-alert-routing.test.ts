import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER,
  MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS,
  MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES,
  buildWorkbenchOverviewAlertRepeatNotification,
  isWorkbenchOverviewAlertInhibited,
  isWorkbenchOverviewAlertReceiverName,
  selectWorkbenchOverviewAlertReceivers,
  workbenchOverviewAlertLabels,
  type WorkbenchOverviewAlertLabels,
  type WorkbenchOverviewAlertMatcher,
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
  metric: 'queries.avgMs',
  comparator: 'gte',
  severity: 'warning',
});

function route(
  receiver: string,
  ruleId: string | null,
  severity: 'warning' | 'critical' | null,
  matchers: readonly WorkbenchOverviewAlertMatcher[] = [],
): WorkbenchOverviewAlertRoute {
  return { receiver, ruleId, severity, matchers };
}

test('routing limits and receiver names stay within the documented bounds', () => {
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER, 'default');
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS, 16);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES, 64);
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

test('selectWorkbenchOverviewAlertReceivers preserves route order, deduplicates and ignores unknown receivers', () => {
  const selected = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [
      route('ops', 'errors', null),
      route('pager', null, 'warning', [{ label: 'severity', operator: '=', value: 'warning' }]),
      route('ops', null, 'warning'),
      route('ghost', 'errors', null),
    ],
    {
      ...CRITICAL,
      severity: 'warning',
    },
  );
  assert.deepEqual(selected, ['ops', 'pager']);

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
    { sourceRuleId: 'down', targetRuleId: 'errors' },
    { sourceRuleId: 'saturated', targetRuleId: 'latency' },
  ];
  const firing = new Set(['down']);
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, 'errors', 'firing', firing), true);
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, 'errors', 'resolved', firing), false);
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, 'latency', 'firing', firing), false);
  assert.equal(isWorkbenchOverviewAlertInhibited(inhibitions, 'other', 'firing', firing), false);
  assert.equal(isWorkbenchOverviewAlertInhibited([], 'errors', 'firing', firing), false);
  assert.equal(
    isWorkbenchOverviewAlertInhibited(inhibitions, 'errors', 'firing', new Set(['saturated'])),
    false,
  );
  assert.equal(
    isWorkbenchOverviewAlertInhibited(inhibitions, 'errors', 'firing', new Set(['down', 'saturated'])),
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
