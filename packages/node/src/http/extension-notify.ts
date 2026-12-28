/**
 * Built-in notification transports for release approval events.
 *
 * A release gate already retries, dead-letters and audits every reminder,
 * escalation and webhook callback it invokes. This module turns those
 * callbacks into real deliveries over transports that need no external
 * dependency: an SMTP client (plain, STARTTLS or implicit TLS, AUTH PLAIN or
 * LOGIN), an HTTP chat webhook, or a host-injected custom transport. Because
 * the release gate keeps ownership of retries and dead letters, a transport
 * only has to report success or throw with a descriptive error.
 *
 * Transports are parsed from a closed option shape so misconfiguration fails
 * at startup with `ConfigError` instead of on the first alert. Summaries only
 * expose the transport id and a redacted target: credentials, query strings
 * and headers never leak into summaries, errors or observations.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { randomUUID } from 'node:crypto';
import { isPlainObject } from '../envelope.ts';
import { ConfigError } from '../errors.ts';
import type { ExtensionReleaseGateAction } from './release-gate.ts';
import type {
  ExtensionReleaseGateEscalation,
  ExtensionReleaseGateReminder,
  ExtensionReleaseGateWebhook,
  ReleaseGateEscalationCallback,
  ReleaseGateReminderCallback,
  ReleaseGateWebhookCallback,
} from './extension-upgrades.ts';

/** Default timeout of one notification delivery in ms. */
export const DEFAULT_EXTENSION_NOTIFY_TIMEOUT_MS = 10_000;

/** Largest timeout a deployment may configure for one delivery in ms. */
export const MAX_EXTENSION_NOTIFY_TIMEOUT_MS = 60_000;

/** Largest number of SMTP recipients one transport accepts. */
export const MAX_EXTENSION_NOTIFY_RECIPIENTS = 32;

/** Closed set of SMTP transport security modes. */
export const EXTENSION_NOTIFY_SMTP_SECURITY = Object.freeze([
  'none',
  'starttls',
  'tls',
] as const);

/** Transport security mode of an SMTP notification. */
export type ExtensionNotifySmtpSecurity = (typeof EXTENSION_NOTIFY_SMTP_SECURITY)[number];

/** Hostname or IPv4 literal accepted by SMTP transport options. */
export const EXTENSION_NOTIFY_HOST_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;

/** Bare email address accepted for `from` and `to` fields. */
export const EXTENSION_NOTIFY_ADDRESS_PATTERN =
  /^[^\s<>@,;:"]+@[^\s<>@,;:"]+\.[^\s<>@,;:"]+$/;

/** Identifier shape of a custom notification transport. */
export const EXTENSION_NOTIFY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const MAX_EXTENSION_NOTIFY_ADDRESS_LENGTH = 254;
const MAX_EXTENSION_NOTIFY_URL_LENGTH = 2048;
const MAX_EXTENSION_NOTIFY_TOKEN_LENGTH = 512;
const MAX_EXTENSION_NOTIFY_HEADER_COUNT = 32;
const MAX_EXTENSION_NOTIFY_HEADER_NAME_LENGTH = 64;
const MAX_EXTENSION_NOTIFY_HEADER_VALUE_LENGTH = 1024;
const MAX_EXTENSION_NOTIFY_PREFIX_LENGTH = 64;
const MAX_EXTENSION_NOTIFY_CA_LENGTH = 16_384;
const MAX_EXTENSION_NOTIFY_CREDENTIAL_LENGTH = 256;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const RESERVED_HEADER_NAMES = new Set([
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'host',
  'transfer-encoding',
]);
const SMTP_OPTION_KEYS = new Set([
  'kind',
  'host',
  'port',
  'from',
  'to',
  'security',
  'username',
  'password',
  'ca',
  'subjectPrefix',
  'timeoutMs',
  'heloDomain',
]);
const HTTP_OPTION_KEYS = new Set(['kind', 'url', 'token', 'headers', 'timeoutMs']);
const CUSTOM_OPTION_KEYS = new Set(['id', 'send']);

/** Release event announced by one notification. */
export type ExtensionNotificationKind = 'reminder' | 'escalation' | 'webhook';

/** Structured facts shared by every notification renderer. */
export interface ExtensionNotificationFacts {
  readonly kind: ExtensionNotificationKind;
  readonly approvalId: string;
  readonly slotId: string;
  readonly action: ExtensionReleaseGateAction;
  readonly fromVersion: string | null;
  readonly fromEntry: string | null;
  readonly toVersion: string;
  readonly toEntry: string | null;
  readonly requestedAt: number;
  readonly expiresAt: number | null;
  readonly quorum: number;
  readonly signoffs: number;
  readonly level: number | null;
  readonly totalLevels: number | null;
}

/** One rendered notification handed to an outbound transport. */
export interface ExtensionNotificationMessage {
  readonly kind: ExtensionNotificationKind;
  readonly subject: string;
  readonly text: string;
  readonly facts: ExtensionNotificationFacts;
}

/** Custom transport object accepted at configuration time; `id` defaults to `custom`. */
export interface ExtensionCustomNotificationTransport {
  /** Stable identifier shown in summaries; defaults to `custom`. */
  readonly id?: string;
  /** Deliver one notification; throw or reject to report failure. */
  send(message: ExtensionNotificationMessage): Promise<void> | void;
}

/** Host-injected custom transport that delivers rendered notifications. */
export interface ExtensionNotificationTransport {
  /** Stable identifier shown in summaries, matching `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`. */
  readonly id: string;
  /** Deliver one notification; throw or reject to report failure. */
  send(message: ExtensionNotificationMessage): Promise<void> | void;
}

/** Bare send function accepted as a custom anonymous transport. */
export type ExtensionNotificationSend = (
  message: ExtensionNotificationMessage,
) => Promise<void> | void;

/** SMTP transport option object. */
export interface ExtensionSmtpNotificationOptions {
  readonly kind: 'smtp';
  /** SMTP host name or IPv4 literal. */
  readonly host: string;
  /** SMTP port; defaults to 25 for `none`, 587 for `starttls` and 465 for `tls`. */
  readonly port?: number;
  /** Envelope sender address. */
  readonly from: string;
  /** One recipient address or an ordered list of up to 32 addresses. */
  readonly to: string | readonly string[];
  /** Connection security; defaults to `starttls`. */
  readonly security?: ExtensionNotifySmtpSecurity;
  /** SMTP authentication user; requires `password`. */
  readonly username?: string;
  /** SMTP authentication password; requires `username`. */
  readonly password?: string;
  /** Extra PEM CA certificates trusted for STARTTLS or implicit TLS. */
  readonly ca?: string;
  /** Prefix prepended to every rendered subject before header encoding. */
  readonly subjectPrefix?: string;
  /** Delivery timeout in ms, an integer in `[1, 60000]`; defaults to 10000. */
  readonly timeoutMs?: number;
  /** Name used in EHLO and the Message-ID domain; defaults to `localhost`. */
  readonly heloDomain?: string;
}

/** HTTP chat/IM webhook transport option object. */
export interface ExtensionHttpNotificationOptions {
  readonly kind: 'http';
  /** Absolute http(s) URL without embedded credentials. */
  readonly url: string;
  /** Optional bearer token sent as the Authorization header. */
  readonly token?: string;
  /** Extra request headers; framing and credential headers are reserved. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Delivery timeout in ms, an integer in `[1, 60000]`; defaults to 10000. */
  readonly timeoutMs?: number;
}

/** Accepted notification option at configuration time. */
export type ExtensionNotificationOption =
  | ExtensionSmtpNotificationOptions
  | ExtensionHttpNotificationOptions
  | ExtensionCustomNotificationTransport
  | ExtensionNotificationSend;

/** Redacted summary of the configured notification transport. */
export interface ExtensionNotificationTransportSummary {
  /** Transport id: `smtp`, `http` or a custom transport id. */
  readonly transport: string;
  /** Redacted destination without credentials, query strings or secrets. */
  readonly target: string;
}

/** Normalized transport ready to deliver notifications. */
export interface ResolvedExtensionNotificationTransport {
  readonly id: string;
  readonly target: string;
  readonly send: ExtensionNotificationSend;
}

/** Callback set binding one transport to the release gate events. */
export interface ExtensionNotificationCallbacks {
  readonly reminder: ReleaseGateReminderCallback;
  readonly escalation: ReleaseGateEscalationCallback;
  readonly webhook: ReleaseGateWebhookCallback;
}

let notificationSequence = 0;

function parseNotifyTimeout(value: unknown, path: string): number {
  if (value === undefined) return DEFAULT_EXTENSION_NOTIFY_TIMEOUT_MS;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_EXTENSION_NOTIFY_TIMEOUT_MS
  ) {
    throw new ConfigError(path, `must be an integer in [1, ${MAX_EXTENSION_NOTIFY_TIMEOUT_MS}]`);
  }
  return value;
}

function parseNotifyPort(value: unknown, path: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new ConfigError(path, 'must be an integer in [1, 65535]');
  }
  return value;
}

function parseNotifyHost(value: unknown, path: string): string {
  if (typeof value !== 'string' || !EXTENSION_NOTIFY_HOST_PATTERN.test(value)) {
    throw new ConfigError(path, `must match ${EXTENSION_NOTIFY_HOST_PATTERN.source}`);
  }
  return value;
}

function parseNotifyAddress(value: unknown, path: string): string {
  if (
    typeof value !== 'string' ||
    value.length > MAX_EXTENSION_NOTIFY_ADDRESS_LENGTH ||
    !EXTENSION_NOTIFY_ADDRESS_PATTERN.test(value)
  ) {
    throw new ConfigError(path, 'must be a bare email address without display name or CR/LF');
  }
  return value;
}

function parseSmtpRecipients(value: unknown, path: string): readonly string[] {
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.length === 0) {
    throw new ConfigError(path, 'must be an email address or a non-empty address list');
  }
  if (list.length > MAX_EXTENSION_NOTIFY_RECIPIENTS) {
    throw new ConfigError(
      path,
      `must contain at most ${MAX_EXTENSION_NOTIFY_RECIPIENTS} addresses`,
    );
  }
  return Object.freeze(
    list.map((entry, index) =>
      parseNotifyAddress(entry, typeof value === 'string' ? path : `${path}[${index}]`),
    ),
  );
}

function parseSmtpSecurity(value: unknown, path: string): ExtensionNotifySmtpSecurity {
  if (value === undefined) return 'starttls';
  if (
    typeof value !== 'string' ||
    !(EXTENSION_NOTIFY_SMTP_SECURITY as readonly string[]).includes(value)
  ) {
    throw new ConfigError(path, `must be one of ${EXTENSION_NOTIFY_SMTP_SECURITY.join(', ')}`);
  }
  return value as ExtensionNotifySmtpSecurity;
}

function parseNotifyText(
  value: unknown,
  path: string,
  maxLength: number,
): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    /[\r\n]/.test(value)
  ) {
    throw new ConfigError(path, `must be a non-empty single-line string of at most ${maxLength} characters`);
  }
  return value;
}

function parseSmtpOptions(
  value: Record<string, unknown>,
  path: string,
): ResolvedExtensionNotificationTransport {
  for (const key of Object.keys(value)) {
    if (!SMTP_OPTION_KEYS.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported SMTP notification field');
    }
  }
  const host = parseNotifyHost(value['host'], `${path}.host`);
  const security = parseSmtpSecurity(value['security'], `${path}.security`);
  const defaultPort = security === 'tls' ? 465 : security === 'starttls' ? 587 : 25;
  const port = parseNotifyPort(value['port'], `${path}.port`, defaultPort);
  const from = parseNotifyAddress(value['from'], `${path}.from`);
  const to = parseSmtpRecipients(value['to'], `${path}.to`);
  const rawUsername = value['username'];
  const rawPassword = value['password'];
  let username: string | undefined;
  let password: string | undefined;
  if (rawUsername !== undefined || rawPassword !== undefined) {
    if (rawUsername === undefined || rawPassword === undefined) {
      throw new ConfigError(path, 'requires both username and password for SMTP authentication');
    }
    username = parseNotifyText(
      rawUsername,
      `${path}.username`,
      MAX_EXTENSION_NOTIFY_CREDENTIAL_LENGTH,
    );
    password = parseNotifyText(
      rawPassword,
      `${path}.password`,
      MAX_EXTENSION_NOTIFY_CREDENTIAL_LENGTH,
    );
  }
  let ca: string | undefined;
  const rawCa = value['ca'];
  if (rawCa !== undefined) {
    if (
      typeof rawCa !== 'string' ||
      rawCa.length === 0 ||
      rawCa.length > MAX_EXTENSION_NOTIFY_CA_LENGTH
    ) {
      throw new ConfigError(`${path}.ca`, 'must be a non-empty PEM string');
    }
    ca = rawCa;
  }
  let subjectPrefix: string | undefined;
  if (value['subjectPrefix'] !== undefined) {
    subjectPrefix = parseNotifyText(
      value['subjectPrefix'],
      `${path}.subjectPrefix`,
      MAX_EXTENSION_NOTIFY_PREFIX_LENGTH,
    );
  }
  const timeoutMs = parseNotifyTimeout(value['timeoutMs'], `${path}.timeoutMs`);
  const heloDomain =
    value['heloDomain'] === undefined
      ? 'localhost'
      : parseNotifyHost(value['heloDomain'], `${path}.heloDomain`);
  const settings = Object.freeze({
    host,
    port,
    from,
    to,
    security,
    timeoutMs,
    heloDomain,
    ...(username === undefined ? {} : { username, password: password! }),
    ...(ca === undefined ? {} : { ca }),
    ...(subjectPrefix === undefined ? {} : { subjectPrefix }),
  });
  return Object.freeze({
    id: 'smtp',
    target: `smtp://${host}:${port}`,
    send: (message: ExtensionNotificationMessage) => sendSmtp(settings, message),
  });
}

function parseHttpHeaders(
  value: unknown,
  path: string,
): Readonly<Record<string, string>> {
  if (!isPlainObject(value)) {
    throw new ConfigError(path, 'must be a plain object of header names and values');
  }
  const keys = Object.keys(value);
  if (keys.length > MAX_EXTENSION_NOTIFY_HEADER_COUNT) {
    throw new ConfigError(path, `must contain at most ${MAX_EXTENSION_NOTIFY_HEADER_COUNT} headers`);
  }
  const headers: Record<string, string> = {};
  for (const key of keys) {
    if (
      key.length > MAX_EXTENSION_NOTIFY_HEADER_NAME_LENGTH ||
      !HEADER_NAME_PATTERN.test(key) ||
      RESERVED_HEADER_NAMES.has(key.toLowerCase())
    ) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported notification header name');
    }
    const raw = value[key];
    if (
      typeof raw !== 'string' ||
      raw.length > MAX_EXTENSION_NOTIFY_HEADER_VALUE_LENGTH ||
      /[\r\n]/.test(raw)
    ) {
      throw new ConfigError(
        `${path}.${key}`,
        `must be a single-line string of at most ${MAX_EXTENSION_NOTIFY_HEADER_VALUE_LENGTH} characters`,
      );
    }
    headers[key] = raw;
  }
  return Object.freeze(headers);
}

function parseHttpOptions(
  value: Record<string, unknown>,
  path: string,
): ResolvedExtensionNotificationTransport {
  for (const key of Object.keys(value)) {
    if (!HTTP_OPTION_KEYS.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported HTTP notification field');
    }
  }
  const rawUrl = value['url'];
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_EXTENSION_NOTIFY_URL_LENGTH
  ) {
    throw new ConfigError(`${path}.url`, 'must be a non-empty URL string');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new ConfigError(`${path}.url`, 'must be an absolute URL');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new ConfigError(`${path}.url`, "must use the 'http' or 'https' protocol");
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    throw new ConfigError(`${path}.url`, 'must not embed credentials');
  }
  const rawToken = value['token'];
  const token =
    rawToken === undefined
      ? undefined
      : parseNotifyText(rawToken, `${path}.token`, MAX_EXTENSION_NOTIFY_TOKEN_LENGTH);
  const headers =
    value['headers'] === undefined ? undefined : parseHttpHeaders(value['headers'], `${path}.headers`);
  const timeoutMs = parseNotifyTimeout(value['timeoutMs'], `${path}.timeoutMs`);
  const target = `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname}`;
  const settings = Object.freeze({
    url: parsedUrl.toString(),
    target,
    timeoutMs,
    ...(token === undefined ? {} : { token }),
    ...(headers === undefined ? {} : { headers }),
  });
  return Object.freeze({
    id: 'http',
    target,
    send: (message: ExtensionNotificationMessage) => sendHttp(settings, message),
  });
}

function parseCustomOptions(
  value: Record<string, unknown>,
  path: string,
): ResolvedExtensionNotificationTransport {
  for (const key of Object.keys(value)) {
    if (!CUSTOM_OPTION_KEYS.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported custom transport field');
    }
  }
  const send = value['send'];
  if (typeof send !== 'function') {
    throw new ConfigError(`${path}.send`, 'must be a function');
  }
  const rawId = value['id'];
  let id = 'custom';
  if (rawId !== undefined) {
    if (typeof rawId !== 'string' || !EXTENSION_NOTIFY_ID_PATTERN.test(rawId)) {
      throw new ConfigError(`${path}.id`, `must match ${EXTENSION_NOTIFY_ID_PATTERN.source}`);
    }
    id = rawId;
  }
  return Object.freeze({
    id,
    target: `custom:${id}`,
    send: send as ExtensionNotificationSend,
  });
}

/**
 * Validate one notification transport option: an SMTP object, an HTTP object,
 * a custom `{ id?, send }` object, a bare send function, or `null`/absent.
 */
export function parseExtensionNotificationTransport(
  value: unknown,
  path: string,
): ResolvedExtensionNotificationTransport | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'function') {
    return Object.freeze({
      id: 'custom',
      target: 'custom:custom',
      send: value as ExtensionNotificationSend,
    });
  }
  if (!isPlainObject(value)) {
    throw new ConfigError(
      path,
      'must be an SMTP/HTTP transport object, a custom transport, a send function, or null',
    );
  }
  const kind = value['kind'];
  if (kind === 'smtp') return parseSmtpOptions(value, path);
  if (kind === 'http') return parseHttpOptions(value, path);
  if (kind === undefined) return parseCustomOptions(value, path);
  throw new ConfigError(`${path}.kind`, "must be 'smtp', 'http', or omitted for a custom transport");
}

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

function optionalIso(epochMs: number | null): string {
  return epochMs === null ? 'none' : new Date(epochMs).toISOString();
}

/** Render one notification message from structured facts deterministically. */
export function renderExtensionNotification(
  facts: ExtensionNotificationFacts,
): ExtensionNotificationMessage {
  const subject =
    facts.kind === 'reminder'
      ? `Release approval reminder: ${facts.action} ${facts.slotId} ${facts.toVersion}`
      : facts.kind === 'escalation'
        ? `Release approval escalation ${facts.level}/${facts.totalLevels}: ${facts.action} ${facts.slotId} ${facts.toVersion}`
        : `Release approval requested: ${facts.action} ${facts.slotId} ${facts.toVersion}`;
  const level =
    facts.level === null || facts.totalLevels === null
      ? 'none'
      : `${facts.level}/${facts.totalLevels}`;
  const text = [
    `NovaDB release notification (${facts.kind})`,
    `approvalId: ${facts.approvalId}`,
    `slotId: ${facts.slotId}`,
    `action: ${facts.action}`,
    `fromVersion: ${facts.fromVersion ?? 'none'}`,
    `fromEntry: ${facts.fromEntry ?? 'none'}`,
    `toVersion: ${facts.toVersion}`,
    `toEntry: ${facts.toEntry ?? 'none'}`,
    `requestedAt: ${new Date(facts.requestedAt).toISOString()}`,
    `expiresAt: ${optionalIso(facts.expiresAt)}`,
    `quorum: ${facts.quorum}`,
    `signoffs: ${facts.signoffs}`,
    `escalation: ${level}`,
  ].join('\n');
  return Object.freeze({ kind: facts.kind, subject, text, facts: Object.freeze({ ...facts }) });
}

/** Render the notification for one due pre-expiry reminder. */
export function createExtensionReleaseReminderNotification(
  reminder: ExtensionReleaseGateReminder,
): ExtensionNotificationMessage {
  return renderExtensionNotification({
    kind: 'reminder',
    approvalId: reminder.approvalId,
    slotId: reminder.slotId,
    action: reminder.action,
    fromVersion: null,
    fromEntry: null,
    toVersion: reminder.toVersion,
    toEntry: null,
    requestedAt: reminder.requestedAt,
    expiresAt: reminder.expiresAt,
    quorum: reminder.quorum,
    signoffs: reminder.signoffs,
    level: null,
    totalLevels: null,
  });
}

/** Render the notification for one triggered escalation step. */
export function createExtensionReleaseEscalationNotification(
  escalation: ExtensionReleaseGateEscalation,
): ExtensionNotificationMessage {
  return renderExtensionNotification({
    kind: 'escalation',
    approvalId: escalation.approvalId,
    slotId: escalation.slotId,
    action: escalation.action,
    fromVersion: null,
    fromEntry: null,
    toVersion: escalation.toVersion,
    toEntry: null,
    requestedAt: escalation.requestedAt,
    expiresAt: escalation.expiresAt,
    quorum: escalation.quorum,
    signoffs: escalation.signoffs,
    level: escalation.level,
    totalLevels: escalation.totalLevels,
  });
}

/** Render the notification for one newly opened pending approval webhook. */
export function createExtensionReleaseWebhookNotification(
  webhook: ExtensionReleaseGateWebhook,
): ExtensionNotificationMessage {
  return renderExtensionNotification({
    kind: 'webhook',
    approvalId: webhook.approvalId,
    slotId: webhook.slotId,
    action: webhook.action,
    fromVersion: webhook.fromVersion,
    fromEntry: webhook.fromEntry,
    toVersion: webhook.toVersion,
    toEntry: webhook.toEntry,
    requestedAt: webhook.requestedAt,
    expiresAt: webhook.expiresAt,
    quorum: webhook.quorum,
    signoffs: webhook.signoffs,
    level: null,
    totalLevels: null,
  });
}

/** Bind one resolved transport to the three release gate callbacks. */
export function createExtensionNotificationCallbacks(
  transport: ResolvedExtensionNotificationTransport,
): ExtensionNotificationCallbacks {
  return Object.freeze({
    reminder: async (reminder: ExtensionReleaseGateReminder): Promise<void> => {
      await transport.send(createExtensionReleaseReminderNotification(reminder));
    },
    escalation: async (escalation: ExtensionReleaseGateEscalation): Promise<void> => {
      await transport.send(createExtensionReleaseEscalationNotification(escalation));
    },
    webhook: async (webhook: ExtensionReleaseGateWebhook): Promise<void> => {
      await transport.send(createExtensionReleaseWebhookNotification(webhook));
    },
  });
}

interface ResolvedSmtpSettings {
  readonly host: string;
  readonly port: number;
  readonly from: string;
  readonly to: readonly string[];
  readonly security: ExtensionNotifySmtpSecurity;
  readonly timeoutMs: number;
  readonly heloDomain: string;
  readonly username?: string;
  readonly password?: string;
  readonly ca?: string;
  readonly subjectPrefix?: string;
}

interface ResolvedHttpSettings {
  readonly url: string;
  readonly target: string;
  readonly timeoutMs: number;
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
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

function smtpTimeoutError(settings: ResolvedSmtpSettings): Error {
  return new Error(
    `SMTP notification to ${settings.host}:${settings.port} timed out after ${settings.timeoutMs} ms`,
  );
}

function connectSmtpSocket(settings: ResolvedSmtpSettings): Promise<Socket | TLSSocket> {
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

function upgradeSmtpTls(settings: ResolvedSmtpSettings, socket: Socket): Promise<TLSSocket> {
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
  settings: ResolvedSmtpSettings,
  message: ExtensionNotificationMessage,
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

async function sendSmtp(
  settings: ResolvedSmtpSettings,
  message: ExtensionNotificationMessage,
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

async function sendHttp(
  settings: ResolvedHttpSettings,
  message: ExtensionNotificationMessage,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, settings.timeoutMs);
  try {
    const headers: Record<string, string> = {
      ...settings.headers,
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (settings.token !== undefined) headers['authorization'] = `Bearer ${settings.token}`;
    const response = await globalThis.fetch(settings.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`notification webhook ${settings.target} answered HTTP ${response.status}`);
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        `notification webhook ${settings.target} timed out after ${settings.timeoutMs} ms`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
