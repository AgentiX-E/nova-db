import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING,
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLES,
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLE_LENGTH,
  buildWorkbenchOverviewAlertManagementView,
  buildWorkbenchOverviewAlertReceiverView,
  countWorkbenchOverviewAlertRoutes,
  isWorkbenchOverviewAlertReceiverReferenced,
  sanitizeWorkbenchOverviewAlertEndpoint,
  type WorkbenchOverviewAlertReceiverDetails,
  type WorkbenchOverviewAlertRoute,
} from '../src/index.ts';

function receiver(
  overrides: Partial<WorkbenchOverviewAlertReceiverDetails> = {},
): WorkbenchOverviewAlertReceiverDetails {
  return {
    name: 'default',
    url: 'https://hooks.example.test/notify?token=leak#frag',
    token: null,
    secret: null,
    timeoutMs: 5000,
    maxAttempts: 3,
    baseDelayMs: 200,
    retryJitterMs: 50,
    format: 'json',
    repeatIntervalMs: 0,
    ...overrides,
  };
}

function route(children: readonly WorkbenchOverviewAlertRoute[] = []): WorkbenchOverviewAlertRoute {
  return {
    receiver: 'default',
    ruleId: null,
    severity: null,
    matchers: [],
    continue: false,
    children,
  };
}

test('sanitizeWorkbenchOverviewAlertEndpoint strips credentials, query strings and fragments', () => {
  assert.equal(
    sanitizeWorkbenchOverviewAlertEndpoint('https://user:pass@hooks.example.test:8443/a/b/c?token=leak#part'),
    'https://hooks.example.test:8443/a/b/c',
  );
  assert.equal(sanitizeWorkbenchOverviewAlertEndpoint('http://127.0.0.1:9000/'), 'http://127.0.0.1:9000');
  assert.equal(sanitizeWorkbenchOverviewAlertEndpoint('http://127.0.0.1:9000'), 'http://127.0.0.1:9000');
  assert.equal(sanitizeWorkbenchOverviewAlertEndpoint('not a url'), '');
  assert.equal(sanitizeWorkbenchOverviewAlertEndpoint(''), '');
});

test('buildWorkbenchOverviewAlertReceiverView exposes flags instead of credentials', () => {
  const anonymous = buildWorkbenchOverviewAlertReceiverView(receiver());
  assert.equal(Object.isFrozen(anonymous), true);
  assert.deepEqual(anonymous, {
    name: 'default',
    endpoint: 'https://hooks.example.test/notify',
    format: 'json',
    timeoutMs: 5000,
    maxAttempts: 3,
    baseDelayMs: 200,
    retryJitterMs: 50,
    repeatIntervalMs: 0,
    authenticated: false,
    signed: false,
  });

  const signed = buildWorkbenchOverviewAlertReceiverView(
    receiver({
      name: 'ops',
      url: 'https://chat.example.test/services/T1/B2/X3',
      token: 'bearer-secret',
      secret: 'hmac-secret',
      format: 'slack',
      repeatIntervalMs: 60000,
    }),
  );
  assert.equal(signed.endpoint, 'https://chat.example.test/services/T1/B2/X3');
  assert.equal(signed.format, 'slack');
  assert.equal(signed.authenticated, true);
  assert.equal(signed.signed, true);
  assert.equal(signed.repeatIntervalMs, 60000);
  assert.equal(JSON.stringify(signed).includes('secret'), false);
});

test('countWorkbenchOverviewAlertRoutes counts every nested route node', () => {
  assert.equal(countWorkbenchOverviewAlertRoutes([]), 0);
  assert.equal(countWorkbenchOverviewAlertRoutes([route()]), 1);
  const tree = [route([route(), route([route([route()])])]), route()];
  assert.equal(countWorkbenchOverviewAlertRoutes(tree), 6);
});

test('buildWorkbenchOverviewAlertManagementView freezes receivers, counts and grouping', () => {
  const grouping = {
    groupBy: ['alertname'] as const,
    groupWaitMs: 1000,
    groupIntervalMs: 2000,
    repeatIntervalMs: 3000,
  };
  const view = buildWorkbenchOverviewAlertManagementView({
    receivers: [receiver(), receiver({ name: 'ops', token: 't' })],
    routes: [route([route()])],
    inhibitionCount: 2,
    grouping: grouping as unknown as typeof DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING,
  });
  assert.equal(Object.isFrozen(view), true);
  assert.equal(Object.isFrozen(view.receivers), true);
  assert.equal(Object.isFrozen(view.receivers[0]), true);
  assert.equal(Object.isFrozen(view.grouping), true);
  assert.equal(Object.isFrozen(view.grouping.groupBy), true);
  assert.equal(view.receiverCount, 2);
  assert.equal(view.routeCount, 2);
  assert.equal(view.inhibitionCount, 2);
  assert.deepEqual(view.receivers.map((entry) => entry.name), ['default', 'ops']);
  assert.equal(view.receivers[1]?.authenticated, true);
  assert.deepEqual(view.grouping, {
    groupBy: ['alertname'],
    groupWaitMs: 1000,
    groupIntervalMs: 2000,
    repeatIntervalMs: 3000,
  });
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLES, 8);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLE_LENGTH, 64);
});

test('isWorkbenchOverviewAlertReceiverReferenced walks nested route trees', () => {
  const child: WorkbenchOverviewAlertRoute = { ...route(), receiver: 'ops', children: [] };
  const tree: readonly WorkbenchOverviewAlertRoute[] = [
    route([child, route([route([{ ...route(), receiver: 'pager', children: [] }])])]),
  ];
  assert.equal(isWorkbenchOverviewAlertReceiverReferenced([], 'default'), false);
  assert.equal(isWorkbenchOverviewAlertReceiverReferenced(tree, 'default'), true);
  assert.equal(isWorkbenchOverviewAlertReceiverReferenced(tree, 'ops'), true);
  assert.equal(isWorkbenchOverviewAlertReceiverReferenced(tree, 'pager'), true);
  assert.equal(isWorkbenchOverviewAlertReceiverReferenced(tree, 'missing'), false);
  const groupingOnly: readonly WorkbenchOverviewAlertRoute[] = [
    { ...route([route()]), receiver: null },
  ];
  assert.equal(isWorkbenchOverviewAlertReceiverReferenced(groupingOnly, 'default'), true);
  assert.equal(isWorkbenchOverviewAlertReceiverReferenced(groupingOnly, 'other'), false);

  const noChildren: readonly WorkbenchOverviewAlertRoute[] = [
    { ...route(), receiver: 'ops' },
  ];
  assert.equal(isWorkbenchOverviewAlertReceiverReferenced(noChildren, 'ops'), true);
});
