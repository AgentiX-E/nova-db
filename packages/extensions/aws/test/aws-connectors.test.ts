import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AWS_CONNECTOR_ID_PATTERN,
  AWS_CONNECTOR_SNAPSHOT_SCHEMA,
  AWS_CREDENTIALS_REF_PATTERN,
  DEFAULT_AWS_CONNECTOR_PRIORITY,
  DEFAULT_AWS_CREDENTIALS_REF,
  DEFAULT_AWS_DRIVERS,
  DEFAULT_AWS_REGION,
  MAX_AWS_CONNECTORS,
  MAX_AWS_CONNECTOR_ITEMS,
  NovaError,
  createAwsConnectorRegistry,
  createAwsCredentialSource,
  createAwsDrivers,
  createAwsGateway,
  defineAwsExtension,
  parseAwsConnectorLocation,
  parseAwsConnectorRegistration,
  parseAwsConnectorSnapshot,
} from '../src/index.ts';
import type {
  AwsConnectorDriver,
  AwsConnectorKind,
  AwsConnectorSnapshot,
  AwsGateway,
  AwsGatewayHost,
  AwsHttpContext,
  AwsHttpReply,
} from '../src/index.ts';

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly target: string | null;
  readonly authorization: string | null;
  readonly body: string;
}

interface ProtocolServer {
  readonly base: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

function xmlish(res: ServerResponse, body: string): void {
  res.writeHead(200, { 'content-type': 'text/xml' });
  res.end(body);
}

async function startProtocolServer(): Promise<ProtocolServer> {
  const requests: RecordedRequest[] = [];
  const md5 = (value: string): string => createHash('md5').update(value).digest('hex');
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const target = (req.headers['x-amz-target'] as string | undefined) ?? null;
      const contentType = String(req.headers['content-type'] ?? '');
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        target,
        authorization: (req.headers['authorization'] as string | undefined) ?? null,
        body,
      });
      respond(req, res, body, target, contentType, md5);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

function respond(
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
  target: string | null,
  contentType: string,
  md5: (value: string) => string,
): void {
  const url = (req.url ?? '/').split('?')[0] ?? '/';
  if (url === '/Execute') {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (body.includes('INSERT')) {
      res.end(JSON.stringify({ numberOfRecordsUpdated: 1 }));
      return;
    }
    res.end(
      JSON.stringify({
        columnMetadata: [
          { name: 's', typeName: 'VARCHAR' },
          { name: 'l', typeName: 'BIGINT' },
          { name: 'd', typeName: 'DOUBLE' },
          { name: 'b', typeName: 'BOOLEAN' },
          { name: 'n', typeName: 'VARCHAR' },
          { name: 'blob', typeName: 'BLOB' },
          { name: 'empty', typeName: 'VARCHAR' },
        ],
        records: [
          [
            { stringValue: 'x' },
            { longValue: 5 },
            { doubleValue: 1.5 },
            { booleanValue: true },
            { isNull: true },
            { blobValue: Buffer.from('bin').toString('base64') },
            {},
          ],
        ],
        numberOfRecordsUpdated: 0,
      }),
    );
    return;
  }
  if (target !== null) {
    const jsonType = target.startsWith('Kinesis_') ? 'application/x-amz-json-1.1' : 'application/x-amz-json-1.0';
    res.writeHead(200, { 'content-type': jsonType, 'x-amzn-requestid': 'probe' });
    if (target.startsWith('AmazonSQS.')) {
      if (target.endsWith('SendMessage')) {
        const parsed = JSON.parse(body) as { MessageBody?: string };
        res.end(JSON.stringify({ MD5OfMessageBody: md5(parsed.MessageBody ?? ''), MessageId: 'msg-1' }));
        return;
      }
      if (target.endsWith('ReceiveMessage')) {
        res.end(
          JSON.stringify({
            Messages: [
              { MessageId: 'msg-1', Body: 'hello', MD5OfBody: md5('hello'), ReceiptHandle: 'rh-1' },
            ],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ Attributes: { QueueArn: 'arn:aws:sqs:us-east-1:123456789012:orders' } }));
      return;
    }
    if (target.startsWith('DynamoDB_')) {
      if (target.endsWith('GetItem')) {
        const missing = body.includes('missing');
        res.end(JSON.stringify(missing ? {} : { Item: { id: { S: 'o1' } } }));
        return;
      }
      if (target.endsWith('PutItem')) {
        res.end('{}');
        return;
      }
      res.end(JSON.stringify({ Table: { TableName: 'orders', TableStatus: 'ACTIVE' } }));
      return;
    }
    if (target.startsWith('Kinesis_')) {
      if (target.endsWith('GetShardIterator')) {
        res.end(JSON.stringify({ ShardIterator: 'iter-1' }));
        return;
      }
      if (target.endsWith('GetRecords')) {
        if (body.includes('iter-final')) {
          res.end(JSON.stringify({ Records: [], MillisBehindLatest: 0 }));
          return;
        }
        res.end(
          JSON.stringify({
            Records: [
              {
                SequenceNumber: '1',
                PartitionKey: 'p1',
                Data: Buffer.from('x').toString('base64'),
                ApproximateArrivalTimestamp: 1700000000,
              },
            ],
            NextShardIterator: 'iter-2',
            MillisBehindLatest: 0,
          }),
        );
        return;
      }
      if (target.endsWith('PutRecord')) {
        res.end(JSON.stringify({ ShardId: 'shardId-000000000000', SequenceNumber: '1' }));
        return;
      }
      res.end(
        JSON.stringify({
          StreamDescription: { StreamName: 'nova-stream', StreamStatus: 'ACTIVE', Shards: [], HasMoreShards: false },
        }),
      );
      return;
    }
    if (target.startsWith('Logs_')) {
      if (target.endsWith('FilterLogEvents')) {
        const paged = body.includes('page');
        res.end(
          JSON.stringify({
            events: [
              { timestamp: 1700000000000, message: 'm', logStreamName: 's1', ingestionTime: 1700000000000 },
            ],
            ...(paged ? { nextToken: 'log-next' } : {}),
          }),
        );
        return;
      }
      if (target.endsWith('PutLogEvents')) {
        res.end(JSON.stringify({ nextSequenceToken: '1' }));
        return;
      }
      res.end(JSON.stringify({ logGroups: [{ logGroupName: 'nova' }] }));
      return;
    }
    if (target.startsWith('GraniteServiceVersion') || target.startsWith('Monitor_')) {
      if (target.endsWith('GetMetricData')) {
        const paged = body.includes('NextToken');
        res.end(
          JSON.stringify({
            MetricDataResults: [
              { Id: 'q1', Values: [1, 2], Timestamps: [1700000000, 1700000060], StatusCode: 'Complete' },
            ],
            ...(paged ? { NextToken: 'metric-next' } : {}),
          }),
        );
        return;
      }
      if (target.endsWith('ListMetrics')) {
        res.end(JSON.stringify({ Metrics: [] }));
        return;
      }
      res.end('{}');
      return;
    }
    res.end('{}');
    return;
  }
  if (contentType.includes('x-www-form-urlencoded')) {
    if (body.includes('Action=Publish')) {
      xmlish(
        res,
        '<PublishResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><PublishResult><MessageId>msg-1</MessageId></PublishResult><ResponseMetadata><RequestId>req-1</RequestId></ResponseMetadata></PublishResponse>',
      );
      return;
    }
    xmlish(
      res,
      '<GetTopicAttributesResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><GetTopicAttributesResult><Attributes><entry><key>TopicArn</key><value>arn:aws:sns:us-east-1:123456789012:orders</value></entry></Attributes></GetTopicAttributesResult><ResponseMetadata><RequestId>req-1</RequestId></ResponseMetadata></GetTopicAttributesResponse>',
    );
    return;
  }
  if (url === '/' || url.includes('/_search') || url.includes('/_doc')) {
    if (url === '/') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'probe', cluster_name: 'probe', version: { number: '2.11.0' } }));
      return;
    }
    if (url.includes('/_doc')) {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ _index: 'logs', _id: '1', _version: 1, result: 'created' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        hits: { total: { value: 1 }, hits: [{ _index: 'logs', _id: '1', _score: 1.0, _source: { a: 1 } }] },
      }),
    );
    return;
  }
  if (req.method === 'HEAD') {
    res.writeHead(200);
    res.end();
    return;
  }
  if (req.method === 'PUT') {
    res.writeHead(200, { etag: '"etag-put"' });
    res.end();
    return;
  }
  if (url.endsWith('/boom')) {
    res.writeHead(500, { 'content-type': 'application/xml' });
    res.end('<Error><Code>InternalError</Code><Message>boom</Message></Error>');
    return;
  }
  if (url.endsWith('/nometa')) {
    res.writeHead(200, { etag: '"etag-bare"' });
    res.end('bare-body');
    return;
  }
  if (url.endsWith('/noetag')) {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('no-etag');
    return;
  }
  if (url.endsWith('/emptybody')) {
    res.writeHead(204, { etag: '"etag-empty"' });
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain', etag: '"etag-1"' });
  res.end('s3-body');
}

interface Harness {
  readonly gateway: AwsGateway;
  call(
    method: string,
    pattern: string,
    body?: unknown,
    params?: Record<string, string>,
    url?: string,
  ): Promise<AwsHttpReply>;
}

function harness(options: Parameters<typeof createAwsGateway>[0] = {}): Harness {
  const gateway = createAwsGateway(options);
  const routes = new Map<string, (ctx: AwsHttpContext) => AwsHttpReply | Promise<AwsHttpReply>>();
  const host: AwsGatewayHost = {
    lsn: () => 42,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  };
  gateway.register(host);
  return {
    gateway,
    async call(method, pattern, body, params = {}, url = 'http://127.0.0.1/') {
      const connectorRoute = /^\/connectors\/([^/]+)\/(pull|push|health)$/.exec(pattern);
      const routeKey = connectorRoute === null ? pattern : `/connectors/:id/${connectorRoute[2]}`;
      const handler = routes.get(`${method} ${routeKey}`);
      assert.ok(handler, `route ${method} ${routeKey} must be registered`);
      const finalParams =
        connectorRoute === null ? params : { ...params, id: connectorRoute[1] as string };
      return await handler({
        tenant: 'acme',
        body,
        params: finalParams,
        principal: 'root@platform',
        url: new URL(url),
      });
    },
  };
}

test('connector locations decode every AWS connector kind into typed targets', () => {
  assert.deepEqual(parseAwsConnectorLocation('s3', 's3://connector-bucket'), {
    kind: 's3',
    bucket: 'connector-bucket',
  });
  assert.deepEqual(parseAwsConnectorLocation('sqs', 'https://sqs.us-east-1.amazonaws.com/123456789012/orders'), {
    kind: 'sqs',
    queueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/orders',
  });
  assert.deepEqual(parseAwsConnectorLocation('sns', 'arn:aws:sns:us-east-1:123456789012:orders.fifo'), {
    kind: 'sns',
    topicArn: 'arn:aws:sns:us-east-1:123456789012:orders.fifo',
  });
  assert.deepEqual(parseAwsConnectorLocation('dynamodb', 'dynamodb://orders'), {
    kind: 'dynamodb',
    tableName: 'orders',
  });
  assert.deepEqual(parseAwsConnectorLocation('kinesis', 'kinesis://nova-stream'), {
    kind: 'kinesis',
    streamName: 'nova-stream',
  });
  assert.deepEqual(parseAwsConnectorLocation('cloudwatch-metrics', 'cloudwatch://NovaDB'), {
    kind: 'cloudwatch-metrics',
    namespace: 'NovaDB',
  });
  assert.deepEqual(parseAwsConnectorLocation('cloudwatch-logs', 'cloudwatch-logs://nova:s1'), {
    kind: 'cloudwatch-logs',
    logGroupName: 'nova',
    logStreamName: 's1',
  });
  assert.deepEqual(parseAwsConnectorLocation('cloudwatch-logs', 'cloudwatch-logs://nova'), {
    kind: 'cloudwatch-logs',
    logGroupName: 'nova',
    logStreamName: null,
  });
  assert.deepEqual(
    parseAwsConnectorLocation(
      'aurora',
      'aurora://appdb/arn:aws:rds:us-east-1:123456789012:cluster:demo/arn:aws:secretsmanager:us-east-1:123456789012:secret:demo/abc',
    ),
    {
      kind: 'aurora',
      database: 'appdb',
      resourceArn: 'arn:aws:rds:us-east-1:123456789012:cluster:demo',
      secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:demo/abc',
    },
  );
  assert.deepEqual(parseAwsConnectorLocation('opensearch', 'https://search.example.com/logs'), {
    kind: 'opensearch',
    endpoint: 'https://search.example.com',
    index: 'logs',
  });
});

test('connector locations reject every malformed grammar', () => {
  const cases: Array<[AwsConnectorKind, unknown]> = [
    ['s3', 'http://bucket'],
    ['s3', 's3://AB'],
    ['s3', 's3://bucket/path'],
    ['s3', ''],
    ['s3', 7],
    ['sqs', 'not-a-url'],
    ['sqs', 'ftp://host/queue'],
    ['sqs', 'https://user:pass@host/queue'],
    ['sqs', 'https://host/queue?x=1'],
    ['sqs', 'https://host/queue#fragment'],
    ['sqs', 'https://host/'],
    ['sqs', 'https://host'],
    ['sns', 'sns://orders'],
    ['sns', 'arn:aws:sns:us-east-1:12345678901:orders'],
    ['dynamodb', 'dynamodb://ab'],
    ['kinesis', 'stream://nova'],
    ['cloudwatch-metrics', 'metrics://NovaDB'],
    ['cloudwatch-logs', 'cloudwatch-logs://'],
    ['aurora', 'aurora://appdb/not-an-arn/not-an-arn'],
    ['opensearch', 'https://search.example.com/'],
    ['opensearch', 'https://search.example.com/a/b'],
    ['opensearch', 'https://search.example.com/logs?x=1'],
  ];
  for (const [kind, location] of cases) {
    assert.throws(
      () => parseAwsConnectorLocation(kind, location as string),
      (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_CONNECTORS' && error.status === 422,
      `${kind} must reject ${String(location)}`,
    );
  }
});

test('connector registration validates the closed schema and applies defaults', () => {
  assert.equal(AWS_CONNECTOR_ID_PATTERN.test('orders-main'), true);
  assert.equal(AWS_CREDENTIALS_REF_PATTERN.test('aws://default'), true);
  assert.equal(DEFAULT_AWS_CREDENTIALS_REF, 'aws://default');
  assert.equal(DEFAULT_AWS_CONNECTOR_PRIORITY, 100);
  assert.deepEqual(parseAwsConnectorRegistration({ id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders' }), {
    id: 'orders',
    kind: 'dynamodb',
    location: 'dynamodb://orders',
    credentialsRef: 'aws://default',
    priority: 100,
    approval: 'none',
    approvalQuorum: null,
    approvalApprovers: null,
    approvalGroups: null,
    approvalTtlMs: null,
  });
  assert.deepEqual(
    parseAwsConnectorRegistration({
      id: 'orders-2',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      credentialsRef: 'aws://prod',
      priority: 1000,
    }),
    {
      id: 'orders-2',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      credentialsRef: 'aws://prod',
      priority: 1000,
      approval: 'none',
      approvalQuorum: null,
      approvalApprovers: null,
      approvalGroups: null,
      approvalTtlMs: null,
    },
  );
  assert.deepEqual(
    parseAwsConnectorRegistration({
      id: 'orders-3',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      approval: 'required',
    }),
    {
      id: 'orders-3',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      credentialsRef: 'aws://default',
      priority: 100,
      approval: 'required',
      approvalQuorum: null,
      approvalApprovers: null,
      approvalGroups: null,
      approvalTtlMs: null,
    },
  );

  const invalid: unknown[] = [
    null,
    [],
    'orders',
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders', extra: true },
    { kind: 'dynamodb', location: 'dynamodb://orders' },
    { id: 'Orders', kind: 'dynamodb', location: 'dynamodb://orders' },
    { id: ' ', kind: 'dynamodb', location: 'dynamodb://orders' },
    { id: 'a'.repeat(65), kind: 'dynamodb', location: 'dynamodb://orders' },
    { id: 'orders', kind: 'oracle', location: 'dynamodb://orders' },
    { id: 'orders', kind: 'dynamodb' },
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://x' },
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders', credentialsRef: 'gcp://default' },
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders', credentialsRef: 7 },
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders', priority: '100' },
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders', priority: 1.5 },
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders', priority: -1 },
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders', priority: 1001 },
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders', approval: 'always' },
    { id: 'orders', kind: 'dynamodb', location: 'dynamodb://orders', approval: true },
    {
      id: 'orders',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      approval: 'required',
      approvalGroups: 'release-approvers',
    },
    {
      id: 'orders',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      approval: 'required',
      approvalGroups: [],
    },
    {
      id: 'orders',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      approval: 'required',
      approvalGroups: [7],
    },
    {
      id: 'orders',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      approval: 'required',
      approvalGroups: ['Release'],
    },
    {
      id: 'orders',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      approval: 'required',
      approvalGroups: ['a'.repeat(33)],
    },
    {
      id: 'orders',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      approval: 'required',
      approvalGroups: ['ops', 'ops'],
    },
    {
      id: 'orders',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      approval: 'required',
      approvalGroups: Array.from({ length: 17 }, (_, index) => `group-${index}`),
    },
    {
      id: 'orders',
      kind: 'dynamodb',
      location: 'dynamodb://orders',
      approval: 'none',
      approvalGroups: ['ops'],
    },
  ];
  for (const body of invalid) {
    assert.throws(
      () => parseAwsConnectorRegistration(body),
      (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_CONNECTORS' && error.status === 422,
      `must reject ${JSON.stringify(body)}`,
    );
  }
});

test('connector registration accepts per-connector approval policy overrides', () => {
  const full = parseAwsConnectorRegistration({
    id: 'orders-guarded',
    kind: 'dynamodb',
    location: 'dynamodb://orders',
    approval: 'required',
    approvalQuorum: 2,
    approvalApprovers: ['ops@platform', 'sre@platform'],
    approvalGroups: ['release-approvers', 'security-reviewers'],
    approvalTtlMs: 60000,
  });
  assert.deepEqual(full, {
    id: 'orders-guarded',
    kind: 'dynamodb',
    location: 'dynamodb://orders',
    credentialsRef: 'aws://default',
    priority: 100,
    approval: 'required',
    approvalQuorum: 2,
    approvalApprovers: ['ops@platform', 'sre@platform'],
    approvalGroups: ['release-approvers', 'security-reviewers'],
    approvalTtlMs: 60000,
  });
  assert.equal(Object.isFrozen(full.approvalApprovers), true);
  assert.equal(Object.isFrozen(full.approvalGroups), true);
  const quorumOnly = parseAwsConnectorRegistration({
    id: 'quorum-only',
    kind: 's3',
    location: 's3://bucket',
    approval: 'required',
    approvalQuorum: 5,
  });
  assert.equal(quorumOnly.approvalQuorum, 5);
  assert.equal(quorumOnly.approvalApprovers, null);
  assert.equal(quorumOnly.approvalTtlMs, null);
  const approversOnly = parseAwsConnectorRegistration({
    id: 'approvers-only',
    kind: 's3',
    location: 's3://bucket',
    approval: 'required',
    approvalApprovers: ['ops@platform'],
  });
  assert.equal(approversOnly.approvalQuorum, null);
  assert.equal(approversOnly.approvalTtlMs, null);
  const ttlOnly = parseAwsConnectorRegistration({
    id: 'ttl-only',
    kind: 's3',
    location: 's3://bucket',
    approval: 'required',
    approvalTtlMs: 1000,
  });
  assert.equal(ttlOnly.approvalTtlMs, 1000);
  const matched = parseAwsConnectorRegistration({
    id: 'matched',
    kind: 's3',
    location: 's3://bucket',
    approval: 'required',
    approvalQuorum: 2,
    approvalApprovers: ['a', 'b'],
  });
  assert.equal(matched.approvalQuorum, 2);

  const invalid: unknown[] = [
    { id: 'p1', kind: 's3', location: 's3://bucket', approvalQuorum: 1 },
    { id: 'p2', kind: 's3', location: 's3://bucket', approval: 'none', approvalQuorum: 1 },
    { id: 'p3', kind: 's3', location: 's3://bucket', approvalApprovers: ['a'] },
    { id: 'p4', kind: 's3', location: 's3://bucket', approval: 'none', approvalApprovers: ['a'] },
    { id: 'p5', kind: 's3', location: 's3://bucket', approvalTtlMs: 1000 },
    { id: 'p6', kind: 's3', location: 's3://bucket', approval: 'none', approvalTtlMs: 1000 },
    { id: 'p7', kind: 's3', location: 's3://bucket', approval: 'required', approvalQuorum: 0 },
    { id: 'p8', kind: 's3', location: 's3://bucket', approval: 'required', approvalQuorum: 6 },
    { id: 'p9', kind: 's3', location: 's3://bucket', approval: 'required', approvalQuorum: 1.5 },
    { id: 'p10', kind: 's3', location: 's3://bucket', approval: 'required', approvalQuorum: '2' },
    { id: 'p11', kind: 's3', location: 's3://bucket', approval: 'required', approvalApprovers: 'ops' },
    { id: 'p12', kind: 's3', location: 's3://bucket', approval: 'required', approvalApprovers: [] },
    {
      id: 'p13',
      kind: 's3',
      location: 's3://bucket',
      approval: 'required',
      approvalApprovers: Array.from({ length: 65 }, (_, index) => `p${index}`),
    },
    { id: 'p14', kind: 's3', location: 's3://bucket', approval: 'required', approvalApprovers: [7] },
    { id: 'p15', kind: 's3', location: 's3://bucket', approval: 'required', approvalApprovers: [' '] },
    {
      id: 'p16',
      kind: 's3',
      location: 's3://bucket',
      approval: 'required',
      approvalApprovers: ['a'.repeat(257)],
    },
    { id: 'p17', kind: 's3', location: 's3://bucket', approval: 'required', approvalApprovers: ['a', 'a'] },
    { id: 'p18', kind: 's3', location: 's3://bucket', approval: 'required', approvalTtlMs: 999 },
    {
      id: 'p19',
      kind: 's3',
      location: 's3://bucket',
      approval: 'required',
      approvalTtlMs: 2592000001,
    },
    { id: 'p20', kind: 's3', location: 's3://bucket', approval: 'required', approvalTtlMs: 1.5 },
    { id: 'p21', kind: 's3', location: 's3://bucket', approval: 'required', approvalTtlMs: '1000' },
    {
      id: 'p22',
      kind: 's3',
      location: 's3://bucket',
      approval: 'required',
      approvalQuorum: 3,
      approvalApprovers: ['a', 'b'],
    },
  ];
  for (const body of invalid) {
    assert.throws(
      () => parseAwsConnectorRegistration(body),
      (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_CONNECTORS' && error.status === 422,
      `must reject ${JSON.stringify(body)}`,
    );
  }

  const registry = createAwsConnectorRegistry();
  const registered = registry.register({
    id: 'guarded',
    kind: 's3',
    location: 's3://guarded',
    approval: 'required',
    approvalQuorum: 2,
    approvalApprovers: ['ops', 'sre'],
    approvalTtlMs: 60000,
  });
  assert.equal(registered.approvalQuorum, 2);
  const listed = registry.list()[0]!;
  assert.deepEqual(listed.approvalApprovers, ['ops', 'sre']);
  assert.equal(listed.approvalTtlMs, 60000);
});

test('connector registry orders by kind, priority and id within its capacity', () => {
  const registry = createAwsConnectorRegistry();
  assert.equal(registry.size(), 0);
  assert.deepEqual([...registry.list()], []);
  registry.register({
    id: 'aurora-z',
    kind: 'aurora',
    location:
      'aurora://appdb/arn:aws:rds:us-east-1:123456789012:cluster:demo/arn:aws:secretsmanager:us-east-1:123456789012:secret:demo/abc',
  });
  const low = registry.register({ id: 'b-low', kind: 's3', location: 's3://bucket-low', priority: 10 });
  assert.equal(low.id, 'b-low');
  registry.register({ id: 'a-high', kind: 's3', location: 's3://bucket-high', priority: 200 });
  registry.register({ id: 'z-high', kind: 's3', location: 's3://bucket-high', priority: 200 });
  registry.register({ id: 'dyn', kind: 'dynamodb', location: 'dynamodb://orders' });
  registry.register({ id: 'z-low', kind: 's3', location: 's3://bucket-low', priority: 10 });
  registry.register({ id: 'a-low', kind: 's3', location: 's3://bucket-low', priority: 10 });
  assert.equal(registry.size(), 7);
  const list = registry.list();
  assert.deepEqual(
    list.map((entry) => entry.id),
    ['aurora-z', 'dyn', 'a-high', 'z-high', 'a-low', 'b-low', 'z-low'],
  );
  assert.deepEqual([...list[1]!.capabilities], ['batch-read', 'batch-write', 'cdc']);
  const entry = registry.get('b-low');
  assert.equal(entry.priority, 10);
  assert.deepEqual([...entry.capabilities], ['batch-read', 'batch-write']);
  assert.throws(
    () => registry.get('missing'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_NOT_FOUND' && error.status === 404,
  );
  assert.throws(
    () => registry.register({ id: 'b-low', kind: 's3', location: 's3://bucket-other' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_CONFLICT' && error.status === 409,
  );
  const updated = registry.update('b-low', {
    id: 'b-low',
    kind: 's3',
    location: 's3://bucket-updated',
    priority: 150,
  });
  assert.equal(updated.location, 's3://bucket-updated');
  assert.equal(updated.priority, 150);
  assert.equal(registry.get('b-low').priority, 150);
  assert.throws(
    () => registry.update('missing', { kind: 's3', location: 's3://bucket-missing' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_NOT_FOUND',
  );
  assert.throws(
    () => registry.update('b-low', { id: 'other', kind: 's3', location: 's3://bucket-other' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_CONNECTORS',
  );
  assert.throws(
    () => registry.update('b-low', 7),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_CONNECTORS',
  );
  const removed = registry.remove('a-low');
  assert.equal(removed.id, 'a-low');
  assert.equal(registry.size(), 6);
  assert.equal(registry.get('b-low').id, 'b-low');
  assert.throws(
    () => registry.remove('a-low'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_NOT_FOUND',
  );
  const full = createAwsConnectorRegistry();
  for (let index = 0; index < MAX_AWS_CONNECTORS; index += 1) {
    full.register({ id: `conn-${index}`, kind: 's3', location: `s3://bucket-${index}` });
  }
  assert.equal(full.size(), MAX_AWS_CONNECTORS);
  assert.throws(
    () => full.register({ id: 'conn-overflow', kind: 's3', location: 's3://bucket-overflow' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTORS_LIMIT' && error.status === 409,
  );
});

test('connector registry snapshots restore valid registrations and skip malformed entries', () => {
  assert.equal(AWS_CONNECTOR_SNAPSHOT_SCHEMA, 3);
  const empty = createAwsConnectorRegistry();
  assert.deepEqual(empty.snapshot(), {
    schema: 3,
    connectors: [],
    audit: { anchor: null, entries: [], intact: true },
  });
  for (const container of [null, undefined, [], 'snap', 42, { schema: 2, connectors: [] }, { schema: 1 }, { schema: 1, connectors: 'x' }]) {
    assert.deepEqual(parseAwsConnectorSnapshot(container), []);
  }

  const saved: AwsConnectorSnapshot[] = [];
  const registry = createAwsConnectorRegistry({ onChange: (snapshot) => saved.push(snapshot) });
  registry.register({
    id: 'guarded',
    kind: 's3',
    location: 's3://guarded-bucket',
    priority: 50,
    approval: 'required',
    approvalQuorum: 2,
    approvalApprovers: ['ops@platform', 'sre@platform'],
    approvalGroups: ['release-approvers'],
    approvalTtlMs: 60000,
  });
  registry.register({ id: 'plain', kind: 's3', location: 's3://plain-bucket', priority: 200 });
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[1], registry.snapshot());
  assert.equal(saved[1]!.schema, 3);
  assert.deepEqual(
    saved[1]!.connectors.map((entry) => [
      entry.id,
      entry.priority,
      entry.approvalQuorum,
      entry.approvalApprovers,
      entry.approvalGroups,
      entry.approvalTtlMs,
    ]),
    [
      ['plain', 200, null, null, null, null],
      ['guarded', 50, 2, ['ops@platform', 'sre@platform'], ['release-approvers'], 60000],
    ],
  );
  const legacyGroups = JSON.parse(JSON.stringify(saved[1])) as {
    schema: number;
    connectors: Array<Record<string, unknown>>;
  };
  legacyGroups.schema = 2;
  for (const connector of legacyGroups.connectors) delete connector['approvalGroups'];
  assert.deepEqual(
    parseAwsConnectorSnapshot(legacyGroups).map((entry) => [entry.id, entry.approvalGroups]),
    [
      ['plain', null],
      ['guarded', null],
    ],
  );

  const restoredSaves: AwsConnectorSnapshot[] = [];
  const restored = createAwsConnectorRegistry({
    snapshot: JSON.parse(JSON.stringify(saved[1])) as unknown,
    onChange: (snapshot) => restoredSaves.push(snapshot),
  });
  assert.equal(restored.size(), 2);
  assert.deepEqual(restored.list(), registry.list());
  assert.deepEqual(restored.get('guarded').approvalApprovers, ['ops@platform', 'sre@platform']);
  assert.deepEqual(restored.get('guarded').approvalGroups, ['release-approvers']);
  assert.throws(
    () => restored.register({ id: 'guarded', kind: 's3', location: 's3://other' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_CONFLICT' && error.status === 409,
  );
  restored.register({ id: 'third', kind: 'sqs', location: 'https://sqs.us-east-1.amazonaws.com/123456789012/third' });
  assert.equal(restoredSaves.length, 1);
  assert.deepEqual(restoredSaves[0]!.connectors.map((entry) => entry.id), ['plain', 'guarded', 'third']);

  const validStored = registry.snapshot().connectors[0]!;
  const polluted = {
    schema: 1,
    connectors: [
      null,
      'connector',
      { id: 'bad-kind', kind: 'oracle', location: 'oracle://x' },
      validStored,
      { ...validStored, id: 'guarded' },
      { ...validStored, id: 'bad-policy', approval: 'required', approvalQuorum: 9 },
    ],
  };
  assert.deepEqual(
    parseAwsConnectorSnapshot(polluted).map((entry) => entry.id),
    ['plain', 'guarded'],
  );
  const legacyPlain = JSON.parse(JSON.stringify(saved[0]!.connectors[0]!)) as Record<string, unknown>;
  assert.deepEqual(
    parseAwsConnectorSnapshot({ schema: 1, connectors: [legacyPlain] }).map((entry) => entry.id),
    ['guarded'],
  );
  const overflow = {
    schema: 1,
    connectors: Array.from({ length: MAX_AWS_CONNECTORS + 6 }, (_, index) => ({
      id: `conn-${index}`,
      kind: 's3',
      location: `s3://bucket-${index}`,
    })),
  };
  assert.equal(parseAwsConnectorSnapshot(overflow).length, MAX_AWS_CONNECTORS);
  assert.equal(createAwsConnectorRegistry({ snapshot: overflow }).size(), MAX_AWS_CONNECTORS);
  assert.equal(createAwsConnectorRegistry({ snapshot: 'not-a-snapshot' }).size(), 0);
});

test('aws gateway restores and persists connector registrations through host persistence', async () => {
  let stored: unknown = null;
  const saves: AwsConnectorSnapshot[] = [];
  const first = harness({
    connectorPersistence: {
      load: () => stored,
      save: (snapshot) => {
        stored = snapshot;
        saves.push(snapshot);
      },
    },
  });
  const created = await first.call('POST', '/admin/connectors', {
    id: 's3-restored',
    kind: 's3',
    location: 's3://restored-bucket',
    approval: 'required',
    approvalQuorum: 2,
    approvalApprovers: ['ops@platform', 'sre@platform'],
    approvalTtlMs: 60000,
  });
  assert.equal(created.status, 200);
  assert.equal(saves.length, 1);
  assert.equal(saves[0]!.schema, 3);
  const persisted = JSON.parse(JSON.stringify(stored)) as unknown;

  const secondSaves: AwsConnectorSnapshot[] = [];
  const second = harness({
    connectorPersistence: {
      load: () => persisted,
      save: (snapshot) => secondSaves.push(snapshot),
    },
  });
  assert.equal(secondSaves.length, 0);
  assert.deepEqual(second.gateway.registry.snapshot().connectors.map((entry) => entry.id), ['s3-restored']);
  const listed = await second.call('GET', '/admin/connectors');
  assert.equal(listed.status, 200);
  assert.deepEqual((listed.results as { connectors: unknown[] }).connectors, [
    {
      id: 's3-restored',
      kind: 's3',
      location: 's3://restored-bucket',
      credentialsRef: 'aws://default',
      priority: 100,
      approval: 'required',
      approvalQuorum: 2,
      approvalApprovers: ['ops@platform', 'sre@platform'],
      approvalGroups: null,
      approvalTtlMs: 60000,
      capabilities: ['batch-read', 'batch-write'],
    },
  ]);
  await assert.rejects(
    () =>
      second.call('POST', '/admin/connectors', {
        id: 's3-restored',
        kind: 's3',
        location: 's3://other-bucket',
      }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_CONFLICT' && error.status === 409,
  );
  assert.equal(secondSaves.length, 0);
  const plain = await second.call('POST', '/admin/connectors', {
    id: 's3-second',
    kind: 's3',
    location: 's3://second-bucket',
  });
  assert.equal(plain.status, 200);
  assert.equal(secondSaves.length, 1);
  assert.deepEqual(secondSaves[0]!.connectors.map((entry) => entry.id), ['s3-restored', 's3-second']);
  const updated = await second.call(
    'PUT',
    '/admin/connectors/:id',
    { kind: 's3', location: 's3://updated-bucket', priority: 250 },
    { id: 's3-second' },
  );
  assert.equal(updated.status, 200);
  assert.equal((updated.results as { connector: Record<string, unknown> }).connector['location'], 's3://updated-bucket');
  assert.equal(secondSaves.length, 2);
  assert.deepEqual(secondSaves[1]!.connectors.map((entry) => entry.id), ['s3-second', 's3-restored']);
  const removed = await second.call('DELETE', '/admin/connectors/:id', undefined, { id: 's3-restored' });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.results, { id: 's3-restored', removed: true });
  assert.equal(secondSaves.length, 3);
  assert.deepEqual(secondSaves[2]!.connectors.map((entry) => entry.id), ['s3-second']);
  await assert.rejects(
    () => second.call('DELETE', '/admin/connectors/:id', undefined, { id: 's3-restored' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_NOT_FOUND',
  );
});

test('credential sources follow the provider selection and honour second-party hooks', async () => {
  const saved = {
    id: process.env['AWS_ACCESS_KEY_ID'],
    secret: process.env['AWS_SECRET_ACCESS_KEY'],
  };
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAENVPROBE';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'env-probe-secret';
  try {
    for (const provider of ['default', 'env', 'ini', 'instance-metadata', 'token-file'] as const) {
      const source = createAwsCredentialSource({ provider, expireAfterMs: 60000 });
      assert.equal(typeof source, 'function');
    }
    const envSource = createAwsCredentialSource({ provider: 'env', expireAfterMs: 60000 });
    const identity = await envSource();
    assert.equal(identity.accessKeyId, 'AKIAENVPROBE');
    assert.equal(identity.secretAccessKey, 'env-probe-secret');
    const defaultSource = createAwsCredentialSource({ provider: 'default', expireAfterMs: 60000 });
    assert.equal((await defaultSource()).accessKeyId, 'AKIAENVPROBE');

    const hooked = createAwsCredentialSource({ provider: 'env', expireAfterMs: 60000 }, (base) => {
      return async () => {
        const inner = await base();
        return { accessKeyId: 'AKIAWRAPPED', secretAccessKey: inner.secretAccessKey };
      };
    });
    assert.equal((await hooked()).accessKeyId, 'AKIAWRAPPED');

    const extension = defineAwsExtension({ overrides: {} });
    assert.equal(Object.isFrozen(extension), true);
    assert.deepEqual(extension.overrides, {});
  } finally {
    if (saved.id === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
    else process.env['AWS_ACCESS_KEY_ID'] = saved.id;
    if (saved.secret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
    else process.env['AWS_SECRET_ACCESS_KEY'] = saved.secret;
  }
});

test('aws gateway rejects malformed connector plane requests before any network call', async () => {
  const gateway = harness({ endpoint: 'http://127.0.0.1:1' });
  const { call } = gateway;
  assert.equal(DEFAULT_AWS_REGION, 'us-east-1');
  const registered = await call('POST', '/admin/connectors', { id: 's3-main', kind: 's3', location: 's3://connector-bucket' });
  assert.equal(registered.status, 200);
  const listed = await call('GET', '/admin/connectors');
  assert.deepEqual((listed.results as { connectors: unknown[] }).connectors.length, 1);
  await assert.rejects(
    () => call('POST', '/admin/connectors', { id: 'bad', kind: 's3', location: 'nope' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_CONNECTORS',
  );
  await assert.rejects(
    () => call('POST', '/connectors/missing/pull', {}),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_NOT_FOUND',
  );
  await assert.rejects(
    () => call('POST', '/connectors/missing/push', { items: [] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_NOT_FOUND',
  );
  await assert.rejects(
    () => call('GET', '/connectors/missing/health'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_NOT_FOUND',
  );
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/pull', null),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/pull', { query: { key: 'k' }, cursor: 5 }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/pull', { query: { key: 'k' }, cursor: '' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/push', []),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/push', { items: [] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/push', { items: ['x'] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/push', { items: new Array(MAX_AWS_CONNECTOR_ITEMS + 1).fill({ key: 'k', body: 'b' }) }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
});

test('aws gateway maps SDK failures to a retryable 502 and health to a soft failure', async () => {
  const server = await startProtocolServer();
  try {
    const gateway = harness({ endpoint: server.base, requestTimeoutMs: 2000 });
    await gateway.call('POST', '/admin/connectors', { id: 's3-main', kind: 's3', location: 's3://connector-bucket' });
    await assert.rejects(
      () => gateway.call('POST', '/connectors/s3-main/pull', { query: { key: 'boom' } }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_AWS_CONNECTOR_FAILED' && error.status === 502 && error.retryable,
    );
    await gateway.call('POST', '/admin/connectors', {
      id: 'sqs-dead',
      kind: 'sqs',
      location: 'http://127.0.0.1:1/123456789012/dead',
    });
    const dead = await gateway.call('GET', '/connectors/sqs-dead/health');
    const health = dead.results as { ok: boolean; message: string };
    assert.equal(health.ok, false);
    assert.equal(typeof health.message, 'string');
  } finally {
    await server.close();
  }
});

test('aws gateway dispatches every default connector driver over real SigV4 HTTP', async () => {
  const saved = {
    id: process.env['AWS_ACCESS_KEY_ID'],
    secret: process.env['AWS_SECRET_ACCESS_KEY'],
  };
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAPROBE';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'probe-secret';
  const server = await startProtocolServer();
  try {
    const gateway = harness({ endpoint: server.base, requestTimeoutMs: 3000 });
    const register = (body: unknown): Promise<void> =>
      gateway.call('POST', '/admin/connectors', body).then(() => undefined);

    await register({ id: 's3-main', kind: 's3', location: 's3://connector-bucket' });
    const s3Pull = await gateway.call('POST', '/connectors/s3-main/pull', { query: { key: 'kv/k1' } });
    assert.deepEqual((s3Pull.results as { rows: unknown[]; nextCursor: null; degraded: boolean }).rows, [
      { key: 'kv/k1', body: 's3-body', contentType: 'text/plain', etag: '"etag-1"' },
    ]);
    assert.equal((s3Pull.results as { nextCursor: null }).nextCursor, null);
    assert.equal((s3Pull.results as { degraded: boolean }).degraded, false);
    const s3Bare = await gateway.call('POST', '/connectors/s3-main/pull', { query: { key: 'kv/nometa' } });
    assert.deepEqual((s3Bare.results as { rows: unknown[] }).rows, [
      { key: 'kv/nometa', body: 'bare-body', contentType: null, etag: '"etag-bare"' },
    ]);
    const s3NoEtag = await gateway.call('POST', '/connectors/s3-main/pull', { query: { key: 'kv/noetag' } });
    assert.deepEqual((s3NoEtag.results as { rows: unknown[] }).rows, [
      { key: 'kv/noetag', body: 'no-etag', contentType: 'text/plain', etag: null },
    ]);
    const s3Empty = await gateway.call('POST', '/connectors/s3-main/pull', { query: { key: 'kv/emptybody' } });
    assert.equal((s3Empty.results as { rows: unknown[] }).rows.length, 1);
    const s3Push = await gateway.call('POST', '/connectors/s3-main/push', {
      items: [
        { key: 'kv/k2', body: 'payload' },
        { key: 'kv/k3', body: 'payload-2', contentType: 'application/json' },
      ],
    });
    assert.deepEqual(s3Push.results, { applied: 2, degraded: false });
    assert.equal(s3Push.applied, 42);
    const s3Health = await gateway.call('GET', '/connectors/s3-main/health');
    assert.deepEqual(s3Health.results, { ok: true, message: null });
    const s3Write = server.requests.find((request) => request.method === 'PUT' && request.url.startsWith('/connector-bucket/kv/k2'));
    assert.ok(s3Write);
    assert.equal(s3Write.authorization?.startsWith('AWS4-HMAC-SHA256'), true);
    assert.match(s3Write.body, /payload/);

    await register({ id: 'sqs-main', kind: 'sqs', location: `${server.base}/123456789012/orders` });
    const sqsPull = await gateway.call('POST', '/connectors/sqs-main/pull', {
      query: { maxMessages: 5, waitTimeSeconds: 0 },
    });
    assert.deepEqual((sqsPull.results as { rows: unknown[] }).rows, [
      { messageId: 'msg-1', body: 'hello', receiptHandle: 'rh-1' },
    ]);
    const sqsPullDefault = await gateway.call('POST', '/connectors/sqs-main/pull', {});
    assert.equal((sqsPullDefault.results as { rows: unknown[] }).rows.length, 1);
    const sqsPush = await gateway.call('POST', '/connectors/sqs-main/push', {
      items: [{ body: 'hello', delaySeconds: 0 }, { body: 'world' }],
    });
    assert.equal((sqsPush.results as { applied: number }).applied, 2);
    const sqsHealth = await gateway.call('GET', '/connectors/sqs-main/health');
    assert.deepEqual(sqsHealth.results, { ok: true, message: null });

    await register({ id: 'sns-main', kind: 'sns', location: 'arn:aws:sns:us-east-1:123456789012:orders' });
    await assert.rejects(
      () => gateway.call('POST', '/connectors/sns-main/pull', {}),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_CAPABILITY_UNSUPPORTED' && error.status === 403,
    );
    const snsPush = await gateway.call('POST', '/connectors/sns-main/push', {
      items: [{ message: 'hello' }, { message: 'with-subject', subject: 'subject' }],
    });
    assert.equal((snsPush.results as { applied: number }).applied, 2);
    const snsHealth = await gateway.call('GET', '/connectors/sns-main/health');
    assert.deepEqual(snsHealth.results, { ok: true, message: null });
    assert.equal(
      server.requests.some((request) => request.body.includes('Action=Publish')),
      true,
    );

    await register({ id: 'ddb-main', kind: 'dynamodb', location: 'dynamodb://orders' });
    const ddbPull = await gateway.call('POST', '/connectors/ddb-main/pull', { query: { key: { id: { S: 'o1' } } } });
    assert.deepEqual((ddbPull.results as { rows: unknown[] }).rows, [{ id: { S: 'o1' } }]);
    const ddbMiss = await gateway.call('POST', '/connectors/ddb-main/pull', { query: { key: { id: { S: 'missing' } } } });
    assert.deepEqual((ddbMiss.results as { rows: unknown[] }).rows, []);
    const ddbPush = await gateway.call('POST', '/connectors/ddb-main/push', {
      items: [{ item: { id: { S: 'o2' } } }],
    });
    assert.equal((ddbPush.results as { applied: number }).applied, 1);
    const ddbHealth = await gateway.call('GET', '/connectors/ddb-main/health');
    assert.deepEqual(ddbHealth.results, { ok: true, message: null });

    await register({ id: 'kinesis-main', kind: 'kinesis', location: 'kinesis://nova-stream' });
    const kinesisPull = await gateway.call('POST', '/connectors/kinesis-main/pull', {
      query: { shardId: 'shardId-000000000000', iteratorType: 'TRIM_HORIZON', limit: 10 },
    });
    assert.deepEqual(kinesisPull.results, {
      rows: [
        {
          sequenceNumber: '1',
          partitionKey: 'p1',
          data: 'x',
          approximateArrivalTimestamp: new Date(1700000000 * 1000).toISOString(),
        },
      ],
      nextCursor: 'iter-2',
      degraded: false,
    });
    const kinesisNext = await gateway.call('POST', '/connectors/kinesis-main/pull', {
      query: {},
      cursor: 'iter-2',
    });
    assert.equal((kinesisNext.results as { nextCursor: string }).nextCursor, 'iter-2');
    const kinesisTail = await gateway.call('POST', '/connectors/kinesis-main/pull', {
      query: {},
      cursor: 'iter-final',
    });
    assert.deepEqual(kinesisTail.results, { rows: [], nextCursor: null, degraded: false });
    const kinesisDefault = await gateway.call('POST', '/connectors/kinesis-main/pull', {
      query: { shardId: 'shardId-000000000000' },
    });
    assert.equal((kinesisDefault.results as { rows: unknown[] }).rows.length, 1);
    const kinesisPush = await gateway.call('POST', '/connectors/kinesis-main/push', {
      items: [{ partitionKey: 'p1', data: 'payload' }],
    });
    assert.equal((kinesisPush.results as { applied: number }).applied, 1);
    const kinesisHealth = await gateway.call('GET', '/connectors/kinesis-main/health');
    assert.deepEqual(kinesisHealth.results, { ok: true, message: null });

    await register({ id: 'cwm-main', kind: 'cloudwatch-metrics', location: 'cloudwatch://NovaDB' });
    const cwmPull = await gateway.call('POST', '/connectors/cwm-main/pull', {
      query: { queries: [{ Id: 'q1', Expression: 'm1' }], startTime: 0, endTime: 60000 },
    });
    assert.deepEqual(cwmPull.results, {
      rows: [
        { id: 'q1', value: 1, timestamp: new Date(1700000000 * 1000).toISOString() },
        { id: 'q1', value: 2, timestamp: new Date(1700000060 * 1000).toISOString() },
      ],
      nextCursor: null,
      degraded: false,
    });
    const cwmPaged = await gateway.call('POST', '/connectors/cwm-main/pull', {
      query: { queries: [{ Id: 'q1', Expression: 'm1' }], startTime: 0, endTime: 60000, nextToken: 'tok' },
    });
    assert.equal((cwmPaged.results as { nextCursor: string }).nextCursor, 'metric-next');
    const cwmPush = await gateway.call('POST', '/connectors/cwm-main/push', {
      items: [
        { metricName: 'latency', value: 1.5 },
        { metricName: 'latency', value: 2, unit: 'Count', timestamp: 1700000000000 },
      ],
    });
    assert.equal((cwmPush.results as { applied: number }).applied, 2);
    const cwmHealth = await gateway.call('GET', '/connectors/cwm-main/health');
    assert.deepEqual(cwmHealth.results, { ok: true, message: null });

    await register({ id: 'cwl-main', kind: 'cloudwatch-logs', location: 'cloudwatch-logs://nova:s1' });
    const cwlPull = await gateway.call('POST', '/connectors/cwl-main/pull', { query: { filterPattern: 'm' } });
    assert.deepEqual(cwlPull.results, {
      rows: [{ timestamp: 1700000000000, message: 'm', logStreamName: 's1', ingestionTime: 1700000000000 }],
      nextCursor: null,
      degraded: false,
    });
    const cwlPaged = await gateway.call('POST', '/connectors/cwl-main/pull', { query: { filterPattern: 'page' } });
    assert.equal((cwlPaged.results as { nextCursor: string }).nextCursor, 'log-next');
    const cwlBare = await gateway.call('POST', '/connectors/cwl-main/pull', {});
    assert.equal((cwlBare.results as { rows: unknown[] }).rows.length, 1);
    const cwlNext = await gateway.call('POST', '/connectors/cwl-main/pull', { query: { nextToken: 'log-next' } });
    assert.equal((cwlNext.results as { rows: unknown[] }).rows.length, 1);
    const cwlPush = await gateway.call('POST', '/connectors/cwl-main/push', {
      items: [{ message: 'm', timestamp: 1700000000000 }, { message: 'n' }],
    });
    assert.equal((cwlPush.results as { applied: number }).applied, 2);
    await register({ id: 'cwl-group', kind: 'cloudwatch-logs', location: 'cloudwatch-logs://nova' });
    const cwlGroupPull = await gateway.call('POST', '/connectors/cwl-group/pull', {});
    assert.equal((cwlGroupPull.results as { rows: unknown[] }).rows.length, 1);
    await assert.rejects(
      () => gateway.call('POST', '/connectors/cwl-group/push', { items: [{ message: 'm' }] }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
    );
    const cwlHealth = await gateway.call('GET', '/connectors/cwl-main/health');
    assert.deepEqual(cwlHealth.results, { ok: true, message: null });

    const auroraLocation =
      'aurora://appdb/arn:aws:rds:us-east-1:123456789012:cluster:demo/arn:aws:secretsmanager:us-east-1:123456789012:secret:demo/abc';
    await register({ id: 'aurora-main', kind: 'aurora', location: auroraLocation });
    const auroraPull = await gateway.call('POST', '/connectors/aurora-main/pull', {
      query: { sql: 'SELECT * FROM t' },
    });
    assert.deepEqual((auroraPull.results as { rows: unknown[] }).rows, [
      { s: 'x', l: 5, d: 1.5, b: true, n: null, blob: Buffer.from('bin').toString('base64'), empty: null },
    ]);
    const auroraParam = await gateway.call('POST', '/connectors/aurora-main/pull', {
      query: { sql: 'SELECT * FROM t WHERE id = :id', parameters: [{ name: 'id', value: { longValue: 1 } }] },
    });
    assert.equal((auroraParam.results as { rows: unknown[] }).rows.length, 1);
    const auroraPush = await gateway.call('POST', '/connectors/aurora-main/push', {
      items: [
        { sql: 'INSERT INTO t VALUES (1)' },
        { sql: 'INSERT INTO t VALUES (:v)', parameters: [{ name: 'v', value: { longValue: 2 } }] },
      ],
    });
    assert.equal((auroraPush.results as { applied: number }).applied, 2);
    const auroraHealth = await gateway.call('GET', '/connectors/aurora-main/health');
    assert.deepEqual(auroraHealth.results, { ok: true, message: null });

    await register({ id: 'os-main', kind: 'opensearch', location: `${server.base}/logs` });
    const osPull = await gateway.call('POST', '/connectors/os-main/pull', {});
    assert.deepEqual(osPull.results, {
      rows: [{ index: 'logs', id: '1', score: 1, source: { a: 1 } }],
      nextCursor: null,
      degraded: false,
    });
    const osSized = await gateway.call('POST', '/connectors/os-main/pull', {
      query: { query: { match_all: {} }, size: 3 },
    });
    assert.equal((osSized.results as { rows: unknown[] }).rows.length, 1);
    const osPush = await gateway.call('POST', '/connectors/os-main/push', {
      items: [{ document: { a: 1 }, id: 'doc-1' }, { document: { a: 2 } }],
    });
    assert.equal((osPush.results as { applied: number }).applied, 2);
    const osHealth = await gateway.call('GET', '/connectors/os-main/health');
    assert.deepEqual(osHealth.results, { ok: true, message: null });
  } finally {
    await server.close();
    if (saved.id === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
    else process.env['AWS_ACCESS_KEY_ID'] = saved.id;
    if (saved.secret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
    else process.env['AWS_SECRET_ACCESS_KEY'] = saved.secret;
  }
});

test('aws gateway validates driver level query and item fields across kinds', async () => {
  const gateway = harness({ endpoint: 'http://127.0.0.1:1' });
  const { call } = gateway;
  await call('POST', '/admin/connectors', { id: 's3-main', kind: 's3', location: 's3://connector-bucket' });
  await call('POST', '/admin/connectors', { id: 'sqs-main', kind: 'sqs', location: 'http://127.0.0.1:1/q' });
  await call('POST', '/admin/connectors', { id: 'ddb-main', kind: 'dynamodb', location: 'dynamodb://orders' });
  await call('POST', '/admin/connectors', { id: 'cwm-main', kind: 'cloudwatch-metrics', location: 'cloudwatch://NovaDB' });
  await call('POST', '/admin/connectors', { id: 'cwl-main', kind: 'cloudwatch-logs', location: 'cloudwatch-logs://nova:s1' });
  await call('POST', '/admin/connectors', {
    id: 'aurora-main',
    kind: 'aurora',
    location:
      'aurora://appdb/arn:aws:rds:us-east-1:123456789012:cluster:demo/arn:aws:secretsmanager:us-east-1:123456789012:secret:demo/abc',
  });
  await call('POST', '/admin/connectors', { id: 'os-main', kind: 'opensearch', location: 'http://127.0.0.1:1/logs' });
  await call('POST', '/admin/connectors', { id: 'sns-main', kind: 'sns', location: 'arn:aws:sns:us-east-1:123456789012:orders' });
  const badQueries: Array<[string, Record<string, unknown>]> = [
    ['s3-main', { query: { key: 5 } }],
    ['s3-main', { query: { key: '' } }],
    ['sqs-main', { query: { maxMessages: 11 } }],
    ['sqs-main', { query: { maxMessages: 1.5 } }],
    ['sqs-main', { query: { waitTimeSeconds: 21 } }],
    ['ddb-main', { query: { key: 'id' } }],
    ['ddb-main', { query: { key: [] } }],
    ['cwm-main', { query: { queries: [], startTime: 0, endTime: 1 } }],
    ['cwm-main', { query: { queries: 'q1', startTime: 0, endTime: 1 } }],
    ['cwm-main', { query: { queries: [{ Id: 'q1' }], startTime: 'now', endTime: 1 } }],
    ['cwm-main', { query: { queries: [{ Id: 'q1' }], startTime: Infinity, endTime: 1 } }],
    ['cwl-main', { query: { filterPattern: 7 } }],
    ['aurora-main', { query: { sql: '' } }],
    ['cwl-main', { query: { nextToken: '' } }],
  ];
  for (const [id, body] of badQueries) {
    await assert.rejects(
      () => call('POST', `/connectors/${id}/pull`, body),
      (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
      `${id} must reject pull ${JSON.stringify(body)}`,
    );
  }
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/pull', { query: null }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/cwl-main/pull', { query: [] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/push', { items: [{ key: 'k' }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/s3-main/push', { items: [{ key: 'k', body: 'b', contentType: 7 }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/sqs-main/push', { items: [{ body: 'b', delaySeconds: 901 }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/ddb-main/push', { items: [{ item: 'x' }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/cwm-main/push', { items: [{ metricName: 'm', value: 'x' }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/cwm-main/push', { items: [{ metricName: 'm', value: 1, timestamp: 'x' }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/cwl-main/push', { items: [{ message: 5 }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/aurora-main/push', { items: [{ sql: 5 }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/os-main/push', { items: [{ document: 'x' }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/os-main/pull', { query: { size: 0 } }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
  await assert.rejects(
    () => call('POST', '/connectors/sns-main/push', { items: [{ message: 'm', subject: 7 }] }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
  );
});

test('aws extension overrides replace drivers, gate missing capabilities and wrap credentials', async () => {
  const saved = {
    id: process.env['AWS_ACCESS_KEY_ID'],
    secret: process.env['AWS_SECRET_ACCESS_KEY'],
  };
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAENVPROBE';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'env-probe-secret';
  const server = await startProtocolServer();
  try {
    const customDriver: AwsConnectorDriver = {
      kind: 's3',
      async pull(query, cursor, context) {
        const see = context.target as { readonly kind: string; readonly bucket: string };
        return {
          rows: [{ custom: true, query, cursor, bucket: see.bucket, region: context.region, endpoint: context.endpoint, timeout: context.requestTimeoutMs }],
          nextCursor: 'custom-next',
          degraded: true,
        };
      },
      async push(items) {
        return { applied: Array.isArray(items) ? items.length : 0, degraded: true };
      },
      async health() {
        return { ok: false, message: 'custom-health' };
      },
    };
    const gateway = harness({
      endpoint: null,
      region: 'eu-west-1',
      requestTimeoutMs: 1234,
      extension: defineAwsExtension({ overrides: { s3: customDriver } }),
    });
    await gateway.call('POST', '/admin/connectors', { id: 's3-custom', kind: 's3', location: 's3://connector-bucket' });
    const pulled = await gateway.call('POST', '/connectors/s3-custom/pull', { query: { key: 'k' }, cursor: 'c1' });
    assert.deepEqual(pulled.results, {
      rows: [
        {
          custom: true,
          query: { key: 'k' },
          cursor: 'c1',
          bucket: 'connector-bucket',
          region: 'eu-west-1',
          endpoint: null,
          timeout: 1234,
        },
      ],
      nextCursor: 'custom-next',
      degraded: true,
    });
    const pushed = await gateway.call('POST', '/connectors/s3-custom/push', { items: [{ key: 'k', body: 'b' }] });
    assert.deepEqual(pushed.results, { applied: 1, degraded: true });
    const health = await gateway.call('GET', '/connectors/s3-custom/health');
    assert.deepEqual(health.results, { ok: false, message: 'custom-health' });

    const noRead = harness({
      extension: defineAwsExtension({
        overrides: {
          s3: {
            kind: 's3',
            async push() {
              return { applied: 0, degraded: false };
            },
            async health() {
              throw 'raw-health-failure';
            },
          },
        },
      }),
    });
    await noRead.call('POST', '/admin/connectors', { id: 's3-write-only', kind: 's3', location: 's3://connector-bucket' });
    await assert.rejects(
      () => noRead.call('POST', '/connectors/s3-write-only/pull', {}),
      (error: unknown) => error instanceof NovaError && error.code === 'E_CAPABILITY_UNSUPPORTED',
    );
    const softFailure = await noRead.call('GET', '/connectors/s3-write-only/health');
    assert.deepEqual(softFailure.results, { ok: false, message: 'raw-health-failure' });

    const noWrite = harness({
      extension: defineAwsExtension({
        overrides: {
          s3: {
            kind: 's3',
            async pull() {
              return { rows: [], nextCursor: null, degraded: false };
            },
            async health() {
              return { ok: true, message: null };
            },
          },
        },
      }),
    });
    await noWrite.call('POST', '/admin/connectors', { id: 's3-read-only', kind: 's3', location: 's3://connector-bucket' });
    await assert.rejects(
      () => noWrite.call('POST', '/connectors/s3-read-only/push', { items: [{ key: 'k', body: 'b' }] }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_CAPABILITY_UNSUPPORTED',
    );

    const wrapped = harness({
      endpoint: server.base,
      requestTimeoutMs: 3000,
      extension: defineAwsExtension({
        credentials: (base) => async () => {
          const inner = await base();
          return { accessKeyId: 'AKIAWRAPPED', secretAccessKey: inner.secretAccessKey };
        },
      }),
    });
    await wrapped.call('POST', '/admin/connectors', { id: 's3-wrapped', kind: 's3', location: 's3://connector-bucket' });
    await wrapped.call('POST', '/connectors/s3-wrapped/push', { items: [{ key: 'kv/w', body: 'wrapped' }] });
    const wrappedRequest = server.requests.find((request) => request.url.startsWith('/connector-bucket/kv/w'));
    assert.ok(wrappedRequest?.authorization?.includes('AKIAWRAPPED'));
    await wrapped.call('POST', '/admin/aws/credentials', { provider: 'env', expireAfterMs: 60000 });
    await wrapped.call('POST', '/connectors/s3-wrapped/push', { items: [{ key: 'kv/w2', body: 'wrapped-2' }] });
    const rotated = server.requests.find((request) => request.url.startsWith('/connector-bucket/kv/w2'));
    assert.ok(rotated?.authorization?.includes('AKIAWRAPPED'));

    assert.equal(createAwsDrivers().size, 9);
    const merged = createAwsDrivers({ s3: customDriver });
    assert.equal(merged.size, 9);
    assert.equal(merged.get('s3'), customDriver);
  } finally {
    await server.close();
    if (saved.id === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
    else process.env['AWS_ACCESS_KEY_ID'] = saved.id;
    if (saved.secret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
    else process.env['AWS_SECRET_ACCESS_KEY'] = saved.secret;
  }
});


test('aws gateway validates the complete push batch before any item is written', async () => {
  const saved = {
    id: process.env['AWS_ACCESS_KEY_ID'],
    secret: process.env['AWS_SECRET_ACCESS_KEY'],
  };
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAATOMIC';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'atomic-secret';
  const server = await startProtocolServer();
  try {
    const gateway = harness({ endpoint: server.base, requestTimeoutMs: 3000 });
    await gateway.call('POST', '/admin/connectors', {
      id: 's3-atomic',
      kind: 's3',
      location: 's3://atomic-bucket',
    });
    await assert.rejects(
      () =>
        gateway.call('POST', '/connectors/s3-atomic/push', {
          items: [
            { key: 'kv/first', body: 'valid-first' },
            { key: 'kv/second' },
          ],
        }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY',
    );
    assert.equal(server.requests.length, 0);
    const accepted = await gateway.call('POST', '/connectors/s3-atomic/push', {
      items: [{ key: 'kv/first', body: 'valid-first' }],
    });
    assert.deepEqual(accepted.results, { applied: 1, degraded: false });
    assert.equal(server.requests.filter((request) => request.method === 'PUT').length, 1);
  } finally {
    await server.close();
    if (saved.id === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
    else process.env['AWS_ACCESS_KEY_ID'] = saved.id;
    if (saved.secret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
    else process.env['AWS_SECRET_ACCESS_KEY'] = saved.secret;
  }
});

test('aws default drivers validate push batches without side effects', async () => {
  const locations: Readonly<Record<AwsConnectorKind, string>> = {
    s3: 's3://driver-bucket',
    sqs: 'http://127.0.0.1:1/123456789012/driver-queue',
    sns: 'arn:aws:sns:us-east-1:123456789012:driver-topic',
    dynamodb: 'dynamodb://driver-table',
    kinesis: 'kinesis://driver-stream',
    'cloudwatch-metrics': 'cloudwatch://NovaDB',
    'cloudwatch-logs': 'cloudwatch-logs://driver-group:driver-stream',
    aurora:
      'aurora://driverdb/arn:aws:rds:us-east-1:123456789012:cluster:driver/arn:aws:secretsmanager:us-east-1:123456789012:secret:driver/abc',
    opensearch: 'http://127.0.0.1:1/driver-index',
  };
  const validItems: Readonly<Record<AwsConnectorKind, readonly unknown[]>> = {
    s3: [{ key: 'k', body: 'b' }],
    sqs: [{ body: 'b' }],
    sns: [{ message: 'm' }],
    dynamodb: [{ item: { id: { S: '1' } } }],
    kinesis: [{ partitionKey: 'p', data: 'd' }],
    'cloudwatch-metrics': [{ metricName: 'm', value: 1 }],
    'cloudwatch-logs': [{ message: 'm' }],
    aurora: [{ sql: 'SELECT 1' }],
    opensearch: [{ document: { a: 1 } }],
  };
  const contextFor = (location: string, kind: AwsConnectorKind) =>
    ({
      region: 'us-east-1',
      endpoint: null,
      requestTimeoutMs: 1000,
      credentials: async () => ({ accessKeyId: 'AKIADRIVER', secretAccessKey: 'driver-secret' }),
      target: parseAwsConnectorLocation(kind, location),
    });
  const isBadQuery = (error: unknown): boolean =>
    error instanceof NovaError && error.code === 'E_AWS_BAD_QUERY';
  const badBatches: readonly unknown[] = [
    [],
    'x',
    [null],
    [7],
    new Array(MAX_AWS_CONNECTOR_ITEMS + 1).fill({}),
    [{}],
  ];
  assert.equal(DEFAULT_AWS_DRIVERS.length, 9);
  for (const driver of DEFAULT_AWS_DRIVERS) {
    assert.equal(typeof driver.validatePush, 'function', driver.kind);
    assert.equal(typeof driver.push, 'function', driver.kind);
    const context = contextFor(locations[driver.kind], driver.kind);
    driver.validatePush!(validItems[driver.kind], context);
    for (const batch of badBatches) {
      assert.throws(() => driver.validatePush!(batch, context), isBadQuery, driver.kind);
      await assert.rejects(() => driver.push!(batch, context), isBadQuery, driver.kind);
    }
  }
  const logs = DEFAULT_AWS_DRIVERS.find((driver) => driver.kind === 'cloudwatch-logs');
  assert.ok(logs?.validatePush !== undefined && logs.push !== undefined);
  const streamless = contextFor('cloudwatch-logs://driver-group', 'cloudwatch-logs');
  assert.throws(
    () => logs.validatePush!([{ message: 'm' }], streamless),
    isBadQuery,
  );
  await assert.rejects(
    () => logs.push!([{ message: 'm' }], streamless),
    isBadQuery,
  );
});

test('aws gateway delegates push validation to overridden drivers', async () => {
  const seen: unknown[] = [];
  const validating = harness({
    extension: defineAwsExtension({
      overrides: {
        s3: {
          kind: 's3',
          validatePush(items) {
            seen.push(items);
            const first = Array.isArray(items) ? (items[0] as Record<string, unknown>) : {};
            if (first['custom'] !== true) {
              throw new NovaError('E_AWS_BAD_QUERY', 'custom item schema');
            }
          },
          async push(items) {
            return { applied: Array.isArray(items) ? items.length : 0, degraded: false };
          },
          async health() {
            return { ok: true, message: null };
          },
        },
      },
    }),
  });
  await validating.call('POST', '/admin/connectors', {
    id: 's3-custom-validate',
    kind: 's3',
    location: 's3://custom-validate',
  });
  await assert.rejects(
    () =>
      validating.call('POST', '/connectors/s3-custom-validate/push', {
        items: [{ custom: false }],
      }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_AWS_BAD_QUERY' &&
      error.message === 'custom item schema',
  );
  const accepted = await validating.call('POST', '/connectors/s3-custom-validate/push', {
    items: [{ custom: true }],
  });
  assert.deepEqual(accepted.results, { applied: 1, degraded: false });
  assert.equal(seen.length, 2);

  const rawFailure = harness({
    extension: defineAwsExtension({
      overrides: {
        s3: {
          kind: 's3',
          validatePush() {
            throw 'raw-validator-failure';
          },
          async push() {
            return { applied: 1, degraded: false };
          },
          async health() {
            return { ok: true, message: null };
          },
        },
      },
    }),
  });
  await rawFailure.call('POST', '/admin/connectors', {
    id: 's3-raw-validator',
    kind: 's3',
    location: 's3://raw-validator',
  });
  await assert.rejects(
    () =>
      rawFailure.call('POST', '/connectors/s3-raw-validator/push', {
        items: [{ custom: true }],
      }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_AWS_CONNECTOR_FAILED' &&
      error.status === 502 &&
      error.message.includes('raw-validator-failure'),
  );

  const openSchema = harness({
    extension: defineAwsExtension({
      overrides: {
        s3: {
          kind: 's3',
          async push() {
            return { applied: 1, degraded: false };
          },
          async health() {
            return { ok: true, message: null };
          },
        },
      },
    }),
  });
  await openSchema.call('POST', '/admin/connectors', {
    id: 's3-open-schema',
    kind: 's3',
    location: 's3://open-schema',
  });
  const openAccepted = await openSchema.call('POST', '/connectors/s3-open-schema/push', {
    items: [{ anything: 1 }],
  });
  assert.deepEqual(openAccepted.results, { applied: 1, degraded: false });
});

test('aws gateway maps direct push failures through connectorFailure', async () => {
  const novaFailure = harness({
    extension: defineAwsExtension({
      overrides: {
        s3: {
          kind: 's3',
          async push() {
            throw new NovaError('E_AWS_BAD_QUERY', 'driver-rejected');
          },
          async health() {
            return { ok: true, message: null };
          },
        },
      },
    }),
  });
  await novaFailure.call('POST', '/admin/connectors', {
    id: 's3-nova-push',
    kind: 's3',
    location: 's3://nova-push',
  });
  await assert.rejects(
    () => novaFailure.call('POST', '/connectors/s3-nova-push/push', { items: [{ key: 'k' }] }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_AWS_BAD_QUERY' &&
      error.status === 422 &&
      error.message === 'driver-rejected',
  );

  const rawFailure = harness({
    extension: defineAwsExtension({
      overrides: {
        s3: {
          kind: 's3',
          async push() {
            throw 'raw-push-failure';
          },
          async health() {
            return { ok: true, message: null };
          },
        },
      },
    }),
  });
  await rawFailure.call('POST', '/admin/connectors', {
    id: 's3-raw-push',
    kind: 's3',
    location: 's3://raw-push',
  });
  await assert.rejects(
    () => rawFailure.call('POST', '/connectors/s3-raw-push/push', { items: [{ key: 'k' }] }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_AWS_CONNECTOR_FAILED' &&
      error.status === 502 &&
      error.retryable === true &&
      error.message.includes('raw-push-failure'),
  );
});

test('aws gateway exposes connector audit pages, jsonl export and verification', async () => {
  const gateway = createAwsGateway();
  const host = harness();
  await host.call('POST', '/admin/connectors', {
    id: 'lake',
    kind: 's3',
    location: 's3://acme-lake',
  });
  await host.call(
    'PUT',
    '/admin/connectors/:id',
    { kind: 's3', location: 's3://acme-lake-next', priority: 150 },
    { id: 'lake' },
  );
  await host.call('POST', '/admin/connectors', {
    id: 'events',
    kind: 'sqs',
    location: 'https://sqs.us-east-1.amazonaws.com/123456789012/orders',
  });
  await host.call('DELETE', '/admin/connectors/:id', undefined, { id: 'events' });

  const listed = await host.call(
    'GET',
    '/admin/connectors/audit',
    undefined,
    {},
    'http://localhost/admin/connectors/audit?limit=2',
  );
  const audit = (listed.results as { audit: Record<string, unknown> }).audit;
  assert.equal(audit['matched'], 4);
  assert.equal((audit['entries'] as unknown[]).length, 2);
  assert.equal(audit['nextAfter'], 2);
  const auditHead = audit['head'] as { seq: number; hash: string };
  assert.equal(auditHead.seq, 4);
  assert.match(auditHead.hash, /^[0-9a-f]{64}$/);
  assert.equal(audit['intact'], true);

  const filtered = await host.call(
    'GET',
    '/admin/connectors/audit',
    undefined,
    {},
    'http://localhost/admin/connectors/audit?action=remove&connectorId=events&after=2',
  );
  const filteredAudit = (filtered.results as { audit: { entries: Array<Record<string, unknown>> } }).audit;
  assert.equal(filteredAudit.entries.length, 1);
  assert.equal(filteredAudit.entries[0]!['action'], 'remove');
  assert.equal(filteredAudit.entries[0]!['connectorId'], 'events');

  const jsonl = await host.call(
    'GET',
    '/admin/connectors/audit',
    undefined,
    {},
    'http://localhost/admin/connectors/audit?format=jsonl&limit=1',
  );
  assert.equal(jsonl.status, 200);
  assert.equal(jsonl.results, null);
  assert.equal(jsonl.raw?.contentType, 'application/x-ndjson; charset=utf-8');
  assert.equal(
    jsonl.raw?.headers?.['content-disposition'],
    'attachment; filename="aws-connector-audit.jsonl"',
  );
  assert.equal(jsonl.raw?.headers?.['x-nova-applied'], '42');
  assert.equal(jsonl.raw?.body.trimEnd().split('\n').length, 1);
  assert.equal((JSON.parse(jsonl.raw!.body.trim()) as { seq: number }).seq, 1);

  const verified = await host.call(
    'GET',
    '/admin/connectors/audit/verify',
    undefined,
    {},
    'http://localhost/admin/connectors/audit/verify',
  );
  const verification = (verified.results as { verification: Record<string, unknown> }).verification;
  assert.equal(verification['valid'], true);
  assert.equal(verification['checked'], 4);
  assert.equal((verification['head'] as { seq: number }).seq, 4);
  assert.equal(gateway.registry.verifyAudit().valid, true);

  const badUrls = [
    'http://localhost/admin/connectors/audit?unknown=1',
    'http://localhost/admin/connectors/audit?action=drop',
    'http://localhost/admin/connectors/audit?connectorId=',
    `http://localhost/admin/connectors/audit?connectorId=${'x'.repeat(65)}`,
    'http://localhost/admin/connectors/audit?after=-1',
    'http://localhost/admin/connectors/audit?after=12345678901',
    'http://localhost/admin/connectors/audit?limit=abc',
    'http://localhost/admin/connectors/audit?limit=0',
    'http://localhost/admin/connectors/audit?limit=201',
    'http://localhost/admin/connectors/audit?format=xml',
    'http://localhost/admin/connectors/audit/verify?limit=1',
  ];
  for (const url of badUrls) {
    const key = url.includes('/verify') ? '/admin/connectors/audit/verify' : '/admin/connectors/audit';
    await assert.rejects(
      () => host.call('GET', key, undefined, {}, url),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_AWS_BAD_CONNECTORS' &&
        error.status === 422,
      url,
    );
  }
});
