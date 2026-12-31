/**
 * SMTP email settings for Workbench overview alert receivers.
 *
 * Email receivers configure an SMTP host, security mode, envelope sender,
 * one or more recipients, optional credentials, an optional CA bundle, an
 * optional subject prefix and an EHLO domain. Parsing is closed and strict so
 * a misconfigured receiver fails at startup or on the runtime receiver
 * request with a named `ConfigError` instead of on the first alert.
 */
import { isPlainObject } from '../envelope.ts';
import { ConfigError } from '../errors.ts';
import { SMTP_SECURITY, type SmtpSecurity } from './smtp-client.ts';

/** Largest number of recipients one email receiver accepts. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_RECIPIENTS = 32;

/** Hostname or IPv4 literal accepted for SMTP hosts and EHLO domains. */
export const WORKBENCH_OVERVIEW_ALERT_EMAIL_HOST_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;

/** Bare email address accepted for the envelope sender and recipients. */
export const WORKBENCH_OVERVIEW_ALERT_EMAIL_ADDRESS_PATTERN =
  /^[^\s<>@,;:"]+@[^\s<>@,;:"]+\.[^\s<>@,;:"]+$/;

const MAX_ADDRESS_LENGTH = 254;
const MAX_CREDENTIAL_LENGTH = 256;
const MAX_CA_LENGTH = 16_384;
const MAX_PREFIX_LENGTH = 64;
const EMAIL_RECEIVER_KEYS: ReadonlySet<string> = new Set([
  'host',
  'port',
  'security',
  'from',
  'to',
  'username',
  'password',
  'ca',
  'subjectPrefix',
  'heloDomain',
]);

/** Validated SMTP settings of an email alert receiver, frozen. */
export interface WorkbenchOverviewAlertEmailReceiver {
  readonly host: string;
  readonly port: number;
  readonly security: SmtpSecurity;
  readonly from: string;
  readonly to: readonly string[];
  readonly username: string | null;
  readonly password: string | null;
  readonly ca: string | null;
  readonly subjectPrefix: string | null;
  readonly heloDomain: string;
}

function parseHost(value: unknown, path: string): string {
  if (typeof value !== 'string' || !WORKBENCH_OVERVIEW_ALERT_EMAIL_HOST_PATTERN.test(value)) {
    throw new ConfigError(path, `must match ${WORKBENCH_OVERVIEW_ALERT_EMAIL_HOST_PATTERN.source}`);
  }
  return value;
}

function parseAddress(value: unknown, path: string): string {
  if (
    typeof value !== 'string' ||
    value.length > MAX_ADDRESS_LENGTH ||
    !WORKBENCH_OVERVIEW_ALERT_EMAIL_ADDRESS_PATTERN.test(value)
  ) {
    throw new ConfigError(path, 'must be a bare email address without display name or CR/LF');
  }
  return value;
}

function parseRecipients(value: unknown, path: string): readonly string[] {
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.length === 0) {
    throw new ConfigError(path, 'must be an email address or a non-empty address list');
  }
  if (list.length > MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_RECIPIENTS) {
    throw new ConfigError(
      path,
      `must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_RECIPIENTS} addresses`,
    );
  }
  const addresses = list.map((entry, index) =>
    parseAddress(entry, typeof value === 'string' ? path : `${path}[${index}]`),
  );
  if (new Set(addresses).size !== addresses.length) {
    throw new ConfigError(path, 'must not contain duplicate addresses');
  }
  return Object.freeze(addresses);
}

function parseSecurity(value: unknown, path: string): SmtpSecurity {
  if (value === undefined) return 'starttls';
  if (typeof value !== 'string' || !(SMTP_SECURITY as readonly string[]).includes(value)) {
    throw new ConfigError(path, `must be one of ${SMTP_SECURITY.join(', ')}`);
  }
  return value as SmtpSecurity;
}

function parsePort(value: unknown, path: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new ConfigError(path, 'must be an integer in [1, 65535]');
  }
  return value;
}

function parseSingleLine(value: unknown, path: string, maxLength: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    /[\r\n]/.test(value)
  ) {
    throw new ConfigError(
      path,
      `must be a non-empty single-line string of at most ${maxLength} characters`,
    );
  }
  return value;
}

/**
 * Validate one email receiver settings object. Accepts exactly `host`,
 * `security`, `from`, `to` (string or non-empty list of up to 32 unique bare
 * addresses) and optional `port` (defaults to 25/587/465 for `none`/
 * `starttls`/`tls`), `username` and `password` (both or neither), `ca`,
 * `subjectPrefix` and `heloDomain` (defaults to `localhost`).
 */
export function parseWorkbenchOverviewAlertEmailReceiver(
  value: unknown,
  path: string,
): WorkbenchOverviewAlertEmailReceiver {
  if (!isPlainObject(value)) {
    throw new ConfigError(path, 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!EMAIL_RECEIVER_KEYS.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported email receiver field');
    }
  }
  const host = parseHost(value['host'], `${path}.host`);
  const security = parseSecurity(value['security'], `${path}.security`);
  const defaultPort = security === 'tls' ? 465 : security === 'starttls' ? 587 : 25;
  const port = parsePort(value['port'], `${path}.port`, defaultPort);
  const from = parseAddress(value['from'], `${path}.from`);
  const to = parseRecipients(value['to'], `${path}.to`);
  const rawUsername = value['username'];
  const rawPassword = value['password'];
  let username: string | null = null;
  let password: string | null = null;
  if (rawUsername !== undefined || rawPassword !== undefined) {
    if (rawUsername === undefined || rawPassword === undefined) {
      throw new ConfigError(path, 'requires both username and password for SMTP authentication');
    }
    username = parseSingleLine(rawUsername, `${path}.username`, MAX_CREDENTIAL_LENGTH);
    password = parseSingleLine(rawPassword, `${path}.password`, MAX_CREDENTIAL_LENGTH);
  }
  let ca: string | null = null;
  const rawCa = value['ca'];
  if (rawCa !== undefined) {
    if (typeof rawCa !== 'string' || rawCa.length === 0 || rawCa.length > MAX_CA_LENGTH) {
      throw new ConfigError(`${path}.ca`, 'must be a non-empty PEM string');
    }
    ca = rawCa;
  }
  const subjectPrefix =
    value['subjectPrefix'] === undefined
      ? null
      : parseSingleLine(value['subjectPrefix'], `${path}.subjectPrefix`, MAX_PREFIX_LENGTH);
  const heloDomain =
    value['heloDomain'] === undefined
      ? 'localhost'
      : parseHost(value['heloDomain'], `${path}.heloDomain`);
  return Object.freeze({
    host,
    port,
    security,
    from,
    to,
    username,
    password,
    ca,
    subjectPrefix,
    heloDomain,
  });
}
