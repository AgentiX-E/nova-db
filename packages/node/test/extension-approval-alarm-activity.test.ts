import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ExtensionApprovalLedger,
  MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY,
  type ExtensionLifecycleGate,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { observeExtensionLifecycle } from '../src/http/extension-observation.ts';
import {
  extensionObservationDelta,
  extensionObservationOverview,
  extensionObservationStreamSnapshot,
} from '@agentix-e/novadb-extension-workbench';

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

function gate(overrides: Partial<ExtensionLifecycleGate> = {}): ExtensionLifecycleGate {
  return {
    authorize: () => ({ decision: 'pending' }),
    ...overrides,
  };
}

function openRecord(
  ledger: ExtensionApprovalLedger,
  id: string,
  slotId: string,
  requestedAt: number,
): void {
  ledger.open({
    id,
    slotId,
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt,
  });
}

async function callJson(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | undefined }> {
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
  return { status: response.status, json };
}

function resultsOf(
  result: { status: number; json: Record<string, unknown> | undefined },
  status = 200,
): Record<string, unknown> {
  assert.equal(result.status, status);
  const results = result.json?.['results'];
  assert.ok(results !== undefined && typeof results === 'object');
  return results as Record<string, unknown>;
}

test('alarm ledger records acknowledgements and snoozes with actor, slot and window', () => {
  let clock = 10_000;
  const ledger = new ExtensionApprovalLedger({ ttlMs: 20_000, now: () => clock });
  assert.equal(MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY, 500);
  assert.deepEqual(ledger.alarmActivity(), []);
  assert.equal(Object.isFrozen(ledger.alarmActivity()), true);
  assert.deepEqual(ledger.alarmMetrics(), { acknowledgements: 0, snoozes: 0, actors: [] });
  assert.equal(Object.isFrozen(ledger.alarmMetrics()), true);
  assert.equal(Object.isFrozen(ledger.alarmMetrics().actors), true);

  openRecord(ledger, 'a1', 'ai', 10_000);
  clock = 20_000;
  const snoozed = ledger.snoozeAlarm('a1', 'near-due', 30_000, 5_000, 'alice');
  assert.equal(snoozed.nearDueAlarmSnooze?.snoozedUntil, 25_000);
  clock = 26_000;
  ledger.markAlarmed('a1', 'near-due', 30_000);
  const acked = ledger.acknowledgeAlarm('a1', 'near-due', 30_000, 'bob');
  assert.equal(acked.nearDueAlarmAck?.acknowledgedBy, 'bob');

  openRecord(ledger, 'a2', 'monitor', 15_000);
  clock = 36_000;
  assert.equal(ledger.get('a2')?.state, 'expired');
  ledger.snoozeAlarm('a2', 'expired', 35_000, 1_000, 'carol');
  ledger.markAlarmed('a2', 'expired', 35_000);
  clock = 37_000;
  const unassigned = ledger.acknowledgeAlarm('a2', 'expired', 35_000);
  assert.equal(unassigned.expiredAlarmAck?.acknowledgedAt, 37_000);

  assert.deepEqual(ledger.alarmActivity(), [
    {
      sequence: 1,
      activity: 'snoozed',
      kind: 'near-due',
      approvalId: 'a1',
      slotId: 'ai',
      deadlineAt: 30_000,
      at: 20_000,
      actor: 'alice',
      snoozedUntil: 25_000,
    },
    {
      sequence: 2,
      activity: 'acknowledged',
      kind: 'near-due',
      approvalId: 'a1',
      slotId: 'ai',
      deadlineAt: 30_000,
      at: 26_000,
      actor: 'bob',
    },
    {
      sequence: 3,
      activity: 'snoozed',
      kind: 'expired',
      approvalId: 'a2',
      slotId: 'monitor',
      deadlineAt: 35_000,
      at: 36_000,
      actor: 'carol',
      snoozedUntil: 37_000,
    },
    {
      sequence: 4,
      activity: 'acknowledged',
      kind: 'expired',
      approvalId: 'a2',
      slotId: 'monitor',
      deadlineAt: 35_000,
      at: 37_000,
    },
  ]);
  assert.deepEqual(ledger.alarmActivity(1), [
    {
      sequence: 4,
      activity: 'acknowledged',
      kind: 'expired',
      approvalId: 'a2',
      slotId: 'monitor',
      deadlineAt: 35_000,
      at: 37_000,
    },
  ]);
  assert.equal(ledger.alarmActivity().length, 4);
  assert.equal(Object.isFrozen(ledger.alarmActivity(1)), true);
  assert.deepEqual(ledger.alarmMetrics(), {
    acknowledgements: 2,
    snoozes: 2,
    actors: [
      { actor: 'alice', acknowledgements: 0, snoozes: 1, total: 1 },
      { actor: 'bob', acknowledgements: 1, snoozes: 0, total: 1 },
      { actor: 'carol', acknowledgements: 0, snoozes: 1, total: 1 },
      { actor: null, acknowledgements: 1, snoozes: 0, total: 1 },
    ],
  });
  for (const limit of [0, -1, 1.5, MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY + 1, '1']) {
    assert.throws(() => ledger.alarmActivity(limit as never), isCode('E_VALIDATION_FAILED'));
  }

  // Actor totals dominate ordering, then the actor name, with unnamed last.
  openRecord(ledger, 'a3', 'aws', 40_000);
  clock = 40_000;
  ledger.snoozeAlarm('a3', 'near-due', 60_000, 1_000, 'bob');
  ledger.snoozeAlarm('a3', 'near-due', 60_000, 1_000);
  assert.deepEqual(ledger.alarmMetrics().actors, [
    { actor: 'bob', acknowledgements: 1, snoozes: 1, total: 2 },
    { actor: 'alice', acknowledgements: 0, snoozes: 1, total: 1 },
    { actor: 'carol', acknowledgements: 0, snoozes: 1, total: 1 },
    { actor: null, acknowledgements: 1, snoozes: 1, total: 2 },
  ]);
});

test('durable ledger persists sequenced alarm activity in schema 11 and migrates schema 10 and 9', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-activity-'));
  try {
    const file = join(root, 'approvals.json');
    let clock = 10_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 20_000, now: () => clock });
    openRecord(ledger, 'a1', 'ai', 10_000);
    clock = 12_000;
    ledger.snoozeAlarm('a1', 'near-due', 30_000, 2_000, 'alice');
    clock = 15_000;
    ledger.markAlarmed('a1', 'near-due', 30_000);
    ledger.acknowledgeAlarm('a1', 'near-due', 30_000, 'ops');

    const written = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      records: unknown[];
      alarmActivity: unknown[];
    };
    assert.equal(written.schema, 11);
    assert.equal(written.records.length, 1);
    assert.deepEqual(written.alarmActivity, [
      {
        sequence: 1,
        activity: 'snoozed',
        kind: 'near-due',
        approvalId: 'a1',
        slotId: 'ai',
        deadlineAt: 30_000,
        at: 12_000,
        actor: 'alice',
        snoozedUntil: 14_000,
      },
      {
        sequence: 2,
        activity: 'acknowledged',
        kind: 'near-due',
        approvalId: 'a1',
        slotId: 'ai',
        deadlineAt: 30_000,
        at: 15_000,
        actor: 'ops',
      },
    ]);

    const reloaded = new ExtensionApprovalLedger({ file, ttlMs: 20_000, now: () => clock });
    assert.equal(reloaded.alarmActivity().length, 2);
    assert.deepEqual(reloaded.alarmMetrics(), {
      acknowledgements: 1,
      snoozes: 1,
      actors: [
        { actor: 'alice', acknowledgements: 0, snoozes: 1, total: 1 },
        { actor: 'ops', acknowledgements: 1, snoozes: 0, total: 1 },
      ],
    });

    // Schema 10 documents carry an unsequenced timeline; reads number entries oldest first and the next write upgrades to schema 11.
    const legacyTenDocument = {
      schema: 10,
      records: written.records,
      alarmActivity: written.alarmActivity.map((entry) => {
        const fields = { ...(entry as Record<string, unknown>) };
        delete fields['sequence'];
        return fields;
      }),
    };
    writeFileSync(file, JSON.stringify(legacyTenDocument));
    const legacyTen = new ExtensionApprovalLedger({ file, ttlMs: 20_000, now: () => clock });
    assert.deepEqual(
      legacyTen.alarmActivity().map((entry) => entry.sequence),
      [1, 2],
    );
    assert.equal(legacyTen.alarmActivity()[1]?.actor, 'ops');
    clock = 16_000;
    legacyTen.open({
      id: 'a2',
      slotId: 'monitor',
      action: 'start',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: 16_000,
    });
    const upgradedTen = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      alarmActivity: unknown[];
    };
    assert.equal(upgradedTen.schema, 11);
    assert.deepEqual(
      (upgradedTen.alarmActivity as Array<Record<string, unknown>>).map((entry) => entry['sequence']),
      [1, 2],
    );

    // Schema 9 documents carry no activity timeline and read with an empty one.
    const legacyDocument = {
      schema: 9,
      records: written.records,
    };
    writeFileSync(file, JSON.stringify(legacyDocument));
    const legacy = new ExtensionApprovalLedger({ file, ttlMs: 20_000, now: () => clock });
    assert.deepEqual(legacy.alarmActivity(), []);
    assert.equal(legacy.get('a1')?.nearDueAlarmAck?.acknowledgedBy, 'ops');
    clock = 16_000;
    legacy.open({
      id: 'a2',
      slotId: 'monitor',
      action: 'start',
      version: '1.0.0',
      nodeId: 'node-a',
      details: {},
      requestedAt: 16_000,
    });
    const upgraded = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      alarmActivity: unknown[];
    };
    assert.equal(upgraded.schema, 11);
    assert.deepEqual(upgraded.alarmActivity, []);

    // Older schemas must not carry an activity timeline; schema 11 requires a strictly increasing sequence, schema 10 forbids one.
    const corruptDocuments: unknown[] = [
      { schema: 9, records: [], alarmActivity: [] },
      { schema: 10, records: [] },
      { schema: 10, records: [], alarmActivity: {} },
      { schema: 10, records: [], alarmActivity: [5] },
      { schema: 10, records: [], alarmActivity: [{ extra: true }] },
      { schema: 11, records: [] },
      { schema: 11, records: [], alarmActivity: {} },
      { schema: 11, records: [], alarmActivity: [5] },
      { schema: 11, records: [], alarmActivity: [{ extra: true }] },
    ];
    const validEntry = {
      sequence: 1,
      activity: 'acknowledged',
      kind: 'near-due',
      approvalId: 'a1',
      slotId: 'ai',
      deadlineAt: 30_000,
      at: 12_000,
      actor: 'ops',
    };
    const invalidEntries: unknown[] = [
      { ...validEntry, sequence: undefined },
      { ...validEntry, sequence: 0 },
      { ...validEntry, sequence: -1 },
      { ...validEntry, sequence: 1.5 },
      { ...validEntry, sequence: '1' },
      { ...validEntry, activity: 'dismissed' },
      { ...validEntry, kind: 'imminent' },
      { ...validEntry, approvalId: 5 },
      { ...validEntry, approvalId: '' },
      { ...validEntry, approvalId: 'x'.repeat(129) },
      { ...validEntry, slotId: 'cache' },
      { ...validEntry, slotId: 5 },
      { ...validEntry, deadlineAt: -1 },
      { ...validEntry, deadlineAt: 1.5 },
      { ...validEntry, deadlineAt: '30000' },
      { ...validEntry, at: -1 },
      { ...validEntry, at: 1.5 },
      { ...validEntry, actor: '' },
      { ...validEntry, actor: 5 },
      { ...validEntry, actor: 'x'.repeat(129) },
      { sequence: 1, activity: 'acknowledged', kind: 'near-due', approvalId: 'a1', slotId: 'ai', deadlineAt: 30_000, at: 12_000, snoozedUntil: 20_000 },
      { sequence: 1, activity: 'snoozed', kind: 'near-due', approvalId: 'a1', slotId: 'ai', deadlineAt: 30_000, at: 12_000 },
      { sequence: 1, activity: 'snoozed', kind: 'near-due', approvalId: 'a1', slotId: 'ai', deadlineAt: 30_000, at: 12_000, snoozedUntil: 12_000 },
      { sequence: 1, activity: 'snoozed', kind: 'near-due', approvalId: 'a1', slotId: 'ai', deadlineAt: 30_000, at: 12_000, snoozedUntil: 11_000 },
      { sequence: 1, activity: 'snoozed', kind: 'near-due', approvalId: 'a1', slotId: 'ai', deadlineAt: 30_000, at: 12_000, snoozedUntil: 1.5 },
    ];
    // Schema 10 entries must not carry the schema 11 sequence field.
    corruptDocuments.push({
      schema: 10,
      records: [],
      alarmActivity: [{ ...validEntry, sequence: 1 }],
    });
    for (const entry of invalidEntries) {
      corruptDocuments.push({ schema: 11, records: [], alarmActivity: [entry] });
    }
    for (const document of corruptDocuments) {
      writeFileSync(file, JSON.stringify(document));
      assert.throws(
        () => new ExtensionApprovalLedger({ file }),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
      );
    }
    // Sequence must strictly increase across the stored timeline.
    for (const alarmActivity of [
      [validEntry, { ...validEntry }],
      [{ ...validEntry, sequence: 2 }, validEntry],
      [{ ...validEntry, sequence: 1 }, { ...validEntry, sequence: 1 }],
    ]) {
      writeFileSync(file, JSON.stringify({ schema: 11, records: [], alarmActivity }));
      assert.throws(
        () => new ExtensionApprovalLedger({ file }),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm activity timeline is bounded and evicts the oldest entries', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-activity-bound-'));
  try {
    const file = join(root, 'approvals.json');
    const entries = Array.from({ length: MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY + 1 }, (_, index) => ({
      sequence: index + 1,
      activity: 'acknowledged',
      kind: 'near-due',
      approvalId: 'a1',
      slotId: 'ai',
      deadlineAt: 1_000,
      at: index + 1,
    }));
    writeFileSync(file, JSON.stringify({ schema: 11, records: [], alarmActivity: entries }));
    const ledger = new ExtensionApprovalLedger({ file });
    const loaded = ledger.alarmActivity();
    assert.equal(loaded.length, MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY);
    assert.equal(loaded[0]?.sequence, 2);
    assert.equal(loaded[0]?.at, 2);
    assert.equal(loaded[loaded.length - 1]?.sequence, MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY + 1);
    assert.equal(loaded[loaded.length - 1]?.at, MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY + 1);

    const memory = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => 5_000 });
    openRecord(memory, 'b1', 'ai', 5_000);
    for (let index = 0; index < MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY + 1; index += 1) {
      memory.snoozeAlarm('b1', 'near-due', 15_000, 100 + index, 'alice');
    }
    const trimmed = memory.alarmActivity();
    assert.equal(trimmed.length, MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY);
    assert.equal(trimmed[0]?.sequence, 2);
    assert.equal(trimmed[0]?.snoozedUntil, 5_000 + 101);
    assert.equal(trimmed[trimmed.length - 1]?.sequence, MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY + 1);
    assert.equal(trimmed[trimmed.length - 1]?.snoozedUntil, 5_000 + 100 + MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle surface exposes alarm activity and the control route enforces limit and availability', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-activity-http-'));
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-alarm-activity',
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
    const empty = resultsOf(
      await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/activity'),
    );
    assert.deepEqual(empty, {
      activity: [],
      metrics: { acknowledgements: 0, snoozes: 0, actors: [] },
      page: {
        limit: MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY,
        total: 0,
        before: null,
        after: null,
        hasOlder: false,
        hasNewer: false,
        olderCursor: null,
        newerCursor: null,
      },
    });

    const pendingBody = resultsOf(
      await callJson(base, 'POST', '/control/extensions/lifecycle/ai/install', {
        version: '1.0.0',
      }),
      202,
    ) as { approval: { id: string; deadlineAt: number } };
    const approvalId = pendingBody.approval.id;
    const deadlineAt = pendingBody.approval.deadlineAt;
    const delivered = resultsOf(
      await callJson(base, 'POST', '/control/extensions/lifecycle/approvals/alarms'),
    );
    assert.equal(delivered['delivered'], 1);
    const acked = await callJson(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approvalId}/alarms/ack`,
      { kind: 'near-due', deadlineAt, acknowledgedBy: 'ops' },
    );
    assert.equal(acked.status, 200);

    const monitorBody = resultsOf(
      await callJson(base, 'POST', '/control/extensions/lifecycle/monitor/start', {
        version: '1.0.0',
      }),
      202,
    ) as { approval: { id: string; deadlineAt: number } };
    const monitorId = monitorBody.approval.id;
    const monitorDeadline = monitorBody.approval.deadlineAt;
    const snoozed = await callJson(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${monitorId}/alarms/snooze`,
      // Keep the snooze window well beyond HTTP round-trip latency so the
      // delivery immediately below always observes the snoozed alarm.
      { kind: 'near-due', deadlineAt: monitorDeadline, snoozeMs: 60_000, snoozedBy: 'sre' },
    );
    assert.equal(snoozed.status, 200, JSON.stringify(snoozed.json));
    assert.equal(
      (resultsOf(await callJson(base, 'POST', '/control/extensions/lifecycle/approvals/alarms')))[
        'delivered'
      ],
      0,
    );

    const activity = resultsOf(
      await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/activity'),
    );
    const entries = activity['activity'] as Array<Record<string, unknown>>;
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.['activity'], 'acknowledged');
    assert.equal(entries[0]?.['actor'], 'ops');
    assert.equal(entries[0]?.['slotId'], 'ai');
    assert.equal(entries[0]?.['approvalId'], approvalId);
    assert.equal(entries[0]?.['deadlineAt'], deadlineAt);
    assert.equal(typeof entries[0]?.['at'], 'number');
    assert.equal(entries[1]?.['activity'], 'snoozed');
    assert.equal(entries[1]?.['actor'], 'sre');
    assert.equal(entries[1]?.['slotId'], 'monitor');
    assert.equal(entries[1]?.['approvalId'], monitorId);
    assert.equal(entries[1]?.['snoozedUntil'], (entries[1]?.['at'] as number) + 60_000);
    assert.deepEqual(activity['metrics'], {
      acknowledgements: 1,
      snoozes: 1,
      actors: [
        { actor: 'ops', acknowledgements: 1, snoozes: 0, total: 1 },
        { actor: 'sre', acknowledgements: 0, snoozes: 1, total: 1 },
      ],
    });

    const latest = resultsOf(
      await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/activity?limit=1'),
    );
    assert.equal((latest['activity'] as unknown[]).length, 1);
    assert.equal((latest['activity'] as Array<Record<string, unknown>>)[0]?.['activity'], 'snoozed');
    assert.equal((latest['metrics'] as Record<string, unknown>)['acknowledgements'], 1);

    for (const query of ['limit=0', 'limit=501', 'limit=abc', 'limit=1.5', 'slot=ai']) {
      const rejected = await callJson(
        base,
        'GET',
        `/control/extensions/lifecycle/approvals/alarms/activity?${query}`,
      );
      assert.equal(rejected.status, 400, query);
      assert.equal(rejected.json?.['code'], 'E_VALIDATION_FAILED', query);
    }
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }

  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-alarm-activity-surface',
      rootDirectory: join(root, 'surface-root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
    },
    join(root, 'surface-default'),
  );
  try {
    const empty = surface.approvalAlarmActivity();
    assert.deepEqual(empty, {
      activity: [],
      metrics: { acknowledgements: 0, snoozes: 0, actors: [] },
    });
    assert.equal(Object.isFrozen(empty), true);
    assert.throws(() => surface.approvalAlarmActivity(0), isCode('E_VALIDATION_FAILED'));
  } finally {
    surface.close();
  }

  const unconfigured = createNovaServer(
    parseUserConfig({
      dataDir: join(root, 'unconfigured'),
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
  );
  const unconfiguredListening = await unconfigured.listen();
  try {
    const response = await callJson(
      `http://${unconfiguredListening.host}:${unconfiguredListening.port}`,
      'GET',
      '/control/extensions/lifecycle/approvals/alarms/activity',
    );
    assert.equal(response.status, 503);
    assert.equal(response.json?.['code'], 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
  } finally {
    await unconfigured.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('observation projects alarm activity and metrics into the workbench payload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-activity-observation-'));
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-alarm-activity-obs',
      rootDirectory: join(root, 'surface-root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: gate({ alarm: () => {} }),
        ttlMs: 300_000,
        nearDueMs: 600_000,
        alarms: { intervalMs: 3_600_000, backoffMs: 0 },
      },
    },
    join(root, 'surface-default'),
  );
  try {
    const before = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
    assert.ok(before !== null);
    assert.deepEqual(before.alarmActivity, []);
    assert.deepEqual(before.alarmMetrics, { acknowledgements: 0, snoozes: 0, actors: [] });

    const outcome = await surface.install('ai', { version: '1.0.0' });
    assert.equal(outcome.status, 'pending');
    const approvalId = outcome.approval.id;
    const deadlineAt = outcome.approval.deadlineAt;
    assert.equal(await surface.deliverApprovalAlarms(), 1);
    surface.acknowledgeApprovalAlarm(approvalId, 'near-due', deadlineAt, 'ops');

    const after = observeExtensionLifecycle({ lifecycle: surface, upgrades: null });
    assert.ok(after !== null);
    assert.equal(after.alarmActivity.length, 1);
    assert.equal(after.alarmActivity[0]?.['activity'], 'acknowledged');
    assert.equal(after.alarmActivity[0]?.['kind'], 'near-due');
    assert.equal(after.alarmActivity[0]?.['approvalId'], approvalId);
    assert.equal(after.alarmActivity[0]?.['slotId'], 'ai');
    assert.equal(after.alarmActivity[0]?.['deadlineAt'], deadlineAt);
    assert.equal(after.alarmActivity[0]?.['actor'], 'ops');
    assert.equal(after.alarmActivity[0]?.['snoozedUntil'], null);
    assert.deepEqual(after.alarmMetrics, {
      acknowledgements: 1,
      snoozes: 0,
      actors: [{ actor: 'ops', acknowledgements: 1, snoozes: 0, total: 1 }],
    });

    const overview = extensionObservationOverview(after, 1);
    assert.equal(overview.alarmActivity.length, 1);
    assert.deepEqual(overview.alarmMetrics, after.alarmMetrics);
    assert.equal(overview.summary.alarmAcknowledgements, 1);
    assert.equal(overview.summary.alarmSnoozes, 0);
    assert.equal(overview.summary.alarmActors, 1);

    const previous = extensionObservationStreamSnapshot(before, 1);
    const next = extensionObservationStreamSnapshot(after, 1);
    const delta = extensionObservationDelta(previous, next);
    assert.ok(delta !== null);
    assert.deepEqual(
      [...delta.changed],
      ['summary', 'approvalMetrics', 'alarmMetrics', 'alarmActivity', 'approvals'],
    );
    assert.deepEqual(Object.keys(delta.patch).sort(), [
      'alarmActivity',
      'alarmMetrics',
      'approvalMetrics',
      'approvals',
      'summary',
    ]);
  } finally {
    surface.close();
    rmSync(root, { recursive: true, force: true });
  }
});
