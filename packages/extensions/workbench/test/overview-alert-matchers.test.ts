import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS,
  MAX_WORKBENCH_OVERVIEW_ALERT_MATCHER_VALUE_LENGTH,
  WORKBENCH_OVERVIEW_ALERT_LABEL_NAMES,
  WORKBENCH_OVERVIEW_ALERT_MATCHER_OPERATORS,
  isWorkbenchOverviewAlertLabelName,
  isWorkbenchOverviewAlertMatcher,
  isWorkbenchOverviewAlertMatcherOperator,
  matchWorkbenchOverviewAlertMatcher,
  matchesWorkbenchOverviewAlertMatchers,
  parseWorkbenchOverviewAlertMatchers,
  workbenchOverviewAlertLabels,
} from '../src/overview-alert-matchers.ts';
import { NovaError } from '../src/errors.ts';

const LABELS = workbenchOverviewAlertLabels({
  ruleId: 'errors',
  metric: 'queries.errors',
  comparator: 'gt',
  severity: 'critical',
});

test('matcher constants are frozen and describe the fixed alert label set', () => {
  assert.deepEqual([...WORKBENCH_OVERVIEW_ALERT_LABEL_NAMES], [
    'alertname',
    'metric',
    'comparator',
    'severity',
  ]);
  assert.deepEqual([...WORKBENCH_OVERVIEW_ALERT_MATCHER_OPERATORS], ['=', '!=', '=~', '!~']);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS, 16);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_MATCHER_VALUE_LENGTH, 128);
  assert.equal(Object.isFrozen(WORKBENCH_OVERVIEW_ALERT_LABEL_NAMES), true);
  assert.equal(Object.isFrozen(WORKBENCH_OVERVIEW_ALERT_MATCHER_OPERATORS), true);
});

test('label and operator predicates accept only documented values', () => {
  for (const name of WORKBENCH_OVERVIEW_ALERT_LABEL_NAMES) {
    assert.equal(isWorkbenchOverviewAlertLabelName(name), true);
  }
  for (const value of ['rule', 'alert', '', 'SEVERITY', 5, null, undefined]) {
    assert.equal(isWorkbenchOverviewAlertLabelName(value), false, String(value));
  }
  for (const operator of WORKBENCH_OVERVIEW_ALERT_MATCHER_OPERATORS) {
    assert.equal(isWorkbenchOverviewAlertMatcherOperator(operator), true);
  }
  for (const value of ['==', '!', '<', '', 5, null, undefined]) {
    assert.equal(isWorkbenchOverviewAlertMatcherOperator(value), false, String(value));
  }
});

test('isWorkbenchOverviewAlertMatcher validates shape, value bounds and regex compilation', () => {
  for (const operator of WORKBENCH_OVERVIEW_ALERT_MATCHER_OPERATORS) {
    assert.equal(
      isWorkbenchOverviewAlertMatcher({ label: 'metric', operator, value: 'queries' }),
      true,
    );
  }
  assert.equal(
    isWorkbenchOverviewAlertMatcher({ label: 'metric', operator: '=', value: '(' }),
    true,
  );
  assert.equal(
    isWorkbenchOverviewAlertMatcher({ label: 'metric', operator: '=~', value: '(' }),
    false,
  );
  assert.equal(
    isWorkbenchOverviewAlertMatcher({
      label: 'metric',
      operator: '=~',
      value: `a|${'b'.repeat(MAX_WORKBENCH_OVERVIEW_ALERT_MATCHER_VALUE_LENGTH)}`,
    }),
    false,
  );
  const rejected: unknown[] = [
    null,
    'matcher',
    [],
    { label: 'metric', operator: '=', value: 'x', extra: true },
    { label: 'metric', operator: '=', value: '' },
    { label: 'metric', operator: '=', value: 'line\nbreak' },
    { label: 'metric', operator: '=', value: 5 },
    { label: 'metric', operator: '=', value: 'x'.repeat(129) },
    { label: 'unknown', operator: '=', value: 'x' },
    { label: 'metric', operator: '==', value: 'x' },
    { label: 'metric', operator: '!~', value: '[' },
    { operator: '=', value: 'x' },
  ];
  for (const value of rejected) {
    assert.equal(isWorkbenchOverviewAlertMatcher(value), false, JSON.stringify(value));
  }
});

test('workbenchOverviewAlertLabels maps rule fields onto frozen labels', () => {
  assert.deepEqual(LABELS, {
    alertname: 'errors',
    metric: 'queries.errors',
    comparator: 'gt',
    severity: 'critical',
  });
  assert.equal(Object.isFrozen(LABELS), true);
});

test('matchWorkbenchOverviewAlertMatcher honors equality and anchored regex operators', () => {
  assert.equal(
    matchWorkbenchOverviewAlertMatcher(
      { label: 'alertname', operator: '=', value: 'errors' },
      LABELS,
    ),
    true,
  );
  assert.equal(
    matchWorkbenchOverviewAlertMatcher(
      { label: 'alertname', operator: '=', value: 'error' },
      LABELS,
    ),
    false,
  );
  assert.equal(
    matchWorkbenchOverviewAlertMatcher(
      { label: 'metric', operator: '!=', value: 'queries.errors' },
      LABELS,
    ),
    false,
  );
  assert.equal(
    matchWorkbenchOverviewAlertMatcher(
      { label: 'metric', operator: '!=', value: 'queries.rows' },
      LABELS,
    ),
    true,
  );
  assert.equal(
    matchWorkbenchOverviewAlertMatcher(
      { label: 'metric', operator: '=~', value: 'queries\\.(errors|rows)' },
      LABELS,
    ),
    true,
  );
  assert.equal(
    matchWorkbenchOverviewAlertMatcher(
      { label: 'metric', operator: '=~', value: 'queries.error' },
      LABELS,
    ),
    false,
  );
  assert.equal(
    matchWorkbenchOverviewAlertMatcher(
      { label: 'severity', operator: '!~', value: 'crit.*' },
      LABELS,
    ),
    false,
  );
  assert.equal(
    matchWorkbenchOverviewAlertMatcher(
      { label: 'severity', operator: '!~', value: 'warn.*' },
      LABELS,
    ),
    true,
  );
});

test('matchesWorkbenchOverviewAlertMatchers requires every matcher and accepts the empty list', () => {
  assert.equal(matchesWorkbenchOverviewAlertMatchers([], LABELS), true);
  assert.equal(
    matchesWorkbenchOverviewAlertMatchers(
      [
        { label: 'alertname', operator: '=', value: 'errors' },
        { label: 'severity', operator: '=', value: 'critical' },
      ],
      LABELS,
    ),
    true,
  );
  assert.equal(
    matchesWorkbenchOverviewAlertMatchers(
      [
        { label: 'alertname', operator: '=', value: 'errors' },
        { label: 'severity', operator: '=', value: 'warning' },
      ],
      LABELS,
    ),
    false,
  );
});

test('parseWorkbenchOverviewAlertMatchers defaults to empty and rejects malformed lists', () => {
  const empty = parseWorkbenchOverviewAlertMatchers(undefined, 'body.matchers');
  assert.deepEqual(empty, []);
  assert.equal(Object.isFrozen(empty), true);

  const parsed = parseWorkbenchOverviewAlertMatchers(
    [
      { label: 'severity', operator: '=', value: 'critical' },
      { label: 'metric', operator: '=~', value: 'queries\\..*' },
    ],
    'body.matchers',
  );
  assert.equal(parsed.length, 2);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed[0]), true);
  assert.deepEqual(parsed[0], { label: 'severity', operator: '=', value: 'critical' });

  const tooMany = Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS + 1 }, (_, index) => ({
    label: 'metric',
    operator: '=',
    value: `v${index}`,
  }));
  const rejected: unknown[] = [
    'severity=critical',
    ['severity=critical'],
    tooMany,
    [{ label: 'severity', operator: '=', value: 'critical' }, 'bad'],
    [
      { label: 'severity', operator: '=', value: 'critical' },
      { label: 'severity', operator: '=', value: 'critical' },
    ],
  ];
  for (const value of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertMatchers(value, 'body.matchers'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VIEW_BAD_INPUT' &&
        error.status === 422,
      JSON.stringify(value),
    );
  }
});
