/**
 * Kafka binary wire listener for the MQS extension.
 *
 * The listener speaks the non-flexible Kafka request/response framing over
 * real TCP and TLS 1.3 sockets: ApiVersions, Metadata, Produce, Fetch,
 * ListOffsets, CreateTopics and SASL PLAIN handshake/authentication. Records
 * land in the same shared queue store as the SQS and Pub/Sub faces so a
 * Kafka-produced record is visible to an SQS subscription and vice versa.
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
  DEFAULT_QUEUE_ATTRIBUTES,
  DEFAULT_SUBSCRIPTION_ID,
  MQS_DEFAULT_PROJECT,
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
  [API_PRODUCE, [0, 2]],
  [API_FETCH, [0, 2]],
  [API_LIST_OFFSETS, [0, 1]],
  [API_METADATA, [0, 1]],
  [API_SASL_HANDSHAKE, [0, 0]],
  [API_API_VERSIONS, [0, 0]],
  [API_CREATE_TOPICS, [0, 0]],
  [API_SASL_AUTHENTICATE, [0, 0]],
]);

const MAX_KAFKA_FRAME_BYTES = 16 * 1024 * 1024;
const FETCH_MAX_RECORDS = 100;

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

interface KafkaRecord {
  readonly offset: number;
  readonly timestampMs: number;
  readonly value: string;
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

  uint32(value: number): this {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(value >>> 0, 0);
    this.#parts.push(buffer);
    return this;
  }

  int64(value: number): this {
    const buffer = Buffer.alloc(8);
    buffer.writeBigInt64BE(BigInt(value), 0);
    this.#parts.push(buffer);
    return this;
  }

  bool(value: boolean): this {
    return this.int8(value ? 1 : 0);
  }

  string(value: string | null): this {
    if (value === null) return this.int16(-1);
    const encoded = Buffer.from(value, 'utf8');
    return this.int16(encoded.length).raw(encoded);
  }

  bytes(value: Buffer | null): this {
    if (value === null) return this.int32(-1);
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

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let checksum = 0xffffffff;
  for (const byte of buffer) {
    checksum = CRC32_TABLE[(checksum ^ byte) & 0xff]! ^ (checksum >>> 8);
  }
  return (checksum ^ 0xffffffff) >>> 0;
}

function encodeRecordSet(records: readonly KafkaRecord[]): Buffer {
  const parts: Buffer[] = [];
  for (const record of records) {
    const body = new FrameWriter()
      .int8(1)
      .int8(0)
      .int64(record.timestampMs)
      .bytes(null)
      .bytes(Buffer.from(record.value, 'utf8'))
      .build();
    parts.push(
      new FrameWriter()
        .int64(record.offset)
        .int32(4 + body.length)
        .uint32(crc32(body))
        .raw(body)
        .build(),
    );
  }
  return Buffer.concat(parts);
}

function decodeRecordSet(buffer: Buffer | null): readonly KafkaRecord[] {
  if (buffer === null) return [];
  const records: KafkaRecord[] = [];
  const reader = new FrameReader(buffer);
  while (reader.rest().length >= 12) {
    const offset = reader.int64();
    const size = reader.int32();
    const message = new FrameReader(reader.take(size));
    message.int32();
    const magic = message.int8();
    if (magic !== 1) throw new Error('unsupported Kafka record magic');
    message.int8();
    const timestampMs = message.int64();
    message.bytes();
    const value = message.bytes();
    records.push({ offset, timestampMs, value: value === null ? '' : value.toString('utf8') });
  }
  return records;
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

function firstTopic(apiKey: number, body: Buffer): string | null {
  const reader = new FrameReader(body);
  if (apiKey === API_PRODUCE) {
    reader.int16();
    reader.int32();
  } else if (apiKey === API_FETCH) {
    reader.int32();
    reader.int32();
    reader.int32();
  } else if (apiKey === API_LIST_OFFSETS) {
    reader.int32();
  }
  const count = reader.int32();
  if (count <= 0) return null;
  return reader.string();
}

function errorResponse(
  correlationId: number,
  apiKey: number,
  apiVersion: number,
  errorCode: number,
  body: Buffer,
): Buffer {
  const topic = firstTopic(apiKey, body) ?? '';
  const writer = new FrameWriter();
  if (apiKey === API_METADATA) {
    writer.int32(0);
    if (apiVersion >= 1) writer.int32(0);
    writer.int32(1).int16(errorCode).string(topic).bool(false).int32(0);
  } else if (apiKey === API_PRODUCE) {
    writer.int32(1).string(topic).int32(1).int32(0).int16(errorCode).int64(-1);
    if (apiVersion >= 2) writer.int64(-1);
    if (apiVersion >= 1) writer.int32(0);
  } else if (apiKey === API_FETCH) {
    if (apiVersion >= 1) writer.int32(0);
    writer
      .int32(1)
      .string(topic)
      .int32(1)
      .int32(0)
      .int16(errorCode)
      .int64(0)
      .bytes(Buffer.alloc(0));
  } else if (apiKey === API_LIST_OFFSETS) {
    if (apiVersion >= 1) writer.int32(0);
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

interface MetadataTopicEntry {
  readonly name: string;
  readonly errorCode: number;
}

function metadataResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  const requestedCount = reader.int32();
  const entries: MetadataTopicEntry[] = [];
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
  const writer = new FrameWriter()
    .int32(1)
    .int32(0)
    .string(state.localHost)
    .int32(state.localPort);
  if (apiVersion >= 1) writer.int32(0);
  writer.int32(entries.length);
  for (const entry of entries) {
    writer
      .int16(entry.errorCode)
      .string(entry.name)
      .bool(false)
      .int32(entry.errorCode === 0 ? 1 : 0);
    if (entry.errorCode === 0) {
      writer.int16(0).int32(0).int32(0).int32(1).int32(0).int32(1).int32(0);
    }
  }
  return frameResponse(correlationId, writer.build());
}

function produceResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  reader.int16();
  reader.int32();
  const topicCount = reader.int32();
  const writer = new FrameWriter().int32(topicCount);
  for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
    const topic = reader.string() as string;
    const partitionCount = reader.int32();
    writer.string(topic).int32(partitionCount);
    const queue = state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, topic);
    for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
      const partition = reader.int32();
      const recordSet = reader.bytes();
      if (queue === undefined || partition !== 0) {
        writer.int32(partition).int16(3).int64(-1);
        if (apiVersion >= 2) writer.int64(-1);
        continue;
      }
      const allowed = isAuthorized(
        state,
        'mqs.queue:send',
        MQS_QUEUE_TYPE,
        queueResourceId(MQS_DEFAULT_PROJECT, topic),
      );
      if (!allowed) {
        writer.int32(partition).int16(29).int64(-1);
        if (apiVersion >= 2) writer.int64(-1);
        continue;
      }
      const records = decodeRecordSet(recordSet);
      let baseOffset = -1;
      for (const record of records) {
        const message = state.store.append(queue, {
          body: record.value,
          sentAtMs: record.timestampMs > 0 ? record.timestampMs : state.now(),
        });
        if (baseOffset < 0) baseOffset = message.seq - 1;
      }
      if (records.length > 0) state.store.save();
      writer.int32(partition).int16(0).int64(baseOffset);
      if (apiVersion >= 2) writer.int64(-1);
    }
  }
  if (apiVersion >= 1) writer.int32(0);
  return frameResponse(correlationId, writer.build());
}

function fetchResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  reader.int32();
  reader.int32();
  reader.int32();
  const topicCount = reader.int32();
  const writer = new FrameWriter();
  if (apiVersion >= 1) writer.int32(0);
  writer.int32(topicCount);
  for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
    const topic = reader.string() as string;
    const partitionCount = reader.int32();
    writer.string(topic).int32(partitionCount);
    const queue = state.store.queue(state.tenant, MQS_DEFAULT_PROJECT, topic);
    for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
      const partition = reader.int32();
      const fetchOffset = reader.int64();
      reader.int32();
      if (queue === undefined || partition !== 0) {
        writer.int32(partition).int16(3).int64(0).bytes(Buffer.alloc(0));
        continue;
      }
      const allowed = isAuthorized(
        state,
        'mqs.subscription:receive',
        MQS_SUBSCRIPTION_TYPE,
        subscriptionResourceId(MQS_DEFAULT_PROJECT, topic, DEFAULT_SUBSCRIPTION_ID),
      );
      if (!allowed) {
        writer.int32(partition).int16(29).int64(0).bytes(Buffer.alloc(0));
        continue;
      }
      const records: KafkaRecord[] = [...queue.messages.values()]
        .sort((left, right) => left.seq - right.seq)
        .filter((message) => message.seq - 1 >= fetchOffset)
        .slice(0, FETCH_MAX_RECORDS)
        .map((message) => ({
          offset: message.seq - 1,
          timestampMs: message.sentAtMs,
          value: message.body,
        }));
      writer
        .int32(partition)
        .int16(0)
        .int64(queue.nextSeq - 1)
        .bytes(encodeRecordSet(records));
    }
  }
  return frameResponse(correlationId, writer.build());
}

function listOffsetsResponse(
  state: SessionState,
  apiVersion: number,
  correlationId: number,
  body: Buffer,
): Buffer {
  const reader = new FrameReader(body);
  reader.int32();
  const topicCount = reader.int32();
  const writer = new FrameWriter();
  if (apiVersion >= 1) writer.int32(0);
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
        offset = timestamp === -1 ? queue.nextSeq - 1 : 0;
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

function respondToFrame(state: SessionState, frame: Buffer): Buffer {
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
    return errorResponse(correlationId, apiKey, apiVersion, 34, body);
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
  socket.on('error', () => {});
  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readInt32BE(0);
      if (length < 8 || length > MAX_KAFKA_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      if (buffer.length < 4 + length) return;
      const frame = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      let response: Buffer;
      try {
        response = respondToFrame(state, frame);
      } catch {
        socket.destroy();
        return;
      }
      socket.write(response);
    }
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
