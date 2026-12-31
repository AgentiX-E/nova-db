import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS,
  MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES,
  type WorkbenchOverviewAlertNotification,
} from '@agentix-e/novadb-extension-workbench';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_BODY_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES,
  WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER,
  WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER,
  WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE,
  WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA,
  WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER,
  WorkbenchOverviewAlertOutbox,
  parseWorkbenchOverviewAlertNotifyOptions,
} from '../src/http/workbench-overview-alert-outbox.ts';

const NOTIFICATION: WorkbenchOverviewAlertNotification = {
  event: 'firing',
  ruleId: 'errors',
  metric: 'queries.errors',
  comparator: 'gt',
  threshold: 5,
  severity: 'warning',
  value: 6,
  at: 100,
  firing: true,
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function endpoint(overrides: Record<string, unknown> = {}) {
  if ('receivers' in overrides) {
    return parseWorkbenchOverviewAlertNotifyOptions({
      maxAttempts: 2,
      baseDelayMs: 20,
      timeoutMs: 500,
      ...overrides,
    });
  }
  return parseWorkbenchOverviewAlertNotifyOptions({
    url: 'http://127.0.0.1:9/hook',
    maxAttempts: 2,
    baseDelayMs: 20,
    timeoutMs: 500,
    ...overrides,
  });
}

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function startWebhook(
  handler: (
    request: CapturedRequest,
  ) => { status: number; body: string } | Promise<{ status: number; body: string }>,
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
      void Promise.resolve(handler(captured)).then((reply) => {
        res.statusCode = reply.status;
        res.end(reply.body);
      });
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

function isConfigError(error: unknown, path: string): boolean {
  return error instanceof ConfigError && error.path === path;
}

test('parseWorkbenchOverviewAlertNotifyOptions validates endpoint, credentials and budgets', () => {
  const defaults = parseWorkbenchOverviewAlertNotifyOptions({ url: 'http://127.0.0.1:9/hook' });
  assert.equal(Object.isFrozen(defaults), true);
  assert.deepEqual(defaults, {
    receivers: [
      {
        name: 'default',
        url: 'http://127.0.0.1:9/hook',
        token: null,
        secret: null,
        email: null,
        timeoutMs: DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
        maxAttempts: DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
        baseDelayMs: DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
        retryJitterMs: 0,
        format: 'json',
        repeatIntervalMs: 0,
      },
    ],
    routes: [],
    inhibitions: [],
    grouping: {
      groupBy: [],
      groupWaitMs: 0,
      groupIntervalMs: 0,
      repeatIntervalMs: null,
    },
  });
  assert.equal(Object.isFrozen(defaults.receivers), true);
  assert.equal(Object.isFrozen(defaults.receivers[0]), true);
  assert.equal(Object.isFrozen(defaults.routes), true);
  assert.equal(Object.isFrozen(defaults.inhibitions), true);

  const explicit = parseWorkbenchOverviewAlertNotifyOptions({
    url: 'https://alerts.example.test/hook',
    token: 'bearer-token',
    secret: 'shared-secret',
    timeoutMs: 100,
    maxAttempts: 1,
    baseDelayMs: 10,
  });
  assert.deepEqual(explicit, {
    receivers: [
      {
        name: 'default',
        url: 'https://alerts.example.test/hook',
        token: 'bearer-token',
        secret: 'shared-secret',
        email: null,
        timeoutMs: 100,
        maxAttempts: 1,
        baseDelayMs: 10,
        retryJitterMs: 0,
        format: 'json',
        repeatIntervalMs: 0,
      },
    ],
    routes: [],
    inhibitions: [],
    grouping: {
      groupBy: [],
      groupWaitMs: 0,
      groupIntervalMs: 0,
      repeatIntervalMs: null,
    },
  });

  const rejected: [unknown, string][] = [
    [null, 'overviewAlertNotify'],
    ['hook', 'overviewAlertNotify'],
    [[], 'overviewAlertNotify'],
    [{ url: 'http://127.0.0.1:9/hook', extra: true }, 'overviewAlertNotify'],
    [{}, 'overviewAlertNotify.url'],
    [{ url: 5 }, 'overviewAlertNotify.url'],
    [{ url: '' }, 'overviewAlertNotify.url'],
    [{ url: `http://127.0.0.1/${'a'.repeat(2040)}` }, 'overviewAlertNotify.url'],
    [{ url: 'not a url' }, 'overviewAlertNotify.url'],
    [{ url: 'ftp://127.0.0.1/hook' }, 'overviewAlertNotify.url'],
    [{ url: 'http://' }, 'overviewAlertNotify.url'],
    [{ url: 'http://user:pass@127.0.0.1/hook' }, 'overviewAlertNotify.url'],
    [{ url: 'http://127.0.0.1/hook', token: 5 }, 'overviewAlertNotify.token'],
    [{ url: 'http://127.0.0.1/hook', token: '' }, 'overviewAlertNotify.token'],
    [{ url: 'http://127.0.0.1/hook', token: 'a b' }, 'overviewAlertNotify.token'],
    [{ url: 'http://127.0.0.1/hook', token: 'x'.repeat(513) }, 'overviewAlertNotify.token'],
    [{ url: 'http://127.0.0.1/hook', secret: '' }, 'overviewAlertNotify.secret'],
    [{ url: 'http://127.0.0.1/hook', secret: 'line\nbreak' }, 'overviewAlertNotify.secret'],
    [{ url: 'http://127.0.0.1/hook', timeoutMs: 99 }, 'overviewAlertNotify.timeoutMs'],
    [{ url: 'http://127.0.0.1/hook', timeoutMs: 30_001 }, 'overviewAlertNotify.timeoutMs'],
    [{ url: 'http://127.0.0.1/hook', timeoutMs: 1.5 }, 'overviewAlertNotify.timeoutMs'],
    [{ url: 'http://127.0.0.1/hook', timeoutMs: '100' }, 'overviewAlertNotify.timeoutMs'],
    [{ url: 'http://127.0.0.1/hook', maxAttempts: 0 }, 'overviewAlertNotify.maxAttempts'],
    [{ url: 'http://127.0.0.1/hook', maxAttempts: 11 }, 'overviewAlertNotify.maxAttempts'],
    [{ url: 'http://127.0.0.1/hook', baseDelayMs: 9 }, 'overviewAlertNotify.baseDelayMs'],
    [{ url: 'http://127.0.0.1/hook', baseDelayMs: 60_001 }, 'overviewAlertNotify.baseDelayMs'],
  ];
  for (const [value, path] of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertNotifyOptions(value),
      (error: unknown) => isConfigError(error, path),
      JSON.stringify(value),
    );
  }
});

test('WorkbenchOverviewAlertOutbox enqueues, lists, counts and restores deliveries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-outbox-persist-'));
  const nested = join(dir, 'nested');
  const filePath = join(nested, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  let now = 1000;
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({ maxAttempts: 3 }),
      filePath,
      now: () => now,
    });
    const first = outbox.enqueue(NOTIFICATION);
    assert.equal(Object.isFrozen(first), true);
    assert.deepEqual(first, {
      deliveryId: 'd1',
      ruleId: 'errors',
      event: 'firing',
      state: 'pending',
      attempts: 0,
      maxAttempts: 3,
      body: JSON.stringify({ deliveryId: 'd1', ...NOTIFICATION }),
      createdAt: 1000,
      nextAttemptAt: 1000,
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
      receiver: 'default',
      suppressedBy: null,
      groupKey: null,
      alertCount: 1,
    });

    now = 1010;
    const suppressed = outbox.enqueue(
      { ...NOTIFICATION, event: 'resolved', firing: false },
      { silenced: true },
    );
    assert.equal(suppressed.state, 'suppressed');
    assert.equal(suppressed.suppressedBy, 'silence');
    assert.equal(suppressed.nextAttemptAt, null);
    assert.equal(suppressed.createdAt, 1010);
    assert.equal(JSON.parse(suppressed.body).event, 'resolved');

    assert.deepEqual(outbox.counts(), { pending: 1, delivered: 0, dead: 0, suppressed: 1 });
    assert.equal(outbox.list().length, 2);
    assert.equal(Object.isFrozen(outbox.list()), true);
    assert.deepEqual(outbox.list('pending').map((entry) => entry.deliveryId), ['d1']);
    assert.deepEqual(outbox.list('suppressed').map((entry) => entry.deliveryId), ['d2']);
    assert.deepEqual(outbox.list('delivered'), []);
    assert.deepEqual(outbox.list('dead'), []);

    assert.deepEqual(readdirSync(nested), [WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE]);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      sequence: number;
      entries: { deliveryId: string }[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA);
    assert.equal(stored.sequence, 2);
    assert.deepEqual(stored.entries.map((entry) => entry.deliveryId), ['d1', 'd2']);

    const restored = new WorkbenchOverviewAlertOutbox({ endpoint: endpoint(), filePath });
    assert.deepEqual(restored.list(), outbox.list());
    assert.deepEqual(restored.counts(), { pending: 1, delivered: 0, dead: 0, suppressed: 1 });
    const third = restored.enqueue(NOTIFICATION);
    assert.equal(third.deliveryId, 'd3');

    const memory = new WorkbenchOverviewAlertOutbox({ endpoint: endpoint() });
    assert.equal(memory.enqueue(NOTIFICATION).deliveryId, 'd1');
    assert.deepEqual(memory.list('pending').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertOutbox ignores malformed documents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-outbox-malformed-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  const pending = {
    deliveryId: 'd1',
    ruleId: 'errors',
    event: 'firing',
    state: 'pending',
    attempts: 0,
    maxAttempts: 2,
    body: '{"deliveryId":"d1"}',
    createdAt: 1,
    nextAttemptAt: 2,
    lastAttemptAt: null,
    lastStatus: null,
    lastError: null,
    deliveredAt: null,
  };
  const delivered = {
    ...pending,
    state: 'delivered',
    attempts: 1,
    nextAttemptAt: null,
    lastAttemptAt: 3,
    lastStatus: 200,
    deliveredAt: 5,
  };
  const dead = {
    ...pending,
    state: 'dead',
    attempts: 2,
    nextAttemptAt: null,
    lastAttemptAt: 3,
    lastStatus: 503,
    lastError: 'webhook responded 503',
    deliveredAt: null,
  };
  const suppressed = { ...pending, state: 'suppressed', nextAttemptAt: null };
  const document = (entries: unknown[], sequence = 2) => ({ schema: 1, sequence, entries });
  const v2Pending = { ...pending, receiver: 'default', suppressedBy: null };
  const v2Document = (entries: unknown[], sequence = 2) => ({ schema: 2, sequence, entries });
  const withEntry = (overrides: Record<string, unknown>, sequence = 1) =>
    document([{ ...pending, ...overrides }], sequence);
  const withV2Entry = (overrides: Record<string, unknown>, sequence = 1) =>
    v2Document([{ ...v2Pending, ...overrides }], sequence);
  const malformed: unknown[] = [
    'not-json',
    null,
    [],
    { schema: 3, sequence: 0, entries: [] },
    { schema: 0, sequence: 0, entries: [] },
    { schema: 2, sequence: 1, entries: [{ ...pending }] },
    withEntry({ receiver: 'default' }),
    withV2Entry({ receiver: 'BAD' }),
    withV2Entry({ receiver: 5 }),
    withV2Entry({ receiver: 'x'.repeat(33) }),
    withV2Entry({ suppressedBy: 'nope' }),
    withV2Entry({ suppressedBy: 5 }),
    withV2Entry({ suppressedBy: 'silence' }),
    withV2Entry({ suppressedBy: 'inhibition' }),
    withV2Entry({ state: 'suppressed', nextAttemptAt: null, suppressedBy: null }),
    withV2Entry({ state: 'delivered', attempts: 1, nextAttemptAt: null, deliveredAt: 5, lastStatus: 200, suppressedBy: 'silence' }),
    v2Document([{ ...v2Pending, extra: true }]),
    { schema: 1, sequence: 0, entries: [], extra: true },
    { schema: 1, sequence: -1, entries: [] },
    { schema: 1, sequence: 1.5, entries: [] },
    { schema: 1, sequence: '1', entries: [] },
    { schema: 1, sequence: 0, entries: 'nope' },
    document(Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES + 1 }, (_, index) => ({
      ...pending,
      deliveryId: `d${index + 1}`,
    })), 129),
    document([null]),
    document([{ ...pending, extra: true }]),
    withEntry({ deliveryId: 'd0' }),
    withEntry({ deliveryId: 'x1' }),
    withEntry({ deliveryId: 5 }),
    withEntry({ ruleId: 'BAD RULE' }),
    withEntry({ ruleId: 5 }),
    withEntry({ event: 'pending' }),
    withEntry({ event: 5 }),
    withEntry({ state: 'lost' }),
    withEntry({ state: 5 }),
    withEntry({ maxAttempts: 0 }),
    withEntry({ maxAttempts: 11 }),
    withEntry({ maxAttempts: 1.5 }),
    withEntry({ maxAttempts: '2' }),
    withEntry({ attempts: -1 }),
    withEntry({ attempts: 1.5 }),
    withEntry({ attempts: '0' }),
    withEntry({ attempts: 2 }),
    withEntry({ body: '' }),
    withEntry({ body: 'x'.repeat(MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_BODY_LENGTH + 1) }),
    withEntry({ body: 5 }),
    withEntry({ createdAt: -1 }),
    withEntry({ createdAt: 1.5 }),
    withEntry({ createdAt: '1' }),
    withEntry({ nextAttemptAt: '1' }),
    withEntry({ nextAttemptAt: -1 }),
    withEntry({ nextAttemptAt: 1.5 }),
    withEntry({ lastAttemptAt: -1 }),
    withEntry({ lastAttemptAt: 1.5 }),
    withEntry({ lastAttemptAt: '1' }),
    withEntry({ lastStatus: 99 }),
    withEntry({ lastStatus: 600 }),
    withEntry({ lastStatus: 1.5 }),
    withEntry({ lastStatus: '200' }),
    withEntry({ lastError: 5 }),
    withEntry({ lastError: 'x'.repeat(513) }),
    withEntry({ deliveredAt: -1 }),
    withEntry({ deliveredAt: 1.5 }),
    withEntry({ deliveredAt: '1' }),
    withEntry({ nextAttemptAt: null }),
    withEntry({ deliveredAt: 5 }),
    withEntry({ state: 'delivered', nextAttemptAt: 2, attempts: 1, deliveredAt: 5, lastStatus: 200 }),
    withEntry({ state: 'delivered', nextAttemptAt: null, attempts: 1, deliveredAt: null, lastStatus: 200 }),
    withEntry({ state: 'delivered', nextAttemptAt: null, attempts: 0, deliveredAt: 5, lastStatus: 200 }),
    withEntry({ state: 'dead', nextAttemptAt: null, attempts: 1, deliveredAt: null, lastStatus: 503, lastError: 'e' }),
    withEntry({ state: 'dead', nextAttemptAt: 2, attempts: 2, deliveredAt: null, lastStatus: 503, lastError: 'e' }),
    withEntry({ state: 'dead', nextAttemptAt: null, attempts: 2, deliveredAt: 5, lastStatus: 503, lastError: 'e' }),
    withEntry({ state: 'suppressed', nextAttemptAt: null, attempts: 1 }),
    withEntry({ state: 'suppressed', nextAttemptAt: 2, attempts: 0 }),
    withEntry({ state: 'suppressed', nextAttemptAt: null, attempts: 0, deliveredAt: 5 }),
    document([pending, pending], 2),
    document([{ ...pending, deliveryId: 'd2' }, { ...pending, deliveryId: 'd1' }], 2),
    document([{ ...pending, deliveryId: 'd3' }], 2),
  ];

  try {
    for (const entry of malformed) {
      writeFileSync(filePath, typeof entry === 'string' ? entry : JSON.stringify(entry));
      const outbox = new WorkbenchOverviewAlertOutbox({ endpoint: endpoint(), filePath });
      assert.deepEqual(outbox.list(), [], JSON.stringify(entry));
      assert.equal(outbox.enqueue(NOTIFICATION).deliveryId, 'd1');
    }

    writeFileSync(
      filePath,
      JSON.stringify(
        document(
          [
            { ...delivered, deliveryId: 'd1' },
            { ...dead, deliveryId: 'd2' },
            { ...suppressed, deliveryId: 'd3' },
          ],
          3,
        ),
      ),
    );
    const loaded = new WorkbenchOverviewAlertOutbox({ endpoint: endpoint(), filePath });
    assert.deepEqual(loaded.list().map((entry) => entry.state), ['delivered', 'dead', 'suppressed']);
    assert.deepEqual(loaded.counts(), { pending: 0, delivered: 1, dead: 1, suppressed: 1 });
    assert.deepEqual(
      loaded.list().map((entry) => [entry.receiver, entry.suppressedBy]),
      [['default', null], ['default', null], ['default', 'silence']],
    );
    loaded.enqueue(NOTIFICATION);
    const migrated = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      entries: { receiver: string; suppressedBy: string | null }[];
    };
    assert.equal(migrated.schema, WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA);
    assert.deepEqual(migrated.entries[3] && [migrated.entries[3]!.receiver, migrated.entries[3]!.suppressedBy], ['default', null]);

    writeFileSync(filePath, JSON.stringify(v2Document([{ ...v2Pending, receiver: 'ops' }], 1)));
    const loadedV2 = new WorkbenchOverviewAlertOutbox({ endpoint: endpoint(), filePath });
    assert.equal(loadedV2.list().length, 1);
    assert.equal(loadedV2.list()[0]?.receiver, 'ops');
    assert.equal(loadedV2.list()[0]?.suppressedBy, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertOutbox evicts the oldest terminal entry before pending entries', () => {
  const outbox = new WorkbenchOverviewAlertOutbox({ endpoint: endpoint() });
  outbox.enqueue(NOTIFICATION);
  for (let index = 1; index < MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES; index += 1) {
    outbox.enqueue(NOTIFICATION, { silenced: true });
  }
  assert.equal(outbox.list().length, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES);
  const evicted = outbox.enqueue(NOTIFICATION, { silenced: true });
  assert.equal(evicted.deliveryId, `d${MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES + 1}`);
  const remaining = outbox.list();
  assert.equal(remaining.length, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES);
  assert.equal(remaining[0]?.deliveryId, 'd1');
  assert.equal(remaining[0]?.state, 'pending');
  assert.equal(remaining[1]?.deliveryId, 'd3');

  const pendingOnly = new WorkbenchOverviewAlertOutbox({ endpoint: endpoint() });
  for (let index = 0; index < MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES; index += 1) {
    pendingOnly.enqueue(NOTIFICATION);
  }
  pendingOnly.enqueue(NOTIFICATION);
  const pendingEntries = pendingOnly.list();
  assert.equal(pendingEntries.length, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES);
  assert.equal(pendingEntries[0]?.deliveryId, 'd2');
  assert.deepEqual(pendingOnly.counts(), {
    pending: MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES,
    delivered: 0,
    dead: 0,
    suppressed: 0,
  });
});

test('WorkbenchOverviewAlertOutbox delivers over real HTTP with token and HMAC signature', async () => {
  const webhook = await startWebhook(() => ({ status: 202, body: 'accepted' }));
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-outbox-http-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  let now = 5000;
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({ url: webhook.url, token: 'bearer-token', secret: 'shared-secret' }),
      filePath,
      now: () => now,
    });
    const entry = outbox.enqueue(NOTIFICATION);
    const first = outbox.flush();
    const overlapping = outbox.flush();
    await Promise.all([first, overlapping]);

    assert.equal(webhook.requests.length, 1);
    const captured = webhook.requests[0]!;
    assert.equal(captured.method, 'POST');
    assert.equal(captured.url, '/hook');
    assert.equal(captured.body, entry.body);
    assert.equal(captured.headers['content-type'], 'application/json');
    assert.equal(captured.headers['authorization'], 'Bearer bearer-token');
    assert.equal(captured.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
    assert.equal(captured.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
    const expectedSignature = `sha256=${createHmac('sha256', 'shared-secret').update(entry.body).digest('hex')}`;
    assert.equal(captured.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], expectedSignature);
    assert.deepEqual(JSON.parse(captured.body), { deliveryId: 'd1', ...NOTIFICATION });

    const delivered = outbox.list('delivered')[0]!;
    assert.equal(delivered.state, 'delivered');
    assert.equal(delivered.attempts, 1);
    assert.equal(delivered.lastAttemptAt, now);
    assert.equal(delivered.lastStatus, 202);
    assert.equal(delivered.lastError, null);
    assert.equal(delivered.deliveredAt, now);
    assert.equal(delivered.nextAttemptAt, null);
    assert.equal(outbox.counts().delivered, 1);

    await outbox.flush();
    assert.equal(webhook.requests.length, 1);

    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      entries: { state: string; lastStatus: number }[];
    };
    assert.equal(stored.entries[0]?.state, 'delivered');
    assert.equal(stored.entries[0]?.lastStatus, 202);
  } finally {
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertOutbox retries with backoff, dead-letters and replays', async () => {
  let mode: 'fail-body' | 'fail-empty' | 'ok' = 'fail-body';
  const webhook = await startWebhook(() => {
    if (mode === 'fail-body') return { status: 500, body: 'boom' };
    if (mode === 'fail-empty') return { status: 503, body: '' };
    return { status: 200, body: 'ok' };
  });
  let now = 1000;
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({ url: webhook.url, baseDelayMs: 10, maxAttempts: 2 }),
      now: () => now,
    });
    outbox.enqueue(NOTIFICATION);

    await outbox.flush();
    let entry = outbox.list()[0]!;
    assert.equal(entry.state, 'pending');
    assert.equal(entry.attempts, 1);
    assert.equal(entry.lastAttemptAt, 1000);
    assert.equal(entry.lastStatus, 500);
    assert.equal(entry.lastError, 'webhook responded 500: boom');
    assert.equal(entry.nextAttemptAt, 1010);
    assert.equal(webhook.requests.length, 1);

    await outbox.flush();
    assert.equal(webhook.requests.length, 1);

    now = 1009;
    await outbox.flush();
    assert.equal(webhook.requests.length, 1);

    now = 1010;
    mode = 'fail-empty';
    await outbox.flush();
    entry = outbox.list()[0]!;
    assert.equal(entry.state, 'dead');
    assert.equal(entry.attempts, 2);
    assert.equal(entry.lastAttemptAt, 1010);
    assert.equal(entry.lastStatus, 503);
    assert.equal(entry.lastError, 'webhook responded 503');
    assert.equal(entry.nextAttemptAt, null);
    assert.equal(webhook.requests.length, 2);

    await outbox.flush();
    assert.equal(webhook.requests.length, 2);

    assert.equal(outbox.replay('d9'), null);

    now = 2000;
    mode = 'ok';
    const replayed = outbox.replay('d1');
    assert.equal(replayed?.state, 'pending');
    assert.equal(replayed?.attempts, 0);
    assert.equal(replayed?.nextAttemptAt, 2000);
    assert.equal(replayed?.lastError, null);
    assert.equal(replayed?.deliveredAt, null);
    assert.equal(outbox.counts().dead, 0);
    assert.equal(outbox.counts().pending, 1);
    assert.throws(
      () => outbox.replay('d1'),
      (error: unknown) =>
        (error as { code?: string }).code === 'E_VIEW_BAD_INPUT' &&
        (error as { status?: number }).status === 422,
    );

    await outbox.flush();
    const delivered = outbox.list('delivered')[0]!;
    assert.equal(delivered.attempts, 1);
    assert.equal(delivered.lastStatus, 200);
    assert.equal(delivered.deliveredAt, 2000);
    assert.equal(webhook.requests.length, 3);
    assert.throws(
      () => outbox.replay('d1'),
      (error: unknown) => (error as { code?: string }).code === 'E_VIEW_BAD_INPUT',
    );
  } finally {
    await webhook.close();
  }
});

test('WorkbenchOverviewAlertOutbox handles timeouts and injected fetch failures defensively', async () => {
  const slow = await startWebhook(async () => {
    await delay(250);
    return { status: 200, body: 'late' };
  });
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint({ url: slow.url, timeoutMs: 100, maxAttempts: 2 }),
    });
    outbox.enqueue(NOTIFICATION);
    await outbox.flush();
    const timedOut = outbox.list()[0]!;
    assert.equal(timedOut.state, 'pending');
    assert.equal(timedOut.attempts, 1);
    assert.equal(timedOut.lastStatus, null);
    assert.equal(typeof timedOut.lastError, 'string');
    assert.ok((timedOut.lastError ?? '').length > 0);
  } finally {
    await delay(300);
    await slow.close();
  }

  const failures: [() => Promise<unknown>, string][] = [
    [() => Promise.reject(''), 'webhook delivery failed'],
    [() => Promise.reject('plain failure'), 'plain failure'],
    [
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.reject(new Error('body lost')),
        }),
      'body lost',
    ],
    [
      () =>
        Promise.resolve({
          ok: false,
          status: 502,
          text: () => Promise.resolve('x'.repeat(400)),
        }),
      `webhook responded 502: ${'x'.repeat(200)}`,
    ],
  ];
  for (const [fakeFetch, expectedError] of failures) {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint(),
      fetch: fakeFetch as unknown as typeof fetch,
    });
    outbox.enqueue(NOTIFICATION);
    await outbox.flush();
    const failed = outbox.list()[0]!;
    assert.equal(failed.state, 'pending');
    assert.equal(failed.lastStatus, expectedError.startsWith('webhook responded 502') ? 502 : null);
    assert.equal(failed.lastError, expectedError);
  }
});

test('WorkbenchOverviewAlertOutbox skips an in-flight delivery evicted while awaiting the network', async () => {
  let outbox: WorkbenchOverviewAlertOutbox | null = null;
  let calls = 0;
  const fakeFetch = (): Promise<{
    ok: boolean;
    status: number;
    text: () => Promise<string>;
  }> => {
    calls += 1;
    if (calls === 1) {
      for (let index = 0; index < MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES; index += 1) {
        outbox?.enqueue(NOTIFICATION);
      }
    }
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('') });
  };
  outbox = new WorkbenchOverviewAlertOutbox({
    endpoint: endpoint(),
    fetch: fakeFetch as unknown as typeof fetch,
  });
  for (let index = 0; index < MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES; index += 1) {
    outbox.enqueue(NOTIFICATION);
  }
  await outbox.flush();
  const entries = outbox.list();
  assert.equal(entries.length, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES);
  assert.equal(entries.some((entry) => entry.deliveryId === 'd1'), false);
  assert.equal(calls, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES);
});

test('WorkbenchOverviewAlertOutbox tolerates blocked parents and rename failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-outbox-fail-'));
  try {
    const blocked = join(dir, 'blocked');
    writeFileSync(blocked, 'not a directory');
    const blockedOutbox = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint(),
      filePath: join(blocked, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE),
    });
    blockedOutbox.enqueue(NOTIFICATION);
    assert.equal(existsSync(join(blocked, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE)), false);
    assert.equal(blockedOutbox.list().length, 1);

    const targetDirectory = join(dir, 'target-is-directory');
    mkdirSync(targetDirectory);
    const renameFailing = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint(),
      filePath: targetDirectory,
    });
    renameFailing.enqueue(NOTIFICATION);
    assert.deepEqual(readdirSync(dir).sort(), ['blocked', 'target-is-directory']);
    assert.equal(readdirSync(targetDirectory).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseWorkbenchOverviewAlertNotifyOptions validates receivers, routes and inhibitions', () => {
  const parsed = parseWorkbenchOverviewAlertNotifyOptions({
    receivers: [
      { name: 'default', url: 'http://127.0.0.1:9/hook' },
      {
        name: 'ops',
        url: 'https://ops.example.test/hook',
        token: 'tok',
        secret: 'sec',
        timeoutMs: 100,
        maxAttempts: 1,
        baseDelayMs: 10,
        repeatIntervalMs: 500,
      },
    ],
    routes: [
      { receiver: 'ops', ruleId: 'errors' },
      { receiver: 'default', severity: 'critical' },
      {
        receiver: 'ops',
        matchers: [{ label: 'metric', operator: '=~', value: 'queries\\.errors' }],
        continue: true,
      },
    ],
    inhibitions: [{ sourceRuleId: 'down', targetRuleId: 'errors' }],
  });
  assert.deepEqual(parsed.receivers, [
    {
      name: 'default',
      url: 'http://127.0.0.1:9/hook',
      token: null,
      secret: null,
      email: null,
      timeoutMs: DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
      maxAttempts: DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
      baseDelayMs: DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
      retryJitterMs: 0,
      format: 'json',
      repeatIntervalMs: 0,
    },
    {
      name: 'ops',
      url: 'https://ops.example.test/hook',
      token: 'tok',
      secret: 'sec',
      email: null,
      timeoutMs: 100,
      maxAttempts: 1,
      baseDelayMs: 10,
      retryJitterMs: 0,
      format: 'json',
      repeatIntervalMs: 500,
    },
  ]);
  assert.deepEqual(parsed.routes, [
    { receiver: 'ops', ruleId: 'errors', severity: null, matchers: [], continue: false, children: [] },
    { receiver: 'default', ruleId: null, severity: 'critical', matchers: [], continue: false, children: [] },
    {
      receiver: 'ops',
      ruleId: null,
      severity: null,
      matchers: [{ label: 'metric', operator: '=~', value: 'queries\\.errors' }],
      continue: true,
      children: [],
    },
  ]);
  assert.deepEqual(parsed.inhibitions, [
    {
      sourceMatchers: [{ label: 'alertname', operator: '=', value: 'down' }],
      targetMatchers: [{ label: 'alertname', operator: '=', value: 'errors' }],
      equalLabels: [],
    },
  ]);
  assert.equal(Object.isFrozen(parsed.receivers), true);
  assert.equal(Object.isFrozen(parsed.receivers[0]), true);
  assert.equal(Object.isFrozen(parsed.routes), true);
  assert.equal(Object.isFrozen(parsed.routes[0]), true);
  assert.equal(Object.isFrozen(parsed.inhibitions), true);
  assert.equal(Object.isFrozen(parsed.inhibitions[0]), true);

  const nested = parseWorkbenchOverviewAlertNotifyOptions({
    receivers: [
      { name: 'default', url: 'http://127.0.0.1:9/hook' },
      { name: 'ops', url: 'http://127.0.0.1:9/hook' },
      { name: 'pager', url: 'http://127.0.0.1:9/hook' },
    ],
    routes: [
      {
        severity: 'critical',
        receiver: 'default',
        children: [
          { receiver: 'ops', ruleId: 'errors' },
          { receiver: 'pager', matchers: [{ label: 'metric', operator: '=', value: 'queries.total' }] },
        ],
      },
      {
        severity: 'warning',
        receiver: null,
        children: [{ receiver: 'ops', ruleId: 'warn-errors' }],
      },
    ],
  });
  assert.deepEqual(nested.routes, [
    {
      receiver: 'default',
      ruleId: null,
      severity: 'critical',
      matchers: [],
      continue: false,
      children: [
        { receiver: 'ops', ruleId: 'errors', severity: null, matchers: [], continue: false, children: [] },
        {
          receiver: 'pager',
          ruleId: null,
          severity: null,
          matchers: [{ label: 'metric', operator: '=', value: 'queries.total' }],
          continue: false,
          children: [],
        },
      ],
    },
    {
      receiver: null,
      ruleId: null,
      severity: 'warning',
      matchers: [],
      continue: false,
      children: [
        {
          receiver: 'ops',
          ruleId: 'warn-errors',
          severity: null,
          matchers: [],
          continue: false,
          children: [],
        },
      ],
    },
  ]);
  assert.equal(Object.isFrozen(nested.routes[0]!.children), true);
  assert.equal(Object.isFrozen(nested.routes[0]!.children[0]), true);

  const minimal = parseWorkbenchOverviewAlertNotifyOptions({
    receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
  });
  assert.deepEqual(minimal.routes, []);
  assert.deepEqual(minimal.inhibitions, []);

  const matcherInhibitions = parseWorkbenchOverviewAlertNotifyOptions({
    receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
    inhibitions: [
      {
        sourceMatchers: [{ label: 'severity', operator: '=', value: 'critical' }],
        targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }],
        equalLabels: ['metric', 'comparator'],
      },
      { sourceMatchers: [{ label: 'alertname', operator: '=~', value: 'down.*' }] },
      {
        sourceMatchers: [{ label: 'alertname', operator: '=', value: 'down' }],
        targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }],
      },
    ],
  });
  assert.deepEqual(matcherInhibitions.inhibitions, [
    {
      sourceMatchers: [{ label: 'severity', operator: '=', value: 'critical' }],
      targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }],
      equalLabels: ['metric', 'comparator'],
    },
    {
      sourceMatchers: [{ label: 'alertname', operator: '=~', value: 'down.*' }],
      targetMatchers: [],
      equalLabels: [],
    },
    {
      sourceMatchers: [{ label: 'alertname', operator: '=', value: 'down' }],
      targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }],
      equalLabels: [],
    },
  ]);

  const rejected: [unknown, string][] = [
    [{ receivers: 'nope' }, 'overviewAlertNotify.receivers'],
    [{ receivers: [] }, 'overviewAlertNotify.receivers'],
    [
      {
        receivers: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS + 1 }, (_, index) => ({
          name: `r${index}`,
          url: 'http://127.0.0.1:9/hook',
        })),
      },
      'overviewAlertNotify.receivers',
    ],
    [{ receivers: [null] }, 'overviewAlertNotify.receivers[0]'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', extra: true }] }, 'overviewAlertNotify.receivers[0]'],
    [{ receivers: [{ name: 'Default', url: 'http://127.0.0.1:9/hook' }] }, 'overviewAlertNotify.receivers[0].name'],
    [{ receivers: [{ name: 'a b', url: 'http://127.0.0.1:9/hook' }] }, 'overviewAlertNotify.receivers[0].name'],
    [{ receivers: [{ name: 5, url: 'http://127.0.0.1:9/hook' }] }, 'overviewAlertNotify.receivers[0].name'],
    [
      {
        receivers: [
          { name: 'ops', url: 'http://127.0.0.1:9/hook' },
          { name: 'ops', url: 'http://127.0.0.1:9/hook' },
        ],
      },
      'overviewAlertNotify.receivers[1].name',
    ],
    [{ receivers: [{ name: 'default', url: 'ftp://127.0.0.1/hook' }] }, 'overviewAlertNotify.receivers[0].url'],
    [{ receivers: [{ name: 'default' }] }, 'overviewAlertNotify.receivers[0].url'],
    [{ receivers: [{ name: 'default', url: 'http://user:pass@127.0.0.1/hook' }] }, 'overviewAlertNotify.receivers[0].url'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', token: 'a b' }] }, 'overviewAlertNotify.receivers[0].token'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', secret: '' }] }, 'overviewAlertNotify.receivers[0].secret'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', timeoutMs: 99 }] }, 'overviewAlertNotify.receivers[0].timeoutMs'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', maxAttempts: 11 }] }, 'overviewAlertNotify.receivers[0].maxAttempts'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', baseDelayMs: 9 }] }, 'overviewAlertNotify.receivers[0].baseDelayMs'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', repeatIntervalMs: -1 }] }, 'overviewAlertNotify.receivers[0].repeatIntervalMs'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', repeatIntervalMs: 604_800_001 }] }, 'overviewAlertNotify.receivers[0].repeatIntervalMs'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', repeatIntervalMs: 1.5 }] }, 'overviewAlertNotify.receivers[0].repeatIntervalMs'],
    [{ url: 'http://127.0.0.1:9/hook', receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }] }, 'overviewAlertNotify'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], routes: 'nope' }, 'overviewAlertNotify.routes'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], routes: [null] }, 'overviewAlertNotify.routes[0]'],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], routes: [{ receiver: 'ghost', ruleId: 'errors' }] },
      'overviewAlertNotify.routes[0].receiver',
    ],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], routes: [{ receiver: 5, ruleId: 'errors' }] },
      'overviewAlertNotify.routes[0].receiver',
    ],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], routes: [{ receiver: 'default', ruleId: 'BAD RULE' }] },
      'overviewAlertNotify.routes[0].ruleId',
    ],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], routes: [{ receiver: 'default', ruleId: 5 }] },
      'overviewAlertNotify.routes[0].ruleId',
    ],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], routes: [{ receiver: 'default', severity: 'info' }] },
      'overviewAlertNotify.routes[0].severity',
    ],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], routes: [{ receiver: 'default' }] }, 'overviewAlertNotify.routes[0]'],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], routes: [{ receiver: 'default', ruleId: 'errors', extra: true }] },
      'overviewAlertNotify.routes[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [
          { receiver: 'default', ruleId: 'errors' },
          { receiver: 'default', ruleId: 'errors' },
        ],
      },
      'overviewAlertNotify.routes[1]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES + 1 }, (_, index) => ({
          receiver: 'default',
          ruleId: `r${index}`,
        })),
      },
      'overviewAlertNotify.routes',
    ],
    [
      { receivers: [{ name: 'ops', url: 'http://127.0.0.1:9/hook' }], routes: [{ receiver: 'ops', ruleId: 'errors' }] },
      'overviewAlertNotify.routes',
    ],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], inhibitions: 'nope' }, 'overviewAlertNotify.inhibitions'],
    [{ receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], inhibitions: [null] }, 'overviewAlertNotify.inhibitions[0]'],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], inhibitions: [{ sourceRuleId: 'down', targetRuleId: 'down' }] },
      'overviewAlertNotify.inhibitions[0]',
    ],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], inhibitions: [{ sourceRuleId: 'BAD', targetRuleId: 'errors' }] },
      'overviewAlertNotify.inhibitions[0].sourceRuleId',
    ],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], inhibitions: [{ sourceRuleId: 'down', targetRuleId: 'BAD' }] },
      'overviewAlertNotify.inhibitions[0].targetRuleId',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [{ receiver: 'default', matchers: 'metric=x' }],
      },
      'overviewAlertNotify.routes[0].matchers',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [
          {
            receiver: 'default',
            matchers: Array.from({ length: 17 }, (_, index) => ({
              label: 'metric',
              operator: '=',
              value: `v${index}`,
            })),
          },
        ],
      },
      'overviewAlertNotify.routes[0].matchers',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [{ receiver: 'default', matchers: [{ label: 'unknown', operator: '=', value: 'x' }] }],
      },
      'overviewAlertNotify.routes[0].matchers[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [
          {
            receiver: 'default',
            matchers: [
              { label: 'metric', operator: '=', value: 'x' },
              { label: 'metric', operator: '=', value: 'x' },
            ],
          },
        ],
      },
      'overviewAlertNotify.routes[0].matchers[1]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [
          { receiver: 'default', ruleId: 'errors' },
          { receiver: 'default', ruleId: 'errors' },
        ],
      },
      'overviewAlertNotify.routes[1]',
    ],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }], inhibitions: [{ sourceRuleId: 5, targetRuleId: 'errors' }] },
      'overviewAlertNotify.inhibitions[0].sourceRuleId',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [{ sourceRuleId: 'down', targetRuleId: 'errors', extra: true }],
      },
      'overviewAlertNotify.inhibitions[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [
          { sourceRuleId: 'down', targetRuleId: 'errors' },
          { sourceRuleId: 'down', targetRuleId: 'errors' },
        ],
      },
      'overviewAlertNotify.inhibitions[1]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS + 1 }, (_, index) => ({
          sourceRuleId: `s${index}`,
          targetRuleId: 'errors',
        })),
      },
      'overviewAlertNotify.inhibitions',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [{ receiver: 'default', ruleId: 'errors', continue: 'yes' }],
      },
      'overviewAlertNotify.routes[0].continue',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [
          {
            sourceRuleId: 'down',
            targetRuleId: 'errors',
            sourceMatchers: [{ label: 'severity', operator: '=', value: 'critical' }],
          },
        ],
      },
      'overviewAlertNotify.inhibitions[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [{ equalLabels: ['metric'] }],
      },
      'overviewAlertNotify.inhibitions[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [{ sourceMatchers: 'nope' }],
      },
      'overviewAlertNotify.inhibitions[0].sourceMatchers',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [
          { sourceMatchers: Array.from({ length: 17 }, (_, index) => ({ label: 'metric', operator: '=', value: `v${index}` })) },
        ],
      },
      'overviewAlertNotify.inhibitions[0].sourceMatchers',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [{ sourceMatchers: [{ label: 'unknown', operator: '=', value: 'x' }] }],
      },
      'overviewAlertNotify.inhibitions[0].sourceMatchers[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [
          {
            sourceMatchers: [
              { label: 'severity', operator: '=', value: 'critical' },
              { label: 'severity', operator: '=', value: 'critical' },
            ],
          },
        ],
      },
      'overviewAlertNotify.inhibitions[0].sourceMatchers[1]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [{ targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }], equalLabels: 'metric' }],
      },
      'overviewAlertNotify.inhibitions[0].equalLabels',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [{ targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }], equalLabels: ['alertname'] }],
      },
      'overviewAlertNotify.inhibitions[0].equalLabels[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [{ targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }], equalLabels: ['metric', 'metric'] }],
      },
      'overviewAlertNotify.inhibitions[0].equalLabels[1]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [{ targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }], equalLabels: [5] }],
      },
      'overviewAlertNotify.inhibitions[0].equalLabels[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        inhibitions: [
          {
            sourceMatchers: [{ label: 'alertname', operator: '=', value: 'errors' }],
            targetMatchers: [{ label: 'alertname', operator: '=', value: 'errors' }],
          },
        ],
      },
      'overviewAlertNotify.inhibitions[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [{ ruleId: 'errors' }],
      },
      'overviewAlertNotify.routes[0].receiver',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [{ ruleId: 'errors', children: [] }],
      },
      'overviewAlertNotify.routes[0].receiver',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [{ severity: 'critical', receiver: 'default', children: 'nope' }],
      },
      'overviewAlertNotify.routes[0].children',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [{ severity: 'critical', receiver: 'default', children: [null] }],
      },
      'overviewAlertNotify.routes[0].children[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [
          {
            severity: 'critical',
            receiver: 'default',
            children: [{ receiver: 'ghost', ruleId: 'errors' }],
          },
        ],
      },
      'overviewAlertNotify.routes[0].children[0].receiver',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [
          {
            severity: 'critical',
            receiver: 'default',
            children: [
              { receiver: 'default', ruleId: 'errors' },
              { receiver: 'default', ruleId: 'errors' },
            ],
          },
        ],
      },
      'overviewAlertNotify.routes[0].children[1]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [
          {
            severity: 'critical',
            receiver: 'default',
            children: [
              { receiver: 'default', ruleId: 'errors', extra: true },
            ],
          },
        ],
      },
      'overviewAlertNotify.routes[0].children[0]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [
          {
            severity: 'critical',
            receiver: 'default',
            children: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES }, (_, index) => ({
              receiver: 'default',
              ruleId: `r${index}`,
            })),
          },
        ],
      },
      'overviewAlertNotify.routes[0].children[63]',
    ],
    [
      {
        receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
        routes: [
          {
            severity: 'critical',
            receiver: 'default',
            children: [
              {
                severity: 'critical',
                receiver: 'default',
                children: [
                  {
                    severity: 'critical',
                    receiver: 'default',
                    children: [
                      {
                        severity: 'critical',
                        receiver: 'default',
                        children: [{ receiver: 'default', ruleId: 'errors' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      'overviewAlertNotify.routes[0].children[0].children[0].children[0].children',
    ],
  ];
  for (const [value, path] of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertNotifyOptions(value),
      (error: unknown) => isConfigError(error, path),
      JSON.stringify(value),
    );
  }
});

test('WorkbenchOverviewAlertOutbox tracks receivers, suppression reasons and last firing notices', () => {
  const outbox = new WorkbenchOverviewAlertOutbox({
    endpoint: parseWorkbenchOverviewAlertNotifyOptions({
      receivers: [
        { name: 'default', url: 'http://127.0.0.1:9/hook', maxAttempts: 2, baseDelayMs: 20 },
        { name: 'ops', url: 'http://127.0.0.1:9/ops', maxAttempts: 3, baseDelayMs: 30 },
        { name: 'pager', url: 'http://127.0.0.1:9/pager', repeatIntervalMs: 120 },
      ],
      routes: [{ receiver: 'ops', ruleId: 'errors' }],
    }),
    now: () => 1000,
  });
  const first = outbox.enqueue(NOTIFICATION);
  assert.equal(first.receiver, 'default');
  assert.equal(first.suppressedBy, null);
  assert.equal(first.maxAttempts, 2);

  const inhibited = outbox.enqueue(NOTIFICATION, { receiver: 'ops', inhibited: true });
  assert.equal(inhibited.state, 'suppressed');
  assert.equal(inhibited.suppressedBy, 'inhibition');
  assert.equal(inhibited.receiver, 'ops');
  assert.equal(inhibited.maxAttempts, 3);
  assert.equal(inhibited.attempts, 0);
  assert.equal(inhibited.nextAttemptAt, null);

  const both = outbox.enqueue(NOTIFICATION, { receiver: 'ops', silenced: true, inhibited: true });
  assert.equal(both.state, 'suppressed');
  assert.equal(both.suppressedBy, 'silence');

  assert.throws(
    () => outbox.enqueue(NOTIFICATION, { receiver: 'ghost' }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_BAD_INPUT' &&
      error.message.includes('ghost'),
  );

  assert.equal(outbox.lastFiringNotificationAt('errors', 'default'), 1000);
  assert.equal(outbox.lastFiringNotificationAt('errors', 'ops'), 1000);
  assert.equal(outbox.lastFiringNotificationAt('errors', 'pager'), null);
  assert.equal(outbox.lastFiringNotificationAt('latency', 'default'), null);

  const later = new WorkbenchOverviewAlertOutbox({
    endpoint: parseWorkbenchOverviewAlertNotifyOptions({
      receivers: [
        { name: 'default', url: 'http://127.0.0.1:9/hook' },
        { name: 'ops', url: 'http://127.0.0.1:9/ops' },
      ],
    }),
    now: () => 2000,
  });
  later.enqueue({ ...NOTIFICATION, event: 'resolved', firing: false });
  assert.equal(later.lastFiringNotificationAt('errors', 'default'), null);
  later.enqueue(NOTIFICATION, { receiver: 'ops', inhibited: true });
  assert.equal(later.lastFiringNotificationAt('errors', 'ops'), 2000);
  const latest = new WorkbenchOverviewAlertOutbox({
    endpoint: parseWorkbenchOverviewAlertNotifyOptions({
      receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook' }],
    }),
    now: () => 3000,
  });
  latest.enqueue(NOTIFICATION);
  assert.equal(latest.lastFiringNotificationAt('errors', 'default'), 3000);
});

test('WorkbenchOverviewAlertOutbox delivers each receiver with its own URL, credentials and budget', async () => {
  const opsHook = await startWebhook(() => ({ status: 202, body: 'ops accepted' }));
  const pagerHook = await startWebhook(() => ({ status: 500, body: 'pager down' }));
  try {
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint: parseWorkbenchOverviewAlertNotifyOptions({
        receivers: [
          { name: 'default', url: 'http://127.0.0.1:9/hook', maxAttempts: 1 },
          {
            name: 'ops',
            url: opsHook.url,
            token: 'ops-token',
            secret: 'ops-secret',
            timeoutMs: 500,
            maxAttempts: 2,
            baseDelayMs: 20,
          },
          { name: 'pager', url: pagerHook.url, timeoutMs: 500, maxAttempts: 1, baseDelayMs: 10 },
        ],
      }),
      now: () => 5000,
    });
    const opsEntry = outbox.enqueue(NOTIFICATION, { receiver: 'ops' });
    await outbox.flush();
    assert.equal(opsHook.requests.length, 1);
    assert.equal(opsHook.requests[0]?.headers['authorization'], 'Bearer ops-token');
    assert.equal(
      opsHook.requests[0]?.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER],
      `sha256=${createHmac('sha256', 'ops-secret').update(opsEntry.body).digest('hex')}`,
    );
    assert.equal(opsHook.requests[0]?.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], opsEntry.deliveryId);
    assert.equal(opsHook.requests[0]?.body, opsEntry.body);
    const delivered = outbox.list('delivered');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.receiver, 'ops');
    assert.equal(delivered[0]?.attempts, 1);
    assert.equal(delivered[0]?.lastStatus, 202);

    const pagerEntry = outbox.enqueue(NOTIFICATION, { receiver: 'pager' });
    await outbox.flush();
    assert.equal(pagerHook.requests.length, 1);
    assert.equal(pagerHook.requests[0]?.headers['authorization'], undefined);
    assert.equal(pagerHook.requests[0]?.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], undefined);
    assert.equal(pagerHook.requests[0]?.body, pagerEntry.body);
    const dead = outbox.list('dead');
    assert.equal(dead.length, 1);
    assert.equal(dead[0]?.receiver, 'pager');
    assert.equal(dead[0]?.attempts, 1);
    assert.equal(dead[0]?.maxAttempts, 1);
    assert.equal(dead[0]?.lastStatus, 500);
    assert.equal(dead[0]?.lastError, 'webhook responded 500: pager down');
  } finally {
    await opsHook.close();
    await pagerHook.close();
  }
});

test('WorkbenchOverviewAlertOutbox retries restored deliveries whose receiver is no longer configured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-outbox-receiver-gone-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  let now = 1000;
  let fetches = 0;
  try {
    const original = new WorkbenchOverviewAlertOutbox({
      endpoint: parseWorkbenchOverviewAlertNotifyOptions({
        receivers: [{ name: 'ops', url: 'http://127.0.0.1:9/ops', maxAttempts: 2, baseDelayMs: 20 }],
      }),
      filePath,
      now: () => now,
    });
    const entry = original.enqueue(NOTIFICATION, { receiver: 'ops' });
    assert.equal(entry.receiver, 'ops');

    const restored = new WorkbenchOverviewAlertOutbox({
      endpoint: endpoint(),
      filePath,
      now: () => now,
      fetch: () => {
        fetches += 1;
        return Promise.resolve(new Response('unexpected', { status: 200 }));
      },
    });
    assert.equal(restored.list()[0]?.receiver, 'ops');
    await restored.flush();
    const afterFirst = restored.list()[0]!;
    assert.equal(afterFirst.state, 'pending');
    assert.equal(afterFirst.attempts, 1);
    assert.equal(afterFirst.lastStatus, null);
    assert.equal(afterFirst.lastError, 'receiver ops is not configured');
    assert.equal(
      afterFirst.nextAttemptAt,
      1000 + DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
    );
    assert.equal(fetches, 0);

    now = afterFirst.nextAttemptAt!;
    await restored.flush();
    const afterSecond = restored.list()[0]!;
    assert.equal(afterSecond.state, 'dead');
    assert.equal(afterSecond.attempts, 2);
    assert.equal(afterSecond.lastError, 'receiver ops is not configured');
    assert.equal(afterSecond.nextAttemptAt, null);
    assert.equal(fetches, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkbenchOverviewAlertOutbox restores schema 2 terminal entries with receivers and suppression reasons', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-outbox-schema2-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
  const base = {
    ruleId: 'errors',
    event: 'firing',
    maxAttempts: 2,
    createdAt: 1,
    lastAttemptAt: 3,
  };
  const document = {
    schema: 2,
    sequence: 3,
    entries: [
      {
        ...base,
        deliveryId: 'd1',
        state: 'delivered',
        attempts: 1,
        body: '{"deliveryId":"d1"}',
        nextAttemptAt: null,
        lastStatus: 200,
        lastError: null,
        deliveredAt: 5,
        receiver: 'ops',
        suppressedBy: null,
      },
      {
        ...base,
        deliveryId: 'd2',
        state: 'dead',
        attempts: 2,
        body: '{"deliveryId":"d2"}',
        nextAttemptAt: null,
        lastStatus: 503,
        lastError: 'webhook responded 503',
        deliveredAt: null,
        receiver: 'default',
        suppressedBy: null,
      },
      {
        ...base,
        deliveryId: 'd3',
        state: 'suppressed',
        attempts: 0,
        body: '{"deliveryId":"d3"}',
        nextAttemptAt: null,
        lastStatus: null,
        lastError: null,
        deliveredAt: null,
        receiver: 'pager',
        suppressedBy: 'inhibition',
      },
    ],
  };
  try {
    writeFileSync(filePath, JSON.stringify(document));
    const loaded = new WorkbenchOverviewAlertOutbox({ endpoint: endpoint(), filePath });
    assert.deepEqual(
      loaded.list().map((entry) => [entry.deliveryId, entry.state, entry.receiver, entry.suppressedBy]),
      [
        ['d1', 'delivered', 'ops', null],
        ['d2', 'dead', 'default', null],
        ['d3', 'suppressed', 'pager', 'inhibition'],
      ],
    );
    const replayed = loaded.replay('d2');
    assert.equal(replayed?.state, 'pending');
    assert.equal(replayed?.receiver, 'default');
    assert.equal(replayed?.suppressedBy, null);
    loaded.enqueue(NOTIFICATION);
    const saved = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      entries: { deliveryId: string; receiver: string; suppressedBy: string | null }[];
    };
    assert.equal(saved.schema, WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA);
    assert.equal(saved.entries[3]?.deliveryId, 'd4');
    assert.equal(saved.entries[0]?.suppressedBy, null);
    assert.equal(saved.entries[2]?.suppressedBy, 'inhibition');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
