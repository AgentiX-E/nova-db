import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { NovaError } from '../src/errors.ts';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_ACTOR_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_NOTE_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS,
  WORKBENCH_OVERVIEW_ALERT_RECEIPT_SIGNATURE_HEADER,
  WORKBENCH_OVERVIEW_ALERT_RECEIPT_STATUSES,
  WORKBENCH_OVERVIEW_ALERT_RECEIPT_TIMESTAMP_HEADER,
  isWorkbenchOverviewAlertReceiptStatus,
  parseWorkbenchOverviewAlertReceipt,
  parseWorkbenchOverviewAlertReceiptInput,
  parseWorkbenchOverviewAlertReceiptTimestamp,
  parseWorkbenchOverviewAlertReceipts,
  resolveWorkbenchOverviewAlertReceipt,
  verifyWorkbenchOverviewAlertReceiptSignature,
  workbenchOverviewAlertReceiptSignature,
  workbenchOverviewAlertReceiptSignatureInput,
  type WorkbenchOverviewAlertReceipt,
  type WorkbenchOverviewAlertReceiptInput,
} from '../src/overview-alert-receipts.ts';

function isCode(error: unknown, code: string, status: number): boolean {
  return error instanceof NovaError && error.code === code && error.status === status;
}

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deliveryId: 'd12',
    receiver: 'oncall',
    status: 'acknowledged',
    actor: 'pager@ext',
    note: 'taken by the oncall rotation',
    ...overrides,
  };
}

function receipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sequence: 1,
    deliveryId: 'd12',
    receiver: 'oncall',
    status: 'acknowledged',
    actor: 'pager@ext',
    note: '',
    receivedAt: '2026-12-31T00:00:00.000Z',
    ...overrides,
  };
}

test('receipt constants and statuses are bounded', () => {
  assert.deepEqual(WORKBENCH_OVERVIEW_ALERT_RECEIPT_STATUSES, [
    'acknowledged',
    'resolved',
    'rejected',
  ]);
  assert.equal(WORKBENCH_OVERVIEW_ALERT_RECEIPT_TIMESTAMP_HEADER, 'x-nova-alert-receipt-timestamp');
  assert.equal(WORKBENCH_OVERVIEW_ALERT_RECEIPT_SIGNATURE_HEADER, 'x-nova-alert-receipt-signature');
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS, 200);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_ACTOR_LENGTH, 128);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_NOTE_LENGTH, 200);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS, 300_000);
  for (const status of WORKBENCH_OVERVIEW_ALERT_RECEIPT_STATUSES) {
    assert.equal(isWorkbenchOverviewAlertReceiptStatus(status), true);
  }
  assert.equal(isWorkbenchOverviewAlertReceiptStatus('pending'), false);
  assert.equal(isWorkbenchOverviewAlertReceiptStatus(1), false);
});

test('receipt input parses, freezes and defaults optional text fields', () => {
  const minimal = parseWorkbenchOverviewAlertReceiptInput({
    deliveryId: 'd1',
    receiver: 'oncall',
    status: 'resolved',
  });
  assert.deepEqual(minimal, {
    deliveryId: 'd1',
    receiver: 'oncall',
    status: 'resolved',
    actor: '',
    note: '',
  });
  assert.equal(Object.isFrozen(minimal), true);

  const full = parseWorkbenchOverviewAlertReceiptInput(input());
  assert.equal(full.actor, 'pager@ext');
  assert.equal(full.note, 'taken by the oncall rotation');
  assert.equal(Object.isFrozen(full), true);

  const longest = parseWorkbenchOverviewAlertReceiptInput(
    input({
      actor: 'a'.repeat(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_ACTOR_LENGTH),
      note: 'n'.repeat(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_NOTE_LENGTH),
    }),
  );
  assert.equal(longest.actor.length, MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_ACTOR_LENGTH);
  assert.equal(longest.note.length, MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_NOTE_LENGTH);
});

test('receipt input rejects malformed bodies with 422 E_VIEW_BAD_INPUT', () => {
  const cases: readonly unknown[] = [
    null,
    [],
    'receipt',
    input({ extra: true }),
    input({ deliveryId: 'd0' }),
    input({ deliveryId: 'd01' }),
    input({ deliveryId: 'x1' }),
    input({ deliveryId: 12 }),
    input({ deliveryId: 'd12345678901' }),
    input({ receiver: 'OnCall' }),
    input({ receiver: '' }),
    input({ receiver: 5 }),
    input({ status: 'pending' }),
    input({ status: null }),
    input({ actor: 5 }),
    input({ actor: 'a'.repeat(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_ACTOR_LENGTH + 1) }),
    input({ actor: 'line\nbreak' }),
    input({ note: 5 }),
    input({ note: 'n'.repeat(MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_NOTE_LENGTH + 1) }),
    input({ note: 'tab\tseparated' }),
  ];
  for (const candidate of cases) {
    assert.throws(
      () => parseWorkbenchOverviewAlertReceiptInput(candidate),
      (error: unknown) => isCode(error, 'E_VIEW_BAD_INPUT', 422),
      JSON.stringify(candidate),
    );
  }
});

test('persisted receipts parse with bounds and indexed error paths', () => {
  const parsed = parseWorkbenchOverviewAlertReceipt(receipt());
  assert.deepEqual(parsed, {
    sequence: 1,
    deliveryId: 'd12',
    receiver: 'oncall',
    status: 'acknowledged',
    actor: 'pager@ext',
    note: '',
    receivedAt: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(Object.isFrozen(parsed), true);

  const list = parseWorkbenchOverviewAlertReceipts([receipt(), receipt({ sequence: 2 })]);
  assert.equal(list.length, 2);
  assert.equal(Object.isFrozen(list), true);

  const cases: readonly unknown[] = [
    null,
    [],
    receipt({ extra: true }),
    receipt({ sequence: 0 }),
    receipt({ sequence: -1 }),
    receipt({ sequence: 1.5 }),
    receipt({ sequence: '1' }),
    receipt({ deliveryId: 'bad' }),
    receipt({ receiver: 'OnCall' }),
    receipt({ status: 'pending' }),
    receipt({ actor: 5 }),
    receipt({ note: 5 }),
    receipt({ receivedAt: 'yesterday' }),
    receipt({ receivedAt: '2026-12-31T00:00:00' }),
    receipt({ receivedAt: '2026-12-31T00:00:00.1234Z' }),
    receipt({ receivedAt: '2026-13-01T00:00:00.000Z' }),
    receipt({ receivedAt: '2026-12-31T00:00:00.000Z'.padEnd(40, '0') }),
    receipt({ receivedAt: 5 }),
  ];
  for (const candidate of cases) {
    assert.throws(
      () => parseWorkbenchOverviewAlertReceipt(candidate, 'entries[0]'),
      (error: unknown) => isCode(error, 'E_VIEW_BAD_INPUT', 422),
      JSON.stringify(candidate),
    );
  }
  assert.throws(
    () => parseWorkbenchOverviewAlertReceipts('receipts'),
    (error: unknown) => isCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  const oversized = Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS + 1 }, () =>
    receipt(),
  );
  assert.throws(
    () => parseWorkbenchOverviewAlertReceipts(oversized),
    (error: unknown) => isCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  assert.throws(
    () => parseWorkbenchOverviewAlertReceipts([receipt(), receipt({ sequence: 0 })]),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_BAD_INPUT' &&
      error.message.startsWith('receipts[1]'),
  );
});

test('receipt signature input is unambiguous and every field is covered', () => {
  const base = parseWorkbenchOverviewAlertReceiptInput(input());
  const canonical = workbenchOverviewAlertReceiptSignatureInput(base, 1_700_000_000_000);
  assert.equal(
    canonical,
    'receipt.v1\n1700000000000\noncall\nd12\nacknowledged\npager@ext\ntaken by the oncall rotation',
  );
  const variants: WorkbenchOverviewAlertReceiptInput[] = [
    { ...base, deliveryId: 'd11' },
    { ...base, receiver: 'mailer' },
    { ...base, status: 'resolved' },
    { ...base, actor: 'other@ext' },
    { ...base, note: 'other note' },
  ];
  for (const variant of variants) {
    assert.notEqual(
      workbenchOverviewAlertReceiptSignatureInput(variant, 1_700_000_000_000),
      canonical,
    );
  }
  assert.notEqual(
    workbenchOverviewAlertReceiptSignatureInput(base, 1_700_000_000_001),
    canonical,
  );

  const secret = 'whsec_receipt_test';
  const expected = `sha256=${createHmac('sha256', secret).update(canonical).digest('hex')}`;
  const signature = workbenchOverviewAlertReceiptSignature(secret, base, 1_700_000_000_000);
  assert.equal(signature, expected);
  assert.equal(
    verifyWorkbenchOverviewAlertReceiptSignature(secret, base, 1_700_000_000_000, signature),
    true,
  );
  assert.equal(
    verifyWorkbenchOverviewAlertReceiptSignature('whsec_other', base, 1_700_000_000_000, signature),
    false,
  );
  assert.equal(
    verifyWorkbenchOverviewAlertReceiptSignature(
      secret,
      { ...base, status: 'rejected' },
      1_700_000_000_000,
      signature,
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchOverviewAlertReceiptSignature(secret, base, 1_700_000_000_001, signature),
    false,
  );
  for (const malformed of [
    '',
    'sha256=',
    signature.slice(0, -1),
    `${signature}0`,
    signature.toUpperCase(),
    `sha1=${signature.slice('sha256='.length)}`,
    signature.replace('sha256=', 'sha256=zz'),
  ]) {
    assert.equal(
      verifyWorkbenchOverviewAlertReceiptSignature(secret, base, 1_700_000_000_000, malformed),
      false,
      malformed,
    );
  }
});

test('receipt timestamps accept the skew window edges and reject stale or malformed headers', () => {
  const now = 1_700_000_000_000;
  assert.equal(
    parseWorkbenchOverviewAlertReceiptTimestamp(String(now), now),
    now,
  );
  assert.equal(
    parseWorkbenchOverviewAlertReceiptTimestamp(String(now - MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS), now),
    now - MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS,
  );
  assert.equal(
    parseWorkbenchOverviewAlertReceiptTimestamp(String(now + MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS), now),
    now + MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS,
  );

  for (const raw of [
    undefined,
    null,
    '',
    '0',
    '01',
    'abc',
    '-1',
    '1.5',
    ' 1700000000000',
    '9999999999999999',
    '99999999999999999999',
    String(now - MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS - 1),
    String(now + MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPT_SKEW_MS + 1),
  ]) {
    assert.throws(
      () => parseWorkbenchOverviewAlertReceiptTimestamp(raw, now),
      (error: unknown) => isCode(error, 'E_UNAUTHORIZED', 401),
      String(raw),
    );
  }
});

test('receipt resolution advances forward and never rolls a terminal state back', () => {
  const acknowledged = parseWorkbenchOverviewAlertReceiptInput(input());
  const accepted = resolveWorkbenchOverviewAlertReceipt(null, acknowledged, 1_000, 1);
  assert.equal(accepted.kind, 'accepted');
  assert.equal(accepted.kind === 'accepted' && accepted.receipt.sequence, 1);
  assert.equal(accepted.kind === 'accepted' && accepted.receipt.receivedAt, '1970-01-01T00:00:01.000Z');
  assert.equal(accepted.kind === 'accepted' && Object.isFrozen(accepted.receipt), true);
  assert.equal(Object.isFrozen(accepted), true);

  const stored = accepted.kind === 'accepted' ? accepted.receipt : null;
  assert.ok(stored !== null);

  const duplicate = resolveWorkbenchOverviewAlertReceipt(
    stored,
    { ...acknowledged, actor: 'other@ext', note: 'changed' },
    2_000,
    2,
  );
  assert.equal(duplicate.kind, 'duplicate');
  assert.equal(duplicate.kind === 'duplicate' && duplicate.receipt, stored);

  const resolvedInput = parseWorkbenchOverviewAlertReceiptInput(
    input({ status: 'resolved', actor: 'pager@ext', note: 'recovered' }),
  );
  const resolved = resolveWorkbenchOverviewAlertReceipt(stored, resolvedInput, 2_000, 2);
  assert.equal(resolved.kind, 'accepted');
  if (resolved.kind === 'accepted') {
    assert.equal(resolved.receipt.sequence, 2);
    assert.equal(resolved.receipt.status, 'resolved');
    assert.equal(resolved.receipt.receivedAt, '1970-01-01T00:00:02.000Z');
    assert.equal(resolved.receipt.deliveryId, 'd12');
  }
  const terminal = resolved.kind === 'accepted' ? resolved.receipt : null;
  assert.ok(terminal !== null);

  const repeated = resolveWorkbenchOverviewAlertReceipt(terminal, resolvedInput, 3_000, 3);
  assert.equal(repeated.kind, 'duplicate');
  assert.equal(repeated.kind === 'duplicate' && repeated.receipt, terminal);

  const rollback = resolveWorkbenchOverviewAlertReceipt(
    terminal,
    parseWorkbenchOverviewAlertReceiptInput(input()),
    3_000,
    3,
  );
  assert.equal(rollback.kind, 'conflict');
  assert.equal(rollback.kind === 'conflict' && rollback.existing, terminal);

  const rejectedInput = parseWorkbenchOverviewAlertReceiptInput(
    input({ status: 'rejected', actor: 'pager@ext', note: 'unroutable' }),
  );
  const rejected = resolveWorkbenchOverviewAlertReceipt(stored, rejectedInput, 2_000, 2);
  assert.equal(rejected.kind, 'accepted');
  const rejectedRecord = rejected.kind === 'accepted' ? rejected.receipt : null;
  assert.ok(rejectedRecord !== null);
  assert.equal(
    resolveWorkbenchOverviewAlertReceipt(rejectedRecord, resolvedInput, 3_000, 3).kind,
    'conflict',
  );
  assert.equal(
    resolveWorkbenchOverviewAlertReceipt(
      rejectedRecord,
      parseWorkbenchOverviewAlertReceiptInput(input({ status: 'rejected' })),
      3_000,
      3,
    ).kind,
    'duplicate',
  );

  const otherReceiver = parseWorkbenchOverviewAlertReceiptInput(
    input({ receiver: 'mailer', status: 'acknowledged' }),
  );
  const mismatch = resolveWorkbenchOverviewAlertReceipt(stored, otherReceiver, 2_000, 2);
  assert.equal(mismatch.kind, 'conflict');
  assert.equal(mismatch.kind === 'conflict' && mismatch.existing, stored);

  assert.throws(
    () => resolveWorkbenchOverviewAlertReceipt(null, acknowledged, 1_000, 0),
    (error: unknown) => error instanceof RangeError,
  );
  assert.throws(
    () => resolveWorkbenchOverviewAlertReceipt(null, acknowledged, 1_000, 1.5),
    (error: unknown) => error instanceof RangeError,
  );
});

test('receipt resolution accepts every valid transition from acknowledged', () => {
  const existing: WorkbenchOverviewAlertReceipt = Object.freeze({
    sequence: 4,
    deliveryId: 'd12',
    receiver: 'oncall',
    status: 'acknowledged',
    actor: 'pager@ext',
    note: '',
    receivedAt: '2026-12-31T00:00:00.000Z',
  });
  for (const status of ['resolved', 'rejected'] as const) {
    const outcome = resolveWorkbenchOverviewAlertReceipt(
      existing,
      parseWorkbenchOverviewAlertReceiptInput(input({ status })),
      5_000,
      5,
    );
    assert.equal(outcome.kind, 'accepted');
    assert.equal(outcome.kind === 'accepted' && outcome.receipt.status, status);
    assert.equal(outcome.kind === 'accepted' && outcome.receipt.receiver, 'oncall');
  }
});
