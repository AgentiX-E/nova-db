import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NovaError,
  SqsActionError,
  compileFilter,
  createMqsGateway,
  createMqsPlane,
  createMqsStore,
  createSqsPlane,
} from '../src/index.ts';
import { testGatewayOptions } from './authz-harness.ts';
import type { MqsGatewayHost, MqsHttpContext, MqsHttpReply } from '../src/index.ts';

function expectSqsError(fn: () => unknown, code: string): SqsActionError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SqsActionError, `expected SqsActionError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected SqsActionError(${code})`);
}

function expectNovaError(fn: () => unknown, code: string): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected NovaError(${code})`);
}

test('subscription filters compile closed clauses and match message attributes', () => {
  const match = compileFilter('attributes.kind="order" && attributes.region=eu');
  assert.equal(match({ messageAttributes: undefined }), false);
  assert.equal(match({ messageAttributes: { kind: { DataType: 'String', StringValue: 'order' } } }), false);
  assert.equal(
    match({
      messageAttributes: {
        kind: { DataType: 'String', StringValue: 'order' },
        region: { DataType: 'String', StringValue: 'eu' },
      },
    }),
    true,
  );
  assert.equal(
    match({
      messageAttributes: {
        kind: { DataType: 'String', StringValue: 'order' },
        region: { DataType: 'String', StringValue: 'us' },
      },
    }),
    false,
  );
  assert.equal(
    match({ messageAttributes: { kind: { DataType: 'Binary', BinaryValue: 'b64' } } }),
    false,
  );
  const empty = compileFilter('attributes.flag=""');
  assert.equal(empty({ messageAttributes: { flag: { DataType: 'String', StringValue: '' } } }), true);

  expectNovaError(() => compileFilter('attributes.kind'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => compileFilter('kind="a"'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => compileFilter('attributes.bad name="a"'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => compileFilter('attributes.kind="'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => compileFilter('attributes.kind="a'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => compileFilter('attributes.kind="a"b"'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => compileFilter('attributes.kind=a b'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => compileFilter('attributes.kind='), 'E_MQS_BAD_REQUEST');
});

test('shared store exposes project scopes and queues persist across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-store-'));
  try {
    const statePath = join(dir, 'nested', 'mqs-state.json');
    let clock = 1_000_000;
    const store = createMqsStore({ now: () => clock, statePath });
    assert.deepEqual(store.peekQueues('nobody', 'none'), []);
    assert.deepEqual(store.peekSnapshots('nobody', 'none'), []);
    assert.equal(store.queue('nobody', 'none', 'orders'), undefined);

    const plane = createMqsPlane(store);
    const sqs = createSqsPlane({ store });
    plane.createTopic('acme', 'default', 'orders');
    plane.createSubscription('acme', 'default', 'sub-a', {
      topic: 'orders',
      filter: 'attributes.kind="a"',
    });
    plane.createSubscription('acme', 'default', 'sub-b', { topic: 'orders' });
    assert.equal(plane.createSnapshot('acme', 'default', 'snap-b0', { subscription: 'sub-b' }).watermark, 0);

    sqs.dispatch('acme', 'host', 'SendMessage', {
      QueueUrl: 'orders',
      MessageBody: 'one',
      MessageAttributes: { kind: { DataType: 'String', StringValue: 'a' } },
    });
    sqs.dispatch('acme', 'host', 'SendMessage', {
      QueueUrl: 'orders',
      MessageBody: 'two',
      MessageAttributes: { kind: { DataType: 'String', StringValue: 'b' } },
    });
    sqs.dispatch('acme', 'host', 'SendMessage', {
      QueueUrl: 'orders',
      MessageBody: 'three',
      MessageAttributes: { kind: { DataType: 'String', StringValue: 'a' } },
    });

    const pulledA = plane.pullSubscription('acme', 'default', 'sub-a', { maxMessages: 2 });
    assert.equal(pulledA.messages.length, 2);
    assert.equal(pulledA.messages[0]?.body, 'one');
    assert.equal(pulledA.messages[1]?.body, 'three');
    assert.equal(plane.acknowledgeSubscription('acme', 'default', 'sub-a', { ackIds: [pulledA.messages[0]!.ackId] }).acknowledged, 1);

    const pulledB = plane.pullSubscription('acme', 'default', 'sub-b', { maxMessages: 2 });
    assert.equal(pulledB.messages.length, 2);
    assert.equal(
      plane.acknowledgeSubscription('acme', 'default', 'sub-b', { ackIds: [pulledB.messages[1]!.ackId] }).acknowledged,
      1,
    );
    const snapshot = plane.createSnapshot('acme', 'default', 'snap-b1', { subscription: 'sub-b' });
    assert.deepEqual(snapshot.acked, [2]);

    const received = sqs.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'orders' }) as {
      Messages: Record<string, unknown>[];
    };
    assert.equal(received.Messages.length, 1);
    const leaseHandle = received.Messages[0]?.['ReceiptHandle'] as string;
    assert.equal(typeof leaseHandle, 'string');

    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { version: number; queues: unknown[] };
    assert.equal(persisted.version, 1);
    assert.equal(persisted.queues.length, 1);

    const restored = createMqsStore({ now: () => clock, statePath });
    const restoredPlane = createMqsPlane(restored);
    const restoredSqs = createSqsPlane({ store: restored });
    const listed = restoredPlane.listSubscriptions('acme', 'default');
    assert.equal(listed.length, 2);
    const restoredB = restoredPlane.getSubscription('acme', 'default', 'sub-b');
    assert.equal(restoredB.watermark, 0);
    assert.equal(restoredB.ackedCount, 1);
    assert.equal(restoredPlane.getSubscription('acme', 'default', 'sub-a').filter, 'attributes.kind="a"');

    const attrs = restoredSqs.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'orders' }) as {
      Attributes: Record<string, string>;
    };
    assert.equal(attrs.Attributes['ApproximateNumberOfMessagesNotVisible'], '1');
    assert.equal(attrs.Attributes['ApproximateNumberOfMessages'], '2');
    const next = restoredSqs.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'orders' }) as {
      Messages: Record<string, unknown>[];
    };
    assert.equal(next.Messages[0]?.['MessageId'], 'msg-acme-orders-2');

    clock += 30_000;
    const redelivered = restoredSqs.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'orders' }) as {
      Messages: Record<string, unknown>[];
    };
    assert.equal(redelivered.Messages[0]?.['MessageId'], 'msg-acme-orders-1');
    assert.equal(
      (redelivered.Messages[0]?.['Attributes'] as Record<string, string>)['ApproximateReceiveCount'],
      '2',
    );

    const seekBack = restoredPlane.seekSubscription('acme', 'default', 'sub-b', { snapshot: 'snap-b0' });
    assert.deepEqual(seekBack, { seekedTo: 0, replayableAcked: 1 });
    const seekSnapshot = restoredPlane.seekSubscription('acme', 'default', 'sub-b', { snapshot: 'snap-b1' });
    assert.deepEqual(seekSnapshot, { seekedTo: 0, replayableAcked: 0 });
    assert.equal(restoredPlane.getSubscription('acme', 'default', 'sub-b').ackedCount, 1);

    const noPathStore = createMqsStore({ now: () => clock });
    noPathStore.save();
    assert.deepEqual(noPathStore.peekQueues('acme', 'default'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pubsub subscription plane validates filters, patches cursors and rejects malformed requests', () => {
  const store = createMqsStore({ now: () => 5_000_000 });
  const plane = createMqsPlane(store);
  plane.createTopic('acme', 'default', 'events');
  const sub = plane.createSubscription('acme', 'default', 'sub-1', {
    topic: 'events',
    filter: 'attributes.kind="a"',
    ackDeadlineSeconds: 20,
    messageRetentionSeconds: 3600,
  });
  assert.equal(sub.filter, 'attributes.kind="a"');
  assert.equal(sub.ackDeadlineSeconds, 20);
  assert.equal(sub.messageRetentionSeconds, 3600);
  expectNovaError(
    () => plane.createSubscription('acme', 'default', 'sub-bad', { topic: 'events', filter: 'bogus' }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.createSubscription('acme', 'default', 'sub-bad', { topic: 'events', filter: '' }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.createSubscription('acme', 'default', 'sub-bad', { topic: 'events', ackDeadlineSeconds: 0 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.createSubscription('acme', 'default', 'sub-bad', { topic: 'events', messageRetentionSeconds: 1 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.updateSubscription('acme', 'default', 'sub-1', { filter: 'bogus' }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.updateSubscription('acme', 'default', 'sub-1', { filter: '' }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.updateSubscription('acme', 'default', 'sub-1', { ackDeadlineSeconds: 0 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.updateSubscription('acme', 'default', 'sub-1', { messageRetentionSeconds: 1 }),
    'E_MQS_BAD_REQUEST',
  );
  assert.equal(
    plane.updateSubscription('acme', 'default', 'sub-1', { filter: 'attributes.kind="b"' }).filter,
    'attributes.kind="b"',
  );
  assert.deepEqual(plane.deleteSubscription('acme', 'default', 'default'), { removed: false });
  assert.deepEqual(plane.deleteSubscription('fresh', 'project', 'sub-1'), { removed: false });
  expectNovaError(() => plane.getSubscription('acme', 'default', 'default'), 'E_RESOURCE_NOT_FOUND');

  expectNovaError(() => plane.pullSubscription('acme', 'default', 'sub-1', 'bad'), 'E_MQS_BAD_REQUEST');
  expectNovaError(
    () => plane.pullSubscription('acme', 'default', 'sub-1', { maxMessages: 0 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(() => plane.acknowledgeSubscription('acme', 'default', 'sub-1', 'bad'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => plane.acknowledgeSubscription('acme', 'default', 'sub-1', {}), 'E_MQS_BAD_REQUEST');
  expectNovaError(
    () => plane.acknowledgeSubscription('acme', 'default', 'sub-1', { ackIds: [''] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.acknowledgeSubscription('acme', 'default', 'sub-1', { ackIds: ['ghost'] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(() => plane.modifyAckDeadline('acme', 'default', 'sub-1', 'bad'), 'E_MQS_BAD_REQUEST');
  expectNovaError(
    () => plane.modifyAckDeadline('acme', 'default', 'sub-1', { ackIds: ['x'] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.modifyAckDeadline('acme', 'default', 'sub-1', { ackIds: ['x'], ackDeadlineSeconds: 601 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.modifyAckDeadline('acme', 'default', 'sub-1', { ackIds: ['ghost'], ackDeadlineSeconds: 10 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(() => plane.seekSubscription('acme', 'default', 'sub-1', 'bad'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => plane.seekSubscription('acme', 'default', 'sub-1', {}), 'E_MQS_BAD_REQUEST');
  expectNovaError(
    () => plane.seekSubscription('acme', 'default', 'sub-1', { offset: 0, time: 0 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.seekSubscription('acme', 'default', 'sub-1', { offset: -1 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.seekSubscription('acme', 'default', 'sub-1', { time: 1.5 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => plane.seekSubscription('acme', 'default', 'sub-1', { snapshot: 'missing' }),
    'E_MQS_SNAPSHOT_NOT_FOUND',
  );
  expectNovaError(
    () => plane.seekSubscription('acme', 'default', 'sub-1', { offset: 1 }),
    'E_MQS_SEEK_BEYOND_RETENTION',
  );
});

test('named subscriptions fan out independently with filters, leases and seek', () => {
  let clock = 10_000_000;
  const store = createMqsStore({ now: () => clock });
  const plane = createMqsPlane(store);
  const sqs = createSqsPlane({ store });
  sqs.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'orders' });
  plane.createSubscription('acme', 'default', 'sub-a', {
    topic: 'orders',
    filter: 'attributes.kind="a"',
    ackDeadlineSeconds: 10,
  });
  plane.createSubscription('acme', 'default', 'sub-b', {
    topic: 'orders',
    ackDeadlineSeconds: 10,
    messageRetentionSeconds: 3600,
  });
  sqs.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders',
    MessageBody: 'one',
    MessageAttributes: { kind: { DataType: 'String', StringValue: 'a' } },
    MessageSystemAttributes: { AWSTraceHeader: { DataType: 'String', StringValue: 'Root=1' } },
  });
  sqs.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders',
    MessageBody: 'two',
    MessageAttributes: { kind: { DataType: 'String', StringValue: 'b' } },
  });
  sqs.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders',
    MessageBody: 'three',
    MessageAttributes: { kind: { DataType: 'String', StringValue: 'a' } },
  });

  const pulled = plane.pullSubscription('acme', 'default', 'sub-a', undefined);
  assert.equal(pulled.messages.length, 1);
  const first = pulled.messages[0]!;
  assert.equal(first.body, 'one');
  assert.equal(first.messageAttributes?.['kind']?.['StringValue'], 'a');
  assert.equal(first.messageSystemAttributes?.['AWSTraceHeader']?.['StringValue'], 'Root=1');
  assert.equal(first.receiveCount, 1);
  assert.equal(first.messageGroupId, undefined);

  const rest = plane.pullSubscription('acme', 'default', 'sub-a', { maxMessages: 10 });
  assert.equal(rest.messages.length, 1);
  assert.equal(rest.messages[0]!.body, 'three');

  assert.deepEqual(
    plane.modifyAckDeadline('acme', 'default', 'sub-a', { ackIds: [first.ackId], ackDeadlineSeconds: 0 }),
    { modified: 1 },
  );
  const redelivered = plane.pullSubscription('acme', 'default', 'sub-a', { maxMessages: 10 });
  assert.equal(redelivered.messages.length, 1);
  assert.equal(redelivered.messages[0]!.body, 'one');
  assert.equal(redelivered.messages[0]!.receiveCount, 2);
  assert.deepEqual(
    plane.modifyAckDeadline('acme', 'default', 'sub-a', {
      ackIds: [redelivered.messages[0]!.ackId],
      ackDeadlineSeconds: 30,
    }),
    { modified: 1 },
  );
  assert.deepEqual(
    plane.acknowledgeSubscription('acme', 'default', 'sub-a', {
      ackIds: [redelivered.messages[0]!.ackId, rest.messages[0]!.ackId],
    }),
    { acknowledged: 2 },
  );
  assert.equal(plane.pullSubscription('acme', 'default', 'sub-a', {}).messages.length, 0);
  assert.equal(plane.getSubscription('acme', 'default', 'sub-a').watermark, 3);
  assert.equal(plane.getSubscription('acme', 'default', 'sub-a').ackedCount, 0);

  const pulledB = plane.pullSubscription('acme', 'default', 'sub-b', { maxMessages: 10 });
  assert.equal(pulledB.messages.length, 3);
  const snapB = plane.createSnapshot('acme', 'default', 'snap-b', { subscription: 'sub-b' });
  assert.deepEqual(snapB.acked, []);
  assert.deepEqual(
    plane.acknowledgeSubscription('acme', 'default', 'sub-b', { ackIds: [pulledB.messages[1]!.ackId] }),
    { acknowledged: 1 },
  );
  assert.equal(plane.getSubscription('acme', 'default', 'sub-b').watermark, 0);
  assert.equal(plane.getSubscription('acme', 'default', 'sub-b').ackedCount, 1);
  assert.deepEqual(plane.seekSubscription('acme', 'default', 'sub-b', { snapshot: 'snap-b' }), {
    seekedTo: 0,
    replayableAcked: 1,
  });
  assert.equal(plane.getSubscription('acme', 'default', 'sub-b').ackedCount, 0);
  const replay = plane.pullSubscription('acme', 'default', 'sub-b', { maxMessages: 10 });
  assert.equal(replay.messages.length, 3);
  assert.deepEqual(
    plane.acknowledgeSubscription('acme', 'default', 'sub-b', { ackIds: [replay.messages[2]!.ackId] }),
    { acknowledged: 1 },
  );
  assert.deepEqual(plane.seekSubscription('acme', 'default', 'sub-b', { offset: 2 }), {
    seekedTo: 2,
    replayableAcked: 1,
  });
  assert.equal(plane.getSubscription('acme', 'default', 'sub-b').watermark, 2);
  assert.deepEqual(plane.seekSubscription('acme', 'default', 'sub-b', { time: 9_999 }), {
    seekedTo: 0,
    replayableAcked: 0,
  });
  assert.deepEqual(plane.seekSubscription('acme', 'default', 'sub-b', { time: 10_000 }), {
    seekedTo: 3,
    replayableAcked: 0,
  });
  plane.createSnapshot('acme', 'default', 'snap-a', { subscription: 'sub-a' });
  expectNovaError(
    () => plane.seekSubscription('acme', 'default', 'sub-b', { snapshot: 'snap-a' }),
    'E_MQS_SNAPSHOT_NOT_FOUND',
  );
  clock += 3_600_001;
  expectNovaError(
    () => plane.seekSubscription('acme', 'default', 'sub-b', { time: 10_000 }),
    'E_MQS_SEEK_BEYOND_RETENTION',
  );

  sqs.dispatch('acme', 'host', 'CreateQueue', {
    QueueName: 'fifo.fifo',
    Attributes: { ContentBasedDeduplication: 'true' },
  });
  plane.createSubscription('acme', 'default', 'fifo-sub', { topic: 'fifo.fifo' });
  sqs.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'fifo.fifo',
    MessageBody: 'payload',
    MessageGroupId: 'g1',
  });
  const fifoPull = plane.pullSubscription('acme', 'default', 'fifo-sub', { maxMessages: 5 });
  assert.equal(fifoPull.messages.length, 1);
  assert.equal(fifoPull.messages[0]!.messageGroupId, 'g1');
  assert.equal(fifoPull.messages[0]!.messageDeduplicationId?.length, 64);
  assert.equal(fifoPull.messages[0]!.sequenceNumber, '00000000000000000001');
  assert.equal(fifoPull.messages[0]!.messageAttributes, undefined);

  plane.createSubscription('acme', 'default', 'sub-c', { topic: 'orders', messageRetentionSeconds: 60 });
  sqs.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'orders', MessageBody: 'late' });
  clock += 61_000;
  assert.equal(plane.pullSubscription('acme', 'default', 'sub-c', { maxMessages: 5 }).messages.length, 0);

  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-plane-'));
  try {
    const fresh = createSqsPlane();
    assert.deepEqual(fresh.dispatch('acme', 'host', 'ListQueues', {}), { QueueUrls: [] });
    const persisted = createSqsPlane({ statePath: join(dir, 'mqs.json') });
    persisted.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'stored' });
    const listed = createSqsPlane({ statePath: join(dir, 'mqs.json') });
    assert.deepEqual(listed.dispatch('acme', 'host', 'ListQueues', {}), {
      QueueUrls: ['http://host/mqs/acme/stored'],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sqs seek, retention pruning and out-of-order dedup release', () => {
  let clock = 20_000_000;
  const store = createMqsStore({ now: () => clock });
  const plane = createMqsPlane(store);
  const sqs = createSqsPlane({ store });

  sqs.dispatch('acme', 'host', 'CreateQueue', {
    QueueName: 'seekq',
    Attributes: { VisibilityTimeout: '5', MessageRetentionPeriod: '60' },
  });
  assert.deepEqual(sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Offset: '0' }), {
    SeekedTo: '0',
    ReplayableAcked: '0',
  });
  expectSqsError(() => sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq' }), 'InvalidParameterValue');
  expectSqsError(
    () => sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Offset: '0', Time: '1' }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Offset: '-1' }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Offset: 'soon' }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Snapshot: 'missing' }),
    'SNAPSHOT_NOT_FOUND',
  );

  sqs.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'seekq', MessageBody: 'm1' });
  clock += 1000;
  sqs.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'seekq', MessageBody: 'm2' });
  clock += 1000;
  sqs.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'seekq', MessageBody: 'm3' });

  const received = sqs.dispatch('acme', 'host', 'ReceiveMessage', {
    QueueUrl: 'seekq',
    MaxNumberOfMessages: 10,
  }) as { Messages: Record<string, string>[] };
  assert.equal(received.Messages.length, 3);
  sqs.dispatch('acme', 'host', 'DeleteMessage', {
    QueueUrl: 'seekq',
    ReceiptHandle: received.Messages[2]!['ReceiptHandle']!,
  });
  const attrs = sqs.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'seekq' }) as {
    Attributes: Record<string, string>;
  };
  assert.equal(attrs.Attributes['ApproximateNumberOfMessages'], '0');
  assert.equal(attrs.Attributes['ApproximateNumberOfMessagesNotVisible'], '2');

  assert.deepEqual(sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Offset: '2' }), {
    SeekedTo: '2',
    ReplayableAcked: '1',
  });
  const afterSeek = sqs.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'seekq' }) as {
    Attributes: Record<string, string>;
  };
  assert.equal(afterSeek.Attributes['ApproximateNumberOfMessages'], '1');
  const redelivered = sqs.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'seekq' }) as {
    Messages: Record<string, string>[];
  };
  assert.equal(redelivered.Messages[0]!['Body'], 'm3');
  assert.deepEqual(
    sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Time: String(20_000_000 / 1000) }),
    { SeekedTo: '1', ReplayableAcked: '0' },
  );
  expectSqsError(
    () => sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Offset: '9' }),
    'SEEK_BEYOND_RETENTION',
  );
  plane.createSnapshot('acme', 'default', 'snap-default', { subscription: 'default' });
  assert.deepEqual(sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Snapshot: 'snap-default' }), {
    SeekedTo: '1',
    ReplayableAcked: '0',
  });

  const leased = sqs.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'seekq' }) as {
    Messages: Record<string, string>[];
  };
  const staleHandle = leased.Messages[0]!['ReceiptHandle']!;
  clock += 61_000;
  sqs.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'seekq' });
  expectSqsError(
    () => sqs.dispatch('acme', 'host', 'DeleteMessage', { QueueUrl: 'seekq', ReceiptHandle: staleHandle }),
    'ReceiptHandleIsInvalid',
  );
  expectSqsError(
    () => sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Offset: '0' }),
    'SEEK_BEYOND_RETENTION',
  );
  assert.deepEqual(sqs.dispatch('acme', 'host', 'Seek', { QueueUrl: 'seekq', Offset: '3' }), {
    SeekedTo: '3',
    ReplayableAcked: '0',
  });

  sqs.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'retq' });
  sqs.dispatch('acme', 'host', 'SetQueueAttributes', {
    QueueUrl: 'retq',
    Attributes: { MessageRetentionPeriod: '120' },
  });
  sqs.dispatch('acme', 'host', 'SetQueueAttributes', {
    QueueUrl: 'retq',
    Attributes: { ContentBasedDeduplication: 'true' },
  });
  const retAttrs = sqs.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'retq' }) as {
    Attributes: Record<string, string>;
  };
  assert.equal(retAttrs.Attributes['MessageRetentionPeriod'], '120');

  sqs.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'dedup.fifo' });
  const f1 = sqs.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'dedup.fifo',
    MessageBody: 'a',
    MessageGroupId: 'g1',
    MessageDeduplicationId: 'd1',
  }) as Record<string, string>;
  const f2 = sqs.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'dedup.fifo',
    MessageBody: 'b',
    MessageGroupId: 'g2',
    MessageDeduplicationId: 'd2',
  }) as Record<string, string>;
  assert.equal(f2['SequenceNumber'], '00000000000000000002');
  const fRecv = sqs.dispatch('acme', 'host', 'ReceiveMessage', {
    QueueUrl: 'dedup.fifo',
    MaxNumberOfMessages: 10,
  }) as { Messages: Record<string, string>[] };
  assert.equal(fRecv.Messages.length, 2);
  sqs.dispatch('acme', 'host', 'DeleteMessage', {
    QueueUrl: 'dedup.fifo',
    ReceiptHandle: fRecv.Messages[1]!['ReceiptHandle']!,
  });
  const f3 = sqs.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'dedup.fifo',
    MessageBody: 'b',
    MessageGroupId: 'g2',
    MessageDeduplicationId: 'd2',
  }) as Record<string, string>;
  assert.equal(f3['MessageId'], 'msg-acme-dedup.fifo-3');
  assert.equal(f3['SequenceNumber'], '00000000000000000003');
  const folded = sqs.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'dedup.fifo',
    MessageBody: 'a',
    MessageGroupId: 'g1',
    MessageDeduplicationId: 'd1',
  }) as Record<string, string>;
  assert.equal(folded['MessageId'], f1['MessageId']);
});

test('mqs gateway dispatches subscription custom methods over one shared store', () => {
  const gateway = createMqsGateway(undefined, undefined, testGatewayOptions());
  const routes = new Map<string, (params: Record<string, string>, ctx: MqsHttpContext) => MqsHttpReply>();
  const host: MqsGatewayHost = {
    lsn: () => 7,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  };
  gateway.register(host);
  const ctx = (body: unknown): MqsHttpContext => ({ tenant: 'acme', body });
  const sqsCreate = routes.get('POST /')!({}, {
    tenant: 'acme',
    body: { QueueName: 'orders' },
    headers: { 'x-amz-target': 'AmazonSQS.CreateQueue' },
  });
  assert.equal(sqsCreate.status, 200);
  const created = routes.get('POST /v1/projects/:project/subscriptions/:id')!(
    { project: 'default', id: 'sub-1' },
    ctx({ topic: 'orders' }),
  );
  assert.equal((created.results as Record<string, unknown>)['id'], 'sub-1');
  routes.get('POST /')!({}, {
    tenant: 'acme',
    body: { QueueUrl: 'orders', MessageBody: 'hello' },
    headers: { 'x-amz-target': 'AmazonSQS.SendMessage' },
  });
  const pulled = routes.get('POST /v1/projects/:project/subscriptions/:id')!(
    { project: 'default', id: 'sub-1:pull' },
    ctx({ maxMessages: 5 }),
  );
  const messages = (pulled.results as { messages: Record<string, unknown>[] }).messages;
  assert.equal(messages.length, 1);
  const ackId = messages[0]!['ackId'] as string;
  const modified = routes.get('POST /v1/projects/:project/subscriptions/:id')!(
    { project: 'default', id: 'sub-1:modifyAckDeadline' },
    ctx({ ackIds: [ackId], ackDeadlineSeconds: 5 }),
  );
  assert.deepEqual(modified.results, { modified: 1 });
  const acked = routes.get('POST /v1/projects/:project/subscriptions/:id')!(
    { project: 'default', id: 'sub-1:acknowledge' },
    ctx({ ackIds: [ackId] }),
  );
  assert.deepEqual(acked.results, { acknowledged: 1 });
  const seeked = routes.get('POST /v1/projects/:project/subscriptions/:id')!(
    { project: 'default', id: 'sub-1:seek' },
    ctx({ offset: 0 }),
  );
  assert.deepEqual(seeked.results, { seekedTo: 0, replayableAcked: 0 });
  expectNovaError(
    () =>
      routes.get('POST /v1/projects/:project/subscriptions/:id')!(
        { project: 'default', id: 'sub-1:unknown' },
        ctx({ topic: 'orders' }),
      ),
    'E_MQS_BAD_REQUEST',
  );
});

test('queue permissions persist with the shared store across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-acl-'));
  try {
    const statePath = join(dir, 'nested', 'mqs-state.json');
    const clock = 1_000_000;
    const first = createSqsPlane({ now: () => clock, statePath });
    first.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'shared' });
    assert.deepEqual(
      first.dispatch('acme', 'host', 'AddPermission', {
        QueueUrl: 'shared',
        Label: 'partner',
        AWSAccountIds: ['123456789012'],
        Actions: ['SendMessage', '*'],
      }),
      {},
    );
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as {
      queues: { name: string; acl: { label: string; accountIds: string[]; actions: string[] }[] }[];
    };
    assert.deepEqual(persisted.queues[0]?.acl, [
      { label: 'partner', accountIds: ['123456789012'], actions: ['SendMessage', '*'] },
    ]);

    const second = createSqsPlane({ now: () => clock, statePath });
    const attributes = second.dispatch('acme', 'host', 'GetQueueAttributes', {
      QueueUrl: 'shared',
      AttributeNames: ['Policy'],
    }) as { Attributes: { Policy: string } };
    const policy = JSON.parse(attributes.Attributes.Policy) as { Statement: { Sid: string }[] };
    assert.deepEqual(policy.Statement.map((statement) => statement.Sid), ['partner']);
    assert.deepEqual(second.dispatch('acme', 'host', 'RemovePermission', { QueueUrl: 'shared', Label: 'partner' }), {});

    const third = createSqsPlane({ now: () => clock, statePath });
    assert.deepEqual(
      third.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'shared', AttributeNames: ['Policy'] }),
      { Attributes: {} },
    );

    const legacy = JSON.parse(readFileSync(statePath, 'utf8')) as { queues: { acl?: unknown }[] };
    delete legacy.queues[0]?.acl;
    writeFileSync(statePath, JSON.stringify(legacy));
    const fourth = createSqsPlane({ now: () => clock, statePath });
    assert.deepEqual(
      fourth.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'shared', AttributeNames: ['Policy'] }),
      { Attributes: {} },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
