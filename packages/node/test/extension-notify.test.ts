import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  connect as netConnect,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import {
  createSecureContext,
  TLSSocket,
  createServer as createTlsServer,
  type Server as TlsServer,
} from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_NOTIFY_TIMEOUT_MS,
  MAX_EXTENSION_NOTIFY_RECIPIENTS,
  MAX_EXTENSION_NOTIFY_TIMEOUT_MS,
  createExtensionNotificationCallbacks,
  createExtensionReleaseEscalationNotification,
  createExtensionReleaseReminderNotification,
  createExtensionReleaseWebhookNotification,
  parseExtensionNotificationTransport,
  renderExtensionNotification,
  type ExtensionNotificationFacts,
  type ExtensionNotificationMessage,
  type ExtensionNotificationOption,
} from '../src/http/extension-notify.ts';
import {
  ExtensionUpgradeSurface,
  parseExtensionReleaseOptions,
  type ExtensionUpgradePorts,
} from '../src/http/extension-upgrades.ts';

const fixtureDir = mkdtempSync(join(tmpdir(), 'novadb-notify-'));
process.on('exit', () => rmSync(fixtureDir, { recursive: true, force: true }));

function openssl(args: readonly string[]): void {
  execFileSync('openssl', args, { cwd: fixtureDir, stdio: 'ignore' });
}

openssl([
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '3650',
  '-subj', '/CN=NovaDB Notify CA',
]);
openssl([
  'req', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost',
]);
writeFileSync(join(fixtureDir, 'ext.cnf'), 'subjectAltName=DNS:localhost\n');
openssl([
  'x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
  '-CAcreateserial', '-out', 'server.pem', '-days', '3650', '-sha256',
  '-extfile', 'ext.cnf',
]);
const CA_PEM = readFileSync(join(fixtureDir, 'ca.pem'), 'utf8');
const SERVER_KEY = readFileSync(join(fixtureDir, 'server.key'), 'utf8');
const SERVER_CERT = readFileSync(join(fixtureDir, 'server.pem'), 'utf8');

function expectConfigError(run: () => unknown, path: string, pattern?: RegExp): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ConfigError, String(error));
    assert.equal(error.path, path);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

interface CapturedMail {
  readonly from: string;
  readonly to: readonly string[];
  readonly data: string;
}

interface DecodedMail {
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

function decodeMail(raw: string): DecodedMail {
  const split = raw.indexOf('\r\n\r\n');
  assert.ok(split > 0, `missing header separator in ${JSON.stringify(raw)}`);
  const headerBlock = raw.slice(0, split);
  const body = raw.slice(split + 4).replace(/\r\n/g, '');
  const headers: Record<string, string> = {};
  for (const line of headerBlock.split('\r\n')) {
    const colon = line.indexOf(': ');
    assert.ok(colon > 0, `bad header line ${JSON.stringify(line)}`);
    headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 2);
  }
  return { headers, text: Buffer.from(body, 'base64').toString('utf8') };
}

interface SmtpTestOptions {
  readonly mode?: 'plain' | 'starttls' | 'tls';
  readonly greeting?: string;
  readonly rawGreeting?: string;
  readonly ehloExtra?: readonly string[];
  readonly ehloReply?: string;
  readonly startTlsReply?: string;
  readonly stallGreeting?: boolean;
  readonly stallStartTlsHandshake?: boolean;
  readonly closeAfterGreeting?: boolean;
  readonly auth?: { readonly username: string; readonly password: string };
  readonly authRejectCode?: string;
  readonly mailReject?: string;
  readonly rcptReject?: { readonly address: string; readonly code: string };
  readonly dataReject?: string;
  readonly dataBodyReject?: string;
}

interface SmtpTestServer {
  readonly port: number;
  readonly messages: readonly CapturedMail[];
  readonly commands: readonly string[];
  readonly logins: readonly string[];
  close(): Promise<void>;
}

function startSmtp(options: SmtpTestOptions = {}): Promise<SmtpTestServer> {
  const messages: CapturedMail[] = [];
  const commands: string[] = [];
  const logins: string[] = [];
  const sockets = new Set<Socket>();
  const mode = options.mode ?? 'plain';
  const secureContextForServer = createSecureContext({ key: SERVER_KEY, cert: SERVER_CERT });

  const handleLine = (
    line: string,
    state: { phase: 'command' | 'data' | 'login-user' | 'login-pass' },
    session: {
      socket: () => Socket;
      buffer: string[];
      from: string;
      to: string[];
      loginUser: string;
      loginPass: string;
      setSocket: (next: Socket) => void;
    },
    onData: (chunk: Buffer | string) => void,
  ): void => {
    const current = session.socket();
    const write = (text: string): void => {
      current.write(`${text}\r\n`);
    };
    const verifyLogin = (): void => {
      const auth = options.auth;
      const ok =
        auth !== undefined &&
        session.loginUser === auth.username &&
        session.loginPass === auth.password;
      if (ok) {
        logins.push(`${session.loginUser}:${session.loginPass}`);
        write('235 ok');
      } else {
        write(options.authRejectCode ?? '535 bad credentials');
      }
      state.phase = 'command';
    };
    if (state.phase === 'data') {
      if (line === '.') {
        const data = session.buffer.join('\r\n');
        session.buffer = [];
        if (options.dataBodyReject !== undefined) {
          write(options.dataBodyReject);
        } else {
          messages.push({ from: session.from, to: [...session.to], data });
          write('250 queued');
        }
        state.phase = 'command';
      } else {
        session.buffer.push(line);
      }
      return;
    }
    if (state.phase === 'login-user') {
      session.loginUser = Buffer.from(line, 'base64').toString('utf8');
      state.phase = 'login-pass';
      write('334 UGFzc3dvcmQ6');
      return;
    }
    if (state.phase === 'login-pass') {
      session.loginPass = Buffer.from(line, 'base64').toString('utf8');
      verifyLogin();
      return;
    }
    commands.push(line);
    const upper = line.toUpperCase();
    if (upper.startsWith('EHLO')) {
      if (options.ehloReply !== undefined) {
        write(options.ehloReply);
        return;
      }
      const caps = [...(options.ehloExtra ?? [])];
      if (mode === 'starttls' && !caps.includes('STARTTLS')) caps.unshift('STARTTLS');
      const lines = ['test', ...caps, 'READY'];
      lines.forEach((text, index) => {
        write(`250${index === lines.length - 1 ? ' ' : '-'}${text}`);
      });
      return;
    }
    if (upper === 'STARTTLS') {
      const reply = options.startTlsReply ?? '220 ready for tls';
      write(reply);
      if (!reply.startsWith('220')) return;
      current.off('data', onData);
      if (options.stallStartTlsHandshake === true) return;
      const tlsSocket = new TLSSocket(current, {
        isServer: true,
        secureContext: secureContextForServer,
      });
      sockets.add(tlsSocket);
      tlsSocket.on('error', () => undefined);
      session.setSocket(tlsSocket);
      tlsSocket.on('data', onData);
      return;
    }
    if (upper.startsWith('AUTH PLAIN')) {
      const token = line.slice('AUTH PLAIN'.length).trim();
      const parts = Buffer.from(token, 'base64').toString('utf8').split('\0');
      session.loginUser = parts[1] ?? '';
      session.loginPass = parts[2] ?? '';
      verifyLogin();
      return;
    }
    if (upper.startsWith('AUTH LOGIN')) {
      state.phase = 'login-user';
      write('334 VXNlcm5hbWU6');
      return;
    }
    if (upper.startsWith('MAIL FROM:')) {
      if (options.mailReject !== undefined) {
        write(options.mailReject);
        return;
      }
      session.from = /<([^>]*)>/.exec(line)?.[1] ?? '';
      session.to = [];
      write('250 sender ok');
      return;
    }
    if (upper.startsWith('RCPT TO:')) {
      const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
      if (options.rcptReject !== undefined && options.rcptReject.address === address) {
        write(options.rcptReject.code);
        return;
      }
      session.to.push(address);
      write('250 recipient ok');
      return;
    }
    if (upper === 'DATA') {
      if (options.dataReject !== undefined) {
        write(options.dataReject);
        return;
      }
      state.phase = 'data';
      session.buffer = [];
      write('354 go ahead');
      return;
    }
    if (upper === 'QUIT') {
      write('221 bye');
      return;
    }
    write('500 unknown command');
  };

  const connection = (initial: Socket): void => {
    sockets.add(initial);
    initial.on('error', () => undefined);
    let active = initial;
    let buffer = '';
    const state: { phase: 'command' | 'data' | 'login-user' | 'login-pass' } = {
      phase: 'command',
    };
    const session = {
      socket: (): Socket => active,
      buffer: [] as string[],
      from: '',
      to: [] as string[],
      loginUser: '',
      loginPass: '',
      setSocket: (next: Socket): void => {
        active = next;
      },
    };
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString();
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        handleLine(line, state, session, onData);
        if (active !== session.socket()) {
          buffer = '';
          return;
        }
        index = buffer.indexOf('\r\n');
      }
    };
    active.on('data', onData);
    if (options.stallGreeting === true) return;
    if (options.rawGreeting !== undefined) {
      active.write(options.rawGreeting);
    } else {
      active.write(`${options.greeting ?? '220 test ESMTP'}\r\n`);
    }
    if (options.closeAfterGreeting === true) active.end();
  };

  const server: NetServer | TlsServer =
    mode === 'tls'
      ? createTlsServer({ key: SERVER_KEY, cert: SERVER_CERT }, connection)
      : createNetServer(connection);
  return new Promise<SmtpTestServer>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      resolve({
        port: address.port,
        messages,
        commands,
        logins,
        async close(): Promise<void> {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

async function startRaw(
  onConnection: (socket: Socket) => void,
): Promise<{ readonly port: number; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    port: address.port,
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

function smtpOptions(port: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'smtp',
    host: '127.0.0.1',
    port,
    from: 'ops@example.test',
    to: 'approvals@example.test',
    security: 'none',
    timeoutMs: 2_000,
    ...extra,
  };
}

async function closedPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const SAMPLE_FACTS: ExtensionNotificationFacts = {
  kind: 'webhook',
  approvalId: 'approval-1',
  slotId: 'ai',
  action: 'updated',
  fromVersion: '1.0.0',
  fromEntry: 'ai/1.0.0/index.js',
  toVersion: '2.0.0',
  toEntry: 'ai/2.0.0/index.js',
  requestedAt: 1_000,
  expiresAt: null,
  quorum: 2,
  signoffs: 1,
  level: null,
  totalLevels: null,
};

function deliver(
  transport: { send(message: ExtensionNotificationMessage): Promise<void> | void },
  message: ExtensionNotificationMessage,
): Promise<void> {
  return Promise.resolve().then(() => transport.send(message));
}

test('notification options validate closed shapes and redact summary targets', () => {
  assert.equal(parseExtensionNotificationTransport(undefined, 'notify'), null);
  assert.equal(parseExtensionNotificationTransport(null, 'notify'), null);

  const messages: ExtensionNotificationMessage[] = [];
  const bare = parseExtensionNotificationTransport((message: ExtensionNotificationMessage) => {
    messages.push(message);
  }, 'notify')!;
  assert.equal(bare.id, 'custom');
  assert.equal(bare.target, 'custom:custom');
  const rendered = renderExtensionNotification(SAMPLE_FACTS);
  bare.send(rendered);
  assert.deepEqual(messages, [rendered]);

  const custom = parseExtensionNotificationTransport(
    { id: 'chatops', send: (message: ExtensionNotificationMessage) => messages.push(message) },
    'notify',
  )!;
  assert.equal(custom.id, 'chatops');
  assert.equal(custom.target, 'custom:chatops');
  assert.equal(parseExtensionNotificationTransport({ send: () => undefined }, 'notify')!.id, 'custom');
  expectConfigError(
    () => parseExtensionNotificationTransport({ send: () => undefined, extra: 1 }, 'notify'),
    'notify.extra',
    /not a supported custom transport field/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ id: 'chatops' }, 'notify'),
    'notify.send',
    /must be a function/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ id: 'bad id', send: () => undefined }, 'notify'),
    'notify.id',
    /must match/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport(5, 'notify'),
    'notify',
    /SMTP\/HTTP transport object/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ kind: 'sms' }, 'notify'),
    'notify.kind',
    /'smtp', 'http'/,
  );

  const defaultSmtp = parseExtensionNotificationTransport(
    { kind: 'smtp', host: 'mail.example.test', from: 'a@example.test', to: 'b@example.test' },
    'notify',
  )!;
  assert.equal(defaultSmtp.id, 'smtp');
  assert.equal(defaultSmtp.target, 'smtp://mail.example.test:587');
  const noneSmtp = parseExtensionNotificationTransport(
    smtpOptions(2525, { host: '10.0.0.5', to: ['c@example.test', 'd@example.test'] }),
    'notify',
  )!;
  assert.equal(noneSmtp.target, 'smtp://10.0.0.5:2525');
  const tlsSmtp = parseExtensionNotificationTransport(
    {
      kind: 'smtp',
      host: 'mail.example.test',
      security: 'tls',
      from: 'a@example.test',
      to: 'b@example.test',
      username: 'mailer',
      password: 'secret',
      ca: CA_PEM,
      subjectPrefix: '[Release] ',
      timeoutMs: 5_000,
      heloDomain: 'client.example.test',
    },
    'notify',
  )!;
  assert.equal(tlsSmtp.target, 'smtp://mail.example.test:465');

  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), subject: 'x' }, 'notify'),
    'notify.subject',
    /not a supported SMTP notification field/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), host: 'bad host' }, 'notify'),
    'notify.host',
    /must match/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), host: 5 }, 'notify'),
    'notify.host',
    /must match/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), security: 'ssl' }, 'notify'),
    'notify.security',
    /must be one of none, starttls, tls/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), security: 5 }, 'notify'),
    'notify.security',
    /must be one of/,
  );
  for (const port of ['25', 25.5, 0, 70_000]) {
    expectConfigError(
      () => parseExtensionNotificationTransport({ ...smtpOptions(25), port }, 'notify'),
      'notify.port',
      /integer in \[1, 65535\]/,
    );
  }
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), from: 'Ops <a@b.test>' }, 'notify'),
    'notify.from',
    /bare email address/,
  );
  expectConfigError(
    () =>
      parseExtensionNotificationTransport(
        { ...smtpOptions(25), from: `${'a'.repeat(250)}@b.co` },
        'notify',
      ),
    'notify.from',
    /bare email address/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), from: 5 }, 'notify'),
    'notify.from',
    /bare email address/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), to: [] }, 'notify'),
    'notify.to',
    /email address or a non-empty address list/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), to: 5 }, 'notify'),
    'notify.to',
    /email address or a non-empty address list/,
  );
  expectConfigError(
    () =>
      parseExtensionNotificationTransport(
        {
          ...smtpOptions(25),
          to: Array.from({ length: MAX_EXTENSION_NOTIFY_RECIPIENTS + 1 }, (_, index) => `u${index}@example.test`),
        },
        'notify',
      ),
    'notify.to',
    /at most 32 addresses/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), to: ['ok@example.test', 'bad'] }, 'notify'),
    'notify.to[1]',
    /bare email address/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), to: 'bad' }, 'notify'),
    'notify.to',
    /bare email address/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), username: 'mailer' }, 'notify'),
    'notify',
    /both username and password/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), password: 'secret' }, 'notify'),
    'notify',
    /both username and password/,
  );
  expectConfigError(
    () =>
      parseExtensionNotificationTransport(
        { ...smtpOptions(25), username: 'mailer', password: 'secret\r\n' },
        'notify',
      ),
    'notify.password',
    /single-line string/,
  );
  expectConfigError(
    () =>
      parseExtensionNotificationTransport(
        { ...smtpOptions(25), username: '', password: 'secret' },
        'notify',
      ),
    'notify.username',
    /single-line string/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), ca: 5 }, 'notify'),
    'notify.ca',
    /non-empty PEM string/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), ca: '' }, 'notify'),
    'notify.ca',
    /non-empty PEM string/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), ca: 'x'.repeat(16_385) }, 'notify'),
    'notify.ca',
    /non-empty PEM string/,
  );
  for (const subjectPrefix of ['', 'bad\r\n', 'p'.repeat(65)]) {
    expectConfigError(
      () => parseExtensionNotificationTransport({ ...smtpOptions(25), subjectPrefix }, 'notify'),
      'notify.subjectPrefix',
      /single-line string/,
    );
  }
  for (const timeoutMs of ['100', 1.5, 0, MAX_EXTENSION_NOTIFY_TIMEOUT_MS + 1]) {
    expectConfigError(
      () => parseExtensionNotificationTransport({ ...smtpOptions(25), timeoutMs }, 'notify'),
      'notify.timeoutMs',
      /integer in \[1, 60000\]/,
    );
  }
  expectConfigError(
    () => parseExtensionNotificationTransport({ ...smtpOptions(25), heloDomain: 'bad host' }, 'notify'),
    'notify.heloDomain',
    /must match/,
  );

  const http = parseExtensionNotificationTransport(
    {
      kind: 'http',
      url: 'http://127.0.0.1:9000/hook?token=hidden',
      token: 'bearer-token',
      headers: { 'x-trace': 'abc' },
      timeoutMs: 2_000,
    },
    'notify',
  )!;
  assert.equal(http.id, 'http');
  assert.equal(http.target, 'http://127.0.0.1:9000/hook');
  const https = parseExtensionNotificationTransport(
    { kind: 'http', url: 'https://chat.example.test/a/b' },
    'notify',
  )!;
  assert.equal(https.target, 'https://chat.example.test/a/b');

  expectConfigError(
    () => parseExtensionNotificationTransport({ kind: 'http', url: 'http://x.test/h', method: 'POST' }, 'notify'),
    'notify.method',
    /not a supported HTTP notification field/,
  );
  for (const url of [5, '', `http://x.test/${'a'.repeat(2048)}`]) {
    expectConfigError(
      () => parseExtensionNotificationTransport({ kind: 'http', url }, 'notify'),
      'notify.url',
      /non-empty URL string/,
    );
  }
  expectConfigError(
    () => parseExtensionNotificationTransport({ kind: 'http', url: 'not an url' }, 'notify'),
    'notify.url',
    /must be an absolute URL/,
  );
  expectConfigError(
    () => parseExtensionNotificationTransport({ kind: 'http', url: 'ftp://x.test/h' }, 'notify'),
    'notify.url',
    /'http' or 'https'/,
  );
  for (const url of ['http://user:pass@x.test/h', 'http://user@x.test/h', 'http://:pass@x.test/h']) {
    expectConfigError(
      () => parseExtensionNotificationTransport({ kind: 'http', url }, 'notify'),
      'notify.url',
      /must not embed credentials/,
    );
  }
  for (const token of [5, '', 'bad\ntoken', 't'.repeat(513)]) {
    expectConfigError(
      () => parseExtensionNotificationTransport({ kind: 'http', url: 'http://x.test/h', token }, 'notify'),
      'notify.token',
      /single-line string/,
    );
  }
  expectConfigError(
    () => parseExtensionNotificationTransport({ kind: 'http', url: 'http://x.test/h', headers: [] }, 'notify'),
    'notify.headers',
    /plain object/,
  );
  expectConfigError(
    () =>
      parseExtensionNotificationTransport(
        {
          kind: 'http',
          url: 'http://x.test/h',
          headers: Object.fromEntries(
            Array.from({ length: 33 }, (_, index) => [`x-h${index}`, 'v']),
          ),
        },
        'notify',
      ),
    'notify.headers',
    /at most 32 headers/,
  );
  for (const name of ['h'.repeat(65), 'bad header', 'Authorization', 'Content-Type']) {
    expectConfigError(
      () =>
        parseExtensionNotificationTransport(
          { kind: 'http', url: 'http://x.test/h', headers: { [name]: 'v' } },
          'notify',
        ),
      `notify.headers.${name}`,
      /not a supported notification header name/,
    );
  }
  for (const value of [5, 'v'.repeat(1025), 'bad\r\nvalue']) {
    expectConfigError(
      () =>
        parseExtensionNotificationTransport(
          { kind: 'http', url: 'http://x.test/h', headers: { 'x-trace': value } },
          'notify',
        ),
      'notify.headers.x-trace',
      /single-line string/,
    );
  }
  expectConfigError(
    () => parseExtensionNotificationTransport({ kind: 'http', url: 'http://x.test/h', timeoutMs: 0 }, 'notify'),
    'notify.timeoutMs',
    /integer in \[1, 60000\]/,
  );
});

test('release notification renderers produce deterministic subjects, texts and facts', () => {
  const webhook = createExtensionReleaseWebhookNotification({
    approvalId: 'approval-1',
    slotId: 'ai',
    action: 'updated',
    fromVersion: '1.0.0',
    fromEntry: 'ai/1.0.0/index.js',
    toVersion: '2.0.0',
    toEntry: 'ai/2.0.0/index.js',
    requestedAt: 1_000,
    expiresAt: null,
    quorum: 2,
    signoffs: 1,
  });
  assert.equal(webhook.kind, 'webhook');
  assert.equal(webhook.subject, 'Release approval requested: updated ai 2.0.0');
  assert.equal(
    webhook.text,
    [
      'NovaDB release notification (webhook)',
      'approvalId: approval-1',
      'slotId: ai',
      'action: updated',
      'fromVersion: 1.0.0',
      'fromEntry: ai/1.0.0/index.js',
      'toVersion: 2.0.0',
      'toEntry: ai/2.0.0/index.js',
      'requestedAt: 1970-01-01T00:00:01.000Z',
      'expiresAt: none',
      'quorum: 2',
      'signoffs: 1',
      'escalation: none',
    ].join('\n'),
  );
  assert.deepEqual(webhook.facts, SAMPLE_FACTS);

  const reminder = createExtensionReleaseReminderNotification({
    approvalId: 'approval-2',
    slotId: 'monitor',
    action: 'added',
    toVersion: '3.0.0',
    requestedAt: 1_000,
    expiresAt: 2_000,
    remindAt: 1_500,
    quorum: 1,
    signoffs: 0,
  });
  assert.equal(reminder.subject, 'Release approval reminder: added monitor 3.0.0');
  assert.match(reminder.text, /fromVersion: none/);
  assert.match(reminder.text, /expiresAt: 1970-01-01T00:00:02.000Z/);
  assert.match(reminder.text, /escalation: none/);

  const escalation = createExtensionReleaseEscalationNotification({
    approvalId: 'approval-3',
    slotId: 'workbench',
    action: 'removed',
    toVersion: '4.0.0',
    requestedAt: 1_000,
    expiresAt: 2_000,
    quorum: 3,
    signoffs: 2,
    level: 2,
    escalateAt: 1_800,
    totalLevels: 3,
  });
  assert.equal(
    escalation.subject,
    'Release approval escalation 2/3: removed workbench 4.0.0',
  );
  assert.match(escalation.text, /escalation: 2\/3/);
  assert.match(escalation.text, /signoffs: 2/);
});

test('release notification callbacks render each event and propagate transport failures', async () => {
  const sent: ExtensionNotificationMessage[] = [];
  const callbacks = createExtensionNotificationCallbacks({
    id: 'capture',
    target: 'custom:capture',
    send: (message) => {
      sent.push(message);
    },
  });
  const reminder = {
    approvalId: 'approval-2',
    slotId: 'ai',
    action: 'updated' as const,
    toVersion: '2.0.0',
    requestedAt: 1_000,
    expiresAt: 2_000,
    remindAt: 1_500,
    quorum: 2,
    signoffs: 1,
  };
  const escalation = {
    approvalId: 'approval-2',
    slotId: 'ai',
    action: 'updated' as const,
    toVersion: '2.0.0',
    requestedAt: 1_000,
    expiresAt: 2_000,
    quorum: 2,
    signoffs: 1,
    level: 1,
    escalateAt: 1_800,
    totalLevels: 2,
  };
  const webhook = {
    approvalId: 'approval-2',
    slotId: 'ai',
    action: 'updated' as const,
    fromVersion: null,
    fromEntry: null,
    toVersion: '2.0.0',
    toEntry: '',
    requestedAt: 1_000,
    expiresAt: 2_000,
    quorum: 2,
    signoffs: 1,
  };
  await callbacks.reminder(reminder);
  await callbacks.escalation(escalation);
  await callbacks.webhook(webhook, { recipient: 0, recipientId: 'notify', attempt: 1 });
  assert.deepEqual(
    sent.map((message) => message.kind),
    ['reminder', 'escalation', 'webhook'],
  );
  assert.equal(sent[2]!.facts.fromVersion, null);
  assert.equal(sent[2]!.facts.toEntry, '');

  const failing = createExtensionNotificationCallbacks({
    id: 'failing',
    target: 'custom:failing',
    send: () => Promise.reject(new Error('transport offline')),
  });
  await assert.rejects(Promise.resolve().then(() => failing.reminder(reminder)), /transport offline/);
});

test('SMTP transport delivers plain authenticated mail with multiple recipients', async () => {
  const server = await startSmtp({
    ehloExtra: ['AUTH PLAIN LOGIN', '8BITMIME'],
    auth: { username: 'mailer', password: 's3cret' },
  });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(server.port, {
        to: ['a@example.test', 'b@example.test'],
        username: 'mailer',
        password: 's3cret',
        subjectPrefix: '[Release] ',
        heloDomain: 'novadb.test',
      }),
      'notify',
    )!;
    await deliver(transport, renderExtensionNotification(SAMPLE_FACTS));
    assert.equal(server.messages.length, 1);
    const mail = server.messages[0]!;
    assert.equal(mail.from, 'ops@example.test');
    assert.deepEqual(mail.to, ['a@example.test', 'b@example.test']);
    assert.deepEqual(server.logins, ['mailer:s3cret']);
    assert.ok(server.commands.includes('EHLO novadb.test'));
    assert.ok(server.commands.some((line) => line.startsWith('AUTH PLAIN ')));
    const decoded = decodeMail(mail.data);
    assert.equal(decoded.headers['from'], 'ops@example.test');
    assert.equal(decoded.headers['to'], 'a@example.test, b@example.test');
    assert.equal(
      decoded.headers['subject'],
      '[Release] Release approval requested: updated ai 2.0.0',
    );
    assert.equal(decoded.headers['mime-version'], '1.0');
    assert.equal(decoded.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(decoded.headers['content-transfer-encoding'], 'base64');
    assert.match(decoded.headers['message-id'] ?? '', /^<novadb\.\d+\.\d+\.[0-9a-f-]+@novadb\.test>$/);
    assert.match(decoded.headers['date'] ?? '', /GMT$/);
    assert.equal(decoded.text, renderExtensionNotification(SAMPLE_FACTS).text);
  } finally {
    await server.close();
  }
});

test('SMTP transport authenticates with LOGIN and encodes non-ASCII subjects', async () => {
  const server = await startSmtp({
    ehloExtra: ['AUTH  LOGIN'],
    auth: { username: 'mailer', password: 'login-secret' },
  });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(server.port, { username: 'mailer', password: 'login-secret' }),
      'notify',
    )!;
    const subject = 'Release \u00e9 approval';
    await deliver(transport, {
      kind: 'reminder',
      subject,
      text: 'body text',
      facts: { ...SAMPLE_FACTS, kind: 'reminder' },
    });
    assert.deepEqual(server.logins, ['mailer:login-secret']);
    const decoded = decodeMail(server.messages[0]!.data);
    const rawSubject = decoded.headers['subject'] ?? '';
    assert.match(rawSubject, /^=\?UTF-8\?B\?/);
    const encoded = rawSubject.slice('=?UTF-8?B?'.length, -'?='.length);
    assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), subject);
    assert.equal(decoded.text, 'body text');
  } finally {
    await server.close();
  }
});

test('SMTP transport upgrades STARTTLS and verifies the server certificate', async () => {
  const server = await startSmtp({ mode: 'starttls' });
  try {
    const transport = parseExtensionNotificationTransport(
      {
        kind: 'smtp',
        host: 'localhost',
        port: server.port,
        from: 'ops@example.test',
        to: 'approvals@example.test',
        security: 'starttls',
        ca: CA_PEM,
        timeoutMs: 2_000,
      },
      'notify',
    )!;
    await deliver(transport, renderExtensionNotification(SAMPLE_FACTS));
    assert.equal(server.messages.length, 1);
    assert.equal(server.commands.filter((line) => line.startsWith('EHLO')).length, 2);
    assert.ok(server.commands.includes('STARTTLS'));
    assert.equal(decodeMail(server.messages[0]!.data).text, renderExtensionNotification(SAMPLE_FACTS).text);
  } finally {
    await server.close();
  }
});

test('SMTP transport rejects missing, refused and unverifiable STARTTLS', async () => {
  const plain = await startSmtp();
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(plain.port, { security: 'starttls', timeoutMs: 500 }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /does not advertise STARTTLS/,
    );
  } finally {
    await plain.close();
  }
  const refusing = await startSmtp({ mode: 'starttls', startTlsReply: '454 try later' });
  try {
    const transport = parseExtensionNotificationTransport(
      {
        kind: 'smtp',
        host: '127.0.0.1',
        port: refusing.port,
        from: 'ops@example.test',
        to: 'approvals@example.test',
        security: 'starttls',
        timeoutMs: 500,
      },
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /STARTTLS answered 454: try later/,
    );
  } finally {
    await refusing.close();
  }
  const tls = await startSmtp({ mode: 'starttls' });
  try {
    const mismatch = parseExtensionNotificationTransport(
      {
        kind: 'smtp',
        host: '127.0.0.1',
        port: tls.port,
        from: 'ops@example.test',
        to: 'approvals@example.test',
        security: 'starttls',
        ca: CA_PEM,
        timeoutMs: 2_000,
      },
      'notify',
    )!;
    await assert.rejects(
      deliver(mismatch, renderExtensionNotification(SAMPLE_FACTS)),
      /STARTTLS handshake with 127\.0\.0\.1 failed/,
    );
    const untrusted = parseExtensionNotificationTransport(
      {
        kind: 'smtp',
        host: 'localhost',
        port: tls.port,
        from: 'ops@example.test',
        to: 'approvals@example.test',
        security: 'starttls',
        timeoutMs: 2_000,
      },
      'notify',
    )!;
    await assert.rejects(
      deliver(untrusted, renderExtensionNotification(SAMPLE_FACTS)),
      /STARTTLS handshake with localhost failed/,
    );
  } finally {
    await tls.close();
  }
});

test('SMTP transport delivers over implicit TLS and rejects untrusted certificates', async () => {
  const server = await startSmtp({ mode: 'tls' });
  try {
    const transport = parseExtensionNotificationTransport(
      {
        kind: 'smtp',
        host: 'localhost',
        port: server.port,
        from: 'ops@example.test',
        to: 'approvals@example.test',
        security: 'tls',
        ca: CA_PEM,
        timeoutMs: 2_000,
      },
      'notify',
    )!;
    await deliver(transport, renderExtensionNotification(SAMPLE_FACTS));
    assert.equal(server.messages.length, 1);
    const untrusted = parseExtensionNotificationTransport(
      {
        kind: 'smtp',
        host: 'localhost',
        port: server.port,
        from: 'ops@example.test',
        to: 'approvals@example.test',
        security: 'tls',
        timeoutMs: 2_000,
      },
      'notify',
    )!;
    await assert.rejects(
      deliver(untrusted, renderExtensionNotification(SAMPLE_FACTS)),
      /SMTP connection to localhost:\d+ failed/,
    );
  } finally {
    await server.close();
  }
});

test('SMTP transport rejects missing AUTH, unsupported mechanisms and bad credentials', async () => {
  const none = await startSmtp();
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(none.port, { username: 'mailer', password: 's3cret' }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /does not advertise AUTH/,
    );
  } finally {
    await none.close();
  }
  const cram = await startSmtp({ ehloExtra: ['AUTH CRAM-MD5'] });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(cram.port, { username: 'mailer', password: 's3cret' }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /offers no supported AUTH mechanism: CRAM-MD5/,
    );
  } finally {
    await cram.close();
  }
  const wrong = await startSmtp({
    ehloExtra: ['AUTH PLAIN'],
    auth: { username: 'mailer', password: 's3cret' },
  });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(wrong.port, { username: 'mailer', password: 'wrong' }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /AUTH PLAIN answered 535/,
    );
  } finally {
    await wrong.close();
  }
});

test('SMTP transport reports greeting, EHLO, envelope and body rejections', async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly server: SmtpTestOptions;
    readonly pattern: RegExp;
  }> = [
    { name: 'greeting', server: { greeting: '554 go away' }, pattern: /greeting answered 554/ },
    { name: 'ehlo', server: { ehloReply: '500 bad ehlo' }, pattern: /EHLO answered 500/ },
    { name: 'sender', server: { mailReject: '550 sender refused' }, pattern: /MAIL FROM answered 550/ },
    {
      name: 'recipient',
      server: { rcptReject: { address: 'approvals@example.test', code: '550 no such user' } },
      pattern: /RCPT TO answered 550/,
    },
    { name: 'data', server: { dataReject: '554 no data' }, pattern: /DATA answered 554/ },
    {
      name: 'body',
      server: { dataBodyReject: '552 message too large' },
      pattern: /DATA body answered 552/,
    },
  ];
  for (const entry of cases) {
    const server = await startSmtp(entry.server);
    try {
      const transport = parseExtensionNotificationTransport(
        smtpOptions(server.port, { timeoutMs: 1_000 }),
        'notify',
      )!;
      await assert.rejects(
        deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
        entry.pattern,
        entry.name,
      );
    } finally {
      await server.close();
    }
  }
});

test('SMTP transport surfaces timeouts, early closes and refused connections', async () => {
  const stalled = await startSmtp({ stallGreeting: true });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(stalled.port, { timeoutMs: 120 }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /SMTP notification to 127\.0\.0\.1:\d+ timed out after 120 ms/,
    );
  } finally {
    await stalled.close();
  }
  const closing = await startSmtp({ closeAfterGreeting: true });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(closing.port, { timeoutMs: 1_000 }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /closed before the reply arrived|connection failed/,
    );
  } finally {
    await closing.close();
  }
  const refusedPort = await closedPort();
  const transport = parseExtensionNotificationTransport(
    smtpOptions(refusedPort, { timeoutMs: 1_000 }),
    'notify',
  )!;
  await assert.rejects(
    deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
    /SMTP connection to 127\.0\.0\.1:\d+ failed/,
  );
});

test('SMTP transport times out during implicit TLS and STARTTLS handshakes', async () => {
  const plain = await startSmtp({ stallGreeting: true });
  try {
    const tlsTransport = parseExtensionNotificationTransport(
      {
        kind: 'smtp',
        host: '127.0.0.1',
        port: plain.port,
        from: 'ops@example.test',
        to: 'approvals@example.test',
        security: 'tls',
        timeoutMs: 120,
      },
      'notify',
    )!;
    await assert.rejects(
      deliver(tlsTransport, renderExtensionNotification(SAMPLE_FACTS)),
      /timed out after 120 ms/,
    );
  } finally {
    await plain.close();
  }
  const stalledTls = await startSmtp({ mode: 'starttls', stallStartTlsHandshake: true });
  try {
    const upgradeTransport = parseExtensionNotificationTransport(
      {
        kind: 'smtp',
        host: 'localhost',
        port: stalledTls.port,
        from: 'ops@example.test',
        to: 'approvals@example.test',
        security: 'starttls',
        ca: CA_PEM,
        timeoutMs: 120,
      },
      'notify',
    )!;
    await assert.rejects(
      deliver(upgradeTransport, renderExtensionNotification(SAMPLE_FACTS)),
      /timed out after 120 ms/,
    );
  } finally {
    await stalledTls.close();
  }
});

test('SMTP reply reader handles split, queued, short and malformed replies', async () => {
  const split = await startRaw((socket) => {
    socket.write('220 te');
    setTimeout(() => {
      socket.write('st greeting\r\n');
    }, 10);
    let stage = 0;
    socket.on('data', (chunk) => {
      const text = chunk.toString();
      if (stage === 0 && text.includes('EHLO')) {
        stage = 1;
        socket.write('250-test\r\n250-STARTTLS\r\n250 READY\r\n');
      } else if (stage === 1 && text.includes('STARTTLS')) {
        stage = 2;
        socket.write('454 no tls\r\n');
      }
    });
  });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(split.port, { security: 'starttls', timeoutMs: 2_000 }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /STARTTLS answered 454: no tls/,
    );
  } finally {
    await split.close();
  }

  const queued = await startRaw((socket) => {
    socket.write('220 first\r\n220 second\r\n');
  });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(queued.port, { timeoutMs: 1_000 }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /EHLO answered 220: second/,
    );
  } finally {
    await queued.close();
  }

  for (const bad of ['BADLINE', 'XYZ something', '220+weird']) {
    const malformed = await startRaw((socket) => {
      socket.write(`220 ready\r\n${bad}\r\nSECOND BAD\r\n`);
    });
    try {
      const transport = parseExtensionNotificationTransport(
        smtpOptions(malformed.port, { timeoutMs: 1_000 }),
        'notify',
      )!;
      await assert.rejects(
        deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
        /malformed reply line/,
      );
    } finally {
      await malformed.close();
    }
  }

  const reset = await startRaw((socket) => {
    socket.write('220 ready\r\n');
    socket.once('data', () => {
      socket.resetAndDestroy();
    });
  });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(reset.port, { timeoutMs: 1_000 }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /SMTP connection failed/,
    );
  } finally {
    await reset.close();
  }

  const shortReply = await startRaw((socket) => {
    socket.write('220\r\n');
    socket.on('data', (chunk) => {
      if (chunk.toString().toUpperCase().includes('EHLO')) socket.write('250 ok\r\n');
      else socket.write('250\r\n');
    });
  });
  try {
    const transport = parseExtensionNotificationTransport(
      smtpOptions(shortReply.port, { timeoutMs: 1_000 }),
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /DATA answered 250/,
    );
  } finally {
    await shortReply.close();
  }
});

interface HttpCapture {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

async function startHttpCapture(
  respond: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ readonly port: number; readonly requests: readonly HttpCapture[]; close(): Promise<void> }> {
  const requests: HttpCapture[] = [];
  const server = createHttpServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += String(chunk);
    });
    request.on('end', () => {
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body,
      });
      respond(request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    port: address.port,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

test('HTTP transport posts rendered messages with bearer token and custom headers', async () => {
  const capture = await startHttpCapture((_request, response) => {
    response.writeHead(204);
    response.end();
  });
  try {
    const transport = parseExtensionNotificationTransport(
      {
        kind: 'http',
        url: `http://127.0.0.1:${capture.port}/notify?token=hidden`,
        token: 'bearer-token',
        headers: { 'x-trace': 'abc' },
        timeoutMs: 2_000,
      },
      'notify',
    )!;
    assert.equal(transport.id, 'http');
    assert.equal(transport.target, `http://127.0.0.1:${capture.port}/notify`);
    const message = renderExtensionNotification(SAMPLE_FACTS);
    await transport.send(message);
    assert.equal(capture.requests.length, 1);
    const request = capture.requests[0]!;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/notify?token=hidden');
    assert.equal(request.headers['authorization'], 'Bearer bearer-token');
    assert.equal(request.headers['x-trace'], 'abc');
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(request.headers['accept'], 'application/json');
    assert.deepEqual(JSON.parse(request.body) as unknown, message);
  } finally {
    await capture.close();
  }
});

test('HTTP transport supports plain posts without token and headers', async () => {
  const capture = await startHttpCapture((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  try {
    const transport = parseExtensionNotificationTransport(
      { kind: 'http', url: `http://127.0.0.1:${capture.port}/hook` },
      'notify',
    )!;
    await deliver(transport, renderExtensionNotification(SAMPLE_FACTS));
    const request = capture.requests[0]!;
    assert.equal(request.headers['authorization'], undefined);
    assert.equal(request.headers['x-trace'], undefined);
    assert.equal(request.headers['content-type'], 'application/json');
  } finally {
    await capture.close();
  }
});

test('HTTP transport reports error statuses, connection failures and timeouts', async () => {
  const failing = await startHttpCapture((_request, response) => {
    response.writeHead(503, { 'content-type': 'text/plain' });
    response.end('unavailable');
  });
  try {
    const transport = parseExtensionNotificationTransport(
      { kind: 'http', url: `http://127.0.0.1:${failing.port}/hook`, timeoutMs: 1_000 },
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /answered HTTP 503/,
    );
  } finally {
    await failing.close();
  }
  const port = await closedPort();
  const refused = parseExtensionNotificationTransport(
    { kind: 'http', url: `http://127.0.0.1:${port}/hook`, timeoutMs: 1_000 },
    'notify',
  )!;
  await assert.rejects(deliver(refused, renderExtensionNotification(SAMPLE_FACTS)), /fetch failed/);

  const slow = await startHttpCapture((_request, _response) => {
    // Leave the response open so the client aborts at its timeout.
  });
  try {
    const transport = parseExtensionNotificationTransport(
      { kind: 'http', url: `http://127.0.0.1:${slow.port}/hook`, timeoutMs: 120 },
      'notify',
    )!;
    await assert.rejects(
      deliver(transport, renderExtensionNotification(SAMPLE_FACTS)),
      /timed out after 120 ms/,
    );
  } finally {
    await slow.close();
  }
});

function simplePorts(): ExtensionUpgradePorts {
  return {
    configuredVersion: (slotId) => (slotId === 'ai' ? '1.0.0' : undefined),
    load: () => undefined,
  };
}

test('release gate notify option validates closed shapes and requires a gate', () => {
  expectConfigError(
    () =>
      new ExtensionUpgradeSurface(simplePorts(), {
        releaseGateNotify: { kind: 'http', url: 'http://127.0.0.1:9/hook' },
      }),
    'extensionUpgrades.releaseGateNotify',
    /requires releaseGate/,
  );
  expectConfigError(
    () =>
      new ExtensionUpgradeSurface(simplePorts(), {
        releaseGate: { actions: ['updated'] },
        releaseGateNotify: { kind: 'carrier-pigeon' } as unknown as ExtensionNotificationOption,
      }),
    'extensionUpgrades.releaseGateNotify.kind',
    /must be 'smtp', 'http'/,
  );
  const manifest = '/tmp/notify-manifest.json';
  const notify = { kind: 'http' as const, url: 'http://127.0.0.1:9/hook' };
  const parsed = parseExtensionReleaseOptions({ manifest, notify });
  assert.ok(parsed !== null);
  assert.deepEqual(parsed.notify, notify);
  const off = parseExtensionReleaseOptions({ manifest, notify: null });
  assert.ok(off !== null);
  assert.equal(off.notify, undefined);
  expectConfigError(
    () => parseExtensionReleaseOptions({ manifest, notify: { kind: 'http', url: 'ftp://x.test/h' } }),
    'extensionReleases.notify.url',
    /'http' or 'https'/,
  );
});

test('release gate notify delivers reminder, escalation and webhook over HTTP and reports summary', async () => {
  const capture = await startHttpCapture((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-notify-surface-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, 'gate.json');
  let clock = 1_000;
  const hostReminders: unknown[] = [];
  writeFileSync(manifest, JSON.stringify({ slots: { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } } }));
  const surface = new ExtensionUpgradeSurface(simplePorts(), {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 10_000,
      remindBeforeMs: 7_000,
      escalations: [{ beforeMs: 8_000 }],
    },
    releaseGateFile: gateFile,
    releaseGateReminder: (reminder) => {
      hostReminders.push(reminder);
    },
    releaseGateNotify: {
      kind: 'http',
      url: `http://127.0.0.1:${capture.port}/notify?key=hidden`,
      token: 'secret-token',
      timeoutMs: 2_000,
    },
    now: () => clock,
  });
  try {
    await surface.refreshReleases();
    writeFileSync(
      manifest,
      JSON.stringify({ slots: { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } } }),
    );
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    clock = 3_000;
    assert.equal(await surface.escalateReleaseGate(), 1);
    clock = 4_000;
    assert.equal(await surface.remindReleaseGate(), 1);
    assert.equal(hostReminders.length, 1);
    assert.equal(capture.requests.length, 3);
    assert.equal(capture.requests[0]!.headers['authorization'], 'Bearer secret-token');
    const kinds = capture.requests.map((request) => JSON.parse(request.body).kind as string);
    assert.deepEqual(kinds, ['webhook', 'escalation', 'reminder']);
    const webhook = JSON.parse(capture.requests[0]!.body) as ExtensionNotificationMessage;
    assert.equal(webhook.subject, 'Release approval requested: updated ai 2.0.0');
    assert.equal(webhook.facts.fromVersion, '1.0.0');
    const escalation = JSON.parse(capture.requests[1]!.body) as ExtensionNotificationMessage;
    assert.equal(escalation.subject, 'Release approval escalation 1/1: updated ai 2.0.0');
    assert.equal(escalation.facts.level, 1);
    const reminder = JSON.parse(capture.requests[2]!.body) as ExtensionNotificationMessage;
    assert.equal(reminder.subject, 'Release approval reminder: updated ai 2.0.0');
    assert.deepEqual(surface.releases()?.gate?.notify, {
      transport: 'http',
      target: `http://127.0.0.1:${capture.port}/notify`,
    });
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
    await capture.close();
  }
});

test('release gate notify avoids recipient id clashes and retries failing transports', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-notify-clash-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, 'gate.json');
  let clock = 1_000;
  writeFileSync(manifest, JSON.stringify({ slots: { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } } }));
  let attempts = 0;
  const hostWebhooks: string[] = [];
  let failing = true;
  const surface = new ExtensionUpgradeSurface(simplePorts(), {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 10_000, remindBeforeMs: 7_000 },
    releaseGateFile: gateFile,
    releaseGateWebhook: {
      id: 'notify',
      callback: (webhook) => {
        hostWebhooks.push(webhook.approvalId);
      },
    },
    releaseGateRetry: { maxAttempts: 2, backoffMs: 0 },
    releaseGateNotify: {
      send: () => {
        attempts += 1;
        if (failing) throw new Error('mail relay down');
      },
    },
    now: () => clock,
  });
  try {
    await surface.refreshReleases();
    writeFileSync(
      manifest,
      JSON.stringify({ slots: { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } } }),
    );
    await surface.refreshReleases();
    assert.deepEqual(
      surface.releases()!.gate!.webhooks.map((recipient) => recipient.id),
      ['notify', 'notify-2'],
    );
    assert.deepEqual(surface.releases()!.gate!.notify, {
      transport: 'custom',
      target: 'custom:custom',
    });
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    assert.equal(hostWebhooks.length, 1);
    assert.equal(attempts, 1);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 0, deliveredAt: 1_000 },
      { recipient: 1, attempts: 1, nextAttemptAt: 1_000 },
    ]);
    failing = false;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    assert.equal(attempts, 2);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 0, deliveredAt: 1_000 },
      { recipient: 1, attempts: 1, deliveredAt: 1_000 },
    ]);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate notify exposes default timeouts and rejects foreign option objects', () => {
  const defaults = parseExtensionNotificationTransport(
    { kind: 'http', url: 'http://x.test/h' },
    'notify',
  );
  assert.ok(defaults !== null);
  assert.equal(DEFAULT_EXTENSION_NOTIFY_TIMEOUT_MS, 10_000);
  expectConfigError(
    () => parseExtensionNotificationTransport([], 'notify'),
    'notify',
    /SMTP\/HTTP transport object/,
  );
});
