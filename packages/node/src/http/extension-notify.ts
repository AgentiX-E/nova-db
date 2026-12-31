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
import { isPlainObject } from '../envelope.ts';
import { ConfigError } from '../errors.ts';
import {
  SMTP_SECURITY,
  sendSmtpMessage,
  type SmtpSecurity,
} from './smtp-client.ts';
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
export const EXTENSION_NOTIFY_SMTP_SECURITY = SMTP_SECURITY;

/** Transport security mode of an SMTP notification. */
export type ExtensionNotifySmtpSecurity = SmtpSecurity;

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
    send: (message: ExtensionNotificationMessage) => sendSmtpMessage(settings, message),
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

interface ResolvedHttpSettings {
  readonly url: string;
  readonly target: string;
  readonly timeoutMs: number;
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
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
