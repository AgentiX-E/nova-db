import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  EXTENSION_APPROVAL_ALARM_JOURNAL_FILE,
  ExtensionApprovalAlarmJournal,
  ExtensionApprovalAlarmStream,
  MAX_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
  MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
  type ExtensionApprovalAlarmEvent,
  type ExtensionApprovalAlarmEventInput,
} from '../src/http/extension-alarm-stream.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';

function configError(path: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ConfigError && error.path === path;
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

function seqs(events: readonly ExtensionApprovalAlarmEvent[]): number[] {
  return events.map((event) => event.seq);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not reached in time');
    await sleep(10);
  }
}

function surfaceSettings(root: string): ConstructorParameters<typeof ExtensionLifecycleSurface>[0] {
  return {
    nodeId: 'node-alarm-follow',
    rootDirectory: join(root, 'root'),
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
  };
}

test('journal read snapshot and alarm stream follow option validation', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-follow-options-'));
  try {
    const journalPath = join(root, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE);
    const journal = new ExtensionApprovalAlarmJournal({ file: journalPath, maxEvents: 2 });
    const missing = journal.read();
    assert.deepEqual(missing, []);
    assert.equal(Object.isFrozen(missing), true);

    const first = {
      seq: 2,
      type: 'alarm.delivered',
      at: 20,
      approvalId: 'b',
      kind: 'expired',
      deadlineAt: 10,
    };
    const second = {
      seq: 1,
      type: 'alarm.enqueued',
      at: 10,
      approvalId: 'a',
      kind: 'near-due',
      deadlineAt: 5,
    };
    const third = {
      seq: 3,
      type: 'alarm.failed',
      at: 30,
      approvalId: 'c',
      kind: 'near-due',
      deadlineAt: 15,
      attempts: 1,
    };
    writeFileSync(
      journalPath,
      `${JSON.stringify(first)}\nnot-json\n${JSON.stringify(second)}\n${JSON.stringify(third)}\n`,
      'utf8',
    );
    const snapshot = journal.read();
    assert.deepEqual(seqs(snapshot), [2, 3]);
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(snapshot[0]?.approvalId, 'b');

    assert.throws(
      () => new ExtensionApprovalAlarmStream({ followIntervalMs: MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS }),
      configError('extensionApprovalAlarmStream.followIntervalMs'),
    );
    for (const invalid of [
      '20',
      0,
      -1,
      1.5,
      MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS - 1,
      MAX_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS + 1,
      Number.MAX_SAFE_INTEGER,
    ]) {
      assert.throws(
        () =>
          new ExtensionApprovalAlarmStream({
            journalFile: journalPath,
            followIntervalMs: invalid as never,
          }),
        configError('extensionApprovalAlarmStream.followIntervalMs'),
        JSON.stringify(invalid),
      );
    }

    const minimum = new ExtensionApprovalAlarmStream({
      journalFile: journalPath,
      followIntervalMs: MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
    });
    assert.equal(minimum.latestSeq, 3);
    minimum.dispose();
    const maximum = new ExtensionApprovalAlarmStream({
      journalFile: journalPath,
      followIntervalMs: MAX_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
    });
    maximum.dispose();
    const memoryOnly = new ExtensionApprovalAlarmStream();
    memoryOnly.dispose();
    assert.deepEqual(memoryOnly.syncFromJournal(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('followers sync new journal events once, isolate subscribers and keep the newest window', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-follow-sync-'));
  try {
    const journalPath = join(root, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE);
    const writer = new ExtensionApprovalAlarmStream({ journalFile: journalPath });
    const follower = new ExtensionApprovalAlarmStream({
      journalFile: journalPath,
      maxEvents: 2,
    });
    assert.equal(follower.size, 0);
    assert.equal(follower.latestSeq, 0);

    assert.throws(
      () => follower.subscribe(null as never),
      configError('extensionApprovalAlarmStream.listener'),
    );
    assert.throws(
      () => follower.subscribe(() => {}, null as never),
      configError('extensionApprovalAlarmStream.subscription'),
    );
    assert.throws(
      () => follower.subscribe(() => {}, { extra: true } as never),
      configError('extensionApprovalAlarmStream.subscription.extra'),
    );
    for (const invalid of ['alarm.delivered', [], ['alarm.unknown'], [1], null]) {
      assert.throws(
        () => follower.subscribe(() => {}, { types: invalid as never }),
        configError('extensionApprovalAlarmStream.subscription.types'),
        JSON.stringify(invalid),
      );
    }

    const all: number[] = [];
    const deliveredOnly: number[] = [];
    follower.subscribe((event) => {
      all.push(event.seq);
    });
    follower.subscribe(
      (event) => {
        deliveredOnly.push(event.seq);
      },
      { types: ['alarm.delivered'] },
    );
    follower.subscribe(() => {
      throw new Error('broken subscriber');
    });
    follower.subscribe(
      (event) => {
        all.push(event.seq * 10);
      },
      { types: ['alarm.delivered', 'alarm.snoozed'] },
    );
    assert.equal(follower.subscriberCount, 4);

    writer.publish(input('alarm.enqueued'));
    writer.publish(input('alarm.delivered'));
    writer.publish(input('alarm.snoozed'));
    assert.deepEqual(all, []);
    assert.equal(follower.latestSeq, 0);

    // The follower journal retains only its configured window, so event 1 is
    // already bounded out and only the newest events are ingested.
    const first = follower.syncFromJournal();
    assert.deepEqual(seqs(first), [2, 3]);
    assert.equal(Object.isFrozen(first), true);
    assert.deepEqual(all, [2, 3, 20, 30]);
    assert.deepEqual(deliveredOnly, [2]);
    assert.equal(follower.size, 2);
    assert.equal(follower.oldestSeq, 2);
    assert.equal(follower.latestSeq, 3);

    const empty = follower.syncFromJournal();
    assert.deepEqual(empty, []);
    assert.deepEqual(all, [2, 3, 20, 30]);

    writer.publish(input('alarm.failed', { attempts: 1 }));
    const second = follower.syncFromJournal();
    assert.deepEqual(seqs(second), [4]);
    assert.deepEqual(all, [2, 3, 20, 30, 4]);
    assert.equal(follower.oldestSeq, 3);
    assert.equal(follower.latestSeq, 4);

    // A follower that publishes catches up first so its own sequence follows the journal.
    const local = follower.publish(input('alarm.delivered'));
    assert.equal(local.seq, 5);
    assert.deepEqual(seqs(writer.syncFromJournal()), [5]);
    assert.equal(writer.latestSeq, 5);
    assert.deepEqual(writer.syncFromJournal(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('background following delivers cross-process events until disposed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-follow-timer-'));
  try {
    const journalPath = join(root, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE);
    const writer = new ExtensionApprovalAlarmStream({ journalFile: journalPath });
    const follower = new ExtensionApprovalAlarmStream({
      journalFile: journalPath,
      followIntervalMs: MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
    });
    const seen: number[] = [];
    follower.subscribe(
      (event) => {
        seen.push(event.seq);
      },
      { types: ['alarm.delivered'] },
    );
    writer.publish(input('alarm.enqueued'));
    writer.publish(input('alarm.delivered'));
    await waitFor(() => follower.latestSeq === 2);
    assert.deepEqual(seen, [2]);

    follower.dispose();
    follower.dispose();
    writer.publish(input('alarm.snoozed'));
    await sleep(80);
    assert.equal(follower.latestSeq, 2);
    assert.deepEqual(seqs(follower.syncFromJournal()), [3]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle surface wires follow options, rejects a follow without a journal and disposes on close', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-follow-surface-'));
  try {
    const journalPath = join(root, 'surface-alarms.jsonl');
    const settings = surfaceSettings(root);
    assert.throws(
      () =>
        new ExtensionLifecycleSurface(settings, join(root, 'default'), {
          approvalAlarmFollowIntervalMs: MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
        }),
      configError('extensionApprovalAlarmStream.followIntervalMs'),
    );
    const surface = new ExtensionLifecycleSurface(settings, join(root, 'default'), {
      approvalAlarmJournalFile: journalPath,
      approvalAlarmFollowIntervalMs: MIN_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
    });
    const stream = surface.approvalAlarmStream();
    const writer = new ExtensionApprovalAlarmStream({ journalFile: journalPath });
    writer.publish(input('alarm.enqueued'));
    await waitFor(() => stream.latestSeq === 1);

    surface.close();
    writer.publish(input('alarm.delivered'));
    await sleep(80);
    assert.equal(stream.latestSeq, 1);
    assert.deepEqual(seqs(stream.syncFromJournal()), [2]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP alarm routes sync external journal events before replay and Last-Event-ID checks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-alarm-follow-http-'));
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    { extensionLifecycle: surfaceSettings(root) },
  );
  const listening = await server.listen();
  try {
    const base = `http://${listening.host}:${listening.port}`;
    const external = new ExtensionApprovalAlarmStream({
      journalFile: join(root, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE),
    });
    external.publish(input('alarm.enqueued', { approvalId: 'external-1' }));
    external.publish(input('alarm.delivered', { approvalId: 'external-1' }));

    const replay = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/replay?after=0`,
    );
    assert.equal(replay.status, 200);
    const replayJson = (await replay.json()) as {
      results: { events: Array<{ seq: number; approvalId: string }>; latestSeq: number };
    };
    assert.equal(replayJson.results.latestSeq, 2);
    assert.deepEqual(
      replayJson.results.events.map((event) => event.seq),
      [1, 2],
    );
    assert.equal(replayJson.results.events[0]?.approvalId, 'external-1');

    const streamResponse = await fetch(
      `${base}/control/extensions/lifecycle/approvals/alarms/stream?maxEvents=1&timeoutMs=5000&heartbeatMs=1000`,
      { headers: { 'last-event-id': '1' } },
    );
    assert.equal(streamResponse.status, 200);
    assert.ok(streamResponse.body !== null);
    const reader = streamResponse.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(text, /id: 2\nevent: alarm\n/);
    assert.match(text, /event: closed\ndata: \{"reason":"max_events"\}/);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
