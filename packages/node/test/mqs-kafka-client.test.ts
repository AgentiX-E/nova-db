import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompressionTypes, Kafka, logLevel } from 'kafkajs';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';

function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      void Promise.resolve(condition()).then(
        (ready) => {
          if (ready) {
            resolve();
            return;
          }
          if (Date.now() >= deadline) {
            reject(new Error('condition did not become true in time'));
            return;
          }
          setTimeout(poll, 10);
        },
        (error: unknown) => {
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    };
    poll();
  });
}

async function sqs(
  base: string,
  action: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-amz-json-1.0',
      'x-amz-target': `AmazonSQS.${action}`,
    },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('kafkajs admin and producer interoperate with the MQS Kafka listener', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-kafkajs-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    mqs: {
      kafka: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        tenant: 'default',
        requireSasl: false,
      },
    },
  });
  const server = createNovaServer(config);
  const info = await server.listen();
  assert.ok(info.kafka !== undefined);
  const base = `http://${info.host}:${info.port}`;
  const kafka = new Kafka({
    clientId: 'novadb-kafkajs-test',
    brokers: [`127.0.0.1:${info.kafka.port}`],
    logLevel: logLevel.NOTHING,
    retry: { retries: 2 },
  });
  const admin = kafka.admin();
  const producer = kafka.producer();
  try {
    await admin.connect();
    await admin.createTopics({
      topics: [{ topic: 'orders', numPartitions: 1, replicationFactor: 1 }],
      waitForLeaders: false,
    });
    const metadata = await admin.fetchTopicMetadata({ topics: ['orders'] });
    assert.equal(metadata.topics.length, 1);
    assert.equal(metadata.topics[0]!.name, 'orders');
    assert.equal(metadata.topics[0]!.partitions.length, 1);
    assert.equal(metadata.topics[0]!.partitions[0]!.partitionId, 0);

    const createdQueue = await sqs(base, 'GetQueueUrl', { QueueName: 'events' });
    assert.equal(createdQueue.status, 400);
    const created = await sqs(base, 'CreateQueue', { QueueName: 'events' });
    assert.equal(created.status, 200);
    const eventsUrl = created.body['QueueUrl'] as string;
    assert.equal(eventsUrl, 'urn:novadb:mqs:events:default');

    await producer.connect();
    const gzipResult = await producer.send({
      topic: 'orders',
      compression: CompressionTypes.GZIP,
      messages: [
        { key: 'k1', value: 'gz-one', headers: { origin: 'kafkajs' } },
        { key: 'k2', value: 'gz-two', timestamp: String(Date.now()) },
      ],
    });
    assert.deepEqual(
      gzipResult.map((entry) => [entry.topicName, entry.partition, entry.errorCode, entry.baseOffset]),
      [['orders', 0, 0, '0']],
    );
    const plainResult = await producer.send({
      topic: 'orders',
      compression: CompressionTypes.None,
      messages: [{ value: 'plain-three' }],
    });
    assert.deepEqual(
      plainResult.map((entry) => entry.baseOffset),
      ['2'],
    );
    const eventsResult = await producer.send({
      topic: 'events',
      messages: [{ value: 'event-one' }],
    });
    assert.deepEqual(
      eventsResult.map((entry) => [entry.topicName, entry.baseOffset]),
      [['events', '0']],
    );

    const offsets = await admin.fetchTopicOffsets('orders');
    assert.deepEqual(
      offsets.map((entry) => [entry.partition, entry.high, entry.low]),
      [[0, '3', '0']],
    );

    const received = await sqs(base, 'ReceiveMessage', {
      QueueUrl: 'urn:novadb:mqs:orders:default',
      MaxNumberOfMessages: 10,
    });
    assert.equal(received.status, 200);
    const messages = received.body['Messages'] as { Body: string }[];
    assert.deepEqual(
      messages.map((message) => message.Body),
      ['gz-one', 'gz-two', 'plain-three'],
    );
    const receivedEvents = await sqs(base, 'ReceiveMessage', {
      QueueUrl: eventsUrl,
      MaxNumberOfMessages: 10,
    });
    const eventMessages = receivedEvents.body['Messages'] as { Body: string }[];
    assert.deepEqual(
      eventMessages.map((message) => message.Body),
      ['event-one'],
    );
  } finally {
    await producer.disconnect().catch(() => undefined);
    await admin.disconnect().catch(() => undefined);
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function consumerConfig(dir: string): ReturnType<typeof parseUserConfig> {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    mqs: {
      kafka: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        tenant: 'default',
        requireSasl: false,
      },
    },
  });
}

function kafkaClient(port: number, clientId: string): Kafka {
  return new Kafka({
    clientId,
    brokers: [`127.0.0.1:${port}`],
    logLevel: logLevel.NOTHING,
    retry: { retries: 3 },
  });
}

test('kafkajs consumer groups commit offsets and resume after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-consumer-'));
  const config = consumerConfig(dir);
  let server = createNovaServer(config);
  try {
    let info = await server.listen();
    assert.ok(info.kafka !== undefined);
    const firstKafka = kafkaClient(info.kafka.port, 'novadb-consumer-first');
    const admin = firstKafka.admin();
    const producer = firstKafka.producer();
    const consumer = firstKafka.consumer({
      groupId: 'workers',
      sessionTimeout: 8000,
      heartbeatInterval: 300,
      rebalanceTimeout: 6000,
      maxWaitTimeInMs: 100,
    });
    try {
      await admin.connect();
      await admin.createTopics({
        topics: [{ topic: 'events', numPartitions: 1, replicationFactor: 1 }],
        waitForLeaders: false,
      });
      await producer.connect();
      await producer.send({
        topic: 'events',
        messages: [{ value: 'm0' }, { value: 'm1' }, { value: 'm2' }],
      });
      const consumed: string[] = [];
      let committed = 0;
      await consumer.connect();
      await consumer.subscribe({ topic: 'events', fromBeginning: true });
      await consumer.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          consumed.push(message.value === null ? '' : message.value.toString());
          await consumer.commitOffsets([
            { topic, partition, offset: String(Number(message.offset) + 1) },
          ]);
          committed += 1;
        },
      });
      await waitFor(() => committed >= 3);
      assert.deepEqual(consumed, ['m0', 'm1', 'm2']);
      const stored = await admin.fetchOffsets({ groupId: 'workers', topics: ['events'] });
      assert.deepEqual(
        stored.map((entry) => ({
          topic: entry.topic,
          offsets: entry.partitions.map((partition) => [
            partition.partition,
            partition.offset,
          ]),
        })),
        [{ topic: 'events', offsets: [[0, '3']] }],
      );
      const described = await admin.describeGroups(['workers']);
      assert.equal(described.groups.length, 1);
      assert.equal(described.groups[0]?.state, 'Stable');
      assert.equal(described.groups[0]?.members.length, 1);
      const listed = await admin.listGroups();
      assert.ok(listed.groups.some((group) => group.groupId === 'workers'));
    } finally {
      await consumer.disconnect().catch(() => undefined);
      await producer.disconnect().catch(() => undefined);
      await admin.disconnect().catch(() => undefined);
    }
    await server.close();

    server = createNovaServer(config);
    info = await server.listen();
    assert.ok(info.kafka !== undefined);
    const secondKafka = kafkaClient(info.kafka.port, 'novadb-consumer-second');
    const admin2 = secondKafka.admin();
    const producer2 = secondKafka.producer();
    const consumer2 = secondKafka.consumer({
      groupId: 'workers',
      sessionTimeout: 8000,
      heartbeatInterval: 300,
      rebalanceTimeout: 6000,
      maxWaitTimeInMs: 100,
    });
    try {
      await admin2.connect();
      await producer2.connect();
      await producer2.send({
        topic: 'events',
        messages: [{ value: 'm3' }, { value: 'm4' }],
      });
      const consumed: string[] = [];
      let committed = 0;
      await consumer2.connect();
      await consumer2.subscribe({ topic: 'events', fromBeginning: true });
      await consumer2.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          consumed.push(message.value === null ? '' : message.value.toString());
          await consumer2.commitOffsets([
            { topic, partition, offset: String(Number(message.offset) + 1) },
          ]);
          committed += 1;
        },
      });
      await waitFor(() => committed >= 2);
      assert.deepEqual(consumed, ['m3', 'm4']);
      const stored = await admin2.fetchOffsets({ groupId: 'workers', topics: ['events'] });
      assert.equal(stored[0]?.partitions[0]?.offset, '5');
    } finally {
      await consumer2.disconnect().catch(() => undefined);
      await producer2.disconnect().catch(() => undefined);
      await admin2.disconnect().catch(() => undefined);
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kafkajs consumer group rebalances between members', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-rebalance-'));
  const config = consumerConfig(dir);
  const server = createNovaServer(config);
  try {
    const info = await server.listen();
    assert.ok(info.kafka !== undefined);
    const kafka = kafkaClient(info.kafka.port, 'novadb-rebalance-test');
    const admin = kafka.admin();
    const producer = kafka.producer();
    const consumerA = kafka.consumer({
      groupId: 'split',
      sessionTimeout: 8000,
      heartbeatInterval: 300,
      rebalanceTimeout: 6000,
      maxWaitTimeInMs: 100,
    });
    const consumerB = kafka.consumer({
      groupId: 'split',
      sessionTimeout: 8000,
      heartbeatInterval: 300,
      rebalanceTimeout: 6000,
      maxWaitTimeInMs: 100,
    });
    try {
      await admin.connect();
      await admin.createTopics({
        topics: [{ topic: 'jobs', numPartitions: 1, replicationFactor: 1 }],
        waitForLeaders: false,
      });
      await producer.connect();
      await producer.send({ topic: 'jobs', messages: [{ value: 'j0' }] });
      const consumedA: string[] = [];
      const consumedB: string[] = [];
      let committedA = 0;
      let committedB = 0;
      await consumerA.connect();
      await consumerA.subscribe({ topic: 'jobs', fromBeginning: true });
      await consumerA.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          consumedA.push(message.value === null ? '' : message.value.toString());
          await consumerA.commitOffsets([
            { topic, partition, offset: String(Number(message.offset) + 1) },
          ]);
          committedA += 1;
        },
      });
      await waitFor(() => committedA >= 1);
      assert.deepEqual(consumedA, ['j0']);

      await consumerB.connect();
      await consumerB.subscribe({ topic: 'jobs', fromBeginning: true });
      await consumerB.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          consumedB.push(message.value === null ? '' : message.value.toString());
          await consumerB.commitOffsets([
            { topic, partition, offset: String(Number(message.offset) + 1) },
          ]);
          committedB += 1;
        },
      });
      await waitFor(async () => {
        const described = await admin.describeGroups(['split']);
        return (
          described.groups[0]?.state === 'Stable' &&
          described.groups[0]?.members.length === 2
        );
      });
      await producer.send({
        topic: 'jobs',
        messages: [{ value: 'j1' }, { value: 'j2' }],
      });
      await waitFor(() => committedA + committedB >= 3);
      assert.deepEqual([...consumedA, ...consumedB].sort(), ['j0', 'j1', 'j2']);

      await consumerA.disconnect();
      await waitFor(async () => {
        const described = await admin.describeGroups(['split']);
        return (
          described.groups[0]?.state === 'Stable' &&
          described.groups[0]?.members.length === 1
        );
      });
      await producer.send({ topic: 'jobs', messages: [{ value: 'j3' }] });
      await waitFor(() => committedA + committedB >= 4);
      assert.ok(consumedB.includes('j3'));
      assert.deepEqual([...consumedA, ...consumedB].sort(), ['j0', 'j1', 'j2', 'j3']);
    } finally {
      await consumerB.disconnect().catch(() => undefined);
      await consumerA.disconnect().catch(() => undefined);
      await producer.disconnect().catch(() => undefined);
      await admin.disconnect().catch(() => undefined);
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kafkajs consumers share a multi-partition topic and commit offsets per partition', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-partitions-'));
  const config = consumerConfig(dir);
  const server = createNovaServer(config);
  try {
    const info = await server.listen();
    assert.ok(info.kafka !== undefined);
    const kafka = kafkaClient(info.kafka.port, 'novadb-partition-test');
    const admin = kafka.admin();
    const producer = kafka.producer();
    const consumerA = kafka.consumer({
      groupId: 'shards',
      sessionTimeout: 8000,
      heartbeatInterval: 300,
      rebalanceTimeout: 6000,
      maxWaitTimeInMs: 100,
    });
    const consumerB = kafka.consumer({
      groupId: 'shards',
      sessionTimeout: 8000,
      heartbeatInterval: 300,
      rebalanceTimeout: 6000,
      maxWaitTimeInMs: 100,
    });
    try {
      await admin.connect();
      await admin.createTopics({
        topics: [{ topic: 'shards', numPartitions: 3, replicationFactor: 1 }],
        waitForLeaders: false,
      });
      const metadata = await admin.fetchTopicMetadata({ topics: ['shards'] });
      assert.deepEqual(
        metadata.topics[0]!.partitions.map((partition) => partition.partitionId),
        [0, 1, 2],
      );
      await producer.connect();
      const explicit = await producer.send({
        topic: 'shards',
        messages: [
          { partition: 0, value: 'p0-a' },
          { partition: 0, value: 'p0-b' },
          { partition: 1, value: 'p1-a' },
          { partition: 2, value: 'p2-a' },
          { partition: 2, value: 'p2-b' },
        ],
      });
      assert.deepEqual(
        explicit
          .map((entry) => [entry.partition, entry.errorCode, entry.baseOffset])
          .sort((left, right) => Number(left[0]) - Number(right[0])),
        [
          [0, 0, '0'],
          [1, 0, '0'],
          [2, 0, '0'],
        ],
      );
      const initialOffsets = await admin.fetchTopicOffsets('shards');
      assert.deepEqual(
        initialOffsets.map((entry) => [entry.partition, entry.high, entry.low]),
        [
          [0, '2', '0'],
          [1, '1', '0'],
          [2, '2', '0'],
        ],
      );

      const seen: string[] = [];
      let committed = 0;
      await consumerA.connect();
      await consumerA.subscribe({ topic: 'shards', fromBeginning: true });
      await consumerA.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          const body = message.value === null ? '' : message.value.toString();
          seen.push(`${partition}:${body}`);
          await consumerA.commitOffsets([
            { topic, partition, offset: String(Number(message.offset) + 1) },
          ]);
          committed += 1;
        },
      });
      await waitFor(() => committed >= 5);
      assert.deepEqual(
        [...seen].sort(),
        ['0:p0-a', '0:p0-b', '1:p1-a', '2:p2-a', '2:p2-b'],
      );

      await consumerB.connect();
      await consumerB.subscribe({ topic: 'shards', fromBeginning: true });
      await consumerB.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          const body = message.value === null ? '' : message.value.toString();
          seen.push(`${partition}:${body}`);
          await consumerB.commitOffsets([
            { topic, partition, offset: String(Number(message.offset) + 1) },
          ]);
          committed += 1;
        },
      });
      await waitFor(async () => {
        const described = await admin.describeGroups(['shards']);
        return (
          described.groups[0]?.state === 'Stable' &&
          described.groups[0]?.members.length === 2
        );
      });
      const keyed = Array.from({ length: 6 }, (_, index) => ({
        key: `key-${index}`,
        value: `keyed-${index}`,
      }));
      await producer.send({ topic: 'shards', messages: keyed });
      await waitFor(() => committed >= 11);
      assert.equal(seen.length, 11);
      assert.equal(new Set(seen).size, 11);
      const keyedSeen = seen
        .filter((entry) => entry.includes(':keyed-'))
        .map((entry) => entry.split(':'))
        .sort((left, right) => (left[1] as string).localeCompare(right[1] as string));
      assert.deepEqual(
        keyedSeen.map((entry) => entry[1]),
        ['keyed-0', 'keyed-1', 'keyed-2', 'keyed-3', 'keyed-4', 'keyed-5'],
      );
      for (const entry of keyedSeen) {
        assert.ok(['0', '1', '2'].includes(entry[0] as string));
      }
      const stored = await admin.fetchOffsets({ groupId: 'shards', topics: ['shards'] });
      const perPartition = stored[0]!.partitions
        .map((partition) => [partition.partition, Number(partition.offset)])
        .sort((left, right) => Number(left[0]) - Number(right[0]));
      assert.deepEqual(
        perPartition.map((entry) => entry[0]),
        [0, 1, 2],
      );
      assert.equal(
        perPartition.reduce((total, entry) => total + (entry[1] as number), 0),
        11,
      );
    } finally {
      await consumerB.disconnect().catch(() => undefined);
      await consumerA.disconnect().catch(() => undefined);
      await producer.disconnect().catch(() => undefined);
      await admin.disconnect().catch(() => undefined);
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
