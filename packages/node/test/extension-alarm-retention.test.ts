import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
  ExtensionApprovalAlarmJournal,
  ExtensionApprovalAlarmStream,
  MAX_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
  MIN_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
  exportExtensionApprovalAlarmEvents,
  parseExtensionApprovalAlarmExportQuery,
  renderExtensionApprovalAlarmExport,
  renderExtensionApprovalAlarmExportCsv,
  renderExtensionApprovalAlarmExportNdjson,
  type ExtensionApprovalAlarmEvent,
  type ExtensionApprovalAlarmEventInput,
} from '../src/http/extension-alarm-stream.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';

function configError(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function validationError(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VALIDATION_FAILED';
}

function input(
  type: ExtensionApprovalAlarmEventInput['type'],
  overrides: Partial<ExtensionApprovalAlarmEventInput> = {},
): ExtensionApprovalAlarmEventInput {
  return {
    type,
    approvalId: 'approval-1',
    kind: 'near-due',
    deadlineAt: 5_000,
    ...overrides,
  };
}

function stored(
  seq: number,
  at: number,
  overrides: Partial<ExtensionApprovalAlarmEvent> = {},
): ExtensionApprovalAlarmEvent {
  return {
    seq,
    type: 'alarm.delivered',
    at,
    approvalId: `approval-${seq}`,
    kind: 'expired',
    deadlineAt: 4_000,
    ...overrides,
  };
}

test('alarm journal validates retention options and filters, prunes and compacts by age', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-retention-journal-'));
  try {
    const file = join(root, 'retention.jsonl');
    assert.throws(
      () => new ExtensionApprovalAlarmJournal({ file, now: 5 as never }),
      configError('extensionApprovalAlarmJournal.now'),
    );
    for (const retentionMs of [
      0,
      MIN_EXTENSION_APPROVAL_ALARM_RETENTION_MS - 1,
      MAX_EXTENSION_APPROVAL_ALARM_RETENTION_MS + 1,
      1.5,
      '1000',
    ]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmJournal({
            file,
            retentionMs: retentionMs as never,
          }),
        configError('extensionApprovalAlarmJournal.retentionMs'),
      );
    }

    // Missing and directory paths answer nothing on read and prune.
    const missing = new ExtensionApprovalAlarmJournal({ file: join(root, 'missing.jsonl') });
    assert.equal(missing.retentionMs, null);
    assert.equal(missing.latestSeq, 0);
    assert.deepEqual(missing.prune(), []);
    const directory = join(root, 'journal-dir');
    mkdirSync(directory);
    assert.deepEqual(new ExtensionApprovalAlarmJournal({ file: directory }).prune(), []);

    let now = 10_000;
    writeFileSync(
      file,
      `${JSON.stringify(stored(1, 1_000))}\n${JSON.stringify(stored(2, 8_000))}\n`,
      'utf8',
    );
    const journal = new ExtensionApprovalAlarmJournal({
      file,
      retentionMs: 3_000,
      now: () => now,
    });
    assert.equal(journal.retentionMs, 3_000);
    // Reading hides the expired event without rewriting the file.
    assert.deepEqual(
      journal.read().map((event) => event.seq),
      [2],
    );
    assert.equal(journal.latestSeq, 2);
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 2);
    assert.deepEqual(
      journal.load().map((event) => event.seq),
      [2],
    );

    assert.deepEqual(
      journal.prune().map((event) => event.seq),
      [2],
    );
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);

    // Once every event expired, prune rewrites an empty file and load stays empty.
    now = 20_000;
    assert.deepEqual(journal.prune(), []);
    assert.equal(readFileSync(file, 'utf8'), '');
    assert.deepEqual(journal.load(), []);
    assert.equal(journal.latestSeq, 2);

    // A failed prune rewrite is swallowed and leaves the file intact.
    const stuckFile = join(root, 'stuck.jsonl');
    writeFileSync(stuckFile, `${JSON.stringify(stored(5, 1_000))}\n`, 'utf8');
    mkdirSync(`${stuckFile}.tmp-${process.pid}`);
    const stuck = new ExtensionApprovalAlarmJournal({
      file: stuckFile,
      retentionMs: 3_000,
      now: () => now,
    });
    assert.deepEqual(stuck.prune(), []);
    assert.equal(readFileSync(stuckFile, 'utf8').trim().split('\n').length, 1);

    // Append compaction keeps only unexpired events within the newest window.
    const compactFile = join(root, 'compact.jsonl');
    let clock = 10_000;
    const compact = new ExtensionApprovalAlarmJournal({
      file: compactFile,
      maxEvents: 2,
      retentionMs: 3_000,
      now: () => clock,
    });
    compact.append(stored(1, 1_000));
    compact.append(stored(2, 8_000));
    clock = 10_000;
    compact.append(stored(3, 10_000));
    compact.append(stored(4, 10_000));
    const compacted = readFileSync(compactFile, 'utf8').trim().split('\n');
    assert.deepEqual(
      compacted.map((line) => (JSON.parse(line) as { seq: number }).seq),
      [3, 4],
    );
    assert.equal(compact.latestSeq, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm stream retention evicts aged events and keeps sequence continuity across expiry', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-retention-stream-'));
  try {
    let now = 1_000;
    const stream = new ExtensionApprovalAlarmStream({
      retentionMs: 1_000,
      now: () => now,
    });
    assert.equal(stream.retentionMs, 1_000);
    assert.equal(stream.journalFile, null);
    stream.publish(input('alarm.enqueued'));
    now = 2_000;
    stream.publish(input('alarm.delivered'));
    now = 3_000;
    assert.equal(stream.size, 1);
    assert.equal(stream.oldestSeq, 2);
    assert.deepEqual(
      stream.replay(0).map((event) => event.seq),
      [2],
    );
    stream.publish(input('alarm.failed', { attempts: 1 }));
    assert.deepEqual(
      stream.replay(0).map((event) => event.seq),
      [2, 3],
    );
    now = 5_000;
    assert.equal(stream.size, 0);
    assert.equal(stream.oldestSeq, null);
    assert.deepEqual(stream.replay(0), []);
    assert.equal(stream.latestSeq, 3);

    // Invalid stream retention options fail closed, and accepted options pass
    // through the lifecycle surface to the underlying stream.
    for (const retentionMs of [0, 999, MAX_EXTENSION_APPROVAL_ALARM_RETENTION_MS + 1, '1000']) {
      assert.throws(
        () => new ExtensionApprovalAlarmStream({ retentionMs: retentionMs as never }),
        configError('extensionApprovalAlarmStream.retentionMs'),
      );
    }
    const journalFile = join(root, 'alarms.jsonl');
    const settings = {
      nodeId: 'node-alarm-retention',
      rootDirectory: join(root, 'root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: {
          authorize: () => ({ decision: 'pending' as const }),
          alarm: () => {},
        },
        ttlMs: 300_000,
        nearDueMs: 600_000,
        alarms: { intervalMs: 3_600_000, backoffMs: 0 },
      },
    };
    assert.throws(
      () =>
        new ExtensionLifecycleSurface(settings, join(root, 'default'), {
          approvalAlarmJournalFile: journalFile,
          approvalAlarmRetentionMs: 999,
        }),
      configError('extensionApprovalAlarmStream.retentionMs'),
    );
    const surface = new ExtensionLifecycleSurface(settings, join(root, 'default'), {
      approvalAlarmJournalFile: journalFile,
      approvalAlarmRetentionMs: MIN_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
    });
    assert.equal(surface.approvalAlarmStream().retentionMs, MIN_EXTENSION_APPROVAL_ALARM_RETENTION_MS);
    surface.close();

    // After a restart where every retained event expired on disk, the stream
    // still restores the highest sequence from the journal and numbers the next
    // publish above it.
    const restartFile = join(root, 'restart.jsonl');
    let firstClock = 10_000;
    const first = new ExtensionApprovalAlarmStream({
      journalFile: restartFile,
      retentionMs: 1_000,
      now: () => firstClock,
    });
    first.publish(input('alarm.enqueued'));
    firstClock = 10_500;
    first.publish(input('alarm.delivered'));
    let secondClock = 12_000;
    const second = new ExtensionApprovalAlarmStream({
      journalFile: restartFile,
      retentionMs: 1_000,
      now: () => secondClock,
    });
    assert.equal(second.latestSeq, 2);
    assert.equal(second.size, 0);
    const third = second.publish(input('alarm.failed', { attempts: 1 }));
    assert.equal(third.seq, 3);
    assert.equal(second.retentionMs, 1_000);
    const reloaded = new ExtensionApprovalAlarmStream({
      journalFile: restartFile,
      retentionMs: 1_000,
      now: () => secondClock,
    });
    assert.deepEqual(
      reloaded.replay(0).map((event) => event.seq),
      [3],
    );

    // A follower learns about sequences whose journal events already expired
    // without inventing events for them.
    const gapFile = join(root, 'gap.jsonl');
    let followerClock = 0;
    const follower = new ExtensionApprovalAlarmStream({
      journalFile: gapFile,
      retentionMs: 1_000,
      now: () => followerClock,
    });
    let writerClock = 1_000;
    const writer = new ExtensionApprovalAlarmStream({
      journalFile: gapFile,
      now: () => writerClock,
    });
    writer.publish(input('alarm.enqueued'));
    writerClock = 1_100;
    writer.publish(input('alarm.delivered'));
    followerClock = 5_000;
    const gap = follower.syncFromJournal();
    assert.deepEqual(gap, []);
    assert.equal(Object.isFrozen(gap), true);
    assert.equal(follower.latestSeq, 2);
    writerClock = 5_000;
    writer.publish(input('alarm.failed', { attempts: 2 }));
    assert.deepEqual(
      follower.syncFromJournal().map((event) => event.seq),
      [3],
    );
    assert.equal(follower.size, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm export parses bounds, renders CSV and NDJSON and filters by timestamp', () => {
  const base = 'http://127.0.0.1/control/extensions/lifecycle/approvals/alarms/export';
  assert.deepEqual(parseExtensionApprovalAlarmExportQuery(new URL(base)), { format: 'csv' });
  assert.deepEqual(
    parseExtensionApprovalAlarmExportQuery(new URL(`${base}?format=ndjson&since=10&until=20`)),
    { format: 'ndjson', since: 10, until: 20 },
  );
  assert.deepEqual(
    parseExtensionApprovalAlarmExportQuery(new URL(`${base}?format=csv&until=0`)),
    { format: 'csv', until: 0 },
  );
  for (const query of [
    'format=xml',
    'format=',
    'since=-1',
    'since=1.5',
    'since=abc',
    'until=1.5',
    'until=abc',
    'since=20&until=10',
    'since=9007199254740992',
    'until=9007199254740992',
  ]) {
    assert.throws(
      () => parseExtensionApprovalAlarmExportQuery(new URL(`${base}?${query}`)),
      validationError,
      query,
    );
  }

  const events: ExtensionApprovalAlarmEvent[] = [
    stored(1, 1_000, { type: 'alarm.enqueued', kind: 'near-due', deadlineAt: 5_000 }),
    stored(2, 1_500, {
      type: 'alarm.acknowledged',
      actor: 'sre, "lead"\nnight',
      attempts: 2,
      retryAt: 2_000,
      snoozedUntil: 3_000,
    }),
    stored(3, 2_000),
  ];
  assert.equal(
    renderExtensionApprovalAlarmExportCsv([]),
    'seq,at,type,approvalId,kind,deadlineAt,attempts,retryAt,snoozedUntil,actor\n',
  );
  assert.equal(renderExtensionApprovalAlarmExportNdjson([]), '');
  const csv = renderExtensionApprovalAlarmExportCsv(events);
  assert.equal(
    csv,
    [
      'seq,at,type,approvalId,kind,deadlineAt,attempts,retryAt,snoozedUntil,actor',
      '1,1000,alarm.enqueued,approval-1,near-due,5000,,,,',
      '2,1500,alarm.acknowledged,approval-2,expired,4000,2,2000,3000,"sre, ""lead""\nnight"',
      '3,2000,alarm.delivered,approval-3,expired,4000,,,,',
      '',
    ].join('\n'),
  );
  const ndjson = renderExtensionApprovalAlarmExportNdjson(events);
  assert.equal(ndjson.trim().split('\n').length, 3);
  assert.deepEqual(
    JSON.parse(ndjson.split('\n')[1]!) as Record<string, unknown>,
    {
      seq: 2,
      type: 'alarm.acknowledged',
      at: 1_500,
      approvalId: 'approval-2',
      kind: 'expired',
      deadlineAt: 4_000,
      attempts: 2,
      retryAt: 2_000,
      snoozedUntil: 3_000,
      actor: 'sre, "lead"\nnight',
    },
  );
  assert.equal(renderExtensionApprovalAlarmExport(events, 'csv'), csv);
  assert.equal(renderExtensionApprovalAlarmExport(events, 'ndjson'), ndjson);

  const stream = new ExtensionApprovalAlarmStream();
  for (const event of events) {
    stream.publish({
      type: event.type,
      approvalId: event.approvalId,
      kind: event.kind,
      deadlineAt: event.deadlineAt,
      at: event.at,
      ...(event.attempts === undefined ? {} : { attempts: event.attempts }),
      ...(event.retryAt === undefined ? {} : { retryAt: event.retryAt }),
      ...(event.snoozedUntil === undefined ? {} : { snoozedUntil: event.snoozedUntil }),
      ...(event.actor === undefined ? {} : { actor: event.actor }),
    });
  }
  const exportedSeqs = (query: string): number[] =>
    exportExtensionApprovalAlarmEvents(
      stream,
      parseExtensionApprovalAlarmExportQuery(new URL(`${base}?format=ndjson&${query}`)),
    )
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { seq: number }).seq);
  assert.deepEqual(exportedSeqs(''), [1, 2, 3]);
  assert.deepEqual(exportedSeqs('since=1600'), [3]);
  assert.deepEqual(exportedSeqs('until=1200'), [1]);
  assert.deepEqual(exportedSeqs('since=1200&until=1600'), [2]);
  const fullNdjson = exportExtensionApprovalAlarmEvents(stream, { format: 'ndjson' });
  assert.equal(fullNdjson.trim().split('\n').length, 3);
});

test('HTTP alarm export route streams CSV and NDJSON with bounds, errors and 503', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-retention-http-'));
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-alarm-retention',
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: {
            authorize: () => ({ decision: 'pending' }),
            alarm: () => {},
          },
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
    assert.ok(DEFAULT_EXTENSION_APPROVAL_ALARM_RETENTION_MS > 0);
    const emptyCsv = await fetch(`${base}/control/extensions/lifecycle/approvals/alarms/export`);
    assert.equal(emptyCsv.status, 200);
    assert.equal(emptyCsv.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(
      emptyCsv.headers.get('content-disposition'),
      'attachment; filename="extension-approval-alarms.csv"',
    );
    assert.notEqual(emptyCsv.headers.get('x-nova-applied'), null);
    assert.equal(
      await emptyCsv.text(),
      'seq,at,type,approvalId,kind,deadlineAt,attempts,retryAt,snoozedUntil,actor\n',
    );
    const emptyNdjson = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/export?format=ndjson`,
    );
    assert.equal(emptyNdjson.status, 200);
    assert.equal(emptyNdjson.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
    assert.equal(
      emptyNdjson.headers.get('content-disposition'),
      'attachment; filename="extension-approval-alarms.ndjson"',
    );
    assert.equal(await emptyNdjson.text(), '');

    const installed = await fetch(`${base}/control/extensions/lifecycle/ai/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.0.0' }),
    });
    assert.equal(installed.status, 202);
    const delivered = await fetch(`${base}/control/extensions/lifecycle/approvals/alarms`, {
      method: 'POST',
    });
    assert.equal(delivered.status, 200);

    const csv = await fetch(`${base}/control/extensions/lifecycle/approvals/alarms/export`);
    assert.equal(csv.status, 200);
    const csvText = await csv.text();
    const csvLines = csvText.trim().split('\n');
    assert.equal(csvLines.length, 3);
    assert.match(csvLines[1]!, /^1,\d+,alarm\.enqueued,/);
    assert.match(csvLines[2]!, /^2,\d+,alarm\.delivered,/);

    const ndjson = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/export?format=ndjson`,
    );
    assert.equal(ndjson.status, 200);
    const events = (await ndjson.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { seq: number; at: number });
    assert.deepEqual(
      events.map((event) => event.seq),
      [1, 2],
    );
    const latestAt = Math.max(...events.map((event) => event.at));
    const bounded = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/export?format=ndjson&since=${latestAt}`,
    );
    const boundedEvents = (await bounded.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { seq: number; at: number });
    assert.ok(boundedEvents.length >= 1);
    assert.ok(boundedEvents.every((event) => event.at >= latestAt));
    const none = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/export?since=0&until=0`,
    );
    assert.equal(
      await none.text(),
      'seq,at,type,approvalId,kind,deadlineAt,attempts,retryAt,snoozedUntil,actor\n',
    );

    for (const query of [
      'format=xml',
      'since=-1',
      'since=1.5',
      'since=abc',
      'until=1.5',
      'until=abc',
      'since=20&until=10',
      'unknown=1',
    ]) {
      const refused = await fetch(
        `${base}/control/extensions/lifecycle/approvals/alarms/export?${query}`,
      );
      assert.equal(refused.status, 400, query);
      const problem = (await refused.json()) as { code?: string };
      assert.equal(problem.code, 'E_VALIDATION_FAILED', query);
    }
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }

  const unconfiguredRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-export-unconfigured-'));
  const unconfigured = createNovaServer(
    parseUserConfig({
      dataDir: unconfiguredRoot,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
  );
  const unconfiguredListening = await unconfigured.listen();
  try {
    const refused = await fetch(
      `http://${unconfiguredListening.host}:${unconfiguredListening.port}/control/extensions/lifecycle/approvals/alarms/export`,
    );
    assert.equal(refused.status, 503);
    const problem = (await refused.json()) as { code?: string };
    assert.equal(problem.code, 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
  } finally {
    await unconfigured.close();
    rmSync(unconfiguredRoot, { recursive: true, force: true });
  }
});
