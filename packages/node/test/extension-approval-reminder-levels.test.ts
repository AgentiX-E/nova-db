import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from '../src/errors.ts';
import {
  ExtensionApprovalLedger,
  ExtensionApprovalReminder,
  MAX_EXTENSION_APPROVAL_ESCALATION_AFTER_MS,
  MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
  MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
  parseExtensionApprovalSettings,
  type ExtensionLifecycleApprovalEscalation,
  type ExtensionLifecycleGate,
  type ResolvedExtensionApprovalPolicy,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';

function isConfigPath(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await sleep(20);
  }
  assert.ok(predicate(), 'condition was not reached before timeout');
}

function gate(overrides: Partial<ExtensionLifecycleGate> = {}): ExtensionLifecycleGate {
  return {
    authorize: () => ({ decision: 'pending' }),
    remind: () => {},
    escalate: () => {},
    ...overrides,
  };
}

const TEMPLATES = {
  review: { requiredApprovals: 2, ttlMs: 20_000 },
  senior: { requiredApprovals: 1, ttlMs: 30_000 },
};

function resolvedTemplates() {
  return parseExtensionApprovalSettings({ gate: gate(), templates: TEMPLATES }).templates;
}

function parseReminder(reminder: unknown, lifecycleGate: ExtensionLifecycleGate = gate()) {
  return parseExtensionApprovalSettings({
    gate: lifecycleGate,
    templates: TEMPLATES,
    reminder,
  }).reminder;
}

function policy(requiredApprovals: number, ttlMs: number): ResolvedExtensionApprovalPolicy {
  return { requiredApprovals, ttlMs, forbidSelfApproval: false };
}

test('per-level reminder overrides parse, freeze and reject malformed levels', () => {
  assert.equal(MAX_EXTENSION_APPROVAL_ESCALATION_AFTER_MS, 604_800_000);

  const parsed = parseReminder({
    intervalMs: 1_000,
    maxAttempts: 2,
    escalationChain: ['review', 'senior'],
    levels: [{ intervalMs: 500 }, { maxAttempts: 4, escalateAfterMs: 3_000 }],
  });
  assert.deepEqual(parsed?.levels, [{ intervalMs: 500 }, { maxAttempts: 4, escalateAfterMs: 3_000 }]);
  assert.equal(Object.isFrozen(parsed?.levels), true);
  assert.equal(Object.isFrozen(parsed?.levels?.[0]), true);
  assert.equal(Object.isFrozen(parsed?.levels?.[1]), true);
  assert.deepEqual(Object.keys(parsed?.levels?.[0] ?? {}), ['intervalMs']);

  // The single-template form is a one-level chain and accepts exactly one level.
  const single = parseReminder({ escalateTo: 'review', levels: [{ maxAttempts: 1 }] });
  assert.deepEqual(single?.levels, [{ maxAttempts: 1 }]);

  // Levels are refused without an escalation chain.
  assert.throws(
    () => parseReminder({ levels: [{ maxAttempts: 1 }] }),
    isConfigPath('extensionLifecycle.approvals.reminder.levels'),
  );
  assert.throws(
    () => parseReminder({ escalationChain: ['review', 'senior'], levels: {} }),
    isConfigPath('extensionLifecycle.approvals.reminder.levels'),
  );
  assert.throws(
    () => parseReminder({ escalationChain: ['review', 'senior'], levels: [] }),
    isConfigPath('extensionLifecycle.approvals.reminder.levels'),
  );
  assert.throws(
    () =>
      parseReminder({
        escalationChain: ['review', 'senior'],
        levels: [{ maxAttempts: 1 }, { maxAttempts: 1 }, { maxAttempts: 1 }],
      }),
    isConfigPath('extensionLifecycle.approvals.reminder.levels'),
  );
  assert.throws(
    () =>
      parseReminder({
        escalateTo: 'review',
        levels: [{ maxAttempts: 1 }, { maxAttempts: 1 }],
      }),
    isConfigPath('extensionLifecycle.approvals.reminder.levels'),
  );
});

test('per-level reminder options validate shapes and expose frozen getters', () => {
  const ledger = new ExtensionApprovalLedger();
  const templates = resolvedTemplates();

  const build = (extra: Readonly<Record<string, unknown>>) =>
    new ExtensionApprovalReminder({
      ledger,
      gate: gate(),
      templates,
      ...extra,
    });

  assert.throws(() => build({ levels: [{ maxAttempts: 1 }] }), isConfigPath('extensionApprovalReminder.levels'));
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{ maxAttempts: 1 }, { maxAttempts: 1 }] }),
    isConfigPath('extensionApprovalReminder.levels'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: 'one' }),
    isConfigPath('extensionApprovalReminder.levels'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [] }),
    isConfigPath('extensionApprovalReminder.levels'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [7] }),
    isConfigPath('extensionApprovalReminder.levels[0]'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{ maxAttempts: 1, extra: true }] }),
    isConfigPath('extensionApprovalReminder.levels[0].extra'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{}] }),
    isConfigPath('extensionApprovalReminder.levels[0]'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{ intervalMs: 99 }] }),
    isConfigPath('extensionApprovalReminder.levels[0].intervalMs'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{ intervalMs: MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS + 1 }] }),
    isConfigPath('extensionApprovalReminder.levels[0].intervalMs'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{ maxAttempts: 0 }] }),
    isConfigPath('extensionApprovalReminder.levels[0].maxAttempts'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{ maxAttempts: MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS + 1 }] }),
    isConfigPath('extensionApprovalReminder.levels[0].maxAttempts'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{ escalateAfterMs: -1 }] }),
    isConfigPath('extensionApprovalReminder.levels[0].escalateAfterMs'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{ escalateAfterMs: MAX_EXTENSION_APPROVAL_ESCALATION_AFTER_MS + 1 }] }),
    isConfigPath('extensionApprovalReminder.levels[0].escalateAfterMs'),
  );
  assert.throws(
    () => build({ escalateTo: 'review', levels: [{ escalateAfterMs: 1.5 }] }),
    isConfigPath('extensionApprovalReminder.levels[0].escalateAfterMs'),
  );

  const plain = build({});
  assert.deepEqual(plain.levels, []);
  assert.equal(Object.isFrozen(plain.levels), true);
  const configured = build({
    escalateTo: 'review',
    levels: [{ intervalMs: 200, escalateAfterMs: 400 }],
  });
  assert.equal(configured.escalateTo, 'review');
  assert.deepEqual(configured.levels, [{ intervalMs: 200, escalateAfterMs: 400 }]);
  assert.equal(Object.isFrozen(configured.levels), true);
  assert.equal(Object.isFrozen(configured.levels[0]), true);
  assert.equal(configured.intervalMs, 300_000);
  assert.equal(configured.maxAttempts, 3);
});

test('per-level budgets pace reminders and grant the final level its own budget', async () => {
  const now = Date.now();
  const ledger = new ExtensionApprovalLedger();
  ledger.open({
    id: 'cadence',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: now - 5_000,
    ttlMs: 600_000,
  });
  const calls: ExtensionLifecycleApprovalEscalation[] = [];
  const reminder = new ExtensionApprovalReminder({
    ledger,
    gate: gate({
      escalate(_request, escalation) {
        calls.push(escalation);
      },
    }),
    intervalMs: 100,
    maxAttempts: 2,
    escalationChain: ['review', 'senior'],
    levels: [{ intervalMs: 250, maxAttempts: 1 }, { intervalMs: 100, maxAttempts: 2 }],
    templates: resolvedTemplates(),
  });

  // Base level keeps the global cadence and budget of two reminders.
  assert.equal(await reminder.remindDueNow(), 1);
  assert.equal(await reminder.remindDueNow(), 0);
  await sleep(130);
  assert.equal(await reminder.remindDueNow(), 1);
  assert.equal(await reminder.remindDueNow(), 0);
  assert.equal(ledger.get('cadence')?.reminders, 2);

  // Level one adopts its own interval and single-attempt budget.
  await sleep(130);
  assert.equal(await reminder.escalateDueNow(), 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.template, 'review');
  assert.equal(calls[0]?.level, 1);
  assert.equal(calls[0]?.attempt, 2);
  assert.equal(await reminder.remindDueNow(), 0);
  await sleep(130);
  assert.equal(await reminder.remindDueNow(), 0);
  await sleep(150);
  assert.equal(await reminder.remindDueNow(), 1);
  assert.equal(ledger.get('cadence')?.reminders, 3);
  assert.equal(await reminder.remindDueNow(), 0);

  // Escalating out of level one waits for its own interval.
  await sleep(130);
  assert.equal(await reminder.escalateDueNow(), 0);
  await sleep(150);
  assert.equal(await reminder.escalateDueNow(), 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.template, 'senior');
  assert.equal(calls[1]?.level, 2);
  assert.equal(calls[1]?.attempt, 3);

  // The final level receives its own two-attempt budget and then goes quiet.
  await sleep(130);
  assert.equal(await reminder.remindDueNow(), 1);
  assert.equal(ledger.get('cadence')?.reminders, 4);
  await sleep(130);
  assert.equal(await reminder.remindDueNow(), 1);
  assert.equal(ledger.get('cadence')?.reminders, 5);
  assert.equal(await reminder.remindDueNow(), 0);
  await sleep(130);
  assert.equal(await reminder.escalateDueNow(), 0);
  assert.equal(await reminder.remindDueNow(), 0);
  assert.equal(ledger.get('cadence')?.escalationCount, 2);
  assert.equal(calls.length, 2);
});

test('conditional escalation waits for escalateAfterMs before entering a level', async () => {
  // The base level loses its reminder budget but the request is still too young.
  const firstLedger = new ExtensionApprovalLedger();
  const now = Date.now();
  firstLedger.open({
    id: 'condition',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: now - 1_200,
    ttlMs: 600_000,
  });
  firstLedger.markReminded('condition', now - 300);
  firstLedger.markReminded('condition', now - 250);
  const firstCalls: ExtensionLifecycleApprovalEscalation[] = [];
  const firstReminder = new ExtensionApprovalReminder({
    ledger: firstLedger,
    gate: gate({
      escalate(_request, escalation) {
        firstCalls.push(escalation);
      },
    }),
    intervalMs: 100,
    maxAttempts: 2,
    escalationChain: ['review'],
    levels: [{ escalateAfterMs: 1_600 }],
    templates: resolvedTemplates(),
  });
  assert.equal(await firstReminder.escalateDueNow(), 0);
  assert.equal(firstCalls.length, 0);
  assert.equal(firstLedger.get('condition')?.escalationCount, undefined);
  assert.equal(await firstReminder.remindDueNow(), 0);
  await sleep(600);
  assert.equal(await firstReminder.escalateDueNow(), 1);
  assert.equal(firstCalls.length, 1);
  assert.equal(firstCalls[0]?.template, 'review');
  assert.equal(firstCalls[0]?.level, 1);
  assert.equal(firstCalls[0]?.attempt, 2);

  // A later level gates on its own age measured from the original request.
  const secondLedger = new ExtensionApprovalLedger();
  const laterNow = Date.now();
  secondLedger.open({
    id: 'later',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: laterNow - 1_000,
    ttlMs: 600_000,
  });
  secondLedger.markReminded('later', laterNow - 400);
  const secondCalls: ExtensionLifecycleApprovalEscalation[] = [];
  const secondReminder = new ExtensionApprovalReminder({
    ledger: secondLedger,
    gate: gate({
      escalate(_request, escalation) {
        secondCalls.push(escalation);
      },
    }),
    intervalMs: 100,
    maxAttempts: 1,
    escalationChain: ['review', 'senior'],
    levels: [{ escalateAfterMs: 0 }, { escalateAfterMs: 1_800 }],
    templates: resolvedTemplates(),
  });
  assert.equal(await secondReminder.escalateDueNow(), 1);
  assert.equal(secondCalls[0]?.template, 'review');
  await sleep(130);
  assert.equal(await secondReminder.remindDueNow(), 1);
  await sleep(130);
  assert.equal(await secondReminder.escalateDueNow(), 0);
  assert.equal(secondCalls.length, 1);
  await sleep(700);
  assert.equal(await secondReminder.escalateDueNow(), 1);
  assert.equal(secondCalls.length, 2);
  assert.equal(secondCalls[1]?.template, 'senior');
  assert.equal(secondCalls[1]?.level, 2);
  assert.equal(secondCalls[1]?.attempt, 2);
});

test('the reminder timer ticks at the smallest configured interval and lifecycle forwards levels', async () => {
  const now = Date.now();
  const ledger = new ExtensionApprovalLedger();
  ledger.open({
    id: 'tick',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: now - 10_000,
    ttlMs: 600_000,
  });
  ledger.markReminded('tick', now - 5_000);
  ledger.markEscalated('tick', now - 1_000, 'review', policy(1, 600_000), 1);
  const deliveries: string[] = [];
  const reminder = new ExtensionApprovalReminder({
    ledger,
    gate: gate({
      remind(request) {
        deliveries.push(request.id);
      },
    }),
    intervalMs: 4_000,
    maxAttempts: 1,
    escalationChain: ['review'],
    levels: [{ intervalMs: 100 }],
    templates: resolvedTemplates(),
  });
  assert.equal(reminder.intervalMs, 4_000);
  reminder.start();
  try {
    await waitFor(() => deliveries.length === 1);
  } finally {
    reminder.stop();
  }
  assert.deepEqual(deliveries, ['tick']);
  assert.equal(ledger.get('tick')?.reminders, 2);

  // Lifecycle construction validates and forwards levels through the config parser.
  const root = mkdtempSync(join(tmpdir(), 'novadb-reminder-levels-'));
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-levels',
      rootDirectory: join(root, 'root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: gate(),
        templates: { review: { requiredApprovals: 1, ttlMs: 20_000 } },
        reminder: {
          intervalMs: 60_000,
          maxAttempts: 1,
          escalationChain: ['review'],
          levels: [{ intervalMs: 120_000, maxAttempts: 2, escalateAfterMs: 5_000 }],
        },
      },
    },
    join(root, 'default'),
  );
  try {
    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending approval');
    const reminded = await surface.remindApproval(pending.approval.id);
    assert.equal(reminded.reminders, 1);
    const escalated = await surface.escalateApproval(pending.approval.id);
    assert.equal(escalated.escalationCount, 1);
    assert.equal(escalated.escalatedTemplate, 'review');
  } finally {
    surface.close();
    rmSync(root, { recursive: true, force: true });
  }
});
