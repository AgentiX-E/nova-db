import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DVS_PULL_APPROVAL_QUORUM,
  DEFAULT_DVS_PULL_APPROVAL_TTL_MS,
  DVS_PULL_APPROVAL_AUDIT_GENESIS,
  DVS_PULL_APPROVAL_EVENTS,
  DVS_PULL_APPROVAL_ID_PATTERN,
  DVS_PULL_APPROVAL_STATES,
  MAX_DVS_PULL_APPROVAL_AUDIT,
  MAX_DVS_PULL_APPROVALS,
  MAX_DVS_PULL_APPROVAL_LIST_LIMIT,
  MAX_DVS_PULL_APPROVAL_QUORUM,
  MAX_DVS_PULL_APPROVAL_TTL_MS,
  NovaError,
  createDvsPullApprovals,
  dvsPullApprovalAuditEntryHash,
  formatDvsPullApprovalAuditJsonl,
  isVirtualizationErrorCode,
  verifyDvsPullApprovalAudit,
} from '../src/index.ts';
import type {
  CreateDvsPullApprovalsOptions,
  DvsPullApproval,
  DvsPullApprovalAuditEntry,
  DvsPullApprovalCreateInput,
  DvsPullApprovalSnapshot,
} from '../src/index.ts';

function input(overrides: Partial<DvsPullApprovalCreateInput> = {}): DvsPullApprovalCreateInput {
  return {
    connectorId: 'peer-orders',
    connectorKind: 'novadb',
    table: 'orders',
    requestedBy: 'alice',
    ...overrides,
  };
}

function expectNova(action: () => unknown, code: string, status?: number): void {
  assert.throws(
    action,
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, code);
      if (status !== undefined) assert.equal(error.status, status);
      return true;
    },
  );
}

function clock(start = 1_000): { now: () => number; advance(ms: number): void } {
  let current = start;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
  };
}

function hex(char: string): string {
  return char.repeat(64);
}

test('pull approval constants and error catalogue are exposed', () => {
  assert.deepEqual(DVS_PULL_APPROVAL_STATES, [
    'pending',
    'approved',
    'rejected',
    'withdrawn',
    'consumed',
    'expired',
  ]);
  assert.deepEqual(DVS_PULL_APPROVAL_EVENTS, [
    'requested',
    'approved',
    'rejected',
    'withdrawn',
    'consumed',
    'expired',
  ]);
  assert.equal(DVS_PULL_APPROVAL_ID_PATTERN.test('dvspull-1'), true);
  assert.equal(DVS_PULL_APPROVAL_ID_PATTERN.test('dvspull-0'), false);
  assert.equal(DVS_PULL_APPROVAL_ID_PATTERN.test('other'), false);
  assert.equal(DEFAULT_DVS_PULL_APPROVAL_TTL_MS, 600_000);
  assert.equal(DEFAULT_DVS_PULL_APPROVAL_QUORUM, 1);
  for (const code of [
    'E_DVS_BAD_APPROVAL',
    'E_DVS_PULL_APPROVAL_NOT_FOUND',
    'E_DVS_PULL_APPROVAL_CONFLICT',
    'E_DVS_PULL_APPROVAL_FORBIDDEN',
    'E_DVS_PULL_APPROVAL_LIMIT',
    'E_DVS_PULL_APPROVAL_EXPIRED',
  ]) {
    assert.equal(isVirtualizationErrorCode(code), true, code);
  }
  assert.equal(new NovaError('E_DVS_BAD_APPROVAL').status, 422);
  assert.equal(new NovaError('E_DVS_PULL_APPROVAL_NOT_FOUND').status, 404);
  assert.equal(new NovaError('E_DVS_PULL_APPROVAL_CONFLICT').status, 409);
  assert.equal(new NovaError('E_DVS_PULL_APPROVAL_FORBIDDEN').status, 403);
  assert.equal(new NovaError('E_DVS_PULL_APPROVAL_LIMIT').status, 409);
  assert.equal(new NovaError('E_DVS_PULL_APPROVAL_EXPIRED').status, 410);
});

test('pull approval ledger validates its options and create input', () => {
  for (const options of ([
    { ttlMs: 999 },
    { ttlMs: MAX_DVS_PULL_APPROVAL_TTL_MS + 1 },
    { ttlMs: 1.5 },
    { quorum: 0 },
    { quorum: MAX_DVS_PULL_APPROVAL_QUORUM + 1 },
    { quorum: 1.5 },
    { approvers: 'bob' },
    { approvers: [''] },
    { approvers: ['bob', 'bob'] },
    { approvers: Array.from({ length: 65 }, (_, index) => `user-${index}`) },
    { approvers: [7] },
  ] as unknown as CreateDvsPullApprovalsOptions[])) {
    expectNova(() => createDvsPullApprovals(options), 'E_DVS_BAD_APPROVAL', 422);
  }
  const defaults = createDvsPullApprovals({ now: () => 0, approvers: [] });
  const created = defaults.request(input());
  assert.equal(created.approvalId, 'dvspull-1');
  assert.equal(created.quorum, DEFAULT_DVS_PULL_APPROVAL_QUORUM);
  assert.equal(created.expiresAt - created.requestedAt, DEFAULT_DVS_PULL_APPROVAL_TTL_MS);
  assert.equal(created.state, 'pending');
  assert.equal(created.reason, null);
  assert.deepEqual(created.history, [
    { event: 'requested', at: 0, actor: 'alice', reason: null },
  ]);

  const ledger = createDvsPullApprovals();
  const badInputs: [Partial<DvsPullApprovalCreateInput>, string][] = [
    [{ requestedBy: '' }, 'actor'],
    [{ requestedBy: 'x'.repeat(257) }, 'actor'],
    [{ connectorId: '' }, 'connectorId'],
    [{ connectorId: 'x'.repeat(257) }, 'connectorId'],
    [{ connectorKind: '' }, 'connectorKind'],
    [{ connectorKind: 'x'.repeat(257) }, 'connectorKind'],
    [{ table: '' }, 'table'],
    [{ table: 'x'.repeat(257) }, 'table'],
    [{ reason: '' }, 'reason'],
    [{ reason: 'x'.repeat(513) }, 'reason'],
    [{ reason: 7 as unknown as string }, 'reason'],
    [{ quorum: 0 }, 'quorum'],
    [{ quorum: 6 }, 'quorum'],
    [{ quorum: 1.5 }, 'quorum'],
    [{ approvers: [] }, 'approvers'],
    [{ approvers: [''] }, 'approvers'],
    [{ approvers: ['bob', 'bob'] }, 'approvers'],
    [{ approvers: 'bob' as unknown as readonly string[] }, 'approvers'],
    [{ approvers: Array.from({ length: 65 }, (_, index) => `user-${index}`) }, 'approvers'],
    [{ quorum: 2, approvers: ['bob'] }, 'quorum'],
    [{ ttlMs: 999 }, 'ttlMs'],
    [{ ttlMs: MAX_DVS_PULL_APPROVAL_TTL_MS + 1 }, 'ttlMs'],
    [{ ttlMs: 1.5 }, 'ttlMs'],
  ];
  for (const [overrides, field] of badInputs) {
    assert.throws(
      () => ledger.request(input(overrides)),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_DVS_BAD_APPROVAL' &&
        error.context?.['field'] === field,
      field,
    );
  }
  assert.equal(ledger.get('missing'), null);
  assert.equal(ledger.get('dvspull-1'), null);
  expectNova(
    () => ledger.approve('dvspull-1', ''),
    'E_DVS_PULL_APPROVAL_NOT_FOUND',
    404,
  );
  assert.equal(ledger.list().total, 0);
  assert.equal(ledger.snapshot().nextSeq, 1);
  assert.equal(ledger.verifyAudit().valid, true);
});

test('pull approval enforces distinct approvers, allowlists, redemption and single use', () => {
  const time = clock();
  const ledger = createDvsPullApprovals({
    now: time.now,
    quorum: 2,
    approvers: ['bob', 'carol', 'dave'],
  });
  const first = ledger.request(input({ reason: 'monthly export' }));
  assert.equal(first.reason, 'monthly export');
  assert.equal(first.quorum, 2);
  assert.equal(first.approvers, null);
  assert.equal(ledger.get('dvspull-1')?.state, 'pending');
  assert.equal(ledger.list().total, 1);
  assert.equal(ledger.list({ state: 'pending', connectorId: 'peer-orders', table: 'orders' }).total, 1);
  assert.equal(ledger.list({ state: 'approved' }).total, 0);
  assert.equal(ledger.list({ connectorId: 'other' }).total, 0);
  assert.equal(ledger.list({ table: 'other' }).total, 0);

  expectNova(() => ledger.approve('dvspull-1', 'alice'), 'E_DVS_PULL_APPROVAL_FORBIDDEN', 403);
  expectNova(() => ledger.approve('dvspull-1', 'mallory'), 'E_DVS_PULL_APPROVAL_FORBIDDEN', 403);
  expectNova(() => ledger.approve('dvspull-1', 'bob', 'x'.repeat(513)), 'E_DVS_BAD_APPROVAL', 422);
  const partial = ledger.approve('dvspull-1', 'bob', 'looks good');
  assert.equal(partial.state, 'pending');
  assert.equal(partial.approvals.length, 1);
  assert.equal(partial.decidedBy, null);
  assert.equal(partial.decisionReason, null);
  expectNova(() => ledger.approve('dvspull-1', 'bob'), 'E_DVS_PULL_APPROVAL_CONFLICT', 409);
  expectNova(() => ledger.reject('dvspull-1', 'bob'), 'E_DVS_PULL_APPROVAL_CONFLICT', 409);
  expectNova(
    () => ledger.authorize('dvspull-1', 'peer-orders', 'orders', 'alice'),
    'E_DVS_PULL_APPROVAL_CONFLICT',
    409,
  );

  time.advance(5_000);
  const approved = ledger.approve('dvspull-1', 'carol', 'approved');
  assert.equal(approved.state, 'approved');
  assert.equal(approved.approvals.length, 2);
  assert.equal(approved.decidedBy, 'carol');
  assert.equal(approved.decidedAt, 6_000);
  assert.equal(approved.decisionReason, 'approved');
  assert.deepEqual(approved.history.map((entry) => entry.event), [
    'requested',
    'approved',
    'approved',
  ]);
  expectNova(() => ledger.approve('dvspull-1', 'dave'), 'E_DVS_PULL_APPROVAL_CONFLICT', 409);
  expectNova(() => ledger.reject('dvspull-1', 'dave'), 'E_DVS_PULL_APPROVAL_CONFLICT', 409);
  expectNova(
    () => ledger.authorize('dvspull-1', 'peer-orders', 'orders', 'bob'),
    'E_DVS_PULL_APPROVAL_FORBIDDEN',
    403,
  );
  expectNova(
    () => ledger.authorize('dvspull-1', 'other', 'orders', 'alice'),
    'E_DVS_PULL_APPROVAL_CONFLICT',
    409,
  );
  expectNova(
    () => ledger.authorize('dvspull-1', 'peer-orders', 'other', 'alice'),
    'E_DVS_PULL_APPROVAL_CONFLICT',
    409,
  );
  assert.equal(ledger.get('dvspull-1')?.state, 'approved');
  time.advance(1_000);
  const consumed = ledger.authorize('dvspull-1', 'peer-orders', 'orders', 'alice');
  assert.equal(consumed.state, 'consumed');
  assert.equal(consumed.consumedAt, 7_000);
  assert.deepEqual(consumed.history.map((entry) => entry.event), [
    'requested',
    'approved',
    'approved',
    'consumed',
  ]);
  expectNova(
    () => ledger.authorize('dvspull-1', 'peer-orders', 'orders', 'alice'),
    'E_DVS_PULL_APPROVAL_CONFLICT',
    409,
  );

  const selfLedger = createDvsPullApprovals();
  selfLedger.request(input());
  expectNova(
    () => selfLedger.approve('dvspull-1', 'alice'),
    'E_DVS_PULL_APPROVAL_FORBIDDEN',
    403,
  );

  const second = ledger.request(
    input({
      connectorId: 'warehouse',
      connectorKind: 'postgres',
      table: 'events',
      requestedBy: 'erin',
      approvers: ['frank'],
      quorum: 1,
      ttlMs: 2_000,
    }),
  );
  assert.equal(second.approvers?.[0], 'frank');
  assert.equal(second.quorum, 1);
  assert.equal(second.expiresAt, 9_000);
  const rejected = ledger.reject('dvspull-2', 'frank', 'not needed');
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.decidedBy, 'frank');
  assert.equal(rejected.decidedAt, 7_000);
  assert.equal(rejected.decisionReason, 'not needed');
  expectNova(() => ledger.withdraw('dvspull-2', 'frank'), 'E_DVS_PULL_APPROVAL_CONFLICT', 409);
  expectNova(
    () => ledger.authorize('dvspull-2', 'warehouse', 'events', 'erin'),
    'E_DVS_PULL_APPROVAL_CONFLICT',
    409,
  );

  const third = ledger.request(input({ requestedBy: 'erin' }));
  expectNova(() => ledger.withdraw('dvspull-3', 'frank'), 'E_DVS_PULL_APPROVAL_FORBIDDEN', 403);
  const withdrawn = ledger.withdraw('dvspull-3', 'erin', 'changed mind');
  assert.equal(withdrawn.state, 'withdrawn');
  assert.equal(withdrawn.decisionReason, 'changed mind');
  assert.equal(withdrawn.decidedBy, 'erin');
  assert.equal(withdrawn.decidedAt, 7_000);
  assert.equal(ledger.audit({ approvalId: 'dvspull-3' }).matched, 2);
});

test('pull approvals expire pending and approved records and record the expiry', () => {
  const time = clock();
  const ledger = createDvsPullApprovals({ now: time.now, ttlMs: 1_000 });
  ledger.request(input());
  time.advance(1_000);
  const expiredPending = ledger.get('dvspull-1');
  assert.equal(expiredPending?.state, 'expired');
  assert.equal(expiredPending?.decidedAt, 2_000);
  assert.equal(expiredPending?.history.at(-1)?.event, 'expired');
  assert.equal(expiredPending?.history.at(-1)?.at, 2_000);
  expectNova(() => ledger.approve('dvspull-1', 'bob'), 'E_DVS_PULL_APPROVAL_EXPIRED', 410);
  expectNova(() => ledger.reject('dvspull-1', 'bob'), 'E_DVS_PULL_APPROVAL_EXPIRED', 410);
  expectNova(() => ledger.withdraw('dvspull-1', 'alice'), 'E_DVS_PULL_APPROVAL_EXPIRED', 410);
  expectNova(
    () => ledger.authorize('dvspull-1', 'peer-orders', 'orders', 'alice'),
    'E_DVS_PULL_APPROVAL_EXPIRED',
    410,
  );

  ledger.request(input());
  ledger.approve('dvspull-2', 'bob');
  time.advance(1_000);
  const expiredApproved = ledger.list({ state: 'expired' }).approvals.find(
    (entry) => entry.approvalId === 'dvspull-2',
  );
  assert.ok(expiredApproved !== undefined);
  assert.equal(expiredApproved.decidedBy, 'bob');
  assert.equal(expiredApproved.consumedAt, null);
  assert.equal(expiredApproved.history.at(-1)?.event, 'expired');
  expectNova(
    () => ledger.authorize('dvspull-2', 'peer-orders', 'orders', 'alice'),
    'E_DVS_PULL_APPROVAL_EXPIRED',
    410,
  );
  assert.equal(ledger.audit({ event: 'expired' }).matched, 2);
});

test('pull approval ledger bounds records, pages listings and bounds the audit window', () => {
  const ledger = createDvsPullApprovals({ now: () => 500 });
  for (let index = 0; index < MAX_DVS_PULL_APPROVALS; index += 1) {
    const approval = ledger.request(input({ requestedBy: `alice-${index}` }));
    if (index === 0) ledger.reject(approval.approvalId, 'bob');
  }
  const listed = ledger.list({ limit: 1000, offset: -1 });
  assert.equal(listed.total, MAX_DVS_PULL_APPROVALS);
  assert.equal(listed.limit, 50);
  assert.equal(listed.offset, 0);
  assert.equal(listed.approvals.length, 50);
  assert.equal(listed.approvals[0]?.approvalId, `dvspull-${MAX_DVS_PULL_APPROVALS}`);
  const paged = ledger.list({ limit: 2, offset: 1 });
  assert.equal(paged.approvals.length, 2);
  assert.equal(paged.approvals[0]?.approvalId, `dvspull-${MAX_DVS_PULL_APPROVALS - 1}`);
  assert.equal(ledger.list({ limit: 0 }).limit, 50);
  assert.equal(ledger.list({ offset: -1 }).offset, 0);
  assert.equal(ledger.list({ offset: 1.5 }).offset, 0);
  assert.equal(ledger.list({ limit: MAX_DVS_PULL_APPROVAL_LIST_LIMIT }).approvals.length, 128);

  const evicted = ledger.request(input());
  assert.equal(evicted.approvalId, `dvspull-${MAX_DVS_PULL_APPROVALS + 1}`);
  assert.equal(ledger.list().total, MAX_DVS_PULL_APPROVALS);
  expectNova(() => ledger.request(input()), 'E_DVS_PULL_APPROVAL_LIMIT', 409);

  const many = createDvsPullApprovals({ now: () => 9 });
  for (let index = 0; index < MAX_DVS_PULL_APPROVAL_AUDIT; index += 1) {
    const approval = many.request(input({ requestedBy: `u-${index}` }));
    many.reject(approval.approvalId, 'bob');
  }
  const totalEntries = MAX_DVS_PULL_APPROVAL_AUDIT * 2;
  const audit = many.audit({ limit: 200 });
  assert.equal(audit.entries.length, 200);
  assert.equal(audit.entries[0]?.seq, totalEntries - MAX_DVS_PULL_APPROVAL_AUDIT + 1);
  assert.equal(audit.matched, MAX_DVS_PULL_APPROVAL_AUDIT);
  assert.equal(audit.nextAfter, audit.entries.at(-1)?.seq);
  assert.equal(audit.intact, true);
  assert.equal(audit.anchor?.seq, totalEntries - MAX_DVS_PULL_APPROVAL_AUDIT);
  const pageOne = many.audit({ limit: 10 });
  assert.equal(pageOne.entries.length, 10);
  assert.equal(pageOne.nextAfter, pageOne.entries.at(-1)?.seq);
  const pageTwo = many.audit({ limit: 10, after: pageOne.nextAfter ?? 0 });
  assert.equal(pageTwo.entries.length, 10);
  assert.equal(pageTwo.entries[0]?.seq, (pageOne.nextAfter ?? 0) + 1);
  assert.equal(many.audit({ limit: 0 }).entries.length, 100);
  assert.equal(many.audit({ approvalId: 'dvspull-512' }).matched, 2);
  assert.equal(many.audit({ connectorId: 'peer-orders' }).matched, MAX_DVS_PULL_APPROVAL_AUDIT);
  assert.equal(many.verifyAudit().valid, true);
  assert.equal(many.verifyAudit().anchor?.seq, totalEntries - MAX_DVS_PULL_APPROVAL_AUDIT);
});

test('pull approval audit verification reports every chain defect', () => {
  const ledger = createDvsPullApprovals({ now: () => 100 });
  ledger.request(input());
  ledger.approve('dvspull-1', 'bob');
  const entries = ledger.audit().entries;
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.prev, DVS_PULL_APPROVAL_AUDIT_GENESIS);
  assert.equal(entries[1]?.prev, entries[0]?.hash);
  assert.deepEqual(verifyDvsPullApprovalAudit([]), {
    valid: true,
    checked: 0,
    head: null,
    anchor: null,
    brokenAt: null,
    reason: null,
  });
  assert.equal(verifyDvsPullApprovalAudit(entries).valid, true);
  const anchor = { seq: 7, hash: hex('a') };
  assert.deepEqual(verifyDvsPullApprovalAudit([], anchor), {
    valid: true,
    checked: 0,
    head: anchor,
    anchor,
    brokenAt: null,
    reason: null,
  });
  const body = {
    seq: 8,
    at: 1,
    approvalId: 'dvspull-1',
    connectorId: 'peer-orders',
    connectorKind: 'novadb',
    table: 'orders',
    event: 'requested' as const,
    state: 'pending' as const,
    actor: 'alice',
    reason: null,
    prev: anchor.hash,
  };
  const chained: DvsPullApprovalAuditEntry[] = [
    { ...body, hash: dvsPullApprovalAuditEntryHash(body) },
  ];
  assert.equal(verifyDvsPullApprovalAudit(chained, anchor).head?.seq, 8);
  const gap = [entries[0]!, { ...entries[1]!, seq: 9 }];
  assert.equal(verifyDvsPullApprovalAudit(gap).reason, 'audit sequence gap');
  assert.equal(verifyDvsPullApprovalAudit(gap).brokenAt, 9);
  const badPrev = [entries[0]!, { ...entries[1]!, prev: hex('b') }];
  assert.equal(verifyDvsPullApprovalAudit(badPrev).reason, 'previous digest mismatch');
  const badHash = [entries[0]!, { ...entries[1]!, hash: hex('c') }];
  assert.equal(verifyDvsPullApprovalAudit(badHash).reason, 'digest mismatch');
  assert.equal(formatDvsPullApprovalAuditJsonl([]), '');
  const jsonl = formatDvsPullApprovalAuditJsonl(entries);
  assert.equal(jsonl.endsWith('\n'), true);
  assert.equal(jsonl.trimEnd().split('\n').length, 2);
  assert.deepEqual(
    jsonl
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as DvsPullApprovalAuditEntry),
    entries,
  );
});

interface MutableSnapshot {
  schema: number;
  nextSeq: number;
  approvals: Record<string, unknown>[];
  audit: {
    anchor: Record<string, unknown> | null;
    entries: Record<string, unknown>[];
    intact: boolean;
  };
}

interface MutableAuditEntry extends Record<string, unknown> {
  seq: number;
}

function validSnapshot(): { snapshot: DvsPullApprovalSnapshot; mutable: MutableSnapshot } {
  const ledger = createDvsPullApprovals({ now: () => 1_000 });
  ledger.request(input({ reason: 'export' }));
  ledger.approve('dvspull-1', 'bob', 'ok');
  const snapshot = ledger.snapshot();
  return {
    snapshot,
    mutable: structuredClone(snapshot) as unknown as MutableSnapshot,
  };
}

test('pull approval snapshots round-trip and continue sequences and audit hashes', () => {
  const time = clock(2_000);
  const saved: DvsPullApprovalSnapshot[] = [];
  const ledger = createDvsPullApprovals({
    now: time.now,
    onChange: (snapshot) => saved.push(snapshot),
  });
  ledger.request(input());
  ledger.approve('dvspull-1', 'bob');
  assert.equal(saved.length, 2);
  const snapshot = ledger.snapshot();
  let restoredChanges = 0;
  const restored = createDvsPullApprovals({
    snapshot,
    now: () => 9_000,
    onChange: () => {
      restoredChanges += 1;
    },
  });
  assert.equal(restoredChanges, 0);
  const restoredApproval = restored.get('dvspull-1');
  assert.equal(restoredApproval?.state, 'approved');
  assert.equal(restoredApproval?.approvals[0]?.actor, 'bob');
  assert.deepEqual(restored.snapshot(), snapshot);
  assert.equal(restored.verifyAudit().valid, true);
  const next = restored.request(input({ requestedBy: 'carol' }));
  assert.equal(next.approvalId, 'dvspull-2');
  assert.equal(next.requestedAt, 9_000);
  assert.equal(restoredChanges, 1);
  const audit = restored.audit();
  assert.equal(audit.entries.length, 3);
  assert.equal(audit.entries[2]?.seq, 3);
  assert.equal(audit.entries[2]?.prev, audit.entries[1]?.hash);
  assert.equal(restored.verifyAudit().valid, true);

  const empty = createDvsPullApprovals({ snapshot: null });
  assert.equal(empty.snapshot().nextSeq, 1);
  assert.equal(empty.verifyAudit().valid, true);
  const undefinedSnapshot = createDvsPullApprovals({ snapshot: undefined });
  assert.equal(undefinedSnapshot.snapshot().nextSeq, 1);
});

test('pull approval snapshots reject malformed containers, records and sequences', () => {
  const { snapshot } = validSnapshot();
  const brokenCases: unknown[] = [
    'not-an-object',
    [],
    { ...snapshot, schema: 2 },
    { ...snapshot, nextSeq: 0 },
    { ...snapshot, nextSeq: '1' },
    { ...snapshot, approvals: 'bad' },
    { ...snapshot, approvals: Array.from({ length: MAX_DVS_PULL_APPROVALS + 1 }, () => snapshot.approvals[0]) },
  ];
  for (const malformed of brokenCases) {
    const restored = createDvsPullApprovals({ snapshot: malformed });
    assert.equal(restored.list().total, 0);
    const verification = restored.verifyAudit();
    assert.equal(verification.valid, false);
    assert.equal(verification.reason, 'audit log was missing or malformed in the stored snapshot');
  }

  const mutations: ((record: Record<string, unknown>) => void)[] = [
    (record) => {
      record['approvalId'] = 'bad';
    },
    (record) => {
      record['approvalId'] = 'dvspull-2';
    },
    (record) => {
      record['connectorId'] = '';
    },
    (record) => {
      record['connectorId'] = 'x'.repeat(257);
    },
    (record) => {
      record['connectorKind'] = '';
    },
    (record) => {
      record['connectorKind'] = 'x'.repeat(257);
    },
    (record) => {
      record['table'] = '';
    },
    (record) => {
      record['table'] = 'x'.repeat(257);
    },
    (record) => {
      record['requestedBy'] = '';
    },
    (record) => {
      record['requestedAt'] = -1;
    },
    (record) => {
      record['requestedAt'] = 1.5;
    },
    (record) => {
      record['expiresAt'] = -1;
    },
    (record) => {
      record['expiresAt'] = 1_000;
    },
    (record) => {
      record['quorum'] = 0;
    },
    (record) => {
      record['quorum'] = 6;
    },
    (record) => {
      record['quorum'] = 1.5;
    },
    (record) => {
      record['quorum'] = '1';
    },
    (record) => {
      record['approvers'] = 'bad';
    },
    (record) => {
      record['approvers'] = [];
    },
    (record) => {
      record['approvers'] = ['bob', 'bob'];
    },
    (record) => {
      record['approvers'] = [7];
    },
    (record) => {
      record['reason'] = '';
    },
    (record) => {
      record['reason'] = 'x'.repeat(513);
    },
    (record) => {
      record['reason'] = 7;
    },
    (record) => {
      record['decisionReason'] = '';
    },
    (record) => {
      record['decisionReason'] = 7;
    },
    (record) => {
      record['state'] = 'bad';
    },
    (record) => {
      record['decidedBy'] = '';
    },
    (record) => {
      record['decidedBy'] = 'x'.repeat(257);
    },
    (record) => {
      record['decidedAt'] = -1;
    },
    (record) => {
      record['decidedAt'] = 1.5;
    },
    (record) => {
      record['consumedAt'] = -1;
    },
    (record) => {
      record['consumedAt'] = 1.5;
    },
    (record) => {
      record['approvals'] = 'bad';
    },
    (record) => {
      record['approvals'] = Array.from({ length: MAX_DVS_PULL_APPROVAL_QUORUM + 1 }, () => ({
        actor: 'bob',
        at: 1,
        reason: null,
      }));
    },
    (record) => {
      record['approvals'] = 'bad';
      record['approvals'] = [null];
    },
    (record) => {
      record['approvals'] = [{ actor: '', at: 1, reason: null }];
    },
    (record) => {
      record['approvals'] = [{ actor: 'bob', at: -1, reason: null }];
    },
    (record) => {
      record['approvals'] = [{ actor: 'bob', at: 1, reason: '' }];
    },
    (record) => {
      record['history'] = 'bad';
    },
    (record) => {
      record['history'] = [];
    },
    (record) => {
      record['history'] = Array.from({ length: 9 }, () => ({
        event: 'requested',
        at: 1,
        actor: 'alice',
        reason: null,
      }));
    },
    (record) => {
      record['history'] = [null];
    },
    (record) => {
      record['history'] = [{ event: 'bad', at: 1, actor: 'alice', reason: null }];
    },
    (record) => {
      record['history'] = [{ event: 'requested', at: -1, actor: 'alice', reason: null }];
    },
    (record) => {
      record['history'] = [{ event: 'requested', at: 1, actor: '', reason: null }];
    },
    (record) => {
      record['history'] = [{ event: 'requested', at: 1, actor: 'alice', reason: '' }];
    },
  ];
  for (const mutate of mutations) {
    const mutable = structuredClone(snapshot) as unknown as MutableSnapshot;
    mutate(mutable.approvals[0] as Record<string, unknown>);
    const restored = createDvsPullApprovals({ snapshot: mutable });
    assert.equal(restored.list().total, 0);
    assert.equal(restored.verifyAudit().valid, false);
  }

  const duplicate = structuredClone(snapshot) as unknown as MutableSnapshot;
  duplicate.approvals.push(structuredClone(duplicate.approvals[0]!));
  duplicate.nextSeq = 3;
  assert.equal(createDvsPullApprovals({ snapshot: duplicate }).list().total, 0);
  const nonObjectRecord = structuredClone(snapshot) as unknown as MutableSnapshot;
  nonObjectRecord.approvals[0] = 'bad' as unknown as Record<string, unknown>;
  assert.equal(createDvsPullApprovals({ snapshot: nonObjectRecord }).list().total, 0);
  const nextSeqTooSmall = structuredClone(snapshot) as unknown as MutableSnapshot;
  nextSeqTooSmall.nextSeq = 1;
  assert.equal(createDvsPullApprovals({ snapshot: nextSeqTooSmall }).list().total, 0);
});

test('pull approval snapshots restore records when only the audit chain is malformed', () => {
  const { snapshot } = validSnapshot();
  const auditMutations: ((mutable: MutableSnapshot) => void)[] = [
    (mutable) => {
      mutable.audit.entries = [];
      mutable.audit.anchor = null;
      mutable.audit.intact = false;
    },
    (mutable) => {
      (mutable as unknown as Record<string, unknown>)['audit'] = null;
    },
    (mutable) => {
      mutable.audit.anchor = { seq: 0, hash: hex('a') };
    },
    (mutable) => {
      mutable.audit.anchor = { seq: 1, hash: 'bad' };
    },
    (mutable) => {
      mutable.audit.anchor = 'bad' as unknown as Record<string, unknown>;
    },
    (mutable) => {
      mutable.audit.entries = Array.from(
        { length: 513 },
        () => mutable.audit.entries[0] as Record<string, unknown>,
      );
    },
    (mutable) => {
      mutable.audit.entries[0] = 'bad' as unknown as Record<string, unknown>;
    },
    (mutable) => {
      mutable.audit.entries[0]!['seq'] = 0;
    },
    (mutable) => {
      mutable.audit.entries[0]!['at'] = -1;
    },
    (mutable) => {
      mutable.audit.entries[0]!['approvalId'] = 'bad';
    },
    (mutable) => {
      mutable.audit.entries[0]!['connectorId'] = '';
    },
    (mutable) => {
      mutable.audit.entries[0]!['connectorKind'] = '';
    },
    (mutable) => {
      mutable.audit.entries[0]!['table'] = '';
    },
    (mutable) => {
      mutable.audit.entries[0]!['event'] = 'bad';
    },
    (mutable) => {
      mutable.audit.entries[0]!['state'] = 'bad';
    },
    (mutable) => {
      mutable.audit.entries[0]!['actor'] = '';
    },
    (mutable) => {
      mutable.audit.entries[0]!['reason'] = '';
    },
    (mutable) => {
      mutable.audit.entries[0]!['prev'] = 'bad';
    },
    (mutable) => {
      mutable.audit.entries[0]!['hash'] = 'bad';
    },
  ];
  for (const mutate of auditMutations) {
    const mutable = structuredClone(snapshot) as unknown as MutableSnapshot;
    mutate(mutable);
    const restored = createDvsPullApprovals({ snapshot: mutable, now: () => 1_000 });
    assert.equal(restored.list().total, 1);
    const verification = restored.verifyAudit();
    assert.equal(verification.valid, false);
    assert.equal(verification.reason, 'audit log was missing or malformed in the stored snapshot');
  }

  const validAudit = structuredClone(snapshot) as unknown as MutableSnapshot;
  validAudit.audit.anchor = { seq: 0, hash: hex('a') };
  assert.equal(createDvsPullApprovals({ snapshot: validAudit, now: () => 1_000 }).list().total, 1);
  const tampered = structuredClone(snapshot) as unknown as MutableSnapshot;
  (tampered.audit.entries[1] as MutableAuditEntry).reason = 'tampered';
  const restored = createDvsPullApprovals({ snapshot: tampered, now: () => 1_000 });
  assert.equal(restored.verifyAudit().valid, false);
  assert.equal(restored.verifyAudit().reason, 'digest mismatch');
  const restoredRecord: DvsPullApproval | null = restored.get('dvspull-1');
  assert.equal(restoredRecord?.state, 'approved');
});

test('pull approval snapshots accept a valid trimmed-prefix anchor without retained entries', () => {
  const anchor = { seq: 2, hash: hex('a') };
  const restored = createDvsPullApprovals({
    snapshot: {
      schema: 1,
      nextSeq: 3,
      approvals: [],
      audit: { anchor, entries: [], intact: true },
    },
    now: () => 1_000,
  });
  const audit = restored.audit();
  assert.equal(audit.entries.length, 0);
  assert.deepEqual(audit.anchor, anchor);
  assert.deepEqual(audit.head, anchor);
  assert.equal(audit.matched, 0);
  assert.equal(audit.intact, true);
  assert.equal(restored.verifyAudit().valid, true);
  assert.deepEqual(restored.verifyAudit().head, anchor);
  const next = restored.request(input());
  assert.equal(next.approvalId, 'dvspull-3');
  const after = restored.audit();
  assert.equal(after.entries.length, 1);
  assert.equal(after.entries[0]?.prev, anchor.hash);
  assert.equal(restored.verifyAudit().valid, true);
});
