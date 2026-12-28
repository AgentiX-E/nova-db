import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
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
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  DEFAULT_EXTENSION_ALARM_ARCHIVE_COMPRESSION,
  DEFAULT_EXTENSION_ALARM_ARCHIVE_GZIP_LEVEL,
  DEFAULT_EXTENSION_ALARM_ARCHIVE_RETENTION_MS,
  DEFAULT_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS,
  DEFAULT_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
  DEFAULT_EXTENSION_ALARM_MAINTENANCE_JITTER_RATIO,
  EXTENSION_ALARM_ARCHIVE_DIRECTORY,
  EXTENSION_ALARM_ARCHIVE_ENCRYPTION_KEY_BYTES,
  EXTENSION_ALARM_ARCHIVE_SCHEMA,
  ExtensionApprovalAlarmArchive,
  ExtensionApprovalAlarmMaintainer,
  MAX_EXTENSION_ALARM_ARCHIVE_GZIP_LEVEL,
  MAX_EXTENSION_ALARM_ARCHIVE_RETENTION_MS,
  MAX_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS,
  MAX_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
  MAX_EXTENSION_ALARM_MAINTENANCE_JITTER_RATIO,
  MIN_EXTENSION_ALARM_ARCHIVE_GZIP_LEVEL,
  MIN_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS,
  MIN_EXTENSION_ALARM_MAINTENANCE_JITTER_RATIO,
  computeExtensionAlarmMaintenanceDelayMs,
  parseExtensionApprovalAlarmArchiveQuery,
} from '../src/http/extension-alarm-archive.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
} from '../src/http/extension-ledger-lock.ts';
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
    assert.deepEqual(maintainer.status(), {
      intervalMs: null,
      jitterRatio: 0.2,
      backoffMaxMs: 300_000,
      consecutiveFailures: 0,
      nextRunAt: null,
      lastReport: null,
    });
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
    assert.equal(
      failed.error,
      `alarm archive directory for ${join(blocker, '.archive')} could not be created`,
    );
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
      compression: null,
      encryption: null,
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
      { approvalAlarmArchiveEncryptionKey: '00'.repeat(32) },
      { approvalAlarmMaintenanceJitterRatio: 0.1 },
      { approvalAlarmMaintenanceBackoffMaxMs: 1_000 },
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
    assert.throws(
      () =>
        new ExtensionLifecycleSurface(settings, join(root, 'bad-key'), {
          approvalAlarmArchiveDirectory: join(root, 'bad-key-archive'),
          approvalAlarmArchiveEncryptionKey: 'bad-key',
        }),
      configError('extensionApprovalAlarmArchive.encryptionKey'),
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
    assert.deepEqual(initial.maintenance, {
      intervalMs: 3_600_000,
      jitterRatio: 0.2,
      backoffMaxMs: 300_000,
      consecutiveFailures: 0,
      nextRunAt: initial.maintenance?.nextRunAt,
      lastReport: null,
    });
    assert.equal(typeof initial.maintenance?.nextRunAt, 'number');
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
    const initialResults = initial.body['results'] as Record<string, unknown>;
    assert.equal(initialResults['directory'], join(root, EXTENSION_ALARM_ARCHIVE_DIRECTORY));
    assert.equal(initialResults['retentionMs'], 259_200_000);
    assert.equal(initialResults['compression'], 'gzip');
    assert.equal(initialResults['encryption'], 'none');
    assert.deepEqual(initialResults['segments'], []);
    assert.equal(initialResults['events'], 0);
    assert.equal(initialResults['bytes'], 0);
    const initialMaintenance = initialResults['maintenance'] as Record<string, unknown>;
    assert.equal(initialMaintenance['intervalMs'], 3_600_000);
    assert.equal(initialMaintenance['jitterRatio'], 0.2);
    assert.equal(initialMaintenance['backoffMaxMs'], 300_000);
    assert.equal(initialMaintenance['consecutiveFailures'], 0);
    assert.equal(typeof initialMaintenance['nextRunAt'], 'number');
    assert.equal(initialMaintenance['lastReport'], null);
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
    assert.equal(afterResults.segments[0]!.file, 'alarm-archive-1-1.jsonl.gz');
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
    const defaultsMaintenance = body.results['maintenance'] as Record<string, unknown>;
    assert.equal(defaultsMaintenance['intervalMs'], DEFAULT_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS);
    assert.equal(defaultsMaintenance['jitterRatio'], 0.2);
    assert.equal(defaultsMaintenance['backoffMaxMs'], 300_000);
    assert.equal(defaultsMaintenance['consecutiveFailures'], 0);
    assert.equal(typeof defaultsMaintenance['nextRunAt'], 'number');
    assert.equal(defaultsMaintenance['lastReport'], null);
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
      compression: null,
      encryption: null,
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
    const rehydrate = await readJson(
      `${disabledBase}/control/extensions/lifecycle/approvals/alarms/archive/rehydrate`,
      { method: 'POST' },
    );
    assert.equal(rehydrate.status, 503);
    assert.equal(rehydrate.body['code'], 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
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
      ['/control/extensions/lifecycle/approvals/alarms/archive/rehydrate', 'POST'],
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

test('alarm archive gzip segments mix with plain tiers and prune together', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-gzip-'));
  try {
    const directory = join(root, 'archive');
    assert.throws(
      () =>
        new ExtensionApprovalAlarmArchive({
          directory,
          compression: 'zstd' as never,
        }),
      configError('extensionApprovalAlarmArchive.compression'),
    );
    for (const compressionLevel of [
      0,
      MIN_EXTENSION_ALARM_ARCHIVE_GZIP_LEVEL - 1,
      MAX_EXTENSION_ALARM_ARCHIVE_GZIP_LEVEL + 1,
      1.5,
      '6',
    ]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmArchive({
            directory,
            compression: 'gzip',
            compressionLevel: compressionLevel as never,
          }),
        configError('extensionApprovalAlarmArchive.compressionLevel'),
      );
    }
    for (const [option, path, value] of [
      ['lockTimeoutMs', 'extensionApprovalAlarmArchive.lockTimeoutMs', 0],
      [
        'lockTimeoutMs',
        'extensionApprovalAlarmArchive.lockTimeoutMs',
        MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS + 1,
      ],
      ['lockTimeoutMs', 'extensionApprovalAlarmArchive.lockTimeoutMs', 1.5],
      ['lockStaleMs', 'extensionApprovalAlarmArchive.lockStaleMs', 0],
      [
        'lockStaleMs',
        'extensionApprovalAlarmArchive.lockStaleMs',
        MAX_EXTENSION_LEDGER_LOCK_STALE_MS + 1,
      ],
      ['lockStaleMs', 'extensionApprovalAlarmArchive.lockStaleMs', '10'],
    ] as const) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmArchive({
            directory,
            [option]: value as never,
          }),
        configError(path),
      );
    }
    const defaults = new ExtensionApprovalAlarmArchive({ directory });
    assert.equal(defaults.compression, DEFAULT_EXTENSION_ALARM_ARCHIVE_COMPRESSION);
    assert.equal(defaults.compressionLevel, DEFAULT_EXTENSION_ALARM_ARCHIVE_GZIP_LEVEL);
    assert.equal(defaults.lockTimeoutMs, DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS);
    assert.equal(defaults.lockStaleMs, DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS);

    let now = 10_000;
    const gzipArchive = new ExtensionApprovalAlarmArchive({
      directory,
      retentionMs: 5_000,
      compression: 'gzip',
      compressionLevel: 9,
      lockTimeoutMs: 200,
      lockStaleMs: 400,
      now: () => now,
    });
    assert.equal(gzipArchive.compression, 'gzip');
    assert.equal(gzipArchive.compressionLevel, 9);
    assert.equal(gzipArchive.lockTimeoutMs, 200);
    assert.equal(gzipArchive.lockStaleMs, 400);

    const first = gzipArchive.append([
      stored(1, 1_000),
      stored(2, 1_500),
      stored(3, 9_000),
    ]);
    assert.deepEqual(first, { file: 'alarm-archive-1-3.jsonl.gz', archived: 3 });
    const compressedPath = join(directory, 'alarm-archive-1-3.jsonl.gz');
    const raw = readFileSync(compressedPath);
    assert.equal(raw[0], 0x1f);
    assert.equal(raw[1], 0x8b);
    const decoded = gunzipSync(raw).toString('utf8');
    assert.equal(decoded.endsWith('\n'), true);
    const decodedLines = decoded.trim().split('\n');
    assert.deepEqual(JSON.parse(decodedLines[0]!) as Record<string, unknown>, {
      schema: EXTENSION_ALARM_ARCHIVE_SCHEMA,
      firstSeq: 1,
      lastSeq: 3,
      count: 3,
    });
    assert.deepEqual(
      decodedLines.slice(1).map((line) => (JSON.parse(line) as { seq: number }).seq),
      [1, 2, 3],
    );

    const plainArchive = new ExtensionApprovalAlarmArchive({ directory });
    assert.deepEqual(plainArchive.append([stored(4, 1_000), stored(5, 2_000)]), {
      file: 'alarm-archive-4-5.jsonl',
      archived: 2,
    });
    assert.deepEqual(gzipArchive.append([stored(1, 1_000)]), { file: null, archived: 0 });

    const segments = gzipArchive.segments();
    assert.deepEqual(
      segments.map((segment) => [
        segment.file,
        segment.events,
        segment.firstSeq,
        segment.lastSeq,
        segment.compressed,
        segment.oldestAt,
        segment.newestAt,
      ]),
      [
        ['alarm-archive-1-3.jsonl.gz', 3, 1, 3, true, 1_000, 9_000],
        ['alarm-archive-4-5.jsonl', 2, 4, 5, false, 1_000, 2_000],
      ],
    );
    assert.equal(segments[0]!.bytes, raw.length);
    assert.equal(
      segments[1]!.bytes,
      readFileSync(join(directory, 'alarm-archive-4-5.jsonl')).length,
    );
    const all = gzipArchive.query({ after: 0, limit: 10 });
    assert.deepEqual(
      all.events.map((event) => event.seq),
      [1, 2, 3, 4, 5],
    );
    assert.equal(all.count, 5);
    assert.equal(all.more, false);
    const second = gzipArchive.query({ after: 2, limit: 2 });
    assert.deepEqual(
      second.events.map((event) => event.seq),
      [3, 4],
    );
    assert.equal(second.count, 2);
    assert.equal(second.more, true);

    // Corrupt gzip payloads and foreign schemas inside gzip are skipped.
    writeFileSync(join(directory, 'alarm-archive-6-6.jsonl.gz'), 'not gzip');
    writeFileSync(
      join(directory, 'alarm-7-7.jsonl.gz.tmp'),
      gzipSync(Buffer.from(`${JSON.stringify({ schema: 9 })}\n${JSON.stringify(stored(7, 1_000))}\n`)),
    );
    assert.deepEqual(
      gzipArchive.segments().map((segment) => segment.file),
      ['alarm-archive-1-3.jsonl.gz', 'alarm-archive-4-5.jsonl'],
    );

    const staleGzipTemp = join(directory, 'alarm-archive-9-9.jsonl.gz.123.0.tmp');
    writeFileSync(staleGzipTemp, 'stale');
    utimesSync(staleGzipTemp, new Date(0), new Date(0));
    assert.deepEqual(gzipArchive.prune(), ['alarm-archive-4-5.jsonl']);
    assert.equal(existsSync(staleGzipTemp), false);
    assert.deepEqual(
      gzipArchive.segments().map((segment) => segment.file),
      ['alarm-archive-1-3.jsonl.gz'],
    );
    assert.equal(readFileSync(compressedPath).length, raw.length);
    assert.deepEqual(new ExtensionApprovalAlarmArchive({ directory }).prune(now), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function runArchiveAppendWorker(
  modulePath: string,
  directory: string,
  events: readonly ExtensionApprovalAlarmEvent[],
): Promise<{ file: string | null; archived: number } | { error: string }> {
  return new Promise((resolve, reject) => {
    const script = [
      `const { ExtensionApprovalAlarmArchive } = await import(${JSON.stringify(modulePath)});`,
      `const archive = new ExtensionApprovalAlarmArchive({ directory: ${JSON.stringify(directory)}, compression: 'gzip', lockTimeoutMs: 5000 });`,
      `try { process.stdout.write(JSON.stringify(archive.append(${JSON.stringify(events)}))); }`,
      'catch (error) { process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })); }',
    ].join('\n');
    const child = spawn(
      process.execPath,
      ['--conditions=development', '--input-type=module', '-e', script],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`archive worker exited with ${String(code)}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as { file: string | null; archived: number } | { error: string });
      } catch (error) {
        reject(error);
      }
    });
  });
}

test('alarm archive serializes concurrent writers and reclaims stale locks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-lock-'));
  try {
    const directory = join(root, 'archive');
    const modulePath = fileURLToPath(
      new URL('../src/http/extension-alarm-archive.ts', import.meta.url),
    );
    const shared = [stored(1, 1_000), stored(2, 2_000)];
    const results = await Promise.all(
      Array.from({ length: 3 }, () => runArchiveAppendWorker(modulePath, directory, shared)),
    );
    const written = results.filter(
      (result): result is { file: string | null; archived: number } =>
        'archived' in result && result.archived > 0,
    );
    assert.equal(written.length, 1);
    assert.deepEqual(written[0], { file: 'alarm-archive-1-2.jsonl.gz', archived: 2 });
    for (const result of results) {
      if (!('archived' in result) || result.archived === 0) {
        assert.deepEqual(result, { file: null, archived: 0 });
      }
    }
    const archive = new ExtensionApprovalAlarmArchive({ directory, compression: 'gzip' });
    assert.deepEqual(
      archive.segments().map((segment) => segment.file),
      ['alarm-archive-1-2.jsonl.gz'],
    );
    assert.deepEqual(
      readdirSync(directory).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock')),
      [],
    );

    const lockPath = join(directory, '.archive.lock');
    writeFileSync(lockPath, 'held');
    const blocked = new ExtensionApprovalAlarmArchive({
      directory,
      retentionMs: 10_000,
      compression: 'gzip',
      lockTimeoutMs: 40,
      lockStaleMs: 60_000,
    });
    const startedAt = Date.now();
    assert.throws(() => blocked.append([stored(3, 3_000)]), archiveError);
    assert.ok(Date.now() - startedAt >= 30);
    assert.deepEqual(
      blocked.segments().map((segment) => segment.file),
      ['alarm-archive-1-2.jsonl.gz'],
    );
    assert.throws(() => blocked.prune(), archiveError);
    // Without a retention prune never touches the archive or its lock.
    assert.deepEqual(
      new ExtensionApprovalAlarmArchive({ directory, lockTimeoutMs: 40 }).prune(),
      [],
    );
    // A stale lock is reclaimed by the next writer.
    utimesSync(lockPath, new Date(0), new Date(0));
    assert.deepEqual(blocked.append([stored(3, 3_000)]), {
      file: 'alarm-archive-3-3.jsonl.gz',
      archived: 1,
    });
    assert.equal(existsSync(lockPath), false);
    assert.deepEqual(
      blocked.segments().map((segment) => segment.file),
      ['alarm-archive-1-2.jsonl.gz', 'alarm-archive-3-3.jsonl.gz'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm maintainer records prune failures and lifecycle surfaces gzip options', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-prune-'));
  try {
    const stream = new ExtensionApprovalAlarmStream({
      journalFile: join(root, 'journal.jsonl'),
      retentionMs: 1_000,
      now: () => 10_000,
    });
    stream.publish(input('alarm.enqueued', { at: 1_000 }));
    const archive = new ExtensionApprovalAlarmArchive({ directory: join(root, 'prune-fail') });
    (archive as unknown as { prune: () => readonly string[] }).prune = () => {
      throw new Error('prune exploded');
    };
    const maintainer = new ExtensionApprovalAlarmMaintainer({ stream, archive });
    const report = maintainer.runOnce();
    assert.equal(report.archived, 1);
    assert.equal(report.pruned, 1);
    assert.equal(report.removedSegments, 0);
    assert.equal(report.error, 'prune exploded');
    maintainer.dispose();

    const bothStream = new ExtensionApprovalAlarmStream({
      journalFile: join(root, 'both.jsonl'),
      retentionMs: 1_000,
      now: () => 10_000,
    });
    bothStream.publish(input('alarm.enqueued', { at: 1_000 }));
    const both = new ExtensionApprovalAlarmArchive({ directory: join(root, 'both-fail') });
    (both as unknown as { append: () => never }).append = () => {
      throw new Error('append exploded');
    };
    (both as unknown as { prune: () => never }).prune = () => {
      throw new Error('prune exploded');
    };
    const bothReport = new ExtensionApprovalAlarmMaintainer({
      stream: bothStream,
      archive: both,
    }).runOnce();
    assert.equal(bothReport.archived, 0);
    assert.equal(bothReport.pruned, 0);
    assert.equal(bothReport.removedSegments, 0);
    assert.equal(bothReport.error, 'append exploded');

    const settings = lifecycleSettings('node-archive-gzip', join(root, 'root'));
    for (const option of [
      { approvalAlarmArchiveCompression: 'gzip' as const },
      { approvalAlarmArchiveCompressionLevel: 6 },
      { approvalAlarmArchiveCompression: 'gzip' as const, approvalAlarmArchiveCompressionLevel: 9 },
    ]) {
      assert.throws(
        () => new ExtensionLifecycleSurface(settings, join(root, 'invalid'), option),
        configError('approvalAlarmArchiveDirectory'),
      );
    }
    const journalFile = join(root, 'surface-gzip.jsonl');
    const now = Date.now();
    writeFileSync(
      journalFile,
      `${JSON.stringify(stored(1, now - 300_000))}\n${JSON.stringify(stored(2, now + 60_000))}\n`,
      'utf8',
    );
    const gzipSurface = new ExtensionLifecycleSurface(settings, join(root, 'gzip'), {
      approvalAlarmJournalFile: journalFile,
      approvalAlarmRetentionMs: 1_000,
      approvalAlarmArchiveDirectory: join(root, 'gzip-archive'),
      approvalAlarmArchiveCompression: 'gzip',
      approvalAlarmArchiveCompressionLevel: 9,
    });
    assert.equal(gzipSurface.approvalAlarmArchiveStatus().compression, 'gzip');
    assert.equal(gzipSurface.approvalAlarmArchive()!.compressionLevel, 9);
    const runReport = gzipSurface.approvalAlarmMaintainer()!.runOnce();
    assert.equal(runReport.archived, 1);
    assert.equal(runReport.pruned, 1);
    const gzipStatus = gzipSurface.approvalAlarmArchiveStatus();
    assert.equal(gzipStatus.segments.length, 1);
    assert.equal(gzipStatus.segments[0]!.file, 'alarm-archive-1-1.jsonl.gz');
    assert.equal(gzipStatus.segments[0]!.compressed, true);
    assert.deepEqual(
      gzipSurface
        .approvalAlarmArchivePage({ after: 0, limit: 10 })
        .events.map((event) => event.seq),
      [1],
    );
    gzipSurface.close();

    const plainSurface = new ExtensionLifecycleSurface(settings, join(root, 'plain'), {
      approvalAlarmArchiveDirectory: join(root, 'plain-archive'),
    });
    assert.equal(plainSurface.approvalAlarmArchiveStatus().compression, 'none');
    plainSurface.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP alarm archive honors plain compression and rejects invalid gzip levels', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-http-plain-'));
  const now = Date.now();
  writeFileSync(
    join(root, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE),
    `${JSON.stringify(stored(1, now - 90_000_000))}\n${JSON.stringify(stored(2, now + 60_000))}\n`,
    'utf8',
  );
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: lifecycleSettings('node-http-plain', join(root, 'root')),
      extensionAlarmArchive: { compression: 'none', intervalMs: 3_600_000 },
    },
  );
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  try {
    const run = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/run`,
      { method: 'POST' },
    );
    assert.equal(run.status, 200);
    const status = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive`,
    );
    const body = (await status.json()) as {
      results: { compression: string; segments: { file: string; compressed: boolean }[] };
    };
    assert.equal(body.results.compression, 'none');
    assert.deepEqual(
      body.results.segments.map((segment) => [segment.file, segment.compressed]),
      [['alarm-archive-1-1.jsonl', false]],
    );
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }

  const invalidRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-http-invalid-'));
  try {
    assert.throws(
      () =>
        createNovaServer(
          parseUserConfig({
            dataDir: invalidRoot,
            listen: { host: '127.0.0.1', port: 0 },
            storage: { fsync: false },
          }),
          {
            extensionLifecycle: lifecycleSettings('node-http-invalid', join(invalidRoot, 'root')),
            extensionAlarmArchive: { compressionLevel: MAX_EXTENSION_ALARM_ARCHIVE_GZIP_LEVEL + 1 },
          },
        ),
      configError('extensionApprovalAlarmArchive.compressionLevel'),
    );
  } finally {
    rmSync(invalidRoot, { recursive: true, force: true });
  }
});

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

test('alarm archive encrypts segments with aes-256-gcm, binds names and reports digests', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-enc-'));
  try {
    const directory = join(root, 'encrypted');
    const keyHex = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
    const keyBytes = Buffer.from(keyHex, 'hex');
    assert.equal(EXTENSION_ALARM_ARCHIVE_ENCRYPTION_KEY_BYTES, 32);

    const plain = new ExtensionApprovalAlarmArchive({ directory });
    assert.equal(plain.encryption, 'none');
    for (const invalid of [
      '',
      'abc',
      'g'.repeat(64),
      '0'.repeat(62),
      123,
      {},
      new Uint8Array(31),
      Buffer.alloc(33),
    ]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmArchive({
            directory,
            encryptionKey: invalid as never,
          }),
        configError('extensionApprovalAlarmArchive.encryptionKey'),
      );
    }

    const encrypted = new ExtensionApprovalAlarmArchive({
      directory,
      compression: 'gzip',
      encryptionKey: keyHex,
    });
    assert.equal(encrypted.encryption, 'aes-256-gcm');
    const appended = encrypted.append([stored(1, 1_000), stored(2, 2_000)]);
    assert.deepEqual(appended, { file: 'alarm-archive-1-2.jsonl.gz.enc', archived: 2 });
    const raw = readFileSync(join(directory, appended.file!));
    assert.equal(raw.subarray(0, 4).toString('ascii'), 'NAE1');
    assert.equal(raw.includes(Buffer.from('approval-1')), false);

    const reader = new ExtensionApprovalAlarmArchive({ directory, encryptionKey: keyBytes });
    const segment = reader.segments()[0]!;
    assert.equal(segment.file, 'alarm-archive-1-2.jsonl.gz.enc');
    assert.equal(segment.encrypted, true);
    assert.equal(segment.compressed, true);
    assert.equal(segment.bytes, raw.length);
    assert.equal(segment.digest, sha256Hex(raw));
    assert.deepEqual(
      reader.query({ after: 0, limit: 10 }).events.map((event) => event.seq),
      [1, 2],
    );

    const plainEncryptedDirectory = join(root, 'plain-enc');
    const none = new ExtensionApprovalAlarmArchive({
      directory: plainEncryptedDirectory,
      encryptionKey: keyBytes,
    });
    const noneAppended = none.append([stored(3, 3_000)]);
    assert.equal(noneAppended.file, 'alarm-archive-3-3.jsonl.enc');
    assert.equal(none.segments()[0]!.compressed, false);
    assert.equal(none.segments()[0]!.encrypted, true);
    assert.deepEqual(
      none.query({ after: 0, limit: 10 }).events.map((event) => event.seq),
      [3],
    );

    const mixedDirectory = join(root, 'mixed');
    const unkeyed = new ExtensionApprovalAlarmArchive({
      directory: mixedDirectory,
      compression: 'none',
    });
    unkeyed.append([stored(10, 10_000)]);
    const mixedEncrypted = new ExtensionApprovalAlarmArchive({
      directory: mixedDirectory,
      compression: 'gzip',
      encryptionKey: keyHex,
    });
    mixedEncrypted.append([stored(11, 11_000)]);
    assert.equal(unkeyed.segments().length, 1);
    assert.deepEqual(
      unkeyed.query({ after: 0, limit: 10 }).events.map((event) => event.seq),
      [10],
    );
    assert.deepEqual(
      mixedEncrypted.segments().map((entry) => [entry.file, entry.encrypted]),
      [
        ['alarm-archive-10-10.jsonl', false],
        ['alarm-archive-11-11.jsonl.gz.enc', true],
      ],
    );
    assert.equal(
      mixedEncrypted.segments()[0]!.digest,
      sha256Hex(readFileSync(join(mixedDirectory, 'alarm-archive-10-10.jsonl'))),
    );
    assert.deepEqual(
      mixedEncrypted.append([stored(10, 10_000), stored(11, 11_000)]),
      { file: null, archived: 0 },
    );

    // Wrong, missing and tampered keys skip the segment; the name is bound as AAD.
    const wrongKey = new ExtensionApprovalAlarmArchive({
      directory,
      encryptionKey: 'ff'.repeat(32),
    });
    assert.deepEqual(wrongKey.segments(), []);
    const tampered = Buffer.from(raw);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    writeFileSync(join(directory, appended.file!), tampered);
    assert.deepEqual(reader.segments(), []);
    writeFileSync(join(directory, appended.file!), raw);
    const alias = 'alarm-archive-5-6.jsonl.gz.enc';
    writeFileSync(join(directory, alias), raw);
    assert.deepEqual(
      reader.segments().map((entry) => entry.file),
      [appended.file],
    );
    writeFileSync(join(directory, 'alarm-archive-7-7.jsonl.enc'), Buffer.from('short'));
    writeFileSync(
      join(directory, 'alarm-archive-8-8.jsonl.enc'),
      Buffer.concat([Buffer.from('XXXX'), Buffer.alloc(40)]),
    );
    assert.deepEqual(
      reader.segments().map((entry) => entry.file),
      [appended.file],
    );

    const duplicateDirectory = join(root, 'duplicate');
    const duplicateSource = new ExtensionApprovalAlarmArchive({ directory: duplicateDirectory });
    duplicateSource.append([stored(30, 1_000)]);
    writeFileSync(
      join(duplicateDirectory, 'alarm-archive-31-31.jsonl'),
      readFileSync(join(duplicateDirectory, 'alarm-archive-30-30.jsonl')),
    );
    assert.equal(duplicateSource.segments().length, 2);
    assert.deepEqual(
      duplicateSource.query({ after: 0, limit: 10 }).events.map((event) => event.seq),
      [30],
    );

    const timestampDirectory = join(root, 'timestamps');
    const timestamps = new ExtensionApprovalAlarmArchive({
      directory: timestampDirectory,
      compression: 'none',
    });
    timestamps.append([stored(40, 2_000), stored(41, 1_000), stored(42, 3_000)]);
    const timestampSegment = timestamps.segments()[0]!;
    assert.equal(timestampSegment.oldestAt, 1_000);
    assert.equal(timestampSegment.newestAt, 3_000);

    const blockedTemporaryDirectory = join(root, 'temp-blocked');
    mkdirSync(blockedTemporaryDirectory, { recursive: true });
    mkdirSync(
      join(blockedTemporaryDirectory, `alarm-archive-1-1.jsonl.${process.pid}.0.tmp`),
    );
    const blockedTemporary = new ExtensionApprovalAlarmArchive({
      directory: blockedTemporaryDirectory,
    });
    assert.throws(() => blockedTemporary.append([stored(1, 1_000)]), archiveError);

    const retentionArchive = new ExtensionApprovalAlarmArchive({
      directory: join(root, 'prune-enc'),
      retentionMs: 1_000,
      now: () => 0,
      encryptionKey: keyHex,
    });
    const prunedSource = retentionArchive.append([stored(20, 1_000)]);
    assert.equal(prunedSource.file, 'alarm-archive-20-20.jsonl.enc');
    assert.deepEqual(retentionArchive.prune(5_000), ['alarm-archive-20-20.jsonl.enc']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle surface rehydrates archived pages into the active stream idempotently', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-rehydrate-'));
  try {
    const settings = lifecycleSettings('node-rehydrate', join(root, 'root'));
    const directory = join(root, 'rehydrate-archive');
    const key = 'ab'.repeat(32);
    const now = Date.now();
    const archive = new ExtensionApprovalAlarmArchive({
      directory,
      compression: 'none',
      encryptionKey: key,
    });
    archive.append([stored(1, now - 4_000), stored(2, now - 3_000), stored(3, now - 2_000)]);
    const journalFile = join(root, 'rehydrate-journal.jsonl');
    const surface = new ExtensionLifecycleSurface(settings, join(root, 'surface'), {
      approvalAlarmJournalFile: journalFile,
      approvalAlarmRetentionMs: 60_000,
      approvalAlarmArchiveDirectory: directory,
      approvalAlarmArchiveCompression: 'none',
      approvalAlarmArchiveEncryptionKey: key,
      approvalAlarmArchiveRetentionMs: 60_000,
      approvalAlarmMaintenanceJitterRatio: 0.5,
      approvalAlarmMaintenanceBackoffMaxMs: 60_000,
    });
    const received: number[] = [];
    const detach = surface.approvalAlarmStream().subscribe((event) => {
      received.push(event.seq);
    });
    const status = surface.approvalAlarmArchiveStatus();
    assert.equal(status.encryption, 'aes-256-gcm');
    assert.equal(status.segments[0]!.encrypted, true);
    assert.equal(status.segments[0]!.digest, archive.segments()[0]!.digest);
    assert.equal(status.maintenance?.jitterRatio, 0.5);
    assert.equal(status.maintenance?.backoffMaxMs, 60_000);
    assert.equal(status.maintenance?.nextRunAt, null);
    assert.deepEqual(surface.rehydrateApprovalAlarmArchive({ after: 0, limit: 1 }), {
      scanned: 1,
      rehydrated: 1,
      more: true,
    });
    assert.deepEqual(received, [1]);
    assert.deepEqual(
      surface.approvalAlarmStream().replay().map((event) => event.seq),
      [1],
    );
    assert.equal(readFileSync(journalFile, 'utf8').trim().split('\n').length, 1);
    assert.deepEqual(surface.rehydrateApprovalAlarmArchive({ after: 0, limit: 1 }), {
      scanned: 1,
      rehydrated: 0,
      more: true,
    });
    assert.deepEqual(surface.rehydrateApprovalAlarmArchive({ after: 1, limit: 10 }), {
      scanned: 2,
      rehydrated: 2,
      more: false,
    });
    assert.deepEqual(
      surface.approvalAlarmStream().replay().map((event) => event.seq),
      [1, 2, 3],
    );
    assert.equal(readFileSync(journalFile, 'utf8').trim().split('\n').length, 3);
    detach();
    surface.close();

    const bare = new ExtensionLifecycleSurface(settings, join(root, 'bare'), {});
    assert.throws(
      () => bare.rehydrateApprovalAlarmArchive({ after: 0, limit: 10 }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
    );
    bare.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm maintainer computes jittered exponential backoff and recovers from failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-jitter-'));
  try {
    const fixed = (value: number): (() => number) => () => value;
    assert.equal(DEFAULT_EXTENSION_ALARM_MAINTENANCE_JITTER_RATIO, 0.2);
    assert.equal(MIN_EXTENSION_ALARM_MAINTENANCE_JITTER_RATIO, 0);
    assert.equal(MAX_EXTENSION_ALARM_MAINTENANCE_JITTER_RATIO, 1);
    assert.equal(DEFAULT_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS, 300_000);
    assert.equal(MIN_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS, 20);
    assert.equal(
      computeExtensionAlarmMaintenanceDelayMs({
        intervalMs: 1_000,
        jitterRatio: 0,
        backoffMaxMs: 5_000,
        consecutiveFailures: 0,
        random: fixed(0),
      }),
      1_000,
    );
    assert.equal(
      computeExtensionAlarmMaintenanceDelayMs({
        intervalMs: 1_000,
        jitterRatio: 0,
        backoffMaxMs: 5_000,
        consecutiveFailures: 1,
        random: fixed(0),
      }),
      2_000,
    );
    assert.equal(
      computeExtensionAlarmMaintenanceDelayMs({
        intervalMs: 1_000,
        jitterRatio: 0,
        backoffMaxMs: 5_000,
        consecutiveFailures: 2,
        random: fixed(0),
      }),
      4_000,
    );
    assert.equal(
      computeExtensionAlarmMaintenanceDelayMs({
        intervalMs: 1_000,
        jitterRatio: 0,
        backoffMaxMs: 5_000,
        consecutiveFailures: 3,
        random: fixed(0),
      }),
      5_000,
    );
    assert.equal(
      computeExtensionAlarmMaintenanceDelayMs({
        intervalMs: 1_000,
        jitterRatio: 1,
        backoffMaxMs: 5_000,
        consecutiveFailures: 0,
        random: fixed(0),
      }),
      1,
    );
    assert.equal(
      computeExtensionAlarmMaintenanceDelayMs({
        intervalMs: 1_000,
        jitterRatio: 1,
        backoffMaxMs: 5_000,
        consecutiveFailures: 0,
        random: fixed(1),
      }),
      2_000,
    );
    assert.equal(
      computeExtensionAlarmMaintenanceDelayMs({
        intervalMs: MAX_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
        jitterRatio: 1,
        backoffMaxMs: MAX_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS,
        consecutiveFailures: 0,
        random: fixed(1),
      }),
      MAX_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
    );
    assert.equal(
      computeExtensionAlarmMaintenanceDelayMs({
        intervalMs: 1_000,
        jitterRatio: 0,
        backoffMaxMs: MIN_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS,
        consecutiveFailures: 2,
        random: fixed(0),
      }),
      1_000,
    );
    assert.equal(
      computeExtensionAlarmMaintenanceDelayMs({
        intervalMs: 20,
        jitterRatio: 0.5,
        backoffMaxMs: 100,
        consecutiveFailures: 0,
        random: fixed(0.75),
      }),
      25,
    );

    const stream = new ExtensionApprovalAlarmStream();
    const realArchive = new ExtensionApprovalAlarmArchive({ directory: join(root, 'archive') });
    for (const jitterRatio of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, '0.2']) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmMaintainer({
            stream,
            archive: realArchive,
            jitterRatio: jitterRatio as never,
          }),
        configError('extensionApprovalAlarmMaintainer.jitterRatio'),
      );
    }
    for (const backoffMaxMs of [
      MIN_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS - 1,
      MAX_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS + 1,
      100.5,
      '100',
    ]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmMaintainer({
            stream,
            archive: realArchive,
            backoffMaxMs: backoffMaxMs as never,
          }),
        configError('extensionApprovalAlarmMaintainer.backoffMaxMs'),
      );
    }
    assert.throws(
      () =>
        new ExtensionApprovalAlarmMaintainer({
          stream,
          archive: realArchive,
          now: 1 as never,
        }),
      configError('extensionApprovalAlarmMaintainer.now'),
    );
    assert.throws(
      () =>
        new ExtensionApprovalAlarmMaintainer({
          stream,
          archive: realArchive,
          random: 1 as never,
        }),
      configError('extensionApprovalAlarmMaintainer.random'),
    );

    let failing = false;
    const fakeArchive = Object.create(
      ExtensionApprovalAlarmArchive.prototype,
    ) as ExtensionApprovalAlarmArchive;
    (fakeArchive as unknown as { prune: () => readonly string[] }).prune = () => {
      if (failing) throw new Error('prune-failed');
      return Object.freeze([]);
    };
    (fakeArchive as unknown as { append: () => { file: string | null; archived: number } }).append =
      () => ({ file: null, archived: 0 });
    const clock = 10_000;
    const timed = new ExtensionApprovalAlarmMaintainer({
      stream,
      archive: fakeArchive,
      intervalMs: 20,
      jitterRatio: 0,
      backoffMaxMs: 60,
      now: () => clock,
      random: () => 0.5,
    });
    assert.equal(timed.status().nextRunAt, 10_020);
    failing = true;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (timed.status().consecutiveFailures >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    let snapshot = timed.status();
    assert.ok(snapshot.consecutiveFailures >= 2);
    assert.equal(snapshot.lastReport?.error, 'prune-failed');
    const expected = (failures: number): number => Math.min(60, 20 * 2 ** failures);
    assert.equal(snapshot.nextRunAt, clock + expected(snapshot.consecutiveFailures));
    failing = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (timed.status().consecutiveFailures === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    snapshot = timed.status();
    assert.equal(snapshot.consecutiveFailures, 0);
    assert.equal('error' in (snapshot.lastReport ?? {}), false);
    assert.equal(snapshot.nextRunAt, clock + 20);
    timed.dispose();
    timed.dispose();
    assert.equal(timed.status().nextRunAt, null);
    const lastReport = timed.status().lastReport;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(timed.status().lastReport, lastReport);

    const bothStream = new ExtensionApprovalAlarmStream({
      journalFile: join(root, 'both.jsonl'),
      retentionMs: 1_000,
      now: () => 5_000,
    });
    bothStream.publish(input('alarm.enqueued', { at: 1_000 }));
    const bothArchive = Object.create(
      ExtensionApprovalAlarmArchive.prototype,
    ) as ExtensionApprovalAlarmArchive;
    (bothArchive as unknown as { append: () => never }).append = () => {
      throw new Error('append-failed');
    };
    (bothArchive as unknown as { prune: () => never }).prune = () => {
      throw 'prune-failed';
    };
    const both = new ExtensionApprovalAlarmMaintainer({
      stream: bothStream,
      archive: bothArchive,
    });
    const bothReport = both.runOnce();
    assert.equal(bothReport.error, 'append-failed');
    assert.equal(bothReport.archived, 0);
    assert.equal(bothReport.pruned, 0);
    assert.equal(bothStream.reclaimableEvents().length, 1);

    const stringPruneArchive = Object.create(
      ExtensionApprovalAlarmArchive.prototype,
    ) as ExtensionApprovalAlarmArchive;
    (stringPruneArchive as unknown as { prune: () => never }).prune = () => {
      throw 'prune-string';
    };
    const stringPrune = new ExtensionApprovalAlarmMaintainer({
      stream: new ExtensionApprovalAlarmStream(),
      archive: stringPruneArchive,
    });
    assert.equal(stringPrune.runOnce().error, 'prune-string');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP alarm archive exposes encryption, rehydration and maintenance backoff settings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-archive-http-enc-'));
  const key = 'cd'.repeat(32);
  const now = Date.now();
  const seeded = new ExtensionApprovalAlarmArchive({
    directory: join(root, EXTENSION_ALARM_ARCHIVE_DIRECTORY),
    compression: 'gzip',
    encryptionKey: key,
  });
  seeded.append([stored(1, now - 2_000), stored(2, now - 1_000)]);
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: lifecycleSettings('node-http-archive-enc', join(root, 'root')),
      extensionAlarmArchive: {
        retentionMs: 86_400_000,
        intervalMs: 3_600_000,
        encryptionKey: key,
        jitterRatio: 0.25,
        backoffMaxMs: 120_000,
      },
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
    const status = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive`,
    );
    assert.equal(status.status, 200);
    const results = status.body['results'] as {
      encryption: string;
      segments: { file: string; encrypted: boolean; digest: string }[];
      maintenance: Record<string, unknown>;
    };
    assert.equal(results.encryption, 'aes-256-gcm');
    assert.equal(results.segments.length, 1);
    assert.equal(results.segments[0]!.file, 'alarm-archive-1-2.jsonl.gz.enc');
    assert.equal(results.segments[0]!.encrypted, true);
    assert.match(results.segments[0]!.digest, /^[0-9a-f]{64}$/);
    assert.equal(results.maintenance['jitterRatio'], 0.25);
    assert.equal(results.maintenance['backoffMaxMs'], 120_000);
    assert.equal(typeof results.maintenance['nextRunAt'], 'number');

    const first = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/rehydrate?after=0&limit=1`,
      { method: 'POST' },
    );
    assert.equal(first.status, 200);
    assert.deepEqual(first.body['results'], { scanned: 1, rehydrated: 1, more: true });
    const second = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/rehydrate?after=1&limit=10`,
      { method: 'POST' },
    );
    assert.equal(second.status, 200);
    assert.deepEqual(second.body['results'], { scanned: 1, rehydrated: 1, more: false });
    const repeat = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/archive/rehydrate?after=0&limit=10`,
      { method: 'POST' },
    );
    assert.deepEqual(repeat.body['results'], { scanned: 2, rehydrated: 0, more: false });
    const replay = await readJson(
      `${base}/control/extensions/lifecycle/approvals/alarms/replay?after=0&limit=100`,
    );
    assert.deepEqual(
      (replay.body['results'] as { events: ExtensionApprovalAlarmEvent[] }).events.map(
        (event) => event.seq,
      ),
      [1, 2],
    );
    for (const query of ['unknown=1', 'limit=0', 'after=abc', 'since=20&until=10']) {
      const refused = await readJson(
        `${base}/control/extensions/lifecycle/approvals/alarms/archive/rehydrate?${query}`,
        { method: 'POST' },
      );
      assert.equal(refused.status, 400, query);
      assert.equal(refused.body['code'], 'E_VALIDATION_FAILED', query);
    }
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
