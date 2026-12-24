import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMqsStore, type MqsQueueState } from '../src/index.ts';

function createPartitionedQueue(
  store: ReturnType<typeof createMqsStore>,
  partitions: number,
): MqsQueueState {
  return store.addQueue(
    'acme',
    'default',
    'fanout',
    false,
    new Map([
      ['VisibilityTimeout', '30'],
      ['MessageRetentionPeriod', '345600'],
    ]),
    new Map(),
    1000,
    partitions,
  );
}

test('store assigns per-partition offsets and rejects out-of-range partitions', () => {
  const store = createMqsStore({ now: () => 5000 });
  const queue = createPartitionedQueue(store, 3);
  assert.equal(queue.partitions, 3);
  assert.deepEqual(queue.partitionNext, [0, 0, 0]);

  const first = store.append(queue, { body: 'a0', sentAtMs: 1000, partition: 0 });
  const second = store.append(queue, { body: 'b0', sentAtMs: 1001 });
  const third = store.append(queue, { body: 'c2', sentAtMs: 1002, partition: 2 });
  const fourth = store.append(queue, { body: 'd0', sentAtMs: 1003, partition: 0 });
  assert.deepEqual(
    [first, second, third, fourth].map((message) => [
      message.seq,
      message.partition,
      message.offset,
      message.messageId,
    ]),
    [
      [1, 0, 0, 'msg-acme-fanout-1'],
      [2, 0, 1, 'msg-acme-fanout-2'],
      [3, 2, 0, 'msg-acme-fanout-3'],
      [4, 0, 2, 'msg-acme-fanout-4'],
    ],
  );
  assert.deepEqual(queue.partitionNext, [3, 0, 1]);
  assert.equal(queue.nextSeq, 5);

  for (const invalid of [-1, 3, 1.5, Number.NaN]) {
    assert.throws(
      () => store.append(queue, { body: 'bad', sentAtMs: 1004, partition: invalid }),
      (error: unknown) =>
        error instanceof RangeError &&
        error.message ===
          `message partition ${invalid} is out of range for queue fanout (3 partitions)`,
    );
  }
  assert.equal(queue.messages.size, 4);
  assert.equal(queue.nextSeq, 5);

  const single = store.addQueue('acme', 'default', 'single', false, new Map(), new Map(), 1000);
  assert.equal(single.partitions, 1);
  assert.throws(
    () => store.append(single, { body: 'bad', sentAtMs: 1004, partition: 1 }),
    /is out of range for queue single \(1 partitions\)/,
  );
  assert.throws(
    () => createPartitionedQueue(store, 0),
    /queue fanout requires at least one partition/,
  );
  assert.throws(
    () => createPartitionedQueue(store, 1.5),
    /queue fanout requires at least one partition/,
  );
});

test('store keeps per-partition offsets monotonic across purge and restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-partitions-'));
  const statePath = join(dir, 'mqs-state.json');
  try {
    let clock = 10_000;
    const store = createMqsStore({ now: () => clock, statePath });
    const queue = createPartitionedQueue(store, 2);
    store.append(queue, { body: 'a0', sentAtMs: 100, partition: 0 });
    store.append(queue, { body: 'b0', sentAtMs: 101, partition: 0 });
    store.append(queue, { body: 'a1', sentAtMs: 102, partition: 1 });
    store.save();

    store.purge(queue, 200);
    assert.equal(queue.messages.size, 0);
    assert.deepEqual(queue.partitionNext, [2, 1]);
    const afterPurge = store.append(queue, { body: 'c0', sentAtMs: 201, partition: 0 });
    assert.equal(afterPurge.offset, 2);
    assert.equal(afterPurge.seq, 4);
    store.save();

    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as {
      queues: { partitions?: number; partitionNext?: number[] }[];
    };
    assert.equal(raw.queues[0]!.partitions, 2);
    assert.deepEqual(raw.queues[0]!.partitionNext, [3, 1]);

    clock = 20_000;
    const reloaded = createMqsStore({ now: () => clock, statePath });
    const restored = reloaded.queue('acme', 'default', 'fanout');
    assert.ok(restored !== undefined);
    assert.equal(restored.partitions, 2);
    assert.deepEqual(restored.partitionNext, [3, 1]);
    const restoredMessages = [...restored.messages.values()];
    assert.deepEqual(
      restoredMessages.map((message) => [message.seq, message.partition, message.offset]),
      [[4, 0, 2]],
    );
    const next = reloaded.append(restored, { body: 'd1', sentAtMs: 20_001, partition: 1 });
    assert.equal(next.seq, 5);
    assert.equal(next.partition, 1);
    assert.equal(next.offset, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store upgrades legacy single-partition state without partition metadata', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-partitions-legacy-'));
  const statePath = join(dir, 'mqs-state.json');
  try {
    const original = createMqsStore({ now: () => 5000, statePath });
    const queue = original.addQueue('acme', 'default', 'legacy', false, new Map(), new Map(), 1000);
    original.append(queue, { body: 'm0', sentAtMs: 100 });
    original.append(queue, { body: 'm1', sentAtMs: 101 });
    original.save();

    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as {
      queues: {
        partitions?: number;
        partitionNext?: number[];
        messages: { partition?: number; offset?: number }[];
      }[];
    };
    delete raw.queues[0]!.partitions;
    delete raw.queues[0]!.partitionNext;
    for (const message of raw.queues[0]!.messages) {
      delete message.partition;
      delete message.offset;
    }
    writeFileSync(statePath, JSON.stringify(raw));

    const legacy = createMqsStore({ now: () => 6000, statePath });
    const restored = legacy.queue('acme', 'default', 'legacy');
    assert.ok(restored !== undefined);
    assert.equal(restored.partitions, 1);
    assert.deepEqual(restored.partitionNext, [2]);
    assert.deepEqual(
      [...restored.messages.values()].map((message) => [message.seq, message.partition, message.offset]),
      [
        [1, 0, 0],
        [2, 0, 1],
      ],
    );
    const next = legacy.append(restored, { body: 'm2', sentAtMs: 6001 });
    assert.equal(next.partition, 0);
    assert.equal(next.offset, 2);

    const purged = JSON.parse(readFileSync(statePath, 'utf8')) as {
      queues: { nextSeq: number; messages: unknown[] }[];
    };
    purged.queues[0]!.messages = [];
    purged.queues[0]!.nextSeq = 7;
    writeFileSync(statePath, JSON.stringify(purged));
    const legacyPurged = createMqsStore({ now: () => 7000, statePath });
    const restoredPurged = legacyPurged.queue('acme', 'default', 'legacy');
    assert.ok(restoredPurged !== undefined);
    assert.deepEqual(restoredPurged.partitionNext, [6]);
    assert.equal(legacyPurged.append(restoredPurged, { body: 'm6', sentAtMs: 7001 }).offset, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
