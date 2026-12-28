/**
 * Extension lifecycle control for a NovaDB single-node server.
 *
 * The upstream `ExtensionLifecycleManager` owns the whole journey one extension
 * version takes: download and unpack through a pluggable downloader, prepare it
 * in standby, activate it for serving, release it on stop or unload, remove it
 * and coordinate a cross-node rollout. What it cannot know is which node this
 * server is, where installed packages live, which npm registries are trusted
 * and how a lifecycle refusal maps onto the NovaDB error catalogue. Those are
 * the settings this module validates and the surface it exposes to the control
 * routes.
 *
 * Slot ids stay the closed set of extension families the node server can
 * advertise, so a typo cannot create lifecycle state for a slot nothing hosts.
 * A configured lifecycle with no registries and no custom downloader is refused
 * before the engine opens rather than at the first install, and every refusal
 * from the manager, the downloader and the loader is translated into a named
 * catalogue error carrying the upstream code as context.
 */
import { randomUUID } from 'node:crypto';
import {
  ExtensionDownloadError,
  ExtensionLifecycleError,
  ExtensionLifecycleManager,
  ExtensionLoadError,
  NpmExtensionDownloader,
  createExtensionContext,
  type ExtensionDownloader,
  type ExtensionFetch,
  type ExtensionLifecycleErrorCode,
  type ExtensionLifecycleEvent,
  type ExtensionLifecycleRollingUpdateResult,
  type ExtensionLifecycleSnapshot,
  type ExtensionRolloutPolicy,
  type ExtensionRolloutVerdict,
  type IExtensionRolloutCoordinator,
  type NpmRegistryAuth,
  type NpmRegistryConfig,
} from '@agentix-e/db-node/extension';
export type {
  ExtensionLifecycleEvent,
  ExtensionLifecycleRollingUpdateResult,
  ExtensionLifecycleSnapshot,
  ExtensionRolloutVerdict,
} from '@agentix-e/db-node/extension';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError, type NovaErrorCode } from '../errors.ts';
import {
  ExtensionApprovalAlarmNotifier,
  ExtensionApprovalLedger,
  ExtensionApprovalReminder,
  ExtensionApprovalSweeper,
  DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS,
  DEFAULT_EXTENSION_APPROVAL_TTL_MS,
  MIN_EXTENSION_APPROVAL_QUORUM,
  extensionApprovalEscalationChain,
  extensionApprovalQuietWindowActive,
  extensionApprovalRequestFromRecord,
  parseExtensionApprovalDecisionBody,
  parseExtensionApprovalSettings,
  parseExtensionGateDecision,
  resolveExtensionApprovalAlarmSnoozeMs,
  resolveExtensionApprovalPolicy,
  type ExtensionApprovalAlarmKind,
  type ExtensionApprovalDecisionBody,
  type ExtensionApprovalMetrics,
  type ExtensionApprovalPolicy,
  type ExtensionApprovalQuietWindow,
  type ExtensionApprovalRecord,
  type ExtensionApprovalSettings,
  type ExtensionApprovalView,
  type ExtensionApprovalSweepResult,
  type ExtensionGateDecision,
  type ExtensionLifecycleAction,
  type ExtensionLifecycleApprovalRequest,
  type ResolvedExtensionApprovalPolicy,
  type ResolvedExtensionApprovalSettings,
} from './extension-approvals.ts';
import {
  ExtensionApprovalAlarmOutbox,
  type ExtensionApprovalAlarmOutboxEntry,
  type ExtensionApprovalAlarmOutboxStats,
} from './extension-alarm-outbox.ts';
import {
  ExtensionApprovalAlarmStream,
  type ExtensionApprovalAlarmFollowMode,
} from './extension-alarm-stream.ts';
import {
  ExtensionApprovalAlarmSequenceLedger,
  type ExtensionApprovalAlarmSequenceSnapshot,
} from './extension-alarm-sequence.ts';
import {
  ExtensionApprovalAlarmReplicator,
  type ExtensionApprovalAlarmReplicationConfig,
  type ExtensionApprovalAlarmReplicatorStatus,
} from './extension-alarm-replication.ts';
import {
  ExtensionApprovalAlarmArchive,
  ExtensionApprovalAlarmMaintainer,
  type ExtensionAlarmArchiveCompression,
  type ExtensionAlarmArchiveEncryption,
  type ExtensionApprovalAlarmArchivePage,
  type ExtensionApprovalAlarmArchiveQuery,
  type ExtensionApprovalAlarmArchiveRehydrationResult,
  type ExtensionApprovalAlarmArchiveSegment,
  type ExtensionApprovalAlarmMaintenanceStatus,
} from './extension-alarm-archive.ts';
import {
  ExtensionApprovalAlarmSubscriberRegistry,
  type ExtensionApprovalAlarmSubscriberLeaseResult,
  type ExtensionApprovalAlarmSubscriberPage,
  type ExtensionApprovalAlarmSubscriberQuotaInput,
  type ExtensionApprovalAlarmSubscriberQuotaStatus,
  type ExtensionApprovalAlarmSubscriberRecord,
  type ExtensionApprovalAlarmSubscriberRemoveResult,
} from './extension-alarm-subscribers.ts';
import { ExtensionReplayDownloader, inspectInstalledExtension } from './lifecycle-replay.ts';
import { ExtensionRolloutLedger } from './extension-rollout-ledger.ts';
import {
  ExtensionLifecycleCheckpointStore,
  MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS,
  type ExtensionLifecycleCheckpointEventType,
  type ExtensionLifecycleEventCheckpoint,
  type ExtensionLifecycleSlotCheckpoint,
} from './lifecycle-checkpoint.ts';
export { EXTENSION_LIFECYCLE_CHECKPOINT_FILE } from './lifecycle-checkpoint.ts';
export {
  EXTENSION_LIFECYCLE_CHECKPOINT_EVENT_TYPES,
  EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA,
  EXTENSION_LIFECYCLE_CHECKPOINT_STATES,
  ExtensionLifecycleCheckpointStore,
  MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS,
  MIN_EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA,
  type ExtensionLifecycleCheckpoint,
  type ExtensionLifecycleCheckpointDraft,
  type ExtensionLifecycleCheckpointEventType,
  type ExtensionLifecycleCheckpointState,
  type ExtensionLifecycleCheckpointStoreOptions,
  type ExtensionLifecycleEventCheckpoint,
  type ExtensionLifecycleSlotCheckpoint,
} from './lifecycle-checkpoint.ts';
export type {
  ExtensionApprovalAlarmActivity,
  ExtensionApprovalAlarmActivityKind,
  ExtensionApprovalAlarmActorCount,
  ExtensionApprovalAlarmAck,
  ExtensionApprovalAlarmAckBody,
  ExtensionApprovalAlarmKind,
  ExtensionApprovalAlarmMetrics,
  ExtensionApprovalAlarmNotifierOptions,
  ExtensionApprovalAlarmSnooze,
  ExtensionApprovalAlarmSnoozeBody,
  ExtensionApprovalAlarmSettings,
  ExtensionApprovalDecisionBody,
  ExtensionApprovalQuietWindow,
  ExtensionApprovalMetrics,
  ExtensionApprovalPolicy,
  ExtensionApprovalPolicyContext,
  ExtensionApprovalRecord,
  ExtensionApprovalView,
  ExtensionApprovalReminderSettings,
  ExtensionApprovalRole,
  ExtensionApprovalRoute,
  ExtensionApprovalRouteCondition,
  ExtensionApprovalSettings,
  ExtensionApprovalSignature,
  ExtensionApprovalState,
  ExtensionApprovalSweepResult,
  ExtensionApprovalTemplate,
  ExtensionGateDecision,
  ExtensionLifecycleAction,
  ExtensionLifecycleApprovalAlarm,
  ExtensionLifecycleApprovalEscalation,
  ExtensionLifecycleApprovalReminder,
  ExtensionLifecycleApprovalRequest,
  ExtensionLifecycleGate,
  ResolvedExtensionApprovalAlarm,
  ResolvedExtensionApprovalPolicy,
  ResolvedExtensionApprovalReminder,
  ResolvedExtensionApprovalSettings,
  ResolvedExtensionApprovalTemplate,
} from './extension-approvals.ts';
export {
  EXTENSION_APPROVAL_FILE,
  EXTENSION_LIFECYCLE_ACTIONS,
  resolveExtensionApprovalAlarmSnoozeMs,
  resolveExtensionApprovalPolicy,
} from './extension-approvals.ts';
import type {
  ExtensionApprovalAlarmActivity,
  ExtensionApprovalAlarmActivityPage,
  ExtensionApprovalAlarmActivityPageQuery,
  ExtensionApprovalAlarmMetrics,
} from './extension-approvals.ts';
import { EXTENSION_SLOT_IDS, EXTENSION_VERSION_PATTERN } from './extension-upgrades.ts';

/** The host identity handed to every lifecycle hook. */
export const EXTENSION_HOST_IDENTITY: Readonly<{ name: string; version: string }> = Object.freeze({
  name: 'novadb',
  version: '0.1.0',
});

/** Directory inside `dataDir` holding unpacked extension versions. */
export const EXTENSION_LIFECYCLE_ROOT_DIRECTORY = 'extensions';

/** Events returned by `GET /control/extensions/lifecycle/events` when `limit` is absent. */
export const DEFAULT_EXTENSION_LIFECYCLE_EVENT_LIMIT = 100;

/** Largest `limit` the lifecycle event read accepts. */
export const MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT = 500;

/** Closed query-parameter set accepted by the lifecycle event read. */
export const EXTENSION_LIFECYCLE_QUERY_KEYS: ReadonlySet<string> = new Set(['limit']);

const SETTINGS_KEYS = new Set([
  'nodeId',
  'rootDirectory',
  'registries',
  'defaultRegistry',
  'maxTarballBytes',
  'fetch',
  'downloader',
  'coordinator',
  'approvals',
]);
const REGISTRY_KEYS = new Set(['name', 'scope', 'url', 'auth']);
const BEARER_AUTH_KEYS = new Set(['type', 'token']);
const BASIC_AUTH_KEYS = new Set(['type', 'username', 'password']);
const INSTALL_KEYS = new Set(['version', 'packageName', 'registry', 'entry']);
const VERSION_KEYS = new Set(['version']);
const RESTART_KEYS = new Set(['version']);
/** Policy used when a surface has no approval gate configured. */
const UNCONFIGURED_APPROVAL_POLICY: ResolvedExtensionApprovalPolicy = Object.freeze({
  requiredApprovals: MIN_EXTENSION_APPROVAL_QUORUM,
  ttlMs: DEFAULT_EXTENSION_APPROVAL_TTL_MS,
  forbidSelfApproval: false,
});
const ROLLING_UPDATE_KEYS = new Set(['version', 'nodes', 'policy', 'packageName', 'registry', 'entry']);
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const MAX_NAME_LENGTH = 214;
const MAX_REGISTRY_LENGTH = 2048;
const MAX_ENTRY_LENGTH = 512;
const MAX_NODE_COUNT = 256;
const MAX_TARBALL_BYTES = 1024 * 1024 * 1024;

/** Host settings that make extension lifecycle control real. */
export interface ExtensionLifecycleSettings {
  /** This node's identity in rollout confirmations; defaults to `node`. */
  readonly nodeId?: string;
  /** Directory unpacked versions live in; defaults to `<dataDir>/extensions`. */
  readonly rootDirectory?: string;
  /** npm registries the default downloader may read; required unless `downloader` is given. */
  readonly registries?: readonly NpmRegistryConfig[];
  /** Registry name or URL the default downloader uses when no scope matches. */
  readonly defaultRegistry?: string;
  /** Largest tarball the default downloader accepts, in bytes. */
  readonly maxTarballBytes?: number;
  /** Fetch implementation used by the default downloader. */
  readonly fetch?: ExtensionFetch;
  /** Custom downloader replacing the default npm registry client. */
  readonly downloader?: ExtensionDownloader;
  /** Custom rollout confirmation ledger replacing the in-process one. */
  readonly coordinator?: IExtensionRolloutCoordinator;
  /** Optional approval gate checked before lifecycle actions. */
  readonly approvals?: ExtensionApprovalSettings;
}

/** Settings after parsing, with `nodeId` and `rootDirectory` materialised. */
export interface ResolvedExtensionLifecycleSettings extends ExtensionLifecycleSettings {
  readonly nodeId: string;
  readonly rootDirectory: string;
  readonly approvals?: ResolvedExtensionApprovalSettings;
}

/** An action that waited for approval instead of running immediately. */
export interface ExtensionLifecyclePendingOutcome {
  readonly status: 'pending';
  readonly approval: ExtensionApprovalView;
}

/** Result of a gated lifecycle action: either the manager outcome or a pending approval. */
export type ExtensionLifecycleOutcome<T> =
  | { readonly status: 'completed'; readonly value: T }
  | ExtensionLifecyclePendingOutcome;

/** Outcome of approving a pending request: the decided record and what the action returned. */
export type ExtensionApprovalResolution =
  | {
      readonly approval: ExtensionApprovalView;
      readonly snapshot: ExtensionLifecycleSnapshot;
    }
  | {
      readonly approval: ExtensionApprovalView;
      readonly rollout: ExtensionLifecycleRollingUpdateResult;
    }
  | {
      /** Quorum is not met yet; the action did not run and more approvals are required. */
      readonly approval: ExtensionApprovalView;
    };

/** Parsed `POST /control/extensions/lifecycle/:slotId/install` body. */
export interface ExtensionLifecycleInstallBody {
  readonly version: string;
  readonly packageName?: string;
  readonly registry?: string;
  readonly entry?: string;
}

/** Parsed single-version lifecycle request body. */
export interface ExtensionLifecycleVersionBody {
  readonly version: string;
}

/** Parsed `POST /control/extensions/lifecycle/:slotId/restart` body. */
export interface ExtensionLifecycleRestartBody {
  readonly version?: string;
}

/** Parsed `POST /control/extensions/lifecycle/:slotId/rolling-update` body. */
export interface ExtensionLifecycleRollingUpdateBody {
  readonly version: string;
  readonly nodes: readonly string[];
  readonly policy?: ExtensionRolloutPolicy;
  readonly packageName?: string;
  readonly registry?: string;
  readonly entry?: string;
}

/**
 * Lifecycle status of one extension slot. `restored` is true when the snapshot
 * came from the checkpoint instead of this process, so callers can tell a
 * last-known state apart from live state.
 */
export interface ExtensionLifecycleSlotStatus extends ExtensionLifecycleSnapshot {
  readonly restored: boolean;
}

/** Current lifecycle state of this node. */
export interface ExtensionLifecycleStatus {
  readonly nodeId: string;
  readonly slots: readonly ExtensionLifecycleSlotStatus[];
  readonly rollouts: readonly ExtensionRolloutVerdict[];
}

const LIFECYCLE_ERROR_CODES: Readonly<Record<ExtensionLifecycleErrorCode, NovaErrorCode>> = {
  E_LIFECYCLE_UNKNOWN_SLOT: 'E_EXTENSION_LIFECYCLE_UNKNOWN_SLOT',
  E_LIFECYCLE_UNKNOWN_VERSION: 'E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION',
  E_LIFECYCLE_STATE: 'E_EXTENSION_LIFECYCLE_STATE',
  E_LIFECYCLE_IN_PROGRESS: 'E_EXTENSION_LIFECYCLE_IN_PROGRESS',
  E_LIFECYCLE_HOOK_FAILED: 'E_EXTENSION_LIFECYCLE_HOOK_FAILED',
  E_LIFECYCLE_ROLLOUT_FAILED: 'E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED',
};

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function expectClosedObject(
  value: unknown,
  allowed: ReadonlySet<string>,
  path: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) throw invalid(`${path} must be a JSON object`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalid(`${path}.${key} is not a supported field`);
  }
  return value;
}

function parseRegistryAuth(value: unknown, path: string): NpmRegistryAuth {
  if (!isPlainObject(value)) throw new ConfigError(path, 'must be an object');
  const type = value['type'];
  if (type === 'bearer') {
    for (const key of Object.keys(value)) {
      if (!BEARER_AUTH_KEYS.has(key)) throw new ConfigError(`${path}.${key}`, 'is not a supported field');
    }
    const token = value['token'];
    if (typeof token !== 'string' || token.length === 0) {
      throw new ConfigError(`${path}.token`, 'must be a non-empty string');
    }
    return { type: 'bearer', token };
  }
  if (type === 'basic') {
    for (const key of Object.keys(value)) {
      if (!BASIC_AUTH_KEYS.has(key)) throw new ConfigError(`${path}.${key}`, 'is not a supported field');
    }
    const username = value['username'];
    const password = value['password'];
    if (typeof username !== 'string' || username.length === 0) {
      throw new ConfigError(`${path}.username`, 'must be a non-empty string');
    }
    if (typeof password !== 'string' || password.length === 0) {
      throw new ConfigError(`${path}.password`, 'must be a non-empty string');
    }
    return { type: 'basic', username, password };
  }
  throw new ConfigError(`${path}.type`, "must be 'bearer' or 'basic'");
}

function parseRegistry(value: unknown, index: number): NpmRegistryConfig {
  const path = `extensionLifecycle.registries[${index}]`;
  if (!isPlainObject(value)) throw new ConfigError(path, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!REGISTRY_KEYS.has(key)) throw new ConfigError(`${path}.${key}`, 'is not a supported field');
  }
  const url = value['url'];
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_REGISTRY_LENGTH) {
    throw new ConfigError(`${path}.url`, 'must be a non-empty registry URL');
  }
  let name: string | undefined;
  if (value['name'] !== undefined) {
    name = value['name'] as string;
    if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME_LENGTH) {
      throw new ConfigError(`${path}.name`, `must be a non-empty string of at most ${MAX_NAME_LENGTH} characters`);
    }
  }
  let scope: string | undefined;
  if (value['scope'] !== undefined) {
    scope = value['scope'] as string;
    if (typeof scope !== 'string' || scope.length === 0 || scope.length > MAX_NAME_LENGTH) {
      throw new ConfigError(`${path}.scope`, `must be a non-empty string of at most ${MAX_NAME_LENGTH} characters`);
    }
  }
  const auth = value['auth'] === undefined ? undefined : parseRegistryAuth(value['auth'], `${path}.auth`);
  return {
    url,
    ...(name === undefined ? {} : { name }),
    ...(scope === undefined ? {} : { scope }),
    ...(auth === undefined ? {} : { auth }),
  };
}

function parseCoordinator(value: unknown): IExtensionRolloutCoordinator {
  if (!isPlainObject(value)) {
    throw new ConfigError('extensionLifecycle.coordinator', 'must be an object');
  }
  const methods = ['open', 'report', 'verdict', 'promote', 'fail', 'close', 'list'] as const;
  for (const method of methods) {
    if (typeof value[method] !== 'function') {
      throw new ConfigError(`extensionLifecycle.coordinator.${method}`, 'must be a function');
    }
  }
  return value as unknown as IExtensionRolloutCoordinator;
}

function parseDownloader(value: unknown): ExtensionDownloader {
  if (!isPlainObject(value)) {
    throw new ConfigError('extensionLifecycle.downloader', 'must be an object');
  }
  if (typeof value['download'] !== 'function') {
    throw new ConfigError('extensionLifecycle.downloader.download', 'must be a function');
  }
  if (value['remove'] !== undefined && typeof value['remove'] !== 'function') {
    throw new ConfigError('extensionLifecycle.downloader.remove', 'must be a function');
  }
  return value as unknown as ExtensionDownloader;
}

/**
 * Validate and freeze the server-level `extensionLifecycle` settings.
 *
 * `nodeId` and `rootDirectory` are materialised with their defaults so callers
 * never branch on absence; a deployment with neither registries nor a custom
 * downloader is refused here because the default downloader has nowhere to
 * fetch from.
 */
export function parseExtensionLifecycleSettings(
  value: unknown,
  defaultRootDirectory: string,
): ResolvedExtensionLifecycleSettings {
  if (!isPlainObject(value)) throw new ConfigError('extensionLifecycle', 'must be an object');
  for (const key of Object.keys(value)) {
    if (!SETTINGS_KEYS.has(key)) {
      throw new ConfigError(`extensionLifecycle.${key}`, 'is not a supported field');
    }
  }
  const nodeIdValue = value['nodeId'];
  let nodeId = 'node';
  if (nodeIdValue !== undefined) {
    if (typeof nodeIdValue !== 'string' || nodeIdValue.length === 0 || nodeIdValue.length > MAX_NAME_LENGTH) {
      throw new ConfigError('extensionLifecycle.nodeId', `must be a non-empty string of at most ${MAX_NAME_LENGTH} characters`);
    }
    nodeId = nodeIdValue;
  }
  const rootValue = value['rootDirectory'];
  let rootDirectory = defaultRootDirectory;
  if (rootValue !== undefined) {
    if (typeof rootValue !== 'string' || rootValue.length === 0 || rootValue.includes('\0')) {
      throw new ConfigError('extensionLifecycle.rootDirectory', 'must be a non-empty path without NUL bytes');
    }
    rootDirectory = rootValue;
  }
  let fetchImpl: ExtensionFetch | undefined;
  if (value['fetch'] !== undefined) {
    if (typeof value['fetch'] !== 'function') {
      throw new ConfigError('extensionLifecycle.fetch', 'must be a function');
    }
    fetchImpl = value['fetch'] as ExtensionFetch;
  }
  const downloader = value['downloader'] === undefined ? undefined : parseDownloader(value['downloader']);
  let registries: readonly NpmRegistryConfig[] | undefined;
  if (value['registries'] !== undefined) {
    const raw = value['registries'];
    if (!Array.isArray(raw)) throw new ConfigError('extensionLifecycle.registries', 'must be an array');
    registries = Object.freeze(raw.map((entry, index) => parseRegistry(entry, index)));
  }
  if (downloader === undefined && (registries === undefined || registries.length === 0)) {
    throw new ConfigError('extensionLifecycle.registries', 'must be a non-empty array unless a downloader is supplied');
  }
  let defaultRegistry: string | undefined;
  if (value['defaultRegistry'] !== undefined) {
    const raw = value['defaultRegistry'];
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_REGISTRY_LENGTH) {
      throw new ConfigError('extensionLifecycle.defaultRegistry', 'must be a non-empty string');
    }
    if (downloader !== undefined) {
      throw new ConfigError('extensionLifecycle.defaultRegistry', 'is only valid with the default downloader');
    }
    const known = (registries as readonly NpmRegistryConfig[]).some(
      (registry) => registry.name === raw || registry.url === raw,
    );
    if (!known) {
      throw new ConfigError('extensionLifecycle.defaultRegistry', 'must name a configured registry');
    }
    defaultRegistry = raw;
  }
  let maxTarballBytes: number | undefined;
  if (value['maxTarballBytes'] !== undefined) {
    const raw = value['maxTarballBytes'];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_TARBALL_BYTES) {
      throw new ConfigError('extensionLifecycle.maxTarballBytes', `must be an integer in [1, ${MAX_TARBALL_BYTES}]`);
    }
    if (downloader !== undefined) {
      throw new ConfigError('extensionLifecycle.maxTarballBytes', 'is only valid with the default downloader');
    }
    maxTarballBytes = raw;
  }
  const coordinator = value['coordinator'] === undefined ? undefined : parseCoordinator(value['coordinator']);
  const approvals =
    value['approvals'] === undefined
      ? undefined
      : parseExtensionApprovalSettings(value['approvals']);
  return Object.freeze({
    nodeId,
    rootDirectory,
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
    ...(downloader === undefined ? {} : { downloader }),
    ...(registries === undefined ? {} : { registries }),
    ...(defaultRegistry === undefined ? {} : { defaultRegistry }),
    ...(maxTarballBytes === undefined ? {} : { maxTarballBytes }),
    ...(coordinator === undefined ? {} : { coordinator }),
    ...(approvals === undefined ? {} : { approvals }),
  });
}

function parseOptionalPackageName(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_NAME_LENGTH ||
    !PACKAGE_NAME_PATTERN.test(value)
  ) {
    invalid(`${path} must be an npm package name`);
  }
  return value;
}

function parseOptionalRegistry(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REGISTRY_LENGTH) {
    invalid(`${path} must be a non-empty registry name or URL`);
  }
  return value;
}

function parseOptionalEntry(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_ENTRY_LENGTH ||
    value.includes('\0') ||
    value.startsWith('/') ||
    value.startsWith('\\')
  ) {
    invalid(`${path} must be a relative entry path`);
  }
  return value;
}

function parseVersionField(body: Record<string, unknown>, path: string): string {
  const version = body['version'];
  if (typeof version !== 'string' || !EXTENSION_VERSION_PATTERN.test(version)) {
    invalid(`${path}.version must match [A-Za-z0-9][A-Za-z0-9._+-]{0,63}`);
  }
  return version;
}

/** Validate an install request body against the closed request shape. */
export function parseExtensionLifecycleInstallBody(body: unknown): ExtensionLifecycleInstallBody {
  const record = expectClosedObject(body, INSTALL_KEYS, 'body');
  const version = parseVersionField(record, 'body');
  const packageName = parseOptionalPackageName(record['packageName'], 'body.packageName');
  const registry = parseOptionalRegistry(record['registry'], 'body.registry');
  const entry = parseOptionalEntry(record['entry'], 'body.entry');
  return {
    version,
    ...(packageName === undefined ? {} : { packageName }),
    ...(registry === undefined ? {} : { registry }),
    ...(entry === undefined ? {} : { entry }),
  };
}

/** Validate a request body that names exactly one installed version. */
export function parseExtensionLifecycleVersionBody(body: unknown): ExtensionLifecycleVersionBody {
  const record = expectClosedObject(body, VERSION_KEYS, 'body');
  return { version: parseVersionField(record, 'body') };
}

/** Validate a restart request body; an absent body restarts the current version. */
export function parseExtensionLifecycleRestartBody(body: unknown): ExtensionLifecycleRestartBody {
  if (body === undefined) return {};
  const record = expectClosedObject(body, RESTART_KEYS, 'body');
  const raw = record['version'];
  if (raw === undefined) return {};
  if (typeof raw !== 'string' || !EXTENSION_VERSION_PATTERN.test(raw)) {
    invalid('body.version must match [A-Za-z0-9][A-Za-z0-9._+-]{0,63}');
  }
  return { version: raw };
}

/** Validate a rolling-update request body against the closed request shape. */
export function parseExtensionLifecycleRollingUpdateBody(
  body: unknown,
): ExtensionLifecycleRollingUpdateBody {
  const record = expectClosedObject(body, ROLLING_UPDATE_KEYS, 'body');
  const version = parseVersionField(record, 'body');
  const nodesValue = record['nodes'];
  if (
    !Array.isArray(nodesValue) ||
    nodesValue.length === 0 ||
    nodesValue.length > MAX_NODE_COUNT
  ) {
    invalid(`body.nodes must be an array of 1 to ${MAX_NODE_COUNT} node ids`);
  }
  const nodes: string[] = [];
  const seen = new Set<string>();
  for (const node of nodesValue) {
    if (typeof node !== 'string' || node.length === 0 || node.length > MAX_NAME_LENGTH) {
      invalid(`body.nodes entries must be non-empty strings of at most ${MAX_NAME_LENGTH} characters`);
    }
    if (seen.has(node)) invalid('body.nodes entries must be unique');
    seen.add(node);
    nodes.push(node);
  }
  const policyValue = record['policy'];
  let policy: ExtensionRolloutPolicy | undefined;
  if (policyValue !== undefined) {
    if (policyValue !== 'all' && policyValue !== 'quorum') {
      invalid("body.policy must be 'all' or 'quorum'");
    }
    policy = policyValue;
  }
  const packageName = parseOptionalPackageName(record['packageName'], 'body.packageName');
  const registry = parseOptionalRegistry(record['registry'], 'body.registry');
  const entry = parseOptionalEntry(record['entry'], 'body.entry');
  return {
    version,
    nodes,
    ...(policy === undefined ? {} : { policy }),
    ...(packageName === undefined ? {} : { packageName }),
    ...(registry === undefined ? {} : { registry }),
    ...(entry === undefined ? {} : { entry }),
  };
}

/** Parse the `limit` query parameter of the lifecycle event read. */
export function parseExtensionLifecycleEventLimit(url: URL): number {
  const raw = url.searchParams.get('limit');
  if (raw === null) return DEFAULT_EXTENSION_LIFECYCLE_EVENT_LIMIT;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT}]`,
    );
  }
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT}]`,
    );
  }
  return limit;
}

/**
 * Normalise a refusal from the lifecycle manager, the downloader or the module
 * loader into the catalogue. Anything else is passed through unchanged so an
 * unexpected failure is never disguised as a lifecycle refusal.
 */
export function translateExtensionLifecycleError(error: unknown): unknown {
  if (error instanceof ExtensionLifecycleError) {
    const code = LIFECYCLE_ERROR_CODES[error.code];
    return new NovaError(code, error.message, {
      slotId: error.slotId,
      lifecycleError: error.code,
      ...(error.version === undefined ? {} : { version: error.version }),
      ...(error.phase === undefined ? {} : { phase: error.phase }),
      ...(error.hook === undefined ? {} : { hook: error.hook }),
    });
  }
  if (error instanceof ExtensionLoadError) {
    return new NovaError('E_EXTENSION_LOAD_FAILED', error.message, {
      extension: error.extension,
      loadError: error.code,
    });
  }
  if (error instanceof ExtensionDownloadError) {
    return new NovaError('E_EXTENSION_DOWNLOAD_FAILED', error.message, {
      downloadError: error.code,
    });
  }
  return error;
}

/** Lifecycle actions a checkpoint replay may perform for one slot. */
export const EXTENSION_LIFECYCLE_REPLAY_ACTIONS = Object.freeze([
  'install',
  'load',
  'start',
] as const);

/** One replay step attempted while rehydrating a checkpointed slot. */
export type ExtensionLifecycleReplayAction =
  (typeof EXTENSION_LIFECYCLE_REPLAY_ACTIONS)[number];

/** Why one replayed version could not be restored into the live manager. */
export interface ExtensionLifecycleReplayFailure {
  readonly slotId: string;
  readonly version: string;
  readonly action: ExtensionLifecycleReplayAction;
  readonly message: string;
}

/** Result of replaying checkpointed slots into the live lifecycle manager. */
export interface ExtensionLifecycleReplayReport {
  /** Slot ids whose installed versions and state were replayed completely. */
  readonly replayed: readonly string[];
  /** Slot ids that stayed on their restored snapshot because a step failed. */
  readonly failed: readonly string[];
  readonly failures: readonly ExtensionLifecycleReplayFailure[];
}

/**
 * Host wiring for the lifecycle surface; `approvalFile` and `rolloutFile`
 * make approvals and rollout confirmations durable across restarts, while
 * `lifecycleFile` persists slot snapshots and the event trail.
 */
export interface ExtensionApprovalAlarmFederationStatus {
  /** Shared sequence ledger state, or `null` when sequences are local. */
  readonly sequenceLedger:
    | (ExtensionApprovalAlarmSequenceSnapshot & { readonly file: string })
    | null;
  /** Cross-node replicator state, or `null` when replication is disabled. */
  readonly replicator: ExtensionApprovalAlarmReplicatorStatus | null;
  /** Journal follow state of the local alarm stream. */
  readonly stream: {
    /** Journal file followed, or `null` when the stream is memory only. */
    readonly journalFile: string | null;
    /** Configured follow mode, `'poll'` or `'watch'`. */
    readonly followMode: ExtensionApprovalAlarmFollowMode;
    /** Whether an `fs.watch` watcher is active on the journal directory. */
    readonly watching: boolean;
    /** Why watching could not start or stopped, or `null` when healthy. */
    readonly watchError: string | null;
    /** Consecutive watcher restart attempts since the watcher was last healthy. */
    readonly watchRetries: number;
    /** Whether polling currently covers journal following while the watcher is unavailable. */
    readonly fallbackPolling: boolean;
  };
}

/** Observed alarm archive and background maintenance state for one surface. */
export interface ExtensionApprovalAlarmArchiveStatus {
  /** Archive directory, or `null` when no alarm archive is configured. */
  readonly directory: string | null;
  /** Configured archive retention in milliseconds, or `null` when age is unbounded. */
  readonly retentionMs: number | null;
  /** Segment encoding new segments are written with, or `null` without an archive. */
  readonly compression: ExtensionAlarmArchiveCompression | null;
  /** Segment protection new segments are written with, or `null` without an archive. */
  readonly encryption: ExtensionAlarmArchiveEncryption | null;
  /** Archive segments ordered by first sequence number. */
  readonly segments: readonly ExtensionApprovalAlarmArchiveSegment[];
  /** Total archived events across every readable segment. */
  readonly events: number;
  /** Total archive bytes on disk across every readable segment. */
  readonly bytes: number;
  /** Background maintenance state, or `null` when no alarm archive is configured. */
  readonly maintenance: ExtensionApprovalAlarmMaintenanceStatus | null;
}

export interface ExtensionLifecycleSurfaceOptions {
  /** File that persists and shares the approval ledger across processes; omitted keeps it in memory. */
  readonly approvalFile?: string;
  /**
   * Interval for background sweeps that durably settle expired approvals,
   * in milliseconds; omitted starts no sweeper.
   */
  readonly approvalSweepIntervalMs?: number;
  /**
   * File that persists the approval alarm outbox across restarts and shares
   * queued alarm deliveries between processes; omitted keeps the notifier in
   * direct delivery mode without a durable queue.
   */
  readonly approvalAlarmOutboxFile?: string;
  /**
   * JSON Lines journal that persists the alarm replay window across restarts;
   * omitted keeps the alarm stream in memory only.
   */
  readonly approvalAlarmJournalFile?: string;
  /**
   * Oldest age, in milliseconds, an alarm event stays retained in the stream
   * window and its journal; omitted keeps events until the window evicts them.
   */
  readonly approvalAlarmRetentionMs?: number;
  /**
   * Poll interval, in milliseconds, for following alarm events other
   * processes appended to the journal; omitted disables background following
   * and requires `approvalAlarmJournalFile` when set.
   */
  readonly approvalAlarmFollowIntervalMs?: number;
  /**
   * How background following observes the journal: `'poll'` reads on the poll
   * interval, `'watch'` watches the journal directory with `fs.watch`; omitted
   * keeps `'poll'`. `'watch'` requires `approvalAlarmJournalFile`.
   */
  readonly approvalAlarmFollowMode?: ExtensionApprovalAlarmFollowMode;
  /**
   * Debounce window, in milliseconds, coalescing journal watch events into one
   * sync; omitted uses 10 and requires `approvalAlarmFollowMode: 'watch'`.
   */
  readonly approvalAlarmWatchDebounceMs?: number;
  /**
   * Delay before retrying a failed journal watcher while polling covers
   * following; omitted uses 1000 and requires `approvalAlarmFollowMode: 'watch'`.
   */
  readonly approvalAlarmWatchRetryMs?: number;
  /**
   * JSON sequence ledger shared by every node that appends to the alarm
   * journal; when set, published alarms take globally unique sequences from
   * the ledger instead of a local counter and are tagged with the node id.
   */
  readonly approvalAlarmSequenceLedgerFile?: string;
  /**
   * Cross-node alarm replication: remote alarm streams pulled into this
   * surface; omitted disables replication.
   */
  readonly approvalAlarmReplication?: ExtensionApprovalAlarmReplicationConfig;
  /**
   * Directory holding immutable archive segments of alarm events that left
   * the active journal; omitted disables tiered archival and maintenance.
   */
  readonly approvalAlarmArchiveDirectory?: string;
  /**
   * Oldest age, in milliseconds, an archived alarm segment stays on disk
   * before maintenance removes it; omitted keeps segments until removed by hand.
   */
  readonly approvalAlarmArchiveRetentionMs?: number;
  /**
   * Segment encoding new archive segments are written with: `'none'` writes
   * `.jsonl` and `'gzip'` writes `.jsonl.gz`; omitted keeps `'none'`. Reads
   * accept both encodings in one directory. Requires an archive directory.
   */
  readonly approvalAlarmArchiveCompression?: ExtensionAlarmArchiveCompression;
  /**
   * Gzip level (1..9) used when `approvalAlarmArchiveCompression` is
   * `'gzip'`; omitted uses 6. Requires an archive directory.
   */
  readonly approvalAlarmArchiveCompressionLevel?: number;
  /**
   * AES-256-GCM key protecting new archive segments at rest, as a 32-byte
   * `Uint8Array` or 64 hexadecimal characters; omitted writes plain segments.
   * Requires an archive directory.
   */
  readonly approvalAlarmArchiveEncryptionKey?: Uint8Array | string;
  /**
   * Interval, in milliseconds, between background archive maintenance runs
   * (archive reclaimed events, prune the journal, drop expired segments);
   * omitted runs maintenance only on demand. Requires an archive directory.
   */
  readonly approvalAlarmMaintenanceIntervalMs?: number;
  /**
   * Symmetric jitter ratio in [0, 1] applied to every maintenance delay;
   * omitted uses 0.2. Requires an archive directory.
   */
  readonly approvalAlarmMaintenanceJitterRatio?: number;
  /**
   * Ceiling in milliseconds for exponential backoff after failed maintenance
   * runs; omitted uses 300000. Requires an archive directory.
   */
  readonly approvalAlarmMaintenanceBackoffMaxMs?: number;
  /**
   * File persisting named alarm subscriber cursors, tenant quota overrides
   * and quota windows across restarts and processes; omitted keeps the
   * subscriber registry in memory only.
   */
  readonly approvalAlarmSubscriberFile?: string;
  /** Default per-tenant subscriber limits before any per-tenant override. */
  readonly approvalAlarmSubscriberQuota?: ExtensionApprovalAlarmSubscriberQuotaInput;
  /**
   * Visibility timeout, in milliseconds, for subscriber read pages. When set,
   * delivered events stay hidden until acknowledged, redeliver after this
   * wait lapses and are abandoned when a lease is taken over or released.
   */
  readonly approvalAlarmSubscriberAckWaitMs?: number;
  /**
   * File that persists rollout confirmations across restarts and shares them
   * between processes; omitted keeps the upstream in-process coordinator.
   * A custom `coordinator` in the settings always takes precedence.
   */
  readonly rolloutFile?: string;
  /**
   * File that persists slot snapshots and the lifecycle event trail across
   * restarts; omitted keeps both in memory. A slot restored from this file
   * answers `restored: true` until this process mutates it.
   */
  readonly lifecycleFile?: string;
  /**
   * Age in milliseconds after which checkpointed and live lifecycle events
   * are dropped from reads and writes; omitted keeps every event. Must be a
   * positive safe integer.
   */
  readonly lifecycleEventTtlMs?: number;
}

function toCheckpointEvent(event: ExtensionLifecycleEvent): ExtensionLifecycleEventCheckpoint {
  return {
    type: event.type as ExtensionLifecycleCheckpointEventType,
    timestamp: event.timestamp,
    slotId: event.slotId,
    nodeId: event.nodeId,
    version: event.version,
    details: { ...event.details },
  };
}

function toSlotCheckpoint(
  snapshot: ExtensionLifecycleSnapshot,
  updatedAt: number,
): ExtensionLifecycleSlotCheckpoint {
  return {
    slotId: snapshot.slotId,
    state: snapshot.state,
    ...(snapshot.version === undefined ? {} : { version: snapshot.version }),
    ...(snapshot.activeVersion === undefined ? {} : { activeVersion: snapshot.activeVersion }),
    ...(snapshot.standbyVersion === undefined ? {} : { standbyVersion: snapshot.standbyVersion }),
    installedVersions: [...snapshot.installedVersions],
    updatedAt,
  };
}

/**
 * One extension-lifecycle control surface over the upstream manager.
 *
 * Slot ids are checked against the closed extension set before any manager
 * call, request bodies are validated before the state machine moves, and every
 * refusal is translated into a named catalogue error.
 */
export class ExtensionLifecycleSurface {
  readonly #nodeId: string;
  readonly #manager: ExtensionLifecycleManager;
  readonly #approvals: ResolvedExtensionApprovalSettings | null;
  readonly #approvalLedger: ExtensionApprovalLedger;
  readonly #approvalSweeper: ExtensionApprovalSweeper | null;
  readonly #approvalReminder: ExtensionApprovalReminder | null;
  readonly #approvalAlarm: ExtensionApprovalAlarmNotifier | null;
  readonly #approvalAlarmOutbox: ExtensionApprovalAlarmOutbox | null;
  readonly #approvalAlarmStream: ExtensionApprovalAlarmStream;
  readonly #approvalAlarmSequence: ExtensionApprovalAlarmSequenceLedger | null;
  readonly #approvalAlarmReplicator: ExtensionApprovalAlarmReplicator | null;
  readonly #approvalAlarmArchiveState: {
    readonly archive: ExtensionApprovalAlarmArchive;
    readonly maintainer: ExtensionApprovalAlarmMaintainer;
  } | null;
  readonly #approvalAlarmSubscribers: ExtensionApprovalAlarmSubscriberRegistry;
  readonly #checkpoint: ExtensionLifecycleCheckpointStore | null;
  readonly #rootDirectory: string;
  readonly #replayDownloader: ExtensionReplayDownloader;
  readonly #eventTtlMs: number | null;
  #checkpointSlots = new Map<string, ExtensionLifecycleSlotCheckpoint>();
  #checkpointEvents: ExtensionLifecycleEventCheckpoint[] = [];
  #flushedEvents = 0;
  #replayPromise: Promise<ExtensionLifecycleReplayReport> | null = null;
  #replayReport: ExtensionLifecycleReplayReport | null = null;

  constructor(
    settings: ExtensionLifecycleSettings,
    defaultRootDirectory: string,
    options: ExtensionLifecycleSurfaceOptions = {},
  ) {
    if (
      options.lifecycleEventTtlMs !== undefined &&
      (!Number.isSafeInteger(options.lifecycleEventTtlMs) || options.lifecycleEventTtlMs <= 0)
    ) {
      throw new ConfigError('extensionLifecycleEventTtlMs', 'must be a positive safe integer');
    }
    this.#checkpoint =
      options.lifecycleFile === undefined
        ? null
        : new ExtensionLifecycleCheckpointStore({ file: options.lifecycleFile });
    this.#eventTtlMs = options.lifecycleEventTtlMs ?? null;
    const parsed = parseExtensionLifecycleSettings(settings, defaultRootDirectory);
    this.#approvalLedger = new ExtensionApprovalLedger({
      ...(parsed.approvals === undefined ? {} : { ttlMs: parsed.approvals.ttlMs }),
      ...(options.approvalFile === undefined ? {} : { file: options.approvalFile }),
    });
    this.#approvalAlarmSequence =
      options.approvalAlarmSequenceLedgerFile === undefined
        ? null
        : new ExtensionApprovalAlarmSequenceLedger({ file: options.approvalAlarmSequenceLedgerFile });
    this.#approvalAlarmStream = new ExtensionApprovalAlarmStream({
      ...(options.approvalAlarmJournalFile === undefined
        ? {}
        : { journalFile: options.approvalAlarmJournalFile }),
      ...(options.approvalAlarmRetentionMs === undefined
        ? {}
        : { retentionMs: options.approvalAlarmRetentionMs }),
      ...(options.approvalAlarmFollowIntervalMs === undefined
        ? {}
        : { followIntervalMs: options.approvalAlarmFollowIntervalMs }),
      ...(options.approvalAlarmFollowMode === undefined
        ? {}
        : { followMode: options.approvalAlarmFollowMode }),
      ...(options.approvalAlarmWatchDebounceMs === undefined
        ? {}
        : { watchDebounceMs: options.approvalAlarmWatchDebounceMs }),
      ...(options.approvalAlarmWatchRetryMs === undefined
        ? {}
        : { watchRetryMs: options.approvalAlarmWatchRetryMs }),
      ...(this.#approvalAlarmSequence === null
        ? {}
        : {
            origin: parsed.nodeId,
            sequenceAllocator: this.#approvalAlarmSequence,
          }),
    });
    this.#approvalAlarmReplicator =
      options.approvalAlarmReplication === undefined
        ? null
        : new ExtensionApprovalAlarmReplicator({
            ...options.approvalAlarmReplication,
            stream: this.#approvalAlarmStream,
          });
    if (
      (options.approvalAlarmArchiveRetentionMs !== undefined ||
        options.approvalAlarmArchiveCompression !== undefined ||
        options.approvalAlarmArchiveCompressionLevel !== undefined ||
        options.approvalAlarmArchiveEncryptionKey !== undefined ||
        options.approvalAlarmMaintenanceIntervalMs !== undefined ||
        options.approvalAlarmMaintenanceJitterRatio !== undefined ||
        options.approvalAlarmMaintenanceBackoffMaxMs !== undefined) &&
      options.approvalAlarmArchiveDirectory === undefined
    ) {
      throw new ConfigError(
        'approvalAlarmArchiveDirectory',
        'is required when alarm archive encryption, retention, compression or maintenance is configured',
      );
    }
    const alarmArchive =
      options.approvalAlarmArchiveDirectory === undefined
        ? null
        : new ExtensionApprovalAlarmArchive({
            directory: options.approvalAlarmArchiveDirectory,
            ...(options.approvalAlarmArchiveRetentionMs === undefined
              ? {}
              : { retentionMs: options.approvalAlarmArchiveRetentionMs }),
            ...(options.approvalAlarmArchiveCompression === undefined
              ? {}
              : { compression: options.approvalAlarmArchiveCompression }),
            ...(options.approvalAlarmArchiveCompressionLevel === undefined
              ? {}
              : { compressionLevel: options.approvalAlarmArchiveCompressionLevel }),
            ...(options.approvalAlarmArchiveEncryptionKey === undefined
              ? {}
              : { encryptionKey: options.approvalAlarmArchiveEncryptionKey }),
          });
    this.#approvalAlarmArchiveState =
      alarmArchive === null
        ? null
        : {
            archive: alarmArchive,
            maintainer: new ExtensionApprovalAlarmMaintainer({
              stream: this.#approvalAlarmStream,
              archive: alarmArchive,
              ...(options.approvalAlarmMaintenanceIntervalMs === undefined
                ? {}
                : { intervalMs: options.approvalAlarmMaintenanceIntervalMs }),
              ...(options.approvalAlarmMaintenanceJitterRatio === undefined
                ? {}
                : { jitterRatio: options.approvalAlarmMaintenanceJitterRatio }),
              ...(options.approvalAlarmMaintenanceBackoffMaxMs === undefined
                ? {}
                : { backoffMaxMs: options.approvalAlarmMaintenanceBackoffMaxMs }),
            }),
          };
    this.#approvalAlarmSubscribers = new ExtensionApprovalAlarmSubscriberRegistry({
      ...(options.approvalAlarmSubscriberFile === undefined
        ? {}
        : { file: options.approvalAlarmSubscriberFile }),
      ...(options.approvalAlarmSubscriberQuota === undefined
        ? {}
        : { quota: options.approvalAlarmSubscriberQuota }),
      ...(options.approvalAlarmSubscriberAckWaitMs === undefined
        ? {}
        : { ackWaitMs: options.approvalAlarmSubscriberAckWaitMs }),
    });
    this.#approvalAlarmOutbox =
      options.approvalAlarmOutboxFile === undefined
        ? null
        : new ExtensionApprovalAlarmOutbox({ file: options.approvalAlarmOutboxFile });
    this.#approvalSweeper =
      options.approvalSweepIntervalMs === undefined
        ? null
        : new ExtensionApprovalSweeper({
            ledger: this.#approvalLedger,
            intervalMs: options.approvalSweepIntervalMs,
          });
    this.#approvalSweeper?.start();
    this.#approvalReminder =
      parsed.approvals?.reminder === undefined
        ? null
        : new ExtensionApprovalReminder({
            ledger: this.#approvalLedger,
            gate: parsed.approvals.gate,
            intervalMs: parsed.approvals.reminder.intervalMs,
            maxAttempts: parsed.approvals.reminder.maxAttempts,
            ...(parsed.approvals.reminder.escalationChain === undefined
              ? parsed.approvals.reminder.escalateTo === undefined
                ? {}
                : {
                    escalateTo: parsed.approvals.reminder.escalateTo,
                    templates: parsed.approvals.templates,
                  }
              : {
                  escalationChain: parsed.approvals.reminder.escalationChain,
                  templates: parsed.approvals.templates,
                }),
            ...(parsed.approvals.reminder.levels === undefined
              ? {}
              : { levels: parsed.approvals.reminder.levels }),
          });
    this.#approvalReminder?.start();
    this.#approvalAlarm =
      parsed.approvals?.alarms === undefined
        ? null
        : new ExtensionApprovalAlarmNotifier({
            ledger: this.#approvalLedger,
            gate: parsed.approvals.gate,
            intervalMs: parsed.approvals.alarms.intervalMs,
            nearDue: parsed.approvals.alarms.nearDue,
            expired: parsed.approvals.alarms.expired,
            nearDueMs: parsed.approvals.nearDueMs,
            maxAttempts: parsed.approvals.alarms.maxAttempts,
            backoffMs: parsed.approvals.alarms.backoffMs,
            ...(this.#approvalAlarmOutbox === null ? {} : { outbox: this.#approvalAlarmOutbox }),
            stream: this.#approvalAlarmStream,
            quietWindows: parsed.approvals.alarms.quietWindows,
          });
    this.#approvalAlarm?.start();
    const downloader =
      parsed.downloader ??
      new NpmExtensionDownloader({
        registries: parsed.registries as readonly NpmRegistryConfig[],
        ...(parsed.defaultRegistry === undefined ? {} : { defaultRegistry: parsed.defaultRegistry }),
        ...(parsed.fetch === undefined ? {} : { fetch: parsed.fetch }),
        ...(parsed.maxTarballBytes === undefined ? {} : { maxTarballBytes: parsed.maxTarballBytes }),
      });
    this.#replayDownloader = new ExtensionReplayDownloader(downloader);
    this.#rootDirectory = parsed.rootDirectory;
    this.#nodeId = parsed.nodeId;
    this.#approvals = parsed.approvals ?? null;
    const coordinator =
      parsed.coordinator ??
      (options.rolloutFile === undefined
        ? undefined
        : new ExtensionRolloutLedger({ file: options.rolloutFile }));
    this.#manager = new ExtensionLifecycleManager({
      nodeId: this.#nodeId,
      context: createExtensionContext({ host: EXTENSION_HOST_IDENTITY }),
      rootDirectory: parsed.rootDirectory,
      downloader: this.#replayDownloader,
      ...(coordinator === undefined ? {} : { coordinator }),
    });
    const restored = this.#checkpoint?.read() ?? null;
    if (restored !== null) {
      for (const [slotId, entry] of Object.entries(restored.slots)) {
        this.#checkpointSlots.set(slotId, entry);
      }
      this.#checkpointEvents = [...this.#pruneEvents(restored.events, Date.now())];
    }
  }

  #assertSlot(slotId: string): void {
    if (!EXTENSION_SLOT_IDS.includes(slotId)) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} is not a known slot`, { slotId });
    }
  }

  async #run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      throw translateExtensionLifecycleError(error);
    }
  }

  /** Run one manager action and checkpoint the resulting events and snapshots. */
  async #runAction<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await this.#run(action);
    } finally {
      this.#persist();
    }
  }

  #pruneEvents<T extends { readonly timestamp: number }>(
    events: readonly T[],
    now: number,
  ): readonly T[] {
    const ttl = this.#eventTtlMs;
    if (ttl === null) return events;
    const cutoff = now - ttl;
    return events.filter((event) => event.timestamp >= cutoff);
  }

  #mergedEvents(now: number): readonly ExtensionLifecycleEventCheckpoint[] {
    const fresh = this.#manager.events().slice(this.#flushedEvents).map(toCheckpointEvent);
    return this.#pruneEvents([...this.#checkpointEvents, ...fresh], now);
  }

  #persist(preserve?: ReadonlySet<string>): void {
    const store = this.#checkpoint;
    if (store === null) return;
    const now = Date.now();
    const managerEvents = this.#manager.events();
    const fresh = managerEvents.slice(this.#flushedEvents).map(toCheckpointEvent);
    const merged = this.#pruneEvents([...this.#checkpointEvents, ...fresh], now).slice(
      -MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS,
    );
    const slots: Record<string, ExtensionLifecycleSlotCheckpoint> = {};
    for (const [slotId, entry] of this.#checkpointSlots) slots[slotId] = entry;
    for (const snapshot of this.#manager.list()) {
      if (preserve?.has(snapshot.slotId) === true) continue;
      slots[snapshot.slotId] = toSlotCheckpoint(snapshot, now);
    }
    if (!store.write({ savedAt: now, slots, events: merged })) return;
    this.#checkpointEvents = merged;
    this.#flushedEvents = managerEvents.length;
    this.#checkpointSlots = new Map(Object.entries(slots));
  }

  #liveStatus(snapshot: ExtensionLifecycleSnapshot): ExtensionLifecycleSlotStatus {
    return { ...snapshot, restored: false };
  }

  #restoredStatus(entry: ExtensionLifecycleSlotCheckpoint): ExtensionLifecycleSlotStatus {
    return {
      slotId: entry.slotId,
      state: entry.state,
      ...(entry.version === undefined ? {} : { version: entry.version }),
      ...(entry.activeVersion === undefined ? {} : { activeVersion: entry.activeVersion }),
      ...(entry.standbyVersion === undefined ? {} : { standbyVersion: entry.standbyVersion }),
      installedVersions: [...entry.installedVersions],
      resources: [],
      busy: false,
      restored: true,
    };
  }

  /** Current node identity, slot snapshots, restored checkpoints and rollout verdicts. */
  status(): ExtensionLifecycleStatus {
    const live = this.#manager.list();
    const liveIds = new Set(live.map((snapshot) => snapshot.slotId));
    const slots: ExtensionLifecycleSlotStatus[] = live.map((snapshot) =>
      this.#liveStatus(snapshot),
    );
    for (const slotId of EXTENSION_SLOT_IDS) {
      if (liveIds.has(slotId)) continue;
      const restored = this.#checkpointSlots.get(slotId);
      if (restored !== undefined) slots.push(this.#restoredStatus(restored));
    }
    return { nodeId: this.#nodeId, slots, rollouts: this.#manager.rollouts() };
  }

  /**
   * Snapshot of one known slot, or `null` when this process never touched it
   * and no checkpoint recorded it. A restored snapshot answers `restored: true`.
   */
  snapshot(slotId: string): ExtensionLifecycleSlotStatus | null {
    this.#assertSlot(slotId);
    const live = this.#manager.snapshot(slotId);
    if (live !== null) return this.#liveStatus(live);
    const restored = this.#checkpointSlots.get(slotId);
    return restored === undefined ? null : this.#restoredStatus(restored);
  }

  /**
   * The last `limit` lifecycle events this node recorded, oldest first,
   * including events restored from the checkpoint and honouring the event TTL.
   */
  events(limit = DEFAULT_EXTENSION_LIFECYCLE_EVENT_LIMIT): readonly ExtensionLifecycleEvent[] {
    const trail = this.#mergedEvents(Date.now());
    return trail.length <= limit ? trail : trail.slice(trail.length - limit);
  }

  /**
   * Consult the configured approval gate, if this action is gated.
   *
   * `allow` runs the action and returns its value; `deny` raises
   * `E_EXTENSION_APPROVAL_DENIED`; `pending` opens a ledger record and
   * returns it without touching the manager. Unlisted actions and surfaces
   * without a gate run directly. `actor` is the authenticated requester, or
   * `undefined` for an internal call; with `forbidSelfApproval` a pending
   * request without a requester is refused so self-approval cannot go
   * unchecked.
   */
  async #gate<T>(
    slotId: string,
    action: ExtensionLifecycleAction,
    version: string,
    details: Readonly<Record<string, unknown>>,
    actor: string | undefined,
    run: () => Promise<T>,
  ): Promise<ExtensionLifecycleOutcome<T>> {
    const approvals = this.#approvals;
    if (approvals === null || !approvals.actions.includes(action)) {
      return { status: 'completed', value: await this.#runAction(run) };
    }
    const policy = resolveExtensionApprovalPolicy(approvals, action, slotId, {
      version,
      ...(actor === undefined ? {} : { requestedBy: actor }),
    });
    const request: ExtensionLifecycleApprovalRequest = Object.freeze({
      id: randomUUID(),
      slotId,
      action,
      version,
      nodeId: this.#nodeId,
      requestedAt: Date.now(),
      details: Object.freeze({ ...details }),
      ...(actor === undefined ? {} : { requestedBy: actor }),
    });
    let decision: ExtensionGateDecision;
    try {
      decision = parseExtensionGateDecision(await approvals.gate.authorize(request));
    } catch (error) {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_GATE_FAILED',
        `extension approval gate failed for ${action} on slot ${slotId}`,
        {
          slotId,
          action,
          version,
          gateError: error instanceof Error ? error.message : String(error),
        },
      );
    }
    if (decision.decision === 'allow') {
      return { status: 'completed', value: await this.#runAction(run) };
    }
    if (decision.decision === 'deny') {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_DENIED',
        decision.reason === undefined
          ? `extension approval gate denied ${action} on slot ${slotId}`
          : `extension approval gate denied ${action} on slot ${slotId}: ${decision.reason}`,
        {
          slotId,
          action,
          version,
          ...(decision.reason === undefined ? {} : { reason: decision.reason }),
        },
      );
    }
    if (policy.forbidSelfApproval && actor === undefined) {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_FORBIDDEN',
        `extension approval for ${action} on slot ${slotId} requires an identified requester`,
        { slotId, action, version, reason: 'requester_unknown' },
      );
    }
    const approval = this.#approvalLedger.open({
      id: request.id,
      slotId,
      action,
      version,
      nodeId: this.#nodeId,
      details: request.details,
      requestedAt: request.requestedAt,
      ...(decision.reason === undefined ? {} : { requestReason: decision.reason }),
      ...(actor === undefined ? {} : { requestedBy: actor }),
      requiredApprovals: policy.requiredApprovals,
      ttlMs: policy.ttlMs,
    });
    return { status: 'pending', approval: this.#approvalView(approval) };
  }

  /** Pair a ledger record with its derived deadline for surface callers. */
  #approvalView(record: ExtensionApprovalRecord): ExtensionApprovalView {
    return Object.freeze({ ...record, deadlineAt: this.#approvalLedger.deadlineAt(record) });
  }

  /**
   * Resolve the actor deciding one approval and enforce the governance policy.
   *
   * With `approvers` or `forbidSelfApproval` configured the authenticated actor
   * is authoritative and a conflicting `body.decidedBy` is refused; otherwise a
   * body-supplied decider wins so single-approver deployments keep their old
   * behaviour. The allowlist and the self-approval guard answer
   * `E_EXTENSION_APPROVAL_FORBIDDEN` before the ledger is touched.
   */
  #resolveDecider(
    approvalId: string,
    decision: ExtensionApprovalDecisionBody,
    actor: string | undefined,
  ): string | undefined {
    const approvals = this.#approvals;
    const record = approvals === null ? null : this.#approvalLedger.get(approvalId);
    const policy =
      approvals === null
        ? UNCONFIGURED_APPROVAL_POLICY
        : resolveExtensionApprovalPolicy(
            approvals,
            record === null ? null : record.action,
            record === null ? null : record.slotId,
            record === null
              ? undefined
              : {
                  version: record.version,
                  ...(record.requestedBy === undefined
                    ? {}
                    : { requestedBy: record.requestedBy }),
                  ...(record.escalatedTemplate === undefined
                    ? {}
                    : { template: record.escalatedTemplate }),
                },
          );
    const approvers = policy.approvers;
    const forbidSelfApproval = policy.forbidSelfApproval;
    const strict = approvers !== undefined || forbidSelfApproval;
    if (strict && decision.decidedBy !== undefined && actor !== undefined && decision.decidedBy !== actor) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'body.decidedBy conflicts with the authenticated actor',
        { approvalId, decidedBy: decision.decidedBy, actor },
      );
    }
    const decider = strict ? (actor ?? decision.decidedBy) : (decision.decidedBy ?? actor);
    if (approvers !== undefined && (decider === undefined || !approvers.includes(decider))) {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_FORBIDDEN',
        `extension approval ${approvalId} cannot be decided by ${decider ?? 'an unidentified actor'}`,
        {
          approvalId,
          ...(decider === undefined ? {} : { actor: decider }),
          reason: 'actor_not_allowed',
        },
      );
    }
    if (forbidSelfApproval) {
      if (record === null) {
        throw new NovaError('E_NOT_FOUND', `extension approval ${approvalId} is not known`, {
          approvalId,
        });
      }
      if (record.requestedBy !== undefined && decider === record.requestedBy) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_FORBIDDEN',
          `extension approval ${approvalId} cannot be decided by its requester ${decider}`,
          { approvalId, actor: decider, reason: 'self_approval' },
        );
      }
    }
    return decider;
  }

  async #executeApproved(
    approval: ExtensionApprovalRecord,
  ): Promise<ExtensionLifecycleSnapshot | ExtensionLifecycleRollingUpdateResult> {
    switch (approval.action) {
      case 'install': {
        const request = parseExtensionLifecycleInstallBody(approval.details);
        return this.#run(() => this.#manager.install(approval.slotId, request));
      }
      case 'load': {
        const request = parseExtensionLifecycleVersionBody(approval.details);
        return this.#run(() => this.#manager.load(approval.slotId, request.version));
      }
      case 'start': {
        const request = parseExtensionLifecycleVersionBody(approval.details);
        return this.#run(() => this.#manager.start(approval.slotId, request.version));
      }
      case 'stop': {
        const request = parseExtensionLifecycleVersionBody(approval.details);
        return this.#run(() => this.#manager.stop(approval.slotId, request.version));
      }
      case 'unload': {
        const request = parseExtensionLifecycleVersionBody(approval.details);
        return this.#run(() => this.#manager.unload(approval.slotId, request.version));
      }
      case 'restart': {
        const request = parseExtensionLifecycleRestartBody(approval.details);
        return this.#run(() =>
          request.version === undefined
            ? this.#manager.restart(approval.slotId)
            : this.#manager.restart(approval.slotId, request.version),
        );
      }
      case 'uninstall': {
        const request = parseExtensionLifecycleVersionBody(approval.details);
        return this.#run(() => this.#manager.uninstall(approval.slotId, request.version));
      }
      case 'rollingUpdate': {
        const request = parseExtensionLifecycleRollingUpdateBody(approval.details);
        return this.#run(() =>
          this.#manager.rollingUpdate(approval.slotId, {
            version: request.version,
            nodes: request.nodes,
            ...(request.policy === undefined ? {} : { policy: request.policy }),
            ...(request.packageName === undefined ? {} : { packageName: request.packageName }),
            ...(request.registry === undefined ? {} : { registry: request.registry }),
            ...(request.entry === undefined ? {} : { entry: request.entry }),
          }),
        );
      }
    }
  }

  /** Approval records with derived deadlines, oldest first. */
  approvals(): readonly ExtensionApprovalView[] {
    return this.#approvalLedger.list().map((record) => this.#approvalView(record));
  }

  /** One approval record with its derived deadline, or `null` when the id is unknown. */
  approval(approvalId: string): ExtensionApprovalView | null {
    const record = this.#approvalLedger.get(approvalId);
    return record === null ? null : this.#approvalView(record);
  }

  /**
   * Epoch ms when an approval's active policy window ends, or `null` for an
   * unknown id. A pending record expires at this instant; an escalated record
   * counts its window from the escalation time and level TTL override.
   */
  approvalDeadline(approvalId: string): number | null {
    const record = this.#approvalLedger.get(approvalId);
    return record === null ? null : this.#approvalLedger.deadlineAt(record);
  }

  /**
   * Aggregate approval counts and deadline positions at the current instant,
   * using the deployment's configured near-due lead time.
   */
  approvalMetrics(): ExtensionApprovalMetrics {
    return this.#approvalLedger.metrics(
      this.#approvals?.nearDueMs ?? DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS,
    );
  }

  /**
   * Deliver every currently due approval SLA alarm once and answer how many
   * were delivered; answers zero when alarm delivery is not configured.
   */
  async deliverApprovalAlarms(): Promise<number> {
    return this.#approvalAlarm === null ? 0 : this.#approvalAlarm.alarmDueNow();
  }

  /**
   * Snapshot the durable alarm outbox: every entry oldest first plus state
   * counts. Without an outbox configured the snapshot is empty and all counts
   * are zero.
   */
  approvalAlarmOutbox(): {
    readonly entries: readonly ExtensionApprovalAlarmOutboxEntry[];
    readonly stats: ExtensionApprovalAlarmOutboxStats;
  } {
    if (this.#approvalAlarmOutbox === null) {
      return {
        entries: Object.freeze([]),
        stats: Object.freeze({ queued: 0, delivered: 0, dead: 0, cancelled: 0 }),
      };
    }
    return {
      entries: this.#approvalAlarmOutbox.list(),
      stats: this.#approvalAlarmOutbox.stats(),
    };
  }

  /** Push channel that receives approval alarm lifecycle events on this surface. */
  approvalAlarmStream(): ExtensionApprovalAlarmStream {
    return this.#approvalAlarmStream;
  }

  /** Shared alarm sequence ledger, or `null` when sequences are local. */
  approvalAlarmSequenceLedger(): ExtensionApprovalAlarmSequenceLedger | null {
    return this.#approvalAlarmSequence;
  }

  /** Cross-node alarm replicator, or `null` when replication is disabled. */
  approvalAlarmReplicator(): ExtensionApprovalAlarmReplicator | null {
    return this.#approvalAlarmReplicator;
  }

  /** Observed alarm sequence coordination, replication and follow state. */
  approvalAlarmFederationStatus(): ExtensionApprovalAlarmFederationStatus {
    const sequence = this.approvalAlarmSequenceLedger();
    const replicator = this.approvalAlarmReplicator();
    const stream = this.#approvalAlarmStream;
    return Object.freeze({
      sequenceLedger:
        sequence === null
          ? null
          : Object.freeze({ file: sequence.file, ...sequence.snapshot() }),
      replicator: replicator === null ? null : replicator.status(),
      stream: Object.freeze({
        journalFile: stream.journalFile,
        followMode: stream.followMode,
        watching: stream.watching,
        watchError: stream.watchError,
        watchRetries: stream.watchRetries,
        fallbackPolling: stream.fallbackPolling,
      }),
    });
  }

  /** Tiered alarm archive, or `null` when no archive directory is configured. */
  approvalAlarmArchive(): ExtensionApprovalAlarmArchive | null {
    return this.#approvalAlarmArchiveState?.archive ?? null;
  }

  /** Alarm archive maintenance loop, or `null` when no archive is configured. */
  approvalAlarmMaintainer(): ExtensionApprovalAlarmMaintainer | null {
    return this.#approvalAlarmArchiveState?.maintainer ?? null;
  }

  /** Observed archive totals, segments and background maintenance state. */
  approvalAlarmArchiveStatus(): ExtensionApprovalAlarmArchiveStatus {
    const state = this.#approvalAlarmArchiveState;
    if (state === null) {
      return Object.freeze({
        directory: null,
        retentionMs: null,
        compression: null,
        encryption: null,
        segments: Object.freeze([]),
        events: 0,
        bytes: 0,
        maintenance: null,
      });
    }
    const segments = state.archive.segments();
    let events = 0;
    let bytes = 0;
    for (const segment of segments) {
      events += segment.events;
      bytes += segment.bytes;
    }
    return Object.freeze({
      directory: state.archive.directory,
      retentionMs: state.archive.retentionMs,
      compression: state.archive.compression,
      encryption: state.archive.encryption,
      segments,
      events,
      bytes,
      maintenance: state.maintainer.status(),
    });
  }

  /** Page over archived alarm events; answers empty without an archive. */
  approvalAlarmArchivePage(
    query: ExtensionApprovalAlarmArchiveQuery,
  ): ExtensionApprovalAlarmArchivePage {
    const archive = this.approvalAlarmArchive();
    if (archive === null) {
      return Object.freeze({ events: Object.freeze([]), count: 0, more: false });
    }
    return archive.query(query);
  }

  /**
   * Rehydrate one archived page back into the active alarm stream: archived
   * events matching the query are merged by sequence (idempotent for events
   * still retained), newly ingested events persist to the journal and notify
   * subscribers. Refuses with `E_EXTENSION_LIFECYCLE_UNAVAILABLE` when no
   * archive is configured.
   */
  rehydrateApprovalAlarmArchive(
    query: ExtensionApprovalAlarmArchiveQuery,
  ): ExtensionApprovalAlarmArchiveRehydrationResult {
    const state = this.#approvalAlarmArchiveState;
    if (state === null) {
      throw new NovaError(
        'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
        'extension alarm archive is not configured',
      );
    }
    const page = state.archive.query(query);
    const fresh = this.#approvalAlarmStream.ingest(page.events);
    return Object.freeze({
      scanned: page.count,
      rehydrated: fresh.length,
      more: page.more,
    });
  }

  /** Durable named alarm subscriber registry with tenant quotas. */
  approvalAlarmSubscriberRegistry(): ExtensionApprovalAlarmSubscriberRegistry {
    return this.#approvalAlarmSubscribers;
  }

  /** Named alarm subscribers ordered by tenant then name, optionally one tenant. */
  approvalAlarmSubscribers(tenant?: string): readonly ExtensionApprovalAlarmSubscriberRecord[] {
    return this.#approvalAlarmSubscribers.list(tenant);
  }

  /** One named alarm subscriber, or `null` when it is unknown. */
  approvalAlarmSubscriber(
    tenant: string,
    name: string,
  ): ExtensionApprovalAlarmSubscriberRecord | null {
    return this.#approvalAlarmSubscribers.get(tenant, name);
  }

  /** Declare or update one named alarm subscriber against the live stream head. */
  declareApprovalAlarmSubscriber(
    tenant: string,
    name: string,
    body: unknown,
  ): ExtensionApprovalAlarmSubscriberRecord {
    this.#approvalAlarmStream.syncFromJournal();
    return this.#approvalAlarmSubscribers.declare(
      tenant,
      name,
      body,
      this.#approvalAlarmStream.latestSeq,
    );
  }

  /**
   * One filtered, cursor-bounded page for a named subscriber; the page does
   * not move the cursor and charges the tenant event quota.
   */
  readApprovalAlarmSubscriber(
    tenant: string,
    name: string,
    limit: number,
  ): ExtensionApprovalAlarmSubscriberPage {
    this.#approvalAlarmStream.syncFromJournal();
    return this.#approvalAlarmSubscribers.read(
      tenant,
      name,
      limit,
      this.#approvalAlarmStream,
    );
  }

  /** Advance one named subscriber cursor from an acknowledgment body. */
  ackApprovalAlarmSubscriber(
    tenant: string,
    name: string,
    body: unknown,
  ): ExtensionApprovalAlarmSubscriberRecord {
    this.#approvalAlarmStream.syncFromJournal();
    return this.#approvalAlarmSubscribers.ack(
      tenant,
      name,
      body,
      this.#approvalAlarmStream.latestSeq,
    );
  }

  /**
   * Claim or renew the consumption lease of a named alarm subscriber against
   * the live registry; an acknowledgment without its epoch is refused while
   * another owner holds the lease.
   */
  claimApprovalAlarmSubscriberLease(
    tenant: string,
    name: string,
    body: unknown,
  ): ExtensionApprovalAlarmSubscriberLeaseResult {
    return this.#approvalAlarmSubscribers.claim(tenant, name, body);
  }

  /** Release the consumption lease of a named alarm subscriber held by `owner`. */
  releaseApprovalAlarmSubscriberLease(
    tenant: string,
    name: string,
    owner: string,
  ): ExtensionApprovalAlarmSubscriberRecord {
    return this.#approvalAlarmSubscribers.release(tenant, name, owner);
  }

  /** Remove one named alarm subscriber; answer whether one existed. */
  removeApprovalAlarmSubscriber(
    tenant: string,
    name: string,
  ): ExtensionApprovalAlarmSubscriberRemoveResult {
    return this.#approvalAlarmSubscribers.remove(tenant, name);
  }

  /** Effective tenant subscriber quota, subscriber count and window usage. */
  approvalAlarmSubscriberQuota(tenant: string): ExtensionApprovalAlarmSubscriberQuotaStatus {
    return this.#approvalAlarmSubscribers.quotaStatus(tenant);
  }

  /** Effective subscriber quotas and usage for every known tenant, ordered by tenant. */
  approvalAlarmSubscriberQuotas(): readonly ExtensionApprovalAlarmSubscriberQuotaStatus[] {
    return this.#approvalAlarmSubscribers.quotaStatuses();
  }

  /** Override one or both tenant subscriber limits and answer the new status. */
  setApprovalAlarmSubscriberQuota(
    tenant: string,
    body: unknown,
  ): ExtensionApprovalAlarmSubscriberQuotaStatus {
    return this.#approvalAlarmSubscribers.setQuota(tenant, body);
  }

  /** Drop one tenant's subscriber quota override and answer the default status. */
  clearApprovalAlarmSubscriberQuota(tenant: string): ExtensionApprovalAlarmSubscriberQuotaStatus {
    return this.#approvalAlarmSubscribers.clearQuota(tenant);
  }

  /**
   * Retained approval alarm activity timeline and its per-actor totals.
   * `limit` narrows the activity to the newest that many entries; totals cover
   * the whole retained timeline regardless of the limit.
   */
  approvalAlarmActivity(limit?: number): {
    readonly activity: readonly ExtensionApprovalAlarmActivity[];
    readonly metrics: ExtensionApprovalAlarmMetrics;
  } {
    const activity = this.#approvalLedger.alarmActivity(limit);
    const metrics = this.#approvalLedger.alarmMetrics();
    return Object.freeze({ activity, metrics });
  }

  /**
   * One filtered, cursor-bounded page of the alarm activity timeline plus its
   * cursor metadata and whole-timeline totals. See `alarmActivityPage` on the
   * approval ledger for filter and cursor semantics.
   */
  approvalAlarmActivityPage(
    query: ExtensionApprovalAlarmActivityPageQuery = {},
  ): ExtensionApprovalAlarmActivityPage {
    return this.#approvalLedger.alarmActivityPage(query);
  }

  /**
   * Snapshot the configured recurring quiet windows and those active at the
   * given instant (defaults to the current time). Both arrays are empty when
   * alarm delivery is not configured.
   */
  approvalAlarmQuiet(now: number = Date.now()): {
    readonly windows: readonly ExtensionApprovalQuietWindow[];
    readonly active: readonly ExtensionApprovalQuietWindow[];
  } {
    const windows = this.#approvals?.alarms?.quietWindows ?? Object.freeze([]);
    const active = windows.filter((window) => extensionApprovalQuietWindowActive(window, now));
    return Object.freeze({ windows, active: Object.freeze(active) });
  }

  /**
   * Acknowledge a delivered approval SLA alarm window and answer the updated
   * record. The ledger validates the kind, window, delivered marker and
   * duplicate acknowledgement.
   */
  acknowledgeApprovalAlarm(
    approvalId: string,
    kind: ExtensionApprovalAlarmKind,
    deadlineAt: number,
    acknowledgedBy?: string,
  ): ExtensionApprovalView {
    const view = this.#approvalView(
      this.#approvalLedger.acknowledgeAlarm(approvalId, kind, deadlineAt, acknowledgedBy),
    );
    this.#approvalAlarmStream.publish({
      type: 'alarm.acknowledged',
      approvalId,
      kind,
      deadlineAt,
      ...(acknowledgedBy === undefined ? {} : { actor: acknowledgedBy }),
    });
    return view;
  }

  /**
   * Snooze an undelivered approval SLA alarm window for a bounded duration and
   * answer the updated record; a later snooze for the same window replaces it.
   * An omitted duration uses the slot template, then the deployment default.
   */
  snoozeApprovalAlarm(
    approvalId: string,
    kind: ExtensionApprovalAlarmKind,
    deadlineAt: number,
    snoozeMs?: number,
    snoozedBy?: string,
  ): ExtensionApprovalView {
    let duration = snoozeMs;
    if (duration === undefined) {
      const record = this.#approvalLedger.get(approvalId);
      if (record === null) {
        throw new NovaError('E_NOT_FOUND', `extension approval ${approvalId} is not known`, {
          approvalId,
        });
      }
      duration = resolveExtensionApprovalAlarmSnoozeMs(this.#approvals?.alarms, record.slotId);
    }
    const view = this.#approvalView(
      this.#approvalLedger.snoozeAlarm(approvalId, kind, deadlineAt, duration, snoozedBy),
    );
    const snooze = kind === 'near-due' ? view.nearDueAlarmSnooze : view.expiredAlarmSnooze;
    this.#approvalAlarmStream.publish({
      type: 'alarm.snoozed',
      approvalId,
      kind,
      deadlineAt,
      snoozedUntil: snooze!.snoozedUntil,
      ...(snoozedBy === undefined ? {} : { actor: snoozedBy }),
    });
    return view;
  }

  /**
   * Durably settle expired pending approvals now and answer the resulting
   * ledger, so a caller or cron job can sweep without waiting for the timer.
   */
  sweepExpiredApprovals(): ExtensionApprovalSweepResult {
    const swept = this.#approvalLedger.sweepExpired();
    return {
      swept,
      approvals: this.#approvalLedger.list().map((record) => this.#approvalView(record)),
    };
  }

  /**
   * Deliver one manual reminder for a pending approval through the gate's
   * `remind` port and answer the updated record.
   *
   * Any pending request can be reminded; the record's reminder count advances
   * and counts toward the automatic reminder budget. Unknown ids answer
   * `E_NOT_FOUND`, decided or expired requests answer
   * `E_EXTENSION_APPROVAL_STATE`, and a missing or failing gate reminder
   * answers `E_EXTENSION_APPROVAL_GATE_FAILED` without changing the record.
   */
  async remindApproval(approvalId: string): Promise<ExtensionApprovalView> {
    const record = this.#approvalLedger.get(approvalId);
    if (record === null) {
      throw new NovaError('E_NOT_FOUND', `extension approval ${approvalId} is not known`, {
        approvalId,
      });
    }
    if (record.state !== 'pending') {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STATE',
        `extension approval ${approvalId} is already ${record.state}`,
        { approvalId, state: record.state },
      );
    }
    const approvals = this.#approvals;
    const remind = approvals === null ? undefined : approvals.gate.remind;
    if (approvals === null || typeof remind !== 'function') {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_GATE_FAILED',
        `approval gate does not support reminders for ${approvalId}`,
        { approvalId, gateError: 'remind is not supported by the configured gate' },
      );
    }
    const remindedAt = Date.now();
    try {
      await remind.call(approvals.gate, extensionApprovalRequestFromRecord(record), {
        approvalId,
        attempt: (record.reminders ?? 0) + 1,
        requestedAt: record.requestedAt,
        remindedAt,
      });
    } catch (error) {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_GATE_FAILED',
        `extension approval reminder failed for ${approvalId}`,
        {
          approvalId,
          gateError: error instanceof Error ? error.message : String(error),
        },
      );
    }
    return this.#approvalView(this.#approvalLedger.markReminded(approvalId, remindedAt));
  }

  /**
   * Escalate one pending approval to the next configured escalation template
   * and answer the updated record.
   *
   * Unknown ids answer `E_NOT_FOUND`, decided or expired requests answer
   * `E_EXTENSION_APPROVAL_STATE`, a record whose escalation chain is exhausted
   * answers `E_EXTENSION_APPROVAL_STATE` with `context.state: "escalated"`,
   * and an unconfigured or failing escalation port answers
   * `E_EXTENSION_APPROVAL_GATE_FAILED` without changing the record.
   */
  async escalateApproval(approvalId: string): Promise<ExtensionApprovalView> {
    const record = this.#approvalLedger.get(approvalId);
    if (record === null) {
      throw new NovaError('E_NOT_FOUND', `extension approval ${approvalId} is not known`, {
        approvalId,
      });
    }
    if (record.state !== 'pending') {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STATE',
        `extension approval ${approvalId} is already ${record.state}`,
        { approvalId, state: record.state },
      );
    }
    const approvals = this.#approvals;
    const chain = extensionApprovalEscalationChain(approvals?.reminder);
    const nextLevel = (record.escalationCount ?? 0) + 1;
    if (record.escalatedAt !== undefined && nextLevel > chain.length) {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STATE',
        `extension approval ${approvalId} is already escalated`,
        { approvalId, state: 'escalated' },
      );
    }
    const escalate = approvals?.gate.escalate;
    if (chain.length === 0 || typeof escalate !== 'function') {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_GATE_FAILED',
        `approval gate does not support escalation for ${approvalId}`,
        { approvalId, gateError: 'escalate is not supported by the configured gate' },
      );
    }
    const settings = approvals as ResolvedExtensionApprovalSettings;
    const escalateTo = chain[nextLevel - 1] as string;
    const template = settings.templates[escalateTo];
    if (template === undefined) {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_GATE_FAILED',
        `approval escalation template ${escalateTo} is not configured`,
        { approvalId, gateError: `unknown escalation template ${escalateTo}` },
      );
    }
    const escalatedAt = Date.now();
    try {
      await escalate.call(settings.gate, extensionApprovalRequestFromRecord(record), {
        approvalId,
        template: escalateTo,
        level: nextLevel,
        attempt: record.reminders ?? 0,
        requestedAt: record.requestedAt,
        escalatedAt,
      });
    } catch (error) {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_GATE_FAILED',
        `extension approval escalation failed for ${approvalId}`,
        {
          approvalId,
          gateError: error instanceof Error ? error.message : String(error),
        },
      );
    }
    const policy = template.policies[record.action] ?? template.defaults;
    return this.#approvalView(
      this.#approvalLedger.markEscalated(
        approvalId,
        escalatedAt,
        escalateTo,
        policy,
        nextLevel,
        settings.reminder?.levels?.[nextLevel - 1],
      ),
    );
  }

  /**
   * Replay every slot restored from the checkpoint into the live manager using
   * the packages already unpacked under the lifecycle root, without touching
   * any registry.
   *
   * Installed versions are validated first; a slot with a missing or malformed
   * package is left on its restored snapshot and reported under `failed`, while
   * the other slots continue. Slots whose packages validate are registered,
   * then started or loaded to the checkpointed state, and their lifecycle hook
   * events join the trail. The first call runs the replay; later calls return
   * the same frozen report.
   */
  replayInstalled(): Promise<ExtensionLifecycleReplayReport> {
    this.#replayPromise ??= this.#runReplay();
    return this.#replayPromise;
  }

  /** The replay report once {@link replayInstalled} has run, otherwise `null`. */
  lastReplay(): ExtensionLifecycleReplayReport | null {
    return this.#replayReport;
  }

  async #runReplay(): Promise<ExtensionLifecycleReplayReport> {
    const replayed: string[] = [];
    const failed: string[] = [];
    const failures: ExtensionLifecycleReplayFailure[] = [];
    const entries: ExtensionLifecycleSlotCheckpoint[] = [];
    for (const slotId of EXTENSION_SLOT_IDS) {
      const entry = this.#checkpointSlots.get(slotId);
      if (entry !== undefined && entry.installedVersions.length > 0) entries.push(entry);
    }
    if (entries.length > 0) {
      await this.#replayDownloader.replay(async () => {
        for (const entry of entries) {
          if (await this.#replaySlot(entry, failures)) {
            replayed.push(entry.slotId);
            this.#checkpointSlots.delete(entry.slotId);
          } else {
            failed.push(entry.slotId);
          }
        }
      });
      this.#persist(new Set(failed));
    }
    const report: ExtensionLifecycleReplayReport = Object.freeze({
      replayed: Object.freeze(replayed),
      failed: Object.freeze(failed),
      failures: Object.freeze(
        failures.map((failure) => Object.freeze({ ...failure })),
      ),
    });
    this.#replayReport = report;
    return report;
  }

  async #replaySlot(
    entry: ExtensionLifecycleSlotCheckpoint,
    failures: ExtensionLifecycleReplayFailure[],
  ): Promise<boolean> {
    const slotId = entry.slotId;
    for (const version of entry.installedVersions) {
      try {
        await inspectInstalledExtension(this.#rootDirectory, { slotId, version });
      } catch (error) {
        failures.push({ slotId, version, action: 'install', message: String(error) });
        return false;
      }
    }
    for (const version of entry.installedVersions) {
      try {
        await this.#manager.install(slotId, { version });
      } catch (error) {
        failures.push({ slotId, version, action: 'install', message: String(error) });
        return false;
      }
    }
    if (entry.state === 'active') {
      const target = entry.activeVersion ?? entry.version;
      if (target === undefined) {
        failures.push({
          slotId,
          version: entry.version ?? '',
          action: 'start',
          message: 'checkpointed active slot records no active version',
        });
        return false;
      }
      try {
        await this.#manager.start(slotId, target);
      } catch (error) {
        failures.push({ slotId, version: target, action: 'start', message: String(error) });
        return false;
      }
      const standby = entry.standbyVersion;
      if (standby !== undefined && standby !== target) {
        try {
          await this.#manager.load(slotId, standby);
        } catch (error) {
          failures.push({ slotId, version: standby, action: 'load', message: String(error) });
          return false;
        }
      }
    } else if (entry.state === 'loaded') {
      const target = entry.standbyVersion ?? entry.version;
      if (target === undefined) {
        failures.push({
          slotId,
          version: entry.version ?? '',
          action: 'load',
          message: 'checkpointed loaded slot records no standby version',
        });
        return false;
      }
      try {
        await this.#manager.load(slotId, target);
      } catch (error) {
        failures.push({ slotId, version: target, action: 'load', message: String(error) });
        return false;
      }
    }
    return true;
  }

  /**
   * Stop background approval sweeps and reminders and flush the lifecycle
   * checkpoint; idempotent and safe without any of them.
   */
  close(): void {
    if (this.#approvalSweeper !== null) this.#approvalSweeper.stop();
    if (this.#approvalReminder !== null) this.#approvalReminder.stop();
    if (this.#approvalAlarm !== null) this.#approvalAlarm.stop();
    this.#approvalAlarmStream.dispose();
    if (this.#approvalAlarmReplicator !== null) this.#approvalAlarmReplicator.dispose();
    this.#approvalAlarmArchiveState?.maintainer.dispose();
    this.#persist();
  }

  /**
   * Approve one pending request and execute the action once its quorum is met.
   *
   * A quorum above one collects this actor's signature and returns the still
   * pending record without executing; only the signature that reaches the
   * quorum runs the action and answers the snapshot or rollout.
   */
  async approve(
    approvalId: string,
    body: unknown,
    actor?: string,
  ): Promise<ExtensionApprovalResolution> {
    const decision = parseExtensionApprovalDecisionBody(body);
    const decider = this.#resolveDecider(approvalId, decision, actor);
    const approved = this.#approvalLedger.decide(approvalId, {
      state: 'approved',
      decidedAt: Date.now(),
      ...(decider === undefined ? {} : { decidedBy: decider }),
      ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    });
    if (approved.state !== 'approved') {
      return { approval: this.#approvalView(approved) };
    }
    try {
      const value = await this.#executeApproved(approved);
      const completed = this.#approvalLedger.complete(approvalId, Date.now());
      if (approved.action === 'rollingUpdate') {
        return {
          approval: this.#approvalView(completed),
          rollout: value as ExtensionLifecycleRollingUpdateResult,
        };
      }
      return {
        approval: this.#approvalView(completed),
        snapshot: value as ExtensionLifecycleSnapshot,
      };
    } catch (error) {
      const failureCode: NovaErrorCode = error instanceof NovaError ? error.code : 'E_INTERNAL';
      this.#approvalLedger.fail(approvalId, Date.now(), failureCode);
      throw error;
    } finally {
      this.#persist();
    }
  }

  /** Reject one pending request without executing its action. */
  reject(approvalId: string, body: unknown, actor?: string): ExtensionApprovalView {
    const decision = parseExtensionApprovalDecisionBody(body);
    const decider = this.#resolveDecider(approvalId, decision, actor);
    return this.#approvalView(
      this.#approvalLedger.decide(approvalId, {
        state: 'rejected',
        decidedAt: Date.now(),
        ...(decider === undefined ? {} : { decidedBy: decider }),
        ...(decision.reason === undefined ? {} : { reason: decision.reason }),
      }),
    );
  }

  /** Download, verify and unpack one version into the slot directory. */
  async install(
    slotId: string,
    body: unknown,
    actor?: string,
  ): Promise<ExtensionLifecycleOutcome<ExtensionLifecycleSnapshot>> {
    this.#assertSlot(slotId);
    const request = parseExtensionLifecycleInstallBody(body);
    return this.#gate(slotId, 'install', request.version, { ...request }, actor, () =>
      this.#manager.install(slotId, request),
    );
  }

  /** Run the standby load hooks for one installed version. */
  async load(
    slotId: string,
    body: unknown,
    actor?: string,
  ): Promise<ExtensionLifecycleOutcome<ExtensionLifecycleSnapshot>> {
    this.#assertSlot(slotId);
    const request = parseExtensionLifecycleVersionBody(body);
    return this.#gate(slotId, 'load', request.version, { ...request }, actor, () =>
      this.#manager.load(slotId, request.version),
    );
  }

  /** Start one version, loading it first when it is not in standby. */
  async start(
    slotId: string,
    body: unknown,
    actor?: string,
  ): Promise<ExtensionLifecycleOutcome<ExtensionLifecycleSnapshot>> {
    this.#assertSlot(slotId);
    const request = parseExtensionLifecycleVersionBody(body);
    return this.#gate(slotId, 'start', request.version, { ...request }, actor, () =>
      this.#manager.start(slotId, request.version),
    );
  }

  /** Stop the active version and release its serving resources. */
  async stop(
    slotId: string,
    body: unknown,
    actor?: string,
  ): Promise<ExtensionLifecycleOutcome<ExtensionLifecycleSnapshot>> {
    this.#assertSlot(slotId);
    const request = parseExtensionLifecycleVersionBody(body);
    return this.#gate(slotId, 'stop', request.version, { ...request }, actor, () =>
      this.#manager.stop(slotId, request.version),
    );
  }

  /** Unload the standby version and release its standby resources. */
  async unload(
    slotId: string,
    body: unknown,
    actor?: string,
  ): Promise<ExtensionLifecycleOutcome<ExtensionLifecycleSnapshot>> {
    this.#assertSlot(slotId);
    const request = parseExtensionLifecycleVersionBody(body);
    return this.#gate(slotId, 'unload', request.version, { ...request }, actor, () =>
      this.#manager.unload(slotId, request.version),
    );
  }

  /** Re-run the hooks of the current state with fresh resource scopes. */
  async restart(
    slotId: string,
    body: unknown,
    actor?: string,
  ): Promise<ExtensionLifecycleOutcome<ExtensionLifecycleSnapshot>> {
    this.#assertSlot(slotId);
    const request = parseExtensionLifecycleRestartBody(body);
    const version = request.version ?? this.#manager.snapshot(slotId)?.version ?? '';
    return this.#gate(slotId, 'restart', version, { ...request }, actor, () =>
      request.version === undefined
        ? this.#manager.restart(slotId)
        : this.#manager.restart(slotId, request.version),
    );
  }

  /** Remove one installed version that is neither loaded nor active. */
  async uninstall(
    slotId: string,
    body: unknown,
    actor?: string,
  ): Promise<ExtensionLifecycleOutcome<ExtensionLifecycleSnapshot>> {
    this.#assertSlot(slotId);
    const request = parseExtensionLifecycleVersionBody(body);
    return this.#gate(slotId, 'uninstall', request.version, { ...request }, actor, () =>
      this.#manager.uninstall(slotId, request.version),
    );
  }

  /** Load a version in standby, report the outcome and promote when the policy holds. */
  async rollingUpdate(
    slotId: string,
    body: unknown,
    actor?: string,
  ): Promise<ExtensionLifecycleOutcome<ExtensionLifecycleRollingUpdateResult>> {
    this.#assertSlot(slotId);
    const request = parseExtensionLifecycleRollingUpdateBody(body);
    return this.#gate(slotId, 'rollingUpdate', request.version, { ...request }, actor, () =>
      this.#manager.rollingUpdate(slotId, {
        version: request.version,
        nodes: request.nodes,
        ...(request.policy === undefined ? {} : { policy: request.policy }),
        ...(request.packageName === undefined ? {} : { packageName: request.packageName }),
        ...(request.registry === undefined ? {} : { registry: request.registry }),
        ...(request.entry === undefined ? {} : { entry: request.entry }),
      }),
    );
  }
}
