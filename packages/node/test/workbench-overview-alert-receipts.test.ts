import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS,
  workbenchOverviewAlertReceiptSignature,
  type WorkbenchOverviewAlertReceipt,
} from '@agentix-e/novadb-extension-workbench';
import { NovaError } from '../src/errors.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE,
  WORKBENCH_OVERVIEW_ALERT_RECEIPTS_SCHEMA,
  WorkbenchOverviewAlertReceiptStore,
  verifyWorkbenchOverviewAlertReceiptRequest,
} from '../src/http/workbench-overview-alert-receipts.ts';

const NOW = 1_700_000_000_000;

function receiptInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deliveryId: 'd1',
    receiver: 'oncall',
    status: 'acknowledged',
    actor: 'pager@ext',
    note: 'taken',
    ...overrides,
  };
}

function isCode(error: unknown, code: string, status: number): boolean {
  return error instanceof NovaError && error.code === code && error.status === status;
}

function signed(
  body: Record<string, unknown>,
  secret: string,
  timestamp = NOW,
): {
  headers: { timestamp: string; signature: string };
  body: Record<string, unknown>;
} {
  const input = {
    deliveryId: String(body['deliveryId']),
    receiver: String(body['receiver']),
    status: body['status'] as 'acknowledged',
    actor: typeof body['actor'] === 'string' ? body['actor'] : '',
    note: typeof body['note'] === 'string' ? body['note'] : '',
  };
  return {
    headers: {
      timestamp: String(timestamp),
      signature: workbenchOverviewAlertReceiptSignature(secret, input, timestamp),
    },
    body,
  };
}

test('receipt store persists accepted receipts with 0600 permissions and restores them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipt-store-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE);
  try {
    const store = new WorkbenchOverviewAlertReceiptStore({ filePath });
    assert.equal(store.size, 0);
    assert.deepEqual(store.list(), []);

    const first = store.record(receiptInput(), NOW);
    assert.equal(first.duplicate, false);
    assert.equal(first.receipt.sequence, 1);
    assert.equal(first.receipt.receivedAt, new Date(NOW).toISOString());
    assert.equal(first.receipt.status, 'acknowledged');
    assert.equal(Object.isFrozen(first), true);
    assert.equal(Object.isFrozen(first.receipt), true);

    const second = store.record(
      receiptInput({ deliveryId: 'd2', receiver: 'mailer', status: 'resolved', actor: '' }),
      NOW + 1,
    );
    assert.equal(second.receipt.sequence, 2);
    assert.equal(second.receipt.actor, '');
    assert.equal(store.size, 2);
    assert.deepEqual(
      store.list().map((entry) => entry.deliveryId),
      ['d2', 'd1'],
    );
    assert.equal(store.get('d1')?.sequence, 1);
    assert.equal(store.get('missing'), null);
    assert.equal(Object.isFrozen(store.list()), true);

    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      sequence: number;
      receipts: WorkbenchOverviewAlertReceipt[];
    };
    assert.equal(document.schema, WORKBENCH_OVERVIEW_ALERT_RECEIPTS_SCHEMA);
    assert.equal(document.sequence, 2);
    assert.deepEqual(document.receipts, [first.receipt, second.receipt]);

    const restored = new WorkbenchOverviewAlertReceiptStore({ filePath });
    assert.equal(restored.size, 2);
    assert.deepEqual(restored.list(), store.list());
    const third = restored.record(receiptInput({ deliveryId: 'd3' }), NOW + 2);
    assert.equal(third.receipt.sequence, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipt store keeps repeated states idempotent and rejects conflicting transitions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipt-state-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE);
  try {
    const store = new WorkbenchOverviewAlertReceiptStore({ filePath });
    const accepted = store.record(receiptInput(), NOW);
    const duplicate = store.record(
      receiptInput({ actor: 'other@ext', note: 'different text' }),
      NOW + 5,
    );
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.receipt, accepted.receipt);
    assert.equal(store.size, 1);

    const resolved = store.record(receiptInput({ status: 'resolved', note: 'recovered' }), NOW + 10);
    assert.equal(resolved.duplicate, false);
    assert.equal(resolved.receipt.sequence, 2);
    assert.equal(resolved.receipt.status, 'resolved');

    const repeatResolved = store.record(receiptInput({ status: 'resolved' }), NOW + 11);
    assert.equal(repeatResolved.duplicate, true);
    assert.equal(repeatResolved.receipt, resolved.receipt);

    assert.throws(
      () => store.record(receiptInput({ status: 'acknowledged' }), NOW + 12),
      (error: unknown) => isCode(error, 'E_VIEW_CONFLICT', 409),
    );
    assert.throws(
      () => store.record(receiptInput({ status: 'rejected' }), NOW + 13),
      (error: unknown) => isCode(error, 'E_VIEW_CONFLICT', 409),
    );
    assert.throws(
      () => store.record(receiptInput({ receiver: 'mailer', status: 'resolved' }), NOW + 14),
      (error: unknown) => isCode(error, 'E_VIEW_CONFLICT', 409),
    );
    assert.throws(
      () => store.record(receiptInput({ deliveryId: 'bad' }), NOW + 15),
      (error: unknown) => isCode(error, 'E_VIEW_BAD_INPUT', 422),
    );
    assert.equal(store.size, 1);
    assert.equal(store.get('d1')?.status, 'resolved');
    assert.equal(store.list()[0]?.sequence, 2);

    const rejected = store.record(receiptInput({ deliveryId: 'd2', status: 'rejected' }), NOW + 20);
    assert.equal(rejected.receipt.sequence, 3);
    assert.throws(
      () => store.record(receiptInput({ deliveryId: 'd2', status: 'resolved' }), NOW + 21),
      (error: unknown) => isCode(error, 'E_VIEW_CONFLICT', 409),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipt store trims the table to its bound while keeping sequence numbers consecutive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipt-trim-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE);
  try {
    const store = new WorkbenchOverviewAlertReceiptStore({ filePath });
    for (let index = 1; index <= MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS + 2; index += 1) {
      const recorded = store.record(receiptInput({ deliveryId: `d${index}` }), NOW + index);
      assert.equal(recorded.receipt.sequence, index);
    }
    assert.equal(store.size, MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS);
    assert.equal(store.get('d1'), null);
    assert.equal(store.get('d2'), null);
    assert.equal(store.get('d3')?.sequence, 3);
    assert.equal(store.get('d202')?.sequence, 202);
    assert.equal(store.list()[0]?.deliveryId, 'd202');

    const restored = new WorkbenchOverviewAlertReceiptStore({ filePath });
    assert.equal(restored.size, MAX_WORKBENCH_OVERVIEW_ALERT_RECEIPTS);
    assert.equal(restored.get('d3')?.sequence, 3);
    const next = restored.record(receiptInput({ deliveryId: 'd203' }), NOW + 203);
    assert.equal(next.receipt.sequence, 203);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipt store falls back to an empty table for malformed or inconsistent documents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipt-corrupt-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE);
  const validReceipt = {
    sequence: 1,
    deliveryId: 'd1',
    receiver: 'oncall',
    status: 'acknowledged',
    actor: '',
    note: '',
    receivedAt: '2026-12-31T00:00:00.000Z',
  };
  const document = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    schema: WORKBENCH_OVERVIEW_ALERT_RECEIPTS_SCHEMA,
    sequence: 1,
    receipts: [validReceipt],
    ...overrides,
  });
  const corrupt: unknown[] = [
    'not json',
    'null',
    '[]',
    {
      ...document(),
      schema: 2,
    },
    document({ extra: true }),
    document({ sequence: -1 }),
    document({ sequence: '1' }),
    document({ receipts: 'receipts' }),
    document({ receipts: [validReceipt, validReceipt] }).receipts,
    document({ receipts: [{ ...validReceipt, sequence: 0 }] }),
    document({ receipts: [{ ...validReceipt, receivedAt: 'yesterday' }] }),
    document({ receipts: [validReceipt, { ...validReceipt, sequence: 2, deliveryId: 'd1' }], sequence: 2 }),
    document({ receipts: [validReceipt, { ...validReceipt, deliveryId: 'd2' }], sequence: 1 }),
    document({
      receipts: [
        { ...validReceipt, sequence: 2, deliveryId: 'd2' },
        validReceipt,
      ],
      sequence: 2,
    }),
    document({
      receipts: [
        validReceipt,
        { ...validReceipt, sequence: 3, deliveryId: 'd2' },
      ],
      sequence: 2,
    }),
    document({ sequence: 5 }),
    {
      schema: WORKBENCH_OVERVIEW_ALERT_RECEIPTS_SCHEMA,
      sequence: 0,
      receipts: [validReceipt],
    },
    {
      schema: WORKBENCH_OVERVIEW_ALERT_RECEIPTS_SCHEMA,
      sequence: 1,
      receipts: [],
    },
  ];
  try {
    for (const [index, payload] of corrupt.entries()) {
      writeFileSync(
        filePath,
        typeof payload === 'string' ? payload : JSON.stringify(payload),
        'utf8',
      );
      const store = new WorkbenchOverviewAlertReceiptStore({ filePath });
      assert.equal(store.size, 0, `case ${index}`);
      assert.equal(store.record(receiptInput(), NOW).receipt.sequence, 1, `case ${index}`);
    }
    const empty = new WorkbenchOverviewAlertReceiptStore({
      filePath: join(dir, 'missing.json'),
    });
    assert.equal(empty.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipt store restores folded terminal receipts with sequence gaps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipt-gap-'));
  const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE);
  try {
    const store = new WorkbenchOverviewAlertReceiptStore({ filePath });
    store.record(receiptInput({ deliveryId: 'd1' }), NOW);
    store.record(receiptInput({ deliveryId: 'd1', status: 'resolved' }), NOW + 1);
    store.record(receiptInput({ deliveryId: 'd2' }), NOW + 2);
    store.record(receiptInput({ deliveryId: 'd2', status: 'rejected' }), NOW + 3);
    assert.deepEqual(
      store.list().map((entry) => [entry.deliveryId, entry.status, entry.sequence]),
      [
        ['d2', 'rejected', 4],
        ['d1', 'resolved', 2],
      ],
    );
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      sequence: number;
      receipts: WorkbenchOverviewAlertReceipt[];
    };
    assert.equal(document.sequence, 4);
    assert.deepEqual(
      document.receipts.map((entry) => entry.sequence),
      [2, 4],
    );
    const restored = new WorkbenchOverviewAlertReceiptStore({ filePath });
    assert.equal(restored.size, 2);
    assert.equal(restored.get('d1')?.status, 'resolved');
    assert.equal(restored.get('d2')?.status, 'rejected');
    const next = restored.record(receiptInput({ deliveryId: 'd3' }), NOW + 4);
    assert.equal(next.receipt.sequence, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipt store loads an empty document and works entirely in memory without a path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipt-empty-'));
  const filePath = join(dir, 'empty.json');
  try {
    writeFileSync(
      filePath,
      JSON.stringify({ schema: WORKBENCH_OVERVIEW_ALERT_RECEIPTS_SCHEMA, sequence: 0, receipts: [] }),
      'utf8',
    );
    const restored = new WorkbenchOverviewAlertReceiptStore({ filePath });
    assert.equal(restored.size, 0);
    assert.equal(restored.record(receiptInput(), NOW).receipt.sequence, 1);

    const memory = new WorkbenchOverviewAlertReceiptStore();
    assert.equal(memory.size, 0);
    assert.deepEqual(memory.list(), []);
    assert.equal(memory.get('d1'), null);
    const first = memory.record(receiptInput(), NOW);
    assert.equal(first.receipt.sequence, 1);
    const duplicate = memory.record(receiptInput(), NOW + 1);
    assert.equal(duplicate.duplicate, true);
    assert.equal(memory.record(receiptInput({ status: 'resolved' }), NOW + 2).receipt.sequence, 2);
    assert.equal(memory.size, 1);
    assert.equal(memory.get('d1')?.status, 'resolved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipt store keeps memory state when persistence fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipt-write-fail-'));
  const blocked = join(dir, 'blocked.json');
  mkdirSync(blocked);
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'plain file', 'utf8');
  try {
    const store = new WorkbenchOverviewAlertReceiptStore({ filePath: blocked });
    const recorded = store.record(receiptInput(), NOW);
    assert.equal(recorded.receipt.sequence, 1);
    assert.equal(store.size, 1);
    assert.equal(store.get('d1')?.deliveryId, 'd1');
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);

    const unmkdir = new WorkbenchOverviewAlertReceiptStore({
      filePath: join(blocker, 'receipts.json'),
    });
    const second = unmkdir.record(receiptInput({ deliveryId: 'd2' }), NOW + 5);
    assert.equal(second.receipt.sequence, 1);
    assert.equal(unmkdir.size, 1);
    assert.equal(unmkdir.get('d2')?.deliveryId, 'd2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipt verification accepts current and rotated secrets and rejects invalid requests', () => {
  const receivers = [
    { name: 'oncall', secret: 'whsec_current' },
    { name: 'unsigned', secret: null },
    { name: 'mailer', secret: 'whsec_mailer' },
  ];
  const rotations = [
    { receiver: 'oncall', previousSecret: 'whsec_previous', expiresAt: NOW + 60_000 },
    { receiver: 'oncall', previousSecret: 'whsec_expired', expiresAt: NOW - 1 },
    { receiver: 'mailer', previousSecret: 'whsec_mailer_old', expiresAt: NOW + 60_000 },
  ];
  const verify = (
    body: Record<string, unknown>,
    headers: { timestamp: string | undefined; signature: string | undefined },
  ) =>
    verifyWorkbenchOverviewAlertReceiptRequest({
      headers,
      body,
      receivers,
      rotations,
      now: NOW,
    });

  const current = signed(receiptInput(), 'whsec_current');
  assert.deepEqual(verify(current.body, current.headers), {
    deliveryId: 'd1',
    receiver: 'oncall',
    status: 'acknowledged',
    actor: 'pager@ext',
    note: 'taken',
  });

  const rotated = signed(receiptInput({ deliveryId: 'd2' }), 'whsec_previous');
  assert.equal(verify(rotated.body, rotated.headers).deliveryId, 'd2');

  const mailer = signed(receiptInput({ deliveryId: 'd3', receiver: 'mailer' }), 'whsec_mailer_old');
  assert.equal(verify(mailer.body, mailer.headers).receiver, 'mailer');

  const rejectedHeaders: Array<{ timestamp: string | undefined; signature: string | undefined }> = [
    { timestamp: undefined, signature: undefined },
    { timestamp: undefined, signature: current.headers.signature },
    { timestamp: current.headers.timestamp, signature: undefined },
    { timestamp: current.headers.timestamp, signature: 'sha256=deadbeef' },
    { timestamp: String(NOW - 600_000), signature: current.headers.signature },
    { timestamp: 'not-a-number', signature: current.headers.signature },
  ];
  for (const headers of rejectedHeaders) {
    assert.throws(
      () => verify(current.body, headers),
      (error: unknown) => isCode(error, 'E_UNAUTHORIZED', 401),
      JSON.stringify(headers),
    );
  }
  assert.throws(
    () => verify(signed(receiptInput(), 'whsec_other').body, signed(receiptInput(), 'whsec_other').headers),
    (error: unknown) => isCode(error, 'E_UNAUTHORIZED', 401),
  );
  assert.throws(
    () =>
      verify(
        signed(receiptInput(), 'whsec_expired').body,
        signed(receiptInput(), 'whsec_expired').headers,
      ),
    (error: unknown) => isCode(error, 'E_UNAUTHORIZED', 401),
  );
  assert.throws(
    () =>
      verify(
        signed(receiptInput({ receiver: 'mailer' }), 'whsec_mailer_old_wrong').body,
        signed(receiptInput({ receiver: 'mailer' }), 'whsec_mailer_old_wrong').headers,
      ),
    (error: unknown) => isCode(error, 'E_UNAUTHORIZED', 401),
  );
  assert.throws(
    () => verify(receiptInput({ receiver: 'unsigned' }), current.headers),
    (error: unknown) => isCode(error, 'E_UNAUTHORIZED', 401),
  );
  assert.throws(
    () => verify(receiptInput({ receiver: 'missing' }), current.headers),
    (error: unknown) => isCode(error, 'E_UNAUTHORIZED', 401),
  );
  assert.throws(
    () => verify(receiptInput({ deliveryId: 'd0' }), current.headers),
    (error: unknown) => isCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
});
