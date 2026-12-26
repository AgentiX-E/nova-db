import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExtensionApprovalLedger,
  type ExtensionLifecycleGate,
  type ResolvedExtensionApprovalPolicy,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { observeExtensionLifecycle } from '../src/http/extension-observation.ts';

function gate(overrides: Partial<ExtensionLifecycleGate> = {}): ExtensionLifecycleGate {
  return {
    authorize: () => ({ decision: 'pending' }),
    remind: () => {},
    escalate: () => {},
    ...overrides,
  };
}

function policy(requiredApprovals: number, ttlMs: number): ResolvedExtensionApprovalPolicy {
  return { requiredApprovals, ttlMs, forbidSelfApproval: false };
}

test('ledger deadlineAt tracks policy windows, overrides and expiry instants', () => {
  let clock = 1_000;
  const ledger = new ExtensionApprovalLedger({ now: () => clock, ttlMs: 500_000 });
  ledger.open({
    id: 'default-ttl',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: 1_000,
  });
  const defaultRecord = ledger.get('default-ttl');
  assert.ok(defaultRecord !== null);
  assert.equal(ledger.deadlineAt(defaultRecord), 1_000 + 500_000);

  ledger.open({
    id: 'explicit-ttl',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: 2_000,
    ttlMs: 20_000,
  });
  const explicit = ledger.get('explicit-ttl');
  assert.ok(explicit !== null);
  assert.equal(ledger.deadlineAt(explicit), 22_000);

  // Escalation restarts the window at the escalation time under the level TTL.
  const escalated = ledger.markEscalated('explicit-ttl', 3_000, 'review', policy(1, 6_000), 1);
  assert.equal(ledger.deadlineAt(escalated), 9_000);

  // A level TTL override replaces the template window.
  const overridden = ledger.markEscalated('explicit-ttl', 4_000, 'senior', policy(1, 6_000), 2, {
    ttlMs: 2_000,
  });
  assert.equal(ledger.deadlineAt(overridden), 6_000);

  // Expiry is projected at exactly the deadline instant.
  clock = 5_999;
  assert.equal(ledger.get('explicit-ttl')?.state, 'pending');
  clock = 6_000;
  const expired = ledger.get('explicit-ttl');
  assert.equal(expired?.state, 'expired');
  assert.equal(expired?.expiredAt, 6_000);
  assert.ok(expired !== null);
  assert.equal(ledger.deadlineAt(expired), 6_000);

  // Settled records keep their policy window as their recorded deadline.
  ledger.open({
    id: 'decided',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: clock - 10,
    ttlMs: 20_000,
  });
  const approved = ledger.decide('decided', {
    state: 'approved',
    decidedAt: clock - 5,
    decidedBy: 'alice',
  });
  assert.equal(ledger.deadlineAt(approved), clock - 10 + 20_000);
});

test('lifecycle surface exposes approval deadlines across escalation and unknown ids', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approval-deadline-'));
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-deadline',
      rootDirectory: join(root, 'root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: gate(),
        templates: { review: { requiredApprovals: 1, ttlMs: 20_000 } },
        slotTemplates: { ai: 'review' },
        reminder: {
          intervalMs: 60_000,
          maxAttempts: 1,
          escalationChain: ['review'],
          levels: [{ ttlMs: 5_000 }],
        },
      },
    },
    join(root, 'default'),
  );
  try {
    assert.equal(surface.approvalDeadline('missing'), null);
    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending approval');
    const approvalId = pending.approval.id;
    assert.equal(pending.approval.ttlMs, 20_000);
    assert.equal(
      surface.approvalDeadline(approvalId),
      pending.approval.requestedAt + 20_000,
    );

    const escalated = await surface.escalateApproval(approvalId);
    assert.equal(escalated.ttlMs, 5_000);
    assert.equal(surface.approvalDeadline(approvalId), (escalated.escalatedAt ?? 0) + 5_000);
  } finally {
    surface.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('observation projects approval deadlines before and after escalation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approval-deadline-obs-'));
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-deadline-obs',
      rootDirectory: join(root, 'root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: gate(),
        templates: {
          review: { requiredApprovals: 1, ttlMs: 20_000 },
          senior: { requiredApprovals: 1, ttlMs: 30_000 },
        },
        slotTemplates: { ai: 'review' },
        reminder: {
          intervalMs: 60_000,
          maxAttempts: 1,
          escalationChain: ['review', 'senior'],
          levels: [{ ttlMs: 5_000 }, { ttlMs: 8_000 }],
        },
      },
    },
    join(root, 'default'),
  );
  try {
    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    if (pending.status !== 'pending') assert.fail('expected pending approval');
    const approvalId = pending.approval.id;

    const initial = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
    assert.ok(initial !== null);
    const initialApproval = initial.approvals.find((entry) => entry.id === approvalId);
    assert.ok(initialApproval !== undefined);
    assert.equal(initialApproval.deadlineAt, pending.approval.requestedAt + 20_000);

    const first = await surface.escalateApproval(approvalId);
    assert.equal(first.ttlMs, 5_000);
    const firstObservation = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
    assert.ok(firstObservation !== null);
    assert.equal(
      firstObservation.approvals.find((entry) => entry.id === approvalId)?.deadlineAt,
      (first.escalatedAt ?? 0) + 5_000,
    );

    const second = await surface.escalateApproval(approvalId);
    assert.equal(second.ttlMs, 8_000);
    const secondObservation = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
    assert.ok(secondObservation !== null);
    assert.equal(
      secondObservation.approvals.find((entry) => entry.id === approvalId)?.deadlineAt,
      (second.escalatedAt ?? 0) + 8_000,
    );
  } finally {
    surface.close();
    rmSync(root, { recursive: true, force: true });
  }
});
