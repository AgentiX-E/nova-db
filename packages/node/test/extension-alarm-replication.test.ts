import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  EXTENSION_APPROVAL_ALARM_SEQUENCE_SCHEMA,
  ExtensionApprovalAlarmSequenceLedger,
  type ExtensionApprovalAlarmSequenceAllocator,
} from '../src/http/extension-alarm-sequence.ts';
import {
  DEFAULT_EXTENSION_ALARM_REPLICATION_MAX_PAGES,
  EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA,
  ExtensionApprovalAlarmReplicator,
  MAX_EXTENSION_ALARM_REPLICATION_INTERVAL_MS,
  MAX_EXTENSION_ALARM_REPLICATION_MAX_PAGES,
  MAX_EXTENSION_ALARM_REPLICATION_SOURCES,
  MIN_EXTENSION_ALARM_REPLICATION_INTERVAL_MS,
} from '../src/http/extension-alarm-replication.ts';
import {
  EXTENSION_APPROVAL_ALARM_JOURNAL_FILE,
  ExtensionApprovalAlarmStream,
  parseExtensionApprovalAlarmEvent,
  type ExtensionApprovalAlarmEvent,
  type ExtensionApprovalAlarmEventInput,
} from '../src/http/extension-alarm-stream.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';

function configError(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function isValidation(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VALIDATION_FAILED';
}

function isSequenceFailure(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_EXTENSION_ALARM_SEQUENCE_FAILED';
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not reached in time');
    await sleep(15);
  }
}

function sorted(events: readonly ExtensionApprovalAlarmEvent[]): number[] {
  return events.map((event) => event.seq);
}

test('alarm sequence ledger allocates under lock and tolerates damaged documents', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-sequence-'));
  try {
    const file = join(root, 'sequence.json');
    assert.throws(
      () => new ExtensionApprovalAlarmSequenceLedger(null as never),
      configError('extensionApprovalAlarmSequenceLedger'),
    );
    assert.throws(
      () =>
        new ExtensionApprovalAlarmSequenceLedger({
          file,
          extra: true,
        } as never),
      configError('extensionApprovalAlarmSequenceLedger.extra'),
    );
    for (const bad of ['', 5, null, undefined]) {
      assert.throws(
        () => new ExtensionApprovalAlarmSequenceLedger({ file: bad } as never),
        configError('extensionApprovalAlarmSequenceLedger.file'),
      );
    }
    for (const [key, value] of [
      ['lockTimeoutMs', 0],
      ['lockTimeoutMs', 60_001],
      ['lockTimeoutMs', '5'],
      ['lockStaleMs', 0],
      ['lockStaleMs', 600_001],
      ['lockStaleMs', 1.5],
    ] as const) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmSequenceLedger({
            file,
            [key]: value,
          } as never),
        configError(`extensionApprovalAlarmSequenceLedger.${key}`),
      );
    }

    const ledger = new ExtensionApprovalAlarmSequenceLedger({ file });
    assert.equal(ledger.file, file);
    assert.deepEqual(ledger.snapshot(), { next: 1, allocations: {} });
    for (const badOrigin of ['', '-x', 'has space', 'x'.repeat(129), null, 5]) {
      assert.throws(() => ledger.allocate(badOrigin as never), isValidation);
    }
    assert.equal(ledger.allocate('node-a'), 1);
    assert.equal(ledger.allocate('node-b'), 2);
    assert.equal(ledger.allocate('node-a'), 3);
    assert.equal(ledger.allocate('constructor'), 4);
    assert.deepEqual(ledger.snapshot(), {
      next: 5,
      allocations: { 'node-a': 2, 'node-b': 1, constructor: 1 },
    });
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      next: number;
      allocations: Record<string, number>;
    };
    assert.equal(onDisk.schema, EXTENSION_APPROVAL_ALARM_SEQUENCE_SCHEMA);
    assert.equal(onDisk.next, 5);
    assert.deepEqual(onDisk.allocations, { 'node-a': 2, 'node-b': 1, constructor: 1 });
    const reloaded = new ExtensionApprovalAlarmSequenceLedger({
      file,
      lockTimeoutMs: 100,
      lockStaleMs: 200,
    });
    assert.equal(reloaded.allocate('node-b'), 5);

    // A document may arrive as JSON, but it is still validated field by field.
    writeFileSync(file, 'not json');
    assert.deepEqual(ledger.snapshot(), { next: 1, allocations: {} });
    for (const foreign of [
      { schema: 2, next: 9, allocations: {} },
      { schema: 1, next: 0, allocations: {} },
      { schema: 1, next: 3, allocations: [] },
    ]) {
      writeFileSync(file, JSON.stringify(foreign));
      assert.deepEqual(ledger.snapshot(), {
        next: foreign.schema === 1 && foreign.next === 3 ? 3 : 1,
        allocations: {},
      });
    }
    writeFileSync(
      file,
      JSON.stringify({
        schema: 1,
        next: 3,
        allocations: { 'node-x': 2, '-bad': 4, 'node-gap': 1.5, 'node-zero': 0, 'node-y': 5 },
      }),
    );
    assert.deepEqual(ledger.snapshot(), {
      next: 3,
      allocations: { 'node-x': 2, 'node-y': 5 },
    });

    // A directory at the document path reads as empty and refuses writes.
    const directoryFile = join(root, 'directory-ledger');
    mkdirSync(directoryFile);
    const directoryLedger = new ExtensionApprovalAlarmSequenceLedger({ file: directoryFile });
    assert.deepEqual(directoryLedger.snapshot(), { next: 1, allocations: {} });
    assert.throws(() => directoryLedger.allocate('node-a'), isSequenceFailure);

    // Blocking the temporary path exercises the cleanup path of a failed write.
    const blockedFile = join(root, 'blocked-sequences.json');
    const blocked = new ExtensionApprovalAlarmSequenceLedger({ file: blockedFile });
    const temporary = `${blockedFile}.${process.pid}.0.tmp`;
    mkdirSync(temporary);
    assert.throws(() => blocked.allocate('node-a'), isSequenceFailure);
    rmSync(temporary, { recursive: true });
    assert.equal(blocked.allocate('node-a'), 1);

    // A parent path that is a regular file cannot be locked.
    writeFileSync(join(root, 'plain'), 'x');
    const underFile = new ExtensionApprovalAlarmSequenceLedger({
      file: join(root, 'plain', 'sequence.json'),
    });
    assert.throws(() => underFile.allocate('node-a'), isSequenceFailure);

    // A held lock times out and a stale lock is reclaimed before allocating.
    const lockedFile = join(root, 'locked-sequences.json');
    const lockedLedger = new ExtensionApprovalAlarmSequenceLedger({
      file: lockedFile,
      lockTimeoutMs: 25,
      lockStaleMs: 60_000,
    });
    const lockPath = `${lockedFile}.lock`;
    writeFileSync(lockPath, 'peer\n');
    const started = Date.now();
    assert.throws(() => lockedLedger.allocate('node-a'), isSequenceFailure);
    assert.ok(Date.now() - started >= 10);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lockPath, old, old);
    assert.equal(lockedLedger.allocate('node-a'), 1);
    assert.equal(existsSync(lockPath), false);

    // An exhausted counter refuses instead of wrapping.
    const fullFile = join(root, 'full-sequences.json');
    writeFileSync(
      fullFile,
      JSON.stringify({ schema: 1, next: Number.MAX_SAFE_INTEGER, allocations: {} }),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmSequenceLedger({ file: fullFile }).allocate('node-a'),
      isSequenceFailure,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function runSequenceWorker(modulePath: string, file: string, count: number): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const script = [
      `const { ExtensionApprovalAlarmSequenceLedger } = await import(${JSON.stringify(modulePath)});`,
      `const ledger = new ExtensionApprovalAlarmSequenceLedger({ file: ${JSON.stringify(file)} });`,
      'const out = [];',
      `for (let i = 0; i < ${count}; i += 1) out.push(ledger.allocate('worker-' + process.pid));`,
      'process.stdout.write(JSON.stringify(out));',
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
        reject(new Error(`sequence worker exited with ${String(code)}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as number[]);
      } catch (error) {
        reject(error);
      }
    });
  });
}

test('alarm sequence ledger yields unique gap-free sequences across real writer processes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-sequence-mp-'));
  try {
    const file = join(root, 'shared-sequence.json');
    const modulePath = fileURLToPath(
      new URL('../src/http/extension-alarm-sequence.ts', import.meta.url),
    );
    const workers = 4;
    const perWorker = 25;
    const batches = await Promise.all(
      Array.from({ length: workers }, () => runSequenceWorker(modulePath, file, perWorker)),
    );
    const all = batches.flat();
    assert.equal(all.length, workers * perWorker);
    const ordered = [...all].sort((left, right) => left - right);
    assert.deepEqual(
      ordered,
      Array.from({ length: workers * perWorker }, (_, index) => index + 1),
    );
    const snapshot = new ExtensionApprovalAlarmSequenceLedger({ file }).snapshot();
    assert.equal(snapshot.next, workers * perWorker + 1);
    const totals = Object.values(snapshot.allocations);
    assert.equal(totals.length, workers);
    assert.ok(totals.every((count) => count === perWorker));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm stream tags origins, allocates shared sequences and merges ingested events', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-stream-federation-'));
  try {
    for (const bad of [null, 5, {}, { allocate: 5 }]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmStream({
            origin: 'node-a',
            sequenceAllocator: bad as never,
          }),
        configError('extensionApprovalAlarmStream.sequenceAllocator'),
      );
    }
    for (const badOrigin of ['', '-node', 'has space', 'x'.repeat(129), 5]) {
      assert.throws(
        () => new ExtensionApprovalAlarmStream({ origin: badOrigin as never }),
        configError('extensionApprovalAlarmStream.origin'),
      );
    }
    assert.throws(
      () =>
        new ExtensionApprovalAlarmStream({
          sequenceAllocator: { allocate: () => 1 },
        }),
      configError('extensionApprovalAlarmStream.origin'),
    );

    // Untagged streams keep accepting an explicit origin on the input event.
    const tagged = new ExtensionApprovalAlarmStream();
    assert.equal(tagged.origin, null);
    const explicit = tagged.publish(input('alarm.enqueued', { origin: 'node-explicit' }));
    assert.equal(explicit.origin, 'node-explicit');
    assert.equal(parseExtensionApprovalAlarmEvent(explicit)?.origin, 'node-explicit');
    assert.equal(
      parseExtensionApprovalAlarmEvent({ ...explicit, origin: 'bad origin' }),
      null,
    );
    assert.throws(
      () => tagged.publish(input('alarm.enqueued', { origin: 'bad origin' })),
      isValidation,
    );

    // Two stream writers sharing one sequence ledger never collide.
    const ledgerFile = join(root, 'sequence.json');
    const ledger = new ExtensionApprovalAlarmSequenceLedger({ file: ledgerFile });
    const journalFile = join(root, 'alarms.jsonl');
    const writerA = new ExtensionApprovalAlarmStream({
      origin: 'node-a',
      sequenceAllocator: ledger,
      journalFile,
    });
    const writerB = new ExtensionApprovalAlarmStream({
      origin: 'node-b',
      sequenceAllocator: ledger,
    });
    assert.equal(writerA.origin, 'node-a');
    const first = writerA.publish(input('alarm.enqueued'));
    const second = writerB.publish(input('alarm.delivered'));
    const third = writerA.publish(input('alarm.failed', { attempts: 1 }));
    const fourth = writerB.publish(input('alarm.snoozed', { snoozedUntil: 9_000 }));
    assert.deepEqual(
      [first, second, third, fourth].map((event) => event.seq),
      [1, 2, 3, 4],
    );
    assert.deepEqual(
      [first.origin, second.origin, third.origin, fourth.origin],
      ['node-a', 'node-b', 'node-a', 'node-b'],
    );
    assert.equal(writerA.latestSeq, 3);
    assert.equal(writerB.latestSeq, 4);
    const journalLines = readFileSync(journalFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => parseExtensionApprovalAlarmEvent(JSON.parse(line)));
    assert.ok(journalLines.every((event) => event !== null));
    assert.equal(journalLines[0]?.origin, 'node-a');

    // A custom allocator overrides the local counter and the stream keeps the
    // highest allocated sequence even when an allocator hands out lower ones.
    const custom: ExtensionApprovalAlarmSequenceAllocator = { allocate: () => 7 };
    const customStream = new ExtensionApprovalAlarmStream({
      origin: 'node-c',
      sequenceAllocator: custom,
    });
    assert.equal(customStream.publish(input('alarm.enqueued')).seq, 7);
    assert.equal(customStream.latestSeq, 7);
    assert.equal(customStream.publish(input('alarm.delivered')).seq, 7);

    // Ingest merges events by sequence, dedupes identical copies and refuses
    // conflicting payloads atomically.
    const memory = new ExtensionApprovalAlarmStream({ maxEvents: 3 });
    assert.throws(() => memory.ingest(null as never), isValidation);
    assert.throws(() => memory.ingest([{ seq: 0 } as never]), isValidation);
    assert.throws(() => memory.ingest([stored(1, 1_000), stored(1.5, 1_000)]), isValidation);
    const seen: number[] = [];
    memory.subscribe((event) => {
      seen.push(event.seq);
    });
    const merged = memory.ingest([stored(2, 2_000), stored(1, 1_000)]);
    assert.deepEqual(sorted(merged), [1, 2]);
    assert.equal(Object.isFrozen(merged), true);
    assert.deepEqual(sorted(memory.replay(0)), [1, 2]);
    assert.deepEqual(seen, [1, 2]);
    assert.deepEqual(memory.ingest([stored(1, 1_000), stored(2, 2_000)]), []);
    assert.deepEqual(seen, [1, 2]);
    assert.throws(
      () => memory.ingest([stored(1, 1_000, { actor: 'someone' })]),
      isValidation,
    );
    assert.throws(
      () => memory.ingest([stored(3, 3_000), stored(1, 1_000, { actor: 'someone' })]),
      isValidation,
    );
    assert.deepEqual(sorted(memory.replay(0)), [1, 2]);
    assert.equal(memory.latestSeq, 2);
    // Older events fill history, newer ones trim the window to the newest three.
    memory.ingest([stored(3, 3_000), stored(4, 4_000), stored(5, 5_000)]);
    assert.deepEqual(sorted(memory.replay(0)), [3, 4, 5]);
    assert.equal(memory.latestSeq, 5);
    memory.ingest([stored(2, 2_000)]);
    assert.deepEqual(sorted(memory.replay(0)), [3, 4, 5]);

    // Ingested events persist to the stream journal and reload after restart.
    const journaled = new ExtensionApprovalAlarmStream({
      journalFile: join(root, 'ingest.jsonl'),
    });
    const remote = stored(6, 6_000, { origin: 'node-remote' });
    assert.deepEqual(sorted(journaled.ingest([remote])), [6]);
    const reloaded = new ExtensionApprovalAlarmStream({
      journalFile: join(root, 'ingest.jsonl'),
    });
    assert.deepEqual(
      reloaded.replay(0).map((event) => ({ seq: event.seq, origin: event.origin })),
      [{ seq: 6, origin: 'node-remote' }],
    );

    // Journal sync fills out-of-order gaps, skips already retained events and
    // ignores conflicting duplicates instead of failing alarm delivery.
    const sharedJournal = join(root, 'shared.jsonl');
    const journalOwner = new ExtensionApprovalAlarmStream({ maxEvents: 2 });
    const follower = new ExtensionApprovalAlarmStream({
      journalFile: sharedJournal,
      maxEvents: 2,
    });
    const roomy = new ExtensionApprovalAlarmStream({
      journalFile: sharedJournal,
      maxEvents: 4,
    });
    writeFileSync(
      sharedJournal,
      `${JSON.stringify(stored(11, 11_000))}\n${JSON.stringify(stored(12, 12_000))}\n`,
    );
    assert.deepEqual(sorted(follower.syncFromJournal()), [11, 12]);
    assert.deepEqual(
      follower.replay(0).map((event) => event.seq),
      [11, 12],
    );
    // Out-of-order lower sequence still lands while the window has room.
    assert.deepEqual(sorted(roomy.syncFromJournal()), [11, 12]);
    writeFileSync(
      sharedJournal,
      [
        JSON.stringify(stored(10, 10_000)),
        JSON.stringify(stored(11, 11_000)),
        JSON.stringify(stored(12, 12_000, { actor: 'different' })),
        JSON.stringify(stored(12, 12_000)),
      ].join('\n') + '\n',
    );
    assert.deepEqual(sorted(roomy.syncFromJournal()), [10]);
    assert.deepEqual(
      roomy.replay(0).map((event) => event.seq),
      [10, 11, 12],
    );
    // A full window ignores journal events that fall below its oldest event.
    writeFileSync(
      sharedJournal,
      `${JSON.stringify(stored(1, 1_000))}\n${JSON.stringify(stored(2, 2_000))}\n`,
    );
    assert.deepEqual(follower.syncFromJournal(), []);
    assert.deepEqual(
      follower.replay(0).map((event) => event.seq),
      [11, 12],
    );
    assert.equal(follower.latestSeq, 12);
    assert.equal(journalOwner.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

interface ReplicationCall {
  readonly url: string;
  readonly headers: Record<string, string>;
}

function envelopePage(
  events: readonly ExtensionApprovalAlarmEvent[],
  after: number,
  limit: number,
): Record<string, unknown> {
  const sortedEvents = [...events].sort((left, right) => left.seq - right.seq);
  const remaining = sortedEvents.filter((event) => event.seq > after);
  const page = remaining.slice(0, limit);
  const nextAfter = page.length === 0 ? after : page[page.length - 1]!.seq;
  const latestSeq = sortedEvents.length === 0 ? 0 : sortedEvents[sortedEvents.length - 1]!.seq;
  return {
    results: {
      events: page,
      count: page.length,
      after,
      nextAfter,
      earliestSeq: sortedEvents.length === 0 ? null : sortedEvents[0]!.seq,
      latestSeq,
      more: remaining.length > page.length,
    },
  };
}

function replayFetch(
  events: readonly ExtensionApprovalAlarmEvent[],
  calls: ReplicationCall[],
): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({
      url,
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
    });
    const parsed = new URL(url);
    return new Response(
      JSON.stringify(
        envelopePage(
          events,
          Number(parsed.searchParams.get('after')),
          Number(parsed.searchParams.get('limit')),
        ),
      ),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
}

function scriptedFetch(
  responder: (url: string, call: number) => Response | Promise<Response>,
): typeof fetch {
  let call = 0;
  return async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    call += 1;
    return responder(url, call);
  };
}

test('alarm replicator validates options, pages remote replay, persists cursors and reports failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-replicator-'));
  try {
    const stream = new ExtensionApprovalAlarmStream();
    const source = { id: 'node-a', baseUrl: 'http://127.0.0.1:9/' };
    assert.throws(
      () => new ExtensionApprovalAlarmReplicator(null as never),
      configError('extensionApprovalAlarmReplicator'),
    );
    assert.throws(
      () =>
        new ExtensionApprovalAlarmReplicator({
          stream,
          sources: [source],
          extra: true,
        } as never),
      configError('extensionApprovalAlarmReplicator.extra'),
    );
    assert.throws(
      () => new ExtensionApprovalAlarmReplicator({ stream: {} as never, sources: [source] }),
      configError('extensionApprovalAlarmReplicator.stream'),
    );
    for (const badSources of [undefined, [], 'x', new Array(MAX_EXTENSION_ALARM_REPLICATION_SOURCES + 1).fill(source)]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmReplicator({
            stream,
            sources: badSources as never,
          }),
        configError('extensionApprovalAlarmReplicator.sources'),
      );
    }
    const invalidSourceCases: Array<[unknown, string]> = [
      ['node-a', 'sources[0]'],
      [{ id: 'node-a', baseUrl: 'http://x', extra: 1 }, 'sources[0].extra'],
      [{ id: '', baseUrl: 'http://x' }, 'sources[0].id'],
      [{ id: '-bad', baseUrl: 'http://x' }, 'sources[0].id'],
      [{ id: 5, baseUrl: 'http://x' }, 'sources[0].id'],
      [{ id: 'node-a' }, 'sources[0].baseUrl'],
      [{ id: 'node-a', baseUrl: '' }, 'sources[0].baseUrl'],
      [{ id: 'node-a', baseUrl: 'ftp://x' }, 'sources[0].baseUrl'],
      [{ id: 'node-a', baseUrl: 'not a url' }, 'sources[0].baseUrl'],
      [{ id: 'node-a', baseUrl: 'http://x', headers: [] }, 'sources[0].headers'],
      [{ id: 'node-a', baseUrl: 'http://x', headers: { 'x-token': 5 } }, 'sources[0].headers.x-token'],
    ];
    for (const [entry, path] of invalidSourceCases) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmReplicator({
            stream,
            sources: [entry] as never,
          }),
        configError(`extensionApprovalAlarmReplicator.${path}`),
        path,
      );
    }
    assert.throws(
      () =>
        new ExtensionApprovalAlarmReplicator({
          stream,
          sources: [
            { id: 'node-a', baseUrl: 'http://x' },
            { id: 'node-a', baseUrl: 'http://y' },
          ],
        }),
      configError('extensionApprovalAlarmReplicator.sources[1].id'),
    );
    for (const cursorFile of ['', 5]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmReplicator({
            stream,
            sources: [source],
            cursorFile: cursorFile as never,
          }),
        configError('extensionApprovalAlarmReplicator.cursorFile'),
      );
    }
    for (const intervalMs of [
      MIN_EXTENSION_ALARM_REPLICATION_INTERVAL_MS - 1,
      MAX_EXTENSION_ALARM_REPLICATION_INTERVAL_MS + 1,
      1.5,
      '10',
    ]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmReplicator({
            stream,
            sources: [source],
            intervalMs: intervalMs as never,
          }),
        configError('extensionApprovalAlarmReplicator.intervalMs'),
      );
    }
    for (const [path, options] of [
      ['limit', { limit: 0 }],
      ['limit', { limit: 1001 }],
      ['maxPages', { maxPages: 0 }],
      ['maxPages', { maxPages: MAX_EXTENSION_ALARM_REPLICATION_MAX_PAGES + 1 }],
      ['fetch', { fetch: 5 }],
    ] as const) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmReplicator({
            stream,
            sources: [source],
            ...(options as Record<string, unknown>),
          }),
        configError(`extensionApprovalAlarmReplicator.${path}`),
      );
    }

    // Defaults, status shape and idempotent disposal without a timer.
    const minimal = new ExtensionApprovalAlarmReplicator({
      stream,
      sources: [{ id: 'node-a', baseUrl: 'http://127.0.0.1:9///' }],
    });
    assert.deepEqual(minimal.status(), {
      sources: ['node-a'],
      cursors: [{ sourceId: 'node-a', cursor: 0 }],
      mode: 'poll',
      connections: [],
      lastReport: null,
    });
    minimal.dispose();
    minimal.dispose();
    assert.equal(DEFAULT_EXTENSION_ALARM_REPLICATION_MAX_PAGES, 10);

    // Paged pull over a real replay-shaped envelope with cursor persistence.
    const eventsPath = join(root, 'remote-events.json');
    const cursorFile = join(root, 'cursors.json');
    const remoteEvents = [1, 2, 3, 4, 5].map((seq) => stored(seq, 5_000 + seq));
    writeFileSync(eventsPath, JSON.stringify(remoteEvents));
    const calls: ReplicationCall[] = [];
    const local = new ExtensionApprovalAlarmStream();
    const replicator = new ExtensionApprovalAlarmReplicator({
      stream: local,
      sources: [
        {
          id: 'node-a',
          baseUrl: 'http://remote-a:8080//',
          headers: { 'x-token': 't1' },
        },
      ],
      cursorFile,
      limit: 2,
      maxPages: 5,
      fetch: replayFetch(remoteEvents, calls),
    });
    const happy = await replicator.pullOnce();
    assert.equal(happy.ingested, 5);
    assert.equal(happy.sources.length, 1);
    assert.deepEqual(happy.sources[0], {
      sourceId: 'node-a',
      ok: true,
      cursor: 5,
      ingested: 5,
      pages: 3,
    });
    assert.ok(happy.at > 0);
    assert.deepEqual(sorted(local.replay(0)), [1, 2, 3, 4, 5]);
    assert.deepEqual(
      calls.map((call) => new URL(call.url).pathname + new URL(call.url).search),
      [
        '/control/extensions/lifecycle/approvals/alarms/replay?after=0&limit=2',
        '/control/extensions/lifecycle/approvals/alarms/replay?after=2&limit=2',
        '/control/extensions/lifecycle/approvals/alarms/replay?after=4&limit=2',
      ],
    );
    assert.ok(calls.every((call) => call.headers['x-token'] === 't1'));
    assert.ok(calls.every((call) => call.headers['accept'] === 'application/json'));
    assert.deepEqual(JSON.parse(readFileSync(cursorFile, 'utf8')), {
      schema: EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA,
      cursors: { 'node-a': 5 },
    });
    assert.deepEqual(replicator.status().cursors, [{ sourceId: 'node-a', cursor: 5 }]);
    assert.equal(replicator.status().lastReport?.ingested, 5);
    // A restart restores cursors and stays idempotent against the same pages.
    const restartedCalls: ReplicationCall[] = [];
    const restartedStream = new ExtensionApprovalAlarmStream();
    const restarted = new ExtensionApprovalAlarmReplicator({
      stream: restartedStream,
      sources: [{ id: 'node-a', baseUrl: 'http://remote-a:8080' }],
      cursorFile,
      limit: 2,
      fetch: replayFetch(remoteEvents, restartedCalls),
    });
    assert.deepEqual(restarted.status().cursors, [{ sourceId: 'node-a', cursor: 5 }]);
    const idle = await restarted.pullOnce();
    assert.equal(idle.ingested, 0);
    assert.equal(idle.sources[0]?.cursor, 5);
    assert.equal(restartedCalls.length, 1);
    assert.match(restartedCalls[0]!.url, /after=5&limit=2$/);

    // Remote fetch, HTTP status, malformed body and invalid envelopes fail
    // per source without advancing the cursor.
    const failureCases: Array<[string, (url: string) => Response | Promise<Response>, string]> = [
      [
        'network error',
        () => Promise.reject(new Error('boom')),
        'boom',
      ],
      ['plain rejection', () => Promise.reject('plain'), 'plain'],
      ['http 503', () => new Response('unavailable', { status: 503 }), 'HTTP 503'],
      ['not json', () => new Response('<html>', { status: 200 }), 'invalid replay response'],
      ['null envelope', () => Response.json(null), 'replay envelope must be an object'],
      [
        'missing results',
        () => Response.json({ results: [] }),
        'replay envelope has no results object',
      ],
      [
        'bad page',
        () => Response.json({ results: { events: 'x', nextAfter: 0, latestSeq: 0, more: false } }),
        'replay envelope results are not a valid page',
      ],
      [
        'bad timestamps',
        () => Response.json({ results: { events: [], nextAfter: -1, latestSeq: 0, more: false } }),
        'replay envelope results are not a valid page',
      ],
    ];
    for (const [name, responder, message] of failureCases) {
      const failingStream = new ExtensionApprovalAlarmStream();
      const failing = new ExtensionApprovalAlarmReplicator({
        stream: failingStream,
        sources: [{ id: 'node-a', baseUrl: 'http://remote-a:8080' }],
        fetch: scriptedFetch(responder),
      });
      const report = await failing.pullOnce();
      const result = report.sources[0]!;
      assert.equal(result.ok, false, name);
      assert.equal(result.error, message, name);
      assert.equal(result.cursor, 0, name);
      assert.equal(result.ingested, 0, name);
    }

    // Ingest conflicts fail the source page and keep the previous cursor.
    const conflictStream = new ExtensionApprovalAlarmStream();
    conflictStream.publish(input('alarm.enqueued'));
    const conflictCursorFile = join(root, 'conflict-cursors.json');
    const conflict = new ExtensionApprovalAlarmReplicator({
      stream: conflictStream,
      sources: [{ id: 'node-a', baseUrl: 'http://remote-a:8080' }],
      cursorFile: conflictCursorFile,
      fetch: scriptedFetch(() =>
        Response.json({
          results: {
            events: [stored(1, 9_000, { actor: 'other' })],
            count: 1,
            after: 0,
            nextAfter: 1,
            earliestSeq: 1,
            latestSeq: 1,
            more: false,
          },
        }),
      ),
    });
    const conflicted = await conflict.pullOnce();
    assert.equal(conflicted.sources[0]?.ok, false);
    assert.match(conflicted.sources[0]?.error ?? '', /conflicts with a different retained event/);
    assert.equal(conflicted.sources[0]?.cursor, 0);
    assert.equal(existsSync(conflictCursorFile), false);

    // A remote stream reset behind the cursor is re-read from zero, and a
    // stale page claiming more data without advancing the cursor stops.
    const resetStream = new ExtensionApprovalAlarmStream();
    const resetCalls: string[] = [];
    const resetCursorFile = join(root, 'reset-cursors.json');
    writeFileSync(
      resetCursorFile,
      JSON.stringify({
        schema: EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA,
        cursors: { 'node-a': 5 },
      }),
    );
    const resetReplicator = new ExtensionApprovalAlarmReplicator({
      stream: resetStream,
      sources: [{ id: 'node-a', baseUrl: 'http://remote-a:8080' }],
      cursorFile: resetCursorFile,
      maxPages: 4,
      fetch: scriptedFetch((url) => {
        resetCalls.push(new URL(url).search);
        if (resetCalls.length === 1) {
          return Response.json({
            results: { events: [], count: 0, after: 5, nextAfter: 0, earliestSeq: null, latestSeq: 1, more: false },
          });
        }
        return Response.json({
          results: { events: [stored(1, 1_000)], count: 1, after: 0, nextAfter: 1, earliestSeq: 1, latestSeq: 1, more: false },
        });
      }),
    });
    const resetReport = await resetReplicator.pullOnce();
    assert.equal(resetReport.sources[0]?.ok, true);
    assert.equal(resetReport.sources[0]?.cursor, 1);
    assert.equal(resetReport.sources[0]?.pages, 2);
    assert.deepEqual(resetCalls, ['?after=5&limit=100', '?after=0&limit=100']);
    assert.deepEqual(resetStream.replay(0).map((event) => event.seq), [1]);

    let stallCalls = 0;
    const stall = new ExtensionApprovalAlarmReplicator({
      stream: new ExtensionApprovalAlarmStream(),
      sources: [{ id: 'node-a', baseUrl: 'http://remote-a:8080' }],
      fetch: scriptedFetch(() => {
        stallCalls += 1;
        return Response.json({
          results: { events: [], count: 0, after: 0, nextAfter: 0, earliestSeq: null, latestSeq: 0, more: true },
        });
      }),
    });
    const stalled = await stall.pullOnce();
    assert.equal(stallCalls, 1);
    assert.equal(stalled.sources[0]?.pages, 1);
    assert.equal(stalled.sources[0]?.cursor, 0);

    // Cursor documents are validated per field and unknown sources ignored.
    for (const raw of [
      'not json',
      JSON.stringify({ schema: 99, cursors: {} }),
      JSON.stringify({ schema: 1, cursors: [] }),
      JSON.stringify({
        schema: 1,
        cursors: { 'node-a': -1, 'node-b': 9 },
      }),
    ]) {
      writeFileSync(cursorFile, raw);
      const tolerant = new ExtensionApprovalAlarmReplicator({
        stream: new ExtensionApprovalAlarmStream(),
        sources: [{ id: 'node-a', baseUrl: 'http://remote-a:8080' }],
        cursorFile,
      });
      assert.deepEqual(tolerant.status().cursors, [{ sourceId: 'node-a', cursor: 0 }], raw);
    }
    writeFileSync(
      cursorFile,
      JSON.stringify({
        schema: 1,
        cursors: { 'node-a': 3, 'node-b': 9, 'node-c': 1.5 },
      }),
    );
    const partial = new ExtensionApprovalAlarmReplicator({
      stream: new ExtensionApprovalAlarmStream(),
      sources: [
        { id: 'node-a', baseUrl: 'http://remote-a:8080' },
        { id: 'node-c', baseUrl: 'http://remote-c:8080' },
      ],
      cursorFile,
    });
    assert.deepEqual(partial.status().cursors, [
      { sourceId: 'node-a', cursor: 3 },
      { sourceId: 'node-c', cursor: 0 },
    ]);

    // A cursor path that cannot be written never blocks replication.
    const blockedCursor = join(root, 'blocked-cursor');
    mkdirSync(blockedCursor);
    const blocked = new ExtensionApprovalAlarmReplicator({
      stream: new ExtensionApprovalAlarmStream(),
      sources: [{ id: 'node-a', baseUrl: 'http://remote-a:8080' }],
      cursorFile: blockedCursor,
      fetch: replayFetch(remoteEvents, []),
    });
    const blockedReport = await blocked.pullOnce();
    assert.equal(blockedReport.sources[0]?.ok, true);
    assert.equal(blockedReport.ingested, 5);
    // A directory pre-created at the temporary path covers cleanup failure too.
    const tempCursor = join(root, 'temp-cursor.json');
    const blockedTemp = new ExtensionApprovalAlarmReplicator({
      stream: new ExtensionApprovalAlarmStream(),
      sources: [{ id: 'node-a', baseUrl: 'http://remote-a:8080' }],
      cursorFile: tempCursor,
      fetch: replayFetch([stored(1, 1_000)], []),
    });
    mkdirSync(`${tempCursor}.${process.pid}.0.tmp`);
    const blockedTempReport = await blockedTemp.pullOnce();
    assert.equal(blockedTempReport.sources[0]?.ok, true);
    assert.equal(existsSync(`${tempCursor}.${process.pid}.0.tmp`), true);

    // One failing source never blocks replication from the remaining source.
    const mixedStream = new ExtensionApprovalAlarmStream();
    const mixed = new ExtensionApprovalAlarmReplicator({
      stream: mixedStream,
      sources: [
        { id: 'node-a', baseUrl: 'http://good' },
        { id: 'node-b', baseUrl: 'http://bad' },
      ],
      fetch: scriptedFetch((url) =>
        url.startsWith('http://good/')
          ? Response.json(envelopePage([stored(1, 1_000)], 0, 100))
          : new Response('down', { status: 500 }),
      ),
    });
    const mixedReport = await mixed.pullOnce();
    assert.equal(mixedReport.ingested, 1);
    assert.equal(mixedReport.sources[0]?.ok, true);
    assert.equal(mixedReport.sources[1]?.ok, false);
    assert.equal(mixedReport.sources[1]?.error, 'HTTP 500');

    // Background timer pulls automatically until disposed.
    const timerStream = new ExtensionApprovalAlarmStream();
    const timerCalls: ReplicationCall[] = [];
    const withTimer = new ExtensionApprovalAlarmReplicator({
      stream: timerStream,
      sources: [{ id: 'node-a', baseUrl: 'http://remote-a' }],
      intervalMs: MIN_EXTENSION_ALARM_REPLICATION_INTERVAL_MS,
      fetch: replayFetch(remoteEvents, timerCalls),
    });
    await waitFor(() => timerStream.latestSeq === 5);
    withTimer.dispose();
    const afterDispose = timerCalls.length;
    await sleep(80);
    assert.equal(timerCalls.length, afterDispose);

    // Lifecycle surface exposes sequence, replication and federation status.
    const rootDirectory = join(root, 'root');
    const settings = {
      nodeId: 'node-surface',
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate: { authorize: () => ({ decision: 'pending' as const }), alarm: () => {} },
        ttlMs: 300_000,
        nearDueMs: 600_000,
        alarms: { intervalMs: 3_600_000, backoffMs: 0 },
      },
    };
    const bare = new ExtensionLifecycleSurface(settings, rootDirectory);
    assert.equal(bare.approvalAlarmSequenceLedger(), null);
    assert.equal(bare.approvalAlarmReplicator(), null);
    assert.deepEqual(bare.approvalAlarmFederationStatus(), {
      sequenceLedger: null,
      replicator: null,
      stream: {
        journalFile: null,
        followMode: 'poll',
        watching: false,
        watchError: null,
        watchRetries: 0,
        fallbackPolling: false,
      },
    });
    bare.close();
    const surfaceLedger = join(root, 'surface-sequence.json');
    const surface = new ExtensionLifecycleSurface(settings, rootDirectory, {
      approvalAlarmSequenceLedgerFile: surfaceLedger,
      approvalAlarmReplication: {
        sources: [{ id: 'node-a', baseUrl: 'http://remote-a:8080' }],
        cursorFile: join(root, 'surface-cursors.json'),
      },
    });
    assert.ok(surface.approvalAlarmSequenceLedger() instanceof ExtensionApprovalAlarmSequenceLedger);
    const surfaceReplicator = surface.approvalAlarmReplicator();
    assert.ok(surfaceReplicator instanceof ExtensionApprovalAlarmReplicator);
    const published = surface.approvalAlarmStream().publish(input('alarm.enqueued'));
    assert.equal(published.seq, 1);
    assert.equal(published.origin, 'node-surface');
    assert.deepEqual(surface.approvalAlarmFederationStatus(), {
      sequenceLedger: {
        file: surfaceLedger,
        next: 2,
        allocations: { 'node-surface': 1 },
      },
      replicator: {
        sources: ['node-a'],
        cursors: [{ sourceId: 'node-a', cursor: 0 }],
        mode: 'poll',
        connections: [],
        lastReport: null,
      },
      stream: {
        journalFile: null,
        followMode: 'poll',
        watching: false,
        watchError: null,
        watchRetries: 0,
        fallbackPolling: false,
      },
    });
    surface.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function serverLifecycleSettings(nodeId: string): {
  readonly nodeId: string;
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
    registries: [{ url: 'http://127.0.0.1:9' }],
    approvals: {
      gate: { authorize: () => ({ decision: 'pending' as const }), alarm: () => {} },
      ttlMs: 300_000,
      nearDueMs: 600_000,
      alarms: { intervalMs: 3_600_000, backoffMs: 0 },
    },
  };
}

async function readResults(
  url: string,
): Promise<{ status: number; results?: Record<string, unknown>; code?: string }> {
  const response = await fetch(url);
  const body = (await response.json()) as {
    results?: Record<string, unknown>;
    code?: string;
  };
  return {
    status: response.status,
    ...(body.results === undefined ? {} : { results: body.results }),
    ...(body.code === undefined ? {} : { code: body.code }),
  };
}

test('HTTP alarm federation shares sequences and replicates remote streams across two live nodes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-federation-http-'));
  const sharedLedger = join(root, 'shared', 'sequence.json');
  const dirA = join(root, 'node-a');
  const dirB = join(root, 'node-b');
  const serverA = createNovaServer(
    parseUserConfig({
      dataDir: dirA,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: serverLifecycleSettings('node-a'),
      extensionAlarmFederation: { sequenceLedgerFile: sharedLedger },
    },
  );
  const listeningA = await serverA.listen();
  const baseA = `http://${listeningA.host}:${listeningA.port}`;
  const serverB = createNovaServer(
    parseUserConfig({
      dataDir: dirB,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: serverLifecycleSettings('node-b'),
      extensionAlarmFederation: {
        sequenceLedgerFile: sharedLedger,
        replication: {
          sources: [{ id: 'node-a', baseUrl: baseA }],
          cursorFile: join(dirB, 'alarm-cursors.json'),
          intervalMs: MIN_EXTENSION_ALARM_REPLICATION_INTERVAL_MS,
          limit: 1,
          maxPages: 4,
        },
      },
    },
  );
  const listeningB = await serverB.listen();
  const baseB = `http://${listeningB.host}:${listeningB.port}`;
  try {
    const initialA = await readResults(
      `${baseA}/control/extensions/lifecycle/approvals/alarms/replication`,
    );
    assert.equal(initialA.status, 200);
    assert.deepEqual(initialA.results, {
      sequenceLedger: { file: sharedLedger, next: 1, allocations: {} },
      replicator: null,
      stream: {
        journalFile: join(dirA, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE),
        followMode: 'watch',
        watching: true,
        watchError: null,
        watchRetries: 0,
        fallbackPolling: false,
      },
    });
    const initialB = await readResults(
      `${baseB}/control/extensions/lifecycle/approvals/alarms/replication`,
    );
    assert.equal(initialB.status, 200);
    assert.deepEqual(initialB.results?.['sequenceLedger'], {
      file: sharedLedger,
      next: 1,
      allocations: {},
    });
    const initialReplicator = initialB.results?.['replicator'] as {
      sources: string[];
      cursors: { sourceId: string; cursor: number }[];
      lastReport: { sources: { ok: boolean; cursor: number; ingested: number }[] } | null;
    };
    assert.deepEqual(initialReplicator.sources, ['node-a']);
    assert.deepEqual(initialReplicator.cursors, [{ sourceId: 'node-a', cursor: 0 }]);
    if (initialReplicator.lastReport !== null) {
      // The background timer may already have completed an idle round.
      assert.equal(initialReplicator.lastReport.sources[0]?.ok, true);
      assert.equal(initialReplicator.lastReport.sources[0]?.cursor, 0);
      assert.equal(initialReplicator.lastReport.sources[0]?.ingested, 0);
    }
    const badQuery = await fetch(
      `${baseB}/control/extensions/lifecycle/approvals/alarms/replication?extra=1`,
    );
    assert.equal(badQuery.status, 400);
    assert.equal(((await badQuery.json()) as { code?: string }).code, 'E_VALIDATION_FAILED');

    // Node A publishes two alarms.
    const installA = await fetch(`${baseA}/control/extensions/lifecycle/ai/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.0.0' }),
    });
    assert.equal(installA.status, 202);
    const deliveredA = await fetch(
      `${baseA}/control/extensions/lifecycle/approvals/alarms`,
      { method: 'POST' },
    );
    assert.equal(deliveredA.status, 200);
    // Node B publishes its own two alarms from the same sequence ledger.
    const installB = await fetch(`${baseB}/control/extensions/lifecycle/ai/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.0.0' }),
    });
    assert.equal(installB.status, 202);
    const deliveredB = await fetch(
      `${baseB}/control/extensions/lifecycle/approvals/alarms`,
      { method: 'POST' },
    );
    assert.equal(deliveredB.status, 200);

    const replayB = async (): Promise<ExtensionApprovalAlarmEvent[]> => {
      const page = await readResults(
        `${baseB}/control/extensions/lifecycle/approvals/alarms/replay?after=0&limit=1000`,
      );
      assert.equal(page.status, 200);
      return (page.results?.['events'] ?? []) as ExtensionApprovalAlarmEvent[];
    };
    let converged: ExtensionApprovalAlarmEvent[] = [];
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const events = await replayB();
      if (events.length === 4) {
        converged = events;
        break;
      }
      await sleep(30);
    }
    assert.equal(converged.length, 4);
    assert.deepEqual(
      converged.map((event) => event.seq),
      [1, 2, 3, 4],
    );
    assert.deepEqual(
      converged.map((event) => event.origin),
      ['node-a', 'node-a', 'node-b', 'node-b'],
    );

    const statusB = await readResults(
      `${baseB}/control/extensions/lifecycle/approvals/alarms/replication`,
    );
    assert.equal(statusB.status, 200);
    assert.deepEqual(statusB.results?.['sequenceLedger'], {
      file: sharedLedger,
      next: 5,
      allocations: { 'node-a': 2, 'node-b': 2 },
    });
    const replicatorB = statusB.results?.['replicator'] as {
      sources: string[];
      cursors: { sourceId: string; cursor: number }[];
      lastReport: { ingested: number; sources: { ok: boolean; cursor: number }[] } | null;
    };
    assert.deepEqual(replicatorB.sources, ['node-a']);
    assert.deepEqual(replicatorB.cursors, [{ sourceId: 'node-a', cursor: 2 }]);
    assert.equal(replicatorB.lastReport?.sources[0]?.ok, true);
    assert.equal(replicatorB.lastReport?.sources[0]?.cursor, 2);
    const cursorsOnDisk = JSON.parse(
      readFileSync(join(dirB, 'alarm-cursors.json'), 'utf8'),
    ) as { schema: number; cursors: Record<string, number> };
    assert.equal(cursorsOnDisk.schema, EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA);
    assert.equal(cursorsOnDisk.cursors['node-a'], 2);

    // Node A keeps only its own events because it does not replicate back.
    const replayA = await readResults(
      `${baseA}/control/extensions/lifecycle/approvals/alarms/replay?after=0&limit=100`,
    );
    const eventsA = (replayA.results?.['events'] ?? []) as ExtensionApprovalAlarmEvent[];
    assert.deepEqual(
      eventsA.map((event) => event.seq),
      [1, 2],
    );
    assert.deepEqual(
      eventsA.map((event) => event.origin),
      ['node-a', 'node-a'],
    );
  } finally {
    await serverB.close();
    await serverA.close();
    rmSync(root, { recursive: true, force: true });
  }

  // Servers without federation settings answer local-only status, and servers
  // without lifecycle control answer the lifecycle 503 error.
  const localRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-federation-local-'));
  const localServer = createNovaServer(
    parseUserConfig({
      dataDir: localRoot,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    { extensionLifecycle: serverLifecycleSettings('node-local') },
  );
  const localListening = await localServer.listen();
  try {
    const localStatus = await readResults(
      `http://${localListening.host}:${localListening.port}/control/extensions/lifecycle/approvals/alarms/replication`,
    );
    assert.equal(localStatus.status, 200);
    assert.deepEqual(localStatus.results, {
      sequenceLedger: null,
      replicator: null,
      stream: {
        journalFile: join(localRoot, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE),
        followMode: 'watch',
        watching: true,
        watchError: null,
        watchRetries: 0,
        fallbackPolling: false,
      },
    });
  } finally {
    await localServer.close();
    rmSync(localRoot, { recursive: true, force: true });
  }
  const bareRoot = mkdtempSync(join(tmpdir(), 'novadb-alarm-federation-bare-'));
  const bareServer = createNovaServer(
    parseUserConfig({
      dataDir: bareRoot,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
  );
  const bareListening = await bareServer.listen();
  try {
    const refused = await fetch(
      `http://${bareListening.host}:${bareListening.port}/control/extensions/lifecycle/approvals/alarms/replication`,
    );
    assert.equal(refused.status, 503);
    assert.equal(((await refused.json()) as { code?: string }).code, 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
  } finally {
    await bareServer.close();
    rmSync(bareRoot, { recursive: true, force: true });
  }
});
