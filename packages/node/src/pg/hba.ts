import { isIPv4, isIPv6 } from 'node:net';
import type {
  PgChannelBindingMode,
  PgHbaOptions,
  PgHbaRule,
  PgHbaRuleType,
} from '@agentix-e/novadb-specs';
import { ConfigError } from '../errors.ts';

const RULE_TYPES: readonly PgHbaRuleType[] = ['host', 'hostssl', 'hostnossl'];
const TOKEN_PATTERN = /^!?[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const METHOD_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const PREFIX_PATTERN = /^(0|[1-9][0-9]{0,2})$/;
const OPTION_PATTERN = /^([a-z_]+)=([^\s]+)$/;
const CHANNEL_BINDING_MODES: readonly PgChannelBindingMode[] = ['disable', 'prefer', 'require'];

interface ParsedAddress {
  readonly family: 4 | 6;
  readonly value: bigint;
  readonly prefix: number;
  readonly negated: boolean;
}

function parseIpv4(address: string): bigint {
  let value = 0n;
  for (const octet of address.split('.')) {
    value = (value << 8n) | BigInt(Number(octet));
  }
  return value;
}

function parseIpv6(address: string): bigint {
  const halves = address.split('::');
  const left = halves[0] === '' ? [] : halves[0]!.split(':');
  const right = halves.length > 1 && halves[1] !== '' ? halves[1]!.split(':') : [];
  const zeros = 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(zeros).fill('0'), ...right];
  let value = 0n;
  for (const group of groups) {
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return value;
}

function ipFamily(host: string): 4 | 6 | 0 {
  if (isIPv4(host)) return 4;
  if (isIPv6(host)) return 6;
  return 0;
}

function parseAddressToken(token: string, path: string): ParsedAddress {
  const negated = token.startsWith('!');
  const body = negated ? token.slice(1) : token;
  const slash = body.indexOf('/');
  const host = slash === -1 ? body : body.slice(0, slash);
  if (host.includes('%')) {
    throw new ConfigError(path, `IPv6 zone identifiers are not supported in ${token}`);
  }
  const family = ipFamily(host);
  if (family === 0) {
    throw new ConfigError(path, `invalid address ${token}`);
  }
  const maxBits = family === 4 ? 32 : 128;
  let prefix = maxBits;
  if (slash !== -1) {
    const rawPrefix = body.slice(slash + 1);
    if (!PREFIX_PATTERN.test(rawPrefix) || Number(rawPrefix) > maxBits) {
      throw new ConfigError(path, `invalid CIDR prefix in ${token}`);
    }
    prefix = Number(rawPrefix);
  }
  const value = family === 4 ? parseIpv4(host) : parseIpv6(host);
  return { family, value, prefix, negated };
}

function validateList(field: string, value: string, path: string): void {
  const tokens = value.split(',');
  if (tokens.some((token) => !TOKEN_PATTERN.test(token))) {
    throw new ConfigError(path, `invalid ${field} list ${value}`);
  }
}

function validateAddressList(value: string, path: string): void {
  const tokens = value.split(',');
  for (const token of tokens) {
    if (token === 'all' || token === '!all') continue;
    parseAddressToken(token, path);
  }
}

function parseOptions(fields: readonly string[], path: string): PgHbaOptions {
  let channelBinding: PgChannelBindingMode = 'prefer';
  const seen = new Set<string>();
  for (const field of fields) {
    const matched = OPTION_PATTERN.exec(field);
    if (matched === null) {
      throw new ConfigError(path, `invalid option ${field}`);
    }
    const key = matched[1]!;
    const value = matched[2]!;
    if (key !== 'channel_binding') {
      throw new ConfigError(path, `unsupported option ${key}`);
    }
    if (seen.has(key)) {
      throw new ConfigError(path, `duplicate option ${key}`);
    }
    seen.add(key);
    if (!(CHANNEL_BINDING_MODES as readonly string[]).includes(value)) {
      throw new ConfigError(path, `channel_binding must be one of ${CHANNEL_BINDING_MODES.join(', ')}`);
    }
    channelBinding = value as PgChannelBindingMode;
  }
  return Object.freeze({ channelBinding });
}

/**
 * Parse one pg_hba-style rule line: type database user address method
 * followed by optional key=value options. Only channel_binding is supported;
 * unknown options are refused rather than silently ignored.
 */
export function parseHbaLine(line: string, index: number): PgHbaRule {
  const path = `pg.hba[${index}]`;
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    throw new ConfigError(path, 'must not be empty');
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length < 5) {
    throw new ConfigError(path, 'must have exactly five fields: type database user address method');
  }
  const [type, database, user, address, method] = fields as [string, string, string, string, string];
  if (!(RULE_TYPES as readonly string[]).includes(type)) {
    throw new ConfigError(path, `type must be one of ${RULE_TYPES.join(', ')}`);
  }
  validateList('database', database, path);
  validateList('user', user, path);
  validateAddressList(address, path);
  if (!METHOD_PATTERN.test(method)) {
    throw new ConfigError(path, `invalid authentication method ${method}`);
  }
  const options = parseOptions(fields.slice(5), path);
  return { type: type as PgHbaRuleType, database, user, address, method, options };
}

function matchList(list: string, value: string): boolean {
  let positive = false;
  let negative = false;
  for (const token of list.split(',')) {
    if (token === 'all') {
      positive = true;
      continue;
    }
    const negated = token.startsWith('!');
    const name = negated ? token.slice(1) : token;
    const hit = name === 'all' || name === value;
    if (!hit) continue;
    if (negated) negative = true;
    else positive = true;
  }
  return positive && !negative;
}

function normalizeRemote(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped === null ? address : mapped[1]!;
}

function matchAddress(spec: string, remote: string): boolean {
  const host = normalizeRemote(remote);
  const family = ipFamily(host);
  if (family === 0) return false;
  const remoteValue = family === 4 ? parseIpv4(host) : parseIpv6(host);
  const hostBits = family === 4 ? 32 : 128;
  let positive = false;
  let negative = false;
  for (const token of spec.split(',')) {
    if (token === 'all' || token === '!all') {
      if (token === 'all') positive = true;
      else negative = true;
      continue;
    }
    const rule = parseAddressToken(token, 'pg.hba');
    if (rule.family !== family) continue;
    const mask = ((1n << BigInt(rule.prefix)) - 1n) << BigInt(hostBits - rule.prefix);
    const hit = (remoteValue & mask) === (rule.value & mask);
    if (!hit) continue;
    if (rule.negated) negative = true;
    else positive = true;
  }
  return positive && !negative;
}

export interface HbaConnection {
  readonly ssl: boolean;
  readonly database: string;
  readonly user: string;
  readonly address: string;
}

/** First matching rule wins; no match means the connection is rejected. */
export function matchHba(rules: readonly PgHbaRule[], connection: HbaConnection): PgHbaRule | undefined {
  for (const rule of rules) {
    if (rule.type === 'hostssl' && !connection.ssl) continue;
    if (rule.type === 'hostnossl' && connection.ssl) continue;
    if (!matchList(rule.database, connection.database)) continue;
    if (!matchList(rule.user, connection.user)) continue;
    if (!matchAddress(rule.address, connection.address)) continue;
    return rule;
  }
  return undefined;
}
