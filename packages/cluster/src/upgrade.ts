/**
 * Rolling-upgrade control for a NovaDB cluster node.
 *
 * The rollout sequence is the upstream `@agentix-e/db-node` orchestrator over a
 * topology-aware planner: `ClusterBatchPlanner` orders batches so learners and
 * followers go before the leader, batches are spread across failure domains and
 * an infeasible plan is refused before a node is touched. Liveness is proved by
 * `quorumHealthCheck`, which requires a voter majority plus a live leader.
 *
 * What the orchestrator cannot know is how a host actually drains, restarts and
 * observes its processes. Those are the `ClusterUpgradePorts` callbacks supplied
 * with the node configuration: `reportedVersion` is the only required port,
 * because an outcome nobody can observe is not an upgrade.
 */
import {
  ClusterBatchPlanner,
  quorumHealthCheck,
  type ClusterMember,
} from '@agentix-e/db-cluster/assemblers';
import {
  RollingUpgradeController,
  RollingUpgradeOrchestrator,
  UpgradeControlError,
  type BatchHealth,
  type BatchStrategy,
  type CanaryConfig,
  type DrainConfig,
  type IVersionProbe,
  type RollbackTrigger,
  type RollingUpgradeEvent,
  type RollingUpgradeOrchestratorOptions,
  type RollingUpgradePlan,
  type RollingUpgradeStats,
  type RollingUpgradeStatus,
  type UpgradeHook,
} from '@agentix-e/db-node/rollingupgrade';
import { NovaError, isPlainObject } from '@agentix-e/novadb-node';
import { ClusterConfigError } from './raft.ts';
import {
  ClusterUpgradeJournal,
  isTerminalUpgradePhase,
  parseUpgradeJournalSettings,
  type ClusterUpgradeJournalSettings,
  type ClusterUpgradeRecordSummary,
} from './upgrade-journal.ts';

/** Node ids accepted in upgrade plans; the same shape the cluster config enforces. */
const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PLAN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_PLAN_NODES = 256;
const MAX_TEXT_LENGTH = 256;
const MAX_BAKE_MS = 3_600_000;
const MAX_DURATION_MS = 86_400_000;
const MAX_PORT_WINDOW_MS = 600_000;
const MAX_POLL_MS = 60_000;
const RESERVED_HEALTH_CHECK = 'quorum';
const DEFAULT_MIN_BAKE_MS = 10_000;
const DEFAULT_DRAIN = Object.freeze({
  timeoutMs: 30_000,
  waitForInflight: true,
  connectionDrainMs: 5_000,
} satisfies Omit<DrainConfig, 'drainNode' | 'forceStop'>);

const BATCH_STRATEGIES: readonly BatchStrategy[] = [
  'fixed_size',
  'percentage',
  'one_by_one',
  'all_at_once',
];
const ROLLBACK_TRIGGERS: readonly RollbackTrigger[] = [
  'on_first_failure',
  'on_batch_threshold',
  'on_canary_failure',
  'on_degradation',
  'manual_only',
];
const UPGRADE_PORT_KEYS = new Set([
  'reportedVersion',
  'requestUpgrade',
  'rollback',
  'drainNode',
  'forceStop',
  'isAlive',
  'healthChecks',
  'hooks',
  'sleep',
  'minBakeMs',
]);
const PLAN_KEYS = new Set([
  'id',
  'name',
  'targetVersion',
  'nodes',
  'batchStrategy',
  'batchSize',
  'canary',
  'rollbackTrigger',
  'batchFailureThreshold',
  'drain',
  'preScript',
  'postScript',
  'allowInfeasible',
  'healthCheckNames',
  'maxDurationMs',
  'upgradeTimeoutMs',
  'upgradePollIntervalMs',
]);
const CANARY_KEYS = new Set(['fraction', 'bakeTimeMs', 'requiredChecks', 'maxCanaryNodes']);
const DRAIN_KEYS = new Set(['timeoutMs', 'waitForInflight', 'connectionDrainMs']);

/**
 * Host callbacks that turn an upgrade plan into observed reality. `drainNode`,
 * `forceStop`, `isAlive`, `healthChecks`, `hooks` and `sleep` are optional:
 * without `drainNode` the orchestrator waits `connectionDrainMs`, without
 * `isAlive` the quorum proof treats the current membership snapshot as live,
 * and without `requestUpgrade` an external deployment tool replaces processes
 * while `reportedVersion` observes the result.
 */
export interface ClusterUpgradePorts {
  readonly reportedVersion: IVersionProbe['reportedVersion'];
  readonly requestUpgrade?: NonNullable<IVersionProbe['requestUpgrade']>;
  readonly rollback?: NonNullable<IVersionProbe['rollback']>;
  readonly drainNode?: NonNullable<DrainConfig['drainNode']>;
  readonly forceStop?: NonNullable<DrainConfig['forceStop']>;
  readonly isAlive?: (member: ClusterMember) => Promise<boolean> | boolean;
  readonly healthChecks?: Readonly<Record<string, (nodeId: string) => Promise<BatchHealth>>>;
  readonly hooks?: Readonly<Record<string, UpgradeHook>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly minBakeMs?: number;
}

function expectCallback(
  record: Record<string, unknown>,
  key: string,
): ((...args: never[]) => unknown) | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'function') {
    throw new ClusterConfigError(`upgrade.${key} must be a function`);
  }
  return value as (...args: never[]) => unknown;
}

function expectCallbackTable(
  record: Record<string, unknown>,
  key: string,
): Readonly<Record<string, (...args: never[]) => unknown>> | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new ClusterConfigError(`upgrade.${key} must be an object of functions`);
  for (const [name, entry] of Object.entries(value)) {
    if (name.length === 0) throw new ClusterConfigError(`upgrade.${key} contains an empty name`);
    if (typeof entry !== 'function') {
      throw new ClusterConfigError(`upgrade.${key}.${name} must be a function`);
    }
  }
  return Object.freeze({ ...value }) as Readonly<Record<string, (...args: never[]) => unknown>>;
}

/** Validate and freeze the host upgrade ports; `reportedVersion` is mandatory. */
export function parseClusterUpgradePorts(value: unknown): ClusterUpgradePorts {
  if (!isPlainObject(value)) throw new ClusterConfigError('upgrade must be an object');
  for (const key of Object.keys(value)) {
    if (!UPGRADE_PORT_KEYS.has(key)) {
      throw new ClusterConfigError(`upgrade.${key} is not a supported field`);
    }
  }
  const reportedVersion = expectCallback(value, 'reportedVersion');
  if (reportedVersion === undefined) {
    throw new ClusterConfigError('upgrade.reportedVersion must be a function');
  }
  const requestUpgrade = expectCallback(value, 'requestUpgrade');
  const rollback = expectCallback(value, 'rollback');
  const drainNode = expectCallback(value, 'drainNode');
  const forceStop = expectCallback(value, 'forceStop');
  const isAlive = expectCallback(value, 'isAlive');
  const sleep = expectCallback(value, 'sleep');
  const healthChecks = expectCallbackTable(value, 'healthChecks');
  if (healthChecks !== undefined && Object.hasOwn(healthChecks, RESERVED_HEALTH_CHECK)) {
    throw new ClusterConfigError(`upgrade.healthChecks.${RESERVED_HEALTH_CHECK} is reserved`);
  }
  const hooks = expectCallbackTable(value, 'hooks');
  const minBakeMs = value['minBakeMs'];
  if (
    minBakeMs !== undefined &&
    (typeof minBakeMs !== 'number' ||
      !Number.isInteger(minBakeMs) ||
      minBakeMs < 0 ||
      minBakeMs > MAX_PORT_WINDOW_MS)
  ) {
    throw new ClusterConfigError(`upgrade.minBakeMs must be an integer in [0, ${MAX_PORT_WINDOW_MS}]`);
  }
  return Object.freeze({
    reportedVersion: reportedVersion as ClusterUpgradePorts['reportedVersion'],
    ...(requestUpgrade === undefined
      ? {}
      : { requestUpgrade: requestUpgrade as NonNullable<ClusterUpgradePorts['requestUpgrade']> }),
    ...(rollback === undefined
      ? {}
      : { rollback: rollback as NonNullable<ClusterUpgradePorts['rollback']> }),
    ...(drainNode === undefined
      ? {}
      : { drainNode: drainNode as NonNullable<ClusterUpgradePorts['drainNode']> }),
    ...(forceStop === undefined
      ? {}
      : { forceStop: forceStop as NonNullable<ClusterUpgradePorts['forceStop']> }),
    ...(isAlive === undefined
      ? {}
      : { isAlive: isAlive as NonNullable<ClusterUpgradePorts['isAlive']> }),
    ...(healthChecks === undefined
      ? {}
      : { healthChecks: healthChecks as NonNullable<ClusterUpgradePorts['healthChecks']> }),
    ...(hooks === undefined
      ? {}
      : { hooks: hooks as NonNullable<ClusterUpgradePorts['hooks']> }),
    ...(sleep === undefined
      ? {}
      : { sleep: sleep as NonNullable<ClusterUpgradePorts['sleep']> }),
    ...(minBakeMs === undefined ? {} : { minBakeMs: minBakeMs as number }),
  });
}

/** Topology and registered callbacks a plan request is validated against. */
export interface RollingUpgradePlanContext {
  readonly members: () => readonly ClusterMember[];
  readonly healthChecks: ReadonlySet<string>;
  readonly hooks: ReadonlySet<string>;
  readonly ports: Pick<ClusterUpgradePorts, 'drainNode' | 'forceStop'>;
  readonly minBakeMs: number;
}

/** Reject a malformed plan request with the catalogue's validation problem. */
function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function expectText(value: unknown, path: string, pattern?: RegExp): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_TEXT_LENGTH ||
    value.trim() !== value ||
    (pattern !== undefined && !pattern.test(value))
  ) {
    invalid(
      pattern === undefined
        ? `${path} must be a non-empty string up to ${MAX_TEXT_LENGTH} characters`
        : `${path} must match ${pattern}`,
    );
  }
  return value;
}

function expectInteger(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(`${path} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function expectOptionalInteger(
  value: unknown,
  path: string,
  min: number,
  max: number,
): number | undefined {
  return value === undefined ? undefined : expectInteger(value, path, min, max);
}

function expectNameList(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    invalid(`${path} must be an array of names`);
  }
  const names: string[] = [];
  for (const name of value as string[]) {
    if (name.length === 0) invalid(`${path} contains an empty name`);
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

function expectCanary(value: unknown, context: RollingUpgradePlanContext): CanaryConfig {
  if (!isPlainObject(value)) invalid('canary must be an object');
  for (const key of Object.keys(value)) {
    if (!CANARY_KEYS.has(key)) invalid(`canary.${key} is not a supported field`);
  }
  const fraction = value['fraction'];
  if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
    invalid('canary.fraction must be a number in (0, 1]');
  }
  const bakeTimeMs = expectInteger(
    value['bakeTimeMs'],
    'canary.bakeTimeMs',
    context.minBakeMs,
    MAX_BAKE_MS,
  );
  const requiredChecks = expectNameList(value['requiredChecks'], 'canary.requiredChecks');
  for (const name of requiredChecks) {
    if (!context.healthChecks.has(name)) invalid(`required check "${name}" is not registered`);
  }
  const maxCanaryNodes = expectOptionalInteger(
    value['maxCanaryNodes'],
    'canary.maxCanaryNodes',
    1,
    MAX_PLAN_NODES,
  );
  return {
    fraction,
    bakeTimeMs,
    requiredChecks,
    ...(maxCanaryNodes === undefined ? {} : { maxCanaryNodes }),
  };
}

function expectDrain(
  value: unknown,
  ports: Pick<ClusterUpgradePorts, 'drainNode' | 'forceStop'>,
): DrainConfig {
  let timeoutMs: number = DEFAULT_DRAIN.timeoutMs;
  let waitForInflight: boolean = DEFAULT_DRAIN.waitForInflight;
  let connectionDrainMs: number = DEFAULT_DRAIN.connectionDrainMs;
  if (value !== undefined) {
    if (!isPlainObject(value)) invalid('drain must be an object');
    for (const key of Object.keys(value)) {
      if (!DRAIN_KEYS.has(key)) invalid(`drain.${key} is not a supported field`);
    }
    const timeout = expectOptionalInteger(value['timeoutMs'], 'drain.timeoutMs', 1, MAX_PORT_WINDOW_MS);
    if (timeout !== undefined) timeoutMs = timeout;
    if (value['waitForInflight'] !== undefined) {
      if (typeof value['waitForInflight'] !== 'boolean') {
        invalid('drain.waitForInflight must be a boolean');
      }
      waitForInflight = value['waitForInflight'];
    }
    const drainWindow = expectOptionalInteger(
      value['connectionDrainMs'],
      'drain.connectionDrainMs',
      0,
      MAX_PORT_WINDOW_MS,
    );
    if (drainWindow !== undefined) connectionDrainMs = drainWindow;
  }
  return {
    timeoutMs,
    waitForInflight,
    connectionDrainMs,
    ...(ports.drainNode === undefined ? {} : { drainNode: ports.drainNode }),
    ...(ports.forceStop === undefined ? {} : { forceStop: ports.forceStop }),
  };
}

/**
 * Translate an operator request body into a validated `RollingUpgradePlan`.
 * Unknown keys, unknown nodes, unregistered health checks or hooks and values
 * outside their closed domains are refused before the orchestrator is called.
 */
export function parseRollingUpgradePlanRequest(
  body: unknown,
  context: RollingUpgradePlanContext,
): RollingUpgradePlan {
  if (!isPlainObject(body)) invalid('upgrade plan body must be an object');
  for (const key of Object.keys(body)) {
    if (!PLAN_KEYS.has(key)) invalid(`upgrade.${key} is not a supported field`);
  }
  const id = expectText(body['id'], 'id', PLAN_ID_PATTERN);
  const name = body['name'] === undefined ? id : expectText(body['name'], 'name');
  const targetVersion = expectText(body['targetVersion'], 'targetVersion');

  const rawNodes = body['nodes'];
  if (!Array.isArray(rawNodes) || rawNodes.length === 0 || rawNodes.length > MAX_PLAN_NODES) {
    invalid(`nodes must be an array of 1..${MAX_PLAN_NODES} node ids`);
  }
  const known = new Set(context.members().map((member) => member.id));
  const nodes: string[] = [];
  for (const [index, raw] of rawNodes.entries()) {
    const nodeId = expectText(raw, `nodes[${index}]`, NODE_ID_PATTERN);
    if (nodes.includes(nodeId)) invalid(`nodes[${index}] duplicates node ${nodeId}`);
    if (!known.has(nodeId)) invalid(`node ${nodeId} is not a member of this cluster`);
    nodes.push(nodeId);
  }

  const strategyValue = body['batchStrategy'];
  if (typeof strategyValue !== 'string' || !BATCH_STRATEGIES.includes(strategyValue as BatchStrategy)) {
    invalid(`batchStrategy must be one of ${BATCH_STRATEGIES.join(', ')}`);
  }
  const batchStrategy = strategyValue as BatchStrategy;
  if (batchStrategy === 'fixed_size' && body['batchSize'] === undefined) {
    invalid('batchSize is required for the fixed_size strategy');
  }
  const batchSize = expectOptionalInteger(
    body['batchSize'],
    'batchSize',
    1,
    batchStrategy === 'percentage' ? 100 : 1024,
  );

  const triggerValue = body['rollbackTrigger'];
  if (typeof triggerValue !== 'string' || !ROLLBACK_TRIGGERS.includes(triggerValue as RollbackTrigger)) {
    invalid(`rollbackTrigger must be one of ${ROLLBACK_TRIGGERS.join(', ')}`);
  }
  const rollbackTrigger = triggerValue as RollbackTrigger;

  const threshold = body['batchFailureThreshold'];
  if (
    threshold !== undefined &&
    (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1)
  ) {
    invalid('batchFailureThreshold must be a number in (0, 1]');
  }

  const preScript = body['preScript'] === undefined ? undefined : expectText(body['preScript'], 'preScript');
  const postScript = body['postScript'] === undefined ? undefined : expectText(body['postScript'], 'postScript');
  for (const script of [preScript, postScript]) {
    if (script !== undefined && !context.hooks.has(script)) invalid(`hook "${script}" is not registered`);
  }

  const allowInfeasible = body['allowInfeasible'];
  if (allowInfeasible !== undefined && typeof allowInfeasible !== 'boolean') {
    invalid('allowInfeasible must be a boolean');
  }

  let healthCheckNames: string[];
  if (body['healthCheckNames'] === undefined) {
    healthCheckNames = [RESERVED_HEALTH_CHECK];
  } else {
    healthCheckNames = expectNameList(body['healthCheckNames'], 'healthCheckNames');
    if (healthCheckNames.length === 0) {
      invalid('healthCheckNames must name at least one registered health check');
    }
    for (const check of healthCheckNames) {
      if (!context.healthChecks.has(check)) invalid(`health check "${check}" is not registered`);
    }
  }

  const maxDurationMs = expectOptionalInteger(body['maxDurationMs'], 'maxDurationMs', 1, MAX_DURATION_MS);
  const upgradeTimeoutMs = expectOptionalInteger(
    body['upgradeTimeoutMs'],
    'upgradeTimeoutMs',
    1,
    MAX_PORT_WINDOW_MS,
  );
  const upgradePollIntervalMs = expectOptionalInteger(
    body['upgradePollIntervalMs'],
    'upgradePollIntervalMs',
    1,
    MAX_POLL_MS,
  );

  return {
    id,
    name,
    targetVersion,
    nodes,
    batchStrategy,
    ...(batchSize === undefined ? {} : { batchSize }),
    ...(body['canary'] === undefined ? {} : { canary: expectCanary(body['canary'], context) }),
    rollbackTrigger,
    ...(threshold === undefined ? {} : { batchFailureThreshold: threshold as number }),
    drain: expectDrain(body['drain'], context.ports),
    ...(preScript === undefined ? {} : { preScript }),
    ...(postScript === undefined ? {} : { postScript }),
    ...(allowInfeasible === undefined ? {} : { allowInfeasible: allowInfeasible as boolean }),
    healthCheckNames,
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
    ...(upgradeTimeoutMs === undefined ? {} : { upgradeTimeoutMs }),
    ...(upgradePollIntervalMs === undefined ? {} : { upgradePollIntervalMs }),
  };
}

/**
 * Normalise a refusal raised by `RollingUpgradeController`: a concurrent plan
 * becomes the catalogue's `E_UPGRADE_IN_PROGRESS`, anything else is passed
 * through unchanged so an unexpected failure is never disguised as a conflict.
 */
export function translateUpgradeControlError(error: unknown): unknown {
  if (error instanceof UpgradeControlError) {
    return new NovaError('E_UPGRADE_IN_PROGRESS', error.message);
  }
  return error;
}

/** Body of `POST /control/upgrades/recover`: omitted or `{ planId }`. */
export function parseUpgradeRecoveryRequest(body: unknown): string | undefined {
  if (body === undefined) return undefined;
  if (!isPlainObject(body)) invalid('recovery body must be an object');
  for (const key of Object.keys(body)) {
    if (key !== 'planId') invalid(`recovery.${key} is not a supported field`);
  }
  const planId = body['planId'];
  return planId === undefined ? undefined : expectText(planId, 'planId', PLAN_ID_PATTERN);
}

/** Outcome of re-driving an interrupted rollout from its durable record. */
export interface ClusterUpgradeRecoveryResult {
  readonly planId: string;
  /** Nodes already recorded as completed that the recovery run short-circuits. */
  readonly skippedNodes: readonly string[];
  /** Events inherited from the interrupted snapshot and prepended to the new run. */
  readonly inheritedEvents: number;
  readonly status: RollingUpgradeStatus;
}

/** Outcome of the best-effort automatic recovery attempted by a starting node. */
export interface ClusterUpgradeAutoRecoveryReport {
  readonly attempted: boolean;
  readonly recovered: boolean;
  readonly planId?: string;
  readonly skippedNodes?: readonly string[];
  readonly inheritedEvents?: number;
  readonly error?: { readonly code: string; readonly message: string };
}

function autoRecoveryFailure(error: unknown): { readonly code: string; readonly message: string } {
  const translated = translateUpgradeControlError(error);
  if (translated instanceof NovaError) {
    return { code: translated.code, message: translated.message };
  }
  return {
    code: 'E_INTERNAL',
    message: translated instanceof Error ? translated.message : String(translated),
  };
}

interface ClusterUpgradeRecoveryState {
  readonly planId: string;
  readonly targetVersion: string;
  readonly skipped: ReadonlySet<string>;
}

/** Node ids whose last durable snapshot already marked them completed. */
function completedNodeIds(status: RollingUpgradeStatus | null): string[] {
  if (status === null) return [];
  const ids: string[] = [];
  for (const batch of status.batches) {
    for (const node of batch.nodes) {
      if (node.status === 'completed' && !ids.includes(node.nodeId)) ids.push(node.nodeId);
    }
  }
  return ids;
}

export interface ClusterUpgradeSurfaceOptions {
  readonly ports: ClusterUpgradePorts;
  /** Live membership snapshot as this node currently sees it. */
  readonly members: () => readonly ClusterMember[];
  /** Liveness used by the quorum health proof for one member. */
  readonly isAlive: (member: ClusterMember) => Promise<boolean> | boolean;
  /**
   * JSON-lines journal for plans and snapshots; `undefined` or `null` keeps
   * rollout state in memory only.
   */
  readonly journalFile?: string | null;
  /** Retention, compaction and durability tuning for the journal. */
  readonly journalSettings?: ClusterUpgradeJournalSettings;
}

/**
 * Orchestrator that announces when a run settles so the surface can capture
 * the terminal snapshot. The second microtask hop observes the rejection the
 * upstream controller records for a refused plan; without it a validation
 * failure would leave only the pre-run snapshot in the journal.
 */
class JournaledRollingUpgradeOrchestrator extends RollingUpgradeOrchestrator {
  readonly #onSettled: () => void;

  constructor(options: RollingUpgradeOrchestratorOptions, onSettled: () => void) {
    super(options);
    this.#onSettled = onSettled;
  }

  override async execute(plan: RollingUpgradePlan): Promise<RollingUpgradeStats> {
    try {
      return await super.execute(plan);
    } finally {
      this.#onSettled();
      queueMicrotask(() => {
        queueMicrotask(this.#onSettled);
      });
    }
  }
}

/**
 * One running rollout per node, exposed to the control routes. The surface
 * validates and starts plans, reads live status and forwards pause, resume and
 * rollback to the upstream controller by plan id.
 */
export class ClusterUpgradeSurface {
  readonly #controller: RollingUpgradeController;
  readonly #ports: ClusterUpgradePorts;
  readonly #members: () => readonly ClusterMember[];
  readonly #healthChecks: ReadonlySet<string>;
  readonly #hooks: ReadonlySet<string>;
  readonly #minBakeMs: number;
  readonly #journal: ClusterUpgradeJournal | null;
  readonly #eventPrefixes = new Map<string, readonly RollingUpgradeEvent[]>();
  #activePlanId: string | null = null;
  #lastRecorded: string | null = null;
  #recovery: ClusterUpgradeRecoveryState | null = null;

  constructor(options: ClusterUpgradeSurfaceOptions) {
    const { ports } = options;
    const journalSettings =
      options.journalSettings === undefined
        ? {}
        : parseUpgradeJournalSettings(options.journalSettings);
    this.#journal =
      options.journalFile === undefined || options.journalFile === null
        ? null
        : new ClusterUpgradeJournal({ file: options.journalFile, ...journalSettings });
    const capture = (): void => {
      this.#capture();
    };
    const reportedVersion: IVersionProbe['reportedVersion'] = async (nodeId) => {
      const skipped = this.#recoveryTarget(nodeId);
      if (skipped !== null) return skipped;
      capture();
      const version = await ports.reportedVersion(nodeId);
      capture();
      return version;
    };
    const requestUpgrade: IVersionProbe['requestUpgrade'] =
      ports.requestUpgrade === undefined
        ? undefined
        : async (nodeId, version) => {
            if (this.#recoveryTarget(nodeId) !== null) return;
            capture();
            const result = await ports.requestUpgrade!(nodeId, version);
            capture();
            return result;
          };
    const rollback: IVersionProbe['rollback'] =
      ports.rollback === undefined
        ? undefined
        : async (nodeId, version) => {
            capture();
            await ports.rollback!(nodeId, version);
            capture();
          };
    const drainNode: ClusterUpgradePorts['drainNode'] =
      ports.drainNode === undefined
        ? undefined
        : async (nodeId, drainOptions) => {
            if (this.#recoveryTarget(nodeId) !== null) {
              return { drained: true, inFlight: 0, queueDepth: 0 };
            }
            capture();
            const result = await ports.drainNode!(nodeId, drainOptions);
            capture();
            return result;
          };
    const forceStop: ClusterUpgradePorts['forceStop'] =
      ports.forceStop === undefined
        ? undefined
        : async (nodeId) => {
            capture();
            await ports.forceStop!(nodeId);
            capture();
          };
    const hooks: Readonly<Record<string, UpgradeHook>> | undefined =
      ports.hooks === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(ports.hooks).map(([name, hook]): [string, UpgradeHook] => [
              name,
              async (context) => {
                capture();
                await hook(context);
                capture();
              },
            ]),
          );
    const baseSleep: (ms: number) => Promise<void> =
      ports.sleep === undefined
        ? (ms) =>
            new Promise<void>((resolve) => {
              setTimeout(resolve, ms);
            })
        : ports.sleep;
    const sleep = async (ms: number): Promise<void> => {
      capture();
      await baseSleep(ms);
      capture();
    };
    const wrappedPorts: ClusterUpgradePorts = Object.freeze({
      reportedVersion,
      ...(requestUpgrade === undefined ? {} : { requestUpgrade }),
      ...(rollback === undefined ? {} : { rollback }),
      ...(drainNode === undefined ? {} : { drainNode }),
      ...(forceStop === undefined ? {} : { forceStop }),
      ...(ports.isAlive === undefined ? {} : { isAlive: ports.isAlive }),
      ...(ports.healthChecks === undefined ? {} : { healthChecks: ports.healthChecks }),
      ...(hooks === undefined ? {} : { hooks }),
      sleep,
      ...(ports.minBakeMs === undefined ? {} : { minBakeMs: ports.minBakeMs }),
    });
    const probe: IVersionProbe = {
      reportedVersion,
      ...(requestUpgrade === undefined ? {} : { requestUpgrade }),
      ...(rollback === undefined ? {} : { rollback }),
    };
    const orchestratorOptions: RollingUpgradeOrchestratorOptions = {
      probe,
      planner: new ClusterBatchPlanner(() => options.members()),
      sleep,
      ...(ports.minBakeMs === undefined ? {} : { minBakeMs: ports.minBakeMs }),
      ...(hooks === undefined ? {} : { hooks }),
    };
    const orchestrator =
      this.#journal === null
        ? new RollingUpgradeOrchestrator(orchestratorOptions)
        : new JournaledRollingUpgradeOrchestrator(orchestratorOptions, () => {
            this.#capture();
            this.#settleRecovery();
          });
    const quorum = quorumHealthCheck({
      members: () => options.members(),
      isAlive: (member) => options.isAlive(member),
    });
    orchestrator.registerHealthCheck(RESERVED_HEALTH_CHECK, async (nodeId) => {
      capture();
      const health = await quorum(nodeId);
      capture();
      return health;
    });
    for (const [name, check] of Object.entries(ports.healthChecks ?? {})) {
      orchestrator.registerHealthCheck(name, async (nodeId) => {
        capture();
        const health = await check(nodeId);
        capture();
        return health;
      });
    }
    this.#controller = new RollingUpgradeController(orchestrator);
    this.#ports = wrappedPorts;
    this.#members = options.members;
    this.#healthChecks = new Set([RESERVED_HEALTH_CHECK, ...Object.keys(ports.healthChecks ?? {})]);
    this.#hooks = new Set(Object.keys(ports.hooks ?? {}));
    this.#minBakeMs = ports.minBakeMs ?? DEFAULT_MIN_BAKE_MS;
  }

  /** Validate the request and start the plan in the background. */
  start(body: unknown): RollingUpgradeStatus {
    const plan = parseRollingUpgradePlanRequest(body, {
      members: this.#members,
      healthChecks: this.#healthChecks,
      hooks: this.#hooks,
      ports: this.#ports,
      minBakeMs: this.#minBakeMs,
    });
    this.#recovery = null;
    this.#eventPrefixes.delete(plan.id);
    const status = this.#controller.start(plan);
    if (this.#journal !== null) {
      this.#activePlanId = plan.id;
      this.#lastRecorded = null;
      this.#journal.appendPlan(plan);
      this.#record(status);
    }
    return status;
  }

  /**
   * Re-drive an interrupted rollout recorded in the journal so the controller
   * owns it again and pause, resume and rollback route to it. The named plan
   * must have a plan record; without a name the most recently active
   * non-terminal plan is chosen. Nodes whose last durable snapshot already
   * marked them completed are short-circuited: their probe reports the target
   * version and their drain and upgrade requests are not sent to the host.
   * The events of the interrupted snapshot are prepended to the recovered
   * run's events so the trajectory records both attempts. Answers `null` when
   * the journal is absent, the plan is unknown or the plan already reached a
   * terminal phase.
   */
  recover(planId?: string): ClusterUpgradeRecoveryResult | null {
    const journal = this.#journal;
    if (journal === null) return null;
    const record =
      planId === undefined ? (journal.interruptedPlans()[0] ?? null) : journal.planRecord(planId);
    if (record === null) return null;
    if (record.status !== null && isTerminalUpgradePhase(record.status.phase)) return null;
    const plan = parseRollingUpgradePlanRequest(record.plan, {
      members: this.#members,
      healthChecks: this.#healthChecks,
      hooks: this.#hooks,
      ports: this.#ports,
      minBakeMs: this.#minBakeMs,
    });
    const skippedNodes = completedNodeIds(record.status);
    const priorEvents = record.status === null ? [] : [...record.status.events];
    this.#recovery = {
      planId: plan.id,
      targetVersion: plan.targetVersion,
      skipped: new Set(skippedNodes),
    };
    let status: RollingUpgradeStatus;
    try {
      status = this.#controller.start(plan);
    } catch (error) {
      this.#recovery = null;
      throw error;
    }
    this.#activePlanId = plan.id;
    this.#lastRecorded = null;
    if (priorEvents.length === 0) this.#eventPrefixes.delete(plan.id);
    else this.#eventPrefixes.set(plan.id, priorEvents);
    this.#record(status);
    return {
      planId: plan.id,
      skippedNodes,
      inheritedEvents: priorEvents.length,
      status: this.#withEvents(status),
    };
  }

  /**
   * Best-effort recovery for a node that just started listening: re-drive the
   * most recently interrupted plan and report the outcome instead of throwing.
   * `null` means the journal is disabled so there is nothing to recover from.
   */
  autoRecover(): ClusterUpgradeAutoRecoveryReport | null {
    if (this.#journal === null) return null;
    try {
      const result = this.recover();
      if (result === null) return { attempted: true, recovered: false };
      return {
        attempted: true,
        recovered: true,
        planId: result.planId,
        skippedNodes: result.skippedNodes,
        inheritedEvents: result.inheritedEvents,
      };
    } catch (error) {
      return { attempted: true, recovered: false, error: autoRecoveryFailure(error) };
    }
  }

  /** Prepend the interrupted snapshot's events to a live status of the plan. */
  #withEvents(status: RollingUpgradeStatus): RollingUpgradeStatus {
    const prefix = this.#eventPrefixes.get(status.planId);
    if (prefix === undefined) return status;
    return { ...status, events: [...prefix, ...status.events] };
  }

  /** Target version a recovery run should report for an already completed node. */
  #recoveryTarget(nodeId: string): string | null {
    const recovery = this.#recovery;
    if (recovery === null || !recovery.skipped.has(nodeId)) return null;
    return recovery.targetVersion;
  }

  /** Drop the recovery short-circuit once the recovered run settles. */
  #settleRecovery(): void {
    this.#recovery = null;
  }

  status(planId: string): RollingUpgradeStatus | null {
    const live = this.#controller.get(planId);
    if (live !== null) {
      this.#record(live);
      return this.#withEvents(live);
    }
    return this.#journal === null ? null : this.#journal.status(planId);
  }

  async pause(planId: string): Promise<RollingUpgradeStatus | null> {
    const status = await this.#controller.pause(planId);
    if (status !== null) this.#record(status);
    return status === null ? null : this.#withEvents(status);
  }

  async resume(planId: string): Promise<RollingUpgradeStatus | null> {
    const status = await this.#controller.resume(planId);
    if (status !== null) this.#record(status);
    return status === null ? null : this.#withEvents(status);
  }

  async rollback(planId: string): Promise<RollingUpgradeStatus | null> {
    const status = await this.#controller.rollback(planId);
    if (status !== null) this.#record(status);
    return status === null ? null : this.#withEvents(status);
  }

  /** Durable plans in first-seen order with their latest recorded phase. */
  plans(): ClusterUpgradeRecordSummary[] {
    return this.#journal === null ? [] : this.#journal.summaries();
  }

  #capture(): void {
    if (this.#journal === null) return;
    // `start` sets the plan id only after the controller accepted the plan, so
    // the controller knows that id while any wrapped callback runs.
    const status = this.#controller.get(this.#activePlanId!) as RollingUpgradeStatus;
    this.#record(status);
  }

  #record(status: RollingUpgradeStatus): void {
    const journal = this.#journal;
    if (journal === null) return;
    const merged = this.#withEvents(status);
    const signature = JSON.stringify(merged);
    if (signature === this.#lastRecorded) return;
    if (journal.appendStatus(merged)) this.#lastRecorded = signature;
  }
}
