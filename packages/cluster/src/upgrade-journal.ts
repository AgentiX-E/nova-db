/**
 * Durable journal for rolling upgrade plans and their lifecycle snapshots.
 *
 * The upstream `RollingUpgradeController` keeps the one live rollout per node
 * in memory: after a process restart `GET /control/upgrades/{planId}` knows
 * nothing about the plan it was running and an operator cannot read back which
 * version was rolled out to which nodes. This journal appends two record kinds
 * to `<dataDir>/cluster-upgrade-journal.jsonl` as JSON lines:
 *
 *   - `plan`: the validated plan with host callbacks stripped, written once
 *     when the rollout is accepted;
 *   - `status`: a `RollingUpgradeStatus` snapshot written whenever the
 *     observable state changes (phase, batch or event), so the latest record
 *     per plan is the durable view returned after a restart.
 *
 * Reads tolerate a missing or unreadable file, malformed or truncated lines,
 * entries whose `seq` was already seen and snapshots that no longer parse.
 * Writes are best effort: a journal that cannot be written never blocks a
 * rollout.
 *
 * Storage is bounded. Every status snapshot repeats the full event list of its
 * plan, so an append-only file grows quadratically with the number of events.
 * Once the file crosses `compactBytes` or the journal holds more than
 * `maxPlans` plans, the journal is rewritten atomically to one `plan` record
 * plus the latest `status` snapshot per retained plan; the newest `maxPlans`
 * plans are kept and sequence numbers stay monotonic. `fsync` additionally
 * syncs the file after every append and both the replacement file and its
 * directory around a compaction.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { nodeDurableFileSystem } from '@agentix-e/db-node/audit';
import type {
  BatchStrategy,
  CanaryConfig,
  RollbackTrigger,
  RollingUpgradePlan,
  RollingUpgradeStatus,
  UpgradePhase,
} from '@agentix-e/db-node/rollingupgrade';
import { isPlainObject } from '@agentix-e/novadb-node';
import { ClusterConfigError } from './raft.ts';

/** Default journal file name inside a cluster node's `dataDir`. */
export const CLUSTER_UPGRADE_JOURNAL_FILE = 'cluster-upgrade-journal.jsonl';

/** Current on-disk journal record schema. */
export const CLUSTER_UPGRADE_JOURNAL_SCHEMA = 1;

/** Plans retained after a compaction; the newest plans are kept. */
export const CLUSTER_UPGRADE_JOURNAL_DEFAULT_MAX_PLANS = 100;

/** Largest configurable plan retention count. */
export const CLUSTER_UPGRADE_JOURNAL_MAX_PLANS = 1_000;

/** Active journal byte size that triggers compaction; one MiB by default. */
export const CLUSTER_UPGRADE_JOURNAL_DEFAULT_COMPACT_BYTES = 1_048_576;

/** Smallest configurable compaction threshold. */
export const CLUSTER_UPGRADE_JOURNAL_MIN_COMPACT_BYTES = 128;

/** Largest configurable compaction threshold. */
export const CLUSTER_UPGRADE_JOURNAL_MAX_COMPACT_BYTES = 16_777_216;

const UPGRADE_PHASES: readonly UpgradePhase[] = [
  'idle',
  'validating',
  'canary',
  'rolling',
  'health_checking',
  'completing',
  'rolling_back',
  'completed',
  'failed',
  'aborted',
  'paused',
];

/** Drain settings of a plan with the host callbacks removed. */
export interface ClusterUpgradePlanDrain {
  readonly timeoutMs: number;
  readonly waitForInflight: boolean;
  readonly connectionDrainMs: number;
}

/**
 * JSON-safe view of a validated `RollingUpgradePlan`: every scalar and list
 * the operator submitted, with the `drainNode`/`forceStop` callbacks dropped
 * because functions cannot be journaled or replayed.
 */
export interface ClusterUpgradePlanRecord {
  readonly id: string;
  readonly name: string;
  readonly targetVersion: string;
  readonly nodes: readonly string[];
  readonly batchStrategy: BatchStrategy;
  readonly batchSize?: number;
  readonly canary?: CanaryConfig;
  readonly rollbackTrigger: RollbackTrigger;
  readonly batchFailureThreshold?: number;
  readonly drain?: ClusterUpgradePlanDrain;
  readonly preScript?: string;
  readonly postScript?: string;
  readonly allowInfeasible?: boolean;
  readonly healthCheckNames: readonly string[];
  readonly maxDurationMs?: number;
  readonly upgradeTimeoutMs?: number;
  readonly upgradePollIntervalMs?: number;
}

/** Journal entry written when a plan is accepted. */
export interface ClusterUpgradePlanEntry {
  readonly schema: 1;
  readonly kind: 'plan';
  readonly seq: number;
  readonly at: number;
  readonly plan: ClusterUpgradePlanRecord;
}

/** Journal entry written whenever a plan snapshot changes. */
export interface ClusterUpgradeStatusEntry {
  readonly schema: 1;
  readonly kind: 'status';
  readonly seq: number;
  readonly at: number;
  readonly planId: string;
  readonly status: RollingUpgradeStatus;
}

export type ClusterUpgradeJournalEntry = ClusterUpgradePlanEntry | ClusterUpgradeStatusEntry;

/** One durable plan as listed by `GET /control/upgrades`. */
export interface ClusterUpgradeRecordSummary {
  readonly planId: string;
  readonly targetVersion: string;
  readonly phase: UpgradePhase | null;
  readonly startedAt: number | null;
  readonly recordedAt: number;
  readonly eventCount: number;
}

/** Retention, compaction and durability tuning for the upgrade journal. */
export interface ClusterUpgradeJournalSettings {
  /** Plans retained after compaction; integer in [1, 1000], default 100. */
  readonly maxPlans?: number;
  /** Journal byte size that triggers compaction; integer in [128, 16777216], default one MiB. */
  readonly compactBytes?: number;
  /** Sync the journal file after each append and around a compaction; default false. */
  readonly fsync?: boolean;
}

export interface ClusterUpgradeJournalOptions {
  readonly file: string;
  readonly maxPlans?: number;
  readonly compactBytes?: number;
  readonly fsync?: boolean;
}

const JOURNAL_SETTING_KEYS = new Set(['maxPlans', 'compactBytes', 'fsync']);

function boundedInteger(
  value: unknown,
  path: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ClusterConfigError(`${path} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

/**
 * Validate a closed-shape `ClusterUpgradeJournalSettings` object. Omitted
 * fields keep their defaults; unknown keys and out-of-range values are refused.
 */
export function parseUpgradeJournalSettings(value: unknown): ClusterUpgradeJournalSettings {
  if (!isPlainObject(value)) {
    throw new ClusterConfigError('upgradeJournal must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!JOURNAL_SETTING_KEYS.has(key)) {
      throw new ClusterConfigError(`upgradeJournal has unknown key ${key}`);
    }
  }
  const maxPlans = boundedInteger(
    value['maxPlans'],
    'upgradeJournal.maxPlans',
    1,
    CLUSTER_UPGRADE_JOURNAL_MAX_PLANS,
  );
  const compactBytes = boundedInteger(
    value['compactBytes'],
    'upgradeJournal.compactBytes',
    CLUSTER_UPGRADE_JOURNAL_MIN_COMPACT_BYTES,
    CLUSTER_UPGRADE_JOURNAL_MAX_COMPACT_BYTES,
  );
  const fsync = value['fsync'];
  if (fsync !== undefined && typeof fsync !== 'boolean') {
    throw new ClusterConfigError('upgradeJournal.fsync must be a boolean');
  }
  return Object.freeze({
    ...(maxPlans === undefined ? {} : { maxPlans }),
    ...(compactBytes === undefined ? {} : { compactBytes }),
    ...(fsync === undefined ? {} : { fsync }),
  });
}

function fileSizeOrZero(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** Strip host callbacks from a plan so it can be journaled. */
export function toUpgradePlanRecord(plan: RollingUpgradePlan): ClusterUpgradePlanRecord {
  return {
    id: plan.id,
    name: plan.name,
    targetVersion: plan.targetVersion,
    nodes: [...plan.nodes],
    batchStrategy: plan.batchStrategy,
    ...(plan.batchSize === undefined ? {} : { batchSize: plan.batchSize }),
    ...(plan.canary === undefined
      ? {}
      : { canary: { ...plan.canary, requiredChecks: [...plan.canary.requiredChecks] } }),
    rollbackTrigger: plan.rollbackTrigger,
    ...(plan.batchFailureThreshold === undefined
      ? {}
      : { batchFailureThreshold: plan.batchFailureThreshold }),
    ...(plan.drain === undefined
      ? {}
      : {
          drain: {
            timeoutMs: plan.drain.timeoutMs,
            waitForInflight: plan.drain.waitForInflight,
            connectionDrainMs: plan.drain.connectionDrainMs,
          },
        }),
    ...(plan.preScript === undefined ? {} : { preScript: plan.preScript }),
    ...(plan.postScript === undefined ? {} : { postScript: plan.postScript }),
    ...(plan.allowInfeasible === undefined ? {} : { allowInfeasible: plan.allowInfeasible }),
    healthCheckNames: [...plan.healthCheckNames],
    ...(plan.maxDurationMs === undefined ? {} : { maxDurationMs: plan.maxDurationMs }),
    ...(plan.upgradeTimeoutMs === undefined ? {} : { upgradeTimeoutMs: plan.upgradeTimeoutMs }),
    ...(plan.upgradePollIntervalMs === undefined
      ? {}
      : { upgradePollIntervalMs: plan.upgradePollIntervalMs }),
  };
}

function isUpgradePhase(value: unknown): value is UpgradePhase {
  return typeof value === 'string' && UPGRADE_PHASES.includes(value as UpgradePhase);
}

function parsePlanRecord(value: unknown): ClusterUpgradePlanRecord | null {
  if (!isPlainObject(value)) return null;
  const id = value['id'];
  const targetVersion = value['targetVersion'];
  const nodes = value['nodes'];
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof targetVersion !== 'string') return null;
  if (!Array.isArray(nodes)) return null;
  return value as unknown as ClusterUpgradePlanRecord;
}

function parseStatusRecord(value: unknown): RollingUpgradeStatus | null {
  if (!isPlainObject(value)) return null;
  const planId = value['planId'];
  const phase = value['phase'];
  const batches = value['batches'];
  const events = value['events'];
  if (typeof planId !== 'string' || planId.length === 0) return null;
  if (!isUpgradePhase(phase)) return null;
  if (!Array.isArray(batches) || !Array.isArray(events)) return null;
  return value as unknown as RollingUpgradeStatus;
}

function parseJournalEntry(line: string): ClusterUpgradeJournalEntry | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  if (raw['schema'] !== CLUSTER_UPGRADE_JOURNAL_SCHEMA) return null;
  const seq = raw['seq'];
  const at = raw['at'];
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return null;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  const kind = raw['kind'];
  if (kind === 'plan') {
    const plan = parsePlanRecord(raw['plan']);
    return plan === null ? null : { schema: 1, kind: 'plan', seq, at, plan };
  }
  if (kind === 'status') {
    const planId = raw['planId'];
    if (typeof planId !== 'string' || planId.length === 0) return null;
    const status = parseStatusRecord(raw['status']);
    if (status === null || status.planId !== planId) return null;
    return { schema: 1, kind: 'status', seq, at, planId, status };
  }
  return null;
}

/**
 * Append-only rolling upgrade journal backed by a JSON-lines file. The class is
 * synchronous because a rollout callback captures a snapshot at the moment the
 * upstream orchestrator awaits it; a slow disk write is still bounded by one
 * small line and never blocks a plan on failure.
 */
export class ClusterUpgradeJournal {
  readonly #file: string;
  readonly #maxPlans: number;
  readonly #compactBytes: number;
  readonly #fsync: boolean;
  #nextSeq: number;
  #size: number;
  #planIds: Set<string>;

  constructor(options: ClusterUpgradeJournalOptions) {
    if (typeof options.file !== 'string' || options.file.length === 0) {
      throw new ClusterConfigError('upgradeJournalFile must be a non-empty string');
    }
    this.#file = options.file;
    const settings = parseUpgradeJournalSettings({
      ...(options.maxPlans === undefined ? {} : { maxPlans: options.maxPlans }),
      ...(options.compactBytes === undefined ? {} : { compactBytes: options.compactBytes }),
      ...(options.fsync === undefined ? {} : { fsync: options.fsync }),
    });
    this.#maxPlans = settings.maxPlans ?? CLUSTER_UPGRADE_JOURNAL_DEFAULT_MAX_PLANS;
    this.#compactBytes = settings.compactBytes ?? CLUSTER_UPGRADE_JOURNAL_DEFAULT_COMPACT_BYTES;
    this.#fsync = settings.fsync ?? false;
    const entries = this.#entries();
    this.#nextSeq = entries.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
    this.#size = fileSizeOrZero(this.#file);
    this.#planIds = new Set(
      entries
        .filter((entry): entry is ClusterUpgradePlanEntry => entry.kind === 'plan')
        .map((entry) => entry.plan.id),
    );
  }

  /** Append the accepted plan; returns `false` when the file cannot be written. */
  appendPlan(plan: RollingUpgradePlan): boolean {
    return this.#append({
      schema: 1,
      kind: 'plan',
      seq: this.#nextSeq,
      at: Date.now(),
      plan: toUpgradePlanRecord(plan),
    });
  }

  /** Append a status snapshot; returns `false` when the file cannot be written. */
  appendStatus(status: RollingUpgradeStatus): boolean {
    return this.#append({
      schema: 1,
      kind: 'status',
      seq: this.#nextSeq,
      at: Date.now(),
      planId: status.planId,
      status,
    });
  }

  /** Latest durable snapshot for a plan, or `null` when the journal has none. */
  status(planId: string): RollingUpgradeStatus | null {
    let latest: RollingUpgradeStatus | null = null;
    for (const entry of this.#entries()) {
      if (entry.kind === 'status' && entry.planId === planId) latest = entry.status;
    }
    return latest;
  }

  /** Durable plans in first-seen order with their latest snapshot summary. */
  summaries(): ClusterUpgradeRecordSummary[] {
    const plans = new Map<string, { plan: ClusterUpgradePlanRecord; at: number }>();
    const latest = new Map<string, { status: RollingUpgradeStatus; at: number }>();
    for (const entry of this.#entries()) {
      if (entry.kind === 'plan') {
        if (!plans.has(entry.plan.id)) plans.set(entry.plan.id, { plan: entry.plan, at: entry.at });
      } else {
        latest.set(entry.planId, { status: entry.status, at: entry.at });
      }
    }
    const summaries: ClusterUpgradeRecordSummary[] = [];
    for (const [planId, { plan, at }] of plans) {
      const snapshot = latest.get(planId);
      summaries.push({
        planId,
        targetVersion: plan.targetVersion,
        phase: snapshot === undefined ? null : snapshot.status.phase,
        startedAt: snapshot === undefined ? null : snapshot.status.startedAt,
        recordedAt: snapshot === undefined ? at : snapshot.at,
        eventCount: snapshot === undefined ? 0 : snapshot.status.events.length,
      });
    }
    return summaries;
  }

  #append(entry: ClusterUpgradeJournalEntry): boolean {
    const line = `${JSON.stringify(entry)}\n`;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      appendFileSync(this.#file, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      return false;
    }
    this.#size += Buffer.byteLength(line, 'utf8');
    if (this.#fsync) this.#syncFile();
    this.#nextSeq = entry.seq + 1;
    if (entry.kind === 'plan') this.#planIds.add(entry.plan.id);
    this.#compactIfNeeded();
    return true;
  }

  #syncFile(): void {
    try {
      nodeDurableFileSystem.syncFile(this.#file);
    } catch {
      // The line is already appended; durability is best effort like the write.
    }
  }

  #compactIfNeeded(): void {
    if (this.#planIds.size > this.#maxPlans || this.#size > this.#compactBytes) {
      this.#compact();
    }
  }

  /**
   * Rewrite the journal as the retained plans, each with its latest snapshot.
   * Sequence numbers of retained records are preserved and the replacement is
   * staged beside the journal and renamed over it; any failure leaves the
   * existing file untouched and the append in place.
   */
  #compact(): void {
    const entries = this.#entries();
    const plans = new Map<string, ClusterUpgradePlanEntry>();
    const order: string[] = [];
    const snapshots = new Map<string, ClusterUpgradeStatusEntry>();
    for (const entry of entries) {
      if (entry.kind === 'plan') {
        if (!plans.has(entry.plan.id)) {
          plans.set(entry.plan.id, entry);
          order.push(entry.plan.id);
        }
      } else {
        snapshots.set(entry.planId, entry);
      }
    }
    const kept = order.slice(Math.max(0, order.length - this.#maxPlans));
    const retained: ClusterUpgradeJournalEntry[] = [];
    for (const planId of kept) {
      retained.push(plans.get(planId)!);
      const snapshot = snapshots.get(planId);
      if (snapshot !== undefined) retained.push(snapshot);
    }
    retained.sort((left, right) => left.seq - right.seq);
    const text = retained.map((entry) => `${JSON.stringify(entry)}\n`).join('');
    const temp = `${this.#file}.tmp`;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
      if (this.#fsync) nodeDurableFileSystem.syncFile(temp);
      renameSync(temp, this.#file);
      if (this.#fsync) nodeDurableFileSystem.syncDirectory(dirname(this.#file));
    } catch {
      this.#discard(temp);
      return;
    }
    this.#planIds = new Set(kept);
    this.#size = Buffer.byteLength(text, 'utf8');
  }

  #discard(temp: string): void {
    try {
      unlinkSync(temp);
    } catch {
      // A leftover temporary path is inert; the next compaction rewrites it.
    }
  }

  #entries(): ClusterUpgradeJournalEntry[] {
    let text: string;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch {
      return [];
    }
    const unique = new Map<number, ClusterUpgradeJournalEntry>();
    for (const line of text.split('\n')) {
      const entry = parseJournalEntry(line);
      if (entry !== null && !unique.has(entry.seq)) unique.set(entry.seq, entry);
    }
    return [...unique.values()].sort((left, right) => left.seq - right.seq);
  }
}
