import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompressionTypes, Kafka, logLevel } from 'kafkajs';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';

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
