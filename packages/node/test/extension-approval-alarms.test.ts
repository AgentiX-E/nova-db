import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_INTERVAL_MS,
  DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS,
  EXTENSION_APPROVAL_FILE,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalAlarmNotifier,
  ExtensionApprovalLedger,
  MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS,
  MAX_EXTENSION_APPROVAL_NEAR_DUE_MS,
  MIN_EXTENSION_APPROVAL_ALARM_INTERVAL_MS,
  createWebhookExtensionGate,
  parseExtensionApprovalSettings,
  type ExtensionLifecycleApprovalAlarm,
  type ExtensionLifecycleApprovalRequest,
  type ExtensionLifecycleGate,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { observeExtensionLifecycle } from '../src/http/extension-observation.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface AlarmCall {
  readonly request: ExtensionLifecycleApprovalRequest;
  readonly alarm: ExtensionLifecycleApprovalAlarm;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function resultsOf(reply: {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}): Record<string, unknown> {
  assert.ok(reply.json !== null, reply.text);
  const results = reply.json['results'];
  assert.ok(typeof results === 'object' && results !== null, reply.text);
  return results as Record<string, unknown>;
}

test('approval alarm settings validate closed options and require the alarm port', () => {
  assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_INTERVAL_MS, 30_000);
  assert.equal(MIN_EXTENSION_APPROVAL_ALARM_INTERVAL_MS, 100);
  assert.equal(MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS, 3_600_000);
  const alarm: ExtensionLifecycleGate['alarm'] = () => {};
  assert.equal(parseExtensionApprovalSettings({ gate: gate() }).alarms, undefined);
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
  const custom = parseExtensionApprovalSettings({
    gate: gate({ alarm }),
    alarms: { intervalMs: MIN_EXTENSION_APPROVAL_ALARM_INTERVAL_MS, nearDue: false, expired: false },
  });
  assert.deepEqual(custom.alarms, {
    intervalMs: 100,
    nearDue: false,
    expired: false,
    maxAttempts: 3,
    backoffMs: 1_000,
    defaultSnoozeMs: 300_000,
    snoozeTemplates: {},
    quietWindows: [],
  });
  const longest = parseExtensionApprovalSettings({
    gate: gate({ alarm }),
    alarms: { intervalMs: MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS },
  });
  assert.equal(longest.alarms?.intervalMs, MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS);

  for (const alarms of [null, [], 'alarms', 5]) {
    assert.throws(
      () => parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms }),
      isConfigPath('extensionLifecycle.approvals.alarms'),
    );
  }
  assert.throws(
    () => parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: { retry: 3 } }),
    isConfigPath('extensionLifecycle.approvals.alarms.retry'),
  );
  for (const intervalMs of [null, '1000', 1.5, MIN_EXTENSION_APPROVAL_ALARM_INTERVAL_MS - 1, MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS + 1]) {
    assert.throws(
      () => parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: { intervalMs } }),
      isConfigPath('extensionLifecycle.approvals.alarms.intervalMs'),
    );
  }
  for (const nearDue of ['true', 1, null]) {
    assert.throws(
      () => parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: { nearDue } }),
      isConfigPath('extensionLifecycle.approvals.alarms.nearDue'),
    );
  }
  for (const expired of ['false', 0, null]) {
    assert.throws(
      () => parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: { expired } }),
      isConfigPath('extensionLifecycle.approvals.alarms.expired'),
    );
  }
  assert.throws(
    () => parseExtensionApprovalSettings({ gate: gate(), alarms: {} }),
    (error: unknown) =>
      isConfigPath('extensionLifecycle.approvals.alarms')(error) &&
      (error as Error).message.includes('alarm function'),
  );
});

test('alarm notifier validates its options and exposes defaults and overrides', () => {
  const ledger = new ExtensionApprovalLedger({ now: () => 1_000 });
  const alarm = () => {};
  assert.throws(
    () => new ExtensionApprovalAlarmNotifier(null as unknown as never),
    isConfigPath('extensionApprovalAlarm'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: gate({ alarm }),
        extra: true,
      } as unknown as never),
    isConfigPath('extensionApprovalAlarm.extra'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger: {} as never,
        gate: gate({ alarm }),
      }),
    isConfigPath('extensionApprovalAlarm.ledger'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: {} as never,
      }),
    isConfigPath('extensionApprovalAlarm.gate'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: gate(),
      }),
    isConfigPath('extensionApprovalAlarm.gate'),
  );
  for (const intervalMs of [null, '1000', 1.5, MIN_EXTENSION_APPROVAL_ALARM_INTERVAL_MS - 1, MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS + 1]) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmNotifier({
          ledger,
          gate: gate({ alarm }),
          intervalMs: intervalMs as never,
        }),
      isConfigPath('extensionApprovalAlarm.intervalMs'),
    );
  }
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: gate({ alarm }),
        nearDue: 'yes' as never,
      }),
    isConfigPath('extensionApprovalAlarm.nearDue'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: gate({ alarm }),
        expired: 1 as never,
      }),
    isConfigPath('extensionApprovalAlarm.expired'),
  );
  for (const nearDueMs of [null, '1000', 1.5, -1, MAX_EXTENSION_APPROVAL_NEAR_DUE_MS + 1]) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmNotifier({
          ledger,
          gate: gate({ alarm }),
          nearDueMs: nearDueMs as never,
        }),
      isConfigPath('extensionApprovalAlarm.nearDueMs'),
    );
  }
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: gate({ alarm }),
        now: true as never,
      }),
    isConfigPath('extensionApprovalAlarm.now'),
  );

  const defaults = new ExtensionApprovalAlarmNotifier({ ledger, gate: gate({ alarm }) });
  assert.equal(defaults.running, false);
  assert.equal(defaults.intervalMs, DEFAULT_EXTENSION_APPROVAL_ALARM_INTERVAL_MS);
  assert.equal(defaults.nearDue, true);
  assert.equal(defaults.expired, true);
  assert.equal(defaults.nearDueMs, DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS);
  defaults.stop();
  assert.equal(defaults.running, false);

  const custom = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: gate({ alarm }),
    intervalMs: 500,
    nearDue: false,
    expired: false,
    nearDueMs: 0,
    now: () => 42,
  });
  assert.equal(custom.intervalMs, 500);
  assert.equal(custom.nearDue, false);
  assert.equal(custom.expired, false);
  assert.equal(custom.nearDueMs, 0);
  custom.start();
  assert.equal(custom.running, true);
  custom.start();
  assert.equal(custom.running, true);
  custom.stop();
  assert.equal(custom.running, false);
  custom.stop();
});

test('approval ledger alarm markers persist, migrate schema 6 and enforce states', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approval-alarm-ledger-'));
  try {
    const file = join(root, EXTENSION_APPROVAL_FILE);
    let clock = 10_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    ledger.open({
      id: 'a1',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 10_000,
    });
    const opened = ledger.get('a1');
    assert.ok(opened !== null);
    const deadline = ledger.deadlineAt(opened);
    assert.equal(deadline, 20_000);

    for (const kind of ['later', 1, null]) {
      assert.throws(
        () => ledger.markAlarmed('a1', kind as never, deadline),
        isCode('E_VALIDATION_FAILED'),
      );
    }
    for (const at of ['20000', 1.5, -1, null]) {
      assert.throws(
        () => ledger.markAlarmed('a1', 'near-due', at as never),
        isCode('E_VALIDATION_FAILED'),
      );
    }
    assert.throws(() => ledger.markAlarmed('missing', 'near-due', deadline), isCode('E_NOT_FOUND'));
    assert.throws(
      () => ledger.markAlarmed('a1', 'near-due', 9_999),
      isCode('E_VALIDATION_FAILED'),
    );
    assert.throws(
      () => ledger.markAlarmed('a1', 'near-due', deadline + 1),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
        (error as NovaError).context?.['currentDeadlineAt'] === deadline,
    );
    assert.throws(
      () => ledger.markAlarmed('a1', 'expired', deadline),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );

    const marked = ledger.markAlarmed('a1', 'near-due', deadline);
    assert.equal(marked.nearDueAlarmDeadlineAt, deadline);
    assert.equal(marked.expiredAlarmDeadlineAt, undefined);
    assert.equal(marked.state, 'pending');
    assert.throws(
      () => ledger.markAlarmed('a1', 'near-due', deadline),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(stored.schema, 10);
    assert.equal(stored.schema, EXTENSION_APPROVAL_STORE_SCHEMA);
    assert.equal(stored.records[0]?.['nearDueAlarmDeadlineAt'], deadline);
    const reloaded = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => 10_000 });
    assert.equal(reloaded.get('a1')?.nearDueAlarmDeadlineAt, deadline);

    clock = 11_000;
    const escalated = ledger.markEscalated(
      'a1',
      11_000,
      'review',
      { requiredApprovals: 1, ttlMs: 5_000, forbidSelfApproval: false },
      1,
    );
    assert.equal(escalated.nearDueAlarmDeadlineAt, deadline);
    const newDeadline = 16_000;
    assert.equal(ledger.deadlineAt(escalated), newDeadline);
    const rearmed = ledger.markAlarmed('a1', 'near-due', newDeadline);
    assert.equal(rearmed.nearDueAlarmDeadlineAt, newDeadline);

    clock = 16_000;
    const expiredView = ledger.get('a1');
    assert.equal(expiredView?.state, 'expired');
    assert.equal(expiredView?.expiredAt, newDeadline);
    assert.throws(
      () => ledger.markAlarmed('a1', 'near-due', newDeadline),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );
    assert.throws(
      () => ledger.markAlarmed('a1', 'expired', newDeadline - 1),
      (error: unknown) =>
        isCode('E_EXTENSION_APPROVAL_STATE')(error) &&
        (error as NovaError).context?.['expiredAt'] === newDeadline,
    );
    const expiredMarked = ledger.markAlarmed('a1', 'expired', newDeadline);
    assert.equal(expiredMarked.expiredAlarmDeadlineAt, newDeadline);
    assert.throws(
      () => ledger.markAlarmed('a1', 'expired', newDeadline),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );
    const storedExpired = JSON.parse(readFileSync(file, 'utf8')) as {
      records: readonly Record<string, unknown>[];
    };
    assert.equal(storedExpired.records[0]?.['expiredAlarmDeadlineAt'], newDeadline);

    const legacyFile = join(root, 'legacy.json');
    writeFileSync(
      legacyFile,
      JSON.stringify({ schema: 6, records: [storedRecord({ id: 'legacy' })] }),
    );
    const legacy = new ExtensionApprovalLedger({ file: legacyFile, ttlMs: 10_000, now: () => 1_500 });
    assert.equal(legacy.get('legacy')?.nearDueAlarmDeadlineAt, undefined);
    legacy.markAlarmed('legacy', 'near-due', 11_000);
    const upgraded = JSON.parse(readFileSync(legacyFile, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(upgraded.schema, EXTENSION_APPROVAL_STORE_SCHEMA);
    assert.equal(upgraded.records[0]?.['nearDueAlarmDeadlineAt'], 11_000);

    const badFile = join(root, 'bad.json');
    const caseDoc = (extra: Readonly<Record<string, unknown>>, schema = EXTENSION_APPROVAL_STORE_SCHEMA) =>
      JSON.stringify({
        schema,
        ...(schema === EXTENSION_APPROVAL_STORE_SCHEMA ? { alarmActivity: [] } : {}),
        records: [storedRecord({ id: 'bad', requestedAt: 1_000, ...extra })],
      });
    for (const doc of [
      caseDoc({ nearDueAlarmDeadlineAt: -1 }),
      caseDoc({ nearDueAlarmDeadlineAt: 1.5 }),
      caseDoc({ nearDueAlarmDeadlineAt: '2000' }),
      caseDoc({ nearDueAlarmDeadlineAt: 500 }),
      caseDoc({ expiredAlarmDeadlineAt: 2_000 }),
      caseDoc({ state: 'expired', expiredAt: 2_000, expiredAlarmDeadlineAt: 2_001 }),
      caseDoc({ nearDueAlarmDeadlineAt: 2_000 }, 6),
    ]) {
      writeFileSync(badFile, doc);
      assert.throws(
        () => new ExtensionApprovalLedger({ file: badFile }),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
      );
    }
    writeFileSync(
      badFile,
      caseDoc({ state: 'expired', expiredAt: 2_000, expiredAlarmDeadlineAt: 2_000 }),
    );
    const validExpired = new ExtensionApprovalLedger({
      file: badFile,
      ttlMs: 10_000,
      now: () => 2_500,
    });
    assert.equal(validExpired.get('bad')?.expiredAlarmDeadlineAt, 2_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm notifier delivers near-due and expired alarms once per window', async () => {
  let clock = 10_000;
  const ledger = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => clock });
  const delivered: AlarmCall[] = [];
  let failing = true;
  const notifierGate = gate({
    alarm: (request, alarm) => {
      if (failing) throw new Error('alarm sink down');
      delivered.push({ request, alarm });
    },
  });
  const open = (id: string, requestedAt: number, ttlMs: number): void => {
    ledger.open({
      id,
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt,
      ttlMs,
    });
  };
  open('near', 10_000, 5_000);
  open('far', 10_000, 60_000);
  open('decided', 10_000, 5_000);
  ledger.decide('decided', { state: 'rejected', decidedAt: 10_000, decidedBy: 'alice' });
  open('expired', 5_000, 1_000);
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: notifierGate,
    nearDueMs: 5_000,
    backoffMs: 0,
    now: () => clock,
  });
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(delivered.length, 0);
  assert.equal(ledger.get('near')?.nearDueAlarmDeadlineAt, undefined);
  assert.equal(ledger.get('expired')?.expiredAlarmDeadlineAt, undefined);

  failing = false;
  assert.equal(await notifier.alarmDueNow(), 2);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0]?.alarm.kind, 'near-due');
  assert.deepEqual(
    { ...delivered[0]?.alarm },
    {
      approvalId: 'near',
      kind: 'near-due',
      requestedAt: 10_000,
      deadlineAt: 15_000,
      emittedAt: 10_000,
      remainingMs: 5_000,
    },
  );
  assert.equal(Object.isFrozen(delivered[0]?.alarm), true);
  assert.equal(delivered[0]?.request.id, 'near');
  assert.equal(delivered[0]?.request.version, '1.0.0');
  assert.equal(delivered[1]?.alarm.kind, 'expired');
  assert.deepEqual(
    { ...delivered[1]?.alarm },
    {
      approvalId: 'expired',
      kind: 'expired',
      requestedAt: 5_000,
      deadlineAt: 6_000,
      emittedAt: 10_000,
      remainingMs: -4_000,
    },
  );
  assert.equal(ledger.get('near')?.nearDueAlarmDeadlineAt, 15_000);
  assert.equal(ledger.get('expired')?.expiredAlarmDeadlineAt, 6_000);
  assert.equal(await notifier.alarmDueNow(), 0);

  clock = 14_999;
  assert.equal(await notifier.alarmDueNow(), 0);
  clock = 15_000;
  assert.equal(await notifier.alarmDueNow(), 1);
  assert.equal(delivered[2]?.alarm.kind, 'expired');
  assert.equal(delivered[2]?.alarm.approvalId, 'near');
  assert.equal(delivered[2]?.alarm.deadlineAt, 15_000);
  assert.equal(delivered[2]?.alarm.remainingMs, 0);
  clock = 64_999;
  assert.equal(await notifier.alarmDueNow(), 0);
  clock = 65_000;
  assert.equal(await notifier.alarmDueNow(), 1);
  assert.equal(delivered[3]?.alarm.kind, 'near-due');
  assert.equal(delivered[3]?.alarm.approvalId, 'far');
  assert.equal(delivered[3]?.alarm.deadlineAt, 70_000);
  assert.equal(delivered[3]?.alarm.remainingMs, 5_000);
  clock = 70_000;
  assert.equal(await notifier.alarmDueNow(), 1);
  assert.equal(delivered[4]?.alarm.kind, 'expired');
  assert.equal(delivered[4]?.alarm.approvalId, 'far');
  assert.equal(delivered[4]?.alarm.remainingMs, 0);
  assert.equal(delivered.length, 5);

  const makeLedger = (): ExtensionApprovalLedger => {
    const next = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => 10_000 });
    next.open({
      id: 'pending',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: 10_000,
      ttlMs: 5_000,
    });
    next.open({
      id: 'expired',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: 1_000,
      ttlMs: 1_000,
    });
    return next;
  };
  const seenKinds: string[] = [];
  const collect = gate({
    alarm: (_request, alarm) => {
      seenKinds.push(alarm.kind);
    },
  });
  const onlyExpired = new ExtensionApprovalAlarmNotifier({
    ledger: makeLedger(),
    gate: collect,
    nearDue: false,
    nearDueMs: 5_000,
    now: () => 10_000,
  });
  assert.equal(await onlyExpired.alarmDueNow(), 1);
  assert.deepEqual(seenKinds, ['expired']);
  seenKinds.length = 0;
  const onlyNear = new ExtensionApprovalAlarmNotifier({
    ledger: makeLedger(),
    gate: collect,
    expired: false,
    nearDueMs: 5_000,
    now: () => 10_000,
  });
  assert.equal(await onlyNear.alarmDueNow(), 1);
  assert.deepEqual(seenKinds, ['near-due']);
});

test('alarm notifier timer delivers and skips overlapping ticks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approval-alarm-timer-'));
  const file = join(root, EXTENSION_APPROVAL_FILE);
  const ledger = new ExtensionApprovalLedger({ file, ttlMs: 5_000, now: () => 10_000 });
  ledger.open({
    id: 'timer',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: {},
    requestedAt: 10_000,
    ttlMs: 5_000,
  });
  let calls = 0;
  let release = false;
  let unblock = (): void => {};
  const blocker = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const notifierGate = gate({
    alarm: async () => {
      calls += 1;
      if (!release) await blocker;
    },
  });
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: notifierGate,
    intervalMs: 100,
    nearDueMs: 5_000,
    now: () => 10_000,
  });
  try {
    notifier.start();
    assert.equal(notifier.running, true);
    notifier.start();
    await waitFor(() => calls >= 1, 3_000, 'first alarm delivery');
    await sleep(150);
    assert.equal(calls, 1);
    release = true;
    unblock();
    await waitFor(
      () => ledger.get('timer')?.nearDueAlarmDeadlineAt === 15_000,
      3_000,
      'alarm marker',
    );
    await sleep(120);
    assert.equal(calls, 1);
    // A tick whose ledger read fails is swallowed by the timer and the next
    // tick keeps running once the file is readable again.
    const intact = readFileSync(file, 'utf8');
    writeFileSync(file, '{not json');
    await sleep(160);
    writeFileSync(file, intact);
    await sleep(160);
    assert.equal(notifier.running, true);
    assert.equal(calls, 1);
    assert.equal(ledger.get('timer')?.nearDueAlarmDeadlineAt, 15_000);
    notifier.stop();
    assert.equal(notifier.running, false);
  } finally {
    release = true;
    unblock();
    notifier.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('webhook gate alarm posts the request with alarm headers and surfaces failures', async () => {
  const calls: Array<{
    readonly headers: Readonly<Record<string, string | string[] | undefined>>;
    readonly body: Record<string, unknown>;
  }> = [];
  let fail = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      calls.push({
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      });
      if (fail) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"error":"alarm sink down"}');
        return;
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);
  const url = `http://127.0.0.1:${address.port}/approve`;
  try {
    const webhook = createWebhookExtensionGate({
      url,
      token: 'shh-secret',
      timeoutMs: 1_000,
    });
    assert.equal(typeof webhook.alarm, 'function');
    const request: ExtensionLifecycleApprovalRequest = {
      id: 'approval-1',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      requestedAt: 1_000,
      details: { version: '1.0.0' },
    };
    const nearDue: ExtensionLifecycleApprovalAlarm = {
      approvalId: 'approval-1',
      kind: 'near-due',
      requestedAt: 1_000,
      deadlineAt: 61_000,
      emittedAt: 56_000,
      remainingMs: 5_000,
    };
    await webhook.alarm?.(request, nearDue);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.headers['authorization'], 'Bearer shh-secret');
    assert.equal(calls[0]?.headers['x-nova-approval-id'], 'approval-1');
    assert.equal(calls[0]?.headers['x-nova-approval-alarm'], 'near-due');
    assert.equal(calls[0]?.headers['x-nova-approval-deadline'], '61000');
    assert.deepEqual(calls[0]?.body, request);

    fail = true;
    await assert.rejects(
      () =>
        webhook.alarm?.(request, {
          ...nearDue,
          kind: 'expired',
          emittedAt: 61_000,
          remainingMs: 0,
        }) as Promise<void>,
      /approval webhook answered HTTP 503/,
    );
    assert.equal(calls.length, 2);
    fail = false;
    await webhook.alarm?.(request, {
      ...nearDue,
      kind: 'expired',
      emittedAt: 61_000,
      remainingMs: 0,
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[2]?.headers['x-nova-approval-alarm'], 'expired');
    assert.equal(calls[2]?.headers['x-nova-approval-deadline'], '61000');
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeAllConnections();
    });
  }
});

test('lifecycle surface delivers alarms into observation and the control API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-approval-alarms-'));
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
        nodeId: 'node-alarm-sync',
        rootDirectory: join(dir, 'root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: alarmGate,
          ttlMs: 300_000,
          nearDueMs: 600_000,
          alarms: { intervalMs: 3_600_000, backoffMs: 0 },
        },
      },
      join(dir, 'default'),
    );
    try {
      const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
      if (pending.status !== 'pending') assert.fail('expected pending approval');
      const approvalId = pending.approval.id;
      assert.equal(await surface.deliverApprovalAlarms(), 0);
      assert.equal(calls.length, 0);
      assert.equal(surface.approval(approvalId)?.nearDueAlarmDeadlineAt, undefined);
      failing = false;
      assert.equal(await surface.deliverApprovalAlarms(), 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.alarm.kind, 'near-due');
      assert.equal(calls[0]?.alarm.deadlineAt, pending.approval.deadlineAt);
      assert.equal(
        calls[0]?.alarm.remainingMs,
        pending.approval.deadlineAt - (calls[0]?.alarm.emittedAt ?? 0),
      );
      assert.equal(
        surface.approval(approvalId)?.nearDueAlarmDeadlineAt,
        pending.approval.deadlineAt,
      );
      assert.equal(await surface.deliverApprovalAlarms(), 0);
      const observation = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.ok(observation !== null);
      assert.equal(observation.approvals[0]?.nearDueAlarmDeadlineAt, pending.approval.deadlineAt);
      assert.equal(observation.approvals[0]?.expiredAlarmDeadlineAt, null);
    } finally {
      surface.close();
    }

    const bare = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-alarm-bare',
        rootDirectory: join(dir, 'bare-root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
      },
      join(dir, 'bare-default'),
    );
    try {
      assert.equal(await bare.deliverApprovalAlarms(), 0);
    } finally {
      bare.close();
    }

    const httpDir = join(dir, 'http');
    const httpCalls: AlarmCall[] = [];
    let failHttp = true;
    const httpGate: ExtensionLifecycleGate = {
      authorize: () => ({ decision: 'pending' }),
      alarm: (request, alarm) => {
        if (failHttp) throw new Error('down');
        httpCalls.push({ request, alarm });
      },
    };
    let server: NovaServer = createNovaServer(
      parseUserConfig({
        dataDir: httpDir,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      {
        extensionLifecycle: {
          nodeId: 'node-alarm-http',
          registries: [{ url: 'http://127.0.0.1:9' }],
          approvals: {
            gate: httpGate,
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
      const approval = resultsOf(pending)['approval'] as Record<string, unknown>;
      const deadlineAt = approval['deadlineAt'] as number;
      assert.equal(approval['nearDueAlarmDeadlineAt'], undefined);
      const failed = await call(base, 'POST', '/control/extensions/lifecycle/approvals/alarms');
      assert.equal(failed.status, 200, failed.text);
      assert.equal(resultsOf(failed)['delivered'], 0);
      failHttp = false;
      const first = await call(base, 'POST', '/control/extensions/lifecycle/approvals/alarms');
      assert.equal(first.status, 200, first.text);
      assert.equal(resultsOf(first)['delivered'], 1);
      assert.equal(httpCalls.length, 1);
      assert.equal(httpCalls[0]?.alarm.kind, 'near-due');
      assert.equal(httpCalls[0]?.alarm.deadlineAt, deadlineAt);
      const detail = await call(
        base,
        'GET',
        `/control/extensions/lifecycle/approvals/${String(approval['id'])}`,
      );
      assert.equal(detail.status, 200, detail.text);
      assert.equal(
        (resultsOf(detail)['approval'] as Record<string, unknown>)['nearDueAlarmDeadlineAt'],
        deadlineAt,
      );
      const second = await call(base, 'POST', '/control/extensions/lifecycle/approvals/alarms');
      assert.equal(resultsOf(second)['delivered'], 0);
      const badQuery = await call(
        base,
        'POST',
        '/control/extensions/lifecycle/approvals/alarms?window=1m',
      );
      assert.equal(badQuery.status, 400, badQuery.text);
    } finally {
      await server.close();
    }

    const bareHttpDir = join(dir, 'bare-http');
    const bareServer = createNovaServer(
      parseUserConfig({
        dataDir: bareHttpDir,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
    );
    const bareListening = await bareServer.listen();
    try {
      const reply = await call(
        `http://${bareListening.host}:${bareListening.port}`,
        'POST',
        '/control/extensions/lifecycle/approvals/alarms',
      );
      assert.equal(reply.status, 503, reply.text);
      assert.equal(reply.json?.['code'], 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
    } finally {
      await bareServer.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
