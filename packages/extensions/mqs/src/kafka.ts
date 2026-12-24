/**
 * Kafka binary wire listener for the MQS extension.
 *
 * The listener speaks the non-flexible Kafka request/response framing over
 * real TCP and TLS 1.3 sockets: ApiVersions (v0-v2), Metadata (v0-v4),
 * Produce (v0-v7, legacy message sets and magic-2 record batches with gzip
 * and zstd compression), Fetch (v0-v5 with bounded long polling),
 * ListOffsets (v0-v3), CreateTopics (v0), FindCoordinator (v0-v1), the
 * classic consumer-group protocol (JoinGroup v0-v2, SyncGroup v0-v2,
 * Heartbeat v0-v2, LeaveGroup v0-v1), OffsetCommit (v0-v2), OffsetFetch
 * (v0-v2), DescribeGroups (v0-v1), ListGroups (v0-v1) and SASL PLAIN
 * handshake and authentication. Records land in the same shared queue store
 * as the SQS and Pub/Sub faces so a Kafka-produced record is visible to an
 * SQS subscription and vice versa; committed group offsets persist with the
 * store.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import {
  MQS_DEFAULT_PRINCIPAL,
  MQS_QUEUE_TYPE,
  MQS_SUBSCRIPTION_TYPE,
  queueResourceId,
  subscriptionResourceId,
  type MqsGovernance,
} from './governance.ts';
import { isValidQueueName } from './sqs.ts';
import {
  createKafkaGroupCoordinator,
  EMPTY_ASSIGNMENT,
  type KafkaGroupCoordinator,
  type KafkaGroupProtocol,
} from './groups.ts';
import type { MqsCommittedOffset } from './store.ts';
import {
  decodeKafkaRecordSet,
  encodeKafkaLegacyMessageSet,
  encodeKafkaRecordBatch,
  KafkaRecordSetError,
  type KafkaLogRecord,
} from './kafka-records.ts';
import {
  DEFAULT_QUEUE_ATTRIBUTES,
  DEFAULT_SUBSCRIPTION_ID,
  MQS_DEFAULT_PROJECT,
  type MqsQueueState,
  type MqsStore,
} from './store.ts';

const API_PRODUCE = 0;
const API_FETCH = 1;
const API_LIST_OFFSETS = 2;
const API_METADATA = 3;
const API_OFFSET_COMMIT = 8;
const API_OFFSET_FETCH = 9;
const API_FIND_COORDINATOR = 10;
const API_JOIN_GROUP = 11;
const API_HEARTBEAT = 12;
const API_LEAVE_GROUP = 13;
const API_SYNC_GROUP = 14;
const API_DESCRIBE_GROUPS = 15;
const API_LIST_GROUPS = 16;
const API_SASL_HANDSHAKE = 17;
const API_API_VERSIONS = 18;
const API_CREATE_TOPICS = 19;
const API_SASL_AUTHENTICATE = 36;

/** Upper bound for partitions created through CreateTopics. */
const KAFKA_MAX_PARTITIONS = 64;

const API_VERSION_RANGES: ReadonlyMap<number, readonly [number, number]> = new Map([
  [API_PRODUCE, [0, 7]],
  [API_FETCH, [0, 5]],
  [API_LIST_OFFSETS, [0, 3]],
  [API_METADATA, [0, 4]],
  [API_OFFSET_COMMIT, [0, 2]],
  [API_OFFSET_FETCH, [0, 2]],
  [API_FIND_COORDINATOR, [0, 1]],
  [API_JOIN_GROUP, [0, 2]],
  [API_HEARTBEAT, [0, 2]],
  [API_LEAVE_GROUP, [0, 1]],
  [API_SYNC_GROUP, [0, 2]],
  [API_DESCRIBE_GROUPS, [0, 1]],
  [API_LIST_GROUPS, [0, 1]],
  [API_SASL_HANDSHAKE, [0, 0]],
  [API_API_VERSIONS, [0, 2]],
  [API_CREATE_TOPICS, [0, 0]],
  [API_SASL_AUTHENTICATE, [0, 0]],
]);

const MAX_KAFKA_FRAME_BYTES = 16 * 1024 * 1024;
const FETCH_MAX_RECORDS = 100;
const FETCH_DEFAULT_PARTITION_BYTES = 1024 * 1024;
const MAX_FETCH_WAIT_MS = 5000;
const FETCH_POLL_INTERVAL_MS = 25;

export interface MqsKafkaUser {
  readonly username: string;
  readonly tenant: string;
  readonly passwordSha256: string;
}

export interface MqsKafkaTls {
  readonly port: number;
  readonly key: string;
  readonly cert: string;
  readonly ca: string;
}

export interface MqsKafkaListenerOptions {
  readonly host: string;
  readonly port: number;
  readonly tenant: string;
  readonly requireSasl: boolean;
  readonly users: readonly MqsKafkaUser[];
  readonly tls: MqsKafkaTls | null;
  readonly now?: () => number;
  readonly governance?: MqsGovernance;
  readonly principal?: string;
  /** Upper bound in milliseconds for waiting on known members to rejoin. */
  readonly rebalanceGraceMs?: number;
}

export interface MqsKafkaTlsBound {
  readonly host: string;
  readonly port: number;
}

export interface MqsKafkaBound {
  readonly host: string;
  readonly port: number;
  readonly tls?: MqsKafkaTlsBound;
}

export interface MqsKafkaListener {
  listen(): Promise<MqsKafkaBound>;
  close(): Promise<void>;
}

class FrameWriter {
  readonly #parts: Buffer[] = [];

  int8(value: number): this {
    const buffer = Buffer.alloc(1);
    buffer.writeInt8(value, 0);
    this.#parts.push(buffer);
    return this;
  }

  int16(value: number): this {
    const buffer = Buffer.alloc(2);
    buffer.writeInt16BE(value, 0);
    this.#parts.push(buffer);
    return this;
  }

  int32(value: number): this {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32BE(value, 0);
    this.#parts.push(buffer);
    return this;
  }

  int64(value: number): this {
    const buffer = Buffer.alloc(8);
    buffer.writeBigInt64BE(BigInt(value), 0);
    this.#parts.push(buffer);
    return this;
  }

  string(value: string | null): this {
    if (value === null) return this.int16(-1);
    const encoded = Buffer.from(value, 'utf8');
    return this.int16(encoded.length).raw(encoded);
  }

  bytes(value: Buffer): this {
    return this.int32(value.length).raw(value);
  }

  raw(value: Buffer): this {
    this.#parts.push(value);
    return this;
  }

  build(): Buffer {
    return Buffer.concat(this.#parts);
  }
}

class FrameReader {
  readonly #buffer: Buffer;
  #offset = 0;

  constructor(buffer: Buffer) {
    this.#buffer = buffer;
  }

  int8(): number {
    const value = this.#buffer.readInt8(this.#offset);
    this.#offset += 1;
    return value;
  }

  int16(): number {
    const value = this.#buffer.readInt16BE(this.#offset);
    this.#offset += 2;
    return value;
  }

  int32(): number {
    const value = this.#buffer.readInt32BE(this.#offset);
    this.#offset += 4;
    return value;
  }

  int64(): number {
    const value = this.#buffer.readBigInt64BE(this.#offset);
    this.#offset += 8;
    return Number(value);
  }

  string(): string | null {
    const length = this.int16();
    if (length < 0) return null;
    return this.#take(length).toString('utf8');
  }

  bytes(): Buffer | null {
    const length = this.int32();
    if (length < 0) return null;
    return this.#take(length);
  }

  rest(): Buffer {
    return this.#buffer.subarray(this.#offset);
  }

  take(length: number): Buffer {
    const end = this.#offset + length;
    if (end > this.#buffer.length) throw new Error('truncated Kafka frame');
    const slice = this.#buffer.subarray(this.#offset, end);
    this.#offset = end;
    return slice;
  }

  #take(length: number): Buffer {
    return this.take(length);
  }
}

function frameResponse(correlationId: number, body: Buffer): Buffer {
  const payload = new FrameWriter().int32(correlationId).raw(body).build();
  return new FrameWriter().int32(payload.length).raw(payload).build();
}

function simpleErrorFrame(correlationId: number, errorCode: number): Buffer {
  return frameResponse(correlationId, new FrameWriter().int16(errorCode).build());
}

interface RequestHeader {
  readonly apiKey: number;
  readonly apiVersion: number;
  readonly correlationId: number;
  readonly clientId: string;
  readonly body: Buffer;
}

function decodeRequestHeader(frame: Buffer): RequestHeader {
  const reader = new FrameReader(frame);
  const apiKey = reader.int16();
  const apiVersion = reader.int16();
  const correlationId = reader.int32();
  const clientId = reader.string();
  return {
    apiKey,
    apiVersion,
    correlationId,
    clientId: clientId === null ? '' : clientId,
    body: reader.rest(),
  };
}

function firstTopic(apiKey: number, apiVersion: number, body: Buffer): string | null {
  const reader = new FrameReader(body);
  if (apiKey === API_PRODUCE) {
    if (apiVersion >= 3) reader.string();
    reader.int16();
    reader.int32();
  } else if (apiKey === API_FETCH) {
    reader.int32();
    reader.int32();
    reader.int32();
    if (apiVersion >= 3) reader.int32();
    if (apiVersion >= 4) reader.int8();
  } else if (apiKey === API_LIST_OFFSETS) {
    reader.int32();
    if (apiVersion >= 2) reader.int8();
  }
  const count = reader.int32();
  if (count <= 0) return null;
  return reader.string();
}

interface MetadataEntry {
  readonly name: string;
  readonly errorCode: number;
  readonly partitions: number;
}

function writeMetadataBody(
  writer: FrameWriter,
  apiVersion: number,
  host: string,
  port: number,
  entries: readonly MetadataEntry[],
): void {
  if (apiVersion >= 3) writer.int32(0);
  writer.int32(1).int32(0).string(host).int32(port);
  if (apiVersion >= 1) writer.string(null);
  if (apiVersion >= 2) writer.string(null);
  if (apiVersion >= 1) writer.int32(0);
  writer.int32(entries.length);
  for (const entry of entries) {
    writer.int16(entry.errorCode).string(entry.name);
    if (apiVersion >= 1) writer.int8(0);
    const partitionCount = entry.errorCode === 0 ? entry.partitions : 0;
    writer.int32(partitionCount);
    for (let partition = 0; partition < partitionCount; partition += 1) {
      writer.int16(0).int32(partition).int32(0).int32(1).int32(0).int32(1).int32(0);
    }
  }
}

function errorResponse(
  state: SessionState,
  correlationId: number,
  apiKey: number,
  apiVersion: number,
  errorCode: number,
  body: Buffer,
): Buffer {
  const topic = firstTopic(apiKey, apiVersion, body) ?? '';
  const writer = new FrameWriter();
  if (apiKey === API_METADATA) {
    writeMetadataBody(writer, apiVersion, state.localHost, state.localPort, [
      { name: topic, errorCode, partitions: 0 },
    ]);
  } else if (apiKey === API_PRODUCE) {
    writer.int32(1).string(topic).int32(1).int32(0).int16(errorCode).int64(-1);
    if (apiVersion >= 2) writer.int64(-1);
    if (apiVersion >= 5) writer.int64(-1);
    if (apiVersion >= 1) writer.int32(0);
  } else if (apiKey === API_FETCH) {
    if (apiVersion >= 1) writer.int32(0);
    writer.int32(1).string(topic).int32(1).int32(0).int16(errorCode).int64(0);
    if (apiVersion >= 4) writer.int64(0);
    if (apiVersion >= 5) writer.int64(0);
    if (apiVersion >= 4) writer.int32(0);
    writer.bytes(Buffer.alloc(0));
  } else if (apiKey === API_LIST_OFFSETS) {
    if (apiVersion >= 2) writer.int32(0);
    writer.int32(1).string(topic).int32(1).int32(0).int16(errorCode);
    if (apiVersion >= 1) writer.int64(-1).int64(-1);
    else writer.int32(0);
  } else {
    writer.int32(1).string(topic).int16(errorCode).string(null);
  }
  return frameResponse(correlationId, writer.build());
}

interface SessionState {
  readonly store: MqsStore;
  readonly users: ReadonlyMap<string, MqsKafkaUser>;
  readonly now: () => number;
  readonly localHost: string;
  readonly localPort: number;
  readonly clientHost: string;
  readonly requireSasl: boolean;
  readonly governance: MqsGovernance | undefined;
  readonly groups: KafkaGroupCoordinator;
  authenticated: boolean;
  tenant: string;
  principal: string;
}

function passwordMatches(passwordSha256: string, presented: string): boolean {
  const presentedHash = createHash('sha256').update(presented, 'utf8').digest();
  return timingSafeEqual(Buffer.from(passwordSha256, 'hex'), presentedHash);
}

function authenticate(state: SessionState, correlationId: number, body: Buffer): Buffer {
  const authBytes = new FrameReader(body).bytes();
  let authenticated = false;
  if (authBytes !== null) {
    const parts = authBytes.toString('utf8').split('\u0000');
    if (parts.length === 3 && parts[0] === '') {
      const user = state.users.get(parts[1]!);
      if (user !== undefined && passwordMatches(user.passwordSha256, parts[2]!)) {
        authenticated = true;
        state.authenticated = true;
        state.tenant = user.tenant;
        state.principal = user.username;
      }
    }
  }
  const writer = new FrameWriter();
  if (authenticated) writer.int16(0).string(null);
  else writer.int16(58).string('SASL authentication failed');
  writer.bytes(Buffer.alloc(0));
  return frameResponse(correlationId, writer.build());
}

function isAuthorized(
  state: SessionState,
  operation: string,
  resourceType: string,
  resourceId: string,
): boolean {
  if (state.governance === undefined) return true;
  return state.governance.enforce(state.tenant, {
    principal: state.principal,
    operation,
    resourceId,
    resourceType,
  }).allowed;
}

function metadataResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  const requestedCount = reader.int32();
  const entries: MetadataEntry[] = [];
  if (requestedCount < 0) {
    const names: string[] = [];
    for (const queue of state.store.peekQueues(state.tenant, MQS_DEFAULT_PROJECT)) {
      const resourceId = queueResourceId(MQS_DEFAULT_PROJECT, queue.name);
      if (isAuthorized(state, 'mqs.queue:describe', MQS_QUEUE_TYPE, resourceId)) {
        names.push(queue.name);
      }
    }
    names.sort();
    for (const name of names) {
      const queue = state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, name)!;
      entries.push({ name, errorCode: 0, partitions: queue.partitions });
    }
  } else {
    for (let index = 0; index < requestedCount; index += 1) {
      const name = reader.string() as string;
      const resourceId = queueResourceId(MQS_DEFAULT_PROJECT, name);
      const queue = state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, name);
      if (queue === undefined) {
        entries.push({ name, errorCode: 3, partitions: 0 });
      } else if (!isAuthorized(state, 'mqs.queue:describe', MQS_QUEUE_TYPE, resourceId)) {
        entries.push({ name, errorCode: 29, partitions: 0 });
      } else {
        entries.push({ name, errorCode: 0, partitions: queue.partitions });
      }
    }
  }
  const writer = new FrameWriter();
  writeMetadataBody(writer, apiVersion, state.localHost, state.localPort, entries);
  return frameResponse(correlationId, writer.build());
}

function produceResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer | null {
  const reader = new FrameReader(body);
  if (apiVersion >= 3) reader.string();
  const acks = reader.int16();
  reader.int32();
  const topicCount = reader.int32();
  const writer = new FrameWriter().int32(topicCount);
  let mutated = false;
  for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
    const topic = reader.string() as string;
    const partitionCount = reader.int32();
    writer.string(topic).int32(partitionCount);
    const queue = state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, topic);
    for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
      const partition = reader.int32();
      const recordSet = reader.bytes();
      let errorCode = 0;
      let baseOffset = -1;
      if (queue === undefined || partition < 0 || partition >= queue.partitions) {
        errorCode = 3;
      } else if (
        !isAuthorized(
          state,
          'mqs.queue:send',
          MQS_QUEUE_TYPE,
          queueResourceId(MQS_DEFAULT_PROJECT, topic),
        )
      ) {
        errorCode = 29;
      } else {
        try {
          const records = decodeKafkaRecordSet(recordSet);
          for (const record of records) {
            const message = state.store.append(queue, {
              body: record.value,
              sentAtMs: record.timestampMs > 0 ? record.timestampMs : state.now(),
              partition,
            });
            if (baseOffset < 0) baseOffset = message.offset;
            mutated = true;
          }
        } catch (error) {
          if (!(error instanceof KafkaRecordSetError)) throw error;
          errorCode = error.errorCode;
          baseOffset = -1;
        }
      }
      writer.int32(partition).int16(errorCode).int64(baseOffset);
      if (apiVersion >= 2) writer.int64(-1);
      if (apiVersion >= 5) writer.int64(errorCode === 0 ? 0 : -1);
    }
  }
  if (mutated) state.store.save();
  if (acks === 0) return null;
  if (apiVersion >= 1) writer.int32(0);
  return frameResponse(correlationId, writer.build());
}

interface FetchPartitionRequest {
  readonly topic: string;
  readonly partition: number;
  readonly fetchOffset: number;
  readonly maxBytes: number;
}

interface FetchRequest {
  readonly maxWaitMs: number;
  readonly partitions: readonly FetchPartitionRequest[];
}

function parseFetchRequest(apiVersion: number, body: Buffer): FetchRequest {
  const reader = new FrameReader(body);
  reader.int32();
  const maxWaitMs = reader.int32();
  reader.int32();
  if (apiVersion >= 3) reader.int32();
  if (apiVersion >= 4) reader.int8();
  const topicCount = reader.int32();
  const partitions: FetchPartitionRequest[] = [];
  for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
    const topic = reader.string() as string;
    const partitionCount = reader.int32();
    for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
      const partition = reader.int32();
      const fetchOffset = reader.int64();
      if (apiVersion >= 5) reader.int64();
      const maxBytes = reader.int32();
      partitions.push({ topic, partition, fetchOffset, maxBytes });
    }
  }
  return { maxWaitMs, partitions };
}

interface FetchEntryResult {
  readonly topic: string;
  readonly partition: number;
  readonly errorCode: number;
  readonly highWatermark: number;
  readonly records: readonly KafkaLogRecord[];
}

function collectFetchEntries(
  state: SessionState,
  requests: readonly FetchPartitionRequest[],
): readonly FetchEntryResult[] {
  return requests.map((request) => {
    const queue = state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, request.topic);
    if (queue === undefined || request.partition < 0 || request.partition >= queue.partitions) {
      return { topic: request.topic, partition: request.partition, errorCode: 3, highWatermark: 0, records: [] };
    }
    const highWatermark = queue.partitionNext[request.partition] as number;
    const allowed = isAuthorized(
      state,
      'mqs.subscription:receive',
      MQS_SUBSCRIPTION_TYPE,
      subscriptionResourceId(MQS_DEFAULT_PROJECT, request.topic, DEFAULT_SUBSCRIPTION_ID),
    );
    if (!allowed) {
      return { topic: request.topic, partition: request.partition, errorCode: 29, highWatermark: 0, records: [] };
    }
    if (request.fetchOffset < 0 || request.fetchOffset > highWatermark) {
      return {
        topic: request.topic,
        partition: request.partition,
        errorCode: 1,
        highWatermark,
        records: [],
      };
    }
    const budget = request.maxBytes > 0 ? request.maxBytes : FETCH_DEFAULT_PARTITION_BYTES;
    const records: KafkaLogRecord[] = [];
    let used = 0;
    const ordered = [...queue.messages.values()]
      .filter((message) => message.partition === request.partition)
      .sort((left, right) => left.offset - right.offset);
    for (const message of ordered) {
      if (records.length >= FETCH_MAX_RECORDS) break;
      if (message.offset < request.fetchOffset) continue;
      const size = Buffer.byteLength(message.body, 'utf8') + 32;
      if (records.length > 0 && used + size > budget) break;
      records.push({ offset: message.offset, timestampMs: message.sentAtMs, value: message.body });
      used += size;
    }
    return { topic: request.topic, partition: request.partition, errorCode: 0, highWatermark, records };
  });
}

function encodeFetchBody(apiVersion: number, results: readonly FetchEntryResult[]): Buffer {
  const writer = new FrameWriter();
  if (apiVersion >= 1) writer.int32(0);
  const grouped = new Map<string, FetchEntryResult[]>();
  for (const result of results) {
    const list = grouped.get(result.topic) ?? [];
    list.push(result);
    grouped.set(result.topic, list);
  }
  writer.int32(grouped.size);
  for (const [topic, entries] of grouped) {
    writer.string(topic).int32(entries.length);
    for (const entry of entries) {
      const recordSet =
        entry.errorCode === 0
          ? apiVersion >= 4
            ? encodeKafkaRecordBatch(entry.records)
            : encodeKafkaLegacyMessageSet(entry.records)
          : Buffer.alloc(0);
      writer.int32(entry.partition).int16(entry.errorCode).int64(entry.highWatermark);
      if (apiVersion >= 4) writer.int64(entry.highWatermark);
      if (apiVersion >= 5) writer.int64(0);
      if (apiVersion >= 4) writer.int32(0);
      writer.bytes(recordSet);
    }
  }
  return writer.build();
}

async function fetchResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Promise<Buffer> {
  const request = parseFetchRequest(apiVersion, body);
  let results = collectFetchEntries(state, request.partitions);
  const maxWaitMs = Math.min(Math.max(request.maxWaitMs, 0), MAX_FETCH_WAIT_MS);
  const deadline = Date.now() + maxWaitMs;
  while (
    results.length > 0 &&
    results.every((entry) => entry.errorCode === 0 && entry.records.length === 0) &&
    Date.now() < deadline
  ) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, FETCH_POLL_INTERVAL_MS);
    });
    results = collectFetchEntries(state, request.partitions);
  }
  return frameResponse(correlationId, encodeFetchBody(apiVersion, results));
}

function listOffsetsResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  reader.int32();
  if (apiVersion >= 2) reader.int8();
  const topicCount = reader.int32();
  const writer = new FrameWriter();
  if (apiVersion >= 2) writer.int32(0);
  writer.int32(topicCount);
  for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
    const topic = reader.string() as string;
    const partitionCount = reader.int32();
    writer.string(topic).int32(partitionCount);
    const queue = state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, topic);
    for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
      const partition = reader.int32();
      const timestamp = reader.int64();
      if (apiVersion === 0) reader.int32();
      let errorCode = 0;
      let offset = -1;
      if (queue === undefined || partition < 0 || partition >= queue.partitions) {
        errorCode = 3;
      } else if (
        !isAuthorized(
          state,
          'mqs.queue:describe',
          MQS_QUEUE_TYPE,
          queueResourceId(MQS_DEFAULT_PROJECT, topic),
        )
      ) {
        errorCode = 29;
      } else {
        offset = resolveOffset(queue, partition, timestamp);
      }
      if (apiVersion === 0) {
        writer.int32(partition).int16(errorCode);
        if (errorCode === 0) writer.int32(1).int64(offset);
        else writer.int32(0);
      } else {
        writer.int32(partition).int16(errorCode).int64(-1).int64(offset);
      }
    }
  }
  return frameResponse(correlationId, writer.build());
}

function resolveOffset(queue: MqsQueueState, partition: number, timestamp: number): number {
  if (timestamp === -1) return queue.partitionNext[partition] as number;
  if (timestamp === -2) return 0;
  const ordered = [...queue.messages.values()]
    .filter((message) => message.partition === partition)
    .sort((left, right) => left.offset - right.offset);
  for (const message of ordered) {
    if (message.sentAtMs >= timestamp) return message.offset;
  }
  return -1;
}

function createTopicsResponse(
  state: SessionState,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  const count = reader.int32();
  const topics: { readonly name: string; readonly numPartitions: number }[] = [];
  for (let topicIndex = 0; topicIndex < count; topicIndex += 1) {
    const name = reader.string() as string;
    const numPartitions = reader.int32();
    topics.push({ name, numPartitions });
    reader.int16();
    const assignments = reader.int32();
    for (let assignment = 0; assignment < assignments; assignment += 1) {
      reader.int32();
      const replicas = reader.int32();
      for (let replica = 0; replica < replicas; replica += 1) reader.int32();
    }
    const configs = reader.int32();
    for (let config = 0; config < configs; config += 1) {
      reader.string();
      reader.string();
    }
  }
  reader.int32();
  const writer = new FrameWriter().int32(topics.length);
  const timestamp = state.now();
  for (const { name, numPartitions } of topics) {
    let errorCode = 0;
    let message: string | null = null;
    const partitions = numPartitions === -1 ? 1 : numPartitions;
    if (!isValidQueueName(name)) {
      errorCode = 42;
      message = 'invalid topic name';
    } else if (
      !isAuthorized(
        state,
        'mqs.queue:create',
        MQS_QUEUE_TYPE,
        queueResourceId(MQS_DEFAULT_PROJECT, name),
      )
    ) {
      errorCode = 29;
      message = 'not authorized';
    } else if (state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, name) !== undefined) {
      errorCode = 0;
    } else if (partitions < 1 || partitions > KAFKA_MAX_PARTITIONS) {
      errorCode = 37;
      message = 'invalid partitions';
    } else {
      const attributes = new Map<string, string>(Object.entries(DEFAULT_QUEUE_ATTRIBUTES));
      const fifo = name.endsWith('.fifo');
      attributes.set('FifoQueue', String(fifo));
      state.store.addQueue(
        state.tenant,
        MQS_DEFAULT_PROJECT,
        name,
        fifo,
        attributes,
        new Map(),
        timestamp,
        partitions,
      );
      state.store.save();
      state.governance?.ensureResource(state.tenant, MQS_QUEUE_TYPE, queueResourceId(MQS_DEFAULT_PROJECT, name), {
        queue: name,
      });
      state.governance?.ensureResource(
        state.tenant,
        MQS_SUBSCRIPTION_TYPE,
        subscriptionResourceId(MQS_DEFAULT_PROJECT, name, DEFAULT_SUBSCRIPTION_ID),
        { topic: name },
      );
    }
    writer.string(name).int16(errorCode).string(message);
  }
  return frameResponse(correlationId, writer.build());
}

function groupErrorResponse(
  apiKey: number,
  apiVersion: number,
  correlationId: number,
  errorCode: number,
  body: Buffer,
): Buffer {
  const writer = new FrameWriter();
  const reader = new FrameReader(body);
  if (apiKey === API_OFFSET_COMMIT) {
    reader.string();
    if (apiVersion >= 1) {
      reader.int32();
      reader.string();
    }
    if (apiVersion >= 2) reader.int64();
    const topicCount = reader.int32();
    writer.int32(topicCount);
    for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
      const topic = reader.string() as string;
      const partitionCount = reader.int32();
      writer.string(topic).int32(partitionCount);
      for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
        const partition = reader.int32();
        reader.int64();
        if (apiVersion === 1) reader.int64();
        reader.string();
        writer.int32(partition).int16(errorCode);
      }
    }
    return frameResponse(correlationId, writer.build());
  }
  if (apiKey === API_OFFSET_FETCH) {
    reader.string();
    const topicCount = reader.int32();
    if (topicCount < 0) {
      writer.int32(0);
      if (apiVersion >= 2) writer.int16(errorCode);
      return frameResponse(correlationId, writer.build());
    }
    writer.int32(topicCount);
    for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
      const topic = reader.string() as string;
      const partitionCount = reader.int32();
      writer.string(topic).int32(partitionCount);
      for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
        const partition = reader.int32();
        writer.int32(partition).int64(-1).string(null);
        if (apiVersion >= 1) writer.int16(errorCode);
      }
    }
    if (apiVersion >= 2) writer.int16(errorCode);
    return frameResponse(correlationId, writer.build());
  }
  if (apiKey === API_FIND_COORDINATOR) {
    if (apiVersion >= 1) writer.int32(0);
    writer.int16(errorCode);
    if (apiVersion >= 1) writer.string('authentication required');
    writer.int32(-1).string('').int32(0);
    return frameResponse(correlationId, writer.build());
  }
  if (apiKey === API_JOIN_GROUP) {
    reader.string();
    reader.int32();
    if (apiVersion >= 1) reader.int32();
    const memberId = reader.string() as string;
    if (apiVersion >= 2) writer.int32(0);
    writer.int16(errorCode).int32(-1).string('').string('').string(memberId).int32(0);
    return frameResponse(correlationId, writer.build());
  }
  if (apiKey === API_SYNC_GROUP) {
    if (apiVersion >= 1) writer.int32(0);
    writer.int16(errorCode).bytes(EMPTY_ASSIGNMENT);
    return frameResponse(correlationId, writer.build());
  }
  if (apiKey === API_HEARTBEAT || apiKey === API_LEAVE_GROUP) {
    if (apiVersion >= 1) writer.int32(0);
    writer.int16(errorCode);
    return frameResponse(correlationId, writer.build());
  }
  if (apiKey === API_DESCRIBE_GROUPS) {
    const count = reader.int32();
    if (apiVersion >= 1) writer.int32(0);
    writer.int32(count);
    for (let index = 0; index < count; index += 1) {
      const groupId = reader.string() as string;
      writer.int16(errorCode).string(groupId).string('Dead').string('').string('').int32(0);
    }
    return frameResponse(correlationId, writer.build());
  }
  if (apiVersion >= 1) writer.int32(0);
  writer.int16(errorCode).int32(0);
  return frameResponse(correlationId, writer.build());
}

function findCoordinatorResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  const key = reader.string() as string;
  if (apiVersion >= 1) reader.int8();
  const valid = key.length > 0;
  const writer = new FrameWriter();
  if (apiVersion >= 1) writer.int32(0);
  writer.int16(valid ? 0 : 24);
  if (apiVersion >= 1) writer.string(valid ? null : 'invalid group id');
  writer.int32(valid ? 0 : -1).string(valid ? state.localHost : '').int32(valid ? state.localPort : 0);
  return frameResponse(correlationId, writer.build());
}

async function joinGroupResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  clientId: string,
  body: Buffer,
): Promise<Buffer> {
  const reader = new FrameReader(body);
  const groupId = reader.string() as string;
  const sessionTimeoutMs = reader.int32();
  const rebalanceTimeoutMs = apiVersion >= 1 ? reader.int32() : sessionTimeoutMs;
  const memberId = reader.string() as string;
  const protocolType = reader.string() as string;
  const protocolCount = reader.int32();
  const protocols: KafkaGroupProtocol[] = [];
  for (let index = 0; index < protocolCount; index += 1) {
    const name = reader.string() as string;
    const metadata = reader.bytes();
    protocols.push({ name, metadata: metadata === null ? EMPTY_ASSIGNMENT : metadata });
  }
  const result = await state.groups.join(state.tenant, {
    groupId,
    clientId,
    clientHost: state.clientHost,
    sessionTimeoutMs,
    rebalanceTimeoutMs,
    memberId,
    protocolType,
    protocols,
  });
  const writer = new FrameWriter();
  if (apiVersion >= 2) writer.int32(0);
  writer
    .int16(result.errorCode)
    .int32(result.generationId)
    .string(result.protocolName)
    .string(result.leaderId)
    .string(result.memberId)
    .int32(result.members.length);
  for (const member of result.members) {
    writer.string(member.memberId).bytes(member.metadata);
  }
  return frameResponse(correlationId, writer.build());
}

async function syncGroupResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Promise<Buffer> {
  const reader = new FrameReader(body);
  const groupId = reader.string() as string;
  const generationId = reader.int32();
  const memberId = reader.string() as string;
  const assignmentCount = reader.int32();
  const assignments = [];
  for (let index = 0; index < assignmentCount; index += 1) {
    const target = reader.string() as string;
    const assignment = reader.bytes();
    assignments.push({ memberId: target, assignment: assignment === null ? EMPTY_ASSIGNMENT : assignment });
  }
  const result = await state.groups.sync(state.tenant, {
    groupId,
    generationId,
    memberId,
    assignments,
  });
  const writer = new FrameWriter();
  if (apiVersion >= 1) writer.int32(0);
  writer.int16(result.errorCode).bytes(result.assignment);
  return frameResponse(correlationId, writer.build());
}

function heartbeatResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  const groupId = reader.string() as string;
  const generationId = reader.int32();
  const memberId = reader.string() as string;
  const errorCode = state.groups.heartbeat(state.tenant, { groupId, generationId, memberId });
  const writer = new FrameWriter();
  if (apiVersion >= 1) writer.int32(0);
  writer.int16(errorCode);
  return frameResponse(correlationId, writer.build());
}

function leaveGroupResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  const groupId = reader.string() as string;
  const memberId = reader.string() as string;
  const errorCode = state.groups.leave(state.tenant, { groupId, memberId });
  const writer = new FrameWriter();
  if (apiVersion >= 1) writer.int32(0);
  writer.int16(errorCode);
  return frameResponse(correlationId, writer.build());
}

function offsetCommitResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  const groupId = reader.string() as string;
  let generationId = -1;
  let memberId = '';
  if (apiVersion >= 1) {
    generationId = reader.int32();
    memberId = reader.string() as string;
  }
  if (apiVersion >= 2) reader.int64();
  const groupError =
    apiVersion >= 1
      ? state.groups.validateCommit(state.tenant, groupId, memberId, generationId)
      : 0;
  const topicCount = reader.int32();
  const writer = new FrameWriter().int32(topicCount);
  let mutated = false;
  const committedAtMs = state.now();
  for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
    const topic = reader.string() as string;
    const partitionCount = reader.int32();
    writer.string(topic).int32(partitionCount);
    const queue = state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, topic);
    for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
      const partition = reader.int32();
      const offset = reader.int64();
      if (apiVersion === 1) reader.int64();
      const metadata = reader.string();
      let errorCode = groupError;
      if (errorCode === 0) {
        if (queue === undefined || partition < 0 || partition >= queue.partitions) {
          errorCode = 3;
        } else {
          state.store.commitOffset(
            state.tenant,
            groupId,
            topic,
            partition,
            offset,
            metadata ?? '',
            committedAtMs,
          );
          mutated = true;
        }
      }
      writer.int32(partition).int16(errorCode);
    }
  }
  if (mutated) state.store.save();
  return frameResponse(correlationId, writer.build());
}

function writeFetchedOffset(
  writer: FrameWriter,
  apiVersion: number,
  partition: number,
  entry: MqsCommittedOffset | undefined,
): void {
  writer
    .int32(partition)
    .int64(entry === undefined ? -1 : entry.offset)
    .string(entry === undefined ? '' : entry.metadata);
  if (apiVersion >= 1) writer.int16(0);
}

function offsetFetchResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  const groupId = reader.string() as string;
  const topicCount = reader.int32();
  const stored = state.store.groupOffsets(state.tenant, groupId);
  const writer = new FrameWriter();
  if (topicCount < 0) {
    const byTopic = new Map<string, MqsCommittedOffset[]>();
    for (const entry of stored) {
      const list = byTopic.get(entry.topic) ?? [];
      list.push(entry);
      byTopic.set(entry.topic, list);
    }
    writer.int32(byTopic.size);
    for (const [topic, entries] of byTopic) {
      writer.string(topic).int32(entries.length);
      for (const entry of entries) {
        writer.int32(entry.partition).int64(entry.offset).string(entry.metadata);
        if (apiVersion >= 1) writer.int16(0);
      }
    }
    if (apiVersion >= 2) writer.int16(0);
    return frameResponse(correlationId, writer.build());
  }
  writer.int32(topicCount);
  for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
    const topic = reader.string() as string;
    const partitionCount = reader.int32();
    writer.string(topic).int32(partitionCount);
    for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
      const partition = reader.int32();
      const entry = stored.find((item) => item.topic === topic && item.partition === partition);
      writeFetchedOffset(writer, apiVersion, partition, entry);
    }
  }
  if (apiVersion >= 2) writer.int16(0);
  return frameResponse(correlationId, writer.build());
}

function describeGroupsResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  const count = reader.int32();
  const groupIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    groupIds.push(reader.string() as string);
  }
  const writer = new FrameWriter();
  if (apiVersion >= 1) writer.int32(0);
  writer.int32(groupIds.length);
  for (const groupId of groupIds) {
    const described = state.groups.describe(state.tenant, groupId);
    writer
      .int16(described.errorCode)
      .string(described.groupId)
      .string(described.state)
      .string(described.protocolType)
      .string(described.protocol)
      .int32(described.members.length);
    for (const member of described.members) {
      writer
        .string(member.memberId)
        .string(member.clientId)
        .string(member.clientHost)
        .bytes(member.metadata)
        .bytes(member.assignment);
    }
  }
  return frameResponse(correlationId, writer.build());
}

function listGroupsResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
): Buffer {
  const summaries = state.groups.list(state.tenant);
  const writer = new FrameWriter();
  if (apiVersion >= 1) writer.int32(0);
  writer.int16(0).int32(summaries.length);
  for (const summary of summaries) {
    writer.string(summary.groupId).string(summary.protocolType);
  }
  return frameResponse(correlationId, writer.build());
}

async function respondToFrame(state: SessionState, frame: Buffer): Promise<Buffer | null> {
  const header = decodeRequestHeader(frame);
  const { apiKey, apiVersion, correlationId, clientId, body } = header;
  const range = API_VERSION_RANGES.get(apiKey);
  if (range === undefined || apiVersion < range[0] || apiVersion > range[1]) {
    return simpleErrorFrame(correlationId, 35);
  }
  if (apiKey === API_API_VERSIONS) {
    const writer = new FrameWriter().int16(0).int32(API_VERSION_RANGES.size);
    for (const [key, [min, max]] of API_VERSION_RANGES) {
      writer.int16(key).int16(min).int16(max);
    }
    if (apiVersion >= 1) writer.int32(0);
    return frameResponse(correlationId, writer.build());
  }
  if (apiKey === API_SASL_HANDSHAKE) {
    const mechanism = new FrameReader(body).string();
    const supported = mechanism === 'PLAIN';
    const writer = new FrameWriter().int16(supported ? 0 : 33).int32(1).string('PLAIN');
    return frameResponse(correlationId, writer.build());
  }
  if (apiKey === API_SASL_AUTHENTICATE) {
    return authenticate(state, correlationId, body);
  }
  if (state.requireSasl && !state.authenticated) {
    if (apiKey >= API_OFFSET_COMMIT && apiKey <= API_LIST_GROUPS) {
      return groupErrorResponse(apiKey, apiVersion, correlationId, 34, body);
    }
    return errorResponse(state, correlationId, apiKey, apiVersion, 34, body);
  }
  if (apiKey === API_METADATA) return metadataResponse(state, apiVersion, correlationId, body);
  if (apiKey === API_PRODUCE) return produceResponse(state, apiVersion, correlationId, body);
  if (apiKey === API_FETCH) return fetchResponse(state, apiVersion, correlationId, body);
  if (apiKey === API_LIST_OFFSETS) {
    return listOffsetsResponse(state, apiVersion, correlationId, body);
  }
  if (apiKey === API_OFFSET_COMMIT) {
    return offsetCommitResponse(state, apiVersion, correlationId, body);
  }
  if (apiKey === API_OFFSET_FETCH) {
    return offsetFetchResponse(state, apiVersion, correlationId, body);
  }
  if (apiKey === API_FIND_COORDINATOR) {
    return findCoordinatorResponse(state, apiVersion, correlationId, body);
  }
  if (apiKey === API_JOIN_GROUP) {
    return joinGroupResponse(state, apiVersion, correlationId, clientId, body);
  }
  if (apiKey === API_SYNC_GROUP) {
    return syncGroupResponse(state, apiVersion, correlationId, body);
  }
  if (apiKey === API_HEARTBEAT) {
    return heartbeatResponse(state, apiVersion, correlationId, body);
  }
  if (apiKey === API_LEAVE_GROUP) {
    return leaveGroupResponse(state, apiVersion, correlationId, body);
  }
  if (apiKey === API_DESCRIBE_GROUPS) {
    return describeGroupsResponse(state, apiVersion, correlationId, body);
  }
  if (apiKey === API_LIST_GROUPS) return listGroupsResponse(state, apiVersion, correlationId);
  return createTopicsResponse(state, correlationId, body);
}

interface SessionOptions {
  readonly store: MqsStore;
  readonly users: ReadonlyMap<string, MqsKafkaUser>;
  readonly now: () => number;
  readonly host: string;
  readonly tenant: string;
  readonly requireSasl: boolean;
  readonly governance: MqsGovernance | undefined;
  readonly principal: string;
  readonly groups: KafkaGroupCoordinator;
}

function attachSocket(socket: Socket, options: SessionOptions): void {
  const state: SessionState = {
    store: options.store,
    users: options.users,
    now: options.now,
    localHost: options.host,
    localPort: socket.localPort as number,
    clientHost: `${socket.remoteAddress as string}:${socket.remotePort as number}`,
    requireSasl: options.requireSasl,
    governance: options.governance,
    groups: options.groups,
    authenticated: !options.requireSasl,
    tenant: options.tenant,
    principal: options.principal,
  };
  let buffer: Buffer = Buffer.alloc(0);
  const pending: Buffer[] = [];
  let draining = false;
  socket.on('error', () => {});
  const dispatch = (frame: Buffer): void => {
    void respondToFrame(state, frame)
      .then((response) => {
        if (response !== null) socket.write(response);
      })
      .catch(() => {
        socket.destroy();
      });
  };
  const drain = (): void => {
    if (draining) return;
    draining = true;
    try {
      while (pending.length > 0) dispatch(pending.shift() as Buffer);
    } finally {
      draining = false;
    }
  };
  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readInt32BE(0);
      if (length < 8 || length > MAX_KAFKA_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      if (buffer.length < 4 + length) return;
      pending.push(buffer.subarray(4, 4 + length));
      buffer = buffer.subarray(4 + length);
    }
    drain();
  });
}

function bindServer(
  server: NetServer,
  host: string,
  port: number,
): Promise<MqsKafkaTlsBound> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address() as AddressInfo;
      resolve({ host, port: address.port });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server: NetServer | null): Promise<void> {
  if (server === null) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

export function createMqsKafkaListener(
  store: MqsStore,
  options: MqsKafkaListenerOptions,
): MqsKafkaListener {
  const users = new Map(options.users.map((user) => [user.username, user]));
  const now = options.now ?? ((): number => Date.now());
  const sockets = new Set<Socket>();
  let plainServer: NetServer | null = null;
  let tlsServer: NetServer | null = null;
  const groups = createKafkaGroupCoordinator({ now, rebalanceGraceMs: options.rebalanceGraceMs });
  const base = {
    store,
    users,
    host: options.host,
    tenant: options.tenant,
    now,
    governance: options.governance,
    principal: options.principal ?? MQS_DEFAULT_PRINCIPAL,
    groups,
  };
  const attach = (socket: Socket, requireSasl: boolean): void => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
    attachSocket(socket, { ...base, requireSasl });
  };
  return {
    async listen(): Promise<MqsKafkaBound> {
      const plain = createNetServer((socket) => {
        attach(socket, options.requireSasl);
      });
      const boundPlain = await bindServer(plain, options.host, options.port);
      plainServer = plain;
      if (options.tls === null) return boundPlain;
      const tlsConfig = options.tls;
      try {
        const secure = createTlsServer(
          {
            key: tlsConfig.key,
            cert: tlsConfig.cert,
            ca: tlsConfig.ca,
            minVersion: 'TLSv1.3',
            requestCert: true,
            rejectUnauthorized: true,
          },
          (socket) => {
            attach(socket, true);
          },
        );
        tlsServer = secure;
        const boundTls = await bindServer(secure, options.host, tlsConfig.port);
        return { ...boundPlain, tls: boundTls };
      } catch (error) {
        await closeServer(plain);
        plainServer = null;
        tlsServer = null;
        throw error;
      }
    },
    close(): Promise<void> {
      groups.close();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      const closing = [closeServer(plainServer), closeServer(tlsServer)];
      plainServer = null;
      tlsServer = null;
      return Promise.all(closing).then(() => undefined);
    },
  };
}
