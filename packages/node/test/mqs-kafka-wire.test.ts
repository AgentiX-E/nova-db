import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect as netConnect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

const fixtureDir = mkdtempSync(join(tmpdir(), 'novadb-mqs-kafka-tls-'));
process.on('exit', () => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function openssl(args: readonly string[]): void {
  execFileSync('openssl', args, { cwd: fixtureDir, stdio: 'ignore' });
}

openssl([
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '3650',
  '-subj', '/CN=NovaDB MQS Test CA',
]);
openssl([
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'other-ca.key', '-out', 'other-ca.pem', '-days', '3650',
  '-subj', '/CN=NovaDB MQS Other CA',
]);
openssl([
  'req', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost',
]);
openssl([
  'x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
  '-CAcreateserial', '-out', 'server.pem', '-days', '3650', '-sha256',
]);
for (const [name, ca, caKey] of [
  ['client', 'ca', 'ca'],
  ['client-b', 'other-ca', 'other-ca'],
] as const) {
  openssl([
    'req', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', '/CN=kafka-client',
  ]);
  openssl([
    'x509', '-req', '-in', `${name}.csr`, '-CA', `${ca}.pem`, '-CAkey', `${caKey}.key`,
    '-CAcreateserial', '-out', `${name}.pem`, '-days', '3650', '-sha256',
  ]);
}

const CA_PEM = readFileSync(join(fixtureDir, 'ca.pem'));
const SERVER_KEY = readFileSync(join(fixtureDir, 'server.key'), 'utf8');
const SERVER_CERT = readFileSync(join(fixtureDir, 'server.pem'), 'utf8');
const CLIENT_KEY = readFileSync(join(fixtureDir, 'client.key'));
const CLIENT_CERT = readFileSync(join(fixtureDir, 'client.pem'));
const OTHER_CLIENT_KEY = readFileSync(join(fixtureDir, 'client-b.key'));
const OTHER_CLIENT_CERT = readFileSync(join(fixtureDir, 'client-b.pem'));

class Writer {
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

class Reader {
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

function encodeRecords(values: readonly string[]): Buffer {
  const parts: Buffer[] = [];
  for (const value of values) {
    const body = new Writer()
      .i8(1)
      .i8(0)
      .i64(Date.now())
      .bytes(null)
      .bytes(Buffer.from(value, 'utf8'))
      .build();
    parts.push(
      new Writer()
        .i64(0)
        .i32(body.length + 4)
        .u32(crc32(body))
        .raw(body)
        .build(),
    );
  }
  return Buffer.concat(parts);
}

function decodeRecords(buffer: Buffer): string[] {
  const values: string[] = [];
  let position = 0;
  while (position + 12 <= buffer.length) {
    const size = buffer.readInt32BE(position + 8);
    const message = buffer.subarray(position + 12, position + 12 + size);
    position += 12 + size;
    const reader = new Reader(message);
    reader.i32();
    reader.i8();
    reader.i8();
    reader.i64();
    reader.bytes();
    const value = reader.bytes();
    values.push(value === null ? '' : value.toString('utf8'));
  }
  return values;
}

class KafkaClient {
  readonly #socket: Socket;
  #buffer: Buffer = Buffer.alloc(0);
  #sequence = 0;
  readonly #pending = new Map<number, (body: Reader) => void>();

  constructor(socket: Socket) {
    this.#socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      while (this.#buffer.length >= 4) {
        const length = this.#buffer.readInt32BE(0);
        if (this.#buffer.length < 4 + length) return;
        const frame = this.#buffer.subarray(4, 4 + length);
        this.#buffer = this.#buffer.subarray(4 + length);
        const reader = new Reader(frame);
        const correlationId = reader.i32();
        const waiter = this.#pending.get(correlationId);
        if (waiter !== undefined) {
          this.#pending.delete(correlationId);
          waiter(new Reader(frame.subarray(4)));
        }
      }
    });
  }

  request(apiKey: number, version: number, body: Buffer): Promise<Reader> {
    const correlationId = (this.#sequence += 1);
    const payload = new Writer()
      .i16(apiKey)
      .i16(version)
      .i32(correlationId)
      .str('novadb-e2e')
      .raw(body)
      .build();
    return new Promise((resolve) => {
      this.#pending.set(correlationId, resolve);
      this.#socket.write(new Writer().i32(payload.length).raw(payload).build());
    });
  }

  close(): void {
    this.#socket.destroy();
  }
}

function connectPlain(port: number): Promise<KafkaClient> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port }, () => {
      resolve(new KafkaClient(socket));
    });
    socket.once('error', reject);
  });
}

function connectTls(
  port: number,
  options: { cert?: Buffer; key?: Buffer },
): Promise<{ client: KafkaClient; socket: TLSSocket }> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({
      host: '127.0.0.1',
      port,
      ca: CA_PEM,
      servername: 'localhost',
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      ...(options.cert === undefined ? {} : { cert: options.cert }),
      ...(options.key === undefined ? {} : { key: options.key }),
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('TLS handshake timeout'));
    }, 3000);
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve({ client: new KafkaClient(socket), socket });
    });
  });
}

function expectTlsRejected(
  port: number,
  options: { cert?: Buffer; key?: Buffer },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({
      host: '127.0.0.1',
      port,
      ca: CA_PEM,
      servername: 'localhost',
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      ...(options.cert === undefined ? {} : { cert: options.cert }),
      ...(options.key === undefined ? {} : { key: options.key }),
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('TLS client was not rejected'));
    }, 3000);
    const failed = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    socket.once('error', failed);
    socket.once('close', failed);
  });
}

function createTopicsBody(names: readonly string[]): Buffer {
  const writer = new Writer().i32(names.length);
  for (const name of names) {
    writer.str(name).i32(1).i16(1).i32(0).i32(0);
  }
  writer.i32(5000);
  return writer.build();
}

function produceBody(topic: string, values: readonly string[]): Buffer {
  return new Writer()
    .i16(1)
    .i32(5000)
    .i32(1)
    .str(topic)
    .i32(1)
    .i32(0)
    .bytes(encodeRecords(values))
    .build();
}

function parseProduce(reader: Reader, version: number): { errorCode: number; baseOffset: number }[] {
  const count = reader.i32();
  const entries: { errorCode: number; baseOffset: number }[] = [];
  for (let topicIndex = 0; topicIndex < count; topicIndex += 1) {
    reader.str();
    const partitions = reader.i32();
    for (let partitionIndex = 0; partitionIndex < partitions; partitionIndex += 1) {
      reader.i32();
      const errorCode = reader.i16();
      const baseOffset = reader.i64();
      if (version >= 2) reader.i64();
      entries.push({ errorCode, baseOffset });
    }
  }
  if (version >= 1) reader.i32();
  return entries;
}

function fetchBody(topic: string, offset: number): Buffer {
  return new Writer()
    .i32(-1)
    .i32(100)
    .i32(0)
    .i32(1)
    .str(topic)
    .i32(1)
    .i32(0)
    .i64(offset)
    .i32(1048576)
    .build();
}

function parseFetch(reader: Reader, version: number): { values: string[]; errorCode: number; highWatermark: number }[] {
  if (version >= 1) reader.i32();
  const count = reader.i32();
  const entries: { values: string[]; errorCode: number; highWatermark: number }[] = [];
  for (let topicIndex = 0; topicIndex < count; topicIndex += 1) {
    reader.str();
    const partitions = reader.i32();
    for (let partitionIndex = 0; partitionIndex < partitions; partitionIndex += 1) {
      reader.i32();
      const errorCode = reader.i16();
      const highWatermark = reader.i64();
      const recordSet = reader.bytes() ?? Buffer.alloc(0);
      entries.push({ values: decodeRecords(recordSet), errorCode, highWatermark });
    }
  }
  return entries;
}

function metadataBody(topic: string): Buffer {
  return new Writer().i32(1).str(topic).build();
}

function parseMetadata(reader: Reader): {
  brokerPort: number;
  errorCode: number;
  topics: { name: string; errorCode: number }[];
} {
  const brokerCount = reader.i32();
  let brokerPort = 0;
  for (let index = 0; index < brokerCount; index += 1) {
    reader.i32();
    reader.str();
    brokerPort = reader.i32();
    reader.str();
  }
  reader.i32();
  const topicCount = reader.i32();
  const topics: { name: string; errorCode: number }[] = [];
  for (let index = 0; index < topicCount; index += 1) {
    const errorCode = reader.i16();
    const name = reader.str() ?? '';
    reader.i8();
    const partitions = reader.i32();
    for (let partitionIndex = 0; partitionIndex < partitions; partitionIndex += 1) {
      reader.i16();
      reader.i32();
      reader.i32();
      const replicas = reader.i32();
      for (let replica = 0; replica < replicas; replica += 1) reader.i32();
      const isr = reader.i32();
      for (let member = 0; member < isr; member += 1) reader.i32();
    }
    topics.push({ name, errorCode });
  }
  const errorCode = topics.length > 0 ? topics[0]!.errorCode : 0;
  return { brokerPort, errorCode, topics };
}

function listOffsetsBody(topic: string): Buffer {
  return new Writer().i32(-1).i32(1).str(topic).i32(1).i32(0).i64(-1).build();
}

function parseListOffsets(reader: Reader): { errorCode: number; offset: number }[] {
  const count = reader.i32();
  const entries: { errorCode: number; offset: number }[] = [];
  for (let topicIndex = 0; topicIndex < count; topicIndex += 1) {
    reader.str();
    const partitions = reader.i32();
    for (let partitionIndex = 0; partitionIndex < partitions; partitionIndex += 1) {
      reader.i32();
      const errorCode = reader.i16();
      reader.i64();
      const offset = reader.i64();
      entries.push({ errorCode, offset });
    }
  }
  return entries;
}

interface SqsReply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function sqs(base: string, action: string, payload: Record<string, unknown>): Promise<SqsReply> {
  const response = await fetch(`${base}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-amz-json-1.0',
      'x-amz-target': `AmazonSQS.${action}`,
    },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function postJson(base: string, path: string, body: unknown): Promise<SqsReply> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function kafkaConfig(dir: string): ReturnType<typeof parseUserConfig> {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    mqs: {
      kafka: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        tenant: 'default',
        requireSasl: false,
        users: [{ username: 'producer', password: 'mqs-secret' }],
        tls: { port: 0, key: SERVER_KEY, cert: SERVER_CERT, ca: CA_PEM.toString('utf8') },
      },
    },
  });
}

async function start(dir: string): Promise<{ server: NovaServer; base: string; kafkaPort: number; tlsPort: number }> {
  const config = kafkaConfig(dir);
  const server = createNovaServer(config);
  const info = await server.listen();
  assert.ok(info.kafka !== undefined);
  assert.ok(info.kafka.tls !== undefined);
  return {
    server,
    base: `http://${info.host}:${info.port}`,
    kafkaPort: info.kafka.port,
    tlsPort: info.kafka.tls.port,
  };
}

test('mqs kafka wire and mtls project onto the shared queue log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-kafka-http-'));
  await assert.rejects(
    Promise.resolve().then(() =>
      parseUserConfig({
        dataDir: dir,
        mqs: {
          kafka: {
            enabled: true,
            tls: {
              key: SERVER_KEY,
              cert: readFileSync(join(fixtureDir, 'client.pem'), 'utf8'),
              ca: CA_PEM.toString('utf8'),
            },
            users: [{ username: 'producer', password: 'mqs-secret' }],
          },
        },
      }),
    ),
    { message: 'mqs.kafka.tls.cert: does not match mqs.kafka.tls.key' },
  );
  const running = await start(dir);
  try {
    const { base, kafkaPort, tlsPort } = running;
    const created = await sqs(base, 'CreateQueue', { QueueName: 'orders' });
    assert.equal(created.status, 200);
    const queueUrl = created.body['QueueUrl'] as string;
    const subscription = await postJson(base, '/v1/projects/default/subscriptions/sub-kafka', {
      topic: 'orders',
      ackDeadlineSeconds: 30,
    });
    assert.equal(subscription.status, 200);

    const plain = await connectPlain(kafkaPort);
    try {
      const createdTopic = await plain.request(19, 0, createTopicsBody(['orders']));
      assert.equal(createdTopic.i32(), 1);
      assert.equal(createdTopic.str(), 'orders');
      assert.equal(createdTopic.i16(), 0);

      const produced = parseProduce(await plain.request(0, 2, produceBody('orders', ['from-kafka'])), 2);
      assert.equal(produced[0]!.errorCode, 0);
      assert.equal(produced[0]!.baseOffset, 0);

      const received = await sqs(base, 'ReceiveMessage', {
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
      });
      const firstBatch = received.body['Messages'] as { Body: string }[];
      assert.deepEqual(firstBatch.map((message) => message.Body), ['from-kafka']);

      const sent = await sqs(base, 'SendMessage', {
        QueueUrl: queueUrl,
        MessageBody: 'from-sqs',
      });
      assert.equal(sent.status, 200);

      const fetched = parseFetch(await plain.request(1, 2, fetchBody('orders', 0)), 2);
      assert.deepEqual(fetched[0]!.values, ['from-kafka', 'from-sqs']);
      assert.equal(fetched[0]!.highWatermark, 2);
      assert.equal(fetched[0]!.errorCode, 0);
    } finally {
      plain.close();
    }

    await expectTlsRejected(tlsPort, {});
    await expectTlsRejected(tlsPort, { cert: OTHER_CLIENT_CERT, key: OTHER_CLIENT_KEY });

    const secure = await connectTls(tlsPort, { cert: CLIENT_CERT, key: CLIENT_KEY });
    try {
      const gated = parseProduce(
        await secure.client.request(0, 2, produceBody('orders', ['pre-sasl'])),
        2,
      );
      assert.equal(gated[0]!.errorCode, 34);

      const handshake = await secure.client.request(17, 0, new Writer().str('PLAIN').build());
      assert.equal(handshake.i16(), 0);
      assert.equal(handshake.i32(), 1);
      assert.equal(handshake.str(), 'PLAIN');

      const rejected = await secure.client.request(
        36,
        0,
        new Writer().bytes(Buffer.from('\0producer\0wrong', 'utf8')).build(),
      );
      assert.equal(rejected.i16(), 58);

      const accepted = await secure.client.request(
        36,
        0,
        new Writer().bytes(Buffer.from('\0producer\0mqs-secret', 'utf8')).build(),
      );
      assert.equal(accepted.i16(), 0);
      assert.equal(accepted.str(), null);
      assert.equal(accepted.bytes()!.length, 0);

      const meta = parseMetadata(await secure.client.request(3, 1, metadataBody('orders')));
      assert.equal(meta.brokerPort, tlsPort);
      assert.equal(meta.errorCode, 29);
      assert.deepEqual(meta.topics, [{ name: 'orders', errorCode: 29 }]);

      const deniedCreate = await secure.client.request(19, 0, createTopicsBody(['approvals']));
      assert.equal(deniedCreate.i32(), 1);
      assert.equal(deniedCreate.str(), 'approvals');
      assert.equal(deniedCreate.i16(), 29);
      assert.equal(deniedCreate.str(), 'not authorized');
      const deniedOffsets = parseListOffsets(await secure.client.request(2, 1, listOffsetsBody('orders')));
      assert.deepEqual(deniedOffsets, [{ errorCode: 29, offset: -1 }]);

      const denied = parseProduce(
        await secure.client.request(0, 2, produceBody('orders', ['from-tls-denied'])),
        2,
      );
      assert.equal(denied[0]!.errorCode, 29);
      assert.equal(denied[0]!.baseOffset, -1);

      const bound = await postJson(base, '/control/mqs/bindings', {
        items: [
          {
            roleId: 'producer',
            resourceId: 'mqs.queue:default:orders',
            operationSet: ['mqs.queue:send', 'mqs.queue:describe'],
          },
        ],
      });
      assert.equal(bound.status, 201);
      assert.deepEqual(bound.body['results'], { code: 'OK', materialized: 1 });

      const visibleMeta = parseMetadata(await secure.client.request(3, 1, metadataBody('orders')));
      assert.deepEqual(visibleMeta.topics, [{ name: 'orders', errorCode: 0 }]);
      const visibleOffsets = parseListOffsets(await secure.client.request(2, 1, listOffsetsBody('orders')));
      assert.deepEqual(visibleOffsets, [{ errorCode: 0, offset: 2 }]);

      const produced = parseProduce(
        await secure.client.request(0, 2, produceBody('orders', ['from-tls'])),
        2,
      );
      assert.equal(produced[0]!.errorCode, 0);
      assert.equal(produced[0]!.baseOffset, 2);

      const registered = await postJson(base, '/control/mqs/resources', {
        resourceId: 'mqs.queue:default:approvals',
        kind: 'mqs.queue',
        attributes: { queue: 'approvals' },
      });
      assert.equal(registered.status, 201);
      const createBound = await postJson(base, '/control/mqs/bindings', {
        items: [
          {
            roleId: 'producer',
            resourceId: 'mqs.queue:default:approvals',
            operationSet: ['mqs.queue:create'],
          },
        ],
      });
      assert.equal(createBound.status, 201);
      const createdApproval = await secure.client.request(19, 0, createTopicsBody(['approvals']));
      assert.equal(createdApproval.i32(), 1);
      assert.equal(createdApproval.str(), 'approvals');
      assert.equal(createdApproval.i16(), 0);
    } finally {
      secure.client.close();
    }

    const pulled = await postJson(base, '/v1/projects/default/subscriptions/sub-kafka:pull', {
      maxMessages: 10,
    });
    const pulledMessages = (pulled.body['results'] as { messages: { body: string }[] }).messages;
    assert.deepEqual(
      pulledMessages.map((message) => message.body),
      ['from-kafka', 'from-sqs', 'from-tls'],
    );

    const receivedAgain = await sqs(base, 'ReceiveMessage', {
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
    });
    const secondBatch = receivedAgain.body['Messages'] as { Body: string }[];
    assert.deepEqual(
      secondBatch.map((message) => message.Body).sort(),
      ['from-sqs', 'from-tls'],
    );
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mqs kafka queues and produced records survive a server restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-kafka-restart-'));
  try {
    const first = await start(dir);
    const firstClient = await connectPlain(first.kafkaPort);
    try {
      const created = await firstClient.request(19, 0, createTopicsBody(['persist']));
      assert.equal(created.i16(), 0);
      const produced = parseProduce(
        await firstClient.request(0, 2, produceBody('persist', ['kept-kafka'])),
        2,
      );
      assert.equal(produced[0]!.errorCode, 0);
    } finally {
      firstClient.close();
      await first.server.close();
    }

    const second = await start(dir);
    try {
      const secondClient = await connectPlain(second.kafkaPort);
      try {
        const fetched = parseFetch(await secondClient.request(1, 2, fetchBody('persist', 0)), 2);
        assert.deepEqual(fetched[0]!.values, ['kept-kafka']);
        assert.equal(fetched[0]!.highWatermark, 1);
      } finally {
        secondClient.close();
      }
    } finally {
      await second.server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
