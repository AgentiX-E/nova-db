import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ExtensionApprovalLedger,
  MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY,
  renderExtensionApprovalAlarmActivityCsv,
  renderExtensionApprovalAlarmActivityExport,
  renderExtensionApprovalAlarmActivityNdjson,
  type ExtensionApprovalAlarmActivity,
  type ExtensionLifecycleGate,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';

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

function seededLedger(): ExtensionApprovalLedger {
  let clock = 10_000;
  const ledger = new ExtensionApprovalLedger({ ttlMs: 20_000, now: () => clock });
  openRecord(ledger, 'r1', 'ai', 1_000);
  clock = 2_000;
  ledger.snoozeAlarm('r1', 'near-due', 21_000, 5_000, 'alice');
  clock = 3_000;
  ledger.markAlarmed('r1', 'near-due', 21_000);
  ledger.acknowledgeAlarm('r1', 'near-due', 21_000, 'bob');
  openRecord(ledger, 'r2', 'monitor', 4_000);
  clock = 25_000;
  ledger.snoozeAlarm('r2', 'expired', 24_000, 1_000, 'carol');
  clock = 27_000;
  ledger.markAlarmed('r2', 'expired', 24_000);
  ledger.acknowledgeAlarm('r2', 'expired', 24_000);
  openRecord(ledger, 'r3', 'aws', 28_000);
  clock = 29_000;
  ledger.snoozeAlarm('r3', 'near-due', 48_000, 2_000, 'alice');
  return ledger;
}

function sequencesOf(ledger: ExtensionApprovalLedger, query: Parameters<ExtensionApprovalLedger['alarmActivityPage']>[0] = {}): number[] {
  return ledger.alarmActivityPage(query).activity.map((entry) => entry.sequence);
}

test('ledger alarm activity pages filter, paginate and validate input', () => {
  const ledger = seededLedger();
  const all = ledger.alarmActivityPage();
  assert.equal(Object.isFrozen(all), true);
  assert.equal(Object.isFrozen(all.activity), true);
  assert.equal(Object.isFrozen(all.page), true);
  assert.deepEqual(
    all.activity.map((entry) => entry.sequence),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(all.page, {
    limit: MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY,
    total: 5,
    before: null,
    after: null,
    hasOlder: false,
    hasNewer: false,
    olderCursor: null,
    newerCursor: null,
  });
  assert.deepEqual(all.metrics, ledger.alarmMetrics());
  assert.deepEqual(all.metrics, {
    acknowledgements: 2,
    snoozes: 3,
    actors: [
      { actor: 'alice', acknowledgements: 0, snoozes: 2, total: 2 },
      { actor: 'bob', acknowledgements: 1, snoozes: 0, total: 1 },
      { actor: 'carol', acknowledgements: 0, snoozes: 1, total: 1 },
      { actor: null, acknowledgements: 1, snoozes: 0, total: 1 },
    ],
  });

  assert.deepEqual(sequencesOf(ledger, { activity: 'acknowledged' }), [2, 4]);
  assert.deepEqual(sequencesOf(ledger, { activity: 'snoozed' }), [1, 3, 5]);
  assert.deepEqual(sequencesOf(ledger, { kind: 'near-due' }), [1, 2, 5]);
  assert.deepEqual(sequencesOf(ledger, { kind: 'expired' }), [3, 4]);
  assert.deepEqual(sequencesOf(ledger, { slotId: 'monitor' }), [3, 4]);
  assert.deepEqual(sequencesOf(ledger, { approvalId: 'r2' }), [3, 4]);
  assert.deepEqual(sequencesOf(ledger, { actor: 'alice' }), [1, 5]);
  assert.deepEqual(sequencesOf(ledger, { actor: 'nobody' }), []);
  assert.deepEqual(sequencesOf(ledger, { since: 2_500, until: 27_000 }), [2, 3, 4]);
  assert.deepEqual(sequencesOf(ledger, { since: 2_000, until: 2_000 }), [1]);
  assert.deepEqual(sequencesOf(ledger, { until: 2_999 }), [1]);
  assert.deepEqual(sequencesOf(ledger, { since: 27_001 }), [5]);
  assert.deepEqual(sequencesOf(ledger, { activity: 'snoozed', kind: 'near-due', actor: 'alice' }), [1, 5]);

  const newest = ledger.alarmActivityPage({ limit: 2 });
  assert.deepEqual(newest.activity.map((entry) => entry.sequence), [4, 5]);
  assert.deepEqual(newest.page, {
    limit: 2,
    total: 5,
    before: null,
    after: null,
    hasOlder: true,
    hasNewer: false,
    olderCursor: 4,
    newerCursor: null,
  });

  const older = ledger.alarmActivityPage({ limit: 2, before: 4 });
  assert.deepEqual(older.activity.map((entry) => entry.sequence), [2, 3]);
  assert.equal(older.page.total, 5);
  assert.equal(older.page.hasOlder, true);
  assert.equal(older.page.hasNewer, true);
  assert.equal(older.page.olderCursor, 2);
  assert.equal(older.page.newerCursor, 3);

  const oldest = ledger.alarmActivityPage({ limit: 2, before: 2 });
  assert.deepEqual(oldest.activity.map((entry) => entry.sequence), [1]);
  assert.equal(oldest.page.hasOlder, false);
  assert.equal(oldest.page.hasNewer, true);
  assert.equal(oldest.page.olderCursor, null);
  assert.equal(oldest.page.newerCursor, 1);

  const forward = ledger.alarmActivityPage({ limit: 2, after: 2 });
  assert.deepEqual(forward.activity.map((entry) => entry.sequence), [3, 4]);
  assert.equal(forward.page.hasOlder, true);
  assert.equal(forward.page.hasNewer, true);
  assert.equal(forward.page.olderCursor, 3);
  assert.equal(forward.page.newerCursor, 4);

  const bounded = ledger.alarmActivityPage({ limit: 2, after: 2, before: 5 });
  assert.deepEqual(bounded.activity.map((entry) => entry.sequence), [3, 4]);
  assert.equal(bounded.page.before, 5);
  assert.equal(bounded.page.after, 2);

  const emptyAfter = ledger.alarmActivityPage({ after: 5 });
  assert.deepEqual(emptyAfter.activity, []);
  assert.equal(emptyAfter.page.total, 5);
  assert.equal(emptyAfter.page.hasOlder, false);
  assert.equal(emptyAfter.page.hasNewer, false);
  assert.equal(emptyAfter.page.olderCursor, null);
  assert.equal(emptyAfter.page.newerCursor, null);

  // Filtered totals only count matching entries while metrics stay global.
  const filtered = ledger.alarmActivityPage({ activity: 'snoozed', limit: 1 });
  assert.deepEqual(filtered.activity.map((entry) => entry.sequence), [5]);
  assert.equal(filtered.page.total, 3);
  assert.equal(filtered.page.hasOlder, true);
  assert.equal(filtered.page.hasNewer, false);
  assert.equal(filtered.page.olderCursor, 5);
  assert.equal(filtered.metrics.acknowledgements, 2);

  const invalid: Array<Parameters<ExtensionApprovalLedger['alarmActivityPage']>[0]> = [
    { limit: 0 },
    { limit: MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY + 1 },
    { limit: 1.5 },
    { before: 0 },
    { before: 1.5 },
    { before: Number.NaN },
    { after: -1 },
    { after: 1.5 },
    { before: 2, after: 2 },
    { before: 2, after: 3 },
    { activity: 'dismissed' as never },
    { kind: 'imminent' as never },
    { slotId: 'cache' },
    { approvalId: '' },
    { approvalId: 'x'.repeat(129) },
    { actor: '' },
    { actor: 'x'.repeat(129) },
    { since: -1 },
    { since: 1.5 },
    { until: -1 },
    { until: Number.POSITIVE_INFINITY },
    { since: 10, until: 5 },
  ];
  for (const query of invalid) {
    assert.throws(
      () => ledger.alarmActivityPage(query),
      isCode('E_VALIDATION_FAILED'),
      JSON.stringify(query),
    );
  }

  assert.throws(() => ledger.alarmActivityPage({ limit: '2' as never }), isCode('E_VALIDATION_FAILED'));
  assert.throws(
    () => ledger.alarmActivityPage({ slotId: 5 as never }),
    isCode('E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => ledger.alarmActivityPage({ since: '10' as never }),
    isCode('E_VALIDATION_FAILED'),
  );
  for (const query of [
    { before: '2' as never },
    { after: '1' as never },
    { approvalId: 5 as never },
    { actor: 5 as never },
    { activity: 5 as never },
    { kind: 5 as never },
  ]) {
    assert.throws(
      () => ledger.alarmActivityPage(query),
      isCode('E_VALIDATION_FAILED'),
      JSON.stringify(query),
    );
  }
});

test('alarm activity export renders CSV and NDJSON with escaping', () => {
  const entries: readonly ExtensionApprovalAlarmActivity[] = [
    {
      sequence: 7,
      activity: 'acknowledged',
      kind: 'near-due',
      approvalId: 'a,1',
      slotId: 'ai',
      deadlineAt: 100,
      at: 50,
      actor: 'a"b',
    },
    {
      sequence: 8,
      activity: 'snoozed',
      kind: 'expired',
      approvalId: 'r2',
      slotId: 'monitor',
      deadlineAt: 200,
      at: 60,
      snoozedUntil: 70,
    },
  ];
  assert.equal(
    renderExtensionApprovalAlarmActivityCsv(entries),
    [
      'sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil',
      '7,50,acknowledged,near-due,ai,"a,1",100,"a""b",',
      '8,60,snoozed,expired,monitor,r2,200,,70',
      '',
    ].join('\n'),
  );
  assert.equal(
    renderExtensionApprovalAlarmActivityCsv([]),
    'sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil\n',
  );
  assert.equal(
    renderExtensionApprovalAlarmActivityNdjson(entries),
    `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
  );
  assert.equal(renderExtensionApprovalAlarmActivityNdjson([]), '');
  assert.equal(
    renderExtensionApprovalAlarmActivityExport(entries, 'csv'),
    renderExtensionApprovalAlarmActivityCsv(entries),
  );
  assert.equal(
    renderExtensionApprovalAlarmActivityExport(entries, 'ndjson'),
    renderExtensionApprovalAlarmActivityNdjson(entries),
  );
});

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

test('control route pages filtered alarm activity and exports CSV or NDJSON', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-activity-page-http-'));
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-alarm-activity-page',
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

    const install = resultsOf(
      await callJson(base, 'POST', '/control/extensions/lifecycle/ai/install', {
        version: '1.0.0',
      }),
      202,
    ) as { approval: { id: string; deadlineAt: number } };
    const installId = install.approval.id;
    const installDeadline = install.approval.deadlineAt;
    assert.equal(
      (resultsOf(await callJson(base, 'POST', '/control/extensions/lifecycle/approvals/alarms')))[
        'delivered'
      ],
      1,
    );
    assert.equal(
      (
        await callJson(
          base,
          'POST',
          `/control/extensions/lifecycle/approvals/${installId}/alarms/ack`,
          { kind: 'near-due', deadlineAt: installDeadline, acknowledgedBy: 'ops' },
        )
      ).status,
      200,
    );

    const monitor = resultsOf(
      await callJson(base, 'POST', '/control/extensions/lifecycle/monitor/start', {
        version: '1.0.0',
      }),
      202,
    ) as { approval: { id: string; deadlineAt: number } };
    const monitorId = monitor.approval.id;
    const monitorDeadline = monitor.approval.deadlineAt;
    const snoozed = await callJson(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${monitorId}/alarms/snooze`,
      {
        kind: 'near-due',
        deadlineAt: monitorDeadline,
        snoozeMs: 1_000,
        snoozedBy: 'sre',
      },
    );
    assert.equal(snoozed.status, 200, JSON.stringify(snoozed.json));

    const all = resultsOf(
      await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/activity'),
    );
    const entries = all['activity'] as Array<Record<string, unknown>>;
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.['sequence'], 1);
    assert.equal(entries[0]?.['approvalId'], installId);
    assert.equal(entries[1]?.['sequence'], 2);
    assert.equal(entries[1]?.['approvalId'], monitorId);
    assert.deepEqual(all['page'], {
      limit: MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY,
      total: 2,
      before: null,
      after: null,
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    });

    const latest = resultsOf(
      await callJson(
        base,
        'GET',
        '/control/extensions/lifecycle/approvals/alarms/activity?limit=1',
      ),
    );
    assert.deepEqual(
      (latest['activity'] as Array<Record<string, unknown>>).map((entry) => entry['sequence']),
      [2],
    );
    assert.deepEqual(latest['page'], {
      limit: 1,
      total: 2,
      before: null,
      after: null,
      hasOlder: true,
      hasNewer: false,
      olderCursor: 2,
      newerCursor: null,
    });

    const older = resultsOf(
      await callJson(
        base,
        'GET',
        '/control/extensions/lifecycle/approvals/alarms/activity?limit=1&before=2',
      ),
    );
    assert.deepEqual(
      (older['activity'] as Array<Record<string, unknown>>).map((entry) => entry['sequence']),
      [1],
    );
    assert.equal((older['page'] as Record<string, unknown>)['hasOlder'], false);
    assert.equal((older['page'] as Record<string, unknown>)['hasNewer'], true);
    assert.equal((older['page'] as Record<string, unknown>)['newerCursor'], 1);

    const forward = resultsOf(
      await callJson(
        base,
        'GET',
        '/control/extensions/lifecycle/approvals/alarms/activity?after=1',
      ),
    );
    assert.deepEqual(
      (forward['activity'] as Array<Record<string, unknown>>).map((entry) => entry['sequence']),
      [2],
    );
    assert.equal((forward['page'] as Record<string, unknown>)['hasOlder'], true);
    assert.equal((forward['page'] as Record<string, unknown>)['hasNewer'], false);

    const filtered = resultsOf(
      await callJson(
        base,
        'GET',
        '/control/extensions/lifecycle/approvals/alarms/activity?activity=snoozed&kind=near-due&slotId=monitor&actor=sre&approvalId=' +
          encodeURIComponent(monitorId) +
          '&since=0&until=9999999999999',
      ),
    );
    assert.deepEqual(
      (filtered['activity'] as Array<Record<string, unknown>>).map((entry) => entry['sequence']),
      [2],
    );
    assert.equal((filtered['page'] as Record<string, unknown>)['total'], 1);
    assert.equal((filtered['metrics'] as Record<string, unknown>)['acknowledgements'], 1);

    const none = resultsOf(
      await callJson(
        base,
        'GET',
        '/control/extensions/lifecycle/approvals/alarms/activity?until=1',
      ),
    );
    assert.deepEqual(none['activity'], []);
    assert.equal((none['page'] as Record<string, unknown>)['total'], 0);

    for (const query of [
      'limit=0',
      'limit=501',
      'limit=abc',
      'limit=1.5',
      'before=0',
      'before=abc',
      'after=-1',
      'after=abc',
      'before=2&after=2',
      'before=2&after=3',
      'activity=dismissed',
      'kind=imminent',
      'slotId=cache',
      'approvalId=',
      'approvalId=' + 'x'.repeat(129),
      'actor=',
      'actor=' + 'x'.repeat(129),
      'since=abc',
      'since=9007199254740992',
      'until=-1',
      'until=9007199254740992',
      'since=10&until=5',
      'slot=ai',
    ]) {
      const rejected = await callJson(
        base,
        'GET',
        `/control/extensions/lifecycle/approvals/alarms/activity?${query}`,
      );
      assert.equal(rejected.status, 400, query);
      assert.equal(rejected.json?.['code'], 'E_VALIDATION_FAILED', query);
    }

    const csvResponse = await fetch(
      base +
        '/control/extensions/lifecycle/approvals/alarms/activity/export?format=csv&actor=' +
        encodeURIComponent('ops'),
    );
    assert.equal(csvResponse.status, 200);
    assert.equal(csvResponse.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(
      csvResponse.headers.get('content-disposition'),
      'attachment; filename="extension-alarm-activity.csv"',
    );
    assert.ok(csvResponse.headers.get('x-nova-applied') !== null);
    const csvText = await csvResponse.text();
    const csvLines = csvText.trimEnd().split('\n');
    assert.equal(
      csvLines[0],
      'sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil',
    );
    assert.equal(csvLines.length, 2);
    assert.ok(csvLines[1]!.startsWith(`1,`), csvLines[1]);
    assert.ok(csvLines[1]!.endsWith(',ops,'), csvLines[1]);

    const defaultCsv = await fetch(
      base + '/control/extensions/lifecycle/approvals/alarms/activity/export',
    );
    assert.equal(defaultCsv.status, 200);
    assert.equal(
      defaultCsv.headers.get('content-disposition'),
      'attachment; filename="extension-alarm-activity.csv"',
    );
    assert.equal((await defaultCsv.text()).trimEnd().split('\n').length, 3);

    const ndjsonResponse = await fetch(
      base +
        '/control/extensions/lifecycle/approvals/alarms/activity/export?format=ndjson&activity=snoozed',
    );
    assert.equal(ndjsonResponse.status, 200);
    assert.equal(ndjsonResponse.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
    assert.equal(
      ndjsonResponse.headers.get('content-disposition'),
      'attachment; filename="extension-alarm-activity.ndjson"',
    );
    const ndjsonLines = (await ndjsonResponse.text()).trimEnd().split('\n');
    assert.equal(ndjsonLines.length, 1);
    const parsed = JSON.parse(ndjsonLines[0]!) as Record<string, unknown>;
    assert.equal(parsed['sequence'], 2);
    assert.equal(parsed['approvalId'], monitorId);
    assert.equal(parsed['actor'], 'sre');

    const emptyExport = await fetch(
      base +
        '/control/extensions/lifecycle/approvals/alarms/activity/export?format=ndjson&actor=nobody',
    );
    assert.equal(emptyExport.status, 200);
    assert.equal(await emptyExport.text(), '');

    const headerOnly = await fetch(
      base +
        '/control/extensions/lifecycle/approvals/alarms/activity/export?actor=nobody',
    );
    assert.equal(
      await headerOnly.text(),
      'sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil\n',
    );

    for (const query of [
      'format=xml',
      'actor=',
      'kind=imminent',
      'since=10&until=5',
      'limit=1',
      'cursor=1',
    ]) {
      const rejected = await callJson(
        base,
        'GET',
        `/control/extensions/lifecycle/approvals/alarms/activity/export?${query}`,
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
      nodeId: 'node-alarm-activity-page-surface',
      rootDirectory: join(root, 'surface-root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
    },
    join(root, 'surface-default'),
  );
  try {
    const page = surface.approvalAlarmActivityPage();
    assert.equal(Object.isFrozen(page), true);
    assert.deepEqual(page.activity, []);
    assert.equal(page.page.total, 0);
    assert.equal(page.page.limit, MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY);
    assert.throws(() => surface.approvalAlarmActivityPage({ limit: 0 }), isCode('E_VALIDATION_FAILED'));
    assert.throws(
      () => surface.approvalAlarmActivityPage({ after: 2, before: 2 }),
      isCode('E_VALIDATION_FAILED'),
    );
  } finally {
    surface.close();
    rmSync(root, { recursive: true, force: true });
  }
});
