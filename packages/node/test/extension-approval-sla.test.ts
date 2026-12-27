import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalLedger,
  MAX_EXTENSION_APPROVAL_NEAR_DUE_MS,
  parseExtensionApprovalSettings,
  type ExtensionLifecycleGate,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { observeExtensionLifecycle } from '../src/http/extension-observation.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

function gate(overrides: Partial<ExtensionLifecycleGate> = {}): ExtensionLifecycleGate {
  return {
    authorize: () => ({ decision: 'pending' }),
    remind: () => {},
    escalate: () => {},
    ...overrides,
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function resultsOf(reply: { status: number; json: Record<string, unknown> | null; text: string }): Record<string, unknown> {
  assert.ok(reply.json !== null, reply.text);
  const results = reply.json['results'];
  assert.ok(typeof results === 'object' && results !== null, reply.text);
  return results as Record<string, unknown>;
}

test('approval near-due configuration and ledger SLA metrics stay exact', () => {
  assert.equal(DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS, 300_000);
  assert.equal(MAX_EXTENSION_APPROVAL_NEAR_DUE_MS, 604_800_000);
  const defaults = parseExtensionApprovalSettings({ gate: gate() });
  assert.equal(defaults.nearDueMs, DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS);
  assert.equal(parseExtensionApprovalSettings({ gate: gate(), nearDueMs: 0 }).nearDueMs, 0);
  assert.equal(
    parseExtensionApprovalSettings({ gate: gate(), nearDueMs: MAX_EXTENSION_APPROVAL_NEAR_DUE_MS }).nearDueMs,
    MAX_EXTENSION_APPROVAL_NEAR_DUE_MS,
  );
  for (const nearDueMs of [null, '60000', 1.5, -1, MAX_EXTENSION_APPROVAL_NEAR_DUE_MS + 1]) {
    assert.throws(
      () => parseExtensionApprovalSettings({ gate: gate(), nearDueMs }),
      (error: unknown) =>
        error instanceof Error &&
        'path' in error &&
        (error as { path?: string }).path === 'extensionLifecycle.approvals.nearDueMs',
    );
  }

  let clock = 10_000;
  const ledger = new ExtensionApprovalLedger({ now: () => clock, ttlMs: 100_000 });
  const open = (
    id: string,
    requestedAt: number,
    ttlMs: number,
  ) =>
    ledger.open({
      id,
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt,
      ttlMs,
    });
  open('pending-a', 1_000, 30_000);
  open('pending-b', 2_000, 59_000);
  open('expired', 3_000, 1_000);
  open('rejected', 4_000, 50_000);
  ledger.decide('rejected', { state: 'rejected', decidedAt: 5_000, decidedBy: 'alice' });
  open('failed', 4_500, 50_000);
  ledger.decide('failed', { state: 'approved', decidedAt: 5_000, decidedBy: 'alice' });
  ledger.fail('failed', 6_000, 'E_INTERNAL');

  assert.deepEqual(ledger.metrics(21_000), {
    total: 5,
    pending: 2,
    approved: 0,
    rejected: 1,
    failed: 1,
    expired: 1,
    nearDue: 1,
    nextDeadlineAt: 31_000,
    oldestPendingAt: 1_000,
    nearDueMs: 21_000,
  nearDueAcknowledged: 0,
  nearDueSnoozed: 0,
  expiredAcknowledged: 0,
  expiredSnoozed: 0,
  });
  assert.equal(ledger.metrics(20_999).nearDue, 0);
  assert.equal(ledger.metrics(51_000).nearDue, 2);
  assert.equal(ledger.metrics(0).nearDue, 0);

  clock = 31_000;
  const firstExpired = ledger.metrics(0);
  assert.equal(firstExpired.pending, 1);
  assert.equal(firstExpired.expired, 2);
  assert.equal(firstExpired.nextDeadlineAt, 61_000);
  assert.equal(firstExpired.oldestPendingAt, 2_000);

  clock = 61_000;
  const allSettled = ledger.metrics(0);
  assert.equal(allSettled.pending, 0);
  assert.equal(allSettled.expired, 3);
  assert.equal(allSettled.nextDeadlineAt, null);
  assert.equal(allSettled.oldestPendingAt, null);
  assert.equal(EXTENSION_APPROVAL_STORE_SCHEMA, 11);
});

test('lifecycle approval views and metrics track deadline windows through escalation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approval-sla-'));
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-sla',
      rootDirectory: join(root, 'root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: gate(),
        nearDueMs: 600_000,
        templates: {
          review: { requiredApprovals: 1, ttlMs: 300_000 },
          senior: { requiredApprovals: 1, ttlMs: 60_000 },
        },
        slotTemplates: { ai: 'review' },
        reminder: {
          intervalMs: 60_000,
          maxAttempts: 1,
          escalationChain: ['review', 'senior'],
        },
      },
    },
    join(root, 'default'),
  );
  try {
    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    if (pending.status !== 'pending') assert.fail('expected pending approval');
    const approvalId = pending.approval.id;
    const initialDeadline = pending.approval.requestedAt + 300_000;
    assert.equal(pending.approval.deadlineAt, initialDeadline);
    assert.equal(surface.approvalDeadline(approvalId), initialDeadline);
    assert.equal(surface.approval(approvalId)?.deadlineAt, initialDeadline);
    assert.equal(surface.approvals()[0]?.deadlineAt, initialDeadline);
    assert.deepEqual(surface.approvalMetrics(), {
      total: 1,
      pending: 1,
      approved: 0,
      rejected: 0,
      failed: 0,
      expired: 0,
      nearDue: 1,
      nextDeadlineAt: initialDeadline,
      oldestPendingAt: pending.approval.requestedAt,
      nearDueMs: 600_000,
    nearDueAcknowledged: 0,
    nearDueSnoozed: 0,
    expiredAcknowledged: 0,
    expiredSnoozed: 0,
    });

    const escalated = await surface.escalateApproval(approvalId);
    const firstDeadline = (escalated.escalatedAt ?? 0) + 300_000;
    assert.equal(escalated.deadlineAt, firstDeadline);
    assert.equal(surface.approval(approvalId)?.deadlineAt, firstDeadline);
    const afterEscalation = surface.approvalMetrics();
    assert.equal(afterEscalation.pending, 1);
    assert.equal(afterEscalation.nextDeadlineAt, firstDeadline);
    assert.equal(afterEscalation.oldestPendingAt, pending.approval.requestedAt);

    const senior = await surface.escalateApproval(approvalId);
    const seniorDeadline = (senior.escalatedAt ?? 0) + 60_000;
    assert.equal(senior.deadlineAt, seniorDeadline);
    assert.equal(surface.approval(approvalId)?.deadlineAt, seniorDeadline);
    assert.equal(surface.approvalMetrics().nextDeadlineAt, seniorDeadline);

    const rejected = surface.reject(approvalId, { decidedBy: 'bob' });
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.deadlineAt, seniorDeadline);
    assert.deepEqual(surface.approvalMetrics(), {
      total: 1,
      pending: 0,
      approved: 0,
      rejected: 1,
      failed: 0,
      expired: 0,
      nearDue: 0,
      nextDeadlineAt: null,
      oldestPendingAt: null,
      nearDueMs: 600_000,
    nearDueAcknowledged: 0,
    nearDueSnoozed: 0,
    expiredAcknowledged: 0,
    expiredSnoozed: 0,
    });
  } finally {
    surface.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('observation projects SLA metrics and approval deadlines together', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approval-sla-obs-'));
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-sla-obs',
      rootDirectory: join(root, 'root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: gate(),
        ttlMs: 300_000,
        nearDueMs: 600_000,
      },
    },
    join(root, 'default'),
  );
  try {
    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    if (pending.status !== 'pending') assert.fail('expected pending approval');
    const observation = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
    assert.ok(observation !== null);
    assert.deepEqual(observation.approvalMetrics, surface.approvalMetrics());
    const metrics = observation.approvalMetrics;
    assert.ok(metrics !== null);
    assert.equal(metrics.pending, 1);
    assert.equal(metrics.nearDue, 1);
    assert.equal(metrics.nextDeadlineAt, pending.approval.deadlineAt);
    assert.equal(metrics.oldestPendingAt, pending.approval.requestedAt);
    assert.equal(observation.approvals[0]?.deadlineAt, pending.approval.deadlineAt);
  } finally {
    surface.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('control API exposes deadlines and SLA metrics across list, detail, metrics and decisions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-sla-http-'));
  let server: NovaServer = createNovaServer(
    parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-sla-http',
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: gate(),
          ttlMs: 300_000,
          nearDueMs: 600_000,
        },
      },
    },
  );
  let listening = await server.listen();
  let base = `http://${listening.host}:${listening.port}`;
  try {
    const pending = await call(base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    assert.equal(pending.status, 202, pending.text);
    const approval = resultsOf(pending)['approval'] as Record<string, unknown>;
    const approvalId = approval['id'] as string;
    const deadlineAt = approval['deadlineAt'];
    const requestedAt = approval['requestedAt'];
    assert.equal(typeof deadlineAt, 'number');
    assert.equal(typeof requestedAt, 'number');
    assert.equal(deadlineAt as number, (requestedAt as number) + 300_000);

    const detail = await call(base, 'GET', `/control/extensions/lifecycle/approvals/${approvalId}`);
    assert.equal(detail.status, 200, detail.text);
    assert.equal((resultsOf(detail)['approval'] as Record<string, unknown>)['deadlineAt'], deadlineAt);

    const listed = await call(base, 'GET', '/control/extensions/lifecycle/approvals');
    assert.equal(listed.status, 200, listed.text);
    const entries = resultsOf(listed)['approvals'] as readonly Record<string, unknown>[];
    assert.equal(entries[0]?.['deadlineAt'], deadlineAt);

    const metricsReply = await call(
      base,
      'GET',
      '/control/extensions/lifecycle/approvals/metrics',
    );
    assert.equal(metricsReply.status, 200, metricsReply.text);
    assert.deepEqual(resultsOf(metricsReply)['metrics'], {
      total: 1,
      pending: 1,
      approved: 0,
      rejected: 0,
      failed: 0,
      expired: 0,
      nearDue: 1,
      nextDeadlineAt: deadlineAt,
      oldestPendingAt: requestedAt,
      nearDueMs: 600_000,
    nearDueAcknowledged: 0,
    nearDueSnoozed: 0,
    expiredAcknowledged: 0,
    expiredSnoozed: 0,
    });
    const rejectedQuery = await call(
      base,
      'GET',
      '/control/extensions/lifecycle/approvals/metrics?window=1m',
    );
    assert.equal(rejectedQuery.status, 400, rejectedQuery.text);

    const rejected = await call(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approvalId}/reject`,
      { decidedBy: 'bob' },
    );
    assert.equal(rejected.status, 200, rejected.text);
    assert.equal(
      (resultsOf(rejected)['approval'] as Record<string, unknown>)['deadlineAt'],
      deadlineAt,
    );
    const after = await call(base, 'GET', '/control/extensions/lifecycle/approvals/metrics');
    assert.deepEqual(resultsOf(after)['metrics'], {
      total: 1,
      pending: 0,
      approved: 0,
      rejected: 1,
      failed: 0,
      expired: 0,
      nearDue: 0,
      nextDeadlineAt: null,
      oldestPendingAt: null,
      nearDueMs: 600_000,
    nearDueAcknowledged: 0,
    nearDueSnoozed: 0,
    expiredAcknowledged: 0,
    expiredSnoozed: 0,
    });
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const noLifecycleDir = mkdtempSync(join(tmpdir(), 'novadb-approval-sla-http-none-'));
  server = createNovaServer(
    parseUserConfig({
      dataDir: noLifecycleDir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
  );
  listening = await server.listen();
  base = `http://${listening.host}:${listening.port}`;
  try {
    const reply = await call(base, 'GET', '/control/extensions/lifecycle/approvals/metrics');
    assert.equal(reply.status, 503, reply.text);
    assert.equal(reply.json?.['code'], 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
  } finally {
    await server.close();
    rmSync(noLifecycleDir, { recursive: true, force: true });
  }
});
