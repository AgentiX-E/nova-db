/**
 * Extension-upgrade control for a NovaDB single-node server.
 *
 * The upstream `ExtensionRegistry` owns a two-version lease per slot and
 * `ExtensionUpgradeOrchestrator` turns register, load, drain and retire into one
 * call. What those primitives cannot know is which extension families this
 * server ships, which version each slot is configured to run, how a version is
 * loaded and whether old references are still live. Those are the
 * `ExtensionUpgradePorts` callbacks supplied with the server options, mirroring
 * the way a cluster node takes its rolling-upgrade probe ports.
 *
 * Slot ids are a closed set: the seven extension families the node server can
 * advertise. The config-source wrapper refuses a slot outside that set, so a
 * host callback cannot create lease state by answering a version for a typo,
 * and a request for an unknown or unconfigured slot is answered as absent.
 */
import {
  extensionUpgradesPort,
  type ExtensionRollbackOutcome,
  type ExtensionUpgradeOutcome,
} from '@agentix-e/db-node/control';
import {
  ExtensionRegistry,
  ExtensionUpgradeError,
  ExtensionUpgradeOrchestrator,
  type ExtensionRetireResult,
} from '@agentix-e/db-node/extension';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  DEFAULT_EXTENSION_AUDIT_LIMIT,
  EXTENSION_UPGRADE_AUDIT_FILE,
  ExtensionUpgradeAuditLog,
  MAX_EXTENSION_AUDIT_LIMIT,
  type ExtensionUpgradeAuditAction,
  type ExtensionUpgradeAuditError,
  type ExtensionUpgradeAuditPage,
  type ExtensionUpgradeAuditRecord,
} from './upgrade-audit.ts';
import {
  EXTENSION_UPGRADE_LEASE_FILE,
  EXTENSION_VERSION_PATTERN,
  ExtensionUpgradeLeaseStore,
  type ExtensionSlotLease,
} from './upgrade-lease.ts';

/** The extension families a NovaDB node server can run, in capability order. */
export const EXTENSION_SLOT_IDS: readonly string[] = Object.freeze([
  'workbench',
  'ai',
  'monitor',
  'aws',
  'gcp',
  'mqs',
  'virtualization',
]);

const PORT_KEYS = new Set([
  'configuredVersion',
  'load',
  'inUse',
  'sleep',
  'retireTimeoutMs',
  'retirePollMs',
]);
const BODY_KEYS = new Set(['version', 'retireTimeoutMs']);
const MAX_TIMEOUT_MS = 600_000;
const MAX_POLL_MS = 60_000;

/**
 * Host callbacks that make extension-upgrade orchestration real.
 *
 * `configuredVersion` names the version a slot is configured to run, or
 * `undefined` when this deployment does not run the slot; `load` activates one
 * version. `inUse` reports whether live references to a slot version remain, so
 * the orchestrator can wait for a retiring version to drain; without it a retire
 * poll succeeds immediately. `sleep` is injectable for deterministic retire
 * windows and defaults to a real timer.
 */
export interface ExtensionUpgradePorts {
  readonly configuredVersion: (slotId: string) => string | undefined;
  readonly load: (slotId: string, version: string) => Promise<void> | void;
  readonly inUse?: (slotId: string, version: string) => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly retireTimeoutMs?: number;
  readonly retirePollMs?: number;
}

/** One validated `POST /control/extensions/{slotId}/upgrade` request body. */
export interface ExtensionUpgradeBody {
  readonly version: string;
  readonly retireTimeoutMs?: number;
}

/** Optional durable destinations for an extension-upgrade surface. */
export interface ExtensionUpgradeSurfaceOptions {
  /**
   * JSON-lines audit file. Omitted or `null` disables persistence while the
   * control routes still work in memory.
   */
  readonly auditFile?: string | null;
  /** Rotate the audit file before an append would push it past this size. */
  readonly auditMaxBytes?: number;
  /** Number of gzipped audit archives kept beside the active file. */
  readonly auditKeepArchives?: number;
  /**
   * Committed lease checkpoint file. Omitted or `null` keeps leases in memory
   * only, while the control routes keep working.
   */
  readonly leaseFile?: string | null;
}

/** Current two-version lease observed for one extension slot. */
export interface ExtensionLeaseView {
  readonly slotId: string;
  readonly active: string | null;
  readonly retiring: string | null;
  readonly revoked: readonly string[];
}

/** Closed query-parameter set accepted by `GET /control/extensions/{slotId}/audit`. */
export const EXTENSION_AUDIT_QUERY_KEYS: ReadonlySet<string> = new Set(['limit']);
export { EXTENSION_UPGRADE_AUDIT_FILE, EXTENSION_UPGRADE_LEASE_FILE, EXTENSION_VERSION_PATTERN };

/**
 * Parse the `limit` query parameter of an audit read: an integer in
 * `[1, MAX_EXTENSION_AUDIT_LIMIT]`, defaulting to the page size when absent.
 */
export function parseExtensionAuditLimit(url: URL): number {
  const raw = url.searchParams.get('limit');
  if (raw === null) return DEFAULT_EXTENSION_AUDIT_LIMIT;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_AUDIT_LIMIT}]`,
    );
  }
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXTENSION_AUDIT_LIMIT) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_AUDIT_LIMIT}]`,
    );
  }
  return limit;
}

function describeAuditError(error: unknown): ExtensionUpgradeAuditError {
  if (error instanceof Error) {
    const coded = error as Error & { readonly code?: unknown; readonly context?: unknown };
    const details = isPlainObject(coded.context) ? coded.context : undefined;
    return {
      code: typeof coded.code === 'string' ? coded.code : 'E_INTERNAL',
      message: error.message,
      ...(details === undefined ? {} : { details }),
    };
  }
  return { code: 'E_INTERNAL', message: String(error) };
}

function expectFunction(
  record: Record<string, unknown>,
  key: string,
): ((...args: never[]) => unknown) | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'function') {
    throw new ConfigError(`extensionUpgrades.${key}`, 'must be a function');
  }
  return value as (...args: never[]) => unknown;
}

function expectIntegerInRange(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(path, `must be an integer in [${min}, ${max}]`);
  }
  return value;
}

/** Validate and freeze the host extension-upgrade ports; `load` and config are mandatory. */
export function parseExtensionUpgradePorts(value: unknown): ExtensionUpgradePorts {
  if (!isPlainObject(value)) throw new ConfigError('extensionUpgrades', 'must be an object');
  for (const key of Object.keys(value)) {
    if (!PORT_KEYS.has(key)) {
      throw new ConfigError(`extensionUpgrades.${key}`, 'is not a supported field');
    }
  }
  const configuredVersion = expectFunction(value, 'configuredVersion');
  if (configuredVersion === undefined) {
    throw new ConfigError('extensionUpgrades.configuredVersion', 'must be a function');
  }
  const load = expectFunction(value, 'load');
  if (load === undefined) {
    throw new ConfigError('extensionUpgrades.load', 'must be a function');
  }
  const inUse = expectFunction(value, 'inUse');
  const sleep = expectFunction(value, 'sleep');
  const retireTimeoutMs = value['retireTimeoutMs'];
  const retirePollMs = value['retirePollMs'];
  return Object.freeze({
    configuredVersion: configuredVersion as ExtensionUpgradePorts['configuredVersion'],
    load: load as ExtensionUpgradePorts['load'],
    ...(inUse === undefined
      ? {}
      : { inUse: inUse as NonNullable<ExtensionUpgradePorts['inUse']> }),
    ...(sleep === undefined
      ? {}
      : { sleep: sleep as NonNullable<ExtensionUpgradePorts['sleep']> }),
    ...(retireTimeoutMs === undefined
      ? {}
      : {
          retireTimeoutMs: expectIntegerInRange(
            retireTimeoutMs,
            'extensionUpgrades.retireTimeoutMs',
            0,
            MAX_TIMEOUT_MS,
          ),
        }),
    ...(retirePollMs === undefined
      ? {}
      : {
          retirePollMs: expectIntegerInRange(
            retirePollMs,
            'extensionUpgrades.retirePollMs',
            1,
            MAX_POLL_MS,
          ),
        }),
  });
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

/** Validate an upgrade request body against the closed request shape. */
export function parseExtensionUpgradeBody(body: unknown): ExtensionUpgradeBody {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!BODY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const version = body['version'];
  if (typeof version !== 'string' || !EXTENSION_VERSION_PATTERN.test(version)) {
    invalid('body.version must match [A-Za-z0-9][A-Za-z0-9._+-]{0,63}');
  }
  const retireTimeoutMs = body['retireTimeoutMs'];
  if (
    retireTimeoutMs !== undefined &&
    (typeof retireTimeoutMs !== 'number' ||
      !Number.isInteger(retireTimeoutMs) ||
      retireTimeoutMs < 0 ||
      retireTimeoutMs > MAX_TIMEOUT_MS)
  ) {
    invalid(`body.retireTimeoutMs must be an integer in [0, ${MAX_TIMEOUT_MS}]`);
  }
  return {
    version,
    ...(retireTimeoutMs === undefined ? {} : { retireTimeoutMs: retireTimeoutMs as number }),
  };
}

/**
 * Normalise a refusal raised by the upstream orchestrator: a failed load
 * becomes the catalogue's `E_EXTENSION_LOAD_FAILED` with the slot and version
 * it named, anything else is passed through unchanged so an unexpected failure
 * is never disguised as a load failure.
 */
export function translateExtensionUpgradeError(error: unknown): unknown {
  if (error instanceof ExtensionUpgradeError) {
    return new NovaError('E_EXTENSION_LOAD_FAILED', error.message, {
      slotId: error.slotId,
      version: error.version,
    });
  }
  return error;
}

/**
 * One extension-slot lifecycle exposed to the control routes. The surface owns
 * the upstream registry, orchestrator and control port adapter, validates each
 * request before the lease moves and serialises mutations per slot so two
 * concurrent upgrades of the same slot cannot interleave their two-version
 * leases.
 *
 * When a lease checkpoint is configured, the surface restores committed leases
 * on startup (for slots whose configured version still matches the checkpoint
 * active version) and checkpoints every committed mutation, so an idempotent
 * replay, rollback or retire survives a restart.
 */
export class ExtensionUpgradeSurface {
  readonly #registry: ExtensionRegistry;
  readonly #orchestrator: ExtensionUpgradeOrchestrator;
  readonly #upgrade: NonNullable<ReturnType<typeof extensionUpgradesPort>['upgrade']>;
  readonly #rollback: NonNullable<ReturnType<typeof extensionUpgradesPort>['rollback']>;
  readonly #inFlight = new Set<string>();
  readonly #audit: ExtensionUpgradeAuditLog | null;
  readonly #leases: ExtensionUpgradeLeaseStore | null;

  constructor(ports: ExtensionUpgradePorts, options: ExtensionUpgradeSurfaceOptions = {}) {
    const parsed = parseExtensionUpgradePorts(ports);
    this.#audit =
      options.auditFile === undefined || options.auditFile === null
        ? null
        : new ExtensionUpgradeAuditLog({
            file: options.auditFile,
            ...(options.auditMaxBytes === undefined ? {} : { maxBytes: options.auditMaxBytes }),
            ...(options.auditKeepArchives === undefined
              ? {}
              : { keepArchives: options.auditKeepArchives }),
          });
    this.#leases =
      options.leaseFile === undefined || options.leaseFile === null
        ? null
        : new ExtensionUpgradeLeaseStore({ file: options.leaseFile });
    const restored = this.#leases === null ? {} : this.#leases.read();
    const restoreActive = new Map<string, string>();
    const restorePrevious = new Map<string, string>();
    for (const slotId of EXTENSION_SLOT_IDS) {
      const lease = restored[slotId];
      if (lease === undefined) continue;
      let configured: string | undefined;
      try {
        configured = parsed.configuredVersion(slotId);
      } catch {
        // A host that cannot name its configured version has no lease to restore;
        // the next control call reports the same failure to its caller.
        continue;
      }
      if (configured !== lease.active) continue;
      restoreActive.set(slotId, lease.active);
      restorePrevious.set(slotId, lease.retiring ?? lease.active);
    }
    this.#registry = new ExtensionRegistry(
      {
        version: (slotId) => {
          if (!EXTENSION_SLOT_IDS.includes(slotId)) return undefined;
          const previous = restorePrevious.get(slotId);
          if (previous !== undefined) {
            restorePrevious.delete(slotId);
            return previous;
          }
          const version = parsed.configuredVersion(slotId);
          if (version === undefined) return undefined;
          if (typeof version !== 'string' || !EXTENSION_VERSION_PATTERN.test(version)) {
            throw new NovaError(
              'E_INTERNAL',
              'extensionUpgrades.configuredVersion must return a version string or undefined',
              { slotId },
            );
          }
          return version;
        },
      },
      { inUse: (slotId, version) => parsed.inUse?.(slotId, version) ?? false },
    );
    for (const [slotId, active] of restoreActive) {
      this.#registry.register(slotId, active);
    }
    this.#orchestrator = new ExtensionUpgradeOrchestrator({
      registry: this.#registry,
      load: async (slotId, version) => {
        await parsed.load(slotId, version);
      },
      ...(parsed.retireTimeoutMs === undefined ? {} : { retireTimeoutMs: parsed.retireTimeoutMs }),
      ...(parsed.retirePollMs === undefined ? {} : { retirePollMs: parsed.retirePollMs }),
      ...(parsed.sleep === undefined ? {} : { sleep: parsed.sleep }),
    });
    const port = extensionUpgradesPort({ registry: this.#registry, orchestrator: this.#orchestrator });
    this.#upgrade = port.upgrade!;
    this.#rollback = port.rollback!;
  }

  #record(
    action: ExtensionUpgradeAuditAction,
    slotId: string,
    ok: boolean,
    outcome: Readonly<Record<string, unknown>>,
    error?: ExtensionUpgradeAuditError,
  ): void {
    const audit = this.#audit;
    if (audit === null) return;
    const record: ExtensionUpgradeAuditRecord = {
      action,
      slotId,
      timestamp: Date.now(),
      ok,
      outcome,
      ...(error === undefined ? {} : { error }),
      events: this.#orchestrator.getEvents(),
    };
    audit.append(record);
  }

  /**
   * Write the committed two-version lease of every known slot to the
   * checkpoint. Only successful operations call this, so a failed load cannot
   * make a never-loaded version look active after a restart.
   */
  #persistLease(): void {
    const leases = this.#leases;
    if (leases === null) return;
    const slots: Record<string, ExtensionSlotLease> = {};
    const draining = new Map<string, string>();
    for (const info of this.#registry.list()) {
      if (info.state === 'retiring') draining.set(info.slotId, info.version);
    }
    for (const info of this.#registry.list()) {
      if (info.state !== 'active') continue;
      const retiring = draining.get(info.slotId);
      slots[info.slotId] = {
        active: info.version,
        ...(retiring === undefined ? {} : { retiring }),
      };
    }
    leases.write(slots);
  }

  #assertIdle(slotId: string): void {
    if (this.#inFlight.has(slotId)) {
      throw new NovaError(
        'E_UPGRADE_IN_PROGRESS',
        `extension slot ${slotId} already has an upgrade in flight`,
        { slotId },
      );
    }
  }

  /**
   * Register, load and drain one slot onto the requested version. Returns
   * `null` when this server neither configures nor leases the slot.
   */
  async upgrade(slotId: string, body: unknown): Promise<ExtensionUpgradeOutcome | null> {
    const request = parseExtensionUpgradeBody(body);
    this.#assertIdle(slotId);
    this.#inFlight.add(slotId);
    let outcome: ExtensionUpgradeOutcome | null;
    try {
      outcome = await this.#upgrade(slotId, request);
    } catch (error) {
      this.#inFlight.delete(slotId);
      const translated = translateExtensionUpgradeError(error);
      this.#record('upgrade', slotId, false, {}, describeAuditError(translated));
      throw translated;
    }
    this.#inFlight.delete(slotId);
    if (outcome !== null) {
      this.#persistLease();
      this.#record('upgrade', slotId, true, outcome as unknown as Record<string, unknown>);
    }
    return outcome;
  }

  /** Swap the active lease back to the retiring version, if one exists. */
  async rollback(slotId: string): Promise<ExtensionRollbackOutcome | null> {
    this.#assertIdle(slotId);
    const outcome = await this.#rollback(slotId);
    if (outcome !== null) {
      this.#persistLease();
      this.#record('rollback', slotId, true, outcome as unknown as Record<string, unknown>);
    }
    return outcome;
  }

  /** Finalize a timed-out retirement once the reference guard reports it drained. */
  retire(slotId: string): ExtensionRetireResult | null {
    this.#assertIdle(slotId);
    if (
      this.#registry.resolve(slotId) === undefined &&
      this.#registry.configuredVersion(slotId) === undefined
    ) {
      return null;
    }
    const result = this.#orchestrator.retire(slotId);
    this.#persistLease();
    this.#record('retire', slotId, true, result as unknown as Record<string, unknown>);
    return result;
  }

  /**
   * Read the current two-version lease for one slot, including versions
   * revoked in this process. Known slots answer even when no lease exists.
   */
  lease(slotId: string): ExtensionLeaseView {
    if (!EXTENSION_SLOT_IDS.includes(slotId)) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} is not a known slot`, {
        slotId,
      });
    }
    let active: string | null = null;
    let retiring: string | null = null;
    const revoked: string[] = [];
    for (const info of this.#registry.list()) {
      if (info.slotId !== slotId) continue;
      if (info.state === 'active') active = info.version;
      else if (info.state === 'retiring') retiring = info.version;
      else revoked.push(info.version);
    }
    return { slotId, active, retiring, revoked };
  }

  /**
   * Read the durable audit history for one slot. Any slot in the closed
   * extension set answers even when this deployment no longer configures it,
   * because history outlives the configuration that produced it.
   */
  audit(slotId: string, limit = DEFAULT_EXTENSION_AUDIT_LIMIT): ExtensionUpgradeAuditPage {
    if (!EXTENSION_SLOT_IDS.includes(slotId)) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} is not a known slot`, {
        slotId,
      });
    }
    if (this.#audit === null) return { slotId, total: 0, entries: [] };
    return this.#audit.read(slotId, limit);
  }
}
