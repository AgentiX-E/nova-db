import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_WAIT_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS,
  MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS,
  type WorkbenchOverviewAlertDeliveryTarget,
  type WorkbenchOverviewAlertNotification,
} from '@agentix-e/novadb-extension-workbench';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_BODY_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES,
  WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER,
  WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER,
  WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE,
  WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA,
  WorkbenchOverviewAlertOutbox,
  parseWorkbenchOverviewAlertNotifyOptions,
} from '../src/http/workbench-overview-alert-outbox.ts';

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function startWebhook(
  handler: (request: CapturedRequest) => { status: number; body: string } = () => ({
    status: 200,
    body: 'ok',
  }),
) {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      };
      requests.push(captured);
      const reply = handler(captured);
      res.statusCode = reply.status;
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return {
    url: `http://127.0.0.1:${address.port}/hook`,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const ALERT: WorkbenchOverviewAlertNotification = Object.freeze({
  event: 'firing',
  ruleId: 'errors',
  metric: 'queries.errors',
  comparator: 'gt',
  threshold: 5,
  severity: 'critical',
  value: 6,
  at: 100,
  firing: true,
});

function notification(
  overrides: Partial<WorkbenchOverviewAlertNotification> = {},
): WorkbenchOverviewAlertNotification {
  return Object.freeze({ ...ALERT, ...overrides });
}

function target(
  overrides: Partial<WorkbenchOverviewAlertDeliveryTarget> = {},
): WorkbenchOverviewAlertDeliveryTarget {
  return Object.freeze({
    receiver: 'default',
    groupBy: Object.freeze(['alertname' as const]),
    groupWaitMs: 100,
    groupIntervalMs: 200,
    repeatIntervalMs: null,
    ...overrides,
  } as WorkbenchOverviewAlertDeliveryTarget);
}

function endpoint(value: Record<string, unknown>) {
  return parseWorkbenchOverviewAlertNotifyOptions(value);
}

function isConfigError(error: unknown, path: string): boolean {
  return error instanceof ConfigError && error.path === path;
}

test('parseWorkbenchOverviewAlertNotifyOptions resolves root grouping defaults and route overrides', () => {
  const root = endpoint({
    receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
    groupBy: ['severity', 'alertname'],
    groupWaitMs: 30,
    groupIntervalMs: 60,
    repeatIntervalMs: 0,
  });
  assert.deepEqual(root.grouping, {
    groupBy: ['alertname', 'severity'],
    groupWaitMs: 30,
    groupIntervalMs: 60,
    repeatIntervalMs: 0,
  });
  assert.equal(Object.isFrozen(root.grouping), true);
  assert.equal(Object.isFrozen(root.grouping.groupBy), true);

  const override = endpoint({
    receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
    routes: [
      {
        receiver: 'default',
        ruleId: 'errors',
        groupBy: ['metric'],
        groupWaitMs: 0,
        groupIntervalMs: 0,
        repeatIntervalMs: 250,
        children: [
          {
            receiver: 'default',
            ruleId: 'errors',
            matchers: [{ label: 'severity', operator: '=', value: 'critical' }],
            groupBy: [],
          },
        ],
      },
    ],
  });
  assert.equal(Object.isFrozen(override.routes[0]), true);
  assert.deepEqual(override.routes[0], {
    receiver: 'default',
    ruleId: 'errors',
    severity: null,
    matchers: [],
    continue: false,
    children: [
      {
        receiver: 'default',
        ruleId: 'errors',
        severity: null,
        matchers: [{ label: 'severity', operator: '=', value: 'critical' }],
        continue: false,
        children: [],
        groupBy: [],
      },
    ],
    groupBy: ['metric'],
    groupWaitMs: 0,
    groupIntervalMs: 0,
    repeatIntervalMs: 250,
  });
  assert.equal(Object.isFrozen(override.routes[0]!.groupBy), true);

  const legacy = endpoint({ url: 'http://127.0.0.1:9/hook', groupBy: ['alertname'] });
  assert.deepEqual(legacy.grouping, {
    groupBy: ['alertname'],
    groupWaitMs: 0,
    groupIntervalMs: 0,
    repeatIntervalMs: null,
  });
  const legacyNullRepeat = endpoint({
    url: 'http://127.0.0.1:9/hook',
    repeatIntervalMs: null,
  });
  assert.equal(legacyNullRepeat.grouping.repeatIntervalMs, null);
});

test('parseWorkbenchOverviewAlertNotifyOptions rejects malformed grouping options', () => {
  const receiver = { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }] };
  const base = { url: 'http://127.0.0.1:9/hook' };
  const rejected: [unknown, string][] = [
    [{ ...receiver, groupBy: 'alertname' }, 'overviewAlertNotify.groupBy'],
    [
      { ...receiver, groupBy: ['alertname', 'metric', 'comparator', 'severity', 'alertname'] },
      'overviewAlertNotify.groupBy',
    ],
    [{ ...receiver, groupBy: ['unknown'] }, 'overviewAlertNotify.groupBy[0]'],
    [{ ...receiver, groupBy: ['severity', 'severity'] }, 'overviewAlertNotify.groupBy[1]'],
    [{ ...receiver, groupBy: ['severity', 5] }, 'overviewAlertNotify.groupBy[1]'],
    [{ ...receiver, groupWaitMs: -1 }, 'overviewAlertNotify.groupWaitMs'],
    [
      { ...receiver, groupWaitMs: MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_WAIT_MS + 1 },
      'overviewAlertNotify.groupWaitMs',
    ],
    [{ ...receiver, groupWaitMs: 1.5 }, 'overviewAlertNotify.groupWaitMs'],
    [{ ...receiver, groupIntervalMs: -1 }, 'overviewAlertNotify.groupIntervalMs'],
    [
      { ...receiver, groupIntervalMs: MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_INTERVAL_MS + 1 },
      'overviewAlertNotify.groupIntervalMs',
    ],
    [{ ...receiver, groupIntervalMs: '60' }, 'overviewAlertNotify.groupIntervalMs'],
    [{ ...receiver, repeatIntervalMs: -1 }, 'overviewAlertNotify.repeatIntervalMs'],
    [
      { ...receiver, repeatIntervalMs: MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS + 1 },
      'overviewAlertNotify.repeatIntervalMs',
    ],
    [{ ...receiver, repeatIntervalMs: 1.5 }, 'overviewAlertNotify.repeatIntervalMs'],
    [{ ...receiver, repeatIntervalMs: '60' }, 'overviewAlertNotify.repeatIntervalMs'],
    [{ ...base, groupBy: ['unknown'] }, 'overviewAlertNotify.groupBy[0]'],
    [{ ...base, groupWaitMs: -1 }, 'overviewAlertNotify.groupWaitMs'],
    [
      {
        ...receiver,
        routes: [{ receiver: 'default', ruleId: 'errors', groupBy: 'metric' }],
      },
      'overviewAlertNotify.routes[0].groupBy',
    ],
    [
      {
        ...receiver,
        routes: [{ receiver: 'default', ruleId: 'errors', groupBy: ['severity', 'severity'] }],
      },
      'overviewAlertNotify.routes[0].groupBy[1]',
    ],
    [
      {
        ...receiver,
        routes: [{ receiver: 'default', ruleId: 'errors', groupWaitMs: -1 }],
      },
      'overviewAlertNotify.routes[0].groupWaitMs',
    ],
    [
      {
        ...receiver,
        routes: [
          {
            receiver: 'default',
            ruleId: 'errors',
            groupIntervalMs: MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_INTERVAL_MS + 1,
          },
        ],
      },
      'overviewAlertNotify.routes[0].groupIntervalMs',
    ],
    [
      {
        ...receiver,
        routes: [{ receiver: 'default', ruleId: 'errors', repeatIntervalMs: null }],
      },
      'overviewAlertNotify.routes[0].repeatIntervalMs',
    ],
    [
      {
        ...receiver,
        routes: [{ receiver: 'default', ruleId: 'errors', repeatIntervalMs: 1.5 }],
      },
      'overviewAlertNotify.routes[0].repeatIntervalMs',
    ],
  ];
  for (const [value, path] of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertNotifyOptions(value),
      (error: unknown) => isConfigError(error, path),
      `${path} <- ${JSON.stringify(value)}`,
    );
  }
});

test('route identity includes grouping so routes may differ only by grouping', () => {
  const base = {
    receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
  };
  const accepted = endpoint({
    ...base,
    routes: [
      { receiver: 'default', ruleId: 'errors', groupBy: ['alertname'], continue: true },
      { receiver: 'default', ruleId: 'errors', groupBy: ['severity'], continue: true },
      { receiver: 'default', ruleId: 'errors', groupWaitMs: 20, continue: true },
      { receiver: 'default', ruleId: 'errors', groupIntervalMs: 30, continue: true },
      { receiver: 'default', ruleId: 'errors', repeatIntervalMs: 40, continue: true },
      { receiver: 'default', ruleId: 'errors' },
    ],
  });
  assert.equal(accepted.routes.length, 6);
  assert.throws(
    () =>
      endpoint({
        ...base,
        routes: [
          { receiver: 'default', ruleId: 'errors', groupBy: ['alertname'] },
          { receiver: 'default', ruleId: 'errors', groupBy: ['alertname'] },
        ],
      }),
    (error: unknown) => isConfigError(error, 'overviewAlertNotify.routes[1]'),
  );
});

test('recordGrouped buffers alerts, waits group_wait and dispatches one batch per group', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-batch-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  const webhook = await startWebhook();
  let now = 1000;
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({
        receivers: [{ name: 'default', url: webhook.url, maxAttempts: 2, baseDelayMs: 20 }],
      }),
      filePath,
      now: () => now,
    });
    const first = notification();
    const second = notification({ at: 1030, value: 9 });
    const targetValue = target();

    const recorded = outbox.recordGrouped(first, targetValue);
    assert.equal(Object.isFrozen(recorded), true);
    assert.equal(recorded.entry, null);
    assert.equal(Object.isFrozen(recorded.group), true);
    assert.deepEqual(recorded.group, {
      groupKey: 'default|alertname=errors',
      receiver: 'default',
      groupLabels: { alertname: 'errors' },
      alerts: [first],
      active: [],
      lastSentAt: null,
      nextDispatchAt: 1100,
      repeatIntervalMs: 0,
      updatedAt: 1000,
    });
    assert.deepEqual(outbox.list(), []);
    assert.deepEqual(outbox.listGroups(), [recorded.group]);
    assert.equal(Object.isFrozen(outbox.listGroups()), true);

    now = 1030;
    const joined = outbox.recordGrouped(second, targetValue);
    assert.equal(joined.entry, null);
    assert.deepEqual(joined.group.alerts, [first, second]);
    assert.equal(joined.group.nextDispatchAt, 1100);
    assert.equal(joined.group.updatedAt, 1030);

    const other = outbox.recordGrouped(
      notification({ ruleId: 'latency', severity: 'warning' }),
      target({ groupBy: ['alertname'], groupWaitMs: 100_000 }),
    );
    assert.equal(other.group.groupKey, 'default|alertname=latency');
    assert.equal(outbox.listGroups().length, 2);

    now = 1099;
    await outbox.flush();
    assert.deepEqual(outbox.list(), []);
    assert.equal(webhook.requests.length, 0);

    now = 1100;
    await outbox.flush();
    assert.equal(webhook.requests.length, 1);
    const request = webhook.requests[0]!;
    assert.equal(request.method, 'POST');
    assert.equal(request.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
    assert.equal(request.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
    const payload = JSON.parse(request.body) as {
      deliveryId: string;
      groupKey: string;
      receiver: string;
      groupLabels: Record<string, string>;
      event: string;
      alerts: WorkbenchOverviewAlertNotification[];
      sentAt: number;
    };
    assert.equal(payload.deliveryId, 'd1');
    assert.equal(payload.groupKey, 'default|alertname=errors');
    assert.equal(payload.receiver, 'default');
    assert.deepEqual(payload.groupLabels, { alertname: 'errors' });
    assert.equal(payload.event, 'firing');
    assert.deepEqual(payload.alerts, [first, second]);
    assert.equal(payload.sentAt, 1100);

    assert.deepEqual(
      outbox.list().map((entry) => [
        entry.deliveryId,
        entry.ruleId,
        entry.event,
        entry.state,
        entry.receiver,
        entry.groupKey,
        entry.alertCount,
        entry.lastStatus,
      ]),
      [['d1', null, 'firing', 'delivered', 'default', 'default|alertname=errors', 2, 200]],
    );
    const delivered = outbox.listGroups().find((group) => group.groupKey === 'default|alertname=errors')!;
    assert.deepEqual(delivered.alerts, []);
    assert.deepEqual(delivered.active, [second]);
    assert.equal(delivered.lastSentAt, 1100);
    assert.equal(delivered.nextDispatchAt, null);

    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      entries: { deliveryId: string }[];
      groups: unknown[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA);
    assert.equal(stored.entries.length, 1);
    assert.equal(stored.groups.length, 2);

    now = 1200;
    const next = outbox.recordGrouped(
      notification({ ruleId: 'errors', at: 1200, value: 7 }),
      targetValue,
    );
    assert.equal(next.group.nextDispatchAt, 1300);
    now = 1299;
    await outbox.flush();
    assert.equal(outbox.list().length, 1);
    now = 1300;
    await outbox.flush();
    assert.equal(outbox.list().length, 2);
    assert.equal(webhook.requests.length, 2);
    assert.equal(outbox.list()[1]?.deliveryId, 'd2');

    now = 2000;
    const late = outbox.recordGrouped(
      notification({ ruleId: 'errors', at: 2000, value: 8 }),
      targetValue,
    );
    assert.equal(late.group.nextDispatchAt, 2000);
    now = 2000;
    await outbox.flush();
    assert.equal(outbox.list().length, 3);
    assert.equal(webhook.requests.length, 3);
  } finally {
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('grouped batches summarise firing, resolved and mixed alerts', async () => {
  const webhook = await startWebhook();
  let now = 1000;
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({
        receivers: [{ name: 'default', url: webhook.url }],
      }),
      now: () => now,
    });
    const targetValue = target({ groupBy: ['severity'], groupWaitMs: 0, groupIntervalMs: 0 });
    const firing = notification({ ruleId: 'errors', severity: 'critical' });
    const resolved = notification({
      ruleId: 'errors',
      severity: 'critical',
      event: 'resolved',
      firing: false,
      at: 1000,
    });
    outbox.recordGrouped(firing, targetValue);
    const outcome = outbox.recordGrouped(resolved, targetValue);
    assert.equal(outcome.entry, null);
    await outbox.flush();
    assert.equal(webhook.requests.length, 1);
    assert.equal(webhook.requests[0]?.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'mixed');
    const payload = JSON.parse(webhook.requests[0]!.body) as { event: string; alerts: unknown[] };
    assert.equal(payload.event, 'mixed');
    assert.equal(payload.alerts.length, 2);
    const group = outbox.listGroups()[0]!;
    assert.deepEqual(group.active, []);
    assert.equal(group.lastSentAt, 1000);

    outbox.recordGrouped(
      notification({
        ruleId: 'errors',
        severity: 'critical',
        event: 'resolved',
        firing: false,
        at: 900,
      }),
      targetValue,
    );
    await outbox.flush();
    const resolvedOnly = JSON.parse(webhook.requests[1]!.body) as { event: string };
    assert.equal(resolvedOnly.event, 'resolved');
    assert.equal(webhook.requests[1]?.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'resolved');
  } finally {
    await webhook.close();
  }
});

test('group repeats dispatch active alerts and honour suppression per alert', async () => {
  const webhook = await startWebhook();
  let now = 1000;
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({
        receivers: [{ name: 'default', url: webhook.url }],
      }),
      now: () => now,
    });
    const targetValue = target({
      groupBy: ['severity'],
      groupWaitMs: 0,
      groupIntervalMs: 0,
      repeatIntervalMs: 50,
    });
    const first = notification({ ruleId: 'errors', severity: 'critical', value: 6 });
    const second = notification({
      ruleId: 'latency',
      severity: 'critical',
      metric: 'queries.total',
      comparator: 'gte',
      threshold: 3,
      value: 4,
    });
    outbox.recordGrouped(first, targetValue);
    outbox.recordGrouped(second, targetValue);
    await outbox.flush();
    assert.equal(webhook.requests.length, 1);
    const activeAfterSend = outbox.listGroups()[0]!.active;
    assert.deepEqual(activeAfterSend, [first, second]);
    assert.equal(outbox.listGroups()[0]!.lastSentAt, 1000);

    now = 1049;
    await outbox.flush();
    assert.equal(webhook.requests.length, 1);

    now = 1050;
    await outbox.flush();
    assert.equal(webhook.requests.length, 2);
    const repeatPayload = JSON.parse(webhook.requests[1]!.body) as {
      event: string;
      sentAt: number;
      alerts: WorkbenchOverviewAlertNotification[];
    };
    assert.equal(repeatPayload.event, 'firing');
    assert.equal(repeatPayload.sentAt, 1050);
    assert.deepEqual(
      repeatPayload.alerts.map((alert) => [alert.ruleId, alert.at, alert.value, alert.firing]),
      [
        ['errors', 1050, 6, true],
        ['latency', 1050, 4, true],
      ],
    );
    assert.equal(outbox.list()[1]?.event, 'firing');
    assert.equal(outbox.list()[1]?.ruleId, null);

    now = 1100;
    await outbox.flush({
      suppressGroupRepeat: (alert) => (alert.ruleId === 'errors' ? 'silence' : null),
    });
    assert.equal(webhook.requests.length, 3);
    const partial = JSON.parse(webhook.requests[2]!.body) as {
      alerts: WorkbenchOverviewAlertNotification[];
    };
    assert.deepEqual(
      partial.alerts.map((alert) => alert.ruleId),
      ['latency'],
    );
    assert.deepEqual(outbox.listGroups()[0]!.active, [first, second]);

    now = 1150;
    await outbox.flush({
      suppressGroupRepeat: () => 'inhibition',
    });
    assert.equal(webhook.requests.length, 3);
    assert.equal(outbox.listGroups()[0]!.lastSentAt, 1150);

    now = 1200;
    await outbox.flush({
      suppressGroupRepeat: () => 'silence',
    });
    assert.equal(webhook.requests.length, 3);
    assert.equal(outbox.listGroups()[0]!.lastSentAt, 1200);

    now = 1250;
    await outbox.flush();
    assert.equal(webhook.requests.length, 4);
    assert.equal(outbox.list().length, 4);
  } finally {
    await webhook.close();
  }
});

test('suppressed grouped transitions audit, track active alerts and seed repeats', async () => {
  const webhook = await startWebhook();
  let now = 1000;
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({
        receivers: [{ name: 'default', url: webhook.url }],
      }),
      now: () => now,
    });
    const targetValue = target({
      groupBy: ['alertname'],
      groupWaitMs: 100,
      groupIntervalMs: 200,
      repeatIntervalMs: 50,
    });
    const suppressed = outbox.recordGrouped(ALERT, targetValue, { silenced: true });
    assert.equal(suppressed.entry?.state, 'suppressed');
    assert.equal(suppressed.entry?.suppressedBy, 'silence');
    assert.equal(suppressed.entry?.groupKey, null);
    assert.equal(suppressed.entry?.alertCount, 1);
    assert.equal(suppressed.entry?.ruleId, 'errors');
    assert.deepEqual(suppressed.group.active, [ALERT]);
    assert.equal(suppressed.group.lastSentAt, 1000);
    assert.deepEqual(suppressed.group.alerts, []);

    now = 1010;
    const inhibited = outbox.recordGrouped(
      notification({ ruleId: 'errors', at: 1010, value: 7 }),
      targetValue,
      { inhibited: true },
    );
    assert.equal(inhibited.entry?.suppressedBy, 'inhibition');
    assert.deepEqual(inhibited.group.active, [
      notification({ ruleId: 'errors', at: 1010, value: 7 }),
    ]);
    assert.equal(inhibited.group.lastSentAt, 1000);
    assert.equal(outbox.list().length, 2);

    now = 1010;
    const suppressedResolvedFirst = outbox.recordGrouped(
      notification({
        ruleId: 'latency',
        event: 'resolved',
        firing: false,
        at: 1010,
      }),
      targetValue,
      { silenced: true },
    );
    assert.equal(suppressedResolvedFirst.group.lastSentAt, null);
    assert.deepEqual(suppressedResolvedFirst.group.active, []);

    now = 1050;
    await outbox.flush();
    assert.equal(webhook.requests.length, 1);
    assert.equal(outbox.list().at(-1)?.event, 'firing');
    assert.equal(outbox.list().at(-1)?.groupKey, 'default|alertname=errors');

    now = 1100;
    const resolved = outbox.recordGrouped(
      notification({ ruleId: 'errors', event: 'resolved', firing: false, at: 1100 }),
      targetValue,
    );
    assert.equal(resolved.group.nextDispatchAt, 1250);
    now = 1250;
    await outbox.flush();
    assert.equal(webhook.requests.length, 2);
    assert.equal(outbox.list().at(-1)?.event, 'resolved');
    assert.deepEqual(outbox.listGroups()[0]!.active, []);

    now = 1300;
    const afterResolve = outbox.recordGrouped(
      notification({ ruleId: 'ghost', event: 'resolved', firing: false, at: 1300 }),
      targetValue,
    );
    assert.deepEqual(afterResolve.group.active, []);
    assert.equal(afterResolve.group.nextDispatchAt, 1400);
  } finally {
    await webhook.close();
  }
});

test('recordGrouped evicts the least recently updated group at the group cap', () => {
  const outbox = new WorkbenchOverviewAlertOutbox({
    endpoint: endpoint({
      receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
    }),
    now: () => 1000,
  });
  const targetValue = target({ groupBy: ['alertname'], groupWaitMs: 500 });
  for (let index = 1; index <= MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS; index += 1) {
    outbox.recordGrouped(
      notification({ ruleId: `rule${index}`, at: 1000 + index }),
      targetValue,
      { at: 1000 + index },
    );
  }
  assert.equal(outbox.listGroups().length, MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS);
  outbox.recordGrouped(notification({ ruleId: 'rule1', at: 2000 }), targetValue, { at: 2000 });
  outbox.recordGrouped(notification({ ruleId: 'rule-new', at: 3000 }), targetValue, { at: 3000 });
  const keys = outbox.listGroups().map((group) => group.groupKey);
  assert.equal(keys.length, MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS);
  assert.equal(keys.includes('default|alertname=rule1'), true);
  assert.equal(keys.includes('default|alertname=rule2'), false);
  assert.equal(keys.includes('default|alertname=rule-new'), true);
});

test('recordGrouped flushes the buffer immediately when it reaches the alert cap', async () => {
  const webhook = await startWebhook();
  let now = 1000;
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({
        receivers: [{ name: 'default', url: webhook.url }],
      }),
      now: () => now,
    });
    const targetValue = target({
      groupBy: ['alertname'],
      groupWaitMs: 10_000,
      groupIntervalMs: 0,
      repeatIntervalMs: 0,
    });
    for (let index = 0; index < MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS; index += 1) {
      outbox.recordGrouped(
        notification({ ruleId: 'errors', at: 1000 + index, value: index }),
        targetValue,
      );
    }
    assert.equal(outbox.list().length, 0);
    now = 1100;
    const overflow = outbox.recordGrouped(
      notification({ ruleId: 'errors', at: 1100, value: 99 }),
      targetValue,
    );
    assert.equal(overflow.entry?.alertCount, MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS);
    assert.equal(overflow.entry?.state, 'pending');
    assert.equal(overflow.group.alerts.length, 1);
    assert.equal(overflow.group.alerts[0]?.value, 99);
    assert.equal(overflow.group.lastSentAt, 1100);
    assert.equal(overflow.group.nextDispatchAt, 1100);
    assert.equal(overflow.group.active[0]?.value, MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS - 1);
    await outbox.flush();
    assert.equal(webhook.requests.length, 2);
    const firstPayload = JSON.parse(webhook.requests[0]!.body) as { alerts: unknown[] };
    const secondPayload = JSON.parse(webhook.requests[1]!.body) as { alerts: unknown[] };
    assert.equal(firstPayload.alerts.length, MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS);
    assert.equal(secondPayload.alerts.length, 1);
    assert.deepEqual(
      outbox.list().map((entry) => [entry.deliveryId, entry.alertCount]),
      [
        ['d1', MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS],
        ['d2', 1],
      ],
    );
  } finally {
    await webhook.close();
  }
});

test('recordGrouped rejects unknown receivers and ungrouped targets', () => {
  const outbox = new WorkbenchOverviewAlertOutbox({
    endpoint: endpoint({
      receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
    }),
  });
  assert.throws(
    () => outbox.recordGrouped(ALERT, target({ receiver: 'ops' })),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_BAD_INPUT' &&
      error.message.includes('ops'),
  );
  assert.throws(
    () => outbox.recordGrouped(ALERT, target({ groupBy: [] })),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_BAD_INPUT' &&
      error.message.includes('group label'),
  );
});

test('grouped outbox persists buffered groups and restores them after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-restore-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  const webhook = await startWebhook();
  let now = 1000;
  try {
    const options = {
      endpoint: endpoint({
        receivers: [
          { name: 'default', url: webhook.url },
          { name: 'ops', url: webhook.url },
        ],
      }),
      filePath,
      now: () => now,
    };
    const first = new WorkbenchOverviewAlertOutbox(options);
    const targetValue = target({ groupBy: ['alertname'], groupWaitMs: 100, repeatIntervalMs: 50 });
    first.recordGrouped(ALERT, targetValue);
    first.recordGrouped(ALERT, target({ receiver: 'ops', groupBy: ['alertname'], groupWaitMs: 100 }), {
      silenced: true,
    });
    const before = first.listGroups();
    assert.equal(before.length, 2);

    const second = new WorkbenchOverviewAlertOutbox(options);
    assert.deepEqual(second.listGroups(), before);
    assert.equal(second.list().length, 1);
    assert.equal(second.list()[0]?.state, 'suppressed');
    now = 1100;
    await second.flush();
    assert.equal(webhook.requests.length, 1);
    assert.equal(webhook.requests[0]?.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd2');
    const payload = JSON.parse(webhook.requests[0]!.body) as { alerts: unknown[] };
    assert.equal(payload.alerts.length, 1);
    assert.equal(second.listGroups()[0]?.lastSentAt, 1100);

    now = 1150;
    await second.flush();
    assert.equal(webhook.requests.length, 2);
    assert.equal(second.listGroups()[0]?.repeatIntervalMs, 50);
  } finally {
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('flushing skips restored groups whose receiver is no longer configured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-orphan-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  let now = 1000;
  try {
    const writer = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({
        receivers: [
          { name: 'default', url: 'http://127.0.0.1:9/hook' },
          { name: 'ops', url: 'http://127.0.0.1:9/hook' },
        ],
      }),
      filePath,
      now: () => now,
    });
    writer.recordGrouped(
      ALERT,
      target({ receiver: 'ops', groupBy: ['alertname'], groupWaitMs: 0 }),
      { at: 1000 },
    );
    const reader = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
      }),
      filePath,
      now: () => now,
    });
    assert.equal(reader.listGroups().length, 1);
    now = 5000;
    await reader.flush();
    assert.deepEqual(reader.list(), []);
    assert.equal(reader.listGroups().length, 1);
    assert.equal(reader.listGroups()[0]?.receiver, 'ops');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restored schema 2 documents default batch fields and rewrite schema 3', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-migrate-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  try {
    const entry = {
      deliveryId: 'd1',
      ruleId: 'errors',
      event: 'firing',
      state: 'delivered',
      attempts: 1,
      maxAttempts: 2,
      body: '{"deliveryId":"d1"}',
      createdAt: 1,
      nextAttemptAt: null,
      lastAttemptAt: 2,
      lastStatus: 200,
      lastError: null,
      deliveredAt: 2,
      receiver: 'default',
      suppressedBy: null,
    };
    writeFileSync(filePath, JSON.stringify({ schema: 2, sequence: 1, entries: [entry] }));
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
      }),
      filePath,
    });
    assert.equal(outbox.list()[0]?.groupKey, null);
    assert.equal(outbox.list()[0]?.alertCount, 1);
    outbox.enqueue(ALERT);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      entries: { groupKey: string | null; alertCount: number }[];
      groups: unknown[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA);
    assert.equal(stored.entries[0]?.groupKey, null);
    assert.equal(stored.entries[0]?.alertCount, 1);
    assert.deepEqual(stored.groups, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const VALID_ENTRY = {
  deliveryId: 'd1',
  ruleId: 'errors',
  event: 'firing',
  state: 'pending' as const,
  attempts: 0,
  maxAttempts: 2,
  body: '{"deliveryId":"d1"}',
  createdAt: 1,
  nextAttemptAt: 1,
  lastAttemptAt: null,
  lastStatus: null,
  lastError: null,
  deliveredAt: null,
  receiver: 'default',
  suppressedBy: null,
  groupKey: null,
  alertCount: 1,
};

const VALID_BATCH_ENTRY = {
  ...VALID_ENTRY,
  deliveryId: 'd2',
  ruleId: null,
  event: 'mixed',
  groupKey: 'default|alertname=errors',
  alertCount: 2,
  body: '{"deliveryId":"d2"}',
};

const VALID_GROUP = {
  groupKey: 'default|alertname=errors',
  receiver: 'default',
  groupLabels: { alertname: 'errors' },
  alerts: [ALERT],
  active: [ALERT],
  lastSentAt: null,
  nextDispatchAt: 1000,
  repeatIntervalMs: 0,
  updatedAt: 1000,
};

function validDocument(
  groups: unknown[] = [VALID_GROUP],
  entries: unknown[] = [VALID_BATCH_ENTRY],
  sequence = 2,
): { schema: number; sequence: number; entries: unknown[]; groups: unknown[] } {
  return { schema: WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA, sequence, entries, groups };
}

test('group and batch decode accepts valid schema 3 documents and rejects malformed ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-decode-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  const endpointValue = endpoint({
    receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
  });
  try {
    writeFileSync(filePath, JSON.stringify(validDocument()));
    const loaded = new WorkbenchOverviewAlertOutbox({ endpoint: endpointValue, filePath });
    assert.equal(loaded.list().length, 1);
    assert.equal(loaded.list()[0]?.event, 'mixed');
    assert.equal(loaded.list()[0]?.ruleId, null);
    assert.equal(loaded.list()[0]?.groupKey, 'default|alertname=errors');
    assert.equal(loaded.list()[0]?.alertCount, 2);
    assert.equal(loaded.listGroups().length, 1);
    assert.deepEqual(loaded.listGroups()[0], VALID_GROUP);

    writeFileSync(
      filePath,
      JSON.stringify(
        validDocument(
          [{ ...VALID_GROUP, alerts: [], nextDispatchAt: null, lastSentAt: 5 }],
          [{ ...VALID_BATCH_ENTRY, state: 'suppressed', suppressedBy: 'silence', nextAttemptAt: null, attempts: 0 }],
          2,
        ),
      ),
    );
    const suppressedBatch = new WorkbenchOverviewAlertOutbox({ endpoint: endpointValue, filePath });
    assert.equal(suppressedBatch.list()[0]?.state, 'suppressed');
    assert.equal(suppressedBatch.list()[0]?.suppressedBy, 'silence');
    assert.equal(suppressedBatch.listGroups()[0]?.alerts.length, 0);

    writeFileSync(
      filePath,
      JSON.stringify(
        validDocument(
          [],
          [
            { ...VALID_ENTRY, event: 'resolved', state: 'delivered', attempts: 1, nextAttemptAt: null, deliveredAt: 2, lastStatus: 200 },
          ],
          1,
        ),
      ),
    );
    const emptyGroups = new WorkbenchOverviewAlertOutbox({ endpoint: endpointValue, filePath });
    assert.equal(emptyGroups.listGroups().length, 0);
    assert.equal(emptyGroups.list()[0]?.alertCount, 1);

    const withGroup = (overrides: Record<string, unknown>) => validDocument([{ ...VALID_GROUP, ...overrides }]);
    const withAlert = (alert: unknown) =>
      validDocument([{ ...VALID_GROUP, alerts: [alert] }]);
    const withActive = (active: unknown) =>
      validDocument([{ ...VALID_GROUP, active: active }]);
    const withEntry = (overrides: Record<string, unknown>) =>
      validDocument([], [{ ...VALID_ENTRY, ...overrides }], 1);
    const withBatchEntry = (overrides: Record<string, unknown>) =>
      validDocument([], [{ ...VALID_BATCH_ENTRY, ...overrides }], 2);
    const malformed: unknown[] = [
      { schema: 3, sequence: 0, entries: [] },
      { schema: 3, sequence: 0, entries: [], groups: 'nope' },
      {
        schema: 3,
        sequence: 0,
        entries: [],
        groups: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS + 1 }, () => ({
          ...VALID_GROUP,
          groupKey: 'default|alertname=errors',
        })),
      },
      validDocument([VALID_GROUP, VALID_GROUP], [], 2),
      { schema: 3, sequence: 0, entries: [], groups: [null] },
      { schema: 3, sequence: 0, entries: [], groups: [{ ...VALID_GROUP, extra: true }] },
      { ...validDocument([]), extra: true },
      withGroup({ receiver: 'BAD' }),
      withGroup({ receiver: 5 }),
      withGroup({ groupLabels: null }),
      withGroup({ groupLabels: {} }),
      withGroup({ groupLabels: { unknown: 'x' } }),
      withGroup({ groupLabels: { alertname: 5 } }),
      withGroup({ groupLabels: { alertname: '' } }),
      withGroup({ groupLabels: { alertname: 'x'.repeat(129) } }),
      withGroup({ groupLabels: { alertname: 'bad\nlabel' } }),
      withGroup({ groupKey: 'default|alertname=other' }),
      withGroup({ groupKey: 5 }),
      withGroup({ alerts: 'nope' }),
      withGroup({ alerts: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS + 1 }, () => ALERT) }),
      withAlert(null),
      withAlert({ ...ALERT, extra: true }),
      withAlert({ ...ALERT, event: 'mixed' }),
      withAlert({ ...ALERT, ruleId: 'BAD RULE' }),
      withAlert({ ...ALERT, metric: 'unknown.metric' }),
      withAlert({ ...ALERT, comparator: 'between' }),
      withAlert({ ...ALERT, threshold: null }),
      withAlert({ ...ALERT, severity: 'fatal' }),
      withAlert({ ...ALERT, value: 'six' }),
      withAlert({ ...ALERT, at: -1 }),
      withAlert({ ...ALERT, at: 1.5 }),
      withAlert({ ...ALERT, firing: false }),
      withAlert({ ...ALERT, firing: 'yes' }),
      withGroup({ active: 'nope' }),
      withGroup({ active: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS + 1 }, () => ALERT) }),
      withActive([{ ...ALERT, event: 'resolved', firing: false }]),
      withActive([ALERT, ALERT]),
      withGroup({ lastSentAt: 'x' }),
      withGroup({ lastSentAt: -1 }),
      withGroup({ nextDispatchAt: null }),
      withGroup({ nextDispatchAt: 'x' }),
      withGroup({ alerts: [], nextDispatchAt: 1000 }),
      withGroup({ repeatIntervalMs: -1 }),
      withGroup({ repeatIntervalMs: MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS + 1 }),
      withGroup({ repeatIntervalMs: 1.5 }),
      withGroup({ repeatIntervalMs: '50' }),
      withGroup({ updatedAt: -1 }),
      withGroup({ updatedAt: 1.5 }),
      withGroup({ updatedAt: '1' }),
      withEntry({ groupKey: undefined }),
      withEntry({ alertCount: undefined }),
      withEntry({ alertCount: 2 }),
      withEntry({ event: 'mixed' }),
      withEntry({ suppressedBy: 'nope' }),
      withEntry({ receiver: 'bad receiver' }),
      withEntry({ ruleId: null }),
      withBatchEntry({ ruleId: 'errors' }),
      withBatchEntry({ groupKey: 5 }),
      withBatchEntry({ groupKey: '' }),
      withBatchEntry({ groupKey: 'x'.repeat(257) }),
      withBatchEntry({ groupKey: 'default|\u0000bad' }),
      withBatchEntry({ event: 'pending' }),
      withBatchEntry({ alertCount: 0 }),
      withBatchEntry({ alertCount: MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS + 1 }),
      withBatchEntry({ alertCount: 1.5 }),
      withBatchEntry({ alertCount: '2' }),
      validDocument([], [{ ...VALID_ENTRY, body: 'x'.repeat(MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_BODY_LENGTH + 1) }], 1),
      validDocument([], Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES + 1 }, (_, index) => ({
        ...VALID_ENTRY,
        deliveryId: `d${index + 1}`,
      })), MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES + 1),
    ];
    for (const document of malformed) {
      writeFileSync(filePath, JSON.stringify(document));
      const outbox = new WorkbenchOverviewAlertOutbox({ endpoint: endpointValue, filePath });
      assert.deepEqual(outbox.list(), [], JSON.stringify(document).slice(0, 300));
      assert.deepEqual(outbox.listGroups(), [], JSON.stringify(document).slice(0, 300));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
