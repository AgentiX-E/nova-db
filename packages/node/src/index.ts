export { parseUserConfig } from './config.ts';
export { ConfigError, NovaError, isNovaErrorCode, type NovaErrorCode } from './errors.ts';
export { canonicalJson, envelope, isPlainObject, mergePatch, type EnvelopeOptions } from './envelope.ts';
export {
  Engine,
  decodeReplicaSnapshot,
  type BatchWriteInput,
  type CreateTableInput,
  type EngineCommittedOutcome,
  type EngineLimits,
  type EngineOptions,
  type EngineReplicaOptions,
  type EngineReplicaSnapshot,
  type EngineReplicaTable,
  type EngineReplicaTableEntry,
  type EngineReplicaTenant,
  type EngineStagingOptions,
  type IdempotencyContext,
  type JobListQuery,
  type OperationResult,
  type ScanQuery,
  type TenantMutationResult,
  type UpdateTableInput,
} from './store/engine.ts';
export {
  WalWriter,
  WalCorruptionError,
  crc32,
  decodeFrames,
  encodeFrame,
  readWalFile,
  type Mutation,
  type WalRecord,
} from './store/wal.ts';
export { createNovaServer, type NovaServer, type NovaServerOptions } from './http/server.ts';
export {
  EXTENSION_AUDIT_QUERY_KEYS,
  EXTENSION_SLOT_IDS,
  EXTENSION_UPGRADE_AUDIT_FILE,
  EXTENSION_UPGRADE_LEASE_FILE,
  EXTENSION_VERSION_PATTERN,
  ExtensionUpgradeSurface,
  parseExtensionAuditLimit,
  parseExtensionReleaseOptions,
  parseExtensionReleaseRefreshBody,
  parseExtensionUpgradeBody,
  parseExtensionUpgradePorts,
  translateExtensionReleaseError,
  translateExtensionUpgradeError,
  type ExtensionLeaseView,
  type ExtensionReleaseApplyResult,
  type ExtensionReleaseEvent,
  type ExtensionReleaseOptions,
  type ExtensionReleaseRefreshBody,
  type ExtensionReleaseSlotOutcome,
  type ExtensionReleaseStatus,
  type ExtensionUpgradeBody,
  type ExtensionUpgradeLoadOptions,
  type ExtensionUpgradePorts,
  type ExtensionUpgradeSurfaceOptions,
} from './http/extension-upgrades.ts';
export {
  DEFAULT_EXTENSION_AUDIT_KEEP_ARCHIVES,
  DEFAULT_EXTENSION_AUDIT_LIMIT,
  DEFAULT_EXTENSION_AUDIT_MAX_BYTES,
  ExtensionUpgradeAuditLog,
  MAX_EXTENSION_AUDIT_KEEP_ARCHIVES,
  MAX_EXTENSION_AUDIT_LIMIT,
  MAX_EXTENSION_AUDIT_MAX_BYTES,
  type ExtensionUpgradeAuditAction,
  type ExtensionUpgradeAuditEntry,
  type ExtensionUpgradeAuditError,
  type ExtensionUpgradeAuditLogOptions,
  type ExtensionUpgradeAuditPage,
  type ExtensionUpgradeAuditRecord,
} from './http/upgrade-audit.ts';
export {
  EXTENSION_UPGRADE_LEASE_SCHEMA,
  ExtensionUpgradeLeaseStore,
  type ExtensionLeaseCheckpoint,
  type ExtensionSlotLease,
  type ExtensionUpgradeLeaseStoreOptions,
} from './http/upgrade-lease.ts';
export { Router, type RouteMatch, type RouteMiss } from './http/router.ts';
export { chainDigest, nodeDurableFileSystem } from '@agentix-e/db-node/audit';
export { createMonotonicClock } from '@agentix-e/db-node/core';
