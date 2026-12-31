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
  type WorkbenchOverviewAlertRoute,
} from '../src/overview-alert-routing.ts';

const NAMES = ['default', 'ops', 'pager'] as const;

function route(
  receiver: string,
  ruleId: string | null,
  severity: 'warning' | 'critical' | null,
): WorkbenchOverviewAlertRoute {
  return { receiver, ruleId, severity };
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
  const broadcasts = selectWorkbenchOverviewAlertReceivers([...NAMES], [], 'errors', 'warning');
  assert.deepEqual(broadcasts, ['default', 'ops', 'pager']);
  assert.equal(Object.isFrozen(broadcasts), true);

  const ruleOnly = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [route('ops', 'errors', null), route('pager', 'latency', null)],
    'errors',
    'warning',
  );
  assert.deepEqual(ruleOnly, ['ops']);

  const severityOnly = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [route('pager', null, 'critical')],
    'errors',
    'critical',
  );
  assert.deepEqual(severityOnly, ['pager']);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(
      NAMES,
      [route('pager', null, 'critical')],
      'errors',
      'warning',
    ),
    ['default'],
  );

  const both = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [route('ops', 'errors', 'warning')],
    'errors',
    'warning',
  );
  assert.deepEqual(both, ['ops']);
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(
      NAMES,
      [route('ops', 'errors', 'warning')],
      'errors',
      'critical',
    ),
    ['default'],
  );
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(
      NAMES,
      [route('ops', 'errors', 'warning')],
      'latency',
      'warning',
    ),
    ['default'],
  );
});

test('selectWorkbenchOverviewAlertReceivers preserves route order, deduplicates and ignores unknown receivers', () => {
  const selected = selectWorkbenchOverviewAlertReceivers(
    NAMES,
    [
      route('ops', 'errors', null),
      route('pager', null, 'warning'),
      route('ops', null, 'warning'),
      route('ghost', 'errors', null),
    ],
    'errors',
    'warning',
  );
  assert.deepEqual(selected, ['ops', 'pager']);

  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(['ops'], [route('ops', 'errors', null)], 'latency', 'warning'),
    [],
  );
  assert.deepEqual(
    selectWorkbenchOverviewAlertReceivers(['ops', 'pager'], [route('pager', 'errors', null)], 'latency', 'warning'),
    [],
  );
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
