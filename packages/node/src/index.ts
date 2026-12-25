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
  EXTENSION_SLOT_IDS,
  ExtensionUpgradeSurface,
  parseExtensionUpgradeBody,
  parseExtensionUpgradePorts,
  translateExtensionUpgradeError,
  type ExtensionUpgradeBody,
  type ExtensionUpgradePorts,
} from './http/extension-upgrades.ts';
export { Router, type RouteMatch, type RouteMiss } from './http/router.ts';
export { chainDigest, nodeDurableFileSystem } from '@agentix-e/db-node/audit';
export { createMonotonicClock } from '@agentix-e/db-node/core';
