import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, connect, type Server, type Socket } from 'node:net';
import {
  createMqsGovernance,
  createMqsKafkaListener,
  createMqsPlane,
  createMqsStore,
  type MqsKafkaListener,
  type MqsKafkaListenerOptions,
  type MqsKafkaUser,
  type MqsStore,
} from '../src/index.ts';
import { crc32c, encodeKafkaRecordBatch } from '../src/kafka-records.ts';
import { testAuthzPrimitives } from './authz-harness.ts';

class TestWriter {
  readonly #parts: Buffer[] = [];

  i8(value: number): this {
    const buffer = Buffer.alloc(1);
    buffer.writeInt8(value, 0);
    this.#parts.push(buffer);
    return this;
  }

  i16(value: number): this {
    const buffer = Buffer.alloc(2);
    buffer.writeInt16BE(value, 0);
    this.#parts.push(buffer);
    return this;
  }

  i32(value: number): this {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32BE(value, 0);
    this.#parts.push(buffer);
    return this;
  }

  u32(value: number): this {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(value >>> 0, 0);
    this.#parts.push(buffer);
    return this;
  }

  i64(value: number): this {
    const buffer = Buffer.alloc(8);
    buffer.writeBigInt64BE(BigInt(value), 0);
    this.#parts.push(buffer);
    return this;
  }

  str(value: string | null): this {
    if (value === null) return this.i16(-1);
    const encoded = Buffer.from(value, 'utf8');
    return this.i16(encoded.length).raw(encoded);
  }

  bytes(value: Buffer | null): this {
    if (value === null) return this.i32(-1);
    return this.i32(value.length).raw(value);
  }

  raw(value: Buffer): this {
    this.#parts.push(value);
    return this;
  }

  build(): Buffer {
    return Buffer.concat(this.#parts);
  }
}

class TestReader {
  readonly #buffer: Buffer;
  #offset = 0;

  constructor(buffer: Buffer) {
    this.#buffer = buffer;
  }

  i8(): number {
    const value = this.#buffer.readInt8(this.#offset);
    this.#offset += 1;
    return value;
  }

  i16(): number {
    const value = this.#buffer.readInt16BE(this.#offset);
    this.#offset += 2;
    return value;
  }

  i32(): number {
    const value = this.#buffer.readInt32BE(this.#offset);
    this.#offset += 4;
    return value;
  }

  i64(): number {
    const value = this.#buffer.readBigInt64BE(this.#offset);
    this.#offset += 8;
    return Number(value);
  }

  bool(): boolean {
    return this.i8() !== 0;
  }

  str(): string | null {
    const length = this.i16();
    if (length < 0) return null;
    const value = this.#buffer.subarray(this.#offset, this.#offset + length).toString('utf8');
    this.#offset += length;
    return value;
  }

  bytes(): Buffer | null {
    const length = this.i32();
    if (length < 0) return null;
    const value = this.#buffer.subarray(this.#offset, this.#offset + length);
    this.#offset += length;
    return value;
  }
}

const CRC_TABLE = (() => {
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
    checksum = CRC_TABLE[(checksum ^ byte) & 0xff]! ^ (checksum >>> 8);
  }
  return (checksum ^ 0xffffffff) >>> 0;
}

interface TestRecord {
  readonly value: string | Buffer | null;
  readonly timestamp: number;
  readonly magic?: number;
}

function encodeRecords(records: readonly TestRecord[]): Buffer {
  const parts: Buffer[] = [];
  for (const record of records) {
    const value =
      typeof record.value === 'string'
        ? Buffer.from(record.value, 'utf8')
        : record.value;
    const body = new TestWriter()
      .i8(record.magic ?? 1)
      .i8(0)
      .i64(record.timestamp)
      .bytes(null)
      .bytes(value)
      .build();
    parts.push(
      new TestWriter()
        .i64(0)
        .i32(body.length + 4)
        .u32(crc32(body))
        .raw(body)
        .build(),
    );
  }
  return Buffer.concat(parts);
}

interface DecodedRecord {
  readonly offset: number;
  readonly timestamp: number;
  readonly value: string;
}

function readVarint(buffer: Buffer, state: { offset: number }): number {
  let result = 0;
  let shift = 0;
  for (;;) {
    const byte = buffer[state.offset]!;
    state.offset += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return (result >>> 1) ^ -(result & 1);
}

function readVarlong(buffer: Buffer, state: { offset: number }): number {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    const byte = buffer[state.offset]!;
    state.offset += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7n;
  }
  return Number((result >> 1n) ^ -(result & 1n));
}

function decodeRecordBatchEntries(batch: Buffer): DecodedRecord[] {
  const records: DecodedRecord[] = [];
  const baseOffset = Number(batch.readBigInt64BE(0));
  const firstTimestamp = Number(batch.readBigInt64BE(27));
  const count = batch.readInt32BE(57);
  const state = { offset: 61 };
  for (let index = 0; index < count; index += 1) {
    const length = readVarint(batch, state);
    const bodyStart = state.offset;
    state.offset = bodyStart + length;
    const body = { offset: bodyStart };
    body.offset += 1;
    const timestampDelta = readVarlong(batch, body);
    const offsetDelta = readVarint(batch, body);
    const keyLength = readVarint(batch, body);
    if (keyLength > 0) body.offset += keyLength;
    const valueLength = readVarint(batch, body);
    const value =
      valueLength < 0
        ? ''
        : batch.subarray(body.offset, body.offset + valueLength).toString('utf8');
    records.push({
      offset: baseOffset + offsetDelta,
      timestamp: firstTimestamp + timestampDelta,
      value,
    });
  }
  return records;
}

function decodeRecords(buffer: Buffer): DecodedRecord[] {
  const records: DecodedRecord[] = [];
  let position = 0;
  while (position + 12 <= buffer.length) {
    const size = buffer.readInt32BE(position + 8);
    if (buffer[position + 16] === 2) {
      records.push(...decodeRecordBatchEntries(buffer.subarray(position, position + 12 + size)));
      position += 12 + size;
      continue;
    }
    const offset = Number(buffer.readBigInt64BE(position));
    const message = buffer.subarray(position + 12, position + 12 + size);
    position += 12 + size;
    const reader = new TestReader(message);
    reader.i32();
    assert.equal(reader.i8(), 1);
    reader.i8();
    const timestamp = reader.i64();
    reader.bytes();
    const value = reader.bytes();
    records.push({ offset, timestamp, value: value === null ? '' : value.toString('utf8') });
  }
  return records;
}

class TestClient {
  readonly #socket: Socket;
  #buffer: Buffer = Buffer.alloc(0);
  #sequence = 0;
  readonly #pending = new Map<number, (reader: TestReader) => void>();

  constructor(socket: Socket) {
    this.#socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      while (this.#buffer.length >= 4) {
        const length = this.#buffer.readInt32BE(0);
        if (this.#buffer.length < 4 + length) return;
        const frame = this.#buffer.subarray(4, 4 + length);
        this.#buffer = this.#buffer.subarray(4 + length);
        const reader = new TestReader(frame);
        const correlationId = reader.i32();
        const waiters = this.#pending.get(correlationId);
        if (waiters !== undefined) {
          this.#pending.delete(correlationId);
          waiters(reader);
        }
      }
    });
  }

  request(
    apiKey: number,
    version: number,
    body: Buffer,
    clientId: string | null = 'mqs-kafka-test',
  ): Promise<TestReader> {
    const correlationId = (this.#sequence += 1);
    const payload = new TestWriter()
      .i16(apiKey)
      .i16(version)
      .i32(correlationId)
      .str(clientId)
      .raw(body)
      .build();
    const frame = new TestWriter().i32(payload.length).raw(payload).build();
    return new Promise((resolve) => {
      this.#pending.set(correlationId, resolve);
      this.#socket.write(frame);
    });
  }

  sendRaw(data: Buffer): void {
    this.#socket.write(data);
  }

  close(): void {
    this.#socket.destroy();
  }
}

function connectPlain(port: number): Promise<{ client: TestClient; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port }, () => {
      resolve({ client: new TestClient(socket), socket });
    });
    socket.once('error', reject);
  });
}

function rawConnect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port }, () => {
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

function rawFrame(
  apiKey: number,
  version: number,
  correlationId: number,
  body: Buffer,
  clientId: string | null = 'raw',
): Buffer {
  const payload = new TestWriter()
    .i16(apiKey)
    .i16(version)
    .i32(correlationId)
    .str(clientId)
    .raw(body)
    .build();
  return new TestWriter().i32(payload.length).raw(payload).build();
}

function collectFrames(socket: Socket, expected: number): Promise<TestReader[]> {
  return new Promise((resolve, reject) => {
    let buffer: Buffer = Buffer.alloc(0);
    const frames: TestReader[] = [];
    const timer = setTimeout(() => {
      reject(new Error('timed out waiting for frames'));
    }, 2000);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readInt32BE(0);
        if (buffer.length < 4 + length) return;
        frames.push(new TestReader(buffer.subarray(4, 4 + length)));
        buffer = buffer.subarray(4 + length);
        if (frames.length === expected) {
          clearTimeout(timer);
          resolve(frames);
        }
      }
    });
  });
}

function metadataBody(topics: readonly string[] | null): Buffer {
  const writer = new TestWriter().i32(topics === null ? -1 : topics.length);
  for (const topic of topics ?? []) writer.str(topic);
  return writer.build();
}

function createTopicsBody(
  topics: readonly { name: string; partitions?: number; assignment?: boolean; config?: boolean }[],
): Buffer {
  const writer = new TestWriter().i32(topics.length);
  for (const topic of topics) {
    writer.str(topic.name).i32(topic.partitions ?? 1).i16(1);
    if (topic.assignment === true) {
      writer.i32(1).i32(0).i32(1).i32(0);
    } else {
      writer.i32(0);
    }
    if (topic.config === true) {
      writer.i32(1).str('retention.ms').str('600000');
    } else {
      writer.i32(0);
    }
  }
  writer.i32(5000);
  return writer.build();
}

function produceBody(
  entries: readonly { topic: string; partition: number; records: Buffer | null }[],
): Buffer {
  const writer = new TestWriter().i16(1).i32(5000).i32(entries.length);
  for (const entry of entries) {
    writer.str(entry.topic).i32(1).i32(entry.partition).bytes(entry.records);
  }
  return writer.build();
}

function fetchBody(
  entries: readonly { topic: string; partition: number; offset: number }[],
): Buffer {
  const writer = new TestWriter().i32(-1).i32(100).i32(0).i32(entries.length);
  for (const entry of entries) {
    writer.str(entry.topic).i32(1).i32(entry.partition).i64(entry.offset).i32(1048576);
  }
  return writer.build();
}

function listOffsetsBody(
  entries: readonly { topic: string; partition: number; timestamp: number }[],
  withMaxOffsets: boolean,
): Buffer {
  const writer = new TestWriter().i32(-1).i32(entries.length);
  for (const entry of entries) {
    writer.str(entry.topic).i32(1).i32(entry.partition).i64(entry.timestamp);
    if (withMaxOffsets) writer.i32(1);
  }
  return writer.build();
}

interface ParsedProduce {
  readonly topic: string;
  readonly partition: number;
  readonly errorCode: number;
  readonly baseOffset: number;
  readonly logAppendTime: number | null;
  readonly logStartOffset: number | null;
}

function parseProduce(
  reader: TestReader,
  version: number,
): { entries: ParsedProduce[]; throttle: number | null } {
  const count = reader.i32();
  const entries: ParsedProduce[] = [];
  for (let topicIndex = 0; topicIndex < count; topicIndex += 1) {
    const topic = reader.str()!;
    const partitions = reader.i32();
    for (let partitionIndex = 0; partitionIndex < partitions; partitionIndex += 1) {
      const partition = reader.i32();
      const errorCode = reader.i16();
      const baseOffset = reader.i64();
      const logAppendTime = version >= 2 ? reader.i64() : null;
      const logStartOffset = version >= 5 ? reader.i64() : null;
      entries.push({ topic, partition, errorCode, baseOffset, logAppendTime, logStartOffset });
    }
  }
  const throttle = version >= 1 ? reader.i32() : null;
  return { entries, throttle };
}

interface ParsedFetch {
  readonly topic: string;
  readonly partition: number;
  readonly errorCode: number;
  readonly highWatermark: number;
  readonly records: DecodedRecord[];
}

function parseFetch(
  reader: TestReader,
  version: number,
): { entries: ParsedFetch[]; throttle: number | null } {
  const throttle = version >= 1 ? reader.i32() : null;
  const count = reader.i32();
  const entries: ParsedFetch[] = [];
  for (let topicIndex = 0; topicIndex < count; topicIndex += 1) {
    const topic = reader.str()!;
    const partitions = reader.i32();
    for (let partitionIndex = 0; partitionIndex < partitions; partitionIndex += 1) {
      const partition = reader.i32();
      const errorCode = reader.i16();
      const highWatermark = reader.i64();
      const lastStable = version >= 4 ? reader.i64() : null;
      const logStartOffset = version >= 5 ? reader.i64() : null;
      const aborted = version >= 4 ? reader.i32() : null;
      const recordSet = reader.bytes() ?? Buffer.alloc(0);
      void lastStable;
      void logStartOffset;
      void aborted;
      entries.push({ topic, partition, errorCode, highWatermark, records: decodeRecords(recordSet) });
    }
  }
  return { entries, throttle };
}

interface ParsedMetadataTopic {
  readonly errorCode: number;
  readonly name: string;
  readonly isInternal: boolean;
  readonly partitions: readonly {
    readonly errorCode: number;
    readonly partition: number;
    readonly leader: number;
    readonly replicas: readonly number[];
    readonly isr: readonly number[];
  }[];
}

function parseMetadata(
  reader: TestReader,
  version: number,
): {
  throttle: number | null;
  brokers: readonly { nodeId: number; host: string; port: number; rack: string | null }[];
  clusterId: string | null;
  controllerId: number | null;
  topics: readonly ParsedMetadataTopic[];
} {
  const throttle = version >= 3 ? reader.i32() : null;
  const brokerCount = reader.i32();
  const brokers: { nodeId: number; host: string; port: number; rack: string | null }[] = [];
  for (let index = 0; index < brokerCount; index += 1) {
    const nodeId = reader.i32();
    const host = reader.str()!;
    const port = reader.i32();
    const rack = version >= 1 ? reader.str() : null;
    brokers.push({ nodeId, host, port, rack });
  }
  const clusterId = version >= 2 ? reader.str() : null;
  const controllerId = version >= 1 ? reader.i32() : null;
  const topicCount = reader.i32();
  const topics: ParsedMetadataTopic[] = [];
  for (let topicIndex = 0; topicIndex < topicCount; topicIndex += 1) {
    const errorCode = reader.i16();
    const name = reader.str()!;
    const isInternal = version >= 1 ? reader.bool() : false;
    const partitionCount = reader.i32();
    const partitions: ParsedMetadataTopic['partitions'][number][] = [];
    for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
      const partitionError = reader.i16();
      const partition = reader.i32();
      const leader = reader.i32();
      const replicaCount = reader.i32();
      const replicas: number[] = [];
      for (let index = 0; index < replicaCount; index += 1) replicas.push(reader.i32());
      const isrCount = reader.i32();
      const isr: number[] = [];
      for (let index = 0; index < isrCount; index += 1) isr.push(reader.i32());
      partitions.push({ errorCode: partitionError, partition, leader, replicas, isr });
    }
    topics.push({ errorCode, name, isInternal, partitions });
  }
  return { throttle, brokers, clusterId, controllerId, topics };
}

interface ParsedListOffsets {
  readonly topic: string;
  readonly partition: number;
  readonly errorCode: number;
  readonly offset: number;
}

function parseListOffsets(
  reader: TestReader,
  version: number,
): { entries: ParsedListOffsets[]; throttle: number | null } {
  const throttle = version >= 2 ? reader.i32() : null;
  const count = reader.i32();
  const entries: ParsedListOffsets[] = [];
  for (let topicIndex = 0; topicIndex < count; topicIndex += 1) {
    const topic = reader.str()!;
    const partitions = reader.i32();
    for (let partitionIndex = 0; partitionIndex < partitions; partitionIndex += 1) {
      const partition = reader.i32();
      const errorCode = reader.i16();
      let offset = -1;
      if (version >= 1) {
        reader.i64();
        offset = reader.i64();
      } else {
        const offsets = reader.i32();
        for (let index = 0; index < offsets; index += 1) offset = reader.i64();
      }
      entries.push({ topic, partition, errorCode, offset });
    }
  }
  return { entries, throttle };
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function startPlain(
  options: Partial<MqsKafkaListenerOptions> & { store?: MqsStore } = {},
): Promise<{ listener: MqsKafkaListener; port: number; store: MqsStore }> {
  const store = options.store ?? createMqsStore();
  const listener = createMqsKafkaListener(store, {
    host: '127.0.0.1',
    port: 0,
    tenant: 'acme',
    requireSasl: false,
    users: [],
    tls: null,
    ...options,
  });
  return listener.listen().then((bound) => ({ listener, port: bound.port, store }));
}

function waitClosed(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error('socket did not close'));
    }, 2000);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test('kafka wire advertises APIs, enforces version gates and guards framing', async () => {
  const { listener, port } = await startPlain({ now: () => 10_000 });
  try {
    const { client, socket } = await connectPlain(port);
    const versions = await client.request(18, 0, Buffer.alloc(0), null);
    assert.equal(versions.i16(), 0);
    const count = versions.i32();
    assert.equal(count, 17);
    const advertised = new Map<number, { min: number; max: number }>();
    for (let index = 0; index < count; index += 1) {
      const apiKey = versions.i16();
      advertised.set(apiKey, { min: versions.i16(), max: versions.i16() });
    }
    assert.deepEqual(advertised.get(0), { min: 0, max: 7 });
    assert.deepEqual(advertised.get(1), { min: 0, max: 5 });
    assert.deepEqual(advertised.get(2), { min: 0, max: 3 });
    assert.deepEqual(advertised.get(3), { min: 0, max: 4 });
    assert.deepEqual(advertised.get(18), { min: 0, max: 2 });
    assert.deepEqual(advertised.get(36), { min: 0, max: 0 });

    const versionsV2 = await client.request(18, 2, Buffer.alloc(0));
    assert.equal(versionsV2.i16(), 0);
    assert.equal(versionsV2.i32(), 17);
    for (let index = 0; index < 17; index += 1) {
      versionsV2.i16();
      versionsV2.i16();
      versionsV2.i16();
    }
    assert.equal(versionsV2.i32(), 0);

    const unknownApi = await client.request(99, 0, Buffer.alloc(0));
    assert.equal(unknownApi.i16(), 35);
    const futureVersion = await client.request(0, 8, produceBody([]));
    assert.equal(futureVersion.i16(), 35);
    const negativeVersion = await client.request(18, -1, Buffer.alloc(0));
    assert.equal(negativeVersion.i16(), 35);
    client.close();
    await waitClosed(socket);
  } finally {
    await listener.close();
  }

  const second = await startPlain();
  try {
    const pipelined = await rawConnect(second.port);
    const expected = collectFrames(pipelined, 2);
    pipelined.write(
      Buffer.concat([
        rawFrame(18, 0, 201, Buffer.alloc(0)),
        rawFrame(17, 0, 202, new TestWriter().str('PLAIN').build()),
      ]),
    );
    const pipelinedFrames = await expected;
    assert.equal(pipelinedFrames[0]!.i32(), 201);
    assert.equal(pipelinedFrames[0]!.i16(), 0);
    assert.equal(pipelinedFrames[1]!.i32(), 202);
    assert.equal(pipelinedFrames[1]!.i16(), 0);
    pipelined.destroy();
    await waitClosed(pipelined);

    const fragmented = await rawConnect(second.port);
    const frame = rawFrame(18, 0, 203, Buffer.alloc(0));
    const fragmentedResponse = collectFrames(fragmented, 1);
    fragmented.write(frame.subarray(0, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
    fragmented.write(frame.subarray(5));
    const fragmentedFrames = await fragmentedResponse;
    assert.equal(fragmentedFrames[0]!.i32(), 203);
    assert.equal(fragmentedFrames[0]!.i16(), 0);
    fragmented.destroy();
    await waitClosed(fragmented);

    const shortSocket = await rawConnect(second.port);
    shortSocket.write(new TestWriter().i32(4).i32(0).build());
    await waitClosed(shortSocket);

    const hugeSocket = await rawConnect(second.port);
    hugeSocket.write(new TestWriter().i32(16 * 1024 * 1024 + 1).build());
    await waitClosed(hugeSocket);

    const headerOnly = new TestWriter().i16(3).i16(1).i32(1).str('c').build();
    const malformed = await rawConnect(second.port);
    malformed.write(new TestWriter().i32(headerOnly.length).raw(headerOnly).build());
    await waitClosed(malformed);

    const reset = await rawConnect(second.port);
    reset.resetAndDestroy();
    await waitClosed(reset);
    const afterReset = await connectPlain(second.port);
    const healthy = await afterReset.client.request(18, 0, Buffer.alloc(0));
    assert.equal(healthy.i16(), 0);
    afterReset.client.close();
    await waitClosed(afterReset.socket);
  } finally {
    await second.listener.close();
  }
});

test('kafka metadata, topics, produce, fetch, offsets and SASL share the MQS store', async () => {
  let clock = 5000;
  const store = createMqsStore({ now: () => clock });
  const users: MqsKafkaUser[] = [
    { username: 'producer', tenant: 'acme', passwordSha256: sha256('mqs-secret') },
  ];
  const { listener, port } = await startPlain({ store, users, now: () => clock });
  try {
    const { client, socket } = await connectPlain(port);

    const emptyMeta = parseMetadata(
      await client.request(3, 1, metadataBody(['ghost'])),
      1,
    );
    assert.equal(emptyMeta.brokers.length, 1);
    assert.equal(emptyMeta.brokers[0]!.port, port);
    assert.equal(emptyMeta.controllerId, 0);
    assert.equal(emptyMeta.topics[0]!.errorCode, 3);
    assert.equal(emptyMeta.topics[0]!.partitions.length, 0);

    const zeroMeta = parseMetadata(await client.request(3, 0, metadataBody([])), 0);
    assert.equal(zeroMeta.controllerId, null);
    assert.equal(zeroMeta.topics.length, 0);

    const created = await client.request(
      19,
      0,
      createTopicsBody([
        { name: 'orders', assignment: true, config: true },
        { name: 'bad name!' },
        { name: 'events.fifo' },
      ]),
    );
    assert.equal(created.i32(), 3);
    assert.deepEqual(
      { topic: created.str(), error: created.i16(), message: created.str() },
      { topic: 'orders', error: 0, message: null },
    );
    assert.deepEqual(
      { topic: created.str(), error: created.i16(), message: created.str() },
      { topic: 'bad name!', error: 42, message: 'invalid topic name' },
    );
    assert.deepEqual(
      { topic: created.str(), error: created.i16(), message: created.str() },
      { topic: 'events.fifo', error: 0, message: null },
    );
    assert.ok(store.queue('acme', 'default', 'orders') !== undefined);
    assert.equal(store.queue('acme', 'default', 'events.fifo')?.fifo, true);

    const again = await client.request(19, 0, createTopicsBody([{ name: 'orders' }]));
    assert.equal(again.i32(), 1);
    assert.equal(again.str(), 'orders');
    assert.equal(again.i16(), 0);
    assert.equal(again.str(), null);

    const allMeta = parseMetadata(await client.request(3, 1, metadataBody(null)), 1);
    assert.deepEqual(
      allMeta.topics.map((topic) => topic.name),
      ['events.fifo', 'orders'],
    );
    assert.equal(allMeta.topics[1]!.partitions[0]!.leader, 0);
    assert.deepEqual(allMeta.topics[1]!.partitions[0]!.replicas, [0]);
    assert.deepEqual(allMeta.topics[1]!.partitions[0]!.isr, [0]);

    const mixedMeta = parseMetadata(
      await client.request(3, 1, metadataBody(['orders', 'missing'])),
      1,
    );
    assert.equal(mixedMeta.topics[0]!.errorCode, 0);
    assert.equal(mixedMeta.topics[0]!.partitions.length, 1);
    assert.equal(mixedMeta.topics[1]!.errorCode, 3);

    const produced = parseProduce(
      await client.request(
        0,
        2,
        produceBody([
          {
            topic: 'orders',
            partition: 0,
            records: encodeRecords([
              { value: 'first', timestamp: 0 },
              { value: 'second', timestamp: 1234 },
            ]),
          },
        ]),
      ),
      2,
    );
    assert.deepEqual(produced.entries, [
      {
        topic: 'orders',
        partition: 0,
        errorCode: 0,
        baseOffset: 0,
        logAppendTime: -1,
        logStartOffset: null,
      },
    ]);
    assert.equal(produced.throttle, 0);
    const messages = [...store.queue('acme', 'default', 'orders')!.messages.values()];
    assert.deepEqual(
      messages.map((message) => [message.body, message.sentAtMs]),
      [
        ['first', 5000],
        ['second', 1234],
      ],
    );

    const wrongPartition = parseProduce(
      await client.request(
        0,
        2,
        produceBody([
          { topic: 'orders', partition: 1, records: encodeRecords([{ value: 'x', timestamp: 1 }]) },
        ]),
      ),
      2,
    );
    assert.equal(wrongPartition.entries[0]!.errorCode, 3);
    assert.equal(wrongPartition.entries[0]!.baseOffset, -1);

    const missingV0 = parseProduce(
      await client.request(
        0,
        0,
        produceBody([{ topic: 'missing', partition: 0, records: Buffer.alloc(0) }]),
      ),
      0,
    );
    assert.equal(missingV0.throttle, null);
    assert.equal(missingV0.entries[0]!.logAppendTime, null);
    assert.equal(missingV0.entries[0]!.errorCode, 3);

    const nullSetV1 = parseProduce(
      await client.request(
        0,
        1,
        produceBody([{ topic: 'orders', partition: 0, records: null }]),
      ),
      1,
    );
    assert.equal(nullSetV1.throttle, 0);
    assert.equal(nullSetV1.entries[0]!.errorCode, 0);
    assert.equal(nullSetV1.entries[0]!.baseOffset, -1);

    const nullValue = parseProduce(
      await client.request(
        0,
        2,
        produceBody([
          { topic: 'orders', partition: 0, records: encodeRecords([{ value: null, timestamp: 77 }]) },
        ]),
      ),
      2,
    );
    assert.equal(nullValue.entries[0]!.baseOffset, 2);
    assert.equal(
      [...store.queue('acme', 'default', 'orders')!.messages.values()][2]!.body,
      '',
    );

    const fifoProduce = parseProduce(
      await client.request(
        0,
        2,
        produceBody([
          { topic: 'events.fifo', partition: 0, records: encodeRecords([{ value: 'evt', timestamp: 1 }]) },
        ]),
      ),
      2,
    );
    assert.equal(fifoProduce.entries[0]!.errorCode, 0);
    assert.equal(
      [...store.queue('acme', 'default', 'events.fifo')!.messages.values()][0]!.sequenceNumber,
      '00000000000000000001',
    );

    const fetchedV2 = parseFetch(
      await client.request(1, 2, fetchBody([{ topic: 'orders', partition: 0, offset: 0 }])),
      2,
    );
    assert.equal(fetchedV2.throttle, 0);
    assert.deepEqual(
      fetchedV2.entries[0]!.records.map((record) => record.value),
      ['first', 'second', ''],
    );
    assert.deepEqual(
      fetchedV2.entries[0]!.records.map((record) => record.offset),
      [0, 1, 2],
    );
    assert.equal(fetchedV2.entries[0]!.highWatermark, 3);

    const fetchedV0 = parseFetch(
      await client.request(1, 0, fetchBody([{ topic: 'orders', partition: 0, offset: 2 }])),
      0,
    );
    assert.equal(fetchedV0.throttle, null);
    assert.deepEqual(
      fetchedV0.entries[0]!.records.map((record) => record.value),
      [''],
    );

    const fetchedTail = parseFetch(
      await client.request(1, 1, fetchBody([{ topic: 'orders', partition: 0, offset: 99 }])),
      1,
    );
    assert.equal(fetchedTail.entries[0]!.errorCode, 1);
    assert.deepEqual(fetchedTail.entries[0]!.records, []);

    const fetchedEdge = parseFetch(
      await client.request(1, 2, fetchBody([{ topic: 'orders', partition: 0, offset: 3 }])),
      2,
    );
    assert.equal(fetchedEdge.entries[0]!.errorCode, 0);
    assert.deepEqual(fetchedEdge.entries[0]!.records, []);
    const fetchedNegative = parseFetch(
      await client.request(1, 2, fetchBody([{ topic: 'orders', partition: 0, offset: -1 }])),
      2,
    );
    assert.equal(fetchedNegative.entries[0]!.errorCode, 1);

    const fetchedUnknown = parseFetch(
      await client.request(1, 0, fetchBody([{ topic: 'missing', partition: 0, offset: 0 }])),
      0,
    );
    assert.equal(fetchedUnknown.entries[0]!.errorCode, 3);
    const fetchedPartition = parseFetch(
      await client.request(1, 1, fetchBody([{ topic: 'orders', partition: 2, offset: 0 }])),
      1,
    );
    assert.equal(fetchedPartition.entries[0]!.errorCode, 3);

    const offsetsV1 = parseListOffsets(
      await client.request(
        2,
        1,
        listOffsetsBody(
          [
            { topic: 'orders', partition: 0, timestamp: -1 },
            { topic: 'missing', partition: 0, timestamp: -1 },
            { topic: 'orders', partition: 1, timestamp: -1 },
          ],
          false,
        ),
      ),
      1,
    );
    assert.deepEqual(
      offsetsV1.entries.map((entry) => [entry.topic, entry.partition, entry.errorCode, entry.offset]),
      [
        ['orders', 0, 0, 3],
        ['missing', 0, 3, -1],
        ['orders', 1, 3, -1],
      ],
    );
    const offsetsEarly = parseListOffsets(
      await client.request(2, 1, listOffsetsBody([{ topic: 'orders', partition: 0, timestamp: 10 }], false)),
      1,
    );
    assert.equal(offsetsEarly.entries[0]!.offset, 0);
    const offsetsAfter = parseListOffsets(
      await client.request(
        2,
        1,
        listOffsetsBody(
          [
            { topic: 'orders', partition: 0, timestamp: 6000 },
            { topic: 'orders', partition: 0, timestamp: -2 },
          ],
          false,
        ),
      ),
      1,
    );
    assert.deepEqual(
      offsetsAfter.entries.map((entry) => entry.offset),
      [-1, 0],
    );
    const offsetsV0 = parseListOffsets(
      await client.request(
        2,
        0,
        listOffsetsBody(
          [
            { topic: 'orders', partition: 0, timestamp: -1 },
            { topic: 'missing', partition: 0, timestamp: -1 },
          ],
          true,
        ),
      ),
      0,
    );
    assert.equal(offsetsV0.throttle, null);
    assert.deepEqual(
      offsetsV0.entries.map((entry) => [entry.errorCode, entry.offset]),
      [
        [0, 3],
        [3, -1],
      ],
    );

    const badMechanism = await client.request(17, 0, new TestWriter().str('SCRAM-SHA-256').build());
    assert.equal(badMechanism.i16(), 33);
    assert.equal(badMechanism.i32(), 1);
    assert.equal(badMechanism.str(), 'PLAIN');
    const handshake = await client.request(17, 0, new TestWriter().str('PLAIN').build());
    assert.equal(handshake.i16(), 0);
    assert.equal(handshake.i32(), 1);
    assert.equal(handshake.str(), 'PLAIN');

    const badNullAuth = await client.request(36, 0, new TestWriter().bytes(null).build());
    assert.equal(badNullAuth.i16(), 58);
    assert.ok(badNullAuth.str() !== null);
    assert.equal(badNullAuth.bytes()!.length, 0);
    const badShape = await client.request(
      36,
      0,
      new TestWriter().bytes(Buffer.from('a\0b', 'utf8')).build(),
    );
    assert.equal(badShape.i16(), 58);
    const badAuthzid = await client.request(
      36,
      0,
      new TestWriter().bytes(Buffer.from('x\0producer\0mqs-secret', 'utf8')).build(),
    );
    assert.equal(badAuthzid.i16(), 58);
    const unknownUser = await client.request(
      36,
      0,
      new TestWriter().bytes(Buffer.from('\0ghost\0mqs-secret', 'utf8')).build(),
    );
    assert.equal(unknownUser.i16(), 58);
    const wrongPassword = await client.request(
      36,
      0,
      new TestWriter().bytes(Buffer.from('\0producer\0wrong', 'utf8')).build(),
    );
    assert.equal(wrongPassword.i16(), 58);
    const authenticated = await client.request(
      36,
      0,
      new TestWriter().bytes(Buffer.from('\0producer\0mqs-secret', 'utf8')).build(),
    );
    assert.equal(authenticated.i16(), 0);
    assert.equal(authenticated.str(), null);
    assert.equal(authenticated.bytes()!.length, 0);

    client.close();
    await waitClosed(socket);
  } finally {
    await listener.close();
  }
});

test('kafka listener enforces SASL before business requests across API shapes', async () => {
  const users: MqsKafkaUser[] = [
    { username: 'producer', tenant: 'tenant-b', passwordSha256: sha256('secret-b') },
  ];
  const { listener, port, store } = await startPlain({
    tenant: 'tenant-a',
    requireSasl: true,
    users,
    now: () => 42,
  });
  try {
    const { client } = await connectPlain(port);
    const metaV0 = parseMetadata(await client.request(3, 0, metadataBody(['orders'])), 0);
    assert.equal(metaV0.topics[0]!.errorCode, 34);
    const metaV1 = parseMetadata(await client.request(3, 1, metadataBody(['orders'])), 1);
    assert.equal(metaV1.topics[0]!.errorCode, 34);
    const metaEmpty = parseMetadata(await client.request(3, 1, metadataBody([])), 1);
    assert.equal(metaEmpty.topics[0]!.name, '');
    assert.equal(metaEmpty.topics[0]!.errorCode, 34);
    const metaV4 = parseMetadata(
      await client.request(3, 4, new TestWriter().i32(1).str('orders').i8(1).build()),
      4,
    );
    assert.equal(metaV4.throttle, 0);
    assert.equal(metaV4.topics[0]!.errorCode, 34);

    const produceV0 = parseProduce(
      await client.request(
        0,
        0,
        produceBody([{ topic: 'orders', partition: 0, records: encodeRecords([{ value: 'x', timestamp: 1 }]) }]),
      ),
      0,
    );
    assert.equal(produceV0.entries[0]!.errorCode, 34);
    const produceV2 = parseProduce(
      await client.request(
        0,
        2,
        produceBody([{ topic: 'orders', partition: 0, records: encodeRecords([{ value: 'x', timestamp: 1 }]) }]),
      ),
      2,
    );
    assert.equal(produceV2.entries[0]!.errorCode, 34);
    const produceV7 = parseProduce(
      await client.request(
        0,
        7,
        new TestWriter()
          .str(null)
          .i16(1)
          .i32(5000)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .bytes(encodeRecords([{ value: 'x', timestamp: 1 }]))
          .build(),
      ),
      7,
    );
    assert.equal(produceV7.entries[0]!.errorCode, 34);

    const fetchV0 = parseFetch(
      await client.request(1, 0, fetchBody([{ topic: 'orders', partition: 0, offset: 0 }])),
      0,
    );
    assert.equal(fetchV0.entries[0]!.errorCode, 34);
    const fetchV2 = parseFetch(
      await client.request(1, 2, fetchBody([{ topic: 'orders', partition: 0, offset: 0 }])),
      2,
    );
    assert.equal(fetchV2.entries[0]!.errorCode, 34);
    const fetchV5 = parseFetch(
      await client.request(
        1,
        5,
        new TestWriter()
          .i32(-1)
          .i32(100)
          .i32(0)
          .i32(1048576)
          .i8(0)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .i64(0)
          .i64(-1)
          .i32(1048576)
          .build(),
      ),
      5,
    );
    assert.equal(fetchV5.entries[0]!.errorCode, 34);

    const offsetsV0 = parseListOffsets(
      await client.request(2, 0, listOffsetsBody([{ topic: 'orders', partition: 0, timestamp: -1 }], true)),
      0,
    );
    assert.equal(offsetsV0.entries[0]!.errorCode, 34);
    const offsetsV1 = parseListOffsets(
      await client.request(2, 1, listOffsetsBody([{ topic: 'orders', partition: 0, timestamp: -1 }], false)),
      1,
    );
    assert.equal(offsetsV1.entries[0]!.errorCode, 34);
    const offsetsV3 = parseListOffsets(
      await client.request(
        2,
        3,
        new TestWriter()
          .i32(-1)
          .i8(0)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .i64(-1)
          .build(),
      ),
      3,
    );
    assert.equal(offsetsV3.throttle, 0);
    assert.equal(offsetsV3.entries[0]!.errorCode, 34);

    const gatedCreate = await client.request(19, 0, createTopicsBody([{ name: 'orders' }]));
    assert.equal(gatedCreate.i32(), 1);
    assert.equal(gatedCreate.str(), 'orders');
    assert.equal(gatedCreate.i16(), 34);
    assert.equal(gatedCreate.str(), null);

    const handshake = await client.request(17, 0, new TestWriter().str('PLAIN').build());
    assert.equal(handshake.i16(), 0);
    const auth = await client.request(
      36,
      0,
      new TestWriter().bytes(Buffer.from('\0producer\0secret-b', 'utf8')).build(),
    );
    assert.equal(auth.i16(), 0);
    assert.equal(auth.str(), null);

    const created = await client.request(19, 0, createTopicsBody([{ name: 'orders' }]));
    assert.equal(created.i32(), 1);
    assert.equal(created.str(), 'orders');
    assert.equal(created.i16(), 0);
    const meta = parseMetadata(await client.request(3, 1, metadataBody(['orders'])), 1);
    assert.equal(meta.topics[0]!.errorCode, 0);
    assert.ok(store.queue('tenant-b', 'default', 'orders') !== undefined);
    assert.equal(store.queue('tenant-a', 'default', 'orders'), undefined);
    client.close();
  } finally {
    await listener.close();
  }
});

function encodeLegacyV0(values: readonly string[]): Buffer {
  const parts: Buffer[] = [];
  for (const value of values) {
    const body = new TestWriter()
      .i8(0)
      .i8(0)
      .bytes(null)
      .bytes(Buffer.from(value, 'utf8'))
      .build();
    parts.push(
      new TestWriter().i64(0).i32(body.length + 4).u32(crc32(body)).raw(body).build(),
    );
  }
  return Buffer.concat(parts);
}

function encodeLegacyWithCodec(value: string, codec: number, magic = 1): Buffer {
  const body = new TestWriter()
    .i8(magic)
    .i8(codec)
    .i64(1)
    .bytes(null)
    .bytes(Buffer.from(value, 'utf8'))
    .build();
  return new TestWriter().i64(0).i32(body.length + 4).u32(crc32(body)).raw(body).build();
}

function encodeCorruptBatch(codec: number, checksum: boolean): Buffer {
  const batch = Buffer.alloc(61);
  batch.writeBigInt64BE(0n, 0);
  batch.writeInt32BE(49, 8);
  batch.writeInt8(2, 16);
  batch.writeInt16BE(codec, 21);
  batch.writeInt32BE(0, 23);
  batch.writeBigInt64BE(1n, 27);
  batch.writeBigInt64BE(1n, 35);
  batch.writeBigInt64BE(-1n, 43);
  batch.writeInt16BE(-1, 51);
  batch.writeInt32BE(-1, 53);
  batch.writeInt32BE(0, 57);
  if (checksum) batch.writeUInt32BE(crc32c(batch.subarray(21)), 17);
  return batch;
}

test('kafka listener reports corrupt and unsupported records per partition', async () => {
  const { listener, port, store } = await startPlain({ now: () => 1000 });
  try {
    const { client, socket } = await connectPlain(port);
    const created = await client.request(19, 0, createTopicsBody([{ name: 'orders' }]));
    assert.equal(created.i32(), 1);
    assert.equal(created.str(), 'orders');
    assert.equal(created.i16(), 0);
    assert.equal(created.str(), null);

    const legacyZero = encodeLegacyV0(['legacy-zero']);
    const accepted = parseProduce(
      await client.request(
        0,
        2,
        produceBody([{ topic: 'orders', partition: 0, records: legacyZero }]),
      ),
      2,
    );
    assert.equal(accepted.entries[0]!.errorCode, 0);
    assert.equal(accepted.entries[0]!.baseOffset, 0);

    const sent = [
      [...store.queue('acme', 'default', 'orders')!.messages.values()].map(
        (message) => [message.body, message.sentAtMs],
      ),
    ];
    assert.deepEqual(sent[0], [['legacy-zero', 1000]]);

    const badMagic = encodeRecords([{ value: 'x', timestamp: 1, magic: 9 }]);
    const badMagicResult = parseProduce(
      await client.request(
        0,
        2,
        produceBody([{ topic: 'orders', partition: 0, records: badMagic }]),
      ),
      2,
    );
    assert.equal(badMagicResult.entries[0]!.errorCode, 2);
    assert.equal(badMagicResult.entries[0]!.baseOffset, -1);

    const truncated = Buffer.alloc(12);
    truncated.writeBigInt64BE(0n, 0);
    truncated.writeInt32BE(50, 8);
    const truncatedResult = parseProduce(
      await client.request(
        0,
        2,
        produceBody([{ topic: 'orders', partition: 0, records: truncated }]),
      ),
      2,
    );
    assert.equal(truncatedResult.entries[0]!.errorCode, 2);

    const valid = encodeRecords([{ value: 'crc', timestamp: 1 }]);
    const corrupted = Buffer.from(valid);
    corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0xff;
    const crcResult = parseProduce(
      await client.request(
        0,
        2,
        produceBody([{ topic: 'orders', partition: 0, records: corrupted }]),
      ),
      2,
    );
    assert.equal(crcResult.entries[0]!.errorCode, 2);

    const snappy = encodeLegacyWithCodec('snap', 2);
    const snappyResult = parseProduce(
      await client.request(
        0,
        2,
        produceBody([{ topic: 'orders', partition: 0, records: snappy }]),
      ),
      2,
    );
    assert.equal(snappyResult.entries[0]!.errorCode, 76);

    const corruptBatch = parseProduce(
      await client.request(
        0,
        7,
        new TestWriter()
          .str(null)
          .i16(1)
          .i32(5000)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .bytes(encodeCorruptBatch(0, false))
          .build(),
      ),
      7,
    );
    assert.equal(corruptBatch.entries[0]!.errorCode, 2);
    assert.equal(corruptBatch.entries[0]!.logStartOffset, -1);

    const unknownCodec = parseProduce(
      await client.request(
        0,
        7,
        new TestWriter()
          .str(null)
          .i16(1)
          .i32(5000)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .bytes(encodeCorruptBatch(5, true))
          .build(),
      ),
      7,
    );
    assert.equal(unknownCodec.entries[0]!.errorCode, 76);

    const unchanged = [...store.queue('acme', 'default', 'orders')!.messages.values()].map(
      (message) => message.body,
    );
    assert.deepEqual(unchanged, ['legacy-zero']);

    const healthy = await client.request(18, 0, Buffer.alloc(0));
    assert.equal(healthy.i16(), 0);
    client.close();
    await waitClosed(socket);
  } finally {
    await listener.close();
  }
});

test('kafka listener reports bind failures and closes sockets cleanly', async () => {
  const store = createMqsStore();
  const dummy: Server = createServer();
  await new Promise<void>((resolve) => {
    dummy.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = dummy.address() as { port: number };
  try {
    const busy = createMqsKafkaListener(store, {
      host: '127.0.0.1',
      port: address.port,
      tenant: 'acme',
      requireSasl: false,
      users: [],
      tls: null,
      now: () => 1,
    });
    await assert.rejects(busy.listen(), { code: 'EADDRINUSE' });
    await busy.close();

    const brokenTls = createMqsKafkaListener(store, {
      host: '127.0.0.1',
      port: 0,
      tenant: 'acme',
      requireSasl: false,
      users: [],
      tls: { port: 0, key: 'invalid-key', cert: 'invalid-cert', ca: 'invalid-ca' },
      now: () => 1,
    });
    await assert.rejects(brokenTls.listen(), /PEM|key|cert/i);
    await brokenTls.close();
  } finally {
    await new Promise<void>((resolve) => {
      dummy.close(() => {
        resolve();
      });
    });
  }

  const plain = await startPlain();
  const connected = await connectPlain(plain.port);
  await plain.listener.close();
  await waitClosed(connected.socket);
  await plain.listener.close();
});

test('kafka metadata, offsets and topic creation enforce governance checks', async () => {
  const store = createMqsStore({ now: () => 20_000 });
  const governance = createMqsGovernance(store, testAuthzPrimitives());
  const plane = createMqsPlane(store, governance);
  plane.createTopic('acme', 'default', 'orders');
  const { listener, port } = await startPlain({
    store,
    governance,
    principal: 'producer',
    now: () => 20_000,
  });
  try {
    const { client, socket } = await connectPlain(port);

    const hiddenExplicit = parseMetadata(await client.request(3, 1, metadataBody(['orders'])), 1);
    assert.deepEqual(
      hiddenExplicit.topics.map((topic) => [topic.name, topic.errorCode, topic.partitions.length]),
      [['orders', 29, 0]],
    );
    const hiddenAll = parseMetadata(await client.request(3, 1, metadataBody(null)), 1);
    assert.deepEqual(hiddenAll.topics, []);

    const deniedOffsetsV1 = parseListOffsets(
      await client.request(2, 1, listOffsetsBody([{ topic: 'orders', partition: 0, timestamp: -1 }], false)),
      1,
    );
    assert.equal(deniedOffsetsV1.entries[0]!.errorCode, 29);
    assert.equal(deniedOffsetsV1.entries[0]!.offset, -1);
    const deniedOffsetsV0 = parseListOffsets(
      await client.request(2, 0, listOffsetsBody([{ topic: 'orders', partition: 0, timestamp: -1 }], true)),
      0,
    );
    assert.equal(deniedOffsetsV0.entries[0]!.errorCode, 29);
    assert.equal(deniedOffsetsV0.entries[0]!.offset, -1);

    const deniedCreate = await client.request(19, 0, createTopicsBody([{ name: 'approvals' }]));
    assert.equal(deniedCreate.i32(), 1);
    assert.equal(deniedCreate.str(), 'approvals');
    assert.equal(deniedCreate.i16(), 29);
    assert.equal(deniedCreate.str(), 'not authorized');
    assert.equal(store.queue('acme', 'default', 'approvals'), undefined);

    const invalidCreate = await client.request(19, 0, createTopicsBody([{ name: 'bad name!' }]));
    assert.equal(invalidCreate.i32(), 1);
    assert.equal(invalidCreate.str(), 'bad name!');
    assert.equal(invalidCreate.i16(), 42);

    governance.bindOperations('acme', {
      items: [
        {
          roleId: 'producer',
          resourceId: 'mqs.queue:default:orders',
          operationSet: ['mqs.queue:describe'],
        },
      ],
    });
    const visibleExplicit = parseMetadata(
      await client.request(3, 1, metadataBody(['orders', 'ghost'])),
      1,
    );
    assert.deepEqual(
      visibleExplicit.topics.map((topic) => [topic.name, topic.errorCode]),
      [
        ['orders', 0],
        ['ghost', 3],
      ],
    );
    const visibleAll = parseMetadata(await client.request(3, 1, metadataBody(null)), 1);
    assert.deepEqual(
      visibleAll.topics.map((topic) => topic.name),
      ['orders'],
    );

    const allowedOffsetsV1 = parseListOffsets(
      await client.request(2, 1, listOffsetsBody([{ topic: 'orders', partition: 0, timestamp: -1 }], false)),
      1,
    );
    assert.equal(allowedOffsetsV1.entries[0]!.errorCode, 0);
    assert.equal(allowedOffsetsV1.entries[0]!.offset, 0);
    const allowedOffsetsV0 = parseListOffsets(
      await client.request(2, 0, listOffsetsBody([{ topic: 'orders', partition: 0, timestamp: 10 }], true)),
      0,
    );
    assert.equal(allowedOffsetsV0.entries[0]!.errorCode, 0);
    assert.equal(allowedOffsetsV0.entries[0]!.offset, -1);
    const missingOffsets = parseListOffsets(
      await client.request(2, 1, listOffsetsBody([{ topic: 'missing', partition: 0, timestamp: -1 }], false)),
      1,
    );
    assert.equal(missingOffsets.entries[0]!.errorCode, 3);
    assert.equal(missingOffsets.entries[0]!.offset, -1);

    governance.registerResource('acme', {
      resourceId: 'mqs.queue:default:approvals',
      kind: 'mqs.queue',
      attributes: { queue: 'approvals' },
    });
    governance.bindOperations('acme', {
      items: [
        {
          roleId: 'producer',
          resourceId: 'mqs.queue:default:approvals',
          operationSet: ['mqs.queue:create'],
        },
      ],
    });
    const allowedCreate = await client.request(19, 0, createTopicsBody([{ name: 'approvals' }]));
    assert.equal(allowedCreate.i32(), 1);
    assert.equal(allowedCreate.str(), 'approvals');
    assert.equal(allowedCreate.i16(), 0);
    assert.equal(allowedCreate.str(), null);
    assert.ok(store.queue('acme', 'default', 'approvals') !== undefined);
    socket.destroy();
  } finally {
    await listener.close();
  }
});

test('kafka produce and fetch enforce governance bindings per request', async () => {
  const store = createMqsStore({ now: () => 10_000 });
  const governance = createMqsGovernance(store, testAuthzPrimitives());
  const plane = createMqsPlane(store, governance);
  plane.createTopic('acme', 'default', 'orders');
  const { listener, port } = await startPlain({
    store,
    governance,
    principal: 'producer',
    now: () => 10_000,
  });
  try {
    const { client, socket } = await connectPlain(port);
    const deniedProduce = parseProduce(
      await client.request(
        0,
        2,
        produceBody([
          {
            topic: 'orders',
            partition: 0,
            records: encodeRecords([{ value: 'denied', timestamp: 1 }]),
          },
        ]),
      ),
      2,
    );
    assert.equal(deniedProduce.entries[0]!.errorCode, 29);
    assert.equal(deniedProduce.entries[0]!.baseOffset, -1);

    const deniedFetch = parseFetch(
      await client.request(1, 2, fetchBody([{ topic: 'orders', partition: 0, offset: 0 }])),
      2,
    );
    assert.equal(deniedFetch.entries[0]!.errorCode, 29);
    assert.equal(deniedFetch.entries[0]!.highWatermark, 0);
    assert.deepEqual(deniedFetch.entries[0]!.records, []);

    governance.bindOperations('acme', {
      items: [
        { roleId: 'producer', resourceId: 'mqs.queue:default:orders', operationSet: ['mqs.queue:send'] },
      ],
    });
    const produced = parseProduce(
      await client.request(
        0,
        2,
        produceBody([
          {
            topic: 'orders',
            partition: 0,
            records: encodeRecords([{ value: 'allowed', timestamp: 2 }]),
          },
        ]),
      ),
      2,
    );
    assert.equal(produced.entries[0]!.errorCode, 0);
    assert.equal(produced.entries[0]!.baseOffset, 0);

    const stillDenied = parseFetch(
      await client.request(1, 2, fetchBody([{ topic: 'orders', partition: 0, offset: 0 }])),
      2,
    );
    assert.equal(stillDenied.entries[0]!.errorCode, 29);

    governance.bindOperations('acme', {
      items: [
        {
          roleId: 'producer',
          resourceId: 'mqs.subscription:default:orders:default',
          operationSet: ['mqs.subscription:receive'],
        },
      ],
    });
    const fetched = parseFetch(
      await client.request(1, 2, fetchBody([{ topic: 'orders', partition: 0, offset: 0 }])),
      2,
    );
    assert.equal(fetched.entries[0]!.errorCode, 0);
    assert.equal(fetched.entries[0]!.highWatermark, 1);
    assert.deepEqual(
      fetched.entries[0]!.records.map((record) => record.value),
      ['allowed'],
    );
    socket.destroy();
  } finally {
    await listener.close();
  }
});

test('kafka record batches, fetch versions and metadata versions interoperate over the wire', async () => {
  const store = createMqsStore({ now: () => 9000 });
  const { listener, port } = await startPlain({ store, now: () => 9000 });
  try {
    const { client, socket } = await connectPlain(port);
    const created = await client.request(19, 0, createTopicsBody([{ name: 'orders' }]));
    assert.equal(created.i32(), 1);
    assert.equal(created.str(), 'orders');
    assert.equal(created.i16(), 0);
    assert.equal(created.str(), null);

    const metaV4 = parseMetadata(
      await client.request(3, 4, new TestWriter().i32(1).str('orders').i8(1).build()),
      4,
    );
    assert.equal(metaV4.throttle, 0);
    assert.equal(metaV4.clusterId, null);
    assert.deepEqual(metaV4.brokers, [{ nodeId: 0, host: '127.0.0.1', port, rack: null }]);
    assert.equal(metaV4.topics[0]!.errorCode, 0);
    const metaV2 = parseMetadata(await client.request(3, 2, metadataBody(['orders'])), 2);
    assert.equal(metaV2.clusterId, null);
    assert.equal(metaV2.controllerId, 0);
    const metaV3 = parseMetadata(await client.request(3, 3, metadataBody(['orders'])), 3);
    assert.equal(metaV3.throttle, 0);
    assert.equal(metaV3.clusterId, null);

    const batch = encodeKafkaRecordBatch([
      { offset: 0, timestampMs: 1234, value: 'batch-one' },
      { offset: 1, timestampMs: 1234, value: 'batch-two' },
    ]);
    const produceV7 = parseProduce(
      await client.request(
        0,
        7,
        new TestWriter()
          .str('tx-1')
          .i16(1)
          .i32(5000)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .bytes(batch)
          .build(),
      ),
      7,
    );
    assert.deepEqual(produceV7.entries, [
      {
        topic: 'orders',
        partition: 0,
        errorCode: 0,
        baseOffset: 0,
        logAppendTime: -1,
        logStartOffset: 0,
      },
    ]);
    assert.equal(produceV7.throttle, 0);

    const legacy = encodeRecords([{ value: 'legacy-five', timestamp: 1500 }]);
    const produceV5 = parseProduce(
      await client.request(
        0,
        5,
        new TestWriter()
          .str(null)
          .i16(-1)
          .i32(5000)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .bytes(legacy)
          .build(),
      ),
      5,
    );
    assert.deepEqual(produceV5.entries, [
      {
        topic: 'orders',
        partition: 0,
        errorCode: 0,
        baseOffset: 2,
        logAppendTime: -1,
        logStartOffset: 0,
      },
    ]);
    const messages = [...store.queue('acme', 'default', 'orders')!.messages.values()];
    assert.deepEqual(
      messages.map((message) => [message.body, message.sentAtMs]),
      [
        ['batch-one', 1234],
        ['batch-two', 1234],
        ['legacy-five', 1500],
      ],
    );

    const fetchV4 = parseFetch(
      await client.request(
        1,
        4,
        new TestWriter()
          .i32(-1)
          .i32(100)
          .i32(0)
          .i32(1048576)
          .i8(1)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .i64(0)
          .i32(1048576)
          .build(),
      ),
      4,
    );
    assert.equal(fetchV4.throttle, 0);
    assert.deepEqual(
      fetchV4.entries[0]!.records.map((record) => [record.offset, record.value]),
      [
        [0, 'batch-one'],
        [1, 'batch-two'],
        [2, 'legacy-five'],
      ],
    );
    assert.equal(fetchV4.entries[0]!.highWatermark, 3);

    const fetchV5 = parseFetch(
      await client.request(
        1,
        5,
        new TestWriter()
          .i32(-1)
          .i32(100)
          .i32(0)
          .i32(1048576)
          .i8(0)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .i64(1)
          .i64(-1)
          .i32(1048576)
          .build(),
      ),
      5,
    );
    assert.deepEqual(
      fetchV5.entries[0]!.records.map((record) => [record.offset, record.value]),
      [
        [1, 'batch-two'],
        [2, 'legacy-five'],
      ],
    );

    const tinyBudget = parseFetch(
      await client.request(
        1,
        5,
        new TestWriter()
          .i32(-1)
          .i32(100)
          .i32(0)
          .i32(1048576)
          .i8(0)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .i64(0)
          .i64(-1)
          .i32(1)
          .build(),
      ),
      5,
    );
    assert.deepEqual(tinyBudget.entries[0]!.records.map((record) => record.value), ['batch-one']);

    const defaultBudget = parseFetch(
      await client.request(
        1,
        5,
        new TestWriter()
          .i32(-1)
          .i32(100)
          .i32(0)
          .i32(1048576)
          .i8(0)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .i64(0)
          .i64(-1)
          .i32(0)
          .build(),
      ),
      5,
    );
    assert.equal(defaultBudget.entries[0]!.records.length, 3);

    const partialBudget = parseFetch(
      await client.request(
        1,
        5,
        new TestWriter()
          .i32(-1)
          .i32(100)
          .i32(0)
          .i32(1048576)
          .i8(0)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .i64(0)
          .i64(-1)
          .i32(100)
          .build(),
      ),
      5,
    );
    assert.deepEqual(
      partialBudget.entries[0]!.records.map((record) => record.value),
      ['batch-one', 'batch-two'],
    );

    client.close();
    await waitClosed(socket);
  } finally {
    await listener.close();
  }
});

test('kafka fetch long polls for new records and produce acks=0 stays silent', async () => {
  const store = createMqsStore({ now: () => 5000 });
  const { listener, port } = await startPlain({ store, now: () => 5000 });
  try {
    const { client, socket } = await connectPlain(port);
    const created = await client.request(19, 0, createTopicsBody([{ name: 'orders' }]));
    assert.equal(created.i32(), 1);
    assert.equal(created.str(), 'orders');
    assert.equal(created.i16(), 0);
    assert.equal(created.str(), null);
    const queue = store.queue('acme', 'default', 'orders')!;

    const started = Date.now();
    const pending = client.request(
      1,
      5,
      new TestWriter()
        .i32(-1)
        .i32(2000)
        .i32(0)
        .i32(1048576)
        .i8(0)
        .i32(1)
        .str('orders')
        .i32(1)
        .i32(0)
        .i64(0)
        .i64(-1)
        .i32(1048576)
        .build(),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    store.append(queue, { body: 'late', sentAtMs: 5000 });
    const fetched = parseFetch(await pending, 5);
    assert.ok(Date.now() - started >= 50);
    assert.deepEqual(fetched.entries[0]!.records.map((record) => record.value), ['late']);

    const timeoutStart = Date.now();
    const empty = parseFetch(
      await client.request(
        1,
        5,
        new TestWriter()
          .i32(-1)
          .i32(40)
          .i32(0)
          .i32(1048576)
          .i8(0)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .i64(1)
          .i64(-1)
          .i32(1048576)
          .build(),
      ),
      5,
    );
    assert.ok(Date.now() - timeoutStart >= 30);
    assert.deepEqual(empty.entries[0]!.records, []);

    const raw = await rawConnect(port);
    let responseBytes = 0;
    raw.on('data', (chunk: Buffer) => {
      responseBytes += chunk.length;
    });
    const silentBatch = encodeKafkaRecordBatch([{ offset: 0, timestampMs: 5000, value: 'silent' }]);
    raw.write(
      rawFrame(
        0,
        7,
        901,
        new TestWriter()
          .str(null)
          .i16(0)
          .i32(5000)
          .i32(1)
          .str('orders')
          .i32(1)
          .i32(0)
          .bytes(silentBatch)
          .build(),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(responseBytes, 0);
    assert.deepEqual(
      [...queue.messages.values()].map((message) => message.body),
      ['late', 'silent'],
    );
    raw.destroy();
    await waitClosed(raw);
    client.close();
    await waitClosed(socket);
  } finally {
    await listener.close();
  }
});

test('kafka listener orders pipelined frames around a long poll and caps bulk fetches', async () => {
  const store = createMqsStore({ now: () => 7000 });
  const { listener, port } = await startPlain({ store, now: () => 7000 });
  try {
    const { client, socket } = await connectPlain(port);
    const created = await client.request(19, 0, createTopicsBody([{ name: 'orders' }, { name: 'bulk' }]));
    assert.equal(created.i32(), 2);
    created.str();
    created.i16();
    created.str();
    created.str();
    created.i16();
    created.str();

    const longPoll = client.request(
      1,
      5,
      new TestWriter()
        .i32(-1)
        .i32(120)
        .i32(0)
        .i32(1048576)
        .i8(0)
        .i32(1)
        .str('orders')
        .i32(1)
        .i32(0)
        .i64(0)
        .i64(-1)
        .i32(1048576)
        .build(),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    const versions = client.request(18, 0, Buffer.alloc(0));
    const [fetched, versionReply] = await Promise.all([longPoll, versions]);
    const parsedFetch = parseFetch(fetched, 5);
    assert.deepEqual(parsedFetch.entries[0]!.records, []);
    assert.equal(versionReply.i16(), 0);
    assert.equal(versionReply.i32(), 17);

    const queue = store.queue('acme', 'default', 'bulk')!;
    for (let index = 0; index < 105; index += 1) {
      store.append(queue, { body: `bulk-${index}`, sentAtMs: 7000 + index });
    }
    const bulk = parseFetch(
      await client.request(
        1,
        5,
        new TestWriter()
          .i32(-1)
          .i32(50)
          .i32(0)
          .i32(1048576)
          .i8(0)
          .i32(1)
          .str('bulk')
          .i32(1)
          .i32(0)
          .i64(0)
          .i64(-1)
          .i32(1048576)
          .build(),
      ),
      5,
    );
    assert.equal(bulk.entries[0]!.records.length, 100);
    assert.equal(bulk.entries[0]!.highWatermark, 105);
    const remainder = parseFetch(
      await client.request(
        1,
        5,
        new TestWriter()
          .i32(-1)
          .i32(50)
          .i32(0)
          .i32(1048576)
          .i8(0)
          .i32(1)
          .str('bulk')
          .i32(1)
          .i32(0)
          .i64(100)
          .i64(-1)
          .i32(1048576)
          .build(),
      ),
      5,
    );
    assert.deepEqual(
      remainder.entries[0]!.records.map((record) => record.value),
      ['bulk-100', 'bulk-101', 'bulk-102', 'bulk-103', 'bulk-104'],
    );

    const truncated = await rawConnect(port);
    const body = produceBody([{ topic: 'orders', partition: 0, records: null }]);
    truncated.write(rawFrame(0, 2, 300, body.subarray(0, body.length - 4)));
    await waitClosed(truncated);

    const healthy = await connectPlain(port);
    const check = await healthy.client.request(18, 0, Buffer.alloc(0));
    assert.equal(check.i16(), 0);
    healthy.client.close();
    await waitClosed(healthy.socket);
    client.close();
    await waitClosed(socket);
  } finally {
    await listener.close();
  }
});

test('kafka multi-partition topics route produce, fetch, offsets and commits per partition', async () => {
  let clock = 1000;
  const store = createMqsStore({ now: () => clock });
  const { listener, port } = await startPlain({ store, now: () => clock });
  try {
    const { client, socket } = await connectPlain(port);

const invalid = await client.request(
      19,
      0,
      createTopicsBody([
        { name: 'zero', partitions: 0 },
        { name: 'huge', partitions: 65 },
      ]),
    );
    assert.equal(invalid.i32(), 2);
    assert.deepEqual(
      { topic: invalid.str(), error: invalid.i16(), message: invalid.str() },
      { topic: 'zero', error: 37, message: 'invalid partitions' },
    );
    assert.deepEqual(
      { topic: invalid.str(), error: invalid.i16(), message: invalid.str() },
      { topic: 'huge', error: 37, message: 'invalid partitions' },
    );
    assert.equal(store.queue('acme', 'default', 'zero'), undefined);
    assert.equal(store.queue('acme', 'default', 'huge'), undefined);

const created = await client.request(
      19,
      0,
      createTopicsBody([
        { name: 'fanout', partitions: 3 },
        { name: 'auto' },
      ]),
    );
    assert.equal(created.i32(), 2);
    assert.deepEqual(
      { topic: created.str(), error: created.i16(), message: created.str() },
      { topic: 'fanout', error: 0, message: null },
    );
    assert.deepEqual(
      { topic: created.str(), error: created.i16(), message: created.str() },
      { topic: 'auto', error: 0, message: null },
    );
    assert.equal(store.queue('acme', 'default', 'fanout')?.partitions, 3);
    assert.equal(store.queue('acme', 'default', 'auto')?.partitions, 1);

const meta = parseMetadata(
      await client.request(3, 1, metadataBody(['fanout', 'auto'])),
      1,
    );
    assert.deepEqual(
      meta.topics[0]!.partitions.map((entry) => [
        entry.partition,
        entry.leader,
        entry.replicas,
        entry.isr,
      ]),
      [
        [0, 0, [0], [0]],
        [1, 0, [0], [0]],
        [2, 0, [0], [0]],
      ],
    );
    assert.equal(meta.topics[1]!.partitions.length, 1);
    const listMeta = parseMetadata(await client.request(3, 1, metadataBody(null)), 1);
    assert.equal(listMeta.topics.find((topic) => topic.name === 'fanout')!.partitions.length, 3);

const first = parseProduce(
      await client.request(
        0,
        2,
        produceBody([
          {
            topic: 'fanout',
            partition: 0,
            records: encodeRecords([
              { value: 'p0-a', timestamp: 10 },
              { value: 'p0-b', timestamp: 20 },
            ]),
          },
          { topic: 'fanout', partition: 1, records: encodeRecords([{ value: 'p1-a', timestamp: 15 }]) },
          { topic: 'fanout', partition: 2, records: encodeRecords([{ value: 'p2-a', timestamp: 30 }]) },
        ]),
      ),
      2,
    );
    assert.deepEqual(
      first.entries.map((entry) => [entry.partition, entry.errorCode, entry.baseOffset]),
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
      ],
    );
const second = parseProduce(
      await client.request(
        0,
        2,
        produceBody([
          { topic: 'fanout', partition: 0, records: encodeRecords([{ value: 'p0-c', timestamp: 40 }]) },
        ]),
      ),
      2,
    );
    assert.equal(second.entries[0]!.baseOffset, 2);
    const outOfRange = parseProduce(
      await client.request(
        0,
        2,
        produceBody([
          { topic: 'fanout', partition: 3, records: encodeRecords([{ value: 'bad', timestamp: 50 }]) },
        ]),
      ),
      2,
    );
    assert.equal(outOfRange.entries[0]!.errorCode, 3);
    assert.equal(outOfRange.entries[0]!.baseOffset, -1);

const fetched = parseFetch(
      await client.request(
        1,
        2,
        fetchBody([
          { topic: 'fanout', partition: 0, offset: 0 },
          { topic: 'fanout', partition: 1, offset: 0 },
          { topic: 'fanout', partition: 3, offset: 0 },
        ]),
      ),
      2,
    );
    assert.deepEqual(
      fetched.entries.map((entry) => ({
        partition: entry.partition,
        errorCode: entry.errorCode,
        highWatermark: entry.highWatermark,
        records: entry.records.map((record) => [record.offset, record.value]),
      })),
      [
        {
          partition: 0,
          errorCode: 0,
          highWatermark: 3,
          records: [
            [0, 'p0-a'],
            [1, 'p0-b'],
            [2, 'p0-c'],
          ],
        },
        { partition: 1, errorCode: 0, highWatermark: 1, records: [[0, 'p1-a']] },
        { partition: 3, errorCode: 3, highWatermark: 0, records: [] },
      ],
    );
const tail = parseFetch(
      await client.request(1, 1, fetchBody([{ topic: 'fanout', partition: 0, offset: 2 }])),
      1,
    );
    assert.deepEqual(
      tail.entries[0]!.records.map((record) => [record.offset, record.value]),
      [[2, 'p0-c']],
    );
    const past = parseFetch(
      await client.request(1, 1, fetchBody([{ topic: 'fanout', partition: 0, offset: 4 }])),
      1,
    );
    assert.equal(past.entries[0]!.errorCode, 1);
    assert.equal(past.entries[0]!.highWatermark, 3);

const latest = parseListOffsets(
      await client.request(
        2,
        1,
        listOffsetsBody(
          [
            { topic: 'fanout', partition: 0, timestamp: -1 },
            { topic: 'fanout', partition: 1, timestamp: -1 },
            { topic: 'fanout', partition: 2, timestamp: -1 },
            { topic: 'fanout', partition: 3, timestamp: -1 },
          ],
          false,
        ),
      ),
      1,
    );
    assert.deepEqual(
      latest.entries.map((entry) => [entry.partition, entry.errorCode, entry.offset]),
      [
        [0, 0, 3],
        [1, 0, 1],
        [2, 0, 1],
        [3, 3, -1],
      ],
    );
const earliest = parseListOffsets(
      await client.request(
        2,
        0,
        listOffsetsBody([{ topic: 'fanout', partition: 0, timestamp: -2 }], true),
      ),
      0,
    );
    assert.equal(earliest.entries[0]!.offset, 0);
const byTime = parseListOffsets(
      await client.request(
        2,
        1,
        listOffsetsBody(
          [
            { topic: 'fanout', partition: 0, timestamp: 30 },
            { topic: 'fanout', partition: 1, timestamp: 100 },
          ],
          false,
        ),
      ),
      1,
    );
    assert.deepEqual(
      byTime.entries.map((entry) => [entry.partition, entry.offset]),
      [
        [0, 2],
        [1, -1],
      ],
    );

const commitBody = new TestWriter()
      .str('workers')
      .i32(1)
      .str('fanout')
      .i32(2)
      .i32(1)
      .i64(1)
      .str('done')
      .i32(3)
      .i64(0)
      .str('bad')
      .build();
    const commit = await client.request(8, 0, commitBody);
    assert.equal(commit.i32(), 1);
    assert.equal(commit.str(), 'fanout');
    assert.equal(commit.i32(), 2);
    assert.deepEqual(
      [commit.i32(), commit.i16(), commit.i32(), commit.i16()],
      [1, 0, 3, 3],
    );
const committed = store.groupOffsets('acme', 'workers');
    assert.deepEqual(
      committed.map((entry) => [entry.topic, entry.partition, entry.offset, entry.metadata]),
      [['fanout', 1, 1, 'done']],
    );
const fetchedOffsets = await client.request(
      9,
      1,
      new TestWriter().str('workers').i32(1).str('fanout').i32(2).i32(1).i32(3).build(),
    );
    assert.equal(fetchedOffsets.i32(), 1);
    assert.equal(fetchedOffsets.str(), 'fanout');
    assert.equal(fetchedOffsets.i32(), 2);
    assert.equal(fetchedOffsets.i32(), 1);
    assert.equal(fetchedOffsets.i64(), 1);
    assert.equal(fetchedOffsets.str(), 'done');
    assert.equal(fetchedOffsets.i16(), 0);
    assert.equal(fetchedOffsets.i32(), 3);
    assert.equal(fetchedOffsets.i64(), -1);
    assert.equal(fetchedOffsets.str(), '');
    assert.equal(fetchedOffsets.i16(), 0);

client.close();
    await waitClosed(socket);
  } finally {
    await listener.close();
  }
});
