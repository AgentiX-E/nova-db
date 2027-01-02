import { X509Certificate, createHash, createPrivateKey, randomBytes } from 'node:crypto';
import type {
  AiConfig,
  AwsConfig,
  AwsPushApprovalGroupConfig,
  AiBudgetConfig,
  AiEmbeddingCacheConfig,
  AiPersistenceConfig,
  AiRoutingConfig,
  AiSemanticCacheConfig,
  AiTransportConfig,
  AuthConfig,
  EmbeddingConfig,
  LimitsConfig,
  LlmConfig,
  LlmReasoningStyle,
  LinkChannelDeclaration,
  LinkChannelType,
  ListenConfig,
  MqsConfig,
  MqsKafkaConfig,
  MqsKafkaTlsConfig,
  MqsKafkaUserRecord,
  OntologyConfig,
  OntologyEntailment,
  PgConfig,
  PgTlsConfig,
  PgUserRecord,
  Profile,
  ServiceFederationCacheConfig,
  ServiceFederationConfig,
  ServiceFederationInvalidationConfig,
  ServiceFederationPushdownConfig,
  StorageConfig,
  StorageTierBackendPriorityConfig,
  StorageTierConfig,
  StorageTierName,
  UserConfig,
  WorkbenchConfig,
  WorkbenchCopyConfig,
  WorkbenchOverviewConfig,
  WorkbenchPersistenceConfig,
  ExtensionsConfig,
} from '@agentix-e/novadb-specs';
import { ConfigError } from './errors.ts';
import {
  MAX_STORAGE_TIER_BACKEND_PRIORITIES,
  STORAGE_TIER_IDS,
  parseObjectStoreLocation,
} from './http/storage-registry.ts';
import {
  MAX_OBJECT_STORE_REQUEST_BUDGET,
  MIN_OBJECT_STORE_REQUEST_BUDGET,
  deriveObjectStoreRequestBudget,
} from './http/storage-tiers.ts';
import { parseHbaLine } from './pg/hba.ts';
import { deriveScramVerifier } from './pg/scram.ts';
import { isCopyKey, isLocaleTag } from '@agentix-e/novadb-extension-workbench';
import {
  DEFAULT_STORAGE_EVENT_CAPACITY,
  DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
  MAX_STORAGE_EVENT_CAPACITY,
  MAX_STORAGE_EVENT_MAX_AGE_MS,
  MAX_STORAGE_EVENT_MAX_BYTES,
  MAX_STORAGE_EVENT_PRUNE_INTERVAL_MS,
  MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
  MIN_STORAGE_EVENT_MAX_AGE_MS,
  MIN_STORAGE_EVENT_MAX_BYTES,
  MIN_STORAGE_EVENT_PRUNE_INTERVAL_MS,
  MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
} from './http/storage-events.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_HISTORY_SAMPLES,
  MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES,
  MIN_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS,
  DEFAULT_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS,
} from './http/workbench-overview-history.ts';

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
  'mqs',
  'federation',
  'workbench',
  'llm',
  'embedding',
  'ai',
  'extensions',
  'aws',
  'ontology',
]);
const LLM_KEYS = new Set([
  'enabled',
  'provider',
  'baseUrl',
  'apiKeyRef',
  'model',
  'reasoningStyle',
  'timeoutMs',
  'headers',
  'priority',
]);
const EMBEDDING_KEYS = new Set([
  'enabled',
  'provider',
  'baseUrl',
  'apiKeyRef',
  'model',
  'dimensions',
  'batchSize',
  'waitTimeMillis',
  'maxPending',
  'priority',
]);
const AI_KEYS = new Set(['transport', 'budget', 'routing', 'embedding', 'semanticCache', 'agent', 'usage', 'persistence']);
const AI_TRANSPORT_KEYS = new Set(['maxRetries', 'timeoutMs', 'retryBudgetMs']);
const AI_BUDGET_KEYS = new Set([
  'enabled',
  'maxTokensPerTenant',
  'maxTokensPerRun',
  'promptPerMillionCny',
  'completionPerMillionCny',
  'embeddingPerMillionCny',
]);
const AI_ROUTING_KEYS = new Set([
  'enabled',
  'strongModel',
  'weakModel',
  'strongReasoningStyle',
  'weakReasoningStyle',
]);
const AI_EMBEDDING_KEYS = new Set(['cache']);
const AI_CACHE_KEYS = new Set(['enabled', 'scope', 'maxEntries']);
const AI_SEMANTIC_CACHE_KEYS = new Set(['enabled', 'scope', 'threshold', 'maxEntries']);
const AI_AGENT_KEYS = new Set(['maxSteps', 'budgetChars']);
const AI_USAGE_KEYS = new Set(['scope']);
const AI_PERSISTENCE_KEYS = new Set(['enabled']);
const EXTENSIONS_KEYS = new Set(['workbench', 'ai', 'monitor', 'aws', 'gcp', 'mqs', 'virtualization']);
const ONTOLOGY_KEYS = new Set(['projection', 'grounding', 'mapping', 'learning']);
const ONTOLOGY_PROJECTION_KEYS = new Set(['enabled', 'entailment', 'epochFence', 'closure']);
const ONTOLOGY_ENTAILMENT_KEYS = new Set(['default']);
const ONTOLOGY_CLOSURE_KEYS = new Set(['maxIterations']);
const ONTOLOGY_GROUNDING_KEYS = new Set(['maxMentions', 'caseFold']);
const ONTOLOGY_MAPPING_KEYS = new Set(['sync']);
const ONTOLOGY_MAPPING_SYNC_KEYS = new Set(['enabled', 'intervalMillis', 'autoPublish']);
const ONTOLOGY_LEARNING_KEYS = new Set([
  'enabled',
  'stopwords',
  'minCount',
  'maxWords',
  'minCohesion',
  'maxRepair',
]);
const ONTOLOGY_ENTAILMENTS: readonly OntologyEntailment[] = ['none', 'rdfs', 'rl'];
const AI_PROVIDER_NAME = /^(?:noop|openai-compatible|x-[a-z][a-z0-9-]{0,31})$/;
const EMBEDDING_PROVIDER_NAME = /^(?:noop|http|local-hash|x-[a-z][a-z0-9-]{0,31})$/;
const API_KEY_REF = /^(?:env:\/\/)?[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const FORBIDDEN_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
]);
const REASONING_STYLES: readonly string[] = ['generic', 'deepseek'];
const WORKBENCH_KEYS = new Set([
  'link',
  'transports',
  'audit',
  'persistence',
  'overview',
  'copy',
  'supportedMajors',
  'allowThirdPartyRenderers',
  'rendererDefaultPriority',
  'actionForwarding',
]);
const WORKBENCH_LINK_KEYS = new Set(['maxHops', 'channels']);
const WORKBENCH_LINK_CHANNEL_KEYS = new Set(['channel', 'type']);
const WORKBENCH_TRANSPORT_KEYS = new Set(['offered', 'accept', 'require', 'mode']);
const WORKBENCH_AUDIT_KEYS = new Set(['enabled']);
const WORKBENCH_PERSISTENCE_KEYS = new Set(['enabled']);
const WORKBENCH_OVERVIEW_KEYS = new Set(['sampleIntervalMs', 'maxSamples', 'persistence']);
const WORKBENCH_COPY_KEYS = new Set(['availableLocales', 'defaultLocale', 'fallbackLocale', 'catalogs']);
const LINK_CHANNEL_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const LINK_CHANNEL_TYPES: readonly string[] = ['id', 'ids', 'filter', 'scalar'];
const TRANSPORT_NAMES: readonly string[] = ['sse', 'long-poll', 'websocket'];
const TRANSPORT_CAPABILITY_NAME = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+$/;
const DEFAULT_WORKBENCH_OFFERED: readonly string[] = ['sse', 'long-poll'];
const DEFAULT_WORKBENCH_REQUIRE: readonly string[] = ['transport.resume'];
const LISTEN_KEYS = new Set(['host', 'port']);
const AUTH_KEYS = new Set(['mode', 'tokens']);
const STORAGE_KEYS = new Set(['fsync', 'tiers']);
const STORAGE_TIER_KEYS = new Set([
  'tier',
  'location',
  'backendPriority',
  'objectStoreRequestBudget',
]);
const STORAGE_TIER_BACKEND_PRIORITY_KEYS = new Set([
  'package',
  'priority',
  'configEpoch',
  'globalEpoch',
]);
const PACKAGE_NAME_PATTERN = /^\S{1,256}$/;
const PG_KEYS = new Set(['enabled', 'host', 'port', 'users', 'hba', 'tls', 'requireTls']);
const FEDERATION_KEYS = new Set([
  'allow',
  'authToken',
  'timeoutMs',
  'quotaPerMinute',
  'endpointQuotas',
  'maxPathNodes',
  'pushdown',
  'cache',
  'invalidation',
]);
const FEDERATION_PUSHDOWN_KEYS = new Set(['maxRows', 'maxChunks', 'adaptive']);
const FEDERATION_CACHE_KEYS = new Set(['enabled', 'maxEntries', 'ttlMs', 'directory']);
const FEDERATION_INVALIDATION_KEYS = new Set(['endpoint', 'authToken', 'pollIntervalMs', 'timeoutMs']);
const DEFAULT_FEDERATION_TIMEOUT_MS = 600;
const DEFAULT_FEDERATION_QUOTA_PER_MINUTE = 1000;
const DEFAULT_FEDERATION_MAX_PATH_NODES = 64;
const DEFAULT_FEDERATION_PUSHDOWN_MAX_ROWS = 64;
const DEFAULT_FEDERATION_PUSHDOWN_MAX_CHUNKS = 8;
const DEFAULT_FEDERATION_CACHE_MAX_ENTRIES = 128;
const DEFAULT_FEDERATION_CACHE_TTL_MS = 0;
const DEFAULT_FEDERATION_INVALIDATION_POLL_MS = 1000;
const DEFAULT_FEDERATION_INVALIDATION_TIMEOUT_MS = 1000;
const PG_TLS_KEYS = new Set(['key', 'cert', 'ca']);
const PG_USER_KEYS = new Set(['name', 'tenant', 'password', 'salt', 'iterations']);
const PG_USER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const MQS_KEYS = new Set(['kafka']);
const MQS_KAFKA_KEYS = new Set(['enabled', 'host', 'port', 'tenant', 'requireSasl', 'users', 'tls']);
const MQS_KAFKA_USER_KEYS = new Set(['username', 'tenant', 'password']);
const MQS_KAFKA_TLS_KEYS = new Set(['port', 'key', 'cert', 'ca']);
const MQS_KAFKA_USERNAME = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,47}$/;
const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LIMITS_KEYS = new Set([
  'maxBodyBytes',
  'maxItemBytes',
  'maxBatchItems',
  'defaultPageSize',
  'maxPageSize',
  'requestsPerMinute',
  'monitorOutOfOrderWindowMs',
  'storageEventCapacity',
  'storageEventMaxAgeMs',
  'storageEventMaxBytes',
  'storageEventPruneIntervalMs',
  'storageEventStreamQueueMaxBytes',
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

function parseTierLocation(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw new ConfigError(path, 'must be a string');
  }
  try {
    parseObjectStoreLocation(value, path);
  } catch (error) {
    throw new ConfigError(path, (error as Error).message);
  }
  return value;
}

function parseTierBackendPriority(
  value: unknown,
  path: string,
): readonly StorageTierBackendPriorityConfig[] {
  if (!Array.isArray(value)) {
    throw new ConfigError(path, 'must be an array');
  }
  if (value.length > MAX_STORAGE_TIER_BACKEND_PRIORITIES) {
    throw new ConfigError(path, 'declares too many entries');
  }
  const seen = new Set<string>();
  const entries: StorageTierBackendPriorityConfig[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entryPath = `${path}[${index}]`;
    const raw = expectObject(value[index], entryPath, STORAGE_TIER_BACKEND_PRIORITY_KEYS);
    const packageName = raw.package;
    if (typeof packageName !== 'string' || !PACKAGE_NAME_PATTERN.test(packageName)) {
      throw new ConfigError(`${entryPath}.package`, 'must be a non-empty package name');
    }
    if (seen.has(packageName)) {
      throw new ConfigError(`${entryPath}.package`, 'package is listed more than once');
    }
    seen.add(packageName);
    entries.push(
      Object.freeze({
        package: packageName,
        priority: expectInteger(raw.priority, `${entryPath}.priority`, 0, Number.MAX_SAFE_INTEGER),
        configEpoch: expectInteger(
          raw.configEpoch,
          `${entryPath}.configEpoch`,
          0,
          Number.MAX_SAFE_INTEGER,
        ),
        globalEpoch: expectInteger(
          raw.globalEpoch,
          `${entryPath}.globalEpoch`,
          0,
          Number.MAX_SAFE_INTEGER,
        ),
      }),
    );
  }
  return Object.freeze(entries);
}

function parseStorageTiers(value: unknown): readonly StorageTierConfig[] {
  if (!Array.isArray(value)) {
    throw new ConfigError('storage.tiers', 'must be an array');
  }
  if (value.length === 0) {
    throw new ConfigError('storage.tiers', 'must not be empty');
  }
  if (value.length > STORAGE_TIER_IDS.length) {
    throw new ConfigError('storage.tiers', 'must not declare more tiers than the built-in set');
  }
  const seen = new Set<string>();
  const tiers: StorageTierConfig[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const path = `storage.tiers[${index}]`;
    const raw = expectObject(value[index], path, STORAGE_TIER_KEYS);
    const tier = raw.tier;
    if (typeof tier !== 'string' || !(STORAGE_TIER_IDS as readonly string[]).includes(tier)) {
      throw new ConfigError(`${path}.tier`, `must be one of ${STORAGE_TIER_IDS.join(', ')}`);
    }
    if (seen.has(tier)) {
      throw new ConfigError(`${path}.tier`, 'tier is declared more than once');
    }
    seen.add(tier);
    const location = parseTierLocation(raw.location, `${path}.location`);
    const backendPriority =
      raw.backendPriority === undefined
        ? Object.freeze([])
        : parseTierBackendPriority(raw.backendPriority, `${path}.backendPriority`);
    const objectStoreRequestBudget =
      raw.objectStoreRequestBudget === undefined
        ? deriveObjectStoreRequestBudget()
        : expectInteger(
            raw.objectStoreRequestBudget,
            `${path}.objectStoreRequestBudget`,
            MIN_OBJECT_STORE_REQUEST_BUDGET,
            MAX_OBJECT_STORE_REQUEST_BUDGET,
          );
    tiers.push(
      Object.freeze({
        tier: tier as StorageTierName,
        location,
        backendPriority,
        objectStoreRequestBudget,
      }),
    );
  }
  tiers.sort((left, right) => STORAGE_TIER_IDS.indexOf(left.tier) - STORAGE_TIER_IDS.indexOf(right.tier));
  return Object.freeze(tiers);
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
  if (raw.tiers === undefined) {
    return { fsync };
  }
  return { fsync, tiers: parseStorageTiers(raw.tiers) };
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
      monitorOutOfOrderWindowMs: 0,
      storageEventCapacity: DEFAULT_STORAGE_EVENT_CAPACITY,
      storageEventMaxAgeMs: 0,
      storageEventMaxBytes: 0,
      storageEventPruneIntervalMs: 0,
      storageEventStreamQueueMaxBytes: DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
    };
  }
  const raw = expectObject(value, 'limits', LIMITS_KEYS);
  const storageEventMaxAgeMs = raw.storageEventMaxAgeMs === undefined
    ? 0
    : expectInteger(
        raw.storageEventMaxAgeMs,
        'limits.storageEventMaxAgeMs',
        0,
        MAX_STORAGE_EVENT_MAX_AGE_MS,
      );
  if (storageEventMaxAgeMs !== 0 && storageEventMaxAgeMs < MIN_STORAGE_EVENT_MAX_AGE_MS) {
    throw new ConfigError(
      'limits.storageEventMaxAgeMs',
      `must be 0 or in [${MIN_STORAGE_EVENT_MAX_AGE_MS}, ${MAX_STORAGE_EVENT_MAX_AGE_MS}]`,
    );
  }
  const storageEventMaxBytes = raw.storageEventMaxBytes === undefined
    ? 0
    : expectInteger(
        raw.storageEventMaxBytes,
        'limits.storageEventMaxBytes',
        0,
        MAX_STORAGE_EVENT_MAX_BYTES,
      );
  if (storageEventMaxBytes !== 0 && storageEventMaxBytes < MIN_STORAGE_EVENT_MAX_BYTES) {
    throw new ConfigError(
      'limits.storageEventMaxBytes',
      `must be 0 or in [${MIN_STORAGE_EVENT_MAX_BYTES}, ${MAX_STORAGE_EVENT_MAX_BYTES}]`,
    );
  }
  const storageEventPruneIntervalMs = raw.storageEventPruneIntervalMs === undefined
    ? 0
    : expectInteger(
        raw.storageEventPruneIntervalMs,
        'limits.storageEventPruneIntervalMs',
        0,
        MAX_STORAGE_EVENT_PRUNE_INTERVAL_MS,
      );
  if (
    storageEventPruneIntervalMs !== 0 &&
    storageEventPruneIntervalMs < MIN_STORAGE_EVENT_PRUNE_INTERVAL_MS
  ) {
    throw new ConfigError(
      'limits.storageEventPruneIntervalMs',
      `must be 0 or in [${MIN_STORAGE_EVENT_PRUNE_INTERVAL_MS}, ${MAX_STORAGE_EVENT_PRUNE_INTERVAL_MS}]`,
    );
  }
  if (storageEventPruneIntervalMs !== 0 && storageEventMaxAgeMs === 0) {
    throw new ConfigError(
      'limits.storageEventPruneIntervalMs',
      'requires a positive limits.storageEventMaxAgeMs',
    );
  }
  const storageEventStreamQueueMaxBytes = raw.storageEventStreamQueueMaxBytes === undefined
    ? DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES
    : expectInteger(
        raw.storageEventStreamQueueMaxBytes,
        'limits.storageEventStreamQueueMaxBytes',
        0,
        MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
      );
  if (
    storageEventStreamQueueMaxBytes !== 0 &&
    storageEventStreamQueueMaxBytes < MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES
  ) {
    throw new ConfigError(
      'limits.storageEventStreamQueueMaxBytes',
      `must be 0 or in [${MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES}, ${MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES}]`,
    );
  }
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
    monitorOutOfOrderWindowMs: raw.monitorOutOfOrderWindowMs === undefined
      ? 0
      : expectInteger(
          raw.monitorOutOfOrderWindowMs,
          'limits.monitorOutOfOrderWindowMs',
          0,
          86_400_000,
        ),
    storageEventCapacity: raw.storageEventCapacity === undefined
      ? DEFAULT_STORAGE_EVENT_CAPACITY
      : expectInteger(
          raw.storageEventCapacity,
          'limits.storageEventCapacity',
          1,
          MAX_STORAGE_EVENT_CAPACITY,
        ),
    storageEventMaxAgeMs,
    storageEventMaxBytes,
    storageEventPruneIntervalMs,
    storageEventStreamQueueMaxBytes,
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

const DEFAULT_MQS_KAFKA: MqsKafkaConfig = Object.freeze({
  enabled: false,
  host: '127.0.0.1',
  port: 9092,
  tenant: 'default',
  requireSasl: false,
  users: Object.freeze([]),
  tls: null,
});

function parseMqsKafkaUser(value: unknown, path: string): MqsKafkaUserRecord {
  const raw = expectObject(value, path, MQS_KAFKA_USER_KEYS);
  const username = raw.username;
  if (typeof username !== 'string' || !MQS_KAFKA_USERNAME.test(username)) {
    throw new ConfigError(`${path}.username`, 'must match [A-Za-z0-9][A-Za-z0-9_.@-]{0,47}');
  }
  const tenant = raw.tenant ?? 'default';
  if (typeof tenant !== 'string' || !TENANT_ID_PATTERN.test(tenant)) {
    throw new ConfigError(`${path}.tenant`, 'must match [a-z0-9][a-z0-9-]{0,31}');
  }
  const password = raw.password;
  if (typeof password !== 'string' || password.length === 0) {
    throw new ConfigError(`${path}.password`, 'is required and must be a non-empty string');
  }
  return Object.freeze({
    username,
    tenant,
    passwordSha256: createHash('sha256').update(password, 'utf8').digest('hex'),
  });
}

function parseMqsKafkaTls(value: unknown): MqsKafkaTlsConfig | null {
  if (value === undefined || value === null) return null;
  const raw = expectObject(value, 'mqs.kafka.tls', MQS_KAFKA_TLS_KEYS);
  const port =
    raw.port === undefined
      ? 9093
      : expectInteger(raw.port, 'mqs.kafka.tls.port', 0, 65535);
  const key = parseTlsPem(raw.key, 'mqs.kafka.tls.key');
  const cert = parseTlsPem(raw.cert, 'mqs.kafka.tls.cert');
  const ca = parseTlsPem(raw.ca, 'mqs.kafka.tls.ca');
  try {
    const certificate = new X509Certificate(cert);
    if (!certificate.checkPrivateKey(createPrivateKey(key))) {
      throw new ConfigError('mqs.kafka.tls.cert', 'does not match mqs.kafka.tls.key');
    }
    new X509Certificate(ca);
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('mqs.kafka.tls', `invalid TLS material: ${(error as Error).message}`);
  }
  return Object.freeze({ port, key, cert, ca });
}

function parseMqs(value: unknown): MqsConfig {
  if (value === undefined) return Object.freeze({ kafka: DEFAULT_MQS_KAFKA });
  const raw = expectObject(value, 'mqs', MQS_KEYS);
  if (raw.kafka === undefined) return Object.freeze({ kafka: DEFAULT_MQS_KAFKA });
  const kafkaRaw = expectObject(raw.kafka, 'mqs.kafka', MQS_KAFKA_KEYS);
  const enabled = kafkaRaw.enabled ?? false;
  if (typeof enabled !== 'boolean') {
    throw new ConfigError('mqs.kafka.enabled', 'must be a boolean');
  }
  const host = kafkaRaw.host ?? '127.0.0.1';
  if (typeof host !== 'string' || host.length === 0) {
    throw new ConfigError('mqs.kafka.host', 'must be a non-empty string');
  }
  const port =
    kafkaRaw.port === undefined
      ? 9092
      : expectInteger(kafkaRaw.port, 'mqs.kafka.port', 0, 65535);
  const tenant = kafkaRaw.tenant ?? 'default';
  if (typeof tenant !== 'string' || !TENANT_ID_PATTERN.test(tenant)) {
    throw new ConfigError('mqs.kafka.tenant', 'must match [a-z0-9][a-z0-9-]{0,31}');
  }
  const requireSasl = kafkaRaw.requireSasl ?? false;
  if (typeof requireSasl !== 'boolean') {
    throw new ConfigError('mqs.kafka.requireSasl', 'must be a boolean');
  }
  const usersRaw = kafkaRaw.users ?? [];
  if (!Array.isArray(usersRaw)) {
    throw new ConfigError('mqs.kafka.users', 'must be an array');
  }
  const seen = new Set<string>();
  const users = usersRaw.map((entry, index) => {
    const record = parseMqsKafkaUser(entry, `mqs.kafka.users[${index}]`);
    if (seen.has(record.username)) {
      throw new ConfigError(`mqs.kafka.users[${index}].username`, `duplicate user ${record.username}`);
    }
    seen.add(record.username);
    return record;
  });
  const tls = parseMqsKafkaTls(kafkaRaw.tls);
  if ((requireSasl || tls !== null) && users.length === 0) {
    throw new ConfigError('mqs.kafka.users', 'must not be empty when SASL is required');
  }
  return Object.freeze({
    kafka: Object.freeze({
      enabled,
      host,
      port,
      tenant,
      requireSasl,
      users: Object.freeze(users),
      tls,
    }),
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

function parseFederationEndpointQuotas(
  value: unknown,
  allow: readonly string[],
): Readonly<Record<string, number>> {
  if (value === undefined) return Object.freeze({});
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError('federation.endpointQuotas', 'must be an object');
  }
  const quotas: Record<string, number> = {};
  for (const [rawEndpoint, rawQuota] of Object.entries(value)) {
    const path = `federation.endpointQuotas[${rawEndpoint}]`;
    const endpoint = parseFederationEndpoint(rawEndpoint, path);
    if (!allow.includes(endpoint)) {
      throw new ConfigError(path, 'must reference an allowlisted endpoint');
    }
    if (Object.hasOwn(quotas, endpoint)) {
      throw new ConfigError(path, `duplicate endpoint ${endpoint}`);
    }
    quotas[endpoint] = expectInteger(rawQuota, path, 1, 1_000_000);
  }
  return Object.freeze(quotas);
}

function parseFederationPushdown(value: unknown): ServiceFederationPushdownConfig {
  if (value === undefined) {
    return Object.freeze({
      maxRows: DEFAULT_FEDERATION_PUSHDOWN_MAX_ROWS,
      maxChunks: DEFAULT_FEDERATION_PUSHDOWN_MAX_CHUNKS,
      adaptive: false,
    });
  }
  const raw = expectObject(value, 'federation.pushdown', FEDERATION_PUSHDOWN_KEYS);
  const maxRows =
    raw.maxRows === undefined
      ? DEFAULT_FEDERATION_PUSHDOWN_MAX_ROWS
      : expectInteger(raw.maxRows, 'federation.pushdown.maxRows', 1, 4096);
  const maxChunks =
    raw.maxChunks === undefined
      ? DEFAULT_FEDERATION_PUSHDOWN_MAX_CHUNKS
      : expectInteger(raw.maxChunks, 'federation.pushdown.maxChunks', 1, 64);
  let adaptive = false;
  if (raw.adaptive !== undefined) {
    if (typeof raw.adaptive !== 'boolean') {
      throw new ConfigError('federation.pushdown.adaptive', 'must be a boolean');
    }
    adaptive = raw.adaptive;
  }
  return Object.freeze({ maxRows, maxChunks, adaptive });
}

function parseFederationCache(value: unknown): ServiceFederationCacheConfig {
  if (value === undefined) {
    return Object.freeze({
      enabled: true,
      maxEntries: DEFAULT_FEDERATION_CACHE_MAX_ENTRIES,
      ttlMs: DEFAULT_FEDERATION_CACHE_TTL_MS,
      directory: null,
    });
  }
  const raw = expectObject(value, 'federation.cache', FEDERATION_CACHE_KEYS);
  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      throw new ConfigError('federation.cache.enabled', 'must be a boolean');
    }
    enabled = raw.enabled;
  }
  const maxEntries =
    raw.maxEntries === undefined
      ? DEFAULT_FEDERATION_CACHE_MAX_ENTRIES
      : expectInteger(raw.maxEntries, 'federation.cache.maxEntries', 1, 4096);
  const ttlMs =
    raw.ttlMs === undefined
      ? DEFAULT_FEDERATION_CACHE_TTL_MS
      : expectInteger(raw.ttlMs, 'federation.cache.ttlMs', 0, 600_000);
  let directory: string | null = null;
  if (raw.directory !== undefined && raw.directory !== null) {
    if (typeof raw.directory !== 'string' || raw.directory.trim().length === 0 || raw.directory.includes('\u0000')) {
      throw new ConfigError('federation.cache.directory', 'must be a non-empty string or null');
    }
    directory = raw.directory;
  }
  return Object.freeze({ enabled, maxEntries, ttlMs, directory });
}

function parseFederationInvalidation(value: unknown): ServiceFederationInvalidationConfig {
  if (value === undefined) {
    return Object.freeze({
      endpoint: null,
      authToken: null,
      pollIntervalMs: DEFAULT_FEDERATION_INVALIDATION_POLL_MS,
      timeoutMs: DEFAULT_FEDERATION_INVALIDATION_TIMEOUT_MS,
    });
  }
  const raw = expectObject(value, 'federation.invalidation', FEDERATION_INVALIDATION_KEYS);
  let endpoint: string | null = null;
  if (raw.endpoint !== undefined && raw.endpoint !== null) {
    endpoint = parseFederationEndpoint(raw.endpoint, 'federation.invalidation.endpoint');
  }
  let authToken: string | null = null;
  if (raw.authToken !== undefined && raw.authToken !== null) {
    if (typeof raw.authToken !== 'string' || raw.authToken.length === 0) {
      throw new ConfigError('federation.invalidation.authToken', 'must be a non-empty string or null');
    }
    authToken = raw.authToken;
  }
  const pollIntervalMs =
    raw.pollIntervalMs === undefined
      ? DEFAULT_FEDERATION_INVALIDATION_POLL_MS
      : expectInteger(raw.pollIntervalMs, 'federation.invalidation.pollIntervalMs', 0, 600_000);
  const timeoutMs =
    raw.timeoutMs === undefined
      ? DEFAULT_FEDERATION_INVALIDATION_TIMEOUT_MS
      : expectInteger(raw.timeoutMs, 'federation.invalidation.timeoutMs', 1, 60_000);
  return Object.freeze({ endpoint, authToken, pollIntervalMs, timeoutMs });
}

function parseFederation(value: unknown): ServiceFederationConfig {
  if (value === undefined) {
    return Object.freeze({
      allow: Object.freeze([]),
      authToken: null,
      timeoutMs: DEFAULT_FEDERATION_TIMEOUT_MS,
      quotaPerMinute: DEFAULT_FEDERATION_QUOTA_PER_MINUTE,
      endpointQuotas: Object.freeze({}),
      maxPathNodes: DEFAULT_FEDERATION_MAX_PATH_NODES,
      pushdown: parseFederationPushdown(undefined),
      cache: parseFederationCache(undefined),
      invalidation: parseFederationInvalidation(undefined),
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
    endpointQuotas: parseFederationEndpointQuotas(raw.endpointQuotas, allow),
    maxPathNodes,
    pushdown: parseFederationPushdown(raw.pushdown),
    cache: parseFederationCache(raw.cache),
    invalidation: parseFederationInvalidation(raw.invalidation),
  });
}

function parseTransportNames(
  value: unknown,
  path: string,
  fallback: readonly string[],
  allowEmpty: boolean,
): readonly string[] {
  if (value === undefined) return Object.freeze([...fallback]);
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !TRANSPORT_NAMES.includes(entry))) {
    throw new ConfigError(path, `must be an array of transport names (${TRANSPORT_NAMES.join(', ')})`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new ConfigError(path, 'must not be empty');
  }
  const unique = [...new Set(value as string[])];
  return Object.freeze(unique);
}

function parseLinkChannels(value: unknown): readonly LinkChannelDeclaration[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) {
    throw new ConfigError('workbench.link.channels', 'must be an array');
  }
  const seen = new Map<string, string>();
  const channels: LinkChannelDeclaration[] = [];
  value.forEach((entry, index) => {
    const path = `workbench.link.channels[${index}]`;
    const item = expectObject(entry, path, WORKBENCH_LINK_CHANNEL_KEYS);
    const channel = item.channel;
    if (typeof channel !== 'string' || !LINK_CHANNEL_NAME.test(channel)) {
      throw new ConfigError(`${path}.channel`, 'must be a dotted lowercase name');
    }
    const type = item.type;
    if (typeof type !== 'string' || !LINK_CHANNEL_TYPES.includes(type)) {
      throw new ConfigError(`${path}.type`, `must be one of ${LINK_CHANNEL_TYPES.join(', ')}`);
    }
    const existing = seen.get(channel);
    if (existing !== undefined && existing !== type) {
      throw new ConfigError(`${path}.type`, `channel ${channel} conflicts with declared type ${existing}`);
    }
    if (existing === undefined) {
      seen.set(channel, type);
      channels.push(Object.freeze({ channel, type: type as LinkChannelType }));
    }
  });
  return Object.freeze(channels);
}

function parseCopy(value: unknown): WorkbenchCopyConfig {
  const raw = value === undefined ? {} : expectObject(value, 'workbench.copy', WORKBENCH_COPY_KEYS);
  const availableRaw = raw.availableLocales ?? ['zh-CN'];
  if (!Array.isArray(availableRaw) || availableRaw.length === 0) {
    throw new ConfigError('workbench.copy.availableLocales', 'must be a non-empty array of locale tags');
  }
  const availableSeen = new Set<string>();
  const availableLocales: string[] = [];
  availableRaw.forEach((entry, index) => {
    if (typeof entry !== 'string' || !isLocaleTag(entry)) {
      throw new ConfigError(`workbench.copy.availableLocales[${index}]`, 'must be a valid locale tag');
    }
    const lower = entry.toLowerCase();
    if (availableSeen.has(lower)) {
      throw new ConfigError(`workbench.copy.availableLocales[${index}]`, `duplicate locale ${entry}`);
    }
    availableSeen.add(lower);
    availableLocales.push(entry);
  });
  const defaultLocale = raw.defaultLocale ?? 'zh-CN';
  if (
    typeof defaultLocale !== 'string' ||
    !availableLocales.some((locale) => locale.toLowerCase() === String(defaultLocale).toLowerCase())
  ) {
    throw new ConfigError('workbench.copy.defaultLocale', 'must be listed in workbench.copy.availableLocales');
  }
  const fallbackRaw = raw.fallbackLocale ?? null;
  let fallbackLocale: string | null = null;
  if (fallbackRaw !== null) {
    if (
      typeof fallbackRaw !== 'string' ||
      !availableLocales.some((locale) => locale.toLowerCase() === String(fallbackRaw).toLowerCase())
    ) {
      throw new ConfigError('workbench.copy.fallbackLocale', 'must be null or listed in workbench.copy.availableLocales');
    }
    fallbackLocale = fallbackRaw;
  }
  const catalogsRaw = raw.catalogs ?? {};
  if (!isRecord(catalogsRaw)) {
    throw new ConfigError('workbench.copy.catalogs', 'must be an object keyed by locale tag');
  }
  const catalogs: Record<string, Readonly<Record<string, string>>> = {};
  for (const [locale, entries] of Object.entries(catalogsRaw)) {
    if (!isLocaleTag(locale)) {
      throw new ConfigError(`workbench.copy.catalogs.${locale}`, 'locale key must be a valid tag');
    }
    if (!availableSeen.has(locale.toLowerCase())) {
      throw new ConfigError(`workbench.copy.catalogs.${locale}`, 'catalogue locale is not in workbench.copy.availableLocales');
    }
    if (!isRecord(entries)) {
      throw new ConfigError(`workbench.copy.catalogs.${locale}`, 'must be an object of catalogue entries');
    }
    const copy: Record<string, string> = {};
    for (const [key, translation] of Object.entries(entries)) {
      if (!isCopyKey(key)) {
        throw new ConfigError(`workbench.copy.catalogs.${locale}`, `catalogue key ${key} is malformed`);
      }
      if (typeof translation !== 'string' || translation.length === 0) {
        throw new ConfigError(`workbench.copy.catalogs.${locale}`, `translation for ${key} must be a non-empty string`);
      }
      copy[key] = translation;
    }
    catalogs[locale] = Object.freeze(copy);
  }
  return Object.freeze({
    availableLocales: Object.freeze(availableLocales),
    defaultLocale,
    fallbackLocale,
    catalogs: Object.freeze(catalogs),
  });
}

function parseSupportedMajors(value: unknown): readonly number[] {
  if (value === undefined) return Object.freeze([1]);
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((entry) => typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1) ||
    new Set(value).size !== value.length
  ) {
    throw new ConfigError('workbench.supportedMajors', 'must be a non-empty set of unique positive integers');
  }
  return Object.freeze([...(value as number[])].sort((left, right) => left - right));
}

function parseNullableString(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ConfigError(path, 'must be a non-empty string or null');
  }
  return value;
}

function parseBaseUrl(value: unknown, path: string): string | null {
  const text = parseNullableString(value, path);
  if (text === null) return null;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new ConfigError(path, 'must be an http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(path, 'must be an http(s) URL');
  }
  return text;
}

function parseApiKeyRef(value: unknown, path: string): string | null {
  const text = parseNullableString(value, path);
  if (text === null) return null;
  if (!API_KEY_REF.test(text)) {
    throw new ConfigError(path, 'must be an environment variable reference name');
  }
  return text;
}

function parseProviderHeaders(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({});
  if (!isRecord(value)) {
    throw new ConfigError('llm.headers', 'must be an object of header entries');
  }
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!HEADER_NAME.test(name)) {
      throw new ConfigError(`llm.headers.${name}`, 'must be a valid header name');
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new ConfigError(`llm.headers.${name}`, 'credential headers are forbidden');
    }
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096 || /[\r\n]/.test(raw)) {
      throw new ConfigError(`llm.headers.${name}`, 'must be a single-line non-empty string');
    }
    out[name] = raw;
  }
  return Object.freeze(out);
}

function parseReasoningStyle(value: unknown, path: string): LlmReasoningStyle {
  if (value === undefined) return 'generic';
  if (typeof value !== 'string' || !REASONING_STYLES.includes(value)) {
    throw new ConfigError(path, "must be 'generic' or 'deepseek'");
  }
  return value as LlmReasoningStyle;
}

function parseLlm(value: unknown): LlmConfig {
  const raw = value === undefined ? {} : expectObject(value, 'llm', LLM_KEYS);
  const enabled = raw.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new ConfigError('llm.enabled', 'must be a boolean');
  const provider = raw.provider ?? 'openai-compatible';
  if (typeof provider !== 'string' || !AI_PROVIDER_NAME.test(provider)) {
    throw new ConfigError('llm.provider', "must be 'openai-compatible', 'noop' or an 'x-*' provider");
  }
  const baseUrl = parseBaseUrl(raw.baseUrl, 'llm.baseUrl');
  const apiKeyRef = parseApiKeyRef(raw.apiKeyRef, 'llm.apiKeyRef');
  const model = parseNullableString(raw.model, 'llm.model');
  const reasoningStyle = parseReasoningStyle(raw.reasoningStyle, 'llm.reasoningStyle');
  const timeoutMs =
    raw.timeoutMs === undefined ? 30000 : expectInteger(raw.timeoutMs, 'llm.timeoutMs', 1, 600_000);
  const headers = parseProviderHeaders(raw.headers);
  const priority =
    raw.priority === undefined ? 0 : expectInteger(raw.priority, 'llm.priority', -10_000, 10_000);
  if (enabled && provider === 'openai-compatible') {
    if (baseUrl === null && model !== null) {
      throw new ConfigError('llm.baseUrl', 'is required when llm.model is set');
    }
    if (baseUrl !== null && model === null) {
      throw new ConfigError('llm.model', 'is required when llm.baseUrl is set');
    }
  }
  return Object.freeze({
    enabled,
    provider,
    baseUrl,
    apiKeyRef,
    model,
    reasoningStyle,
    timeoutMs,
    headers,
    priority,
  });
}

function parseEmbedding(value: unknown): EmbeddingConfig {
  const raw = value === undefined ? {} : expectObject(value, 'embedding', EMBEDDING_KEYS);
  const enabled = raw.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new ConfigError('embedding.enabled', 'must be a boolean');
  const provider = raw.provider ?? 'noop';
  if (typeof provider !== 'string' || !EMBEDDING_PROVIDER_NAME.test(provider)) {
    throw new ConfigError(
      'embedding.provider',
      "must be 'noop', 'http', 'local-hash' or an 'x-*' provider",
    );
  }
  const baseUrl = parseBaseUrl(raw.baseUrl, 'embedding.baseUrl');
  const apiKeyRef = parseApiKeyRef(raw.apiKeyRef, 'embedding.apiKeyRef');
  const model = parseNullableString(raw.model, 'embedding.model');
  let dimensions: number | null = null;
  if (raw.dimensions !== undefined && raw.dimensions !== null) {
    dimensions = expectInteger(raw.dimensions, 'embedding.dimensions', 1, 65_536);
  }
  const batchSize =
    raw.batchSize === undefined ? 64 : expectInteger(raw.batchSize, 'embedding.batchSize', 1, 1024);
  const waitTimeMillis =
    raw.waitTimeMillis === undefined
      ? 50
      : expectInteger(raw.waitTimeMillis, 'embedding.waitTimeMillis', 0, 60_000);
  const maxPending =
    raw.maxPending === undefined
      ? 1024
      : expectInteger(raw.maxPending, 'embedding.maxPending', 1, 100_000);
  if (batchSize > maxPending) {
    throw new ConfigError('embedding.batchSize', 'must not exceed embedding.maxPending');
  }
  const priority =
    raw.priority === undefined ? 0 : expectInteger(raw.priority, 'embedding.priority', -10_000, 10_000);
  if (enabled && provider === 'http') {
    if (baseUrl === null && model !== null) {
      throw new ConfigError('embedding.baseUrl', 'is required when embedding.model is set');
    }
    if (baseUrl !== null && model === null) {
      throw new ConfigError('embedding.model', 'is required when embedding.baseUrl is set');
    }
  }
  return Object.freeze({
    enabled,
    provider,
    baseUrl,
    apiKeyRef,
    model,
    dimensions,
    batchSize,
    waitTimeMillis,
    maxPending,
    priority,
  });
}

function parseAi(value: unknown): AiConfig {
  const raw = value === undefined ? {} : expectObject(value, 'ai', AI_KEYS);
  const transportRaw =
    raw.transport === undefined ? {} : expectObject(raw.transport, 'ai.transport', AI_TRANSPORT_KEYS);
  const transport: AiTransportConfig = Object.freeze({
    maxRetries:
      transportRaw.maxRetries === undefined
        ? 8
        : expectInteger(transportRaw.maxRetries, 'ai.transport.maxRetries', 0, 64),
    timeoutMs:
      transportRaw.timeoutMs === undefined
        ? 60_000
        : expectInteger(transportRaw.timeoutMs, 'ai.transport.timeoutMs', 1, 600_000),
    retryBudgetMs:
      transportRaw.retryBudgetMs === undefined
        ? 120_000
        : expectInteger(transportRaw.retryBudgetMs, 'ai.transport.retryBudgetMs', 1, 3_600_000),
  });
  const budgetRaw =
    raw.budget === undefined ? {} : expectObject(raw.budget, 'ai.budget', AI_BUDGET_KEYS);
  const budgetEnabled = budgetRaw.enabled ?? false;
  if (typeof budgetEnabled !== 'boolean') {
    throw new ConfigError('ai.budget.enabled', 'must be a boolean');
  }
  const price = (input: unknown, path: string): number => {
    if (input === undefined) return 0;
    if (typeof input !== 'number' || !Number.isFinite(input) || input < 0 || input > 10_000) {
      throw new ConfigError(path, 'must be a finite number in [0, 10000]');
    }
    return input;
  };
  const budget: AiBudgetConfig = Object.freeze({
    enabled: budgetEnabled,
    maxTokensPerTenant:
      budgetRaw.maxTokensPerTenant === undefined
        ? 0
        : expectInteger(budgetRaw.maxTokensPerTenant, 'ai.budget.maxTokensPerTenant', 0, 1_000_000_000_000),
    maxTokensPerRun:
      budgetRaw.maxTokensPerRun === undefined
        ? 0
        : expectInteger(budgetRaw.maxTokensPerRun, 'ai.budget.maxTokensPerRun', 0, 1_000_000_000_000),
    promptPerMillionCny: price(budgetRaw.promptPerMillionCny, 'ai.budget.promptPerMillionCny'),
    completionPerMillionCny: price(budgetRaw.completionPerMillionCny, 'ai.budget.completionPerMillionCny'),
    embeddingPerMillionCny: price(budgetRaw.embeddingPerMillionCny, 'ai.budget.embeddingPerMillionCny'),
  });
  if (budget.enabled && budget.maxTokensPerTenant === 0 && budget.maxTokensPerRun === 0) {
    throw new ConfigError(
      'ai.budget',
      'must set maxTokensPerTenant or maxTokensPerRun when enabled',
    );
  }
  const routingRaw =
    raw.routing === undefined ? {} : expectObject(raw.routing, 'ai.routing', AI_ROUTING_KEYS);
  const routingEnabled = routingRaw.enabled ?? false;
  if (typeof routingEnabled !== 'boolean') {
    throw new ConfigError('ai.routing.enabled', 'must be a boolean');
  }
  const styleOrNull = (input: unknown, path: string): LlmReasoningStyle | null => {
    if (input === undefined || input === null) return null;
    return parseReasoningStyle(input, path);
  };
  const routing: AiRoutingConfig = Object.freeze({
    enabled: routingEnabled,
    strongModel: parseNullableString(routingRaw.strongModel, 'ai.routing.strongModel'),
    weakModel: parseNullableString(routingRaw.weakModel, 'ai.routing.weakModel'),
    strongReasoningStyle: styleOrNull(
      routingRaw.strongReasoningStyle,
      'ai.routing.strongReasoningStyle',
    ),
    weakReasoningStyle: styleOrNull(routingRaw.weakReasoningStyle, 'ai.routing.weakReasoningStyle'),
  });
  if (routing.enabled && routing.strongModel === null && routing.weakModel === null) {
    throw new ConfigError(
      'ai.routing',
      'must set strongModel or weakModel when routing is enabled',
    );
  }
  const embedRaw =
    raw.embedding === undefined ? {} : expectObject(raw.embedding, 'ai.embedding', AI_EMBEDDING_KEYS);
  const cacheRaw =
    embedRaw.cache === undefined
      ? {}
      : expectObject(embedRaw.cache, 'ai.embedding.cache', AI_CACHE_KEYS);
  const cacheEnabled = cacheRaw.enabled ?? true;
  if (typeof cacheEnabled !== 'boolean') {
    throw new ConfigError('ai.embedding.cache.enabled', 'must be a boolean');
  }
  const cacheScope = cacheRaw.scope ?? 'tenant';
  if (cacheScope !== 'tenant') {
    throw new ConfigError('ai.embedding.cache.scope', "must be 'tenant'");
  }
  const cache: AiEmbeddingCacheConfig = Object.freeze({
    enabled: cacheEnabled,
    scope: 'tenant',
    maxEntries:
      cacheRaw.maxEntries === undefined
        ? 1024
        : expectInteger(cacheRaw.maxEntries, 'ai.embedding.cache.maxEntries', 1, 100_000),
  });
  const semanticRaw =
    raw.semanticCache === undefined
      ? {}
      : expectObject(raw.semanticCache, 'ai.semanticCache', AI_SEMANTIC_CACHE_KEYS);
  const semanticEnabled = semanticRaw.enabled ?? false;
  if (typeof semanticEnabled !== 'boolean') {
    throw new ConfigError('ai.semanticCache.enabled', 'must be a boolean');
  }
  const semanticScope = semanticRaw.scope ?? 'tenant';
  if (semanticScope !== 'tenant') {
    throw new ConfigError('ai.semanticCache.scope', "must be 'tenant'");
  }
  const threshold = semanticRaw.threshold ?? 0.92;
  if (
    typeof threshold !== 'number' ||
    !Number.isFinite(threshold) ||
    threshold <= 0 ||
    threshold > 1
  ) {
    throw new ConfigError('ai.semanticCache.threshold', 'must be in (0, 1]');
  }
  const semanticCache: AiSemanticCacheConfig = Object.freeze({
    enabled: semanticEnabled,
    scope: 'tenant',
    threshold,
    maxEntries:
      semanticRaw.maxEntries === undefined
        ? 256
        : expectInteger(semanticRaw.maxEntries, 'ai.semanticCache.maxEntries', 1, 100_000),
  });
  const agentRaw =
    raw.agent === undefined ? {} : expectObject(raw.agent, 'ai.agent', AI_AGENT_KEYS);
  const agent = Object.freeze({
    maxSteps:
      agentRaw.maxSteps === undefined
        ? 0
        : expectInteger(agentRaw.maxSteps, 'ai.agent.maxSteps', 0, 1000),
    budgetChars:
      agentRaw.budgetChars === undefined
        ? 40_000
        : expectInteger(agentRaw.budgetChars, 'ai.agent.budgetChars', 1, 10_000_000),
  });
  const usageRaw =
    raw.usage === undefined ? {} : expectObject(raw.usage, 'ai.usage', AI_USAGE_KEYS);
  const usageScope = usageRaw.scope ?? 'tenant';
  if (usageScope !== 'tenant') {
    throw new ConfigError('ai.usage.scope', "must be 'tenant'");
  }
  const persistenceRaw =
    raw.persistence === undefined
      ? {}
      : expectObject(raw.persistence, 'ai.persistence', AI_PERSISTENCE_KEYS);
  const persistenceEnabled = persistenceRaw.enabled ?? true;
  if (typeof persistenceEnabled !== 'boolean') {
    throw new ConfigError('ai.persistence.enabled', 'must be a boolean');
  }
  const persistence: AiPersistenceConfig = Object.freeze({ enabled: persistenceEnabled });
  return Object.freeze({
    transport,
    budget,
    routing,
    embedding: Object.freeze({ cache }),
    semanticCache,
    agent,
    usage: Object.freeze({ scope: 'tenant' as const }),
    persistence,
  });
}

function parseWorkbench(value: unknown): WorkbenchConfig {
  const raw = value === undefined ? {} : expectObject(value, 'workbench', WORKBENCH_KEYS);
  const linkRaw = raw.link === undefined ? {} : expectObject(raw.link, 'workbench.link', WORKBENCH_LINK_KEYS);
  const maxHops =
    linkRaw.maxHops === undefined
      ? 16
      : expectInteger(linkRaw.maxHops, 'workbench.link.maxHops', 1, 64);
  const channels = parseLinkChannels(linkRaw.channels);
  const transportRaw =
    raw.transports === undefined
      ? {}
      : expectObject(raw.transports, 'workbench.transports', WORKBENCH_TRANSPORT_KEYS);
  const offered = parseTransportNames(
    transportRaw.offered,
    'workbench.transports.offered',
    DEFAULT_WORKBENCH_OFFERED,
    false,
  );
  const accept = parseTransportNames(transportRaw.accept, 'workbench.transports.accept', [], true);
  for (const name of accept) {
    if (!offered.includes(name)) {
      throw new ConfigError('workbench.transports.accept', `transport ${name} is not offered`);
    }
  }
  const requireRaw = transportRaw.require;
  let required: readonly string[];
  if (requireRaw === undefined) {
    required = Object.freeze([...DEFAULT_WORKBENCH_REQUIRE]);
  } else {
    if (!Array.isArray(requireRaw) || requireRaw.some((entry) => typeof entry !== 'string' || !TRANSPORT_CAPABILITY_NAME.test(entry))) {
      throw new ConfigError('workbench.transports.require', 'must be an array of namespaced capability names');
    }
    required = Object.freeze([...new Set(requireRaw as string[])]);
  }
  const mode = transportRaw.mode ?? 'strict';
  if (mode !== 'strict' && mode !== 'degrade') {
    throw new ConfigError('workbench.transports.mode', "must be 'strict' or 'degrade'");
  }
  const auditRaw = raw.audit === undefined ? {} : expectObject(raw.audit, 'workbench.audit', WORKBENCH_AUDIT_KEYS);
  const enabled = auditRaw.enabled ?? false;
  if (typeof enabled !== 'boolean') {
    throw new ConfigError('workbench.audit.enabled', 'must be a boolean');
  }
  const persistenceRaw =
    raw.persistence === undefined
      ? {}
      : expectObject(raw.persistence, 'workbench.persistence', WORKBENCH_PERSISTENCE_KEYS);
  const persistenceEnabled = persistenceRaw.enabled ?? true;
  if (typeof persistenceEnabled !== 'boolean') {
    throw new ConfigError('workbench.persistence.enabled', 'must be a boolean');
  }
  const persistence: WorkbenchPersistenceConfig = Object.freeze({ enabled: persistenceEnabled });
  const overviewRaw =
    raw.overview === undefined
      ? {}
      : expectObject(raw.overview, 'workbench.overview', WORKBENCH_OVERVIEW_KEYS);
  const sampleIntervalRaw = overviewRaw.sampleIntervalMs;
  let sampleIntervalMs = DEFAULT_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS;
  if (sampleIntervalRaw !== undefined) {
    if (
      typeof sampleIntervalRaw !== 'number' ||
      !Number.isSafeInteger(sampleIntervalRaw) ||
      (sampleIntervalRaw !== 0 &&
        (sampleIntervalRaw < MIN_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS ||
          sampleIntervalRaw > MAX_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS))
    ) {
      throw new ConfigError(
        'workbench.overview.sampleIntervalMs',
        `must be 0 or an integer in [${MIN_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS}, ${MAX_WORKBENCH_OVERVIEW_SAMPLE_INTERVAL_MS}]`,
      );
    }
    sampleIntervalMs = sampleIntervalRaw;
  }
  const overviewPersistence = overviewRaw.persistence ?? true;
  if (typeof overviewPersistence !== 'boolean') {
    throw new ConfigError('workbench.overview.persistence', 'must be a boolean');
  }
  const overview: WorkbenchOverviewConfig = Object.freeze({
    sampleIntervalMs,
    maxSamples:
      overviewRaw.maxSamples === undefined
        ? DEFAULT_WORKBENCH_OVERVIEW_HISTORY_SAMPLES
        : expectInteger(
            overviewRaw.maxSamples,
            'workbench.overview.maxSamples',
            1,
            MAX_WORKBENCH_OVERVIEW_HISTORY_SAMPLES,
          ),
    persistence: overviewPersistence,
  });
  const copy = parseCopy(raw.copy);
  const supportedMajors = parseSupportedMajors(raw.supportedMajors);
  const allowThirdPartyRenderers = raw.allowThirdPartyRenderers ?? false;
  if (typeof allowThirdPartyRenderers !== 'boolean') {
    throw new ConfigError('workbench.allowThirdPartyRenderers', 'must be a boolean');
  }
  const rendererDefaultPriority =
    raw.rendererDefaultPriority === undefined
      ? 100
      : expectInteger(raw.rendererDefaultPriority, 'workbench.rendererDefaultPriority', 0, 10_000);
  const actionForwarding = raw.actionForwarding ?? true;
  if (typeof actionForwarding !== 'boolean') {
    throw new ConfigError('workbench.actionForwarding', 'must be a boolean');
  }
  return Object.freeze({
    link: Object.freeze({ maxHops, channels }),
    transports: Object.freeze({ offered, accept, require: required, mode: mode as 'strict' | 'degrade' }),
    audit: Object.freeze({ enabled }),
    persistence,
    overview,
    copy,
    supportedMajors,
    allowThirdPartyRenderers,
    rendererDefaultPriority,
    actionForwarding,
  });
}

/** Parse the optional extension capability switches; both default to enabled. */
const AWS_KEYS = new Set([
  'region',
  'endpoint',
  'requestTimeoutMs',
  'pushApprovalTtlMs',
  'pushApprovalQuorum',
  'pushApprovers',
  'pushApprovalGroups',
]);
const AWS_REGION = /^[a-z]{2}(?:-[a-z0-9]+)+-\d$/;
const DEFAULT_AWS_REGION_FALLBACK = 'us-east-1';
const DEFAULT_AWS_REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_AWS_PUSH_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_AWS_PUSH_APPROVAL_TTL_MS = 1000;
const MAX_AWS_PUSH_APPROVAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_AWS_PUSH_APPROVAL_QUORUM = 1;
const MIN_AWS_PUSH_APPROVAL_QUORUM = 1;
const MAX_AWS_PUSH_APPROVAL_QUORUM = 5;
const MAX_AWS_PUSH_APPROVERS = 64;
const MAX_AWS_PUSH_APPROVER_LENGTH = 256;
const MAX_AWS_PUSH_APPROVAL_GROUPS = 16;
const MAX_AWS_PUSH_APPROVAL_GROUP_MEMBERS = 64;
const AWS_PUSH_APPROVAL_GROUP_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Parse the optional approver allowlist of the AWS connector push-approval policy. */
function parseAwsPushApprovers(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > MAX_AWS_PUSH_APPROVERS) {
    throw new ConfigError(
      'aws.pushApprovers',
      `must be an array of at most ${MAX_AWS_PUSH_APPROVERS} principals`,
    );
  }
  const approvers: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > MAX_AWS_PUSH_APPROVER_LENGTH) {
      throw new ConfigError(
        'aws.pushApprovers',
        `must contain non-empty strings of at most ${MAX_AWS_PUSH_APPROVER_LENGTH} characters`,
      );
    }
    if (approvers.includes(item)) {
      throw new ConfigError('aws.pushApprovers', 'must not contain duplicate principals');
    }
    approvers.push(item);
  }
  return Object.freeze(approvers);
}

/** Parse named approval groups of the AWS push-approval policy, preserving declared order. */
function parseAwsPushApprovalGroups(value: unknown): readonly AwsPushApprovalGroupConfig[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > MAX_AWS_PUSH_APPROVAL_GROUPS) {
    throw new ConfigError(
      'aws.pushApprovalGroups',
      `must be an array of at most ${MAX_AWS_PUSH_APPROVAL_GROUPS} approval groups`,
    );
  }
  const groups: AwsPushApprovalGroupConfig[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new ConfigError(
        'aws.pushApprovalGroups',
        'must contain objects with name and members',
      );
    }
    const entry = item as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (key !== 'name' && key !== 'members') {
        throw new ConfigError('aws.pushApprovalGroups', `approval group field ${key} is not declared`);
      }
    }
    const name = entry['name'];
    if (typeof name !== 'string' || !AWS_PUSH_APPROVAL_GROUP_PATTERN.test(name)) {
      throw new ConfigError(
        'aws.pushApprovalGroups',
        'approval group names must match [a-z][a-z0-9-]{0,31}',
      );
    }
    if (groups.some((group) => group.name === name)) {
      throw new ConfigError('aws.pushApprovalGroups', 'must not contain duplicate group names');
    }
    const membersRaw = entry['members'];
    if (
      !Array.isArray(membersRaw) ||
      membersRaw.length === 0 ||
      membersRaw.length > MAX_AWS_PUSH_APPROVAL_GROUP_MEMBERS
    ) {
      throw new ConfigError(
        'aws.pushApprovalGroups',
        `approval group ${name} members must be an array of between 1 and ${MAX_AWS_PUSH_APPROVAL_GROUP_MEMBERS} principals`,
      );
    }
    const members: string[] = [];
    for (const member of membersRaw) {
      if (
        typeof member !== 'string' ||
        member.trim().length === 0 ||
        member.length > MAX_AWS_PUSH_APPROVER_LENGTH
      ) {
        throw new ConfigError(
          'aws.pushApprovalGroups',
          `approval group ${name} members must be non-empty strings of at most ${MAX_AWS_PUSH_APPROVER_LENGTH} characters`,
        );
      }
      if (members.includes(member)) {
        throw new ConfigError(
          'aws.pushApprovalGroups',
          `approval group ${name} must not contain duplicate principals`,
        );
      }
      members.push(member);
    }
    groups.push(Object.freeze({ name, members: Object.freeze(members) }));
  }
  return Object.freeze(groups);
}

function parseAws(value: unknown): AwsConfig {
  const raw = value === undefined ? {} : expectObject(value, 'aws', AWS_KEYS);
  const envRegion = process.env['AWS_REGION'];
  const fallbackRegion = envRegion !== undefined && AWS_REGION.test(envRegion) ? envRegion : DEFAULT_AWS_REGION_FALLBACK;
  const region = raw.region === undefined ? fallbackRegion : raw.region;
  if (typeof region !== 'string' || !AWS_REGION.test(region)) {
    throw new ConfigError('aws.region', 'must be an AWS region such as us-east-1');
  }
  const endpointRaw = raw.endpoint === undefined ? null : raw.endpoint;
  if (endpointRaw !== null) {
    if (typeof endpointRaw !== 'string') {
      throw new ConfigError('aws.endpoint', 'must be an absolute http(s) URL without credentials, query or fragment');
    }
    let parsed: URL;
    try {
      parsed = new URL(endpointRaw);
    } catch {
      throw new ConfigError('aws.endpoint', 'must be an absolute http(s) URL without credentials, query or fragment');
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new ConfigError('aws.endpoint', 'must be an absolute http(s) URL without credentials, query or fragment');
    }
  }
  const requestTimeoutMs =
    raw.requestTimeoutMs === undefined
      ? DEFAULT_AWS_REQUEST_TIMEOUT_MS
      : expectInteger(raw.requestTimeoutMs, 'aws.requestTimeoutMs', 100, 60000);
  const pushApprovalTtlMs =
    raw.pushApprovalTtlMs === undefined
      ? DEFAULT_AWS_PUSH_APPROVAL_TTL_MS
      : expectInteger(
          raw.pushApprovalTtlMs,
          'aws.pushApprovalTtlMs',
          MIN_AWS_PUSH_APPROVAL_TTL_MS,
          MAX_AWS_PUSH_APPROVAL_TTL_MS,
        );
  const pushApprovalQuorum =
    raw.pushApprovalQuorum === undefined
      ? DEFAULT_AWS_PUSH_APPROVAL_QUORUM
      : expectInteger(
          raw.pushApprovalQuorum,
          'aws.pushApprovalQuorum',
          MIN_AWS_PUSH_APPROVAL_QUORUM,
          MAX_AWS_PUSH_APPROVAL_QUORUM,
        );
  const pushApprovers = parseAwsPushApprovers(raw.pushApprovers);
  const pushApprovalGroups = parseAwsPushApprovalGroups(raw.pushApprovalGroups);
  return Object.freeze({
    region,
    endpoint: endpointRaw === null ? null : (endpointRaw as string),
    requestTimeoutMs,
    pushApprovalTtlMs,
    pushApprovalQuorum,
    pushApprovers,
    pushApprovalGroups,
  });
}

function parseExtensions(value: unknown): ExtensionsConfig {
  const raw = value === undefined ? {} : expectObject(value, 'extensions', EXTENSIONS_KEYS);
  const workbench = raw.workbench === undefined ? true : raw.workbench;
  if (typeof workbench !== 'boolean') {
    throw new ConfigError('extensions.workbench', 'must be a boolean');
  }
  const ai = raw.ai === undefined ? true : raw.ai;
  if (typeof ai !== 'boolean') {
    throw new ConfigError('extensions.ai', 'must be a boolean');
  }
  const monitor = raw.monitor === undefined ? true : raw.monitor;
  if (typeof monitor !== 'boolean') {
    throw new ConfigError('extensions.monitor', 'must be a boolean');
  }
  const aws = raw.aws === undefined ? true : raw.aws;
  if (typeof aws !== 'boolean') {
    throw new ConfigError('extensions.aws', 'must be a boolean');
  }
  const gcp = raw.gcp === undefined ? true : raw.gcp;
  if (typeof gcp !== 'boolean') {
    throw new ConfigError('extensions.gcp', 'must be a boolean');
  }
  const mqs = raw.mqs === undefined ? true : raw.mqs;
  if (typeof mqs !== 'boolean') {
    throw new ConfigError('extensions.mqs', 'must be a boolean');
  }
  const virtualization = raw.virtualization === undefined ? true : raw.virtualization;
  if (typeof virtualization !== 'boolean') {
    throw new ConfigError('extensions.virtualization', 'must be a boolean');
  }
  return Object.freeze({ workbench, ai, monitor, aws, gcp, mqs, virtualization });
}

/** Parse the third projection configuration; frozen items reject their unsafe values. */
function parseOntology(value: unknown): OntologyConfig {
  const raw = value === undefined ? {} : expectObject(value, 'ontology', ONTOLOGY_KEYS);
  const projectionRaw =
    raw.projection === undefined
      ? {}
      : expectObject(raw.projection, 'ontology.projection', ONTOLOGY_PROJECTION_KEYS);
  const enabled = projectionRaw.enabled ?? true;
  if (typeof enabled !== 'boolean') {
    throw new ConfigError('ontology.projection.enabled', 'must be a boolean');
  }
  const entailmentRaw =
    projectionRaw.entailment === undefined
      ? {}
      : expectObject(
          projectionRaw.entailment,
          'ontology.projection.entailment',
          ONTOLOGY_ENTAILMENT_KEYS,
        );
  const defaultEntailment = entailmentRaw.default ?? 'none';
  if (
    typeof defaultEntailment !== 'string' ||
    !(ONTOLOGY_ENTAILMENTS as readonly string[]).includes(defaultEntailment)
  ) {
    throw new ConfigError(
      'ontology.projection.entailment.default',
      "must be one of 'none', 'rdfs', 'rl'",
    );
  }
  const epochFence = projectionRaw.epochFence ?? true;
  if (typeof epochFence !== 'boolean') {
    throw new ConfigError('ontology.projection.epochFence', 'must be a boolean');
  }
  if (!epochFence) {
    throw new ConfigError('ontology.projection.epochFence', 'is frozen and cannot be disabled');
  }
  const closureRaw =
    projectionRaw.closure === undefined
      ? {}
      : expectObject(projectionRaw.closure, 'ontology.projection.closure', ONTOLOGY_CLOSURE_KEYS);
  const maxIterations =
    closureRaw.maxIterations === undefined
      ? 64
      : expectInteger(
          closureRaw.maxIterations,
          'ontology.projection.closure.maxIterations',
          1,
          10_000,
        );
  const groundingRaw =
    raw.grounding === undefined
      ? {}
      : expectObject(raw.grounding, 'ontology.grounding', ONTOLOGY_GROUNDING_KEYS);
  const maxMentions =
    groundingRaw.maxMentions === undefined
      ? 256
      : expectInteger(groundingRaw.maxMentions, 'ontology.grounding.maxMentions', 1, 1_000_000);
  const caseFold = groundingRaw.caseFold ?? true;
  if (typeof caseFold !== 'boolean') {
    throw new ConfigError('ontology.grounding.caseFold', 'must be a boolean');
  }
  if (!caseFold) {
    throw new ConfigError('ontology.grounding.caseFold', 'is frozen and cannot be disabled');
  }
  const mappingRaw =
    raw.mapping === undefined
      ? {}
      : expectObject(raw.mapping, 'ontology.mapping', ONTOLOGY_MAPPING_KEYS);
  const syncRaw =
    mappingRaw.sync === undefined
      ? {}
      : expectObject(mappingRaw.sync, 'ontology.mapping.sync', ONTOLOGY_MAPPING_SYNC_KEYS);
  const syncEnabled = syncRaw.enabled ?? false;
  if (typeof syncEnabled !== 'boolean') {
    throw new ConfigError('ontology.mapping.sync.enabled', 'must be a boolean');
  }
  const intervalMillis =
    syncRaw.intervalMillis === undefined
      ? 60_000
      : expectInteger(syncRaw.intervalMillis, 'ontology.mapping.sync.intervalMillis', 1, 86_400_000);
  const autoPublish = syncRaw.autoPublish ?? false;
  if (typeof autoPublish !== 'boolean') {
    throw new ConfigError('ontology.mapping.sync.autoPublish', 'must be a boolean');
  }
  if (autoPublish) {
    throw new ConfigError('ontology.mapping.sync.autoPublish', 'is frozen and cannot be enabled');
  }
  const learningRaw =
    raw.learning === undefined
      ? {}
      : expectObject(raw.learning, 'ontology.learning', ONTOLOGY_LEARNING_KEYS);
  const learningEnabled = learningRaw.enabled ?? false;
  if (typeof learningEnabled !== 'boolean') {
    throw new ConfigError('ontology.learning.enabled', 'must be a boolean');
  }
  const stopwordsRaw = learningRaw.stopwords ?? [];
  if (
    !Array.isArray(stopwordsRaw) ||
    stopwordsRaw.some((word) => typeof word !== 'string' || word.length === 0)
  ) {
    throw new ConfigError('ontology.learning.stopwords', 'must be an array of non-empty strings');
  }
  const minCount =
    learningRaw.minCount === undefined
      ? 1
      : expectInteger(learningRaw.minCount, 'ontology.learning.minCount', 1, 1_000_000);
  const maxWords =
    learningRaw.maxWords === undefined
      ? 3
      : expectInteger(learningRaw.maxWords, 'ontology.learning.maxWords', 1, 8);
  const minCohesion = learningRaw.minCohesion ?? 0.5;
  if (
    typeof minCohesion !== 'number' ||
    !Number.isFinite(minCohesion) ||
    minCohesion < 0 ||
    minCohesion > 1
  ) {
    throw new ConfigError('ontology.learning.minCohesion', 'must be a finite number in [0, 1]');
  }
  const maxRepair =
    learningRaw.maxRepair === undefined
      ? 0
      : expectInteger(learningRaw.maxRepair, 'ontology.learning.maxRepair', 0, 16);
  return Object.freeze({
    projection: Object.freeze({
      enabled,
      entailment: Object.freeze({ default: defaultEntailment as OntologyEntailment }),
      epochFence,
      closure: Object.freeze({ maxIterations }),
    }),
    grounding: Object.freeze({ maxMentions, caseFold }),
    mapping: Object.freeze({
      sync: Object.freeze({
        enabled: syncEnabled,
        intervalMillis,
        autoPublish,
      }),
    }),
    learning: Object.freeze({
      enabled: learningEnabled,
      stopwords: Object.freeze([...(stopwordsRaw as string[])]),
      minCount,
      maxWords,
      minCohesion,
      maxRepair,
    }),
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
  const extensions = parseExtensions(raw.extensions);
  const aws = parseAws(raw.aws);
  const mqs = parseMqs(raw.mqs);
  if (mqs.kafka.enabled && !extensions.mqs) {
    throw new ConfigError('mqs.kafka.enabled', 'requires extensions.mqs');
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
    mqs,
    federation: parseFederation(raw.federation),
    workbench: parseWorkbench(raw.workbench),
    llm: parseLlm(raw.llm),
    embedding: parseEmbedding(raw.embedding),
    ai: parseAi(raw.ai),
    extensions,
    aws,
    ontology: parseOntology(raw.ontology),
  });
}
