import { X509Certificate, createPrivateKey, randomBytes } from 'node:crypto';
import type {
  AuthConfig,
  LimitsConfig,
  ListenConfig,
  PgConfig,
  PgTlsConfig,
  PgUserRecord,
  Profile,
  ServiceFederationConfig,
  StorageConfig,
  UserConfig,
} from '@agentix-e/novadb-specs';
import { ConfigError } from './errors.ts';
import { parseHbaLine } from './pg/hba.ts';
import { deriveScramVerifier } from './pg/scram.ts';

const TOP_LEVEL_KEYS = new Set([
  'dataDir',
  'buckets',
  'groups',
  'replicationFactor',
  'readSlots',
  'profile',
  'listen',
  'auth',
  'storage',
  'limits',
  'pg',
  'federation',
]);
const LISTEN_KEYS = new Set(['host', 'port']);
const AUTH_KEYS = new Set(['mode', 'tokens']);
const STORAGE_KEYS = new Set(['fsync']);
const PG_KEYS = new Set(['enabled', 'host', 'port', 'users', 'hba', 'tls', 'requireTls']);
const FEDERATION_KEYS = new Set(['allow', 'authToken', 'timeoutMs', 'quotaPerMinute', 'maxPathNodes']);
const DEFAULT_FEDERATION_TIMEOUT_MS = 600;
const DEFAULT_FEDERATION_QUOTA_PER_MINUTE = 1000;
const DEFAULT_FEDERATION_MAX_PATH_NODES = 64;
const PG_TLS_KEYS = new Set(['key', 'cert', 'ca']);
const PG_USER_KEYS = new Set(['name', 'tenant', 'password', 'salt', 'iterations']);
const PG_USER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LIMITS_KEYS = new Set([
  'maxBodyBytes',
  'maxItemBytes',
  'maxBatchItems',
  'defaultPageSize',
  'maxPageSize',
  'requestsPerMinute',
]);
const PROFILES: readonly Profile[] = ['core', 'analytics', 'full'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectObject(
  value: unknown,
  path: string,
  allowed: ReadonlySet<string>,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ConfigError(path, 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'unknown configuration key');
    }
  }
  return value;
}

function expectInteger(
  value: unknown,
  path: string,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ConfigError(path, 'must be an integer');
  }
  if (value < min || value > max) {
    throw new ConfigError(path, `must be in [${min}, ${max}]`);
  }
  return value;
}

function parseListen(value: unknown): ListenConfig {
  if (value === undefined) {
    return { host: '127.0.0.1', port: 8080 };
  }
  const raw = expectObject(value, 'listen', LISTEN_KEYS);
  const host = raw.host ?? '127.0.0.1';
  if (typeof host !== 'string' || host.length === 0) {
    throw new ConfigError('listen.host', 'must be a non-empty string');
  }
  const port = raw.port === undefined ? 8080 : expectInteger(raw.port, 'listen.port', 0, 65535);
  return { host, port };
}

function parseAuth(value: unknown): AuthConfig {
  if (value === undefined) {
    return { mode: 'none', tokens: [] };
  }
  const raw = expectObject(value, 'auth', AUTH_KEYS);
  const mode = raw.mode ?? 'none';
  if (mode !== 'none' && mode !== 'bearer') {
    throw new ConfigError('auth.mode', "must be 'none' or 'bearer'");
  }
  const tokensRaw = raw.tokens ?? [];
  if (!Array.isArray(tokensRaw) || tokensRaw.some((t) => typeof t !== 'string' || t.length === 0)) {
    throw new ConfigError('auth.tokens', 'must be an array of non-empty strings');
  }
  if (mode === 'bearer' && tokensRaw.length === 0) {
    throw new ConfigError('auth.tokens', 'must not be empty when auth.mode is bearer');
  }
  return { mode, tokens: Object.freeze([...(tokensRaw as string[])]) };
}

function parseStorage(value: unknown): StorageConfig {
  if (value === undefined) {
    return { fsync: true };
  }
  const raw = expectObject(value, 'storage', STORAGE_KEYS);
  const fsync = raw.fsync ?? true;
  if (typeof fsync !== 'boolean') {
    throw new ConfigError('storage.fsync', 'must be a boolean');
  }
  return { fsync };
}

function parseLimits(value: unknown): LimitsConfig {
  if (value === undefined) {
    return {
      maxBodyBytes: 1_048_576,
      maxItemBytes: 262_144,
      maxBatchItems: 1000,
      defaultPageSize: 100,
      maxPageSize: 1000,
      requestsPerMinute: 600,
    };
  }
  const raw = expectObject(value, 'limits', LIMITS_KEYS);
  const limits: LimitsConfig = {
    maxBodyBytes: raw.maxBodyBytes === undefined
      ? 1_048_576
      : expectInteger(raw.maxBodyBytes, 'limits.maxBodyBytes', 1, 64 * 1_048_576),
    maxItemBytes: raw.maxItemBytes === undefined
      ? 262_144
      : expectInteger(raw.maxItemBytes, 'limits.maxItemBytes', 1, 16 * 1_048_576),
    maxBatchItems: raw.maxBatchItems === undefined
      ? 1000
      : expectInteger(raw.maxBatchItems, 'limits.maxBatchItems', 1, 100_000),
    defaultPageSize: raw.defaultPageSize === undefined
      ? 100
      : expectInteger(raw.defaultPageSize, 'limits.defaultPageSize', 1, 1000),
    maxPageSize: raw.maxPageSize === undefined
      ? 1000
      : expectInteger(raw.maxPageSize, 'limits.maxPageSize', 1, 10_000),
    requestsPerMinute: raw.requestsPerMinute === undefined
      ? 600
      : expectInteger(raw.requestsPerMinute, 'limits.requestsPerMinute', 1, 1_000_000),
  };
  if (limits.defaultPageSize > limits.maxPageSize) {
    throw new ConfigError('limits.defaultPageSize', 'must not exceed limits.maxPageSize');
  }
  if (limits.maxItemBytes > limits.maxBodyBytes) {
    throw new ConfigError('limits.maxItemBytes', 'must not exceed limits.maxBodyBytes');
  }
  return limits;
}

function parsePgUser(value: unknown, path: string): PgUserRecord {
  const raw = expectObject(value, path, PG_USER_KEYS);
  const name = raw.name;
  if (typeof name !== 'string' || !PG_USER_NAME.test(name)) {
    throw new ConfigError(`${path}.name`, 'must match [A-Za-z_][A-Za-z0-9_.-]{0,63}');
  }
  const tenant = raw.tenant ?? 'default';
  if (typeof tenant !== 'string' || !TENANT_ID_PATTERN.test(tenant)) {
    throw new ConfigError(`${path}.tenant`, 'must match [a-z0-9][a-z0-9-]{0,31}');
  }
  const password = raw.password;
  if (typeof password !== 'string' || password.length === 0) {
    throw new ConfigError(`${path}.password`, 'is required and must be a non-empty string');
  }
  const iterations =
    raw.iterations === undefined ? 4096 : expectInteger(raw.iterations, `${path}.iterations`, 1, 1_000_000);
  let salt: Buffer;
  if (raw.salt === undefined) {
    salt = randomBytes(16);
  } else {
    if (typeof raw.salt !== 'string') {
      throw new ConfigError(`${path}.salt`, 'must be 16 bytes of standard base64');
    }
    salt = Buffer.from(raw.salt, 'base64');
    if (salt.length !== 16 || salt.toString('base64') !== raw.salt) {
      throw new ConfigError(`${path}.salt`, 'must be 16 bytes of standard base64');
    }
  }
  return Object.freeze({
    name,
    tenant,
    scram: Object.freeze(deriveScramVerifier(password, salt, iterations)),
  });
}

function parseTlsPem(value: unknown, path: string): string {
  if (
    typeof value !== 'string' ||
    !value.startsWith('-----BEGIN ') ||
    !value.includes('-----END ')
  ) {
    throw new ConfigError(path, 'must be a PEM block');
  }
  return value;
}

function parsePgTls(value: unknown): PgTlsConfig | null {
  if (value === undefined || value === null) return null;
  const raw = expectObject(value, 'pg.tls', PG_TLS_KEYS);
  const key = parseTlsPem(raw.key, 'pg.tls.key');
  const cert = parseTlsPem(raw.cert, 'pg.tls.cert');
  const ca = raw.ca === undefined || raw.ca === null ? null : parseTlsPem(raw.ca, 'pg.tls.ca');
  try {
    const certificate = new X509Certificate(cert);
    if (!certificate.checkPrivateKey(createPrivateKey(key))) {
      throw new ConfigError('pg.tls.cert', 'does not match pg.tls.key');
    }
    if (ca !== null) {
      new X509Certificate(ca);
    }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('pg.tls', `invalid TLS material: ${(error as Error).message}`);
  }
  return Object.freeze({ key, cert, ca });
}

function parsePg(value: unknown): PgConfig {
  if (value === undefined) {
    return Object.freeze({
      enabled: false,
      host: '127.0.0.1',
      port: 5432,
      users: Object.freeze([]),
      hba: Object.freeze([]),
      tls: null,
      requireTls: false,
    });
  }
  const raw = expectObject(value, 'pg', PG_KEYS);
  const enabled = raw.enabled ?? false;
  if (typeof enabled !== 'boolean') {
    throw new ConfigError('pg.enabled', 'must be a boolean');
  }
  const host = raw.host ?? '127.0.0.1';
  if (typeof host !== 'string' || host.length === 0) {
    throw new ConfigError('pg.host', 'must be a non-empty string');
  }
  const port = raw.port === undefined ? 5432 : expectInteger(raw.port, 'pg.port', 0, 65535);
  const usersRaw = raw.users ?? [];
  if (!Array.isArray(usersRaw)) {
    throw new ConfigError('pg.users', 'must be an array');
  }
  const seen = new Set<string>();
  const users = usersRaw.map((entry, index) => {
    const record = parsePgUser(entry, `pg.users[${index}]`);
    if (seen.has(record.name)) {
      throw new ConfigError(`pg.users[${index}].name`, `duplicate user ${record.name}`);
    }
    seen.add(record.name);
    return record;
  });
  const hbaRaw = raw.hba ?? [];
  if (!Array.isArray(hbaRaw) || hbaRaw.some((line) => typeof line !== 'string')) {
    throw new ConfigError('pg.hba', 'must be an array of rule lines');
  }
  const hba = hbaRaw.map((line, index) => Object.freeze(parseHbaLine(line, index)));
  const requireTls = raw.requireTls ?? false;
  if (typeof requireTls !== 'boolean') {
    throw new ConfigError('pg.requireTls', 'must be a boolean');
  }
  const tls = parsePgTls(raw.tls);
  if (requireTls && tls === null) {
    throw new ConfigError('pg.requireTls', 'requires pg.tls');
  }
  return Object.freeze({
    enabled,
    host,
    port,
    users: Object.freeze(users),
    hba: Object.freeze(hba),
    tls,
    requireTls,
  });
}

function parseFederationEndpoint(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ConfigError(path, 'must be a non-empty URL string');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(path, 'must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(path, 'must use http or https');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new ConfigError(path, 'must not carry credentials, query or fragment');
  }
  return `${url.origin}${url.pathname}`;
}

function parseFederation(value: unknown): ServiceFederationConfig {
  if (value === undefined) {
    return Object.freeze({
      allow: Object.freeze([]),
      authToken: null,
      timeoutMs: DEFAULT_FEDERATION_TIMEOUT_MS,
      quotaPerMinute: DEFAULT_FEDERATION_QUOTA_PER_MINUTE,
      maxPathNodes: DEFAULT_FEDERATION_MAX_PATH_NODES,
    });
  }
  const raw = expectObject(value, 'federation', FEDERATION_KEYS);
  const allowRaw = raw.allow ?? [];
  if (!Array.isArray(allowRaw)) {
    throw new ConfigError('federation.allow', 'must be an array');
  }
  const seen = new Set<string>();
  const allow = allowRaw.map((entry, index) => {
    const endpoint = parseFederationEndpoint(entry, `federation.allow[${index}]`);
    if (seen.has(endpoint)) {
      throw new ConfigError(`federation.allow[${index}]`, `duplicate endpoint ${endpoint}`);
    }
    seen.add(endpoint);
    return endpoint;
  });
  let authToken: string | null = null;
  if (raw.authToken !== undefined && raw.authToken !== null) {
    if (typeof raw.authToken !== 'string' || raw.authToken.length === 0) {
      throw new ConfigError('federation.authToken', 'must be a non-empty string or null');
    }
    authToken = raw.authToken;
  }
  const timeoutMs =
    raw.timeoutMs === undefined
      ? DEFAULT_FEDERATION_TIMEOUT_MS
      : expectInteger(raw.timeoutMs, 'federation.timeoutMs', 1, 600_000);
  const quotaPerMinute =
    raw.quotaPerMinute === undefined
      ? DEFAULT_FEDERATION_QUOTA_PER_MINUTE
      : expectInteger(raw.quotaPerMinute, 'federation.quotaPerMinute', 1, 1_000_000);
  const maxPathNodes =
    raw.maxPathNodes === undefined
      ? DEFAULT_FEDERATION_MAX_PATH_NODES
      : expectInteger(raw.maxPathNodes, 'federation.maxPathNodes', 1, 65_536);
  return Object.freeze({
    allow: Object.freeze(allow),
    authToken,
    timeoutMs,
    quotaPerMinute,
    maxPathNodes,
  });
}

/**
 * Parse and fully validate startup configuration. The returned object is
 * frozen; unknown keys and out-of-range values are rejected with a
 * ConfigError naming the offending path.
 */
export function parseUserConfig(input: unknown): UserConfig {
  const raw = expectObject(input, 'config', TOP_LEVEL_KEYS);
  if (typeof raw.dataDir !== 'string' || raw.dataDir.trim().length === 0) {
    throw new ConfigError('dataDir', 'is required and must be a non-empty string');
  }
  const buckets = raw.buckets === undefined
    ? 1024
    : expectInteger(raw.buckets, 'buckets', 16, 65_536);
  const groups = raw.groups === undefined
    ? 32
    : expectInteger(raw.groups, 'groups', 1, 1024);
  const replicationFactor = raw.replicationFactor === undefined
    ? 3
    : expectInteger(raw.replicationFactor, 'replicationFactor', 1, 7);
  const readSlots = raw.readSlots === undefined
    ? 126
    : expectInteger(raw.readSlots, 'readSlots', 1, 4096);
  const profile = raw.profile ?? 'core';
  if (typeof profile !== 'string' || !PROFILES.includes(profile as Profile)) {
    throw new ConfigError('profile', "must be one of 'core', 'analytics', 'full'");
  }
  return Object.freeze({
    dataDir: raw.dataDir,
    buckets,
    groups,
    replicationFactor,
    readSlots,
    profile: profile as Profile,
    listen: Object.freeze(parseListen(raw.listen)),
    auth: Object.freeze(parseAuth(raw.auth)),
    storage: Object.freeze(parseStorage(raw.storage)),
    limits: Object.freeze(parseLimits(raw.limits)),
    pg: parsePg(raw.pg),
    federation: parseFederation(raw.federation),
  });
}
