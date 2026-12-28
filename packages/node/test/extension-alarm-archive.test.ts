import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  DEFAULT_EXTENSION_ALARM_ARCHIVE_RETENTION_MS,
  DEFAULT_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
  EXTENSION_ALARM_ARCHIVE_DIRECTORY,
  EXTENSION_ALARM_ARCHIVE_SCHEMA,
  ExtensionApprovalAlarmArchive,
  ExtensionApprovalAlarmMaintainer,
  MAX_EXTENSION_ALARM_ARCHIVE_RETENTION_MS,
  MAX_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
  parseExtensionApprovalAlarmArchiveQuery,
} from '../src/http/extension-alarm-archive.ts';
import {
  EXTENSION_APPROVAL_ALARM_JOURNAL_FILE,
  ExtensionApprovalAlarmJournal,
  ExtensionApprovalAlarmStream,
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

function archiveError(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_EXTENSION_ALARM_ARCHIVE_FAILED';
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

function lifecycleSettings(nodeId: string, root: string): {
  readonly nodeId: string;
  readonly rootDirectory: string;
  readonly registries: readonly { readonly url: string }[];
  readonly approvals: {
    readonly gate: {
      readonly authorize: () => { readonly decision: 'pending' };
      readonly alarm: () => void;
    };
    readonly ttlMs: number;
    readonly nearDueMs: number;
    readonly alarms: { readonly intervalMs: number; readonly backoffMs: number };
  };
} {
  return {
    nodeId,
    rootDirectory: root,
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
}

test('alarm archive validates options, appends unique segments, queries and prunes tiers', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-'));
  try {
    const directory = join(root, 'archive');
    assert.throws(
      () => new ExtensionApprovalAlarmArchive(null as never),
      configError('extensionApprovalAlarmArchive'),
    );
    for (const value of ['', 5, null]) {
      assert.throws(
        () => new ExtensionApprovalAlarmArchive({ directory: value as never }),
        configError('extensionApprovalAlarmArchive.directory'),
      );
    }
    for (const retentionMs of [
      0,
      999,
      MAX_EXTENSION_ALARM_ARCHIVE_RETENTION_MS + 1,
      1.5,
      '1000',
    ]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmArchive({
            directory,
            retentionMs: retentionMs as never,
          }),
        configError('extensionApprovalAlarmArchive.retentionMs'),
      );
    }
    assert.throws(
      () => new ExtensionApprovalAlarmArchive({ directory, now: 5 as never }),
      configError('extensionApprovalAlarmArchive.now'),
    );

    let now = 10_000;
    const archive = new ExtensionApprovalAlarmArchive({
      directory,
      retentionMs: 5_000,
      now: () => now,
    });
    assert.equal(archive.directory, directory);
    assert.equal(archive.retentionMs, 5_000);
    assert.equal(new ExtensionApprovalAlarmArchive({ directory }).retentionMs, null);
    assert.deepEqual(archive.segments(), []);
    assert.deepEqual(archive.query({ after: 0, limit: 10 }), {
      events: [],
      count: 0,
      more: false,
    });
    assert.deepEqual(archive.prune(), []);

    assert.throws(() => archive.append(null as never), validationError);
    assert.throws(() => archive.append([{ seq: 'bad' }] as never), validationError);
    assert.deepEqual(archive.append([]), { file: null, archived: 0 });

    const e1 = stored(1, 1_000, { origin: 'node-a' });
    const e2 = stored(2, 9_000);
    const e3 = stored(3, 9_500);
    assert.deepEqual(archive.append([e2, e1]), { file: 'alarm-archive-1-2.jsonl', archived: 2 });
    const segmentText = readFileSync(join(directory, 'alarm-archive-1-2.jsonl'), 'utf8');
    assert.equal(segmentText.endsWith('\n'), true);
    const lines = segmentText.trim().split('\n');
    assert.deepEqual(JSON.parse(lines[0]!) as Record<string, unknown>, {
      schema: EXTENSION_ALARM_ARCHIVE_SCHEMA,
      firstSeq: 1,
      lastSeq: 2,
      count: 2,
    });
    assert.deepEqual(
      lines.slice(1).map((line) => (JSON.parse(line) as { seq: number }).seq),
      [1, 2],
    );
    assert.deepEqual(archive.append([e1, e2]), { file: null, archived: 0 });
    assert.deepEqual(archive.append([e2, e3]), { file: 'alarm-archive-3-3.jsonl', archived: 1 });
    assert.deepEqual(archive.append([stored(4, 1_000)]), {
      file: 'alarm-archive-4-4.jsonl',
      archived: 1,
    });

    // Tolerant scan: foreign schema, header-only, directory, malformed lines,
    // duplicate sequences and unordered timestamps are handled without throwing.
    const tolerantDirectory = join(root, 'tolerant');
    mkdirSync(tolerantDirectory, { recursive: true });
    writeFileSync(
      join(tolerantDirectory, 'alarm-archive-10-10.jsonl'),
      `{"schema":2}\n${JSON.stringify(stored(10, 1_000))}\n`,
    );
    writeFileSync(
      join(tolerantDirectory, 'alarm-archive-11-11.jsonl'),
      '{"schema":1,"firstSeq":11}\n',
    );
    writeFileSync(
      join(tolerantDirectory, 'alarm-archive-12-12.jsonl'),
      [
        JSON.stringify(stored(12, 3_000)),
        'not-json',
        JSON.stringify({ seq: 13 }),
        JSON.stringify(stored(12, 3_000, { approvalId: 'duplicate' })),
      ].join('\n'),
    );
    writeFileSync(
      join(tolerantDirectory, 'alarm-archive-14-14.jsonl'),
      `${JSON.stringify(stored(14, 1_500))}\n`,
    );
    writeFileSync(
      join(tolerantDirectory, 'alarm-archive-16-16.jsonl'),
      `${JSON.stringify(stored(12, 3_000, { approvalId: 'cross-segment-duplicate' }))}\n`,
    );
    writeFileSync(
      join(tolerantDirectory, 'alarm-archive-20-22.jsonl'),
      [
        JSON.stringify(stored(20, 1_000)),
        JSON.stringify(stored(21, 5_000)),
        JSON.stringify(stored(22, 3_000)),
      ].join('\n'),
    );
    writeFileSync(join(tolerantDirectory, 'unrelated.txt'), 'ignore');
    mkdirSync(join(tolerantDirectory, 'alarm-archive-15-15.jsonl'));
    const tolerant = new ExtensionApprovalAlarmArchive({ directory: tolerantDirectory });
    const segments = tolerant.segments();
    assert.deepEqual(
      segments.map((segment) => segment.file),
      [
        'alarm-archive-12-12.jsonl',
        'alarm-archive-16-16.jsonl',
        'alarm-archive-14-14.jsonl',
        'alarm-archive-20-22.jsonl',
      ],
    );
    assert.deepEqual(
      segments.map((segment) => [segment.firstSeq, segment.lastSeq, segment.events]),
      [
        [12, 12, 1],
        [12, 12, 1],
        [14, 14, 1],
        [20, 22, 3],
      ],
    );
    const multi = segments[3]!;
    assert.equal(multi.oldestAt, 1_000);
    assert.equal(multi.newestAt, 5_000);
    assert.ok(multi.bytes > 0);
    const all = tolerant.query({ after: 0, limit: 10 });
    assert.deepEqual(
      all.events.map((event) => event.seq),
      [12, 14, 20, 21, 22],
    );
    assert.equal(all.count, 5);
    assert.equal(all.more, false);
    assert.equal(
      all.events.find((event) => event.seq === 12)?.approvalId,
      'duplicate',
    );
    assert.deepEqual(
      tolerant.query({ after: 0, limit: 10, since: 3_000 }).events.map((event) => event.seq),
      [12, 21, 22],
    );
    assert.deepEqual(
      tolerant.query({ after: 0, limit: 10, until: 1_500 }).events.map((event) => event.seq),
      [14, 20],
    );
    assert.deepEqual(
      tolerant.query({ after: 12, limit: 10 }).events.map((event) => event.seq),
      [14, 20, 21, 22],
    );
    const limited = tolerant.query({ after: 0, limit: 2 });
    assert.deepEqual(
      limited.events.map((event) => event.seq),
      [12, 14],
    );
    assert.equal(limited.count, 2);
    assert.equal(limited.more, true);

    // Archive tier pruning by newest event age and abandoned temporary files.
    const staleTemp = join(directory, 'alarm-archive-99-99.jsonl.1.0.tmp');
    const freshTemp = join(directory, 'alarm-archive-98-98.jsonl.1.0.tmp');
    writeFileSync(staleTemp, 'stale');
    utimesSync(staleTemp, new Date(0), new Date(0));
    writeFileSync(freshTemp, 'fresh');
    mkdirSync(join(directory, 'alarm-archive-97-97.jsonl.1.0.tmp'));
    writeFileSync(join(directory, 'notes.tmp'), 'keep');
    now = 14_000;
    assert.deepEqual(archive.prune(), ['alarm-archive-4-4.jsonl']);
    assert.deepEqual(
      archive.segments().map((segment) => segment.file),
      ['alarm-archive-1-2.jsonl', 'alarm-archive-3-3.jsonl'],
    );
    assert.deepEqual(readdirSync(directory).includes('alarm-archive-99-99.jsonl.1.0.tmp'), false);
    assert.deepEqual(readdirSync(directory).includes('alarm-archive-98-98.jsonl.1.0.tmp'), true);
    assert.deepEqual(readdirSync(directory).includes('alarm-archive-97-97.jsonl.1.0.tmp'), true);
    assert.deepEqual(readdirSync(directory).includes('notes.tmp'), true);
    assert.deepEqual(new ExtensionApprovalAlarmArchive({ directory }).prune(Number.MAX_SAFE_INTEGER), []);
    assert.deepEqual(
      new ExtensionApprovalAlarmArchive({ directory: join(root, 'missing') }).prune(),
      [],
    );

    // I/O failure paths: a file as the archive directory, and a blocking
    // directory at the target segment name after the temporary file was written.
    const blocker = join(root, 'blocker');
    writeFileSync(blocker, 'not-a-directory');
    const blocked = new ExtensionApprovalAlarmArchive({ directory: blocker, retentionMs: 5_000 });
    assert.throws(() => blocked.append([stored(1, 1_000)]), archiveError);
    assert.deepEqual(blocked.segments(), []);
    assert.deepEqual(blocked.query({ after: 0, limit: 10 }).events, []);
    assert.deepEqual(blocked.prune(), []);

    const conflictDirectory = join(root, 'conflict');
    mkdirSync(join(conflictDirectory, 'alarm-archive-1-1.jsonl'), { recursive: true });
    writeFileSync(join(conflictDirectory, 'alarm-archive-1-1.jsonl', 'keep'), 'x');
    const conflict = new ExtensionApprovalAlarmArchive({ directory: conflictDirectory });
    assert.throws(() => conflict.append([stored(1, 1_000)]), archiveError);
    assert.deepEqual(readdirSync(conflictDirectory), ['alarm-archive-1-1.jsonl']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm journal and stream report reclaimable events and prune on demand', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-reclaim-'));
  try {
    let now = 10_000;
    const file = join(root, 'journal.jsonl');
    assert.deepEqual(
      new ExtensionApprovalAlarmJournal({ file: join(root, 'missing.jsonl') }).reclaimable(),
      [],
    );
    writeFileSync(
      file,
      [
        JSON.stringify(stored(1, 500)),
        'malformed',
        JSON.stringify(stored(2, 9_400)),
        JSON.stringify(stored(3, 9_600)),
        JSON.stringify(stored(4, 9_800)),
        JSON.stringify(stored(4, 9_800, { approvalId: 'duplicate' })),
      ].join('\n') + '\n',
      'utf8',
    );
    const journal = new ExtensionApprovalAlarmJournal({
      file,
      maxEvents: 2,
      retentionMs: 1_000,
      now: () => now,
    });
    assert.deepEqual(
      journal.reclaimable().map((event) => event.seq),
      [1, 2],
    );
    assert.deepEqual(
      journal.read().map((event) => event.seq),
      [3, 4],
    );
    assert.equal(Object.isFrozen(journal.reclaimable()), true);
    journal.prune();
    assert.deepEqual(journal.reclaimable(), []);
    const directory = join(root, 'journal-dir');
    mkdirSync(directory);
    assert.deepEqual(new ExtensionApprovalAlarmJournal({ file: directory }).reclaimable(), []);

    const capacityFile = join(root, 'capacity.jsonl');
    writeFileSync(
      capacityFile,
      [1, 2, 3].map((seq) => JSON.stringify(stored(seq, 1_000))).join('\n') + '\n',
      'utf8',
    );
    const capacity = new ExtensionApprovalAlarmJournal({ file: capacityFile, maxEvents: 2 });
    assert.deepEqual(
      capacity.reclaimable().map((event) => event.seq),
      [1],
    );
    now = 5_000;

    const memory = new ExtensionApprovalAlarmStream();
    assert.deepEqual(memory.reclaimableEvents(), []);
    assert.deepEqual(memory.pruneJournal(), []);
    assert.equal(Object.isFrozen(memory.reclaimableEvents()), true);

    const streamFile = join(root, 'stream.jsonl');
    const stream = new ExtensionApprovalAlarmStream({
      journalFile: streamFile,
      maxEvents: 3,
      retentionMs: 1_000,
      now: () => now,
    });
    stream.publish(input('alarm.enqueued', { at: 4_000 }));
    stream.publish(input('alarm.delivered', { at: 5_100 }));
    stream.publish(input('alarm.failed', { at: 5_500, attempts: 1 }));
    stream.publish(input('alarm.acknowledged', { at: 5_800, actor: 'sre' }));
    stream.publish(input('alarm.snoozed', { at: 5_950, snoozedUntil: 9_000 }));
    now = 6_000;
    assert.equal(stream.size, 3);
    assert.deepEqual(
      stream.reclaimableEvents().map((event) => event.seq),
      [1, 2],
    );
    const kept = stream.pruneJournal();
    assert.deepEqual(
      kept.map((event) => event.seq),
      [3, 4, 5],
    );
    assert.equal(readFileSync(streamFile, 'utf8').trim().split('\n').length, 3);
    assert.deepEqual(stream.reclaimableEvents(), []);
    assert.equal(stream.latestSeq, 5);
    assert.equal(stream.publish(input('alarm.enqueued')).seq, 6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm maintainer archives before pruning, bounds disk and reports failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-maintainer-'));
  try {
    const streamFile = join(root, 'maintenance.jsonl');
    const archiveDirectory = join(root, 'archive');
    let now = 10_000;
    const stream = new ExtensionApprovalAlarmStream({
      journalFile: streamFile,
      retentionMs: 1_000,
      now: () => now,
    });
    stream.publish(input('alarm.enqueued'));
    now = 12_000;
    stream.publish(input('alarm.delivered'));
    const archive = new ExtensionApprovalAlarmArchive({
      directory: archiveDirectory,
      retentionMs: 5_000,
      now: () => now,
    });
    assert.throws(
      () => new ExtensionApprovalAlarmMaintainer(null as never),
      configError('extensionApprovalAlarmMaintainer'),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmMaintainer({ stream: {} as never, archive }),
      configError('extensionApprovalAlarmMaintainer.stream'),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmMaintainer({ stream, archive: {} as never }),
      configError('extensionApprovalAlarmMaintainer.archive'),
    );
    for (const intervalMs of [0, 19, MAX_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS + 1, 1.5, '20']) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmMaintainer({
            stream,
            archive,
            intervalMs: intervalMs as never,
          }),
        configError('extensionApprovalAlarmMaintainer.intervalMs'),
      );
    }
    const maintainer = new ExtensionApprovalAlarmMaintainer({ stream, archive });
    assert.deepEqual(maintainer.status(), { intervalMs: null, lastReport: null });
    const first = maintainer.runOnce();
    assert.equal(first.archived, 1);
    assert.equal(first.pruned, 1);
    assert.equal(first.removedSegments, 0);
    assert.equal(typeof first.at, 'number');
    assert.equal('error' in first, false);
    assert.deepEqual(
      archive.segments().map((segment) => [segment.file, segment.events]),
      [['alarm-archive-1-1.jsonl', 1]],
    );
    assert.deepEqual(stream.reclaimableEvents(), []);
    assert.equal(stream.size, 1);
    assert.equal((JSON.parse(readFileSync(streamFile, 'utf8').trim()) as { seq: number }).seq, 2);

    const second = maintainer.runOnce();
    assert.equal(second.archived, 0);
    assert.equal(second.pruned, 0);
    assert.equal(second.removedSegments, 0);
    assert.deepEqual(maintainer.status().lastReport, second);

    now = 16_000;
    const third = maintainer.runOnce();
    assert.equal(third.archived, 1);
    assert.equal(third.pruned, 1);
    assert.equal(third.removedSegments, 1);
    assert.deepEqual(
      archive.segments().map((segment) => segment.file),
      ['alarm-archive-2-2.jsonl'],
    );
    maintainer.dispose();
    maintainer.dispose();

    const failingFile = join(root, 'failing.jsonl');
    const failingStream = new ExtensionApprovalAlarmStream({
      journalFile: failingFile,
      retentionMs: 1_000,
      now: () => now,
    });
    failingStream.publish(input('alarm.enqueued', { at: 1_000 }));
    const blocker = join(root, 'blocker');
    writeFileSync(blocker, 'not-a-directory');
    const failingArchive = new ExtensionApprovalAlarmArchive({
      directory: blocker,
      retentionMs: 5_000,
    });
    const failing = new ExtensionApprovalAlarmMaintainer({
      stream: failingStream,
      archive: failingArchive,
    });
    const failed = failing.runOnce();
    assert.equal(failed.archived, 0);
    assert.equal(failed.pruned, 0);
    assert.equal(failed.removedSegments, 0);
    assert.equal(failed.error, 'alarm archive segment could not be written');
    assert.equal(readFileSync(failingFile, 'utf8').trim().split('\n').length, 1);
    assert.equal(failingStream.reclaimableEvents().length, 1);

    // A non-Error throw is stringified on the report and still leaves the journal intact.
    const fakeArchive = Object.create(ExtensionApprovalAlarmArchive.prototype) as ExtensionApprovalAlarmArchive;
    (fakeArchive as unknown as { append: () => never }).append = () => {
      throw 'raw-failure';
    };
    (fakeArchive as unknown as { prune: () => readonly string[] }).prune = () => Object.freeze([]);
    const raw = new ExtensionApprovalAlarmMaintainer({
      stream: failingStream,
      archive: fakeArchive,
    });
    const rawReport = raw.runOnce();
    assert.equal(rawReport.error, 'raw-failure');
    assert.equal(rawReport.archived, 0);
    assert.equal(rawReport.pruned, 0);
    assert.equal(rawReport.removedSegments, 0);
    raw.dispose();

    const memoryStream = new ExtensionApprovalAlarmStream();
    const memoryArchive = new ExtensionApprovalAlarmArchive({
      directory: join(root, 'memory-archive'),
    });
    const memoryMaintainer = new ExtensionApprovalAlarmMaintainer({
      stream: memoryStream,
      archive: memoryArchive,
    });
    const memoryReport = memoryMaintainer.runOnce();
    assert.equal(memoryReport.archived, 0);
    assert.equal(memoryReport.pruned, 0);
    assert.equal(memoryReport.removedSegments, 0);
    assert.equal('error' in memoryReport, false);
    memoryMaintainer.dispose();

    const timedFile = join(root, 'timed.jsonl');
    const timedStream = new ExtensionApprovalAlarmStream({
      journalFile: timedFile,
      retentionMs: 1_000,
      now: () => 50_000,
    });
    timedStream.publish(input('alarm.enqueued', { at: 1_000 }));
    const timedArchive = new ExtensionApprovalAlarmArchive({
      directory: join(root, 'timed-archive'),
    });
    const timed = new ExtensionApprovalAlarmMaintainer({
      stream: timedStream,
      archive: timedArchive,
      intervalMs: 20,
    });
    assert.equal(timed.status().intervalMs, 20);
    for (let attempt = 0; attempt < 200 && timed.status().lastReport === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const last = timed.status().lastReport;
    assert.notEqual(last, null);
    assert.equal(last!.archived, 1);
    assert.equal(last!.pruned, 1);
    timed.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm archive query parsing enforces bounds and cursor types', () => {
  const base = 'http://127.0.0.1/control/extensions/lifecycle/approvals/alarms/archive/events';
  assert.deepEqual(parseExtensionApprovalAlarmArchiveQuery(new URL(base)), {
    after: 0,
    limit: 100,
  });
  assert.deepEqual(
    parseExtensionApprovalAlarmArchiveQuery(
      new URL(`${base}?since=10&until=20&after=3&limit=5`),
    ),
    { after: 3, limit: 5, since: 10, until: 20 },
  );
  assert.deepEqual(
    parseExtensionApprovalAlarmArchiveQuery(new URL(`${base}?until=0`)),
    { after: 0, limit: 100, until: 0 },
  );
  assert.equal(
    parseExtensionApprovalAlarmArchiveQuery(new URL(`${base}?limit=1000`)).limit,
    1000,
  );
  for (const query of [
    'since=-1',
    'since=1.5',
    'since=abc',
    'until=-1',
    'until=1.5',
    'until=abc',
    'since=20&until=10',
    'since=9007199254740992',
    'until=9007199254740992',
    'after=-1',
    'after=1.5',
    'after=abc',
    'after=9007199254740992',
    'limit=0',
    'limit=1001',
    'limit=abc',
    'limit=1.5',
    'limit=9007199254740992',
  ]) {
    assert.throws(
      () => parseExtensionApprovalAlarmArchiveQuery(new URL(`${base}?${query}`)),
      validationError,
      query,
    );
  }
});

test('lifecycle surface exposes alarm archive state and maintenance on demand', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-surface-'));
  try {
    const settings = lifecycleSettings('node-archive-surface', join(root, 'root'));
    const plain = new ExtensionLifecycleSurface(settings, join(root, 'plain'), {});
    assert.equal(plain.approvalAlarmArchive(), null);
    assert.equal(plain.approvalAlarmMaintainer(), null);
    assert.deepEqual(plain.approvalAlarmArchiveStatus(), {
      directory: null,
      retentionMs: null,
      segments: [],
      events: 0,
      bytes: 0,
      maintenance: null,
    });
    assert.deepEqual(plain.approvalAlarmArchivePage({ after: 0, limit: 10 }), {
      events: [],
      count: 0,
      more: false,
    });
    plain.close();
    plain.close();

    for (const option of [
      { approvalAlarmArchiveRetentionMs: 5_000 },
      { approvalAlarmMaintenanceIntervalMs: 100 },
      { approvalAlarmArchiveRetentionMs: 5_000, approvalAlarmMaintenanceIntervalMs: 100 },
    ]) {
      assert.throws(
        () => new ExtensionLifecycleSurface(settings, join(root, 'invalid'), option),
        configError('approvalAlarmArchiveDirectory'),
      );
    }
    assert.throws(
      () =>
        new ExtensionLifecycleSurface(settings, join(root, 'bad-retention'), {
          approvalAlarmArchiveDirectory: join(root, 'bad-retention-archive'),
          approvalAlarmArchiveRetentionMs: 10,
        }),
      configError('extensionApprovalAlarmArchive.retentionMs'),
    );
    assert.throws(
      () =>
        new ExtensionLifecycleSurface(settings, join(root, 'bad-interval'), {
          approvalAlarmArchiveDirectory: join(root, 'bad-interval-archive'),
          approvalAlarmMaintenanceIntervalMs: 5,
        }),
      configError('extensionApprovalAlarmMaintainer.intervalMs'),
    );

    const journalFile = join(root, 'surface-journal.jsonl');
    const now = Date.now();
    writeFileSync(
      journalFile,
      `${JSON.stringify(stored(1, now - 300_000))}\n${JSON.stringify(stored(2, now + 60_000))}\n`,
      'utf8',
    );
    const archiveDirectory = join(root, 'surface-archive');
    const surface = new ExtensionLifecycleSurface(settings, join(root, 'seeded'), {
      approvalAlarmJournalFile: journalFile,
      approvalAlarmRetentionMs: 1_000,
      approvalAlarmArchiveDirectory: archiveDirectory,
      approvalAlarmArchiveRetentionMs: 86_400_000,
      approvalAlarmMaintenanceIntervalMs: 3_600_000,
    });
    assert.notEqual(surface.approvalAlarmArchive(), null);
    const maintainer = surface.approvalAlarmMaintainer();
    assert.notEqual(maintainer, null);
    const initial = surface.approvalAlarmArchiveStatus();
    assert.equal(initial.directory, archiveDirectory);
    assert.equal(initial.retentionMs, 86_400_000);
    assert.deepEqual(initial.segments, []);
    assert.equal(initial.events, 0);
    assert.equal(initial.bytes, 0);
    assert.deepEqual(initial.maintenance, { intervalMs: 3_600_000, lastReport: null });
    assert.deepEqual(surface.approvalAlarmArchivePage({ after: 0, limit: 10 }), {
      events: [],
      count: 0,
      more: false,
    });

    const report = maintainer!.runOnce();
    assert.equal(report.archived, 1);
    assert.equal(report.pruned, 1);
    assert.equal(report.removedSegments, 0);
    const status = surface.approvalAlarmArchiveStatus();
    assert.equal(status.segments.length, 1);
    assert.equal(status.events, 1);
    assert.ok(status.bytes > 0);
    assert.equal(status.segments[0]!.file, 'alarm-archive-1-1.jsonl');
    assert.equal(status.maintenance?.intervalMs, 3_600_000);
    assert.deepEqual(status.maintenance?.lastReport, report);
    const page = surface.approvalAlarmArchivePage({ after: 0, limit: 10 });
    assert.deepEqual(
      page.events.map((event) => event.seq),
      [1],
    );
    assert.equal(page.count, 1);
    assert.equal(page.more, false);
    assert.deepEqual(surface.approvalAlarmArchivePage({ after: 1, limit: 10 }).events, []);
    surface.close();
    surface.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP alarm archive exposes status, paged events, manual maintenance and 503 guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-http-'));
  const now = Date.now();
  const oldEvent = stored(1, now - 90_000_000);
  const freshEvent = stored(2, now + 60_000);
  writeFileSync(
    join(root, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE),
    `${JSON.stringify(oldEvent)}\n${JSON.stringify(freshEvent)}\n`,
    'utf8',
  );
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: lifecycleSettings('node-http-archive', join(root, 'root')),
      extensionAlarmArchive: { retentionMs: 259_200_000, intervalMs: 3_600_000 },
    },
  );
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  const readJson = async (
    url: string,
    init?: RequestInit,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await fetch(url, init);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  try {
    const initial = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive`,
    );
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body['results'], {
      directory: join(root, EXTENSION_ALARM_ARCHIVE_DIRECTORY),
      retentionMs: 259_200_000,
      segments: [],
      events: 0,
      bytes: 0,
      maintenance: { intervalMs: 3_600_000, lastReport: null },
    });
    const emptyEvents = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/events`,
    );
    assert.equal(emptyEvents.status, 200);
    assert.deepEqual(emptyEvents.body['results'], { events: [], count: 0, more: false });

    const run = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/run`,
      { method: 'POST' },
    );
    assert.equal(run.status, 200);
    const report = (run.body['results'] as { report: Record<string, unknown> }).report;
    assert.equal(report['archived'], 1);
    assert.equal(report['pruned'], 1);
    assert.equal(report['removedSegments'], 0);
    assert.equal(typeof report['at'], 'number');
    assert.equal('error' in report, false);

    const afterRun = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive`,
    );
    const afterResults = afterRun.body['results'] as {
      segments: { file: string; events: number; firstSeq: number; lastSeq: number }[];
      events: number;
      bytes: number;
      maintenance: { lastReport: Record<string, unknown> };
    };
    assert.equal(afterResults.segments.length, 1);
    assert.equal(afterResults.segments[0]!.file, 'alarm-archive-1-1.jsonl');
    assert.equal(afterResults.segments[0]!.events, 1);
    assert.equal(afterResults.segments[0]!.firstSeq, 1);
    assert.equal(afterResults.segments[0]!.lastSeq, 1);
    assert.equal(afterResults.events, 1);
    assert.ok(afterResults.bytes > 0);
    assert.deepEqual(afterResults.maintenance.lastReport, report);

    const events = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/events`,
    );
    assert.equal(events.status, 200);
    const page = events.body['results'] as {
      events: ExtensionApprovalAlarmEvent[];
      count: number;
      more: boolean;
    };
    assert.deepEqual(
      page.events.map((event) => event.seq),
      [1],
    );
    assert.equal(page.count, 1);
    assert.equal(page.more, false);
    const bounded = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/events?since=${oldEvent.at}&until=${oldEvent.at}&after=0&limit=1`,
    );
    assert.deepEqual(
      (bounded.body['results'] as { events: ExtensionApprovalAlarmEvent[] }).events.map((event) => event.seq),
      [1],
    );
    const past = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/events?after=1`,
    );
    assert.deepEqual(past.body['results'], { events: [], count: 0, more: false });

    for (const query of [
      'unknown=1',
      'since=-1',
      'after=abc',
      'limit=0',
      'limit=1001',
      'since=20&until=10',
    ]) {
      const refused = await readJson(
        `${base}/control/extensions/lifecycle/approvals/alarms/archive/events?${query}`,
      );
      assert.equal(refused.status, 400, query);
      assert.equal(refused.body['code'], 'E_VALIDATION_FAILED', query);
    }
    const badArchiveQuery = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive?extra=1`,
    );
    assert.equal(badArchiveQuery.status, 400);
    assert.equal(badArchiveQuery.body['code'], 'E_VALIDATION_FAILED');
    const badRunQuery = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/run?extra=1`,
      { method: 'POST' },
    );
    assert.equal(badRunQuery.status, 400);
    assert.equal(badRunQuery.body['code'], 'E_VALIDATION_FAILED');

    const replay = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/replay?after=0&limit=100`,
    );
    const replayEvents = (replay.body['results'] as { events: ExtensionApprovalAlarmEvent[] }).events;
    assert.deepEqual(
      replayEvents.map((event) => event.seq),
      [2],
    );
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }

  const defaultsRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-http-defaults-'));
  const defaultsServer = createNovaServer(
    parseUserConfig({
      dataDir: defaultsRoot,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: lifecycleSettings('node-http-defaults', join(defaultsRoot, 'root')),
    },
  );
  const defaultsListening = await defaultsServer.listen();
  try {
    const response = await fetch(
      `http://${defaultsListening.host}:${defaultsListening.port}/control/extensions/lifecycle/approvals/alarms/archive`,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { results: Record<string, unknown> };
    assert.equal(body.results['directory'], join(defaultsRoot, EXTENSION_ALARM_ARCHIVE_DIRECTORY));
    assert.equal(body.results['retentionMs'], DEFAULT_EXTENSION_ALARM_ARCHIVE_RETENTION_MS);
    assert.deepEqual(body.results['maintenance'], {
      intervalMs: DEFAULT_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
      lastReport: null,
    });
  } finally {
    await defaultsServer.close();
    rmSync(defaultsRoot, { recursive: true, force: true });
  }

  const disabledRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-http-disabled-'));
  const disabledServer = createNovaServer(
    parseUserConfig({
      dataDir: disabledRoot,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: lifecycleSettings('node-http-disabled', join(disabledRoot, 'root')),
      extensionAlarmArchive: { enabled: false },
    },
  );
  const disabledListening = await disabledServer.listen();
  const disabledBase = `http://${disabledListening.host}:${disabledListening.port}`;
  try {
    const status = await readJson(
      `${disabledBase}/control/extensions/lifecycle/approvals/alarms/archive`,
    );
    assert.equal(status.status, 200);
    assert.deepEqual(status.body['results'], {
      directory: null,
      retentionMs: null,
      segments: [],
      events: 0,
      bytes: 0,
      maintenance: null,
    });
    const events = await readJson(
      `${disabledBase}/control/extensions/lifecycle/approvals/alarms/archive/events`,
    );
    assert.equal(events.status, 200);
    assert.deepEqual(events.body['results'], { events: [], count: 0, more: false });
    const run = await readJson(
      `${disabledBase}/control/extensions/lifecycle/approvals/alarms/archive/run`,
      { method: 'POST' },
    );
    assert.equal(run.status, 503);
    assert.equal(run.body['code'], 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
  } finally {
    await disabledServer.close();
    rmSync(disabledRoot, { recursive: true, force: true });
  }

  const bareRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-http-bare-'));
  const bareServer = createNovaServer(
    parseUserConfig({
      dataDir: bareRoot,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
  );
  const bareListening = await bareServer.listen();
  const bareBase = `http://${bareListening.host}:${bareListening.port}`;
  try {
    for (const [path, method] of [
      ['/control/extensions/lifecycle/approvals/alarms/archive', 'GET'],
      ['/control/extensions/lifecycle/approvals/alarms/archive/events', 'GET'],
      ['/control/extensions/lifecycle/approvals/alarms/archive/run', 'POST'],
    ] as const) {
      const response = await fetch(`${bareBase}${path}`, { method });
      assert.equal(response.status, 503, path);
      const body = (await response.json()) as { code?: string };
      assert.equal(body.code, 'E_EXTENSION_LIFECYCLE_UNAVAILABLE', path);
    }
  } finally {
    await bareServer.close();
    rmSync(bareRoot, { recursive: true, force: true });
  }
});
