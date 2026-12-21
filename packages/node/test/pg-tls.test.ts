import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  createHash,
  createHmac,
  pbkdf2Sync,
  X509Certificate,
} from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect as netConnect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  connect as tlsConnect,
  type TLSSocket,
} from 'node:tls';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { certificateSignatureHash } from '../src/pg/tls.ts';

const SALT_BASE64 = 'W22ZaJ0SNY7soEsUEjb6gQ==';

const fixtureDir = mkdtempSync(join(tmpdir(), 'novadb-pg-tls-'));
process.on('exit', () => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function openssl(args: readonly string[]): void {
  execFileSync('openssl', args, { cwd: fixtureDir, stdio: 'ignore' });
}

openssl([
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '3650',
  '-subj', '/CN=NovaDB Test CA',
]);
openssl([
  'req', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost',
]);
for (const [name, digest] of [
  ['server.pem', 'sha256'],
  ['server384.pem', 'sha384'],
  ['server512.pem', 'sha512'],
] as const) {
  openssl([
    'x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-out', name, '-days', '3650', `-${digest}`,
  ]);
}
for (const [prefix, subject] of [
  ['client', '/CN=analyst'],
  ['bob', '/CN=bob'],
  ['nocn', '/O=NoCN'],
] as const) {
  openssl([
    'req', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', `${prefix}.key`, '-out', `${prefix}.csr`, '-subj', subject,
  ]);
  openssl([
    'x509', '-req', '-in', `${prefix}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-out', `${prefix}.pem`, '-days', '3650', '-sha256',
  ]);
}
openssl([
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'rogue.key', '-out', 'rogue.pem', '-days', '3650', '-subj', '/CN=analyst',
]);
openssl([
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'fakeca.key', '-out', 'fakeca.pem', '-days', '3650',
  '-subj', '/CN=NovaDB Test CA',
]);
openssl([
  'req', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'forged.key', '-out', 'forged.csr', '-subj', '/CN=analyst',
]);
openssl([
  'x509', '-req', '-in', 'forged.csr', '-CA', 'fakeca.pem', '-CAkey', 'fakeca.key',
  '-CAcreateserial', '-out', 'forged.pem', '-days', '3650', '-sha256',
]);
openssl([
  'req', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'expired.key', '-out', 'expired.csr', '-subj', '/CN=analyst',
]);
openssl([
  'x509', '-req', '-in', 'expired.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
  '-CAcreateserial', '-out', 'expired.pem', '-days', '0', '-sha256',
]);
openssl([
  'req', '-x509', '-newkey', 'ed25519', '-nodes',
  '-keyout', 'ed.key', '-out', 'ed.pem', '-days', '3650', '-subj', '/CN=localhost',
]);

function pem(name: string): string {
  return readFileSync(join(fixtureDir, name), 'utf8');
}

const CA_PEM = pem('ca.pem');
const SERVER_KEY = pem('server.key');
const SERVER_CERT = pem('server.pem');
const CLIENT_CERT = { cert: pem('client.pem'), key: pem('client.key') };
const BOB_CERT = { cert: pem('bob.pem'), key: pem('bob.key') };
const NOCN_CERT = { cert: pem('nocn.pem'), key: pem('nocn.key') };
const ROGUE_CERT = { cert: pem('rogue.pem'), key: pem('rogue.key') };
const FORGED_CERT = { cert: pem('forged.pem'), key: pem('forged.key') };
const EXPIRED_CERT = { cert: pem('expired.pem'), key: pem('expired.key') };
const ED_KEY = pem('ed.key');
const ED_CERT = pem('ed.pem');

interface ConfigOptions {
  readonly tls?: { key: string; cert: string; ca?: string | null } | null;
  readonly requireTls?: boolean;
  readonly hba: readonly string[];
  readonly users?: readonly unknown[];
}

interface TestEnv {
  readonly server: NovaServer;
  readonly dir: string;
  readonly httpBase: string;
  readonly pgPort: number;
  close(): Promise<void>;
}

async function httpCall(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number }> {
  const headers: Record<string, string> = {};
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  await response.text();
  return { status: response.status };
}

async function startPg(options: ConfigOptions): Promise<TestEnv> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-pg-tls-data-'));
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
        { name: 'legacy', tenant: 'default', password: 'pencil', salt: SALT_BASE64, iterations: 4096 },
        { name: 'bob', tenant: 'default', password: 'pencil', salt: SALT_BASE64, iterations: 4096 },
      ],
      hba: options.hba,
      tls: options.tls ?? null,
      requireTls: options.requireTls ?? false,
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
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  assert.equal(
    (await httpCall(env.httpBase, 'POST', '/tables', {
      tableName: 'orders',
      key: { partitionKey: 'id' },
    })).status,
    202,
  );
  for (const [key, value] of [
    ['a', { name: 'ann', amount: 10, active: true }],
    ['b', { name: 'bob', amount: 5, active: false }],
    ['c', { name: 'cat', amount: 20, active: true }],
  ] as const) {
    assert.equal(
      (await httpCall(env.httpBase, 'PUT', `/tables/orders/items/${key}`, value)).status,
      200,
    );
  }
  return env;
}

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

function sslRequest(): Buffer {
  const out = Buffer.alloc(8);
  out.writeInt32BE(8, 0);
  out.writeInt32BE(80877103, 4);
  return out;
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

class Wire {
  socket: Socket | TLSSocket;
  #pending: Buffer = Buffer.alloc(0);
  #closed = false;
  #waiters: (() => void)[] = [];

  constructor(socket: Socket | TLSSocket) {
    this.socket = socket;
    this.#bind(socket);
  }

  #bind(socket: Socket | TLSSocket): void {
    socket.on('data', (chunk: Buffer) => {
      this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
      this.#wake();
    });
    socket.on('close', () => {
      this.#closed = true;
      this.#wake();
    });
    socket.on('error', () => {
      this.#closed = true;
      this.#wake();
    });
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) waiter();
  }

  detach(): void {
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('close');
    this.socket.removeAllListeners('error');
  }

  attach(socket: TLSSocket): void {
    this.detach();
    this.socket = socket;
    this.#bind(socket);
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

  send(type: string, payload: Buffer): void {
    this.socket.write(Buffer.concat([Buffer.from(type, 'ascii'), int32(4 + payload.length), payload]));
  }

  sendStartup(params: Readonly<Record<string, string>>): void {
    const parts: Buffer[] = [int32(196608)];
    for (const [key, value] of Object.entries(params)) parts.push(cstr(key), cstr(value));
    parts.push(Buffer.from([0]));
    const body = Buffer.concat(parts);
    this.socket.write(Buffer.concat([int32(4 + body.length), body]));
  }

  sendSSLRequest(): void {
    this.socket.write(sslRequest());
  }

  sendQuery(sql: string): void {
    this.send('Q', cstr(sql));
  }

  sendTerminate(): void {
    this.send('X', Buffer.alloc(0));
  }
}

async function plainWire(port: number): Promise<Wire> {
  const socket = netConnect({ host: '127.0.0.1', port });
  const wire = new Wire(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  return wire;
}

interface TlsOpenOptions {
  readonly ca?: string | null;
  readonly client?: { readonly cert: string; readonly key: string } | null;
}

async function openTls(port: number, options: TlsOpenOptions = {}): Promise<Wire> {
  const wire = await plainWire(port);
  wire.sendSSLRequest();
  assert.equal(await wire.readByte(), 'S');
  wire.detach();
  const raw = wire.socket as Socket;
  const tlsSocket = await new Promise<TLSSocket>((resolve, reject) => {
    const tls = tlsConnect({
      socket: raw,
      ca: options.ca === null ? undefined : (options.ca ?? CA_PEM),
      servername: 'localhost',
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: ['postgresql'],
      ...(options.client === null || options.client === undefined
        ? {}
        : { cert: options.client.cert, key: options.client.key }),
    });
    tls.once('secureConnect', () => resolve(tls));
    tls.once('error', reject);
  });
  wire.attach(tlsSocket);
  return wire;
}

function parseMechanisms(payload: Buffer): string[] {
  const list: string[] = [];
  let offset = 4;
  for (;;) {
    const end = payload.indexOf(0, offset);
    if (end === offset) break;
    list.push(payload.subarray(offset, end).toString('utf8'));
    offset = end + 1;
  }
  return list;
}

async function startupMechanisms(
  wire: Wire,
  params: Readonly<Record<string, string>>,
): Promise<string[]> {
  wire.sendStartup(params);
  const message = await wire.readMessage();
  assert.equal(message.type, 'R');
  assert.equal(message.payload.readInt32BE(0), 10);
  return parseMechanisms(message.payload);
}

function sendScramFirst(wire: Wire, mechanism: string, clientFirst: string): void {
  wire.send(
    'p',
    Buffer.concat([
      cstr(mechanism),
      int32(Buffer.byteLength(clientFirst)),
      Buffer.from(clientFirst, 'utf8'),
    ]),
  );
}

interface ScramOptions {
  readonly user: string;
  readonly clientUser?: string;
  readonly mechanism: 'SCRAM-SHA-256' | 'SCRAM-SHA-256-PLUS';
  readonly gs2Flag: string;
  readonly channelBinding?: Buffer;
  readonly expectError?: RegExp;
}

async function scramHandshake(wire: Wire, options: ScramOptions): Promise<void> {
  const nonce = 'rOprNGfwEbeRWgbNEkqO';
  const bare = `n=${options.clientUser ?? options.user},r=${nonce}`;
  const gs2Header = `${options.gs2Flag},,`;
  sendScramFirst(wire, options.mechanism, `${gs2Header}${bare}`);
  const cont = await wire.readMessage();
  if (cont.type === 'E') {
    const fields = fieldsOf(cont.payload);
    assert.ok(options.expectError !== undefined, `unexpected authentication error ${fields.D ?? ''}`);
    assert.equal(fields.C, '42501');
    assert.match(`${fields.M ?? ''} ${fields.D ?? ''}`, options.expectError!);
    await wire.waitClosed();
    return;
  }
  assert.equal(cont.type, 'R');
  assert.equal(cont.payload.readInt32BE(0), 11);
  const serverFirst = cont.payload.subarray(4).toString('utf8');
  const attrs = new Map<string, string>();
  for (const part of serverFirst.split(',')) {
    const eq = part.indexOf('=');
    attrs.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const combinedNonce = attrs.get('r')!;
  assert.ok(combinedNonce.startsWith(nonce));
  const salt = Buffer.from(attrs.get('s')!, 'base64');
  const iterations = Number(attrs.get('i'));
  const salted = pbkdf2Sync('pencil', salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  const cbind =
    options.channelBinding === undefined
      ? Buffer.from(gs2Header, 'utf8')
      : Buffer.concat([Buffer.from(gs2Header, 'utf8'), options.channelBinding]);
  const finalWithoutProof = `c=${cbind.toString('base64')},r=${combinedNonce}`;
  const authMessage = `${bare},${serverFirst},${finalWithoutProof}`;
  const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest();
  const proof = Buffer.alloc(32);
  for (let index = 0; index < 32; index += 1) {
    proof[index] = clientKey[index]! ^ clientSignature[index]!;
  }
  wire.send('p', Buffer.from(`${finalWithoutProof},p=${proof.toString('base64')}`, 'utf8'));
  const finalMessage = await wire.readMessage();
  if (finalMessage.type === 'E') {
    const fields = fieldsOf(finalMessage.payload);
    assert.ok(options.expectError !== undefined, `unexpected authentication error ${fields.D ?? ''}`);
    assert.equal(fields.C, '42501');
    assert.match(`${fields.M ?? ''} ${fields.D ?? ''}`, options.expectError!);
    await wire.waitClosed();
    return;
  }
  assert.equal(options.expectError, undefined);
  assert.equal(finalMessage.type, 'R');
  assert.equal(finalMessage.payload.readInt32BE(0), 12);
  const expectedServerSignature = createHmac('sha256', serverKey)
    .update(authMessage)
    .digest('base64');
  assert.equal(finalMessage.payload.subarray(4).toString('utf8'), `v=${expectedServerSignature}`);
  const ok = await wire.readMessage();
  assert.equal(ok.type, 'R');
  assert.equal(ok.payload.readInt32BE(0), 0);
  await wire.readUntilReady();
}

function serverEndpointBinding(): Buffer {
  return createHash('sha256').update(new X509Certificate(SERVER_CERT).raw).digest();
}

function exporterBinding(wire: Wire): Buffer {
  return (wire.socket as TLSSocket).exportKeyingMaterial(
    32,
    'EXPORTER-Channel-Binding',
    Buffer.alloc(0),
  );
}

function countRows(messages: readonly PgMessage[]): number {
  return messages.filter((message) => message.type === 'D').length;
}

test('TLS upgrade negotiates TLS 1.3 and SCRAM-SHA-256-PLUS over tls-server-end-point', async () => {
  const env = await startPg({
    tls: { key: SERVER_KEY, cert: SERVER_CERT, ca: CA_PEM },
    requireTls: true,
    hba: ['hostssl all all 127.0.0.1/32 scram-sha-256'],
  });
  try {
    const wire = await openTls(env.pgPort, { client: CLIENT_CERT });
    const tls = wire.socket as TLSSocket;
    assert.equal(tls.getProtocol(), 'TLSv1.3');
    assert.equal(tls.alpnProtocol, 'postgresql');
    wire.sendSSLRequest();
    assert.equal(await wire.readByte(), 'N');
    const mechanisms = await startupMechanisms(wire, { user: 'analyst', database: 'novadb' });
    assert.deepEqual(mechanisms, ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256']);
    await scramHandshake(wire, {
      user: 'analyst',
      mechanism: 'SCRAM-SHA-256-PLUS',
      gs2Flag: 'p=tls-server-end-point',
      channelBinding: serverEndpointBinding(),
    });
    wire.sendQuery('SELECT name FROM orders');
    const rows = await wire.readUntilReady();
    assert.equal(countRows(rows), 3);
    wire.sendTerminate();
    await wire.waitClosed();
  } finally {
    await env.close();
  }
});

test('SCRAM accepts the empty client-first username sent by libpq', async () => {
  const env = await startPg({
    tls: { key: SERVER_KEY, cert: SERVER_CERT, ca: CA_PEM },
    hba: ['hostssl all all 127.0.0.1/32 scram-sha-256'],
  });
  try {
    const wire = await openTls(env.pgPort, { client: CLIENT_CERT });
    await startupMechanisms(wire, { user: 'analyst', database: 'novadb' });
    await scramHandshake(wire, {
      user: 'analyst',
      clientUser: '',
      mechanism: 'SCRAM-SHA-256-PLUS',
      gs2Flag: 'p=tls-server-end-point',
      channelBinding: serverEndpointBinding(),
    });
    wire.sendQuery('SELECT name FROM orders');
    assert.equal(countRows(await wire.readUntilReady()), 3);
    wire.sendTerminate();
    await wire.waitClosed();
  } finally {
    await env.close();
  }
});

test('SCRAM-SHA-256-PLUS verifies tls-exporter and rejects wrong bindings', async () => {
  const env = await startPg({
    tls: { key: SERVER_KEY, cert: SERVER_CERT, ca: CA_PEM },
    hba: ['hostssl all all 127.0.0.1/32 scram-sha-256'],
  });
  try {
    const exporterClient = await openTls(env.pgPort, { client: CLIENT_CERT });
    const mechanisms = await startupMechanisms(exporterClient, {
      user: 'analyst',
      database: 'novadb',
    });
    assert.deepEqual(mechanisms, ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256']);
    await scramHandshake(exporterClient, {
      user: 'analyst',
      mechanism: 'SCRAM-SHA-256-PLUS',
      gs2Flag: 'p=tls-exporter',
      channelBinding: exporterBinding(exporterClient),
    });
    exporterClient.sendQuery('SELECT COUNT(*) FROM orders');
    assert.equal(countRows(await exporterClient.readUntilReady()), 1);
    exporterClient.sendTerminate();
    await exporterClient.waitClosed();

    const wrongBinding = await openTls(env.pgPort, { client: CLIENT_CERT });
    await startupMechanisms(wrongBinding, { user: 'analyst', database: 'novadb' });
    await scramHandshake(wrongBinding, {
      user: 'analyst',
      mechanism: 'SCRAM-SHA-256-PLUS',
      gs2Flag: 'p=tls-exporter',
      channelBinding: serverEndpointBinding(),
      expectError: /channel binding data does not match GS2 header/,
    });

    const unknownType = await openTls(env.pgPort, { client: CLIENT_CERT });
    await startupMechanisms(unknownType, { user: 'analyst', database: 'novadb' });
    sendScramFirst(unknownType, 'SCRAM-SHA-256-PLUS', 'p=tls-unique,,n=analyst,r=rOprNGfwEbeRWgbNEkqO');
    const unknownError = fieldsOf((await unknownType.readMessage()).payload);
    assert.equal(unknownError.C, '42501');
    assert.match(unknownError.D ?? '', /channel binding type tls-unique is not available/);
    await unknownType.waitClosed();

    const downgrade = await openTls(env.pgPort, { client: CLIENT_CERT });
    await startupMechanisms(downgrade, { user: 'analyst', database: 'novadb' });
    await scramHandshake(downgrade, {
      user: 'analyst',
      mechanism: 'SCRAM-SHA-256',
      gs2Flag: 'y',
      expectError: /channel binding downgrade detected/,
    });

    const plusWithPlainMechanism = await openTls(env.pgPort, { client: CLIENT_CERT });
    await startupMechanisms(plusWithPlainMechanism, { user: 'analyst', database: 'novadb' });
    await scramHandshake(plusWithPlainMechanism, {
      user: 'analyst',
      mechanism: 'SCRAM-SHA-256',
      gs2Flag: 'p=tls-exporter',
      expectError: /channel binding requires SCRAM-SHA-256-PLUS/,
    });

    const plusWithoutBinding = await openTls(env.pgPort, { client: CLIENT_CERT });
    await startupMechanisms(plusWithoutBinding, { user: 'analyst', database: 'novadb' });
    sendScramFirst(plusWithoutBinding, 'SCRAM-SHA-256-PLUS', 'n,,n=analyst,r=rOprNGfwEbeRWgbNEkqO');
    const missingError = fieldsOf((await plusWithoutBinding.readMessage()).payload);
    assert.equal(missingError.C, '42501');
    assert.match(missingError.D ?? '', /SCRAM-SHA-256-PLUS requires channel binding/);
    await plusWithoutBinding.waitClosed();
  } finally {
    await env.close();
  }
});

test('pg_hba channel_binding options enforce require and disable', async () => {
  const env = await startPg({
    tls: { key: SERVER_KEY, cert: SERVER_CERT, ca: CA_PEM },
    hba: [
      'hostssl novadb analyst 127.0.0.1/32 scram-sha-256 channel_binding=require',
      'hostssl novadb legacy 127.0.0.1/32 scram-sha-256 channel_binding=disable',
      'host novadb analyst 127.0.0.1/32 scram-sha-256 channel_binding=require',
    ],
  });
  try {
    const plainMechanism = await openTls(env.pgPort, { client: CLIENT_CERT });
    assert.deepEqual(
      await startupMechanisms(plainMechanism, { user: 'analyst', database: 'novadb' }),
      ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256'],
    );
    await scramHandshake(plainMechanism, {
      user: 'analyst',
      mechanism: 'SCRAM-SHA-256',
      gs2Flag: 'n',
      expectError: /channel binding is required for this connection/,
    });

    const plusClient = await openTls(env.pgPort, { client: CLIENT_CERT });
    await startupMechanisms(plusClient, { user: 'analyst', database: 'novadb' });
    await scramHandshake(plusClient, {
      user: 'analyst',
      mechanism: 'SCRAM-SHA-256-PLUS',
      gs2Flag: 'p=tls-exporter',
      channelBinding: exporterBinding(plusClient),
    });
    plusClient.sendTerminate();
    await plusClient.waitClosed();

    const legacy = await openTls(env.pgPort, { client: CLIENT_CERT });
    assert.deepEqual(
      await startupMechanisms(legacy, { user: 'legacy', database: 'novadb' }),
      ['SCRAM-SHA-256'],
    );
    sendScramFirst(legacy, 'SCRAM-SHA-256-PLUS', 'p=tls-exporter,,n=legacy,r=rOprNGfwEbeRWgbNEkqO');
    const disabled = fieldsOf((await legacy.readMessage()).payload);
    assert.equal(disabled.C, '42501');
    assert.match(disabled.M ?? '', /SCRAM-SHA-256-PLUS is not supported/);
    await legacy.waitClosed();

    const legacyPlain = await openTls(env.pgPort, { client: CLIENT_CERT });
    await startupMechanisms(legacyPlain, { user: 'legacy', database: 'novadb' });
    await scramHandshake(legacyPlain, {
      user: 'legacy',
      mechanism: 'SCRAM-SHA-256',
      gs2Flag: 'n',
    });
    legacyPlain.sendTerminate();
    await legacyPlain.waitClosed();

    const plaintext = await plainWire(env.pgPort);
    plaintext.sendStartup({ user: 'analyst', database: 'novadb' });
    const required = fieldsOf((await plaintext.readMessage()).payload);
    assert.equal(required.C, '42501');
    assert.match(required.M ?? '', /channel binding is required/);
    await plaintext.waitClosed();
  } finally {
    await env.close();
  }
});

test('cert authentication maps verified client certificate subjects', async () => {
  const env = await startPg({
    tls: { key: SERVER_KEY, cert: SERVER_CERT, ca: CA_PEM },
    requireTls: true,
    hba: ['host all all 127.0.0.1/32 cert'],
  });
  try {
    const certified = await openTls(env.pgPort, { client: CLIENT_CERT });
    certified.sendStartup({ user: 'analyst', database: 'novadb' });
    const ok = await certified.readMessage();
    assert.equal(ok.type, 'R');
    assert.equal(ok.payload.readInt32BE(0), 0);
    await certified.readUntilReady();
    certified.sendQuery('SELECT name FROM orders');
    assert.equal(countRows(await certified.readUntilReady()), 3);
    certified.sendTerminate();
    await certified.waitClosed();

    const wrongSubject = await openTls(env.pgPort, { client: BOB_CERT });
    wrongSubject.sendStartup({ user: 'analyst', database: 'novadb' });
    const mismatch = fieldsOf((await wrongSubject.readMessage()).payload);
    assert.equal(mismatch.C, '42501');
    assert.match(mismatch.M ?? '', /client certificate subject does not match/);
    await wrongSubject.waitClosed();

    const untrusted = await openTls(env.pgPort, { client: ROGUE_CERT });
    untrusted.sendStartup({ user: 'analyst', database: 'novadb' });
    const rogue = fieldsOf((await untrusted.readMessage()).payload);
    assert.equal(rogue.C, '42501');
    assert.match(rogue.M ?? '', /client certificate is not trusted/);
    await untrusted.waitClosed();

    const forged = await openTls(env.pgPort, { client: FORGED_CERT });
    forged.sendStartup({ user: 'analyst', database: 'novadb' });
    const forgedError = fieldsOf((await forged.readMessage()).payload);
    assert.equal(forgedError.C, '42501');
    assert.match(forgedError.M ?? '', /client certificate is not trusted/);
    await forged.waitClosed();

    const expired = await openTls(env.pgPort, { client: EXPIRED_CERT });
    expired.sendStartup({ user: 'analyst', database: 'novadb' });
    const expiredError = fieldsOf((await expired.readMessage()).payload);
    assert.equal(expiredError.C, '42501');
    assert.match(expiredError.M ?? '', /client certificate is not trusted/);
    await expired.waitClosed();

    const missing = await openTls(env.pgPort, { client: null });
    missing.sendStartup({ user: 'analyst', database: 'novadb' });
    const noCert = fieldsOf((await missing.readMessage()).payload);
    assert.equal(noCert.C, '42501');
    assert.match(noCert.M ?? '', /client certificate is required for cert authentication/);
    await missing.waitClosed();

    const nameless = await openTls(env.pgPort, { client: NOCN_CERT });
    nameless.sendStartup({ user: 'analyst', database: 'novadb' });
    const emptySubject = fieldsOf((await nameless.readMessage()).payload);
    assert.equal(emptySubject.C, '42501');
    assert.match(emptySubject.M ?? '', /client certificate subject does not match/);
    await nameless.waitClosed();

    const plaintext = await plainWire(env.pgPort);
    plaintext.sendStartup({ user: 'analyst', database: 'novadb' });
    const noTls = fieldsOf((await plaintext.readMessage()).payload);
    assert.equal(noTls.C, '42501');
    assert.match(noTls.M ?? '', /TLS is required for this connection/);
    await plaintext.waitClosed();
  } finally {
    await env.close();
  }
});

test('requireTls rejects plaintext startup before database lookup', async () => {
  const env = await startPg({
    tls: { key: SERVER_KEY, cert: SERVER_CERT, ca: null },
    requireTls: true,
    hba: ['hostssl all all 127.0.0.1/32 trust'],
  });
  try {
    const raw = await plainWire(env.pgPort);
    raw.sendStartup({ user: 'analyst', database: 'otherdb' });
    const rejected = fieldsOf((await raw.readMessage()).payload);
    assert.equal(rejected.C, '42501');
    assert.match(rejected.M ?? '', /TLS is required for this connection/);
    assert.equal(rejected.D, undefined);
    await raw.waitClosed();

    const wire = await openTls(env.pgPort, { client: null });
    wire.sendStartup({ user: 'analyst', database: 'novadb' });
    const ok = await wire.readMessage();
    assert.equal(ok.type, 'R');
    assert.equal(ok.payload.readInt32BE(0), 0);
    await wire.readUntilReady();
    wire.sendQuery('SELECT name FROM orders LIMIT 1');
    assert.equal(countRows(await wire.readUntilReady()), 1);
    wire.sendTerminate();
    await wire.waitClosed();
  } finally {
    await env.close();
  }
});

test('Ed25519 certificates offer only tls-exporter channel binding', async () => {
  const env = await startPg({
    tls: { key: ED_KEY, cert: ED_CERT, ca: null },
    hba: ['hostssl all all 127.0.0.1/32 scram-sha-256'],
  });
  try {
    const endpointClient = await openTls(env.pgPort, { ca: ED_CERT, client: null });
    const mechanisms = await startupMechanisms(endpointClient, {
      user: 'analyst',
      database: 'novadb',
    });
    assert.deepEqual(mechanisms, ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256']);
    sendScramFirst(
      endpointClient,
      'SCRAM-SHA-256-PLUS',
      'p=tls-server-end-point,,n=analyst,r=rOprNGfwEbeRWgbNEkqO',
    );
    const unavailable = fieldsOf((await endpointClient.readMessage()).payload);
    assert.equal(unavailable.C, '42501');
    assert.match(unavailable.D ?? '', /channel binding type tls-server-end-point is not available/);
    await endpointClient.waitClosed();

    const exporterClient = await openTls(env.pgPort, { ca: ED_CERT, client: null });
    await startupMechanisms(exporterClient, { user: 'analyst', database: 'novadb' });
    await scramHandshake(exporterClient, {
      user: 'analyst',
      mechanism: 'SCRAM-SHA-256-PLUS',
      gs2Flag: 'p=tls-exporter',
      channelBinding: exporterBinding(exporterClient),
    });
    exporterClient.sendQuery('SELECT name FROM orders');
    assert.equal(countRows(await exporterClient.readUntilReady()), 3);
    exporterClient.sendTerminate();
    await exporterClient.waitClosed();
  } finally {
    await env.close();
  }
});

test('pipelined startup after SSLRequest and broken handshakes are rejected cleanly', async () => {
  const env = await startPg({
    tls: { key: SERVER_KEY, cert: SERVER_CERT, ca: CA_PEM },
    hba: ['hostssl all all 127.0.0.1/32 trust'],
  });
  try {
    const pipelined = await plainWire(env.pgPort);
    const params = Buffer.concat([
      cstr('user'), cstr('analyst'), cstr('database'), cstr('novadb'), Buffer.from([0]),
    ]);
    const startup = Buffer.concat([int32(196608), params]);
    pipelined.writeRaw(
      Buffer.concat([sslRequest(), int32(4 + startup.length), startup]),
    );
    const error = fieldsOf((await pipelined.readMessage()).payload);
    assert.equal(error.C, '08P01');
    assert.match(error.M ?? '', /unexpected data after SSLRequest/);
    await pipelined.waitClosed();

    const broken = await plainWire(env.pgPort);
    broken.sendSSLRequest();
    assert.equal(await broken.readByte(), 'S');
    broken.writeRaw(Buffer.from('not a tls client hello'));
    await broken.waitClosed();

    const healthy = await openTls(env.pgPort, { client: null });
    healthy.sendStartup({ user: 'analyst', database: 'novadb' });
    const ok = await healthy.readMessage();
    assert.equal(ok.type, 'R');
    assert.equal(ok.payload.readInt32BE(0), 0);
    await healthy.readUntilReady();
    healthy.sendQuery('SELECT name FROM orders LIMIT 1');
    assert.equal(countRows(await healthy.readUntilReady()), 1);
    healthy.sendTerminate();
    await healthy.waitClosed();
    await Promise.all([env.server.pg!.close(), env.server.pg!.close()]);
  } finally {
    await env.close();
  }
});

test('a server without a CA refuses presented client certificates', async () => {
  const env = await startPg({
    tls: { key: SERVER_KEY, cert: SERVER_CERT, ca: null },
    hba: ['hostssl all all 127.0.0.1/32 scram-sha-256'],
  });
  try {
    const wire = await openTls(env.pgPort, { client: CLIENT_CERT });
    wire.sendStartup({ user: 'analyst', database: 'novadb' });
    const rejected = fieldsOf((await wire.readMessage()).payload);
    assert.equal(rejected.C, '42501');
    assert.match(rejected.M ?? '', /client certificate is not trusted/);
    await wire.waitClosed();
  } finally {
    await env.close();
  }
});

test('TLS configuration rejects mismatched keys and unparsable CAs', async () => {
  const base = {
    dataDir: fixtureDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  };
  assert.throws(
    () =>
      parseUserConfig({
        ...base,
        pg: { enabled: false, tls: { key: pem('client.key'), cert: SERVER_CERT, ca: CA_PEM } },
      }),
    { message: 'pg.tls.cert: does not match pg.tls.key' },
  );
  assert.throws(
    () =>
      parseUserConfig({
        ...base,
        pg: {
          enabled: false,
          tls: {
            key: SERVER_KEY,
            cert: SERVER_CERT,
            ca: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
          },
        },
      }),
    { message: /^pg\.tls: invalid TLS material: / },
  );
  const parsed = parseUserConfig({
    ...base,
    pg: {
      enabled: false,
      requireTls: true,
      tls: { key: SERVER_KEY, cert: SERVER_CERT, ca: CA_PEM },
    },
  });
  assert.equal(parsed.pg.requireTls, true);
  assert.equal(parsed.pg.tls?.ca, CA_PEM);
  assert.equal(parsed.pg.hba.length, 0);
});

test('certificateSignatureHash follows RFC 5929 and rejects malformed DER', async () => {
  assert.equal(
    certificateSignatureHash(new X509Certificate(SERVER_CERT).raw),
    'sha256',
  );
  assert.equal(
    certificateSignatureHash(new X509Certificate(pem('server384.pem')).raw),
    'sha384',
  );
  assert.equal(
    certificateSignatureHash(new X509Certificate(pem('server512.pem')).raw),
    'sha512',
  );
  assert.equal(certificateSignatureHash(new X509Certificate(ED_CERT).raw), null);
  assert.equal(certificateSignatureHash(Buffer.from([0x31, 0x00])), null);
  assert.equal(
    certificateSignatureHash(Buffer.from([0x30, 0x04, 0x05, 0x00, 0x05, 0x00])),
    null,
  );
  assert.equal(
    certificateSignatureHash(Buffer.from([0x30, 0x06, 0x05, 0x00, 0x30, 0x02, 0x05, 0x00])),
    null,
  );
  assert.equal(
    certificateSignatureHash(Buffer.from([0x30, 0x07, 0x05, 0x00, 0x30, 0x03, 0x06, 0x01, 0x55])),
    null,
  );
});
