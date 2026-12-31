import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMAT,
  MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH,
  WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS,
  formatWorkbenchOverviewAlertSlackBatch,
  formatWorkbenchOverviewAlertSlackNotification,
  isWorkbenchOverviewAlertReceiverFormat,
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
  assert.deepEqual(WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS, ['json', 'slack']);
  assert.equal(Object.isFrozen(WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS), true);
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMAT, 'json');
  assert.equal(isWorkbenchOverviewAlertReceiverFormat('json'), true);
  assert.equal(isWorkbenchOverviewAlertReceiverFormat('slack'), true);
  for (const candidate of ['email', 'SLACK', '', null, undefined, 5, {}]) {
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
