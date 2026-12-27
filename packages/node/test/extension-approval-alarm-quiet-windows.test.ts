import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ExtensionApprovalAlarmNotifier,
  ExtensionApprovalLedger,
  MAX_EXTENSION_APPROVAL_QUIET_WINDOWS,
  extensionApprovalQuietWindowActive,
  isExtensionApprovalAlarmQuiet,
  parseExtensionApprovalSettings,
  resolveExtensionApprovalQuietWindows,
  type ExtensionApprovalQuietWindow,
  type ExtensionLifecycleGate,
} from '../src/http/extension-approvals.ts';
import { ExtensionApprovalAlarmOutbox } from '../src/http/extension-alarm-outbox.ts';
import { ExtensionApprovalAlarmStream } from '../src/http/extension-alarm-stream.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';

function gate(overrides: Partial<ExtensionLifecycleGate> = {}): ExtensionLifecycleGate {
  return {
    authorize: () => ({ decision: 'pending' }),
    ...overrides,
  };
}

function configError(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

// 2026-01-05 is a Monday (UTC day 1); 2026-01-10 is a Saturday (UTC day 6).
const MONDAY_1030 = Date.UTC(2026, 0, 5, 10, 30);

function openRecord(
  ledger: ExtensionApprovalLedger,
  id: string,
  options: {
    readonly requestedAt: number;
    readonly slotId?: string;
  },
): void {
  ledger.open({
    id,
    slotId: options.slotId ?? 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt: options.requestedAt,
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

test('quiet window settings parse closed bounds, normalise weekdays and stay frozen', () => {
  assert.equal(MAX_EXTENSION_APPROVAL_QUIET_WINDOWS, 16);
  const alarm = (): void => {};
  const defaults = parseExtensionApprovalSettings({ gate: gate({ alarm }), alarms: {} });
  assert.deepEqual(defaults.alarms?.quietWindows, []);
  assert.equal(Object.isFrozen(defaults.alarms?.quietWindows), true);

  const parsed = parseExtensionApprovalSettings({
    gate: gate({ alarm }),
    alarms: {
      quietWindows: [
        { days: [5, 1], startMinute: 600, endMinute: 720 },
        { slot: 'monitor', days: [6], startMinute: 1_380, endMinute: 60 },
      ],
    },
  });
  const windows = parsed.alarms?.quietWindows ?? [];
  assert.equal(windows.length, 2);
  assert.equal(Object.isFrozen(windows), true);
  assert.equal(Object.isFrozen(windows[0]), true);
  assert.equal(Object.isFrozen(windows[0]?.days), true);
  assert.deepEqual(windows[0], { days: [1, 5], startMinute: 600, endMinute: 720 });
  assert.deepEqual(windows[1], {
    slot: 'monitor',
    days: [6],
    startMinute: 1_380,
    endMinute: 60,
  });
  assert.equal('slot' in (windows[0] ?? {}), false);

  const settings = parsed.alarms;
  const globalWindow = windows[0]!;
  const wrapWindow = windows[1]!;
  // Global Monday 10:00-12:00 window: start inclusive, end exclusive.
  assert.equal(extensionApprovalQuietWindowActive(globalWindow, Date.UTC(2026, 0, 5, 10, 0)), true);
  assert.equal(extensionApprovalQuietWindowActive(globalWindow, Date.UTC(2026, 0, 5, 11, 59)), true);
  assert.equal(extensionApprovalQuietWindowActive(globalWindow, Date.UTC(2026, 0, 5, 12, 0)), false);
  assert.equal(extensionApprovalQuietWindowActive(globalWindow, Date.UTC(2026, 0, 5, 9, 59)), false);
  assert.equal(extensionApprovalQuietWindowActive(globalWindow, Date.UTC(2026, 0, 4, 10, 30)), false);
  assert.equal(extensionApprovalQuietWindowActive(globalWindow, Date.UTC(2026, 0, 9, 10, 30)), true);
  assert.equal(extensionApprovalQuietWindowActive(globalWindow, Date.UTC(2026, 0, 10, 10, 30)), false);
  // Wrapping Saturday 23:00-01:00 window covers Sunday's early minutes.
  assert.equal(extensionApprovalQuietWindowActive(wrapWindow, Date.UTC(2026, 0, 10, 23, 0)), true);
  assert.equal(extensionApprovalQuietWindowActive(wrapWindow, Date.UTC(2026, 0, 10, 23, 59)), true);
  assert.equal(extensionApprovalQuietWindowActive(wrapWindow, Date.UTC(2026, 0, 11, 0, 30)), true);
  assert.equal(extensionApprovalQuietWindowActive(wrapWindow, Date.UTC(2026, 0, 11, 1, 0)), false);
  assert.equal(extensionApprovalQuietWindowActive(wrapWindow, Date.UTC(2026, 0, 10, 22, 59)), false);
  assert.equal(extensionApprovalQuietWindowActive(wrapWindow, Date.UTC(2026, 0, 5, 0, 30)), false);

  assert.deepEqual(resolveExtensionApprovalQuietWindows(undefined, 'ai', MONDAY_1030), []);
  assert.equal(Object.isFrozen(resolveExtensionApprovalQuietWindows(undefined, 'ai', MONDAY_1030)), true);
  assert.equal(isExtensionApprovalAlarmQuiet(undefined, 'ai', MONDAY_1030), false);
  assert.deepEqual(
    resolveExtensionApprovalQuietWindows(settings, 'ai', MONDAY_1030),
    [globalWindow],
  );
  assert.deepEqual(
    resolveExtensionApprovalQuietWindows(settings, 'monitor', MONDAY_1030),
    [globalWindow],
  );
  assert.equal(isExtensionApprovalAlarmQuiet(settings, 'ai', MONDAY_1030), true);
  assert.equal(isExtensionApprovalAlarmQuiet(settings, 'monitor', MONDAY_1030), true);
  assert.equal(
    isExtensionApprovalAlarmQuiet(settings, 'monitor', Date.UTC(2026, 0, 11, 0, 30)),
    true,
  );
  assert.equal(
    isExtensionApprovalAlarmQuiet(settings, 'ai', Date.UTC(2026, 0, 11, 0, 30)),
    false,
  );
  assert.equal(isExtensionApprovalAlarmQuiet(settings, 'ai', Date.UTC(2026, 0, 5, 12, 0)), false);

  const overlapping = parseExtensionApprovalSettings({
    gate: gate({ alarm }),
    alarms: {
      quietWindows: [
        { days: [1], startMinute: 600, endMinute: 720 },
        { slot: 'monitor', days: [1], startMinute: 615, endMinute: 675 },
      ],
    },
  });
  assert.deepEqual(
    resolveExtensionApprovalQuietWindows(overlapping.alarms, 'monitor', MONDAY_1030).map(
      (window) => window.startMinute,
    ),
    [600, 615],
  );

  const base = { gate: gate({ alarm }) };
  for (const quietWindows of [null, {}, 'x', 5]) {
    assert.throws(
      () =>
        parseExtensionApprovalSettings({
          ...base,
          alarms: { quietWindows: quietWindows as never },
        }),
      configError('extensionLifecycle.approvals.alarms.quietWindows'),
    );
  }
  const tooMany = Array.from({ length: MAX_EXTENSION_APPROVAL_QUIET_WINDOWS + 1 }, () => ({
    days: [1],
    startMinute: 0,
    endMinute: 1,
  }));
  assert.throws(
    () =>
      parseExtensionApprovalSettings({
        ...base,
        alarms: { quietWindows: tooMany },
      }),
    configError('extensionLifecycle.approvals.alarms.quietWindows'),
  );
  assert.throws(
    () =>
      parseExtensionApprovalSettings({
        ...base,
        alarms: { quietWindows: [null as never] },
      }),
    configError('extensionLifecycle.approvals.alarms.quietWindows[0]'),
  );
  assert.throws(
    () =>
      parseExtensionApprovalSettings({
        ...base,
        alarms: { quietWindows: [{ days: [1], startMinute: 0, endMinute: 1, extra: true } as never] },
      }),
    configError('extensionLifecycle.approvals.alarms.quietWindows[0].extra'),
  );
  for (const slot of ['unknown', 5, null]) {
    assert.throws(
      () =>
        parseExtensionApprovalSettings({
          ...base,
          alarms: {
            quietWindows: [{ slot: slot as never, days: [1], startMinute: 0, endMinute: 1 }],
          },
        }),
      configError('extensionLifecycle.approvals.alarms.quietWindows[0].slot'),
    );
  }
  for (const days of [[], 'mon', [1, 1], [7], [-1], [1.5], ['1'], [1, 2, 3, 4, 5, 6, 0, 1]]) {
    assert.throws(
      () =>
        parseExtensionApprovalSettings({
          ...base,
          alarms: {
            quietWindows: [{ days: days as never, startMinute: 0, endMinute: 1 }],
          },
        }),
      configError('extensionLifecycle.approvals.alarms.quietWindows[0].days'),
    );
  }
  for (const [field, value] of [
    ['startMinute', -1],
    ['startMinute', 1_440],
    ['startMinute', 1.5],
    ['startMinute', '60'],
    ['endMinute', -1],
    ['endMinute', 1_440],
    ['endMinute', null],
  ] as const) {
    assert.throws(
      () =>
        parseExtensionApprovalSettings({
          ...base,
          alarms: {
            quietWindows: [
              {
                days: [1],
                startMinute: field === 'startMinute' ? (value as never) : 0,
                endMinute: field === 'endMinute' ? (value as never) : 1,
              },
            ],
          },
        }),
      configError(`extensionLifecycle.approvals.alarms.quietWindows[0].${field}`),
    );
  }
  assert.throws(
    () =>
      parseExtensionApprovalSettings({
        ...base,
        alarms: { quietWindows: [{ days: [1], startMinute: 60, endMinute: 60 }] },
      }),
    configError('extensionLifecycle.approvals.alarms.quietWindows[0]'),
  );
});

test('alarm notifier validates quiet window options and exposes them frozen', () => {
  const ledger = new ExtensionApprovalLedger();
  const alarm = (): void => {};
  const defaults = new ExtensionApprovalAlarmNotifier({ ledger, gate: gate({ alarm }) });
  assert.deepEqual(defaults.quietWindows, []);
  assert.equal(Object.isFrozen(defaults.quietWindows), true);

  const custom = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: gate({ alarm }),
    quietWindows: [{ days: [1], startMinute: 600, endMinute: 720 }],
  });
  assert.deepEqual(custom.quietWindows, [{ days: [1], startMinute: 600, endMinute: 720 }]);
  assert.equal(Object.isFrozen(custom.quietWindows), true);
  assert.equal(Object.isFrozen(custom.quietWindows[0]), true);

  for (const quietWindows of [{}, 'x', 5]) {
    assert.throws(
      () =>
        new ExtensionApprovalAlarmNotifier({
          ledger,
          gate: gate({ alarm }),
          quietWindows: quietWindows as never,
        }),
      configError('extensionApprovalAlarm.quietWindows'),
    );
  }
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: gate({ alarm }),
        quietWindows: [null] as never,
      }),
    configError('extensionApprovalAlarm.quietWindows[0]'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: gate({ alarm }),
        quietWindows: [{ days: [1], startMinute: 1_500, endMinute: 720 }],
      }),
    configError('extensionApprovalAlarm.quietWindows[0].startMinute'),
  );
});

test('alarm notifier suppresses direct delivery inside quiet windows and resumes afterwards', async () => {
  let clock = MONDAY_1030;
  const calls: string[] = [];
  const stream = new ExtensionApprovalAlarmStream();
  const ledger = new ExtensionApprovalLedger({ ttlMs: 3_600_000, now: () => clock });
  openRecord(ledger, 'ai-quiet', { requestedAt: clock, slotId: 'ai' });
  openRecord(ledger, 'monitor-loud', { requestedAt: clock, slotId: 'monitor' });
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: gate({
      alarm: (_request, alarm) => {
        calls.push(`${alarm.approvalId}:${alarm.kind}`);
      },
    }),
    nearDueMs: 7_200_000,
    now: () => clock,
    stream,
    quietWindows: [{ slot: 'ai', days: [1], startMinute: 600, endMinute: 631 }],
  });
  try {
    // Monday 10:30: only ai is inside its quiet window; monitor delivers.
    assert.equal(await notifier.alarmDueNow(), 1);
    assert.deepEqual(calls, ['monitor-loud:near-due']);
    assert.equal(ledger.get('ai-quiet')?.nearDueAlarmDeadlineAt, undefined);
    assert.deepEqual(
      stream.replay().map((event) => `${event.type}:${event.approvalId}`),
      ['alarm.delivered:monitor-loud'],
    );

    // Still Monday 10:30:59: ai stays suppressed without a ledger marker or event.
    clock = Date.UTC(2026, 0, 5, 10, 30, 59);
    assert.equal(await notifier.alarmDueNow(), 0);
    assert.deepEqual(calls, ['monitor-loud:near-due']);
    assert.equal(ledger.get('ai-quiet')?.nearDueAlarmDeadlineAt, undefined);
    assert.equal(stream.latestSeq, 1);

    // Monday 10:31: the end minute is exclusive, so ai delivers on the next pass.
    clock = Date.UTC(2026, 0, 5, 10, 31);
    assert.equal(await notifier.alarmDueNow(), 1);
    assert.deepEqual(calls, ['monitor-loud:near-due', 'ai-quiet:near-due']);
    assert.equal(ledger.get('ai-quiet')?.nearDueAlarmDeadlineAt, MONDAY_1030 + 3_600_000);
    assert.deepEqual(
      stream.replay().map((event) => `${event.type}:${event.approvalId}`),
      ['alarm.delivered:monitor-loud', 'alarm.delivered:ai-quiet'],
    );
    assert.equal(Object.isFrozen(notifier.quietWindows), true);
  } finally {
    notifier.stop();
  }
});

test('outbox delivery defers queued alarms during quiet windows without spending attempts', async () => {
  let clock = MONDAY_1030;
  const calls: string[] = [];
  const stream = new ExtensionApprovalAlarmStream();
  const outbox = new ExtensionApprovalAlarmOutbox({ now: () => clock });
  const ledger = new ExtensionApprovalLedger({ ttlMs: 3_600_000, now: () => clock });
  openRecord(ledger, 'deferred', { requestedAt: clock });
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: gate({
      alarm: (_request, alarm) => {
        calls.push(`${alarm.approvalId}:${alarm.kind}`);
      },
    }),
    nearDueMs: 7_200_000,
    maxAttempts: 1,
    backoffMs: 0,
    now: () => clock,
    outbox,
    stream,
    quietWindows: [{ days: [1], startMinute: 600, endMinute: 631 }],
  });
  try {
    assert.equal(await notifier.alarmDueNow(), 0);
    assert.deepEqual(calls, []);
    const queued = outbox.list();
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.state, 'queued');
    assert.equal(queued[0]?.attempts, 0);
    assert.equal(ledger.get('deferred')?.nearDueAlarmDeadlineAt, undefined);
    assert.deepEqual(
      stream.replay().map((event) => event.type),
      ['alarm.enqueued'],
    );

    clock = Date.UTC(2026, 0, 5, 10, 31);
    assert.equal(await notifier.alarmDueNow(), 1);
    assert.deepEqual(calls, ['deferred:near-due']);
    const settled = outbox.list()[0];
    assert.equal(settled?.state, 'delivered');
    assert.equal(settled?.attempts, 0);
    assert.deepEqual(
      stream.replay().map((event) => event.type),
      ['alarm.enqueued', 'alarm.delivered'],
    );
  } finally {
    notifier.stop();
  }
});

test('outbox quiet windows still dead-letter windows whose retry budget is spent', async () => {
  let clock = MONDAY_1030;
  const calls: string[] = [];
  const stream = new ExtensionApprovalAlarmStream();
  const outbox = new ExtensionApprovalAlarmOutbox({ now: () => clock });
  const ledger = new ExtensionApprovalLedger({ ttlMs: 600_000, now: () => clock });
  openRecord(ledger, 'spent', { requestedAt: clock });
  const deadlineAt = ledger.deadlineAt(ledger.get('spent')!);
  ledger.markAlarmFailed('spent', 'near-due', deadlineAt, clock + 60_000);
  outbox.enqueue({ approvalId: 'spent', kind: 'near-due', deadlineAt });
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate: gate({
      alarm: (_request, alarm) => {
        calls.push(`${alarm.approvalId}:${alarm.kind}`);
      },
    }),
    nearDueMs: 600_000,
    maxAttempts: 1,
    backoffMs: 0,
    now: () => clock,
    outbox,
    stream,
    quietWindows: [{ days: [1], startMinute: 600, endMinute: 631 }],
  });
  try {
    assert.equal(await notifier.alarmDueNow(), 0);
    assert.deepEqual(calls, []);
    assert.equal(outbox.list()[0]?.state, 'dead');
    assert.equal(outbox.list()[0]?.attempts, 1);
    assert.deepEqual(
      stream.replay().map((event) => `${event.type}:${event.approvalId}`),
      ['alarm.dead:spent'],
    );
  } finally {
    notifier.stop();
  }
});

test('lifecycle surface exposes quiet windows and the quiet control route suppresses alarms', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-quiet-http-'));
  const now = new Date();
  const day = now.getUTCDay();
  const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
  const activeWindow: ExtensionApprovalQuietWindow = {
    days: [day],
    startMinute: minute,
    endMinute: (minute + 1) % 1_440,
  };
  const inactiveWindow: ExtensionApprovalQuietWindow = {
    slot: 'monitor',
    days: [(day + 1) % 7],
    startMinute: 0,
    endMinute: 1,
  };
  const calls: string[] = [];
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-alarm-quiet',
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: {
            authorize: () => ({ decision: 'pending' }),
            alarm: (_request, alarm) => {
              calls.push(`${alarm.approvalId}:${alarm.kind}`);
            },
          },
          ttlMs: 300_000,
          nearDueMs: 600_000,
          alarms: {
            intervalMs: 3_600_000,
            backoffMs: 0,
            quietWindows: [activeWindow, inactiveWindow],
          },
        },
      },
    },
  );
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  try {
    const quiet = resultsOf(
      await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/quiet'),
    );
    assert.deepEqual(quiet['windows'], [activeWindow, inactiveWindow]);
    assert.deepEqual(quiet['active'], [activeWindow]);

    const rejected = await callJson(
      base,
      'GET',
      '/control/extensions/lifecycle/approvals/alarms/quiet?slot=ai',
    );
    assert.equal(rejected.status, 400);
    assert.equal(rejected.json?.['code'], 'E_VALIDATION_FAILED');

    const pending = await callJson(base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    assert.equal(pending.status, 202);
    const delivered = resultsOf(
      await callJson(base, 'POST', '/control/extensions/lifecycle/approvals/alarms'),
    );
    assert.equal(delivered['delivered'], 0);
    assert.deepEqual(calls, []);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }

  const fallback = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-alarm-quiet-surface',
      rootDirectory: join(root, 'surface-root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
    },
    join(root, 'surface-default'),
  );
  try {
    const quiet = fallback.approvalAlarmQuiet(MONDAY_1030);
    assert.deepEqual(quiet, { windows: [], active: [] });
    assert.equal(Object.isFrozen(quiet), true);
    assert.equal(Object.isFrozen(quiet.windows), true);
    assert.equal(Object.isFrozen(quiet.active), true);

    const fixed = fallback.approvalAlarmQuiet();
    assert.deepEqual(fixed, { windows: [], active: [] });
    const noAlarms = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-alarm-quiet-no-alarms',
        rootDirectory: join(root, 'surface-root-2'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: { gate: { authorize: () => ({ decision: 'pending' }) } },
      },
      join(root, 'surface-default-2'),
    );
    try {
      assert.deepEqual(noAlarms.approvalAlarmQuiet(MONDAY_1030), { windows: [], active: [] });
    } finally {
      noAlarms.close();
    }
  } finally {
    fallback.close();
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
      '/control/extensions/lifecycle/approvals/alarms/quiet',
    );
    assert.equal(response.status, 503);
    assert.equal(response.json?.['code'], 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
  } finally {
    await unconfigured.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('quiet windows stay inactive for non-matching slots and active scoped windows resolve alone', () => {
  const alarm = (): void => {};
  const parsed = parseExtensionApprovalSettings({
    gate: gate({ alarm }),
    alarms: {
      quietWindows: [{ slot: 'monitor', days: [1], startMinute: 600, endMinute: 720 }],
    },
  });
  const settings = parsed.alarms;
  assert.deepEqual(resolveExtensionApprovalQuietWindows(settings, 'ai', MONDAY_1030), []);
  assert.equal(isExtensionApprovalAlarmQuiet(settings, 'ai', MONDAY_1030), false);
  assert.deepEqual(resolveExtensionApprovalQuietWindows(settings, 'monitor', MONDAY_1030), [
    { slot: 'monitor', days: [1], startMinute: 600, endMinute: 720 },
  ]);
  assert.equal(isExtensionApprovalAlarmQuiet(settings, 'monitor', MONDAY_1030), true);
  assert.equal(isCode('x')('x'), false);
});
