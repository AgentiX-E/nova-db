import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { NovaError } from '../src/errors.ts';
import {
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_SUBJECT_LENGTH,
  canonicalWorkbenchDownloadQuery,
  formatWorkbenchDownloadApproval,
  isWorkbenchDownloadApprovalId,
  isWorkbenchDownloadApprovalKind,
  isWorkbenchDownloadApprovalPersistedState,
  isWorkbenchDownloadApprovalState,
  parseWorkbenchDownloadApprovalDecision,
  parseWorkbenchDownloadApprovalRecord,
  parseWorkbenchDownloadApprovalRecords,
  resolveWorkbenchDownloadApprovalState,
  workbenchDownloadApprovalFingerprint,
  workbenchDownloadApprovalSubject,
  type WorkbenchDownloadApprovalKind,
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
    state: 'pending',
    decidedBy: null,
    decidedAt: null,
    reason: null,
    consumedAt: null,
    ...overrides,
  };
}

test('kind, state and identifier guards accept the closed sets and reject everything else', () => {
  for (const kind of ['overview-history-export', 'alarm-activity-export', 'transcript-export']) {
    assert.equal(isWorkbenchDownloadApprovalKind(kind), true);
  }
  for (const value of ['download', '', null, 7, {}, ['transcript-export']]) {
    assert.equal(isWorkbenchDownloadApprovalKind(value), false);
  }
  for (const state of ['pending', 'approved', 'rejected', 'consumed', 'expired']) {
    assert.equal(isWorkbenchDownloadApprovalState(state), true);
  }
  assert.equal(isWorkbenchDownloadApprovalState('unknown'), false);
  assert.equal(isWorkbenchDownloadApprovalState(null), false);
  for (const state of ['pending', 'approved', 'rejected', 'consumed']) {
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

test('record parsing accepts every consistent state', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(pendingRecord()), pendingRecord());
  const approved = pendingRecord({
    state: 'approved',
    decidedBy: 'bob@ops',
    decidedAt: 1_500,
    reason: 'audited',
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(approved), approved);
  const rejected = pendingRecord({
    state: 'rejected',
    decidedBy: 'bob@ops',
    decidedAt: 1_500,
    reason: 'too broad',
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(rejected), rejected);
  const consumed = pendingRecord({
    state: 'consumed',
    decidedBy: 'bob@ops',
    decidedAt: 1_500,
    consumedAt: 1_900,
  });
  assert.deepEqual(parseWorkbenchDownloadApprovalRecord(consumed), consumed);
  assert.equal(Object.isFrozen(parseWorkbenchDownloadApprovalRecord(consumed)), true);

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
      },
      /consumedAt must precede expiresAt/,
    ],
    [
      { ...pendingRecord(), state: 'consumed', decidedBy: 'bob@ops', decidedAt: 1_500 },
      /consumedAt is required when consumed/,
    ],
    [
      { ...pendingRecord(), state: 'approved', decidedBy: 'bob@ops', decidedAt: 1_500, consumedAt: 1_600 },
      /consumedAt must be null when approved/,
    ],
    [
      { ...pendingRecord(), state: 'rejected', decidedBy: 'bob@ops', decidedAt: 1_500, consumedAt: 1_600 },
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
  assert.equal(resolveWorkbenchDownloadApprovalState({ state: 'consumed', expiresAt: 2_000 }, 9_999), 'consumed');

  const record = pendingRecord();
  const view = formatWorkbenchDownloadApproval(record, 2_500);
  assert.equal(view.state, 'expired');
  assert.equal(Object.isFrozen(view), true);
  assert.equal(formatWorkbenchDownloadApproval(record, 1_200).state, 'pending');
});
