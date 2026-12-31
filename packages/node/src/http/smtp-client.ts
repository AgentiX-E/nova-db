/**
 * Minimal dependency-free SMTP client used by release notifications and
 * Workbench alert email receivers.
 *
 * Supports plain SMTP, STARTTLS and implicit TLS on connect, AUTH PLAIN or
 * AUTH LOGIN when the server advertises them, and base64-encoded UTF-8 text
 * bodies with RFC 2047 subject encoding. One call sends one message and always
 * tears the connection down; callers own retry, audit and redaction.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { randomUUID } from 'node:crypto';

/** Closed set of SMTP transport security modes. */
export const SMTP_SECURITY = Object.freeze([
  'none',
  'starttls',
  'tls',
] as const);

/** Transport security mode of one SMTP connection. */
export type SmtpSecurity = (typeof SMTP_SECURITY)[number];

/** One rendered plain-text email message. */
export interface SmtpMessage {
  readonly subject: string;
  readonly text: string;
}

/** Validated SMTP client settings for one delivery. */
export interface SmtpClientSettings {
  readonly host: string;
  readonly port: number;
  readonly from: string;
  readonly to: readonly string[];
  readonly security: SmtpSecurity;
  readonly timeoutMs: number;
  readonly heloDomain: string;
  readonly username?: string;
  readonly password?: string;
  readonly ca?: string;
  readonly subjectPrefix?: string;
}

let notificationSequence = 0;

/** Sanitize one value so it cannot break an SMTP header line. */
function headerSafe(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

/** Encode an SMTP header value as ASCII or one RFC 2047 UTF-8 watched word. */
function encodeHeaderValue(value: string): string {
  const clean = headerSafe(value);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

interface SmtpReply {
  readonly code: number;
  readonly lines: readonly string[];
}

/**
 * Line-based SMTP reply reader. Replies can span multiple lines and arrive in
 * arbitrarily split chunks; one error or close rejects every pending and
 * future read so a broken connection can never hang a delivery.
 */
class SmtpReplyReader {
  readonly #socket: Socket | TLSSocket;
  readonly #onData: (chunk: Buffer) => void;
  readonly #onError: (error: Error) => void;
  readonly #onClose: () => void;
  readonly #waiters: Array<{
    readonly resolve: (reply: SmtpReply) => void;
    readonly reject: (error: Error) => void;
  }> = [];
  readonly #replies: SmtpReply[] = [];
  #partialLines: string[] = [];
  #buffer = '';
  #failure: Error | null = null;

  constructor(socket: Socket | TLSSocket) {
    this.#socket = socket;
    this.#onData = (chunk: Buffer): void => {
      this.#buffer += chunk.toString('utf8');
      let index = this.#buffer.indexOf('\r\n');
      while (index >= 0) {
        this.#consumeLine(this.#buffer.slice(0, index));
        this.#buffer = this.#buffer.slice(index + 2);
        index = this.#buffer.indexOf('\r\n');
      }
    };
    this.#onError = (error: Error): void => {
      this.#fail(new Error(`SMTP connection failed: ${error.message}`));
    };
    this.#onClose = (): void => {
      this.#fail(new Error('SMTP connection closed before the reply arrived'));
    };
    socket.on('data', this.#onData);
    socket.on('error', this.#onError);
    socket.on('close', this.#onClose);
  }

  #consumeLine(line: string): void {
    if (line.length < 3 || !/^[0-9]{3}/.test(line)) {
      this.#fail(new Error(`SMTP server sent a malformed reply line: ${line}`));
      return;
    }
    const code = Number(line.slice(0, 3));
    const separator = line[3];
    const text = line.slice(4);
    if (separator === '-') {
      this.#partialLines.push(text);
      return;
    }
    if (separator !== ' ' && line.length > 3) {
      this.#fail(new Error(`SMTP server sent a malformed reply line: ${line}`));
      return;
    }
    const reply: SmtpReply = { code, lines: [...this.#partialLines, text] };
    this.#partialLines = [];
    const waiter = this.#waiters.shift();
    if (waiter === undefined) {
      this.#replies.push(reply);
      return;
    }
    waiter.resolve(reply);
  }

  #fail(error: Error): void {
    if (this.#failure !== null) return;
    this.#failure = error;
    const waiters = this.#waiters.splice(0);
    for (const waiter of waiters) waiter.reject(error);
  }

  /** Reject the pending read and every later read with `error`. */
  fail(error: Error): void {
    this.#fail(error);
  }

  next(): Promise<SmtpReply> {
    if (this.#failure !== null) return Promise.reject(this.#failure);
    const queued = this.#replies.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise<SmtpReply>((resolve, reject) => {
      this.#waiters.push({ resolve, reject });
    });
  }

  dispose(): void {
    this.#socket.off('data', this.#onData);
    this.#socket.off('error', this.#onError);
    this.#socket.off('close', this.#onClose);
  }
}

function smtpTimeoutError(settings: SmtpClientSettings): Error {
  return new Error(
    `SMTP notification to ${settings.host}:${settings.port} timed out after ${settings.timeoutMs} ms`,
  );
}

function connectSmtpSocket(settings: SmtpClientSettings): Promise<Socket | TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket =
      settings.security === 'tls'
        ? tlsConnect({
            host: settings.host,
            port: settings.port,
            servername: settings.host,
            ...(settings.ca === undefined ? {} : { ca: settings.ca }),
          })
        : netConnect({ host: settings.host, port: settings.port });
    // Keep one error listener for the whole socket lifetime so a reset that
    // arrives after the reply reader detached can never crash the process.
    socket.on('error', () => undefined);
    const readyEvent = settings.security === 'tls' ? 'secureConnect' : 'connect';
    // An explicit timer bounds the whole connect and TLS handshake instead of
    // relying on socket inactivity, which can miss a stalled handshake.
    const timer = setTimeout(() => {
      socket.destroy();
      reject(smtpTimeoutError(settings));
    }, settings.timeoutMs);
    const onError = (error: Error): void => {
      clearTimeout(timer);
      socket.destroy();
      reject(
        new Error(
          `SMTP connection to ${settings.host}:${settings.port} failed: ${error.message}`,
        ),
      );
    };
    socket.once('error', onError);
    socket.once(readyEvent, () => {
      clearTimeout(timer);
      socket.off('error', onError);
      resolve(socket);
    });
  });
}

function upgradeSmtpTls(settings: SmtpClientSettings, socket: Socket): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = tlsConnect({
      socket,
      servername: settings.host,
      ...(settings.ca === undefined ? {} : { ca: settings.ca }),
    });
    secure.on('error', () => undefined);
    // Arm the deadline on the wrapper itself: a TLSSocket created over an
    // existing socket does not reliably inherit the socket inactivity timer
    // during a stalled handshake.
    const timer = setTimeout(() => {
      secure.destroy();
      reject(smtpTimeoutError(settings));
    }, settings.timeoutMs);
    const onError = (error: Error): void => {
      clearTimeout(timer);
      secure.destroy();
      reject(new Error(`SMTP STARTTLS handshake with ${settings.host} failed: ${error.message}`));
    };
    secure.once('error', onError);
    secure.once('secureConnect', () => {
      clearTimeout(timer);
      secure.off('error', onError);
      resolve(secure);
    });
  });
}

function expectSmtpCode(reply: SmtpReply, expected: number, label: string): void {
  if (reply.code !== expected) {
    throw new Error(`SMTP ${label} answered ${reply.code}: ${reply.lines.join(' | ')}`);
  }
}

function expectSmtpSuccess(reply: SmtpReply, label: string): void {
  if (reply.code < 200 || reply.code > 299) {
    throw new Error(`SMTP ${label} answered ${reply.code}: ${reply.lines.join(' | ')}`);
  }
}

async function sendSmtpCommand(
  socket: Socket | TLSSocket,
  reader: SmtpReplyReader,
  line: string,
): Promise<SmtpReply> {
  socket.write(`${line}\r\n`);
  return reader.next();
}

function smtpEhloCapabilities(lines: readonly string[]): readonly string[] {
  return lines.map((line) => line.trim().toUpperCase()).filter((line) => line.length > 0);
}

function readEhlo(
  socket: Socket | TLSSocket,
  reader: SmtpReplyReader,
  heloDomain: string,
): Promise<readonly string[]> {
  return sendSmtpCommand(socket, reader, `EHLO ${heloDomain}`).then((reply) => {
    expectSmtpCode(reply, 250, 'EHLO');
    return smtpEhloCapabilities(reply.lines.slice(1));
  });
}

function smtpAuthMechanisms(capabilities: readonly string[]): readonly string[] {
  const mechanisms = new Set<string>();
  for (const line of capabilities) {
    if (!line.startsWith('AUTH ')) continue;
    for (const token of line.slice(5).split(' ')) {
      if (token.length > 0) mechanisms.add(token);
    }
  }
  return [...mechanisms];
}

function smtpAuthenticate(
  socket: Socket | TLSSocket,
  reader: SmtpReplyReader,
  capabilities: readonly string[],
  username: string,
  password: string,
): Promise<void> {
  const mechanisms = smtpAuthMechanisms(capabilities);
  if (mechanisms.length === 0) {
    return Promise.reject(new Error('SMTP server does not advertise AUTH'));
  }
  if (mechanisms.includes('PLAIN')) {
    const token = Buffer.from(`\0${username}\0${password}`, 'utf8').toString('base64');
    return sendSmtpCommand(socket, reader, `AUTH PLAIN ${token}`).then((reply) => {
      expectSmtpCode(reply, 235, 'AUTH PLAIN');
    });
  }
  if (!mechanisms.includes('LOGIN')) {
    return Promise.reject(
      new Error(`SMTP server offers no supported AUTH mechanism: ${mechanisms.join(' ')}`),
    );
  }
  return sendSmtpCommand(socket, reader, 'AUTH LOGIN')
    .then((reply) => {
      expectSmtpCode(reply, 334, 'AUTH LOGIN');
      return sendSmtpCommand(socket, reader, Buffer.from(username, 'utf8').toString('base64'));
    })
    .then((reply) => {
      expectSmtpCode(reply, 334, 'AUTH LOGIN user');
      return sendSmtpCommand(socket, reader, Buffer.from(password, 'utf8').toString('base64'));
    })
    .then((reply) => {
      expectSmtpCode(reply, 235, 'AUTH LOGIN password');
    });
}

function smtpMessagePayload(
  settings: SmtpClientSettings,
  message: SmtpMessage,
  heloDomain: string,
): string {
  notificationSequence += 1;
  const subject =
    settings.subjectPrefix === undefined
      ? message.subject
      : `${settings.subjectPrefix}${message.subject}`;
  const body = Buffer.from(message.text, 'utf8')
    .toString('base64')
    .replace(/(.{76})/g, '$1\r\n');
  const headers = [
    `From: ${settings.from}`,
    `To: ${settings.to.join(', ')}`,
    `Subject: ${encodeHeaderValue(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <novadb.${process.pid}.${notificationSequence}.${randomUUID()}@${heloDomain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${body}`;
}

export async function sendSmtpMessage(
  settings: SmtpClientSettings,
  message: SmtpMessage,
): Promise<void> {
  const initial = await connectSmtpSocket(settings);
  let socket: Socket | TLSSocket = initial;
  let reader = new SmtpReplyReader(socket);
  const armTimeout = (target: Socket | TLSSocket, active: SmtpReplyReader): void => {
    target.setTimeout(settings.timeoutMs, () => {
      active.fail(smtpTimeoutError(settings));
      target.destroy();
    });
  };
  armTimeout(socket, reader);
  try {
    const greeting = await reader.next();
    expectSmtpCode(greeting, 220, 'greeting');
    let capabilities = await readEhlo(socket, reader, settings.heloDomain);
    if (settings.security === 'starttls') {
      if (!capabilities.includes('STARTTLS')) {
        throw new Error('SMTP server does not advertise STARTTLS');
      }
      const reply = await sendSmtpCommand(socket, reader, 'STARTTLS');
      expectSmtpCode(reply, 220, 'STARTTLS');
      reader.dispose();
      socket = await upgradeSmtpTls(settings, socket);
      reader = new SmtpReplyReader(socket);
      armTimeout(socket, reader);
      capabilities = await readEhlo(socket, reader, settings.heloDomain);
    }
    if (settings.username !== undefined) {
      await smtpAuthenticate(socket, reader, capabilities, settings.username, settings.password!);
    }
    expectSmtpSuccess(
      await sendSmtpCommand(socket, reader, `MAIL FROM:<${settings.from}>`),
      'MAIL FROM',
    );
    for (const recipient of settings.to) {
      expectSmtpSuccess(
        await sendSmtpCommand(socket, reader, `RCPT TO:<${recipient}>`),
        'RCPT TO',
      );
    }
    expectSmtpCode(await sendSmtpCommand(socket, reader, 'DATA'), 354, 'DATA');
    socket.write(`${smtpMessagePayload(settings, message, settings.heloDomain)}\r\n.\r\n`);
    expectSmtpSuccess(await reader.next(), 'DATA body');
    socket.write('QUIT\r\n');
  } finally {
    reader.dispose();
    socket.end();
  }
}
