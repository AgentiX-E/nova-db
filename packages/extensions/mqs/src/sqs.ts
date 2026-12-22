/**
 * SQS-compatible message plane for the MQS extension.
 *
 * One queue is a committed message log with competing consumers: a received
 * message becomes invisible until its receipt handle is deleted or its
 * visibility deadline passes, and a delayed message becomes visible only after
 * its delay elapses. FIFO queues require a message group and fold duplicate
 * senders within the five minute deduplication window. Every action rejects
 * malformed input before touching queue state and names its AWS error code so
 * official SDKs surface the same exception class.
 */

import { createHash } from 'node:crypto';

export class SqsActionError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'SqsActionError';
    this.code = code;
    this.status = status;
  }
}

export type SqsMessageAttributes = Readonly<Record<string, Readonly<Record<string, string>>>>;

interface StoredMessage {
  readonly seq: number;
  readonly messageId: string;
  readonly body: string;
  readonly md5Body: string;
  readonly messageAttributes: SqsMessageAttributes | undefined;
  readonly md5MessageAttributes: string | undefined;
  readonly systemAttributes: SqsMessageAttributes | undefined;
  readonly sentAtMs: number;
  readonly visibleAtMs: number;
  readonly groupId: string | undefined;
  readonly dedupId: string | undefined;
  readonly sequenceNumber: string | undefined;
  receiveCount: number;
  firstReceivedAtMs: number;
  visibilityDeadlineMs: number;
  receiptHandle: string | undefined;
}

interface QueueState {
  readonly tenant: string;
  readonly name: string;
  readonly fifo: boolean;
  readonly createdAtMs: number;
  modifiedAtMs: number;
  readonly attributes: Map<string, string>;
  readonly tags: Map<string, string>;
  readonly messages: Map<number, StoredMessage>;
  readonly dedup: Map<string, { readonly seq: number; readonly atMs: number }>;
  nextSeq: number;
  lastPurgeAtMs: number | null;
}

export interface SqsPlaneOptions {
  readonly now?: () => number;
}

export interface SqsPlane {
  dispatch(tenant: string, host: string, action: string, params: Readonly<Record<string, unknown>>): unknown;
}

const QUEUE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,76}(?:\.fifo)?$/;
const BATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const DEFAULT_QUEUE_ATTRIBUTES: Readonly<Record<string, string>> = Object.freeze({
  VisibilityTimeout: '30',
  DelaySeconds: '0',
  MaximumMessageSize: '262144',
  MessageRetentionPeriod: '604800',
  ReceiveMessageWaitTimeSeconds: '0',
  ContentBasedDeduplication: 'false',
});
const NUMERIC_ATTRIBUTE_BOUNDS: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  VisibilityTimeout: [0, 43200],
  DelaySeconds: [0, 900],
  MaximumMessageSize: [1024, 1048576],
  MessageRetentionPeriod: [60, 1209600],
  ReceiveMessageWaitTimeSeconds: [0, 20],
});
const DEDUP_WINDOW_MS = 5 * 60 * 1000;
const PURGE_COOLDOWN_MS = 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: string, message: string): never {
  throw new SqsActionError(code, message);
}

function md5Hex(value: string): string {
  return createHash('md5').update(value, 'utf8').digest('hex');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalRecord(record: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]]),
  );
}

function requireString(params: Readonly<Record<string, unknown>>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length === 0) {
    fail('MissingParameter', `The request must contain the parameter ${key}.`);
  }
  return value;
}

function optionalString(params: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    fail('InvalidParameterValue', `Parameter ${key} must be a non-empty string.`);
  }
  return value;
}

function optionalInteger(
  params: Readonly<Record<string, unknown>>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    fail('InvalidParameterValue', `Parameter ${key} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function stringList(params: Readonly<Record<string, unknown>>, key: string): readonly string[] | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    fail('InvalidParameterValue', `Parameter ${key} must be a list of strings.`);
  }
  return value as readonly string[];
}

function parseMessageAttributes(raw: unknown, label: string): SqsMessageAttributes | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) fail('InvalidParameterValue', `${label} must be a map.`);
  const out: Record<string, Record<string, string>> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name.length === 0 || name.length > 256 || name.startsWith('.') || name.endsWith('.')) {
      fail('InvalidParameterValue', `Message attribute name ${name} is invalid.`);
    }
    if (!isRecord(value)) fail('InvalidParameterValue', `Message attribute ${name} must be an object.`);
    const dataType = value['DataType'];
    if (typeof dataType !== 'string' || !/^(String|Number|Binary)(\..+)?$/.test(dataType)) {
      fail('InvalidParameterValue', `Message attribute ${name} has an invalid DataType.`);
    }
    const entry: Record<string, string> = { DataType: dataType };
    for (const field of ['StringValue', 'BinaryValue']) {
      const fieldValue = value[field];
      if (fieldValue !== undefined) {
        if (typeof fieldValue !== 'string') {
          fail('InvalidParameterValue', `Message attribute ${name}.${field} must be a string.`);
        }
        entry[field] = fieldValue;
      }
    }
    if (dataType.startsWith('Binary')) {
      if (entry['BinaryValue'] === undefined) {
        fail('InvalidParameterValue', `Binary message attribute ${name} requires BinaryValue.`);
      }
    } else if (entry['StringValue'] === undefined) {
      fail('InvalidParameterValue', `Message attribute ${name} requires StringValue.`);
    }
    out[name] = entry;
  }
  return Object.freeze(out);
}

function parseStringMap(raw: unknown, label: string): Record<string, string> {
  if (!isRecord(raw)) fail('InvalidParameterValue', `${label} must be a map.`);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') fail('InvalidParameterValue', `${label}.${key} must be a string.`);
    out[key] = value;
  }
  return out;
}

function parseQueueAttributes(raw: unknown, mode: 'create' | 'set'): Record<string, string> {
  if (raw === undefined) return {};
  const map = parseStringMap(raw, 'Attributes');
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(map)) {
    const bounds = NUMERIC_ATTRIBUTE_BOUNDS[name];
    if (bounds !== undefined) {
      if (!/^\d+$/.test(value)) fail('InvalidAttributeValue', `Attribute ${name} must be an integer.`);
      const parsed = Number(value);
      if (parsed < bounds[0] || parsed > bounds[1]) {
        fail('InvalidAttributeValue', `Attribute ${name} must be between ${bounds[0]} and ${bounds[1]}.`);
      }
      out[name] = String(parsed);
      continue;
    }
    if (name === 'ContentBasedDeduplication') {
      if (value !== 'true' && value !== 'false') {
        fail('InvalidAttributeValue', 'ContentBasedDeduplication must be true or false.');
      }
      out[name] = value;
      continue;
    }
    if (name === 'FifoQueue') {
      if (mode === 'set') fail('InvalidAttributeName', 'FifoQueue cannot be changed after creation.');
      if (value !== 'true' && value !== 'false') {
        fail('InvalidAttributeValue', 'FifoQueue must be true or false.');
      }
      out[name] = value;
      continue;
    }
    fail('InvalidAttributeName', `Attribute ${name} is not supported.`);
  }
  return out;
}

function parseTags(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  const map = parseStringMap(raw, 'Tags');
  for (const [key, value] of Object.entries(map)) {
    if (key.length === 0 || key.length > 128) fail('InvalidParameterValue', 'Tag key length is invalid.');
    if (value.length > 256) fail('InvalidParameterValue', 'Tag value length is invalid.');
  }
  return map;
}

function batchEntries(
  params: Readonly<Record<string, unknown>>,
  maxEntries: number,
): readonly Record<string, unknown>[] {
  const entries = params['Entries'];
  if (!Array.isArray(entries) || entries.length === 0) {
    fail('EmptyBatchRequest', 'There should be at least one entry in the batch request.');
  }
  if (entries.length > maxEntries) {
    fail('TooManyEntriesInBatchRequest', `A batch request cannot contain more than ${maxEntries} entries.`);
  }
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) fail('InvalidParameterValue', 'Each batch entry must be an object.');
    const id = entry['Id'];
    if (typeof id !== 'string' || !BATCH_ID_PATTERN.test(id)) {
      fail('InvalidBatchEntryId', 'A batch entry Id is missing or malformed.');
    }
    if (seen.has(id)) fail('BatchEntryIdsNotDistinct', `Batch entry Id ${id} is duplicated.`);
    seen.add(id);
    out.push(entry);
  }
  return out;
}

export function validateQueueName(raw: unknown): string {
  if (typeof raw !== 'string' || !QUEUE_NAME_PATTERN.test(raw)) {
    fail('InvalidParameterValue', 'QueueName must match the SQS queue name grammar.');
  }
  return raw;
}

export function createSqsPlane(options: SqsPlaneOptions = {}): SqsPlane {
  const now = options.now ?? ((): number => Date.now());
  const queuesByTenant = new Map<string, Map<string, QueueState>>();

  const tenantQueues = (tenant: string): Map<string, QueueState> => {
    let queues = queuesByTenant.get(tenant);
    if (queues === undefined) {
      queues = new Map<string, QueueState>();
      queuesByTenant.set(tenant, queues);
    }
    return queues;
  };

  const queueUrl = (host: string, tenant: string, name: string): string =>
    `http://${host}/mqs/${encodeURIComponent(tenant)}/${encodeURIComponent(name)}`;

  const resolveQueue = (tenant: string, raw: unknown): QueueState => {
    if (typeof raw !== 'string' || raw.length === 0) {
      fail('MissingParameter', 'The request must contain the parameter QueueUrl.');
    }
    let name = raw;
    if (raw.includes('://')) {
      try {
        const parsed = new URL(raw);
        const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0);
        const last = segments[segments.length - 1];
        if (segments[0] !== 'mqs' || last === undefined) fail('InvalidAddress', 'QueueUrl is not a valid queue address.');
        name = decodeURIComponent(last);
      } catch (error) {
        if (error instanceof SqsActionError) throw error;
        fail('InvalidAddress', 'QueueUrl is not a valid queue address.');
      }
    }
    const queue = tenantQueues(tenant).get(name);
    if (queue === undefined) {
      fail('QueueDoesNotExist', `The specified queue ${name} does not exist for this tenant.`);
    }
    return queue;
  };

  const retentionMs = (queue: QueueState): number =>
    Number(queue.attributes.get('MessageRetentionPeriod')) * 1000;

  const pruneExpired = (queue: QueueState, timestamp: number): void => {
    const limit = timestamp - retentionMs(queue);
    for (const [seq, message] of queue.messages) {
      if (message.sentAtMs <= limit) queue.messages.delete(seq);
    }
  };

  const visibleNow = (message: StoredMessage, timestamp: number): boolean =>
    message.visibleAtMs <= timestamp && message.visibilityDeadlineMs <= timestamp;

  const attributeSnapshot = (queue: QueueState, timestamp: number): Record<string, string> => {
    let visible = 0;
    let notVisible = 0;
    let delayed = 0;
    for (const message of queue.messages.values()) {
      if (message.visibleAtMs > timestamp) delayed += 1;
      else if (message.visibilityDeadlineMs > timestamp) notVisible += 1;
      else visible += 1;
    }
    return {
      ...Object.fromEntries(queue.attributes),
      QueueArn: `arn:aws:sqs:novadb:${queue.tenant}:${queue.name}`,
      ApproximateNumberOfMessages: String(visible),
      ApproximateNumberOfMessagesNotVisible: String(notVisible),
      ApproximateNumberOfMessagesDelayed: String(delayed),
      CreatedTimestamp: String(Math.floor(queue.createdAtMs / 1000)),
      LastModifiedTimestamp: String(Math.floor(queue.modifiedAtMs / 1000)),
    };
  };

  const signatureFor = (queue: QueueState, message: StoredMessage, attempt: number, deadline: number): string =>
    `${queue.name}:${message.seq}:${attempt}:${sha256Hex(`${queue.tenant}|${queue.name}|${message.seq}|${attempt}|${deadline}`).slice(0, 24)}`;

  const findByHandle = (queue: QueueState, rawHandle: unknown): StoredMessage => {
    if (typeof rawHandle !== 'string' || rawHandle.length === 0) {
      fail('MissingParameter', 'The request must contain the parameter ReceiptHandle.');
    }
    for (const message of queue.messages.values()) {
      if (message.receiptHandle === rawHandle) return message;
    }
    fail('ReceiptHandleIsInvalid', 'The input receipt handle is invalid.');
  };

  const enqueue = (queue: QueueState, params: Readonly<Record<string, unknown>>, timestamp: number): Record<string, unknown> => {
    const bodyRaw = params['MessageBody'];
    if (typeof bodyRaw !== 'string' || bodyRaw.length === 0) {
      fail('MissingParameter', 'The request must contain the parameter MessageBody.');
    }
    const maxSize = Number(queue.attributes.get('MaximumMessageSize'));
    if (Buffer.byteLength(bodyRaw, 'utf8') > maxSize) {
      fail('MessageTooLong', `Message body exceeds the ${maxSize} byte maximum.`);
    }
    const delay = optionalInteger(params, 'DelaySeconds', 0, 900) ?? Number(queue.attributes.get('DelaySeconds'));
    const attributes = parseMessageAttributes(params['MessageAttributes'], 'MessageAttributes');
    const systemAttributes = parseMessageAttributes(params['MessageSystemAttributes'], 'MessageSystemAttributes');
    let groupId: string | undefined;
    let dedupId: string | undefined;
    if (queue.fifo) {
      groupId = requireString(params, 'MessageGroupId');
      const explicitDedup = optionalString(params, 'MessageDeduplicationId');
      const contentDedup = queue.attributes.get('ContentBasedDeduplication') === 'true';
      dedupId = explicitDedup ?? (contentDedup ? sha256Hex(bodyRaw) : undefined);
      if (dedupId !== undefined) {
        const prior = queue.dedup.get(dedupId);
        if (prior !== undefined && timestamp - prior.atMs < DEDUP_WINDOW_MS) {
          const existing = queue.messages.get(prior.seq);
          if (existing !== undefined) {
            return {
              MD5OfMessageBody: existing.md5Body,
              MessageId: existing.messageId,
              SequenceNumber: existing.sequenceNumber,
              ...(existing.md5MessageAttributes === undefined
                ? {}
                : { MD5OfMessageAttributes: existing.md5MessageAttributes }),
            };
          }
        }
        queue.dedup.set(dedupId, { seq: queue.nextSeq, atMs: timestamp });
      }
    } else if (params['MessageGroupId'] !== undefined) {
      fail('InvalidParameterValue', 'MessageGroupId is only valid for FIFO queues.');
    }
    const seq = queue.nextSeq;
    queue.nextSeq += 1;
    const message: StoredMessage = {
      seq,
      messageId: `msg-${queue.tenant}-${queue.name}-${seq}`,
      body: bodyRaw,
      md5Body: md5Hex(bodyRaw),
      messageAttributes: attributes,
      md5MessageAttributes:
        attributes === undefined ? undefined : md5Hex(canonicalRecord(attributes)),
      systemAttributes,
      sentAtMs: timestamp,
      visibleAtMs: timestamp + delay * 1000,
      groupId,
      dedupId,
      sequenceNumber: queue.fifo ? String(seq).padStart(20, '0') : undefined,
      receiveCount: 0,
      firstReceivedAtMs: 0,
      visibilityDeadlineMs: 0,
      receiptHandle: undefined,
    };
    queue.messages.set(seq, message);
    queue.modifiedAtMs = timestamp;
    return {
      MD5OfMessageBody: message.md5Body,
      ...(message.md5MessageAttributes === undefined
        ? {}
        : { MD5OfMessageAttributes: message.md5MessageAttributes }),
      ...(systemAttributes === undefined
        ? {}
        : { MD5OfMessageSystemAttributes: md5Hex(canonicalRecord(systemAttributes)) }),
      MessageId: message.messageId,
      ...(message.sequenceNumber === undefined ? {} : { SequenceNumber: message.sequenceNumber }),
    };
  };

  const receive = (queue: QueueState, params: Readonly<Record<string, unknown>>, timestamp: number): unknown[] => {
    pruneExpired(queue, timestamp);
    const maxMessages =
      optionalInteger(params, 'MaxNumberOfMessages', 1, 10) ?? 1;
    optionalInteger(params, 'WaitTimeSeconds', 0, 20);
    const overrideVisibility = optionalInteger(params, 'VisibilityTimeout', 0, 43200);
    const visibility = overrideVisibility ?? Number(queue.attributes.get('VisibilityTimeout'));
    const selected: StoredMessage[] = [];
    for (const message of [...queue.messages.values()].sort((left, right) => left.seq - right.seq)) {
      if (selected.length >= maxMessages) break;
      if (!visibleNow(message, timestamp)) continue;
      message.receiveCount += 1;
      if (message.firstReceivedAtMs === 0) message.firstReceivedAtMs = timestamp;
      message.visibilityDeadlineMs = timestamp + visibility * 1000;
      message.receiptHandle = signatureFor(queue, message, message.receiveCount, message.visibilityDeadlineMs);
      selected.push(message);
    }
    return selected.map((message) => {
      const attributes: Record<string, string> = {
        ApproximateReceiveCount: String(message.receiveCount),
        SentTimestamp: String(message.sentAtMs),
        ApproximateFirstReceiveTimestamp: String(message.firstReceivedAtMs),
      };
      if (message.groupId !== undefined) attributes['MessageGroupId'] = message.groupId;
      if (message.dedupId !== undefined) attributes['MessageDeduplicationId'] = message.dedupId;
      if (message.sequenceNumber !== undefined) attributes['SequenceNumber'] = message.sequenceNumber;
      return {
        MessageId: message.messageId,
        ReceiptHandle: message.receiptHandle,
        MD5OfBody: message.md5Body,
        Body: message.body,
        Attributes: attributes,
        ...(message.messageAttributes === undefined ? {} : { MessageAttributes: message.messageAttributes }),
        ...(message.md5MessageAttributes === undefined
          ? {}
          : { MD5OfMessageAttributes: message.md5MessageAttributes }),
      };
    });
  };

  const setVisibility = (queue: QueueState, rawHandle: unknown, rawTimeout: unknown, timestamp: number): void => {
    const message = findByHandle(queue, rawHandle);
    const parsed =
      typeof rawTimeout === 'number'
        ? rawTimeout
        : typeof rawTimeout === 'string' && /^\d+$/.test(rawTimeout)
          ? Number(rawTimeout)
          : NaN;
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 43200) {
      fail('InvalidParameterValue', 'VisibilityTimeout must be an integer between 0 and 43200.');
    }
    message.visibilityDeadlineMs = parsed === 0 ? 0 : timestamp + parsed * 1000;
    if (parsed > 0) {
      message.receiptHandle = signatureFor(queue, message, message.receiveCount, message.visibilityDeadlineMs);
    }
  };

  const deleteByHandle = (queue: QueueState, rawHandle: unknown): void => {
    const message = findByHandle(queue, rawHandle);
    queue.messages.delete(message.seq);
    queue.modifiedAtMs = now();
  };

  const listQueues = (
    tenant: string,
    host: string,
    params: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> => {
    const prefix = optionalString(params, 'QueueNamePrefix') ?? '';
    const maxResults = optionalInteger(params, 'MaxResults', 1, 1000) ?? 100;
    const nextToken = optionalString(params, 'NextToken');
    let names = [...tenantQueues(tenant).keys()].filter((name) => name.startsWith(prefix)).sort();
    if (nextToken !== undefined) names = names.filter((name) => name > nextToken);
    const page = names.slice(0, maxResults);
    const last = page[page.length - 1];
    return {
      QueueUrls: page.map((name) => queueUrl(host, tenant, name)),
      ...(names.length > maxResults && last !== undefined ? { NextToken: last } : {}),
    };
  };
  const dispatchAction = (
    tenant: string,
    host: string,
    action: string,
    params: Readonly<Record<string, unknown>>,
  ): unknown => {
    const timestamp = now();
    switch (action) {
      case 'CreateQueue': {
        const name = validateQueueName(params['QueueName']);
        const requested = parseQueueAttributes(params['Attributes'], 'create');
        const tags = parseTags(params['Tags']);
        const fifo = name.endsWith('.fifo') || requested['FifoQueue'] === 'true';
        const queues = tenantQueues(tenant);
        const existing = queues.get(name);
        if (existing !== undefined) {
          for (const [key, value] of Object.entries(requested)) {
            if (existing.attributes.get(key) !== value) {
              fail('QueueNameExists', `Queue ${name} already exists with different attributes.`);
            }
          }
          return { QueueUrl: queueUrl(host, tenant, name) };
        }
        const attributes = new Map<string, string>(Object.entries(DEFAULT_QUEUE_ATTRIBUTES));
        for (const [key, value] of Object.entries(requested)) attributes.set(key, value);
        attributes.set('FifoQueue', fifo ? 'true' : 'false');
        const queue: QueueState = {
          tenant,
          name,
          fifo,
          createdAtMs: timestamp,
          modifiedAtMs: timestamp,
          attributes,
          tags: new Map(Object.entries(tags)),
          messages: new Map(),
          dedup: new Map(),
          nextSeq: 1,
          lastPurgeAtMs: null,
        };
        queues.set(name, queue);
        return { QueueUrl: queueUrl(host, tenant, name) };
      }
      case 'GetQueueUrl': {
        const name = validateQueueName(params['QueueName']);
        if (!tenantQueues(tenant).has(name)) {
          fail('QueueDoesNotExist', `The specified queue ${name} does not exist for this tenant.`);
        }
        return { QueueUrl: queueUrl(host, tenant, name) };
      }
      case 'ListQueues': {
        return listQueues(tenant, host, params);
      }
      case 'DeleteQueue': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        tenantQueues(tenant).delete(queue.name);
        return {};
      }
      case 'GetQueueAttributes': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        pruneExpired(queue, timestamp);
        const all = attributeSnapshot(queue, timestamp);
        const requested = stringList(params, 'AttributeNames');
        if (requested === undefined || requested.includes('All')) return { Attributes: all };
        const selected: Record<string, string> = {};
        for (const name of requested) {
          const value = all[name];
          if (value === undefined) fail('InvalidAttributeName', `Attribute ${name} is not supported.`);
          selected[name] = value;
        }
        return { Attributes: selected };
      }
      case 'SetQueueAttributes': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        const updates = parseQueueAttributes(params['Attributes'], 'set');
        if (Object.keys(updates).length === 0) {
          fail('InvalidAttributeName', 'At least one attribute must be supplied.');
        }
        for (const [key, value] of Object.entries(updates)) queue.attributes.set(key, value);
        queue.modifiedAtMs = timestamp;
        return {};
      }
      case 'SendMessage': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        return enqueue(queue, params, timestamp);
      }
      case 'SendMessageBatch': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        const entries = batchEntries(params, 10);
        const successful: Record<string, unknown>[] = [];
        const failed: Record<string, unknown>[] = [];
        for (const entry of entries) {
          const id = String(entry['Id']);
          try {
            successful.push({ Id: id, ...enqueue(queue, entry, timestamp) });
          } catch (error) {
            if (!(error instanceof SqsActionError)) throw error;
            failed.push({ Id: id, SenderFault: true, Code: error.code, Message: error.message });
          }
        }
        return { Successful: successful, Failed: failed };
      }
      case 'ReceiveMessage': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        return { Messages: receive(queue, params, timestamp) };
      }
      case 'DeleteMessage': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        deleteByHandle(queue, params['ReceiptHandle']);
        return {};
      }
      case 'DeleteMessageBatch': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        const entries = batchEntries(params, 10);
        const successful: Record<string, unknown>[] = [];
        const failed: Record<string, unknown>[] = [];
        for (const entry of entries) {
          const id = String(entry['Id']);
          try {
            deleteByHandle(queue, entry['ReceiptHandle']);
            successful.push({ Id: id });
          } catch (error) {
            if (!(error instanceof SqsActionError)) throw error;
            failed.push({ Id: id, SenderFault: true, Code: error.code, Message: error.message });
          }
        }
        return { Successful: successful, Failed: failed };
      }
      case 'ChangeMessageVisibility': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        setVisibility(queue, params['ReceiptHandle'], params['VisibilityTimeout'], timestamp);
        return {};
      }
      case 'ChangeMessageVisibilityBatch': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        const entries = batchEntries(params, 10);
        const successful: Record<string, unknown>[] = [];
        const failed: Record<string, unknown>[] = [];
        for (const entry of entries) {
          const id = String(entry['Id']);
          try {
            setVisibility(queue, entry['ReceiptHandle'], entry['VisibilityTimeout'], timestamp);
            successful.push({ Id: id });
          } catch (error) {
            if (!(error instanceof SqsActionError)) throw error;
            failed.push({ Id: id, SenderFault: true, Code: error.code, Message: error.message });
          }
        }
        return { Successful: successful, Failed: failed };
      }
      case 'PurgeQueue': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        if (queue.lastPurgeAtMs !== null && timestamp - queue.lastPurgeAtMs < PURGE_COOLDOWN_MS) {
          fail('PurgeQueueInProgress', 'A purge is already in progress for this queue.');
        }
        queue.messages.clear();
        queue.dedup.clear();
        queue.lastPurgeAtMs = timestamp;
        queue.modifiedAtMs = timestamp;
        return {};
      }
      case 'TagQueue': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        const tags = parseTags(params['Tags']);
        const merged = new Map(queue.tags);
        for (const [key, value] of Object.entries(tags)) merged.set(key, value);
        if (merged.size > 50) fail('TagLimitExceeded', 'A queue may carry at most 50 tags.');
        queue.tags.clear();
        for (const [key, value] of merged) queue.tags.set(key, value);
        return {};
      }
      case 'UntagQueue': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        const keys = stringList(params, 'TagKeys');
        if (keys === undefined || keys.length === 0 || keys.length > 50) {
          fail('InvalidParameterValue', 'TagKeys must contain between 1 and 50 keys.');
        }
        for (const key of keys) {
          if (key.length === 0 || key.length > 128) fail('InvalidParameterValue', 'Tag key length is invalid.');
          queue.tags.delete(key);
        }
        return {};
      }
      case 'ListQueueTags': {
        const queue = resolveQueue(tenant, params['QueueUrl']);
        return { Tags: Object.fromEntries(queue.tags) };
      }
      default:
        fail('InvalidAction', `Action ${action} is not supported.`);
    }
  };

  return {
    dispatch(tenant, host, action, params) {
      if (typeof tenant !== 'string' || tenant.length === 0) {
        fail('InvalidParameterValue', 'Tenant is required for MQS dispatch.');
      }
      return dispatchAction(tenant, host, action, params);
    },
  };
}
