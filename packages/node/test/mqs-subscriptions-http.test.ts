import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface Running {
  base: string;
  server: NovaServer;
}

interface HttpJson {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function listen(dir: string): Promise<Running> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return { base: `http://${host}:${port}`, server };
}

async function post(url: string, body?: unknown): Promise<HttpJson> {
  const init: RequestInit = { method: 'POST', headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

async function get(url: string): Promise<HttpJson> {
  const response = await fetch(url);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function sqs(base: string, action: string, payload: Record<string, unknown>): Promise<HttpJson> {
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

test('pubsub subscription rest shares the sqs queue log with independent fan-out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-sub-'));
  const running = await listen(dir);
  try {
    const { base } = running;
    const created = await post(`${base}/v1/projects/default/subscriptions`, {
      id: 'sub-a',
      topic: 'orders',
      filter: 'attributes.kind="a"',
      ackDeadlineSeconds: 15,
    });
    assert.equal(created.status, 404);
    assert.equal(created.body['code'], 'E_RESOURCE_NOT_FOUND');
    const topic = await post(`${base}/v1/projects/default/topics/orders`, {});
    assert.equal(topic.status, 200);
    const subA = await post(`${base}/v1/projects/default/subscriptions`, {
      id: 'sub-a',
      topic: 'orders',
      filter: 'attributes.kind="a"',
      ackDeadlineSeconds: 15,
    });
    assert.equal(subA.status, 200);
    assert.equal((subA.body['results'] as Record<string, unknown>)['filter'], 'attributes.kind="a"');
    const subB = await post(`${base}/v1/projects/default/subscriptions/sub-b`, { topic: 'orders' });
    assert.equal(subB.status, 200);

    const sent = await sqs(base, 'SendMessage', {
      QueueUrl: 'orders',
      MessageBody: 'one',
      MessageAttributes: { kind: { DataType: 'String', StringValue: 'a' } },
    });
    assert.equal(sent.status, 200);
    await sqs(base, 'SendMessage', {
      QueueUrl: 'orders',
      MessageBody: 'two',
      MessageAttributes: { kind: { DataType: 'String', StringValue: 'b' } },
    });
    await sqs(base, 'SendMessage', {
      QueueUrl: 'orders',
      MessageBody: 'three',
      MessageAttributes: { kind: { DataType: 'String', StringValue: 'a' } },
    });

    const pullA = await post(`${base}/v1/projects/default/subscriptions/sub-a:pull`, { maxMessages: 5 });
    assert.equal(pullA.status, 200);
    const pulled = (pullA.body['results'] as { messages: Record<string, unknown>[] }).messages;
    assert.deepEqual(
      pulled.map((message) => message['body']),
      ['one', 'three'],
    );
    assert.equal(pulled[0]?.['receiveCount'], 1);
    assert.equal(
      (pulled[0]?.['messageAttributes'] as Record<string, Record<string, string>>)['kind']?.['StringValue'],
      'a',
    );
    const firstAckId = pulled[0]!['ackId'] as string;
    const secondAckId = pulled[1]!['ackId'] as string;

    const acked = await post(`${base}/v1/projects/default/subscriptions/sub-a:acknowledge`, {
      ackIds: [firstAckId],
    });
    assert.deepEqual(acked.body['results'], { acknowledged: 1 });
    const empty = await post(`${base}/v1/projects/default/subscriptions/sub-a:pull`, {});
    assert.deepEqual((empty.body['results'] as { messages: unknown[] }).messages, []);

    const modified = await post(`${base}/v1/projects/default/subscriptions/sub-a:modifyAckDeadline`, {
      ackIds: [secondAckId],
      ackDeadlineSeconds: 0,
    });
    assert.deepEqual(modified.body['results'], { modified: 1 });
    const redelivered = await post(`${base}/v1/projects/default/subscriptions/sub-a:pull`, { maxMessages: 5 });
    const redeliveredMessages = (redelivered.body['results'] as { messages: Record<string, unknown>[] }).messages;
    assert.equal(redeliveredMessages.length, 1);
    assert.equal(redeliveredMessages[0]?.['body'], 'three');
    assert.equal(redeliveredMessages[0]?.['receiveCount'], 2);

    const replay = await post(`${base}/v1/projects/default/subscriptions/sub-a:seek`, { offset: 0 });
    assert.deepEqual(replay.body['results'], { seekedTo: 0, replayableAcked: 0 });
    const snapshot = await post(`${base}/v1/projects/default/snapshots/snap-zero`, { subscription: 'sub-a' });
    assert.equal((snapshot.body['results'] as Record<string, unknown>)['watermark'], 0);

    const replayed = await post(`${base}/v1/projects/default/subscriptions/sub-a:pull`, { maxMessages: 5 });
    const replayedMessages = (replayed.body['results'] as { messages: Record<string, unknown>[] }).messages;
    assert.deepEqual(
      replayedMessages.map((message) => message['body']),
      ['one', 'three'],
    );
    const ackThird = await post(`${base}/v1/projects/default/subscriptions/sub-a:acknowledge`, {
      ackIds: [replayedMessages[1]!['ackId']],
    });
    assert.deepEqual(ackThird.body['results'], { acknowledged: 1 });
    const seekSnapshot = await post(`${base}/v1/projects/default/subscriptions/sub-a:seek`, {
      snapshot: 'snap-zero',
    });
    assert.deepEqual(seekSnapshot.body['results'], { seekedTo: 0, replayableAcked: 2 });
    const restoredCursor = await get(`${base}/v1/projects/default/subscriptions/sub-a`);
    assert.equal((restoredCursor.body['results'] as Record<string, unknown>)['watermark'], 0);
    assert.equal((restoredCursor.body['results'] as Record<string, unknown>)['ackedCount'], 0);

    const pullB = await post(`${base}/v1/projects/default/subscriptions/sub-b:pull`, { maxMessages: 10 });
    assert.equal((pullB.body['results'] as { messages: unknown[] }).messages.length, 3);
    const received = await sqs(base, 'ReceiveMessage', { QueueUrl: 'orders', MaxNumberOfMessages: 10 });
    assert.equal((received.body['Messages'] as unknown[]).length, 3);

    const listed = await get(`${base}/v1/projects/default/subscriptions`);
    assert.equal((listed.body['results'] as { subscriptions: unknown[] }).subscriptions.length, 2);
    const described = await get(`${base}/v1/projects/default/subscriptions/sub-a`);
    assert.equal((described.body['results'] as Record<string, unknown>)['filter'], 'attributes.kind="a"');
    const patched = await fetch(`${base}/v1/projects/default/subscriptions/sub-a`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ackDeadlineSeconds: 25 }),
    });
    assert.equal(((await patched.json()) as { results: Record<string, unknown> }).results['ackDeadlineSeconds'], 25);
    const removed = await fetch(`${base}/v1/projects/default/subscriptions/sub-b`, { method: 'DELETE' });
    assert.deepEqual(((await removed.json()) as { results: unknown }).results, { removed: true });

    const beyond = await post(`${base}/v1/projects/default/subscriptions/sub-a:seek`, { offset: 99 });
    assert.equal(beyond.status, 422);
    assert.equal(beyond.body['code'], 'E_MQS_SEEK_BEYOND_RETENTION');
    const missingSnapshot = await post(`${base}/v1/projects/default/subscriptions/sub-a:seek`, {
      snapshot: 'absent',
    });
    assert.equal(missingSnapshot.status, 404);
    assert.equal(missingSnapshot.body['code'], 'E_MQS_SNAPSHOT_NOT_FOUND');
    const badAck = await post(`${base}/v1/projects/default/subscriptions/sub-a:acknowledge`, {
      ackIds: ['ghost'],
    });
    assert.equal(badAck.status, 422);
    assert.equal(badAck.body['code'], 'E_MQS_BAD_REQUEST');
    const unknownSub = await post(`${base}/v1/projects/default/subscriptions/missing:pull`, {});
    assert.equal(unknownSub.status, 404);
    assert.equal(unknownSub.body['code'], 'E_RESOURCE_NOT_FOUND');
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mqs queue state, subscriptions, snapshots and leases survive a server restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-restart-'));
  try {
    const first = await listen(dir);
    try {
      assert.equal((await sqs(first.base, 'CreateQueue', { QueueName: 'persist' })).status, 200);
      const subscription = await post(`${first.base}/v1/projects/default/subscriptions`, {
        id: 'sub-p',
        topic: 'persist',
        filter: 'attributes.kind="x"',
      });
      assert.equal(subscription.status, 200);
      await sqs(first.base, 'SendMessage', {
        QueueUrl: 'persist',
        MessageBody: 'kept-one',
        MessageAttributes: { kind: { DataType: 'String', StringValue: 'x' } },
      });
      await sqs(first.base, 'SendMessage', {
        QueueUrl: 'persist',
        MessageBody: 'kept-two',
        MessageAttributes: { kind: { DataType: 'String', StringValue: 'x' } },
      });
      const received = await sqs(first.base, 'ReceiveMessage', { QueueUrl: 'persist', MaxNumberOfMessages: 10 });
      assert.equal((received.body['Messages'] as unknown[]).length, 2);
      const snapshot = await post(`${first.base}/v1/projects/default/snapshots/snap-p`, { subscription: 'sub-p' });
      assert.equal(snapshot.status, 200);
      const permission = await sqs(first.base, 'AddPermission', {
        QueueUrl: 'persist',
        Label: 'survivor',
        AWSAccountIds: ['123456789012'],
        Actions: ['SendMessage'],
      });
      assert.equal(permission.status, 200);
    } finally {
      await first.server.close();
    }

    const second = await listen(dir);
    try {
      const listed = await sqs(second.base, 'ListQueues', {});
      assert.deepEqual(listed.body['QueueUrls'], [`${second.base}/mqs/default/persist`]);
      const attrs = await sqs(second.base, 'GetQueueAttributes', { QueueUrl: 'persist' });
      const attributes = attrs.body['Attributes'] as Record<string, string>;
      assert.equal(attributes['ApproximateNumberOfMessagesNotVisible'], '2');
      assert.equal(attributes['ApproximateNumberOfMessages'], '0');
      const policy = JSON.parse(attributes['Policy'] ?? '{}') as { Statement: { Sid: string }[] };
      assert.deepEqual(policy.Statement.map((statement) => statement.Sid), ['survivor']);
      const hidden = await sqs(second.base, 'ReceiveMessage', { QueueUrl: 'persist', MaxNumberOfMessages: 10 });
      assert.deepEqual(hidden.body['Messages'], []);
      const described = await get(`${second.base}/v1/projects/default/subscriptions/sub-p`);
      assert.equal((described.body['results'] as Record<string, unknown>)['filter'], 'attributes.kind="x"');
      const pulled = await post(`${second.base}/v1/projects/default/subscriptions/sub-p:pull`, { maxMessages: 10 });
      const messages = (pulled.body['results'] as { messages: Record<string, unknown>[] }).messages;
      assert.deepEqual(
        messages.map((message) => message['body']),
        ['kept-one', 'kept-two'],
      );
      const seek = await post(`${second.base}/v1/projects/default/subscriptions/sub-p:seek`, {
        snapshot: 'snap-p',
      });
      assert.deepEqual(seek.body['results'], { seekedTo: 0, replayableAcked: 0 });
    } finally {
      await second.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
