import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

const SALT_BASE64 = 'W22ZaJ0SNY7soEsUEjb6gQ==';

interface PgMessage {
  readonly type: string;
  readonly payload: Buffer;
}

function cstr(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
}

function int32(value: number): Buffer {
  const out = Buffer.allocUnsafe(4);
  out.writeInt32BE(value, 0);
  return out;
}

function int16(value: number): Buffer {
  const out = Buffer.allocUnsafe(2);
  out.writeInt16BE(value, 0);
  return out;
}

class PgClient {
  readonly socket: Socket;
  #pending: Buffer = Buffer.alloc(0);
  #closed = false;
  #waiters: (() => void)[] = [];

  constructor(port: number) {
    this.socket = connect({ host: '127.0.0.1', port });
    this.socket.on('data', (chunk: Buffer) => {
      this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
      this.#wake();
    });
    this.socket.on('close', () => {
      this.#closed = true;
      this.#wake();
    });
    this.socket.on('error', () => {
      this.#closed = true;
      this.#wake();
    });
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) waiter();
  }

  async #fill(min: number): Promise<void> {
    const deadline = Date.now() + 4000;
    while (this.#pending.length < min) {
      if (this.#closed) throw new Error('connection closed');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for ${min} bytes`);
      await new Promise<void>((resolve, reject) => {
        const onWake = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          this.#waiters = this.#waiters.filter((entry) => entry !== onWake);
          reject(new Error('timed out waiting for server data'));
        }, remaining);
        this.#waiters.push(onWake);
      });
    }
  }

  async readByte(): Promise<string> {
    await this.#fill(1);
    const value = String.fromCharCode(this.#pending[0]!);
    this.#pending = this.#pending.subarray(1);
    return value;
  }

  async readMessage(): Promise<PgMessage> {
    await this.#fill(5);
    const type = String.fromCharCode(this.#pending[0]!);
    const length = this.#pending.readInt32BE(1);
    await this.#fill(1 + length);
    const payload = Buffer.from(this.#pending.subarray(5, 1 + length));
    this.#pending = this.#pending.subarray(1 + length);
    return { type, payload };
  }

  async readUntilReady(): Promise<PgMessage[]> {
    const collected: PgMessage[] = [];
    for (;;) {
      const message = await this.readMessage();
      collected.push(message);
      if (message.type === 'Z') return collected;
    }
  }

  async waitClosed(maxWaitMs = 4000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (!this.#closed) {
      if (Date.now() > deadline) throw new Error('connection did not close');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 20);
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  writeRaw(buffer: Buffer): void {
    this.socket.write(buffer);
  }

  sendStartup(params: Readonly<Record<string, string>>): void {
    const parts: Buffer[] = [int32(196608)];
    for (const [key, value] of Object.entries(params)) parts.push(cstr(key), cstr(value));
    parts.push(Buffer.from([0]));
    const body = Buffer.concat(parts);
    this.socket.write(Buffer.concat([int32(4 + body.length), body]));
  }

  sendSSLRequest(): void {
    const out = Buffer.alloc(8);
    out.writeInt32BE(8, 0);
    out.writeInt32BE(80877103, 4);
    this.socket.write(out);
  }

  sendGSSENCRequest(): void {
    const out = Buffer.alloc(8);
    out.writeInt32BE(8, 0);
    out.writeInt32BE(80877104, 4);
    this.socket.write(out);
  }

  sendCancel(pid: number, secret: number): void {
    const out = Buffer.alloc(16);
    out.writeInt32BE(16, 0);
    out.writeInt32BE(80877102, 4);
    out.writeInt32BE(pid, 8);
    out.writeInt32BE(secret, 12);
    this.socket.write(out);
  }

  send(type: string, payload: Buffer): void {
    this.socket.write(Buffer.concat([Buffer.from(type, 'ascii'), int32(4 + payload.length), payload]));
  }

  sendQuery(sql: string): void {
    this.send('Q', cstr(sql));
  }

  sendParse(name: string, query: string, oids: readonly number[] = []): void {
    const parts = [cstr(name), cstr(query), int16(oids.length)];
    for (const oid of oids) parts.push(int32(oid));
    this.send('P', Buffer.concat(parts));
  }

  sendBind(
    portal: string,
    statement: string,
    params: readonly (string | null)[] = [],
    options: { readonly paramFormats?: readonly number[]; readonly resultFormats?: readonly number[] } = {},
  ): void {
    const parts: Buffer[] = [cstr(portal), cstr(statement)];
    const paramFormats = options.paramFormats ?? [];
    parts.push(int16(paramFormats.length));
    for (const code of paramFormats) parts.push(int16(code));
    parts.push(int16(params.length));
    for (const value of params) {
      if (value === null) {
        parts.push(int32(-1));
      } else {
        const bytes = Buffer.from(value, 'utf8');
        parts.push(int32(bytes.length), bytes);
      }
    }
    const resultFormats = options.resultFormats ?? [];
    parts.push(int16(resultFormats.length));
    for (const code of resultFormats) parts.push(int16(code));
    this.send('B', Buffer.concat(parts));
  }

  sendDescribe(kind: 'S' | 'P', name: string): void {
    this.send('D', Buffer.concat([Buffer.from(kind, 'ascii'), cstr(name)]));
  }

  sendExecute(portal: string, maxRows = 0): void {
    this.send('E', Buffer.concat([cstr(portal), int32(maxRows)]));
  }

  sendClose(kind: 'S' | 'P', name: string): void {
    this.send('C', Buffer.concat([Buffer.from(kind, 'ascii'), cstr(name)]));
  }

  sendSync(): void {
    this.send('S', Buffer.alloc(0));
  }

  sendFlush(): void {
    this.send('H', Buffer.alloc(0));
  }

  sendTerminate(): void {
    this.send('X', Buffer.alloc(0));
  }

  destroy(): void {
    this.socket.destroy();
  }
}

function fieldsOf(payload: Buffer): Record<string, string> {
  const fields: Record<string, string> = {};
  let offset = 0;
  while (offset < payload.length) {
    const code = String.fromCharCode(payload[offset]!);
    offset += 1;
    if (code === '\0') break;
    const end = payload.indexOf(0, offset);
    fields[code] = payload.subarray(offset, end).toString('utf8');
    offset = end + 1;
  }
  return fields;
}

function dataRowValues(payload: Buffer): (string | null)[] {
  const count = payload.readInt16BE(0);
  const values: (string | null)[] = [];
  let offset = 2;
  for (let index = 0; index < count; index += 1) {
    const length = payload.readInt32BE(offset);
    offset += 4;
    if (length === -1) {
      values.push(null);
      continue;
    }
    values.push(payload.subarray(offset, offset + length).toString('utf8'));
    offset += length;
  }
  return values;
}

function rowDescriptionColumns(payload: Buffer): { name: string; oid: number }[] {
  const count = payload.readInt16BE(0);
  const columns: { name: string; oid: number }[] = [];
  let offset = 2;
  for (let index = 0; index < count; index += 1) {
    const end = payload.indexOf(0, offset);
    const name = payload.subarray(offset, end).toString('utf8');
    offset = end + 1;
    const oid = payload.readInt32BE(offset + 6);
    offset += 18;
    columns.push({ name, oid });
  }
  return columns;
}

function parameterOids(payload: Buffer): number[] {
  const count = payload.readInt16BE(0);
  const oids: number[] = [];
  for (let index = 0; index < count; index += 1) {
    oids.push(payload.readInt32BE(2 + index * 4));
  }
  return oids;
}

interface HttpResult {
  readonly status: number;
  readonly json: Record<string, unknown> | null;
}

async function httpCall(base: string, method: string, path: string, body?: unknown): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    json: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>),
  };
}

interface TestEnv {
  readonly server: NovaServer;
  readonly dir: string;
  readonly httpBase: string;
  readonly pgPort: number;
  close(): Promise<void>;
}

async function startPg(options: {
  readonly users?: readonly unknown[];
  readonly hba?: readonly string[];
  readonly seed?: boolean;
  readonly dir?: string;
} = {}): Promise<TestEnv> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'novadb-pg-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    pg: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      users: options.users ?? [
        { name: 'analyst', tenant: 'default', password: 'pencil', salt: SALT_BASE64, iterations: 4096 },
      ],
      hba: options.hba ?? ['host all all 127.0.0.1/32 trust'],
    },
  });
  const server = createNovaServer(config);
  const info = await server.listen();
  assert.ok(info.pg !== undefined);
  const env: TestEnv = {
    server,
    dir,
    httpBase: `http://${info.host}:${info.port}`,
    pgPort: info.pg.port,
    async close(): Promise<void> {
      await Promise.all([server.close(), server.close()]);
      if (options.dir === undefined) rmSync(dir, { recursive: true, force: true });
    },
  };
  if (options.seed !== false) await seedOrders(env);
  return env;
}

async function seedOrders(env: TestEnv): Promise<void> {
  const created = await httpCall(env.httpBase, 'POST', '/tables', {
    tableName: 'orders',
    key: { partitionKey: 'id' },
  });
  assert.equal(created.status, 202);
  const items: readonly [string, unknown][] = [
    ['a', { name: 'ann', amount: 10, active: true }],
    ['b', { name: 'bob', amount: 5, active: false }],
    ['c', { name: 'cat', amount: 20, active: true }],
  ];
  for (const [key, value] of items) {
    const put = await httpCall(env.httpBase, 'PUT', `/tables/orders/items/${key}`, value);
    assert.equal(put.status, 200);
  }
}

async function seedScalars(env: TestEnv): Promise<void> {
  const created = await httpCall(env.httpBase, 'POST', '/tables', {
    tableName: 'scalars',
    key: { partitionKey: 'id' },
  });
  assert.equal(created.status, 202);
  assert.equal((await httpCall(env.httpBase, 'PUT', '/tables/scalars/items/s1', 'plain')).status, 200);
  assert.equal((await httpCall(env.httpBase, 'PUT', '/tables/scalars/items/s2', 5)).status, 200);
  assert.equal((await httpCall(env.httpBase, 'PUT', '/tables/scalars/items/s3', { note: 'obj' })).status, 200);
}

async function httpQuery(env: TestEnv, text: string, tables: readonly string[]): Promise<Record<string, unknown>> {
  const response = await httpCall(env.httpBase, 'POST', '/queries', { lang: 'sql', text, tables });
  assert.equal(response.status, 200);
  const envelope = response.json!;
  return envelope.results as Record<string, unknown>;
}

async function connectTrusted(port: number, user = 'analyst'): Promise<{
  readonly client: PgClient;
  readonly pid: number;
  readonly secret: number;
  readonly startup: PgMessage[];
}> {
  const client = new PgClient(port);
  client.sendStartup({ user, database: 'novadb', application_name: 'pg-test' });
  const first = await client.readMessage();
  assert.equal(first.type, 'R');
  assert.equal(first.payload.readInt32BE(0), 0);
  const startup = await client.readUntilReady();
  let pid = 0;
  let secret = 0;
  for (const message of startup) {
    if (message.type === 'K') {
      pid = message.payload.readInt32BE(0);
      secret = message.payload.readInt32BE(4);
    }
  }
  return { client, pid, secret, startup };
}

test('startup negotiation, hba rejection and malformed startup packets', async () => {
  const env = await startPg();
  try {
    const client = new PgClient(env.pgPort);
    client.sendSSLRequest();
    assert.equal(await client.readByte(), 'N');
    client.sendGSSENCRequest();
    assert.equal(await client.readByte(), 'N');
    client.sendStartup({ user: 'analyst', database: 'novadb', application_name: 'psql' });
    const ok = await client.readMessage();
    assert.equal(ok.type, 'R');
    assert.equal(ok.payload.readInt32BE(0), 0);
    const startup = await client.readUntilReady();
    const status: Record<string, string> = {};
    for (const message of startup) {
      if (message.type !== 'S') continue;
      const keyEnd = message.payload.indexOf(0);
      const key = message.payload.subarray(0, keyEnd).toString('utf8');
      const valueEnd = message.payload.indexOf(0, keyEnd + 1);
      status[key] = message.payload.subarray(keyEnd + 1, valueEnd).toString('utf8');
    }
    assert.equal(status.server_version, '18.0');
    assert.equal(status.client_encoding, 'UTF8');
    assert.equal(status.application_name, 'psql');
    assert.equal(status.session_authorization, 'analyst');
    const keyData = startup.find((message) => message.type === 'K')!;
    assert.ok(keyData.payload.readInt32BE(0) >= 10_000);
    assert.ok(keyData.payload.readInt32BE(4) > 0);
    client.sendTerminate();
    await client.waitClosed();

    const wrongDb = new PgClient(env.pgPort);
    wrongDb.sendStartup({ user: 'analyst', database: 'other' });
    const dbError = fieldsOf((await wrongDb.readMessage()).payload);
    assert.equal(dbError.C, '3D000');
    assert.equal(dbError.S, 'FATAL');
    await wrongDb.waitClosed();

    const noUser = new PgClient(env.pgPort);
    noUser.sendStartup({ database: 'novadb' });
    const userError = fieldsOf((await noUser.readMessage()).payload);
    assert.equal(userError.C, '42501');
    await noUser.waitClosed();

    const missingDb = new PgClient(env.pgPort);
    missingDb.sendStartup({ user: 'analyst' });
    const missingDbError = fieldsOf((await missingDb.readMessage()).payload);
    assert.equal(missingDbError.C, '3D000');
    assert.match(missingDbError.M ?? '', /database "analyst" does not exist/);
    await missingDb.waitClosed();

    const ghost = new PgClient(env.pgPort);
    ghost.sendStartup({ user: 'ghost', database: 'novadb' });
    const ghostError = fieldsOf((await ghost.readMessage()).payload);
    assert.equal(ghostError.C, '42501');
    assert.match(ghostError.M ?? '', /authentication failed for user "ghost"/);
    await ghost.waitClosed();

    const badProtocol = new PgClient(env.pgPort);
    const invalid = Buffer.alloc(8);
    invalid.writeInt32BE(8, 0);
    invalid.writeInt32BE(9999, 4);
    badProtocol.writeRaw(invalid);
    const protocolError = fieldsOf((await badProtocol.readMessage()).payload);
    assert.equal(protocolError.C, '0A000');
    assert.equal(protocolError.S, 'FATAL');
    await badProtocol.waitClosed();

    const rules = await startPg({
      hba: [
        'host all bob 127.0.0.1/32 reject',
        'host all carol 127.0.0.1/32 ldap',
        'hostssl all all 127.0.0.1/32 trust',
      ],
      seed: false,
    });
    try {
      const rejected = new PgClient(rules.pgPort);
      rejected.sendStartup({ user: 'bob', database: 'novadb' });
      const rejectedError = fieldsOf((await rejected.readMessage()).payload);
      assert.equal(rejectedError.C, '42501');
      assert.match(rejectedError.M ?? '', /rejects connection/);
      await rejected.waitClosed();

      const delegate = new PgClient(rules.pgPort);
      delegate.sendStartup({ user: 'carol', database: 'novadb' });
      const delegateError = fieldsOf((await delegate.readMessage()).payload);
      assert.equal(delegateError.C, '42501');
      assert.match(delegateError.M ?? '', /authentication method ldap is not enabled/);
      await delegate.waitClosed();

      const noEntry = new PgClient(rules.pgPort);
      noEntry.sendStartup({ user: 'analyst', database: 'novadb' });
      const noEntryError = fieldsOf((await noEntry.readMessage()).payload);
      assert.equal(noEntryError.C, '42501');
      assert.match(noEntryError.M ?? '', /no pg_hba\.conf entry/);
      await noEntry.waitClosed();
    } finally {
      await rules.close();
    }
  } finally {
    await env.close();
  }
});

test('trust session renders rows, envelope notice and matches HTTP results', async () => {
  const env = await startPg();
  try {
    await seedScalars(env);
    const httpOrders = await httpQuery(env, 'SELECT * FROM orders', ['orders']);
    const { client } = await connectTrusted(env.pgPort);

    client.sendQuery('SELECT * FROM orders;');
    const first = await client.readMessage();
    assert.equal(first.type, 'T');
    assert.deepEqual(rowDescriptionColumns(first.payload), [
      { name: 'name', oid: 25 },
      { name: 'amount', oid: 20 },
      { name: 'active', oid: 16 },
    ]);
    const second = await client.readMessage();
    assert.deepEqual(dataRowValues(second.payload), ['ann', '10', 't']);
    const third = await client.readMessage();
    assert.deepEqual(dataRowValues(third.payload), ['bob', '5', 'f']);
    const fourth = await client.readMessage();
    assert.deepEqual(dataRowValues(fourth.payload), ['cat', '20', 't']);
    const notice = await client.readMessage();
    assert.equal(notice.type, 'N');
    const noticeFields = fieldsOf(notice.payload);
    assert.equal(noticeFields.S, 'NOTICE');
    assert.equal(noticeFields.C, '00000');
    assert.equal(noticeFields.M, 'novadb.envelope');
    const decoded = JSON.parse(noticeFields.D!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(decoded).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
    assert.deepEqual(decoded.results, httpOrders);
    assert.equal(decoded.applied, env.server.engine.lsn);
    assert.equal(decoded.degraded, false);
    const checks = decoded.checks as Record<string, unknown>;
    assert.equal(checks.readBarrier, 'READ_INDEX');
    assert.deepEqual(checks.perGroupWatermark, [
      { groupId: '1', lsn: env.server.engine.lsn, ok: true },
    ]);
    assert.equal(checks.snapshot, 'GROUP_SNAPSHOT');
    assert.match(String(checks.resultDigest), /^sha256:[0-9a-f]{64}$/);
    const capabilities = await httpCall(env.httpBase, 'GET', '/capabilities');
    assert.deepEqual(checks.capabilities, (capabilities.json!.results as Record<string, unknown>).capabilities);
    const explain = decoded.explain as Record<string, unknown>;
    assert.equal(explain.via, 'pgwire');
    assert.equal(explain.projection, 'native');
    assert.equal(explain.watermark, env.server.engine.lsn);
    const tag = await client.readMessage();
    assert.equal(tag.type, 'C');
    assert.equal(tag.payload.subarray(0, tag.payload.length - 1).toString('utf8'), 'SELECT 3');
    const ready = await client.readMessage();
    assert.equal(ready.type, 'Z');
    assert.equal(ready.payload.toString('ascii'), 'I');

    client.sendQuery('SELECT * FROM orders');
    const again = await client.readUntilReady();
    assert.deepEqual(
      again.map((message) => message.payload),
      [first.payload, second.payload, third.payload, fourth.payload, notice.payload, tag.payload, ready.payload],
    );

    client.sendQuery('SELECT name, missing FROM orders WHERE amount > 5');
    const projection = await client.readUntilReady();
    assert.deepEqual(rowDescriptionColumns(projection[0]!.payload), [
      { name: 'name', oid: 25 },
      { name: 'missing', oid: 25 },
    ]);
    assert.deepEqual(dataRowValues(projection[1]!.payload), ['ann', null]);
    assert.deepEqual(dataRowValues(projection[2]!.payload), ['cat', null]);
    assert.equal(projection[3]!.type, 'N');
    assert.equal(
      projection[4]!.payload.subarray(0, projection[4]!.payload.length - 1).toString('utf8'),
      'SELECT 2',
    );

    client.sendQuery('SELECT COUNT(*) FROM orders');
    const aggregate = await client.readUntilReady();
    assert.deepEqual(rowDescriptionColumns(aggregate[0]!.payload), [{ name: 'count', oid: 20 }]);
    assert.deepEqual(dataRowValues(aggregate[1]!.payload), ['3']);
    assert.equal(aggregate[3]!.type, 'C');

    client.sendQuery('SELECT * FROM orders WHERE amount > 100');
    const emptyStar = await client.readUntilReady();
    assert.deepEqual(rowDescriptionColumns(emptyStar[0]!.payload), []);
    assert.equal(emptyStar[1]!.type, 'N');
    assert.equal(emptyStar[2]!.payload.subarray(0, emptyStar[2]!.payload.length - 1).toString('utf8'), 'SELECT 0');

    client.sendQuery('SELECT name FROM orders WHERE amount > 100');
    const emptyNamed = await client.readUntilReady();
    assert.deepEqual(rowDescriptionColumns(emptyNamed[0]!.payload), [{ name: 'name', oid: 25 }]);
    assert.equal(emptyNamed[1]!.type, 'N');

    client.sendQuery('SELECT * FROM scalars');
    const scalars = await client.readUntilReady();
    assert.deepEqual(rowDescriptionColumns(scalars[0]!.payload), [{ name: 'value', oid: 25 }]);
    assert.deepEqual(dataRowValues(scalars[1]!.payload), ['plain']);
    assert.deepEqual(dataRowValues(scalars[2]!.payload), ['5']);
    assert.deepEqual(dataRowValues(scalars[3]!.payload), ['{"note":"obj"}']);

    client.sendQuery('SELECT * FROM orders LIMIT 1');
    const limited = await client.readUntilReady();
    assert.deepEqual(dataRowValues(limited[1]!.payload), ['ann', '10', 't']);

    client.sendQuery('-- note\n/* block */ SELECT name FROM orders WHERE amount > 5');
    const comments = await client.readUntilReady();
    assert.equal(comments[0]!.type, 'T');

    const errors: readonly [string, string][] = [
      ['INSERT INTO orders VALUES (1)', '25006'],
      ['UPDATE orders SET name = \'x\'', '25006'],
      ['DELETE FROM orders', '25006'],
      ['CREATE TABLE t (a int)', '25006'],
      ['CALL proc()', '25006'],
      ['COPY "orders" TO STDOUT', '0A000'],
      ['SHOW ALL', '0A000'],
      ['LISTEN channel', '0A000'],
      ['EXPLAIN SELECT * FROM orders', '0A000'],
      ['WITH x AS (SELECT 1) SELECT * FROM x', '0A000'],
      ['SELECT FROM', '0A000'],
      ['SELECT * FROM ghost', '42P01'],
      ['FROBNICATE orders', '42601'],
      ['-- only a comment', '42601'],
      ['SET x =', '42601'],
    ];
    for (const [sql, code] of errors) {
      client.sendQuery(sql);
      const failure = await client.readMessage();
      assert.equal(failure.type, 'E', sql);
      const fields = fieldsOf(failure.payload);
      assert.equal(fields.C, code, sql);
      assert.equal(fields.S, 'ERROR', sql);
      assert.equal((fields.D ?? '').includes('    at '), false);
      const done = await client.readMessage();
      assert.equal(done.type, 'Z', sql);
      assert.equal(done.payload.toString('ascii'), 'I');
    }

    client.sendQuery(';');
    const emptyQuery = await client.readUntilReady();
    assert.equal(emptyQuery[0]!.type, 'I');
    assert.equal(emptyQuery[1]!.type, 'Z');

    client.sendQuery('SELECT name FROM orders WHERE amount > 5');
    const afterErrors = await client.readUntilReady();
    assert.equal(afterErrors.filter((message) => message.type === 'D').length, 2);

    client.sendQuery('/*+ novadb.scope=ALL_GROUPS */ SELECT name FROM orders');
    const hinted = await client.readUntilReady();
    const hintedNotice = JSON.parse(fieldsOf(hinted.find((message) => message.type === 'N')!.payload).D!) as Record<string, unknown>;
    assert.equal((hintedNotice.results as Record<string, unknown>).snapshot, 'NON_GLOBAL_SNAPSHOT');

    client.sendQuery('/*+ novadb.max_stale_ms=500, novadb.unknown=1, novadb.api=NULL */ SELECT name FROM orders');
    const warnings = await client.readUntilReady();
    assert.equal(warnings[0]!.type, 'N');
    assert.equal(fieldsOf(warnings[0]!.payload).S, 'WARNING');
    assert.equal(fieldsOf(warnings[0]!.payload).C, '0A000');
    assert.ok(warnings.some((message) => message.type === 'D'));

    client.sendQuery('/*+ broken */ SELECT name FROM orders');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '42601');
    assert.equal((await client.readMessage()).type, 'Z');

    client.sendQuery('/*+ novadb.scope=FEDERATED */ SELECT name FROM orders');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '0A000');
    assert.equal((await client.readMessage()).type, 'Z');

    client.sendQuery('/*+ novadb.freshness=as_of */ SELECT name FROM orders');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '22023');
    assert.equal((await client.readMessage()).type, 'Z');

    client.sendTerminate();
    await client.waitClosed();
  } finally {
    await env.close();
  }
});

test('SCRAM-SHA-256 authentication succeeds and rejects bad exchanges', async () => {
  const env = await startPg({
    users: [{ name: 'analyst', tenant: 'default', password: 'pencil', salt: SALT_BASE64, iterations: 4096 }],
    hba: ['host all analyst 127.0.0.1/32 scram-sha-256'],
  });
  try {
    assert.equal(JSON.stringify(env.server.config).includes('pencil'), false);
    const record = env.server.config.pg.users[0]!;
    assert.deepEqual(Object.keys(record).sort(), ['name', 'scram', 'tenant']);
    assert.match(record.scram.storedKey, /^[A-Za-z0-9+/]{43}=$/);
    assert.match(record.scram.serverKey, /^[A-Za-z0-9+/]{43}=$/);

    const client = new PgClient(env.pgPort);
    client.sendStartup({ user: 'analyst', database: 'novadb' });
    const sasl = await client.readMessage();
    assert.equal(sasl.type, 'R');
    assert.equal(sasl.payload.readInt32BE(0), 10);
    const mechanism = sasl.payload.subarray(4, sasl.payload.indexOf(0, 4)).toString('utf8');
    assert.equal(mechanism, 'SCRAM-SHA-256');
    assert.equal(sasl.payload[sasl.payload.length - 1], 0);

    const clientNonce = 'rOprNGfwEbeRWgbNEkqO';
    const clientFirst = `n,,n=analyst,r=${clientNonce}`;
    client.send('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(Buffer.byteLength(clientFirst)), Buffer.from(clientFirst)]));
    const cont = await client.readMessage();
    assert.equal(cont.type, 'R');
    assert.equal(cont.payload.readInt32BE(0), 11);
    const serverFirst = cont.payload.subarray(4).toString('utf8');
    const attrs = new Map(serverFirst.split(',').map((part) => {
      const eq = part.indexOf('=');
      return [part.slice(0, eq), part.slice(eq + 1)];
    }));
    const combinedNonce = attrs.get('r')!;
    assert.ok(combinedNonce.startsWith(clientNonce));
    const salt = Buffer.from(attrs.get('s')!, 'base64');
    const iterations = Number(attrs.get('i'));
    assert.equal(iterations, 4096);
    const salted = pbkdf2Sync('pencil', salt, iterations, 32, 'sha256');
    const clientKey = createHmac('sha256', salted).update('Client Key').digest();
    const storedKey = createHash('sha256').update(clientKey).digest();
    const serverKey = createHmac('sha256', salted).update('Server Key').digest();
    const finalWithoutProof = `c=biws,r=${combinedNonce}`;
    const authMessage = `${clientFirst.slice(3)},${serverFirst},${finalWithoutProof}`;
    const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest();
    const proof = Buffer.alloc(32);
    for (let index = 0; index < 32; index += 1) proof[index] = clientKey[index]! ^ clientSignature[index]!;
    client.send('p', Buffer.from(`${finalWithoutProof},p=${proof.toString('base64')}`));
    const final = await client.readMessage();
    assert.equal(final.type, 'R');
    assert.equal(final.payload.readInt32BE(0), 12);
    const expectedServerSignature = createHmac('sha256', serverKey).update(authMessage).digest('base64');
    assert.equal(final.payload.subarray(4).toString('utf8'), `v=${expectedServerSignature}`);
    const ok = await client.readMessage();
    assert.equal(ok.type, 'R');
    assert.equal(ok.payload.readInt32BE(0), 0);
    const startup = await client.readUntilReady();
    assert.ok(startup.some((message) => message.type === 'K'));
    client.sendQuery('SELECT name FROM orders');
    const rows = await client.readUntilReady();
    assert.equal(rows.filter((message) => message.type === 'D').length, 3);
    client.sendTerminate();
    await client.waitClosed();

    const wrongPassword = new PgClient(env.pgPort);
    wrongPassword.sendStartup({ user: 'analyst', database: 'novadb' });
    await wrongPassword.readMessage();
    wrongPassword.send('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(clientFirst.length), Buffer.from(clientFirst)]));
    const wrongCont = await wrongPassword.readMessage();
    const wrongServerFirst = wrongCont.payload.subarray(4).toString('utf8');
    const wrongNonce = /(?:^|,)r=([^,]+)/.exec(wrongServerFirst)![1]!;
    const badProofFinal = `c=biws,r=${wrongNonce},p=${Buffer.alloc(32).toString('base64')}`;
    wrongPassword.send('p', Buffer.from(badProofFinal));
    const failed = fieldsOf((await wrongPassword.readMessage()).payload);
    assert.equal(failed.C, '42501');
    assert.match(failed.D ?? '', /authentication failed/);
    await wrongPassword.waitClosed();

    const badMechanism = new PgClient(env.pgPort);
    badMechanism.sendStartup({ user: 'analyst', database: 'novadb' });
    await badMechanism.readMessage();
    badMechanism.send('p', Buffer.concat([cstr('SCRAM-SHA-1'), int32(clientFirst.length), Buffer.from(clientFirst)]));
    assert.equal(fieldsOf((await badMechanism.readMessage()).payload).C, '42501');
    await badMechanism.waitClosed();

    const badFirst = new PgClient(env.pgPort);
    badFirst.sendStartup({ user: 'analyst', database: 'novadb' });
    await badFirst.readMessage();
    badFirst.send('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(4), Buffer.from('junk')]));
    const badFirstError = fieldsOf((await badFirst.readMessage()).payload);
    assert.equal(badFirstError.C, '42501');
    assert.match(badFirstError.D ?? '', /malformed client-first-message/);
    await badFirst.waitClosed();

    const truncated = new PgClient(env.pgPort);
    truncated.sendStartup({ user: 'analyst', database: 'novadb' });
    await truncated.readMessage();
    truncated.send('p', cstr('SCRAM-SHA-256'));
    const truncatedError = fieldsOf((await truncated.readMessage()).payload);
    assert.equal(truncatedError.C, '08P01');
    assert.equal(truncatedError.S, 'FATAL');
    await truncated.waitClosed();

    const badLength = new PgClient(env.pgPort);
    badLength.sendStartup({ user: 'analyst', database: 'novadb' });
    await badLength.readMessage();
    badLength.send('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(99), Buffer.from(clientFirst)]));
    assert.equal(fieldsOf((await badLength.readMessage()).payload).C, '08P01');
    await badLength.waitClosed();

    const wrongType = new PgClient(env.pgPort);
    wrongType.sendStartup({ user: 'analyst', database: 'novadb' });
    await wrongType.readMessage();
    wrongType.sendQuery('SELECT 1');
    const wrongTypeError = fieldsOf((await wrongType.readMessage()).payload);
    assert.equal(wrongTypeError.C, '08P01');
    assert.match(wrongTypeError.M ?? '', /expected SASL response/);
    await wrongType.waitClosed();

    const wrongUser = new PgClient(env.pgPort);
    wrongUser.sendStartup({ user: 'analyst', database: 'novadb' });
    await wrongUser.readMessage();
    const otherFirst = `n,,n=other,r=${clientNonce}`;
    wrongUser.send('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(otherFirst.length), Buffer.from(otherFirst)]));
    assert.equal(fieldsOf((await wrongUser.readMessage()).payload).C, '42501');
    await wrongUser.waitClosed();

    const ghost = new PgClient(env.pgPort);
    ghost.sendStartup({ user: 'ghost', database: 'novadb' });
    const ghostError = fieldsOf((await ghost.readMessage()).payload);
    assert.equal(ghostError.C, '42501');
    await ghost.waitClosed();
  } finally {
    await env.close();
  }
});

test('session variables, manifests, watermark and tenant binding', async () => {
  const env = await startPg();
  try {
    const manifestResponse = await httpCall(env.httpBase, 'GET', '/manifests');
    const manifests = (manifestResponse.json!.results as { manifests: Record<string, unknown>[] }).manifests;
    const manifestId = String(manifests[0]!.manifestId);
    const { client } = await connectTrusted(env.pgPort);

    client.sendQuery("SET novadb.freshness = 'bounded_stale'");
    const set = await client.readUntilReady();
    assert.equal(set[0]!.type, 'C');
    assert.equal(set[0]!.payload.subarray(0, set[0]!.payload.length - 1).toString('utf8'), 'SET');

    client.sendQuery('SET search_path = public');
    const unknown = await client.readUntilReady();
    assert.equal(unknown[0]!.type, 'N');
    assert.equal(fieldsOf(unknown[0]!.payload).C, '0A000');
    assert.match(fieldsOf(unknown[0]!.payload).M ?? '', /not recognized and is ignored/);
    assert.equal(unknown[1]!.type, 'C');

    client.sendQuery("SET application_name TO 'a''b'");
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SET novadb.max_stale_ms TO 500');
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery("SET client_encoding = 'utf-8'");
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery("SET TimeZone = 'UTC'");
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SET statement_timeout = 0');
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery("SET novadb.table = 'orders'");
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SET novadb.max_stale_ms = 250');
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SET novadb.max_stale_ms = NULL');
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery("SET novadb.api = 'sql'");
    assert.equal((await client.readUntilReady())[0]!.type, 'C');

    client.sendQuery("SET novadb.tenant = 'default'");
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery("SET novadb.tenant = 'other'");
    const tenantError = fieldsOf((await client.readMessage()).payload);
    assert.equal(tenantError.C, '42501');
    assert.match(tenantError.D ?? '', /E_TENANT_BOUND/);
    assert.equal((await client.readMessage()).type, 'Z');

    const invalidSets: readonly [string, string][] = [
      ['SET novadb.max_stale_ms = -1', '22023'],
      ["SET novadb.scope = 'WORLD'", '22023'],
      ["SET client_encoding = 'LATIN1'", '22023'],
      ['SET novadb.requested_watermark = -5', '22023'],
      ["SET novadb.table = ''", '22023'],
      ['SET novadb.manifest_id = 5', '22023'],
      ['SET TimeZone = 5', '22023'],
    ];
    for (const [sql, code] of invalidSets) {
      client.sendQuery(sql);
      assert.equal(fieldsOf((await client.readMessage()).payload).C, code, sql);
      assert.equal((await client.readMessage()).type, 'Z');
    }

    client.sendQuery('RESET novadb.freshness');
    assert.equal(
      (await client.readUntilReady())[0]!.payload.subarray(0, 6).toString('utf8'),
      'RESET\0',
    );
    client.sendQuery('RESET ALL');
    assert.equal((await client.readUntilReady())[0]!.type, 'C');

    client.sendQuery(`SET novadb.manifest_id = '${manifestId}'`);
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    const frozen = await client.readUntilReady();
    const frozenNotice = JSON.parse(fieldsOf(frozen.find((message) => message.type === 'N')!.payload).D!) as Record<string, unknown>;
    assert.equal((frozenNotice.results as Record<string, unknown>).snapshot, 'ARCHIVE_SNAPSHOT');
    assert.deepEqual((frozenNotice.results as Record<string, unknown>).manifestIds, [manifestId]);

    client.sendQuery("SET novadb.manifest_id = 'tm-missing'");
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '42P01');
    assert.equal((await client.readMessage()).type, 'Z');
    client.sendQuery('RESET ALL');
    await client.readUntilReady();

    client.sendQuery(`SET novadb.as_of = '${manifestId}'`);
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    assert.equal((await client.readUntilReady()).filter((message) => message.type === 'D').length, 3);
    client.sendQuery(`SET novadb.manifest_id = '${manifestId}'`);
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SET novadb.as_of = 1');
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '22023');
    assert.equal((await client.readMessage()).type, 'Z');
    client.sendQuery('RESET ALL');
    await client.readUntilReady();

    client.sendQuery('SET novadb.as_of = 1');
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '0A000');
    assert.equal((await client.readMessage()).type, 'Z');
    client.sendQuery("SET novadb.as_of = '123'");
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '0A000');
    assert.equal((await client.readMessage()).type, 'Z');
    client.sendQuery('SET novadb.as_of = 99999999999999999999');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '22023');
    assert.equal((await client.readMessage()).type, 'Z');
    client.sendQuery('RESET ALL');
    await client.readUntilReady();

    client.sendQuery(`SET novadb.requested_watermark = ${env.server.engine.lsn}`);
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    assert.equal((await client.readUntilReady()).filter((message) => message.type === 'D').length, 3);
    client.sendQuery(`SET novadb.requested_watermark = ${env.server.engine.lsn + 100}`);
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    const watermarkError = fieldsOf((await client.readMessage()).payload);
    assert.equal(watermarkError.C, '40001');
    assert.equal(watermarkError.S, 'ERROR');
    assert.match(watermarkError.H ?? '', /retry with the same idempotency key/);
    assert.equal((await client.readMessage()).type, 'Z');
    client.sendQuery('RESET ALL');
    await client.readUntilReady();

    client.sendQuery('SET novadb.scope = ALL_GROUPS');
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    const scoped = await client.readUntilReady();
    const scopedNotice = JSON.parse(fieldsOf(scoped.find((message) => message.type === 'N')!.payload).D!) as Record<string, unknown>;
    assert.equal((scopedNotice.results as Record<string, unknown>).snapshot, 'NON_GLOBAL_SNAPSHOT');
    client.sendQuery("SET novadb.scope = 'FEDERATED'");
    assert.equal((await client.readUntilReady())[0]!.type, 'C');
    client.sendQuery('SELECT name FROM orders');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '0A000');
    assert.equal((await client.readMessage()).type, 'Z');
    client.sendQuery('RESET ALL');
    await client.readUntilReady();

    client.sendQuery('/*+ novadb.manifest_id = NULL */ SELECT name FROM orders');
    const nullHint = await client.readUntilReady();
    assert.equal(nullHint.filter((message) => message.type === 'D').length, 3);

    client.sendTerminate();
    await client.waitClosed();

    const ghostEnv = await startPg({
      users: [
        { name: 'analyst', tenant: 'default', password: 'pencil', salt: SALT_BASE64, iterations: 4096 },
        { name: 'ghost', tenant: 'ghost', password: 'pencil', salt: SALT_BASE64, iterations: 4096 },
      ],
      hba: ['host all all 127.0.0.1/32 trust'],
    });
    try {
      const ghost = await connectTrusted(ghostEnv.pgPort, 'ghost');
      ghost.client.sendQuery('SELECT name FROM orders');
      const denied = fieldsOf((await ghost.client.readMessage()).payload);
      assert.equal(denied.C, '42501');
      assert.equal((await ghost.client.readMessage()).type, 'Z');
      ghost.client.destroy();
    } finally {
      await ghostEnv.close();
    }
  } finally {
    await env.close();
  }
});

test('extended query protocol covers parse, bind, describe, execute and Sync recovery', async () => {
  const env = await startPg();
  try {
    const { client } = await connectTrusted(env.pgPort);

    client.sendParse('', 'SELECT name, amount FROM orders WHERE amount > $1', [0]);
    assert.equal((await client.readMessage()).type, '1');
    client.sendDescribe('S', '');
    const described = await client.readMessage();
    assert.equal(described.type, 't');
    assert.deepEqual(parameterOids(described.payload), [25]);
    const describedRows = await client.readMessage();
    assert.deepEqual(rowDescriptionColumns(describedRows.payload), [
      { name: 'name', oid: 25 },
      { name: 'amount', oid: 25 },
    ]);
    client.sendBind('p1', '', ['10']);
    assert.equal((await client.readMessage()).type, '2');
    client.sendDescribe('P', 'p1');
    const portalDescription = await client.readMessage();
    assert.deepEqual(rowDescriptionColumns(portalDescription.payload), [
      { name: 'name', oid: 25 },
      { name: 'amount', oid: 20 },
    ]);
    client.sendExecute('p1');
    const row = await client.readMessage();
    assert.equal(row.type, 'D');
    assert.deepEqual(dataRowValues(row.payload), ['cat', '20']);
    assert.equal((await client.readMessage()).type, 'N');
    const complete = await client.readMessage();
    assert.equal(complete.payload.subarray(0, complete.payload.length - 1).toString('utf8'), 'SELECT 1');
    client.sendSync();
    assert.equal((await client.readMessage()).type, 'Z');

    client.sendParse('typed', 'SELECT name FROM orders WHERE amount > $1', [23]);
    await client.readMessage();
    client.sendDescribe('S', 'typed');
    assert.deepEqual(parameterOids((await client.readMessage()).payload), [23]);
    await client.readMessage();

    client.sendParse('names', 'SELECT name FROM orders');
    assert.equal((await client.readMessage()).type, '1');
    client.sendParse('names', 'SELECT name FROM orders');
    assert.equal((await client.readMessage()).type, '1');
    client.sendBind('big', 'names');
    assert.equal((await client.readMessage()).type, '2');
    client.sendExecute('big', 1);
    assert.equal((await client.readMessage()).type, 'D');
    assert.equal((await client.readMessage()).type, 's');
    client.sendExecute('big', 1);
    const secondRow = await client.readMessage();
    assert.deepEqual(dataRowValues(secondRow.payload), ['bob']);
    assert.equal((await client.readMessage()).type, 's');
    client.sendExecute('big', 0);
    assert.deepEqual(dataRowValues((await client.readMessage()).payload), ['cat']);
    assert.equal((await client.readMessage()).type, 'N');
    const finalOne = await client.readMessage();
    assert.equal(finalOne.payload.subarray(0, finalOne.payload.length - 1).toString('utf8'), 'SELECT 1');
    client.sendExecute('big', 0);
    assert.equal((await client.readMessage()).type, 'N');
    const exhausted = await client.readMessage();
    assert.equal(exhausted.payload.subarray(0, exhausted.payload.length - 1).toString('utf8'), 'SELECT 0');
    client.sendSync();
    assert.equal((await client.readMessage()).type, 'Z');

    client.sendParse('bin', 'SELECT name FROM orders WHERE amount > $1');
    await client.readMessage();
    client.sendBind('binp', 'bin', ['5'], { paramFormats: [1], resultFormats: [1] });
    const binaryNotice = await client.readMessage();
    assert.equal(binaryNotice.type, 'N');
    assert.equal(fieldsOf(binaryNotice.payload).C, '0A000');
    assert.equal(fieldsOf(binaryNotice.payload).S, 'WARNING');
    assert.equal((await client.readMessage()).type, '2');
    client.sendExecute('binp');
    const binRows: string[] = [];
    for (;;) {
      const message = await client.readMessage();
      if (message.type === 'D') binRows.push(...(dataRowValues(message.payload) as string[]));
      if (message.type === 'C') break;
    }
    assert.deepEqual(binRows, ['ann', 'cat']);
    client.sendSync();
    await client.readMessage();

    client.sendParse('star', 'SELECT * FROM orders');
    await client.readMessage();
    client.sendDescribe('S', 'star');
    assert.deepEqual(parameterOids((await client.readMessage()).payload), []);
    const starColumns = await client.readMessage();
    assert.deepEqual(rowDescriptionColumns(starColumns.payload), [
      { name: 'name', oid: 25 },
      { name: 'amount', oid: 20 },
      { name: 'active', oid: 16 },
    ]);
    client.sendParse('starparam', 'SELECT * FROM orders WHERE amount > $1');
    await client.readMessage();
    client.sendDescribe('S', 'starparam');
    assert.deepEqual(parameterOids((await client.readMessage()).payload), [25]);
    assert.equal((await client.readMessage()).type, 'n');
    client.sendParse('empty', '');
    assert.equal((await client.readMessage()).type, '1');
    client.sendDescribe('S', 'empty');
    const emptyParams = await client.readMessage();
    assert.deepEqual(parameterOids(emptyParams.payload), []);
    assert.equal((await client.readMessage()).type, 'n');
    client.sendBind('ep', 'empty');
    assert.equal((await client.readMessage()).type, '2');
    client.sendDescribe('P', 'ep');
    assert.equal((await client.readMessage()).type, 'n');
    client.sendExecute('ep');
    assert.equal((await client.readMessage()).type, 'I');
    client.sendSync();
    assert.equal((await client.readMessage()).type, 'Z');

    client.sendParse('one', 'SELECT name FROM orders WHERE amount > $1');
    await client.readMessage();
    client.sendParse('flagt', 'SELECT name FROM orders WHERE active = $1');
    await client.readMessage();
    client.sendBind('flagtp', 'flagt', ['true']);
    assert.equal((await client.readMessage()).type, '2');
    client.sendExecute('flagtp');
    const trueRows: (string | null)[][] = [];
    for (;;) {
      const message = await client.readMessage();
      if (message.type === 'D') trueRows.push(dataRowValues(message.payload));
      if (message.type === 'C') break;
    }
    assert.equal(trueRows.length, 2);
    client.sendSync();
    await client.readMessage();
    client.sendParse('flagf', 'SELECT name FROM orders WHERE active = $1');
    await client.readMessage();
    client.sendBind('flagfp', 'flagf', ['false']);
    assert.equal((await client.readMessage()).type, '2');
    client.sendExecute('flagfp');
    const falseRows: (string | null)[][] = [];
    for (;;) {
      const message = await client.readMessage();
      if (message.type === 'D') falseRows.push(dataRowValues(message.payload));
      if (message.type === 'C') break;
    }
    assert.deepEqual(falseRows, [['bob']]);
    client.sendSync();
    await client.readMessage();
    client.sendParse('byname', 'SELECT name FROM orders WHERE name = $1');
    await client.readMessage();
    client.sendBind('bynamep', 'byname', ['ann']);
    assert.equal((await client.readMessage()).type, '2');
    client.sendExecute('bynamep');
    const nameRows: (string | null)[][] = [];
    for (;;) {
      const message = await client.readMessage();
      if (message.type === 'D') nameRows.push(dataRowValues(message.payload));
      if (message.type === 'C') break;
    }
    assert.deepEqual(nameRows, [['ann']]);
    client.sendSync();
    await client.readMessage();
    client.sendParse('range', 'SELECT name FROM orders WHERE amount > $1 AND amount < $2');
    await client.readMessage();
    client.sendBind('rangep', 'range', ['5', '25'], { paramFormats: [0, 0] });
    assert.equal((await client.readMessage()).type, '2');
    client.sendExecute('rangep');
    const rangeRows: (string | null)[][] = [];
    for (;;) {
      const message = await client.readMessage();
      if (message.type === 'D') rangeRows.push(dataRowValues(message.payload));
      if (message.type === 'C') break;
    }
    assert.deepEqual(rangeRows, [['ann'], ['cat']]);
    client.sendSync();
    await client.readMessage();
    client.sendParse('nulls', 'SELECT name FROM orders WHERE amount > $1');
    await client.readMessage();
    client.sendBind('nullp', 'nulls', [null]);
    assert.equal((await client.readMessage()).type, '2');
    client.sendExecute('nullp');
    const nullRows: (string | null)[][] = [];
    for (;;) {
      const message = await client.readMessage();
      if (message.type === 'D') nullRows.push(dataRowValues(message.payload));
      if (message.type === 'C') break;
    }
    assert.equal(nullRows.length, 0);
    client.sendSync();
    await client.readMessage();

    const errorCases: readonly [() => void, string][] = [
      [() => client.sendBind('p', 'ghost-statement'), '26000'],
      [() => client.sendBind('p', 'one', ['1', '2']), '22023'],
      [() => client.sendBind('p', 'one', ['1'], { paramFormats: [0, 0] }), '22023'],
      [() => client.sendBind('p', 'one', ['1'], { paramFormats: [2] }), '22023'],
      [() => client.sendBind('p', 'one', ['1'], { resultFormats: [2] }), '22023'],
      [() => client.sendParse('x', 'SET novadb.scope = GROUP'), '0A000'],
      [() => client.sendParse('x', 'INSERT INTO orders VALUES (1)'), '25006'],
      [() => client.sendParse('x', 'SELECT 1'), '0A000'],
      [() => client.sendParse('x', 'SELECT * FROM orders WHERE amount > $abc'), '42601'],
      [() => client.sendParse('x', 'SELECT * FROM orders WHERE amount > $0'), '42601'],
      [() => client.sendParse('x', 'SELECT * FROM orders WHERE amount > $70000'), '22023'],
      [() => client.sendParse('x', 'SELECT * FROM orders WHERE amount > $1', [0, 0]), '22023'],
      [() => client.sendDescribe('S', 'nope'), '26000'],
      [() => client.sendDescribe('P', 'nope'), '34000'],
      [() => client.sendExecute('nope'), '34000'],
    ];
    for (const [action, code] of errorCases) {
      action();
      const failure = await client.readMessage();
      assert.equal(failure.type, 'E', code);
      assert.equal(fieldsOf(failure.payload).C, code);
      client.sendSync();
      const ready = await client.readMessage();
      assert.equal(ready.type, 'Z');
    }

    client.sendParse('badtable', 'SELECT * FROM ghost WHERE amount > $1');
    assert.equal((await client.readMessage()).type, '1');
    client.sendBind('bp', 'badtable', ['1']);
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '42P01');
    client.sendQuery('SELECT name FROM orders');
    client.sendSync();
    const skipped = await client.readMessage();
    assert.equal(skipped.type, 'Z');
    assert.equal(skipped.payload.toString('ascii'), 'I');

    client.sendParse('recover', 'SELECT name FROM orders');
    const recoverParse = await client.readMessage();
    assert.equal(recoverParse.type, '1');
    client.sendBind('rp', 'recover');
    assert.equal((await client.readMessage()).type, '2');
    client.sendExecute('rp');
    assert.equal((await client.readMessage()).type, 'D');
    assert.equal((await client.readMessage()).type, 'D');
    assert.equal((await client.readMessage()).type, 'D');
    assert.equal((await client.readMessage()).type, 'N');
    assert.equal((await client.readMessage()).type, 'C');
    client.sendSync();
    assert.equal((await client.readMessage()).type, 'Z');

    client.sendClose('S', 'recover');
    assert.equal((await client.readMessage()).type, '3');
    client.sendBind('rp2', 'recover');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '26000');
    client.sendSync();
    await client.readMessage();

    client.sendClose('P', 'rp');
    assert.equal((await client.readMessage()).type, '3');
    client.sendExecute('rp');
    assert.equal(fieldsOf((await client.readMessage()).payload).C, '34000');
    client.sendSync();
    await client.readMessage();

    client.sendParse('flush', 'SELECT name FROM orders');
    await client.readMessage();
    client.sendFlush();
    client.sendSync();
    assert.equal((await client.readMessage()).type, 'Z');

    client.sendTerminate();
    await client.waitClosed();
  } finally {
    await env.close();
  }
});

test('protocol violations close the session with numbered errors', async () => {
  const env = await startPg();
  try {
    const cases: readonly [string, (client: PgClient) => void][] = [
      [
        'invalid describe target',
        (client) => {
          client.send('D', Buffer.concat([Buffer.from('X', 'ascii'), cstr('')]));
        },
      ],
      [
        'invalid close target',
        (client) => {
          client.send('C', Buffer.concat([Buffer.from('X', 'ascii'), cstr('')]));
        },
      ],
      [
        'negative execute maxRows',
        (client) => {
          client.send('E', Buffer.concat([cstr('p'), int32(-1)]));
        },
      ],
      [
        'truncated execute maxRows',
        (client) => {
          client.send('E', cstr('p'));
        },
      ],
      [
        'truncated parse payload',
        (client) => {
          client.send('P', cstr(''));
        },
      ],
      [
        'trailing describe bytes',
        (client) => {
          client.send('D', Buffer.concat([Buffer.from('S', 'ascii'), cstr(''), Buffer.from([1])]));
        },
      ],
      [
        'negative parameter type count',
        (client) => {
          client.send('P', Buffer.concat([cstr(''), cstr('SELECT name FROM orders'), int16(-1)]));
        },
      ],
      [
        'negative parameter type oid',
        (client) => {
          client.send('P', Buffer.concat([cstr(''), cstr('SELECT name FROM orders'), int16(1), int32(-1)]));
        },
      ],
      [
        'unknown message type',
        (client) => {
          client.send('!', Buffer.alloc(0));
        },
      ],
      [
        'unexpected password message',
        (client) => {
          client.send('p', Buffer.from('x'));
        },
      ],
      [
        'simple query trailing bytes',
        (client) => {
          client.send('Q', Buffer.concat([cstr('SELECT 1'), Buffer.from([0, 1])]));
        },
      ],
    ];
    for (const [label, action] of cases) {
      const client = new PgClient(env.pgPort);
      client.sendStartup({ user: 'analyst', database: 'novadb' });
      await client.readMessage();
      await client.readUntilReady();
      action(client);
      const error = await client.readMessage();
      assert.equal(error.type, 'E', label);
      const fields = fieldsOf(error.payload);
      assert.equal(fields.C, '08P01', label);
      assert.equal(fields.S, 'FATAL', label);
      await client.waitClosed();
    }

    const negativeLength = await connectTrusted(env.pgPort);
    negativeLength.client.sendParse('stmt', 'SELECT name FROM orders WHERE amount > $1');
    assert.equal((await negativeLength.client.readMessage()).type, '1');
    negativeLength.client.send(
      'B',
      Buffer.concat([cstr('p'), cstr('stmt'), int16(0), int16(1), int32(-2)]),
    );
    const negativeError = fieldsOf((await negativeLength.client.readMessage()).payload);
    assert.equal(negativeError.C, '08P01');
    assert.equal(negativeError.S, 'FATAL');
    await negativeLength.client.waitClosed();

    const fresh = new PgClient(env.pgPort);
    fresh.sendStartup({ user: 'analyst', database: 'novadb' });
    await fresh.readMessage();
    const startup = await fresh.readUntilReady();
    assert.ok(startup.some((message) => message.type === 'S'));
    fresh.destroy();

    const stillWorks = await connectTrusted(env.pgPort);
    stillWorks.client.sendQuery('SELECT name FROM orders');
    const rows = await stillWorks.client.readUntilReady();
    assert.equal(rows.filter((message) => message.type === 'D').length, 3);
    stillWorks.client.destroy();
  } finally {
    await env.close();
  }
});

test('cancel requests, session isolation and listener lifecycle', async () => {
  const env = await startPg({
    users: [
      { name: 'analyst', tenant: 'default', password: 'pencil', salt: SALT_BASE64, iterations: 4096 },
    ],
    hba: ['host all all 127.0.0.1/32 trust'],
  });
  try {
    assert.ok(env.server.pg !== null);
    const a = await connectTrusted(env.pgPort);
    const b = await connectTrusted(env.pgPort);
    assert.notEqual(a.pid, b.pid);

    const cancel = new PgClient(env.pgPort);
    cancel.sendCancel(a.pid, a.secret);
    await cancel.waitClosed();
    a.client.sendQuery('SELECT name FROM orders');
    const cancelled = fieldsOf((await a.client.readMessage()).payload);
    assert.equal(cancelled.C, '57014');
    assert.equal((await a.client.readMessage()).type, 'Z');
    a.client.sendQuery('SELECT name FROM orders');
    assert.equal((await a.client.readUntilReady()).filter((message) => message.type === 'D').length, 3);

    const wrongSecret = new PgClient(env.pgPort);
    wrongSecret.sendCancel(a.pid, a.secret + 1);
    await wrongSecret.waitClosed();
    a.client.sendQuery('SELECT name FROM orders');
    assert.equal((await a.client.readUntilReady()).filter((message) => message.type === 'D').length, 3);

    const unknownPid = new PgClient(env.pgPort);
    unknownPid.sendCancel(999_999, 123);
    await unknownPid.waitClosed();

    b.client.sendParse('prepared', 'SELECT name FROM orders WHERE amount > $1');
    assert.equal((await b.client.readMessage()).type, '1');
    b.client.sendBind('bound', 'prepared', ['5']);
    assert.equal((await b.client.readMessage()).type, '2');
    b.client.sendSync();
    assert.equal((await b.client.readMessage()).type, 'Z');

    const cancelExecute = new PgClient(env.pgPort);
    cancelExecute.sendCancel(b.pid, b.secret);
    await cancelExecute.waitClosed();
    b.client.sendExecute('bound');
    assert.equal(fieldsOf((await b.client.readMessage()).payload).C, '57014');
    b.client.sendSync();
    await b.client.readMessage();
    b.client.sendExecute('bound');
    b.client.sendSync();
    const recovered = await b.client.readUntilReady();
    assert.equal(recovered.filter((message) => message.type === 'D').length, 2);

    b.client.sendParse('pre2', 'SELECT name FROM orders WHERE amount > $1');
    await b.client.readMessage();
    const cancelBind = new PgClient(env.pgPort);
    cancelBind.sendCancel(b.pid, b.secret);
    await cancelBind.waitClosed();
    b.client.sendBind('bound2', 'pre2', ['5']);
    assert.equal(fieldsOf((await b.client.readMessage()).payload).C, '57014');
    b.client.sendSync();
    await b.client.readMessage();

    a.client.sendQuery("SET novadb.scope = 'ALL_GROUPS'");
    await a.client.readUntilReady();
    a.client.sendParse('only-a', 'SELECT name FROM orders');
    await a.client.readMessage();
    a.client.sendQuery('SELECT name FROM orders');
    const scoped = await a.client.readUntilReady();
    const scopedEnvelope = JSON.parse(fieldsOf(scoped.find((message) => message.type === 'N')!.payload).D!) as Record<string, unknown>;
    assert.equal((scopedEnvelope.results as Record<string, unknown>).snapshot, 'NON_GLOBAL_SNAPSHOT');
    b.client.sendQuery('SELECT name FROM orders');
    const unscoped = await b.client.readUntilReady();
    const unscopedEnvelope = JSON.parse(fieldsOf(unscoped.find((message) => message.type === 'N')!.payload).D!) as Record<string, unknown>;
    assert.equal((unscopedEnvelope.results as Record<string, unknown>).snapshot, 'GROUP_SNAPSHOT');
    b.client.sendBind('other', 'only-a');
    assert.equal(fieldsOf((await b.client.readMessage()).payload).C, '26000');
    b.client.sendSync();
    await b.client.readMessage();

    a.client.sendTerminate();
    await a.client.waitClosed();
    b.client.sendQuery('SELECT name FROM orders');
    assert.equal((await b.client.readUntilReady()).filter((message) => message.type === 'D').length, 3);

    const reset = await connectTrusted(env.pgPort);
    reset.client.socket.resetAndDestroy();
    await reset.client.waitClosed();

    const blocked = createNovaServer(
      parseUserConfig({
        dataDir: mkdtempSync(join(tmpdir(), 'novadb-pg-conflict-')),
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
        pg: {
          enabled: true,
          host: '127.0.0.1',
          port: env.pgPort,
          users: [{ name: 'analyst', tenant: 'default', password: 'pencil' }],
          hba: ['host all all 127.0.0.1/32 trust'],
        },
      }),
    );
    await assert.rejects(blocked.listen(), (error: unknown) => error instanceof Error);
    await blocked.close();

    const plain = createNovaServer(
      parseUserConfig({
        dataDir: mkdtempSync(join(tmpdir(), 'novadb-pg-disabled-')),
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
    );
    assert.equal(plain.pg, null);
    const info = await plain.listen();
    assert.equal('pg' in info, false);
    await plain.close();

    await env.close();
    await b.client.waitClosed();
  } finally {
    await env.close();
  }
});

test('read-only transaction blocks track I/T/E status and PostgreSQL warnings', async () => {
  const env = await startPg();
  try {
    const { client } = await connectTrusted(env.pgPort);
    const readyStatus = (messages: readonly PgMessage[]): string => {
      const ready = messages.at(-1)!;
      assert.equal(ready.type, 'Z');
      assert.equal(ready.payload.length, 1);
      return String.fromCharCode(ready.payload[0]!);
    };
    const tag = (message: PgMessage): string => message.payload.subarray(0, message.payload.length - 1).toString('utf8');

    client.sendQuery('BEGIN');
    let result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['C', 'Z']);
    assert.equal(tag(result[0]!), 'BEGIN');
    assert.equal(readyStatus(result), 'T');

    client.sendQuery('SELECT name FROM orders');
    result = await client.readUntilReady();
    assert.equal(result.filter((message) => message.type === 'D').length, 3);
    assert.equal(readyStatus(result), 'T');

    client.sendQuery('');
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['I', 'Z']);
    assert.equal(readyStatus(result), 'T');

    client.sendQuery('BEGIN WORK');
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['N', 'C', 'Z']);
    assert.equal(fieldsOf(result[0]!.payload).S, 'WARNING');
    assert.equal(fieldsOf(result[0]!.payload).C, '25001');
    assert.equal(tag(result[1]!), 'BEGIN');
    assert.equal(readyStatus(result), 'T');

    client.sendQuery('START TRANSACTION ISOLATION LEVEL READ COMMITTED');
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['N', 'C', 'Z']);
    assert.equal(fieldsOf(result[0]!.payload).C, '25001');
    assert.equal(tag(result[1]!), 'START TRANSACTION');
    assert.equal(readyStatus(result), 'T');

    client.sendQuery('COMMIT');
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['C', 'Z']);
    assert.equal(tag(result[0]!), 'COMMIT');
    assert.equal(readyStatus(result), 'I');

    client.sendQuery('COMMIT');
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['N', 'C', 'Z']);
    assert.equal(fieldsOf(result[0]!.payload).S, 'WARNING');
    assert.equal(fieldsOf(result[0]!.payload).C, '25P01');
    assert.equal(tag(result[1]!), 'COMMIT');
    assert.equal(readyStatus(result), 'I');

    client.sendQuery('ROLLBACK');
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['N', 'C', 'Z']);
    assert.equal(fieldsOf(result[0]!.payload).C, '25P01');
    assert.equal(tag(result[1]!), 'ROLLBACK');
    assert.equal(readyStatus(result), 'I');

    client.sendQuery('START TRANSACTION READ ONLY');
    result = await client.readUntilReady();
    assert.equal(tag(result[0]!), 'START TRANSACTION');
    assert.equal(readyStatus(result), 'T');

    client.sendQuery('SELECT name FROM missing_table');
    result = await client.readUntilReady();
    assert.equal(result[0]!.type, 'E');
    assert.equal(fieldsOf(result[0]!.payload).C, '42P01');
    assert.equal(readyStatus(result), 'E');

    client.sendQuery('SELECT name FROM orders');
    result = await client.readUntilReady();
    assert.equal(result[0]!.type, 'E');
    assert.equal(fieldsOf(result[0]!.payload).C, '25P02');
    assert.equal(readyStatus(result), 'E');

    client.sendQuery('BEGIN');
    result = await client.readUntilReady();
    assert.equal(fieldsOf(result[0]!.payload).C, '25P02');
    assert.equal(readyStatus(result), 'E');

    client.sendQuery('COMMIT');
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['C', 'Z']);
    assert.equal(tag(result[0]!), 'ROLLBACK');
    assert.equal(readyStatus(result), 'I');

    client.sendQuery('SELECT name FROM orders');
    result = await client.readUntilReady();
    assert.equal(result.filter((message) => message.type === 'D').length, 3);
    assert.equal(readyStatus(result), 'I');

    client.sendQuery('BEGIN');
    await client.readUntilReady();
    client.sendQuery('DELETE FROM orders');
    result = await client.readUntilReady();
    assert.equal(fieldsOf(result[0]!.payload).C, '25006');
    assert.equal(readyStatus(result), 'E');
    client.sendQuery('ROLLBACK');
    result = await client.readUntilReady();
    assert.equal(tag(result[0]!), 'ROLLBACK');
    assert.equal(readyStatus(result), 'I');

    client.sendQuery('BEGIN TRANSACTION');
    result = await client.readUntilReady();
    assert.equal(tag(result[0]!), 'BEGIN');
    assert.equal(readyStatus(result), 'T');
    client.sendQuery('ABORT');
    result = await client.readUntilReady();
    assert.equal(tag(result[0]!), 'ROLLBACK');
    assert.equal(readyStatus(result), 'I');

    client.sendQuery('BEGIN DEFERRABLE, READ ONLY');
    result = await client.readUntilReady();
    assert.equal(tag(result[0]!), 'BEGIN');
    assert.equal(readyStatus(result), 'T');
    client.sendQuery('END TRANSACTION');
    result = await client.readUntilReady();
    assert.equal(tag(result[0]!), 'COMMIT');
    assert.equal(readyStatus(result), 'I');

    client.sendQuery('START TRANSACTION NOT DEFERRABLE ISOLATION LEVEL READ COMMITTED');
    result = await client.readUntilReady();
    assert.equal(tag(result[0]!), 'START TRANSACTION');
    assert.equal(readyStatus(result), 'T');
    client.sendQuery('ROLLBACK WORK');
    result = await client.readUntilReady();
    assert.equal(tag(result[0]!), 'ROLLBACK');
    assert.equal(readyStatus(result), 'I');

    const invalid: readonly (readonly [string, string])[] = [
      ['BEGIN READ WRITE', '25006'],
      ['START TRANSACTION READ WRITE', '25006'],
      ['BEGIN ISOLATION LEVEL REPEATABLE READ', '0A000'],
      ['BEGIN ISOLATION LEVEL READ UNCOMMITTED', '0A000'],
      ['START TRANSACTION ISOLATION LEVEL SERIALIZABLE', '0A000'],
      ['BEGIN READ', '42601'],
      ['BEGIN NOT', '42601'],
      ['BEGIN NOT SOMETHING', '42601'],
      ['BEGIN ISOLATION', '42601'],
      ['BEGIN ISOLATION TRANSACTION', '42601'],
      ['BEGIN ISOLATION LEVEL', '42601'],
      ['BEGIN ISOLATION LEVEL READ', '42601'],
      ['BEGIN NONSENSE', '42601'],
      ['START', '42601'],
      ['START WORK', '42601'],
      ['COMMIT NOW', '42601'],
      ['END EXTRA', '42601'],
      ['ROLLBACK AND CHAIN', '42601'],
      ['ABORT EXTRA', '42601'],
    ];
    for (const [sql, code] of invalid) {
      client.sendQuery(sql);
      const messages = await client.readUntilReady();
      assert.equal(messages[0]!.type, 'E', sql);
      assert.equal(fieldsOf(messages[0]!.payload).C, code, sql);
      assert.equal(readyStatus(messages), 'I', sql);
    }

    client.sendParse('tx-begin', 'BEGIN');
    client.sendDescribe('S', 'tx-begin');
    client.sendBind('tx-portal', 'tx-begin');
    client.sendDescribe('P', 'tx-portal');
    client.sendExecute('tx-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['1', 't', 'n', '2', 'n', 'C', 'Z']);
    assert.deepEqual(parameterOids(result[1]!.payload), []);
    assert.equal(tag(result[5]!), 'BEGIN');
    assert.equal(readyStatus(result), 'T');

    client.sendParse('sel', 'SELECT name FROM orders');
    await client.readMessage();
    client.sendBind('sel-portal', 'sel');
    client.sendExecute('sel-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.equal(result.filter((message) => message.type === 'D').length, 3);
    assert.equal(readyStatus(result), 'T');

    client.sendParse('tx-commit', 'END');
    await client.readMessage();
    client.sendParse('tx-rollback', 'ROLLBACK');
    await client.readMessage();

    client.sendParse('bad', 'SELECT name FROM missing_table');
    client.sendBind('bad-portal', 'bad');
    client.sendExecute('bad-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['1', 'E', 'Z']);
    assert.equal(fieldsOf(result[1]!.payload).C, '42P01');
    assert.equal(readyStatus(result), 'E');

    client.sendParse('tx-failed-begin', 'BEGIN');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['E', 'Z']);
    assert.equal(fieldsOf(result[0]!.payload).C, '25P02');
    assert.equal(readyStatus(result), 'E');

    client.sendParse('sel-again', 'SELECT name FROM orders');
    client.sendSync();
    result = await client.readUntilReady();
    assert.equal(fieldsOf(result[0]!.payload).C, '25P02');
    assert.equal(readyStatus(result), 'E');

    client.sendBind('sel-portal2', 'sel');
    client.sendSync();
    result = await client.readUntilReady();
    assert.equal(fieldsOf(result[0]!.payload).C, '25P02');
    assert.equal(readyStatus(result), 'E');

    client.sendBind('commit-portal', 'tx-commit');
    client.sendExecute('commit-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['2', 'C', 'Z']);
    assert.equal(tag(result[1]!), 'ROLLBACK');
    assert.equal(readyStatus(result), 'I');

    client.sendParse('tx-begin2', 'BEGIN');
    await client.readMessage();
    client.sendBind('tx-begin2-portal', 'tx-begin');
    client.sendExecute('tx-begin2-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.equal(readyStatus(result), 'T');

    client.sendParse('bad2', 'SELECT name FROM missing_table');
    await client.readMessage();
    client.sendBind('bad2-portal', 'bad2');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['E', 'Z']);
    assert.equal(fieldsOf(result[0]!.payload).C, '42P01');
    assert.equal(readyStatus(result), 'E');

    client.sendBind('rollback-portal', 'tx-rollback');
    client.sendExecute('rollback-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['2', 'C', 'Z']);
    assert.equal(tag(result[1]!), 'ROLLBACK');
    assert.equal(readyStatus(result), 'I');

    client.sendTerminate();
    await client.waitClosed();
  } finally {
    await env.close();
  }
});

test('savepoints, SET TRANSACTION and failure recovery follow PostgreSQL semantics', async () => {
  const env = await startPg();
  try {
    const { client } = await connectTrusted(env.pgPort);
    const readyStatus = (messages: readonly PgMessage[]): string => {
      const ready = messages.at(-1)!;
      assert.equal(ready.type, 'Z');
      return String.fromCharCode(ready.payload[0]!);
    };
    const tag = (message: PgMessage): string => message.payload.subarray(0, message.payload.length - 1).toString('utf8');
    const assertError = (messages: readonly PgMessage[], code: string, status: string): void => {
      assert.equal(messages[0]!.type, 'E', code);
      assert.equal(fieldsOf(messages[0]!.payload).C, code);
      assert.equal(readyStatus(messages), status, code);
    };
    const assertCommand = (messages: readonly PgMessage[], expectedTag: string, status: string): void => {
      assert.deepEqual(messages.map((message) => message.type), ['C', 'Z'], expectedTag);
      assert.equal(tag(messages[0]!), expectedTag);
      assert.equal(readyStatus(messages), status);
    };

    client.sendQuery('SAVEPOINT s1');
    assertError(await client.readUntilReady(), '25P01', 'I');
    client.sendQuery('RELEASE s1');
    assertError(await client.readUntilReady(), '25P01', 'I');
    client.sendQuery('ROLLBACK TO s1');
    assertError(await client.readUntilReady(), '25P01', 'I');

    client.sendQuery('BEGIN');
    assertCommand(await client.readUntilReady(), 'BEGIN', 'T');
    client.sendQuery('SAVEPOINT alpha');
    assertCommand(await client.readUntilReady(), 'SAVEPOINT', 'T');
    client.sendQuery('SELECT name FROM orders');
    let result = await client.readUntilReady();
    assert.equal(result.filter((message) => message.type === 'D').length, 3);
    assert.equal(readyStatus(result), 'T');
    client.sendQuery('SAVEPOINT "Beta"');
    assertCommand(await client.readUntilReady(), 'SAVEPOINT', 'T');
    client.sendQuery('SAVEPOINT alpha');
    assertCommand(await client.readUntilReady(), 'SAVEPOINT', 'T');

    client.sendQuery('SELECT name FROM missing_table');
    assertError(await client.readUntilReady(), '42P01', 'E');
    client.sendQuery('SAVEPOINT gamma');
    assertError(await client.readUntilReady(), '25P02', 'E');
    client.sendQuery('RELEASE alpha');
    assertError(await client.readUntilReady(), '25P02', 'E');
    client.sendQuery('SET TRANSACTION READ ONLY');
    assertError(await client.readUntilReady(), '25P02', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT alpha');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('SELECT name FROM orders');
    result = await client.readUntilReady();
    assert.equal(result.filter((message) => message.type === 'D').length, 3);
    assert.equal(readyStatus(result), 'T');
    client.sendQuery('ROLLBACK TO SAVEPOINT alpha');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('RELEASE alpha');
    assertCommand(await client.readUntilReady(), 'RELEASE', 'T');
    client.sendQuery('ROLLBACK TO "Beta"');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('RELEASE SAVEPOINT "Beta"');
    assertCommand(await client.readUntilReady(), 'RELEASE', 'T');
    client.sendQuery('ROLLBACK TRANSACTION TO SAVEPOINT alpha');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('RELEASE alpha');
    assertCommand(await client.readUntilReady(), 'RELEASE', 'T');
    client.sendQuery('ROLLBACK TO alpha');
    assertError(await client.readUntilReady(), '3B001', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT alpha');
    assertError(await client.readUntilReady(), '3B001', 'E');
    client.sendQuery('ROLLBACK');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'I');

    client.sendQuery('BEGIN');
    await client.readUntilReady();
    client.sendQuery('SAVEPOINT s1');
    await client.readUntilReady();
    client.sendQuery('SELECT name FROM missing_table');
    assertError(await client.readUntilReady(), '42P01', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT s1');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('SAVEPOINT "Empty');
    assertError(await client.readUntilReady(), '42601', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT s1');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('SAVEPOINT ""');
    assertError(await client.readUntilReady(), '42601', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT s1');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('SAVEPOINT s1 extra');
    assertError(await client.readUntilReady(), '42601', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT s1');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('SAVEPOINT');
    assertError(await client.readUntilReady(), '42601', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT s1');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('RELEASE');
    assertError(await client.readUntilReady(), '42601', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT s1');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('RELEASE SAVEPOINT');
    assertError(await client.readUntilReady(), '42601', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT s1');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('ROLLBACK TO');
    assertError(await client.readUntilReady(), '42601', 'E');
    client.sendQuery('ROLLBACK TO SAVEPOINT s1');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('ROLLBACK TO SAVEPOINT s1');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'T');
    client.sendQuery('RELEASE s1');
    assertCommand(await client.readUntilReady(), 'RELEASE', 'T');
    client.sendQuery('COMMIT');
    assertCommand(await client.readUntilReady(), 'COMMIT', 'I');

    client.sendQuery('SET TRANSACTION READ ONLY');
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['N', 'C', 'Z']);
    assert.equal(fieldsOf(result[0]!.payload).S, 'WARNING');
    assert.equal(fieldsOf(result[0]!.payload).C, '25001');
    assert.equal(tag(result[1]!), 'SET');
    assert.equal(readyStatus(result), 'I');

    client.sendQuery('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    assertCommand(await client.readUntilReady(), 'SET', 'I');
    client.sendQuery('SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL READ COMMITTED, NOT DEFERRABLE');
    assertCommand(await client.readUntilReady(), 'SET', 'I');

    client.sendQuery('BEGIN');
    assertCommand(await client.readUntilReady(), 'BEGIN', 'T');
    client.sendQuery('SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY');
    assertCommand(await client.readUntilReady(), 'SET', 'T');
    client.sendQuery('SET TRANSACTION DEFERRABLE');
    assertCommand(await client.readUntilReady(), 'SET', 'T');
    client.sendQuery('SELECT name FROM orders');
    result = await client.readUntilReady();
    assert.equal(readyStatus(result), 'T');
    client.sendQuery('SET TRANSACTION READ ONLY');
    assertCommand(await client.readUntilReady(), 'SET', 'T');
    client.sendQuery('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    assertError(await client.readUntilReady(), '25001', 'E');
    client.sendQuery('COMMIT');
    assertCommand(await client.readUntilReady(), 'ROLLBACK', 'I');

    client.sendQuery('BEGIN');
    await client.readUntilReady();
    client.sendQuery("SET TRANSACTION SNAPSHOT '00000003-0000001B-1'");
    assertError(await client.readUntilReady(), '0A000', 'E');
    client.sendQuery('ROLLBACK');
    await client.readUntilReady();

    const invalid: readonly (readonly [string, string])[] = [
      ['SET TRANSACTION READ WRITE', '25006'],
      ['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', '0A000'],
      ['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', '0A000'],
      ['SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE', '25006'],
      ['SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL SERIALIZABLE', '0A000'],
      ['SET TRANSACTION', '42601'],
      ['SET TRANSACTION ISOLATION', '42601'],
      ['SET TRANSACTION READ', '42601'],
      ['SET TRANSACTION NONSENSE', '42601'],
      ['SET SESSION CHARACTERISTICS AS TRANSACTION', '42601'],
    ];
    for (const [sql, code] of invalid) {
      client.sendQuery(sql);
      assertError(await client.readUntilReady(), code, 'I');
    }

    client.sendParse('sp-begin', 'BEGIN');
    assert.equal((await client.readMessage()).type, '1');
    client.sendBind('sp-begin-portal', 'sp-begin');
    assert.equal((await client.readMessage()).type, '2');
    client.sendExecute('sp-begin-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['C', 'Z']);
    assert.equal(tag(result[0]!), 'BEGIN');
    assert.equal(readyStatus(result), 'T');

    client.sendParse('sp-save', 'SAVEPOINT sp1');
    client.sendDescribe('S', 'sp-save');
    client.sendBind('sp-save-portal', 'sp-save');
    client.sendExecute('sp-save-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['1', 't', 'n', '2', 'C', 'Z']);
    assert.deepEqual(parameterOids(result[1]!.payload), []);
    assert.equal(tag(result[4]!), 'SAVEPOINT');
    assert.equal(readyStatus(result), 'T');

    client.sendParse('sp-set', 'SET TRANSACTION READ ONLY');
    await client.readMessage();
    client.sendBind('sp-set-portal', 'sp-set');
    client.sendExecute('sp-set-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['2', 'C', 'Z']);
    assert.equal(tag(result[1]!), 'SET');
    assert.equal(readyStatus(result), 'T');

    client.sendParse('sp-bad', 'SELECT name FROM missing_table');
    await client.readMessage();
    client.sendBind('sp-bad-portal', 'sp-bad');
    client.sendExecute('sp-bad-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['E', 'Z']);
    assert.equal(fieldsOf(result[0]!.payload).C, '42P01');
    assert.equal(readyStatus(result), 'E');

    client.sendParse('sp-savepoint-failed', 'SAVEPOINT sp2');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['E', 'Z']);
    assert.equal(fieldsOf(result[0]!.payload).C, '25P02');
    assert.equal(readyStatus(result), 'E');

    client.sendParse('sp-rollback-to', 'ROLLBACK TO SAVEPOINT sp1');
    await client.readMessage();
    client.sendBind('sp-rollback-to-portal', 'sp-rollback-to');
    client.sendExecute('sp-rollback-to-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['2', 'C', 'Z']);
    assert.equal(tag(result[1]!), 'ROLLBACK');
    assert.equal(readyStatus(result), 'T');

    client.sendParse('sp-release', 'RELEASE SAVEPOINT sp1');
    await client.readMessage();
    client.sendBind('sp-release-portal', 'sp-release');
    client.sendExecute('sp-release-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['2', 'C', 'Z']);
    assert.equal(tag(result[1]!), 'RELEASE');
    assert.equal(readyStatus(result), 'T');

    client.sendParse('sp-commit', 'COMMIT');
    await client.readMessage();
    client.sendBind('sp-commit-portal', 'sp-commit');
    client.sendExecute('sp-commit-portal');
    client.sendSync();
    result = await client.readUntilReady();
    assert.deepEqual(result.map((message) => message.type), ['2', 'C', 'Z']);
    assert.equal(tag(result[1]!), 'COMMIT');
    assert.equal(readyStatus(result), 'I');

    client.sendTerminate();
    await client.waitClosed();
  } finally {
    await env.close();
  }
});
