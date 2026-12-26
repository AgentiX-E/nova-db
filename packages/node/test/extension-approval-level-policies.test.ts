import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  ExtensionApprovalLedger,
  ExtensionApprovalReminder,
  MAX_EXTENSION_APPROVAL_QUORUM,
  MAX_EXTENSION_APPROVAL_TTL_MS,
  MIN_EXTENSION_APPROVAL_QUORUM,
  MIN_EXTENSION_APPROVAL_TTL_MS,
  parseExtensionApprovalSettings,
  type ExtensionLifecycleApprovalEscalation,
  type ExtensionLifecycleGate,
  type ResolvedExtensionApprovalPolicy,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { createNovaServer } from '../src/http/server.ts';
import { parseUserConfig } from '../src/config.ts';

function isConfigPath(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function isValidation(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VALIDATION_FAILED';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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
  review: { requiredApprovals: 1, ttlMs: 20_000 },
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

interface HttpResult {
  readonly status: number;
  readonly json: Record<string, unknown> | null;
  readonly text: string;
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

test('level ttl and quorum overrides parse, freeze and reject malformed values', () => {
  const parsed = parseReminder({
    intervalMs: 1_000,
    maxAttempts: 2,
    escalationChain: ['review', 'senior'],
    levels: [
      { ttlMs: 5_000, requiredApprovals: 3 },
      { requiredApprovals: 2, ttlMs: MAX_EXTENSION_APPROVAL_TTL_MS },
    ],
  });
  assert.deepEqual(parsed?.levels, [
    { ttlMs: 5_000, requiredApprovals: 3 },
    { requiredApprovals: 2, ttlMs: MAX_EXTENSION_APPROVAL_TTL_MS },
  ]);
  assert.equal(Object.isFrozen(parsed?.levels), true);
  assert.equal(Object.isFrozen(parsed?.levels?.[0]), true);
  assert.deepEqual(Object.keys(parsed?.levels?.[0] ?? {}), ['ttlMs', 'requiredApprovals']);

  // Either field alone is enough to configure a level.
  assert.deepEqual(
    parseReminder({ escalateTo: 'review', levels: [{ ttlMs: MIN_EXTENSION_APPROVAL_TTL_MS }] })?.levels,
    [{ ttlMs: MIN_EXTENSION_APPROVAL_TTL_MS }],
  );
  assert.deepEqual(
    parseReminder({ escalateTo: 'review', levels: [{ requiredApprovals: MAX_EXTENSION_APPROVAL_QUORUM }] })
      ?.levels,
    [{ requiredApprovals: MAX_EXTENSION_APPROVAL_QUORUM }],
  );

  // Overrides still require an escalation chain and a well-formed entry.
  assert.throws(
    () => parseReminder({ levels: [{ ttlMs: 5_000 }] }),
    isConfigPath('extensionLifecycle.approvals.reminder.levels'),
  );
  assert.throws(
    () =>
      parseReminder({
        escalationChain: ['review', 'senior'],
        levels: [{ ttlMs: 5_000 }, { ttlMs: 6_000 }, { ttlMs: 7_000 }],
      }),
    isConfigPath('extensionLifecycle.approvals.reminder.levels'),
  );
  const malformed: readonly [unknown, string][] = [
    [{ ttlMs: MIN_EXTENSION_APPROVAL_TTL_MS - 1 }, 'ttlMs'],
    [{ ttlMs: MAX_EXTENSION_APPROVAL_TTL_MS + 1 }, 'ttlMs'],
    [{ ttlMs: 1.5 }, 'ttlMs'],
    [{ ttlMs: '5000' }, 'ttlMs'],
    [{ requiredApprovals: MIN_EXTENSION_APPROVAL_QUORUM - 1 }, 'requiredApprovals'],
    [{ requiredApprovals: MAX_EXTENSION_APPROVAL_QUORUM + 1 }, 'requiredApprovals'],
    [{ requiredApprovals: 2.5 }, 'requiredApprovals'],
    [{ requiredApprovals: '2' }, 'requiredApprovals'],
    [{ ttlMs: 5_000, extra: true }, 'extra'],
  ];
  for (const [entry, field] of malformed) {
    assert.throws(
      () => parseReminder({ escalateTo: 'review', levels: [entry] }),
      isConfigPath(`extensionLifecycle.approvals.reminder.levels[0].${field}`),
      JSON.stringify(entry),
    );
  }
});

test('reminder options validate level ttl and quorum overrides and expose frozen levels', () => {
  const ledger = new ExtensionApprovalLedger();
  const templates = resolvedTemplates();
  const build = (extra: Readonly<Record<string, unknown>>) =>
    new ExtensionApprovalReminder({
      ledger,
      gate: gate(),
      templates,
      escalateTo: 'review',
      ...extra,
    });

  const malformed: readonly [unknown, string][] = [
    [{ ttlMs: 0 }, 'ttlMs'],
    [{ ttlMs: MAX_EXTENSION_APPROVAL_TTL_MS + 1 }, 'ttlMs'],
    [{ ttlMs: 2.5 }, 'ttlMs'],
    [{ requiredApprovals: 0 }, 'requiredApprovals'],
    [{ requiredApprovals: MAX_EXTENSION_APPROVAL_QUORUM + 1 }, 'requiredApprovals'],
    [{ requiredApprovals: 1.5 }, 'requiredApprovals'],
    [{ ttlMs: 5_000, unknown: 1 }, 'unknown'],
  ];
  for (const [entry, field] of malformed) {
    assert.throws(
      () => build({ levels: [entry] }),
      isConfigPath(`extensionApprovalReminder.levels[0].${field}`),
      JSON.stringify(entry),
    );
  }

  const configured = build({ levels: [{ ttlMs: 5_000, requiredApprovals: 2 }] });
  assert.deepEqual(configured.levels, [{ ttlMs: 5_000, requiredApprovals: 2 }]);
  assert.equal(Object.isFrozen(configured.levels), true);
  assert.equal(Object.isFrozen(configured.levels[0]), true);
});

test('markEscalated applies level ttl and quorum overrides monotonically and validates bounds', () => {
  let clock = 1_000_000;
  const ledger = new ExtensionApprovalLedger({ now: () => clock });
  ledger.open({
    id: 'clocked',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: clock,
    requiredApprovals: 1,
    ttlMs: 600_000,
  });

  // Level one adopts both overrides over the template policy.
  ledger.markEscalated('clocked', clock, 'review', policy(2, 20_000), 1, {
    ttlMs: 5_000,
    requiredApprovals: 3,
  });
  assert.equal(ledger.get('clocked')?.ttlMs, 5_000);
  assert.equal(ledger.get('clocked')?.requiredApprovals, 3);
  assert.equal(ledger.get('clocked')?.escalationCount, 1);

  // The overridden TTL counts from the escalation, not the original request.
  clock += 4_999;
  assert.equal(ledger.get('clocked')?.state, 'pending');
  clock += 1;
  assert.equal(ledger.get('clocked')?.state, 'expired');
  assert.equal(ledger.get('clocked')?.expiredAt, 1_000_000 + 5_000);

  // Level two cannot lower the quorum already in force but takes its own TTL.
  const monotonic = new ExtensionApprovalLedger({ now: () => clock });
  monotonic.open({
    id: 'monotonic',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: clock - 2_000,
    ttlMs: 600_000,
  });
  monotonic.markEscalated('monotonic', clock - 1_000, 'review', policy(1, 20_000), 1, {
    ttlMs: 5_000,
    requiredApprovals: 4,
  });
  monotonic.markEscalated('monotonic', clock - 500, 'senior', policy(1, 20_000), 2, {
    ttlMs: 8_000,
    requiredApprovals: 2,
  });
  assert.equal(monotonic.get('monotonic')?.requiredApprovals, 4);
  assert.equal(monotonic.get('monotonic')?.ttlMs, 8_000);
  assert.equal(monotonic.get('monotonic')?.escalationCount, 2);

  // Without an override the template policy governs again while quorum stays monotonic.
  monotonic.markEscalated('monotonic', clock - 100, 'review', policy(1, 9_000), 3);
  assert.equal(monotonic.get('monotonic')?.requiredApprovals, 4);
  assert.equal(monotonic.get('monotonic')?.ttlMs, 9_000);

  // The legacy one-argument-less call applies an override to level one.
  monotonic.open({
    id: 'partial',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: clock - 1_000,
    ttlMs: 600_000,
  });
  const partial = monotonic.markEscalated('partial', clock - 400, 'review', policy(1, 20_000), 1, {
    requiredApprovals: 2,
  });
  assert.equal(partial.requiredApprovals, 2);
  assert.equal(partial.ttlMs, 20_000);

  monotonic.open({
    id: 'legacy',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: clock - 1_000,
    ttlMs: 600_000,
  });
  const legacy = monotonic.markEscalated('legacy', clock - 400, 'review', policy(1, 20_000), undefined, {
    ttlMs: 4_000,
    requiredApprovals: 2,
  });
  assert.equal(legacy.escalationCount, 1);
  assert.equal(legacy.ttlMs, 4_000);
  assert.equal(legacy.requiredApprovals, 2);

  // Malformed overrides are refused before any state is inspected.
  const badOverrides: readonly unknown[] = [
    { ttlMs: MIN_EXTENSION_APPROVAL_TTL_MS - 1 },
    { ttlMs: MAX_EXTENSION_APPROVAL_TTL_MS + 1 },
    { ttlMs: 1.5 },
    { ttlMs: '5000' },
    { requiredApprovals: MIN_EXTENSION_APPROVAL_QUORUM - 1 },
    { requiredApprovals: MAX_EXTENSION_APPROVAL_QUORUM + 1 },
    { requiredApprovals: 2.5 },
    { requiredApprovals: '2' },
  ];
  for (const override of badOverrides) {
    assert.throws(
      () =>
        monotonic.markEscalated(
          'monotonic',
          clock,
          'senior',
          policy(1, 20_000),
          4,
          override as never,
        ),
      isValidation,
      JSON.stringify(override),
    );
  }
});

test('the reminder applies level ttl and quorum overrides while escalating through a chain', async () => {
  const now = Date.now();
  const ledger = new ExtensionApprovalLedger();
  ledger.open({
    id: 'auto',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: now - 1_000,
    ttlMs: 600_000,
  });
  const escalations: ExtensionLifecycleApprovalEscalation[] = [];
  const reminder = new ExtensionApprovalReminder({
    ledger,
    gate: gate({
      escalate(_request, escalation) {
        escalations.push(escalation);
      },
    }),
    intervalMs: 100,
    maxAttempts: 1,
    escalationChain: ['review', 'senior'],
    levels: [
      { ttlMs: 6_000, requiredApprovals: 2 },
      { ttlMs: 9_000, requiredApprovals: 4 },
    ],
    templates: resolvedTemplates(),
  });

  // Base budget spent, then one interval before the first level takes over.
  assert.equal(await reminder.remindDueNow(), 1);
  await sleep(130);
  assert.equal(await reminder.escalateDueNow(), 1);
  assert.equal(escalations.length, 1);
  assert.equal(ledger.get('auto')?.escalationCount, 1);
  assert.equal(ledger.get('auto')?.ttlMs, 6_000);
  assert.equal(ledger.get('auto')?.requiredApprovals, 2);

  // Level one spends its inherited budget, then the second level takes over.
  await sleep(130);
  assert.equal(await reminder.remindDueNow(), 1);
  await sleep(130);
  assert.equal(await reminder.escalateDueNow(), 1);
  assert.equal(escalations.length, 2);
  assert.equal(escalations[1]?.template, 'senior');
  assert.equal(escalations[1]?.level, 2);
  assert.equal(ledger.get('auto')?.escalationCount, 2);
  assert.equal(ledger.get('auto')?.ttlMs, 9_000);
  assert.equal(ledger.get('auto')?.requiredApprovals, 4);
});

test('manual HTTP escalation applies level ttl and quorum overrides and observation reports them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-level-policies-'));
  const server = createNovaServer(
    parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-level-http',
        downloader: {
          download(): Promise<never> {
            return Promise.reject(new Error('download must not run for a pending approval'));
          },
        },
        approvals: {
          gate: gate({ authorize: () => ({ decision: 'pending', reason: 'change board' }) }),
          approverGroups: {
            ops: ['ops-1'],
            leads: ['lead-1', 'lead-2', 'lead-3'],
          },
          templates: {
            review: { requiredApprovals: 1, approvers: ['@ops'], ttlMs: 20_000 },
            senior: { requiredApprovals: 2, approvers: ['@leads'], ttlMs: 30_000 },
          },
          reminder: {
            intervalMs: 60_000,
            maxAttempts: 1,
            escalationChain: ['review', 'senior'],
            levels: [
              { ttlMs: 5_000, requiredApprovals: 3 },
              { ttlMs: 8_000, requiredApprovals: 2 },
            ],
          },
        },
      },
    },
  );
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  try {
    const pending = resultsOf(
      await call(
        base,
        'POST',
        '/control/extensions/lifecycle/ai/install',
        { version: '1.0.0' },
        { 'x-nova-principal': 'alice' },
      ),
      202,
    )['approval'] as Record<string, unknown>;
    const approvalId = pending['id'] as string;
    const escalatePath = `/control/extensions/lifecycle/approvals/${approvalId}/escalate`;

    const first = resultsOf(await call(base, 'POST', escalatePath))['approval'] as Record<
      string,
      unknown
    >;
    assert.equal(first['escalatedTemplate'], 'review');
    assert.equal(first['escalationCount'], 1);
    assert.equal(first['requiredApprovals'], 3);
    assert.equal(first['ttlMs'], 5_000);

    const second = resultsOf(await call(base, 'POST', escalatePath))['approval'] as Record<
      string,
      unknown
    >;
    assert.equal(second['escalatedTemplate'], 'senior');
    assert.equal(second['escalationCount'], 2);
    // The lower override never drops the quorum already in force.
    assert.equal(second['requiredApprovals'], 3);
    assert.equal(second['ttlMs'], 8_000);

    // The overridden quorum gates execution: two signatures still stay pending.
    const firstSignature = resultsOf(
      await call(
        base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/approve`,
        {},
        { 'x-nova-principal': 'lead-1' },
      ),
    )['approval'] as Record<string, unknown>;
    assert.equal(firstSignature['state'], 'pending');
    const secondSignature = resultsOf(
      await call(
        base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/approve`,
        {},
        { 'x-nova-principal': 'lead-2' },
      ),
    )['approval'] as Record<string, unknown>;
    assert.equal(secondSignature['state'], 'pending');
    assert.equal((secondSignature['signatures'] as unknown[]).length, 2);

    const observed = resultsOf(
      await call(base, 'GET', '/workbench/extensions/approvals?state=pending'),
    )['approvals'] as Record<string, unknown>[];
    const observedApproval = observed.find((entry) => entry['id'] === approvalId);
    assert.ok(observedApproval !== undefined);
    assert.equal(observedApproval['requiredApprovals'], 3);
    assert.equal(observedApproval['escalationCount'], 2);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lifecycle surface forwards level ttl and quorum overrides on manual escalation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-level-surface-'));
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-level-surface',
      rootDirectory: join(root, 'root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: gate(),
        templates: { review: { requiredApprovals: 1, ttlMs: 20_000 } },
        reminder: {
          intervalMs: 60_000,
          maxAttempts: 1,
          escalationChain: ['review'],
          levels: [{ ttlMs: 4_000, requiredApprovals: 2 }],
        },
      },
    },
    join(root, 'default'),
  );
  try {
    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending approval');
    const escalated = await surface.escalateApproval(pending.approval.id);
    assert.equal(escalated.escalationCount, 1);
    assert.equal(escalated.escalatedTemplate, 'review');
    assert.equal(escalated.ttlMs, 4_000);
    assert.equal(escalated.requiredApprovals, 2);
  } finally {
    surface.close();
    rmSync(root, { recursive: true, force: true });
  }
});
