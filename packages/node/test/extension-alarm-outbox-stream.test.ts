import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  EXTENSION_APPROVAL_ALARM_OUTBOX_FILE,
  EXTENSION_APPROVAL_ALARM_OUTBOX_SCHEMA,
  EXTENSION_APPROVAL_ALARM_OUTBOX_STATES,
  ExtensionApprovalAlarmOutbox,
  MAX_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES,
  extensionApprovalAlarmOutboxEntryId,
} from '../src/http/extension-alarm-outbox.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS,
  DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_HEARTBEAT_MS,
  DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_MAX_EVENTS,
  DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_TIMEOUT_MS,
  EXTENSION_APPROVAL_ALARM_EVENT_TYPES,
  ExtensionApprovalAlarmStream,
  MAX_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS,
  MAX_EXTENSION_APPROVAL_ALARM_STREAM_PENDING_FRAMES,
  parseExtensionApprovalAlarmStreamOptions,
  pipeExtensionApprovalAlarmStream,
  type ExtensionApprovalAlarmStreamResponse,
} from '../src/http/extension-alarm-stream.ts';
import {
  ExtensionApprovalAlarmNotifier,
  ExtensionApprovalLedger,
  type ExtensionLifecycleGate,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

function configError(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
}

function openRecord(
  ledger: ExtensionApprovalLedger,
  id: string,
  requestedAt = 10_000,
): void {
  ledger.open({
    id,
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt,
  });
}

function allowGate(alarm?: ExtensionLifecycleGate['alarm']): ExtensionLifecycleGate {
  return {
    authorize: () => ({ decision: 'allow' }),
    ...(alarm === undefined ? {} : { alarm }),
  };
}

test('alarm outbox validates options, queues idempotently, transitions and evicts settled entries', () => {
  assert.equal(EXTENSION_APPROVAL_ALARM_OUTBOX_SCHEMA, 1);
  assert.deepEqual(EXTENSION_APPROVAL_ALARM_OUTBOX_STATES, [
    'queued',
    'delivered',
    'dead',
    'cancelled',
  ]);
  assert.equal(
    extensionApprovalAlarmOutboxEntryId('approval-1', 'near-due', 20_000),
    'approval-1:near-due:20000',
  );

  const defaults = new ExtensionApprovalAlarmOutbox();
  assert.equal(defaults.file, null);
  assert.equal(defaults.maxEntries, 200);
  assert.deepEqual(defaults.list(), []);
  assert.equal(defaults.get('missing'), null);
  assert.deepEqual(defaults.stats(), { queued: 0, delivered: 0, dead: 0, cancelled: 0 });

  for (const options of [null, [], 'x', 7]) {
    assert.throws(
      () => new ExtensionApprovalAlarmOutbox(options as never),
      configError('extensionApprovalAlarmOutbox'),
    );
  }
  for (const file of ['', 4]) {
    assert.throws(
      () => new ExtensionApprovalAlarmOutbox({ file: file as never }),
      configError('extensionApprovalAlarmOutbox.file'),
    );
  }
  for (const maxEntries of [0, MAX_EXTENSION_APPROVAL_ALARM_OUTBOX_ENTRIES + 1, 1.5, '2']) {
    assert.throws(
      () => new ExtensionApprovalAlarmOutbox({ maxEntries: maxEntries as never }),
      configError('extensionApprovalAlarmOutbox.maxEntries'),
    );
  }
  assert.throws(
    () => new ExtensionApprovalAlarmOutbox({ now: 'soon' as never }),
    configError('extensionApprovalAlarmOutbox.now'),
  );
  assert.throws(
    () => new ExtensionApprovalAlarmOutbox({ lockTimeoutMs: 0 }),
    configError('extensionApprovalAlarmOutbox.lockTimeoutMs'),
  );
  assert.throws(
    () => new ExtensionApprovalAlarmOutbox({ lockStaleMs: 0 }),
    configError('extensionApprovalAlarmOutbox.lockStaleMs'),
  );

  let clock = 1_000;
  const outbox = new ExtensionApprovalAlarmOutbox({
    maxEntries: 3,
    now: () => clock,
    lockTimeoutMs: 100,
    lockStaleMs: 200,
  });
  assert.equal(outbox.file, null);
  assert.equal(outbox.maxEntries, 3);

  for (const input of [
    null,
    [],
    { approvalId: '', kind: 'near-due', deadlineAt: 2_000 },
    { approvalId: 'a', kind: 'late', deadlineAt: 2_000 },
    { approvalId: 'a', kind: 'near-due', deadlineAt: -1 },
    { approvalId: 'a', kind: 'near-due', deadlineAt: 1.5 },
  ]) {
    assert.throws(() => outbox.enqueue(input as never), isCode('E_VALIDATION_FAILED'));
  }

  const first = outbox.enqueue({ approvalId: 'a', kind: 'near-due', deadlineAt: 2_000 });
  assert.equal(first.created, true);
  assert.deepEqual(first.entry, {
    id: 'a:near-due:2000',
    approvalId: 'a',
    kind: 'near-due',
    deadlineAt: 2_000,
    state: 'queued',
    attempts: 0,
    enqueuedAt: 1_000,
    nextAttemptAt: 1_000,
  });
  assert.equal(Object.isFrozen(first.entry), true);
  const duplicate = outbox.enqueue({ approvalId: 'a', kind: 'near-due', deadlineAt: 2_000 });
  assert.equal(duplicate.created, false);
  assert.deepEqual(duplicate.entry, first.entry);
  assert.equal(outbox.list().length, 1);
  assert.deepEqual(outbox.get('a:near-due:2000'), first.entry);
  assert.deepEqual(outbox.stats(), { queued: 1, delivered: 0, dead: 0, cancelled: 0 });

  const id = first.entry.id;
  assert.throws(() => outbox.markDelivered('', 1), isCode('E_VALIDATION_FAILED'));
  assert.throws(() => outbox.markDelivered(id, -1), isCode('E_VALIDATION_FAILED'));
  assert.throws(() => outbox.markRetry(id, 1, -1, 1), isCode('E_VALIDATION_FAILED'));
  assert.throws(() => outbox.markRetry(id, 1, 2, -1), isCode('E_VALIDATION_FAILED'));
  assert.throws(() => outbox.markDead(id, 1, -1), isCode('E_VALIDATION_FAILED'));
  assert.throws(() => outbox.markDelivered('unknown', 1), isCode('E_NOT_FOUND'));

  outbox.enqueue({ approvalId: 'b', kind: 'near-due', deadlineAt: 3_000 });
  outbox.enqueue({ approvalId: 'c', kind: 'near-due', deadlineAt: 4_000 });
  assert.throws(
    () => outbox.enqueue({ approvalId: 'd', kind: 'near-due', deadlineAt: 5_000 }),
    isCode('E_EXTENSION_APPROVAL_LIMIT'),
  );

  const second = outbox.get('b:near-due:3000')!;
  clock = 1_100;
  const delivered = outbox.markDelivered(second.id, 1_100);
  assert.deepEqual(delivered, {
    ...second,
    state: 'delivered',
    settledAt: 1_100,
  });
  assert.equal(outbox.get(second.id)?.state, 'delivered');
  assert.throws(() => outbox.markDelivered(second.id, 1_200), isCode('E_EXTENSION_APPROVAL_STATE'));

  const added = outbox.enqueue({ approvalId: 'd', kind: 'near-due', deadlineAt: 5_000 });
  assert.equal(added.created, true);
  assert.deepEqual(
    outbox.list().map((entry) => entry.id),
    ['a:near-due:2000', 'c:near-due:4000', 'd:near-due:5000'],
  );

  clock = 1_200;
  const retried = outbox.markRetry('d:near-due:5000', 1_200, 1_400, 2);
  assert.equal(retried.state, 'queued');
  assert.equal(retried.attempts, 2);
  assert.equal(retried.nextAttemptAt, 1_400);
  assert.equal(retried.lastAttemptAt, 1_200);
  assert.equal('settledAt' in retried, false);

  const cancelled = outbox.markCancelled('c:near-due:4000', 1_300);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.settledAt, 1_300);
  const dead = outbox.markDead('a:near-due:2000', 1_400, 3);
  assert.equal(dead.state, 'dead');
  assert.equal(dead.attempts, 3);
  assert.equal(dead.settledAt, 1_400);
  assert.deepEqual(outbox.stats(), { queued: 1, delivered: 0, dead: 1, cancelled: 1 });

  const deliveredLast = outbox.markDelivered('d:near-due:5000', 1_500);
  assert.equal(deliveredLast.state, 'delivered');
  assert.deepEqual(outbox.stats(), { queued: 0, delivered: 1, dead: 1, cancelled: 1 });

  const evicting = new ExtensionApprovalAlarmOutbox({ maxEntries: 2, now: () => 2_000 });
  evicting.enqueue({ approvalId: 'q1', kind: 'near-due', deadlineAt: 1 });
  evicting.enqueue({ approvalId: 'q2', kind: 'near-due', deadlineAt: 2 });
  evicting.markDelivered('q2:near-due:2', 2_050);
  evicting.enqueue({ approvalId: 'q3', kind: 'near-due', deadlineAt: 3 });
  assert.deepEqual(
    evicting.list().map((entry) => entry.id),
    ['q1:near-due:1', 'q3:near-due:3'],
  );
});

test('alarm outbox persists atomically, reloads across instances and rejects corrupt or unreadable documents', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-outbox-'));
  try {
    const file = join(root, 'state', EXTENSION_APPROVAL_ALARM_OUTBOX_FILE);
    let clock = 50_000;
    const first = new ExtensionApprovalAlarmOutbox({ file, now: () => clock });
    assert.equal(first.file, file);
    assert.deepEqual(first.list(), []);
    first.enqueue({ approvalId: 'a', kind: 'near-due', deadlineAt: 60_000 });
    first.enqueue({ approvalId: 'b', kind: 'expired', deadlineAt: 40_000 });
    first.markRetry('b:expired:40000', 50_100, 50_300, 2);
    first.markDelivered('a:near-due:60000', 50_050);

    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      entries: Record<string, unknown>[];
    };
    assert.equal(raw.schema, EXTENSION_APPROVAL_ALARM_OUTBOX_SCHEMA);
    assert.equal(raw.entries.length, 2);
    assert.equal(raw.entries[0]?.['state'], 'delivered');
    assert.equal(raw.entries[1]?.['lastAttemptAt'], 50_100);

    clock = 50_400;
    const second = new ExtensionApprovalAlarmOutbox({ file, now: () => clock });
    assert.deepEqual(second.stats(), { queued: 1, delivered: 1, dead: 0, cancelled: 0 });
    assert.equal(second.get('b:expired:40000')?.attempts, 2);
    assert.equal(second.get('b:expired:40000')?.lastAttemptAt, 50_100);
    second.markCancelled('b:expired:40000', 50_400);
    assert.equal(first.get('b:expired:40000')?.state, 'cancelled');
    assert.equal(second.list()[0]?.settledAt, 50_050);

    const invalidEntries: unknown[] = [
      null,
      [],
      { id: 'x', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1, extra: true },
      { id: '', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1 },
      { id: 'wrong', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1 },
      { id: 'x:near-due:1', approvalId: '', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'late', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: -1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1 },
      { id: 'x:near-due:1.5', approvalId: 'x', kind: 'near-due', deadlineAt: 1.5, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'waiting', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: -1, enqueuedAt: 1, nextAttemptAt: 1 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 1.5, enqueuedAt: 1, nextAttemptAt: 1 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: -1, nextAttemptAt: 1 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: -1 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1, lastAttemptAt: -1 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1, lastAttemptAt: 'soon' },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1, settledAt: 1.5 },
      { id: 'x:near-due:1', approvalId: 'x', kind: 'near-due', deadlineAt: 1, state: 'queued', attempts: 0, enqueuedAt: 1, nextAttemptAt: 1, settledAt: -1 },
    ];
    for (const entry of invalidEntries) {
      const corruptFile = join(root, `corrupt-${invalidEntries.indexOf(entry)}.json`);
      writeFileSync(corruptFile, JSON.stringify({ schema: 1, entries: [entry] }));
      assert.throws(
        () => new ExtensionApprovalAlarmOutbox({ file: corruptFile }),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
      );
    }

    const validEntry = {
      id: 'x:near-due:1',
      approvalId: 'x',
      kind: 'near-due',
      deadlineAt: 1,
      state: 'queued',
      attempts: 0,
      enqueuedAt: 1,
      nextAttemptAt: 1,
    };
    const duplicateFile = join(root, 'duplicate.json');
    writeFileSync(duplicateFile, JSON.stringify({ schema: 1, entries: [validEntry, validEntry] }));
    assert.throws(
      () => new ExtensionApprovalAlarmOutbox({ file: duplicateFile }),
      isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
    );

    const badDocuments: unknown[] = [
      null,
      [],
      { schema: 2, entries: [] },
      { schema: 1, entries: 'all' },
    ];
    for (const document of badDocuments) {
      const badFile = join(root, `document-${badDocuments.indexOf(document)}.json`);
      writeFileSync(badFile, JSON.stringify(document));
      assert.throws(
        () => new ExtensionApprovalAlarmOutbox({ file: badFile }),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
      );
    }
    const invalidJson = join(root, 'invalid.json');
    writeFileSync(invalidJson, '{not json');
    assert.throws(
      () => new ExtensionApprovalAlarmOutbox({ file: invalidJson }),
      isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
    );

    const directory = join(root, 'directory');
    mkdirSync(directory);
    assert.throws(
      () => new ExtensionApprovalAlarmOutbox({ file: directory }),
      isCode('E_EXTENSION_APPROVAL_STORE_FAILED'),
    );

    const blockedParent = join(root, 'blocked');
    const blockedFile = join(blockedParent, 'outbox.json');
    const blocked = new ExtensionApprovalAlarmOutbox({ file: blockedFile });
    writeFileSync(blockedParent, 'not a directory');
    assert.throws(
      () => blocked.enqueue({ approvalId: 'z', kind: 'near-due', deadlineAt: 9 }),
      isCode('E_EXTENSION_APPROVAL_STORE_FAILED'),
    );

    const unwritableFile = join(root, 'unwritable', 'outbox.json');
    const unwritable = new ExtensionApprovalAlarmOutbox({ file: unwritableFile });
    mkdirSync(`${unwritableFile}.tmp`, { recursive: true });
    assert.throws(
      () => unwritable.enqueue({ approvalId: 'z', kind: 'near-due', deadlineAt: 9 }),
      isCode('E_EXTENSION_APPROVAL_STORE_FAILED'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm stream validates events, keeps a bounded replay window and isolates subscribers', () => {
  assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS, 256);
  assert.deepEqual(EXTENSION_APPROVAL_ALARM_EVENT_TYPES, [
    'alarm.enqueued',
    'alarm.delivered',
    'alarm.failed',
    'alarm.dead',
    'alarm.cancelled',
    'alarm.acknowledged',
    'alarm.snoozed',
  ]);

  for (const options of [null, [], 'x']) {
    assert.throws(
      () => new ExtensionApprovalAlarmStream(options as never),
      configError('extensionApprovalAlarmStream'),
    );
  }
  assert.throws(
    () => new ExtensionApprovalAlarmStream({ replay: true } as never),
    configError('extensionApprovalAlarmStream.replay'),
  );
  for (const maxEvents of [0, MAX_EXTENSION_APPROVAL_ALARM_STREAM_EVENTS + 1, 1.5, '2']) {
    assert.throws(
      () => new ExtensionApprovalAlarmStream({ maxEvents: maxEvents as never }),
      configError('extensionApprovalAlarmStream.maxEvents'),
    );
  }
  assert.throws(
    () => new ExtensionApprovalAlarmStream({ now: 7 as never }),
    configError('extensionApprovalAlarmStream.now'),
  );

  let clock = 500;
  const stream = new ExtensionApprovalAlarmStream({ maxEvents: 2, now: () => clock });
  assert.equal(stream.latestSeq, 0);
  assert.equal(stream.oldestSeq, null);
  assert.equal(stream.size, 0);
  assert.equal(stream.subscriberCount, 0);

  for (const input of [
    null,
    [],
    { type: 'alarm.bogus', approvalId: 'a', kind: 'near-due', deadlineAt: 1 },
    { type: 'alarm.delivered', approvalId: 'a', kind: 'late', deadlineAt: 1 },
    { type: 'alarm.delivered', approvalId: '', kind: 'near-due', deadlineAt: 1 },
    { type: 'alarm.delivered', approvalId: 5, kind: 'near-due', deadlineAt: 1 },
    { type: 'alarm.delivered', approvalId: 'a', kind: 'near-due', deadlineAt: -1 },
    { type: 'alarm.delivered', approvalId: 'a', kind: 'near-due', deadlineAt: 1.5 },
    { type: 'alarm.delivered', approvalId: 'a', kind: 'near-due', deadlineAt: 1, at: -1 },
    { type: 'alarm.delivered', approvalId: 'a', kind: 'near-due', deadlineAt: 1, attempts: -1 },
    { type: 'alarm.delivered', approvalId: 'a', kind: 'near-due', deadlineAt: 1, retryAt: 1.5 },
    { type: 'alarm.delivered', approvalId: 'a', kind: 'near-due', deadlineAt: 1, snoozedUntil: '1' },
    { type: 'alarm.delivered', approvalId: 'a', kind: 'near-due', deadlineAt: 1, actor: '' },
    { type: 'alarm.delivered', approvalId: 'a', kind: 'near-due', deadlineAt: 1, actor: 4 },
  ]) {
    assert.throws(() => stream.publish(input as never), isCode('E_VALIDATION_FAILED'));
  }

  const received: number[] = [];
  const alsoReceived: number[] = [];
  const unsubscribe = stream.subscribe((event) => {
    received.push(event.seq);
  });
  stream.subscribe(() => {
    throw new Error('broken subscriber');
  });
  stream.subscribe((event) => {
    alsoReceived.push(event.seq);
  });
  assert.equal(stream.subscriberCount, 3);

  const explicit = stream.publish({
    type: 'alarm.enqueued',
    approvalId: 'a',
    kind: 'near-due',
    deadlineAt: 2_000,
    at: 777,
  });
  assert.deepEqual(explicit, {
    seq: 1,
    type: 'alarm.enqueued',
    at: 777,
    approvalId: 'a',
    kind: 'near-due',
    deadlineAt: 2_000,
  });
  assert.equal(Object.isFrozen(explicit), true);
  assert.equal('attempts' in explicit, false);

  clock = 600;
  const second = stream.publish({
    type: 'alarm.failed',
    approvalId: 'a',
    kind: 'near-due',
    deadlineAt: 2_000,
    attempts: 2,
  });
  assert.equal(second.at, 600);
  assert.equal(second.attempts, 2);
  assert.equal(second.seq, 2);

  const third = stream.publish({
    type: 'alarm.snoozed',
    approvalId: 'b',
    kind: 'expired',
    deadlineAt: 3_000,
    attempts: 1,
    retryAt: 650,
    snoozedUntil: 900,
    actor: 'ops',
  });
  assert.deepEqual(third, {
    seq: 3,
    type: 'alarm.snoozed',
    at: 600,
    approvalId: 'b',
    kind: 'expired',
    deadlineAt: 3_000,
    attempts: 1,
    retryAt: 650,
    snoozedUntil: 900,
    actor: 'ops',
  });
  assert.equal(stream.size, 2);
  assert.equal(stream.oldestSeq, 2);
  assert.equal(stream.latestSeq, 3);
  assert.deepEqual(stream.replay().map((event) => event.seq), [2, 3]);
  assert.deepEqual(stream.replay(2).map((event) => event.seq), [3]);
  assert.deepEqual(stream.replay(3), []);
  assert.throws(() => stream.replay(-1), isCode('E_VALIDATION_FAILED'));
  assert.throws(() => stream.replay(1.5), isCode('E_VALIDATION_FAILED'));
  assert.deepEqual(received, [1, 2, 3]);
  assert.deepEqual(alsoReceived, [1, 2, 3]);

  unsubscribe();
  assert.equal(stream.subscriberCount, 2);
  stream.publish({
    type: 'alarm.acknowledged',
    approvalId: 'b',
    kind: 'expired',
    deadlineAt: 3_000,
  });
  assert.deepEqual(received, [1, 2, 3]);
  assert.deepEqual(alsoReceived, [1, 2, 3, 4]);
  assert.equal(stream.size, 2);
  assert.equal(stream.oldestSeq, 3);
  assert.throws(() => stream.subscribe(null as never), configError('extensionApprovalAlarmStream.listener'));
});

test('alarm stream parses SSE query and resume markers with closed bounds', () => {
  assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_MAX_EVENTS, 100);
  assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_EXTENSION_APPROVAL_ALARM_STREAM_HEARTBEAT_MS, 15_000);

  const stream = new ExtensionApprovalAlarmStream();
  const defaults = parseExtensionApprovalAlarmStreamOptions(
    new URL('http://localhost/stream'),
    undefined,
    stream,
  );
  assert.deepEqual(defaults, {
    maxEvents: 100,
    timeoutMs: 30_000,
    heartbeatMs: 15_000,
    resumeFrom: 0,
  });
  assert.equal(Object.isFrozen(defaults), true);

  for (let index = 0; index < 2; index += 1) {
    stream.publish({
      type: 'alarm.enqueued',
      approvalId: `a${index}`,
      kind: 'near-due',
      deadlineAt: 1_000,
    });
  }
  const custom = parseExtensionApprovalAlarmStreamOptions(
    new URL('http://localhost/stream?maxEvents=5&timeoutMs=10&heartbeatMs=50'),
    undefined,
    stream,
  );
  assert.deepEqual(custom, { maxEvents: 5, timeoutMs: 10, heartbeatMs: 50, resumeFrom: 2 });
  assert.equal(
    parseExtensionApprovalAlarmStreamOptions(
      new URL('http://localhost/stream'),
      '0',
      stream,
    ).resumeFrom,
    0,
  );
  assert.equal(
    parseExtensionApprovalAlarmStreamOptions(
      new URL('http://localhost/stream'),
      '1',
      stream,
    ).resumeFrom,
    1,
  );
  assert.equal(
    parseExtensionApprovalAlarmStreamOptions(
      new URL('http://localhost/stream'),
      '2',
      stream,
    ).resumeFrom,
    2,
  );

  for (const query of [
    'maxEvents=0',
    'maxEvents=1001',
    'maxEvents=1.5',
    'maxEvents=abc',
    'timeoutMs=0',
    'timeoutMs=120001',
    'timeoutMs=soon',
    'heartbeatMs=49',
    'heartbeatMs=60001',
    'heartbeatMs=1.5',
  ]) {
    assert.throws(
      () =>
        parseExtensionApprovalAlarmStreamOptions(
          new URL(`http://localhost/stream?${query}`),
          undefined,
          stream,
        ),
      isCode('E_VALIDATION_FAILED'),
    );
  }
  for (const marker of ['abc', '-1', '1.5', '3', '999', '999999999999999999999999']) {
    assert.throws(
      () =>
        parseExtensionApprovalAlarmStreamOptions(
          new URL('http://localhost/stream'),
          marker,
          stream,
        ),
      isCode('E_RESUME_UNAVAILABLE'),
    );
  }

  const empty = new ExtensionApprovalAlarmStream();
  assert.equal(
    parseExtensionApprovalAlarmStreamOptions(
      new URL('http://localhost/stream'),
      '0',
      empty,
    ).resumeFrom,
    0,
  );
  assert.throws(
    () =>
      parseExtensionApprovalAlarmStreamOptions(
        new URL('http://localhost/stream'),
        '1',
        empty,
      ),
    isCode('E_RESUME_UNAVAILABLE'),
  );
});

test('alarm stream pipe emits replay and live frames, honours limits and detaches on close', async () => {
  const stream = new ExtensionApprovalAlarmStream({ now: () => 5 });
  stream.publish({ type: 'alarm.enqueued', approvalId: 'a', kind: 'near-due', deadlineAt: 10 });
  const writes: string[] = [];
  let ended = 0;
  const closeHandlers: Array<() => void> = [];
  let status = 0;
  let headers: Record<string, string> = {};
  const fake = {
    writeHead(code: number, value: Record<string, string>): void {
      status = code;
      headers = value;
    },
    write(chunk: string): void {
      writes.push(chunk);
    },
    end(): void {
      ended += 1;
    },
    on(event: 'close', listener: () => void): void {
      if (event === 'close') closeHandlers.push(listener);
    },
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    stream,
    { maxEvents: 1, timeoutMs: 1_000, heartbeatMs: 10_000, resumeFrom: 0 },
    fake,
  );
  assert.equal(status, 200);
  assert.equal(headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-accel-buffering'], 'no');
  assert.equal(writes.length, 2);
  assert.match(writes[0]!, /^id: 1\nevent: alarm\ndata: /);
  assert.equal(writes[1], 'event: closed\ndata: {"reason":"max_events"}\n\n');
  assert.equal(ended, 1);
  assert.equal(stream.subscriberCount, 0);
  assert.equal(closeHandlers.length, 1);
  closeHandlers[0]!();
  assert.equal(ended, 1);

  const closedMidWrite = new ExtensionApprovalAlarmStream({ now: () => 5 });
  closedMidWrite.publish({ type: 'alarm.enqueued', approvalId: 'a', kind: 'near-due', deadlineAt: 10 });
  closedMidWrite.publish({ type: 'alarm.delivered', approvalId: 'a', kind: 'near-due', deadlineAt: 10 });
  const writes2: string[] = [];
  let ended2 = 0;
  const closeHandlers2: Array<() => void> = [];
  const fake2 = {
    writeHead(): void {},
    write(chunk: string): void {
      writes2.push(chunk);
      for (const handler of closeHandlers2) handler();
    },
    end(): void {
      ended2 += 1;
    },
    on(event: 'close', listener: () => void): void {
      if (event === 'close') closeHandlers2.push(listener);
    },
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    closedMidWrite,
    { maxEvents: 10, timeoutMs: 1_000, heartbeatMs: 10_000, resumeFrom: 0 },
    fake2,
  );
  assert.equal(writes2.length, 1);
  assert.equal(ended2, 0);
  assert.equal(closedMidWrite.subscriberCount, 0);

  const snapshotClosed = new ExtensionApprovalAlarmStream({ now: () => 5 });
  const snapshotCloseHandlers: Array<() => void> = [];
  snapshotClosed.subscribe(() => {
    for (const handler of snapshotCloseHandlers) handler();
  });
  const writes3: string[] = [];
  let ended3 = 0;
  const fake3 = {
    writeHead(): void {},
    write(chunk: string): void {
      writes3.push(chunk);
    },
    end(): void {
      ended3 += 1;
    },
    on(event: 'close', listener: () => void): void {
      if (event === 'close') snapshotCloseHandlers.push(listener);
    },
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    snapshotClosed,
    { maxEvents: 10, timeoutMs: 1_000, heartbeatMs: 10_000, resumeFrom: 0 },
    fake3,
  );
  snapshotClosed.publish({
    type: 'alarm.enqueued',
    approvalId: 'a',
    kind: 'near-due',
    deadlineAt: 10,
  });
  assert.equal(writes3.length, 0);
  assert.equal(ended3, 0);
  assert.equal(snapshotClosed.subscriberCount, 1);

  const liveStream = new ExtensionApprovalAlarmStream();
  const server = createServer((_req, res) => {
    pipeExtensionApprovalAlarmStream(
      liveStream,
      {
        maxEvents: 10,
        timeoutMs: 5_000,
        heartbeatMs: 1_000,
        resumeFrom: liveStream.latestSeq,
      },
      res,
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  try {
    const address = server.address();
    assert.ok(typeof address === 'object' && address !== null);
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/stream`, {
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.equal(liveStream.subscriberCount, 1);
    controller.abort();
    try {
      await response.body?.cancel();
    } catch {
      // The aborted body cannot be cancelled cleanly.
    }
    let subscribers = liveStream.subscriberCount;
    for (let attempt = 0; attempt < 50 && subscribers !== 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      subscribers = liveStream.subscriberCount;
    }
    assert.equal(subscribers, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

test('alarm notifier persists queued alarms in the outbox and delivers retries across restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-notifier-outbox-'));
  try {
    const ledgerFile = join(root, 'approvals.json');
    const outboxFile = join(root, EXTENSION_APPROVAL_ALARM_OUTBOX_FILE);
    let clock = 10_000;
    const ledger = new ExtensionApprovalLedger({ file: ledgerFile, ttlMs: 10_000, now: () => clock });
    openRecord(ledger, 'a1');
    const outbox = new ExtensionApprovalAlarmOutbox({ file: outboxFile, now: () => clock });
    const stream = new ExtensionApprovalAlarmStream({ now: () => clock });
    const calls: string[] = [];
    let fail = true;
    const gate = allowGate((_request, alarm) => {
      calls.push(`${alarm.approvalId}:${alarm.kind}:${alarm.emittedAt}`);
      if (fail) throw new Error('gate down');
    });
    const notifier = new ExtensionApprovalAlarmNotifier({
      ledger,
      gate,
      outbox,
      stream,
      nearDueMs: 10_000,
      maxAttempts: 2,
      backoffMs: 100,
      now: () => clock,
    });

    assert.equal(await notifier.alarmDueNow(), 0);
    assert.deepEqual(calls, ['a1:near-due:10000']);
    const entry = outbox.get('a1:near-due:20000');
    assert.deepEqual(entry, {
      id: 'a1:near-due:20000',
      approvalId: 'a1',
      kind: 'near-due',
      deadlineAt: 20_000,
      state: 'queued',
      attempts: 1,
      enqueuedAt: 10_000,
      nextAttemptAt: 10_100,
      lastAttemptAt: 10_000,
    });
    assert.deepEqual(ledger.get('a1')?.nearDueAlarmRetry, {
      deadlineAt: 20_000,
      attempts: 1,
      retryAt: 10_100,
    });
    assert.deepEqual(
      stream.replay().map((event) => ({
        type: event.type,
        at: event.at,
        attempts: event.attempts,
        retryAt: event.retryAt,
      })),
      [
        { type: 'alarm.enqueued', at: 10_000, attempts: undefined, retryAt: undefined },
        { type: 'alarm.failed', at: 10_000, attempts: 1, retryAt: 10_100 },
      ],
    );

    assert.equal(await notifier.alarmDueNow(), 0);
    assert.equal(calls.length, 1);

    clock = 10_100;
    fail = false;
    const restartedLedger = new ExtensionApprovalLedger({
      file: ledgerFile,
      ttlMs: 10_000,
      now: () => clock,
    });
    const restartedOutbox = new ExtensionApprovalAlarmOutbox({ file: outboxFile, now: () => clock });
    const restartedStream = new ExtensionApprovalAlarmStream({ now: () => clock });
    const restartedNotifier = new ExtensionApprovalAlarmNotifier({
      ledger: restartedLedger,
      gate,
      outbox: restartedOutbox,
      stream: restartedStream,
      nearDueMs: 10_000,
      maxAttempts: 2,
      backoffMs: 100,
      now: () => clock,
    });
    assert.equal(await restartedNotifier.alarmDueNow(), 1);
    assert.equal(calls.length, 2);
    assert.equal(restartedOutbox.get('a1:near-due:20000')?.state, 'delivered');
    assert.equal(restartedOutbox.get('a1:near-due:20000')?.settledAt, 10_100);
    assert.equal(restartedLedger.get('a1')?.nearDueAlarmDeadlineAt, 20_000);
    assert.deepEqual(
      restartedStream.replay().map((event) => ({ type: event.type, at: event.at })),
      [{ type: 'alarm.delivered', at: 10_100 }],
    );
    assert.equal(await restartedNotifier.alarmDueNow(), 0);
    assert.equal(calls.length, 2);
    const persisted = new ExtensionApprovalAlarmOutbox({ file: outboxFile });
    assert.equal(persisted.get('a1:near-due:20000')?.state, 'delivered');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm notifier dead-letters exhausted windows in the outbox and emits one terminal event', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-notifier-dead-'));
  try {
    let clock = 10_000;
    const ledger = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => clock });
    openRecord(ledger, 'fail1');
    const outbox = new ExtensionApprovalAlarmOutbox({ now: () => clock });
    const stream = new ExtensionApprovalAlarmStream({ now: () => clock });
    const gate = allowGate(() => {
      throw new Error('gate down');
    });
    const notifier = new ExtensionApprovalAlarmNotifier({
      ledger,
      gate,
      outbox,
      stream,
      nearDueMs: 10_000,
      maxAttempts: 1,
      backoffMs: 100,
      now: () => clock,
    });
    assert.equal(await notifier.alarmDueNow(), 0);
    const entry = outbox.get('fail1:near-due:20000');
    assert.equal(entry?.state, 'dead');
    assert.equal(entry?.attempts, 1);
    assert.equal(entry?.settledAt, 10_000);
    assert.deepEqual(
      stream.replay().map((event) => ({ type: event.type, attempts: event.attempts })),
      [
        { type: 'alarm.enqueued', attempts: undefined },
        { type: 'alarm.dead', attempts: 1 },
      ],
    );
    clock = 10_500;
    assert.equal(await notifier.alarmDueNow(), 0);
    assert.equal(stream.latestSeq, 2);

    openRecord(ledger, 'spent');
    ledger.markAlarmFailed('spent', 'near-due', 20_000, 10_500);
    ledger.markAlarmFailed('spent', 'near-due', 20_000, 10_600);
    outbox.enqueue({ approvalId: 'spent', kind: 'near-due', deadlineAt: 20_000 });
    let budgetCalls = 0;
    const budgetNotifier = new ExtensionApprovalAlarmNotifier({
      ledger,
      gate: allowGate(() => {
        budgetCalls += 1;
      }),
      outbox,
      stream,
      nearDueMs: 10_000,
      maxAttempts: 2,
      backoffMs: 100,
      now: () => clock,
    });
    assert.equal(await budgetNotifier.alarmDueNow(), 0);
    assert.equal(budgetCalls, 0);
    assert.equal(outbox.get('spent:near-due:20000')?.state, 'dead');
    assert.equal(outbox.get('spent:near-due:20000')?.attempts, 2);
    const last = stream.replay().at(-1);
    assert.equal(last?.type, 'alarm.dead');
    assert.equal(last?.attempts, 2);
    assert.equal(await budgetNotifier.alarmDueNow(), 0);
    assert.equal(stream.replay().filter((event) => event.approvalId === 'spent').length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm notifier cancels stale outbox work and settles pre-marked deliveries', async () => {
  let clock = 10_000;
  const ledger = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => clock });
  const outbox = new ExtensionApprovalAlarmOutbox({ now: () => clock });
  const stream = new ExtensionApprovalAlarmStream({ now: () => clock });
  const calls: string[] = [];
  let mode: 'ok' | 'decide' | 'decide-fail' = 'ok';
  const gate = allowGate((_request, alarm) => {
    calls.push(alarm.approvalId);
    if (mode === 'decide') {
      ledger.decide(alarm.approvalId, { state: 'approved', decidedAt: clock });
    } else if (mode === 'decide-fail') {
      ledger.decide(alarm.approvalId, { state: 'approved', decidedAt: clock });
      throw new Error('decided mid-flight');
    }
  });
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate,
    outbox,
    stream,
    nearDueMs: 10_000,
    now: () => clock,
  });

  outbox.enqueue({ approvalId: 'ghost', kind: 'expired', deadlineAt: 1 });
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(outbox.get('ghost:expired:1')?.state, 'cancelled');
  assert.equal(stream.replay().at(-1)?.type, 'alarm.cancelled');

  openRecord(ledger, 'moved');
  ledger.decide('moved', { state: 'approved', decidedAt: 10_000 });
  outbox.enqueue({ approvalId: 'moved', kind: 'near-due', deadlineAt: 25_000 });
  outbox.enqueue({ approvalId: 'moved', kind: 'expired', deadlineAt: 20_000 });
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(outbox.get('moved:near-due:25000')?.state, 'cancelled');
  assert.equal(outbox.get('moved:expired:20000')?.state, 'cancelled');

  openRecord(ledger, 'disabled');
  outbox.enqueue({ approvalId: 'disabled', kind: 'near-due', deadlineAt: 20_000 });
  const disabledNotifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate,
    outbox,
    stream,
    nearDue: false,
    expired: true,
    nearDueMs: 10_000,
    now: () => clock,
  });
  assert.equal(await disabledNotifier.alarmDueNow(), 0);
  assert.equal(outbox.get('disabled:near-due:20000')?.state, 'cancelled');
  assert.equal(calls.includes('disabled'), false);

  openRecord(ledger, 'premarked');
  ledger.markAlarmed('premarked', 'near-due', 20_000);
  outbox.enqueue({ approvalId: 'premarked', kind: 'near-due', deadlineAt: 20_000 });
  const before = stream.latestSeq;
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(calls.includes('premarked'), false);
  const premarkedEntry = outbox.get('premarked:near-due:20000');
  assert.equal(premarkedEntry?.state, 'delivered');
  assert.equal(premarkedEntry?.settledAt, 10_000);
  assert.equal(stream.latestSeq, before);

  openRecord(ledger, 'stale-ok');
  outbox.enqueue({ approvalId: 'stale-ok', kind: 'near-due', deadlineAt: 20_000 });
  mode = 'decide';
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(outbox.get('stale-ok:near-due:20000')?.state, 'cancelled');
  assert.equal(stream.replay().at(-1)?.type, 'alarm.cancelled');
  assert.equal(stream.replay().at(-1)?.approvalId, 'stale-ok');

  openRecord(ledger, 'stale-fail');
  outbox.enqueue({ approvalId: 'stale-fail', kind: 'near-due', deadlineAt: 20_000 });
  mode = 'decide-fail';
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(outbox.get('stale-fail:near-due:20000')?.state, 'cancelled');
  assert.equal(stream.replay().at(-1)?.approvalId, 'stale-fail');
});

test('alarm notifier skips snoozed and future-retry entries before delivering', async () => {
  let clock = 10_000;
  const ledger = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => clock });
  const outbox = new ExtensionApprovalAlarmOutbox({ now: () => clock });
  const stream = new ExtensionApprovalAlarmStream({ now: () => clock });
  const calls: string[] = [];
  const gate = allowGate((_request, alarm) => {
    calls.push(alarm.approvalId);
  });
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate,
    outbox,
    stream,
    nearDueMs: 10_000,
    maxAttempts: 3,
    backoffMs: 100,
    now: () => clock,
  });

  openRecord(ledger, 'snoozed');
  outbox.enqueue({ approvalId: 'snoozed', kind: 'near-due', deadlineAt: 20_000 });
  ledger.snoozeAlarm('snoozed', 'near-due', 20_000, 500);
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(calls.length, 0);
  assert.equal(outbox.get('snoozed:near-due:20000')?.state, 'queued');
  assert.equal(stream.latestSeq, 0);
  clock = 10_500;
  assert.equal(await notifier.alarmDueNow(), 1);
  assert.deepEqual(calls, ['snoozed']);
  assert.equal(outbox.get('snoozed:near-due:20000')?.state, 'delivered');
  assert.equal(stream.replay().at(-1)?.type, 'alarm.delivered');

  clock = 11_000;
  openRecord(ledger, 'waiting', 11_000);
  ledger.markAlarmFailed('waiting', 'near-due', 21_000, 12_000);
  outbox.enqueue({ approvalId: 'waiting', kind: 'near-due', deadlineAt: 21_000 });
  const before = stream.latestSeq;
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(calls.length, 1);
  assert.equal(outbox.get('waiting:near-due:21000')?.state, 'queued');
  assert.equal(stream.latestSeq, before);
  clock = 12_000;
  assert.equal(await notifier.alarmDueNow(), 1);
  assert.deepEqual(calls, ['snoozed', 'waiting']);
  assert.equal(outbox.get('waiting:near-due:21000')?.state, 'delivered');
});

test('alarm notifier tolerates concurrent outbox settlement failures', async () => {
  let clock = 10_000;
  const make = (): {
    ledger: ExtensionApprovalLedger;
    outbox: ExtensionApprovalAlarmOutbox;
    stream: ExtensionApprovalAlarmStream;
  } => {
    const ledger = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => clock });
    const outbox = new ExtensionApprovalAlarmOutbox({ now: () => clock });
    const stream = new ExtensionApprovalAlarmStream({ now: () => clock });
    return { ledger, outbox, stream };
  };
  const overwrite = (target: object, key: string, value: unknown): void => {
    (target as Record<string, unknown>)[key] = value;
  };

  const deliveredCase = make();
  openRecord(deliveredCase.ledger, 'd1');
  deliveredCase.outbox.enqueue({ approvalId: 'd1', kind: 'near-due', deadlineAt: 20_000 });
  overwrite(deliveredCase.outbox, 'markDelivered', () => {
    throw new Error('race');
  });
  const deliveredNotifier = new ExtensionApprovalAlarmNotifier({
    ledger: deliveredCase.ledger,
    gate: allowGate(() => {}),
    outbox: deliveredCase.outbox,
    stream: deliveredCase.stream,
    nearDueMs: 10_000,
    now: () => clock,
  });
  assert.equal(await deliveredNotifier.alarmDueNow(), 1);
  assert.equal(deliveredCase.outbox.get('d1:near-due:20000')?.state, 'queued');
  assert.equal(deliveredCase.stream.replay().at(-1)?.type, 'alarm.delivered');

  const retryCase = make();
  openRecord(retryCase.ledger, 'r1');
  retryCase.outbox.enqueue({ approvalId: 'r1', kind: 'near-due', deadlineAt: 20_000 });
  overwrite(retryCase.outbox, 'markRetry', () => {
    throw new Error('race');
  });
  const retryNotifier = new ExtensionApprovalAlarmNotifier({
    ledger: retryCase.ledger,
    gate: allowGate(() => {
      throw new Error('down');
    }),
    outbox: retryCase.outbox,
    stream: retryCase.stream,
    nearDueMs: 10_000,
    maxAttempts: 3,
    backoffMs: 100,
    now: () => clock,
  });
  assert.equal(await retryNotifier.alarmDueNow(), 0);
  assert.equal(retryCase.outbox.get('r1:near-due:20000')?.state, 'queued');
  assert.equal(retryCase.stream.replay().at(-1)?.type, 'alarm.failed');

  const deadCase = make();
  openRecord(deadCase.ledger, 'x1');
  deadCase.outbox.enqueue({ approvalId: 'x1', kind: 'near-due', deadlineAt: 20_000 });
  overwrite(deadCase.outbox, 'markDead', () => {
    throw new Error('race');
  });
  const deadNotifier = new ExtensionApprovalAlarmNotifier({
    ledger: deadCase.ledger,
    gate: allowGate(() => {
      throw new Error('down');
    }),
    outbox: deadCase.outbox,
    stream: deadCase.stream,
    nearDueMs: 10_000,
    maxAttempts: 1,
    backoffMs: 100,
    now: () => clock,
  });
  assert.equal(await deadNotifier.alarmDueNow(), 0);
  assert.equal(deadCase.outbox.get('x1:near-due:20000')?.state, 'queued');
  assert.equal(deadCase.stream.replay().at(-1)?.type, 'alarm.dead');

  const cancelCase = make();
  cancelCase.outbox.enqueue({ approvalId: 'ghost', kind: 'near-due', deadlineAt: 20_000 });
  overwrite(cancelCase.outbox, 'markCancelled', () => {
    throw new Error('race');
  });
  const cancelNotifier = new ExtensionApprovalAlarmNotifier({
    ledger: cancelCase.ledger,
    gate: allowGate(() => {}),
    outbox: cancelCase.outbox,
    stream: cancelCase.stream,
    nearDueMs: 10_000,
    now: () => clock,
  });
  assert.equal(await cancelNotifier.alarmDueNow(), 0);
  assert.equal(cancelCase.outbox.get('ghost:near-due:20000')?.state, 'queued');
  assert.equal(cancelCase.stream.latestSeq, 0);

  const budgetCase = make();
  openRecord(budgetCase.ledger, 'b1');
  budgetCase.ledger.markAlarmFailed('b1', 'near-due', 20_000, 10_500);
  budgetCase.ledger.markAlarmFailed('b1', 'near-due', 20_000, 10_500);
  budgetCase.outbox.enqueue({ approvalId: 'b1', kind: 'near-due', deadlineAt: 20_000 });
  overwrite(budgetCase.outbox, 'markDead', () => {
    throw new Error('race');
  });
  const budgetNotifier = new ExtensionApprovalAlarmNotifier({
    ledger: budgetCase.ledger,
    gate: allowGate(() => {}),
    outbox: budgetCase.outbox,
    stream: budgetCase.stream,
    nearDueMs: 10_000,
    maxAttempts: 2,
    now: () => clock,
  });
  assert.equal(await budgetNotifier.alarmDueNow(), 0);
  assert.equal(budgetCase.outbox.get('b1:near-due:20000')?.state, 'queued');
  assert.equal(budgetCase.stream.latestSeq, 0);
});

test('alarm notifier emits direct-mode events and treats decided windows as stale', async () => {
  let clock = 10_000;
  const ledger = new ExtensionApprovalLedger({ ttlMs: 10_000, now: () => clock });
  const stream = new ExtensionApprovalAlarmStream({ now: () => clock });
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: allowGate(() => {}),
        outbox: {} as never,
      }),
    configError('extensionApprovalAlarm.outbox'),
  );
  assert.throws(
    () =>
      new ExtensionApprovalAlarmNotifier({
        ledger,
        gate: allowGate(() => {}),
        stream: {} as never,
      }),
    configError('extensionApprovalAlarm.stream'),
  );

  openRecord(ledger, 'a1');
  openRecord(ledger, 'a2');
  let mode: 'fail' | 'ok' | 'decide' | 'decide-fail' = 'fail';
  const calls: string[] = [];
  const gate = allowGate((_request, alarm) => {
    calls.push(alarm.approvalId);
    if (mode === 'fail') throw new Error('down');
    if (mode === 'decide') {
      ledger.decide(alarm.approvalId, { state: 'approved', decidedAt: clock });
    } else if (mode === 'decide-fail') {
      ledger.decide(alarm.approvalId, { state: 'approved', decidedAt: clock });
      throw new Error('gone');
    }
  });
  const notifier = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate,
    stream,
    nearDueMs: 10_000,
    maxAttempts: 2,
    backoffMs: 100,
    now: () => clock,
  });
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.deepEqual(
    stream.replay().map((event) => ({
      type: event.type,
      approvalId: event.approvalId,
      attempts: event.attempts,
      retryAt: event.retryAt,
    })),
    [
      { type: 'alarm.failed', approvalId: 'a1', attempts: 1, retryAt: 10_100 },
      { type: 'alarm.failed', approvalId: 'a2', attempts: 1, retryAt: 10_100 },
    ],
  );
  clock = 10_100;
  mode = 'ok';
  assert.equal(await notifier.alarmDueNow(), 2);
  assert.equal(calls.length, 4);
  assert.deepEqual(
    stream.replay().slice(-2).map((event) => ({ type: event.type, at: event.at })),
    [
      { type: 'alarm.delivered', at: 10_100 },
      { type: 'alarm.delivered', at: 10_100 },
    ],
  );

  openRecord(ledger, 'a3');
  mode = 'decide';
  const beforeStale = stream.latestSeq;
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(ledger.get('a3')?.state, 'approved');
  assert.equal(stream.latestSeq, beforeStale);

  openRecord(ledger, 'a4');
  mode = 'decide-fail';
  assert.equal(await notifier.alarmDueNow(), 0);
  assert.equal(ledger.get('a4')?.state, 'approved');
  assert.equal(stream.latestSeq, beforeStale);

  openRecord(ledger, 'a5');
  mode = 'fail';
  const singleAttempt = new ExtensionApprovalAlarmNotifier({
    ledger,
    gate,
    stream,
    nearDueMs: 10_000,
    maxAttempts: 1,
    backoffMs: 100,
    now: () => clock,
  });
  assert.equal(await singleAttempt.alarmDueNow(), 0);
  const last = stream.replay().at(-1);
  assert.equal(last?.type, 'alarm.dead');
  assert.equal(last?.approvalId, 'a5');
  assert.equal(last?.attempts, 1);
});

test('lifecycle surface exposes durable alarm outbox and publishes ack and snooze events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-surface-outbox-'));
  try {
    const alarmCalls: string[] = [];
    const surface = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-alarm-outbox',
        rootDirectory: join(root, 'root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: {
            authorize: () => ({ decision: 'pending' }),
            alarm: (_request, alarm) => {
              alarmCalls.push(`${alarm.approvalId}:${alarm.kind}`);
            },
          },
          ttlMs: 300_000,
          nearDueMs: 600_000,
          alarms: { intervalMs: 3_600_000, backoffMs: 0 },
        },
      },
      join(root, 'default'),
      {
        approvalFile: join(root, 'approvals.json'),
        approvalAlarmOutboxFile: join(root, 'outbox.json'),
      },
    );
    try {
      assert.deepEqual(surface.approvalAlarmOutbox(), {
        entries: [],
        stats: { queued: 0, delivered: 0, dead: 0, cancelled: 0 },
      });
      const ai = await surface.install('ai', { version: '1.0.0' }, 'alice');
      if (ai.status !== 'pending') assert.fail('expected pending approval');
      const monitor = await surface.install('monitor', { version: '2.0.0' }, 'alice');
      if (monitor.status !== 'pending') assert.fail('expected pending approval');

      const snoozed = surface.snoozeApprovalAlarm(
        monitor.approval.id,
        'near-due',
        monitor.approval.deadlineAt,
        60_000,
        'sre',
      );
      assert.equal(snoozed.nearDueAlarmSnooze?.snoozedBy, 'sre');
      const replaced = surface.snoozeApprovalAlarm(
        monitor.approval.id,
        'near-due',
        monitor.approval.deadlineAt,
        60_000,
      );
      assert.equal(replaced.nearDueAlarmSnooze?.snoozedBy, undefined);

      assert.equal(await surface.deliverApprovalAlarms(), 1);
      assert.deepEqual(alarmCalls, [`${ai.approval.id}:near-due`]);
      const snapshot = surface.approvalAlarmOutbox();
      assert.equal(snapshot.entries.length, 1);
      assert.equal(snapshot.entries[0]?.id, `${ai.approval.id}:near-due:${ai.approval.deadlineAt}`);
      assert.equal(snapshot.entries[0]?.state, 'delivered');
      assert.deepEqual(snapshot.stats, { queued: 0, delivered: 1, dead: 0, cancelled: 0 });
      assert.equal(Object.isFrozen(snapshot.entries), true);

      surface.acknowledgeApprovalAlarm(
        ai.approval.id,
        'near-due',
        ai.approval.deadlineAt,
        'ops',
      );
      const aws = await surface.install('aws', { version: '3.0.0' }, 'alice');
      if (aws.status !== 'pending') assert.fail('expected pending approval');
      assert.equal(await surface.deliverApprovalAlarms(), 1);
      surface.acknowledgeApprovalAlarm(aws.approval.id, 'near-due', aws.approval.deadlineAt);

      const events = surface.approvalAlarmStream().replay();
      assert.deepEqual(
        events.map((event) => ({ type: event.type, approvalId: event.approvalId })),
        [
          { type: 'alarm.snoozed', approvalId: monitor.approval.id },
          { type: 'alarm.snoozed', approvalId: monitor.approval.id },
          { type: 'alarm.enqueued', approvalId: ai.approval.id },
          { type: 'alarm.delivered', approvalId: ai.approval.id },
          { type: 'alarm.acknowledged', approvalId: ai.approval.id },
          { type: 'alarm.enqueued', approvalId: aws.approval.id },
          { type: 'alarm.delivered', approvalId: aws.approval.id },
          { type: 'alarm.acknowledged', approvalId: aws.approval.id },
        ],
      );
      assert.equal(events[0]?.actor, 'sre');
      assert.equal(events[0]?.snoozedUntil, snoozed.nearDueAlarmSnooze?.snoozedUntil);
      assert.equal('actor' in (events[1] ?? {}), false);
      assert.equal(events[4]?.actor, 'ops');
      assert.equal('actor' in (events[7] ?? {}), false);
      assert.equal(surface.approvalAlarmOutbox().stats.delivered, 2);
    } finally {
      surface.close();
    }

    const reloaded = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-alarm-outbox',
        rootDirectory: join(root, 'root-2'),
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
      join(root, 'default-2'),
      {
        approvalFile: join(root, 'approvals.json'),
        approvalAlarmOutboxFile: join(root, 'outbox.json'),
      },
    );
    try {
      const persisted = reloaded.approvalAlarmOutbox();
      assert.equal(persisted.stats.delivered, 2);
      assert.equal(reloaded.approvalAlarmStream().latestSeq, 0);
    } finally {
      reloaded.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle surface publishes expired alarm events, reports empty outbox and rejects bad outbox files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-surface-expired-'));
  try {
    assert.throws(
      () =>
        new ExtensionLifecycleSurface(
          {
            nodeId: 'node-bad-outbox',
            rootDirectory: join(root, 'bad-root'),
            registries: [{ url: 'http://127.0.0.1:9' }],
          },
          join(root, 'bad-default'),
          { approvalAlarmOutboxFile: '' },
        ),
      configError('extensionApprovalAlarmOutbox.file'),
    );

    const plain = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-plain',
        rootDirectory: join(root, 'plain-root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: { authorize: () => ({ decision: 'pending' }) },
          ttlMs: 1_000,
          nearDueMs: 600_000,
        },
      },
      join(root, 'plain-default'),
    );
    try {
      assert.deepEqual(plain.approvalAlarmOutbox(), {
        entries: [],
        stats: { queued: 0, delivered: 0, dead: 0, cancelled: 0 },
      });
      assert.equal(await plain.deliverApprovalAlarms(), 0);
      const pending = await plain.install('ai', { version: '1.0.0' }, 'alice');
      if (pending.status !== 'pending') assert.fail('expected pending approval');
      plain.snoozeApprovalAlarm(pending.approval.id, 'near-due', pending.approval.deadlineAt, 50);
      assert.equal(plain.approvalAlarmStream().replay().at(-1)?.type, 'alarm.snoozed');
      assert.equal(await plain.deliverApprovalAlarms(), 0);
    } finally {
      plain.close();
    }

    const surface = new ExtensionLifecycleSurface(
      {
        nodeId: 'node-expired',
        rootDirectory: join(root, 'expired-root'),
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate: {
            authorize: () => ({ decision: 'pending' }),
            alarm: () => {},
          },
          ttlMs: 1_000,
          nearDueMs: 600_000,
          alarms: { intervalMs: 3_600_000, backoffMs: 0 },
        },
      },
      join(root, 'expired-default'),
    );
    try {
      const pending = await surface.install('monitor', { version: '1.0.0' }, 'alice');
      if (pending.status !== 'pending') assert.fail('expected pending approval');
      const deadlineAt = pending.approval.deadlineAt;
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, deadlineAt - Date.now() + 20)));
      const sweep = surface.sweepExpiredApprovals();
      assert.equal(sweep.swept, 1);
      const snoozed = surface.snoozeApprovalAlarm(
        pending.approval.id,
        'expired',
        deadlineAt,
        5,
        'sre',
      );
      assert.equal(snoozed.expiredAlarmSnooze?.snoozedBy, 'sre');
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(await surface.deliverApprovalAlarms(), 1);
      const acked = surface.acknowledgeApprovalAlarm(
        pending.approval.id,
        'expired',
        deadlineAt,
        'ops',
      );
      assert.equal(acked.expiredAlarmAck?.acknowledgedBy, 'ops');
      const events = surface.approvalAlarmStream().replay();
      assert.deepEqual(
        events.map((event) => event.type),
        ['alarm.snoozed', 'alarm.delivered', 'alarm.acknowledged'],
      );
      assert.equal(events[0]?.kind, 'expired');
      assert.equal(events[0]?.actor, 'sre');
      assert.equal(events[2]?.kind, 'expired');
      assert.equal(events[2]?.actor, 'ops');
      assert.deepEqual(surface.approvalAlarmOutbox(), {
        entries: [],
        stats: { queued: 0, delivered: 0, dead: 0, cancelled: 0 },
      });
    } finally {
      surface.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

interface JsonResult {
  readonly status: number;
  readonly json: Record<string, unknown> | null;
  readonly text: string;
  readonly headers: Headers;
}

async function callJson(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<JsonResult> {
  const requestHeaders: Record<string, string> = { ...headers };
  const init: RequestInit = { method, headers: requestHeaders };
  if (body !== undefined) {
    requestHeaders['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: response.status, json, text, headers: response.headers };
}

function resultsOf(result: JsonResult, status = 200): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.ok(result.json !== null);
  const results = result.json['results'];
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

interface SseBlock {
  readonly id: string | null;
  readonly event: string | null;
  readonly data: string | null;
  readonly comment: string | null;
}

function parseSseBlock(raw: string): SseBlock {
  let id: string | null = null;
  let event: string | null = null;
  let data: string | null = null;
  let comment: string | null = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) comment = line.slice(1).trim();
    else if (line.startsWith('id: ')) id = line.slice(4);
    else if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) data = line.slice(6);
  }
  return { id, event, data, comment };
}

async function readSse(response: Response): Promise<SseBlock[]> {
  if (response.status !== 200) {
    throw new Error(`stream answered ${response.status}: ${await response.text()}`);
  }
  assert.ok(response.body !== null);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames: SseBlock[] = [];
  let buffer = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (raw.length > 0) frames.push(parseSseBlock(raw));
      index = buffer.indexOf('\n\n');
    }
  }
  return frames;
}

test('alarm SSE control route streams live alarms, replays by Last-Event-ID and exposes the outbox', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-stream-http-'));
  const alarmCalls: string[] = [];
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
    alarm: (_request, alarm) => {
      alarmCalls.push(`${alarm.kind}:${alarm.deadlineAt}`);
    },
  };
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-alarm-stream',
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate,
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
    const initial = resultsOf(
      await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/outbox'),
    );
    assert.deepEqual(initial, {
      entries: [],
      stats: { queued: 0, delivered: 0, dead: 0, cancelled: 0 },
    });

    const pending = await callJson(base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    const approval = resultsOf(pending, 202)['approval'] as Record<string, unknown>;
    const approvalId = String(approval['id']);
    const deadlineAt = approval['deadlineAt'] as number;

    const liveResponse = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/stream?maxEvents=2&timeoutMs=5000&heartbeatMs=1000`,
    );
    assert.equal(liveResponse.status, 200);
    assert.ok(
      (liveResponse.headers.get('content-type') ?? '').startsWith('text/event-stream'),
    );
    assert.equal(liveResponse.headers.get('cache-control'), 'no-store');
    assert.equal(liveResponse.headers.get('x-accel-buffering'), 'no');
    const reading = readSse(liveResponse);
    const delivered = await callJson(
      base,
      'POST',
      '/control/extensions/lifecycle/approvals/alarms',
    );
    assert.equal(resultsOf(delivered)['delivered'], 1);
    const liveFrames = await reading;
    assert.deepEqual(
      liveFrames.map((frame) => ({ id: frame.id, event: frame.event })),
      [
        { id: '1', event: 'alarm' },
        { id: '2', event: 'alarm' },
        { id: null, event: 'closed' },
      ],
    );
    const firstEvent = JSON.parse(liveFrames[0]!.data!) as Record<string, unknown>;
    const secondEvent = JSON.parse(liveFrames[1]!.data!) as Record<string, unknown>;
    assert.equal(firstEvent['type'], 'alarm.enqueued');
    assert.equal(firstEvent['seq'], 1);
    assert.equal(firstEvent['approvalId'], approvalId);
    assert.equal(secondEvent['type'], 'alarm.delivered');
    assert.equal(secondEvent['seq'], 2);
    assert.deepEqual(JSON.parse(liveFrames[2]!.data!), { reason: 'max_events' });

    const outbox = resultsOf(
      await callJson(base, 'GET', '/control/extensions/lifecycle/approvals/alarms/outbox'),
    );
    const entries = outbox['entries'] as Record<string, unknown>[];
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.['id'], `${approvalId}:near-due:${deadlineAt}`);
    assert.equal(entries[0]?.['state'], 'delivered');
    assert.deepEqual(outbox['stats'], { queued: 0, delivered: 1, dead: 0, cancelled: 0 });

    const acked = await callJson(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${encodeURIComponent(approvalId)}/alarms/ack`,
      { kind: 'near-due', deadlineAt, acknowledgedBy: 'boss' },
    );
    assert.equal(acked.status, 200, acked.text);

    const replayResponse = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/stream?maxEvents=2&timeoutMs=5000&heartbeatMs=1000`,
      { headers: { 'last-event-id': '1' } },
    );
    const replayFrames = await readSse(replayResponse);
    assert.deepEqual(
      replayFrames.map((frame) => ({ id: frame.id, event: frame.event })),
      [
        { id: '2', event: 'alarm' },
        { id: '3', event: 'alarm' },
        { id: null, event: 'closed' },
      ],
    );
    const acknowledged = JSON.parse(replayFrames[1]!.data!) as Record<string, unknown>;
    assert.equal(acknowledged['type'], 'alarm.acknowledged');
    assert.equal(acknowledged['actor'], 'boss');
    assert.deepEqual(JSON.parse(replayFrames[2]!.data!), { reason: 'max_events' });
    assert.equal(alarmCalls.length, 1);

    const idleResponse = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/stream?timeoutMs=250&heartbeatMs=50`,
    );
    const idleText = await idleResponse.text();
    const idleBlocks = idleText
      .split('\n\n')
      .filter((block) => block.length > 0)
      .map(parseSseBlock);
    const heartbeats = idleBlocks.filter((block) => block.comment === 'heartbeat');
    assert.ok(heartbeats.length >= 1);
    const lastBlock = idleBlocks.at(-1);
    assert.equal(lastBlock?.event, 'closed');
    assert.equal(lastBlock?.id, null);
    assert.deepEqual(JSON.parse(lastBlock!.data!), { reason: 'timeout' });
    assert.equal(
      idleBlocks.some((block) => block.event === 'alarm'),
      false,
    );
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm SSE control route rejects invalid resume markers and query values', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-stream-http-errors-'));
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
    alarm: () => {},
  };
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-alarm-stream-errors',
        registries: [{ url: 'http://127.0.0.1:9' }],
        approvals: {
          gate,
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
    for (const marker of ['abc', '-1', '1.5', '1', '999999999999999999999999']) {
      const result = await callJson(
        base,
        'GET',
        '/control/extensions/lifecycle/approvals/alarms/stream',
        undefined,
        { 'last-event-id': marker },
      );
      assert.equal(result.status, 409, result.text);
      assert.equal(result.json?.['code'], 'E_RESUME_UNAVAILABLE');
    }
    for (const query of [
      'maxEvents=0',
      'maxEvents=1001',
      'maxEvents=1.5',
      'timeoutMs=0',
      'timeoutMs=120001',
      'heartbeatMs=49',
      'heartbeatMs=60001',
      'delta=true',
    ]) {
      const result = await callJson(
        base,
        'GET',
        `/control/extensions/lifecycle/approvals/alarms/stream?${query}`,
      );
      assert.equal(result.status, 400, query);
      assert.equal(result.json?.['code'], 'E_VALIDATION_FAILED');
    }
    const outboxWithQuery = await callJson(
      base,
      'GET',
      '/control/extensions/lifecycle/approvals/alarms/outbox?limit=1',
    );
    assert.equal(outboxWithQuery.status, 400);
    assert.equal(outboxWithQuery.json?.['code'], 'E_VALIDATION_FAILED');
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('alarm stream pipe bounds slow-client backpressure and resumes on drain', async () => {
  const stream = new ExtensionApprovalAlarmStream({ now: () => 5 });
  for (let index = 0; index < 3; index += 1) {
    stream.publish({
      type: 'alarm.enqueued',
      approvalId: `approval-${index + 1}`,
      kind: 'near-due',
      deadlineAt: 10,
    });
  }
  const writes: string[] = [];
  const delivered: number[] = [];
  let held = true;
  let ended = 0;
  const closeHandlers: Array<() => void> = [];
  const drainHandlers: Array<() => void> = [];
  const response = {
    writeHead(): void {},
    write(chunk: string): boolean {
      writes.push(chunk);
      return !held;
    },
    end(): void {
      ended += 1;
    },
    on(event: 'close' | 'drain', listener: () => void): void {
      if (event === 'close') closeHandlers.push(listener);
      if (event === 'drain') drainHandlers.push(listener);
    },
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    stream,
    {
      maxEvents: 10,
      timeoutMs: 10_000,
      heartbeatMs: 5,
      resumeFrom: 0,
      onDeliver: (event) => {
        delivered.push(event.seq);
      },
    },
    response,
  );
  assert.deepEqual(delivered, [1]);
  assert.equal(writes.length, 1);
  assert.match(writes[0]!, /^id: 1\nevent: alarm\ndata: /);
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
  assert.equal(
    writes.some((chunk) => chunk.includes(': heartbeat')),
    false,
  );
  held = false;
  for (const handler of drainHandlers) handler();
  assert.deepEqual(delivered, [1, 2, 3]);
  assert.equal(writes.filter((chunk) => chunk.startsWith('id: ')).length, 3);
  stream.publish({
    type: 'alarm.delivered',
    approvalId: 'approval-live',
    kind: 'near-due',
    deadlineAt: 10,
  });
  assert.deepEqual(delivered, [1, 2, 3, 4]);
  assert.equal(writes.filter((chunk) => chunk.startsWith('id: ')).length, 4);
  for (const handler of closeHandlers) handler();
  assert.equal(ended, 0);
  assert.equal(stream.subscriberCount, 0);

  // Reaching maxEvents while blocked flushes the queued frames before the
  // terminal closed frame so every accepted event is still delivered.
  const limited = new ExtensionApprovalAlarmStream({ now: () => 5 });
  for (let index = 0; index < 3; index += 1) {
    limited.publish({
      type: 'alarm.enqueued',
      approvalId: `limited-${index + 1}`,
      kind: 'near-due',
      deadlineAt: 10,
    });
  }
  const limitedWrites: string[] = [];
  const limitedDelivered: number[] = [];
  let limitedEnded = 0;
  const limitedResponse = {
    writeHead(): void {},
    write(chunk: string): boolean {
      limitedWrites.push(chunk);
      return false;
    },
    end(): void {
      limitedEnded += 1;
    },
    on(): void {},
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    limited,
    {
      maxEvents: 2,
      timeoutMs: 10_000,
      heartbeatMs: 10_000,
      resumeFrom: 0,
      onDeliver: (event) => {
        limitedDelivered.push(event.seq);
      },
    },
    limitedResponse,
  );
  assert.deepEqual(limitedDelivered, [1, 2]);
  assert.equal(limitedEnded, 1);
  assert.equal(limitedWrites.length, 3);
  assert.match(limitedWrites[2]!, /^event: closed\ndata: \{"reason":"max_events"\}\n\n$/);

  // A client that stays blocked beyond the pending bound closes with the
  // backpressure reason and never acknowledges the dropped frames.
  const overflow = new ExtensionApprovalAlarmStream({ now: () => 5, maxEvents: 1_024 });
  for (let index = 0; index < MAX_EXTENSION_APPROVAL_ALARM_STREAM_PENDING_FRAMES + 2; index += 1) {
    overflow.publish({
      type: 'alarm.enqueued',
      approvalId: `overflow-${index + 1}`,
      kind: 'near-due',
      deadlineAt: 10,
    });
  }
  const overflowWrites: string[] = [];
  const overflowDelivered: number[] = [];
  let overflowEnded = 0;
  const stuckResponse = {
    writeHead(): void {},
    write(chunk: string): boolean {
      overflowWrites.push(chunk);
      return false;
    },
    end(): void {
      overflowEnded += 1;
    },
    on(): void {},
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    overflow,
    {
      maxEvents: 1_000,
      timeoutMs: 10_000,
      heartbeatMs: 10_000,
      resumeFrom: 0,
      onDeliver: (event) => {
        overflowDelivered.push(event.seq);
      },
    },
    stuckResponse,
  );
  assert.deepEqual(overflowDelivered, [1]);
  assert.equal(overflowEnded, 1);
  assert.equal(overflowWrites.length, 2);
  assert.match(
    overflowWrites[1]!,
    /^event: closed\ndata: \{"reason":"backpressure"\}\n\n$/,
  );
  assert.equal(overflow.subscriberCount, 0);

  // A delivery callback that fails while draining the queue closes the
  // connection with commit_failed.
  const failing = new ExtensionApprovalAlarmStream({ now: () => 5 });
  failing.publish({ type: 'alarm.enqueued', approvalId: 'failing-1', kind: 'near-due', deadlineAt: 10 });
  failing.publish({ type: 'alarm.enqueued', approvalId: 'failing-2', kind: 'near-due', deadlineAt: 10 });
  const failingWrites: string[] = [];
  const failingDelivered: number[] = [];
  let failingHeld = true;
  let failingEnded = 0;
  const failingDrain: Array<() => void> = [];
  const failingResponse = {
    writeHead(): void {},
    write(chunk: string): boolean {
      failingWrites.push(chunk);
      return !failingHeld;
    },
    end(): void {
      failingEnded += 1;
    },
    on(event: 'close' | 'drain', listener: () => void): void {
      if (event === 'drain') failingDrain.push(listener);
    },
  } as unknown as ExtensionApprovalAlarmStreamResponse;
  pipeExtensionApprovalAlarmStream(
    failing,
    {
      maxEvents: 10,
      timeoutMs: 10_000,
      heartbeatMs: 10_000,
      resumeFrom: 0,
      onDeliver: (event) => {
        failingDelivered.push(event.seq);
        if (event.seq === 2) throw new Error('ack failed');
      },
    },
    failingResponse,
  );
  assert.deepEqual(failingDelivered, [1]);
  failingHeld = false;
  for (const handler of failingDrain) handler();
  assert.deepEqual(failingDelivered, [1, 2]);
  assert.equal(failingEnded, 1);
  assert.match(
    failingWrites[failingWrites.length - 1]!,
    /^event: closed\ndata: \{"reason":"commit_failed"\}\n\n$/,
  );
});
