import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_SUBJECT_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_TEXT_LENGTH,
  formatWorkbenchOverviewAlertEmailBatch,
  formatWorkbenchOverviewAlertEmailNotification,
} from '../src/overview-alert-email.ts';
import { buildWorkbenchOverviewAlertGroupBatch } from '../src/overview-alert-grouping.ts';
import type { WorkbenchOverviewAlertNotification } from '../src/overview-alert-notifications.ts';

function alert(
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
    at: 1_000,
    firing: true,
    ...overrides,
  };
}

test('single notifications render plain-text email subjects and bodies', () => {
  const firing = formatWorkbenchOverviewAlertEmailNotification(alert());
  assert.equal(Object.isFrozen(firing), true);
  assert.equal(firing.subject, 'FIRING critical errors: queries.errors gt 5 (value 6)');
  assert.equal(
    firing.text,
    [
      'NovaDB workbench alert',
      'event: firing',
      'rule: errors',
      'severity: critical',
      'metric: queries.errors',
      'comparator: gt',
      'threshold: 5',
      'value: 6',
      'at: 1970-01-01T00:00:01.000Z',
    ].join('\n'),
  );

  const resolved = formatWorkbenchOverviewAlertEmailNotification(
    alert({ event: 'resolved', firing: false, value: 2 }),
  );
  assert.equal(resolved.subject, 'RESOLVED critical errors: queries.errors gt 5 (value 2)');
  assert.match(resolved.text, /\nevent: resolved\n/);
  assert.match(resolved.text, /\nvalue: 2\n/);
});

test('email subjects honor prefixes, strip line breaks and cap their length', () => {
  assert.equal(
    formatWorkbenchOverviewAlertEmailNotification(alert(), '[NovaDB] ').subject,
    '[NovaDB] FIRING critical errors: queries.errors gt 5 (value 6)',
  );
  assert.equal(
    formatWorkbenchOverviewAlertEmailNotification(alert(), '[A]\nB ').subject,
    '[A] B FIRING critical errors: queries.errors gt 5 (value 6)',
  );
  const long = formatWorkbenchOverviewAlertEmailNotification(
    alert({ ruleId: 'r'.repeat(300) }),
  );
  assert.equal(long.subject.length, MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_SUBJECT_LENGTH);
  assert.equal(long.subject.endsWith('...'), true);
  const prefixed = formatWorkbenchOverviewAlertEmailNotification(
    alert({ ruleId: 'r'.repeat(300) }),
    'x'.repeat(64),
  );
  assert.equal(prefixed.subject.length, MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_SUBJECT_LENGTH);
  assert.equal(prefixed.subject.startsWith('x'.repeat(64)), true);
  assert.equal(prefixed.subject.endsWith('...'), true);
});

test('email bodies cap their length with a trailing ellipsis', () => {
  const long = formatWorkbenchOverviewAlertEmailNotification(
    alert({ ruleId: 'x'.repeat(17_000) }),
  );
  assert.equal(long.text.length, MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_TEXT_LENGTH);
  assert.equal(long.text.endsWith('...'), true);
  assert.equal(long.text.startsWith('NovaDB workbench alert\n'), true);
});

test('group batches render one heading and one line per alert', () => {
  const firing = formatWorkbenchOverviewAlertEmailBatch(
    buildWorkbenchOverviewAlertGroupBatch(
      'ops|severity=critical',
      'ops',
      { severity: 'critical' },
      [
        alert({ ruleId: 'errors', value: 9 }),
        alert({ ruleId: 'latency', severity: 'warning', metric: 'queries.total', comparator: 'lte', value: 7 }),
      ],
      2_000,
    ),
  );
  assert.equal(firing.subject, 'FIRING 2 alerts in group ops|severity=critical');
  assert.equal(
    firing.text,
    [
      'NovaDB workbench alert group',
      'event: firing',
      'group: ops|severity=critical',
      'alerts: 2',
      '- FIRING critical errors | queries.errors gt 5 (value 9) at 1970-01-01T00:00:01.000Z',
      '- FIRING warning latency | queries.total lte 5 (value 7) at 1970-01-01T00:00:01.000Z',
    ].join('\n'),
  );

  const single = formatWorkbenchOverviewAlertEmailBatch(
    buildWorkbenchOverviewAlertGroupBatch('ops|severity=warning', 'ops', { severity: 'warning' }, [alert({ severity: 'warning' })], 2_500),
    '[ops] ',
  );
  assert.equal(single.subject, '[ops] FIRING 1 alert in group ops|severity=warning');
  assert.equal(single.text.includes('\nalerts: 1\n'), true);

  const resolved = formatWorkbenchOverviewAlertEmailBatch(
    buildWorkbenchOverviewAlertGroupBatch(
      'ops|severity=critical',
      'ops',
      { severity: 'critical' },
      [alert({ event: 'resolved', firing: false, value: 1 })],
      3_000,
    ),
  );
  assert.equal(resolved.subject, 'RESOLVED 1 alert in group ops|severity=critical');
  assert.equal(
    resolved.text.endsWith('- RESOLVED critical errors | queries.errors gt 5 (value 1) at 1970-01-01T00:00:01.000Z'),
    true,
  );
});

test('batch email bodies cap their length with a trailing ellipsis', () => {
  const long = formatWorkbenchOverviewAlertEmailBatch(
    buildWorkbenchOverviewAlertGroupBatch(
      'ops',
      'ops',
      {},
      Array.from({ length: 8 }, (_, index) =>
        alert({ ruleId: `rule-${index}-${'y'.repeat(24)}`, value: index }),
      ),
      2_000,
    ),
  );
  // Eight short alerts fit comfortably; a long group key and long rule lines
  // exercise the cap without relying on invalid notifications.
  assert.equal(long.text.length <= MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_TEXT_LENGTH, true);
  const huge = formatWorkbenchOverviewAlertEmailBatch(
    buildWorkbenchOverviewAlertGroupBatch('g'.repeat(100), 'ops', {}, [alert({ ruleId: 'z'.repeat(20_000) })], 2_000),
  );
  assert.equal(huge.text.length, MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_TEXT_LENGTH);
  assert.equal(huge.text.endsWith('...'), true);
});
