import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMAT,
  MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_ALIAS_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_MESSAGE_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_DEDUP_KEY_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_SUMMARY_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH,
  WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS,
  formatWorkbenchOverviewAlertOpsgenieBatch,
  formatWorkbenchOverviewAlertOpsgenieNotification,
  formatWorkbenchOverviewAlertPagerDutyBatch,
  formatWorkbenchOverviewAlertPagerDutyNotification,
  formatWorkbenchOverviewAlertSlackBatch,
  formatWorkbenchOverviewAlertSlackNotification,
  isWorkbenchOverviewAlertReceiverFormat,
  workbenchOverviewAlertOpsgenieDeliveryUrl,
  workbenchOverviewAlertOpsgenieGroupAlias,
  workbenchOverviewAlertOpsgenieRuleAlias,
  workbenchOverviewAlertPagerDutyGroupDedupKey,
  workbenchOverviewAlertPagerDutyRuleDedupKey,
} from '../src/overview-alert-chat.ts';
import { buildWorkbenchOverviewAlertGroupBatch } from '../src/overview-alert-grouping.ts';
import type { WorkbenchOverviewAlertNotification } from '../src/overview-alert-notifications.ts';

function alert(overrides: Partial<WorkbenchOverviewAlertNotification> = {}): WorkbenchOverviewAlertNotification {
  return {
    event: 'firing',
    ruleId: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    threshold: 5,
    severity: 'critical',
    value: 6,
    at: 1_000,
    firing: true,
    ...overrides,
  };
}

test('receiver formats are a closed set defaulting to json', () => {
  assert.deepEqual(WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS, [
    'json',
    'slack',
    'pagerduty',
    'opsgenie',
    'email',
  ]);
  assert.equal(Object.isFrozen(WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS), true);
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMAT, 'json');
  assert.equal(isWorkbenchOverviewAlertReceiverFormat('json'), true);
  assert.equal(isWorkbenchOverviewAlertReceiverFormat('slack'), true);
  assert.equal(isWorkbenchOverviewAlertReceiverFormat('pagerduty'), true);
  assert.equal(isWorkbenchOverviewAlertReceiverFormat('opsgenie'), true);
  assert.equal(isWorkbenchOverviewAlertReceiverFormat('email'), true);
  for (const candidate of ['teams', 'SLACK', 'PagerDuty', '', null, undefined, 5, {}]) {
    assert.equal(isWorkbenchOverviewAlertReceiverFormat(candidate), false, String(candidate));
  }
});

test('single notifications render as Slack mrkdwn with escaping and event caps', () => {
  assert.equal(
    formatWorkbenchOverviewAlertSlackNotification(alert()),
    '*[FIRING]* errors | critical | queries.errors gt 5 (value 6)',
  );
  assert.equal(
    formatWorkbenchOverviewAlertSlackNotification(
      alert({ event: 'resolved', firing: false, value: 2 }),
    ),
    '*[RESOLVED]* errors | critical | queries.errors gt 5 (value 2)',
  );
  assert.equal(
    formatWorkbenchOverviewAlertSlackNotification(
      alert({ ruleId: 'a&b<c>', severity: 'warning', metric: 'queries.total', comparator: 'lte' }),
    ),
    '*[FIRING]* a&amp;b&lt;c&gt; | warning | queries.total lte 5 (value 6)',
  );
});

test('group batches render a heading, per-alert lines and escaped group keys', () => {
  const single = buildWorkbenchOverviewAlertGroupBatch(
    'default|alertname=errors',
    'default',
    { alertname: 'errors' },
    [alert()],
    2_000,
  );
  assert.equal(
    formatWorkbenchOverviewAlertSlackBatch(single),
    [
      '*[FIRING]* 1 alert in group default|alertname=errors',
      '- FIRING errors | critical | queries.errors gt 5 (value 6)',
    ].join('\n'),
  );

  const mixed = buildWorkbenchOverviewAlertGroupBatch(
    'ops|alertname=<x>&y',
    'ops',
    { alertname: '<x>&y' },
    [alert({ value: 9 }), alert({ event: 'resolved', firing: false, value: 1 })],
    3_000,
  );
  assert.equal(
    formatWorkbenchOverviewAlertSlackBatch(mixed),
    [
      '*[MIXED]* 2 alerts in group ops|alertname=&lt;x&gt;&amp;y',
      '- FIRING errors | critical | queries.errors gt 5 (value 9)',
      '- RESOLVED errors | critical | queries.errors gt 5 (value 1)',
    ].join('\n'),
  );
});

test('Slack text is truncated to the configured ceiling', () => {
  const longNotification = formatWorkbenchOverviewAlertSlackNotification(
    alert({ ruleId: 'r'.repeat(5_000) }),
  );
  assert.equal(longNotification.length, MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH);
  assert.equal(longNotification.endsWith('...'), true);
  assert.equal(longNotification.slice(0, 100), `*[FIRING]* ${'r'.repeat(89)}`);

  const alerts = Array.from({ length: 64 }, (_, index) =>
    alert({ ruleId: `errors-${String(index).padStart(2, '0')}` }),
  );
  const batch = buildWorkbenchOverviewAlertGroupBatch(
    'default|alertname=errors',
    'default',
    { alertname: 'errors' },
    alerts,
    4_000,
  );
  const text = formatWorkbenchOverviewAlertSlackBatch(batch);
  assert.equal(text.length, MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH);
  assert.equal(text.endsWith('...'), true);
  assert.equal(text.startsWith('*[FIRING]* 64 alerts in group default|alertname=errors\n- FIRING errors-00'), true);
});

test('PagerDuty notifications render trigger payloads and payload-free resolves', () => {
  assert.equal(workbenchOverviewAlertPagerDutyRuleDedupKey('errors'), 'novadb:errors');
  assert.equal(
    workbenchOverviewAlertPagerDutyGroupDedupKey('ops|severity=critical'),
    'novadb:group:ops|severity=critical',
  );
  const firing = JSON.parse(
    formatWorkbenchOverviewAlertPagerDutyNotification(alert(), 'rk-1'),
  ) as Record<string, unknown>;
  assert.deepEqual(firing, {
    routing_key: 'rk-1',
    event_action: 'trigger',
    dedup_key: 'novadb:errors',
    payload: {
      summary: 'errors | critical | queries.errors gt 5 (value 6)',
      source: 'nova-db',
      severity: 'critical',
      timestamp: '1970-01-01T00:00:01.000Z',
      component: 'nova-db-workbench',
      group: 'errors',
      class: 'queries.errors',
      custom_details: {
        ruleId: 'errors',
        metric: 'queries.errors',
        comparator: 'gt',
        threshold: 5,
        value: 6,
        severity: 'critical',
        event: 'firing',
        at: 1_000,
      },
    },
  });
  const resolved = JSON.parse(
    formatWorkbenchOverviewAlertPagerDutyNotification(
      alert({ event: 'resolved', firing: false, value: 2 }),
      'rk-1',
    ),
  ) as Record<string, unknown>;
  assert.deepEqual(resolved, {
    routing_key: 'rk-1',
    event_action: 'resolve',
    dedup_key: 'novadb:errors',
  });
  assert.equal(Object.keys(resolved).includes('payload'), false);
});

test('PagerDuty batches trigger with structured details and resolve without payload', () => {
  const firing = JSON.parse(
    formatWorkbenchOverviewAlertPagerDutyBatch(
      buildWorkbenchOverviewAlertGroupBatch(
        'ops|severity=critical',
        'ops',
        { severity: 'critical' },
        [
          alert({ ruleId: 'errors', value: 9 }),
          alert({ ruleId: 'latency', severity: 'warning', value: 7 }),
        ],
        2_000,
      ),
      'rk-1',
    ),
  ) as Record<string, unknown>;
  const payload = firing['payload'] as Record<string, unknown>;
  assert.equal(firing['routing_key'], 'rk-1');
  assert.equal(firing['event_action'], 'trigger');
  assert.equal(firing['dedup_key'], 'novadb:group:ops|severity=critical');
  assert.equal(payload['summary'], '2 alerts in group ops|severity=critical');
  assert.equal(payload['severity'], 'critical');
  assert.equal(payload['source'], 'nova-db');
  assert.equal(payload['timestamp'], '1970-01-01T00:00:02.000Z');
  assert.equal(payload['component'], 'nova-db-workbench');
  assert.equal(payload['group'], 'ops|severity=critical');
  assert.deepEqual(payload['custom_details'], {
    groupKey: 'ops|severity=critical',
    event: 'firing',
    alertCount: 2,
    alerts: [
      {
        ruleId: 'errors',
        event: 'firing',
        severity: 'critical',
        metric: 'queries.errors',
        comparator: 'gt',
        threshold: 5,
        value: 9,
        at: 1_000,
      },
      {
        ruleId: 'latency',
        event: 'firing',
        severity: 'warning',
        metric: 'queries.errors',
        comparator: 'gt',
        threshold: 5,
        value: 7,
        at: 1_000,
      },
    ],
  });

  const single = JSON.parse(
    formatWorkbenchOverviewAlertPagerDutyBatch(
      buildWorkbenchOverviewAlertGroupBatch(
        'ops|severity=warning',
        'ops',
        { severity: 'warning' },
        [alert({ severity: 'warning', firing: true })],
        2_500,
      ),
      'rk-1',
    ),
  ) as Record<string, unknown>;
  const singlePayload = single['payload'] as Record<string, unknown>;
  assert.equal(singlePayload['summary'], '1 alert in group ops|severity=warning');
  assert.equal(singlePayload['severity'], 'warning');

  const mixedBatch = buildWorkbenchOverviewAlertGroupBatch(
    'ops|severity=critical',
    'ops',
    { severity: 'critical' },
    [alert({ value: 9 }), alert({ event: 'resolved', firing: false, value: 1 })],
    3_000,
  );
  const mixed = JSON.parse(
    formatWorkbenchOverviewAlertPagerDutyBatch(mixedBatch, 'rk-1'),
  ) as Record<string, unknown>;
  const mixedPayload = mixed['payload'] as Record<string, unknown>;
  assert.equal(mixed['event_action'], 'trigger');
  assert.equal((mixedPayload['custom_details'] as Record<string, unknown>)['event'], 'mixed');

  const resolved = JSON.parse(
    formatWorkbenchOverviewAlertPagerDutyBatch(
      buildWorkbenchOverviewAlertGroupBatch(
        'ops|severity=critical',
        'ops',
        { severity: 'critical' },
        [alert({ event: 'resolved', firing: false })],
        4_000,
      ),
      'rk-1',
    ),
  ) as Record<string, unknown>;
  assert.deepEqual(resolved, {
    routing_key: 'rk-1',
    event_action: 'resolve',
    dedup_key: 'novadb:group:ops|severity=critical',
  });
});

test('PagerDuty summaries and dedup keys are truncated to their ceilings', () => {
  const longRule = 'r'.repeat(1_100);
  const dedup = workbenchOverviewAlertPagerDutyRuleDedupKey(longRule);
  assert.equal(dedup.length, MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_DEDUP_KEY_LENGTH);
  assert.equal(dedup.endsWith('...'), true);
  const body = JSON.parse(
    formatWorkbenchOverviewAlertPagerDutyNotification(alert({ ruleId: longRule }), 'rk-1'),
  ) as Record<string, unknown>;
  const payload = body['payload'] as Record<string, unknown>;
  assert.equal((payload['summary'] as string).length, MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_SUMMARY_LENGTH);
  assert.equal((payload['summary'] as string).endsWith('...'), true);

  const longGroup = 'g'.repeat(300);
  const groupDedup = workbenchOverviewAlertPagerDutyGroupDedupKey(longGroup);
  assert.equal(groupDedup.length, MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_DEDUP_KEY_LENGTH);
  assert.equal(groupDedup.endsWith('...'), true);
});

test('Opsgenie notifications render create bodies with stable aliases and close bodies', () => {
  assert.equal(workbenchOverviewAlertOpsgenieRuleAlias('errors'), 'novadb:errors');
  assert.equal(
    workbenchOverviewAlertOpsgenieGroupAlias('ops|severity=critical'),
    'novadb:group:ops|severity=critical',
  );
  const firing = JSON.parse(
    formatWorkbenchOverviewAlertOpsgenieNotification(alert()),
  ) as Record<string, unknown>;
  assert.deepEqual(firing, {
    message: 'errors | critical | queries.errors gt 5 (value 6)',
    alias: 'novadb:errors',
    description: 'queries.errors gt 5 (value 6) at 1970-01-01T00:00:01.000Z',
    priority: 'P1',
    source: 'nova-db',
    tags: ['novadb', 'workbench', 'event:firing', 'severity:critical'],
    details: {
      ruleId: 'errors',
      metric: 'queries.errors',
      comparator: 'gt',
      threshold: '5',
      value: '6',
      severity: 'critical',
      event: 'firing',
      at: '1970-01-01T00:00:01.000Z',
    },
  });
  const warning = JSON.parse(
    formatWorkbenchOverviewAlertOpsgenieNotification(
      alert({ ruleId: 'latency', severity: 'warning', metric: 'queries.total', comparator: 'lte', value: 2 }),
    ),
  ) as Record<string, unknown>;
  assert.equal(warning['priority'], 'P3');
  assert.deepEqual(warning['tags'], ['novadb', 'workbench', 'event:firing', 'severity:warning']);

  const resolved = JSON.parse(
    formatWorkbenchOverviewAlertOpsgenieNotification(
      alert({ event: 'resolved', firing: false, value: 2 }),
    ),
  ) as Record<string, unknown>;
  assert.deepEqual(resolved, { source: 'nova-db' });
});

test('Opsgenie batches render create bodies, close bodies and mixed events', () => {
  const firing = JSON.parse(
    formatWorkbenchOverviewAlertOpsgenieBatch(
      buildWorkbenchOverviewAlertGroupBatch(
        'ops|severity=critical',
        'ops',
        { severity: 'critical' },
        [
          alert({ ruleId: 'errors', value: 9 }),
          alert({ ruleId: 'latency', severity: 'warning', value: 7 }),
        ],
        2_000,
      ),
    ),
  ) as Record<string, unknown>;
  assert.deepEqual(firing, {
    message: '2 alerts in group ops|severity=critical',
    alias: 'novadb:group:ops|severity=critical',
    description: 'NovaDB overview alert group ops|severity=critical with 2 alert(s)',
    priority: 'P1',
    source: 'nova-db',
    tags: ['novadb', 'workbench', 'event:firing', 'severity:critical'],
    details: {
      groupKey: 'ops|severity=critical',
      event: 'firing',
      alertCount: '2',
      severity: 'critical',
      at: '1970-01-01T00:00:02.000Z',
    },
  });

  const single = JSON.parse(
    formatWorkbenchOverviewAlertOpsgenieBatch(
      buildWorkbenchOverviewAlertGroupBatch(
        'ops|severity=warning',
        'ops',
        { severity: 'warning' },
        [alert({ severity: 'warning' })],
        2_500,
      ),
    ),
  ) as Record<string, unknown>;
  assert.equal(single['message'], '1 alert in group ops|severity=warning');
  assert.equal(single['priority'], 'P3');
  assert.deepEqual(single['tags'], ['novadb', 'workbench', 'event:firing', 'severity:warning']);

  const mixed = JSON.parse(
    formatWorkbenchOverviewAlertOpsgenieBatch(
      buildWorkbenchOverviewAlertGroupBatch(
        'ops|severity=critical',
        'ops',
        { severity: 'critical' },
        [alert({ value: 9 }), alert({ event: 'resolved', firing: false, value: 1 })],
        3_000,
      ),
    ),
  ) as Record<string, unknown>;
  assert.equal(mixed['priority'], 'P1');
  assert.deepEqual(mixed['tags'], ['novadb', 'workbench', 'event:mixed', 'severity:critical']);
  assert.equal((mixed['details'] as Record<string, unknown>)['event'], 'mixed');

  const resolved = JSON.parse(
    formatWorkbenchOverviewAlertOpsgenieBatch(
      buildWorkbenchOverviewAlertGroupBatch(
        'ops|severity=critical',
        'ops',
        { severity: 'critical' },
        [alert({ event: 'resolved', firing: false })],
        4_000,
      ),
    ),
  ) as Record<string, unknown>;
  assert.deepEqual(resolved, { source: 'nova-db' });
});

test('Opsgenie messages and aliases are truncated to their ceilings', () => {
  const longRule = 'r'.repeat(200);
  const body = JSON.parse(
    formatWorkbenchOverviewAlertOpsgenieNotification(alert({ ruleId: longRule })),
  ) as Record<string, unknown>;
  assert.equal((body['message'] as string).length, MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_MESSAGE_LENGTH);
  assert.equal((body['message'] as string).endsWith('...'), true);

  const longGroup = 'g'.repeat(600);
  const alias = workbenchOverviewAlertOpsgenieGroupAlias(longGroup);
  assert.equal(alias.length, MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_ALIAS_LENGTH);
  assert.equal(alias.endsWith('...'), true);
  const batch = JSON.parse(
    formatWorkbenchOverviewAlertOpsgenieBatch(
      buildWorkbenchOverviewAlertGroupBatch(longGroup, 'ops', {}, [alert()], 2_000),
    ),
  ) as Record<string, unknown>;
  assert.equal(batch['alias'], alias);
  assert.equal((batch['message'] as string).length, MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_MESSAGE_LENGTH);
});

test('Opsgenie delivery URLs keep create URLs and address close endpoints by alias', () => {
  assert.equal(
    workbenchOverviewAlertOpsgenieDeliveryUrl('https://api.opsgenie.com/v2/alerts', 'novadb:errors', false),
    'https://api.opsgenie.com/v2/alerts',
  );
  assert.equal(
    workbenchOverviewAlertOpsgenieDeliveryUrl('https://api.opsgenie.com/v2/alerts', 'novadb:errors', true),
    'https://api.opsgenie.com/v2/alerts/novadb%3Aerrors/close?identifierType=alias',
  );
  assert.equal(
    workbenchOverviewAlertOpsgenieDeliveryUrl(
      'https://api.opsgenie.com/v2/alerts///',
      'novadb:group:ops|severity=critical',
      true,
    ),
    'https://api.opsgenie.com/v2/alerts/novadb%3Agroup%3Aops%7Cseverity%3Dcritical/close?identifierType=alias',
  );
});
