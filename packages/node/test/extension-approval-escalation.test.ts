import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  EXTENSION_APPROVAL_FILE,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalLedger,
  ExtensionApprovalReminder,
  MIN_EXTENSION_APPROVAL_TTL_MS,
  createWebhookExtensionGate,
  parseExtensionApprovalSettings,
  type ExtensionLifecycleApprovalEscalation,
  type ExtensionLifecycleApprovalRequest,
  type ExtensionLifecycleGate,
  type ResolvedExtensionApprovalPolicy,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { createNovaServer } from '../src/http/server.ts';
import { parseUserConfig } from '../src/config.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-approval-escalation-'));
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

function reviewSettings() {
  return parseExtensionApprovalSettings({
    gate: {
      authorize: () => ({ decision: 'pending' }),
      remind: () => {},
      escalate: () => {},
    },
    templates: {
      review: {
        requiredApprovals: 2,
        ttlMs: 6_000,
        policies: { install: { requiredApprovals: 3, ttlMs: 20_000 } },
      },
    },
  });
}

interface EscalationCall {
  readonly request: ExtensionLifecycleApprovalRequest;
  readonly escalation: ExtensionLifecycleApprovalEscalation;
}

test('approval ledger records escalations, renews TTL and validates escalation inputs', () => {
  let now = 2_000;
  const ledger = new ExtensionApprovalLedger({ now: () => now, ttlMs: 5_000 });
  const opened = ledger.open({
    id: 'approval-1',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt: 1_000,
    ttlMs: 5_000,
  });
  assert.equal(opened.escalatedAt, undefined);
  assert.equal(opened.escalatedTemplate, undefined);

  const policy: ResolvedExtensionApprovalPolicy = {
    requiredApprovals: 2,
    ttlMs: 10_000,
    forbidSelfApproval: false,
  };
  for (const escalatedAt of [-1, 1.5, Number.NaN, '2000']) {
    assert.throws(
      () => ledger.markEscalated('approval-1', escalatedAt as number, 'review', policy),
      isCode('E_VALIDATION_FAILED'),
    );
  }
  for (const template of ['1bad', '', '@review', 5, null]) {
    assert.throws(
      () => ledger.markEscalated('approval-1', 2_000, template as string, policy),
      isCode('E_VALIDATION_FAILED'),
    );
  }
  for (const bad of [
    { ...policy, requiredApprovals: 0 },
    { ...policy, requiredApprovals: 6 },
    { ...policy, requiredApprovals: 1.5 },
    { ...policy, ttlMs: MIN_EXTENSION_APPROVAL_TTL_MS - 1 },
    { ...policy, ttlMs: 700_000_000 },
    { ...policy, ttlMs: 1.5 },
  ]) {
    assert.throws(
      () => ledger.markEscalated('approval-1', 2_000, 'review', bad as ResolvedExtensionApprovalPolicy),
      isCode('E_VALIDATION_FAILED'),
    );
  }

  ledger.markReminded('approval-1', 1_500);
  assert.throws(
    () => ledger.markEscalated('approval-1', 1_400, 'review', policy),
    isCode('E_VALIDATION_FAILED'),
  );
  assert.throws(() => ledger.markEscalated('missing', 2_000, 'review', policy), isCode('E_NOT_FOUND'));

  const escalated = ledger.markEscalated('approval-1', 2_000, 'review', policy);
  assert.equal(escalated.requiredApprovals, 2);
  assert.equal(escalated.ttlMs, 10_000);
  assert.equal(escalated.escalatedAt, 2_000);
  assert.equal(escalated.escalatedTemplate, 'review');
  assert.equal(escalated.escalationCount, 1);
  assert.equal(escalated.reminders, 1);
  assert.equal(escalated.lastRemindedAt, 1_500);
  assert.throws(
    () => ledger.markEscalated('approval-1', 2_100, 'review', policy),
    (error: unknown) =>
      isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
      (error as NovaError).context?.['state'] === 'escalated',
  );

  // The TTL restarts at escalatedAt: pending until 12_000, expired at 12_000.
  now = 11_999;
  assert.equal(ledger.get('approval-1')?.state, 'pending');
  now = 12_000;
  const expired = ledger.get('approval-1');
  assert.equal(expired?.state, 'expired');
  assert.equal(expired?.expiredAt, 12_000);
  assert.throws(
    () => ledger.markEscalated('approval-1', 12_100, 'review', policy),
    (error: unknown) =>
      isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
      (error as NovaError).context?.['state'] === 'expired',
  );

  // Escalation never lowers the quorum already frozen on the record.
  ledger.open({
    id: 'approval-2',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: 12_000,
    requiredApprovals: 3,
  });
  const kept = ledger.markEscalated('approval-2', 12_100, 'review', {
    requiredApprovals: 1,
    ttlMs: 5_000,
    forbidSelfApproval: false,
  });
  assert.equal(kept.requiredApprovals, 3);
  ledger.decide('approval-2', { state: 'rejected', decidedAt: 12_200 });
  assert.throws(
    () => ledger.markEscalated('approval-2', 12_300, 'review', policy),
    (error: unknown) =>
      isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
      (error as NovaError).context?.['state'] === 'rejected',
  );

  // A schema-7 document round-trips the escalation fields, schema 4 still loads
  // and rewrites as schema 7, and malformed escalation fields reject the record.
  const dir = tempDir();
  try {
    const file = join(dir, EXTENSION_APPROVAL_FILE);
    writeFileSync(file, JSON.stringify({ schema: 4, records: [baseStored()] }), 'utf8');
    const fromV4 = new ExtensionApprovalLedger({ file, now: () => 2_000 });
    assert.equal(fromV4.get('approval-1')?.escalatedAt, undefined);
    fromV4.markReminded('approval-1', 1_100);
    const writtenDoc = readFileSync(file, 'utf8');
    assert.equal((JSON.parse(writtenDoc) as { schema: number }).schema, 11);

    const escalatedStored = baseStored({
      requiredApprovals: 2,
      reminders: 1,
      lastRemindedAt: 1_200,
      escalatedAt: 1_300,
      escalatedTemplate: 'review',
      escalationCount: 1,
    });
    writeFileSync(
      file,
      JSON.stringify({ schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records: [escalatedStored] }),
      'utf8',
    );
    const fromCurrent = new ExtensionApprovalLedger({ file });
    const loaded = fromCurrent.get('approval-1');
    assert.equal(loaded?.escalatedAt, 1_300);
    assert.equal(loaded?.escalatedTemplate, 'review');
    assert.equal(loaded?.escalationCount, 1);
    assert.equal(loaded?.requiredApprovals, 2);

    for (const variant of [
      { escalatedAt: 1_300 },
      { escalatedTemplate: 'review' },
      { escalatedAt: 999, escalatedTemplate: 'review' },
      { escalatedAt: '1300', escalatedTemplate: 'review' },
      { escalatedAt: 1.5, escalatedTemplate: 'review' },
      { escalatedAt: 1_300, escalatedTemplate: '1bad' },
      { escalatedAt: 1_300, escalatedTemplate: 5 },
    ]) {
      writeFileSync(
        file,
        JSON.stringify({
          schema: EXTENSION_APPROVAL_STORE_SCHEMA,          alarmActivity: [],          records: [baseStored(variant)],
        }),
        'utf8',
      );
      assert.throws(
        () => new ExtensionApprovalLedger({ file }).list(),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('approval reminders escalate exhausted requests, retry failures and validate options', async () => {
  const settings = reviewSettings();
  const ledger = new ExtensionApprovalLedger();
  const now = Date.now();
  const open = (id: string, action: 'install' | 'load', extra: Readonly<Record<string, unknown>> = {}) =>
    ledger.open({
      id,
      slotId: 'ai',
      action,
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: now - 1_000,
      ttlMs: 60_000,
      ...extra,
    });

  open('install-due', 'install');
  ledger.markReminded('install-due', now - 500);
  open('load-due', 'load');
  ledger.markReminded('load-due', now - 500);
  open('install-kept', 'install', { requiredApprovals: 3 });
  ledger.markReminded('install-kept', now - 500);
  open('not-due', 'install');
  ledger.markReminded('not-due', now - 50);
  open('no-reminder', 'install', { requestedAt: now - 500 });
  open('rejected', 'load');
  ledger.markReminded('rejected', now - 500);
  ledger.decide('rejected', { state: 'rejected', decidedAt: now - 400 });
  open('already', 'load');
  ledger.markReminded('already', now - 500);
  ledger.markEscalated('already', now - 300, 'review', {
    requiredApprovals: 1,
    ttlMs: 6_000,
    forbidSelfApproval: false,
  });

  const calls: EscalationCall[] = [];
  let failEscalation = true;
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
    remind: () => {},
    escalate(request, escalation) {
      if (failEscalation) throw new Error('escalation down');
      calls.push({ request, escalation });
    },
  };

  // Option validation for the reminder's escalation settings.
  const noEscalateGate: ExtensionLifecycleGate = { authorize: () => ({ decision: 'pending' }), remind: () => {} };
  const baseOptions = { ledger, gate: noEscalateGate };
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ...baseOptions,
        escalateTo: '1bad',
        templates: settings.templates,
      }),
    isConfigPath('extensionApprovalReminder.escalateTo'),
  );
  assert.throws(
    () => new ExtensionApprovalReminder({ ...baseOptions, escalateTo: 'review' }),
    isConfigPath('extensionApprovalReminder.templates'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ...baseOptions,
        escalateTo: 'review',
        templates: { review: { defaults: 'x' } as never },
      }),
    isConfigPath('extensionApprovalReminder.templates'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ...baseOptions,
        escalateTo: 'review',
        templates: settings.templates,
      }),
    isConfigPath('extensionApprovalReminder.gate'),
  );
  const plain = new ExtensionApprovalReminder({
    ledger,
    gate: { authorize: () => ({ decision: 'pending' }), remind: () => {} },
  });
  assert.equal(plain.escalateTo, undefined);
  assert.equal(await plain.escalateDueNow(), 0);
  assert.equal(plain.running, false);

  const reminder = new ExtensionApprovalReminder({
    ledger,
    gate,
    intervalMs: 100,
    maxAttempts: 1,
    escalateTo: 'review',
    templates: settings.templates,
  });
  assert.equal(reminder.escalateTo, 'review');

  assert.equal(await reminder.escalateDueNow(), 0);
  assert.equal(calls.length, 0);
  assert.equal(ledger.get('install-due')?.escalatedAt, undefined);
  assert.equal(ledger.get('install-due')?.requiredApprovals, 1);

  failEscalation = false;
  assert.equal(await reminder.escalateDueNow(), 3);
  assert.equal(calls.length, 3);
  const byId = new Map(calls.map((entry) => [entry.escalation.approvalId, entry]));
  for (const id of ['install-due', 'load-due', 'install-kept']) {
    const callEntry = byId.get(id);
    assert.ok(callEntry !== undefined, `missing escalation call for ${id}`);
    assert.equal(callEntry.escalation.template, 'review');
    assert.equal(callEntry.escalation.attempt, 1);
    assert.equal(callEntry.request.id, id);
    assert.equal(callEntry.request.slotId, 'ai');
    assert.equal(typeof callEntry.escalation.escalatedAt, 'number');
  }
  const installDue = ledger.get('install-due');
  assert.equal(installDue?.requiredApprovals, 3);
  assert.equal(installDue?.ttlMs, 20_000);
  assert.equal(installDue?.escalatedTemplate, 'review');
  assert.equal(installDue?.reminders, 1);
  assert.equal(typeof installDue?.escalatedAt, 'number');
  const loadDue = ledger.get('load-due');
  assert.equal(loadDue?.requiredApprovals, 2);
  assert.equal(loadDue?.ttlMs, 6_000);
  assert.equal(loadDue?.escalatedTemplate, 'review');
  assert.equal(ledger.get('install-kept')?.requiredApprovals, 3);
  assert.equal(ledger.get('not-due')?.escalatedAt, undefined);
  assert.equal(ledger.get('no-reminder')?.escalatedAt, undefined);
  assert.equal(ledger.get('rejected')?.escalatedAt, undefined);
  assert.equal(ledger.get('already')?.escalatedAt, now - 300);
  assert.equal(await reminder.escalateDueNow(), 0);
  assert.equal(calls.length, 3);

  // A delivered reminder counts toward the budget; escalated records regain their budget.
  assert.equal(await reminder.remindDueNow(), 2);
  assert.equal(ledger.get('no-reminder')?.reminders, 1);
  assert.equal(ledger.get('already')?.reminders, 2);
  assert.equal(await reminder.escalateDueNow(), 0);
  await sleep(140);
  assert.equal(await reminder.escalateDueNow(), 2);
  assert.equal(typeof ledger.get('no-reminder')?.escalatedAt, 'number');
  assert.equal(typeof ledger.get('not-due')?.escalatedAt, 'number');

  // The timer runs reminders and then escalations; start()/stop() stay idempotent.
  const timerLedger = new ExtensionApprovalLedger();
  timerLedger.open({
    id: 'timer-1',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: Date.now() - 1_000,
    ttlMs: 60_000,
  });
  const timerCalls: EscalationCall[] = [];
  const timerReminder = new ExtensionApprovalReminder({
    ledger: timerLedger,
    gate: {
      authorize: () => ({ decision: 'pending' }),
      remind: () => {},
      escalate(request, escalation) {
        timerCalls.push({ request, escalation });
      },
    },
    intervalMs: 100,
    maxAttempts: 1,
    escalateTo: 'review',
    templates: settings.templates,
  });
  timerReminder.start();
  assert.equal(timerReminder.running, true);
  try {
    await waitFor(
      () => timerLedger.get('timer-1')?.escalatedAt !== undefined,
      3_000,
      'timer escalation',
    );
  } finally {
    timerReminder.stop();
    timerReminder.stop();
  }
  assert.equal(timerReminder.running, false);
  assert.equal(timerLedger.get('timer-1')?.reminders, 1);
  assert.equal(timerLedger.get('timer-1')?.escalatedTemplate, 'review');
  assert.equal(timerCalls.length, 1);
  assert.equal(timerCalls[0]?.escalation.template, 'review');
});

interface WebhookCall {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Record<string, unknown>;
}

interface Webhook {
  readonly url: string;
  readonly authorizeCalls: WebhookCall[];
  readonly reminderCalls: WebhookCall[];
  readonly escalationCalls: WebhookCall[];
  failEscalations: boolean;
  close(): Promise<void>;
}

async function startWebhook(): Promise<Webhook> {
  const authorizeCalls: WebhookCall[] = [];
  const reminderCalls: WebhookCall[] = [];
  const escalationCalls: WebhookCall[] = [];
  const state = { failEscalations: false };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const entry: WebhookCall = { headers: req.headers, body };
      if (req.headers['x-nova-approval-escalation'] !== undefined) {
        escalationCalls.push(entry);
        if (state.failEscalations) {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('escalation failed');
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.headers['x-nova-approval-reminder'] !== undefined) {
        reminderCalls.push(entry);
        res.writeHead(204);
        res.end();
        return;
      }
      authorizeCalls.push(entry);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ decision: 'pending', reason: 'review needed' }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    authorizeCalls,
    reminderCalls,
    escalationCalls,
    get failEscalations(): boolean {
      return state.failEscalations;
    },
    set failEscalations(value: boolean) {
      state.failEscalations = value;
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

test('webhook gate delivers escalation POSTs and surfaces failures', async () => {
  const webhook = await startWebhook();
  const settings = reviewSettings();
  try {
    const gate = createWebhookExtensionGate({ url: webhook.url, token: 'secret-token' });
    const request: ExtensionLifecycleApprovalRequest = {
      id: 'approval-1',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      requestedAt: 100,
      details: { version: '1.0.0' },
      requestedBy: 'alice',
    };
    const decision = await gate.authorize(request);
    assert.deepEqual(decision, { decision: 'pending', reason: 'review needed' });
    const authorizeAuth = webhook.authorizeCalls[0]?.headers['authorization'];
    assert.equal(authorizeAuth, 'Bearer secret-token');

    assert.equal(typeof gate.escalate, 'function');
    await gate.escalate?.(request, {
      approvalId: 'approval-1',
      template: 'review',
      level: 1,
      attempt: 2,
      requestedAt: 100,
      escalatedAt: 200,
    });
    assert.equal(webhook.escalationCalls.length, 1);
    const escalationCall = webhook.escalationCalls[0];
    assert.equal(escalationCall?.headers['x-nova-approval-id'], 'approval-1');
    assert.equal(escalationCall?.headers['x-nova-approval-escalation'], 'review');
    assert.equal(escalationCall?.headers['authorization'], 'Bearer secret-token');
    assert.equal(escalationCall?.headers['content-type'], 'application/json');
    assert.deepEqual(escalationCall?.body, request as unknown as Record<string, unknown>);

    webhook.failEscalations = true;
    let failure: unknown;
    try {
      await gate.escalate?.(request, {
        approvalId: 'approval-1',
        template: 'review',
        level: 1,
        attempt: 3,
        requestedAt: 100,
        escalatedAt: 300,
      });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof Error);
    assert.match(failure.message, /HTTP 500/);
    assert.equal(failure.message.includes('secret-token'), false);
    assert.equal(webhook.authorizeCalls.length, 1);
    assert.equal(webhook.escalationCalls.length, 2);

    // The reminder delivers the escalation through the real webhook and records it.
    const ledger = new ExtensionApprovalLedger();
    const now = Date.now();
    ledger.open({
      id: 'webhook-escalate',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: now - 1_000,
      ttlMs: 60_000,
    });
    ledger.markReminded('webhook-escalate', now - 500);
    const reminder = new ExtensionApprovalReminder({
      ledger,
      gate,
      intervalMs: 100,
      maxAttempts: 1,
      escalateTo: 'review',
      templates: settings.templates,
    });
    webhook.failEscalations = true;
    assert.equal(await reminder.escalateDueNow(), 0);
    assert.equal(ledger.get('webhook-escalate')?.escalatedAt, undefined);
    webhook.failEscalations = false;
    assert.equal(await reminder.escalateDueNow(), 1);
    assert.equal(ledger.get('webhook-escalate')?.escalatedTemplate, 'review');
    assert.equal(ledger.get('webhook-escalate')?.requiredApprovals, 3);
    assert.equal(webhook.escalationCalls.length, 4);
    assert.equal(webhook.escalationCalls[3]?.headers['x-nova-approval-escalation'], 'review');
  } finally {
    await webhook.close();
  }
});

test('HTTP escalation route persists, observes and survives a restart', async () => {
  const dir = tempDir();
  const escalations: ExtensionLifecycleApprovalEscalation[] = [];
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending', reason: 'change board' }),
    remind: () => {},
    escalate(_request, escalation) {
      escalations.push(escalation);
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
          nodeId: 'node-escalate-http',
          downloader: {
            download(): Promise<never> {
              return Promise.reject(new Error('download must not run for a pending approval'));
            },
          },
          approvals: {
            gate,
            approverGroups: { ops: ['ops-1', 'ops-2'] },
            templates: {
              review: {
                requiredApprovals: 2,
                approvers: ['@ops'],
                ttlMs: 30_000,
                policies: { install: { ttlMs: 45_000 } },
              },
            },
            reminder: { intervalMs: 60_000, maxAttempts: 2, escalateTo: 'review' },
          },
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
  let approvalId = '';
  let pendingRequestedAt = 0;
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
    approvalId = pending['id'] as string;
    pendingRequestedAt = pending['requestedAt'] as number;
    assert.equal(pending['escalatedAt'], undefined);

    const escalatePath = `/control/extensions/lifecycle/approvals/${approvalId}/escalate`;
    const escalated = resultsOf(await call(first.base, 'POST', escalatePath))[
      'approval'
    ] as Record<string, unknown>;
    assert.equal(escalated['escalatedTemplate'], 'review');
    assert.equal(typeof escalated['escalatedAt'], 'number');
    assert.equal(escalated['requiredApprovals'], 2);
    assert.equal(escalated['ttlMs'], 45_000);
    assert.equal(escalations.length, 1);
    assert.equal(escalations[0]?.approvalId, approvalId);
    assert.equal(escalations[0]?.template, 'review');
    assert.equal(escalations[0]?.attempt, 0);
    assert.equal(escalations[0]?.requestedAt, pendingRequestedAt);
    assert.equal(escalations[0]?.escalatedAt, escalated['escalatedAt']);

    assertProblem(await call(first.base, 'POST', escalatePath), 409, 'E_EXTENSION_APPROVAL_STATE');
    assertProblem(
      await call(first.base, 'POST', '/control/extensions/lifecycle/approvals/missing/escalate'),
      404,
      'E_NOT_FOUND',
    );

    const fetched = resultsOf(
      await call(first.base, 'GET', `/control/extensions/lifecycle/approvals/${approvalId}`),
    )['approval'] as Record<string, unknown>;
    assert.equal(fetched['escalatedAt'], escalated['escalatedAt']);
    assert.equal(fetched['escalatedTemplate'], 'review');

    // After escalation only the template allowlist may decide.
    assertProblem(
      await call(
        first.base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/approve`,
        {},
        { 'x-nova-principal': 'mallory' },
      ),
      403,
      'E_EXTENSION_APPROVAL_FORBIDDEN',
    );
    const firstSignature = resultsOf(
      await call(
        first.base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/approve`,
        {},
        { 'x-nova-principal': 'ops-1' },
      ),
    )['approval'] as Record<string, unknown>;
    assert.equal(firstSignature['state'], 'pending');
    assert.equal((firstSignature['signatures'] as unknown[]).length, 1);

    const observed = resultsOf(
      await call(first.base, 'GET', '/workbench/extensions/approvals?state=pending'),
    )['approvals'] as Record<string, unknown>[];
    const observedApproval = observed.find((entry) => entry['id'] === approvalId);
    assert.ok(observedApproval !== undefined);
    assert.equal(observedApproval['escalatedAt'], escalated['escalatedAt']);
    assert.equal(observedApproval['escalatedTemplate'], 'review');

    const stored = JSON.parse(readFileSync(join(dir, EXTENSION_APPROVAL_FILE), 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(stored.schema, 11);
    assert.equal(EXTENSION_APPROVAL_STORE_SCHEMA, 11);
    assert.equal(stored.records[0]?.['escalatedAt'], escalated['escalatedAt']);
    assert.equal(stored.records[0]?.['escalatedTemplate'], 'review');
    assert.equal(stored.records[0]?.['escalationCount'], 1);
  } finally {
    await first.close();
  }

  const second = await start();
  try {
    const restored = resultsOf(
      await call(second.base, 'GET', `/control/extensions/lifecycle/approvals/${approvalId}`),
    )['approval'] as Record<string, unknown>;
    assert.equal(restored['escalatedTemplate'], 'review');
    assert.equal(typeof restored['escalatedAt'], 'number');
    assert.equal(restored['requiredApprovals'], 2);
    assert.equal(restored['ttlMs'], 45_000);
    assert.equal((restored['signatures'] as unknown[]).length, 1);
    assertProblem(
      await call(
        second.base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/escalate`,
      ),
      409,
      'E_EXTENSION_APPROVAL_STATE',
    );
    assert.equal(escalations.length, 1);
  } finally {
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Surfaces without configured escalation or with a failing port answer 502 and
  // leave the record unchanged.
  const root = tempDir();
  const noEscalation = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-no-escalation',
      rootDirectory: root,
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: { gate: { authorize: () => ({ decision: 'pending' }) } },
    },
    join(root, 'default'),
  );
  try {
    const pending = await noEscalation.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending');
    await assert.rejects(
      () => noEscalation.escalateApproval(pending.approval.id),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_GATE_FAILED')(error) &&
        String((error as NovaError).context?.['gateError']).includes(
          'not supported by the configured gate',
        ),
    );
    assert.equal(noEscalation.approval(pending.approval.id)?.escalatedAt, undefined);
    await assert.rejects(
      () => noEscalation.escalateApproval('missing'),
      isCode('E_NOT_FOUND'),
    );
    noEscalation.reject(pending.approval.id, {}, 'alice');
    await assert.rejects(
      () => noEscalation.escalateApproval(pending.approval.id),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );
  } finally {
    noEscalation.close();
    rmSync(root, { recursive: true, force: true });
  }

  const failingRoot = tempDir();
  const stringFailure = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-failing-escalation',
      rootDirectory: failingRoot,
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: {
          authorize: () => ({ decision: 'pending' }),
          remind: () => {},
          escalate() {
            throw 'escalation string failure';
          },
        },
        templates: { review: {} },
        reminder: { escalateTo: 'review' },
      },
    },
    join(failingRoot, 'default'),
  );
  try {
    const pending = await stringFailure.stop('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending');
    await assert.rejects(
      () => stringFailure.escalateApproval(pending.approval.id),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_GATE_FAILED')(error) &&
        (error as NovaError).context?.['gateError'] === 'escalation string failure',
    );
    const unchanged = stringFailure.approval(pending.approval.id);
    assert.equal(unchanged?.escalatedAt, undefined);
    assert.equal(unchanged?.requiredApprovals, 1);
  } finally {
    stringFailure.close();
    rmSync(failingRoot, { recursive: true, force: true });
  }
});
