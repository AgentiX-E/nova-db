/**
 * SQS-compatible action plane for the MQS extension.
 *
 * One queue is a committed message log whose default subscription serves
 * competing SQS consumers: a received message becomes invisible until its
 * receipt handle is deleted or its visibility deadline passes, and a delayed
 * message becomes visible only after its delay elapses. FIFO queues require a
 * message group and fold duplicate senders within the five minute
 * deduplication window. Every action rejects malformed input before touching
 * queue state and names its AWS error code so official SDKs surface the same
 * exception class.
 */

import { createHash } from 'node:crypto';
import type {
  MqsAclEntry,
  MqsLeaseHit,
  MqsMessageAttributes,
  MqsMessageState,
  MqsQueueState,
  MqsSeekTarget,
  MqsStore,
  MqsSubscriptionState,
} from './store.ts';
import {
  MQS_DEFAULT_PRINCIPAL,
  MQS_QUEUE_TYPE,
  MQS_SUBSCRIPTION_TYPE,
  queueResourceId,
  subscriptionResourceId,
  type MqsGovernance,
} from './governance.ts';
import {
  DEFAULT_QUEUE_ATTRIBUTES,
  DEFAULT_SUBSCRIPTION_ID,
  MQS_DEFAULT_PROJECT,
  MQS_STATE_FILENAME,
  createMqsStore,
} from './store.ts';
import {
  SQS_PERMISSION_ACTIONS,
  evaluateQueuePolicy,
  parseQueuePolicy,
  type MqsQueuePolicyDocument,
  type MqsQueuePolicyStatement,
  type MqsQueuePolicyVerdict,
} from './policy.ts';

export { DEFAULT_QUEUE_ATTRIBUTES, DEFAULT_SUBSCRIPTION_ID, MQS_STATE_FILENAME };
export type { MqsMessageAttributes };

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

export type SqsMessageAttributes = MqsMessageAttributes;

export interface SqsPlaneOptions {
  readonly now?: () => number;
  readonly statePath?: string;
  readonly store?: MqsStore;
  readonly governance?: MqsGovernance;
}

export interface SqsRequestContext {
  readonly sourceIp?: string;
  readonly secure?: boolean;
  readonly userAgent?: string;
}

export interface SqsPlane {
  dispatch(
    tenant: string,
    host: string,
    action: string,
    params: Readonly<Record<string, unknown>>,
    principal?: string,
    request?: SqsRequestContext,
  ): unknown;
}

const QUEUE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,76}(?:\.fifo)?$/;
const URN_QUEUE_PATTERN =
  /^urn:novadb:mqs:([A-Za-z0-9_-]{1,76}(?:\.fifo)?):([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const BATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const NUMERIC_ATTRIBUTE_BOUNDS: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  VisibilityTimeout: [0, 43200],
  DelaySeconds: [0, 900],
  MaximumMessageSize: [1024, 1048576],
  MessageRetentionPeriod: [60, 1209600],
  ReceiveMessageWaitTimeSeconds: [0, 20],
});
const DEDUP_WINDOW_MS = 5 * 60 * 1000;
const LONG_POLL_INTERVAL_MS = 25;
const PURGE_COOLDOWN_MS = 60 * 1000;
const LABEL_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const ACCOUNT_ID_PATTERN = /^\d{12}$/;
const MAX_PERMISSIONS_PER_QUEUE = 20;
const MAX_ACCOUNTS_PER_STATEMENT = 50;
const MAX_ACTIONS_PER_STATEMENT = 7;
const MAX_POLICY_BYTES = 8192;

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

interface ParsedQueueAttributes {
  readonly attributes: Record<string, string>;
  readonly policy: MqsQueuePolicyDocument | null;
}

function parseQueueAttributes(raw: unknown, mode: 'create' | 'set'): ParsedQueueAttributes {
  if (raw === undefined) return { attributes: {}, policy: null };
  const map = parseStringMap(raw, 'Attributes');
  const out: Record<string, string> = {};
  let policy: MqsQueuePolicyDocument | null = null;
  for (const [name, value] of Object.entries(map)) {
    if (name === 'Policy') {
      if (mode === 'create') {
        fail('InvalidAttributeName', 'Attribute Policy cannot be set at creation.');
      }
      if (Buffer.byteLength(value, 'utf8') > MAX_POLICY_BYTES) {
        fail('OverLimit', `The queue policy cannot exceed ${MAX_POLICY_BYTES} bytes.`);
      }
      const parsed = parseQueuePolicy(value);
      if (!parsed.ok) fail('InvalidAttributeValue', parsed.message);
      policy = parsed.document;
      continue;
    }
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
  return { attributes: out, policy };
}

function permissionLabel(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    fail('MissingParameter', 'The request must contain the parameter Label.');
  }
  if (!LABEL_PATTERN.test(raw)) {
    fail('InvalidParameterValue', 'Label must contain 1 to 80 alphanumeric, hyphen or underscore characters.');
  }
  return raw;
}

function permissionAccounts(raw: unknown): readonly string[] {
  if (raw === undefined) {
    fail('MissingParameter', 'The request must contain the parameter AWSAccountIds.');
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ACCOUNTS_PER_STATEMENT) {
    fail('InvalidParameterValue', `AWSAccountIds must contain between 1 and ${MAX_ACCOUNTS_PER_STATEMENT} entries.`);
  }
  const accounts: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !ACCOUNT_ID_PATTERN.test(entry)) {
      fail('InvalidParameterValue', 'Each AWSAccountIds entry must be a 12 digit account number.');
    }
    accounts.push(entry);
  }
  return Object.freeze(accounts);
}

function permissionActions(raw: unknown): readonly string[] {
  if (raw === undefined) {
    fail('MissingParameter', 'The request must contain the parameter Actions.');
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ACTIONS_PER_STATEMENT) {
    fail('InvalidParameterValue', `Actions must contain between 1 and ${MAX_ACTIONS_PER_STATEMENT} entries.`);
  }
  const actions: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || !SQS_PERMISSION_ACTIONS.has(entry) || seen.has(entry)) {
      fail('InvalidParameterValue', 'Actions must list distinct supported SQS action names.');
    }
    seen.add(entry);
    actions.push(entry);
  }
  return Object.freeze(actions);
}

function permissionPolicy(queue: MqsQueueState, grants: ReadonlyMap<string, MqsAclEntry>): Record<string, unknown> {
  const resource = `arn:aws:sqs:novadb:${queue.tenant}:${queue.name}`;
  return {
    Version: '2012-10-17',
    Id: `${resource}/SQSDefaultPolicy`,
    Statement: [...grants.values()]
      .sort((left, right) => left.label.localeCompare(right.label))
      .map((grant) => ({
        Sid: grant.label,
        Effect: 'Allow',
        Principal: { AWS: grant.accountIds.map((account) => `arn:aws:iam::${account}:root`) },
        Action: grant.actions.map((action) => (action === '*' ? 'SQS:*' : `SQS:${action}`)),
        Resource: resource,
      })),
  };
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

export function isValidQueueName(raw: unknown): boolean {
  return typeof raw === 'string' && QUEUE_NAME_PATTERN.test(raw);
}

export function validateQueueName(raw: unknown): string {
  if (!isValidQueueName(raw)) {
    fail('InvalidParameterValue', 'QueueName must match the SQS queue name grammar.');
  }
  return raw as string;
}

export function createSqsPlane(options: SqsPlaneOptions = {}): SqsPlane {
  const store =
    options.store ??
    createMqsStore({
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.statePath === undefined ? {} : { statePath: options.statePath }),
    });
  const now = (): number => store.now();
  const governance = options.governance;

  const queueUrl = (name: string): string =>
    `urn:novadb:mqs:${name}:${DEFAULT_SUBSCRIPTION_ID}`;

  const parseQueueName = (raw: unknown): string => {
    if (typeof raw !== 'string' || raw.length === 0) {
      fail('MissingParameter', 'The request must contain the parameter QueueUrl.');
    }
    let name = raw;
    if (raw.startsWith('urn:')) {
      const match = URN_QUEUE_PATTERN.exec(raw);
      if (match === null) fail('InvalidAddress', 'QueueUrl is not a valid queue address.');
      return match[1]!;
    }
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
    return name;
  };

  const requireQueue = (tenant: string, name: string): MqsQueueState => {
    const queue = store.queue(tenant, MQS_DEFAULT_PROJECT, name);
    if (queue === undefined) {
      fail('QueueDoesNotExist', `The specified queue ${name} does not exist for this tenant.`);
    }
    return queue;
  };

  const queueArnOf = (queue: MqsQueueState): string =>
    `arn:aws:sqs:novadb:${queue.tenant}:${queue.name}`;

  const effectiveStatements = (queue: MqsQueueState): readonly MqsQueuePolicyStatement[] => {
    const statements: MqsQueuePolicyStatement[] = [...(queue.policy?.statements ?? [])];
    const arn = queueArnOf(queue);
    for (const grant of queue.acl.values()) {
      statements.push({
        sid: grant.label,
        effect: 'Allow',
        principals: grant.accountIds.map((account) => `arn:aws:iam::${account}:root`),
        notPrincipal: false,
        actions: grant.actions.map((action) => (action === '*' ? 'SQS:*' : `SQS:${action}`)),
        notAction: false,
        resources: [arn],
        conditions: [],
      });
    }
    return statements;
  };

  const principalAccount = (principal: string): string | null => {
    if (ACCOUNT_ID_PATTERN.test(principal)) return principal;
    const match = /^arn:aws:iam::(\d{12}):/.exec(principal);
    return match === null ? null : match[1]!;
  };

  const policyContext = (
    queue: MqsQueueState,
    principal: string,
    timestamp: number,
    request: SqsRequestContext | undefined,
  ): Readonly<Record<string, string>> => {
    const context: Record<string, string> = {
      'aws:CurrentTime': new Date(timestamp).toISOString(),
      'aws:EpochTime': String(Math.floor(timestamp / 1000)),
      'aws:SecureTransport': request?.secure === true ? 'true' : 'false',
    };
    const account = principalAccount(principal);
    if (account !== null) {
      context['aws:PrincipalAccount'] = account;
      context['aws:PrincipalArn'] = ACCOUNT_ID_PATTERN.test(principal)
        ? `arn:aws:iam::${account}:root`
        : principal;
    }
    const rawIp = request?.sourceIp;
    if (rawIp !== undefined && rawIp.length > 0) {
      context['aws:SourceIp'] = rawIp.startsWith('::ffff:') ? rawIp.slice('::ffff:'.length) : rawIp;
    }
    const userAgent = request?.userAgent;
    if (userAgent !== undefined && userAgent.length > 0) context['aws:UserAgent'] = userAgent;
    for (const [key, value] of queue.tags) context[`aws:ResourceTag/${key}`] = value;
    return context;
  };

  const resourcePolicyVerdict = (
    queue: MqsQueueState | undefined,
    principal: string,
    action: string,
    timestamp: number,
    request: SqsRequestContext | undefined,
  ): MqsQueuePolicyVerdict | undefined => {
    if (queue === undefined) return undefined;
    const statements = effectiveStatements(queue);
    if (statements.length === 0) return undefined;
    return evaluateQueuePolicy(statements, {
      principal,
      action,
      resourceArn: queueArnOf(queue),
      context: policyContext(queue, principal, timestamp, request),
    });
  };

  const authorize = (
    tenant: string,
    principal: string,
    operation: string,
    resourceType: string,
    resourceId: string,
    action: string,
    timestamp: number,
    request: SqsRequestContext | undefined,
    queue?: MqsQueueState,
  ): boolean => {
    if (governance === undefined) return true;
    const resourcePolicy = resourcePolicyVerdict(queue, principal, action, timestamp, request);
    const decision = governance.enforce(tenant, {
      principal,
      operation,
      resourceId,
      resourceType,
      ...(resourcePolicy === undefined ? {} : { resourcePolicy }),
    });
    if (decision.allowed) return true;
    throw new SqsActionError('AccessDenied', `not authorized: ${decision.code}`, 403);
  };

  const authorizeQueue = (
    tenant: string,
    principal: string,
    operation: string,
    rawUrl: unknown,
    action: string,
    timestamp: number,
    request: SqsRequestContext | undefined,
  ): MqsQueueState => {
    const name = parseQueueName(rawUrl);
    const existing = store.queue(tenant, MQS_DEFAULT_PROJECT, name);
    authorize(
      tenant,
      principal,
      operation,
      MQS_QUEUE_TYPE,
      queueResourceId(MQS_DEFAULT_PROJECT, name),
      action,
      timestamp,
      request,
      existing,
    );
    return requireQueue(tenant, name);
  };

  const authorizeSubscription = (
    tenant: string,
    principal: string,
    operation: string,
    rawUrl: unknown,
    action: string,
    timestamp: number,
    request: SqsRequestContext | undefined,
  ): MqsQueueState => {
    const name = parseQueueName(rawUrl);
    const existing = store.queue(tenant, MQS_DEFAULT_PROJECT, name);
    authorize(
      tenant,
      principal,
      operation,
      MQS_SUBSCRIPTION_TYPE,
      subscriptionResourceId(MQS_DEFAULT_PROJECT, name, DEFAULT_SUBSCRIPTION_ID),
      action,
      timestamp,
      request,
      existing,
    );
    return requireQueue(tenant, name);
  };

  const retentionMs = (queue: MqsQueueState): number =>
    Number(queue.attributes.get('MessageRetentionPeriod')) * 1000;

  const pruneExpired = (queue: MqsQueueState, timestamp: number): void => {
    const limit = timestamp - retentionMs(queue);
    for (const [seq, message] of queue.messages) {
      if (message.sentAtMs <= limit) queue.messages.delete(seq);
    }
  };

  const ackedByDefault = (queue: MqsQueueState, seq: number): boolean => {
    const sub = store.defaultSubscription(queue);
    return seq <= sub.watermark || sub.acked.has(seq);
  };

  const attributeSnapshot = (queue: MqsQueueState, timestamp: number): Record<string, string> => {
    const sub = store.defaultSubscription(queue);
    let visible = 0;
    let notVisible = 0;
    let delayed = 0;
    for (const message of queue.messages.values()) {
      if (message.visibleAtMs > timestamp) {
        delayed += 1;
        continue;
      }
      const lease = sub.leases.get(message.seq);
      if (lease !== undefined && lease.deadlineMs > timestamp) {
        notVisible += 1;
        continue;
      }
      if (ackedByDefault(queue, message.seq)) continue;
      visible += 1;
    }
    return {
      ...Object.fromEntries(queue.attributes),
      QueueArn: queueArnOf(queue),
      ...(queue.policy !== null
        ? { Policy: queue.policy.raw }
        : queue.acl.size === 0
          ? {}
          : { Policy: JSON.stringify(permissionPolicy(queue, queue.acl)) }),
      ApproximateNumberOfMessages: String(visible),
      ApproximateNumberOfMessagesNotVisible: String(notVisible),
      ApproximateNumberOfMessagesDelayed: String(delayed),
      CreatedTimestamp: String(Math.floor(queue.createdAtMs / 1000)),
      LastModifiedTimestamp: String(Math.floor(queue.modifiedAtMs / 1000)),
    };
  };

  const enqueue = (queue: MqsQueueState, params: Readonly<Record<string, unknown>>, timestamp: number): Record<string, unknown> => {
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
          if (existing !== undefined && !ackedByDefault(queue, existing.seq)) {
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
    const message = store.append(queue, {
      body: bodyRaw,
      sentAtMs: timestamp,
      visibleAtMs: timestamp + delay * 1000,
      messageAttributes: attributes,
      md5MessageAttributes:
        attributes === undefined ? undefined : md5Hex(canonicalRecord(attributes)),
      systemAttributes,
      groupId,
      dedupId,
    });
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

  const resolveWaitSeconds = (
    queue: MqsQueueState,
    params: Readonly<Record<string, unknown>>,
  ): number => {
    const explicit = optionalInteger(params, 'WaitTimeSeconds', 0, 20);
    if (explicit !== undefined) return explicit;
    const attribute = Number(queue.attributes.get('ReceiveMessageWaitTimeSeconds'));
    return Number.isFinite(attribute) ? attribute : 0;
  };

  const receive = (
    queue: MqsQueueState,
    sub: MqsSubscriptionState,
    params: Readonly<Record<string, unknown>>,
    timestamp: number,
  ): unknown[] => {
    const maxMessages = optionalInteger(params, 'MaxNumberOfMessages', 1, 10) ?? 1;
    const overrideVisibility = optionalInteger(params, 'VisibilityTimeout', 0, 43200);
    const visibility = overrideVisibility ?? Number(queue.attributes.get('VisibilityTimeout'));
    const selected = store.visibleFor(queue, sub, timestamp).slice(0, maxMessages);
    return selected.map((message) => {
      const delivery = store.deliver(queue, sub, message, visibility, timestamp);
      const firstReceived = sub.firstReceivedAt.get(message.seq)!;
      const attributes: Record<string, string> = {
        ApproximateReceiveCount: String(delivery.attempt),
        SentTimestamp: String(message.sentAtMs),
        ApproximateFirstReceiveTimestamp: String(firstReceived),
      };
      if (message.groupId !== undefined) attributes['MessageGroupId'] = message.groupId;
      if (message.dedupId !== undefined) attributes['MessageDeduplicationId'] = message.dedupId;
      if (message.sequenceNumber !== undefined) attributes['SequenceNumber'] = message.sequenceNumber;
      return {
        MessageId: message.messageId,
        ReceiptHandle: delivery.handle,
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

  const waitForMessages = async (
    tenant: string,
    name: string,
    params: Readonly<Record<string, unknown>>,
    waitSeconds: number,
  ): Promise<{ readonly Messages: unknown[] }> => {
    const startedAt = Date.now();
    const deadline = startedAt + waitSeconds * 1000;
    for (;;) {
      const queue = requireQueue(tenant, name);
      const timestamp = now();
      pruneExpired(queue, timestamp);
      const messages = receive(queue, store.defaultSubscription(queue), params, timestamp);
      if (messages.length > 0) {
        store.save();
        return { Messages: messages };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { Messages: [] };
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(LONG_POLL_INTERVAL_MS, remaining));
      });
    }
  };

  const locateHandle = (queue: MqsQueueState, rawHandle: unknown): MqsLeaseHit => {
    if (typeof rawHandle !== 'string' || rawHandle.length === 0) {
      fail('MissingParameter', 'The request must contain the parameter ReceiptHandle.');
    }
    const sub = store.defaultSubscription(queue);
    const hit = store.findLease(queue, sub, rawHandle);
    if (hit === undefined) {
      fail('ReceiptHandleIsInvalid', 'The input receipt handle is invalid.');
    }
    return hit;
  };

  const setVisibility = (queue: MqsQueueState, rawHandle: unknown, rawTimeout: unknown, timestamp: number): void => {
    const hit = locateHandle(queue, rawHandle);
    const parsed =
      typeof rawTimeout === 'number'
        ? rawTimeout
        : typeof rawTimeout === 'string' && /^\d+$/.test(rawTimeout)
          ? Number(rawTimeout)
          : NaN;
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 43200) {
      fail('InvalidParameterValue', 'VisibilityTimeout must be an integer between 0 and 43200.');
    }
    store.renewLease(queue, store.defaultSubscription(queue), hit, parsed, timestamp);
  };

  const deleteByHandle = (queue: MqsQueueState, rawHandle: unknown, timestamp: number): void => {
    const hit = locateHandle(queue, rawHandle);
    store.ack(store.defaultSubscription(queue), hit.message.seq);
    queue.modifiedAtMs = timestamp;
  };

  const seekTarget = (tenant: string, params: Readonly<Record<string, unknown>>): MqsSeekTarget => {
    const provided = Number(params['Offset'] !== undefined) + Number(params['Time'] !== undefined) + Number(params['Snapshot'] !== undefined);
    if (provided !== 1) {
      fail('InvalidParameterValue', 'Seek requires exactly one of Offset, Time or Snapshot.');
    }
    if (params['Offset'] !== undefined) {
      return { kind: 'offset', offset: optionalInteger(params, 'Offset', 0, Number.MAX_SAFE_INTEGER)! };
    }
    if (params['Time'] !== undefined) {
      return { kind: 'time', timeMs: optionalInteger(params, 'Time', 0, Number.MAX_SAFE_INTEGER)! * 1000 };
    }
    const name = requireString(params, 'Snapshot');
    const snapshot = store.snapshots(tenant, MQS_DEFAULT_PROJECT).get(name);
    if (snapshot === undefined) {
      fail('SNAPSHOT_NOT_FOUND', `The snapshot ${name} does not exist.`);
    }
    return { kind: 'snapshot', snapshot };
  };

  const listQueues = (
    tenant: string,
    params: Readonly<Record<string, unknown>>,
    principal: string,
  ): Record<string, unknown> => {
    const prefix = optionalString(params, 'QueueNamePrefix') ?? '';
    const maxResults = optionalInteger(params, 'MaxResults', 1, 1000) ?? 100;
    const nextToken = optionalString(params, 'NextToken');
    let names = store
      .peekQueues(tenant, MQS_DEFAULT_PROJECT)
      .map((queue) => queue.name)
      .filter((name) => name.startsWith(prefix))
      .filter(
        (name) =>
          governance === undefined ||
          governance.enforce(tenant, {
            principal,
            operation: 'mqs.queue:describe',
            resourceId: queueResourceId(MQS_DEFAULT_PROJECT, name),
            resourceType: MQS_QUEUE_TYPE,
          }).allowed,
      )
      .sort();
    if (nextToken !== undefined) names = names.filter((name) => name > nextToken);
    const page = names.slice(0, maxResults);
    const last = page[page.length - 1];
    return {
      QueueUrls: page.map((name) => queueUrl(name)),
      ...(names.length > maxResults && last !== undefined ? { NextToken: last } : {}),
    };
  };

  const dispatchAction = (
    tenant: string,
    action: string,
    params: Readonly<Record<string, unknown>>,
    principal: string,
    request: SqsRequestContext | undefined,
  ): unknown => {
    const timestamp = now();
    switch (action) {
      case 'CreateQueue': {
        const name = validateQueueName(params['QueueName']);
        authorize(
          tenant,
          principal,
          'mqs.queue:create',
          MQS_QUEUE_TYPE,
          queueResourceId(MQS_DEFAULT_PROJECT, name),
          action,
          timestamp,
          request,
        );
        const requested = parseQueueAttributes(params['Attributes'], 'create');
        const tags = parseTags(params['Tags']);
        const fifo = name.endsWith('.fifo') || requested.attributes['FifoQueue'] === 'true';
        const queues = store.queues(tenant, MQS_DEFAULT_PROJECT);
        const existing = queues.get(name);
        if (existing !== undefined) {
          for (const [key, value] of Object.entries(requested.attributes)) {
            if (existing.attributes.get(key) !== value) {
              fail('QueueNameExists', `Queue ${name} already exists with different attributes.`);
            }
          }
          return { QueueUrl: queueUrl(name) };
        }
        const attributes = new Map<string, string>(Object.entries(DEFAULT_QUEUE_ATTRIBUTES));
        for (const [key, value] of Object.entries(requested.attributes)) attributes.set(key, value);
        attributes.set('FifoQueue', String(fifo));
        store.addQueue(tenant, MQS_DEFAULT_PROJECT, name, fifo, attributes, new Map(Object.entries(tags)), timestamp);
        store.save();
        governance?.ensureResource(tenant, MQS_QUEUE_TYPE, queueResourceId(MQS_DEFAULT_PROJECT, name), {
          queue: name,
        });
        governance?.ensureResource(
          tenant,
          MQS_SUBSCRIPTION_TYPE,
          subscriptionResourceId(MQS_DEFAULT_PROJECT, name, DEFAULT_SUBSCRIPTION_ID),
          { topic: name },
        );
        return { QueueUrl: queueUrl(name) };
      }
      case 'GetQueueUrl': {
        const name = validateQueueName(params['QueueName']);
        const existing = store.queue(tenant, MQS_DEFAULT_PROJECT, name);
        authorize(
          tenant,
          principal,
          'mqs.queue:describe',
          MQS_QUEUE_TYPE,
          queueResourceId(MQS_DEFAULT_PROJECT, name),
          action,
          timestamp,
          request,
          existing,
        );
        if (existing === undefined) {
          fail('QueueDoesNotExist', `The specified queue ${name} does not exist for this tenant.`);
        }
        return { QueueUrl: queueUrl(name) };
      }
      case 'ListQueues': {
        return listQueues(tenant, params, principal);
      }
      case 'DeleteQueue': {
        const name = parseQueueName(params['QueueUrl']);
        const existing = store.queue(tenant, MQS_DEFAULT_PROJECT, name);
        authorize(
          tenant,
          principal,
          'mqs.queue:delete',
          MQS_QUEUE_TYPE,
          queueResourceId(MQS_DEFAULT_PROJECT, name),
          action,
          timestamp,
          request,
          existing,
        );
        const queue = requireQueue(tenant, name);
        const subscriptionIds = [...queue.subscriptions.keys()];
        store.removeQueue(queue);
        for (const subscriptionId of subscriptionIds) {
          governance?.unregisterResource(
            tenant,
            subscriptionResourceId(MQS_DEFAULT_PROJECT, name, subscriptionId),
          );
        }
        governance?.unregisterResource(tenant, queueResourceId(MQS_DEFAULT_PROJECT, name));
        store.save();
        return {};
      }
      case 'GetQueueAttributes': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:describe', params['QueueUrl'], 'GetQueueAttributes', timestamp, request);
        pruneExpired(queue, timestamp);
        const all = attributeSnapshot(queue, timestamp);
        const requested = stringList(params, 'AttributeNames');
        if (requested === undefined || requested.includes('All')) return { Attributes: all };
        const selected: Record<string, string> = {};
        for (const name of requested) {
          const value = all[name];
          if (value === undefined) {
            if (name === 'Policy') continue;
            fail('InvalidAttributeName', `Attribute ${name} is not supported.`);
          }
          selected[name] = value;
        }
        return { Attributes: selected };
      }
      case 'SetQueueAttributes': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:attributes', params['QueueUrl'], action, timestamp, request);
        const updates = parseQueueAttributes(params['Attributes'], 'set');
        if (Object.keys(updates.attributes).length === 0 && updates.policy === null) {
          fail('InvalidAttributeName', 'At least one attribute must be supplied.');
        }
        for (const [key, value] of Object.entries(updates.attributes)) queue.attributes.set(key, value);
        if (updates.policy !== null) queue.policy = updates.policy;
        const defaultSub = store.defaultSubscription(queue);
        if (updates.attributes['VisibilityTimeout'] !== undefined) {
          defaultSub.ackDeadlineSeconds = Number(updates.attributes['VisibilityTimeout']);
        }
        if (updates.attributes['MessageRetentionPeriod'] !== undefined) {
          defaultSub.retentionSeconds = Number(updates.attributes['MessageRetentionPeriod']);
        }
        queue.modifiedAtMs = timestamp;
        store.save();
        return {};
      }
      case 'SendMessage': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:send', params['QueueUrl'], 'SendMessage', timestamp, request);
        const result = enqueue(queue, params, timestamp);
        store.save();
        return result;
      }
      case 'SendMessageBatch': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:send', params['QueueUrl'], 'SendMessageBatch', timestamp, request);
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
        store.save();
        return { Successful: successful, Failed: failed };
      }
      case 'ReceiveMessage': {
        const queue = authorizeSubscription(tenant, principal, 'mqs.subscription:receive', params['QueueUrl'], 'ReceiveMessage', timestamp, request);
        const waitSeconds = resolveWaitSeconds(queue, params);
        pruneExpired(queue, timestamp);
        const messages = receive(queue, store.defaultSubscription(queue), params, timestamp);
        if (messages.length > 0 || waitSeconds === 0) {
          store.save();
          return { Messages: messages };
        }
        return waitForMessages(tenant, queue.name, params, waitSeconds);
      }
      case 'DeleteMessage': {
        const queue = authorizeSubscription(tenant, principal, 'mqs.subscription:ack', params['QueueUrl'], 'DeleteMessage', timestamp, request);
        deleteByHandle(queue, params['ReceiptHandle'], timestamp);
        store.save();
        return {};
      }
      case 'DeleteMessageBatch': {
        const queue = authorizeSubscription(tenant, principal, 'mqs.subscription:ack', params['QueueUrl'], 'DeleteMessageBatch', timestamp, request);
        const entries = batchEntries(params, 10);
        const successful: Record<string, unknown>[] = [];
        const failed: Record<string, unknown>[] = [];
        for (const entry of entries) {
          const id = String(entry['Id']);
          try {
            deleteByHandle(queue, entry['ReceiptHandle'], timestamp);
            successful.push({ Id: id });
          } catch (error) {
            if (!(error instanceof SqsActionError)) throw error;
            failed.push({ Id: id, SenderFault: true, Code: error.code, Message: error.message });
          }
        }
        store.save();
        return { Successful: successful, Failed: failed };
      }
      case 'ChangeMessageVisibility': {
        const queue = authorizeSubscription(tenant, principal, 'mqs.subscription:ack', params['QueueUrl'], 'ChangeMessageVisibility', timestamp, request);
        setVisibility(queue, params['ReceiptHandle'], params['VisibilityTimeout'], timestamp);
        store.save();
        return {};
      }
      case 'ChangeMessageVisibilityBatch': {
        const queue = authorizeSubscription(tenant, principal, 'mqs.subscription:ack', params['QueueUrl'], 'ChangeMessageVisibilityBatch', timestamp, request);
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
        store.save();
        return { Successful: successful, Failed: failed };
      }
      case 'PurgeQueue': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:purge', params['QueueUrl'], 'PurgeQueue', timestamp, request);
        if (queue.lastPurgeAtMs !== null && timestamp - queue.lastPurgeAtMs < PURGE_COOLDOWN_MS) {
          fail('PurgeQueueInProgress', 'A purge is already in progress for this queue.');
        }
        store.purge(queue, timestamp);
        store.save();
        return {};
      }
      case 'Seek': {
        const queue = authorizeSubscription(tenant, principal, 'mqs.subscription:seek', params['QueueUrl'], 'Seek', timestamp, request);
        pruneExpired(queue, timestamp);
        const target = seekTarget(tenant, params);
        const outcome = store.seek(queue, store.defaultSubscription(queue), target, timestamp);
        if (outcome === null) {
          fail('SEEK_BEYOND_RETENTION', 'The seek target is outside the message retention window.');
        }
        store.save();
        return { SeekedTo: String(outcome.seekedTo), ReplayableAcked: String(outcome.replayableAcked) };
      }
      case 'TagQueue': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:tag', params['QueueUrl'], 'TagQueue', timestamp, request);
        const tags = parseTags(params['Tags']);
        const merged = new Map(queue.tags);
        for (const [key, value] of Object.entries(tags)) merged.set(key, value);
        if (merged.size > 50) fail('TagLimitExceeded', 'A queue may carry at most 50 tags.');
        queue.tags.clear();
        for (const [key, value] of merged) queue.tags.set(key, value);
        store.save();
        return {};
      }
      case 'UntagQueue': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:tag', params['QueueUrl'], 'UntagQueue', timestamp, request);
        const keys = stringList(params, 'TagKeys');
        if (keys === undefined || keys.length === 0 || keys.length > 50) {
          fail('InvalidParameterValue', 'TagKeys must contain between 1 and 50 keys.');
        }
        for (const key of keys) {
          if (key.length === 0 || key.length > 128) fail('InvalidParameterValue', 'Tag key length is invalid.');
          queue.tags.delete(key);
        }
        store.save();
        return {};
      }
      case 'ListQueueTags': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:tag', params['QueueUrl'], 'ListQueueTags', timestamp, request);
        return { Tags: Object.fromEntries(queue.tags) };
      }
      case 'AddPermission': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:acl', params['QueueUrl'], 'AddPermission', timestamp, request);
        const label = permissionLabel(params['Label']);
        const accountIds = permissionAccounts(params['AWSAccountIds']);
        const actions = permissionActions(params['Actions']);
        if (!queue.acl.has(label) && queue.acl.size >= MAX_PERMISSIONS_PER_QUEUE) {
          fail('OverLimit', `A queue can hold at most ${MAX_PERMISSIONS_PER_QUEUE} permissions.`);
        }
        const grant: MqsAclEntry = Object.freeze({ label, accountIds, actions });
        const candidate = new Map(queue.acl);
        candidate.set(label, grant);
        if (Buffer.byteLength(JSON.stringify(permissionPolicy(queue, candidate)), 'utf8') > MAX_POLICY_BYTES) {
          fail('OverLimit', `The queue policy cannot exceed ${MAX_POLICY_BYTES} bytes.`);
        }
        queue.acl.set(label, grant);
        queue.modifiedAtMs = timestamp;
        store.save();
        return {};
      }
      case 'RemovePermission': {
        const queue = authorizeQueue(tenant, principal, 'mqs.queue:acl', params['QueueUrl'], 'RemovePermission', timestamp, request);
        const label = permissionLabel(params['Label']);
        if (queue.acl.delete(label)) {
          queue.modifiedAtMs = timestamp;
          store.save();
        }
        return {};
      }
      default:
        fail('InvalidAction', `Action ${action} is not supported.`);
    }
  };

  return {
    dispatch(tenant, _host, action, params, principal, request) {
      if (typeof tenant !== 'string' || tenant.length === 0) {
        fail('InvalidParameterValue', 'Tenant is required for MQS dispatch.');
      }
      return dispatchAction(tenant, action, params, principal ?? MQS_DEFAULT_PRINCIPAL, request);
    },
  };
}
