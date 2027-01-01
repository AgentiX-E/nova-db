import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER,
  buildWorkbenchDownloadApprovalNotification,
  filterWorkbenchDownloadApprovalNotifications,
  parseWorkbenchDownloadApprovalNotificationSignatureTimestamp,
  verifyWorkbenchDownloadApprovalNotificationSignature,
  workbenchDownloadApprovalNotificationReceiptSignature,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalNotificationEvent,
  type WorkbenchDownloadApprovalNotificationReceiptInput,
} from '@agentix-e/novadb-extension-workbench';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE,
  WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA,
  WorkbenchDownloadApprovalOutbox,
} from '../src/http/workbench-download-approval-outbox.ts';
import {
  parseWorkbenchDownloadApprovalOptions,
  resolveWorkbenchDownloadApprovalDeliveryInterval,
  type WorkbenchDownloadApprovalNotifySettings,
  type WorkbenchDownloadApprovalNotifyTargetSettings,
} from '../src/http/workbench-download-approvals.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const ALL_QUERY = {
  state: null,
  approvalId: null,
  event: null,
  kind: null,
  target: null,
  q: null,
  limit: 50,
  offset: 0,
} as const;

function approval(overrides: Partial<WorkbenchDownloadApproval> = {}): WorkbenchDownloadApproval {
  return {
    approvalId: 'dlv-0123456789abcdef',
    kind: 'overview-history-export',
    fingerprint: 'b'.repeat(24),
    subject: 'overview-history-export since=1',
    requestedBy: 'alice@ops',
    requestedAt: 1_000,
    expiresAt: 61_000,
    requiredApprovals: 2,
    state: 'pending',
    decidedBy: null,
    decidedAt: null,
    reason: null,
    decisions: [],
    consumedAt: null,
    ...overrides,
  };
}

function targetSettings(
  overrides: Partial<WorkbenchDownloadApprovalNotifyTargetSettings> = {},
): WorkbenchDownloadApprovalNotifyTargetSettings {
  return Object.freeze({
    id: 'default',
    url: 'http://127.0.0.1:1/approvals',
    token: null,
    secret: null,
    previousSecret: null,
    previousSecretExpiresAt: null,
    maxAttempts: 5,
    baseDelayMs: 100,
    timeoutMs: 5_000,
    events: null,
    kinds: null,
    format: 'generic',
    slack: null,
    pagerduty: null,
    ...overrides,
  });
}

function notifySettings(
  overrides: Partial<WorkbenchDownloadApprovalNotifyTargetSettings> = {},
): WorkbenchDownloadApprovalNotifySettings {
  return Object.freeze({
    targets: Object.freeze([targetSettings(overrides)]),
  });
}

function idGenerator(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `dln-${counter.toString(16).padStart(16, '0')}`;
  };
}

interface ReceivedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface Receiver {
  readonly url: string;
  readonly requests: ReceivedRequest[];
  close(): Promise<void>;
}

async function startReceiver(
  handler: (
    request: ReceivedRequest,
    respond: (status: number, body: string) => void,
  ) => void | Promise<void>,
): Promise<Receiver> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((req, res: ServerResponse) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      data += chunk;
    });
    req.on('end', () => {
      const entry: ReceivedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: data,
      };
      requests.push(entry);
      const respond = (status: number, body: string): void => {
        if (res.writableEnded) return;
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(body);
      };
      void Promise.resolve(handler(entry, respond)).catch(() => respond(500, 'handler failed'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/approvals`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function expectNovaError(fn: () => unknown, code: string, status: number, pattern: RegExp): void {
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === code &&
      error.status === status &&
      pattern.test(error.detail ?? ''),
  );
}

test('notification options parse closed webhook settings and reject invalid values', () => {
  const defaults = parseWorkbenchDownloadApprovalOptions({});
  assert.equal(defaults?.notify, null);
  const minimal = parseWorkbenchDownloadApprovalOptions({
    notify: { url: 'https://hooks.example.com/approvals?source=workbench' },
  });
  assert.deepEqual(minimal?.notify, {
    targets: [
      {
        id: 'default',
        url: 'https://hooks.example.com/approvals?source=workbench',
        token: null,
        secret: null,
        previousSecret: null,
        previousSecretExpiresAt: null,
        maxAttempts: 5,
        baseDelayMs: 1_000,
        timeoutMs: 5_000,
        events: null,
        kinds: null,
        format: 'generic',
        slack: null,
        pagerduty: null,
      },
    ],
  });
  assert.equal(Object.isFrozen(minimal?.notify), true);
  assert.equal(Object.isFrozen(minimal?.notify?.targets), true);
  assert.equal(Object.isFrozen(minimal?.notify?.targets[0]), true);
  const full = parseWorkbenchDownloadApprovalOptions({
    notify: {
      url: 'http://127.0.0.1:9000/hook',
      token: 'secret-token_123',
      maxAttempts: 10,
      baseDelayMs: 10,
      timeoutMs: 30_000,
    },
  });
  assert.deepEqual(full?.notify, {
    targets: [
      {
        id: 'default',
        url: 'http://127.0.0.1:9000/hook',
        token: 'secret-token_123',
        secret: null,
        previousSecret: null,
        previousSecretExpiresAt: null,
        maxAttempts: 10,
        baseDelayMs: 10,
        timeoutMs: 30_000,
        events: null,
        kinds: null,
        format: 'generic',
        slack: null,
        pagerduty: null,
      },
    ],
  });
  assert.equal(
    parseWorkbenchDownloadApprovalOptions({ notify: { url: 'HTTP://host/x' } })?.notify?.targets[0]?.url,
    'HTTP://host/x',
  );
  const signed = parseWorkbenchDownloadApprovalOptions({
    notify: {
      url: 'http://host/default',
      secret: 'shared-secret',
      previousSecret: 'shared-old',
      previousSecretExpiresAt: 5_000,
      targets: [
        { id: 'inherits' },
        {
          id: 'unsigned',
          url: 'http://host/unsigned',
          secret: null,
          previousSecret: null,
        },
        {
          id: 'rotated',
          secret: 'target-secret',
          previousSecret: 'target-old',
          previousSecretExpiresAt: 9_000,
        },
        { id: 'no-rotation', previousSecret: null },
      ],
    },
  });
  assert.deepEqual(signed?.notify, {
    targets: [
      {
        id: 'inherits',
        url: 'http://host/default',
        token: null,
        secret: 'shared-secret',
        previousSecret: 'shared-old',
        previousSecretExpiresAt: 5_000,
        maxAttempts: 5,
        baseDelayMs: 1_000,
        timeoutMs: 5_000,
        events: null,
        kinds: null,
        format: 'generic',
        slack: null,
        pagerduty: null,
      },
      {
        id: 'unsigned',
        url: 'http://host/unsigned',
        token: null,
        secret: null,
        previousSecret: null,
        previousSecretExpiresAt: null,
        maxAttempts: 5,
        baseDelayMs: 1_000,
        timeoutMs: 5_000,
        events: null,
        kinds: null,
        format: 'generic',
        slack: null,
        pagerduty: null,
      },
      {
        id: 'rotated',
        url: 'http://host/default',
        token: null,
        secret: 'target-secret',
        previousSecret: 'target-old',
        previousSecretExpiresAt: 9_000,
        maxAttempts: 5,
        baseDelayMs: 1_000,
        timeoutMs: 5_000,
        events: null,
        kinds: null,
        format: 'generic',
        slack: null,
        pagerduty: null,
      },
      {
        id: 'no-rotation',
        url: 'http://host/default',
        token: null,
        secret: 'shared-secret',
        previousSecret: null,
        previousSecretExpiresAt: null,
        maxAttempts: 5,
        baseDelayMs: 1_000,
        timeoutMs: 5_000,
        events: null,
        kinds: null,
        format: 'generic',
        slack: null,
        pagerduty: null,
      },
    ],
  });
  assert.equal(Object.isFrozen(signed?.notify?.targets[0]), true);

  const cases: Array<[unknown, string]> = [
  ];
  for (const [value, path] of cases) {
    assert.throws(
      () => parseWorkbenchDownloadApprovalOptions(value),
      (error: unknown) => error instanceof ConfigError && error.path === path,
      `expected ConfigError at ${path}`,
    );
  }

  const targetValueCases: Array<[unknown, string]> = [
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', token: '' }] } }, 'workbenchDownloadApproval.notify.targets[0].token'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', token: 5 }] } }, 'workbenchDownloadApproval.notify.targets[0].token'],
    [{ notify: { url: 'http://host', secret: '' } }, 'workbenchDownloadApproval.notify.secret'],
    [{ notify: { url: 'http://host', secret: 'has space' } }, 'workbenchDownloadApproval.notify.secret'],
    [{ notify: { url: 'http://host', secret: 'x'.repeat(513) } }, 'workbenchDownloadApproval.notify.secret'],
    [{ notify: { url: 'http://host', secret: 5 } }, 'workbenchDownloadApproval.notify.secret'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', secret: '' }] } }, 'workbenchDownloadApproval.notify.targets[0].secret'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', secret: 5 }] } }, 'workbenchDownloadApproval.notify.targets[0].secret'],
    [
      { notify: { url: 'http://host', previousSecret: 'old' } },
      'workbenchDownloadApproval.notify.previousSecretExpiresAt',
    ],
    [
      { notify: { url: 'http://host', previousSecretExpiresAt: 1_000 } },
      'workbenchDownloadApproval.notify.previousSecret',
    ],
    [
      { notify: { url: 'http://host', previousSecret: 'old', previousSecretExpiresAt: 0 } },
      'workbenchDownloadApproval.notify.previousSecretExpiresAt',
    ],
    [
      { notify: { url: 'http://host', previousSecret: 'old', previousSecretExpiresAt: 1.5 } },
      'workbenchDownloadApproval.notify.previousSecretExpiresAt',
    ],
    [
      { notify: { url: 'http://host', previousSecret: 'old', previousSecretExpiresAt: 'soon' } },
      'workbenchDownloadApproval.notify.previousSecretExpiresAt',
    ],
    [
      { notify: { url: 'http://host', previousSecret: 'old', previousSecretExpiresAt: null } },
      'workbenchDownloadApproval.notify.previousSecretExpiresAt',
    ],
    [
      { notify: { url: 'http://host', previousSecret: null } },
      'workbenchDownloadApproval.notify.previousSecret',
    ],
    [
      { notify: { url: 'http://host', previousSecret: 'old', previousSecretExpiresAt: 5 } },
      'workbenchDownloadApproval.notify.previousSecret',
    ],
    [
      {
        notify: {
          previousSecret: 'old',
          previousSecretExpiresAt: 5,
          targets: [{ id: 'ops', url: 'http://host/ops' }],
        },
      },
      'workbenchDownloadApproval.notify.targets[0].previousSecret',
    ],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops', previousSecret: 'old' }] } },
      'workbenchDownloadApproval.notify.targets[0].previousSecretExpiresAt',
    ],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops', previousSecret: null, previousSecretExpiresAt: 5 }] } },
      'workbenchDownloadApproval.notify.targets[0].previousSecretExpiresAt',
    ],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', maxAttempts: 0 }] } }, 'workbenchDownloadApproval.notify.targets[0].maxAttempts'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', maxAttempts: 11 }] } }, 'workbenchDownloadApproval.notify.targets[0].maxAttempts'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', baseDelayMs: 9 }] } }, 'workbenchDownloadApproval.notify.targets[0].baseDelayMs'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', baseDelayMs: 60_001 }] } }, 'workbenchDownloadApproval.notify.targets[0].baseDelayMs'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', timeoutMs: 99 }] } }, 'workbenchDownloadApproval.notify.targets[0].timeoutMs'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', timeoutMs: 30_001 }] } }, 'workbenchDownloadApproval.notify.targets[0].timeoutMs'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', events: 'requested' }] } }, 'workbenchDownloadApproval.notify.targets[0].events'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', events: [] }] } }, 'workbenchDownloadApproval.notify.targets[0].events'],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops', events: ['requested', 'approved', 'rejected', 'withdrawn', 'requested'] }] } },
      'workbenchDownloadApproval.notify.targets[0].events',
    ],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', events: ['expired'] }] } }, 'workbenchDownloadApproval.notify.targets[0].events'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', events: ['approved', 'approved'] }] } }, 'workbenchDownloadApproval.notify.targets[0].events'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', kinds: 'transcript-export' }] } }, 'workbenchDownloadApproval.notify.targets[0].kinds'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', kinds: [] }] } }, 'workbenchDownloadApproval.notify.targets[0].kinds'],
    [{ notify: { url: 'http://host', targets: [{ id: 'ops', kinds: ['bogus'] }] } }, 'workbenchDownloadApproval.notify.targets[0].kinds'],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops', kinds: ['transcript-export', 'transcript-export'] }] } },
      'workbenchDownloadApproval.notify.targets[0].kinds',
    ],
  ];
  for (const [value, path] of targetValueCases) {
    assert.throws(
      () => parseWorkbenchDownloadApprovalOptions(value),
      (error: unknown) => error instanceof ConfigError && error.path === path,
      `expected ConfigError at ${path}`,
    );
  }
});

test('notification delivery interval defaults only with a configured webhook and validates bounds', () => {
  const plain = parseWorkbenchDownloadApprovalOptions({});
  const configured = parseWorkbenchDownloadApprovalOptions({
    notify: { url: 'http://127.0.0.1:1/hook' },
  });
  assert.equal(resolveWorkbenchDownloadApprovalDeliveryInterval(undefined, null), null);
  assert.equal(resolveWorkbenchDownloadApprovalDeliveryInterval(undefined, plain), null);
  assert.equal(resolveWorkbenchDownloadApprovalDeliveryInterval(undefined, configured), 5_000);
  assert.equal(resolveWorkbenchDownloadApprovalDeliveryInterval(10, configured), 10);
  assert.equal(resolveWorkbenchDownloadApprovalDeliveryInterval(3_600_000, configured), 3_600_000);
  const invalid: unknown[] = ['50', 9, 3_600_001, 1.5, null];
  for (const value of invalid) {
    assert.throws(
      () => resolveWorkbenchDownloadApprovalDeliveryInterval(value, configured),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'workbenchDownloadApprovalDeliveryIntervalMs' &&
        /must be an integer between 10 and 3600000/.test(error.message),
    );
  }
  assert.throws(
    () => resolveWorkbenchDownloadApprovalDeliveryInterval(50, null),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'workbenchDownloadApprovalDeliveryIntervalMs' &&
      /requires workbenchDownloadApproval\.notify/.test(error.message),
  );
  assert.throws(
    () => resolveWorkbenchDownloadApprovalDeliveryInterval(50, plain),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'workbenchDownloadApprovalDeliveryIntervalMs' &&
      /requires workbenchDownloadApproval\.notify/.test(error.message),
  );
});

test('outbox delivers notification payloads with delivery headers and persists them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-outbox-deliver-'));
  const receiver = await startReceiver((_request, respond) => respond(204, ''));
  const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE);
  const outbox = new WorkbenchDownloadApprovalOutbox({
    filePath,
    settings: notifySettings({ url: receiver.url, token: 'notify-secret' }),
    newId: idGenerator(),
  });
  try {
    const source = approval({
      decisions: [{ actor: 'bob@ops', decision: 'approve', reason: 'checked', at: 1_200 }],
    });
    const [first] = outbox.enqueue(source, 'requested', 'alice@ops', null, 1_000);
    assert.equal(first?.targetId, 'default');
    assert.deepEqual(
      outbox.list(ALL_QUERY).notifications.map((entry) => entry.deliveryId),
      [first!.deliveryId],
    );
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'pending' }).total, 1);
    assert.equal(outbox.list({ ...ALL_QUERY, approvalId: source.approvalId }).total, 1);
    assert.equal(outbox.list({ ...ALL_QUERY, event: 'approved' }).total, 0);
    assert.equal(outbox.list({ ...ALL_QUERY, kind: source.kind }).total, 1);
    assert.equal(outbox.list({ ...ALL_QUERY, kind: 'transcript-export' }).total, 0);
    const pastEnd = filterWorkbenchDownloadApprovalNotifications(
      outbox.list(ALL_QUERY).notifications,
      { ...ALL_QUERY, limit: 1, offset: 5 },
    );
    assert.equal(pastEnd.total, 1);
    assert.deepEqual(pastEnd.notifications, []);
    await outbox.flush();
    assert.equal(receiver.requests.length, 1);
    const request = receiver.requests[0]!;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/approvals');
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(request.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER], first.deliveryId);
    assert.equal(request.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER], 'requested');
    assert.equal(request.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER], 'default');
    assert.equal(request.headers['authorization'], 'Bearer notify-secret');
    assert.deepEqual(
      JSON.parse(request.body),
      buildWorkbenchDownloadApprovalNotification(source, 'requested', 'alice@ops', null, 1_000),
    );
    const delivered = outbox.list(ALL_QUERY).notifications[0]!;
    assert.equal(delivered.state, 'delivered');
    assert.equal(delivered.attempts, 1);
    assert.equal(delivered.lastStatusCode, 204);
    assert.notEqual(delivered.deliveredAt, null);
    assert.equal(delivered.nextAttemptAt, null);
    assert.equal(delivered.lastError, null);
    assert.equal(delivered.lastAttemptAt, delivered.deliveredAt);
    assert.equal(delivered.targetId, 'default');

    const [second] = outbox.enqueue(
      approval({ state: 'approved', decidedBy: 'bob@ops', decidedAt: 1_500, reason: 'ok' }),
      'approved',
      'bob@ops',
      'ok',
      1_500,
    );
    assert.notEqual(second?.deliveryId, first?.deliveryId);
    await outbox.flush();
    assert.equal(receiver.requests.length, 2);
    assert.equal(receiver.requests[1]?.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER], 'approved');
    const newest = outbox.list(ALL_QUERY);
    assert.deepEqual(
      newest.notifications.map((entry) => entry.deliveryId),
      [second!.deliveryId, first!.deliveryId],
    );
    assert.equal(newest.total, 2);
    const paged = outbox.list({ ...ALL_QUERY, limit: 1, offset: 1 });
    assert.deepEqual(
      paged.notifications.map((entry) => entry.deliveryId),
      [first!.deliveryId],
    );

    const restoredDocument = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      entries: Array<{ deliveryId: string; state: string }>;
    };
    assert.equal(restoredDocument.schema, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA);
    assert.equal(restoredDocument.entries.length, 2);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const restored = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings: notifySettings({ url: receiver.url, token: 'notify-secret' }),
      newId: idGenerator(),
    });
    assert.equal(restored.list(ALL_QUERY).notifications[0]?.deliveryId, second!.deliveryId);
    assert.equal(restored.list(ALL_QUERY).notifications[0]?.state, 'delivered');
  } finally {
    await receiver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox retries failed deliveries with backoff and dead-letters then replays them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-outbox-retry-'));
  const script: Array<[number, string]> = [
    [503, 'busy'],
    [500, ''],
    [204, ''],
  ];
  const receiver = await startReceiver((_request, respond) => {
    const [code, text] = script.shift() ?? [204, ''];
    respond(code, text);
  });
  let now = 1_000;
  const outbox = new WorkbenchDownloadApprovalOutbox({
    filePath: join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE),
    settings: notifySettings({ url: receiver.url, maxAttempts: 3, baseDelayMs: 100 }),
    now: () => now,
    newId: idGenerator(),
  });
  try {
    const source = approval();
    outbox.enqueue(source, 'requested', 'alice@ops', null, 1_000);
    await outbox.flush();
    assert.equal(receiver.requests.length, 1);
    let entry = outbox.list(ALL_QUERY).notifications[0]!;
    assert.equal(entry.state, 'pending');
    assert.equal(entry.attempts, 1);
    assert.equal(entry.lastStatusCode, 503);
    assert.equal(entry.lastError, 'webhook responded 503: busy');
    assert.equal(entry.nextAttemptAt, 1_100);
    assert.equal(entry.lastAttemptAt, 1_000);
    assert.equal(entry.deliveredAt, null);

    await outbox.flush();
    assert.equal(receiver.requests.length, 1);
    now = 1_099;
    await outbox.flush();
    assert.equal(receiver.requests.length, 1);
    now = 1_100;
    await outbox.flush();
    assert.equal(receiver.requests.length, 2);
    entry = outbox.list(ALL_QUERY).notifications[0]!;
    assert.equal(entry.attempts, 2);
    assert.equal(entry.lastStatusCode, 500);
    assert.equal(entry.lastError, 'webhook responded 500');
    assert.equal(entry.nextAttemptAt, 1_300);
    now = 1_300;
    await outbox.flush();
    assert.equal(receiver.requests.length, 3);
    entry = outbox.list(ALL_QUERY).notifications[0]!;
    assert.equal(entry.state, 'delivered');
    assert.equal(entry.attempts, 3);
    assert.equal(entry.lastStatusCode, 204);
    assert.equal(entry.deliveredAt, 1_300);
    assert.equal(entry.lastError, null);

    script.push(
      [502, 'downstream down'],
      [502, 'downstream down'],
      [502, 'downstream down'],
      [200, 'ok'],
    );
    const [doomed] = outbox.enqueue(
      approval({ approvalId: 'dlv-ffffffffffffffff' }),
      'approved',
      'bob@ops',
      'ok',
      2_000,
    );
    now = 2_000;
    await outbox.flush();
    now = 2_100;
    await outbox.flush();
    now = 2_300;
    await outbox.flush();
    const dead = outbox
      .list({ ...ALL_QUERY, approvalId: 'dlv-ffffffffffffffff' })
      .notifications[0]!;
    assert.equal(dead.state, 'dead');
    assert.equal(dead.attempts, 3);
    assert.equal(dead.maxAttempts, 3);
    assert.equal(dead.nextAttemptAt, null);
    assert.equal(dead.deliveredAt, null);
    assert.equal(dead.lastStatusCode, 502);
    assert.equal(dead.lastError, 'webhook responded 502: downstream down');
    assert.equal(outbox.replay(doomed!.deliveryId)?.state, 'pending');
    const replayed = outbox.list({ ...ALL_QUERY, state: 'pending' }).notifications[0]!;
    assert.equal(replayed.deliveryId, doomed!.deliveryId);
    assert.equal(replayed.attempts, 0);
    assert.equal(replayed.nextAttemptAt, 2_300);
    assert.equal(replayed.lastAttemptAt, null);
    assert.equal(replayed.lastStatusCode, null);
    assert.equal(replayed.lastError, null);
    now = 2_300;
    await outbox.flush();
    const recovered = outbox
      .list({ ...ALL_QUERY, approvalId: 'dlv-ffffffffffffffff' })
      .notifications[0]!;
    assert.equal(recovered.state, 'delivered');
    assert.equal(recovered.attempts, 1);
    expectNovaError(
      () => outbox.replay(doomed!.deliveryId),
      'E_VIEW_BAD_INPUT',
      422,
      /is delivered; only dead deliveries can be replayed/,
    );
    assert.equal(outbox.replay('dln-ffffffffffffffff'), null);
    const persistedDead = JSON.parse(
      readFileSync(join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE), 'utf8'),
    ) as { entries: Array<{ deliveryId: string; state: string }> };
    assert.equal(
      persistedDead.entries.find((item) => item.deliveryId === doomed!.deliveryId)?.state,
      'delivered',
    );
  } finally {
    await receiver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox records network failures, timeouts, serializes flushes and survives eviction races', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-outbox-fail-'));
  try {
    const failingFetch: typeof fetch = () => {
      throw new Error('socket closed');
    };
    let failingNow = 1_000;
    const outbox = new WorkbenchDownloadApprovalOutbox({
      settings: notifySettings({ url: 'http://127.0.0.1:1/hook', maxAttempts: 2, baseDelayMs: 100 }),
      now: () => failingNow,
      newId: idGenerator(),
      fetch: failingFetch,
    });
    outbox.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
    await outbox.flush();
    let entry = outbox.list(ALL_QUERY).notifications[0]!;
    assert.equal(entry.state, 'pending');
    assert.equal(entry.lastError, 'webhook delivery failed: socket closed');
    assert.equal(entry.lastStatusCode, null);
    failingNow = 1_100;
    await outbox.flush();
    entry = outbox.list(ALL_QUERY).notifications[0]!;
    assert.equal(entry.state, 'dead');
    assert.equal(entry.attempts, 2);

    const stringThrowingFetch: typeof fetch = (() => {
      throw 'plain failure';
    }) as unknown as typeof fetch;
    const stringOutbox = new WorkbenchDownloadApprovalOutbox({
      settings: notifySettings({ url: 'http://127.0.0.1:1/hook' }),
      newId: idGenerator(),
      fetch: stringThrowingFetch,
    });
    stringOutbox.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
    await stringOutbox.flush();
    assert.equal(
      stringOutbox.list(ALL_QUERY).notifications[0]?.lastError,
      'webhook delivery failed: plain failure',
    );

    const hanging = await startReceiver(() => {
      // Never respond so the client timeout aborts the attempt.
    });
    try {
      const timeoutOutbox = new WorkbenchDownloadApprovalOutbox({
        settings: notifySettings({
          url: hanging.url,
          timeoutMs: 100,
          maxAttempts: 2,
          baseDelayMs: 10,
        }),
        newId: idGenerator(),
      });
      timeoutOutbox.enqueue(approval(), 'requested', 'alice@ops', null, Date.now());
      await timeoutOutbox.flush();
      const timedOut = timeoutOutbox.list(ALL_QUERY).notifications[0]!;
      assert.equal(timedOut.state, 'pending');
      assert.equal(timedOut.lastStatusCode, null);
      assert.match(String(timedOut.lastError), /webhook delivery failed: /);
    } finally {
      await hanging.close();
    }

    const firstSeen = deferred();
    const release = deferred();
    const receiver = await startReceiver(async (_request, respond) => {
      firstSeen.resolve();
      await release.promise;
      respond(204, '');
    });
    try {
      const concurrent = new WorkbenchDownloadApprovalOutbox({
        settings: notifySettings({ url: receiver.url }),
        newId: idGenerator(),
      });
      concurrent.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
      const flushes = Promise.all([concurrent.flush(), concurrent.flush()]);
      await firstSeen.promise;
      release.resolve();
      await flushes;
      assert.equal(receiver.requests.length, 1);
      const delivered = concurrent.list(ALL_QUERY).notifications[0]!;
      assert.equal(delivered.state, 'delivered');
      assert.equal(delivered.attempts, 1);

      const slowSeen = deferred();
      const slowRelease = deferred();
      let first = true;
      const slowReceiver = await startReceiver(async (_request, respond) => {
        if (first) {
          first = false;
          slowSeen.resolve();
          await slowRelease.promise;
        }
        respond(204, '');
      });
      try {
        let racingNow = 1_000;
        const racing = new WorkbenchDownloadApprovalOutbox({
          settings: notifySettings({ url: slowReceiver.url }),
          maxEntries: 1,
          now: () => racingNow,
          newId: idGenerator(),
        });
        const [dropped] = racing.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
        const flushing = racing.flush();
        await slowSeen.promise;
        const [replacement] = racing.enqueue(
          approval({ approvalId: 'dlv-ffffffffffffffff' }),
          'approved',
          'bob@ops',
          'ok',
          1_100,
        );
        assert.notEqual(dropped?.deliveryId, replacement?.deliveryId);
        slowRelease.resolve();
        await flushing;
        const retained = racing.list(ALL_QUERY);
        assert.equal(retained.total, 1);
        assert.equal(retained.notifications[0]?.deliveryId, replacement?.deliveryId);
        assert.equal(retained.notifications[0]?.state, 'pending');
        racingNow = 1_100;
        await racing.flush();
        assert.equal(slowReceiver.requests.length, 2);
        assert.equal(racing.list(ALL_QUERY).notifications[0]?.state, 'delivered');
      } finally {
        await slowReceiver.close();
      }
    } finally {
      await receiver.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox validates generators, bounds, corrupt documents and failed writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-outbox-restore-'));
  try {
    assert.throws(
      () => new WorkbenchDownloadApprovalOutbox({ settings: notifySettings(), maxEntries: 0 }),
      /maxEntries must be an integer between 1 and 128/,
    );
    assert.throws(
      () => new WorkbenchDownloadApprovalOutbox({ settings: notifySettings(), maxEntries: 129 }),
      /maxEntries must be an integer between 1 and 128/,
    );
    assert.throws(
      () => new WorkbenchDownloadApprovalOutbox({ settings: notifySettings(), maxEntries: 1.5 }),
      /maxEntries must be an integer between 1 and 128/,
    );
    const malformed = new WorkbenchDownloadApprovalOutbox({
      settings: notifySettings(),
      newId: () => 'dln-not-hex',
    });
    assert.throws(
      () => malformed.enqueue(approval(), 'requested', 'alice@ops', null, 1_000),
      /returned a malformed identifier/,
    );
    const exhausted = new WorkbenchDownloadApprovalOutbox({
      settings: notifySettings(),
      newId: () => 'dln-0123456789abcdef',
    });
    exhausted.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
    assert.throws(
      () => exhausted.enqueue(approval(), 'requested', 'alice@ops', null, 1_001),
      /exhausted unique identifiers/,
    );

    const validFile = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE);
    writeFileSync(validFile, '{not json', 'utf8');
    const fromBrokenJson = new WorkbenchDownloadApprovalOutbox({
      filePath: validFile,
      settings: notifySettings(),
    });
    assert.equal(fromBrokenJson.list(ALL_QUERY).total, 0);
    rmSync(validFile);

    const seed = new WorkbenchDownloadApprovalOutbox({
      filePath: validFile,
      settings: notifySettings({ maxAttempts: 2 }),
      now: () => 1_000,
      newId: idGenerator(),
    });
    seed.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
    const pendingEntry = (
      JSON.parse(readFileSync(validFile, 'utf8')) as { entries: Array<Record<string, unknown>> }
    ).entries[0]!;

    const receiptFixture = {
      deliveryId: 'dln-0123456789abcdef',
      status: 'acknowledged',
      actor: 'ops-bot',
      note: 'seen',
      receivedAt: '2026-01-01T00:00:00.000Z',
    };
    const {
      targetId: _legacyTarget,
      receipt: _legacyReceipt,
      ...v1Entry
    } = pendingEntry as Record<string, unknown>;
    const { receipt: _missingReceipt, ...v4EntryWithoutReceipt } = pendingEntry as Record<
      string,
      unknown
    >;
    const deliveredEntry = {
      ...pendingEntry,
      state: 'delivered',
      attempts: 1,
      nextAttemptAt: null,
      deliveredAt: 1_000,
      lastAttemptAt: 1_000,
      lastStatusCode: 200,
      receipt: receiptFixture,
    };
    const invalidDocuments: unknown[] = [
      null,
      [],
      { schema: 2, entries: undefined },
      { schema: 2, entries: [], extra: true },
      { schema: 5, entries: [] },
      { schema: 2, entries: 'nope' },
      { schema: 2, entries: Array.from({ length: 129 }, () => v4EntryWithoutReceipt) },
      { schema: 2, entries: [v4EntryWithoutReceipt, v4EntryWithoutReceipt] },
      { schema: 2, entries: [null] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, extra: true }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, deliveryId: 'bad' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, approvalId: 'bad' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, kind: 'bad-kind' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, event: 'expired' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, state: 'suppressed' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, maxAttempts: 0 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, maxAttempts: 11 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, attempts: 3 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, attempts: -1 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, createdAt: -1 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, nextAttemptAt: -1 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, lastAttemptAt: 1.5 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, deliveredAt: 'soon' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, lastStatusCode: 99 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, lastStatusCode: 600 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, lastError: 5 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, lastError: '' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, lastError: 'x'.repeat(513) }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, body: 5 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, body: '' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, body: 'x'.repeat(16_385) }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, nextAttemptAt: null }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, deliveredAt: 1_000 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, attempts: 2 }] },
      {
        schema: 2,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'delivered',
            attempts: 1,
            nextAttemptAt: 1_000,
            deliveredAt: 1_000,
          },
        ],
      },
      {
        schema: 2,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'delivered',
            attempts: 1,
            nextAttemptAt: null,
            deliveredAt: null,
          },
        ],
      },
      {
        schema: 2,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'delivered',
            attempts: 0,
            nextAttemptAt: null,
            deliveredAt: 1_000,
          },
        ],
      },
      {
        schema: 2,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'dead',
            attempts: 2,
            nextAttemptAt: 1_000,
            deliveredAt: null,
          },
        ],
      },
      {
        schema: 2,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'dead',
            attempts: 2,
            nextAttemptAt: null,
            deliveredAt: 1_000,
          },
        ],
      },
      {
        schema: 2,
        entries: [
          { ...v4EntryWithoutReceipt, state: 'dead', attempts: 1, nextAttemptAt: null, deliveredAt: null },
        ],
      },
      {
        schema: 3,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'cancelled',
            attempts: 1,
            nextAttemptAt: 1_000,
            lastAttemptAt: 1_000,
          },
        ],
      },
      {
        schema: 3,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'cancelled',
            attempts: 1,
            nextAttemptAt: null,
            deliveredAt: 1_000,
            lastAttemptAt: 1_000,
          },
        ],
      },
      {
        schema: 3,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'cancelled',
            attempts: 2,
            nextAttemptAt: null,
            lastAttemptAt: 1_000,
          },
        ],
      },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, targetId: 'Ops' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, targetId: '' }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, targetId: 5 }] },
      { schema: 2, entries: [{ ...v4EntryWithoutReceipt, targetId: undefined }] },
      { schema: 4, entries: [v4EntryWithoutReceipt] },
      {
        schema: 4,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            receipt: { ...receiptFixture, deliveryId: String(v4EntryWithoutReceipt['deliveryId']) },
          },
        ],
      },
      { schema: 4, entries: [{ ...deliveredEntry, receipt: 'nope' }] },
      { schema: 4, entries: [{ ...deliveredEntry, receipt: { ...receiptFixture, extra: 1 } }] },
      { schema: 4, entries: [{ ...deliveredEntry, receipt: { ...receiptFixture, receivedAt: 5 } }] },
      {
        schema: 4,
        entries: [
          {
            ...deliveredEntry,
            receipt: { ...receiptFixture, deliveryId: 'dln-00000000000000ff' },
          },
        ],
      },
    ];
    for (const document of invalidDocuments) {
      writeFileSync(validFile, `${JSON.stringify(document)}\n`, 'utf8');
      const restored = new WorkbenchDownloadApprovalOutbox({
        filePath: validFile,
        settings: notifySettings(),
      });
      assert.equal(restored.list(ALL_QUERY).total, 0, JSON.stringify(document).slice(0, 120));
    }

    writeFileSync(
      validFile,
      `${JSON.stringify({
        schema: 2,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'delivered',
            attempts: 1,
            nextAttemptAt: null,
            deliveredAt: 1_000,
            lastAttemptAt: 1_000,
            lastStatusCode: 200,
          },
        ],
      })}\n`,
      'utf8',
    );
    const restoredDelivered = new WorkbenchDownloadApprovalOutbox({
      filePath: validFile,
      settings: notifySettings(),
    });
    assert.equal(restoredDelivered.list(ALL_QUERY).notifications[0]?.state, 'delivered');

    writeFileSync(
      validFile,
      `${JSON.stringify({
        schema: 3,
        entries: [
          {
            ...v4EntryWithoutReceipt,
            state: 'cancelled',
            attempts: 1,
            nextAttemptAt: null,
            lastAttemptAt: 1_000,
            lastStatusCode: 500,
            lastError: 'previous attempt failed',
          },
        ],
      })}\n`,
      'utf8',
    );
    const restoredCancelled = new WorkbenchDownloadApprovalOutbox({
      filePath: validFile,
      settings: notifySettings(),
    });
    assert.equal(restoredCancelled.list(ALL_QUERY).notifications[0]?.state, 'cancelled');
    assert.equal(restoredCancelled.list(ALL_QUERY).notifications[0]?.attempts, 1);
    assert.equal(restoredCancelled.list(ALL_QUERY).notifications[0]?.nextAttemptAt, null);
    assert.equal(restoredCancelled.list(ALL_QUERY).notifications[0]?.lastError, 'previous attempt failed');

    const legacyEntry = v1Entry;
    writeFileSync(
      validFile,
      `${JSON.stringify({
        schema: 1,
        entries: [
          {
            ...legacyEntry,
            state: 'delivered',
            attempts: 1,
            nextAttemptAt: null,
            deliveredAt: 1_000,
            lastAttemptAt: 1_000,
            lastStatusCode: 200,
          },
        ],
      })}\n`,
      'utf8',
    );
    const restoredLegacy = new WorkbenchDownloadApprovalOutbox({
      filePath: validFile,
      settings: notifySettings(),
    });
    assert.equal(restoredLegacy.list(ALL_QUERY).notifications[0]?.state, 'delivered');
    assert.equal(restoredLegacy.list(ALL_QUERY).notifications[0]?.targetId, 'default');

    writeFileSync(
      validFile,
      `${JSON.stringify({ schema: 1, entries: [{ ...pendingEntry }] })}\n`,
      'utf8',
    );
    const legacyWithTarget = new WorkbenchDownloadApprovalOutbox({
      filePath: validFile,
      settings: notifySettings(),
    });
    assert.equal(legacyWithTarget.list(ALL_QUERY).total, 0);

    const blockedRoot = join(dir, 'blocked');
    writeFileSync(blockedRoot, 'not a directory', 'utf8');
    const blocked = new WorkbenchDownloadApprovalOutbox({
      filePath: join(blockedRoot, 'outbox.json'),
      settings: notifySettings(),
    });
    blocked.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
    assert.equal(blocked.list(ALL_QUERY).total, 1);

    const directoryAtPath = join(dir, 'directory-outbox');
    mkdirSync(directoryAtPath);
    const directoryTarget = new WorkbenchDownloadApprovalOutbox({
      filePath: directoryAtPath,
      settings: notifySettings(),
    });
    directoryTarget.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
    assert.equal(directoryTarget.list(ALL_QUERY).total, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox fans notifications out to subscribed targets and retires deliveries for removed targets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-outbox-fanout-'));
  let securityCalls = 0;
  const approverReceiver = await startReceiver((_request, respond) => respond(204, ''));
  const securityReceiver = await startReceiver((_request, respond) => {
    securityCalls += 1;
    respond(securityCalls === 1 ? 500 : 202, '');
  });
  const settings: WorkbenchDownloadApprovalNotifySettings = Object.freeze({
    targets: Object.freeze([
      targetSettings({
        id: 'approvers',
        url: approverReceiver.url,
        token: 'approver-token',
        maxAttempts: 2,
        baseDelayMs: 10,
        kinds: ['overview-history-export'],
      }),
      targetSettings({
        id: 'security-team',
        url: securityReceiver.url,
        token: null,
        maxAttempts: 3,
        baseDelayMs: 25,
        events: ['requested', 'withdrawn'],
        kinds: ['overview-history-export'],
      }),
    ]),
  });
  let now = 1_000;
  try {
    const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE);
    const outbox = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings,
      now: () => now,
      newId: idGenerator(),
    });
    assert.deepEqual(outbox.list(ALL_QUERY).targets, ['approvers', 'security-team']);
    const source = approval();
    const created = outbox.enqueue(source, 'requested', 'alice@ops', null, 1_000);
    assert.equal(created.length, 2);
    assert.deepEqual(
      created.map((entry) => entry.targetId),
      ['approvers', 'security-team'],
    );
    assert.deepEqual(
      created.map((entry) => entry.maxAttempts),
      [2, 3],
    );
    assert.notEqual(created[0]!.deliveryId, created[1]!.deliveryId);
    assert.equal(outbox.list({ ...ALL_QUERY, target: 'security-team' }).total, 1);
    assert.equal(outbox.list({ ...ALL_QUERY, target: 'approvers' }).total, 1);

    const approved = outbox.enqueue(
      approval({ state: 'approved' }),
      'approved',
      'bob@ops',
      'ok',
      1_100,
    );
    assert.equal(approved.length, 1);
    assert.equal(approved[0]!.targetId, 'approvers');

    const filteredOut = outbox.enqueue(
      approval({ kind: 'transcript-export' }),
      'approved',
      'bob@ops',
      'ok',
      1_200,
    );
    assert.deepEqual(filteredOut, []);
    assert.equal(outbox.list(ALL_QUERY).total, 3);

    now = 1_200;
    await outbox.flush();
    assert.equal(approverReceiver.requests.length, 2);
    assert.equal(securityReceiver.requests.length, 1);
    assert.equal(
      approverReceiver.requests[0]?.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER],
      'approvers',
    );
    assert.equal(approverReceiver.requests[0]?.headers['authorization'], 'Bearer approver-token');
    assert.equal(
      securityReceiver.requests[0]?.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER],
      'security-team',
    );
    assert.equal(securityReceiver.requests[0]?.headers['authorization'], undefined);
    const retrying = outbox
      .list({ ...ALL_QUERY, target: 'security-team' })
      .notifications.find((entry) => entry.state === 'pending');
    assert.ok(retrying !== undefined);
    assert.equal(retrying.attempts, 1);
    assert.equal(retrying.lastStatusCode, 500);
    assert.equal(retrying.nextAttemptAt, 1_225);
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'delivered' }).total, 2);

    now = 1_225;
    await outbox.flush();
    assert.equal(securityReceiver.requests.length, 2);
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'delivered' }).total, 3);

    now = 2_000;
    const withdrawal = outbox.enqueue(
      approval({ state: 'withdrawn' }),
      'withdrawn',
      'alice@ops',
      null,
      2_000,
    );
    assert.equal(withdrawal.length, 2);
    const remaining: WorkbenchDownloadApprovalNotifySettings = Object.freeze({
      targets: Object.freeze([settings.targets[0]!]),
    });
    const narrowed = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings: remaining,
      now: () => now,
      newId: idGenerator(),
    });
    assert.deepEqual(narrowed.list(ALL_QUERY).targets, ['approvers']);
    await narrowed.flush();
    assert.equal(approverReceiver.requests.length, 3);
    assert.equal(securityReceiver.requests.length, 2);
    const retired = narrowed
      .list({ ...ALL_QUERY, state: 'dead' })
      .notifications.find((entry) => entry.targetId === 'security-team');
    assert.ok(retired !== undefined);
    assert.equal(retired.attempts, 3);
    assert.equal(retired.maxAttempts, 3);
    assert.equal(retired.nextAttemptAt, null);
    assert.equal(retired.lastStatusCode, null);
    assert.equal(retired.lastError, 'notification target "security-team" is not configured');
    assert.equal(narrowed.replay(retired.deliveryId)?.state, 'pending');
    await narrowed.flush();
    const retiredAgain = narrowed
      .list({ ...ALL_QUERY, approvalId: withdrawal[0]!.approvalId, target: 'security-team' })
      .notifications.find((entry) => entry.state === 'dead');
    assert.ok(retiredAgain !== undefined);
    assert.equal(retiredAgain.attempts, 3);
    assert.equal(narrowed.list({ ...ALL_QUERY, target: 'security-team' }).total, 2);
  } finally {
    await approverReceiver.close();
    await securityReceiver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox rejects identifier exhaustion across a single multi-target fan-out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-outbox-fanout-ids-'));
  try {
    const settings: WorkbenchDownloadApprovalNotifySettings = Object.freeze({
      targets: Object.freeze([
        targetSettings({ id: 'first', url: 'http://127.0.0.1:1/first' }),
        targetSettings({ id: 'second', url: 'http://127.0.0.1:1/second' }),
      ]),
    });
    const outbox = new WorkbenchDownloadApprovalOutbox({
      settings,
      newId: () => 'dln-0123456789abcdef',
    });
    assert.throws(
      () => outbox.enqueue(approval(), 'requested', 'alice@ops', null, 1_000),
      /exhausted unique identifiers/,
    );
    assert.equal(outbox.list(ALL_QUERY).total, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox signs notification deliveries with HMAC-SHA256 and co-signs rotated secrets until expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-outbox-sign-'));
  let now = 1_000;
  let signedCalls = 0;
  const signedReceiver = await startReceiver((_request, respond) => {
    signedCalls += 1;
    respond(signedCalls === 1 ? 500 : 204, '');
  });
  const unsignedReceiver = await startReceiver((_request, respond) => respond(204, ''));
  const settings: WorkbenchDownloadApprovalNotifySettings = Object.freeze({
    targets: Object.freeze([
      targetSettings({
        id: 'signed',
        url: signedReceiver.url,
        token: 'signed-token',
        secret: 'current-secret',
        previousSecret: 'previous-secret',
        previousSecretExpiresAt: 2_000,
        maxAttempts: 2,
        baseDelayMs: 10,
      }),
      targetSettings({ id: 'unsigned', url: unsignedReceiver.url }),
    ]),
  });
  const signature = (secret: string, timestamp: string, deliveryId: string, event: string, body: string): string =>
    `sha256=${createHmac('sha256', secret)
      .update(['notification.v1', timestamp, deliveryId, event, body].join('\n'))
      .digest('hex')}`;
  try {
    const outbox = new WorkbenchDownloadApprovalOutbox({
      settings,
      now: () => now,
      newId: idGenerator(),
    });
    const created = outbox.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
    assert.equal(created.length, 2);
    const signedDeliveryId = created[0]!.deliveryId;
    await outbox.flush();
    assert.equal(signedReceiver.requests.length, 1);
    assert.equal(unsignedReceiver.requests.length, 1);
    const first = signedReceiver.requests[0]!;
    assert.equal(
      first.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER],
      '1000',
    );
    assert.equal(
      first.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER],
      signature('current-secret', '1000', signedDeliveryId, 'requested', first.body),
    );
    assert.equal(
      first.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER],
      signature('previous-secret', '1000', signedDeliveryId, 'requested', first.body),
    );
    const firstTimestamp = parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(
      first.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER],
      now,
    );
    assert.equal(firstTimestamp, 1_000);
    assert.equal(
      verifyWorkbenchDownloadApprovalNotificationSignature(
        'current-secret',
        { deliveryId: signedDeliveryId, event: 'requested', body: first.body },
        firstTimestamp,
        first.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER]!,
      ),
      true,
    );
    assert.equal(
      verifyWorkbenchDownloadApprovalNotificationSignature(
        'current-secret',
        { deliveryId: signedDeliveryId, event: 'approved', body: first.body },
        firstTimestamp,
        first.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER]!,
      ),
      false,
    );
    assert.equal(first.headers['authorization'], 'Bearer signed-token');
    const unsigned = unsignedReceiver.requests[0]!;
    assert.equal(
      unsigned.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER],
      undefined,
    );
    assert.equal(
      unsigned.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER],
      undefined,
    );
    assert.equal(
      unsigned.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER],
      undefined,
    );
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'pending' }).total, 1);

    now = 1_010;
    await outbox.flush();
    assert.equal(signedReceiver.requests.length, 2);
    const retried = signedReceiver.requests[1]!;
    assert.equal(retried.body, first.body);
    assert.equal(
      retried.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER],
      '1010',
    );
    assert.equal(
      retried.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER],
      signature('current-secret', '1010', signedDeliveryId, 'requested', retried.body),
    );
    assert.equal(
      retried.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER],
      signature('previous-secret', '1010', signedDeliveryId, 'requested', retried.body),
    );
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'delivered' }).total, 2);

    now = 2_000;
    const second = outbox.enqueue(approval({ state: 'approved' }), 'approved', 'bob@ops', 'ok', 2_000);
    assert.equal(second.length, 2);
    await outbox.flush();
    assert.equal(signedReceiver.requests.length, 3);
    const expired = signedReceiver.requests[2]!;
    assert.equal(
      expired.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER],
      '2000',
    );
    assert.equal(
      expired.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER],
      signature(
        'current-secret',
        '2000',
        second[0]!.deliveryId,
        'approved',
        expired.body,
      ),
    );
    assert.equal(
      expired.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER],
      undefined,
    );
    assert.equal(unsignedReceiver.requests.length, 2);
  } finally {
    await signedReceiver.close();
    await unsignedReceiver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox cancels pending deliveries, replays dead deliveries in bulk per target and purges terminal entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-outbox-admin-'));
  const approverReceiver = await startReceiver((_request, respond) => respond(500, 'down'));
  let securityStatus = 500;
  const securityReceiver = await startReceiver((_request, respond) =>
    respond(securityStatus, securityStatus === 204 ? '' : 'busy'),
  );
  const settings: WorkbenchDownloadApprovalNotifySettings = Object.freeze({
    targets: Object.freeze([
      targetSettings({
        id: 'approvers',
        url: approverReceiver.url,
        maxAttempts: 1,
        baseDelayMs: 10,
      }),
      targetSettings({
        id: 'security-team',
        url: securityReceiver.url,
        maxAttempts: 2,
        baseDelayMs: 10,
      }),
    ]),
  });
  let now = 1_000;
  try {
    const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE);
    const outbox = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings,
      now: () => now,
      newId: idGenerator(),
    });
    const created = outbox.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
    assert.equal(created.length, 2);
    assert.deepEqual(outbox.list(ALL_QUERY).summaries, [
      { targetId: 'approvers', total: 1, pending: 1, delivered: 0, dead: 0, cancelled: 0 },
      { targetId: 'security-team', total: 1, pending: 1, delivered: 0, dead: 0, cancelled: 0 },
    ]);

    const cancelled = outbox.cancel(created[0]!.deliveryId);
    assert.ok(cancelled !== null);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.attempts, 0);
    assert.equal(cancelled.nextAttemptAt, null);
    assert.equal(cancelled.deliveredAt, null);
    assert.equal(cancelled.lastError, null);
    assert.throws(
      () => outbox.cancel(created[0]!.deliveryId),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VIEW_BAD_INPUT' &&
        error.status === 422 &&
        /is cancelled; only pending deliveries can be cancelled/.test(error.detail ?? ''),
    );
    assert.equal(outbox.cancel('dln-ffffffffffffffff'), null);
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'cancelled' }).total, 1);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      entries: Array<{ deliveryId: string; state: string }>;
    };
    assert.equal(stored.schema, 4);
    assert.equal(stored.entries[0]?.state, 'cancelled');
    const restored = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings,
      now: () => now,
    });
    assert.equal(restored.list({ ...ALL_QUERY, state: 'cancelled' }).total, 1);

    // Scoped purge keeps a pending entry of the scoped target and terminal
    // entries of every other target.
    assert.equal(outbox.purge('security-team'), 0);
    assert.equal(outbox.list(ALL_QUERY).total, 2);

    now = 1_000;
    await outbox.flush();
    assert.equal(approverReceiver.requests.length, 0);
    assert.equal(securityReceiver.requests.length, 1);
    const pendingSecurity = outbox
      .list({ ...ALL_QUERY, state: 'pending' })
      .notifications.find((entry) => entry.targetId === 'security-team');
    assert.ok(pendingSecurity !== undefined);
    assert.equal(pendingSecurity.attempts, 1);
    assert.equal(pendingSecurity.nextAttemptAt, 1_010);

    now = 1_010;
    await outbox.flush();
    assert.equal(securityReceiver.requests.length, 2);
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'dead' }).total, 1);

    assert.equal(outbox.replayDead('approvers'), 0);
    assert.equal(outbox.replayDead('security-team'), 1);
    const replayed = outbox
      .list({ ...ALL_QUERY, state: 'pending' })
      .notifications.find((entry) => entry.targetId === 'security-team');
    assert.ok(replayed !== undefined);
    assert.equal(replayed.attempts, 0);
    assert.equal(replayed.nextAttemptAt, 1_010);
    assert.equal(replayed.lastAttemptAt, null);
    assert.equal(replayed.lastError, null);
    assert.equal(replayed.lastStatusCode, null);

    securityStatus = 204;
    await outbox.flush();
    assert.equal(securityReceiver.requests.length, 3);
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'delivered' }).total, 1);
    assert.throws(
      () => outbox.cancel(replayed.deliveryId),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VIEW_BAD_INPUT' &&
        /is delivered; only pending deliveries can be cancelled/.test(error.detail ?? ''),
    );

    now = 2_000;
    const second = outbox.enqueue(
      approval({ state: 'approved' }),
      'approved',
      'bob@ops',
      'ok',
      2_000,
    );
    assert.equal(second.length, 2);
    await outbox.flush();
    assert.equal(approverReceiver.requests.length, 1);
    assert.equal(securityReceiver.requests.length, 4);
    assert.equal(outbox.list(ALL_QUERY).total, 4);
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'dead' }).total, 1);

    assert.equal(outbox.replayDead('security-team'), 0);
    assert.equal(outbox.replayDead(null), 1);
    await outbox.flush();
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'dead' }).total, 1);
    assert.equal(outbox.replayDead('approvers'), 1);
    await outbox.flush();
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'dead' }).total, 1);

    assert.deepEqual(outbox.list(ALL_QUERY).summaries, [
      { targetId: 'approvers', total: 2, pending: 0, delivered: 0, dead: 1, cancelled: 1 },
      { targetId: 'security-team', total: 2, pending: 0, delivered: 2, dead: 0, cancelled: 0 },
    ]);
    assert.equal(outbox.purge('approvers'), 2);
    assert.equal(outbox.list(ALL_QUERY).total, 2);
    assert.equal(outbox.purge(null), 2);
    assert.equal(outbox.list(ALL_QUERY).total, 0);
    assert.equal(outbox.purge('approvers'), 0);
    const finalRestored = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings,
      now: () => now,
    });
    assert.equal(finalRestored.list(ALL_QUERY).total, 0);
  } finally {
    await approverReceiver.close();
    await securityReceiver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox discards the outcome of an attempt cancelled while in flight', async () => {
  let outbox: WorkbenchDownloadApprovalOutbox | null = null;
  const fetchStub = (async () => {
    outbox!.cancel('dln-0000000000000001');
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const outboxInstance = new WorkbenchDownloadApprovalOutbox({
    settings: notifySettings({ url: 'http://127.0.0.1:1/approvals' }),
    now: () => 1_000,
    newId: idGenerator(),
    fetch: fetchStub,
  });
  outbox = outboxInstance;
  const created = outboxInstance.enqueue(approval(), 'requested', 'alice@ops', null, 1_000);
  assert.equal(created.length, 1);
  await outboxInstance.flush();
  const entry = outboxInstance.list(ALL_QUERY).notifications[0];
  assert.equal(entry?.state, 'cancelled');
  assert.equal(entry?.attempts, 0);
  assert.equal(entry?.deliveredAt, null);
  assert.equal(entry?.nextAttemptAt, null);
  await outboxInstance.flush();
  assert.equal(outboxInstance.list(ALL_QUERY).notifications[0]?.state, 'cancelled');
});


function receiptHeaders(
  secret: string,
  input: WorkbenchDownloadApprovalNotificationReceiptInput,
  timestamp: number,
): { timestamp: string; signature: string } {
  return {
    timestamp: String(timestamp),
    signature: workbenchDownloadApprovalNotificationReceiptSignature(secret, input, timestamp),
  };
}

test('outbox authenticates and records inbound receipts, keeps duplicates idempotent and rejects conflicts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-receipt-'));
  const receiver = await startReceiver((_request, respond) => respond(204, ''));
  const settings: WorkbenchDownloadApprovalNotifySettings = Object.freeze({
    targets: Object.freeze([
      targetSettings({
        id: 'ops',
        url: receiver.url,
        secret: 'current-secret',
        previousSecret: 'old-secret',
        previousSecretExpiresAt: 10_000,
        maxAttempts: 2,
        baseDelayMs: 10,
      }),
    ]),
  });
  let now = 1_000;
  try {
    const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE);
    const outbox = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings,
      now: () => now,
      newId: idGenerator(),
    });
    const first = outbox.enqueue(approval(), 'requested', 'alice@ops', null, 1_000)[0]!;
    await outbox.flush();
    assert.equal(outbox.list(ALL_QUERY).notifications[0]?.state, 'delivered');
    const pendingReceipt: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: first.deliveryId,
      status: 'acknowledged',
      actor: 'ops-bot',
      note: 'ticket-42 handled',
    };
    const accepted = outbox.recordReceipt(
      first.deliveryId,
      receiptHeaders('current-secret', pendingReceipt, 1_000),
      pendingReceipt,
    );
    assert.equal(accepted.duplicate, false);
    assert.deepEqual(accepted.receipt, {
      ...pendingReceipt,
      receivedAt: '1970-01-01T00:00:01.000Z',
    });
    assert.equal(Object.isFrozen(accepted.receipt), true);
    const stored = outbox.list(ALL_QUERY).notifications[0]!;
    assert.deepEqual(stored.receipt, accepted.receipt);
    assert.equal(outbox.list({ ...ALL_QUERY, q: 'ticket-42' }).total, 1);
    assert.equal(outbox.list({ ...ALL_QUERY, q: 'OPS-BOT' }).total, 1);
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      entries: Array<{ receipt: unknown }>;
    };
    assert.equal(document.schema, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA);
    assert.deepEqual(document.entries[0]?.receipt, accepted.receipt);

    const duplicate = outbox.recordReceipt(
      first.deliveryId,
      receiptHeaders(
        'current-secret',
        { ...pendingReceipt, actor: 'another-bot', note: 'retry' },
        1_500,
      ),
      { ...pendingReceipt, actor: 'another-bot', note: 'retry' },
    );
    assert.equal(duplicate.duplicate, true);
    assert.deepEqual(duplicate.receipt, accepted.receipt);
    assert.deepEqual(outbox.list(ALL_QUERY).notifications[0]?.receipt, accepted.receipt);

    const conflicting: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: first.deliveryId,
      status: 'rejected',
      actor: 'ops-bot',
      note: '',
    };
    expectNovaError(
      () =>
        outbox.recordReceipt(
          first.deliveryId,
          receiptHeaders('current-secret', conflicting, 1_500),
          conflicting,
        ),
      'E_VIEW_CONFLICT',
      409,
      /conflicts with its acknowledged state/,
    );
    assert.deepEqual(outbox.list(ALL_QUERY).notifications[0]?.receipt, accepted.receipt);

    // A receipt signed with the previous secret verifies inside the rotation window.
    now = 2_000;
    const second = outbox.enqueue(approval({ approvalId: 'dlv-fedcba9876543210' }), 'approved', 'bob@ops', null, 2_000)[0]!;
    await outbox.flush();
    const rotatedInput: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: second.deliveryId,
      status: 'rejected',
      actor: '',
      note: '',
    };
    now = 5_000;
    const rotated = outbox.recordReceipt(
      second.deliveryId,
      receiptHeaders('old-secret', rotatedInput, 5_000),
      rotatedInput,
    );
    assert.equal(rotated.duplicate, false);
    assert.equal(rotated.receipt.status, 'rejected');
    assert.equal(rotated.receipt.actor, '');

    // At the exact expiry instant the previous secret is no longer usable.
    now = 10_000;
    const third = outbox.enqueue(approval({ approvalId: 'dlv-1111222233334444' }), 'rejected', 'bob@ops', 'no', 10_000)[0]!;
    await outbox.flush();
    const thirdInput: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: third.deliveryId,
      status: 'acknowledged',
      actor: 'carol@ops',
      note: '',
    };
    expectNovaError(
      () =>
        outbox.recordReceipt(
          third.deliveryId,
          receiptHeaders('old-secret', thirdInput, 10_000),
          thirdInput,
        ),
      'E_UNAUTHORIZED',
      401,
      /does not match the target secret/,
    );
    const thirdRecorded = outbox.recordReceipt(
      third.deliveryId,
      receiptHeaders('current-secret', thirdInput, 10_000),
      thirdInput,
    );
    assert.equal(thirdRecorded.duplicate, false);

    // Authentication and validation errors on live entries.
    const fourth = outbox.enqueue(approval({ approvalId: 'dlv-5555666677778888' }), 'withdrawn', 'bob@ops', null, 20_000)[0]!;
    const fourthInput: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: fourth.deliveryId,
      status: 'acknowledged',
      actor: 'ops-bot',
      note: '',
    };
    expectNovaError(
      () =>
        outbox.recordReceipt(
          fourth.deliveryId,
          receiptHeaders('current-secret', fourthInput, 20_000),
          fourthInput,
        ),
      'E_VIEW_CONFLICT',
      409,
      /is pending; only delivered notifications can be receipted/,
    );
    now = 20_000;
    await outbox.flush();
    const validHeaders = receiptHeaders('current-secret', fourthInput, 20_000);
    expectNovaError(
      () =>
        outbox.recordReceipt(
          fourth.deliveryId,
          { timestamp: validHeaders.timestamp, signature: undefined },
          fourthInput,
        ),
      'E_UNAUTHORIZED',
      401,
      /is required/,
    );
    expectNovaError(
      () =>
        outbox.recordReceipt(
          fourth.deliveryId,
          { timestamp: 'soon', signature: validHeaders.signature },
          fourthInput,
        ),
      'E_UNAUTHORIZED',
      401,
      /must carry a positive integer millisecond instant/,
    );
    expectNovaError(
      () =>
        outbox.recordReceipt(
          fourth.deliveryId,
          receiptHeaders('current-secret', fourthInput, 20_000 + 300_001),
          fourthInput,
        ),
      'E_UNAUTHORIZED',
      401,
      /is outside the accepted clock skew window/,
    );
    expectNovaError(
      () =>
        outbox.recordReceipt(
          fourth.deliveryId,
          receiptHeaders('wrong-secret', fourthInput, 20_000),
          fourthInput,
        ),
      'E_UNAUTHORIZED',
      401,
      /does not match the target secret/,
    );
    expectNovaError(
      () =>
        outbox.recordReceipt(
          fourth.deliveryId,
          validHeaders,
          { ...fourthInput, deliveryId: 'dln-ffffffffffffffff' },
        ),
      'E_VIEW_BAD_INPUT',
      422,
      /must match the request path/,
    );
    expectNovaError(
      () => outbox.recordReceipt(fourth.deliveryId, validHeaders, { deliveryId: fourth.deliveryId }),
      'E_VIEW_BAD_INPUT',
      422,
      /receipt\.status must be one of/,
    );
    const unknownInput: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: 'dln-ffffffffffffffff',
      status: 'acknowledged',
      actor: '',
      note: '',
    };
    expectNovaError(
      () =>
        outbox.recordReceipt(
          'dln-ffffffffffffffff',
          receiptHeaders('current-secret', unknownInput, 20_000),
          unknownInput,
        ),
      'E_VIEW_NOT_FOUND',
      404,
      /does not exist/,
    );
    const recordedFourth = outbox.recordReceipt(fourth.deliveryId, validHeaders, fourthInput);
    assert.equal(recordedFourth.duplicate, false);

    // Receipts survive a restart through the persisted schema 4 document.
    const restored = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings,
      now: () => now,
    });
    const restoredEntries = restored.list(ALL_QUERY).notifications;
    assert.equal(restoredEntries.length, 4);
    assert.equal(
      restoredEntries.find((entry) => entry.deliveryId === first.deliveryId)?.receipt?.status,
      'acknowledged',
    );
    assert.equal(
      restoredEntries.find((entry) => entry.deliveryId === second.deliveryId)?.receipt?.status,
      'rejected',
    );

    // A target removed from configuration can no longer authenticate receipts,
    // and an unsigned target can never authenticate one.
    const removedTarget = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings: notifySettings(),
      now: () => now,
    });
    expectNovaError(
      () =>
        removedTarget.recordReceipt(
          first.deliveryId,
          receiptHeaders('current-secret', pendingReceipt, 20_000),
          pendingReceipt,
        ),
      'E_UNAUTHORIZED',
      401,
      /cannot be verified/,
    );
    const unsignedReceiver = await startReceiver((_request, respond) => respond(204, ''));
    try {
      const unsignedOutbox = new WorkbenchDownloadApprovalOutbox({
        settings: notifySettings({ url: unsignedReceiver.url }),
        now: () => 20_000,
        newId: idGenerator(),
      });
      const unsignedEntry = unsignedOutbox.enqueue(approval(), 'requested', 'alice@ops', null, 20_000)[0]!;
      await unsignedOutbox.flush();
      const unsignedInput: WorkbenchDownloadApprovalNotificationReceiptInput = {
        deliveryId: unsignedEntry.deliveryId,
        status: 'acknowledged',
        actor: '',
        note: '',
      };
      expectNovaError(
        () =>
          unsignedOutbox.recordReceipt(
            unsignedEntry.deliveryId,
            receiptHeaders('any-secret', unsignedInput, 20_000),
            unsignedInput,
          ),
        'E_UNAUTHORIZED',
        401,
        /cannot be verified/,
      );
    } finally {
      await unsignedReceiver.close();
    }
  } finally {
    await receiver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox loads schema 4 entries with null and recorded receipts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-receipt-restore-'));
  try {
    const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE);
    const receipt = {
      deliveryId: 'dln-0000000000000002',
      status: 'rejected',
      actor: 'ops-bot',
      note: 'bad ticket',
      receivedAt: '2026-01-02T03:04:05.000Z',
    };
    const base = {
      targetId: 'default',
      approvalId: 'dlv-0123456789abcdef',
      kind: 'overview-history-export',
      event: 'requested',
      maxAttempts: 5,
      createdAt: 1_000,
      lastError: null,
      body: '{}',
    };
    writeFileSync(
      filePath,
      `${JSON.stringify({
        schema: 4,
        entries: [
          {
            ...base,
            deliveryId: 'dln-0000000000000001',
            state: 'pending',
            attempts: 0,
            nextAttemptAt: 1_000,
            lastAttemptAt: null,
            deliveredAt: null,
            lastStatusCode: null,
            receipt: null,
          },
          {
            ...base,
            deliveryId: 'dln-0000000000000002',
            state: 'delivered',
            attempts: 1,
            nextAttemptAt: null,
            lastAttemptAt: 1_000,
            deliveredAt: 1_000,
            lastStatusCode: 204,
            receipt,
          },
        ],
      })}\n`,
      'utf8',
    );
    const restored = new WorkbenchDownloadApprovalOutbox({
      filePath,
      settings: notifySettings(),
    });
    const entries = restored.list(ALL_QUERY).notifications;
    assert.equal(entries.length, 2);
    assert.equal(
      entries.find((entry) => entry.deliveryId === 'dln-0000000000000001')?.receipt,
      null,
    );
    assert.deepEqual(
      entries.find((entry) => entry.deliveryId === 'dln-0000000000000002')?.receipt,
      receipt,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox applies runtime target updates to signing, receipts and target retirement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-rotate-'));
  let failing = false;
  const receiver = await startReceiver((_request, respond) => {
    respond(failing ? 503 : 204, '');
  });
  const settings: WorkbenchDownloadApprovalNotifySettings = Object.freeze({
    targets: Object.freeze([
      targetSettings({
        id: 'ops',
        url: receiver.url,
        secret: 'configured-secret',
        maxAttempts: 2,
        baseDelayMs: 10,
      }),
    ]),
  });
  let now = 1_000;
  try {
    const outbox = new WorkbenchDownloadApprovalOutbox({
      settings,
      now: () => now,
      newId: idGenerator(),
    });
    const verify = (
      request: ReceivedRequest,
      secret: string,
      header: string = WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER,
    ): boolean => {
      const timestamp = parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(
        request.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER],
        now,
      );
      return verifyWorkbenchDownloadApprovalNotificationSignature(
        secret,
        {
          deliveryId: String(
            request.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER],
          ),
          event: request.headers[
            WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER
          ] as WorkbenchDownloadApprovalNotificationEvent,
          body: request.body,
        },
        timestamp,
        String(request.headers[header]),
      );
    };
    const first = outbox.enqueue(approval(), 'requested', 'alice@ops', null, 1_000)[0]!;
    await outbox.flush();
    assert.equal(receiver.requests.length, 1);
    assert.equal(verify(receiver.requests[0]!, 'configured-secret'), true);

    // A rotated target signs later attempts with the new secret and co-signs the replaced one.
    now = 2_000;
    outbox.updateTargets(
      Object.freeze([
        targetSettings({
          id: 'ops',
          url: receiver.url,
          secret: 'rotated-secret',
          previousSecret: 'configured-secret',
          previousSecretExpiresAt: 10_000,
          maxAttempts: 2,
          baseDelayMs: 10,
        }),
      ]),
    );
    const second = outbox.enqueue(
      approval({ approvalId: 'dlv-fedcba9876543210' }),
      'approved',
      'bob@ops',
      null,
      2_000,
    )[0]!;
    await outbox.flush();
    assert.equal(receiver.requests.length, 2);
    assert.equal(verify(receiver.requests[1]!, 'rotated-secret'), true);
    assert.equal(verify(receiver.requests[1]!, 'configured-secret'), false);
    assert.equal(
      verify(
        receiver.requests[1]!,
        'configured-secret',
        WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER,
      ),
      true,
    );

    // Receipts signed with the rotated secret or the still-accepted replaced secret verify.
    now = 5_000;
    const rotatedReceipt: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: second.deliveryId,
      status: 'acknowledged',
      actor: 'ops-bot',
      note: 'rotated',
    };
    assert.equal(
      outbox.recordReceipt(
        second.deliveryId,
        receiptHeaders('configured-secret', rotatedReceipt, 5_000),
        rotatedReceipt,
      ).receipt.status,
      'acknowledged',
    );
    const currentReceipt: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: first.deliveryId,
      status: 'acknowledged',
      actor: 'ops-bot',
      note: 'current',
    };
    assert.equal(
      outbox.recordReceipt(
        first.deliveryId,
        receiptHeaders('rotated-secret', currentReceipt, 5_000),
        currentReceipt,
      ).receipt.status,
      'acknowledged',
    );

    // The listing inventory follows the runtime table while summaries keep retained entries.
    outbox.updateTargets(
      Object.freeze([targetSettings({ id: 'security', url: receiver.url })]),
    );
    const listing = outbox.list(ALL_QUERY);
    assert.deepEqual(listing.targets, ['security']);
    assert.deepEqual(listing.summaries, [
      { targetId: 'ops', total: 2, pending: 0, delivered: 2, dead: 0, cancelled: 0 },
      { targetId: 'security', total: 0, pending: 0, delivered: 0, dead: 0, cancelled: 0 },
    ]);

    // Enqueue fans out to the current table; removing a target retires pending entries as dead letters.
    failing = true;
    now = 6_000;
    const pending = outbox.enqueue(
      approval({ approvalId: 'dlv-0123456789abcdee' }),
      'requested',
      'carol@ops',
      null,
      6_000,
    );
    assert.deepEqual(
      pending.map((entry) => entry.targetId),
      ['security'],
    );
    await outbox.flush();
    assert.equal(receiver.requests.length, 3);
    assert.equal(outbox.list(ALL_QUERY).notifications[0]?.state, 'pending');
    outbox.updateTargets(Object.freeze([]));
    assert.deepEqual(
      outbox.enqueue(
        approval({ approvalId: 'dlv-0123456789abcdef' }),
        'requested',
        'dave@ops',
        null,
        6_000,
      ),
      [],
    );
    now = 6_100;
    await outbox.flush();
    const retired = outbox
      .list(ALL_QUERY)
      .notifications.find((entry) => entry.deliveryId === pending[0]!.deliveryId)!;
    assert.equal(retired.state, 'dead');
    assert.equal(retired.lastError, 'notification target "security" is not configured');
    assert.equal(receiver.requests.length, 3);
  } finally {
    await receiver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox renders slack and pagerduty payloads per target and injects pagerduty routing keys only at delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-outbox-formats-'));
  const slackReceiver = await startReceiver((_request, respond) => respond(200, 'ok'));
  const pagerReceiver = await startReceiver((_request, respond) => respond(202, ''));
  const genericReceiver = await startReceiver((_request, respond) => respond(204, ''));
  const routingKey = 'R0123456789ABCDEF';
  const settings: WorkbenchDownloadApprovalNotifySettings = Object.freeze({
    targets: Object.freeze([
      targetSettings({
        id: 'slack-ops',
        url: slackReceiver.url,
        format: 'slack',
        slack: { channel: '#sec-ops', username: 'NovaDB', iconEmoji: ':shield:' },
      }),
      targetSettings({
        id: 'oncall',
        url: pagerReceiver.url,
        format: 'pagerduty',
        pagerduty: { routingKey },
        secret: 'pager-secret',
        maxAttempts: 1,
      }),
      targetSettings({ id: 'generic', url: genericReceiver.url }),
    ]),
  });
  let now = 1_000;
  try {
    const outbox = new WorkbenchDownloadApprovalOutbox({
      settings,
      filePath: join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE),
      now: () => now,
      newId: idGenerator(),
    });
    const created = outbox.enqueue(
      approval(),
      'requested',
      'alice@ops',
      'audit <needed> & signed',
      1_000,
    );
    assert.deepEqual(
      created.map((entry) => entry.targetId),
      ['slack-ops', 'oncall', 'generic'],
    );
    assert.equal(created[0]!.body.includes('"blocks"'), true);
    assert.equal(created[1]!.body.includes('routing_key'), false);
    assert.equal(created[1]!.body.includes(routingKey), false);
    assert.equal(created[2]!.body.startsWith('{"event":"requested"'), true);
    const persisted = readFileSync(
      join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE),
      'utf8',
    );
    assert.equal(persisted.includes(routingKey), false);

    now = 5_000;
    await outbox.flush();
    assert.equal(slackReceiver.requests.length, 1);
    assert.equal(pagerReceiver.requests.length, 1);
    assert.equal(genericReceiver.requests.length, 1);

    const slackRequest = slackReceiver.requests[0]!;
    assert.equal(slackRequest.headers['content-type'], 'application/json');
    assert.equal(
      slackRequest.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER],
      created[0]!.deliveryId,
    );
    assert.equal(created[0]!.body, slackRequest.body);
    const slackPayload = JSON.parse(slackRequest.body) as Record<string, unknown>;
    assert.equal(
      slackPayload['text'],
      'Download approval requested: dlv-0123456789abcdef (overview-history-export)',
    );
    assert.equal(slackPayload['channel'], '#sec-ops');
    assert.equal(slackPayload['username'], 'NovaDB');
    assert.equal(slackPayload['icon_emoji'], ':shield:');
    const slackBlocks = slackPayload['blocks'] as Array<Record<string, unknown>>;
    assert.equal(slackBlocks.length, 4);
    assert.deepEqual(slackBlocks[2], {
      type: 'section',
      text: { type: 'mrkdwn', text: '*Reason*\naudit &lt;needed&gt; &amp; signed' },
    });

    const pagerRequest = pagerReceiver.requests[0]!;
    assert.equal(created[1]!.body.includes(routingKey), false);
    const pagerPayload = JSON.parse(pagerRequest.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(pagerPayload), [
      'event_action',
      'dedup_key',
      'payload',
      'routing_key',
    ]);
    assert.equal(pagerPayload['routing_key'], routingKey);
    assert.equal(pagerPayload['event_action'], 'trigger');
    assert.equal(pagerPayload['dedup_key'], 'novadb-download-approval:dlv-0123456789abcdef');
    assert.equal((pagerPayload['payload'] as Record<string, unknown>)['source'], 'novadb-workbench');
    assert.equal((pagerPayload['payload'] as Record<string, unknown>)['severity'], 'warning');
    const pagerTimestamp = parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(
      pagerRequest.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER],
      now,
    );
    assert.equal(pagerTimestamp, 5_000);
    assert.equal(
      verifyWorkbenchDownloadApprovalNotificationSignature(
        'pager-secret',
        { deliveryId: created[1]!.deliveryId, event: 'requested', body: pagerRequest.body },
        pagerTimestamp,
        pagerRequest.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER] as string,
      ),
      true,
    );
    assert.equal(
      verifyWorkbenchDownloadApprovalNotificationSignature(
        'pager-secret',
        { deliveryId: created[1]!.deliveryId, event: 'requested', body: created[1]!.body },
        pagerTimestamp,
        pagerRequest.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER] as string,
      ),
      false,
    );

    const genericRequest = genericReceiver.requests[0]!;
    assert.equal(created[2]!.body, genericRequest.body);
    assert.equal(JSON.parse(genericRequest.body)['event'], 'requested');

    now = 5_100;
    const resolved = outbox.enqueue(
      approval({ state: 'approved' }),
      'approved',
      'bob@ops',
      null,
      5_100,
    );
    assert.equal(resolved.length, 3);
    await outbox.flush();
    assert.equal(slackReceiver.requests.length, 2);
    assert.equal(pagerReceiver.requests.length, 2);
    assert.equal(genericReceiver.requests.length, 2);
    const resolvedPager = JSON.parse(pagerReceiver.requests[1]!.body) as Record<string, unknown>;
    assert.deepEqual(resolvedPager, {
      event_action: 'resolve',
      dedup_key: 'novadb-download-approval:dlv-0123456789abcdef',
      routing_key: routingKey,
    });
    const resolvedSlack = JSON.parse(slackReceiver.requests[1]!.body) as Record<string, unknown>;
    assert.equal(
      resolvedSlack['text'],
      'Download approval approved: dlv-0123456789abcdef (overview-history-export)',
    );
    assert.equal((resolvedSlack['blocks'] as Array<Record<string, unknown>>).length, 3);
    assert.equal(outbox.list({ ...ALL_QUERY, state: 'delivered' }).total, 6);
  } finally {
    await slackReceiver.close();
    await pagerReceiver.close();
    await genericReceiver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
