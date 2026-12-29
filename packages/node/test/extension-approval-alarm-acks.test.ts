import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  EXTENSION_APPROVAL_FILE,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalAlarmNotifier,
  ExtensionApprovalLedger,
  MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
  MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
  parseExtensionApprovalAlarmAckBody,
  parseExtensionApprovalAlarmSnoozeBody,
  extensionApprovalEscalationChain,
  parseExtensionApprovalSettings,
  type ExtensionApprovalAlarmKind,
  type ExtensionLifecycleApprovalAlarm,
  type ExtensionLifecycleGate,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { observeExtensionLifecycle } from '../src/http/extension-observation.ts';

function gate(overrides: Partial<ExtensionLifecycleGate> = {}): ExtensionLifecycleGate {
  return {
    authorize: () => ({ decision: 'pending' }),
    ...overrides,
  };
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

function invalidCall(fn: () => unknown): void {
  assert.throws(fn, isCode('E_VALIDATION_FAILED'));
}

function stateCall(fn: () => unknown): void {
  assert.throws(fn, isCode('E_EXTENSION_APPROVAL_STATE'));
}

function storedRecord(extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'approval-1',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    state: 'pending',
    requestedAt: 10_000,
    ttlMs: 10_000,
    requiredApprovals: 1,
    signatures: [],
    ...extra,
  };
}

function writeLedger(file: string, records: readonly unknown[], schema = EXTENSION_APPROVAL_STORE_SCHEMA): void {
  const document: Record<string, unknown> = { schema, records };
  if (schema === EXTENSION_APPROVAL_STORE_SCHEMA) document['alarmActivity'] = [];
  writeFileSync(file, JSON.stringify(document));
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string; json: Record<string, unknown> | undefined }> {
  const response = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: Record<string, unknown> | undefined;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

test('alarm acknowledgement and snooze bodies validate closed fields and bounds', () => {
  assert.equal(EXTENSION_APPROVAL_STORE_SCHEMA, 11);
  assert.equal(MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS, 1);
  assert.equal(MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS, 604_800_000);
  const alarm = (): void => {};
  assert.equal(
    parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: {} }).alarms?.maxAttempts,
    3,
  );

  assert.deepEqual(parseExtensionApprovalAlarmAckBody({ kind: 'near-due', deadlineAt: 20_000 }), {
    kind: 'near-due',
    deadlineAt: 20_000,
  });
  assert.deepEqual(
    parseExtensionApprovalAlarmAckBody({
      kind: 'expired',
      deadlineAt: 0,
      acknowledgedBy: 'ops',
    }),
    { kind: 'expired', deadlineAt: 0, acknowledgedBy: 'ops' },
  );
  for (const body of [
    undefined,
    null,
    [],
    'x',
    { kind: 'near-due' },
    { kind: 'late', deadlineAt: 1 },
    { kind: 1, deadlineAt: 1 },
    { kind: 'near-due', deadlineAt: -1 },
    { kind: 'near-due', deadlineAt: 1.5 },
    { kind: 'near-due', deadlineAt: '1000' },
    { kind: 'near-due', deadlineAt: 1, extra: true },
    { kind: 'near-due', deadlineAt: 1, acknowledgedBy: '' },
    { kind: 'near-due', deadlineAt: 1, acknowledgedBy: 'x'.repeat(129) },
    { kind: 'near-due', deadlineAt: 1, acknowledgedBy: 5 },
  ]) {
    invalidCall(() => parseExtensionApprovalAlarmAckBody(body));
  }

  assert.deepEqual(
    parseExtensionApprovalAlarmSnoozeBody({
      kind: 'near-due',
      deadlineAt: 20_000,
      snoozeMs: MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
    }),
    { kind: 'near-due', deadlineAt: 20_000, snoozeMs: MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS },
  );
  assert.deepEqual(
    parseExtensionApprovalAlarmSnoozeBody({
      kind: 'expired',
      deadlineAt: 20_000,
      snoozeMs: MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
      snoozedBy: 'sre',
    }),
    {
      kind: 'expired',
      deadlineAt: 20_000,
      snoozeMs: MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
      snoozedBy: 'sre',
    },
  );
  for (const body of [
    undefined,
    null,
    [],
    { kind: 'near-due', deadlineAt: 1, snoozeMs: 0 },
    { kind: 'near-due', deadlineAt: 1, snoozeMs: MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS + 1 },
    { kind: 'near-due', deadlineAt: 1, snoozeMs: 1.5 },
    { kind: 'near-due', deadlineAt: 1, snoozeMs: '100' },
    { kind: 'late', deadlineAt: 1, snoozeMs: 10 },
    { kind: 'near-due', deadlineAt: -1, snoozeMs: 10 },
    { kind: 'near-due', deadlineAt: 1.5, snoozeMs: 10 },
    { kind: 'near-due', deadlineAt: 1, snoozeMs: 10, extra: true },
    { kind: 'near-due', deadlineAt: 1, snoozeMs: 10, snoozedBy: '' },
    { kind: 'near-due', deadlineAt: 1, snoozeMs: 10, snoozedBy: 'x'.repeat(129) },
    { kind: 'near-due', deadlineAt: 1, snoozeMs: 10, snoozedBy: false },
  ]) {
    invalidCall(() => parseExtensionApprovalAlarmSnoozeBody(body));
  }
    assert.deepEqual(extensionApprovalEscalationChain({ escalateTo: 'ops' }), ['ops']);
    assert.deepEqual(extensionApprovalEscalationChain({}), []);
});

test('alarm acknowledgement records delivered windows, persists and refuses invalid windows', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-ack-ledger-'));
  try {
    const file = join(root, EXTENSION_APPROVAL_FILE);
    let clock = 10_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    const open = (id: string): void => {
      ledger.open({
        id,
        slotId: 'ai',
        action: 'install',
        version: '1.0.0',
        nodeId: 'node-a',
        details: { version: '1.0.0' },
        requestedAt: 10_000,
      });
    };
    open('a1');
    open('a2');

    invalidCall(() => ledger.acknowledgeAlarm('a1', 'late' as never, 20_000));
    invalidCall(() => ledger.acknowledgeAlarm('a1', 'near-due', -1));
    invalidCall(() => ledger.acknowledgeAlarm('a1', 'near-due', 1.5));
    invalidCall(() => ledger.acknowledgeAlarm('a1', 'near-due', 20_000, ''));
    invalidCall(() => ledger.acknowledgeAlarm('a1', 'near-due', 20_000, 'x'.repeat(129)));
    invalidCall(() => ledger.acknowledgeAlarm('a1', 'near-due', 20_000, 7 as never));
    assert.throws(() => ledger.acknowledgeAlarm('missing', 'near-due', 20_000), isCode('E_NOT_FOUND'));
    invalidCall(() => ledger.acknowledgeAlarm('a1', 'near-due', 9_999));
    stateCall(() => ledger.acknowledgeAlarm('a1', 'near-due', 20_000));
    stateCall(() => ledger.acknowledgeAlarm('a1', 'near-due', 20_001));
    stateCall(() => ledger.acknowledgeAlarm('a1', 'expired', 20_000));

    ledger.markAlarmed('a1', 'near-due', 20_000);
    clock = 10_500;
    const acked = ledger.acknowledgeAlarm('a1', 'near-due', 20_000, 'ops');
    assert.deepEqual(acked.nearDueAlarmAck, {
      deadlineAt: 20_000,
      acknowledgedAt: 10_500,
      acknowledgedBy: 'ops',
    });
    assert.equal(Object.isFrozen(acked.nearDueAlarmAck), true);
    stateCall(() => ledger.acknowledgeAlarm('a1', 'near-due', 20_000, 'ops'));

    const reloaded = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    assert.deepEqual(reloaded.get('a1')?.nearDueAlarmAck, {
      deadlineAt: 20_000,
      acknowledgedAt: 10_500,
      acknowledgedBy: 'ops',
    });

    clock = 20_001;
    stateCall(() => ledger.acknowledgeAlarm('a2', 'near-due', 20_000));
    stateCall(() => ledger.acknowledgeAlarm('a2', 'expired', 19_999));
    stateCall(() => ledger.acknowledgeAlarm('a2', 'expired', 20_000));
    ledger.markAlarmed('a2', 'expired', 20_000);
    const silent = ledger.acknowledgeAlarm('a2', 'expired', 20_000);
    assert.deepEqual(silent.expiredAlarmAck, { deadlineAt: 20_000, acknowledgedAt: 20_001 });
    assert.equal('acknowledgedBy' in (silent.expiredAlarmAck ?? {}), false);
    stateCall(() => ledger.acknowledgeAlarm('a2', 'expired', 20_000));

    const stored = JSON.parse(readFileSync(file, 'utf8')) as { schema: number };
    assert.equal(stored.schema, 11);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm snooze records bounded windows, replaces same-window snoozes and refuses delivered windows', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-snooze-ledger-'));
  try {
    const file = join(root, EXTENSION_APPROVAL_FILE);
    let clock = 10_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    const open = (id: string): void => {
      ledger.open({
        id,
        slotId: 'ai',
        action: 'install',
        version: '1.0.0',
        nodeId: 'node-a',
        details: { version: '1.0.0' },
        requestedAt: 10_000,
      });
    };
    open('s1');
    open('s2');
    open('s3');
    ledger.decide('s3', { state: 'approved', decidedAt: 10_000, decidedBy: 'ops' });

    invalidCall(() => ledger.snoozeAlarm('s1', 'late' as never, 20_000, 1_000));
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', -1, 1_000));
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', 1.5, 1_000));
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', 20_000, 0));
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', 20_000, 1.5));
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', 20_000, MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS + 1));
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', 20_000, '1000' as never));
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', 20_000, 1_000, ''));
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', 20_000, 1_000, 'x'.repeat(129)));
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', 20_000, 1_000, 9 as never));
    assert.throws(
      () => ledger.snoozeAlarm('missing', 'near-due', 20_000, 1_000),
      isCode('E_NOT_FOUND'),
    );
    invalidCall(() => ledger.snoozeAlarm('s1', 'near-due', 9_999, 1_000));
    stateCall(() => ledger.snoozeAlarm('s1', 'near-due', 20_001, 1_000));
    stateCall(() => ledger.snoozeAlarm('s1', 'expired', 20_000, 1_000));
    stateCall(() => ledger.snoozeAlarm('s3', 'near-due', 20_000, 1_000));

    const snoozed = ledger.snoozeAlarm('s1', 'near-due', 20_000, 5_000, 'ops-1');
    assert.deepEqual(snoozed.nearDueAlarmSnooze, {
      deadlineAt: 20_000,
      snoozedUntil: 15_000,
      snoozedBy: 'ops-1',
    });
    assert.equal(Object.isFrozen(snoozed.nearDueAlarmSnooze), true);
    const reloaded = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    assert.deepEqual(reloaded.get('s1')?.nearDueAlarmSnooze, {
      deadlineAt: 20_000,
      snoozedUntil: 15_000,
      snoozedBy: 'ops-1',
    });
    clock = 11_000;
    const replaced = ledger.snoozeAlarm('s1', 'near-due', 20_000, 2_000);
    assert.deepEqual(replaced.nearDueAlarmSnooze, {
      deadlineAt: 20_000,
      snoozedUntil: 13_000,
    });
    assert.equal('snoozedBy' in (replaced.nearDueAlarmSnooze ?? {}), false);
    ledger.markAlarmFailed('s1', 'near-due', 20_000, 14_000);
    assert.equal(ledger.get('s1')?.nearDueAlarmSnooze, undefined);
    assert.equal(ledger.get('s1')?.nearDueAlarmRetry?.attempts, 1);
    ledger.markAlarmed('s1', 'near-due', 20_000);
    assert.equal(ledger.get('s1')?.nearDueAlarmRetry, undefined);
    stateCall(() => ledger.snoozeAlarm('s1', 'near-due', 20_000, 1_000));

    clock = 20_001;
    stateCall(() => ledger.snoozeAlarm('s2', 'expired', 19_999, 1_000));
    const expiredSnooze = ledger.snoozeAlarm('s2', 'expired', 20_000, 3_000, 'sre');
    assert.deepEqual(expiredSnooze.expiredAlarmSnooze, {
      deadlineAt: 20_000,
      snoozedUntil: 23_001,
      snoozedBy: 'sre',
    });
    ledger.markAlarmed('s2', 'expired', 20_000);
    assert.equal(ledger.get('s2')?.expiredAlarmSnooze, undefined);
    stateCall(() => ledger.snoozeAlarm('s2', 'expired', 20_000, 1_000));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm notifier suppresses snoozed windows until snoozedUntil and clears snooze on delivery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-snooze-notifier-'));
  try {
    const file = join(root, EXTENSION_APPROVAL_FILE);
    let clock = 10_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    ledger.open({
      id: 'n1',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 10_000,
    });
    ledger.snoozeAlarm('n1', 'near-due', 20_000, 3_000, 'ops');

    const calls: Array<{ readonly id: string; readonly kind: ExtensionApprovalAlarmKind }> = [];
    let fail = false;
    const notifier = new ExtensionApprovalAlarmNotifier({
      ledger,
      gate: gate({
        alarm: (request, alarm: ExtensionLifecycleApprovalAlarm) => {
          if (fail) throw new Error('sink down');
          calls.push({ id: request.id, kind: alarm.kind });
        },
      }),
      nearDueMs: 60_000_000,
      maxAttempts: 3,
      backoffMs: 0,
      now: () => clock,
    });

    assert.equal(await notifier.alarmDueNow(), 0);
    clock = 12_999;
    assert.equal(await notifier.alarmDueNow(), 0);
    clock = 13_000;
    fail = true;
    assert.equal(await notifier.alarmDueNow(), 0);
    const failed = ledger.get('n1');
    assert.equal(failed?.nearDueAlarmSnooze, undefined);
    assert.equal(failed?.nearDueAlarmRetry?.attempts, 1);
    assert.equal(failed?.nearDueAlarmRetry?.retryAt, 13_000);
    fail = false;
    assert.equal(await notifier.alarmDueNow(), 1);
    assert.deepEqual(calls, [{ id: 'n1', kind: 'near-due' }]);
    assert.equal(ledger.get('n1')?.nearDueAlarmDeadlineAt, 20_000);
    assert.equal(await notifier.alarmDueNow(), 0);
    ledger.decide('n1', { state: 'rejected', decidedAt: 13_001, decidedBy: 'ops' });

    clock = 20_001;
    ledger.open({
      id: 'n2',
      slotId: 'ai',
      action: 'load',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 20_001,
    });
    clock = 30_002;
    ledger.snoozeAlarm('n2', 'expired', 30_001, 2_000);
    assert.equal(await notifier.alarmDueNow(), 0);
    clock = 32_001;
    assert.equal(await notifier.alarmDueNow(), 0);
    clock = 32_002;
    assert.equal(await notifier.alarmDueNow(), 1);
    assert.deepEqual(calls[1], { id: 'n2', kind: 'expired' });
    assert.equal(ledger.get('n2')?.expiredAlarmSnooze, undefined);
    assert.equal(ledger.get('n2')?.expiredAlarmDeadlineAt, 30_001);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('notifier ignores stale snoozes that belong to an earlier window', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-snooze-stale-'));
  try {
    const file = join(root, EXTENSION_APPROVAL_FILE);
    writeLedger(file, [
      storedRecord({
        id: 'stale',
        escalatedAt: 15_000,
        escalatedTemplate: 'director',
        escalationCount: 1,
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 99_000 },
      }),
    ]);
    let clock = 15_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    const calls: string[] = [];
    const notifier = new ExtensionApprovalAlarmNotifier({
      ledger,
      gate: gate({
        alarm: (request, alarm) => {
          calls.push(`${request.id}:${alarm.kind}`);
        },
      }),
      nearDueMs: 60_000_000,
      expired: false,
      now: () => clock,
    });
    assert.equal(await notifier.alarmDueNow(), 1);
    assert.deepEqual(calls, ['stale:near-due']);
    assert.equal(ledger.get('stale')?.nearDueAlarmDeadlineAt, 25_000);
    clock = 25_001;
    assert.equal(await notifier.alarmDueNow(), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('schema 10 migrates schema 8 and 9, loads valid acknowledgements and rejects malformed state', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-ack-schema-'));
  try {
    const file = join(root, EXTENSION_APPROVAL_FILE);
    let clock = 10_500;
    writeLedger(
      file,
      [
        storedRecord({
          id: 'legacy',
          nearDueAlarmDeadlineAt: 20_000,
        }),
      ],
      8,
    );
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    assert.equal(ledger.get('legacy')?.nearDueAlarmAck, undefined);
    assert.equal(ledger.get('legacy')?.nearDueAlarmSnooze, undefined);
    ledger.acknowledgeAlarm('legacy', 'near-due', 20_000, 'ops');
    const upgraded = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      records: Array<Record<string, unknown>>;
    };
    assert.equal(upgraded.schema, 11);
    assert.deepEqual(upgraded.records[0]?.['nearDueAlarmAck'], {
      deadlineAt: 20_000,
      acknowledgedAt: 10_500,
      acknowledgedBy: 'ops',
    });

    writeLedger(file, [
      storedRecord({
        id: 'pending-ack',
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 10_500, acknowledgedBy: 'ops' },
      }),
      storedRecord({
        id: 'pending-snooze',
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 15_000, snoozedBy: 'ops' },
      }),
      storedRecord({
        id: 'expired-ack',
        state: 'expired',
        expiredAt: 20_000,
        expiredAlarmDeadlineAt: 20_000,
        expiredAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 21_000, acknowledgedBy: 'sre' },
      }),
      storedRecord({
        id: 'expired-snooze',
        state: 'expired',
        expiredAt: 20_000,
        expiredAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 25_000, snoozedBy: 'sre' },
      }),
    ]);
    const valid = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    assert.equal(valid.get('pending-ack')?.nearDueAlarmAck?.acknowledgedBy, 'ops');
    assert.equal(valid.get('pending-snooze')?.nearDueAlarmSnooze?.snoozedUntil, 15_000);
    assert.equal(valid.get('expired-ack')?.expiredAlarmAck?.acknowledgedBy, 'sre');
    assert.equal(valid.get('expired-snooze')?.expiredAlarmSnooze?.snoozedUntil, 25_000);

    const corrupt: Array<{ readonly label: string; readonly schema?: number; readonly record: Record<string, unknown> }> = [];
    const push = (label: string, record: Record<string, unknown>, schema = 9): void => {
      corrupt.push({ label, record, schema });
    };
    const deliveredPending = {
      nearDueAlarmDeadlineAt: 20_000,
      nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 10_500 },
    };
    const expiredBase = {
      state: 'expired',
      expiredAt: 20_000,
      expiredAlarmDeadlineAt: 20_000,
    };
    const snoozedPending = { nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 15_000 } };
    const expiredSnoozeBase = {
      state: 'expired',
      expiredAt: 20_000,
      expiredAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 25_000 },
    };
    push('ack on schema 8', storedRecord(deliveredPending), 8);
    push('snooze on schema 8', storedRecord(snoozedPending), 8);
    push('ack is null', storedRecord({ nearDueAlarmDeadlineAt: 20_000, nearDueAlarmAck: null }));
    push('ack is array', storedRecord({ nearDueAlarmDeadlineAt: 20_000, nearDueAlarmAck: [] }));
    push(
      'ack extra key',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 10_500, extra: 1 },
      }),
    );
    push(
      'ack missing deadline',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { acknowledgedAt: 10_500 },
      }),
    );
    push(
      'ack string deadline',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: '20000', acknowledgedAt: 10_500 },
      }),
    );
    push(
      'ack deadline before request',
      storedRecord({
        nearDueAlarmDeadlineAt: 9_999,
        nearDueAlarmAck: { deadlineAt: 9_999, acknowledgedAt: 10_500 },
      }),
    );
    push(
      'ack marker mismatch',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: 20_001, acknowledgedAt: 10_500 },
      }),
    );
    push(
      'ack missing timestamp',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: 20_000 },
      }),
    );
    push(
      'ack fractional timestamp',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 10.5 },
      }),
    );
    push(
      'ack timestamp before request',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 9_999 },
      }),
    );
    push(
      'ack empty actor',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 10_500, acknowledgedBy: '' },
      }),
    );
    push(
      'ack long actor',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: {
          deadlineAt: 20_000,
          acknowledgedAt: 10_500,
          acknowledgedBy: 'x'.repeat(129),
        },
      }),
    );
    push(
      'ack numeric actor',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 10_500, acknowledgedBy: 9 },
      }),
    );
    push(
      'ack without delivered marker',
      storedRecord({ nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 10_500 } }),
    );
    push(
      'near-due ack on expired record',
      storedRecord({ ...expiredBase, nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 21_000 } }),
    );
    push(
      'expired ack on pending record',
      storedRecord({
        expiredAlarmDeadlineAt: 20_000,
        expiredAt: 20_000,
        expiredAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 21_000 },
      }),
    );
    push(
      'expired ack without expiredAt',
      storedRecord({
        state: 'expired',
        expiredAlarmDeadlineAt: 20_000,
        expiredAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 21_000 },
      }),
    );
    push(
      'expired ack wrong expiredAt',
      storedRecord({
        ...expiredBase,
        expiredAlarmAck: { deadlineAt: 19_999, acknowledgedAt: 21_000 },
      }),
    );
    push(
      'expired ack marker mismatch',
      storedRecord({
        ...expiredBase,
        expiredAlarmDeadlineAt: 19_999,
        expiredAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 21_000 },
      }),
    );
    push(
      'expired ack without marker',
      storedRecord({
        state: 'expired',
        expiredAt: 20_000,
        expiredAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 21_000 },
      }),
    );
    push('snooze is null', storedRecord({ nearDueAlarmSnooze: null }));
    push('snooze is array', storedRecord({ nearDueAlarmSnooze: [] }));
    push(
      'snooze extra key',
      storedRecord({
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 15_000, extra: true },
      }),
    );
    push(
      'snooze missing deadline',
      storedRecord({ nearDueAlarmSnooze: { snoozedUntil: 15_000 } }),
    );
    push(
      'snooze string deadline',
      storedRecord({ nearDueAlarmSnooze: { deadlineAt: '20000', snoozedUntil: 15_000 } }),
    );
    push(
      'snooze deadline before request',
      storedRecord({
        nearDueAlarmSnooze: { deadlineAt: 9_999, snoozedUntil: 15_000 },
      }),
    );
    push(
      'snooze missing until',
      storedRecord({ nearDueAlarmSnooze: { deadlineAt: 20_000 } }),
    );
    push(
      'snooze fractional until',
      storedRecord({
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 15.5 },
      }),
    );
    push(
      'snooze until before request',
      storedRecord({
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 9_999 },
      }),
    );
    push(
      'snooze empty actor',
      storedRecord({
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 15_000, snoozedBy: '' },
      }),
    );
    push(
      'snooze long actor',
      storedRecord({
        nearDueAlarmSnooze: {
          deadlineAt: 20_000,
          snoozedUntil: 15_000,
          snoozedBy: 'x'.repeat(129),
        },
      }),
    );
    push(
      'snooze numeric actor',
      storedRecord({
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 15_000, snoozedBy: 3 },
      }),
    );
    push(
      'near-due snooze on delivered window',
      storedRecord({
        nearDueAlarmDeadlineAt: 20_000,
        ...snoozedPending,
      }),
    );
    push(
      'near-due snooze on expired record',
      storedRecord({ ...expiredBase, ...snoozedPending }),
    );
    push(
      'expired snooze on pending record',
      storedRecord({
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 25_000 },
        expiredAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 25_000 },
      }),
    );
    push(
      'expired snooze without expiredAt',
      storedRecord({
        state: 'expired',
        expiredAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 25_000 },
      }),
    );
    push(
      'expired snooze wrong expiredAt',
      storedRecord({
        state: 'expired',
        expiredAt: 20_000,
        expiredAlarmSnooze: { deadlineAt: 19_999, snoozedUntil: 25_000 },
      }),
    );
    push(
      'expired snooze on delivered window',
      storedRecord({
        ...expiredBase,
        expiredAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 25_000 },
      }),
    );
    for (const entry of corrupt) {
      writeLedger(file, [entry.record], entry.schema);
      assert.throws(
        () => new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock }),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
        entry.label,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm transitions and expiry projections clear stale acknowledgements and snoozes', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-snooze-transitions-'));
  try {
    const file = join(root, EXTENSION_APPROVAL_FILE);
    let clock = 10_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    const open = (id: string, action: 'install' | 'load' = 'install'): void => {
      ledger.open({
        id,
        slotId: 'ai',
        action,
        version: '1.0.0',
        nodeId: 'node-a',
        details: { version: '1.0.0' },
        requestedAt: 10_000,
      });
    };
    open('rejected');
    open('approved');
    open('escalated');
    open('expired-projected');
    open('snoozed-expired', 'load');

    ledger.markAlarmed('rejected', 'near-due', 20_000);
    ledger.acknowledgeAlarm('rejected', 'near-due', 20_000, 'ops');
    ledger.decide('rejected', { state: 'rejected', decidedAt: 10_100, decidedBy: 'ops' });
    assert.equal(ledger.get('rejected')?.nearDueAlarmAck, undefined);
    assert.equal(ledger.get('rejected')?.nearDueAlarmDeadlineAt, 20_000);

    ledger.markAlarmed('approved', 'near-due', 20_000);
    ledger.acknowledgeAlarm('approved', 'near-due', 20_000);
    ledger.decide('approved', { state: 'approved', decidedAt: 10_100, decidedBy: 'ops' });
    assert.equal(ledger.get('approved')?.nearDueAlarmAck, undefined);

    ledger.snoozeAlarm('escalated', 'near-due', 20_000, 3_000, 'ops');
    ledger.markEscalated(
      'escalated',
      10_200,
      'director',
      { requiredApprovals: 1, ttlMs: 20_000, forbidSelfApproval: false },
      1,
    );
    assert.equal(ledger.get('escalated')?.nearDueAlarmSnooze, undefined);
    assert.equal(ledger.get('escalated')?.nearDueAlarmAck, undefined);

    ledger.markAlarmed('expired-projected', 'near-due', 20_000);
    ledger.acknowledgeAlarm('expired-projected', 'near-due', 20_000, 'ops');
    ledger.snoozeAlarm('snoozed-expired', 'near-due', 20_000, 5_000, 'ops');
    clock = 20_001;
    const expired = ledger.get('expired-projected');
    assert.equal(expired?.state, 'expired');
    assert.equal(expired?.nearDueAlarmAck, undefined);
    assert.equal(expired?.nearDueAlarmDeadlineAt, 20_000);
    const snoozedExpired = ledger.get('snoozed-expired');
    assert.equal(snoozedExpired?.state, 'expired');
    assert.equal(snoozedExpired?.nearDueAlarmSnooze, undefined);
    const reloaded = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    assert.equal(reloaded.get('rejected')?.nearDueAlarmAck, undefined);
    assert.equal(reloaded.get('expired-projected')?.nearDueAlarmAck, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle surface, control routes and observation expose acknowledgements and snoozes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-snooze-surface-'));
  try {
    const calls: string[] = [];
    const surface = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-alarm-snooze',
        rootDirectory: join(root, 'root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: gate({
            alarm: (_request, alarm) => {
              calls.push(`${alarm.kind}:${alarm.deadlineAt}`);
            },
          }),
          ttlMs: 300_000,
          nearDueMs: 600_000,
          alarms: { intervalMs: 3_600_000, backoffMs: 0 },
        },
      },
      join(root, 'default'),
    );
    try {
      const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
      if (pending.status !== 'pending') assert.fail('expected pending approval');
      const approvalId = pending.approval.id;
      const deadlineAt = pending.approval.deadlineAt;
      const before = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.equal(before?.approvals[0]?.nearDueAlarmAcknowledgedAt, null);
      assert.equal(before?.approvals[0]?.nearDueAlarmSnoozedUntil, null);
      assert.equal(before?.approvals[0]?.expiredAlarmAcknowledgedAt, null);
      assert.equal(before?.approvals[0]?.expiredAlarmSnoozedUntil, null);

      assert.equal(await surface.deliverApprovalAlarms(), 1);
      assert.deepEqual(calls, [`near-due:${deadlineAt}`]);
      const acked = surface.acknowledgeApprovalAlarm(approvalId, 'near-due', deadlineAt, 'ops');
      assert.equal(acked.nearDueAlarmAck?.acknowledgedBy, 'ops');
      const ackedObservation = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.equal(
        ackedObservation?.approvals[0]?.nearDueAlarmAcknowledgedAt,
        acked.nearDueAlarmAck?.acknowledgedAt ?? null,
      );
      assert.equal(typeof ackedObservation?.approvals[0]?.nearDueAlarmAcknowledgedAt, 'number');
    } finally {
      surface.close();
    }

    const snoozeSurface = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-alarm-snooze-only',
        rootDirectory: join(root, 'snooze-root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: gate({ alarm: () => {} }),
          ttlMs: 300_000,
          nearDueMs: 600_000,
          alarms: { intervalMs: 3_600_000, backoffMs: 0 },
        },
      },
      join(root, 'snooze-default'),
    );
    try {
      const pending = await snoozeSurface.install('ai', { version: '1.0.0' }, 'alice');
      if (pending.status !== 'pending') assert.fail('expected pending approval');
      const deadlineAt = pending.approval.deadlineAt;
      const snoozeStart = Date.now();
      const snoozed = snoozeSurface.snoozeApprovalAlarm(
        pending.approval.id,
        'near-due',
        deadlineAt,
        60_600,
        'sre',
      );
      const snoozeEnd = Date.now();
      const snoozedUntilValue = snoozed.nearDueAlarmSnooze?.snoozedUntil ?? 0;
      assert.ok(snoozedUntilValue >= snoozeStart + 60_600);
      assert.ok(snoozedUntilValue <= snoozeEnd + 60_606);
      const snoozedObservation = observeExtensionLifecycle({
        lifecycle: snoozeSurface,
        upgrades: null,
      });
      assert.equal(snoozedObservation?.approvals[0]?.nearDueAlarmSnoozedUntil, snoozedUntilValue);
      assert.equal(snoozedObservation?.approvals[0]?.nearDueAlarmAcknowledgedAt, null);
      assert.equal(snoozedObservation?.approvals[0]?.expiredAlarmAcknowledgedAt, null);
      assert.equal(snoozedObservation?.approvals[0]?.expiredAlarmSnoozedUntil, null);
      assert.equal(await snoozeSurface.deliverApprovalAlarms(), 0);
    } finally {
      snoozeSurface.close();
    }

    const httpDir = join(root, 'http');
    const server = createNovaServer(
      parseUserConfig({
        dataDir: httpDir,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      {
        extensionLifecycle: {
          nodeId: 'node-alarm-snooze-http',
          registries: [{ url: 'http://127.0.0.1:9' }],
          approvals: {
            gate: gate({ alarm: () => {} }),
            ttlMs: 300_000,
            nearDueMs: 600_000,
            alarms: { intervalMs: 3_600_000, backoffMs: 0 },
          },
        },
      },
    );
    const listening = await server.listen();
    const base = `http://${listening.host}:${listening.port}`;
    try {
      const pending = await call(base, 'POST', '/control/extensions/lifecycle/ai/install', {
        version: '1.0.0',
      });
      assert.equal(pending.status, 202, pending.text);
      const approval = (pending.json?.['results'] as { approval: Record<string, unknown> }).approval;
      const approvalId = String(approval['id']);
      const deadlineAt = approval['deadlineAt'] as number;

      const badSnooze = await call(
        base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/alarms/snooze`,
        { kind: 'late', deadlineAt, snoozeMs: 50 },
      );
      assert.equal(badSnooze.status, 400, badSnooze.text);
      const unknownAck = await call(
        base,
        'POST',
        '/control/extensions/lifecycle/approvals/unknown/alarms/ack',
        { kind: 'near-due', deadlineAt },
      );
      assert.equal(unknownAck.status, 404, unknownAck.text);
      const earlyAck = await call(
        base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/alarms/ack`,
        { kind: 'near-due', deadlineAt },
      );
      assert.equal(earlyAck.status, 409, earlyAck.text);

      const snoozed = await call(
        base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/alarms/snooze`,
        { kind: 'near-due', deadlineAt, snoozeMs: 500, snoozedBy: 'ops' },
      );
      assert.equal(snoozed.status, 200, snoozed.text);
      const snoozedApproval = (snoozed.json?.['results'] as { approval: Record<string, unknown> })
        .approval;
      const snoozeRecord = snoozedApproval['nearDueAlarmSnooze'] as Record<string, unknown>;
      assert.equal(snoozeRecord['snoozedBy'], 'ops');
      const snoozedUntil = snoozeRecord['snoozedUntil'] as number;
      assert.ok(snoozedUntil >= Date.now());
      const blocked = await call(base, 'POST', '/control/extensions/lifecycle/approvals/alarms');
      assert.equal(blocked.status, 200, blocked.text);
      assert.equal((blocked.json?.['results'] as { delivered: number }).delivered, 0);
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, snoozedUntil - Date.now() + 5)));
      const delivered = await call(base, 'POST', '/control/extensions/lifecycle/approvals/alarms');
      assert.equal(delivered.status, 200, delivered.text);
      assert.equal((delivered.json?.['results'] as { delivered: number }).delivered, 1);
      const acked = await call(
        base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/alarms/ack`,
        { kind: 'near-due', deadlineAt, acknowledgedBy: 'boss' },
      );
      assert.equal(acked.status, 200, acked.text);
      const ackedApproval = (acked.json?.['results'] as { approval: Record<string, unknown> })
        .approval;
      const ackRecord = ackedApproval['nearDueAlarmAck'] as Record<string, unknown>;
      assert.equal(ackRecord['acknowledgedBy'], 'boss');
      const duplicateAck = await call(
        base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/alarms/ack`,
        { kind: 'near-due', deadlineAt },
      );
      assert.equal(duplicateAck.status, 409, duplicateAck.text);
      const deliveredSnooze = await call(
        base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/alarms/snooze`,
        { kind: 'near-due', deadlineAt, snoozeMs: 50 },
      );
      assert.equal(deliveredSnooze.status, 409, deliveredSnooze.text);
      const badQuery = await call(
        base,
        'POST',
        `/control/extensions/lifecycle/approvals/${approvalId}/alarms/ack?wait=1`,
        { kind: 'near-due', deadlineAt },
      );
      assert.equal(badQuery.status, 400, badQuery.text);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('observation ignores acknowledgements and snoozes that belong to another window', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-snooze-observe-'));
  try {
    const file = join(root, EXTENSION_APPROVAL_FILE);
    const now = Date.now();
    writeLedger(file, [
      storedRecord({
        id: 'pending-ack-match',
        requestedAt: now - 1_000,
        ttlMs: 200_000,
        nearDueAlarmDeadlineAt: now + 199_000,
        nearDueAlarmAck: { deadlineAt: now + 199_000, acknowledgedAt: now - 500, acknowledgedBy: 'ops' },
      }),
      storedRecord({
        id: 'pending-snooze-match',
        requestedAt: now - 1_000,
        ttlMs: 200_000,
        nearDueAlarmSnooze: { deadlineAt: now + 199_000, snoozedUntil: now + 600_000, snoozedBy: 'ops' },
      }),
      storedRecord({
        id: 'pending-ack-stale',
        requestedAt: now - 50_000,
        ttlMs: 10_000,
        escalatedAt: now - 20_000,
        escalatedTemplate: 'director',
        escalationCount: 1,
        nearDueAlarmDeadlineAt: now - 40_000,
        nearDueAlarmAck: { deadlineAt: now - 40_000, acknowledgedAt: now - 39_000 },
      }),
      storedRecord({
        id: 'pending-snooze-stale',
        requestedAt: now - 50_000,
        ttlMs: 10_000,
        escalatedAt: now - 20_000,
        escalatedTemplate: 'director',
        escalationCount: 1,
        nearDueAlarmSnooze: { deadlineAt: now - 40_000, snoozedUntil: now + 600_000 },
      }),
      storedRecord({
        id: 'expired-ack-match',
        state: 'expired',
        requestedAt: now - 10_000,
        ttlMs: 5_000,
        expiredAt: now - 5_000,
        expiredAlarmDeadlineAt: now - 5_000,
        expiredAlarmAck: { deadlineAt: now - 5_000, acknowledgedAt: now - 4_000, acknowledgedBy: 'sre' },
      }),
      storedRecord({
        id: 'expired-snooze-match',
        state: 'expired',
        requestedAt: now - 10_000,
        ttlMs: 5_000,
        expiredAt: now - 5_000,
        expiredAlarmSnooze: { deadlineAt: now - 5_000, snoozedUntil: now + 60_000, snoozedBy: 'sre' },
      }),
      storedRecord({
        id: 'expired-ack-stale',
        state: 'expired',
        requestedAt: now - 50_000,
        ttlMs: 10_000,
        escalatedAt: now - 20_000,
        escalatedTemplate: 'director',
        escalationCount: 1,
        expiredAt: now - 40_000,
        expiredAlarmDeadlineAt: now - 40_000,
        expiredAlarmAck: { deadlineAt: now - 40_000, acknowledgedAt: now - 39_000 },
      }),
      storedRecord({
        id: 'expired-snooze-stale',
        state: 'expired',
        requestedAt: now - 50_000,
        ttlMs: 10_000,
        escalatedAt: now - 20_000,
        escalatedTemplate: 'director',
        escalationCount: 1,
        expiredAt: now - 40_000,
        expiredAlarmSnooze: { deadlineAt: now - 40_000, snoozedUntil: now + 60_000 },
      }),
    ]);
    const surface = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-alarm-snooze-observe',
        rootDirectory: join(root, 'root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
      },
      join(root, 'default'),
      { approvalFile: file },
    );
    try {
      const observation = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.ok(observation !== null);
      const byId = new Map(observation.approvals.map((approval) => [approval.id, approval]));
      assert.equal(byId.get('pending-ack-match')?.nearDueAlarmAcknowledgedAt, now - 500);
      assert.equal(byId.get('pending-ack-match')?.nearDueAlarmSnoozedUntil, null);
      assert.equal(byId.get('pending-snooze-match')?.nearDueAlarmSnoozedUntil, now + 600_000);
      assert.equal(byId.get('pending-snooze-match')?.nearDueAlarmAcknowledgedAt, null);
      assert.equal(byId.get('pending-ack-stale')?.nearDueAlarmAcknowledgedAt, null);
      assert.equal(byId.get('pending-snooze-stale')?.nearDueAlarmSnoozedUntil, null);
      assert.equal(byId.get('expired-ack-match')?.expiredAlarmAcknowledgedAt, now - 4_000);
      assert.equal(byId.get('expired-ack-match')?.expiredAlarmSnoozedUntil, null);
      assert.equal(byId.get('expired-snooze-match')?.expiredAlarmSnoozedUntil, now + 60_000);
      assert.equal(byId.get('expired-snooze-match')?.expiredAlarmAcknowledgedAt, null);
      assert.equal(byId.get('expired-ack-stale')?.expiredAlarmAcknowledgedAt, null);
      assert.equal(byId.get('expired-snooze-stale')?.expiredAlarmSnoozedUntil, null);
    } finally {
      surface.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
