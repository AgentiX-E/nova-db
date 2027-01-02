// Type-level only imports keep the module load free of AWS SDK packages: every
// client module is imported lazily by the driver that needs it.
import type { S3ClientConfigType } from '@aws-sdk/client-s3';
import type { SQSClientConfigType } from '@aws-sdk/client-sqs';
import type { DynamoDBClientConfigType } from '@aws-sdk/client-dynamodb';
import type { KinesisClientConfigType } from '@aws-sdk/client-kinesis';
import type { SNSClientConfigType } from '@aws-sdk/client-sns';
import type { CloudWatchClientConfigType } from '@aws-sdk/client-cloudwatch';
import type { CloudWatchLogsClientConfigType } from '@aws-sdk/client-cloudwatch-logs';
import type { RDSDataClientConfigType } from '@aws-sdk/client-rds-data';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { AwsConnectorTarget } from './connectors.ts';
import type { AwsConnectorKind } from './credentials.ts';
import { NovaError } from './errors.ts';
import type { AwsCredentialSource } from './providers.ts';

export const MAX_AWS_CONNECTOR_ITEMS = 100;

export interface AwsDriverContext {
  readonly region: string;
  readonly endpoint: string | null;
  readonly requestTimeoutMs: number;
  readonly credentials: AwsCredentialSource;
  readonly target: AwsConnectorTarget;
}

export interface AwsConnectorPullResult {
  readonly rows: readonly unknown[];
  readonly nextCursor: string | null;
  readonly degraded: boolean;
}

export interface AwsConnectorPushResult {
  readonly applied: number;
  readonly degraded: boolean;
}

export interface AwsConnectorHealth {
  readonly ok: boolean;
  readonly message: string | null;
}

/**
 * A connector driver is the executable half of a connector kind. Pull and push
 * are optional so a write-only kind (SNS) can declare no read path at all.
 */
export interface AwsConnectorDriver {
  readonly kind: AwsConnectorKind;
  pull?(query: unknown, cursor: string | null, context: AwsDriverContext): Promise<AwsConnectorPullResult>;
  push?(items: unknown, context: AwsDriverContext): Promise<AwsConnectorPushResult>;
  /**
   * Deep, side-effect-free validation of a complete push batch against this
   * kind's item schema and connector target. Called before an approval is
   * recorded or any item is sent so a malformed batch never consumes an
   * approval or partially writes earlier items. Throws `E_AWS_BAD_QUERY`.
   */
  validatePush?(items: unknown, context: AwsDriverContext): void;
  health(context: AwsDriverContext): Promise<AwsConnectorHealth>;
}

function input<T>(value: Record<string, unknown>): T {
  return value as unknown as T;
}

function sdkOptions<T>(context: AwsDriverContext): T {
  const handler = new NodeHttpHandler({
    connectionTimeout: context.requestTimeoutMs,
    requestTimeout: context.requestTimeoutMs,
  });
  const base = { region: context.region, credentials: context.credentials, requestHandler: handler };
  const value = context.endpoint === null ? base : { ...base, endpoint: context.endpoint };
  return value as unknown as T;
}

function requireQueryObject(query: unknown): Record<string, unknown> {
  if (typeof query !== 'object' || query === null || Array.isArray(query)) {
    throw new NovaError('E_AWS_BAD_QUERY', 'query must be an object');
  }
  return query as Record<string, unknown>;
}

function requireString(source: Record<string, unknown>, field: string): string {
  const value = source[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_AWS_BAD_QUERY', `${field} must be a non-empty string`, { field });
  }
  return value;
}

function optionalString(source: Record<string, unknown>, field: string): string | undefined {
  const value = source[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_AWS_BAD_QUERY', `${field} must be a non-empty string`, { field });
  }
  return value;
}

function optionalInteger(source: Record<string, unknown>, field: string, min: number, max: number): number | undefined {
  const value = source[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new NovaError('E_AWS_BAD_QUERY', `${field} must be an integer in [${min}, ${max}]`, { field });
  }
  return value;
}

function requireNumber(source: Record<string, unknown>, field: string): number {
  const value = source[field];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new NovaError('E_AWS_BAD_QUERY', `${field} must be a finite number`, { field });
  }
  return value;
}

function optionalNumber(source: Record<string, unknown>, field: string): number | undefined {
  const value = source[field];
  if (value === undefined) return undefined;
  return requireNumber(source, field);
}

function requireRecord(source: Record<string, unknown>, field: string): Record<string, unknown> {
  const value = source[field];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new NovaError('E_AWS_BAD_QUERY', `${field} must be an object`, { field });
  }
  return value as Record<string, unknown>;
}

function requireArray(source: Record<string, unknown>, field: string): unknown[] {
  const value = source[field];
  if (!Array.isArray(value) || value.length === 0) {
    throw new NovaError('E_AWS_BAD_QUERY', `${field} must be a non-empty array`, { field });
  }
  return value;
}

function itemObjects(items: unknown): Record<string, unknown>[] {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_AWS_CONNECTOR_ITEMS) {
    throw new NovaError('E_AWS_BAD_QUERY', `items must be an array of 1..${MAX_AWS_CONNECTOR_ITEMS} objects`);
  }
  return items.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new NovaError('E_AWS_BAD_QUERY', `items[${index}] must be an object`, { index });
    }
    return item as Record<string, unknown>;
  });
}

// ---------------------------------------------------------------------------
// S3 connector: GetObject pull and PutObject push over the bucket in location.
// ---------------------------------------------------------------------------

interface S3PushEntry {
  readonly key: string;
  readonly body: string;
  readonly contentType: string | undefined;
}

function parseS3PushItems(items: unknown): readonly S3PushEntry[] {
  return itemObjects(items).map((entry) => ({
    key: requireString(entry, 'key'),
    body: requireString(entry, 'body'),
    contentType: optionalString(entry, 'contentType'),
  }));
}

const s3Driver: AwsConnectorDriver = {
  kind: 's3',
  async pull(query, _cursor, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 's3' }>;
    const request = requireQueryObject(query);
    const key = requireString(request, 'key');
    const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
    const client = new S3Client(sdkOptions<S3ClientConfigType>(context));
    const out = await client.send(new GetObjectCommand(input({ Bucket: target.bucket, Key: key })));
    const body = out.Body === undefined ? '' : await out.Body.transformToString();
    return {
      rows: [{ key, body, contentType: out.ContentType ?? null, etag: out.ETag ?? null }],
      nextCursor: null,
      degraded: false,
    };
  },
  validatePush(items) {
    parseS3PushItems(items);
  },
  async push(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 's3' }>;
    const entries = parseS3PushItems(items);
    const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
    const client = new S3Client(sdkOptions<S3ClientConfigType>(context));
    for (const entry of entries) {
      await client.send(
        new PutObjectCommand(
          input({
            Bucket: target.bucket,
            Key: entry.key,
            Body: entry.body,
            ...(entry.contentType === undefined ? {} : { ContentType: entry.contentType }),
          }),
        ),
      );
    }
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 's3' }>;
    const { S3Client, HeadBucketCommand } = await import('@aws-sdk/client-s3');
    const client = new S3Client(sdkOptions<S3ClientConfigType>(context));
    await client.send(new HeadBucketCommand(input({ Bucket: target.bucket })));
    return { ok: true, message: null };
  },
};

// ---------------------------------------------------------------------------
// SQS connector: ReceiveMessage pull and SendMessage push against the queue URL.
// ---------------------------------------------------------------------------

interface SqsPushEntry {
  readonly body: string;
  readonly delaySeconds: number | undefined;
}

function parseSqsPushItems(items: unknown): readonly SqsPushEntry[] {
  return itemObjects(items).map((entry) => ({
    body: requireString(entry, 'body'),
    delaySeconds: optionalInteger(entry, 'delaySeconds', 0, 900),
  }));
}

const sqsDriver: AwsConnectorDriver = {
  kind: 'sqs',
  async pull(query, _cursor, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'sqs' }>;
    const request = requireQueryObject(query);
    const maxMessages = optionalInteger(request, 'maxMessages', 1, 10);
    const waitTimeSeconds = optionalInteger(request, 'waitTimeSeconds', 0, 20);
    const { SQSClient, ReceiveMessageCommand } = await import('@aws-sdk/client-sqs');
    const client = new SQSClient(sdkOptions<SQSClientConfigType>(context));
    const out = await client.send(
      new ReceiveMessageCommand(
        input({
          QueueUrl: target.queueUrl,
          ...(maxMessages === undefined ? {} : { MaxNumberOfMessages: maxMessages }),
          ...(waitTimeSeconds === undefined ? {} : { WaitTimeSeconds: waitTimeSeconds }),
        }),
      ),
    );
    const messages = out.Messages as unknown as Array<{
      readonly MessageId: string;
      readonly Body: string;
      readonly ReceiptHandle: string;
    }>;
    return {
      rows: messages.map((message) => ({
        messageId: message.MessageId,
        body: message.Body,
        receiptHandle: message.ReceiptHandle,
      })),
      nextCursor: null,
      degraded: false,
    };
  },
  validatePush(items) {
    parseSqsPushItems(items);
  },
  async push(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'sqs' }>;
    const entries = parseSqsPushItems(items);
    const { SQSClient, SendMessageCommand } = await import('@aws-sdk/client-sqs');
    const client = new SQSClient(sdkOptions<SQSClientConfigType>(context));
    for (const entry of entries) {
      await client.send(
        new SendMessageCommand(
          input({
            QueueUrl: target.queueUrl,
            MessageBody: entry.body,
            ...(entry.delaySeconds === undefined ? {} : { DelaySeconds: entry.delaySeconds }),
          }),
        ),
      );
    }
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'sqs' }>;
    const { SQSClient, GetQueueAttributesCommand } = await import('@aws-sdk/client-sqs');
    const client = new SQSClient(sdkOptions<SQSClientConfigType>(context));
    await client.send(
      new GetQueueAttributesCommand(input({ QueueUrl: target.queueUrl, AttributeNames: ['QueueArn'] })),
    );
    return { ok: true, message: null };
  },
};

// ---------------------------------------------------------------------------
// SNS connector: write-only Publish to the topic ARN in location.
// ---------------------------------------------------------------------------

interface SnsPushEntry {
  readonly message: string;
  readonly subject: string | undefined;
}

function parseSnsPushItems(items: unknown): readonly SnsPushEntry[] {
  return itemObjects(items).map((entry) => ({
    message: requireString(entry, 'message'),
    subject: optionalString(entry, 'subject'),
  }));
}

const snsDriver: AwsConnectorDriver = {
  kind: 'sns',
  validatePush(items) {
    parseSnsPushItems(items);
  },
  async push(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'sns' }>;
    const entries = parseSnsPushItems(items);
    const { SNSClient, PublishCommand } = await import('@aws-sdk/client-sns');
    const client = new SNSClient(sdkOptions<SNSClientConfigType>(context));
    for (const entry of entries) {
      await client.send(
        new PublishCommand(
          input({
            TopicArn: target.topicArn,
            Message: entry.message,
            ...(entry.subject === undefined ? {} : { Subject: entry.subject }),
          }),
        ),
      );
    }
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'sns' }>;
    const { SNSClient, GetTopicAttributesCommand } = await import('@aws-sdk/client-sns');
    const client = new SNSClient(sdkOptions<SNSClientConfigType>(context));
    await client.send(new GetTopicAttributesCommand(input({ TopicArn: target.topicArn })));
    return { ok: true, message: null };
  },
};

// ---------------------------------------------------------------------------
// DynamoDB connector: GetItem pull and PutItem push in DynamoDB JSON form.
// ---------------------------------------------------------------------------

function parseDynamoDbPushItems(items: unknown): readonly Record<string, unknown>[] {
  return itemObjects(items).map((entry) => requireRecord(entry, 'item'));
}

const dynamodbDriver: AwsConnectorDriver = {
  kind: 'dynamodb',
  async pull(query, _cursor, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'dynamodb' }>;
    const request = requireQueryObject(query);
    const key = requireRecord(request, 'key');
    const { DynamoDBClient, GetItemCommand } = await import('@aws-sdk/client-dynamodb');
    const client = new DynamoDBClient(sdkOptions<DynamoDBClientConfigType>(context));
    const out = await client.send(new GetItemCommand(input({ TableName: target.tableName, Key: key })));
    return {
      rows: out.Item === undefined ? [] : [out.Item],
      nextCursor: null,
      degraded: false,
    };
  },
  validatePush(items) {
    parseDynamoDbPushItems(items);
  },
  async push(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'dynamodb' }>;
    const itemsToWrite = parseDynamoDbPushItems(items);
    const { DynamoDBClient, PutItemCommand } = await import('@aws-sdk/client-dynamodb');
    const client = new DynamoDBClient(sdkOptions<DynamoDBClientConfigType>(context));
    for (const item of itemsToWrite) {
      await client.send(new PutItemCommand(input({ TableName: target.tableName, Item: item })));
    }
    return { applied: itemsToWrite.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'dynamodb' }>;
    const { DynamoDBClient, DescribeTableCommand } = await import('@aws-sdk/client-dynamodb');
    const client = new DynamoDBClient(sdkOptions<DynamoDBClientConfigType>(context));
    await client.send(new DescribeTableCommand(input({ TableName: target.tableName })));
    return { ok: true, message: null };
  },
};

// ---------------------------------------------------------------------------
// Kinesis connector: shard iterator plus GetRecords pull, PutRecord push.
// ---------------------------------------------------------------------------

interface KinesisPushEntry {
  readonly partitionKey: string;
  readonly data: string;
}

function parseKinesisPushItems(items: unknown): readonly KinesisPushEntry[] {
  return itemObjects(items).map((entry) => ({
    partitionKey: requireString(entry, 'partitionKey'),
    data: requireString(entry, 'data'),
  }));
}

const kinesisDriver: AwsConnectorDriver = {
  kind: 'kinesis',
  async pull(query, cursor, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'kinesis' }>;
    const request = requireQueryObject(query);
    const { KinesisClient, GetRecordsCommand, GetShardIteratorCommand } = await import('@aws-sdk/client-kinesis');
    const client = new KinesisClient(sdkOptions<KinesisClientConfigType>(context));
    let iterator = cursor;
    if (iterator === null) {
      const shardId = requireString(request, 'shardId');
      const iteratorType = optionalString(request, 'iteratorType') ?? 'TRIM_HORIZON';
      const described = await client.send(
        new GetShardIteratorCommand(
          input({
            StreamName: target.streamName,
            ShardId: shardId,
            ShardIteratorType: iteratorType,
          }),
        ),
      );
      iterator = described.ShardIterator as string;
    }
    const limit = optionalInteger(request, 'limit', 1, 10000);
    const out = await client.send(
      new GetRecordsCommand(
        input({ ShardIterator: iterator, ...(limit === undefined ? {} : { Limit: limit }) }),
      ),
    );
    const records = out.Records as unknown as Array<{
      readonly SequenceNumber: string;
      readonly PartitionKey: string;
      readonly Data: Uint8Array;
      readonly ApproximateArrivalTimestamp: Date;
    }>;
    return {
      rows: records.map((record) => ({
        sequenceNumber: record.SequenceNumber,
        partitionKey: record.PartitionKey,
        data: Buffer.from(record.Data).toString('utf8'),
        approximateArrivalTimestamp: record.ApproximateArrivalTimestamp.toISOString(),
      })),
      nextCursor: out.NextShardIterator ?? null,
      degraded: false,
    };
  },
  validatePush(items) {
    parseKinesisPushItems(items);
  },
  async push(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'kinesis' }>;
    const entries = parseKinesisPushItems(items);
    const { KinesisClient, PutRecordCommand } = await import('@aws-sdk/client-kinesis');
    const client = new KinesisClient(sdkOptions<KinesisClientConfigType>(context));
    for (const entry of entries) {
      await client.send(
        new PutRecordCommand(
          input({
            StreamName: target.streamName,
            PartitionKey: entry.partitionKey,
            Data: Buffer.from(entry.data, 'utf8'),
          }),
        ),
      );
    }
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'kinesis' }>;
    const { KinesisClient, DescribeStreamCommand } = await import('@aws-sdk/client-kinesis');
    const client = new KinesisClient(sdkOptions<KinesisClientConfigType>(context));
    await client.send(new DescribeStreamCommand(input({ StreamName: target.streamName })));
    return { ok: true, message: null };
  },
};

// ---------------------------------------------------------------------------
// CloudWatch Metrics connector: GetMetricData pull and PutMetricData push.
// ---------------------------------------------------------------------------

interface CloudWatchMetricDataResult {
  readonly Timestamps: readonly Date[];
  readonly Values: readonly number[];
}

interface CloudWatchMetricEntry {
  readonly metricName: string;
  readonly value: number;
  readonly unit: string | undefined;
  readonly timestamp: number | undefined;
}

function parseCloudWatchMetricPushItems(items: unknown): readonly CloudWatchMetricEntry[] {
  return itemObjects(items).map((entry) => ({
    metricName: requireString(entry, 'metricName'),
    value: requireNumber(entry, 'value'),
    unit: optionalString(entry, 'unit'),
    timestamp: optionalNumber(entry, 'timestamp'),
  }));
}

const cloudwatchMetricsDriver: AwsConnectorDriver = {
  kind: 'cloudwatch-metrics',
  async pull(query, _cursor, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'cloudwatch-metrics' }>;
    const request = requireQueryObject(query);
    const queries = requireArray(request, 'queries');
    const startTime = requireNumber(request, 'startTime');
    const endTime = requireNumber(request, 'endTime');
    const nextToken = optionalString(request, 'nextToken');
    const { CloudWatchClient, GetMetricDataCommand } = await import('@aws-sdk/client-cloudwatch');
    const client = new CloudWatchClient(sdkOptions<CloudWatchClientConfigType>(context));
    const out = await client.send(
      new GetMetricDataCommand(
        input({
          MetricDataQueries: queries,
          StartTime: new Date(startTime),
          EndTime: new Date(endTime),
          ...(nextToken === undefined ? {} : { NextToken: nextToken }),
        }),
      ),
    );
    const results = out.MetricDataResults as unknown as readonly CloudWatchMetricDataResult[];
    const rows: unknown[] = [];
    for (const result of results) {
      result.Values.forEach((value, index) => {
        rows.push({
          id: (result as unknown as { readonly Id: string }).Id,
          value,
          timestamp: result.Timestamps[index]!.toISOString(),
        });
      });
    }
    return { rows, nextCursor: out.NextToken ?? null, degraded: false };
  },
  validatePush(items) {
    parseCloudWatchMetricPushItems(items);
  },
  async push(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'cloudwatch-metrics' }>;
    const entries = parseCloudWatchMetricPushItems(items);
    const { CloudWatchClient, PutMetricDataCommand } = await import('@aws-sdk/client-cloudwatch');
    const client = new CloudWatchClient(sdkOptions<CloudWatchClientConfigType>(context));
    const metricData = entries.map((entry) => ({
      MetricName: entry.metricName,
      Value: entry.value,
      ...(entry.unit === undefined ? {} : { Unit: entry.unit }),
      ...(entry.timestamp === undefined ? {} : { Timestamp: new Date(entry.timestamp) }),
    }));
    await client.send(new PutMetricDataCommand(input({ Namespace: target.namespace, MetricData: metricData })));
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'cloudwatch-metrics' }>;
    const { CloudWatchClient, ListMetricsCommand } = await import('@aws-sdk/client-cloudwatch');
    const client = new CloudWatchClient(sdkOptions<CloudWatchClientConfigType>(context));
    await client.send(new ListMetricsCommand(input({ Namespace: target.namespace })));
    return { ok: true, message: null };
  },
};

// ---------------------------------------------------------------------------
// CloudWatch Logs connector: FilterLogEvents pull and PutLogEvents push.
// ---------------------------------------------------------------------------

interface CloudWatchLogEvent {
  readonly timestamp: number;
  readonly message: string;
  readonly logStreamName: string;
  readonly ingestionTime: number;
}

interface CloudWatchLogPushEntry {
  readonly message: string;
  readonly timestamp: number | undefined;
}

function requireCloudWatchLogStream(
  target: Extract<AwsConnectorTarget, { kind: 'cloudwatch-logs' }>,
): string {
  if (target.logStreamName === null) {
    throw new NovaError('E_AWS_BAD_QUERY', 'cloudwatch-logs push requires a log stream in the connector location');
  }
  return target.logStreamName;
}

function parseCloudWatchLogPushItems(items: unknown): readonly CloudWatchLogPushEntry[] {
  return itemObjects(items).map((entry) => ({
    message: requireString(entry, 'message'),
    timestamp: optionalNumber(entry, 'timestamp'),
  }));
}

const cloudwatchLogsDriver: AwsConnectorDriver = {
  kind: 'cloudwatch-logs',
  async pull(query, _cursor, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'cloudwatch-logs' }>;
    const request = requireQueryObject(query);
    const filterPattern = optionalString(request, 'filterPattern');
    const nextToken = optionalString(request, 'nextToken');
    const { CloudWatchLogsClient, FilterLogEventsCommand } = await import('@aws-sdk/client-cloudwatch-logs');
    const client = new CloudWatchLogsClient(sdkOptions<CloudWatchLogsClientConfigType>(context));
    const out = await client.send(
      new FilterLogEventsCommand(
        input({
          logGroupName: target.logGroupName,
          ...(target.logStreamName === null ? {} : { logStreamNames: [target.logStreamName] }),
          ...(filterPattern === undefined ? {} : { filterPattern }),
          ...(nextToken === undefined ? {} : { nextToken }),
        }),
      ),
    );
    const events = out.events as unknown as readonly CloudWatchLogEvent[];
    return {
      rows: events.map((event) => ({
        timestamp: event.timestamp,
        message: event.message,
        logStreamName: event.logStreamName,
        ingestionTime: event.ingestionTime,
      })),
      nextCursor: out.nextToken ?? null,
      degraded: false,
    };
  },
  validatePush(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'cloudwatch-logs' }>;
    requireCloudWatchLogStream(target);
    parseCloudWatchLogPushItems(items);
  },
  async push(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'cloudwatch-logs' }>;
    const logStreamName = requireCloudWatchLogStream(target);
    const entries = parseCloudWatchLogPushItems(items);
    const { CloudWatchLogsClient, PutLogEventsCommand } = await import('@aws-sdk/client-cloudwatch-logs');
    const client = new CloudWatchLogsClient(sdkOptions<CloudWatchLogsClientConfigType>(context));
    const logEvents = entries.map((entry) => ({
      message: entry.message,
      timestamp: entry.timestamp === undefined ? Date.now() : entry.timestamp,
    }));
    await client.send(
      new PutLogEventsCommand(
        input({
          logGroupName: target.logGroupName,
          logStreamName,
          logEvents,
        }),
      ),
    );
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'cloudwatch-logs' }>;
    const { CloudWatchLogsClient, DescribeLogGroupsCommand } = await import('@aws-sdk/client-cloudwatch-logs');
    const client = new CloudWatchLogsClient(sdkOptions<CloudWatchLogsClientConfigType>(context));
    await client.send(new DescribeLogGroupsCommand(input({ logGroupNamePrefix: target.logGroupName })));
    return { ok: true, message: null };
  },
};

// ---------------------------------------------------------------------------
// Aurora connector: RDS Data API ExecuteStatement for read SQL and write SQL.
// ---------------------------------------------------------------------------

interface AwsRdsField {
  readonly isNull?: boolean;
  readonly booleanValue?: boolean;
  readonly longValue?: number;
  readonly doubleValue?: number;
  readonly stringValue?: string;
  readonly blobValue?: Uint8Array;
}

function auroraFieldValue(field: AwsRdsField): unknown {
  if (field.isNull === true) return null;
  if (field.stringValue !== undefined) return field.stringValue;
  if (field.longValue !== undefined) return field.longValue;
  if (field.doubleValue !== undefined) return field.doubleValue;
  if (field.booleanValue !== undefined) return field.booleanValue;
  if (field.blobValue !== undefined) return Buffer.from(field.blobValue).toString('base64');
  return null;
}

interface AuroraPushEntry {
  readonly sql: string;
  readonly parameters: unknown;
}

function parseAuroraPushItems(items: unknown): readonly AuroraPushEntry[] {
  return itemObjects(items).map((entry) => ({
    sql: requireString(entry, 'sql'),
    parameters: entry['parameters'],
  }));
}

const auroraDriver: AwsConnectorDriver = {
  kind: 'aurora',
  async pull(query, _cursor, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'aurora' }>;
    const request = requireQueryObject(query);
    const sql = requireString(request, 'sql');
    const parameters = request['parameters'];
    const { RDSDataClient, ExecuteStatementCommand } = await import('@aws-sdk/client-rds-data');
    const client = new RDSDataClient(sdkOptions<RDSDataClientConfigType>(context));
    const out = await client.send(
      new ExecuteStatementCommand(
        input({
          resourceArn: target.resourceArn,
          secretArn: target.secretArn,
          database: target.database,
          sql,
          ...(parameters === undefined ? {} : { parameters }),
        }),
      ),
    );
    const columns = out.columnMetadata as unknown as readonly { readonly name?: string }[];
    const records = out.records as unknown as readonly (readonly AwsRdsField[])[];
    const rows = records.map((record) => {
      const row: Record<string, unknown> = {};
      columns.forEach((column, index) => {
        row[column.name as string] = auroraFieldValue(record[index]!);
      });
      return row;
    });
    return { rows, nextCursor: null, degraded: false };
  },
  validatePush(items) {
    parseAuroraPushItems(items);
  },
  async push(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'aurora' }>;
    const entries = parseAuroraPushItems(items);
    const { RDSDataClient, ExecuteStatementCommand } = await import('@aws-sdk/client-rds-data');
    const client = new RDSDataClient(sdkOptions<RDSDataClientConfigType>(context));
    for (const entry of entries) {
      await client.send(
        new ExecuteStatementCommand(
          input({
            resourceArn: target.resourceArn,
            secretArn: target.secretArn,
            database: target.database,
            sql: entry.sql,
            ...(entry.parameters === undefined ? {} : { parameters: entry.parameters }),
          }),
        ),
      );
    }
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'aurora' }>;
    const { RDSDataClient, ExecuteStatementCommand } = await import('@aws-sdk/client-rds-data');
    const client = new RDSDataClient(sdkOptions<RDSDataClientConfigType>(context));
    await client.send(
      new ExecuteStatementCommand(
        input({
          resourceArn: target.resourceArn,
          secretArn: target.secretArn,
          database: target.database,
          sql: 'SELECT 1',
        }),
      ),
    );
    return { ok: true, message: null };
  },
};

// ---------------------------------------------------------------------------
// OpenSearch connector: SigV4-signed search and document indexing.
// ---------------------------------------------------------------------------

interface OpenSearchSearchBody {
  readonly hits: {
    readonly hits: ReadonlyArray<{
      readonly _index: string;
      readonly _id: string;
      readonly _score: number | null;
      readonly _source: unknown;
    }>;
  };
}

interface OpenSearchClientLike {
  search(params: Record<string, unknown>): Promise<{ readonly body: unknown }>;
  index(params: Record<string, unknown>): Promise<unknown>;
  info(): Promise<unknown>;
}

async function openSearchClient(context: AwsDriverContext, endpoint: string): Promise<OpenSearchClientLike> {
  const { Client } = await import('@opensearch-project/opensearch');
  const { AwsSigv4Signer } = await import('@opensearch-project/opensearch/aws-v3');
  const signer = AwsSigv4Signer({
    region: context.region,
    service: 'es',
    getCredentials: () => context.credentials(),
  });
  const options = {
    node: endpoint,
    ...signer,
    requestTimeout: context.requestTimeoutMs,
    maxRetries: 0,
  };
  return new Client(options as unknown as ConstructorParameters<typeof Client>[0]) as unknown as OpenSearchClientLike;
}

interface OpenSearchPushEntry {
  readonly document: Record<string, unknown>;
  readonly id: string | undefined;
}

function parseOpenSearchPushItems(items: unknown): readonly OpenSearchPushEntry[] {
  return itemObjects(items).map((entry) => ({
    document: requireRecord(entry, 'document'),
    id: optionalString(entry, 'id'),
  }));
}

const opensearchDriver: AwsConnectorDriver = {
  kind: 'opensearch',
  async pull(query, _cursor, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'opensearch' }>;
    const request = requireQueryObject(query);
    const match = request['query'];
    const size = optionalInteger(request, 'size', 1, 500);
    const client = await openSearchClient(context, target.endpoint);
    const body: Record<string, unknown> = {
      size: size === undefined ? 10 : size,
      query: match === undefined ? { match_all: {} } : match,
    };
    const result = await client.search({ index: target.index, body });
    const payload = result.body as unknown as OpenSearchSearchBody;
    return {
      rows: payload.hits.hits.map((hit) => ({
        index: hit._index,
        id: hit._id,
        score: hit._score,
        source: hit._source,
      })),
      nextCursor: null,
      degraded: false,
    };
  },
  validatePush(items) {
    parseOpenSearchPushItems(items);
  },
  async push(items, context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'opensearch' }>;
    const entries = parseOpenSearchPushItems(items);
    const client = await openSearchClient(context, target.endpoint);
    for (const entry of entries) {
      await client.index({
        index: target.index,
        body: entry.document,
        ...(entry.id === undefined ? {} : { id: entry.id }),
      });
    }
    return { applied: entries.length, degraded: false };
  },
  async health(context) {
    const target = context.target as Extract<AwsConnectorTarget, { kind: 'opensearch' }>;
    const client = await openSearchClient(context, target.endpoint);
    await client.info();
    return { ok: true, message: null };
  },
};

export const DEFAULT_AWS_DRIVERS: readonly AwsConnectorDriver[] = Object.freeze([
  s3Driver,
  sqsDriver,
  snsDriver,
  dynamodbDriver,
  kinesisDriver,
  cloudwatchMetricsDriver,
  cloudwatchLogsDriver,
  auroraDriver,
  opensearchDriver,
]);

/** Default drivers merged with second-party overrides keyed by connector kind. */
export function createAwsDrivers(
  overrides?: Partial<Record<AwsConnectorKind, AwsConnectorDriver>>,
): ReadonlyMap<AwsConnectorKind, AwsConnectorDriver> {
  const drivers = new Map<AwsConnectorKind, AwsConnectorDriver>();
  for (const driver of DEFAULT_AWS_DRIVERS) drivers.set(driver.kind, driver);
  if (overrides !== undefined) {
    for (const kind of Object.keys(overrides) as AwsConnectorKind[]) {
      drivers.set(kind, overrides[kind]!);
    }
  }
  return drivers;
}
