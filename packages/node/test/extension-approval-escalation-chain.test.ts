import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  EXTENSION_APPROVAL_FILE,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalLedger,
  ExtensionApprovalReminder,
  MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN,
  parseExtensionApprovalSettings,
  type ExtensionLifecycleApprovalEscalation,
  type ExtensionLifecycleApprovalRequest,
  type ExtensionLifecycleGate,
  type ResolvedExtensionApprovalPolicy,
} from '../src/http/extension-approvals.ts';
import { createNovaServer } from '../src/http/server.ts';
import { parseUserConfig } from '../src/config.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-approval-chain-'));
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

function chainGate(overrides: Partial<ExtensionLifecycleGate> = {}): ExtensionLifecycleGate {
  return {
    authorize: () => ({ decision: 'pending' }),
    remind: () => {},
    escalate: () => {},
    ...overrides,
  };
}

function chainTemplates() {
  return {
    review: { requiredApprovals: 2, ttlMs: 6_000 },
    senior: {
      requiredApprovals: 1,
      ttlMs: 9_000,
      policies: { install: { requiredApprovals: 4, ttlMs: 7_000 } },
    },
    director: { requiredApprovals: 3, ttlMs: 12_000 },
  };
}

function chainSettings() {
  return parseExtensionApprovalSettings({
    gate: chainGate(),
    templates: chainTemplates(),
    reminder: { intervalMs: 100, maxAttempts: 1, escalationChain: ['review', 'senior', 'director'] },
  });
}

function policy(requiredApprovals: number, ttlMs: number): ResolvedExtensionApprovalPolicy {
  return { requiredApprovals, ttlMs, forbidSelfApproval: false };
}

test('escalation chains parse incrementally and reject malformed chains', () => {
  assert.equal(MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN, 8);

  const parsed = parseExtensionApprovalSettings({
    gate: chainGate(),
    templates: chainTemplates(),
    reminder: {
      intervalMs: 1_000,
      maxAttempts: 2,
      escalationChain: ['review', 'senior'],
    },
  });
  assert.equal(parsed.reminder?.intervalMs, 1_000);
  assert.equal(parsed.reminder?.maxAttempts, 2);
  assert.equal(parsed.reminder?.escalateTo, undefined);
  assert.deepEqual(parsed.reminder?.escalationChain, ['review', 'senior']);

  // A single-element chain remains a strictly checked template reference.
  const single = parseExtensionApprovalSettings({
    gate: chainGate(),
    templates: chainTemplates(),
    reminder: { escalationChain: ['review'] },
  });
  assert.deepEqual(single.reminder?.escalationChain, ['review']);

  const parseReminder = (reminder: unknown, gate: ExtensionLifecycleGate = chainGate()) =>
    parseExtensionApprovalSettings({
      gate,
      templates: {
        ...chainTemplates(),
        t1: { requiredApprovals: 1 },
        t2: { requiredApprovals: 1 },
        t3: { requiredApprovals: 1 },
        t4: { requiredApprovals: 1 },
        t5: { requiredApprovals: 1 },
        t6: { requiredApprovals: 1 },
        t7: { requiredApprovals: 1 },
        t8: { requiredApprovals: 1 },
        t9: { requiredApprovals: 1 },
      },
      reminder,
    });

  assert.throws(
    () =>
      parseReminder({ escalateTo: 'review', escalationChain: ['review'] }),
    isConfigPath('extensionLifecycle.approvals.reminder.escalationChain'),
  );
  assert.throws(
    () => parseReminder({ escalationChain: 'review' }),
    isConfigPath('extensionLifecycle.approvals.reminder.escalationChain'),
  );
  assert.throws(
    () => parseReminder({ escalationChain: [] }),
    isConfigPath('extensionLifecycle.approvals.reminder.escalationChain'),
  );
  assert.throws(
    () =>
      parseReminder({
        escalationChain: ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'],
      }),
    isConfigPath('extensionLifecycle.approvals.reminder.escalationChain'),
  );
  assert.throws(
    () => parseReminder({ escalationChain: ['review', 'review'] }),
    isConfigPath('extensionLifecycle.approvals.reminder.escalationChain[1]'),
  );
  assert.throws(
    () => parseReminder({ escalationChain: ['1bad'] }),
    isConfigPath('extensionLifecycle.approvals.reminder.escalationChain[0]'),
  );
  assert.throws(
    () => parseReminder({ escalationChain: ['review', 5] }),
    isConfigPath('extensionLifecycle.approvals.reminder.escalationChain[1]'),
  );
  assert.throws(
    () => parseReminder({ escalationChain: ['ghost'] }),
    isConfigPath('extensionLifecycle.approvals.reminder.escalationChain[0]'),
  );
  assert.throws(
    () =>
      parseReminder(
        { escalationChain: ['review'] },
        { authorize: () => ({ decision: 'pending' }), remind: () => {} },
      ),
    (error: unknown) =>
      isConfigPath('extensionLifecycle.approvals.reminder.escalationChain')(error) &&
      /requires a gate with an escalate function/.test((error as Error).message),
  );
});

test('multi-level escalation records levels, monotonic quorum and transition validation', () => {
  let now = 2_500;
  const ledger = new ExtensionApprovalLedger({ now: () => now, ttlMs: 100_000 });
  ledger.open({
    id: 'approval-1',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: 1_000,
    ttlMs: 100_000,
  });

  for (const badLevel of [0, -1, 1.5, 9, Number.NaN, '1', null]) {
    assert.throws(
      () =>
        ledger.markEscalated(
          'approval-1',
          2_000,
          'review',
          policy(2, 6_000),
          badLevel as number,
        ),
      isCode('E_VALIDATION_FAILED'),
    );
  }
  // A first escalation with an explicit level must start at one.
  assert.throws(
    () => ledger.markEscalated('approval-1', 2_000, 'review', policy(2, 6_000), 2),
    isCode('E_VALIDATION_FAILED'),
  );

  ledger.markReminded('approval-1', 1_500);
  const first = ledger.markEscalated('approval-1', 2_000, 'review', policy(2, 6_000), 1);
  assert.equal(first.escalationCount, 1);
  assert.equal(first.escalatedAt, 2_000);
  assert.equal(first.escalatedTemplate, 'review');
  assert.equal(first.requiredApprovals, 2);
  assert.equal(first.ttlMs, 6_000);

  // Legacy single-escalation callers still get the already-escalated conflict.
  assert.throws(
    () => ledger.markEscalated('approval-1', 2_100, 'senior', policy(1, 9_000)),
    (error: unknown) =>
      isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
      (error as NovaError).context?.['state'] === 'escalated',
  );
  assert.throws(
    () => ledger.markEscalated('approval-1', 2_100, 'senior', policy(1, 9_000), 1),
    (error: unknown) =>
      isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
      (error as NovaError).context?.['state'] === 'escalated',
  );
  assert.throws(
    () => ledger.markEscalated('approval-1', 2_100, 'senior', policy(1, 9_000), 3),
    isCode('E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => ledger.markEscalated('approval-1', 2_100, 'review', policy(1, 9_000), 2),
    isCode('E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => ledger.markEscalated('approval-1', 1_900, 'senior', policy(1, 9_000), 2),
    isCode('E_VALIDATION_FAILED'),
  );

  // Reminders may not predate the latest escalation and escalation timestamps
  // may not predate the latest reminder.
  assert.throws(
    () => ledger.markReminded('approval-1', 1_900),
    isCode('E_VALIDATION_FAILED'),
  );
  ledger.markReminded('approval-1', 2_500);
  assert.throws(
    () => ledger.markEscalated('approval-1', 2_400, 'senior', policy(1, 9_000), 2),
    isCode('E_VALIDATION_FAILED'),
  );
  const second = ledger.markEscalated('approval-1', 3_000, 'senior', policy(1, 9_000), 2);
  assert.equal(second.escalationCount, 2);
  assert.equal(second.escalatedAt, 3_000);
  assert.equal(second.escalatedTemplate, 'senior');
  assert.equal(second.requiredApprovals, 2);
  assert.equal(second.ttlMs, 9_000);
  assert.equal(second.reminders, 2);
  assert.equal(second.lastRemindedAt, 2_500);

  // The latest escalation restarts the TTL window.
  now = 11_999;
  assert.equal(ledger.get('approval-1')?.state, 'pending');
  now = 12_000;
  assert.equal(ledger.get('approval-1')?.state, 'expired');
  assert.throws(
    () => ledger.markEscalated('approval-1', 12_100, 'director', policy(3, 12_000), 3),
    (error: unknown) =>
      isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
      (error as NovaError).context?.['state'] === 'expired',
  );
});

test('schema 10 stores escalation counts and upgrades schema 4 and 5 ledgers', () => {
  assert.equal(EXTENSION_APPROVAL_STORE_SCHEMA, 11);
  const dir = tempDir();
  try {
    const file = join(dir, EXTENSION_APPROVAL_FILE);
    writeFileSync(file, JSON.stringify({ schema: 4, records: [baseStored()] }), 'utf8');
    const fromV4 = new ExtensionApprovalLedger({ file, now: () => 2_000 });
    assert.equal(fromV4.get('approval-1')?.escalationCount, undefined);
    fromV4.markReminded('approval-1', 1_100);
    assert.equal(
      (JSON.parse(readFileSync(file, 'utf8')) as { schema: number }).schema,
      EXTENSION_APPROVAL_STORE_SCHEMA,
    );

    // Schema 5 read fills the escalation count from the stamped template.
    writeFileSync(
      file,
      JSON.stringify({
        schema: 5,
        records: [
          baseStored({
            requiredApprovals: 2,
            reminders: 1,
            lastRemindedAt: 1_200,
            escalatedAt: 1_300,
            escalatedTemplate: 'review',
          }),
        ],
      }),
      'utf8',
    );
    const fromV5 = new ExtensionApprovalLedger({ file, now: () => 2_000 });
    const loaded = fromV5.get('approval-1');
    assert.equal(loaded?.escalationCount, 1);
    assert.equal(loaded?.escalatedAt, 1_300);
    assert.equal(loaded?.escalatedTemplate, 'review');
    fromV5.markReminded('approval-1', 1_400);
    const upgraded = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(upgraded.schema, EXTENSION_APPROVAL_STORE_SCHEMA);
    assert.equal(upgraded.records[0]?.['escalationCount'], 1);
    assert.equal(upgraded.records[0]?.['escalatedTemplate'], 'review');

    // Schema 6 round-trips an explicit multi-level count and clean records.
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_APPROVAL_STORE_SCHEMA,        alarmActivity: [],        records: [
          baseStored({
            id: 'multi',
            requiredApprovals: 3,
            escalatedAt: 1_300,
            escalatedTemplate: 'senior',
            escalationCount: 2,
          }),
          baseStored({ id: 'clean' }),
        ],
      }),
      'utf8',
    );
    const current = new ExtensionApprovalLedger({ file });
    assert.equal(current.get('multi')?.escalationCount, 2);
    assert.equal(current.get('multi')?.escalatedTemplate, 'senior');
    assert.equal(current.get('clean')?.escalationCount, undefined);

    // Every malformed schema-6 escalation shape rejects the whole document.
    for (const variant of [
      { escalatedAt: 1_300, escalatedTemplate: 'review' },
      { escalatedAt: 1_300, escalationCount: 1 },
      { escalatedTemplate: 'review', escalationCount: 1 },
      { escalationCount: 1 },
      { escalatedAt: 999, escalatedTemplate: 'review', escalationCount: 1 },
      { escalatedAt: '1300', escalatedTemplate: 'review', escalationCount: 1 },
      { escalatedAt: 1.5, escalatedTemplate: 'review', escalationCount: 1 },
      { escalatedAt: 1_300, escalatedTemplate: '1bad', escalationCount: 1 },
      { escalatedAt: 1_300, escalatedTemplate: 5, escalationCount: 1 },
      { escalatedAt: 1_300, escalatedTemplate: 'review', escalationCount: 0 },
      { escalatedAt: 1_300, escalatedTemplate: 'review', escalationCount: 9 },
      { escalatedAt: 1_300, escalatedTemplate: 'review', escalationCount: 1.5 },
      { escalatedAt: 1_300, escalatedTemplate: 'review', escalationCount: '1' },
    ]) {
      writeFileSync(
        file,
        JSON.stringify({ schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records: [baseStored(variant)] }),
        'utf8',
      );
      assert.throws(
        () => new ExtensionApprovalLedger({ file }).list(),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
        JSON.stringify(variant),
      );
    }

    // Older schemas reject fields they never defined.
    writeFileSync(
      file,
      JSON.stringify({
        schema: 5,
        records: [
          baseStored({ escalatedAt: 1_300, escalatedTemplate: 'review', escalationCount: 1 }),
        ],
      }),
      'utf8',
    );
    assert.throws(
      () => new ExtensionApprovalLedger({ file }).list(),
      isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
    );
    writeFileSync(
      file,
      JSON.stringify({
        schema: 4,
        records: [baseStored({ escalatedAt: 1_300, escalatedTemplate: 'review' })],
      }),
      'utf8',
    );
    assert.throws(
      () => new ExtensionApprovalLedger({ file }).list(),
      isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reminder chains escalate level by level, grant budget per level and validate options', async () => {
  const settings = chainSettings();
  const now = Date.now();
  const ledger = new ExtensionApprovalLedger();
  const open = (id: string, action: 'install' | 'load', extra: Readonly<Record<string, unknown>> = {}) =>
    ledger.open({
      id,
      slotId: 'ai',
      action,
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: now - 2_000,
      ttlMs: 600_000,
      ...extra,
    });

  const noEscalateGate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
    remind: () => {},
  };
  const validTemplates = settings.templates;
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: chainGate(),
        escalationChain: 'review' as never,
        templates: validTemplates,
      }),
    isConfigPath('extensionApprovalReminder.escalationChain'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: chainGate(),
        escalationChain: [],
        templates: validTemplates,
      }),
    isConfigPath('extensionApprovalReminder.escalationChain'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: chainGate(),
        escalationChain: ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'],
        templates: validTemplates,
      }),
    isConfigPath('extensionApprovalReminder.escalationChain'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: chainGate(),
        escalationChain: ['review', 'review'],
        templates: validTemplates,
      }),
    isConfigPath('extensionApprovalReminder.escalationChain[1]'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: chainGate(),
        escalationChain: ['1bad'],
        templates: validTemplates,
      }),
    isConfigPath('extensionApprovalReminder.escalationChain[0]'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: chainGate(),
        escalateTo: 'review',
        escalationChain: ['review'],
        templates: validTemplates,
      }),
    isConfigPath('extensionApprovalReminder.escalationChain'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: chainGate(),
        escalationChain: ['review'],
      }),
    isConfigPath('extensionApprovalReminder.templates'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: chainGate(),
        escalationChain: ['review', 'senior'],
        templates: { review: validTemplates.review! },
      }),
    isConfigPath('extensionApprovalReminder.templates'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: chainGate(),
        escalationChain: ['review'],
        templates: { review: { defaults: 'x' } as never },
      }),
    isConfigPath('extensionApprovalReminder.templates'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalReminder({
        ledger,
        gate: noEscalateGate,
        escalationChain: ['review'],
        templates: validTemplates,
      }),
    isConfigPath('extensionApprovalReminder.gate'),
  );

  open('chain-install', 'install');
  ledger.markReminded('chain-install', now - 1_000);
  open('chain-load', 'load');
  ledger.markReminded('chain-load', now - 1_000);
  open('chain-rejected', 'load');
  ledger.markReminded('chain-rejected', now - 1_000);
  ledger.decide('chain-rejected', { state: 'rejected', decidedAt: now - 900 });
  open('chain-manual', 'load');
  ledger.markReminded('chain-manual', now - 1_000);
  ledger.markEscalated('chain-manual', now - 50, 'review', policy(2, 6_000));

  const calls: {
    readonly request: ExtensionLifecycleApprovalRequest;
    readonly escalation: ExtensionLifecycleApprovalEscalation;
  }[] = [];
  let failSenior = true;
  const reminder = new ExtensionApprovalReminder({
    ledger,
    gate: chainGate({
      escalate(request, escalation) {
        if (escalation.template === 'senior' && failSenior) {
          throw new Error('senior pager down');
        }
        calls.push({ request, escalation });
      },
    }),
    intervalMs: 100,
    maxAttempts: 1,
    escalationChain: ['review', 'senior', 'director'],
    templates: validTemplates,
  });
  assert.equal(reminder.escalateTo, 'review');
  assert.deepEqual(reminder.escalationChain, ['review', 'senior', 'director']);
  assert.equal(Object.isFrozen(reminder.escalationChain), true);
  const plain = new ExtensionApprovalReminder({
    ledger,
    gate: { authorize: () => ({ decision: 'pending' }), remind: () => {} },
  });
  assert.deepEqual(plain.escalationChain, []);
  assert.equal(plain.escalateTo, undefined);
  assert.equal(await plain.escalateDueNow(), 0);
  assert.equal(await plain.remindDueNow(), 0);

  // The first level takes over both exhausted records but skips decided ones.
  assert.equal(await reminder.escalateDueNow(), 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((entry) => [entry.escalation.approvalId, entry.escalation.template, entry.escalation.level]),
    [
      ['chain-install', 'review', 1],
      ['chain-load', 'review', 1],
    ],
  );
  const installReview = ledger.get('chain-install');
  assert.equal(installReview?.escalationCount, 1);
  assert.equal(installReview?.escalatedTemplate, 'review');
  assert.equal(installReview?.requiredApprovals, 2);
  assert.equal(installReview?.ttlMs, 6_000);
  assert.equal(ledger.get('chain-rejected')?.escalationCount, undefined);

  // Level two needs its own reminder budget and one interval after the escalation.
  assert.equal(await reminder.escalateDueNow(), 0);
  assert.equal(await reminder.remindDueNow(), 0);
  await sleep(140);
  assert.equal(await reminder.remindDueNow(), 3);
  for (const id of ['chain-install', 'chain-load', 'chain-manual']) {
    assert.equal(ledger.get(id)?.reminders, 2);
  }
  assert.equal(await reminder.escalateDueNow(), 0);
  await sleep(140);

  // A failing escalation leaves every record at level one for the next pass.
  assert.equal(await reminder.escalateDueNow(), 0);
  assert.equal(ledger.get('chain-install')?.escalationCount, 1);
  assert.equal(ledger.get('chain-install')?.escalatedTemplate, 'review');
  assert.equal(calls.length, 2);

  failSenior = false;
  assert.equal(await reminder.escalateDueNow(), 3);
  assert.equal(calls.length, 5);
  const seniorCalls = calls.slice(2);
  for (const entry of seniorCalls) {
    assert.equal(entry.escalation.template, 'senior');
    assert.equal(entry.escalation.level, 2);
    assert.equal(entry.escalation.attempt, 2);
  }
  const installSenior = ledger.get('chain-install');
  assert.equal(installSenior?.escalationCount, 2);
  assert.equal(installSenior?.escalatedTemplate, 'senior');
  assert.equal(installSenior?.requiredApprovals, 4);
  assert.equal(installSenior?.ttlMs, 7_000);
  const loadSenior = ledger.get('chain-load');
  assert.equal(loadSenior?.escalationCount, 2);
  assert.equal(loadSenior?.requiredApprovals, 2);
  assert.equal(loadSenior?.ttlMs, 9_000);
  const manualSenior = ledger.get('chain-manual');
  assert.equal(manualSenior?.escalationCount, 2);
  assert.equal(manualSenior?.escalatedTemplate, 'senior');

  // Level three grants one more reminder budget and takes over the final template.
  assert.equal(await reminder.remindDueNow(), 0);
  await sleep(140);
  assert.equal(await reminder.remindDueNow(), 3);
  await sleep(140);
  assert.equal(await reminder.escalateDueNow(), 3);
  assert.equal(calls.length, 8);
  const directorCalls = calls.slice(5);
  for (const entry of directorCalls) {
    assert.equal(entry.escalation.template, 'director');
    assert.equal(entry.escalation.level, 3);
    assert.equal(entry.escalation.attempt, 3);
  }
  const installDirector = ledger.get('chain-install');
  assert.equal(installDirector?.escalationCount, 3);
  assert.equal(installDirector?.escalatedTemplate, 'director');
  assert.equal(installDirector?.requiredApprovals, 4);
  assert.equal(installDirector?.ttlMs, 12_000);
  const loadDirector = ledger.get('chain-load');
  assert.equal(loadDirector?.escalationCount, 3);
  assert.equal(loadDirector?.requiredApprovals, 3);
  assert.equal(loadDirector?.ttlMs, 12_000);

  // The final level receives its own budget; once spent the chain goes quiet.
  await sleep(140);
  assert.equal(await reminder.remindDueNow(), 3);
  for (const id of ['chain-install', 'chain-load', 'chain-manual']) {
    assert.equal(ledger.get(id)?.reminders, 4);
  }
  await sleep(140);
  assert.equal(await reminder.escalateDueNow(), 0);
  assert.equal(await reminder.remindDueNow(), 0);
  assert.equal(calls.length, 8);
  assert.equal(ledger.get('chain-install')?.reminders, 4);
});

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

test('HTTP escalation route advances through a chain, observes levels and survives a restart', async () => {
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
          nodeId: 'node-chain-http',
          downloader: {
            download(): Promise<never> {
              return Promise.reject(new Error('download must not run for a pending approval'));
            },
          },
          approvals: {
            gate,
            approverGroups: {
              ops: ['ops-1'],
              leads: ['lead-1'],
              directors: ['director-1'],
            },
            templates: {
              review: {
                requiredApprovals: 1,
                approvers: ['@ops'],
                ttlMs: 20_000,
              },
              senior: {
                requiredApprovals: 3,
                approvers: ['@leads'],
                ttlMs: 30_000,
              },
              director: {
                requiredApprovals: 1,
                approvers: ['@directors'],
                ttlMs: 40_000,
              },
            },
            reminder: {
              intervalMs: 60_000,
              maxAttempts: 1,
              escalationChain: ['review', 'senior', 'director'],
            },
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
    assert.equal(pending['escalationCount'], undefined);

    const escalatePath = `/control/extensions/lifecycle/approvals/${approvalId}/escalate`;
    const firstEscalation = resultsOf(await call(first.base, 'POST', escalatePath))[
      'approval'
    ] as Record<string, unknown>;
    assert.equal(firstEscalation['escalatedTemplate'], 'review');
    assert.equal(firstEscalation['escalationCount'], 1);
    assert.equal(firstEscalation['requiredApprovals'], 1);
    assert.equal(firstEscalation['ttlMs'], 20_000);
    assert.equal(escalations.length, 1);
    assert.equal(escalations[0]?.template, 'review');
    assert.equal(escalations[0]?.level, 1);
    assert.equal(escalations[0]?.attempt, 0);

    const secondEscalation = resultsOf(await call(first.base, 'POST', escalatePath))[
      'approval'
    ] as Record<string, unknown>;
    assert.equal(secondEscalation['escalatedTemplate'], 'senior');
    assert.equal(secondEscalation['escalationCount'], 2);
    assert.equal(secondEscalation['requiredApprovals'], 3);
    assert.equal(secondEscalation['ttlMs'], 30_000);
    assert.equal(escalations.length, 2);
    assert.equal(escalations[1]?.template, 'senior');
    assert.equal(escalations[1]?.level, 2);

    // The active template's allowlist governs decisions after the second level.
    assertProblem(
      await call(
        first.base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/approve`,
        {},
        { 'x-nova-principal': 'ops-1' },
      ),
      403,
      'E_EXTENSION_APPROVAL_FORBIDDEN',
    );
    const partial = resultsOf(
      await call(
        first.base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/approve`,
        {},
        { 'x-nova-principal': 'lead-1' },
      ),
    )['approval'] as Record<string, unknown>;
    assert.equal(partial['state'], 'pending');
    assert.equal((partial['signatures'] as unknown[]).length, 1);

    const thirdEscalation = resultsOf(await call(first.base, 'POST', escalatePath))[
      'approval'
    ] as Record<string, unknown>;
    assert.equal(thirdEscalation['escalatedTemplate'], 'director');
    assert.equal(thirdEscalation['escalationCount'], 3);
    assert.equal(thirdEscalation['requiredApprovals'], 3);
    assert.equal(thirdEscalation['ttlMs'], 40_000);
    assert.equal(escalations.length, 3);
    assert.equal(escalations[2]?.template, 'director');
    assert.equal(escalations[2]?.level, 3);
    assert.equal(escalations[2]?.attempt, 0);

    const repeated = assertProblem(
      await call(first.base, 'POST', escalatePath),
      409,
      'E_EXTENSION_APPROVAL_STATE',
    );
    assert.equal((repeated['context'] as Record<string, unknown>)['state'], 'escalated');
    assert.equal(escalations.length, 3);

    const fetched = resultsOf(
      await call(first.base, 'GET', `/control/extensions/lifecycle/approvals/${approvalId}`),
    )['approval'] as Record<string, unknown>;
    assert.equal(fetched['escalatedTemplate'], 'director');
    assert.equal(fetched['escalationCount'], 3);

    const observed = resultsOf(
      await call(first.base, 'GET', '/workbench/extensions/approvals?state=pending'),
    )['approvals'] as Record<string, unknown>[];
    const observedApproval = observed.find((entry) => entry['id'] === approvalId);
    assert.ok(observedApproval !== undefined);
    assert.equal(observedApproval['escalationCount'], 3);
    assert.equal(observedApproval['escalatedTemplate'], 'director');
    assert.equal(observedApproval['escalatedAt'], thirdEscalation['escalatedAt']);

    const stored = JSON.parse(readFileSync(join(dir, EXTENSION_APPROVAL_FILE), 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(stored.schema, 11);
    assert.equal(stored.records[0]?.['escalationCount'], 3);
    assert.equal(stored.records[0]?.['escalatedTemplate'], 'director');
  } finally {
    await first.close();
  }

  const second = await start();
  try {
    const restored = resultsOf(
      await call(second.base, 'GET', `/control/extensions/lifecycle/approvals/${approvalId}`),
    )['approval'] as Record<string, unknown>;
    assert.equal(restored['escalatedTemplate'], 'director');
    assert.equal(restored['escalationCount'], 3);
    assert.equal(restored['requiredApprovals'], 3);
    assertProblem(
      await call(
        second.base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/escalate`,
      ),
      409,
      'E_EXTENSION_APPROVAL_STATE',
    );
    assert.equal(escalations.length, 3);
  } finally {
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
