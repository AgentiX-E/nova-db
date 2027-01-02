import type { AiConfig, EmbeddingConfig, LlmConfig } from './ai.ts';
import type { LinkChannelDeclaration } from './workbench.ts';

/** Closed set of startup configuration values accepted by NovaDB. */
export type Profile = 'core' | 'analytics' | 'full';
export type AuthMode = 'none' | 'bearer';

export interface ListenConfig {
  readonly host: string;
  readonly port: number;
}

export interface AuthConfig {
  readonly mode: AuthMode;
  readonly tokens: readonly string[];
}

/** Declarative storage tiers accepted under `storage.tiers[]`. */
export type StorageTierName = 'hot' | 'warm' | 'cold' | 'archive';

/** Per-package arbitration inputs for one storage tier. */
export interface StorageTierBackendPriorityConfig {
  readonly package: string;
  readonly priority: number;
  readonly configEpoch: number;
  readonly globalEpoch: number;
}

/** One validated storage tier declaration. */
export interface StorageTierConfig {
  readonly tier: StorageTierName;
  readonly location: string;
  readonly backendPriority: readonly StorageTierBackendPriorityConfig[];
  readonly objectStoreRequestBudget: number;
}

export interface StorageConfig {
  readonly fsync: boolean;
  readonly tiers?: readonly StorageTierConfig[];
}

/** A derived SCRAM-SHA-256 verifier. The plaintext password is never retained. */
export interface PgScramVerifier {
  readonly salt: string;
  readonly iterations: number;
  readonly storedKey: string;
  readonly serverKey: string;
}

export interface PgUserRecord {
  readonly name: string;
  readonly tenant: string;
  readonly scram: PgScramVerifier;
}

export type PgHbaRuleType = 'host' | 'hostssl' | 'hostnossl';
export type PgChannelBindingMode = 'disable' | 'prefer' | 'require';

export interface PgHbaOptions {
  readonly channelBinding: PgChannelBindingMode;
}

export interface PgHbaRule {
  readonly type: PgHbaRuleType;
  readonly database: string;
  readonly user: string;
  readonly address: string;
  readonly method: string;
  readonly options: PgHbaOptions;
}

/** PEM material for the TLS 1.3 listener; ca enables client certificate verification. */
export interface PgTlsConfig {
  readonly key: string;
  readonly cert: string;
  readonly ca: string | null;
}

/** Read-only PostgreSQL wire listener configuration. */
export interface PgConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  readonly users: readonly PgUserRecord[];
  readonly hba: readonly PgHbaRule[];
  readonly tls: PgTlsConfig | null;
  readonly requireTls: boolean;
}

/** Bounded chunking applied to left-hand SERVICE seed pushdown. */
export interface ServiceFederationPushdownConfig {
  /** Maximum distinct seed tuples carried by one pushed VALUES chunk. */
  readonly maxRows: number;
  /** Maximum chunk requests for one SERVICE slice (`maxRows * maxChunks` caps a seed). */
  readonly maxChunks: number;
  /**
   * Adapt chunk rows to observed endpoint p95 latency and row-count risk. The
   * configured `maxRows`/`maxChunks` remain upper bounds; the model may only
   * shrink the chunk rows, never raise the seed cap. Disabled when omitted.
   */
  readonly adaptive?: boolean;
}

/** Cross-query frozen SERVICE slice cache and conditional revalidation settings. */
export interface ServiceFederationCacheConfig {
  /** Cache frozen slices across queries for conditional revalidation and TTL replay. */
  readonly enabled: boolean;
  /** Maximum cached slices kept in least-recently-used order. */
  readonly maxEntries: number;
  /** Replay a cached slice without a network request for this many milliseconds (0 disables). */
  readonly ttlMs: number;
  /**
   * Shared cache directory. When set, cache entries are persisted atomically
   * and shared by every process or node that mounts the same directory. Null
   * or omitted keeps the cache process-local.
   */
  readonly directory?: string | null;
}

/**
 * Cross-volume SERVICE cache invalidation bus. When `endpoint` is set, clients
 * pull a shared invalidation generation from that HTTP(S) endpoint before
 * serving cached slices (at most once per `pollIntervalMs`) and can broadcast
 * a fresh generation after a local invalidation, so nodes that do not share a
 * filesystem cache directory still drop stale slices.
 */
export interface ServiceFederationInvalidationConfig {
  /**
   * HTTP(S) URL of the invalidation bus. `GET` returns `{ "generation": "..." }`
   * and `POST` with `{ "generation": "..." }` publishes a new generation.
   * Null disables the cross-volume protocol.
   */
  readonly endpoint: string | null;
  /** Optional bearer token presented to the invalidation bus. */
  readonly authToken: string | null;
  /**
   * Minimum milliseconds between generation pulls before cached fetches.
   * Zero polls before every fetch that consults the cache.
   */
  readonly pollIntervalMs: number;
  /** Timeout in milliseconds for each invalidation bus request. */
  readonly timeoutMs: number;
}

/** Outbound SPARQL SERVICE federation admission and budget configuration. */
export interface ServiceFederationConfig {
  readonly allow: readonly string[];
  readonly authToken: string | null;
  readonly timeoutMs: number;
  readonly quotaPerMinute: number;
  /**
   * Per-endpoint requests-per-minute limits keyed by normalized allowlist
   * endpoint. Every endpoint still shares the global `quotaPerMinute` window;
   * an endpoint without an entry is bounded only by the global window.
   */
  readonly endpointQuotas?: Readonly<Record<string, number>>;
  readonly maxPathNodes: number;
  readonly pushdown: ServiceFederationPushdownConfig;
  readonly cache: ServiceFederationCacheConfig;
  /** Optional cross-volume invalidation bus; omitted keeps invalidation local. */
  readonly invalidation?: ServiceFederationInvalidationConfig;
}

export interface LimitsConfig {
  readonly maxBodyBytes: number;
  readonly maxItemBytes: number;
  readonly maxBatchItems: number;
  readonly defaultPageSize: number;
  readonly maxPageSize: number;
  readonly requestsPerMinute: number;
  /** How far behind a series watermark an out-of-order sample may arrive, in milliseconds. */
  readonly monitorOutOfOrderWindowMs?: number;
  /** Per-tenant retained storage activity records; defaults to 256, bounded to 1..4096. */
  readonly storageEventCapacity?: number;
  /**
   * Age bound for retained storage activity in milliseconds; `0` disables age
   * pruning and retains records by capacity only.
   */
  readonly storageEventMaxAgeMs?: number;
  /**
   * Global byte budget for retained storage activity across all tenants; `0`
   * disables byte pruning and is bounded to 256..1073741824 otherwise.
   */
  readonly storageEventMaxBytes?: number;
  /**
   * Background retention sweep interval in milliseconds; `0` disables the
   * timer and positive values require a positive `storageEventMaxAgeMs`.
   */
  readonly storageEventPruneIntervalMs?: number;
  /**
   * Default byte bound for frames queued on a backpressured storage activity
   * stream when a request omits `queueMaxBytes`; `0` keeps only the
   * frame-count bound, otherwise bounded to 256..4194304.
   */
  readonly storageEventStreamQueueMaxBytes?: number;
}

/** Deployment-time link bus configuration: hop budget and declared channels. */
export interface WorkbenchLinkConfig {
  readonly maxHops: number;
  readonly channels: readonly LinkChannelDeclaration[];
}

/** Deployment-time transport catalog and capability floor. */
export interface WorkbenchTransportConfig {
  readonly offered: readonly string[];
  readonly accept: readonly string[];
  readonly require: readonly string[];
  readonly mode: 'strict' | 'degrade';
}

/** Session audit switch. */
export interface WorkbenchAuditConfig {
  readonly enabled: boolean;
}

/** SASL PLAIN account for the MQS Kafka wire listener. */
export interface MqsKafkaUserRecord {
  readonly username: string;
  readonly tenant: string;
  readonly passwordSha256: string;
}

/** TLS 1.3 client-certificate listener material for the MQS Kafka wire. */
export interface MqsKafkaTlsConfig {
  readonly port: number;
  readonly key: string;
  readonly cert: string;
  readonly ca: string;
}

/** Kafka binary wire listener configuration owned by the MQS extension. */
export interface MqsKafkaConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  readonly tenant: string;
  readonly requireSasl: boolean;
  readonly users: readonly MqsKafkaUserRecord[];
  readonly tls: MqsKafkaTlsConfig | null;
}

/** MQS extension startup configuration. */
export interface MqsConfig {
  readonly kafka: MqsKafkaConfig;
}

/** Durable workbench session state switch (link buses and audit chains). */
export interface WorkbenchPersistenceConfig {
  readonly enabled: boolean;
}

/** Copy catalogue and locale resolution configuration. */
export interface WorkbenchCopyConfig {
  readonly availableLocales: readonly string[];
  readonly defaultLocale: string;
  readonly fallbackLocale: string | null;
  readonly catalogs: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** Periodic sampling, retention and durability of Workbench overview history. */
export interface WorkbenchOverviewConfig {
  /** Sampling interval in milliseconds; `0` disables background sampling. */
  readonly sampleIntervalMs: number;
  /** Maximum retained overview history samples. */
  readonly maxSamples: number;
  /** Persist retained samples under `dataDir` so history survives restarts. */
  readonly persistence: boolean;
}

/** Workbench session-layer configuration (links, transports, audit, copy, renderers). */
export interface WorkbenchConfig {
  readonly link: WorkbenchLinkConfig;
  readonly transports: WorkbenchTransportConfig;
  readonly audit: WorkbenchAuditConfig;
  readonly persistence: WorkbenchPersistenceConfig;
  readonly overview: WorkbenchOverviewConfig;
  readonly copy: WorkbenchCopyConfig;
  readonly supportedMajors: readonly number[];
  readonly allowThirdPartyRenderers: boolean;
  readonly rendererDefaultPriority: number;
  readonly actionForwarding: boolean;
}

/** Capability switches for the optional extension packages. */
export interface ExtensionsConfig {
  readonly workbench: boolean;
  readonly ai: boolean;
  readonly monitor: boolean;
  readonly aws: boolean;
  readonly gcp: boolean;
  readonly mqs: boolean;
  readonly virtualization: boolean;
}

/** One named push-approval group mapping a slug name to member principals. */
export interface AwsPushApprovalGroupConfig {
  readonly name: string;
  readonly members: readonly string[];
}

/** AWS connector plane settings shared by every AWS SDK client the extension builds. */
export interface AwsConfig {
  readonly region: string;
  readonly endpoint: string | null;
  readonly requestTimeoutMs: number;
  /** Lifetime of a pending AWS connector push approval before it expires. */
  readonly pushApprovalTtlMs: number;
  /** Distinct approvers a single AWS connector push approval requires before execution. */
  readonly pushApprovalQuorum: number;
  /** Principals allowed to decide AWS connector push approvals; empty allows any principal. */
  readonly pushApprovers: readonly string[];
  /** Named approval groups connectors reference by name to widen the approver pool. */
  readonly pushApprovalGroups: readonly AwsPushApprovalGroupConfig[];
}

/** Entailment regime selectable for the third projection query face. */
export type OntologyEntailment = 'none' | 'rdfs' | 'rl';

export interface OntologyProjectionConfig {
  readonly enabled: boolean;
  readonly entailment: { readonly default: OntologyEntailment };
  readonly epochFence: boolean;
  readonly closure: { readonly maxIterations: number };
}

export interface OntologyGroundingConfig {
  readonly maxMentions: number;
  readonly caseFold: boolean;
}

export interface OntologyMappingSyncConfig {
  readonly enabled: boolean;
  readonly intervalMillis: number;
  readonly autoPublish: boolean;
}

/** Deterministic schema-free ontology learning settings (schema snapshots and term folding). */
export interface OntologyLearningConfig {
  readonly enabled: boolean;
  readonly stopwords: readonly string[];
  readonly minCount: number;
  readonly maxWords: number;
  readonly minCohesion: number;
  readonly maxRepair: number;
}

export interface OntologyConfig {
  readonly projection: OntologyProjectionConfig;
  readonly grounding: OntologyGroundingConfig;
  readonly mapping: { readonly sync: OntologyMappingSyncConfig };
  readonly learning: OntologyLearningConfig;
}

/** Frozen, validated startup configuration (the only required field is dataDir). */
export interface UserConfig {
  readonly dataDir: string;
  readonly buckets: number;
  readonly groups: number;
  readonly replicationFactor: number;
  readonly readSlots: number;
  readonly profile: Profile;
  readonly listen: ListenConfig;
  readonly auth: AuthConfig;
  readonly storage: StorageConfig;
  readonly limits: LimitsConfig;
  readonly pg: PgConfig;
  readonly mqs: MqsConfig;
  readonly federation: ServiceFederationConfig;
  readonly workbench: WorkbenchConfig;
  readonly llm: LlmConfig;
  readonly embedding: EmbeddingConfig;
  readonly ai: AiConfig;
  readonly extensions: ExtensionsConfig;
  readonly aws: AwsConfig;
  readonly ontology: OntologyConfig;
}
