import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS,
  type WorkbenchOverviewAlertNotification,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_AUDIT_FILE,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SCHEMA,
  WorkbenchOverviewAlertAuditStore,
  type WorkbenchOverviewAlertAuditRecordInput,
} from '../src/http/workbench-overview-alert-audit.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_ROTATIONS_FILE,
  WORKBENCH_OVERVIEW_ALERT_ROTATIONS_SCHEMA,
  WorkbenchOverviewAlertSecretRotationStore,
} from '../src/http/workbench-overview-alert-rotations.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE,
  WorkbenchOverviewAlertReceiverStore,
} from '../src/http/workbench-overview-alert-receivers.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER,
  WORKBENCH_OVERVIEW_ALERT_SIGNATURE_PREVIOUS_HEADER,
  WorkbenchOverviewAlertOutbox,
  parseWorkbenchOverviewAlertNotifyOptions,
  type WorkbenchOverviewAlertReceiver,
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

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function isPersistFailed(error: unknown): boolean {
  return (
    error instanceof NovaError &&
    error.code === 'E_WORKBENCH_STATE_PERSIST_FAILED' &&
    error.status === 500
  );
}

function auditInput(
  overrides: Partial<WorkbenchOverviewAlertAuditRecordInput> = {},
): WorkbenchOverviewAlertAuditRecordInput {
  return {
    action: 'receiver.created',
    receiver: 'oncall',
    format: 'json',
    actor: 'root@platform',
    changedFields: [],
    expiresAt: null,
    ...overrides,
  };
}

function baselineReceivers(): readonly WorkbenchOverviewAlertReceiver[] {
  return parseWorkbenchOverviewAlertNotifyOptions({
    receivers: [
      {
        name: 'default',
        url: 'https://hooks.example.test/notify',
        token: 'bearer-secret',
        secret: 'hmac-secret',
        maxAttempts: 2,
        baseDelayMs: 50,
        retryJitterMs: 10,
        repeatIntervalMs: 60_000,
      },
      { name: 'ops', url: 'http://127.0.0.1:9/alerts', format: 'slack', timeoutMs: 900 },
    ],
  }).receivers;
}

function sign(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function startWebhook(): Promise<{
  url: string;
  requests: CapturedRequest[];
  close(): Promise<void>;
}> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      });
      res.statusCode = 200;
      res.end('ok');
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(label: string, probe: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + 8_000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(15);
  }
  throw new Error(
    `timed out waiting for ${label}${lastError === null ? '' : `: ${String(lastError)}`}`,
  );
}

async function startServer(
  dir: string,
  options: Parameters<typeof createNovaServer>[1] = {},
): Promise<{ base: string; close: () => Promise<void> }> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close() {
      await server.close();
    },
  };
}

async function request(
  base: string,
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{
  status: number;
  text: string;
  body: { results?: unknown; code?: string; message?: string };
}> {
  const headers: Record<string, string> = { accept: 'application/json', ...options.headers };
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as { results?: unknown } };
}

test('audit store records, persists, trims and lists bounded events', () => {
  const memory = new WorkbenchOverviewAlertAuditStore();
  assert.deepEqual(memory.list(10), []);
  assert.equal(memory.size, 0);
  const first = memory.record(auditInput(), 1_000);
  assert.deepEqual(first, {
    sequence: 1,
    at: '1970-01-01T00:00:01.000Z',
    action: 'receiver.created',
    receiver: 'oncall',
    format: 'json',
    silenceId: null,
    actor: 'root@platform',
    changedFields: [],
    expiresAt: null,
    receiptStatus: null,
  });
  const silenceEvent = memory.record(
    auditInput({
      action: 'silence.created',
      receiver: null,
      format: null,
      silenceId: 'maintenance',
      changedFields: [],
    }),
    1_500,
  );
  assert.deepEqual(silenceEvent, {
    sequence: 2,
    at: '1970-01-01T00:00:01.500Z',
    action: 'silence.created',
    receiver: null,
    format: null,
    silenceId: 'maintenance',
    actor: 'root@platform',
    changedFields: [],
    expiresAt: null,
    receiptStatus: null,
  });
  assert.equal(first.sequence, 1);
  const second = memory.record(
    auditInput({
      action: 'receiver.secret-rotated',
      changedFields: ['secret'],
      expiresAt: '1970-01-02T00:00:00.000Z',
    }),
    2_000,
  );
  assert.equal(second.sequence, 3);
  assert.equal(memory.size, 3);
  assert.deepEqual(
    memory.list(1).map((event) => event.sequence),
    [3],
  );
  assert.deepEqual(
    memory.list(10).map((event) => event.sequence),
    [3, 2, 1],
  );
  assert.equal(Object.isFrozen(memory.list(10)), true);
  for (const limit of [0, -1, 1.5, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS + 1, Number.NaN]) {
    assert.throws(() => memory.list(limit), RangeError, String(limit));
  }

  // Trim to the bound, keeping the most recent events.
  const bounded = new WorkbenchOverviewAlertAuditStore();
  for (let index = 0; index < MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS + 3; index += 1) {
    bounded.record(auditInput({ receiver: `r${String(index).padStart(3, '0')}` }), index + 1);
  }
  assert.equal(bounded.size, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS);
  const newest = bounded.list(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS);
  assert.equal(newest[0]!.sequence, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS + 3);
  assert.equal(newest[newest.length - 1]!.sequence, 4);

  // A rejected event leaves the sequence and trail untouched.
  assert.throws(
    () => memory.record(auditInput({ actor: 'a'.repeat(200) }), 3_000),
    (error: unknown) => isBadInput(error),
  );
  assert.equal(memory.size, 3);
  assert.equal(memory.record(auditInput(), 4_000).sequence, 4);

  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-audit-store-'));
  try {
    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_AUDIT_FILE);
    const stored = new WorkbenchOverviewAlertAuditStore({ filePath });
    stored.record(auditInput(), 1_700_000_000_000);
    stored.record(auditInput({ action: 'receiver.deleted' }), 1_700_000_001_000);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      sequence: number;
      events: { sequence: number; action: string }[];
    };
    assert.equal(document.schema, WORKBENCH_OVERVIEW_ALERT_AUDIT_SCHEMA);
    assert.equal(document.sequence, 2);
    assert.deepEqual(document.events.map((event) => event.action), [
      'receiver.created',
      'receiver.deleted',
    ]);
    const reloaded = new WorkbenchOverviewAlertAuditStore({ filePath });
    assert.equal(reloaded.size, 2);
    assert.deepEqual(reloaded.list(2), stored.list(2));
    assert.equal(reloaded.record(auditInput(), 1_700_000_002_000).sequence, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit store pages and filters events through validated queries', () => {
  const store = new WorkbenchOverviewAlertAuditStore();
  const record = (
    action: WorkbenchOverviewAlertAuditRecordInput['action'],
    receiver: string,
    actor: string,
    now: number,
  ) =>
    store.record(
      auditInput({ action, receiver, actor, changedFields: [], expiresAt: null }),
      now,
    );
  record('receiver.created', 'oncall', 'alice@ops', 1_000);
  record('receiver.replaced', 'pager', 'bob@ops', 2_000);
  record('receiver.deleted', 'pager', 'bob@ops', 3_000);
  record('delivery.replayed', 'oncall', 'alice@ops', 4_000);

  const all = store.page({});
  assert.deepEqual(all.events.map((event) => event.sequence), [4, 3, 2, 1]);
  assert.equal(all.matched, 4);
  assert.equal(all.total, 4);
  assert.equal(all.nextBefore, null);
  assert.equal(Object.isFrozen(all), true);
  assert.equal(Object.isFrozen(all.events), true);

  const firstPage = store.page({ limit: '2' });
  assert.deepEqual(firstPage.events.map((event) => event.sequence), [4, 3]);
  assert.equal(firstPage.matched, 4);
  assert.equal(firstPage.total, 4);
  assert.equal(firstPage.nextBefore, 3);

  const secondPage = store.page({ limit: 2, before: '3' });
  assert.deepEqual(secondPage.events.map((event) => event.sequence), [2, 1]);
  assert.equal(secondPage.matched, 4);
  assert.equal(secondPage.nextBefore, null);

  const byAction = store.page({ action: 'delivery.replayed' });
  assert.deepEqual(byAction.events.map((event) => event.sequence), [4]);
  assert.equal(byAction.matched, 1);
  assert.equal(byAction.total, 4);

  const byReceiver = store.page({ receiver: 'pager' });
  assert.deepEqual(byReceiver.events.map((event) => event.sequence), [3, 2]);

  const byActor = store.page({ actor: 'alice@ops', limit: '1' });
  assert.deepEqual(byActor.events.map((event) => event.sequence), [4]);
  assert.equal(byActor.matched, 2);
  assert.equal(byActor.nextBefore, 4);

  const byTime = store.page({
    since: new Date(2_500).toISOString(),
    until: new Date(4_000).toISOString(),
  });
  assert.deepEqual(byTime.events.map((event) => event.sequence), [4, 3]);

  assert.throws(
    () => store.page({ limit: '0' }),
    (error: unknown) => isBadInput(error),
  );
  assert.throws(
    () => store.page({ before: 'nope' }),
    (error: unknown) => isBadInput(error),
  );
  assert.throws(
    () => store.page({ action: 'receiver.rotated' as never }),
    (error: unknown) => isBadInput(error),
  );
});

test('audit store tolerates corrupt documents and unwritable paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-audit-corrupt-'));
  try {
    const valid = {
      sequence: 2,
      events: [
        {
          sequence: 1,
          at: '2026-01-01T00:00:00.000Z',
          action: 'receiver.created',
          receiver: 'oncall',
          format: 'json',
          actor: 'root@platform',
          changedFields: [],
          expiresAt: null,
        },
        {
          sequence: 2,
          at: '2026-01-01T00:00:01.000Z',
          action: 'receiver.deleted',
          receiver: 'oncall',
          format: 'json',
          actor: 'root@platform',
          changedFields: [],
          expiresAt: null,
        },
      ],
    };
    const documents: unknown[] = [
      'not json',
      null,
      [],
      { schema: 2, sequence: 0, events: [] },
      { schema: 1, sequence: 0, events: [], extra: true },
      { schema: 1, sequence: -1, events: [] },
      { schema: 1, sequence: '0', events: [] },
      { schema: 1, sequence: 0, events: 'nope' },
      { schema: 1, sequence: 0, events: [{}] },
      { schema: 1, sequence: 3, events: [] },
      { schema: 1, sequence: 2, events: valid.events.slice(0, 1) },
      { schema: 1, sequence: 3, events: valid.events },
      {
        schema: 1,
        sequence: 3,
        events: [
          valid.events[0],
          { ...valid.events[0], sequence: 1 },
          { ...valid.events[1], sequence: 3 },
        ],
      },
    ];
    for (const [index, document] of documents.entries()) {
      const filePath = join(dir, `corrupt-${index}.json`);
      writeFileSync(filePath, typeof document === 'string' ? document : JSON.stringify(document));
      const store = new WorkbenchOverviewAlertAuditStore({ filePath });
      assert.equal(store.size, 0, `document ${index}`);
      assert.deepEqual(store.list(5), [], `document ${index}`);
    }
    const emptyPath = join(dir, 'empty.json');
    writeFileSync(emptyPath, JSON.stringify({ schema: 1, sequence: 0, events: [] }));
    const emptyStore = new WorkbenchOverviewAlertAuditStore({ filePath: emptyPath });
    assert.equal(emptyStore.size, 0);

    // Rename failure: the document path is an existing directory.
    const blocked = join(dir, 'blocked');
    mkdirSync(blocked);
    const blockedStore = new WorkbenchOverviewAlertAuditStore({ filePath: blocked });
    assert.equal(blockedStore.record(auditInput(), 1_000).sequence, 1);
    assert.equal(blockedStore.size, 1);

    // Directory creation failure: the parent path is an existing file.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const parentBlocked = new WorkbenchOverviewAlertAuditStore({
      filePath: join(blocker, 'audit.json'),
    });
    assert.equal(parentBlocked.record(auditInput(), 1_000).sequence, 1);
    assert.equal(parentBlocked.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation store stores, prunes, persists and rejects malformed entries', () => {
  const memory = new WorkbenchOverviewAlertSecretRotationStore();
  assert.deepEqual(memory.list(0), []);
  const first = {
    receiver: 'oncall',
    previousSecret: 'first-secret',
    expiresAt: 5_000,
  };
  const second = { receiver: 'ops', previousSecret: 'second-secret', expiresAt: 9_000 };
  const stored = memory.set(first, 1_000);
  assert.deepEqual(stored, [first]);
  assert.equal(Object.isFrozen(stored), true);
  assert.deepEqual(memory.set(second, 1_000), [first, second]);
  assert.deepEqual(
    memory.set({ receiver: 'oncall', previousSecret: 'rotated-again', expiresAt: 6_000 }, 1_000),
    [
      { receiver: 'ops', previousSecret: 'second-secret', expiresAt: 9_000 },
      { receiver: 'oncall', previousSecret: 'rotated-again', expiresAt: 6_000 },
    ],
  );
  assert.equal(memory.remove('missing', 1_000), false);
  assert.equal(memory.remove('ops', 1_000), true);
  assert.deepEqual(memory.list(1_000).map((rotation) => rotation.receiver), ['oncall']);
  // Expiry pruning drops and rewrites.
  assert.deepEqual(memory.list(6_000).map((rotation) => rotation.receiver), []);
  assert.deepEqual(memory.set(second, 1_500).map((rotation) => rotation.receiver), ['ops']);
  assert.deepEqual(memory.set(first, 1_500).map((rotation) => rotation.receiver), ['ops', 'oncall']);
  assert.deepEqual(memory.list(6_000).map((rotation) => rotation.receiver), ['ops']);
  assert.deepEqual(memory.list(9_000).map((rotation) => rotation.receiver), []);
  assert.throws(
    () => memory.set(null as never, 1_000),
    (error: unknown) => isBadInput(error),
  );
  assert.throws(
    () => memory.set({ receiver: 'BAD', previousSecret: 'x', expiresAt: 1 }, 1_000),
    (error: unknown) => isBadInput(error),
  );

  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-rotations-store-'));
  try {
    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_ROTATIONS_FILE);
    const storedStore = new WorkbenchOverviewAlertSecretRotationStore({ filePath });
    storedStore.set(first, 1_000);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      rotations: { receiver: string; previousSecret: string; expiresAt: number }[];
    };
    assert.equal(document.schema, WORKBENCH_OVERVIEW_ALERT_ROTATIONS_SCHEMA);
    assert.deepEqual(document.rotations, [first]);
    const reloaded = new WorkbenchOverviewAlertSecretRotationStore({ filePath });
    assert.deepEqual(reloaded.list(1_000), [first]);
    // Pruning an expired entry rewrites the document without it.
    reloaded.list(5_000);
    const prunedDocument = JSON.parse(readFileSync(filePath, 'utf8')) as {
      rotations: unknown[];
    };
    assert.deepEqual(prunedDocument.rotations, []);

    const validEntry = { receiver: 'oncall', previousSecret: 'first-secret', expiresAt: 5_000 };
    const corrupt: unknown[] = [
      'not json',
      null,
      [],
      { schema: 2, rotations: [] },
      { schema: 1, rotations: [], extra: true },
      { schema: 1, rotations: 'nope' },
      {
        schema: 1,
        rotations: Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS + 1 }, (_, index) => ({
          receiver: `r${index}`,
          previousSecret: 'secret',
          expiresAt: 5_000,
        })),
      },
      { schema: 1, rotations: [null] },
      { schema: 1, rotations: [{ ...validEntry, extra: 1 }] },
      { schema: 1, rotations: [{ ...validEntry, receiver: 'BAD' }] },
      { schema: 1, rotations: [{ ...validEntry, previousSecret: '' }] },
      { schema: 1, rotations: [{ ...validEntry, previousSecret: 'x'.repeat(513) }] },
      { schema: 1, rotations: [{ ...validEntry, previousSecret: 'has space' }] },
      { schema: 1, rotations: [{ ...validEntry, previousSecret: 5 }] },
      { schema: 1, rotations: [{ ...validEntry, expiresAt: 0 }] },
      { schema: 1, rotations: [{ ...validEntry, expiresAt: 1.5 }] },
      { schema: 1, rotations: [{ ...validEntry, expiresAt: 'tomorrow' }] },
      { schema: 1, rotations: [validEntry, validEntry] },
    ];
    for (const [index, document] of corrupt.entries()) {
      const corruptPath = join(dir, `corrupt-${index}.json`);
      writeFileSync(corruptPath, typeof document === 'string' ? document : JSON.stringify(document));
      const store = new WorkbenchOverviewAlertSecretRotationStore({ filePath: corruptPath });
      assert.deepEqual(store.list(0), [], `document ${index}`);
    }

    const blocked = join(dir, 'blocked');
    mkdirSync(blocked);
    const blockedStore = new WorkbenchOverviewAlertSecretRotationStore({ filePath: blocked });
    blockedStore.set(first, 1_000);
    assert.equal(blockedStore.list(1_000).length, 1);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const parentBlocked = new WorkbenchOverviewAlertSecretRotationStore({
      filePath: join(blocker, 'rotations.json'),
    });
    parentBlocked.set(first, 1_000);
    assert.equal(parentBlocked.list(1_000).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receiver store replaceSecret rotates in place and validates', () => {
  const baselines = baselineReceivers();
  const memory = new WorkbenchOverviewAlertReceiverStore({ baselines });
  assert.equal(memory.replaceSecret('missing', 'next-secret'), null);
  assert.throws(
    () => memory.replaceSecret('default', 'bad secret'),
    (error: unknown) => isBadInput(error),
  );
  assert.equal(memory.list()[0]!.secret, 'hmac-secret');
  const rotated = memory.replaceSecret('default', 'next-secret');
  assert.ok(rotated !== null);
  assert.equal(rotated.secret, 'next-secret');
  assert.equal(rotated.token, 'bearer-secret');
  assert.equal(rotated.url, 'https://hooks.example.test/notify');
  assert.equal(memory.list()[0]!.secret, 'next-secret');

  const dir = mkdtempSync(join(tmpdir(), 'novadb-receiver-rotate-'));
  try {
    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE);
    const stored = new WorkbenchOverviewAlertReceiverStore({ baselines, filePath });
    stored.replaceSecret('default', 'persisted-secret');
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      receivers: { name: string; secret?: string }[];
    };
    assert.equal(document.receivers.find((entry) => entry.name === 'default')?.secret, 'persisted-secret');
    const reloaded = new WorkbenchOverviewAlertReceiverStore({ baselines: [], filePath });
    assert.equal(reloaded.list()[0]!.secret, 'persisted-secret');

    const blocked = join(dir, 'blocked');
    mkdirSync(blocked);
    const failing = new WorkbenchOverviewAlertReceiverStore({ baselines, filePath: blocked });
    assert.throws(
      () => failing.replaceSecret('default', 'unpersisted-secret'),
      (error: unknown) => isPersistFailed(error),
    );
    assert.equal(failing.list()[0]!.secret, 'hmac-secret');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox signs deliveries with the active rotation and drops expired ones', async () => {
  const webhook = await startWebhook();
  try {
    const endpoint = parseWorkbenchOverviewAlertNotifyOptions({
      receivers: [
        {
          name: 'default',
          url: webhook.url,
          secret: 'current-secret',
          maxAttempts: 1,
          timeoutMs: 500,
        },
      ],
    });
    let clock = 10_000;
    const outbox = new WorkbenchOverviewAlertOutbox({
      endpoint,
      now: () => clock,
      secretRotations: [
        { receiver: 'default', previousSecret: 'first-secret', expiresAt: 20_000 },
      ],
    });
    outbox.enqueue(NOTIFICATION);
    await outbox.flush();
    assert.equal(webhook.requests.length, 1);
    const first = webhook.requests[0]!;
    assert.equal(first.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], sign('current-secret', first.body));
    assert.equal(
      first.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_PREVIOUS_HEADER],
      sign('first-secret', first.body),
    );

    // A rotation whose window ended no longer signs deliveries.
    outbox.updateSecretRotations([
      { receiver: 'default', previousSecret: 'first-secret', expiresAt: 20_000 },
    ]);
    clock = 20_000;
    outbox.enqueue(NOTIFICATION);
    await outbox.flush();
    const second = webhook.requests[1]!;
    assert.equal(second.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], sign('current-secret', second.body));
    assert.equal(second.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_PREVIOUS_HEADER], undefined);

    // Clearing rotations removes the previous signature header.
    outbox.updateSecretRotations([]);
    outbox.enqueue(NOTIFICATION);
    await outbox.flush();
    const third = webhook.requests[2]!;
    assert.equal(third.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], sign('current-secret', third.body));
    assert.equal(third.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_PREVIOUS_HEADER], undefined);

    // A receiver without a signing secret never carries signature headers.
    const unsignedEndpoint = parseWorkbenchOverviewAlertNotifyOptions({
      receivers: [
        {
          name: 'plain',
          url: webhook.url,
          maxAttempts: 1,
          timeoutMs: 500,
        },
      ],
    });
    const unsigned = new WorkbenchOverviewAlertOutbox({
      endpoint: unsignedEndpoint,
      now: () => clock,
      secretRotations: [{ receiver: 'plain', previousSecret: 'ignored', expiresAt: clock + 60_000 }],
    });
    unsigned.enqueue(NOTIFICATION, { receiver: 'plain' });
    await unsigned.flush();
    const fourth = webhook.requests[3]!;
    assert.equal(fourth.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], undefined);
    assert.equal(fourth.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_PREVIOUS_HEADER], undefined);
  } finally {
    await webhook.close();
  }
});

test('HTTP receiver mutations record audits and rotation signs deliveries with both secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-audit-http-'));
  const webhook = await startWebhook();
  let running: { base: string; close: () => Promise<void> } | null = null;
  try {
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'default',
            url: webhook.url,
            secret: 'legacy-secret',
            maxAttempts: 1,
            timeoutMs: 900,
          },
        ],
      },
    });
    const base = running.base;

    const empty = await request(base, 'GET', '/workbench/overview/alerts/audit');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.results, { events: [], matched: 0, total: 0, nextBefore: null });

    const created = await request(base, 'POST', '/workbench/overview/alerts/receivers', {
      body: {
        name: 'oncall',
        url: 'https://hooks.example.test/oncall',
        secret: 'first-secret',
      },
      headers: { 'x-novadb-principal': 'alice@example.test' },
    });
    assert.equal(created.status, 201);

    const createdPlain = await request(base, 'POST', '/workbench/overview/alerts/receivers', {
      body: { name: 'plain', url: 'https://hooks.example.test/plain' },
    });
    assert.equal(createdPlain.status, 201);

    const replaced = await request(base, 'PUT', '/workbench/overview/alerts/receivers/oncall', {
      body: {
        name: 'oncall',
        url: 'https://hooks.example.test/oncall',
        secret: 'second-secret',
        timeoutMs: 700,
      },
    });
    assert.equal(replaced.status, 200);

    const rotated = await request(
      base,
      'POST',
      '/workbench/overview/alerts/receivers/oncall/rotate-secret',
      { body: { windowMs: 60_000 }, headers: { 'x-novadb-principal': 'bob@example.test' } },
    );
    assert.equal(rotated.status, 200);
    const rotatedResults = rotated.body.results as {
      secret: string;
      expiresAt: string;
      receiver: { name: string; signed: boolean };
      management: { receiverCount: number };
    };
    assert.match(rotatedResults.secret, /^whsec_[0-9a-f]{48}$/);
    assert.equal(rotatedResults.receiver.name, 'oncall');
    assert.equal(rotatedResults.receiver.signed, true);
    assert.equal(rotatedResults.management.receiverCount, 3);
    assert.equal(
      Date.parse(rotatedResults.expiresAt) - Date.now() > 50_000,
      true,
    );
    const rotatedSecond = await request(base, 'POST', '/workbench/overview/alerts/receivers/oncall/rotate-secret');
    assert.equal(rotatedSecond.status, 200);
    const rotatedSecondResults = rotatedSecond.body.results as {
      secret: string;
      expiresAt: string;
    };
    assert.notEqual(rotatedSecondResults.secret, rotatedResults.secret);

    const audit = await request(base, 'GET', '/workbench/overview/alerts/audit');
    assert.equal(audit.status, 200);
    const events = (audit.body.results as { events: Record<string, unknown>[] }).events;
    assert.deepEqual(
      events.map((event) => event.action),
      [
        'receiver.secret-rotated',
        'receiver.secret-rotated',
        'receiver.replaced',
        'receiver.created',
        'receiver.created',
      ],
    );
    assert.deepEqual(
      events.map((event) => event.sequence),
      [5, 4, 3, 2, 1],
    );
    assert.equal(events[0]!.actor, 'root@platform');
    assert.equal(events[0]!.expiresAt, rotatedSecondResults.expiresAt);
    assert.deepEqual(events[0]!.changedFields, ['secret']);
    assert.equal(events[1]!.actor, 'bob@example.test');
    assert.equal(events[2]!.actor, 'root@platform');
    assert.deepEqual(events[2]!.changedFields, ['secret', 'timeoutMs']);
    assert.equal(events[3]!.actor, 'root@platform');
    assert.equal(events[4]!.actor, 'alice@example.test');
    assert.deepEqual(events[4]!.changedFields, []);
    const filteredByAction = await request(
      base,
      'GET',
      '/workbench/overview/alerts/audit?action=receiver.created',
    );
    assert.equal(filteredByAction.status, 200);
    const createdEvents = filteredByAction.body.results as {
      events: Record<string, unknown>[];
      matched: number;
      total: number;
      nextBefore: number | null;
    };
    assert.deepEqual(createdEvents.events.map((event) => event.sequence), [2, 1]);
    assert.equal(createdEvents.matched, 2);
    assert.equal(createdEvents.total, 5);
    assert.equal(createdEvents.nextBefore, null);

    const filteredByActor = await request(
      base,
      'GET',
      '/workbench/overview/alerts/audit?actor=bob%40example.test',
    );
    assert.equal(filteredByActor.status, 200);
    assert.deepEqual(
      (filteredByActor.body.results as { events: Record<string, unknown>[] }).events.map(
        (event) => event.sequence,
      ),
      [4],
    );

    const firstPage = await request(base, 'GET', '/workbench/overview/alerts/audit?limit=2');
    assert.equal(firstPage.status, 200);
    const firstPageResults = firstPage.body.results as {
      events: Record<string, unknown>[];
      matched: number;
      total: number;
      nextBefore: number | null;
    };
    assert.deepEqual(firstPageResults.events.map((event) => event.sequence), [5, 4]);
    assert.equal(firstPageResults.matched, 5);
    assert.equal(firstPageResults.nextBefore, 4);
    const olderPage = await request(
      base,
      'GET',
      `/workbench/overview/alerts/audit?limit=2&before=${String(firstPageResults.nextBefore)}`,
    );
    assert.equal(olderPage.status, 200);
    const olderResults = olderPage.body.results as {
      events: Record<string, unknown>[];
      matched: number;
      nextBefore: number | null;
    };
    assert.deepEqual(olderResults.events.map((event) => event.sequence), [3, 2]);
    assert.equal(olderResults.matched, 5);
    assert.equal(olderResults.nextBefore, 2);
    for (const query of [
      'action=receiver.rotated',
      'receiver=OnCall',
      'before=0',
      'actor=',
      'since=yesterday',
      'since=2026-12-31T02:00:00.000Z&until=2026-12-31T01:00:00.000Z',
    ]) {
      const rejected = await request(base, 'GET', `/workbench/overview/alerts/audit?${query}`);
      assert.equal(rejected.status, 422, query);
      assert.equal(rejected.body.code, 'E_VIEW_BAD_INPUT', query);
    }

    for (const secret of ['legacy-secret', 'first-secret', 'second-secret', rotatedResults.secret, rotatedSecondResults.secret]) {
      assert.equal(audit.text.includes(secret), false, secret);
      assert.equal(created.text.includes(secret), false, secret);
    }
    const receivers = await request(base, 'GET', '/workbench/overview/alerts/receivers');
    for (const secret of ['first-secret', 'second-secret', rotatedResults.secret, rotatedSecondResults.secret]) {
      assert.equal(receivers.text.includes(secret), false, secret);
    }

    const auditFile = join(dir, WORKBENCH_OVERVIEW_ALERT_AUDIT_FILE);
    assert.equal(statSync(auditFile).mode & 0o777, 0o600);
    const rotationsFile = join(dir, WORKBENCH_OVERVIEW_ALERT_ROTATIONS_FILE);
    assert.equal(statSync(rotationsFile).mode & 0o777, 0o600);
    const rotationsDocument = JSON.parse(readFileSync(rotationsFile, 'utf8')) as {
      schema: number;
      rotations: { receiver: string; previousSecret: string; expiresAt: number }[];
    };
    assert.equal(rotationsDocument.schema, WORKBENCH_OVERVIEW_ALERT_ROTATIONS_SCHEMA);
    assert.equal(rotationsDocument.rotations.length, 1);
    assert.equal(rotationsDocument.rotations[0]!.receiver, 'oncall');
    assert.equal(rotationsDocument.rotations[0]!.previousSecret, rotatedResults.secret);

    // Rotate the configured webhook receiver and observe both signature headers.
    const defaultRotated = await request(
      base,
      'POST',
      '/workbench/overview/alerts/receivers/default/rotate-secret',
    );
    assert.equal(defaultRotated.status, 200);
    const defaultSecret = (defaultRotated.body.results as { secret: string }).secret;

    const overview = await request(base, 'GET', '/workbench/overview');
    assert.equal(overview.status, 200);
    const total = (overview.body.results as { requests: { total: number } }).requests.total;
    const threshold = total + 20;
    const put = await request(base, 'PUT', '/workbench/overview/alerts', {
      body: {
        rules: [
          {
            id: 'requests-low',
            metric: 'requests.total',
            comparator: 'lt',
            threshold,
            severity: 'critical',
          },
        ],
      },
    });
    assert.equal(put.status, 200);
    assert.equal((await request(base, 'GET', '/workbench/overview/alerts')).status, 200);
    const firing = await waitFor('first webhook delivery', () =>
      Promise.resolve(webhook.requests[0] ?? null),
    );
    assert.equal(firing.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], sign(defaultSecret, firing.body));
    assert.equal(
      firing.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_PREVIOUS_HEADER],
      sign('legacy-secret', firing.body),
    );

    // Replacing the receiver clears its rotation; the next delivery signs only with the current secret.
    const replacedDefault = await request(
      base,
      'PUT',
      '/workbench/overview/alerts/receivers/default',
      {
        body: {
          name: 'default',
          url: webhook.url,
          secret: defaultSecret,
          timeoutMs: 700,
        },
      },
    );
    assert.equal(replacedDefault.status, 200);
    const clearedRotations = JSON.parse(readFileSync(rotationsFile, 'utf8')) as {
      rotations: { receiver: string }[];
    };
    assert.deepEqual(clearedRotations.rotations.map((entry) => entry.receiver), ['oncall']);
    const putSecond = await request(base, 'PUT', '/workbench/overview/alerts', {
      body: {
        rules: [
          {
            id: 'requests-low',
            metric: 'requests.total',
            comparator: 'lt',
            threshold,
            severity: 'critical',
          },
          {
            id: 'requests-low-2',
            metric: 'requests.total',
            comparator: 'lt',
            threshold,
            severity: 'warning',
          },
        ],
      },
    });
    assert.equal(putSecond.status, 200);
    assert.equal((await request(base, 'GET', '/workbench/overview/alerts')).status, 200);
    const second = await waitFor('second webhook delivery', () =>
      Promise.resolve(webhook.requests[1] ?? null),
    );
    assert.equal(second.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], sign(defaultSecret, second.body));
    assert.equal(second.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_PREVIOUS_HEADER], undefined);

    // Validation: rotating an unsigned or missing receiver, malformed names and bodies.
    const unsigned = await request(
      base,
      'POST',
      '/workbench/overview/alerts/receivers/plain/rotate-secret',
    );
    assert.equal(unsigned.status, 422);
    assert.equal(unsigned.body.code, 'E_VIEW_BAD_INPUT');
    const missing = await request(
      base,
      'POST',
      '/workbench/overview/alerts/receivers/nope/rotate-secret',
    );
    assert.equal(missing.status, 404);
    const badName = await request(
      base,
      'POST',
      '/workbench/overview/alerts/receivers/BAD/rotate-secret',
    );
    assert.equal(badName.status, 422);
    for (const body of [{ windowMs: 1_000 }, { windowMs: '90000' }, { extra: 1 }, null, []]) {
      const invalid = await request(
        base,
        'POST',
        '/workbench/overview/alerts/receivers/oncall/rotate-secret',
        { body },
      );
      assert.equal(invalid.status, 422, JSON.stringify(body));
    }
    const withQuery = await request(
      base,
      'POST',
      '/workbench/overview/alerts/receivers/oncall/rotate-secret?force=1',
    );
    assert.equal(withQuery.status, 400);

    // Deleting the receiver records a deletion event.
    const removed = await request(base, 'DELETE', '/workbench/overview/alerts/receivers/plain', {
      headers: { 'x-novadb-principal': 'carol@example.test' },
    });
    assert.equal(removed.status, 200);
    const afterDelete = await request(base, 'GET', '/workbench/overview/alerts/audit?limit=1');
    assert.equal(afterDelete.status, 200);
    const newest = (afterDelete.body.results as { events: Record<string, unknown>[] }).events;
    assert.equal(newest.length, 1);
    assert.equal(newest[0]!.action, 'receiver.deleted');
    assert.equal(newest[0]!.receiver, 'plain');
    assert.equal(newest[0]!.actor, 'carol@example.test');
    assert.deepEqual(newest[0]!.changedFields, []);
    for (const query of ['limit=0', 'limit=abc', 'limit=201']) {
      const limited = await request(base, 'GET', `/workbench/overview/alerts/audit?${query}`);
      assert.equal(limited.status, 422, query);
    }
    const unsupportedQuery = await request(
      base,
      'GET',
      '/workbench/overview/alerts/audit?state=all',
    );
    assert.equal(unsupportedQuery.status, 400);

    // Restart restores both the trail and the rotation table.
    await running.close();
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'default',
            url: webhook.url,
            secret: 'legacy-secret',
            maxAttempts: 1,
            timeoutMs: 900,
          },
        ],
      },
    });
    const restarted = await request(running.base, 'GET', '/workbench/overview/alerts/audit');
    assert.equal(restarted.status, 200);
    const restoredEvents = (restarted.body.results as { events: Record<string, unknown>[] }).events;
    assert.equal(restoredEvents.length >= events.length, true);
    assert.deepEqual(
      restoredEvents.slice(-events.length).map((event) => event.sequence),
      events.map((event) => event.sequence),
    );
    const reloadedRotations = JSON.parse(readFileSync(rotationsFile, 'utf8')) as {
      rotations: { receiver: string; previousSecret: string }[];
    };
    assert.equal(reloadedRotations.rotations[0]!.receiver, 'oncall');
    assert.equal(reloadedRotations.rotations[0]!.previousSecret, rotatedResults.secret);
  } finally {
    if (running !== null) await running.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP audit reads and rotations enforce roles and report missing configuration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-audit-roles-'));
  let plain: { base: string; close: () => Promise<void> } | null = null;
  let guarded: { base: string; close: () => Promise<void> } | null = null;
  try {
    plain = await startServer(dir);
    const noNotify = await request(plain.base, 'GET', '/workbench/overview/alerts/audit');
    assert.equal(noNotify.status, 200);
    assert.deepEqual(noNotify.body.results, {
      events: [],
      matched: 0,
      total: 0,
      nextBefore: null,
    });
    const plainNow = Date.now();
    const plainSilence = await request(plain.base, 'POST', '/workbench/overview/alerts/silences', {
      body: {
        id: 'plain-window',
        ruleId: null,
        startsAt: plainNow - 1_000,
        endsAt: plainNow + 60_000,
        reason: 'no receiver configured',
      },
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(plainSilence.status, 201);
    const plainAudit = await request(plain.base, 'GET', '/workbench/overview/alerts/audit');
    const plainEvents = (plainAudit.body.results as { events: Record<string, unknown>[] }).events;
    assert.equal(plainEvents.length, 1);
    assert.equal(plainEvents[0]!.action, 'silence.created');
    assert.equal(plainEvents[0]!.receiver, null);
    assert.equal(plainEvents[0]!.format, null);
    assert.equal(plainEvents[0]!.silenceId, 'plain-window');
    assert.equal(plainEvents[0]!.actor, 'alice@ops');
    const noWriter = await request(
      plain.base,
      'POST',
      '/workbench/overview/alerts/receivers/oncall/rotate-secret',
    );
    assert.equal(noWriter.status, 422);
    await plain.close();
    plain = null;

    const guardedDir = mkdtempSync(join(tmpdir(), 'novadb-alert-audit-roles2-'));
    try {
      guarded = await startServer(guardedDir, {
        overviewAlertNotify: {
          receivers: [
            {
              name: 'default',
              url: 'https://hooks.example.test/notify',
              secret: 'guard-secret',
            },
          ],
          routes: [{ receiver: 'default', ruleId: 'errors' }],
        },
        overviewAlertReadRoles: ['alert-viewer'],
        overviewAlertReceiverRoles: ['alert-admin'],
      });
      const readDenied = await request(guarded.base, 'GET', '/workbench/overview/alerts/audit');
      assert.equal(readDenied.status, 403);
      const readAllowed = await request(guarded.base, 'GET', '/workbench/overview/alerts/audit', {
        headers: { 'x-novadb-roles': 'alert-viewer' },
      });
      assert.equal(readAllowed.status, 200);
      const rotateDenied = await request(
        guarded.base,
        'POST',
        '/workbench/overview/alerts/receivers/default/rotate-secret',
      );
      assert.equal(rotateDenied.status, 403);
      const rotateAllowed = await request(
        guarded.base,
        'POST',
        '/workbench/overview/alerts/receivers/default/rotate-secret',
        { headers: { 'x-novadb-roles': 'alert-admin' } },
      );
      assert.equal(rotateAllowed.status, 200);
      const auditAfter = await request(guarded.base, 'GET', '/workbench/overview/alerts/audit', {
        headers: { 'x-novadb-roles': 'alert-viewer' },
      });
      const events = (auditAfter.body.results as { events: Record<string, unknown>[] }).events;
      assert.equal(events.length, 1);
      assert.equal(events[0]!.action, 'receiver.secret-rotated');

      const adminHeaders = { 'x-novadb-roles': 'alert-admin' };
      const putMissing = await request(
        guarded.base,
        'PUT',
        '/workbench/overview/alerts/receivers/missing',
        { body: { url: 'https://hooks.example.test/missing' }, headers: adminHeaders },
      );
      assert.equal(putMissing.status, 404);
      const deleteMissing = await request(
        guarded.base,
        'DELETE',
        '/workbench/overview/alerts/receivers/missing',
        { headers: adminHeaders },
      );
      assert.equal(deleteMissing.status, 404);
      const deleteReferenced = await request(
        guarded.base,
        'DELETE',
        '/workbench/overview/alerts/receivers/default',
        { headers: adminHeaders },
      );
      assert.equal(deleteReferenced.status, 409);
      assert.equal(deleteReferenced.body.code, 'E_VIEW_REFERENCED');
      const auditUnchanged = await request(guarded.base, 'GET', '/workbench/overview/alerts/audit', {
        headers: { 'x-novadb-roles': 'alert-viewer' },
      });
      assert.equal(
        (auditUnchanged.body.results as { events: unknown[] }).events.length,
        1,
      );
    } finally {
      if (guarded !== null) await guarded.close();
      rmSync(guardedDir, { recursive: true, force: true });
    }
  } finally {
    if (plain !== null) await plain.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('silence mutations record audit events that survive restart and filter by silence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silence-audit-'));
  let running: { base: string; close: () => Promise<void> } | null = null;
  const options = {
    overviewAlertNotify: {
      receivers: [
        { name: 'default', url: 'https://hooks.example.test/notify' },
      ],
    },
  };
  try {
    running = await startServer(dir, options);
    let base = running.base;
    const now = Date.now();
    const created = await request(base, 'POST', '/workbench/overview/alerts/silences', {
      body: {
        id: 'maintenance',
        ruleId: 'errors',
        startsAt: now - 1_000,
        endsAt: now + 60_000,
        reason: 'planned window',
      },
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(created.status, 201);

    const patched = await request(base, 'PATCH', '/workbench/overview/alerts/silences/maintenance', {
      body: { endsAt: now + 120_000, reason: 'extended window' },
      headers: { 'x-novadb-principal': 'bob@ops' },
    });
    assert.equal(patched.status, 200);

    const unchangedPatch = await request(base, 'PATCH', '/workbench/overview/alerts/silences/maintenance', {
      body: { endsAt: now + 120_000, reason: 'extended window' },
      headers: { 'x-novadb-principal': 'bob@ops' },
    });
    assert.equal(unchangedPatch.status, 200);

    const removed = await request(base, 'DELETE', '/workbench/overview/alerts/silences/maintenance', {
      headers: { 'x-novadb-principal': 'carol@ops' },
    });
    assert.equal(removed.status, 200);

    const anonymous = await request(base, 'POST', '/workbench/overview/alerts/silences', {
      body: {
        id: 'anonymous',
        ruleId: null,
        startsAt: now - 1_000,
        endsAt: now + 60_000,
        reason: 'no principal',
      },
    });
    assert.equal(anonymous.status, 201);
    const anonymousRemoved = await request(
      base,
      'DELETE',
      '/workbench/overview/alerts/silences/anonymous',
    );
    assert.equal(anonymousRemoved.status, 200);

    const missingPatch = await request(base, 'PATCH', '/workbench/overview/alerts/silences/ghost', {
      body: { endsAt: now + 60_000 },
    });
    assert.equal(missingPatch.status, 404);
    const missingDelete = await request(base, 'DELETE', '/workbench/overview/alerts/silences/ghost');
    assert.equal(missingDelete.status, 404);

    const audit = await request(base, 'GET', '/workbench/overview/alerts/audit');
    assert.equal(audit.status, 200);
    const page = audit.body.results as {
      events: Record<string, unknown>[];
      matched: number;
      total: number;
      nextBefore: number | null;
    };
    assert.deepEqual(
      page.events.map((event) => event.action),
      [
        'silence.deleted',
        'silence.created',
        'silence.deleted',
        'silence.updated',
        'silence.updated',
        'silence.created',
      ],
    );
    assert.deepEqual(
      page.events.map((event) => event.sequence),
      [6, 5, 4, 3, 2, 1],
    );
    assert.equal(page.total, 6);
    for (const event of page.events) {
      assert.equal(event.receiver, null);
      assert.equal(event.format, null);
      assert.equal(event.expiresAt, null);
      assert.equal(event.receiptStatus, null);
    }
    const createdEvent = page.events[5]!;
    assert.equal(createdEvent.actor, 'alice@ops');
    assert.equal(createdEvent.silenceId, 'maintenance');
    assert.deepEqual(createdEvent.changedFields, []);
    const firstUpdate = page.events[4]!;
    assert.equal(firstUpdate.actor, 'bob@ops');
    assert.equal(firstUpdate.silenceId, 'maintenance');
    assert.deepEqual(firstUpdate.changedFields, ['endsAt', 'reason']);
    const unchangedEvent = page.events[3]!;
    assert.equal(unchangedEvent.actor, 'bob@ops');
    assert.deepEqual(unchangedEvent.changedFields, []);
    assert.equal(page.events[2]!.actor, 'carol@ops');
    assert.equal(page.events[2]!.silenceId, 'maintenance');
    assert.equal(page.events[1]!.actor, 'root@platform');
    assert.equal(page.events[1]!.silenceId, 'anonymous');
    assert.equal(page.events[0]!.actor, 'root@platform');
    assert.match(JSON.stringify(page.events), /silence\.deleted/);
    assert.equal(JSON.stringify(page.events).includes('secret'), false);

    const byAction = await request(
      base,
      'GET',
      '/workbench/overview/alerts/audit?action=silence.updated',
    );
    const actionPage = byAction.body.results as { events: Record<string, unknown>[]; matched: number };
    assert.equal(actionPage.matched, 2);
    assert.deepEqual(actionPage.events.map((event) => event.sequence), [3, 2]);

    const bySilence = await request(
      base,
      'GET',
      '/workbench/overview/alerts/audit?silenceId=maintenance&limit=2',
    );
    const silencePage = bySilence.body.results as {
      events: Record<string, unknown>[];
      matched: number;
      total: number;
      nextBefore: number | null;
    };
    assert.equal(silencePage.matched, 4);
    assert.equal(silencePage.total, 6);
    assert.deepEqual(silencePage.events.map((event) => event.sequence), [4, 3]);
    assert.equal(silencePage.nextBefore, 3);
    const nextPage = await request(
      base,
      'GET',
      '/workbench/overview/alerts/audit?silenceId=maintenance&limit=2&before=3',
    );
    const nextPageResults = nextPage.body.results as { events: Record<string, unknown>[] };
    assert.deepEqual(nextPageResults.events.map((event) => event.sequence), [2, 1]);

    const otherSilence = await request(
      base,
      'GET',
      '/workbench/overview/alerts/audit?silenceId=none',
    );
    assert.equal((otherSilence.body.results as { matched: number }).matched, 0);

    const stored = JSON.parse(
      readFileSync(join(dir, WORKBENCH_OVERVIEW_ALERT_AUDIT_FILE), 'utf8'),
    ) as { schema: number; sequence: number; events: Record<string, unknown>[] };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_AUDIT_SCHEMA);
    assert.equal(stored.sequence, 6);
    assert.equal(stored.events.length, 6);
    assert.equal(stored.events[0]!.action, 'silence.created');
    assert.equal(stored.events[0]!.silenceId, 'maintenance');

    await running.close();
    running = await startServer(dir, options);
    base = running.base;
    const restored = await request(base, 'GET', '/workbench/overview/alerts/audit');
    const restoredPage = restored.body.results as { events: Record<string, unknown>[]; total: number };
    assert.equal(restoredPage.total, 6);
    assert.deepEqual(restoredPage.events.map((event) => event.sequence), [6, 5, 4, 3, 2, 1]);
    assert.deepEqual(restoredPage.events[0]!.changedFields, []);
    assert.equal(restoredPage.events[4]!.silenceId, 'maintenance');
  } finally {
    if (running !== null) await running.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
