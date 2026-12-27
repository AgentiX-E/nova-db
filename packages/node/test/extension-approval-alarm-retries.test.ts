import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_BACKOFF_MS,
  DEFAULT_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS,
  EXTENSION_APPROVAL_FILE,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalAlarmNotifier,
  ExtensionApprovalLedger,
  MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS,
  MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS,
  MIN_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS,
  parseExtensionApprovalSettings,
  type ExtensionLifecycleApprovalAlarm,
  type ExtensionLifecycleApprovalRequest,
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

function isConfigPath(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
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
    requestedAt: 1_000,
    requiredApprovals: 1,
    signatures: [],
    ...extra,
  };
}

interface AlarmCall {
  readonly request: ExtensionLifecycleApprovalRequest;
  readonly alarm: ExtensionLifecycleApprovalAlarm;
}

test('approval alarm retry settings validate bounds and resolve defaults', () => {
  assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS, 3);
  assert.equal(MIN_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS, 1);
  assert.equal(MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS, 10);
  assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_BACKOFF_MS, 1_000);
  assert.equal(MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS, 3_600_000);
  const alarm = (): void => {};
  const defaults = parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: {} });
  assert.deepEqual(defaults.alarms, {
    intervalMs: 30_000,
    nearDue: true,
    expired: true,
    maxAttempts: 3,
    backoffMs: 1_000,
    defaultSnoozeMs: 300_000,
    snoozeTemplates: {},
    quietWindows: [],
  });
  assert.equal(Object.isFrozen(defaults.alarms), true);
  const minimal = parseExtensionApprovalSettings({
    gate: gate({ alarm }),
    alarms: { maxAttempts: MIN_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS, backoffMs: 0 },
  });
  assert.equal(minimal.alarms?.maxAttempts, 1);
  assert.equal(minimal.alarms?.backoffMs, 0);
  const widest = parseExtensionApprovalSettings({
    gate: gate({ alarm }),
    alarms: {
      maxAttempts: MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS,
      backoffMs: MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS,
    },
  });
  assert.equal(widest.alarms?.maxAttempts, MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS);
  assert.equal(widest.alarms?.backoffMs, MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS);
  for (const maxAttempts of [null, '3', 1.5, 0, MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS + 1]) {
    assert.throws(
      () => parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: { maxAttempts } }),
      isConfigPath('extensionLifecycle.approvals.alarms.maxAttempts'),
    );
  }
  for (const backoffMs of [null, '1000', 1.5, -1, MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS + 1]) {
    assert.throws(
      () => parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: { backoffMs } }),
      isConfigPath('extensionLifecycle.approvals.alarms.backoffMs'),
    );
  }
});

test('alarm notifier validates retry options and exposes defaults and overrides', () => {
  const ledger = new ExtensionApprovalLedger({ now: () => 1_000 });
  const alarm = (): void => {};
  for (const maxAttempts of [null, '3', 1.5, 0, MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS + 1]) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmNotifier({
          ledger,
          gate: gate({ alarm }),
          maxAttempts: maxAttempts as never,
        }),
      isConfigPath('extensionApprovalAlarm.maxAttempts'),
    );
  }
  for (const backoffMs of [null, '1000', 1.5, -1, MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS + 1]) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmNotifier({
          ledger,
          gate: gate({ alarm }),
          backoffMs: backoffMs as never,
        }),
      isConfigPath('extensionApprovalAlarm.backoffMs'),
    );
  }
  const defaults = new ExtensionApprovalAlarmNotifier({ ledger, gate: gate({ alarm }) });
  assert.equal(defaults.maxAttempts, DEFAULT_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS);
  assert.equal(defaults.backoffMs, DEFAULT_EXTENSION_APPROVAL_ALARM_BACKOFF_MS);
  const custom = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: gate({ alarm }),
    maxAttempts: 1,
    backoffMs: 0,
  });
  assert.equal(custom.maxAttempts, 1);
  assert.equal(custom.backoffMs, 0);
});

test('approval ledger alarm retry state persists across schema 7, migrates and rejects malformed state', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approval-alarm-retry-ledger-'));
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

    for (const kind of ['later', 1, null]) {
      assert.throws(
        () => ledger.markAlarmFailed('a1', kind as never, 20_000, 11_000),
        isCode('E_VALIDATION_FAILED'),
      );
    }
    for (const deadlineAt of ['20000', 1.5, -1, null]) {
      assert.throws(
        () => ledger.markAlarmFailed('a1', 'near-due', deadlineAt as never, 11_000),
        isCode('E_VALIDATION_FAILED'),
      );
    }
    for (const retryAt of ['11000', 1.5, -1, null]) {
      assert.throws(
        () => ledger.markAlarmFailed('a1', 'near-due', 20_000, retryAt as never),
        isCode('E_VALIDATION_FAILED'),
      );
    }
    assert.throws(
      () => ledger.markAlarmFailed('missing', 'near-due', 20_000, 11_000),
      isCode('E_NOT_FOUND'),
    );
    assert.throws(
      () => ledger.markAlarmFailed('a1', 'near-due', 9_999, 11_000),
      isCode('E_VALIDATION_FAILED'),
    );
    assert.throws(
      () => ledger.markAlarmFailed('a1', 'near-due', 20_001, 11_000),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
        (error as NovaError).context?.['currentDeadlineAt'] === 20_000,
    );
    assert.throws(
      () => ledger.markAlarmFailed('a1', 'expired', 20_000, 11_000),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );

    const first = ledger.markAlarmFailed('a1', 'near-due', 20_000, 11_000);
    assert.equal(Object.isFrozen(first.nearDueAlarmRetry), true);
    assert.deepEqual({ ...first.nearDueAlarmRetry }, {
      deadlineAt: 20_000,
      attempts: 1,
      retryAt: 11_000,
    });
    const second = ledger.markAlarmFailed('a1', 'near-due', 20_000, 13_000);
    assert.deepEqual({ ...second.nearDueAlarmRetry }, {
      deadlineAt: 20_000,
      attempts: 2,
      retryAt: 13_000,
    });
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(stored.schema, 11);
    assert.equal(stored.schema, EXTENSION_APPROVAL_STORE_SCHEMA);
    assert.deepEqual(stored.records[0]?.['nearDueAlarmRetry'], {
      deadlineAt: 20_000,
      attempts: 2,
      retryAt: 13_000,
    });
    const reloaded = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => 10_000 });
    assert.deepEqual({ ...reloaded.get('a1')?.nearDueAlarmRetry }, {
      deadlineAt: 20_000,
      attempts: 2,
      retryAt: 13_000,
    });
    assert.equal(reloaded.get('a1')?.nearDueAlarmDeadlineAt, undefined);

    const marked = ledger.markAlarmed('a1', 'near-due', 20_000);
    assert.equal(marked.nearDueAlarmRetry, undefined);
    assert.equal(marked.nearDueAlarmDeadlineAt, 20_000);
    assert.equal(
      (JSON.parse(readFileSync(file, 'utf8')) as {
        records: readonly Record<string, unknown>[];
      }).records[0]?.['nearDueAlarmRetry'],
      undefined,
    );
    assert.throws(
      () => ledger.markAlarmFailed('a1', 'near-due', 20_000, 21_000),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );

    // Escalation moves the deadline and starts a fresh attempt budget.
    ledger.markAlarmFailed('a2', 'near-due', 20_000, 11_000);
    const escalated = ledger.markEscalated(
      'a2',
      12_000,
      'review',
      { requiredApprovals: 1, ttlMs: 5_000, forbidSelfApproval: false },
      1,
    );
    assert.equal(escalated.nearDueAlarmRetry, undefined);
    assert.equal(ledger.deadlineAt(escalated), 17_000);
    const restarted = ledger.markAlarmFailed('a2', 'near-due', 17_000, 18_000);
    assert.deepEqual({ ...restarted.nearDueAlarmRetry }, {
      deadlineAt: 17_000,
      attempts: 1,
      retryAt: 18_000,
    });

    // Expired alarms retry on their own window and clear the retry on success.
    clock = 25_000;
    assert.equal(ledger.get('a1')?.state, 'expired');
    const expiredFailure = ledger.markAlarmFailed('a1', 'expired', 20_000, 30_000);
    assert.equal(expiredFailure.state, 'expired');
    assert.deepEqual({ ...expiredFailure.expiredAlarmRetry }, {
      deadlineAt: 20_000,
      attempts: 1,
      retryAt: 30_000,
    });
    const expiredSecond = ledger.markAlarmFailed('a1', 'expired', 20_000, 32_000);
    assert.deepEqual({ ...expiredSecond.expiredAlarmRetry }, {
      deadlineAt: 20_000,
      attempts: 2,
      retryAt: 32_000,
    });
    assert.throws(
      () => ledger.markAlarmFailed('a1', 'expired', 19_999, 30_000),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
        (error as NovaError).context?.['expiredAt'] === 20_000,
    );
    const expiredMarked = ledger.markAlarmed('a1', 'expired', 20_000);
    assert.equal(expiredMarked.expiredAlarmDeadlineAt, 20_000);
    assert.equal(expiredMarked.expiredAlarmRetry, undefined);
    assert.throws(
      () => ledger.markAlarmFailed('a1', 'expired', 20_000, 33_000),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );

    // Schema 7 loads without retry state and upgrades on the next write.
    const legacyFile = join(root, 'legacy.json');
    writeFileSync(
      legacyFile,
      JSON.stringify({ schema: 7, records: [storedRecord({ id: 'legacy' })] }),
    );
    const legacy = new ExtensionApprovalLedger({ file: legacyFile, ttlMs: 10_000, now: () => 1_500 });
    assert.equal(legacy.get('legacy')?.nearDueAlarmRetry, undefined);
    legacy.markAlarmFailed('legacy', 'near-due', 11_000, 2_000);
    const upgraded = JSON.parse(readFileSync(legacyFile, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(upgraded.schema, EXTENSION_APPROVAL_STORE_SCHEMA);
    assert.deepEqual(upgraded.records[0]?.['nearDueAlarmRetry'], {
      deadlineAt: 11_000,
      attempts: 1,
      retryAt: 2_000,
    });

    // Schema 6 ledgers with explicit escalation counts load and upgrade.
    const compatFile = join(root, 'compat.json');
    writeFileSync(
      compatFile,
      JSON.stringify({
        schema: 6,
        records: [
          storedRecord({
            id: 'v6',
            ttlMs: 5_000,
            escalatedAt: 1_500,
            escalatedTemplate: 'senior',
            escalationCount: 2,
          }),
        ],
      }),
    );
    const fromV6 = new ExtensionApprovalLedger({ file: compatFile, now: () => 2_000 });
    assert.equal(fromV6.get('v6')?.escalationCount, 2);
    assert.equal(fromV6.get('v6')?.escalatedTemplate, 'senior');
    fromV6.markAlarmFailed('v6', 'near-due', 6_500, 2_100);
    const upgradedV6 = JSON.parse(readFileSync(compatFile, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(upgradedV6.schema, EXTENSION_APPROVAL_STORE_SCHEMA);
    assert.equal(upgradedV6.records[0]?.['escalationCount'], 2);
    assert.equal(upgradedV6.records[0]?.['escalatedTemplate'], 'senior');

    // Malformed retry state rejects the whole document as corrupt.
    const badFile = join(root, 'bad.json');
    const caseDoc = (
      extra: Readonly<Record<string, unknown>>,
      schema = EXTENSION_APPROVAL_STORE_SCHEMA,
    ): string =>
      JSON.stringify({
        schema,
        ...(schema === EXTENSION_APPROVAL_STORE_SCHEMA ? { alarmActivity: [] } : {}),
        records: [storedRecord({ id: 'bad', requestedAt: 1_000, ...extra })],
      });
    const retry = { deadlineAt: 2_000, attempts: 1, retryAt: 3_000 };
    for (const doc of [
      caseDoc({ nearDueAlarmRetry: retry }, 7),
      caseDoc({ nearDueAlarmRetry: 'retry' }),
      caseDoc({ nearDueAlarmRetry: [] }),
      caseDoc({ nearDueAlarmRetry: null }),
      caseDoc({ nearDueAlarmRetry: { ...retry, extra: true } }),
      caseDoc({ nearDueAlarmRetry: { deadlineAt: 2_000, attempts: 1 } }),
      caseDoc({ nearDueAlarmRetry: { ...retry, attempts: 0 } }),
      caseDoc({ nearDueAlarmRetry: { ...retry, attempts: 1.5 } }),
      caseDoc({ nearDueAlarmRetry: { ...retry, attempts: '1' } }),
      caseDoc({ nearDueAlarmRetry: { ...retry, attempts: 1_001 } }),
      caseDoc({ nearDueAlarmRetry: { ...retry, retryAt: -1 } }),
      caseDoc({ nearDueAlarmRetry: { ...retry, retryAt: 1.5 } }),
      caseDoc({ nearDueAlarmRetry: { ...retry, retryAt: '3000' } }),
      caseDoc({ nearDueAlarmRetry: { ...retry, deadlineAt: 500 } }),
      caseDoc({ nearDueAlarmRetry: { ...retry, deadlineAt: 2.5 } }),
      caseDoc({
        state: 'expired',
        expiredAt: 2_000,
        nearDueAlarmRetry: { deadlineAt: 2_000, attempts: 1, retryAt: 3_000 },
      }),
      caseDoc({ expiredAlarmRetry: retry }),
      caseDoc({
        state: 'expired',
        expiredAt: 2_000,
        expiredAlarmRetry: { deadlineAt: 2_001, attempts: 1, retryAt: 3_000 },
      }),
      caseDoc({
        state: 'expired',
        expiredAlarmRetry: { deadlineAt: 2_000, attempts: 1, retryAt: 3_000 },
      }),
      caseDoc({ nearDueAlarmDeadlineAt: 2_000, nearDueAlarmRetry: retry }),
      caseDoc({
        state: 'expired',
        expiredAt: 2_000,
        expiredAlarmDeadlineAt: 2_000,
        expiredAlarmRetry: retry,
      }),
    ]) {
      writeFileSync(badFile, doc);
      assert.throws(
        () => new ExtensionApprovalLedger({ file: badFile }),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
        doc,
      );
    }
    writeFileSync(badFile, caseDoc({ nearDueAlarmRetry: retry }));
    const validRetry = new ExtensionApprovalLedger({
      file: badFile,
      ttlMs: 10_000,
      now: () => 1_500,
    });
    assert.deepEqual({ ...validRetry.get('bad')?.nearDueAlarmRetry }, retry);
    writeFileSync(
      badFile,
      caseDoc({
        state: 'expired',
        expiredAt: 2_000,
        expiredAlarmRetry: { deadlineAt: 2_000, attempts: 2, retryAt: 3_500 },
      }),
    );
    const validExpiredRetry = new ExtensionApprovalLedger({
      file: badFile,
      ttlMs: 10_000,
      now: () => 2_500,
    });
    assert.deepEqual({ ...validExpiredRetry.get('bad')?.expiredAlarmRetry }, {
      deadlineAt: 2_000,
      attempts: 2,
      retryAt: 3_500,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm retry counter refuses attempts beyond the storage bound', () => {
  const ledger = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => 1_000 });
  ledger.open({
    id: 'limit',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: 0,
    ttlMs: 10_000,
  });
  for (let attempt = 1; attempt <= 1_000; attempt += 1) {
    const record = ledger.markAlarmFailed('limit', 'near-due', 10_000, 1_000 + attempt);
    assert.equal(record.nearDueAlarmRetry?.attempts, attempt);
  }
  assert.throws(
    () => ledger.markAlarmFailed('limit', 'near-due', 10_000, 3_000),
    isCode('E_EXTENSION_APPROVAL_LIMIT'),
  );
});

test('alarm notifier retries failed deliveries with exponential backoff and stops at the budget', async () => {
  let clock = 10_000;
  const ledger = new ExtensionApprovalLedger({ ttlMs: 60_000, now: () => clock });
  for (const id of ['a', 'b']) {
    ledger.open({
      id,
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: 10_000,
      ttlMs: 60_000,
    });
  }
  let failA = true;
  let callsA = 0;
  const delivered: AlarmCall[] = [];
  const notifierGate = gate({
    alarm: (request, alarm) => {
      if (request.id === 'a' && failA) {
        callsA += 1;
        throw new Error('alarm sink down');
      }
      delivered.push({ request, alarm });
    },
  });
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: notifierGate,
    nearDueMs: 60_000,
    maxAttempts: 3,
    backoffMs: 1_000,
    now: () => clock,
  });
  assert.equal(await notifier.alarmDueNow(), 1);
  assert.equal(callsA, 1);
  assert.deepEqual({ ...ledger.get('a')?.nearDueAlarmRetry }, {
    deadlineAt: 70_000,
    attempts: 1,
    retryAt: 11_000,
  });
  assert.equal(ledger.get('b')?.nearDueAlarmDeadlineAt, 70_000);
  clock = 10_999;
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(callsA, 1);
  clock = 11_000;
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(callsA, 2);
  assert.deepEqual({ ...ledger.get('a')?.nearDueAlarmRetry }, {
    deadlineAt: 70_000,
    attempts: 2,
    retryAt: 13_000,
  });
  clock = 12_999;
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(callsA, 2);
  clock = 13_000;
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(callsA, 3);
  assert.deepEqual({ ...ledger.get('a')?.nearDueAlarmRetry }, {
    deadlineAt: 70_000,
    attempts: 3,
    retryAt: 17_000,
  });
  // The budget is spent: an available retry instant no longer delivers.
  failA = false;
  clock = 16_999;
  assert.equal(await notifier.alarmDueNow(), 0);
  clock = 17_000;
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(callsA, 3);
  assert.equal(ledger.get('a')?.nearDueAlarmDeadlineAt, undefined);
  assert.equal(ledger.get('a')?.nearDueAlarmRetry?.attempts, 3);
  assert.equal(delivered.length, 1);

  // Zero backoff retries on the next pass and clears the retry on success.
  let clock2 = 10_000;
  const ledger2 = new ExtensionApprovalLedger({ ttlMs: 60_000, now: () => clock2 });
  ledger2.open({
    id: 'r',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: 10_000,
    ttlMs: 60_000,
  });
  let failing = true;
  let calls = 0;
  const notifier2 = new ExtensionApprovalAlarmNotifier({
    ledger: ledger2,
    gate: gate({
      alarm: () => {
        calls += 1;
        if (failing) throw new Error('down');
      },
    }),
    nearDueMs: 60_000,
    maxAttempts: 2,
    backoffMs: 0,
    now: () => clock2,
  });
  assert.equal(await notifier2.alarmDueNow(), 0);
  assert.deepEqual({ ...ledger2.get('r')?.nearDueAlarmRetry }, {
    deadlineAt: 70_000,
    attempts: 1,
    retryAt: 10_000,
  });
  failing = false;
  assert.equal(await notifier2.alarmDueNow(), 1);
  assert.equal(calls, 2);
  assert.equal(ledger2.get('r')?.nearDueAlarmDeadlineAt, 70_000);
  assert.equal(ledger2.get('r')?.nearDueAlarmRetry, undefined);
  assert.equal(await notifier2.alarmDueNow(), 0);

  // Expired alarms retry on their own window and clear on success.
  let clock3 = 5_000;
  const ledger3 = new ExtensionApprovalLedger({ ttlMs: 1_000, now: () => clock3 });
  ledger3.open({
    id: 'e',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: 0,
    ttlMs: 1_000,
  });
  let expiredFailing = true;
  let expiredCalls = 0;
  const notifier3 = new ExtensionApprovalAlarmNotifier({
    ledger: ledger3,
    gate: gate({
      alarm: () => {
        expiredCalls += 1;
        if (expiredFailing) throw new Error('down');
      },
    }),
    maxAttempts: 3,
    backoffMs: 1_000,
    now: () => clock3,
  });
  assert.equal(await notifier3.alarmDueNow(), 0);
  assert.deepEqual({ ...ledger3.get('e')?.expiredAlarmRetry }, {
    deadlineAt: 1_000,
    attempts: 1,
    retryAt: 6_000,
  });
  clock3 = 5_999;
  assert.equal(await notifier3.alarmDueNow(), 0);
  assert.equal(expiredCalls, 1);
  clock3 = 6_000;
  assert.equal(await notifier3.alarmDueNow(), 0);
  assert.equal(expiredCalls, 2);
  assert.deepEqual({ ...ledger3.get('e')?.expiredAlarmRetry }, {
    deadlineAt: 1_000,
    attempts: 2,
    retryAt: 8_000,
  });
  expiredFailing = false;
  clock3 = 8_000;
  assert.equal(await notifier3.alarmDueNow(), 1);
  assert.equal(expiredCalls, 3);
  assert.equal(ledger3.get('e')?.expiredAlarmDeadlineAt, 1_000);
  assert.equal(ledger3.get('e')?.expiredAlarmRetry, undefined);
  assert.equal(await notifier3.alarmDueNow(), 0);
});

test('alarm notifier isolates concurrent approval changes during delivery', async () => {
  let clock = 5_000;
  const ledger = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => clock });
  for (const id of ['decided', 'rejected']) {
    ledger.open({
      id,
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: 0,
      ttlMs: 10_000,
    });
  }
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: gate({
      alarm: (request) => {
        if (request.id === 'decided') {
          ledger.decide('decided', { state: 'approved', decidedAt: 5_000, decidedBy: 'alice' });
          throw new Error('gate failed after the request was approved');
        }
        ledger.decide('rejected', { state: 'rejected', decidedAt: 5_000, decidedBy: 'alice' });
      },
    }),
    nearDueMs: 10_000,
    maxAttempts: 2,
    backoffMs: 0,
    now: () => clock,
  });
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(ledger.get('decided')?.state, 'approved');
  assert.equal(ledger.get('decided')?.nearDueAlarmRetry, undefined);
  assert.equal(ledger.get('rejected')?.state, 'rejected');
  assert.equal(ledger.get('rejected')?.nearDueAlarmDeadlineAt, undefined);
  assert.equal(ledger.get('rejected')?.nearDueAlarmRetry, undefined);
  clock = 6_000;
  assert.equal(await notifier.alarmDueNow(), 0);
});

test('lifecycle surface wires alarm retry settings into observation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-alarm-retry-surface-'));
  try {
    const calls: AlarmCall[] = [];
    let failing = true;
    const alarmGate: ExtensionLifecycleGate = {
      authorize: () => ({ decision: 'pending' }),
      alarm: (request, alarm) => {
        if (failing) throw new Error('alarm sink down');
        calls.push({ request, alarm });
      },
    };
    const surface = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-alarm-retry',
        rootDirectory: join(dir, 'root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: alarmGate,
          ttlMs: 300_000,
          nearDueMs: 600_000,
          alarms: {
            intervalMs: 3_600_000,
            maxAttempts: 2,
            backoffMs: 0,
          },
        },
      },
      join(dir, 'default'),
    );
    try {
      const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
      if (pending.status !== 'pending') assert.fail('expected pending approval');
      const approvalId = pending.approval.id;
      const before = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.equal(before?.approvals[0]?.nearDueAlarmAttempts, 0);
      assert.equal(before?.approvals[0]?.nearDueAlarmRetryAt, null);
      assert.equal(before?.approvals[0]?.expiredAlarmAttempts, 0);
      assert.equal(before?.approvals[0]?.expiredAlarmRetryAt, null);

      assert.equal(await surface.deliverApprovalAlarms(), 0);
      assert.equal(calls.length, 0);
      const record = surface.approval(approvalId);
      assert.equal(record?.nearDueAlarmDeadlineAt, undefined);
      const retry = record?.nearDueAlarmRetry;
      assert.ok(retry !== undefined);
      assert.equal(retry.deadlineAt, pending.approval.deadlineAt);
      assert.equal(retry.attempts, 1);
      assert.equal(typeof retry.retryAt, 'number');
      const failed = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.equal(failed?.approvals[0]?.nearDueAlarmAttempts, 1);
      assert.equal(failed?.approvals[0]?.nearDueAlarmRetryAt, retry.retryAt);
      assert.equal(failed?.approvals[0]?.expiredAlarmAttempts, 0);
      assert.equal(failed?.approvals[0]?.expiredAlarmRetryAt, null);

      failing = false;
      assert.equal(await surface.deliverApprovalAlarms(), 1);
      assert.equal(calls.length, 1);
      assert.equal(surface.approval(approvalId)?.nearDueAlarmDeadlineAt, pending.approval.deadlineAt);
      assert.equal(surface.approval(approvalId)?.nearDueAlarmRetry, undefined);
      const delivered = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.equal(delivered?.approvals[0]?.nearDueAlarmDeadlineAt, pending.approval.deadlineAt);
      assert.equal(delivered?.approvals[0]?.nearDueAlarmAttempts, 0);
      assert.equal(delivered?.approvals[0]?.nearDueAlarmRetryAt, null);
    } finally {
      surface.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('observation ignores retry state that belongs to another window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-alarm-retry-observe-'));
  try {
    const ledgerFile = join(dir, EXTENSION_APPROVAL_FILE);
    const now = Date.now();
    writeFileSync(
      ledgerFile,
      JSON.stringify({
        schema: EXTENSION_APPROVAL_STORE_SCHEMA,        alarmActivity: [],        records: [
          storedRecord({
            id: 'pending-mismatch',
            requestedAt: now,
            ttlMs: 600_000_000,
            nearDueAlarmRetry: { deadlineAt: now, attempts: 3, retryAt: now + 1 },
          }),
          storedRecord({
            id: 'expired-mismatch',
            state: 'expired',
            expiredAt: 2_000,
            ttlMs: 5_000,
            expiredAlarmRetry: { deadlineAt: 2_000, attempts: 2, retryAt: 3_000 },
          }),
          storedRecord({
            id: 'expired-matching',
            state: 'expired',
            requestedAt: now - 10_000,
            expiredAt: now - 5_000,
            ttlMs: 5_000,
            expiredAlarmRetry: { deadlineAt: now - 5_000, attempts: 2, retryAt: now + 2 },
          }),
        ],
      }),
    );
    const surface = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-alarm-observe',
        rootDirectory: join(dir, 'root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
      },
      join(dir, 'default'),
      { approvalFile: ledgerFile },
    );
    try {
      const observation = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.ok(observation !== null);
      const pending = observation.approvals.find((approval) => approval.id === 'pending-mismatch');
      assert.equal(pending?.state, 'pending');
      assert.equal(pending?.nearDueAlarmAttempts, 0);
      assert.equal(pending?.nearDueAlarmRetryAt, null);
      const expired = observation.approvals.find((approval) => approval.id === 'expired-mismatch');
      assert.equal(expired?.state, 'expired');
      assert.equal(expired?.expiredAlarmAttempts, 0);
      assert.equal(expired?.expiredAlarmRetryAt, null);
      const matching = observation.approvals.find((approval) => approval.id === 'expired-matching');
      assert.equal(matching?.state, 'expired');
      assert.equal(matching?.expiredAlarmAttempts, 2);
      assert.equal(matching?.expiredAlarmRetryAt, now + 2);
    } finally {
      surface.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
