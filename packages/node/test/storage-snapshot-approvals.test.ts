import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_SNAPSHOT_APPROVAL_TTL_MS,
  MAX_SNAPSHOT_APPROVAL_TTL_MS,
  MAX_SNAPSHOT_APPROVALS,
  MIN_SNAPSHOT_APPROVAL_TTL_MS,
  SNAPSHOT_APPROVALS_FILE,
  SNAPSHOT_APPROVALS_SCHEMA,
  SnapshotApprovalCatalog,
  assertSnapshotApprovalDecider,
  parseSnapshotApprovalDecideBody,
  parseSnapshotApprovalsOptions,
  projectSnapshotApproval,
  snapshotApprovalFailure,
  snapshotApprovalRequestDigest,
  type SnapshotApprovalDecideInput,
  type SnapshotApprovalRecord,
  type SnapshotApprovalsOptions,
  type SnapshotApprovalSettlement,
} from '../src/http/storage-snapshot-approvals.ts';

const BASE_MS = Date.parse('2026-12-29T00:00:00.000Z');
const BASE_ISO = new Date(BASE_MS).toISOString();

function iso(offsetMs: number): string {
  return new Date(BASE_MS + offsetMs).toISOString();
}

function expectSyncError(fn: () => unknown, code: string, status?: number): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

function expectConfigError(fn: () => unknown, path: string): ConfigError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`);
    assert.equal(error.path, path);
    return error;
  }
  assert.fail(`expected ConfigError for ${path}`);
}

function createInput(
  overrides: Partial<Parameters<SnapshotApprovalCatalog['create']>[0]> = {},
): Parameters<SnapshotApprovalCatalog['create']>[0] {
  return {
    tenant: 'acme',
    operation: 'restore',
    snapshotId: 's1',
    targetLsn: null,
    requestedBy: 'root@platform',
    ttlMs: DEFAULT_SNAPSHOT_APPROVAL_TTL_MS,
    ...overrides,
  };
}

function restoreResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1, ...overrides };
}

function deleteResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { applied: 7, physicalRecycle: false, ...overrides };
}

function recycleResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    recycled: ['s1'],
    failed: [{ snapshotId: 's2', code: 'E_SNAPSHOT_RECYCLE_FAILED', message: 'down' }],
    ...overrides,
  };
}

function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    approvalId: 'a1',
    tenant: 'acme',
    operation: 'restore',
    snapshotId: 's1',
    targetLsn: 5,
    requestDigest: 'a'.repeat(64),
    requestedBy: 'root@platform',
    state: 'pending',
    createdAt: BASE_ISO,
    expiresAt: iso(86_400_000),
    decidedAt: null,
    decidedBy: null,
    reason: null,
    error: null,
    result: null,
    ...overrides,
  };
}

function validDoc(records: unknown[]): Record<string, unknown> {
  return { schema: 1, nextSequence: 2, approvals: records };
}

test('parseSnapshotApprovalDecideBody validates the closed decide body', () => {
  assert.deepEqual(parseSnapshotApprovalDecideBody(undefined), { reason: null });
  assert.deepEqual(parseSnapshotApprovalDecideBody({}), { reason: null });
  assert.deepEqual(parseSnapshotApprovalDecideBody({ reason: null }), { reason: null });
  assert.deepEqual(parseSnapshotApprovalDecideBody({ reason: 'ship it' }), {
    reason: 'ship it',
  });
  expectSyncError(() => parseSnapshotApprovalDecideBody([]), 'E_VALIDATION_FAILED', 400);
  expectSyncError(() => parseSnapshotApprovalDecideBody('x'), 'E_VALIDATION_FAILED', 400);
  expectSyncError(
    () => parseSnapshotApprovalDecideBody({ reason: 'ok', extra: true }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(() => parseSnapshotApprovalDecideBody({ reason: '' }), 'E_VALIDATION_FAILED');
  expectSyncError(() => parseSnapshotApprovalDecideBody({ reason: 5 }), 'E_VALIDATION_FAILED');
  expectSyncError(
    () => parseSnapshotApprovalDecideBody({ reason: 'x'.repeat(513) }),
    'E_VALIDATION_FAILED',
  );
});

test('parseSnapshotApprovalsOptions resolves defaults and validates bounds', () => {
  const defaults = parseSnapshotApprovalsOptions(undefined);
  assert.equal(defaults.operations.size, 0);
  assert.equal(defaults.ttlMs, DEFAULT_SNAPSHOT_APPROVAL_TTL_MS);
  assert.equal(defaults.approvers, null);
  assert.equal(defaults.forbidSelfApproval, false);
  assert.equal(typeof defaults.nowMs(), 'number');

  const clock = (): number => BASE_MS;
  const resolved = parseSnapshotApprovalsOptions({
    operations: ['restore', 'delete', 'restore'],
    ttlMs: null,
    approvers: ['ops@acme', 'ops@acme', 'lead@acme'],
    forbidSelfApproval: true,
    now: clock,
  });
  assert.deepEqual([...resolved.operations].sort(), ['delete', 'restore']);
  assert.equal(resolved.ttlMs, null);
  assert.ok(resolved.approvers !== null);
  assert.equal(resolved.approvers.size, 2);
  assert.equal(resolved.forbidSelfApproval, true);
  assert.equal(resolved.nowMs(), BASE_MS);
  assert.equal(typeof parseSnapshotApprovalsOptions({}).nowMs(), 'number');
  assert.deepEqual(
    [...parseSnapshotApprovalsOptions({ operations: [], ttlMs: MIN_SNAPSHOT_APPROVAL_TTL_MS }).operations],
    [],
  );
  assert.equal(
    parseSnapshotApprovalsOptions({ ttlMs: MAX_SNAPSHOT_APPROVAL_TTL_MS }).ttlMs,
    MAX_SNAPSHOT_APPROVAL_TTL_MS,
  );

  expectConfigError(() => parseSnapshotApprovalsOptions([]), 'snapshotApprovals');
  expectConfigError(() => parseSnapshotApprovalsOptions('x'), 'snapshotApprovals');
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ unknown: true } as unknown as SnapshotApprovalsOptions),
    'snapshotApprovals',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ operations: 'restore' as unknown as string[] }),
    'snapshotApprovals.operations',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ operations: ['bogus' as 'restore'] }),
    'snapshotApprovals.operations',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ operations: [5 as unknown as 'restore'] }),
    'snapshotApprovals.operations',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ ttlMs: MIN_SNAPSHOT_APPROVAL_TTL_MS - 1 }),
    'snapshotApprovals.ttlMs',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ ttlMs: MAX_SNAPSHOT_APPROVAL_TTL_MS + 1 }),
    'snapshotApprovals.ttlMs',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ ttlMs: 1.5 }),
    'snapshotApprovals.ttlMs',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ approvers: 'ops' as unknown as string[] }),
    'snapshotApprovals.approvers',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ approvers: [] }),
    'snapshotApprovals.approvers',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ approvers: [''] }),
    'snapshotApprovals.approvers',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ approvers: [5 as unknown as string] }),
    'snapshotApprovals.approvers',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ forbidSelfApproval: 'yes' as unknown as boolean }),
    'snapshotApprovals.forbidSelfApproval',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ now: BASE_MS as unknown as () => number }),
    'snapshotApprovals.now',
  );
});

test('snapshotApprovalRequestDigest binds operation tenant snapshot and target', () => {
  const base = snapshotApprovalRequestDigest('restore', 'acme', 's1', 4);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(snapshotApprovalRequestDigest('restore', 'acme', 's1', 4), base);
  assert.notEqual(snapshotApprovalRequestDigest('delete', 'acme', 's1', 4), base);
  assert.notEqual(snapshotApprovalRequestDigest('restore', 'beta', 's1', 4), base);
  assert.notEqual(snapshotApprovalRequestDigest('restore', 'acme', 's2', 4), base);
  assert.notEqual(snapshotApprovalRequestDigest('restore', 'acme', 's1', 5), base);
  assert.notEqual(snapshotApprovalRequestDigest('restore', 'acme', 's1', null), base);
  assert.equal(
    snapshotApprovalRequestDigest('recycle', 'acme', null, null),
    snapshotApprovalRequestDigest('recycle', 'acme', null, null),
  );
});

test('projectSnapshotApproval derives expiry without mutating records', () => {
  let clockMs = BASE_MS;
  const catalog = new SnapshotApprovalCatalog({ nowMs: () => clockMs });
  const record = catalog.create(createInput({ ttlMs: 1_000 }));
  assert.equal(record.state, 'pending');
  assert.equal(record.expiresAt, iso(1_000));
  assert.equal(projectSnapshotApproval(record, BASE_MS + 999).state, 'pending');
  const expired = projectSnapshotApproval(record, BASE_MS + 1_000);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.approvalId, record.approvalId);
  assert.equal(record.state, 'pending');
  const noExpiry = catalog.create(createInput({ ttlMs: null }));
  assert.equal(noExpiry.expiresAt, null);
  assert.equal(projectSnapshotApproval(noExpiry, BASE_MS + 1e12), noExpiry);
  assert.equal(projectSnapshotApproval(record, Number.NaN), record);
  const settled = catalog.decide({
    tenant: 'acme',
    approvalId: record.approvalId,
    actor: 'ops@acme',
    reason: null,
    settlement: { decision: 'reject' },
  });
  assert.equal(projectSnapshotApproval(settled, BASE_MS + 1e12), settled);
});

test('assertSnapshotApprovalDecider enforces allowlist and self-approval rules', () => {
  const record: SnapshotApprovalRecord = {
    approvalId: 'a1',
    tenant: 'acme',
    operation: 'delete',
    snapshotId: 's1',
    targetLsn: null,
    requestDigest: 'a'.repeat(64),
    requestedBy: 'dev@acme',
    state: 'pending',
    createdAt: BASE_ISO,
    expiresAt: null,
    decidedAt: null,
    decidedBy: null,
    reason: null,
    error: null,
    result: null,
  };
  const open = parseSnapshotApprovalsOptions(undefined);
  assert.doesNotThrow(() => assertSnapshotApprovalDecider(record, 'anyone@acme', open));
  const listed = parseSnapshotApprovalsOptions({ approvers: ['ops@acme'] });
  assert.doesNotThrow(() => assertSnapshotApprovalDecider(record, 'ops@acme', listed));
  const denied = expectSyncError(
    () => assertSnapshotApprovalDecider(record, 'dev@acme', listed),
    'E_SNAPSHOT_APPROVAL_FORBIDDEN',
    403,
  );
  assert.deepEqual(denied.context, { approvalId: 'a1', actor: 'dev@acme' });
  const selfBan = parseSnapshotApprovalsOptions({ forbidSelfApproval: true });
  const self = expectSyncError(
    () => assertSnapshotApprovalDecider(record, 'dev@acme', selfBan),
    'E_SNAPSHOT_APPROVAL_FORBIDDEN',
    403,
  );
  assert.match(self.message, /self-approval/);
  assert.doesNotThrow(() => assertSnapshotApprovalDecider(record, 'ops@acme', selfBan));
});

test('SnapshotApprovalCatalog creates, lists, projects and persists approvals', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    let clockMs = BASE_MS;
    const catalog = new SnapshotApprovalCatalog({ file, nowMs: () => clockMs });
    const first = catalog.create(createInput());
    assert.equal(first.approvalId, 'a1');
    assert.equal(first.state, 'pending');
    assert.equal(first.requestDigest, snapshotApprovalRequestDigest('restore', 'acme', 's1', null));
    assert.equal(first.expiresAt, iso(DEFAULT_SNAPSHOT_APPROVAL_TTL_MS));
    assert.deepEqual(
      catalog.nextApprovalId(),
      { approvalId: `a${2}`, sequence: 2 },
      'sequence advances on explicit reservation',
    );
    const second = catalog.create(
      createInput({ tenant: 'beta', operation: 'recycle', snapshotId: null, targetLsn: null }),
    );
    assert.equal(second.approvalId, 'a3');
    const third = catalog.create(
      createInput({ operation: 'delete', snapshotId: 's2', targetLsn: null, ttlMs: 2_000 }),
    );
    assert.equal(third.approvalId, 'a4');

    assert.deepEqual(
      catalog.list('acme').map((entry) => entry.approvalId),
      ['a1', 'a4'],
    );
    assert.deepEqual(
      catalog.list('beta').map((entry) => entry.approvalId),
      ['a3'],
    );
    assert.deepEqual(catalog.list('acme', { limit: 1 }).map((entry) => entry.approvalId), ['a4']);
    assert.deepEqual(catalog.list('acme', { limit: 10 }).map((entry) => entry.approvalId), [
      'a1',
      'a4',
    ]);
    assert.deepEqual(catalog.list('acme', { state: 'pending' }).map((entry) => entry.approvalId), [
      'a1',
      'a4',
    ]);
    assert.deepEqual(catalog.list('acme', { state: 'completed' }), []);
    assert.equal(catalog.get('acme', 'a1')?.approvalId, 'a1');
    assert.equal(catalog.get('acme', 'a4')?.approvalId, 'a4');
    assert.equal(catalog.get('beta', 'a1'), null);
    assert.equal(catalog.get('acme', 'unknown'), null);
    assert.equal(catalog.get('acme', 'a999'), null);

    clockMs = BASE_MS + 2_000;
    assert.equal(catalog.list('acme', { state: 'pending' }).length, 1);
    assert.deepEqual(
      catalog.list('acme', { state: 'expired' }).map((entry) => entry.approvalId),
      ['a4'],
    );
    assert.equal(catalog.get('acme', 'a4')?.state, 'expired');
    const stateError = expectSyncError(
      () =>
        catalog.decide({
          tenant: 'acme',
          approvalId: 'a4',
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_SNAPSHOT_APPROVAL_STATE',
      409,
    );
    assert.equal(stateError.context?.['state'], 'expired');

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(persisted['schema'], SNAPSHOT_APPROVALS_SCHEMA);
    assert.equal((persisted['approvals'] as unknown[]).length, 3);
    const reloaded = new SnapshotApprovalCatalog({ file, nowMs: () => clockMs });
    assert.deepEqual(
      reloaded.list('acme').map((entry) => entry.approvalId),
      ['a1', 'a4'],
    );
    assert.equal(reloaded.get('acme', 'a1')?.state, 'pending');
    const next = reloaded.create(createInput({ tenant: 'gamma', operation: 'recycle', snapshotId: null, targetLsn: null }));
    assert.equal(next.approvalId, 'a5');

    const mem = new SnapshotApprovalCatalog();
    assert.equal(mem.create(createInput()).approvalId, 'a1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalCatalog validates create and list inputs', () => {
  const catalog = new SnapshotApprovalCatalog();
  expectSyncError(() => catalog.create(createInput({ tenant: '' })), 'E_VALIDATION_FAILED');
  expectSyncError(
    () =>
      catalog.create(
        createInput({ operation: 'bogus' as unknown as 'restore' }),
      ),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ operation: 'restore', snapshotId: null })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ operation: 'delete', targetLsn: 3 })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ operation: 'recycle', snapshotId: 's1', targetLsn: null })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ requestedBy: '' })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ ttlMs: 1 })),
    'E_VALIDATION_FAILED',
  );
  const badClock = new SnapshotApprovalCatalog({ nowMs: () => Number.NaN });
  expectSyncError(() => badClock.create(createInput()), 'E_VALIDATION_FAILED');

  assert.equal(catalog.create(createInput()).approvalId, 'a1');
  expectSyncError(
    () => catalog.list('acme', { state: 'bogus' as unknown as 'all' }),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(() => catalog.list('acme', { limit: 0 }), 'E_VALIDATION_FAILED');
  expectSyncError(
    () => catalog.list('acme', { limit: MAX_SNAPSHOT_APPROVALS + 1 }),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(() => catalog.list('acme', { limit: 1.5 }), 'E_VALIDATION_FAILED');
  assert.equal(catalog.list('acme', { limit: MAX_SNAPSHOT_APPROVALS }).length, 1);
});

test('SnapshotApprovalCatalog decides exactly once and rolls back failed writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-decide-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    const catalog = new SnapshotApprovalCatalog({ file, nowMs: () => BASE_MS });
    const pending = catalog.create(createInput({ targetLsn: 4 }));
    const approve = (settlement: SnapshotApprovalSettlement): SnapshotApprovalRecord =>
      catalog.decide({
        tenant: 'acme',
        approvalId: pending.approvalId,
        actor: 'ops@acme',
        reason: 'checked',
        settlement,
      });
    const completed = approve({
      decision: 'approve',
      result: { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1 },
    });
    assert.equal(completed.state, 'completed');
    assert.equal(completed.decidedBy, 'ops@acme');
    assert.equal(completed.decidedAt, BASE_ISO);
    assert.equal(completed.reason, 'checked');
    assert.deepEqual(completed.result, restoreResult());
    assert.equal(completed.error, null);
    const stateError = expectSyncError(() => approve({ decision: 'reject' }), 'E_SNAPSHOT_APPROVAL_STATE', 409);
    assert.equal(stateError.context?.['state'], 'completed');
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      approvals: Array<Record<string, unknown>>;
    };
    assert.equal(persisted.approvals[0]?.['state'], 'completed');

    const failed = catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
    const failedOutcome = catalog.decide({
      tenant: 'acme',
      approvalId: failed.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: {
        decision: 'approve',
        failure: { code: 'E_SNAPSHOT_READ_FAILED', message: 'backend down' },
      },
    });
    assert.equal(failedOutcome.state, 'failed');
    assert.deepEqual(failedOutcome.error, {
      code: 'E_SNAPSHOT_READ_FAILED',
      message: 'backend down',
    });
    assert.equal(failedOutcome.result, null);

    const rejected = catalog.create(createInput({ operation: 'delete', snapshotId: 's1', targetLsn: null }));
    const rejectedOutcome = catalog.decide({
      tenant: 'acme',
      approvalId: rejected.approvalId,
      actor: 'ops@acme',
      reason: 'not now',
      settlement: { decision: 'reject' },
    });
    assert.equal(rejectedOutcome.state, 'rejected');
    assert.equal(rejectedOutcome.error, null);
    assert.equal(rejectedOutcome.result, null);

    const recycle = catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
    const recycleOutcome = catalog.decide({
      tenant: 'acme',
      approvalId: recycle.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: {
        decision: 'approve',
        result: {
          recycled: ['s1'],
          failed: [{ snapshotId: 's2', code: 'E_SNAPSHOT_RECYCLE_FAILED', message: 'down' }],
        },
      },
    });
    assert.equal(recycleOutcome.state, 'completed');

    const deletion = catalog.create(createInput({ operation: 'delete', snapshotId: 's2', targetLsn: null }));
    const deletionOutcome = catalog.decide({
      tenant: 'acme',
      approvalId: deletion.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: { decision: 'approve', result: { applied: 7, physicalRecycle: false } },
    });
    assert.equal(deletionOutcome.state, 'completed');

    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'acme',
          approvalId: 'missing',
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'beta',
          approvalId: pending.approvalId,
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'acme',
          approvalId: pending.approvalId,
          actor: '',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_VALIDATION_FAILED',
    );
    const badReason = catalog.create(createInput({ tenant: 'beta', operation: 'recycle', snapshotId: null, targetLsn: null }));
    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'beta',
          approvalId: badReason.approvalId,
          actor: 'ops@acme',
          reason: '',
          settlement: { decision: 'reject' },
        }),
      'E_VALIDATION_FAILED',
    );
    const invalidFailure: SnapshotApprovalDecideInput = {
      tenant: 'beta',
      approvalId: badReason.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: { decision: 'approve', failure: { code: '', message: 'x' } },
    };
    expectSyncError(() => catalog.decide(invalidFailure), 'E_VALIDATION_FAILED');
    const wrongOutcome: SnapshotApprovalDecideInput = {
      tenant: 'beta',
      approvalId: badReason.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: { decision: 'approve', result: { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1 } },
    };
    expectSyncError(() => catalog.decide(wrongOutcome), 'E_VALIDATION_FAILED');
    let clockCalls = 0;
    const nanCatalog = new SnapshotApprovalCatalog({
      nowMs: () => {
        clockCalls += 1;
        return clockCalls === 1 ? BASE_MS : Number.NaN;
      },
    });
    const nanPending = nanCatalog.create(
      createInput({ tenant: 'beta', operation: 'recycle', snapshotId: null, targetLsn: null }),
    );
    // A NaN clock leaves the pending record unprojected, then fails the decision clock check.
    expectSyncError(
      () =>
        nanCatalog.decide({
          tenant: 'beta',
          approvalId: nanPending.approvalId,
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_VALIDATION_FAILED',
    );

    // A vanished data directory makes persistence fail and leaves the ledger unchanged.
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'beta',
          approvalId: badReason.approvalId,
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_SNAPSHOT_APPROVAL_STORE_FAILED',
      500,
    );
    assert.equal(catalog.get('beta', badReason.approvalId)?.state, 'pending');
    expectSyncError(
      () => catalog.create(createInput({ tenant: 'beta', operation: 'recycle', snapshotId: null, targetLsn: null })),
      'E_SNAPSHOT_APPROVAL_STORE_FAILED',
      500,
    );
    assert.equal(catalog.list('beta').length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalCatalog evicts settled records and refuses pending-only capacity', () => {
  const clock = (): number => BASE_MS;
  const catalog = new SnapshotApprovalCatalog({ nowMs: clock });
  for (let index = 0; index < MAX_SNAPSHOT_APPROVALS; index += 1) {
    catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  }
  assert.equal(catalog.list('acme').length, MAX_SNAPSHOT_APPROVALS);
  const limit = expectSyncError(
    () => catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null })),
    'E_SNAPSHOT_APPROVAL_LIMIT',
    409,
  );
  assert.equal(limit.status, 409);
  assert.equal(catalog.list('acme').length, MAX_SNAPSHOT_APPROVALS);

  catalog.decide({
    tenant: 'acme',
    approvalId: 'a2',
    actor: 'ops@acme',
    reason: null,
    settlement: { decision: 'reject' },
  });
  const replacement = catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  assert.equal(replacement.approvalId, `a${MAX_SNAPSHOT_APPROVALS + 1}`);
  assert.equal(catalog.get('acme', 'a2'), null);
  assert.equal(catalog.get('acme', 'a1')?.state, 'pending');

  const expiringClock = (() => {
    let now = BASE_MS;
    return {
      now: () => now,
      advance: (delta: number): void => {
        now += delta;
      },
    };
  })();
  const expiring = new SnapshotApprovalCatalog({ nowMs: expiringClock.now });
  for (let index = 0; index < MAX_SNAPSHOT_APPROVALS; index += 1) {
    expiring.create(
      createInput({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        ttlMs: 1_000,
      }),
    );
  }
  expiringClock.advance(1_000);
  const afterExpiry = expiring.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  assert.equal(afterExpiry.approvalId, `a${MAX_SNAPSHOT_APPROVALS + 1}`);
  assert.equal(expiring.get('acme', 'a1'), null);
});

function fileOf(doc: unknown): string {
  return JSON.stringify(doc);
}

function expectValidDoc(text: string): void {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-valid-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    writeFileSync(file, text);
    const catalog = new SnapshotApprovalCatalog({ file });
    assert.equal(catalog.get('acme', 'a1')?.approvalId, 'a1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function expectCorrupt(
  writeDoc: (file: string) => void,
  label: string,
): void {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-corrupt-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    writeDoc(file);
    try {
      new SnapshotApprovalCatalog({ file });
    } catch (error) {
      assert.ok(error instanceof NovaError, `${label}: expected NovaError`);
      assert.equal(error.code, 'E_SNAPSHOT_APPROVAL_STORE_CORRUPT', label);
      return;
    }
    assert.fail(`${label}: expected corrupt state`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function corruptDoc(doc: unknown, label: string): void {
  expectCorrupt((file) => writeFileSync(file, JSON.stringify(doc)), label);
}

test('SnapshotApprovalCatalog rejects corrupt ledgers across the validation matrix', () => {
  expectCorrupt((file) => writeFileSync(file, '{not json'), 'invalid json');
  expectCorrupt((file) => writeFileSync(file, ''), 'empty file');
  corruptDoc(null, 'null document');
  corruptDoc([], 'array document');
  corruptDoc('x', 'string document');
  corruptDoc({ ...validDoc([validRecord()]), extra: 1 }, 'unknown state key');
  corruptDoc({ ...validDoc([validRecord()]), schema: 2 }, 'unsupported schema');
  corruptDoc({ ...validDoc([validRecord()]), schema: '1' }, 'string schema');
  corruptDoc({ ...validDoc([validRecord()]), nextSequence: 0 }, 'zero nextSequence');
  corruptDoc({ ...validDoc([validRecord()]), nextSequence: -1 }, 'negative nextSequence');
  corruptDoc({ ...validDoc([validRecord()]), nextSequence: 1.5 }, 'fractional nextSequence');
  corruptDoc({ ...validDoc([validRecord()]), nextSequence: '2' }, 'string nextSequence');
  corruptDoc({ ...validDoc([validRecord()]), approvals: {} }, 'non-array approvals');
  corruptDoc(
    { ...validDoc(Array.from({ length: MAX_SNAPSHOT_APPROVALS + 1 }, () => validRecord())), nextSequence: 1_000 },
    'approvals over the cap',
  );
  corruptDoc(validDoc([null]), 'non-object record');
  corruptDoc(validDoc(['x']), 'string record');
  corruptDoc(validDoc([validRecord({ extra: 1 })]), 'unknown record key');
  corruptDoc(validDoc([{ ...validRecord(), approvalId: undefined }]), 'missing approvalId');
  corruptDoc(validDoc([validRecord({ approvalId: 'x1' })]), 'bad approval id prefix');
  corruptDoc(validDoc([validRecord({ approvalId: 'a0' })]), 'zero approval id');
  corruptDoc(validDoc([validRecord({ approvalId: 'a2' })]), 'approval id beyond sequence');
  corruptDoc(validDoc([validRecord({ approvalId: 5 })]), 'numeric approval id');
  corruptDoc(validDoc([validRecord({ tenant: '' })]), 'empty tenant');
  corruptDoc(validDoc([validRecord({ tenant: 'x'.repeat(65) })]), 'overlong tenant');
  corruptDoc(validDoc([validRecord({ tenant: 5 })]), 'numeric tenant');
  corruptDoc(validDoc([validRecord({ operation: 'bogus' })]), 'unknown operation');
  corruptDoc(validDoc([validRecord({ operation: 5 })]), 'numeric operation');
  corruptDoc(validDoc([validRecord({ snapshotId: null })]), 'restore without snapshot');
  corruptDoc(validDoc([validRecord({ snapshotId: 'bad' })]), 'restore with bad snapshot');
  corruptDoc(validDoc([validRecord({ operation: 'delete', targetLsn: 3 })]), 'delete with target LSN');
  corruptDoc(
    validDoc([validRecord({ operation: 'delete', snapshotId: 's1', targetLsn: null }), validRecord({ approvalId: 'a1' })]),
    'duplicate approval id',
  );
  corruptDoc(validDoc([validRecord({ operation: 'recycle', snapshotId: 's1', targetLsn: null })]), 'recycle with snapshot');
  corruptDoc(validDoc([validRecord({ operation: 'recycle', snapshotId: null, targetLsn: 1 })]), 'recycle with target LSN');
  corruptDoc(validDoc([validRecord({ targetLsn: -1 })]), 'negative target LSN');
  corruptDoc(validDoc([validRecord({ targetLsn: 1.5 })]), 'fractional target LSN');
  corruptDoc(validDoc([validRecord({ targetLsn: '4' })]), 'string target LSN');
  corruptDoc(validDoc([validRecord({ requestDigest: 'abc' })]), 'short digest');
  corruptDoc(validDoc([validRecord({ requestDigest: 'A'.repeat(64) })]), 'uppercase digest');
  corruptDoc(validDoc([validRecord({ requestDigest: 5 })]), 'numeric digest');
  corruptDoc(validDoc([validRecord({ requestedBy: '' })]), 'empty requester');
  corruptDoc(validDoc([validRecord({ requestedBy: 'x'.repeat(257) })]), 'overlong requester');
  corruptDoc(validDoc([validRecord({ requestedBy: 5 })]), 'numeric requester');
  corruptDoc(validDoc([validRecord({ state: 'expired' })]), 'persisted expired state');
  corruptDoc(validDoc([validRecord({ state: 'bogus' })]), 'unknown state');
  corruptDoc(validDoc([validRecord({ state: 5 })]), 'numeric state');
  corruptDoc(validDoc([validRecord({ createdAt: 'nope' })]), 'invalid createdAt');
  corruptDoc(validDoc([validRecord({ createdAt: null })]), 'null createdAt');
  corruptDoc(validDoc([validRecord({ expiresAt: 'nope' })]), 'invalid expiresAt');
  corruptDoc(validDoc([validRecord({ expiresAt: BASE_ISO })]), 'expiresAt equal createdAt');
  corruptDoc(validDoc([validRecord({ expiresAt: iso(-1) })]), 'expiresAt before createdAt');
  corruptDoc(validDoc([validRecord({ decidedAt: 'nope' })]), 'invalid decidedAt');
  corruptDoc(validDoc([validRecord({ decidedAt: iso(-1) })]), 'decidedAt before createdAt');
  corruptDoc(validDoc([validRecord({ decidedBy: '' })]), 'empty decidedBy');
  corruptDoc(validDoc([validRecord({ decidedBy: 'x'.repeat(257) })]), 'overlong decidedBy');
  corruptDoc(validDoc([validRecord({ decidedBy: 5 })]), 'numeric decidedBy');
  corruptDoc(validDoc([validRecord({ reason: '' })]), 'empty reason');
  corruptDoc(validDoc([validRecord({ reason: 'x'.repeat(513) })]), 'overlong reason');
  corruptDoc(validDoc([validRecord({ reason: 5 })]), 'numeric reason');
  corruptDoc(validDoc([validRecord({ error: 'x' })]), 'string error');
  corruptDoc(validDoc([validRecord({ error: { code: 'X' } })]), 'error missing message');
  corruptDoc(validDoc([validRecord({ error: { code: 'X', message: 'm', extra: 1 } })]), 'unknown error key');
  corruptDoc(validDoc([validRecord({ error: { code: '', message: 'm' } })]), 'empty error code');
  corruptDoc(validDoc([validRecord({ error: { code: 'X', message: '' } })]), 'empty error message');
  corruptDoc(validDoc([validRecord({ result: 'x' })]), 'string result');
  corruptDoc(validDoc([validRecord({ result: restoreResult() })]), 'pending with result');
  corruptDoc(validDoc([validRecord({ decidedAt: BASE_ISO })]), 'pending with decidedAt');
  corruptDoc(validDoc([validRecord({ decidedBy: 'ops@acme' })]), 'pending with decidedBy');
  corruptDoc(validDoc([validRecord({ reason: 'x' })]), 'pending with reason');
  corruptDoc(validDoc([validRecord({ error: { code: 'X', message: 'm' } })]), 'pending with error');
  expectValidDoc(
    fileOf(validDoc([validRecord({ state: 'completed', decidedAt: BASE_ISO, decidedBy: 'ops@acme', result: restoreResult() })])),
  );
  corruptDoc(
    validDoc([validRecord({ state: 'completed', decidedBy: 'ops@acme', result: restoreResult() })]),
    'completed without decidedAt',
  );
  corruptDoc(
    validDoc([validRecord({ state: 'completed', decidedAt: BASE_ISO, result: restoreResult() })]),
    'completed without decidedBy',
  );
  corruptDoc(
    validDoc([validRecord({ state: 'completed', decidedAt: BASE_ISO, decidedBy: 'ops@acme' })]),
    'completed without result',
  );
  corruptDoc(
    validDoc([
      validRecord({
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: restoreResult(),
        error: { code: 'X', message: 'm' },
      }),
    ]),
    'completed with error',
  );
  expectValidDoc(
    fileOf(
      validDoc([
        validRecord({
          state: 'failed',
          decidedAt: BASE_ISO,
          decidedBy: 'ops@acme',
          error: { code: 'X', message: 'm' },
        }),
      ]),
    ),
  );
  corruptDoc(
    validDoc([
      validRecord({ state: 'failed', decidedBy: 'ops@acme', error: { code: 'X', message: 'm' } }),
    ]),
    'failed without decidedAt',
  );
  corruptDoc(
    validDoc([
      validRecord({ state: 'failed', decidedAt: BASE_ISO, error: { code: 'X', message: 'm' } }),
    ]),
    'failed without decidedBy',
  );
  corruptDoc(
    validDoc([validRecord({ state: 'failed', decidedAt: BASE_ISO, decidedBy: 'ops@acme' })]),
    'failed without error',
  );
  corruptDoc(
    validDoc([
      validRecord({
        state: 'failed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        error: { code: 'X', message: 'm' },
        result: restoreResult(),
      }),
    ]),
    'failed with result',
  );
  expectValidDoc(
    fileOf(validDoc([validRecord({ state: 'rejected', decidedAt: BASE_ISO, decidedBy: 'ops@acme' })])),
  );
  corruptDoc(
    validDoc([validRecord({ state: 'rejected', decidedBy: 'ops@acme' })]),
    'rejected without decidedAt',
  );
  corruptDoc(
    validDoc([validRecord({ state: 'rejected', decidedAt: BASE_ISO })]),
    'rejected without decidedBy',
  );
  corruptDoc(
    validDoc([
      validRecord({
        state: 'rejected',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        error: { code: 'X', message: 'm' },
      }),
    ]),
    'rejected with error',
  );
  corruptDoc(
    validDoc([
      validRecord({
        state: 'rejected',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: restoreResult(),
      }),
    ]),
    'rejected with result',
  );
  corruptDoc(validDoc([validRecord({ result: { applied: 1 } })]), 'restore result missing fields');
  corruptDoc(
    validDoc([validRecord({ result: { ...restoreResult(), extra: 1 } })]),
    'restore result unknown field',
  );
  corruptDoc(
    validDoc([validRecord({ result: restoreResult({ applied: -1 }) })]),
    'restore result negative applied',
  );
  corruptDoc(
    validDoc([validRecord({ result: restoreResult({ restoredTier: 'cold' }) })]),
    'restore result bad tier',
  );
  corruptDoc(
    validDoc([validRecord({ result: restoreResult({ targetLsn: -1 }) })]),
    'restore result negative target',
  );
  corruptDoc(
    validDoc([validRecord({ result: restoreResult({ replayedRecords: -1 }) })]),
    'restore result negative replayed',
  );
  expectValidDoc(
    fileOf(
      validDoc([
        validRecord({
          operation: 'delete',
          snapshotId: 's1',
          targetLsn: null,
          state: 'completed',
          decidedAt: BASE_ISO,
          decidedBy: 'ops@acme',
          result: deleteResult(),
        }),
      ]),
    ),
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'delete',
        snapshotId: 's1',
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: deleteResult({ applied: -1 }),
      }),
    ]),
    'delete result negative applied',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'delete',
        snapshotId: 's1',
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: deleteResult({ physicalRecycle: true }),
      }),
    ]),
    'delete result physical recycle true',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'delete',
        snapshotId: 's1',
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: restoreResult(),
      }),
    ]),
    'delete result carries restore keys',
  );
  expectValidDoc(
    fileOf(
      validDoc([
        validRecord({
          operation: 'recycle',
          snapshotId: null,
          targetLsn: null,
          state: 'completed',
          decidedAt: BASE_ISO,
          decidedBy: 'ops@acme',
          result: recycleResult(),
        }),
      ]),
    ),
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ recycled: 's1' }),
      }),
    ]),
    'recycle recycled not array',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ recycled: ['bad'] }),
      }),
    ]),
    'recycle bad snapshot id',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ recycled: [5] }),
      }),
    ]),
    'recycle non-string snapshot id',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: {} }),
      }),
    ]),
    'recycle failed not array',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: ['x'] }),
      }),
    ]),
    'recycle failed entry not object',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 's2', code: 'X', message: 'm', extra: 1 }] }),
      }),
    ]),
    'recycle failed entry unknown key',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 's2', message: 'm' }] }),
      }),
    ]),
    'recycle failed entry missing code',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 'bad', code: 'X', message: 'm' }] }),
      }),
    ]),
    'recycle failed entry bad snapshot id',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 's2', code: '', message: 'm' }] }),
      }),
    ]),
    'recycle failed entry empty code',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 's2', code: 'X', message: '' }] }),
      }),
    ]),
    'recycle failed entry empty message',
  );

  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-empty-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    writeFileSync(file, JSON.stringify({ schema: 1, nextSequence: 1, approvals: [] }));
    const empty = new SnapshotApprovalCatalog({ file });
    assert.deepEqual(empty.list('acme'), []);

    const directoryAsFile = mkdtempSync(join(tmpdir(), 'novadb-approvals-dir-'));
    try {
      expectSyncError(
        () => new SnapshotApprovalCatalog({ file: directoryAsFile }),
        'E_SNAPSHOT_APPROVAL_STORE_FAILED',
        500,
      );
    } finally {
      rmSync(directoryAsFile, { recursive: true, force: true });
    }
    const broken = new SnapshotApprovalCatalog({
      file: join(root, 'missing-dir', 'state.json'),
    });
    expectSyncError(
      () => broken.create(createInput()),
      'E_SNAPSHOT_APPROVAL_STORE_FAILED',
      500,
    );
    assert.equal(broken.list('acme').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalCatalog rolls back created records when persistence fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-rollback-'));
  const file = join(root, SNAPSHOT_APPROVALS_FILE);
  const catalog = new SnapshotApprovalCatalog({ file, nowMs: () => BASE_MS });
  for (let index = 0; index < MAX_SNAPSHOT_APPROVALS; index += 1) {
    catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  }
  catalog.decide({
    tenant: 'acme',
    approvalId: 'a1',
    actor: 'ops@acme',
    reason: null,
    settlement: { decision: 'reject' },
  });
  rmSync(root, { recursive: true, force: true });
  expectSyncError(
    () =>
      catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null })),
    'E_SNAPSHOT_APPROVAL_STORE_FAILED',
    500,
  );
  assert.equal(catalog.list('acme').length, MAX_SNAPSHOT_APPROVALS);
  assert.equal(catalog.get('acme', 'a1')?.state, 'rejected');
  assert.equal(catalog.get('acme', `a${MAX_SNAPSHOT_APPROVALS + 1}`), null);
  const retried = new SnapshotApprovalCatalog();
  for (let index = 0; index < MAX_SNAPSHOT_APPROVALS; index += 1) {
    retried.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  }
  retried.decide({
    tenant: 'acme',
    approvalId: 'a1',
    actor: 'ops@acme',
    reason: null,
    settlement: { decision: 'reject' },
  });
  const next = retried.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  assert.equal(next.approvalId, `a${MAX_SNAPSHOT_APPROVALS + 1}`);
});

test('snapshotApprovalFailure normalizes errors and strings', () => {
  const nova = snapshotApprovalFailure(new NovaError('E_SNAPSHOT_READ_FAILED', 'wal down'));
  assert.deepEqual(nova, { code: 'E_SNAPSHOT_READ_FAILED', message: 'wal down' });
  assert.deepEqual(snapshotApprovalFailure(new Error('boom')), {
    code: 'E_INTERNAL',
    message: 'boom',
  });
  assert.deepEqual(snapshotApprovalFailure('weird'), { code: 'E_INTERNAL', message: 'weird' });
  assert.deepEqual(snapshotApprovalFailure(7), { code: 'E_INTERNAL', message: '7' });
});
