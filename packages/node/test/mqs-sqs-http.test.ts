import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AddPermissionCommand,
  ChangeMessageVisibilityBatchCommand,
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ListQueueTagsCommand,
  ListQueuesCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  RemovePermissionCommand,
  SendMessageBatchCommand,
  SendMessageCommand,
  SetQueueAttributesCommand,
  SQSClient,
  TagQueueCommand,
  UntagQueueCommand,
} from '@aws-sdk/client-sqs';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

async function start(extensions?: Record<string, boolean>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-sqs-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(extensions === undefined ? {} : { extensions }),
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function clientFor(base: string): SQSClient {
  return new SQSClient({
    region: 'us-east-1',
    endpoint: base,
    credentials: { accessKeyId: 'test-key', secretAccessKey: 'test-secret' },
    maxAttempts: 1,
  });
}

async function expectSdkError(promise: Promise<unknown>, name: string, status: number): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    assert.equal(failure.name, name);
    assert.equal(failure.$metadata?.httpStatusCode, status);
    return;
  }
  assert.fail(`expected ${name}`);
}

test('official aws sdk speaks aws json to the mqs sqs surface', async () => {
  const server = await start();
  const client = clientFor(server.base);
  try {
    const created = await client.send(new CreateQueueCommand({
      QueueName: 'orders',
      Attributes: { VisibilityTimeout: '20' },
    }));
    const queueUrl = `${server.base}/mqs/default/orders`;
    assert.equal(created.QueueUrl, queueUrl);
    const again = await client.send(new CreateQueueCommand({ QueueName: 'orders' }));
    assert.equal(again.QueueUrl, queueUrl);
    await expectSdkError(
      client.send(new CreateQueueCommand({ QueueName: 'orders', Attributes: { VisibilityTimeout: '25' } })),
      'QueueNameExists',
      400,
    );

    const fetched = await client.send(new GetQueueUrlCommand({ QueueName: 'orders' }));
    assert.equal(fetched.QueueUrl, queueUrl);
    await expectSdkError(client.send(new GetQueueUrlCommand({ QueueName: 'missing' })), 'QueueDoesNotExist', 400);

    await client.send(new SetQueueAttributesCommand({ QueueUrl: queueUrl, Attributes: { VisibilityTimeout: '15' } }));
    const described = await client.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['All'] }));
    assert.equal(described.Attributes?.['VisibilityTimeout'], '15');
    assert.equal(described.Attributes?.['QueueArn'], 'arn:aws:sqs:novadb:default:orders');

    await client.send(new TagQueueCommand({ QueueUrl: queueUrl, Tags: { env: 'dev', team: 'core' } }));
    const tags = await client.send(new ListQueueTagsCommand({ QueueUrl: queueUrl }));
    assert.deepEqual(tags.Tags, { env: 'dev', team: 'core' });
    await client.send(new UntagQueueCommand({ QueueUrl: queueUrl, TagKeys: ['env'] }));
    const remaining = await client.send(new ListQueueTagsCommand({ QueueUrl: queueUrl }));
    assert.deepEqual(remaining.Tags, { team: 'core' });

    await client.send(new AddPermissionCommand({
      QueueUrl: queueUrl,
      Label: 'reader',
      AWSAccountIds: ['123456789012'],
      Actions: ['ReceiveMessage'],
    }));
    const withPolicy = await client.send(new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['Policy'],
    }));
    const policyText = withPolicy.Attributes?.['Policy'] ?? '';
    const policy = JSON.parse(policyText) as {
      Statement: { Sid: string; Principal: { AWS: string[] }; Action: string[] }[];
    };
    assert.equal(policy.Statement[0]?.Sid, 'reader');
    assert.deepEqual(policy.Statement[0]?.Principal.AWS, ['arn:aws:iam::123456789012:root']);
    assert.deepEqual(policy.Statement[0]?.Action, ['SQS:ReceiveMessage']);
    await expectSdkError(
      client.send(new AddPermissionCommand({
        QueueUrl: queueUrl,
        Label: 'tooManyActions',
        AWSAccountIds: ['123456789012'],
        Actions: [
          'SendMessage',
          'ReceiveMessage',
          'DeleteMessage',
          'PurgeQueue',
          'GetQueueUrl',
          'Seek',
          'TagQueue',
          'UntagQueue',
        ],
      })),
      'InvalidParameterValue',
      400,
    );
    await client.send(new RemovePermissionCommand({ QueueUrl: queueUrl, Label: 'reader' }));
    const afterRemove = await client.send(new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['Policy'],
    }));
    assert.equal(afterRemove.Attributes?.['Policy'], undefined);

    const sent = await client.send(new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: 'hello',
      MessageAttributes: { kind: { DataType: 'String', StringValue: 'alpha' } },
    }));
    assert.equal(sent.MessageId, 'msg-default-orders-1');
    assert.match(sent.MD5OfMessageBody ?? '', /^[0-9a-f]{32}$/);
    assert.match(sent.MD5OfMessageAttributes ?? '', /^[0-9a-f]{32}$/);

    const batch = await client.send(new SendMessageBatchCommand({
      QueueUrl: queueUrl,
      Entries: [
        { Id: 'a', MessageBody: 'one' },
        { Id: 'b', MessageBody: 'two' },
      ],
    }));
    assert.equal(batch.Successful?.length, 2);
    assert.equal(batch.Failed?.length, 0);

    const received = await client.send(new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 1,
      AttributeNames: ['All'],
      MessageAttributeNames: ['All'],
    }));
    const messages = received.Messages ?? [];
    assert.equal(messages.length, 3);
    assert.equal(messages[0]?.Body, 'hello');
    assert.equal(messages[0]?.Attributes?.['ApproximateReceiveCount'], '1');
    assert.equal(messages[0]?.MessageAttributes?.['kind']?.StringValue, 'alpha');
    assert.equal(messages[1]?.Body, 'one');
    assert.equal(messages[2]?.Body, 'two');

    const firstHandle = messages[0]?.ReceiptHandle ?? '';
    const secondHandle = messages[1]?.ReceiptHandle ?? '';
    const thirdHandle = messages[2]?.ReceiptHandle ?? '';
    await client.send(new ChangeMessageVisibilityCommand({
      QueueUrl: queueUrl,
      ReceiptHandle: firstHandle,
      VisibilityTimeout: 0,
    }));
    await client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: secondHandle }));
    await client.send(new ChangeMessageVisibilityBatchCommand({
      QueueUrl: queueUrl,
      Entries: [{ Id: 'v1', ReceiptHandle: thirdHandle, VisibilityTimeout: 0 }],
    }));
    const deleteBatch = await client.send(new DeleteMessageBatchCommand({
      QueueUrl: queueUrl,
      Entries: [
        { Id: 'd1', ReceiptHandle: thirdHandle },
        { Id: 'd2', ReceiptHandle: 'bogus' },
      ],
    }));
    assert.deepEqual(deleteBatch.Successful?.map((entry) => entry.Id), ['d1']);
    assert.equal(deleteBatch.Failed?.[0]?.Code, 'ReceiptHandleIsInvalid');

    await client.send(new PurgeQueueCommand({ QueueUrl: queueUrl }));
    const drained = await client.send(new ReceiveMessageCommand({ QueueUrl: queueUrl }));
    assert.equal((drained.Messages ?? []).length, 0);

    const fifo = await client.send(new CreateQueueCommand({
      QueueName: 'work.fifo',
      Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'true' },
    }));
    const fifoUrl = fifo.QueueUrl ?? '';
    const fifoSent = await client.send(new SendMessageCommand({
      QueueUrl: fifoUrl,
      MessageBody: 'fifo payload',
      MessageGroupId: 'g1',
    }));
    assert.equal(fifoSent.SequenceNumber, '00000000000000000001');
    const fifoDuplicate = await client.send(new SendMessageCommand({
      QueueUrl: fifoUrl,
      MessageBody: 'fifo payload',
      MessageGroupId: 'g1',
    }));
    assert.equal(fifoDuplicate.MessageId, fifoSent.MessageId);
    await expectSdkError(
      client.send(new SendMessageCommand({ QueueUrl: fifoUrl, MessageBody: 'no group' })),
      'MissingParameter',
      400,
    );
    const fifoReceived = await client.send(new ReceiveMessageCommand({ QueueUrl: fifoUrl }));
    assert.equal(fifoReceived.Messages?.[0]?.Attributes?.['MessageGroupId'], 'g1');
    assert.match(fifoReceived.Messages?.[0]?.Attributes?.['MessageDeduplicationId'] ?? '', /^[0-9a-f]{64}$/);

    await client.send(new CreateQueueCommand({ QueueName: 'tiny', Attributes: { MaximumMessageSize: '1024' } }));
    await expectSdkError(
      client.send(new SendMessageCommand({
        QueueUrl: `${server.base}/mqs/default/tiny`,
        MessageBody: 'x'.repeat(2000),
      })),
      'MessageTooLong',
      400,
    );
    await client.send(new DeleteQueueCommand({ QueueUrl: `${server.base}/mqs/default/tiny` }));

    const listed = await client.send(new ListQueuesCommand({ QueueNamePrefix: 'ord' }));
    assert.deepEqual(listed.QueueUrls, [queueUrl]);
  } finally {
    client.destroy();
    await server.close();
  }
});

test('sqs query xml wire shares state and isolates tenants over real http', async () => {
  const server = await start();
  try {
    const create = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-nova-tenant': 'acme',
      },
      body:
        'Action=CreateQueue&QueueName=alpha&Version=2012-11-05' +
        '&Attribute.1.Name=VisibilityTimeout&Attribute.1.Value=30' +
        '&Tag.1.Key=team&Tag.1.Value=core',
    });
    const createText = await create.text();
    assert.equal(create.status, 200);
    assert.equal(create.headers.get('content-type'), 'text/xml; charset=utf-8');
    assert.match(create.headers.get('x-amzn-requestid') ?? '', /^req-[0-9a-f]{8}$/);
    assert.ok(createText.startsWith('<?xml version="1.0"?><CreateQueueResponse'));
    assert.ok(createText.includes(`<QueueUrl>${server.base}/mqs/acme/alpha</QueueUrl>`));

    const queueUrl = `${server.base}/mqs/acme/alpha`;
    const send = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-nova-tenant': 'acme',
      },
      body: `Action=SendMessage&QueueUrl=${encodeURIComponent(queueUrl)}&MessageBody=from+xml`,
    });
    const sendText = await send.text();
    assert.equal(send.status, 200);
    assert.ok(sendText.includes('<SendMessageResult>'));
    assert.ok(sendText.includes('<MessageId>msg-acme-alpha-1</MessageId>'));

    const receive = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.0',
        'x-amz-target': 'AmazonSQS.ReceiveMessage',
        'x-nova-tenant': 'acme',
      },
      body: JSON.stringify({ QueueUrl: queueUrl, MaxNumberOfMessages: 1 }),
    });
    const receiveBody = (await receive.json()) as { Messages: { Body: string }[] };
    assert.equal(receive.status, 200);
    assert.equal(receiveBody.Messages[0]?.Body, 'from xml');

    const isolated = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.0',
        'x-amz-target': 'AmazonSQS.ListQueues',
        'x-nova-tenant': 'beta',
      },
      body: JSON.stringify({}),
    });
    const isolatedBody = (await isolated.json()) as { QueueUrls?: string[] };
    assert.equal(isolated.status, 200);
    assert.equal(isolatedBody.QueueUrls?.length ?? 0, 0);

    const acmeList = await fetch(`${server.base}/?Action=ListQueues`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-nova-tenant': 'acme',
      },
    });
    const acmeListText = await acmeList.text();
    assert.equal(acmeList.status, 200);
    assert.ok(acmeListText.includes(`<QueueUrl>${queueUrl}</QueueUrl>`));

    const tags = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-nova-tenant': 'acme',
      },
      body: `Action=ListQueueTags&QueueUrl=${encodeURIComponent(queueUrl)}`,
    });
    const tagsText = await tags.text();
    assert.ok(tagsText.includes('<Tag><Key>team</Key><Value>core</Value></Tag>'));

    const added = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-nova-tenant': 'acme',
      },
      body:
        `Action=AddPermission&QueueUrl=${encodeURIComponent(queueUrl)}&Label=team` +
        '&AWSAccountId.2=210987654321&ActionName.2=ReceiveMessage' +
        '&AWSAccountId.1=123456789012&ActionName.1=SendMessage',
    });
    const addedText = await added.text();
    assert.equal(added.status, 200);
    assert.ok(addedText.includes('<AddPermissionResponse'));
    assert.ok(!addedText.includes('<AddPermissionResult>'));
    const policyReply = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.0',
        'x-amz-target': 'AmazonSQS.GetQueueAttributes',
        'x-nova-tenant': 'acme',
      },
      body: JSON.stringify({ QueueUrl: queueUrl, AttributeNames: ['Policy'] }),
    });
    const policyBody = (await policyReply.json()) as { Attributes?: { Policy?: string } };
    const policy = JSON.parse(policyBody.Attributes?.Policy ?? '{}') as {
      Statement?: { Sid?: string; Principal?: { AWS?: string[] } }[];
    };
    assert.equal(policy.Statement?.[0]?.Sid, 'team');
    assert.deepEqual(policy.Statement?.[0]?.Principal?.AWS, [
      'arn:aws:iam::123456789012:root',
      'arn:aws:iam::210987654321:root',
    ]);
    const removed = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-nova-tenant': 'acme',
      },
      body: `Action=RemovePermission&QueueUrl=${encodeURIComponent(queueUrl)}&Label=team`,
    });
    const removedText = await removed.text();
    assert.equal(removed.status, 200);
    assert.ok(removedText.includes('<RemovePermissionResponse'));

    const xmlFailure = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-nova-tenant': 'acme',
      },
      body: `Action=SendMessage&QueueUrl=${encodeURIComponent(queueUrl)}`,
    });
    const xmlFailureText = await xmlFailure.text();
    assert.equal(xmlFailure.status, 400);
    assert.ok(xmlFailureText.includes('<ErrorResponse'));
    assert.ok(xmlFailureText.includes('<Code>MissingParameter</Code>'));

    const jsonFailure = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.0',
        'x-amz-target': 'AmazonSQS.Frobnicate',
        'x-nova-tenant': 'acme',
      },
      body: '{}',
    });
    const jsonFailureBody = (await jsonFailure.json()) as { __type: string };
    assert.equal(jsonFailure.status, 400);
    assert.equal(jsonFailureBody.__type, 'com.amazonaws.sqs#InvalidAction');
    assert.equal(jsonFailure.headers.get('x-amzn-query-error'), 'InvalidAction;Sender');
    assert.match(jsonFailure.headers.get('x-amzn-requestid') ?? '', /^req-[0-9a-f]{8}$/);

    const badTarget = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.0',
        'x-amz-target': 'AmazonGhost.ListQueues',
        'x-nova-tenant': 'acme',
      },
      body: '{}',
    });
    const badTargetBody = (await badTarget.json()) as { __type: string };
    assert.equal(badTarget.status, 400);
    assert.equal(badTargetBody.__type, 'com.amazonaws.sqs#InvalidAction');
  } finally {
    await server.close();
  }
});

test('disabling the mqs extension removes the sqs protocol route', async () => {
  const server = await start({ mqs: false });
  try {
    const response = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.0',
        'x-amz-target': 'AmazonSQS.CreateQueue',
      },
      body: JSON.stringify({ QueueName: 'orders' }),
    });
    const body = (await response.json()) as { code: string };
    assert.equal(response.status, 404);
    assert.equal(body.code, 'E_NOT_FOUND');

    const form = await fetch(`${server.base}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'Action=ListQueues',
    });
    assert.equal(form.status, 404);
  } finally {
    await server.close();
  }
});

test('official aws sdk receive long-polls over http until a message arrives', async () => {
  const server = await start();
  const client = clientFor(server.base);
  try {
    const created = await client.send(new CreateQueueCommand({ QueueName: 'orders' }));
    const queueUrl = created.QueueUrl ?? '';
    const started = Date.now();
    const pending = client.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, WaitTimeSeconds: 2 }));
    setTimeout(() => {
      void client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: 'live' }));
    }, 80);
    const received = await pending;
    const elapsed = Date.now() - started;
    assert.equal(received.Messages?.length, 1);
    assert.equal(received.Messages?.[0]?.Body, 'live');
    assert.equal(elapsed >= 50 && elapsed < 2500, true);
    const timedOut = await client.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, WaitTimeSeconds: 1 }));
    assert.equal((timedOut.Messages ?? []).length, 0);
  } finally {
    client.destroy();
    await server.close();
  }
});
