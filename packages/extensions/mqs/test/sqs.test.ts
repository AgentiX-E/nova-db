import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SqsActionError,
  SqsWireError,
  createMqsGateway,
  createMqsGovernance,
  createMqsStore,
  createSqsPlane,
  encodeJsonError,
  encodeJsonReply,
  encodeXmlError,
  encodeXmlReply,
  escapeXml,
  parseSqsInbound,
  readHeader,
  validateQueueName,
} from '../src/index.ts';
import { mountMqsGateway, testAuthzPrimitives, testGatewayOptions } from './authz-harness.ts';
import type { MqsHttpContext, MqsHttpReply } from '../src/index.ts';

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

function expectWireError(fn: () => unknown, code: string): SqsWireError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SqsWireError, `expected SqsWireError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected SqsWireError(${code})`);
}

function makePlane(start = 1_000_000) {
  let clock = start;
  return {
    plane: createSqsPlane({ now: () => clock }),
    advance(ms: number): void {
      clock += ms;
    },
    at(): number {
      return clock;
    },
  };
}

test('wire header lookup, JSON and Query inbound detection', () => {
  assert.equal(readHeader(undefined, 'x-amz-target'), undefined);
  assert.equal(readHeader({ 'x-amz-target': 'AmazonSQS.CreateQueue' }, 'x-amz-target'), 'AmazonSQS.CreateQueue');
  assert.equal(readHeader({ 'x-amz-target': 'AmazonSQS.SendMessage' }, 'X-Amz-Target'), 'AmazonSQS.SendMessage');
  assert.equal(
    readHeader({ 'x-amz-target': ['AmazonSQS.ListQueues', 'ignored'] }, 'x-amz-target'),
    'AmazonSQS.ListQueues',
  );

  const json = parseSqsInbound({ 'x-amz-target': 'AmazonSQS.CreateQueue' }, { QueueName: 'orders' }, undefined);
  assert.equal(json.protocol, 'json');
  assert.equal(json.action, 'CreateQueue');
  assert.deepEqual(json.params, { QueueName: 'orders' });
  assert.match(json.requestId, /^req-[0-9a-f]{8}$/);

  const emptyJson = parseSqsInbound({ 'x-amz-target': ['AmazonSQS.ListQueues'] }, undefined, undefined);
  assert.equal(emptyJson.action, 'ListQueues');
  assert.deepEqual(emptyJson.params, {});

  expectWireError(() => parseSqsInbound({ 'x-amz-target': 'AmazonLambda.SendMessage' }, {}, undefined), 'InvalidAction');
  expectWireError(() => parseSqsInbound({ 'x-amz-target': 'AmazonSQS.' }, {}, undefined), 'MissingAction');
  expectWireError(
    () => parseSqsInbound({ 'x-amz-target': 'AmazonSQS.CreateQueue' }, ['not-an-object'], undefined),
    'InvalidParameterValue',
  );
  expectWireError(
    () => parseSqsInbound({ 'x-amz-target': 'AmazonSQS.CreateQueue' }, 'text', undefined),
    'InvalidParameterValue',
  );

  const query = parseSqsInbound(
    { 'content-type': 'application/x-www-form-urlencoded' },
    { Action: 'CreateQueue', QueueName: 'orders', Extra: 7 as unknown as string },
    undefined,
  );
  assert.equal(query.protocol, 'query');
  assert.equal(query.action, 'CreateQueue');
  assert.deepEqual(query.params, { QueueName: 'orders' });

  const fromUrl = parseSqsInbound(
    undefined,
    undefined,
    new URL('http://localhost/?Action=GetQueueUrl&QueueName=orders&Version=2012-11-05'),
  );
  assert.equal(fromUrl.protocol, 'query');
  assert.equal(fromUrl.action, 'GetQueueUrl');
  assert.deepEqual(fromUrl.params, { QueueName: 'orders' });

  const merged = parseSqsInbound(
    {},
    { Action: 'ListQueues' },
    new URL('http://localhost/?Action=Ignored&QueueNamePrefix=alpha'),
  );
  assert.equal(merged.action, 'ListQueues');
  assert.deepEqual(merged.params, { QueueNamePrefix: 'alpha' });

  expectWireError(() => parseSqsInbound({}, {}, undefined), 'MissingAction');
  expectWireError(() => parseSqsInbound({}, { Action: '' }, undefined), 'MissingAction');
  expectWireError(() => parseSqsInbound({ 'x-amz-target': '' }, {}, undefined), 'MissingAction');
});

test('query parameter decoding covers indexed collections', () => {
  const url = new URL('http://localhost/');
  const q = url.searchParams;
  q.set('Action', 'CreateQueue');
  q.set('Attribute.1.Name', 'VisibilityTimeout');
  q.set('Attribute.1.Value', '45');
  q.set('Attribute.2.Name', 'DelaySeconds');
  q.set('Attribute.4.Value', 'orphan');
  q.set('Tag.1.Key', 'team');
  q.set('Tag.1.Value', 'core');
  q.set('Tag.2.Value', 'orphan');
  q.set('TagKey.1', 'a');
  q.set('TagKeys.1', 'b');
  q.set('AttributeName.1', 'All');
  q.set('MessageAttributeName.1', 'm1');
  q.set('MessageAttribute.1.Name', 'k1');
  q.set('MessageAttribute.1.Value.DataType', 'String');
  q.set('MessageAttribute.1.Value.StringValue', 'v1');
  q.set('MessageAttribute.2.Name', 'orphan-name');
  q.set('MessageAttribute.3.Value.DataType', 'String');
  q.set('Version', '2012-11-05');
  const decoded = parseSqsInbound(undefined, undefined, url);
  assert.deepEqual(decoded.params, {
    Attributes: { VisibilityTimeout: '45' },
    Tags: { team: 'core' },
    TagKeys: ['a', 'b'],
    AttributeNames: ['All'],
    MessageAttributeNames: ['m1'],
    MessageAttributes: { k1: { DataType: 'String', StringValue: 'v1' } },
  });

  const batchUrl = new URL('http://localhost/');
  const b = batchUrl.searchParams;
  b.set('Action', 'SendMessageBatch');
  b.set('SendMessageBatchRequestEntry.10.Id', 'ten');
  b.set('SendMessageBatchRequestEntry.10.MessageBody', 'body-10');
  b.set('SendMessageBatchRequestEntry.10.MessageAttribute.1.Name', 'bn');
  b.set('SendMessageBatchRequestEntry.10.MessageAttribute.1.Value.DataType', 'String');
  b.set('SendMessageBatchRequestEntry.10.MessageAttribute.1.Value.StringValue', 'bv');
  b.set('SendMessageBatchRequestEntry.2.Id', 'two');
  b.set('SendMessageBatchRequestEntry.2.MessageBody', 'body-2');
  const batch = parseSqsInbound(undefined, undefined, batchUrl);
  assert.deepEqual(batch.params, {
    Entries: [
      { Id: 'two', MessageBody: 'body-2' },
      {
        Id: 'ten',
        MessageBody: 'body-10',
        MessageAttributes: { bn: { DataType: 'String', StringValue: 'bv' } },
      },
    ],
  });

  const deleteUrl = new URL('http://localhost/?Action=DeleteMessageBatch');
  deleteUrl.searchParams.set('DeleteMessageBatchRequestEntry.1.Id', 'd1');
  deleteUrl.searchParams.set('DeleteMessageBatchRequestEntry.1.ReceiptHandle', 'h1');
  const del = parseSqsInbound(undefined, undefined, deleteUrl);
  assert.deepEqual(del.params, { Entries: [{ Id: 'd1', ReceiptHandle: 'h1' }] });

  const visUrl = new URL('http://localhost/?Action=ChangeMessageVisibilityBatch');
  visUrl.searchParams.set('ChangeMessageVisibilityBatchRequestEntry.1.Id', 'v1');
  visUrl.searchParams.set('ChangeMessageVisibilityBatchRequestEntry.1.ReceiptHandle', 'h1');
  visUrl.searchParams.set('ChangeMessageVisibilityBatchRequestEntry.1.VisibilityTimeout', '5');
  const vis = parseSqsInbound(undefined, undefined, visUrl);
  assert.deepEqual(vis.params, {
    Entries: [{ Id: 'v1', ReceiptHandle: 'h1', VisibilityTimeout: '5' }],
  });

  const plain = parseSqsInbound({}, { Action: 'ListQueues' }, undefined);
  assert.deepEqual(plain.params, {});
});

test('json and xml wire encoders produce protocol-shaped replies', () => {
  const jsonReply = encodeJsonReply({ QueueUrl: 'http://localhost/mqs/acme/q' }, 'req-json');
  assert.equal(jsonReply.status, 200);
  assert.equal(jsonReply.contentType, 'application/x-amz-json-1.0');
  assert.equal(jsonReply.headers['x-amzn-requestid'], 'req-json');
  assert.deepEqual(JSON.parse(jsonReply.body), { QueueUrl: 'http://localhost/mqs/acme/q' });
  assert.equal(encodeJsonReply(undefined, 'req-empty').body, '{}');

  const jsonError = encodeJsonError(new SqsWireError('QueueDoesNotExist', 'missing', 400), 'req-err');
  assert.equal(jsonError.status, 400);
  assert.equal(jsonError.headers['x-amzn-query-error'], 'QueueDoesNotExist;Sender');
  assert.equal(jsonError.headers['x-amzn-requestid'], 'req-err');
  assert.deepEqual(JSON.parse(jsonError.body), {
    __type: 'com.amazonaws.sqs#QueueDoesNotExist',
    message: 'missing',
    Message: 'missing',
  });

  const xml = encodeXmlReply(
    'ReceiveMessage',
    {
      Messages: [
        {
          MessageId: 'm1',
          ReceiptHandle: 'h1',
          MD5OfBody: 'abc',
          Body: 'a < b & c',
          Attributes: { ApproximateReceiveCount: '1', MessageGroupId: 'g' },
          MessageAttributes: {
            k1: { DataType: 'String', StringValue: 'v1', BinaryValue: undefined },
            k2: 'flat',
          },
        },
      ],
      Failed: undefined,
    },
    'req-xml',
  );
  assert.equal(xml.status, 200);
  assert.equal(xml.contentType, 'text/xml; charset=utf-8');
  assert.equal(xml.headers['x-amzn-requestid'], 'req-xml');
  assert.match(xml.body, /^<\?xml version="1\.0"\?><ReceiveMessageResponse/);
  assert.ok(xml.body.includes(
    '<ReceiveMessageResult><Messages><Message><MessageId>m1</MessageId>' +
      '<ReceiptHandle>h1</ReceiptHandle><MD5OfBody>abc</MD5OfBody>' +
      '<Body>a &lt; b &amp; c</Body>' +
      '<Attributes><Attribute><Name>ApproximateReceiveCount</Name><Value>1</Value></Attribute>' +
      '<Attribute><Name>MessageGroupId</Name><Value>g</Value></Attribute></Attributes>' +
      '<MessageAttributes><MessageAttribute><Name>k1</Name>' +
      '<Value><DataType>String</DataType><StringValue>v1</StringValue></Value></MessageAttribute>' +
      '<MessageAttribute><Name>k2</Name><Value></Value></MessageAttribute></MessageAttributes>' +
      '</Message></Messages></ReceiveMessageResult>' +
      '<ResponseMetadata><RequestId>req-xml</RequestId></ResponseMetadata></ReceiveMessageResponse>',
  ));
  assert.equal(xml.body.includes('Failed'), false);

  const listXml = encodeXmlReply(
    'ListQueues',
    { QueueUrls: ['u1', 'u2'], NextToken: 'n1' },
    'req-list',
  );
  assert.ok(listXml.body.includes(
    '<ListQueuesResult><QueueUrls><QueueUrl>u1</QueueUrl><QueueUrl>u2</QueueUrl></QueueUrls>' +
      '<NextToken>n1</NextToken></ListQueuesResult>',
  ));

  const tagsXml = encodeXmlReply('ListQueueTags', { Tags: { 'a&b': 'c<d' } }, 'req-tags');
  assert.ok(tagsXml.body.includes(
    '<ListQueueTagsResult><Tags><Tag><Key>a&amp;b</Key><Value>c&lt;d</Value></Tag></Tags></ListQueueTagsResult>',
  ));

  const emptyXml = encodeXmlReply('DeleteQueue', {}, 'req-empty');
  assert.equal(emptyXml.body.includes('Result>'), false);
  assert.ok(emptyXml.body.includes('<ResponseMetadata><RequestId>req-empty</RequestId></ResponseMetadata>'));

  const scalarXml = encodeXmlReply('Ping', 'pong', 'req-scalar');
  assert.equal(scalarXml.body.includes('Result>'), false);

  const undefinedOnly = encodeXmlReply('Ping', { Gone: undefined }, 'req-undef');
  assert.equal(undefinedOnly.body.includes('Result>'), false);

  const oddResult = encodeXmlReply(
    'Odd',
    { Attributes: 'raw', MessageAttributes: ['x'], Tags: 5, Items: ['a', 'b'] },
    'req-odd',
  );
  assert.ok(oddResult.body.includes('<Attributes>raw</Attributes>'));
  assert.ok(oddResult.body.includes('<MessageAttributes><member>x</member></MessageAttributes>'));
  assert.ok(oddResult.body.includes('<Tags>5</Tags>'));
  assert.ok(oddResult.body.includes('<Items><member>a</member><member>b</member></Items>'));

  const xmlError = encodeXmlError(new SqsWireError('InvalidAction', 'bad <action>', 400), 'req-bad');
  assert.equal(xmlError.status, 400);
  assert.equal(xmlError.headers['x-amzn-requestid'], 'req-bad');
  assert.ok(xmlError.body.includes(
    '<ErrorResponse xmlns="http://queue.amazonaws.com/doc/2012-11-05/">' +
      '<Error><Type>Sender</Type><Code>InvalidAction</Code>' +
      '<Message>bad &lt;action&gt;</Message></Error>' +
      '<RequestId>req-bad</RequestId></ErrorResponse>',
  ));

  assert.equal(
    escapeXml(`&<>"'`),
    '&amp;&lt;&gt;&quot;&apos;',
  );
});

test('sqs plane validates queue names and lifecycle actions', () => {
  assert.equal(validateQueueName('orders'), 'orders');
  assert.equal(validateQueueName('jobs.fifo'), 'jobs.fifo');
  expectSqsError(() => validateQueueName(''), 'InvalidParameterValue');
  expectSqsError(() => validateQueueName('bad name'), 'InvalidParameterValue');
  expectSqsError(() => validateQueueName(`${'a'.repeat(77)}`), 'InvalidParameterValue');
  expectSqsError(() => validateQueueName(42), 'InvalidParameterValue');

  const { plane } = makePlane();
  expectSqsError(() => plane.dispatch('', 'host', 'ListQueues', {}), 'InvalidParameterValue');

  const created = plane.dispatch('acme', 'gw.local:8080', 'CreateQueue', {
    QueueName: 'orders',
    Attributes: {
      VisibilityTimeout: '45',
      DelaySeconds: '5',
      MaximumMessageSize: '2048',
      MessageRetentionPeriod: '600',
      ReceiveMessageWaitTimeSeconds: '2',
      ContentBasedDeduplication: 'true',
    },
    Tags: { team: 'core' },
  });
  assert.deepEqual(created, { QueueUrl: 'urn:novadb:mqs:orders:default' });
  assert.deepEqual(plane.dispatch('acme', 'gw.local:8080', 'CreateQueue', { QueueName: 'orders' }), {
    QueueUrl: 'urn:novadb:mqs:orders:default',
  });
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'CreateQueue', {
      QueueName: 'orders',
      Attributes: { VisibilityTimeout: '30' },
    }),
    'QueueNameExists',
  );

  plane.dispatch('acme', 'gw.local:8080', 'CreateQueue', { QueueName: 'work', Attributes: { FifoQueue: 'true' } });
  plane.dispatch('acme', 'acme.internal', 'CreateQueue', { QueueName: 'jobs.fifo' });
  plane.dispatch('acme', 'gw.local:8080', 'CreateQueue', { QueueName: 'alpha-1' });
  plane.dispatch('acme', 'gw.local:8080', 'CreateQueue', { QueueName: 'alpha-2' });
  plane.dispatch('acme', 'gw.local:8080', 'CreateQueue', { QueueName: 'alpha-3' });
  plane.dispatch('beta', 'gw.local:8080', 'CreateQueue', { QueueName: 'orders' });

  assert.deepEqual(plane.dispatch('acme', 'gw.local:8080', 'GetQueueUrl', { QueueName: 'orders' }), {
    QueueUrl: 'urn:novadb:mqs:orders:default',
  });
  expectSqsError(() => plane.dispatch('acme', 'gw.local:8080', 'GetQueueUrl', { QueueName: 'missing' }), 'QueueDoesNotExist');
  expectSqsError(() => plane.dispatch('acme', 'gw.local:8080', 'GetQueueUrl', {}), 'InvalidParameterValue');
  expectSqsError(() => plane.dispatch('gamma', 'gw.local:8080', 'GetQueueUrl', { QueueName: 'orders' }), 'QueueDoesNotExist');

  const all = plane.dispatch('acme', 'gw.local:8080', 'ListQueues', {}) as { QueueUrls: string[]; NextToken?: string };
  assert.equal(all.QueueUrls.length, 6);
  assert.equal(all.NextToken, undefined);
  const prefixed = plane.dispatch('acme', 'gw.local:8080', 'ListQueues', {
    QueueNamePrefix: 'alpha-',
    MaxResults: '2',
  }) as { QueueUrls: string[]; NextToken?: string };
  assert.deepEqual(prefixed.QueueUrls, [
    'urn:novadb:mqs:alpha-1:default',
    'urn:novadb:mqs:alpha-2:default',
  ]);
  assert.equal(prefixed.NextToken, 'alpha-2');
  const secondPage = plane.dispatch('acme', 'gw.local:8080', 'ListQueues', {
    QueueNamePrefix: 'alpha-',
    MaxResults: '2',
    NextToken: prefixed.NextToken,
  }) as { QueueUrls: string[]; NextToken?: string };
  assert.deepEqual(secondPage.QueueUrls, ['urn:novadb:mqs:alpha-3:default']);
  assert.equal(secondPage.NextToken, undefined);
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'ListQueues', { MaxResults: '0' }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'ListQueues', { QueueNamePrefix: '' }),
    'InvalidParameterValue',
  );

  const described = plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', {
    QueueUrl: 'http://gw.local:8080/mqs/acme/orders',
  }) as { Attributes: Record<string, string> };
  assert.equal(described.Attributes['VisibilityTimeout'], '45');
  assert.equal(described.Attributes['FifoQueue'], 'false');
  assert.equal(described.Attributes['QueueArn'], 'arn:aws:sqs:novadb:acme:orders');
  assert.equal(described.Attributes['ApproximateNumberOfMessages'], '0');
  assert.equal(described.Attributes['ApproximateNumberOfMessagesNotVisible'], '0');
  assert.equal(described.Attributes['ApproximateNumberOfMessagesDelayed'], '0');

  const workAttrs = plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', {
    QueueUrl: 'http://gw.local:8080/mqs/acme/work',
  }) as { Attributes: Record<string, string> };
  assert.equal(workAttrs.Attributes['FifoQueue'], 'true');
  const jobsAttrs = plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', {
    QueueUrl: 'jobs.fifo',
    AttributeNames: ['All'],
  }) as { Attributes: Record<string, string> };
  assert.equal(jobsAttrs.Attributes['FifoQueue'], 'true');
  const selected = plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', {
    QueueUrl: 'orders',
    AttributeNames: ['VisibilityTimeout', 'QueueArn'],
  });
  assert.deepEqual(selected, {
    Attributes: {
      VisibilityTimeout: '45',
      QueueArn: 'arn:aws:sqs:novadb:acme:orders',
    },
  });
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', {
      QueueUrl: 'orders',
      AttributeNames: ['Bogus'],
    }),
    'InvalidAttributeName',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', {
      QueueUrl: 'orders',
      AttributeNames: 'All',
    }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', {
      QueueUrl: 'orders',
      AttributeNames: [1],
    }),
    'InvalidParameterValue',
  );

  assert.deepEqual(
    plane.dispatch('acme', 'gw.local:8080', 'SetQueueAttributes', {
      QueueUrl: 'orders',
      Attributes: { VisibilityTimeout: '60', ContentBasedDeduplication: 'false' },
    }),
    {},
  );
  const updated = plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', {
    QueueUrl: 'orders',
    AttributeNames: ['VisibilityTimeout', 'ContentBasedDeduplication'],
  });
  assert.deepEqual(updated, { Attributes: { VisibilityTimeout: '60', ContentBasedDeduplication: 'false' } });
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'SetQueueAttributes', { QueueUrl: 'orders', Attributes: {} }),
    'InvalidAttributeName',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'SetQueueAttributes', {
      QueueUrl: 'orders',
      Attributes: { FifoQueue: 'true' },
    }),
    'InvalidAttributeName',
  );

  expectSqsError(() => plane.dispatch('acme', 'gw.local:8080', 'DeleteQueue', {}), 'MissingParameter');
  expectSqsError(() => plane.dispatch('acme', 'gw.local:8080', 'DeleteQueue', { QueueUrl: 'http://x/' }), 'InvalidAddress');
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'DeleteQueue', { QueueUrl: 'http://x/other/q' }),
    'InvalidAddress',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'DeleteQueue', { QueueUrl: 'http://' }),
    'InvalidAddress',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'DeleteQueue', { QueueUrl: 'http://x/mqs/acme/missing' }),
    'QueueDoesNotExist',
  );
  assert.deepEqual(
    plane.dispatch('acme', 'gw.local:8080', 'DeleteQueue', { QueueUrl: 'http://gw.local:8080/mqs/acme/alpha-1' }),
    {},
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'GetQueueUrl', { QueueName: 'alpha-1' }),
    'QueueDoesNotExist',
  );
  assert.deepEqual(
    plane.dispatch('beta', 'gw.local:8080', 'DeleteQueue', { QueueUrl: 'http://gw.local:8080/mqs/beta/orders' }),
    {},
  );

  expectSqsError(() => plane.dispatch('acme', 'gw.local:8080', 'BogusAction', {}), 'InvalidAction');
});

test('queue attribute validation rejects malformed values', () => {
  const { plane } = makePlane();
  const create = (attributes: unknown): unknown =>
    plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: `q-${Math.random().toString(36).slice(2, 8)}`, Attributes: attributes });

  expectSqsError(() => create('nope'), 'InvalidParameterValue');
  expectSqsError(() => create([1]), 'InvalidParameterValue');
  expectSqsError(() => create({ VisibilityTimeout: 30 }), 'InvalidParameterValue');
  expectSqsError(() => create({ VisibilityTimeout: 'soon' }), 'InvalidAttributeValue');
  expectSqsError(() => create({ VisibilityTimeout: '-1' }), 'InvalidAttributeValue');
  expectSqsError(() => create({ VisibilityTimeout: '43201' }), 'InvalidAttributeValue');
  expectSqsError(() => create({ DelaySeconds: '901' }), 'InvalidAttributeValue');
  expectSqsError(() => create({ MaximumMessageSize: '512' }), 'InvalidAttributeValue');
  expectSqsError(() => create({ MessageRetentionPeriod: '59' }), 'InvalidAttributeValue');
  expectSqsError(() => create({ ReceiveMessageWaitTimeSeconds: '21' }), 'InvalidAttributeValue');
  expectSqsError(() => create({ ContentBasedDeduplication: 'yes' }), 'InvalidAttributeValue');
  expectSqsError(() => create({ FifoQueue: 'yes' }), 'InvalidAttributeValue');
  expectSqsError(() => create({ Policy: '{}' }), 'InvalidAttributeName');
  expectSqsError(() => create({ UnknownAttribute: 'x' }), 'InvalidAttributeName');

  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'std', Attributes: { FifoQueue: 'false' } });
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'tagged', Tags: { '': 'v' } }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'tagged', Tags: { ['k'.repeat(129)]: 'v' } }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'tagged', Tags: { k: 'v'.repeat(257) } }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'tagged', Tags: { k: 1 } }),
    'InvalidParameterValue',
  );
  setTagLimit(plane);
});

function setTagLimit(plane: ReturnType<typeof createSqsPlane>): void {
  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'limited' });
  const tags: Record<string, string> = {};
  for (let index = 0; index < 50; index += 1) tags[`k${index}`] = 'v';
  assert.deepEqual(plane.dispatch('acme', 'host', 'TagQueue', { QueueUrl: 'limited', Tags: tags }), {});
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'TagQueue', { QueueUrl: 'limited', Tags: { extra: 'v' } }),
    'TagLimitExceeded',
  );
  assert.deepEqual(plane.dispatch('acme', 'host', 'TagQueue', { QueueUrl: 'limited', Tags: { k0: 'next' } }), {});
  const listed = plane.dispatch('acme', 'host', 'ListQueueTags', { QueueUrl: 'limited' }) as { Tags: Record<string, string> };
  assert.equal(listed.Tags['k0'], 'next');
  assert.equal(Object.keys(listed.Tags).length, 50);
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'UntagQueue', { QueueUrl: 'limited', TagKeys: ['k0', 'k1'] }),
    {},
  );
  const after = plane.dispatch('acme', 'host', 'ListQueueTags', { QueueUrl: 'limited' }) as { Tags: Record<string, string> };
  assert.equal(after.Tags['k0'], undefined);
  assert.equal(Object.keys(after.Tags).length, 48);
  expectSqsError(() => plane.dispatch('acme', 'host', 'UntagQueue', { QueueUrl: 'limited' }), 'InvalidParameterValue');
  expectSqsError(() => plane.dispatch('acme', 'host', 'UntagQueue', { QueueUrl: 'limited', TagKeys: [] }), 'InvalidParameterValue');
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'UntagQueue', {
      QueueUrl: 'limited',
      TagKeys: Array.from({ length: 51 }, (_value, index) => `t${index}`),
    }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'UntagQueue', { QueueUrl: 'limited', TagKeys: [''] }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'UntagQueue', { QueueUrl: 'limited', TagKeys: ['k'.repeat(129)] }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'TagQueue', { QueueUrl: 'limited', Tags: 'bad' }),
    'InvalidParameterValue',
  );
}

test('send, receive, visibility and delete follow competing-consumer semantics', () => {
  const { plane, advance } = makePlane();
  plane.dispatch('acme', 'host', 'CreateQueue', {
    QueueName: 'tasks',
    Attributes: { VisibilityTimeout: '10', MaximumMessageSize: '1024' },
  });
  const body = 'hello world';
  const sent = plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'tasks', MessageBody: body }) as Record<string, string>;
  assert.equal(sent['MessageId'], 'msg-acme-tasks-1');
  assert.equal(sent['MD5OfMessageBody'], createHash('md5').update(body).digest('hex'));
  assert.equal(sent['SequenceNumber'], undefined);

  expectSqsError(() => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'tasks' }), 'MissingParameter');
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'tasks', MessageBody: '' }),
    'MissingParameter',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'tasks', MessageBody: 'x'.repeat(1025) }),
    'MessageTooLong',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', {
      QueueUrl: 'tasks',
      MessageBody: 'x',
      DelaySeconds: '901',
    }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', {
      QueueUrl: 'tasks',
      MessageBody: 'x',
      MessageGroupId: 'g',
    }),
    'InvalidParameterValue',
  );

  const waiting = plane.dispatch('acme', 'host', 'GetQueueAttributes', {
    QueueUrl: 'tasks',
    AttributeNames: ['ApproximateNumberOfMessages'],
  });
  assert.deepEqual(waiting, { Attributes: { ApproximateNumberOfMessages: '1' } });

  const withAttrs = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'tasks',
    MessageBody: 'attrs',
    MessageAttributes: {
      kind: { DataType: 'String', StringValue: 'alpha' },
      count: { DataType: 'Number', StringValue: '3' },
      raw: { DataType: 'Binary', BinaryValue: 'b64' },
      tagged: { DataType: 'String.custom', StringValue: 'x' },
    },
    MessageSystemAttributes: { 'AWSTraceHeader': { DataType: 'String', StringValue: 'Root=1' } },
  }) as Record<string, string>;
  assert.equal(withAttrs['MD5OfMessageAttributes']?.length, 32);
  assert.equal(withAttrs['MD5OfMessageSystemAttributes']?.length, 32);

  const first = plane.dispatch('acme', 'host', 'ReceiveMessage', {
    QueueUrl: 'tasks',
    MaxNumberOfMessages: 10,
    WaitTimeSeconds: 5,
  }) as { Messages: Record<string, unknown>[] };
  assert.equal(first.Messages.length, 2);
  const [messageA, messageB] = first.Messages;
  assert.equal(messageA?.['MessageId'], 'msg-acme-tasks-1');
  assert.equal(messageA?.['Body'], body);
  assert.equal(messageA?.['MD5OfBody'], sent['MD5OfMessageBody']);
  assert.deepEqual((messageA?.['Attributes'] as Record<string, string>)['ApproximateReceiveCount'], '1');
  assert.equal((messageA?.['Attributes'] as Record<string, string>)['SentTimestamp'], '1000000');
  assert.equal((messageA?.['Attributes'] as Record<string, string>)['ApproximateFirstReceiveTimestamp'], '1000000');
  assert.equal(messageA?.['MessageAttributes'], undefined);
  assert.equal(messageB?.['MessageId'], 'msg-acme-tasks-2');
  assert.equal(typeof (messageB?.['MessageAttributes'] as Record<string, unknown>)['kind'], 'object');
  const handleA = messageA?.['ReceiptHandle'] as string;

  const sandbox = plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'tasks' }) as { Messages: unknown[] };
  assert.deepEqual(sandbox.Messages, []);

  const attrs = plane.dispatch('acme', 'host', 'GetQueueAttributes', {
    QueueUrl: 'tasks',
    AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
  });
  assert.deepEqual(attrs, {
    Attributes: { ApproximateNumberOfMessages: '0', ApproximateNumberOfMessagesNotVisible: '2' },
  });

  advance(9_000);
  const stillHidden = plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'tasks' }) as { Messages: unknown[] };
  assert.deepEqual(stillHidden.Messages, []);
  advance(1_000);
  const second = plane.dispatch('acme', 'host', 'ReceiveMessage', {
    QueueUrl: 'tasks',
    VisibilityTimeout: 5,
  }) as { Messages: Record<string, unknown>[] };
  assert.equal(second.Messages.length, 1);
  assert.equal(second.Messages[0]?.['MessageId'], 'msg-acme-tasks-1');
  const attributes = second.Messages[0]?.['Attributes'] as Record<string, string>;
  assert.equal(attributes['ApproximateReceiveCount'], '2');
  assert.equal(attributes['ApproximateFirstReceiveTimestamp'], '1000000');
  const handleA2 = second.Messages[0]?.['ReceiptHandle'] as string;
  assert.notEqual(handleA2, handleA);

  expectSqsError(() => plane.dispatch('acme', 'host', 'DeleteMessage', { QueueUrl: 'tasks' }), 'MissingParameter');
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'DeleteMessage', { QueueUrl: 'tasks', ReceiptHandle: handleA }),
    'ReceiptHandleIsInvalid',
  );
  assert.deepEqual(plane.dispatch('acme', 'host', 'DeleteMessage', { QueueUrl: 'tasks', ReceiptHandle: handleA2 }), {});
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'DeleteMessage', { QueueUrl: 'tasks', ReceiptHandle: handleA2 }),
    'ReceiptHandleIsInvalid',
  );

  const third = plane.dispatch('acme', 'host', 'ReceiveMessage', {
    QueueUrl: 'tasks',
    MaxNumberOfMessages: 1,
  }) as { Messages: Record<string, unknown>[] };
  assert.equal(third.Messages[0]?.['MessageId'], 'msg-acme-tasks-2');
  const messageBHandle = third.Messages[0]?.['ReceiptHandle'] as string;
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'ChangeMessageVisibility', {
      QueueUrl: 'tasks',
      ReceiptHandle: messageBHandle,
      VisibilityTimeout: 0,
    }),
    {},
  );
  const immediately = plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'tasks' }) as {
    Messages: Record<string, unknown>[];
  };
  assert.equal(immediately.Messages.length, 1);
  assert.equal((immediately.Messages[0]?.['Attributes'] as Record<string, string>)['ApproximateReceiveCount'], '3');
  const renewed = immediately.Messages[0]?.['ReceiptHandle'] as string;

  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ChangeMessageVisibility', {
      QueueUrl: 'tasks',
      ReceiptHandle: renewed,
      VisibilityTimeout: -1,
    }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ChangeMessageVisibility', {
      QueueUrl: 'tasks',
      ReceiptHandle: renewed,
      VisibilityTimeout: 43201,
    }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ChangeMessageVisibility', {
      QueueUrl: 'tasks',
      ReceiptHandle: renewed,
      VisibilityTimeout: 'later',
    }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ChangeMessageVisibility', {
      QueueUrl: 'tasks',
      ReceiptHandle: renewed,
    }),
    'InvalidParameterValue',
  );
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'ChangeMessageVisibility', {
      QueueUrl: 'tasks',
      ReceiptHandle: renewed,
      VisibilityTimeout: '30',
    }),
    {},
  );

  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'tasks', MaxNumberOfMessages: 11 }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'tasks', WaitTimeSeconds: 21 }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'tasks', VisibilityTimeout: 43201 }),
    'InvalidParameterValue',
  );

  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'delayed' });
  plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'delayed', MessageBody: 'later', DelaySeconds: 5 });
  const delayedNow = plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'delayed' }) as { Messages: unknown[] };
  assert.deepEqual(delayedNow.Messages, []);
  const delayedAttrs = plane.dispatch('acme', 'host', 'GetQueueAttributes', {
    QueueUrl: 'delayed',
    AttributeNames: ['ApproximateNumberOfMessagesDelayed'],
  });
  assert.deepEqual(delayedAttrs, { Attributes: { ApproximateNumberOfMessagesDelayed: '1' } });
  advance(5_000);
  const delayedLater = plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'delayed' }) as {
    Messages: Record<string, unknown>[];
  };
  assert.equal(delayedLater.Messages.length, 1);
});

test('message attribute validation rejects malformed maps', () => {
  const { plane } = makePlane();
  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'attrs' });
  const send = (attributes: unknown): unknown =>
    plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'attrs', MessageBody: 'x', MessageAttributes: attributes });

  expectSqsError(() => send('bad'), 'InvalidParameterValue');
  expectSqsError(() => send({ '': { DataType: 'String', StringValue: 'v' } }), 'InvalidParameterValue');
  expectSqsError(() => send({ ['.lead']: { DataType: 'String', StringValue: 'v' } }), 'InvalidParameterValue');
  expectSqsError(() => send({ 'trail.': { DataType: 'String', StringValue: 'v' } }), 'InvalidParameterValue');
  expectSqsError(() => send({ [`${'n'.repeat(257)}`]: { DataType: 'String', StringValue: 'v' } }), 'InvalidParameterValue');
  expectSqsError(() => send({ k: 'not-object' }), 'InvalidParameterValue');
  expectSqsError(() => send({ k: {} }), 'InvalidParameterValue');
  expectSqsError(() => send({ k: { DataType: 5, StringValue: 'v' } }), 'InvalidParameterValue');
  expectSqsError(() => send({ k: { DataType: 'Boolean', StringValue: 'v' } }), 'InvalidParameterValue');
  expectSqsError(() => send({ k: { DataType: 'String', StringValue: 5 } }), 'InvalidParameterValue');
  expectSqsError(() => send({ k: { DataType: 'Binary', BinaryValue: 5 } }), 'InvalidParameterValue');
  expectSqsError(() => send({ k: { DataType: 'Binary' } }), 'InvalidParameterValue');
  expectSqsError(() => send({ k: { DataType: 'String' } }), 'InvalidParameterValue');
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', {
      QueueUrl: 'attrs',
      MessageBody: 'x',
      DelaySeconds: 'fast',
    }),
    'InvalidParameterValue',
  );
});

test('fifo queues enforce groups, deduplication and sequencing', () => {
  const { plane, advance } = makePlane();
  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'orders.fifo' });
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'orders.fifo', MessageBody: 'x' }),
    'MissingParameter',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', {
      QueueUrl: 'orders.fifo',
      MessageBody: 'x',
      MessageGroupId: 'g1',
      MessageDeduplicationId: '',
    }),
    'InvalidParameterValue',
  );
  const first = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders.fifo',
    MessageBody: 'payload',
    MessageGroupId: 'g1',
    MessageDeduplicationId: 'dedup-1',
    MessageAttributes: { m: { DataType: 'String', StringValue: 'v' } },
  }) as Record<string, string>;
  assert.equal(first['MessageId'], 'msg-acme-orders.fifo-1');
  assert.equal(first['SequenceNumber'], '00000000000000000001');
  assert.equal(first['MD5OfMessageAttributes']?.length, 32);
  const duplicate = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders.fifo',
    MessageBody: 'payload',
    MessageGroupId: 'g1',
    MessageDeduplicationId: 'dedup-1',
  });
  assert.deepEqual(duplicate, first);

  const noDedup = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders.fifo',
    MessageBody: 'no dedup',
    MessageGroupId: 'g3',
  }) as Record<string, string>;
  assert.equal(noDedup['SequenceNumber'], '00000000000000000002');
  const noDedupAgain = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders.fifo',
    MessageBody: 'no dedup',
    MessageGroupId: 'g3',
  }) as Record<string, string>;
  assert.equal(noDedupAgain['MessageId'], 'msg-acme-orders.fifo-3');
  const plain = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders.fifo',
    MessageBody: 'plain',
    MessageGroupId: 'g2',
    MessageDeduplicationId: 'dedup-2',
  }) as Record<string, string>;
  assert.equal(plain['SequenceNumber'], '00000000000000000004');
  assert.equal(plain['MD5OfMessageAttributes'], undefined);
  const plainDuplicate = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders.fifo',
    MessageBody: 'plain',
    MessageGroupId: 'g2',
    MessageDeduplicationId: 'dedup-2',
  });
  assert.deepEqual(plainDuplicate, plain);

  const received = plane.dispatch('acme', 'host', 'ReceiveMessage', {
    QueueUrl: 'orders.fifo',
    MaxNumberOfMessages: 10,
  }) as { Messages: Record<string, unknown>[] };
  assert.equal(received.Messages.length, 4);
  const fifoAttributes = received.Messages[0]?.['Attributes'] as Record<string, string>;
  assert.equal(fifoAttributes['MessageGroupId'], 'g1');
  assert.equal(fifoAttributes['MessageDeduplicationId'], 'dedup-1');
  assert.equal(fifoAttributes['SequenceNumber'], '00000000000000000001');

  const deletedHandle = received.Messages[3]?.['ReceiptHandle'] as string;
  plane.dispatch('acme', 'host', 'DeleteMessage', { QueueUrl: 'orders.fifo', ReceiptHandle: deletedHandle });
  const resent = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders.fifo',
    MessageBody: 'plain',
    MessageGroupId: 'g2',
    MessageDeduplicationId: 'dedup-2',
  }) as Record<string, string>;
  assert.equal(resent['MessageId'], 'msg-acme-orders.fifo-5');
  assert.equal(resent['SequenceNumber'], '00000000000000000005');
  advance(5 * 60 * 1000);
  const afterWindow = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'orders.fifo',
    MessageBody: 'plain',
    MessageGroupId: 'g2',
    MessageDeduplicationId: 'dedup-2',
  }) as Record<string, string>;
  assert.equal(afterWindow['MessageId'], 'msg-acme-orders.fifo-6');
  assert.equal(afterWindow['SequenceNumber'], '00000000000000000006');

  plane.dispatch('acme', 'host', 'CreateQueue', {
    QueueName: 'literal',
    Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'true' },
  });
  const literalFirst = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'literal',
    MessageBody: 'dedup-me',
    MessageGroupId: 'g',
    MessageAttributes: { a: { DataType: 'String', StringValue: '1' } },
  }) as Record<string, string>;
  assert.equal(literalFirst['SequenceNumber'], '00000000000000000001');
  assert.equal(literalFirst['MD5OfMessageAttributes']?.length, 32);
  const literalAgain = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'literal',
    MessageBody: 'dedup-me',
    MessageGroupId: 'g',
  });
  assert.deepEqual(literalAgain, literalFirst);
  const literalPlain = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'literal',
    MessageBody: 'plain-body',
    MessageGroupId: 'g',
  }) as Record<string, string>;
  assert.equal(literalPlain['SequenceNumber'], '00000000000000000002');
  const literalPlainAgain = plane.dispatch('acme', 'host', 'SendMessage', {
    QueueUrl: 'literal',
    MessageBody: 'plain-body',
    MessageGroupId: 'g',
  });
  assert.deepEqual(literalPlainAgain, literalPlain);
  const literalReceived = plane.dispatch('acme', 'host', 'ReceiveMessage', {
    QueueUrl: 'literal',
    MaxNumberOfMessages: 10,
  }) as { Messages: Record<string, unknown>[] };
  assert.equal(literalReceived.Messages.length, 2);
  const contentAttributes = literalReceived.Messages[0]?.['Attributes'] as Record<string, string>;
  assert.equal(
    contentAttributes['MessageDeduplicationId'],
    createHash('sha256').update('dedup-me').digest('hex'),
  );
  assert.equal(contentAttributes['MessageGroupId'], 'g');
  assert.equal(contentAttributes['SequenceNumber'], '00000000000000000001');
});

test('batched actions report per-entry successes and failures', () => {
  const { plane } = makePlane();
  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'batch' });
  expectSqsError(() => plane.dispatch('acme', 'host', 'SendMessageBatch', { QueueUrl: 'batch', Entries: [] }), 'EmptyBatchRequest');
  expectSqsError(() => plane.dispatch('acme', 'host', 'SendMessageBatch', { QueueUrl: 'batch' }), 'EmptyBatchRequest');
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessageBatch', {
      QueueUrl: 'batch',
      Entries: Array.from({ length: 11 }, (_value, index) => ({ Id: `i${index}`, MessageBody: 'x' })),
    }),
    'TooManyEntriesInBatchRequest',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessageBatch', { QueueUrl: 'batch', Entries: ['bad'] }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessageBatch', { QueueUrl: 'batch', Entries: [{ MessageBody: 'x' }] }),
    'InvalidBatchEntryId',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessageBatch', { QueueUrl: 'batch', Entries: [{ Id: 'bad id', MessageBody: 'x' }] }),
    'InvalidBatchEntryId',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessageBatch', {
      QueueUrl: 'batch',
      Entries: [
        { Id: 'dup', MessageBody: 'x' },
        { Id: 'dup', MessageBody: 'y' },
      ],
    }),
    'BatchEntryIdsNotDistinct',
  );

  const batch = plane.dispatch('acme', 'host', 'SendMessageBatch', {
    QueueUrl: 'batch',
    Entries: [
      { Id: 'ok-1', MessageBody: 'one' },
      { Id: 'bad-1' },
      { Id: 'ok-2', MessageBody: 'two', DelaySeconds: '0' },
    ],
  }) as { Successful: Record<string, unknown>[]; Failed: Record<string, unknown>[] };
  assert.deepEqual(batch.Successful.map((entry) => entry['Id']), ['ok-1', 'ok-2']);
  assert.equal(typeof batch.Successful[0]?.['MD5OfMessageBody'], 'string');
  assert.deepEqual(batch.Failed, [
    { Id: 'bad-1', SenderFault: true, Code: 'MissingParameter', Message: 'The request must contain the parameter MessageBody.' },
  ]);

  const throwingEntry = { Id: 'boom' };
  Object.defineProperty(throwingEntry, 'MessageBody', {
    enumerable: true,
    get(): string {
      throw new Error('kaput');
    },
  });
  assert.throws(
    () => plane.dispatch('acme', 'host', 'SendMessageBatch', { QueueUrl: 'batch', Entries: [throwingEntry] }),
    /kaput/,
  );

  const received = plane.dispatch('acme', 'host', 'ReceiveMessage', {
    QueueUrl: 'batch',
    MaxNumberOfMessages: 10,
  }) as { Messages: Record<string, unknown>[] };
  assert.equal(received.Messages.length, 2);
  const goodHandle = received.Messages[0]?.['ReceiptHandle'] as string;
  const deleteBatch = plane.dispatch('acme', 'host', 'DeleteMessageBatch', {
    QueueUrl: 'batch',
    Entries: [
      { Id: 'd1', ReceiptHandle: goodHandle },
      { Id: 'd2', ReceiptHandle: 'bogus' },
    ],
  }) as { Successful: Record<string, unknown>[]; Failed: Record<string, unknown>[] };
  assert.deepEqual(deleteBatch.Successful, [{ Id: 'd1' }]);
  assert.equal(deleteBatch.Failed.length, 1);
  assert.equal(deleteBatch.Failed[0]?.['Id'], 'd2');
  assert.equal(deleteBatch.Failed[0]?.['Code'], 'ReceiptHandleIsInvalid');

  const visibilityBatch = plane.dispatch('acme', 'host', 'ChangeMessageVisibilityBatch', {
    QueueUrl: 'batch',
    Entries: [
      { Id: 'v1', ReceiptHandle: received.Messages[1]?.['ReceiptHandle'], VisibilityTimeout: '0' },
      { Id: 'v2', ReceiptHandle: 'nope', VisibilityTimeout: '10' },
    ],
  }) as { Successful: Record<string, unknown>[]; Failed: Record<string, unknown>[] };
  assert.deepEqual(visibilityBatch.Successful, [{ Id: 'v1' }]);
  assert.equal(visibilityBatch.Failed[0]?.['Code'], 'ReceiptHandleIsInvalid');

  const deleteThrowing = { Id: 'boom' };
  Object.defineProperty(deleteThrowing, 'ReceiptHandle', {
    enumerable: true,
    get(): string {
      throw new Error('kaput');
    },
  });
  assert.throws(
    () => plane.dispatch('acme', 'host', 'DeleteMessageBatch', { QueueUrl: 'batch', Entries: [deleteThrowing] }),
    /kaput/,
  );
  const visibilityThrowing = { Id: 'boom' };
  Object.defineProperty(visibilityThrowing, 'ReceiptHandle', {
    enumerable: true,
    get(): string {
      throw new Error('kaput');
    },
  });
  assert.throws(
    () => plane.dispatch('acme', 'host', 'ChangeMessageVisibilityBatch', {
      QueueUrl: 'batch',
      Entries: [visibilityThrowing],
    }),
    /kaput/,
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'DeleteMessageBatch', { QueueUrl: 'batch' }),
    'EmptyBatchRequest',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ChangeMessageVisibilityBatch', { QueueUrl: 'batch' }),
    'EmptyBatchRequest',
  );
});

test('retention, purge cooldown and attribute snapshots prune the log', () => {
  const { plane, advance } = makePlane();
  plane.dispatch('acme', 'host', 'CreateQueue', {
    QueueName: 'retained',
    Attributes: { MessageRetentionPeriod: '60', DelaySeconds: '3' },
  });
  plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'retained', MessageBody: 'short-lived' });
  advance(60_000);
  const expired = plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'retained' }) as { Messages: unknown[] };
  assert.deepEqual(expired.Messages, []);
  const snapshot = plane.dispatch('acme', 'host', 'GetQueueAttributes', {
    QueueUrl: 'retained',
    AttributeNames: ['ApproximateNumberOfMessages'],
  });
  assert.deepEqual(snapshot, { Attributes: { ApproximateNumberOfMessages: '0' } });

  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'purgeable' });
  plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'purgeable', MessageBody: 'one' });
  assert.deepEqual(plane.dispatch('acme', 'host', 'PurgeQueue', { QueueUrl: 'purgeable' }), {});
  const empty = plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'purgeable' }) as { Messages: unknown[] };
  assert.deepEqual(empty.Messages, []);
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'PurgeQueue', { QueueUrl: 'purgeable' }),
    'PurgeQueueInProgress',
  );
  advance(60_000);
  plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'purgeable', MessageBody: 'two' });
  assert.deepEqual(plane.dispatch('acme', 'host', 'PurgeQueue', { QueueUrl: 'purgeable' }), {});

  const created = plane.dispatch('acme', 'host', 'GetQueueAttributes', {
    QueueUrl: 'purgeable',
    AttributeNames: ['CreatedTimestamp', 'LastModifiedTimestamp', 'QueueArn'],
  }) as { Attributes: Record<string, string> };
  assert.equal(created.Attributes['QueueArn'], 'arn:aws:sqs:novadb:acme:purgeable');
  assert.equal(Number(created.Attributes['CreatedTimestamp']) > 0, true);
  assert.equal(Number(created.Attributes['LastModifiedTimestamp']) >= Number(created.Attributes['CreatedTimestamp']), true);
});

test('mqs gateway exposes the SQS protocol route with wire replies', () => {
  const gateway = createMqsGateway(undefined, undefined, testGatewayOptions());
  assert.equal(gateway.capability, 'mqs');
  const routes = mountMqsGateway(gateway, 23);
  assert.equal(routes.size, 23);
  const root = routes.get('POST /')!;

  const jsonCreate = root({}, {
    tenant: 'acme',
    body: { QueueName: 'orders' },
    headers: { 'x-amz-target': 'AmazonSQS.CreateQueue', host: 'sdk.local:9000' },
    url: new URL('http://sdk.local:9000/'),
  });
  assert.equal(jsonCreate.status, 200);
  assert.equal(jsonCreate.applied, 23);
  assert.equal(jsonCreate.raw?.contentType, 'application/x-amz-json-1.0');
  assert.deepEqual(JSON.parse(jsonCreate.raw?.body ?? '{}'), {
    QueueUrl: 'urn:novadb:mqs:orders:default',
  });
  assert.equal(jsonCreate.raw?.headers?.['x-amzn-requestid']?.startsWith('req-'), true);

  const xmlList = root({}, {
    tenant: 'acme',
    body: { Action: 'ListQueues' },
  });
  assert.equal(xmlList.raw?.contentType, 'text/xml; charset=utf-8');
  assert.ok(xmlList.raw?.body.includes('<ListQueuesResponse'));
  assert.ok(xmlList.raw?.body.includes('urn:novadb:mqs:orders:default'));

  const jsonError = root({}, {
    tenant: 'acme',
    body: { QueueName: 'missing' },
    headers: { 'x-amz-target': 'AmazonSQS.GetQueueUrl', host: 'sdk.local:9000' },
  });
  assert.equal(jsonError.status, 400);
  assert.equal(jsonError.raw?.status, 400);
  assert.equal(jsonError.raw?.headers?.['x-amzn-query-error'], 'QueueDoesNotExist;Sender');
  assert.equal((JSON.parse(jsonError.raw?.body ?? '{}') as Record<string, unknown>)['__type'], 'com.amazonaws.sqs#QueueDoesNotExist');

  const xmlError = root({}, {
    tenant: 'acme',
    body: { Action: 'Unknown' },
    url: new URL('http://localhost/'),
  });
  assert.equal(xmlError.status, 400);
  assert.ok(xmlError.raw?.body.includes('<Code>InvalidAction</Code>'));

  const parseError = root({}, {
    tenant: 'acme',
    body: {},
    headers: { 'x-amz-target': 'AmazonSQS.' },
  });
  assert.equal(parseError.status, 400);
  assert.equal((JSON.parse(parseError.raw?.body ?? '{}') as Record<string, unknown>)['__type'], 'com.amazonaws.sqs#MissingAction');

  const emptyTarget = root({}, {
    tenant: 'acme',
    body: { Action: 'ListQueues' },
    headers: { 'x-amz-target': '' },
    url: new URL('http://localhost/'),
  });
  assert.equal(emptyTarget.status, 200);
  assert.ok(emptyTarget.raw?.body.includes('<ListQueuesResponse'));

  const queryWithUrl = root({}, {
    tenant: 'acme',
    body: {},
    url: new URL('http://localhost/?Action=GetQueueUrl&QueueName=orders'),
  });
  assert.equal(queryWithUrl.status, 200);
  assert.ok(queryWithUrl.raw?.body.includes('<GetQueueUrlResult><QueueUrl>'));

  const brokenSqs = createMqsGateway(
    undefined,
    {
      dispatch(): unknown {
        throw new Error('engine offline');
      },
    },
    testGatewayOptions(),
  );
  const brokenRoutes = mountMqsGateway(brokenSqs, 1);
  const broken = brokenRoutes.get('POST /')!({}, {
    tenant: 'acme',
    body: { Action: 'ListQueues' },
  });
  assert.equal(broken.status, 500);
  assert.equal(broken.raw?.status, 500);
  assert.ok(broken.raw?.body.includes('<Code>InternalError</Code>'));
  assert.ok(broken.raw?.body.includes('<Message>engine offline</Message>'));

  const thrownValue = createMqsGateway(
    undefined,
    {
      dispatch(): unknown {
        throw 'offline';
      },
    },
    testGatewayOptions(),
  );
  const valueRoutes = mountMqsGateway(thrownValue, 1);
  const nonError = valueRoutes.get('POST /')!({}, {
    tenant: 'acme',
    body: { QueueName: 'q' },
    headers: { 'x-amz-target': 'AmazonSQS.CreateQueue' },
  });
  assert.equal(nonError.status, 500);
  assert.ok(nonError.raw?.body.includes('Internal server error'));

  const wireThrown = createMqsGateway(
    undefined,
    {
      dispatch(): unknown {
        throw new SqsWireError('ThrottlingException', 'slow down', 429);
      },
    },
    testGatewayOptions(),
  );
  const wireRoutes = mountMqsGateway(wireThrown, 1);
  const wireFailure = wireRoutes.get('POST /')!({}, {
    tenant: 'acme',
    body: { Action: 'ListQueues' },
  });
  assert.equal(wireFailure.status, 429);
  assert.ok(wireFailure.raw?.body.includes('<Code>ThrottlingException</Code>'));
});

test('receive long-polls until a message arrives or the wait elapses', async () => {
  const { plane } = makePlane();
  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'orders' });
  assert.deepEqual(plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'orders' }), { Messages: [] });

  plane.dispatch('acme', 'host', 'SetQueueAttributes', {
    QueueUrl: 'orders',
    Attributes: { ReceiveMessageWaitTimeSeconds: '2' },
  });
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'orders', WaitTimeSeconds: 0 }),
    { Messages: [] },
  );

  const started = Date.now();
  const pending = plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'orders' }) as Promise<{
    Messages: Record<string, unknown>[];
  }>;
  assert.equal(pending instanceof Promise, true);
  setTimeout(() => {
    plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'orders', MessageBody: 'late' });
  }, 60);
  const delivered = await pending;
  const elapsed = Date.now() - started;
  assert.equal(delivered.Messages.length, 1);
  assert.equal(delivered.Messages[0]?.['Body'], 'late');
  assert.equal(elapsed >= 30 && elapsed < 3000, true);
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'GetQueueAttributes', {
      QueueUrl: 'orders',
      AttributeNames: ['ApproximateNumberOfMessages'],
    }),
    { Attributes: { ApproximateNumberOfMessages: '0' } },
  );

  const timeoutStarted = Date.now();
  const timedOut = (await plane.dispatch('acme', 'host', 'ReceiveMessage', {
    QueueUrl: 'orders',
    WaitTimeSeconds: 1,
  })) as { Messages: unknown[] };
  const timeoutElapsed = Date.now() - timeoutStarted;
  assert.deepEqual(timedOut, { Messages: [] });
  assert.equal(timeoutElapsed >= 900 && timeoutElapsed < 3000, true);

  const store = createMqsStore({ now: () => 5000 });
  const legacyPlane = createSqsPlane({ store, now: () => 5000 });
  legacyPlane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'legacy' });
  store.queues('acme', 'default').get('legacy')!.attributes.delete('ReceiveMessageWaitTimeSeconds');
  assert.deepEqual(
    legacyPlane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'legacy' }),
    { Messages: [] },
  );
});

test('queue permissions project a policy and enforce documented limits', () => {
  const { plane } = makePlane();
  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'perm' });
  const add = (params: Record<string, unknown>): unknown =>
    plane.dispatch('acme', 'host', 'AddPermission', { QueueUrl: 'perm', ...params });

  assert.deepEqual(
    plane.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'perm', AttributeNames: ['Policy'] }),
    { Attributes: {} },
  );

  expectSqsError(() => add({ AWSAccountIds: ['123456789012'], Actions: ['SendMessage'] }), 'MissingParameter');
  expectSqsError(() => add({ Label: '', AWSAccountIds: ['123456789012'], Actions: ['SendMessage'] }), 'MissingParameter');
  expectSqsError(
    () => add({ Label: 'bad label', AWSAccountIds: ['123456789012'], Actions: ['SendMessage'] }),
    'InvalidParameterValue',
  );
  expectSqsError(
    () => add({ Label: 'a'.repeat(81), AWSAccountIds: ['123456789012'], Actions: ['SendMessage'] }),
    'InvalidParameterValue',
  );

  const accountGrant = { Label: 'ok', Actions: ['SendMessage'] };
  expectSqsError(() => add(accountGrant), 'MissingParameter');
  expectSqsError(() => add({ ...accountGrant, AWSAccountIds: [] }), 'InvalidParameterValue');
  expectSqsError(() => add({ ...accountGrant, AWSAccountIds: '123456789012' }), 'InvalidParameterValue');
  expectSqsError(() => add({ ...accountGrant, AWSAccountIds: ['12345'] }), 'InvalidParameterValue');
  expectSqsError(() => add({ ...accountGrant, AWSAccountIds: [123456789012] }), 'InvalidParameterValue');
  const fiftyOneAccounts = Array.from({ length: 51 }, (_, index) => String(100000000000 + index));
  expectSqsError(() => add({ ...accountGrant, AWSAccountIds: fiftyOneAccounts }), 'InvalidParameterValue');

  const actionGrant = { Label: 'ok', AWSAccountIds: ['123456789012'] };
  expectSqsError(() => add(actionGrant), 'MissingParameter');
  expectSqsError(() => add({ ...actionGrant, Actions: [] }), 'InvalidParameterValue');
  expectSqsError(() => add({ ...actionGrant, Actions: 'SendMessage' }), 'InvalidParameterValue');
  expectSqsError(() => add({ ...actionGrant, Actions: ['DeleteBucket'] }), 'InvalidParameterValue');
  expectSqsError(() => add({ ...actionGrant, Actions: [1] }), 'InvalidParameterValue');
  expectSqsError(() => add({ ...actionGrant, Actions: ['SendMessage', 'SendMessage'] }), 'InvalidParameterValue');
  expectSqsError(
    () => add({
      ...actionGrant,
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
    }),
    'InvalidParameterValue',
  );

  assert.deepEqual(
    add({ Label: 'reader', AWSAccountIds: ['123456789012'], Actions: ['ReceiveMessage'] }),
    {},
  );
  assert.deepEqual(
    add({ Label: 'allActions', AWSAccountIds: ['123456789012', '210987654321'], Actions: ['*', 'SendMessage'] }),
    {},
  );
  const selected = plane.dispatch('acme', 'host', 'GetQueueAttributes', {
    QueueUrl: 'perm',
    AttributeNames: ['Policy'],
  }) as { Attributes: { Policy: string } };
  const policy = JSON.parse(selected.Attributes.Policy) as {
    Version: string;
    Id: string;
    Statement: { Sid: string; Effect: string; Principal: { AWS: string[] }; Action: string[]; Resource: string }[];
  };
  assert.equal(policy.Version, '2012-10-17');
  assert.equal(policy.Id, 'arn:aws:sqs:novadb:acme:perm/SQSDefaultPolicy');
  assert.deepEqual(policy.Statement.map((statement) => statement.Sid), ['allActions', 'reader']);
  assert.deepEqual(policy.Statement[0], {
    Sid: 'allActions',
    Effect: 'Allow',
    Principal: { AWS: ['arn:aws:iam::123456789012:root', 'arn:aws:iam::210987654321:root'] },
    Action: ['SQS:*', 'SQS:SendMessage'],
    Resource: 'arn:aws:sqs:novadb:acme:perm',
  });
  const all = plane.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'perm' }) as {
    Attributes: Record<string, string>;
  };
  assert.equal(typeof all.Attributes['Policy'], 'string');

  assert.deepEqual(
    add({ Label: 'reader', AWSAccountIds: ['123456789012'], Actions: ['ReceiveMessage', 'DeleteMessage'] }),
    {},
  );
  const replaced = plane.dispatch('acme', 'host', 'GetQueueAttributes', {
    QueueUrl: 'perm',
    AttributeNames: ['Policy'],
  }) as { Attributes: { Policy: string } };
  const replacedPolicy = JSON.parse(replaced.Attributes.Policy) as {
    Statement: { Sid: string; Principal: { AWS: string[] }; Action: string[] }[];
  };
  assert.equal(replacedPolicy.Statement.length, 2);
  assert.equal(replacedPolicy.Statement[1]?.Sid, 'reader');
  assert.deepEqual(replacedPolicy.Statement[1]?.Action, ['SQS:ReceiveMessage', 'SQS:DeleteMessage']);
  assert.deepEqual(replacedPolicy.Statement[1]?.Principal.AWS, ['arn:aws:iam::123456789012:root']);

  assert.deepEqual(plane.dispatch('acme', 'host', 'RemovePermission', { QueueUrl: 'perm', Label: 'ghost' }), {});
  assert.deepEqual(plane.dispatch('acme', 'host', 'RemovePermission', { QueueUrl: 'perm', Label: 'reader' }), {});
  const single = plane.dispatch('acme', 'host', 'GetQueueAttributes', {
    QueueUrl: 'perm',
    AttributeNames: ['Policy'],
  }) as { Attributes: { Policy: string } };
  const singlePolicy = JSON.parse(single.Attributes.Policy) as { Statement: { Sid: string }[] };
  assert.deepEqual(singlePolicy.Statement.map((statement) => statement.Sid), ['allActions']);
  expectSqsError(() => plane.dispatch('acme', 'host', 'RemovePermission', { QueueUrl: 'perm' }), 'MissingParameter');
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'RemovePermission', { QueueUrl: 'perm', Label: 'bad label' }),
    'InvalidParameterValue',
  );
  assert.deepEqual(plane.dispatch('acme', 'host', 'RemovePermission', { QueueUrl: 'perm', Label: 'allActions' }), {});
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'perm', AttributeNames: ['Policy', 'QueueArn'] }),
    { Attributes: { QueueArn: 'arn:aws:sqs:novadb:acme:perm' } },
  );

  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'cap' });
  for (let index = 0; index < 20; index += 1) {
    assert.deepEqual(
      plane.dispatch('acme', 'host', 'AddPermission', {
        QueueUrl: 'cap',
        Label: `p${index}`,
        AWSAccountIds: ['123456789012'],
        Actions: ['SendMessage'],
      }),
      {},
    );
  }
  const overflow = expectSqsError(
    () => plane.dispatch('acme', 'host', 'AddPermission', {
      QueueUrl: 'cap',
      Label: 'overflow',
      AWSAccountIds: ['123456789012'],
      Actions: ['SendMessage'],
    }),
    'OverLimit',
  );
  assert.match(overflow.message, /at most 20 permissions/);
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'AddPermission', {
      QueueUrl: 'cap',
      Label: 'p0',
      AWSAccountIds: ['123456789012'],
      Actions: ['*'],
    }),
    {},
  );
  assert.deepEqual(plane.dispatch('acme', 'host', 'RemovePermission', { QueueUrl: 'cap', Label: 'p1' }), {});
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'AddPermission', {
      QueueUrl: 'cap',
      Label: 'arrival',
      AWSAccountIds: ['123456789012'],
      Actions: ['SendMessage'],
    }),
    {},
  );

  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'wide' });
  const fiftyAccounts = Array.from({ length: 50 }, (_, index) => String(100000000000 + index));
  const sevenActions = [
    'SendMessage',
    'ReceiveMessage',
    'DeleteMessage',
    'PurgeQueue',
    'GetQueueUrl',
    'Seek',
    'TagQueue',
  ];
  let sizeError: SqsActionError | undefined;
  let failedAt = -1;
  for (let index = 0; index < 20 && sizeError === undefined; index += 1) {
    try {
      plane.dispatch('acme', 'host', 'AddPermission', {
        QueueUrl: 'wide',
        Label: `wide-${index}`,
        AWSAccountIds: fiftyAccounts,
        Actions: sevenActions,
      });
    } catch (error) {
      assert.ok(error instanceof SqsActionError);
      sizeError = error;
      failedAt = index;
    }
  }
  assert.ok(sizeError !== undefined, 'expected the policy byte limit to trip');
  assert.equal(sizeError?.code, 'OverLimit');
  assert.match(sizeError?.message ?? '', /8192 bytes/);
  assert.ok(failedAt >= 1 && failedAt < 20, `expected the state limit to trip before 20 labels, got ${failedAt}`);
});

test('query protocol maps permission lists and encodes empty replies', () => {
  const url = new URL('http://localhost/');
  const q = url.searchParams;
  q.set('Action', 'AddPermission');
  q.set('QueueUrl', 'orders');
  q.set('Label', 'team');
  q.set('AWSAccountId.2', '210987654321');
  q.set('ActionName.2', 'ReceiveMessage');
  q.set('AWSAccountId.1', '123456789012');
  q.set('ActionName.1', 'SendMessage');
  const inbound = parseSqsInbound(undefined, undefined, url);
  assert.equal(inbound.action, 'AddPermission');
  assert.deepEqual(inbound.params, {
    QueueUrl: 'orders',
    Label: 'team',
    AWSAccountIds: ['123456789012', '210987654321'],
    Actions: ['SendMessage', 'ReceiveMessage'],
  });

  const xml = encodeXmlReply('AddPermission', {}, 'req-00000000');
  assert.equal(xml.status, 200);
  assert.ok(xml.body.startsWith('<?xml version="1.0"?><AddPermissionResponse'));
  assert.ok(!xml.body.includes('<AddPermissionResult>'));
  assert.ok(xml.body.includes('<RequestId>req-00000000</RequestId>'));
  assert.equal(encodeJsonReply({}, 'req-00000000').body, '{}');
});

test('queue policy uploads validate, persist and authorize cross-account SQS actions', () => {
  const clock = 1_000_000;
  const store = createMqsStore({ now: () => clock });
  const governance = createMqsGovernance(store, testAuthzPrimitives());
  const plane = createSqsPlane({ now: () => clock, store, governance });
  const partner = 'arn:aws:iam::123456789012:user/alice';
  const arn = 'arn:aws:sqs:novadb:acme:shared';
  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'shared' });

  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SetQueueAttributes', { QueueUrl: 'shared', Attributes: { Policy: '{' } }),
    'InvalidAttributeValue',
  );
  expectSqsError(
    () =>
      plane.dispatch('acme', 'host', 'SetQueueAttributes', {
        QueueUrl: 'shared',
        Attributes: { Policy: JSON.stringify({ Statement: [] }) },
      }),
    'InvalidAttributeValue',
  );
  expectSqsError(
    () =>
      plane.dispatch('acme', 'host', 'SetQueueAttributes', {
        QueueUrl: 'shared',
        Attributes: {
          Policy: JSON.stringify({
            Statement: {
              Effect: 'Allow',
              Principal: '*',
              Action: 'SQS:SendMessage',
              Resource: arn,
              Padding: 'x'.repeat(9000),
            },
          }),
        },
      }),
    'OverLimit',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'shared', MessageBody: 'x' }, partner),
    'AccessDenied',
  );

  const allowPolicy = JSON.stringify({
    Version: '2012-10-17',
    Id: 'partner',
    Statement: [
      {
        Sid: 'partner-send',
        Effect: 'Allow',
        Principal: { AWS: '123456789012' },
        Action: 'SQS:SendMessage',
        Resource: arn,
      },
    ],
  });
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'SetQueueAttributes', {
      QueueUrl: 'shared',
      Attributes: { Policy: allowPolicy },
    }),
    {},
  );
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'shared', AttributeNames: ['Policy'] }),
    { Attributes: { Policy: allowPolicy } },
  );
  const sent = plane.dispatch(
    'acme',
    'host',
    'SendMessage',
    { QueueUrl: 'shared', MessageBody: 'hello' },
    partner,
  ) as Record<string, unknown>;
  assert.equal(typeof sent['MessageId'], 'string');
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'shared' }, partner),
    'AccessDenied',
  );
  const allowEntry = governance
    .decisionsPage('acme')
    .entries.find((entry) => entry.operation === 'mqs.queue:send' && entry.allowed);
  assert.equal(allowEntry?.code, 'RESOURCE_POLICY_ALLOW');
  assert.deepEqual(allowEntry?.plan['resourcePolicy'], { effect: 'allow', sid: 'partner-send' });

  const denyPolicy = JSON.stringify({
    Statement: [
      {
        Sid: 'explicit-deny',
        Effect: 'Deny',
        Principal: { AWS: partner },
        Action: 'SQS:SendMessage',
        Resource: arn,
      },
    ],
  });
  plane.dispatch('acme', 'host', 'SetQueueAttributes', {
    QueueUrl: 'shared',
    Attributes: { Policy: denyPolicy },
  });
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'shared', MessageBody: 'no' }, partner),
    'AccessDenied',
  );
  const denyEntry = governance
    .decisionsPage('acme')
    .entries.filter((entry) => entry.operation === 'mqs.queue:send' && !entry.allowed)
    .at(-1);
  assert.equal(denyEntry?.code, 'E_RESOURCE_POLICY_DENY');
  assert.deepEqual(denyEntry?.plan['resourcePolicy'], { effect: 'deny', sid: 'explicit-deny' });

  plane.dispatch('acme', 'host', 'AddPermission', {
    QueueUrl: 'shared',
    Label: 'acl-send',
    AWSAccountIds: ['123456789012'],
    Actions: ['SendMessage'],
  });
  plane.dispatch('acme', 'host', 'SetQueueAttributes', {
    QueueUrl: 'shared',
    Attributes: {
      Policy: JSON.stringify({
        Statement: {
          Sid: 'partner-receive',
          Effect: 'Allow',
          Principal: { AWS: 'arn:aws:iam::123456789012:root' },
          Action: 'SQS:ReceiveMessage',
          Resource: arn,
        },
      }),
    },
  });
  assert.equal(
    typeof (
      plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'shared', MessageBody: 'acl' }, partner) as Record<
        string,
        unknown
      >
    )['MessageId'],
    'string',
  );
  const received = plane.dispatch(
    'acme',
    'host',
    'ReceiveMessage',
    { QueueUrl: 'shared', MaxNumberOfMessages: 1 },
    partner,
  ) as { Messages: unknown[] };
  assert.equal(received.Messages.length, 1);
  plane.dispatch('acme', 'host', 'RemovePermission', { QueueUrl: 'shared', Label: 'acl-send' });
  plane.dispatch('acme', 'host', 'SetQueueAttributes', {
    QueueUrl: 'shared',
    Attributes: {
      Policy: JSON.stringify({
        Statement: {
          Sid: 'empty-scope',
          Effect: 'Allow',
          Principal: { AWS: 'arn:aws:iam::210987654321:root' },
          Action: 'SQS:SendMessage',
          Resource: 'arn:aws:sqs:novadb:other:shared',
        },
      }),
    },
  });
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'shared', MessageBody: 'none' }, partner),
    'AccessDenied',
  );
});

test('sqs queue addresses use the URN contract and accept legacy HTTP forms', () => {
  const { plane } = makePlane();
  assert.deepEqual(plane.dispatch('acme', 'gw.local:8080', 'CreateQueue', { QueueName: 'orders' }), {
    QueueUrl: 'urn:novadb:mqs:orders:default',
  });
  assert.deepEqual(plane.dispatch('acme', 'gw.local:8080', 'CreateQueue', { QueueName: 'jobs.fifo' }), {
    QueueUrl: 'urn:novadb:mqs:jobs.fifo:default',
  });
  assert.equal(
    typeof (
      plane.dispatch('acme', 'gw.local:8080', 'SendMessage', {
        QueueUrl: 'urn:novadb:mqs:orders:default',
        MessageBody: 'via-urn',
      }) as Record<string, unknown>
    )['MessageId'],
    'string',
  );
  assert.equal(
    typeof (
      plane.dispatch('acme', 'gw.local:8080', 'SendMessage', {
        QueueUrl: 'http://gw.local:8080/mqs/acme/orders',
        MessageBody: 'via-http',
      }) as Record<string, unknown>
    )['MessageId'],
    'string',
  );
  assert.equal(
    typeof (
      plane.dispatch('acme', 'gw.local:8080', 'SendMessage', {
        QueueUrl: 'urn:novadb:mqs:jobs.fifo:sub-custom',
        MessageBody: 'via-subscription',
        MessageGroupId: 'g1',
      }) as Record<string, unknown>
    )['MessageId'],
    'string',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', { QueueUrl: 'urn:novadb:mqs:bad queue:default' }),
    'InvalidAddress',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', { QueueUrl: 'urn:novadb:mqs:orders:' }),
    'InvalidAddress',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', { QueueUrl: 'urn:other:mqs:orders:default' }),
    'InvalidAddress',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', { QueueUrl: 'urn:novadb:mqs:orders:bad sub' }),
    'InvalidAddress',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'gw.local:8080', 'GetQueueAttributes', { QueueUrl: 'urn:novadb:mqs:missing' }),
    'InvalidAddress',
  );
  const listed = plane.dispatch('acme', 'gw.local:8080', 'ListQueues', {}) as { QueueUrls: string[] };
  assert.deepEqual(listed.QueueUrls, ['urn:novadb:mqs:jobs.fifo:default', 'urn:novadb:mqs:orders:default']);
});

test('sqs policy conditions evaluate request source IP, transport, user agent and modifiers', () => {
  const store = createMqsStore({ now: () => 1_700_000_000_000 });
  const governance = createMqsGovernance(store, testAuthzPrimitives());
  const plane = createSqsPlane({ store, governance });
  const partner = 'arn:aws:iam::123456789012:user/alice';
  const arn = 'arn:aws:sqs:novadb:acme:contextual';
  plane.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'contextual', Tags: { env: 'prod' } });
  const policy = JSON.stringify({
    Statement: {
      Sid: 'contextual-send',
      Effect: 'Allow',
      Principal: { AWS: '123456789012' },
      Action: 'SQS:SendMessage',
      Resource: arn,
      Condition: {
        'ForAnyValue:StringEquals': { 'aws:ResourceTag/env': ['prod', 'staging'] },
        'ForAllValues:StringLike': { 'aws:ResourceTag/env': 'p*' },
        StringEquals: { 'aws:SourceIp': '203.0.113.7' },
        Bool: { 'aws:SecureTransport': false },
        StringLike: { 'aws:UserAgent': 'acme-client/*' },
        StringEqualsIfExists: { 'aws:SourceArn': 'arn:aws:sqs:novadb:acme:contextual' },
      },
    },
  });
  plane.dispatch('acme', 'host', 'SetQueueAttributes', {
    QueueUrl: 'urn:novadb:mqs:contextual:default',
    Attributes: { Policy: policy },
  });
  const request = { sourceIp: '::ffff:203.0.113.7', secure: false, userAgent: 'acme-client/1.2' };
  const allowed = plane.dispatch(
    'acme',
    'host',
    'SendMessage',
    { QueueUrl: 'urn:novadb:mqs:contextual:default', MessageBody: 'context-ok' },
    partner,
    request,
  ) as Record<string, unknown>;
  assert.equal(typeof allowed['MessageId'], 'string');
  expectSqsError(
    () =>
      plane.dispatch(
        'acme',
        'host',
        'SendMessage',
        { QueueUrl: 'urn:novadb:mqs:contextual:default', MessageBody: 'no-request' },
        partner,
      ),
    'AccessDenied',
  );
  expectSqsError(
    () =>
      plane.dispatch(
        'acme',
        'host',
        'SendMessage',
        { QueueUrl: 'urn:novadb:mqs:contextual:default', MessageBody: 'wrong-ip' },
        partner,
        { ...request, sourceIp: '198.51.100.9' },
      ),
    'AccessDenied',
  );
  expectSqsError(
    () =>
      plane.dispatch(
        'acme',
        'host',
        'SendMessage',
        { QueueUrl: 'urn:novadb:mqs:contextual:default', MessageBody: 'secure' },
        partner,
        { ...request, secure: true },
      ),
    'AccessDenied',
  );
  expectSqsError(
    () =>
      plane.dispatch(
        'acme',
        'host',
        'SendMessage',
        { QueueUrl: 'urn:novadb:mqs:contextual:default', MessageBody: 'wrong-agent' },
        partner,
        { ...request, userAgent: 'other/1.0' },
      ),
    'AccessDenied',
  );
  plane.dispatch('acme', 'host', 'TagQueue', {
    QueueUrl: 'urn:novadb:mqs:contextual:default',
    Tags: { env: 'dev' },
  });
  expectSqsError(
    () =>
      plane.dispatch(
        'acme',
        'host',
        'SendMessage',
        { QueueUrl: 'urn:novadb:mqs:contextual:default', MessageBody: 'wrong-tag' },
        partner,
        request,
      ),
    'AccessDenied',
  );
});

test('queue policy conditions evaluate live IAM context keys, queue tags and negations', () => {
  let clock = 1_700_000_000_000;
  const store = createMqsStore({ now: () => clock });
  const governance = createMqsGovernance(store, testAuthzPrimitives());
  const plane = createSqsPlane({ now: () => clock, store, governance });
  const partner = 'arn:aws:iam::123456789012:user/alice';
  const otherAccount = 'arn:aws:iam::210987654321:user/eve';
  const arn = 'arn:aws:sqs:novadb:acme:conditioned';
  plane.dispatch('acme', 'host', 'CreateQueue', {
    QueueName: 'conditioned',
    Tags: { env: 'prod' },
  });

  expectSqsError(
    () =>
      plane.dispatch('acme', 'host', 'SetQueueAttributes', {
        QueueUrl: 'conditioned',
        Attributes: {
          Policy: JSON.stringify({
            Statement: {
              Effect: 'Allow',
              Principal: '*',
              Action: 'SQS:SendMessage',
              Resource: arn,
              Condition: { Unsupported: { k: 'v' } },
            },
          }),
        },
      }),
    'InvalidAttributeValue',
  );

  const conditionedPolicy = JSON.stringify({
    Version: '2012-10-17',
    Statement: {
      Sid: 'conditioned-send',
      Effect: 'Allow',
      Principal: { AWS: ['123456789012', '210987654321'] },
      Action: 'SQS:SendMessage',
      Resource: arn,
      Condition: {
        StringEquals: {
          'aws:PrincipalAccount': '123456789012',
          'aws:ResourceTag/env': 'prod',
        },
        ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::123456789012:user/*' },
        NumericLessThan: { 'aws:EpochTime': '1700000001' },
        DateLessThan: { 'aws:CurrentTime': '2023-11-14T22:13:21.000Z' },
        Null: { 'aws:SourceArn': 'true' },
      },
    },
  });
  assert.deepEqual(
    plane.dispatch('acme', 'host', 'SetQueueAttributes', {
      QueueUrl: 'conditioned',
      Attributes: { Policy: conditionedPolicy },
    }),
    {},
  );
  const sent = plane.dispatch(
    'acme',
    'host',
    'SendMessage',
    { QueueUrl: 'conditioned', MessageBody: 'condition-ok' },
    partner,
  ) as Record<string, unknown>;
  assert.equal(typeof sent['MessageId'], 'string');
  const allowEntry = governance
    .decisionsPage('acme')
    .entries.find((entry) => entry.operation === 'mqs.queue:send' && entry.allowed);
  assert.equal(allowEntry?.code, 'RESOURCE_POLICY_ALLOW');
  assert.deepEqual(allowEntry?.plan['resourcePolicy'], { effect: 'allow', sid: 'conditioned-send' });

  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'conditioned', MessageBody: 'other' }, otherAccount),
    'AccessDenied',
  );
  expectSqsError(
    () =>
      plane.dispatch(
        'acme',
        'host',
        'SendMessage',
        { QueueUrl: 'conditioned', MessageBody: 'root-account' },
        '123456789012',
      ),
    'AccessDenied',
  );

  plane.dispatch('acme', 'host', 'TagQueue', {
    QueueUrl: 'conditioned',
    Tags: { env: 'dev' },
  });
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'conditioned', MessageBody: 'tag' }, partner),
    'AccessDenied',
  );
  plane.dispatch('acme', 'host', 'TagQueue', {
    QueueUrl: 'conditioned',
    Tags: { env: 'prod' },
  });
  assert.equal(
    typeof (
      plane.dispatch(
        'acme',
        'host',
        'SendMessage',
        { QueueUrl: 'conditioned', MessageBody: 'tag-ok' },
        partner,
      ) as Record<string, unknown>
    )['MessageId'],
    'string',
  );

  clock += 1000;
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'conditioned', MessageBody: 'late' }, partner),
    'AccessDenied',
  );
  clock -= 1000;

  const notPolicy = JSON.stringify({
    Statement: {
      Sid: 'not-principal-not-action',
      Effect: 'Allow',
      NotPrincipal: { AWS: 'arn:aws:iam::210987654321:root' },
      NotAction: ['SQS:ReceiveMessage'],
      Resource: arn,
    },
  });
  plane.dispatch('acme', 'host', 'SetQueueAttributes', {
    QueueUrl: 'conditioned',
    Attributes: { Policy: notPolicy },
  });
  assert.equal(
    typeof (
      plane.dispatch(
        'acme',
        'host',
        'SendMessage',
        { QueueUrl: 'conditioned', MessageBody: 'not-ok' },
        partner,
      ) as Record<string, unknown>
    )['MessageId'],
    'string',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'ReceiveMessage', { QueueUrl: 'conditioned' }, partner),
    'AccessDenied',
  );
  expectSqsError(
    () => plane.dispatch('acme', 'host', 'SendMessage', { QueueUrl: 'conditioned', MessageBody: 'excluded' }, otherAccount),
    'AccessDenied',
  );
});

test('queue policy documents persist across restarts and corrupt stored policies fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-policy-'));
  try {
    const statePath = join(dir, 'mqs-state.json');
    const clock = 2_000_000;
    const policy = JSON.stringify({
      Statement: {
        Sid: 'partner-send',
        Effect: 'Allow',
        Principal: { AWS: 'arn:aws:iam::123456789012:root' },
        Action: 'SQS:SendMessage',
        Resource: 'arn:aws:sqs:novadb:acme:stored',
      },
    });
    const firstStore = createMqsStore({ now: () => clock, statePath });
    const first = createSqsPlane({
      now: () => clock,
      statePath,
      store: firstStore,
      governance: createMqsGovernance(firstStore, testAuthzPrimitives()),
    });
    first.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'stored' });
    first.dispatch('acme', 'host', 'SetQueueAttributes', {
      QueueUrl: 'stored',
      Attributes: { Policy: policy },
    });
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { queues: { policy?: string }[] };
    assert.equal(persisted.queues[0]?.policy, policy);

    const secondStore = createMqsStore({ now: () => clock, statePath });
    const second = createSqsPlane({
      now: () => clock,
      statePath,
      store: secondStore,
      governance: createMqsGovernance(secondStore, testAuthzPrimitives()),
    });
    assert.deepEqual(
      second.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'stored', AttributeNames: ['Policy'] }),
      { Attributes: { Policy: policy } },
    );
    assert.equal(
      typeof (
        second.dispatch(
          'acme',
          'host',
          'SendMessage',
          { QueueUrl: 'stored', MessageBody: 'ok' },
          'arn:aws:iam::123456789012:user/alice',
        ) as Record<string, unknown>
      )['MessageId'],
      'string',
    );

    const corrupted = JSON.parse(readFileSync(statePath, 'utf8')) as {
      queues: { policy?: string; acl?: unknown }[];
    };
    corrupted.queues[0]!.policy = '{';
    writeFileSync(statePath, JSON.stringify(corrupted));
    const thirdStore = createMqsStore({ now: () => clock, statePath });
    const third = createSqsPlane({
      now: () => clock,
      statePath,
      store: thirdStore,
      governance: createMqsGovernance(thirdStore, testAuthzPrimitives()),
    });
    assert.deepEqual(
      third.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'stored', AttributeNames: ['Policy'] }),
      { Attributes: {} },
    );
    expectSqsError(
      () =>
        third.dispatch(
          'acme',
          'host',
          'SendMessage',
          { QueueUrl: 'stored', MessageBody: 'no' },
          'arn:aws:iam::123456789012:user/alice',
        ),
      'AccessDenied',
    );

    const legacy = JSON.parse(readFileSync(statePath, 'utf8')) as { queues: { policy?: string }[] };
    delete legacy.queues[0]?.policy;
    writeFileSync(statePath, JSON.stringify(legacy));
    const fourthStore = createMqsStore({ now: () => clock, statePath });
    const fourth = createSqsPlane({
      now: () => clock,
      statePath,
      store: fourthStore,
      governance: createMqsGovernance(fourthStore, testAuthzPrimitives()),
    });
    assert.deepEqual(
      fourth.dispatch('acme', 'host', 'GetQueueAttributes', { QueueUrl: 'stored', AttributeNames: ['Policy'] }),
      { Attributes: {} },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
