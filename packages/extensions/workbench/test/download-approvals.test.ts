import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_LIST_LIMIT,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_LIST_LIMIT,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_POLICIES,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_SUBJECT_LENGTH,
  canonicalWorkbenchDownloadQuery,
  filterWorkbenchDownloadApprovals,
  formatWorkbenchDownloadApproval,
  isWorkbenchDownloadApprovalId,
  isWorkbenchDownloadApprovalKind,
  isWorkbenchDownloadApprovalPersistedState,
  isWorkbenchDownloadApprovalState,
  parseWorkbenchDownloadApprovalDecision,
  parseWorkbenchDownloadApprovalListQuery,
  parseWorkbenchDownloadApprovalRecord,
  parseWorkbenchDownloadApprovalRecords,
  parseWorkbenchDownloadApprovalWithdrawal,
  resolveWorkbenchDownloadApprovalState,
  workbenchDownloadApprovalFingerprint,
  workbenchDownloadApprovalPolicyFor,
  workbenchDownloadApprovalSubject,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalDecisionEntry,
  type WorkbenchDownloadApprovalKind,
  type WorkbenchDownloadApprovalPolicy,
  type WorkbenchDownloadApprovalRecord,
} from '../src/download-approvals.ts';

function badInput(fn: () => unknown, pattern: RegExp): void {
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_BAD_INPUT' &&
      error.status === 422 &&
      pattern.test(error.detail ?? ''),
  );
}

function decision(
  overrides: Partial<WorkbenchDownloadApprovalDecisionEntry> = {},
): WorkbenchDownloadApprovalDecisionEntry {
  return {
    actor: 'bob@ops',
    decision: 'approve',
    reason: null,
    at: 1_500,
    ...overrides,
  };
}

function pendingRecord(
  overrides: Partial<WorkbenchDownloadApprovalRecord> = {},
): WorkbenchDownloadApprovalRecord {
  return {
    approvalId: 'dlv-0123456789abcdef',
    kind: 'overview-history-export',
    fingerprint: 'a'.repeat(24),
    subject: 'overview-history-export since=1',
    requestedBy: 'alice@ops',
    requestedAt: 1_000,
    expiresAt: 2_000,
    requiredApprovals: 1,
    state: 'pending',
    decidedBy: null,
    decidedAt: null,
    reason: null,
    decisions: [],
    consumedAt: null,
    ...overrides,
  };
}

function legacyRecord(fields: Record<string, unknown>): Record<string, unknown> {
  const base: Record<string, unknown> = { ...pendingRecord() };
  delete base['requiredApprovals'];
  delete base['decisions'];
  return { ...base, ...fields };
}

test('kind, state and identifier guards accept the closed sets and reject everything else', () => {
  for (const kind of [
    'overview-history-export',
    'alarm-activity-export',
    'transcript-export',
    'download-approval-export',
  ]) {
    assert.equal(isWorkbenchDownloadApprovalKind(kind), true);
  }
  for (const value of ['download', '', null, 7, {}, ['transcript-export']]) {
    assert.equal(isWorkbenchDownloadApprovalKind(value), false);
  }
  for (const state of ['pending', 'approved', 'rejected', 'withdrawn', 'consumed', 'expired']) {
    assert.equal(isWorkbenchDownloadApprovalState(state), true);
  }
  assert.equal(isWorkbenchDownloadApprovalState('unknown'), false);
  assert.equal(isWorkbenchDownloadApprovalState(null), false);
  for (const state of ['pending', 'approved', 'rejected', 'withdrawn', 'consumed']) {
    assert.equal(isWorkbenchDownloadApprovalPersistedState(state), true);
  }
  assert.equal(isWorkbenchDownloadApprovalPersistedState('expired'), false);
  assert.equal(isWorkbenchDownloadApprovalPersistedState(3), false);
  assert.equal(isWorkbenchDownloadApprovalId('dlv-0123456789abcdef'), true);
  for (const value of [
    'dlv-0123456789abcde',
    'dlv-0123456789ABCDEF',
    'dlv-0123456789abcdef0',
    'dv-0123456789abcdef',
    'dlv-0123456789abcdeg',
    null,
    42,
  ]) {
    assert.equal(isWorkbenchDownloadApprovalId(value), false);
  }
});

test('canonical query sorts names and values and keeps duplicates', () => {
  assert.deepEqual(canonicalWorkbenchDownloadQuery(''), []);
  assert.deepEqual(canonicalWorkbenchDownloadQuery('b=2&a=1'), [
    ['a', '1'],
    ['b', '2'],
  ]);
  assert.deepEqual(canonicalWorkbenchDownloadQuery('b=2&a=z&a=a&a=a'), [
    ['a', 'a'],
    ['a', 'a'],
    ['a', 'z'],
    ['b', '2'],
  ]);
  assert.deepEqual(canonicalWorkbenchDownloadQuery(new URLSearchParams('since=5&until=9')), [
    ['since', '5'],
    ['until', '9'],
  ]);
  assert.deepEqual(canonicalWorkbenchDownloadQuery('a=a&a=b'), [
    ['a', 'a'],
    ['a', 'b'],
  ]);
  assert.deepEqual(canonicalWorkbenchDownloadQuery('a=b&a=a'), [
    ['a', 'a'],
    ['a', 'b'],
  ]);
  assert.deepEqual(canonicalWorkbenchDownloadQuery('a=1&a=1&a=0'), [
    ['a', '0'],
    ['a', '1'],
    ['a', '1'],
  ]);
  assert.deepEqual(canonicalWorkbenchDownloadQuery('z=1&a=1&m=1'), [
    ['a', '1'],
    ['m', '1'],
    ['z', '1'],
  ]);
  assert.equal(
    Object.isFrozen(canonicalWorkbenchDownloadQuery('a=1')),
    true,
  );
  assert.equal(Object.isFrozen(canonicalWorkbenchDownloadQuery('a=1')[0]), true);
});

test('fingerprint depends on kind and canonical query only', () => {
  const kind: WorkbenchDownloadApprovalKind = 'transcript-export';
  const digest = createHash('sha256')
    .update(JSON.stringify([kind, [['viewId', 'v1']]]))
    .digest('hex')
    .slice(0, 24);
  assert.equal(workbenchDownloadApprovalFingerprint(kind, 'viewId=v1'), digest);
  assert.equal(workbenchDownloadApprovalFingerprint(kind, 'viewId=v1'), workbenchDownloadApprovalFingerprint(kind, 'viewId=v1'));
  assert.notEqual(
    workbenchDownloadApprovalFingerprint(kind, 'viewId=v1'),
    workbenchDownloadApprovalFingerprint('alarm-activity-export', 'viewId=v1'),
  );
  assert.notEqual(
    workbenchDownloadApprovalFingerprint(kind, 'viewId=v1'),
    workbenchDownloadApprovalFingerprint(kind, 'viewId=v2'),
  );
  assert.equal(
    workbenchDownloadApprovalFingerprint(kind, 'b=2&a=1'),
    workbenchDownloadApprovalFingerprint(kind, 'a=1&b=2'),
  );
  assert.throws(
    () => workbenchDownloadApprovalFingerprint('download' as WorkbenchDownloadApprovalKind, ''),
    RangeError,
  );
});

test('subject names the kind and query, sanitizes and truncates', () => {
  assert.equal(workbenchDownloadApprovalSubject('transcript-export', ''), 'transcript-export');
  assert.equal(
    workbenchDownloadApprovalSubject('transcript-export', 'viewId=v1&tenant=acme'),
    'transcript-export tenant=acme viewId=v1',
  );
  assert.equal(
    workbenchDownloadApprovalSubject('transcript-export', 'viewId=a%00b%C3%A9'),
    'transcript-export viewId=a?b?',
  );
  const long = workbenchDownloadApprovalSubject('transcript-export', `viewId=${'x'.repeat(400)}`);
  assert.equal(long.length, MAX_WORKBENCH_DOWNLOAD_APPROVAL_SUBJECT_LENGTH);
  assert.equal(long.endsWith('...'), true);
  assert.equal(long.startsWith('transcript-export viewId=xxx'), true);
});

test('decision parsing enforces the closed body and the route decision', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalDecision({ decision: 'approve' }), {
    decision: 'approve',
    reason: null,
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalDecision({ decision: 'reject', reason: 'not now' }), {
    decision: 'reject',
    reason: 'not now',
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalDecision({ decision: 'approve', reason: null }), {
    decision: 'approve',
    reason: null,
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalDecision({ decision: 'reject' }, 'reject'), {
    decision: 'reject',
    reason: null,
  });
  assert.equal(Object.isFrozen(parseWorkbenchDownloadApprovalDecision({ decision: 'approve' })), true);

  badInput(() => parseWorkbenchDownloadApprovalDecision(null), /JSON object/);
  badInput(() => parseWorkbenchDownloadApprovalDecision([]), /JSON object/);
  badInput(
    () => parseWorkbenchDownloadApprovalDecision({ decision: 'approve', note: 'x' }),
    /decision\.note is not a supported field/,
  );
  badInput(() => parseWorkbenchDownloadApprovalDecision({}), /must be approve or reject/);
  badInput(() => parseWorkbenchDownloadApprovalDecision({ decision: 'approve' }, 'reject'), /must be reject/);
  badInput(
    () => parseWorkbenchDownloadApprovalDecision({ decision: 'approve', reason: '' }),
    /decision\.reason/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalDecision({ decision: 'approve', reason: 'x'.repeat(201) }),
    /decision\.reason/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalDecision({ decision: 'approve', reason: 'line\nbreak' }),
    /decision\.reason/,
  );
});

test('withdrawal parsing accepts an absent or empty body and a closed optional reason', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalWithdrawal(undefined), { reason: null });
  assert.deepEqual(parseWorkbenchDownloadApprovalWithdrawal({}), { reason: null });
  assert.deepEqual(parseWorkbenchDownloadApprovalWithdrawal({ reason: null }), { reason: null });
  assert.deepEqual(parseWorkbenchDownloadApprovalWithdrawal({ reason: 'no longer needed' }), {
    reason: 'no longer needed',
  });
  assert.equal(Object.isFrozen(parseWorkbenchDownloadApprovalWithdrawal(undefined)), true);
  assert.equal(
    Object.isFrozen(parseWorkbenchDownloadApprovalWithdrawal({ reason: 'changed my mind' })),
    true,
  );

  const cases: Array<[unknown, RegExp]> = [
    [null, /withdrawal body must be a JSON object/],
    [[], /withdrawal body must be a JSON object/],
    ['withdraw', /withdrawal body must be a JSON object/],
    [42, /withdrawal body must be a JSON object/],
    [{ note: 'x' }, /withdrawal\.note is not a supported field/],
    [{ reason: '' }, /withdrawal\.reason/],
    [{ reason: 'x'.repeat(201) }, /withdrawal\.reason/],
    [{ reason: 'line\nbreak' }, /withdrawal\.reason/],
    [{ reason: 5 }, /withdrawal\.reason/],
  ];
  for (const [value, pattern] of cases) {
    badInput(() => parseWorkbenchDownloadApprovalWithdrawal(value), pattern);
  }
});

test('record parsing accepts every consistent state', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(pendingRecord()), pendingRecord());
  const approved = pendingRecord({
    state: 'approved',
    decidedBy: 'bob@ops',
    decidedAt: 1_500,
    reason: 'audited',
    decisions: [decision({ reason: 'audited' })],
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(approved), approved);
  const rejected = pendingRecord({
    state: 'rejected',
    decidedBy: 'bob@ops',
    decidedAt: 1_500,
    reason: 'too broad',
    decisions: [decision({ decision: 'reject', reason: 'too broad' })],
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(rejected), rejected);
  const consumed = pendingRecord({
    state: 'consumed',
    decidedBy: 'bob@ops',
    decidedAt: 1_500,
    consumedAt: 1_900,
    decisions: [decision()],
  });
  const parsedConsumed = parseWorkbenchDownloadApprovalRecord(consumed);
  assert.deepEqual(parsedConsumed, consumed);
  assert.equal(Object.isFrozen(parsedConsumed), true);
  assert.equal(Object.isFrozen(parsedConsumed.decisions), true);
  assert.equal(Object.isFrozen(parsedConsumed.decisions[0]), true);
  const withdrawnBare = pendingRecord({
    state: 'withdrawn',
    decidedBy: 'alice@ops',
    decidedAt: 1_200,
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(withdrawnBare), withdrawnBare);
  const withdrawnPartial = pendingRecord({
    requiredApprovals: 2,
    state: 'withdrawn',
    decidedBy: 'alice@ops',
    decidedAt: 1_700,
    reason: 'no longer needed',
    decisions: [decision({ reason: 'first look' })],
  });
  const parsedWithdrawn = parseWorkbenchDownloadApprovalRecord(withdrawnPartial);
  assert.deepEqual(parsedWithdrawn, withdrawnPartial);
  assert.equal(Object.isFrozen(parsedWithdrawn), true);
  assert.equal(Object.isFrozen(parsedWithdrawn.decisions), true);

  const cases: Array<[unknown, RegExp]> = [
    [[], /approval must be a JSON object/],
    [{ ...pendingRecord(), extra: 1 }, /approval\.extra is not a supported field/],
    [{ ...pendingRecord(), approvalId: 'dlv-x' }, /approval\.approvalId/],
    [{ ...pendingRecord(), kind: 'download' }, /approval\.kind/],
    [{ ...pendingRecord(), fingerprint: 'A'.repeat(24) }, /approval\.fingerprint/],
    [{ ...pendingRecord(), fingerprint: 'a'.repeat(23) }, /approval\.fingerprint/],
    [{ ...pendingRecord(), subject: '' }, /approval\.subject/],
    [{ ...pendingRecord(), subject: 'x'.repeat(161) }, /approval\.subject/],
    [{ ...pendingRecord(), subject: 'bad\u0001subject' }, /approval\.subject/],
    [{ ...pendingRecord(), requestedBy: '' }, /approval\.requestedBy/],
    [{ ...pendingRecord(), requestedBy: 'a'.repeat(129) }, /approval\.requestedBy/],
    [{ ...pendingRecord(), requestedAt: -1 }, /approval\.requestedAt/],
    [{ ...pendingRecord(), requestedAt: 1.5 }, /approval\.requestedAt/],
    [{ ...pendingRecord(), requestedAt: '1000' }, /approval\.requestedAt/],
    [{ ...pendingRecord(), expiresAt: 1_000 }, /approval\.expiresAt/],
    [{ ...pendingRecord(), expiresAt: 999 }, /approval\.expiresAt/],
    [{ ...pendingRecord(), state: 'expired' }, /approval\.state/],
    [{ ...pendingRecord(), state: 'open' }, /approval\.state/],
    [{ ...pendingRecord(), decidedBy: '' }, /approval\.decidedBy/],
    [{ ...pendingRecord(), decidedBy: 'bob\nops' }, /approval\.decidedBy/],
    [{ ...pendingRecord(), decidedAt: -5 }, /approval\.decidedAt/],
    [{ ...pendingRecord(), decidedAt: 'now' }, /approval\.decidedAt/],
    [{ ...pendingRecord(), reason: '' }, /approval\.reason/],
    [{ ...pendingRecord(), reason: 'r'.repeat(201) }, /approval\.reason/],
    [{ ...pendingRecord(), consumedAt: -1 }, /approval\.consumedAt/],
    [{ ...pendingRecord(), consumedAt: 1 }, /must not record a decision while pending/],
    [{ ...pendingRecord(), decidedBy: 'bob@ops' }, /must not record a decision while pending/],
    [{ ...pendingRecord(), decidedAt: 1_100 }, /must not record a decision while pending/],
    [{ ...pendingRecord(), reason: 'why' }, /must not record a decision while pending/],
    [{ ...pendingRecord(), state: 'approved' }, /must record the decider/],
    [{ ...pendingRecord(), state: 'approved', decidedBy: 'bob@ops' }, /must record the decider/],
    [{ ...pendingRecord(), state: 'approved', decidedAt: 1_500 }, /must record the decider/],
    [
      { ...pendingRecord(), state: 'approved', decidedBy: 'bob@ops', decidedAt: 999 },
      /decidedAt must fall inside the approval lifetime/,
    ],
    [
      { ...pendingRecord(), state: 'approved', decidedBy: 'bob@ops', decidedAt: 2_000 },
      /decidedAt must fall inside the approval lifetime/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'consumed',
        decidedBy: 'bob@ops',
        decidedAt: 1_500,
        consumedAt: 1_400,
        decisions: [decision()],
      },
      /consumedAt must not precede decidedAt/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'consumed',
        decidedBy: 'bob@ops',
        decidedAt: 1_500,
        consumedAt: 2_000,
        decisions: [decision()],
      },
      /consumedAt must precede expiresAt/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'consumed',
        decidedBy: 'bob@ops',
        decidedAt: 1_500,
        decisions: [decision()],
      },
      /consumedAt is required when consumed/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'approved',
        decidedBy: 'bob@ops',
        decidedAt: 1_500,
        consumedAt: 1_600,
        decisions: [decision()],
      },
      /consumedAt must be null when approved/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'rejected',
        decidedBy: 'bob@ops',
        decidedAt: 1_500,
        consumedAt: 1_600,
        decisions: [decision({ decision: 'reject' })],
      },
      /consumedAt must be null when rejected/,
    ],
  ];
  for (const [value, pattern] of cases) {
    badInput(() => parseWorkbenchDownloadApprovalRecord(value), pattern);
  }
  assert.throws(
    () => parseWorkbenchDownloadApprovalRecord([], 'approvals[2]'),
    (error: unknown) =>
      error instanceof NovaError && /approvals\[2\] must be a JSON object/.test(error.detail ?? ''),
  );
});

test('record parsing enforces quorum decisions, ordering and the final decision', () => {
  const partial = pendingRecord({
    requiredApprovals: 2,
    decisions: [decision({ reason: 'first look' })],
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(partial), partial);
  const approved = pendingRecord({
    requiredApprovals: 2,
    state: 'approved',
    decidedBy: 'carol@ops',
    decidedAt: 1_600,
    reason: 'second approval',
    decisions: [
      decision({ reason: 'first look' }),
      decision({ actor: 'carol@ops', at: 1_600, reason: 'second approval' }),
    ],
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(approved), approved);
  const rejectedAfterApproval = pendingRecord({
    requiredApprovals: 2,
    state: 'rejected',
    decidedBy: 'carol@ops',
    decidedAt: 1_600,
    reason: null,
    decisions: [decision({ reason: 'first look' }), decision({ actor: 'carol@ops', decision: 'reject', at: 1_600 })],
  });
  assert.deepEqual(
    parseWorkbenchDownloadApprovalRecord(rejectedAfterApproval),
    rejectedAfterApproval,
  );

  const missingDecisions = { ...pendingRecord() };
  delete (missingDecisions as Record<string, unknown>)['decisions'];
  const missingQuorum = { ...pendingRecord() };
  delete (missingQuorum as Record<string, unknown>)['requiredApprovals'];
  const cases: Array<[unknown, RegExp]> = [
    [missingDecisions, /must carry both requiredApprovals and decisions or neither/],
    [missingQuorum, /must carry both requiredApprovals and decisions or neither/],
    [{ ...pendingRecord(), requiredApprovals: 0 }, /approval\.requiredApprovals/],
    [{ ...pendingRecord(), requiredApprovals: 6 }, /approval\.requiredApprovals/],
    [{ ...pendingRecord(), requiredApprovals: 1.5 }, /approval\.requiredApprovals/],
    [{ ...pendingRecord(), requiredApprovals: '2' }, /approval\.requiredApprovals/],
    [{ ...pendingRecord(), decisions: 'none' }, /approval\.decisions must be an array/],
    [
      { ...pendingRecord(), requiredApprovals: 1, state: 'approved', decidedBy: 'bob@ops', decidedAt: 1_500, decisions: [decision(), decision({ actor: 'carol@ops', at: 1_600 })] },
      /approval\.decisions must hold at most 1 entries/,
    ],
    [{ ...pendingRecord(), requiredApprovals: 2, decisions: [null] }, /approval\.decisions\[0\] must be a JSON object/],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [{ ...decision(), note: 'x' }] },
      /approval\.decisions\[0\]\.note is not a supported field/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ actor: '' })] },
      /approval\.decisions\[0\]\.actor/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ actor: 'bad\nactor' })] },
      /approval\.decisions\[0\]\.actor/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ decision: 'maybe' as 'approve' })] },
      /approval\.decisions\[0\]\.decision must be approve or reject/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ reason: '' })] },
      /approval\.decisions\[0\]\.reason/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ reason: 'r'.repeat(201) })] },
      /approval\.decisions\[0\]\.reason/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [{ actor: 'bob@ops', decision: 'approve', at: 1_500 }] },
      /approval\.decisions\[0\]\.reason/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ at: -1 })] },
      /approval\.decisions\[0\]\.at must be a non-negative safe integer/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ at: 'soon' as unknown as number })] },
      /approval\.decisions\[0\]\.at must be a non-negative safe integer/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ at: 999 })] },
      /approval\.decisions\[0\]\.at must fall inside the approval lifetime/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ at: 2_000 })] },
      /approval\.decisions\[0\]\.at must fall inside the approval lifetime/,
    ],
    [
      {
        ...pendingRecord(),
        requiredApprovals: 3,
        decisions: [decision({ at: 1_600 }), decision({ actor: 'carol@ops', at: 1_500 })],
      },
      /approval\.decisions\[1\]\.at must not precede the previous decision/,
    ],
    [
      {
        ...pendingRecord(),
        requiredApprovals: 3,
        decisions: [decision({ at: 1_500 }), decision({ at: 1_600 })],
      },
      /approval\.decisions\[1\]\.actor duplicates an earlier approver/,
    ],
    [
      { ...pendingRecord(), requiredApprovals: 2, decisions: [decision({ decision: 'reject' })] },
      /approval\.decisions must not contain a rejection while pending/,
    ],
    [{ ...pendingRecord(), decisions: [decision()] }, /approval\.decisions reached 1 approvals while pending/],
    [
      { ...pendingRecord(), state: 'approved', decidedBy: 'bob@ops', decidedAt: 1_500 },
      /approval\.decisions must record at least one decision when approved/,
    ],
    [
      { ...pendingRecord(), state: 'rejected', decidedBy: 'bob@ops', decidedAt: 1_500, decisions: [decision()] },
      /approval\.decisions must end with a rejection when rejected/,
    ],
    [
      {
        ...pendingRecord(),
        requiredApprovals: 2,
        state: 'rejected',
        decidedBy: 'carol@ops',
        decidedAt: 1_600,
        decisions: [
          decision({ decision: 'reject', at: 1_500 }),
          decision({ actor: 'carol@ops', decision: 'reject', at: 1_600 }),
        ],
      },
      /approval\.decisions must not record decisions after a rejection/,
    ],
    [
      {
        ...pendingRecord(),
        requiredApprovals: 2,
        state: 'approved',
        decidedBy: 'carol@ops',
        decidedAt: 1_600,
        decisions: [decision(), decision({ actor: 'carol@ops', decision: 'reject', at: 1_600 })],
      },
      /approval\.decisions must record only approvals when approved/,
    ],
    [
      {
        ...pendingRecord(),
        requiredApprovals: 2,
        state: 'approved',
        decidedBy: 'bob@ops',
        decidedAt: 1_500,
        decisions: [decision()],
      },
      /approval\.decisions must record 2 approvals when approved/,
    ],
    [
      {
        ...pendingRecord(),
        requiredApprovals: 2,
        state: 'consumed',
        decidedBy: 'bob@ops',
        decidedAt: 1_500,
        consumedAt: 1_600,
        decisions: [decision()],
      },
      /approval\.decisions must record 2 approvals when consumed/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'approved',
        decidedBy: 'carol@ops',
        decidedAt: 1_500,
        decisions: [decision()],
      },
      /approval\.decidedBy must match the last decision/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'approved',
        decidedBy: 'bob@ops',
        decidedAt: 1_600,
        decisions: [decision()],
      },
      /approval\.decidedAt must match the last decision/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'approved',
        decidedBy: 'bob@ops',
        decidedAt: 1_500,
        reason: 'other',
        decisions: [decision()],
      },
      /approval\.reason must match the last decision/,
    ],
    [
      { ...pendingRecord(), state: 'withdrawn' },
      /approval must record the withdrawer and withdrawal time when withdrawn/,
    ],
    [
      { ...pendingRecord(), state: 'withdrawn', decidedBy: 'alice@ops' },
      /approval must record the withdrawer and withdrawal time when withdrawn/,
    ],
    [
      { ...pendingRecord(), state: 'withdrawn', decidedBy: 'bob@ops', decidedAt: 1_700, reason: 'gone' },
      /approval\.decidedBy must name the requester when withdrawn/,
    ],
    [
      { ...pendingRecord(), state: 'withdrawn', decidedBy: 'alice@ops', decidedAt: 999 },
      /approval\.decidedAt must fall inside the approval lifetime/,
    ],
    [
      { ...pendingRecord(), state: 'withdrawn', decidedBy: 'alice@ops', decidedAt: 2_000 },
      /approval\.decidedAt must fall inside the approval lifetime/,
    ],
    [
      {
        ...pendingRecord(),
        requiredApprovals: 2,
        state: 'withdrawn',
        decidedBy: 'alice@ops',
        decidedAt: 1_400,
        decisions: [decision({ at: 1_500 })],
      },
      /approval\.decidedAt must not precede the last decision/,
    ],
    [
      {
        ...pendingRecord(),
        requiredApprovals: 2,
        state: 'withdrawn',
        decidedBy: 'alice@ops',
        decidedAt: 1_600,
        decisions: [decision({ decision: 'reject', at: 1_500 })],
      },
      /approval\.decisions must not contain a rejection when withdrawn/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'withdrawn',
        decidedBy: 'alice@ops',
        decidedAt: 1_600,
        decisions: [decision({ at: 1_500 })],
      },
      /approval\.decisions reached 1 approvals while withdrawn/,
    ],
    [
      {
        ...pendingRecord(),
        state: 'withdrawn',
        decidedBy: 'alice@ops',
        decidedAt: 1_700,
        consumedAt: 1_800,
      },
      /approval\.consumedAt must be null when withdrawn/,
    ],
  ];
  for (const [value, pattern] of cases) {
    badInput(() => parseWorkbenchDownloadApprovalRecord(value), pattern);
  }
});

test('schema 1 records without quorum fields normalize to one approver', () => {
  const legacyPending = legacyRecord({});
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(legacyPending), pendingRecord());
  const legacyApproved = legacyRecord({
    state: 'approved',
    decidedBy: 'bob@ops',
    decidedAt: 1_500,
    reason: 'audited',
  });
  assert.deepEqual(
    parseWorkbenchDownloadApprovalRecord(legacyApproved),
    pendingRecord({
      state: 'approved',
      decidedBy: 'bob@ops',
      decidedAt: 1_500,
      reason: 'audited',
      decisions: [decision({ reason: 'audited' })],
    }),
  );
  const legacyRejected = legacyRecord({
    state: 'rejected',
    decidedBy: 'bob@ops',
    decidedAt: 1_500,
    reason: 'too broad',
  });
  assert.deepEqual(
    parseWorkbenchDownloadApprovalRecord(legacyRejected),
    pendingRecord({
      state: 'rejected',
      decidedBy: 'bob@ops',
      decidedAt: 1_500,
      reason: 'too broad',
      decisions: [decision({ decision: 'reject', reason: 'too broad' })],
    }),
  );
  const legacyConsumed = legacyRecord({
    state: 'consumed',
    decidedBy: 'bob@ops',
    decidedAt: 1_500,
    consumedAt: 1_900,
  });
  assert.deepEqual(
    parseWorkbenchDownloadApprovalRecord(legacyConsumed),
    pendingRecord({
      state: 'consumed',
      decidedBy: 'bob@ops',
      decidedAt: 1_500,
      consumedAt: 1_900,
      decisions: [decision()],
    }),
  );
  badInput(
    () => parseWorkbenchDownloadApprovalRecord(legacyRecord({ state: 'approved' })),
    /approval must record the decider and decision time when approved/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalRecord(legacyRecord({ decidedBy: 'bob@ops' })),
    /approval must not record a decision while pending/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalRecord(
        legacyRecord({ state: 'withdrawn', decidedBy: 'alice@ops', decidedAt: 1_700 }),
      ),
    /approval must carry requiredApprovals and decisions when withdrawn/,
  );
});

test('approval list queries validate closed filters and page matching approvals', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalListQuery({}), {
    state: null,
    kind: null,
    requestedBy: null,
    limit: DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_LIST_LIMIT,
    offset: 0,
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalListQuery({ state: null, kind: null, requestedBy: null }), {
    state: null,
    kind: null,
    requestedBy: null,
    limit: 50,
    offset: 0,
  });
  assert.deepEqual(
    parseWorkbenchDownloadApprovalListQuery({
      state: 'expired',
      kind: 'transcript-export',
      requestedBy: 'alice@ops',
      limit: '10',
      offset: 5,
    }),
  {
    state: 'expired',
    kind: 'transcript-export',
    requestedBy: 'alice@ops',
    limit: 10,
    offset: 5,
  });
  assert.equal(
    parseWorkbenchDownloadApprovalListQuery({
      limit: MAX_WORKBENCH_DOWNLOAD_APPROVAL_LIST_LIMIT,
      offset: 0,
    }).limit,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_LIST_LIMIT,
  );
  assert.equal(Object.isFrozen(parseWorkbenchDownloadApprovalListQuery({})), true);

  const badQueries: Array<[unknown, RegExp]> = [
    [null, /query must be a JSON object/],
    [[], /query must be a JSON object/],
    [{ page: '1' }, /query\.page is not a supported filter/],
    [{ state: 'open' }, /query\.state must be one of/],
    [{ state: '' }, /query\.state must be one of/],
    [{ kind: 'download' }, /query\.kind must be one of/],
    [{ requestedBy: '' }, /query\.requestedBy/],
    [{ requestedBy: 'a'.repeat(129) }, /query\.requestedBy/],
    [{ requestedBy: 'bad\nactor' }, /query\.requestedBy/],
    [{ limit: 0 }, /query\.limit must be an integer between 1 and 200/],
    [{ limit: 201 }, /query\.limit must be an integer between 1 and 200/],
    [{ limit: 1.5 }, /query\.limit must be an integer between 1 and 200/],
    [{ limit: 'many' }, /query\.limit must be an integer between 1 and 200/],
    [{ offset: -1 }, /query\.offset must be an integer between 0/],
    [{ offset: 'one' }, /query\.offset must be an integer between 0/],
    [{ offset: Number.MAX_SAFE_INTEGER + 1 }, /query\.offset must be an integer between 0/],
  ];
  for (const [value, pattern] of badQueries) {
    badInput(() => parseWorkbenchDownloadApprovalListQuery(value as never), pattern);
  }

  const approvals: WorkbenchDownloadApproval[] = [
    { ...pendingRecord({ approvalId: 'dlv-0000000000000003', state: 'approved', decidedBy: 'bob@ops', decidedAt: 1_500, decisions: [decision()] }), state: 'approved' },
    { ...pendingRecord({ approvalId: 'dlv-0000000000000002', kind: 'transcript-export', requestedBy: 'bob@ops' }), state: 'pending' },
    { ...pendingRecord({ approvalId: 'dlv-0000000000000001' }), state: 'pending' },
  ];
  const defaults = parseWorkbenchDownloadApprovalListQuery({});
  const all = filterWorkbenchDownloadApprovals(approvals, defaults);
  assert.equal(all.total, 3);
  assert.equal(all.approvals.length, 3);
  assert.equal(all.limit, 50);
  assert.equal(all.offset, 0);
  assert.equal(Object.isFrozen(all), true);
  assert.equal(Object.isFrozen(all.approvals), true);

  const pending = filterWorkbenchDownloadApprovals(
    approvals,
    parseWorkbenchDownloadApprovalListQuery({ state: 'pending' }),
  );
  assert.equal(pending.total, 2);
  assert.deepEqual(pending.approvals.map((entry) => entry.approvalId), [
    'dlv-0000000000000002',
    'dlv-0000000000000001',
  ]);

  const transcript = filterWorkbenchDownloadApprovals(
    approvals,
    parseWorkbenchDownloadApprovalListQuery({ kind: 'transcript-export' }),
  );
  assert.equal(transcript.total, 1);
  assert.equal(transcript.approvals[0]?.approvalId, 'dlv-0000000000000002');

  const requestedByBob = filterWorkbenchDownloadApprovals(
    approvals,
    parseWorkbenchDownloadApprovalListQuery({ requestedBy: 'bob@ops' }),
  );
  assert.equal(requestedByBob.total, 1);
  assert.equal(requestedByBob.approvals[0]?.approvalId, 'dlv-0000000000000002');

  const combined = filterWorkbenchDownloadApprovals(
    approvals,
    parseWorkbenchDownloadApprovalListQuery({ state: 'pending', kind: 'overview-history-export' }),
  );
  assert.equal(combined.total, 1);
  assert.equal(combined.approvals[0]?.approvalId, 'dlv-0000000000000001');

  const windowed = filterWorkbenchDownloadApprovals(
    approvals,
    parseWorkbenchDownloadApprovalListQuery({ limit: 1, offset: 1 }),
  );
  assert.equal(windowed.total, 3);
  assert.deepEqual(windowed.approvals.map((entry) => entry.approvalId), [
    'dlv-0000000000000002',
  ]);

  const beyond = filterWorkbenchDownloadApprovals(
    approvals,
    parseWorkbenchDownloadApprovalListQuery({ limit: 1, offset: 9 }),
  );
  assert.equal(beyond.total, 3);
  assert.deepEqual(beyond.approvals, []);
});

test('record list parsing bounds the table and rejects duplicate identifiers', () => {
  const single = pendingRecord();
  assert.deepEqual(parseWorkbenchDownloadApprovalRecords([single]), [single]);
  assert.equal(Object.isFrozen(parseWorkbenchDownloadApprovalRecords([])), true);
  badInput(() => parseWorkbenchDownloadApprovalRecords(null), /approvals must be an array/);
  badInput(
    () => parseWorkbenchDownloadApprovalRecords([single, single]),
    /duplicates an earlier approval/,
  );
  const tooMany = Array.from({ length: MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS + 1 }, () => single);
  badInput(
    () => parseWorkbenchDownloadApprovalRecords(tooMany),
    /at most 500 approvals are supported/,
  );
});

test('state projection expires pending and approved approvals only', () => {
  assert.equal(resolveWorkbenchDownloadApprovalState({ state: 'pending', expiresAt: 2_000 }, 1_999), 'pending');
  assert.equal(resolveWorkbenchDownloadApprovalState({ state: 'pending', expiresAt: 2_000 }, 2_000), 'expired');
  assert.equal(resolveWorkbenchDownloadApprovalState({ state: 'approved', expiresAt: 2_000 }, 1_999), 'approved');
  assert.equal(resolveWorkbenchDownloadApprovalState({ state: 'approved', expiresAt: 2_000 }, 2_001), 'expired');
  assert.equal(resolveWorkbenchDownloadApprovalState({ state: 'rejected', expiresAt: 2_000 }, 9_999), 'rejected');
  assert.equal(resolveWorkbenchDownloadApprovalState({ state: 'withdrawn', expiresAt: 2_000 }, 9_999), 'withdrawn');
  assert.equal(resolveWorkbenchDownloadApprovalState({ state: 'consumed', expiresAt: 2_000 }, 9_999), 'consumed');

  const record = pendingRecord();
  const view = formatWorkbenchDownloadApproval(record, 2_500);
  assert.equal(view.state, 'expired');
  assert.equal(Object.isFrozen(view), true);
  assert.equal(formatWorkbenchDownloadApproval(record, 1_200).state, 'pending');
});

test('per-kind policies are selected by exact kind with node defaults as fallback', () => {
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_POLICIES, 4);
  const overview: WorkbenchDownloadApprovalPolicy = Object.freeze({
    kind: 'overview-history-export',
    ttlMs: 5_000,
    requiredApprovals: 2,
    allowSelfApproval: false,
    approverRoles: Object.freeze(['data-approver']),
  });
  const transcript: WorkbenchDownloadApprovalPolicy = Object.freeze({
    kind: 'transcript-export',
    ttlMs: 60_000,
    requiredApprovals: 1,
    allowSelfApproval: true,
    approverRoles: Object.freeze([]),
  });
  const policies: readonly WorkbenchDownloadApprovalPolicy[] = Object.freeze([overview, transcript]);
  assert.equal(workbenchDownloadApprovalPolicyFor(policies, 'overview-history-export'), overview);
  assert.equal(workbenchDownloadApprovalPolicyFor(policies, 'transcript-export'), transcript);
  assert.equal(workbenchDownloadApprovalPolicyFor(policies, 'alarm-activity-export'), null);
  assert.equal(workbenchDownloadApprovalPolicyFor(policies, 'download-approval-export'), null);
  assert.equal(workbenchDownloadApprovalPolicyFor([], 'overview-history-export'), null);
  assert.equal(Object.isFrozen(policies), true);
});
