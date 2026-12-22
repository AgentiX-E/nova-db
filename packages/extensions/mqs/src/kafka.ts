/**
 * Kafka binary wire listener for the MQS extension.
 *
 * The listener speaks the non-flexible Kafka request/response framing over
 * real TCP and TLS 1.3 sockets: ApiVersions (v0-v2), Metadata (v0-v4),
 * Produce (v0-v7, legacy message sets and magic-2 record batches with gzip
 * and zstd compression), Fetch (v0-v5 with bounded long polling),
 * ListOffsets (v0-v3), CreateTopics (v0) and SASL PLAIN handshake and
 * authentication. Records land in the same shared queue store as the SQS
 * and Pub/Sub faces so a Kafka-produced record is visible to an SQS
 * subscription and vice versa.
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
const API_SASL_HANDSHAKE = 17;
const API_API_VERSIONS = 18;
const API_CREATE_TOPICS = 19;
const API_SASL_AUTHENTICATE = 36;

const API_VERSION_RANGES: ReadonlyMap<number, readonly [number, number]> = new Map([
  [API_PRODUCE, [0, 7]],
  [API_FETCH, [0, 5]],
  [API_LIST_OFFSETS, [0, 3]],
  [API_METADATA, [0, 4]],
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
  readonly body: Buffer;
}

function decodeRequestHeader(frame: Buffer): RequestHeader {
  const reader = new FrameReader(frame);
  const apiKey = reader.int16();
  const apiVersion = reader.int16();
  const correlationId = reader.int32();
  reader.string();
  return { apiKey, apiVersion, correlationId, body: reader.rest() };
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
    writer.int32(entry.errorCode === 0 ? 1 : 0);
    if (entry.errorCode === 0) {
      writer.int16(0).int32(0).int32(0).int32(1).int32(0).int32(1).int32(0);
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
      { name: topic, errorCode },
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
  readonly requireSasl: boolean;
  readonly governance: MqsGovernance | undefined;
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
    for (const name of names) entries.push({ name, errorCode: 0 });
  } else {
    for (let index = 0; index < requestedCount; index += 1) {
      const name = reader.string() as string;
      const resourceId = queueResourceId(MQS_DEFAULT_PROJECT, name);
      if (state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, name) === undefined) {
        entries.push({ name, errorCode: 3 });
      } else if (!isAuthorized(state, 'mqs.queue:describe', MQS_QUEUE_TYPE, resourceId)) {
        entries.push({ name, errorCode: 29 });
      } else {
        entries.push({ name, errorCode: 0 });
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
      if (queue === undefined || partition !== 0) {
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
            });
            if (baseOffset < 0) baseOffset = message.seq - 1;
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
    if (queue === undefined || request.partition !== 0) {
      return { topic: request.topic, partition: request.partition, errorCode: 3, highWatermark: 0, records: [] };
    }
    const highWatermark = queue.nextSeq - 1;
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
    const ordered = [...queue.messages.values()].sort((left, right) => left.seq - right.seq);
    for (const message of ordered) {
      if (records.length >= FETCH_MAX_RECORDS) break;
      const offset = message.seq - 1;
      if (offset < request.fetchOffset) continue;
      const size = Buffer.byteLength(message.body, 'utf8') + 32;
      if (records.length > 0 && used + size > budget) break;
      records.push({ offset, timestampMs: message.sentAtMs, value: message.body });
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
      if (queue === undefined || partition !== 0) {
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
        offset = resolveOffset(queue, timestamp);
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

function resolveOffset(queue: MqsQueueState, timestamp: number): number {
  if (timestamp === -1) return queue.nextSeq - 1;
  if (timestamp === -2) return 0;
  const ordered = [...queue.messages.values()].sort((left, right) => left.seq - right.seq);
  for (const message of ordered) {
    if (message.sentAtMs >= timestamp) return message.seq - 1;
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
  const topics: string[] = [];
  for (let topicIndex = 0; topicIndex < count; topicIndex += 1) {
    topics.push(reader.string() as string);
    reader.int32();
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
  for (const name of topics) {
    let errorCode = 0;
    let message: string | null = null;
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
    } else if (state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, name) === undefined) {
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

async function respondToFrame(state: SessionState, frame: Buffer): Promise<Buffer | null> {
  const header = decodeRequestHeader(frame);
  const { apiKey, apiVersion, correlationId, body } = header;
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
    return errorResponse(state, correlationId, apiKey, apiVersion, 34, body);
  }
  if (apiKey === API_METADATA) return metadataResponse(state, apiVersion, correlationId, body);
  if (apiKey === API_PRODUCE) return produceResponse(state, apiVersion, correlationId, body);
  if (apiKey === API_FETCH) return fetchResponse(state, apiVersion, correlationId, body);
  if (apiKey === API_LIST_OFFSETS) {
    return listOffsetsResponse(state, apiVersion, correlationId, body);
  }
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
}

function attachSocket(socket: Socket, options: SessionOptions): void {
  const state: SessionState = {
    store: options.store,
    users: options.users,
    now: options.now,
    localHost: options.host,
    localPort: socket.localPort as number,
    requireSasl: options.requireSasl,
    governance: options.governance,
    authenticated: !options.requireSasl,
    tenant: options.tenant,
    principal: options.principal,
  };
  let buffer: Buffer = Buffer.alloc(0);
  const pending: Buffer[] = [];
  let draining = false;
  socket.on('error', () => {});
  const drain = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      while (pending.length > 0) {
        const frame = pending.shift()!;
        let response: Buffer | null;
        try {
          response = await respondToFrame(state, frame);
        } catch {
          socket.destroy();
          return;
        }
        if (response !== null && !socket.destroyed) socket.write(response);
      }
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
    void drain();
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
  const base = {
    store,
    users,
    host: options.host,
    tenant: options.tenant,
    now,
    governance: options.governance,
    principal: options.principal ?? MQS_DEFAULT_PRINCIPAL,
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
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      const closing = [closeServer(plainServer), closeServer(tlsServer)];
      plainServer = null;
      tlsServer = null;
      return Promise.all(closing).then(() => undefined);
    },
  };
}
