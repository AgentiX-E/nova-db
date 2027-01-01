import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_KINDS,
  workbenchDownloadApprovalFingerprint,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalKind,
} from '../src/download-approvals.ts';
import {
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_LIMIT,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_LIMIT,
  WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_ACTIONS,
  WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_CONTENT_TYPE,
  WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_PREFIX,
  WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_SCHEMA,
  buildWorkbenchDownloadApprovalLedger,
  buildWorkbenchDownloadApprovalLedgerExport,
  filterWorkbenchDownloadApprovalLedger,
  isWorkbenchDownloadApprovalLedgerAction,
  parseWorkbenchDownloadApprovalLedgerFilters,
  parseWorkbenchDownloadApprovalLedgerQuery,
  selectWorkbenchDownloadApprovalLedger,
  workbenchDownloadApprovalLedgerExportFilename,
  type WorkbenchDownloadApprovalLedgerEntry,
  type WorkbenchDownloadApprovalLedgerQueryInput,
} from '../src/download-approval-ledger.ts';

function approval(
  approvalId: string,
  overrides: Partial<WorkbenchDownloadApproval> = {},
): WorkbenchDownloadApproval {
  const kind: WorkbenchDownloadApprovalKind = overrides.kind ?? 'overview-history-export';
  return {
    approvalId,
    kind,
    fingerprint: workbenchDownloadApprovalFingerprint(kind, ''),
    subject: kind,
    requestedBy: 'alice@ops',
    requestedAt: 1_000,
    expiresAt: 61_000,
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

function badInput(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    assert.equal(error.code, 'E_VIEW_BAD_INPUT');
    assert.equal(error.status, 422);
    assert.match(error.detail ?? '', pattern);
    return true;
  });
}

function entry(overrides: Partial<WorkbenchDownloadApprovalLedgerEntry>): WorkbenchDownloadApprovalLedgerEntry {
  return {
    sequence: 1,
    at: 1_000,
    action: 'requested',
    actor: 'alice@ops',
    approvalId: 'dlv-0000000000000001',
    kind: 'overview-history-export',
    subject: 'overview-history-export',
    reason: null,
    requiredApprovals: 1,
    ...overrides,
  };
}

test('ledger derivation orders requests and decisions chronologically', () => {
  assert.deepEqual(WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_ACTIONS, [
    'requested',
    'approved',
    'rejected',
    'withdrawn',
  ]);
  assert.equal(isWorkbenchDownloadApprovalLedgerAction('requested'), true);
  assert.equal(isWorkbenchDownloadApprovalLedgerAction('approved'), true);
  assert.equal(isWorkbenchDownloadApprovalLedgerAction('rejected'), true);
  assert.equal(isWorkbenchDownloadApprovalLedgerAction('withdrawn'), true);
  for (const value of ['consumed', '', null, 7, {}]) {
    assert.equal(isWorkbenchDownloadApprovalLedgerAction(value), false);
  }

  const quorum = approval('dlv-0000000000000002', {
    kind: 'transcript-export',
    subject: 'transcript-export viewId=v1',
    requestedAt: 1_200,
    requiredApprovals: 2,
    state: 'approved',
    decidedBy: 'carol@ops',
    decidedAt: 1_800,
    reason: 'second look',
    decisions: [
      { actor: 'bob@ops', decision: 'approve', reason: 'first look', at: 1_500 },
      { actor: 'carol@ops', decision: 'approve', reason: 'second look', at: 1_800 },
    ],
  });
  const rejected = approval('dlv-0000000000000001', {
    kind: 'alarm-activity-export',
    subject: 'alarm-activity-export',
    requestedAt: 1_000,
    state: 'rejected',
    decidedBy: 'dave@ops',
    decidedAt: 1_400,
    reason: 'too broad',
    decisions: [{ actor: 'dave@ops', decision: 'reject', reason: 'too broad', at: 1_400 }],
  });
  const pending = approval('dlv-0000000000000003', {
    kind: 'download-approval-export',
    subject: 'download-approval-export action=approved',
    requestedAt: 2_000,
    requiredApprovals: 3,
  });

  const ledger = buildWorkbenchDownloadApprovalLedger([quorum, rejected, pending]);
  assert.equal(Object.isFrozen(ledger), true);
  assert.equal(Object.isFrozen(ledger[0]), true);
  assert.deepEqual(ledger, [
    {
      sequence: 1,
      at: 1_000,
      action: 'requested',
      actor: 'alice@ops',
      approvalId: 'dlv-0000000000000001',
      kind: 'alarm-activity-export',
      subject: 'alarm-activity-export',
      reason: null,
      requiredApprovals: 1,
    },
    {
      sequence: 2,
      at: 1_200,
      action: 'requested',
      actor: 'alice@ops',
      approvalId: 'dlv-0000000000000002',
      kind: 'transcript-export',
      subject: 'transcript-export viewId=v1',
      reason: null,
      requiredApprovals: 2,
    },
    {
      sequence: 3,
      at: 1_400,
      action: 'rejected',
      actor: 'dave@ops',
      approvalId: 'dlv-0000000000000001',
      kind: 'alarm-activity-export',
      subject: 'alarm-activity-export',
      reason: 'too broad',
      requiredApprovals: 1,
    },
    {
      sequence: 4,
      at: 1_500,
      action: 'approved',
      actor: 'bob@ops',
      approvalId: 'dlv-0000000000000002',
      kind: 'transcript-export',
      subject: 'transcript-export viewId=v1',
      reason: 'first look',
      requiredApprovals: 2,
    },
    {
      sequence: 5,
      at: 1_800,
      action: 'approved',
      actor: 'carol@ops',
      approvalId: 'dlv-0000000000000002',
      kind: 'transcript-export',
      subject: 'transcript-export viewId=v1',
      reason: 'second look',
      requiredApprovals: 2,
    },
    {
      sequence: 6,
      at: 2_000,
      action: 'requested',
      actor: 'alice@ops',
      approvalId: 'dlv-0000000000000003',
      kind: 'download-approval-export',
      subject: 'download-approval-export action=approved',
      reason: null,
      requiredApprovals: 3,
    },
  ]);

  // Shuffling the retained records yields the identical ledger.
  const shuffled = buildWorkbenchDownloadApprovalLedger([pending, quorum, rejected]);
  assert.deepEqual(shuffled, ledger);
  assert.deepEqual(buildWorkbenchDownloadApprovalLedger([]), []);
});

test('ledger derivation breaks timestamp ties deterministically', () => {
  const status = approval('dlv-0000000000000002', {
    requestedAt: 1_000,
    state: 'approved',
    decidedBy: 'bob@ops',
    decidedAt: 1_000,
    decisions: [{ actor: 'bob@ops', decision: 'approve', reason: null, at: 1_000 }],
  });
  const earlier = approval('dlv-0000000000000001', {
    requestedAt: 1_000,
    requiredApprovals: 2,
    state: 'rejected',
    decidedBy: 'carol@ops',
    decidedAt: 1_000,
    reason: 'last',
    decisions: [
      { actor: 'alice@ops', decision: 'approve', reason: null, at: 1_000 },
      { actor: 'carol@ops', decision: 'approve', reason: null, at: 1_000 },
    ],
  });
  const ledger = buildWorkbenchDownloadApprovalLedger([status, earlier]);
  assert.deepEqual(
    ledger.map((item) => [item.sequence, item.approvalId, item.action, item.actor]),
    [
      [1, 'dlv-0000000000000001', 'requested', 'alice@ops'],
      [2, 'dlv-0000000000000001', 'approved', 'alice@ops'],
      [3, 'dlv-0000000000000001', 'approved', 'carol@ops'],
      [4, 'dlv-0000000000000002', 'requested', 'alice@ops'],
      [5, 'dlv-0000000000000002', 'approved', 'bob@ops'],
    ],
  );
  assert.deepEqual(buildWorkbenchDownloadApprovalLedger([earlier, status]), ledger);
  // A rejection recorded at the same millisecond as a request still follows it.
  const rejected = buildWorkbenchDownloadApprovalLedger([
    approval('dlv-0000000000000003', {
      requestedAt: 500,
      state: 'rejected',
      decidedBy: 'bob@ops',
      decidedAt: 500,
      reason: 'no',
      decisions: [{ actor: 'bob@ops', decision: 'reject', reason: 'no', at: 500 }],
    }),
  ]);
  assert.deepEqual(
    rejected.map((item) => [item.action, item.reason]),
    [
      ['requested', null],
      ['rejected', 'no'],
    ],
  );
});

test('ledger derivation records a withdrawal after the approvals it collected', () => {
  const withdrawn = approval('dlv-0000000000000004', {
    kind: 'download-approval-export',
    subject: 'download-approval-export action=approved',
    requestedAt: 1_000,
    requiredApprovals: 2,
    state: 'withdrawn',
    decidedBy: 'alice@ops',
    decidedAt: 1_700,
    reason: 'no longer needed',
    decisions: [{ actor: 'bob@ops', decision: 'approve', reason: 'first look', at: 1_500 }],
  });
  const bare = approval('dlv-0000000000000005', {
    requestedAt: 1_200,
    state: 'withdrawn',
    decidedBy: 'alice@ops',
    decidedAt: 1_300,
  });
  assert.deepEqual(
    buildWorkbenchDownloadApprovalLedger([withdrawn, bare]).map((item) => [
      item.sequence,
      item.approvalId,
      item.action,
      item.actor,
      item.at,
      item.reason,
      item.requiredApprovals,
    ]),
    [
      [1, 'dlv-0000000000000004', 'requested', 'alice@ops', 1_000, null, 2],
      [2, 'dlv-0000000000000005', 'requested', 'alice@ops', 1_200, null, 1],
      [3, 'dlv-0000000000000005', 'withdrawn', 'alice@ops', 1_300, null, 1],
      [4, 'dlv-0000000000000004', 'approved', 'bob@ops', 1_500, 'first look', 2],
      [5, 'dlv-0000000000000004', 'withdrawn', 'alice@ops', 1_700, 'no longer needed', 2],
    ],
  );

  // A withdrawal recorded at the same millisecond as the last approval still follows it.
  const sameMillisecond = buildWorkbenchDownloadApprovalLedger([
    approval('dlv-0000000000000006', {
      requestedAt: 1_000,
      requiredApprovals: 2,
      state: 'withdrawn',
      decidedBy: 'alice@ops',
      decidedAt: 1_000,
      reason: 'instant regret',
      decisions: [{ actor: 'bob@ops', decision: 'approve', reason: null, at: 1_000 }],
    }),
  ]);
  assert.deepEqual(
    sameMillisecond.map((item) => [item.action, item.actor, item.reason]),
    [
      ['requested', 'alice@ops', null],
      ['approved', 'bob@ops', null],
      ['withdrawn', 'alice@ops', 'instant regret'],
    ],
  );

  const selected = selectWorkbenchDownloadApprovalLedger(sameMillisecond, {
    action: 'withdrawn',
    actor: null,
    kind: null,
    approvalId: null,
  });
  assert.deepEqual(
    selected.map((item) => [item.sequence, item.action, item.reason]),
    [[3, 'withdrawn', 'instant regret']],
  );
  const exported = buildWorkbenchDownloadApprovalLedgerExport(selected, 5_000);
  assert.equal(JSON.parse(exported).entries[0].action, 'withdrawn');
});

test('ledger query parsing validates closed filters and paging bounds', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalLedgerQuery({}), {
    action: null,
    actor: null,
    kind: null,
    approvalId: null,
    limit: DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_LIMIT,
    before: null,
  });
  assert.deepEqual(
    parseWorkbenchDownloadApprovalLedgerQuery({
      action: null,
      actor: null,
      kind: null,
      approvalId: null,
    }),
    {
      action: null,
      actor: null,
      kind: null,
      approvalId: null,
      limit: 50,
      before: null,
    },
  );
  const full = parseWorkbenchDownloadApprovalLedgerQuery({
    action: 'approved',
    actor: 'bob@ops',
    kind: 'download-approval-export',
    approvalId: 'dlv-0123456789abcdef',
    limit: '10',
    before: 7,
  });
  assert.deepEqual(full, {
    action: 'approved',
    actor: 'bob@ops',
    kind: 'download-approval-export',
    approvalId: 'dlv-0123456789abcdef',
    limit: 10,
    before: 7,
  });
  assert.equal(Object.isFrozen(full), true);
  assert.equal(
    parseWorkbenchDownloadApprovalLedgerQuery({
      limit: MAX_WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_LIMIT,
    }).limit,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_LIMIT,
  );

  const badQueries: Array<[unknown, RegExp]> = [
    [null, /query must be a JSON object/],
    [[], /query must be a JSON object/],
    [{ page: '1' }, /query\.page is not a supported filter/],
    [{ action: 'consumed' }, /query\.action must be one of requested, approved, rejected, withdrawn/],
    [{ action: '' }, /query\.action must be one of requested, approved, rejected, withdrawn/],
    [{ actor: '' }, /query\.actor must be 1\.\.128 printable characters/],
    [{ actor: 'a'.repeat(129) }, /query\.actor must be 1\.\.128 printable characters/],
    [{ actor: 'bad\nactor' }, /query\.actor must be 1\.\.128 printable characters/],
    [{ kind: 'download' }, /query\.kind must be one of/],
    [{ kind: '' }, /query\.kind must be one of/],
    [{ approvalId: 'dlv-x' }, /query\.approvalId must be a download approval identifier/],
    [{ limit: 0 }, /query\.limit must be an integer between 1 and 200/],
    [{ limit: 201 }, /query\.limit must be an integer between 1 and 200/],
    [{ limit: 1.5 }, /query\.limit must be an integer between 1 and 200/],
    [{ limit: 'many' }, /query\.limit must be an integer between 1 and 200/],
    [{ before: 0 }, /query\.before must be an integer between 1 and/],
    [{ before: -1 }, /query\.before must be an integer between 1 and/],
    [{ before: 'soon' }, /query\.before must be an integer between 1 and/],
    [{ before: Number.MAX_SAFE_INTEGER + 1 }, /query\.before must be an integer between 1 and/],
  ];
  for (const [value, pattern] of badQueries) {
    badInput(() => parseWorkbenchDownloadApprovalLedgerQuery(value as never), pattern);
  }
  // The kind message names every supported guarded download.
  assert.throws(
    () => parseWorkbenchDownloadApprovalLedgerQuery({ kind: 'download' }),
    (error: unknown) =>
      error instanceof NovaError &&
      (error.detail ?? '').includes(WORKBENCH_DOWNLOAD_APPROVAL_KINDS.join(', ')),
  );
});

test('ledger export filter parsing stays closed and rejects malformed values', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalLedgerFilters({}), {
    action: null,
    actor: null,
    kind: null,
    approvalId: null,
  });
  const full = parseWorkbenchDownloadApprovalLedgerFilters({
    action: 'rejected',
    actor: 'carol@ops',
    kind: 'alarm-activity-export',
    approvalId: 'dlv-0123456789abcdef',
  });
  assert.deepEqual(full, {
    action: 'rejected',
    actor: 'carol@ops',
    kind: 'alarm-activity-export',
    approvalId: 'dlv-0123456789abcdef',
  });
  assert.equal(Object.isFrozen(full), true);
  assert.deepEqual(
    parseWorkbenchDownloadApprovalLedgerFilters({
      action: null,
      actor: null,
      kind: null,
      approvalId: null,
    }),
    { action: null, actor: null, kind: null, approvalId: null },
  );

  const badFilters: Array<[unknown, RegExp]> = [
    [null, /query must be a JSON object/],
    ['filters', /query must be a JSON object/],
    [{ limit: '10' }, /query\.limit is not a supported filter/],
    [{ before: 3 }, /query\.before is not a supported filter/],
    [{ action: 'requested ' }, /query\.action must be one of/],
    [{ actor: 'bad\u0001actor' }, /query\.actor must be 1\.\.128 printable characters/],
    [{ kind: 'history' }, /query\.kind must be one of/],
    [{ approvalId: 'nope' }, /query\.approvalId must be a download approval identifier/],
  ];
  for (const [value, pattern] of badFilters) {
    badInput(() => parseWorkbenchDownloadApprovalLedgerFilters(value as never), pattern);
  }
});

test('ledger selection filters by every closed field and orders newest first', () => {
  const entries: readonly WorkbenchDownloadApprovalLedgerEntry[] = Object.freeze([
    entry({ sequence: 1, at: 1_000, action: 'requested', actor: 'alice@ops' }),
    entry({
      sequence: 2,
      at: 1_100,
      action: 'requested',
      actor: 'bob@ops',
      approvalId: 'dlv-0000000000000002',
      kind: 'transcript-export',
      subject: 'transcript-export viewId=v1',
    }),
    entry({
      sequence: 3,
      at: 1_200,
      action: 'approved',
      actor: 'carol@ops',
      approvalId: 'dlv-0000000000000002',
      kind: 'transcript-export',
      subject: 'transcript-export viewId=v1',
      reason: 'looks fine',
      requiredApprovals: 2,
    }),
    entry({
      sequence: 4,
      at: 1_300,
      action: 'rejected',
      actor: 'dave@ops',
      approvalId: 'dlv-0000000000000003',
      kind: 'alarm-activity-export',
    }),
  ]);
  const defaults = parseWorkbenchDownloadApprovalLedgerFilters({});
  const all = selectWorkbenchDownloadApprovalLedger(entries, defaults);
  assert.equal(Object.isFrozen(all), true);
  assert.deepEqual(
    all.map((item) => item.sequence),
    [4, 3, 2, 1],
  );
  assert.deepEqual(
    selectWorkbenchDownloadApprovalLedger(
      entries,
      parseWorkbenchDownloadApprovalLedgerFilters({ action: 'requested' }),
    ).map((item) => item.sequence),
    [2, 1],
  );
  assert.deepEqual(
    selectWorkbenchDownloadApprovalLedger(
      entries,
      parseWorkbenchDownloadApprovalLedgerFilters({ actor: 'carol@ops' }),
    ).map((item) => item.sequence),
    [3],
  );
  assert.deepEqual(
    selectWorkbenchDownloadApprovalLedger(
      entries,
      parseWorkbenchDownloadApprovalLedgerFilters({ kind: 'transcript-export' }),
    ).map((item) => item.sequence),
    [3, 2],
  );
  assert.deepEqual(
    selectWorkbenchDownloadApprovalLedger(
      entries,
      parseWorkbenchDownloadApprovalLedgerFilters({ approvalId: 'dlv-0000000000000001' }),
    ).map((item) => item.sequence),
    [1],
  );
  assert.deepEqual(
    selectWorkbenchDownloadApprovalLedger(
      entries,
      parseWorkbenchDownloadApprovalLedgerFilters({
        action: 'approved',
        actor: 'carol@ops',
        kind: 'transcript-export',
        approvalId: 'dlv-0000000000000002',
      }),
    ).map((item) => item.sequence),
    [3],
  );
  assert.deepEqual(
    selectWorkbenchDownloadApprovalLedger(
      entries,
      parseWorkbenchDownloadApprovalLedgerFilters({ actor: 'nobody@ops' }),
    ),
    [],
  );
});

test('ledger paging walks older pages with an exclusive sequence cursor', () => {
  const entries: readonly WorkbenchDownloadApprovalLedgerEntry[] = Object.freeze(
    Array.from({ length: 5 }, (_value, index) =>
      entry({
        sequence: index + 1,
        at: 1_000 + index,
        action: index % 2 === 0 ? 'requested' : 'approved',
      }),
    ),
  );

  const first = filterWorkbenchDownloadApprovalLedger(
    entries,
    parseWorkbenchDownloadApprovalLedgerQuery({ limit: '2' }),
  );
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.entries), true);
  assert.equal(first.total, 5);
  assert.equal(first.nextBefore, 4);
  assert.deepEqual(
    first.entries.map((item) => item.sequence),
    [5, 4],
  );

  const second = filterWorkbenchDownloadApprovalLedger(
    entries,
    parseWorkbenchDownloadApprovalLedgerQuery({ limit: '2', before: '4' }),
  );
  assert.equal(second.total, 5);
  assert.equal(second.nextBefore, 2);
  assert.deepEqual(
    second.entries.map((item) => item.sequence),
    [3, 2],
  );

  const last = filterWorkbenchDownloadApprovalLedger(
    entries,
    parseWorkbenchDownloadApprovalLedgerQuery({ limit: '2', before: '2' }),
  );
  assert.equal(last.total, 5);
  assert.equal(last.nextBefore, null);
  assert.deepEqual(
    last.entries.map((item) => item.sequence),
    [1],
  );

  const beyond = filterWorkbenchDownloadApprovalLedger(
    entries,
    parseWorkbenchDownloadApprovalLedgerQuery({ before: '1' }),
  );
  assert.equal(beyond.total, 5);
  assert.equal(beyond.nextBefore, null);
  assert.deepEqual(beyond.entries, []);

  const filtered = filterWorkbenchDownloadApprovalLedger(
    entries,
    parseWorkbenchDownloadApprovalLedgerQuery({ action: 'approved', limit: '1' }),
  );
  assert.equal(filtered.total, 2);
  assert.equal(filtered.nextBefore, 4);
  assert.deepEqual(
    filtered.entries.map((item) => item.sequence),
    [4],
  );
  const filteredPage = filterWorkbenchDownloadApprovalLedger(
    entries,
    parseWorkbenchDownloadApprovalLedgerQuery({ action: 'approved', limit: '1', before: '4' }),
  );
  assert.equal(filteredPage.total, 2);
  assert.equal(filteredPage.nextBefore, null);
  assert.deepEqual(
    filteredPage.entries.map((item) => item.sequence),
    [2],
  );

  const exact = filterWorkbenchDownloadApprovalLedger(
    entries,
    parseWorkbenchDownloadApprovalLedgerQuery({ limit: '5' }),
  );
  assert.equal(exact.nextBefore, null);
  assert.equal(exact.entries.length, 5);

  const empty = filterWorkbenchDownloadApprovalLedger(
    [],
    parseWorkbenchDownloadApprovalLedgerQuery({}),
  );
  assert.deepEqual(empty, { entries: [], total: 0, nextBefore: null });
});

test('ledger export renders a deterministic schema 1 document and filename', () => {
  assert.equal(WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_SCHEMA, 1);
  assert.equal(WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_PREFIX, 'download-approval-decisions-');
  assert.equal(
    WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_CONTENT_TYPE,
    'application/json; charset=utf-8',
  );
  const entries = Object.freeze([
    entry({ sequence: 2, at: 1_500, action: 'approved', actor: 'bob@ops', reason: 'ok' }),
    entry({ sequence: 1, at: 1_000, action: 'requested', actor: 'alice@ops' }),
  ]);
  const document = buildWorkbenchDownloadApprovalLedgerExport(entries, 1_700_000_000_000);
  const parsed = JSON.parse(document) as {
    schema: number;
    exportedAt: string;
    count: number;
    entries: WorkbenchDownloadApprovalLedgerEntry[];
  };
  assert.deepEqual(parsed, {
    schema: 1,
    exportedAt: '2023-11-14T22:13:20.000Z',
    count: 2,
    entries,
  });
  assert.equal(
    buildWorkbenchDownloadApprovalLedgerExport(entries, 1_700_000_000_000),
    document,
  );
  const empty = JSON.parse(
    buildWorkbenchDownloadApprovalLedgerExport([], 0),
  ) as { exportedAt: string; count: number; entries: unknown[] };
  assert.deepEqual(empty, {
    schema: 1,
    exportedAt: '1970-01-01T00:00:00.000Z',
    count: 0,
    entries: [],
  });

  assert.equal(
    workbenchDownloadApprovalLedgerExportFilename(1_700_000_000_000),
    'download-approval-decisions-2023-11-14T22-13-20-000Z.json',
  );
  for (const value of [-1, 1.5, 'now', Number.MAX_SAFE_INTEGER, 8_640_000_000_000_001]) {
    assert.throws(
      () => buildWorkbenchDownloadApprovalLedgerExport([], value as number),
      RangeError,
    );
    assert.throws(
      () => workbenchDownloadApprovalLedgerExportFilename(value as number),
      RangeError,
    );
  }
  assert.equal(
    JSON.parse(buildWorkbenchDownloadApprovalLedgerExport([], 8_640_000_000_000_000)).exportedAt,
    '+275760-09-13T00:00:00.000Z',
  );
});
