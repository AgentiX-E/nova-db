import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
  EXTENSION_APPROVAL_FILE,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalLedger,
  ExtensionApprovalReminder,
  MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
  MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
  MIN_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
  MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
  createWebhookExtensionGate,
  type ExtensionLifecycleApprovalReminder,
  type ExtensionLifecycleGate,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { createNovaServer } from '../src/http/server.ts';
import { parseUserConfig } from '../src/config.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-approval-reminders-'));
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

function isConfigPath(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function baseStored(extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'approval-1',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    state: 'pending',
    requestedAt: 1_000,
    requiredApprovals: 1,
    signatures: [],
    ...extra,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers?: Readonly<Record<string, string>>,
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    json: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>),
    text,
  };
}

function resultsOf(result: HttpResult, status = 200): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  const results = result.json?.['results'];
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  return result.json;
}

interface WebhookCall {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Record<string, unknown>;
}

interface Webhook {
  readonly url: string;
  readonly authorizeCalls: WebhookCall[];
  readonly reminderCalls: WebhookCall[];
  failReminders: boolean;
  close(): Promise<void>;
}

async function startWebhook(): Promise<Webhook> {
  const authorizeCalls: WebhookCall[] = [];
  const reminderCalls: WebhookCall[] = [];
  const state = { failReminders: false };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const entry: WebhookCall = { headers: req.headers, body };
      if (req.headers['x-nova-approval-reminder'] !== undefined) {
        reminderCalls.push(entry);
        if (state.failReminders) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{"error":"reminder down"}');
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      authorizeCalls.push(entry);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ decision: 'pending', reason: 'awaiting change board' }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);
  return {
    url: `http://127.0.0.1:${address.port}/approve`,
    authorizeCalls,
    reminderCalls,
    get failReminders(): boolean {
      return state.failReminders;
    },
    set failReminders(value: boolean) {
      state.failReminders = value;
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}

test('approval ledger records reminders durably and validates reminder fields', () => {
  const root = tempDir();
  try {
    const file = join(root, 'approvals.json');
    let now = 1_100;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 5_000, now: () => now });
    const opened = ledger.open({
      id: 'a1',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 1_000,
    });
    assert.equal(opened.reminders, undefined);
    for (const bad of ['1200', -1, 1.5, null, undefined]) {
      assert.throws(
        () => ledger.markReminded('a1', bad as unknown as number),
        isCode('E_VALIDATION_FAILED'),
      );
    }
    assert.throws(() => ledger.markReminded('missing', 1_200), isCode('E_NOT_FOUND'));
    assert.throws(() => ledger.markReminded('a1', 999), isCode('E_VALIDATION_FAILED'));
    const first = ledger.markReminded('a1', 1_200);
    assert.equal(first.reminders, 1);
    assert.equal(first.lastRemindedAt, 1_200);
    const second = ledger.markReminded('a1', 1_200);
    assert.equal(second.reminders, 2);
    assert.throws(() => ledger.markReminded('a1', 1_199), isCode('E_VALIDATION_FAILED'));
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(stored.schema, EXTENSION_APPROVAL_STORE_SCHEMA);
    assert.equal(stored.schema, 10);
    assert.equal(stored.records[0]?.['reminders'], 2);
    assert.equal(stored.records[0]?.['lastRemindedAt'], 1_200);

    const reloaded = new ExtensionApprovalLedger({ file, ttlMs: 5_000, now: () => 1_300 });
    assert.equal(reloaded.get('a1')?.reminders, 2);
    assert.equal(reloaded.get('a1')?.lastRemindedAt, 1_200);

    const decided = new ExtensionApprovalLedger({ now: () => 1_100 });
    decided.open({
      id: 'rejected',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: 1_000,
    });
    decided.decide('rejected', { state: 'rejected', decidedAt: 1_050 });
    assert.throws(() => decided.markReminded('rejected', 1_200), isCode('E_EXTENSION_APPROVAL_STATE'));
    const expiring = new ExtensionApprovalLedger({ ttlMs: 1_000, now: () => 2_500 });
    expiring.open({
      id: 'expired',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: 1_000,
    });
    assert.throws(
      () => expiring.markReminded('expired', 2_500),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
        (error as NovaError).context?.['state'] === 'expired',
    );

    const unlimited = new ExtensionApprovalLedger({ now: () => 1_000 });
    unlimited.open({
      id: 'cap',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: 1_000,
    });
    for (let index = 0; index < 1_000; index += 1) {
      unlimited.markReminded('cap', 1_000);
    }
    assert.equal(unlimited.get('cap')?.reminders, 1_000);
    assert.throws(() => unlimited.markReminded('cap', 1_000), isCode('E_EXTENSION_APPROVAL_LIMIT'));

    const badVariants: Record<string, unknown>[] = [
      { reminders: 0, lastRemindedAt: 1_000 },
      { reminders: 1_001, lastRemindedAt: 1_000 },
      { reminders: 1 },
      { lastRemindedAt: 1_000 },
      { reminders: 1, lastRemindedAt: 999 },
      { reminders: 1, lastRemindedAt: 1.5 },
      { reminders: '1', lastRemindedAt: 1_000 },
      { reminders: 1, lastRemindedAt: null },
    ];
    for (const variant of badVariants) {
      writeFileSync(
        file,
        JSON.stringify({ schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records: [baseStored(variant)] }),
        'utf8',
      );
      assert.throws(
        () => new ExtensionApprovalLedger({ file }),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
      );
    }
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_APPROVAL_STORE_SCHEMA,        alarmActivity: [],        records: [baseStored({ reminders: 3, lastRemindedAt: 1_000 })],
      }),
      'utf8',
    );
    assert.equal(new ExtensionApprovalLedger({ file }).get('approval-1')?.reminders, 3);
    writeFileSync(file, JSON.stringify({ schema: 3, records: [baseStored()] }), 'utf8');
    assert.equal(new ExtensionApprovalLedger({ file }).get('approval-1')?.reminders, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('approval reminder validates options, delivers due reminders and honors the attempt budget', async () => {
  const ledger = new ExtensionApprovalLedger();
  const calls: { readonly request: Record<string, unknown>; readonly reminder: ExtensionLifecycleApprovalReminder }[] = [];
  let failNext = false;
  let decideDuring: (() => void) | null = null;
  const gate: ExtensionLifecycleGate = {
    authorize() {
      return { decision: 'pending' };
    },
    async remind(request, reminder) {
      calls.push({ request: { ...request }, reminder: { ...reminder } });
      if (decideDuring !== null) {
        const run = decideDuring;
        decideDuring = null;
        run();
      }
      if (failNext) {
        failNext = false;
        throw new Error('webhook down');
      }
    },
  };

  for (const options of [null, 'bad', 5, [], { ledger, gate, extra: true }]) {
    assert.throws(
      () => new ExtensionApprovalReminder(options as never),
      (error: unknown) => error instanceof ConfigError,
    );
  }
  assert.throws(
    () => new ExtensionApprovalReminder({ ledger, gate: { authorize: () => ({ decision: 'pending' }) } }),
    isConfigPath('extensionApprovalReminder.gate'),
  );
  assert.throws(
    () => new ExtensionApprovalReminder({ ledger: {} as never, gate }),
    isConfigPath('extensionApprovalReminder.ledger'),
  );
  for (const intervalMs of [
    MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS - 1,
    MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS + 1,
    1.5,
    '100',
  ]) {
    assert.throws(
      () => new ExtensionApprovalReminder({ ledger, gate, intervalMs: intervalMs as number }),
      isConfigPath('extensionApprovalReminder.intervalMs'),
    );
  }
  for (const maxAttempts of [MIN_EXTENSION_APPROVAL_REMIND_ATTEMPTS - 1, MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS + 1, 1.5, '3']) {
    assert.throws(
      () => new ExtensionApprovalReminder({ ledger, gate, maxAttempts: maxAttempts as number }),
      isConfigPath('extensionApprovalReminder.maxAttempts'),
    );
  }
  const defaults = new ExtensionApprovalReminder({ ledger, gate });
  assert.equal(defaults.intervalMs, DEFAULT_EXTENSION_APPROVAL_REMIND_INTERVAL_MS);
  assert.equal(defaults.maxAttempts, 3);
  assert.equal(defaults.running, false);
  defaults.stop();
  defaults.start();
  defaults.start();
  assert.equal(defaults.running, true);
  defaults.stop();
  defaults.stop();
  assert.equal(defaults.running, false);

  const old = Date.now() - 500;
  ledger.open({
    id: 'due',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt: old,
    requestedBy: 'alice',
  });
  ledger.open({
    id: 'fresh',
    slotId: 'monitor',
    action: 'start',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: Date.now(),
  });
  const reminder = new ExtensionApprovalReminder({
    ledger,
    gate,
    intervalMs: MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
    maxAttempts: 2,
  });

  assert.equal(await reminder.remindDueNow(), 1);
  ledger.decide('fresh', { state: 'rejected', decidedAt: Date.now(), decidedBy: 'bob' });
  assert.equal(calls.length, 1);
  const firstCall = calls[0];
  assert.equal(firstCall?.request['id'], 'due');
  assert.equal(firstCall?.request['requestedBy'], 'alice');
  assert.deepEqual(firstCall?.reminder, {
    approvalId: 'due',
    attempt: 1,
    requestedAt: old,
    remindedAt: firstCall?.reminder.remindedAt,
  });
  assert.deepEqual(firstCall?.request['details'], { version: '1.0.0' });
  assert.equal(ledger.get('due')?.reminders, 1);

  assert.equal(await reminder.remindDueNow(), 0);
  await sleep(MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS + 20);
  assert.equal(await reminder.remindDueNow(), 1);
  assert.equal(calls[1]?.reminder.attempt, 2);
  assert.equal(ledger.get('due')?.reminders, 2);
  await sleep(MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS + 20);
  assert.equal(await reminder.remindDueNow(), 0);
  assert.equal(calls.length, 2);

  ledger.open({
    id: 'retry',
    slotId: 'ai',
    action: 'load',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: old,
  });
  failNext = true;
  const before = calls.length;
  assert.equal(await reminder.remindDueNow(), 0);
  assert.equal(calls.length, before + 1);
  assert.equal(ledger.get('retry')?.reminders, undefined);
  assert.equal(await reminder.remindDueNow(), 1);
  assert.equal(ledger.get('retry')?.reminders, 1);
  assert.equal(calls.at(-1)?.reminder.attempt, 1);

  ledger.open({
    id: 'racing',
    slotId: 'ai',
    action: 'stop',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: old,
  });
  decideDuring = () => {
    ledger.decide('racing', { state: 'rejected', decidedAt: Date.now(), decidedBy: 'bob' });
  };
  const beforeRace = calls.length;
  assert.equal(await reminder.remindDueNow(), 0);
  assert.equal(calls.length, beforeRace + 1);
  assert.equal(ledger.get('racing')?.state, 'rejected');
  assert.equal(ledger.get('racing')?.reminders, undefined);

  const expiredLedger = new ExtensionApprovalLedger({ ttlMs: 1_000 });
  expiredLedger.open({
    id: 'gone',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: Date.now() - 2_000,
  });
  const expiredGate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
    remind: () => {
      throw new Error('must not remind an expired request');
    },
  };
  const expiredReminder = new ExtensionApprovalReminder({ ledger: expiredLedger, gate: expiredGate });
  assert.equal(await expiredReminder.remindDueNow(), 0);

  const autoLedger = new ExtensionApprovalLedger();
  autoLedger.open({
    id: 'auto',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: Date.now() - 500,
  });
  let autoDeliveries = 0;
  const autoGate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
    remind: () => {
      autoDeliveries += 1;
    },
  };
  const autoReminder = new ExtensionApprovalReminder({
    ledger: autoLedger,
    gate: autoGate,
    intervalMs: MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
    maxAttempts: 1,
  });
  autoReminder.start();
  await waitFor(() => autoDeliveries === 1, 2_000, 'automatic reminder');
  await sleep(MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS + 60);
  assert.equal(autoDeliveries, 1);
  assert.equal(autoLedger.get('auto')?.reminders, 1);
  autoReminder.stop();

  const root = tempDir();
  try {
    const file = join(root, 'approvals.json');
    const fileLedger = new ExtensionApprovalLedger({ file });
    fileLedger.open({
      id: 'corrupt',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: Date.now() - 500,
    });
    const fileReminder = new ExtensionApprovalReminder({
      ledger: fileLedger,
      gate: autoGate,
      intervalMs: MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
    });
    fileReminder.start();
    writeFileSync(file, '{not json', 'utf8');
    await sleep(MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS + 80);
    assert.equal(fileReminder.running, true);
    fileReminder.stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('webhook gate delivers reminder POSTs and surfaces reminder failures', async () => {
  const webhook = await startWebhook();
  const root = tempDir();
  const authFile = join(root, EXTENSION_APPROVAL_FILE);
  const gate = createWebhookExtensionGate({ url: webhook.url, token: 'secret-token', timeoutMs: 2_000 });
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-remind',
      rootDirectory: join(root, 'root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate,
        reminder: { intervalMs: MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS + 100, maxAttempts: 2 },
      },
    },
    join(root, 'default'),
    { approvalFile: authFile },
  );
  try {
    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending');
    const approvalId = pending.approval.id;
    assert.equal(webhook.authorizeCalls.length, 1);
    const authorizeBody = webhook.authorizeCalls[0]?.body;
    assert.equal(authorizeBody?.['id'], approvalId);
    assert.equal(authorizeBody?.['requestedBy'], 'alice');

    const manual = await surface.remindApproval(approvalId);
    assert.equal(manual.reminders, 1);
    assert.equal(typeof manual.lastRemindedAt, 'number');
    assert.equal(webhook.reminderCalls.length, 1);
    const firstReminder = webhook.reminderCalls[0];
    assert.equal(firstReminder?.headers['x-nova-approval-id'], approvalId);
    assert.equal(firstReminder?.headers['x-nova-approval-reminder'], '1');
    assert.equal(firstReminder?.headers['authorization'], 'Bearer secret-token');
    assert.equal(firstReminder?.headers['content-type'], 'application/json');
    assert.deepEqual(firstReminder?.body, authorizeBody);

    await waitFor(
      () => (surface.approval(approvalId)?.reminders ?? 0) >= 2,
      3_000,
      'automatic reminder',
    );
    assert.equal(webhook.reminderCalls.length, 2);
    assert.equal(webhook.reminderCalls[1]?.headers['x-nova-approval-reminder'], '2');
    await sleep(350);
    assert.equal(webhook.reminderCalls.length, 2);
    assert.equal(surface.approval(approvalId)?.reminders, 2);

    const restarted = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-remind',
        rootDirectory: join(root, 'root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: { gate },
      },
      join(root, 'default'),
      { approvalFile: authFile },
    );
    try {
      assert.equal(restarted.approval(approvalId)?.reminders, 2);
      assert.equal(
        restarted.approval(approvalId)?.lastRemindedAt,
        surface.approval(approvalId)?.lastRemindedAt,
      );
    } finally {
      restarted.close();
    }

    const rejected = surface.reject(approvalId, { decidedBy: 'bob' });
    assert.equal(rejected.state, 'rejected');
    await assert.rejects(
      () => surface.remindApproval(approvalId),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
        (error as NovaError).context?.['state'] === 'rejected',
    );
    await assert.rejects(() => surface.remindApproval('missing'), isCode('E_NOT_FOUND'));
    assert.equal(webhook.reminderCalls.length, 2);

    webhook.failReminders = true;
    const failedPending = await surface.install('monitor', { version: '1.0.0' }, 'alice');
    assert.equal(failedPending.status, 'pending');
    if (failedPending.status !== 'pending') assert.fail('expected pending');
    await assert.rejects(
      () => surface.remindApproval(failedPending.approval.id),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_GATE_FAILED')(error) &&
        (error as NovaError).status === 502 &&
        String((error as NovaError).context?.['gateError']).includes('HTTP 500'),
    );
    assert.equal(surface.approval(failedPending.approval.id)?.reminders, undefined);
  } finally {
    surface.close();
    await webhook.close();
    rmSync(root, { recursive: true, force: true });
  }

  const noRemindRoot = tempDir();
  const noRemindGate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
  };
  const noRemind = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-no-remind',
      rootDirectory: noRemindRoot,
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: { gate: noRemindGate },
    },
    join(noRemindRoot, 'default'),
  );
  try {
    const pending = await noRemind.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending');
    await assert.rejects(
      () => noRemind.remindApproval(pending.approval.id),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_GATE_FAILED')(error) &&
        String((error as NovaError).context?.['gateError']).includes('not supported by the configured gate'),
    );
  } finally {
    noRemind.close();
    rmSync(noRemindRoot, { recursive: true, force: true });
  }
});

test('HTTP reminder route records reminders and survives a server restart', async () => {
  const dir = tempDir();
  const reminderContexts: ExtensionLifecycleApprovalReminder[] = [];
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending', reason: 'change board' }),
    remind(_request, reminder) {
      reminderContexts.push(reminder);
    },
  };
  const start = async (): Promise<{ base: string; close(): Promise<void> }> => {
    const server = createNovaServer(
      parseUserConfig({
        dataDir: dir,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      {
        extensionLifecycle: {
          nodeId: 'node-remind-http',
          downloader: {
            download(): Promise<never> {
              return Promise.reject(new Error('download must not run for a pending approval'));
            },
          },
          approvals: { gate, reminder: { intervalMs: 60_000, maxAttempts: 2 } },
        },
      },
    );
    const listening = await server.listen();
    return {
      base: `http://${listening.host}:${listening.port}`,
      async close(): Promise<void> {
        await server.close();
      },
    };
  };

  const first = await start();
  try {
    const pending = resultsOf(
      await call(
        first.base,
        'POST',
        '/control/extensions/lifecycle/ai/install',
        { version: '1.0.0' },
        { 'x-nova-principal': 'alice' },
      ),
      202,
    )['approval'] as Record<string, unknown>;
    const approvalId = pending['id'] as string;
    assert.equal(pending['reminders'], undefined);
    const remindPath = `/control/extensions/lifecycle/approvals/${approvalId}/remind`;
    const firstReminder = resultsOf(await call(first.base, 'POST', remindPath))['approval'] as Record<
      string,
      unknown
    >;
    assert.equal(firstReminder['reminders'], 1);
    assert.equal(typeof firstReminder['lastRemindedAt'], 'number');
    assert.equal(reminderContexts.length, 1);
    assert.equal(reminderContexts[0]?.approvalId, approvalId);
    assert.equal(reminderContexts[0]?.attempt, 1);
    assert.equal(reminderContexts[0]?.requestedAt, pending['requestedAt']);
    const secondReminder = resultsOf(await call(first.base, 'POST', remindPath))[
      'approval'
    ] as Record<string, unknown>;
    assert.equal(secondReminder['reminders'], 2);
    assert.equal(reminderContexts[1]?.attempt, 2);

    const fetched = resultsOf(
      await call(first.base, 'GET', `/control/extensions/lifecycle/approvals/${approvalId}`),
    )['approval'] as Record<string, unknown>;
    assert.equal(fetched['reminders'], 2);
    assert.equal(fetched['lastRemindedAt'], secondReminder['lastRemindedAt']);

    assertProblem(
      await call(first.base, 'POST', '/control/extensions/lifecycle/approvals/missing/remind'),
      404,
      'E_NOT_FOUND',
    );

    const stored = JSON.parse(readFileSync(join(dir, EXTENSION_APPROVAL_FILE), 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(stored.schema, 10);
    assert.equal(stored.records[0]?.['reminders'], 2);
    assert.equal(stored.records[0]?.['lastRemindedAt'], secondReminder['lastRemindedAt']);
  } finally {
    await first.close();
  }

  const second = await start();
  try {
    const restored = resultsOf(
      await call(second.base, 'GET', `/control/extensions/lifecycle/approvals/${await (async () => {
        const list = resultsOf(await call(second.base, 'GET', '/control/extensions/lifecycle/approvals'))[
          'approvals'
        ] as Record<string, unknown>[];
        return list[0]?.['id'] as string;
      })()}`),
    )['approval'] as Record<string, unknown>;
    assert.equal(restored['reminders'], 2);
    const approvalId = restored['id'] as string;
    const third = resultsOf(
      await call(second.base, 'POST', `/control/extensions/lifecycle/approvals/${approvalId}/remind`),
    )['approval'] as Record<string, unknown>;
    assert.equal(third['reminders'], 3);
    assert.equal(reminderContexts[2]?.attempt, 3);

    const rejected = resultsOf(
      await call(
        second.base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/reject`,
        { decidedBy: 'bob' },
      ),
    )['approval'] as Record<string, unknown>;
    assert.equal(rejected['state'], 'rejected');
    const after = assertProblem(
      await call(second.base, 'POST', `/control/extensions/lifecycle/approvals/${approvalId}/remind`),
      409,
      'E_EXTENSION_APPROVAL_STATE',
    );
    assert.equal((after['context'] as Record<string, unknown>)['state'], 'rejected');
  } finally {
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
