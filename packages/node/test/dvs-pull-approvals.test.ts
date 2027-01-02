import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DVS_PULL_APPROVAL_AUDIT_ANCHOR_FILE,
  DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE,
  DVS_PULL_APPROVAL_FILE,
  DvsPullApprovalStore,
} from '../src/http/dvs-pull-approvals.ts';

test('dvs pull approval store persists transitions and appends the immutable audit archive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dvs-pull-store-'));
  try {
    const filePath = join(dir, 'nested', DVS_PULL_APPROVAL_FILE);
    const store = new DvsPullApprovalStore({ filePath, now: () => 1_000 });
    assert.equal(store.list().total, 0);
    const first = store.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
      reason: 'export',
    });
    assert.equal(first.approvalId, 'dvspull-1');
    assert.equal(first.state, 'pending');
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const firstSnapshot = store.snapshot();
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), firstSnapshot);
    const archivePath = join(dir, 'nested', DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE);
    const anchorPath = join(dir, 'nested', DVS_PULL_APPROVAL_AUDIT_ANCHOR_FILE);
    assert.equal(statSync(archivePath).mode & 0o777, 0o600);
    assert.equal(statSync(anchorPath).mode & 0o777, 0o600);
    const firstLines = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    assert.equal(firstLines.length, 1);
    assert.deepEqual(JSON.parse(firstLines[0]!), firstSnapshot.audit.entries[0]);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: 1,
      seq: 1,
      hash: firstSnapshot.audit.entries[0]!.hash,
    });

    const approved = store.approve('dvspull-1', 'bob', 'looks good');
    assert.equal(approved.state, 'approved');
    assert.equal(store.get('dvspull-1')?.decidedBy, 'bob');
    assert.equal(store.list({ state: 'approved' }).total, 1);
    const secondSnapshot = store.snapshot();
    const secondLines = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    assert.equal(secondLines.length, 2);
    assert.deepEqual(JSON.parse(secondLines[1]!), secondSnapshot.audit.entries[1]);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: 1,
      seq: 2,
      hash: secondSnapshot.audit.entries[1]!.hash,
    });
    assert.deepEqual(store.audit({ approvalId: 'dvspull-1' }).matched, 2);
    assert.equal(store.verifyAudit().valid, true);

    const restarted = new DvsPullApprovalStore({ filePath, now: () => 5_000 });
    const restored = restarted.get('dvspull-1');
    assert.equal(restored?.state, 'approved');
    assert.equal(restored?.approvals[0]?.actor, 'bob');
    const secondRestart = restarted.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'carol',
    });
    assert.equal(secondRestart.approvalId, 'dvspull-2');
    assert.equal(secondRestart.requestedAt, 5_000);
    assert.equal(readFileSync(archivePath, 'utf8').trimEnd().split('\n').length, 3);
    const retried = new DvsPullApprovalStore({ filePath, now: () => 5_000 });
    retried.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'dave',
    });
    assert.equal(readFileSync(archivePath, 'utf8').trimEnd().split('\n').length, 4);
    assert.equal(retried.audit().entries.length, 4);
    assert.equal(retried.verifyAudit().valid, true);

    const consumed = retried.authorize('dvspull-1', 'pg', 'orders', 'alice');
    assert.equal(consumed.state, 'consumed');
    assert.equal(retried.verifyAudit().valid, true);

    const custom = new DvsPullApprovalStore({
      filePath: join(dir, 'other.json'),
      archiveFilePath: join(dir, 'custom', 'audit.jsonl'),
      anchorFilePath: join(dir, 'custom', 'audit.anchor.json'),
    });
    custom.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
    });
    assert.equal(existsSync(join(dir, 'custom', 'audit.jsonl')), true);
    assert.equal(existsSync(join(dir, 'custom', 'audit.anchor.json')), true);

    const noArchive = new DvsPullApprovalStore({
      filePath: join(dir, 'plain.json'),
      archiveFilePath: null,
    });
    noArchive.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
    });
    assert.equal(existsSync(join(dir, DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE)), false);
    const noAnchor = new DvsPullApprovalStore({
      filePath: join(dir, 'plain-anchor.json'),
      anchorFilePath: null,
    });
    noAnchor.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
    });
    assert.equal(existsSync(join(dir, DVS_PULL_APPROVAL_AUDIT_ANCHOR_FILE)), false);

    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    const corrupted = new DvsPullApprovalStore({ filePath: corruptPath });
    assert.equal(corrupted.list().total, 0);
    assert.equal(corrupted.verifyAudit().valid, true);
    corrupted.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
    });
    assert.equal(corrupted.snapshot().nextSeq, 2);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const blocked = new DvsPullApprovalStore({
      filePath: join(blocker, DVS_PULL_APPROVAL_FILE),
    });
    blocked.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
    });
    assert.equal(blocked.list().total, 1);

    const directoryTarget = join(dir, 'target-dir');
    mkdirSync(directoryTarget, { recursive: true });
    const failedSave = new DvsPullApprovalStore({
      filePath: directoryTarget,
      archiveFilePath: join(dir, 'failed', 'audit.jsonl'),
      anchorFilePath: join(dir, 'failed', 'audit.anchor.json'),
    });
    failedSave.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
    });
    assert.equal(existsSync(join(dir, 'failed', 'audit.jsonl')), false);

    const configured = new DvsPullApprovalStore({
      now: () => 1_000,
      ttlMs: 5_000,
      quorum: 2,
      approvers: ['bob', 'carol'],
    });
    const configuredApproval = configured.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
    });
    assert.equal(configuredApproval.quorum, 2);
    assert.equal(configuredApproval.expiresAt, 6_000);
    assert.equal(configured.approve(configuredApproval.approvalId, 'bob').state, 'pending');

    const memory = new DvsPullApprovalStore();
    const memoryApproval = memory.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
    });
    assert.equal(memoryApproval.state, 'pending');
    assert.equal(memory.reject(memoryApproval.approvalId, 'bob').state, 'rejected');
    const memorySecond = memory.request({
      connectorId: 'pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'alice',
    });
    assert.equal(memory.withdraw(memorySecond.approvalId, 'alice').state, 'withdrawn');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
