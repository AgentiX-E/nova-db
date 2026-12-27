import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
  EXTENSION_APPROVAL_FILE,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalLedger,
  MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
  MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
  parseExtensionApprovalAlarmSnoozeBody,
  parseExtensionApprovalSettings,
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

function isConfigPath(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean =>
    error instanceof Error && (error as { path?: string }).path === path;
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

function storedRecord(extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'record-1',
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

test('alarm snooze policy settings parse defaults, slot templates and closed bounds', () => {
  assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_SNOOZE_MS, 300_000);
  const alarm = (): void => {};
  const defaults = parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: {} });
  assert.deepEqual(defaults.alarms, {
    intervalMs: 30_000,
    nearDue: true,
    expired: true,
    maxAttempts: 3,
    backoffMs: 1_000,
    defaultSnoozeMs: DEFAULT_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
    snoozeTemplates: {},
    quietWindows: [],
  });
  assert.equal(Object.isFrozen(defaults.alarms), true);
  assert.equal(Object.isFrozen(defaults.alarms?.snoozeTemplates), true);

  const custom = parseExtensionApprovalSettings({
    gate: gate({ alarm }),
    alarms: {
      defaultSnoozeMs: MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
      snoozeTemplates: {
        ai: MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
        monitor: 60_000,
      },
    },
  });
  assert.equal(custom.alarms?.defaultSnoozeMs, MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS);
  assert.deepEqual(custom.alarms?.snoozeTemplates, {
    ai: MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
    monitor: 60_000,
  });
  assert.equal(Object.isFrozen(custom.alarms?.snoozeTemplates), true);

  for (const defaultSnoozeMs of [null, '1000', 1.5, 0, MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS + 1]) {
    assert.throws(
      () =>
        parseExtensionApprovalSettings({
          gate: gate({ alarm }),
          alarms: { defaultSnoozeMs: defaultSnoozeMs as never },
        }),
      isConfigPath('extensionLifecycle.approvals.alarms.defaultSnoozeMs'),
    );
  }
  for (const snoozeTemplates of [null, [], 'ai', 5]) {
    assert.throws(
      () =>
        parseExtensionApprovalSettings({
          gate: gate({ alarm }),
          alarms: { snoozeTemplates: snoozeTemplates as never },
        }),
      isConfigPath('extensionLifecycle.approvals.alarms.snoozeTemplates'),
    );
  }
  assert.throws(
    () =>
      parseExtensionApprovalSettings({
        gate: gate({ alarm }),
        alarms: { snoozeTemplates: { unknown: 1000 } },
      }),
    isConfigPath('extensionLifecycle.approvals.alarms.snoozeTemplates.unknown'),
  );
  assert.throws(
    () =>
      parseExtensionApprovalSettings({
        gate: gate({ alarm }),
        alarms: {
          snoozeTemplates: {
            workbench: 1000,
            ai: 1000,
            monitor: 1000,
            aws: 1000,
            gcp: 1000,
            mqs: 1000,
            virtualization: 1000,
            extra: 1000,
          },
        },
      }),
    isConfigPath('extensionLifecycle.approvals.alarms.snoozeTemplates'),
  );
  for (const snoozeMs of [null, '1000', 1.5, 0, MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS + 1]) {
    assert.throws(
      () =>
        parseExtensionApprovalSettings({
          gate: gate({ alarm }),
          alarms: { snoozeTemplates: { ai: snoozeMs as never } },
        }),
      isConfigPath('extensionLifecycle.approvals.alarms.snoozeTemplates.ai'),
    );
  }
  assert.throws(
    () =>
      parseExtensionApprovalSettings({
        gate: gate({ alarm }),
        alarms: { snoozeTemplates: { ai: 1000 }, extra: true } as never,
      }),
    isConfigPath('extensionLifecycle.approvals.alarms.extra'),
  );
});

test('alarm snooze body allows omission while validating explicit durations', () => {
  assert.deepEqual(parseExtensionApprovalAlarmSnoozeBody({ kind: 'near-due', deadlineAt: 10 }), {
    kind: 'near-due',
    deadlineAt: 10,
  });
  assert.deepEqual(
    parseExtensionApprovalAlarmSnoozeBody({
      kind: 'expired',
      deadlineAt: 0,
      snoozeMs: MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
      snoozedBy: 'ops',
    }),
    {
      kind: 'expired',
      deadlineAt: 0,
      snoozeMs: MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
      snoozedBy: 'ops',
    },
  );
  for (const snoozeMs of [null, 0, -1, 1.5, '1000', MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS + 1]) {
    assert.throws(
      () =>
        parseExtensionApprovalAlarmSnoozeBody({
          kind: 'near-due',
          deadlineAt: 10,
          snoozeMs: snoozeMs as never,
        }),
      (error: unknown): boolean =>
        error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
  }
  assert.throws(
    () =>
      parseExtensionApprovalAlarmSnoozeBody({
        kind: 'near-due',
        deadlineAt: 10,
        snoozeMs: 1000,
        extra: true,
      }),
    (error: unknown): boolean =>
      error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
  );
});

test('snooze control route resolves slot templates, the global default and explicit overrides', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-snooze-policy-http-'));
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-snooze-policy',
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: gate({ alarm: () => {} }),
          ttlMs: 300_000,
          nearDueMs: 600_000,
          alarms: {
            intervalMs: 3_600_000,
            backoffMs: 0,
            defaultSnoozeMs: 120_000,
            snoozeTemplates: { ai: 45_000 },
          },
        },
      },
    },
  );
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  try {
    const open = async (slotId: string): Promise<{ id: string; deadlineAt: number }> => {
      const pending = await call(base, 'POST', `/control/extensions/lifecycle/${slotId}/install`, {
        version: '1.0.0',
      });
      assert.equal(pending.status, 202, pending.text);
      const approval = (pending.json?.['results'] as { approval: Record<string, unknown> }).approval;
      return { id: String(approval['id']), deadlineAt: approval['deadlineAt'] as number };
    };

    const ai = await open('ai');
    const aiStart = Date.now();
    const slotDefault = await call(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${ai.id}/alarms/snooze`,
      { kind: 'near-due', deadlineAt: ai.deadlineAt, snoozedBy: 'ops' },
    );
    assert.equal(slotDefault.status, 200, slotDefault.text);
    const slotApproval = (slotDefault.json?.['results'] as { approval: Record<string, unknown> })
      .approval;
    const slotSnooze = slotApproval['nearDueAlarmSnooze'] as Record<string, unknown>;
    assert.equal(slotSnooze['snoozedBy'], 'ops');
    const slotUntil = slotSnooze['snoozedUntil'] as number;
    assert.ok(slotUntil >= aiStart + 45_000);
    assert.ok(slotUntil <= Date.now() + 45_000 + 6_000);

    const overrideStart = Date.now();
    const explicit = await call(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${ai.id}/alarms/snooze`,
      { kind: 'near-due', deadlineAt: ai.deadlineAt, snoozeMs: 30_000, snoozedBy: 'lead' },
    );
    assert.equal(explicit.status, 200, explicit.text);
    const explicitApproval = (explicit.json?.['results'] as { approval: Record<string, unknown> })
      .approval;
    const explicitUntil = (explicitApproval['nearDueAlarmSnooze'] as Record<string, unknown>)[
      'snoozedUntil'
    ] as number;
    assert.ok(explicitUntil >= overrideStart + 30_000);
    assert.ok(explicitUntil <= Date.now() + 30_000 + 6_000);

    const monitor = await open('monitor');
    const globalStart = Date.now();
    const globalDefault = await call(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${monitor.id}/alarms/snooze`,
      { kind: 'near-due', deadlineAt: monitor.deadlineAt },
    );
    assert.equal(globalDefault.status, 200, globalDefault.text);
    const globalApproval = (globalDefault.json?.['results'] as { approval: Record<string, unknown> })
      .approval;
    const globalUntil = (globalApproval['nearDueAlarmSnooze'] as Record<string, unknown>)[
      'snoozedUntil'
    ] as number;
    assert.ok(globalUntil >= globalStart + 120_000);
    assert.ok(globalUntil <= Date.now() + 120_000 + 6_000);

    const invalid = await call(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${ai.id}/alarms/snooze`,
      { kind: 'near-due', deadlineAt: ai.deadlineAt, snoozeMs: 0 },
    );
    assert.equal(invalid.status, 400, invalid.text);
    const unknown = await call(
      base,
      'POST',
      '/control/extensions/lifecycle/approvals/unknown/alarms/snooze',
      { kind: 'near-due', deadlineAt: ai.deadlineAt },
    );
    assert.equal(unknown.status, 404, unknown.text);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ledgers count active acknowledgements and snoozes for current windows only', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-snooze-metrics-'));
  try {
    const file = join(root, EXTENSION_APPROVAL_FILE);
    let clock = 14_000;
    const records = [
      storedRecord({
        id: 'pending-ack',
        nearDueAlarmDeadlineAt: 20_000,
        nearDueAlarmAck: { deadlineAt: 20_000, acknowledgedAt: 13_000 },
      }),
      storedRecord({
        id: 'pending-snooze',
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 16_000 },
      }),
      storedRecord({
        id: 'pending-elapsed-snooze',
        nearDueAlarmSnooze: { deadlineAt: 20_000, snoozedUntil: 14_000 },
      }),
      storedRecord({
        id: 'pending-stale-ack',
        nearDueAlarmDeadlineAt: 19_000,
        nearDueAlarmAck: { deadlineAt: 19_000, acknowledgedAt: 13_000 },
      }),
      storedRecord({
        id: 'pending-stale-snooze',
        nearDueAlarmSnooze: { deadlineAt: 19_000, snoozedUntil: 30_000 },
      }),
      storedRecord({
        id: 'expired-ack',
        state: 'expired',
        requestedAt: 1_000,
        ttlMs: 5_000,
        expiredAt: 6_000,
        expiredAlarmDeadlineAt: 6_000,
        expiredAlarmAck: { deadlineAt: 6_000, acknowledgedAt: 6_500 },
      }),
      storedRecord({
        id: 'expired-snooze',
        state: 'expired',
        requestedAt: 1_000,
        ttlMs: 5_000,
        expiredAt: 6_000,
        expiredAlarmSnooze: { deadlineAt: 6_000, snoozedUntil: 16_000 },
      }),
    ];
    writeFileSync(file, JSON.stringify({ schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records }));
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => clock });
    const active = ledger.metrics(10_000);
    assert.equal(active.nearDueAcknowledged, 1);
    assert.equal(active.nearDueSnoozed, 1);
    assert.equal(active.expiredAcknowledged, 1);
    assert.equal(active.expiredSnoozed, 1);
    clock = 16_000;
    const elapsed = ledger.metrics(10_000);
    assert.equal(elapsed.nearDueAcknowledged, 1);
    assert.equal(elapsed.nearDueSnoozed, 0);
    assert.equal(elapsed.expiredAcknowledged, 1);
    assert.equal(elapsed.expiredSnoozed, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('observation and lifecycle surface expose snooze policy metrics and slot defaults', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-snooze-surface-'));
  try {
    const surface = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-snooze-surface',
        rootDirectory: join(root, 'root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: gate({ alarm: () => {} }),
          ttlMs: 300_000,
          nearDueMs: 600_000,
          alarms: {
            intervalMs: 3_600_000,
            backoffMs: 0,
            defaultSnoozeMs: 60_000,
            snoozeTemplates: { ai: 20_000 },
          },
        },
      },
      join(root, 'default'),
    );
    try {
      const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
      if (pending.status !== 'pending') assert.fail('expected pending approval');
      const id = pending.approval.id;
      const deadlineAt = pending.approval.deadlineAt;
      const snoozed = surface.snoozeApprovalAlarm(id, 'near-due', deadlineAt);
      assert.equal(snoozed.nearDueAlarmSnooze?.snoozedBy, undefined);
      const snoozedObservation = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.equal(snoozedObservation?.approvalMetrics?.nearDueSnoozed, 1);
      assert.equal(snoozedObservation?.approvalMetrics?.nearDueAcknowledged, 0);
      assert.equal(snoozedObservation?.approvalMetrics?.expiredSnoozed, 0);
      assert.equal(snoozedObservation?.approvalMetrics?.expiredAcknowledged, 0);
      assert.equal(await surface.deliverApprovalAlarms(), 0);
      const monitor = await surface.install('monitor', { version: '1.0.0' }, 'alice');
      if (monitor.status !== 'pending') assert.fail('expected pending monitor approval');
      assert.equal(await surface.deliverApprovalAlarms(), 1);
      surface.acknowledgeApprovalAlarm(
        monitor.approval.id,
        'near-due',
        monitor.approval.deadlineAt,
        'ops',
      );
      const ackedObservation = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
      assert.equal(ackedObservation?.approvalMetrics?.nearDueAcknowledged, 1);
      assert.equal(ackedObservation?.approvalMetrics?.nearDueSnoozed, 1);
    } finally {
      surface.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
