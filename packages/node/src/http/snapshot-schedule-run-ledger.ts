/**
 * Durable ledger of in-flight and finished snapshot schedule runs.
 *
 * Snapshot schedule jobs are recorded only after a capture settles, so a
 * process that dies mid-run leaves no trace of the attempt it was executing.
 * This ledger closes that gap: every run opens a `running` record before the
 * capture starts and closes it with a terminal status afterwards. Each record
 * names the schedule, the trigger, the durable run identifier and the lease
 * holder that owned the attempt.
 *
 * A run whose process died without recording a terminal status stays
 * `running` in the document. Startup and ticks recover abandoned runs: a
 * record is only kept when its owning process is still active or its run lease
 * is still live for the same holder, otherwise it is stamped `abandoned` with
 * the recovery instant. Records are retained under a bounded capacity that
 * evicts the oldest terminal records first and never drops a running record
 * while a terminal one can be evicted instead.
 *
 * Every terminal record also carries the reason it ended without a snapshot:
 * a superseded run, a lost lease, an explicit cancellation, a failed capture
 * or an abandoned attempt. `summary` aggregates those outcomes per tenant and
 * schedule so operators read cancellation and failure metrics straight from
 * the ledger. Recovery also reports a requeue decision per abandoned run so
 * the scheduler can re-arm scheduled runs at the recovery instant while
 * catchup policies, paused or removed schedules and already scheduled next
 * instants are skipped with a named reason.
 *
 * A configured retention window prunes settled records once their settlement
 * instant (`finishedAt`, or `abandonedAt` for abandoned runs) leaves the
 * window; running records and records without a settlement instant are never
 * expired. `compact` applies retention and capacity pruning with an optional
 * tenant scope and rewrites the stored document canonically when its bytes
 * differ.
 *
 * Identity is durable: run identifiers come from a persisted monotonic
 * sequence, so identifiers stay unique across restarts and across nodes that
 * share the document. Every mutation reloads the document under a cross-
 * process lock, applies the change and writes it back atomically through a
 * temporary sibling file and rename. Missing, damaged or foreign documents
 * load as an empty ledger instead of blocking the node. Documents written by
 * earlier schemas load with a `null` reason where the schema predates it and
 * are rewritten as schema 3.
 */
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { ConfigError, NovaError } from '../errors.ts';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';
import {
  SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH,
  SNAPSHOT_SCHEDULE_ID_PATTERN,
  SNAPSHOT_SCHEDULE_JOB_ID_PATTERN,
  SNAPSHOT_SCHEDULE_JOB_TRIGGERS,
} from './storage-snapshot-schedules.ts';
import type { SnapshotScheduleJobTrigger } from './storage-snapshot-schedules.ts';

/** Default file name of the run ledger under `dataDir`. */
export const SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE = 'snapshot-schedule-run-ledger.json';

/** Schema version written to the run ledger document. */
export const SNAPSHOT_SCHEDULE_RUN_LEDGER_SCHEMA = 3;

/** Schema versions accepted when loading an existing run ledger document. */
export const SNAPSHOT_SCHEDULE_RUN_LEDGER_READABLE_SCHEMAS = Object.freeze([1, 2, 3] as const);

/** Query parameters accepted by `GET /snapshots/schedules/runs/summary`. */
export const SNAPSHOT_SCHEDULE_RUN_LEDGER_SUMMARY_QUERY_KEYS: ReadonlySet<string> = new Set([
  'scheduleId',
]);

/** Query parameters accepted by `POST /snapshots/schedules/runs/:runId/cancel`. */
export const SNAPSHOT_SCHEDULE_RUN_CANCEL_QUERY_KEYS: ReadonlySet<string> = new Set(['reason']);

/** Query parameters accepted by `POST /snapshots/schedules/runs/compact`. */
export const SNAPSHOT_SCHEDULE_RUN_COMPACT_QUERY_KEYS: ReadonlySet<string> = new Set(['retentionMs']);

/** Reason recorded when an in-flight run is cancelled without an explicit reason. */
export const SNAPSHOT_SCHEDULE_RUN_CANCEL_DEFAULT_REASON = 'cancelled by operator';

/** Reason recorded when a newer trigger replaces an active run. */
export const SNAPSHOT_SCHEDULE_RUN_REPLACED_REASON = 'replaced by newer run';

/** Reason recorded when a run loses its lease before recording its result. */
export const SNAPSHOT_SCHEDULE_RUN_LEASE_LOST_REASON = 'run lease lost';

/** Reason recorded when the schedule vanished while its run was in flight. */
export const SNAPSHOT_SCHEDULE_RUN_SCHEDULE_REMOVED_REASON = 'schedule removed before completion';

/** Reason recorded when crash recovery marks a leftover run abandoned. */
export const SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON = 'owner inactive or run lease expired';

/** Closed set of recovery requeue outcomes reported by the scheduler. */
export const SNAPSHOT_SCHEDULE_RUN_REQUEUE_STATUSES = Object.freeze(['requeued', 'skipped'] as const);

/** Skip reason: only runs that started from the schedule grid are requeued. */
export const SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_TRIGGER = 'only scheduled runs are requeued';

/** Skip reason: the catchup policy backfills the abandoned grid point itself. */
export const SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_CATCHUP = 'catchup policy backfills the run';

/** Skip reason: the schedule was removed before recovery. */
export const SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_MISSING = 'schedule not found';

/** Skip reason: the schedule is paused so it is not re-armed. */
export const SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_PAUSED = 'schedule paused';

/** Skip reason: the schedule already has a later next run instant. */
export const SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_ALREADY_SCHEDULED = 'next run already scheduled';

/** Smallest retained run capacity accepted, in records. */
export const MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY = 10;

/** Largest retained run capacity accepted, in records. */
export const MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY = 4096;

/** Default retained run capacity, in records. */
export const DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY = 256;

/** Smallest retention window accepted for settled runs, in milliseconds. */
export const MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS = 60_000;

/** Largest retention window accepted for settled runs, in milliseconds. */
export const MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS = 2_592_000_000;

/** Default number of runs returned by the run ledger endpoint. */
export const DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT = 20;

/** Largest number of runs returned by the run ledger endpoint. */
export const MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT = 100;

/** Closed set of run lifecycle states recorded in the ledger. */
export const SNAPSHOT_SCHEDULE_RUN_STATUSES = Object.freeze([
  'running',
  'captured',
  'failed',
  'replaced',
  'lease_lost',
  'cancelled',
  'abandoned',
] as const);

/** Closed key set of `snapshotScheduleRunLedger`. */
export const SNAPSHOT_SCHEDULE_RUN_LEDGER_OPTION_KEYS = Object.freeze([
  'stateFile',
  'capacity',
  'retentionMs',
] as const);

/** Query parameters accepted by `GET /snapshots/schedules/runs`. */
export const SNAPSHOT_SCHEDULE_RUN_LEDGER_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'before',
  'scheduleId',
  'status',
]);

/** Durable run identifier, `r` followed by a positive decimal sequence. */
export const SNAPSHOT_SCHEDULE_RUN_ID_PATTERN = /^r[1-9][0-9]{0,15}$/;

const RUN_LEDGER_ERROR_CODE = 'E_SNAPSHOT_SCHEDULE_STATE_FAILED' as const;
const RUN_LEDGER_LABEL = 'snapshot schedule run ledger';

/** Lifecycle state of one schedule run. */
export type SnapshotScheduleRunStatus = (typeof SNAPSHOT_SCHEDULE_RUN_STATUSES)[number];

/** Raw `snapshotScheduleRunLedger` options. */
export interface SnapshotScheduleRunLedgerOptions {
  /**
   * Path of the ledger document; omitted or `null` uses
   * `<dataDir>/snapshot-schedule-run-ledger.json`.
   */
  readonly stateFile?: string | null;
  /** Retained run records, an integer in `[10, 4096]`; defaults to 256. */
  readonly capacity?: number;
  /**
   * Age in milliseconds after which settled runs are pruned, an integer in
   * `[60000, 2592000000]`; `null` or omitted keeps them until capacity trims.
   */
  readonly retentionMs?: number | null;
}

/** Validated run ledger options with defaults resolved. */
export interface ResolvedSnapshotScheduleRunLedgerOptions {
  readonly stateFile: string | null;
  readonly capacity: number;
  readonly retentionMs: number | null;
}

/** One durable snapshot schedule run record. */
export interface SnapshotScheduleRunRecord {
  readonly runId: string;
  readonly tenant: string;
  readonly scheduleId: string;
  readonly table: string;
  readonly trigger: SnapshotScheduleJobTrigger;
  readonly retryOf: string | null;
  /** Due grid instant of a `schedule` or `catchup` run, else `null`. */
  readonly scheduledFor: string | null;
  /** Lease holder identity that owned the run. */
  readonly holderId: string;
  readonly startedAt: string;
  /** When the run settled, or `null` while running or abandoned. */
  readonly finishedAt: string | null;
  /** When an abandoned run was recovered, else `null`. */
  readonly abandonedAt: string | null;
  readonly status: SnapshotScheduleRunStatus;
  /** Why the run ended without completing, or `null` for `running` and `captured`. */
  readonly reason: string | null;
  readonly snapshotId: string | null;
  readonly error: string | null;
  readonly jobId: string | null;
}

/** Input needed to open one running record. */
export interface SnapshotScheduleRunStartInput {
  readonly tenant: string;
  readonly scheduleId: string;
  readonly table: string;
  readonly trigger: SnapshotScheduleJobTrigger;
  readonly retryOf: string | null;
  /** Due grid instant in epoch milliseconds, or `null`. */
  readonly scheduledForMs?: number | null;
  readonly holderId: string;
  /** Start instant in epoch milliseconds; defaults to the ledger clock. */
  readonly startedAtMs?: number;
}

/** Terminal status a settled run transitions to. */
export type SnapshotScheduleRunCompletionStatus =
  | 'captured'
  | 'failed'
  | 'replaced'
  | 'lease_lost'
  | 'cancelled';

/** Completion reported when a run settles. */
export interface SnapshotScheduleRunCompletion {
  readonly status: SnapshotScheduleRunCompletionStatus;
  readonly snapshotId?: string | null;
  readonly error?: string | null;
  readonly jobId?: string | null;
  /** Cancellation or failure reason; rejected for `captured` completions. */
  readonly reason?: string | null;
  /** Completion instant in epoch milliseconds; defaults to the ledger clock. */
  readonly finishedAtMs?: number;
}

/** Filters accepted when listing run records. */
export interface SnapshotScheduleRunLedgerListOptions {
  readonly scheduleId?: string | null;
  readonly status?: SnapshotScheduleRunStatus | null;
  readonly limit?: number;
  readonly before?: string | null;
}

/** One cursor page of run records, newest first. */
export interface SnapshotScheduleRunLedgerPage {
  readonly runs: readonly SnapshotScheduleRunRecord[];
  readonly nextBefore: string | null;
}

/** Options accepted by `SnapshotScheduleRunLedger.summary`. */
export interface SnapshotScheduleRunLedgerSummaryOptions {
  readonly scheduleId?: string | null;
}

/** Run counts per lifecycle state with derived totals. */
export interface SnapshotScheduleRunStatusCounts {
  readonly total: number;
  readonly running: number;
  readonly captured: number;
  readonly failed: number;
  readonly replaced: number;
  readonly lease_lost: number;
  readonly cancelled: number;
  readonly abandoned: number;
  /** Runs that ended without a snapshot: `failed`, `replaced`, `lease_lost`, `cancelled` and `abandoned`. */
  readonly unsuccessful: number;
}

/** Run counts of one schedule. */
export interface SnapshotScheduleRunScheduleSummary extends SnapshotScheduleRunStatusCounts {
  readonly scheduleId: string;
}

/** One reason and how many runs carried it. */
export interface SnapshotScheduleRunReasonCount {
  readonly reason: string;
  readonly count: number;
}

/** Wall time in ms of captured runs. */
export interface SnapshotScheduleRunDurationSummary {
  readonly average: number;
  readonly max: number;
}

/** Aggregate run metrics of one tenant, optionally narrowed to a schedule. */
export interface SnapshotScheduleRunLedgerSummary extends SnapshotScheduleRunStatusCounts {
  readonly schedules: readonly SnapshotScheduleRunScheduleSummary[];
  /** Reasons ordered by count descending, then reason ascending. */
  readonly reasons: readonly SnapshotScheduleRunReasonCount[];
  /** Mean and maximum wall time of captured runs, or `null` when none captured. */
  readonly capturedDurationMs: SnapshotScheduleRunDurationSummary | null;
}

/** Parsed query string of `GET /snapshots/schedules/runs`. */
export interface SnapshotScheduleRunLedgerQuery {
  readonly limit: number;
  readonly before: string | null;
  readonly scheduleId: string | null;
  readonly status: SnapshotScheduleRunStatus | null;
}

/** Options accepted by `SnapshotScheduleRunLedger.compact`. */
export interface SnapshotScheduleRunLedgerCompactOptions {
  /** One-off retention window in ms; omitted reuses the ledger option. */
  readonly retentionMs?: number | null;
  /** Compaction instant in epoch milliseconds; defaults to the ledger clock. */
  readonly nowMs?: number;
  /** Narrow age pruning to one tenant; omitted prunes every tenant. */
  readonly tenant?: string;
}

/** Outcome of one ledger compaction pass. */
export interface SnapshotScheduleRunLedgerCompactionResult {
  /** Run records left in the ledger after compaction. */
  readonly kept: number;
  /** Identifiers of the records pruned by retention or capacity, oldest first. */
  readonly removed: readonly string[];
  /** Whether the stored document changed and was rewritten. */
  readonly rewritten: boolean;
}

/** Outcome of recovery requeue for one abandoned run. */
export type SnapshotScheduleRunRequeueStatus =
  (typeof SNAPSHOT_SCHEDULE_RUN_REQUEUE_STATUSES)[number];

/** Recovery requeue decision reported for one abandoned run. */
export interface SnapshotScheduleRunRequeue {
  readonly runId: string;
  readonly tenant: string;
  readonly scheduleId: string;
  readonly trigger: SnapshotScheduleJobTrigger;
  readonly status: SnapshotScheduleRunRequeueStatus;
  /** Why the run was not requeued, or `null` when it was requeued. */
  readonly reason: string | null;
  /** Re-armed schedule instant, or `null` when the run was skipped. */
  readonly nextRunAt: string | null;
}

/** Options accepted by `SnapshotScheduleRunLedger`. */
export interface SnapshotScheduleRunLedgerStoreOptions {
  /** Ledger document path, or `null` to keep a process-local ledger in memory. */
  readonly file?: string | null;
  /** Retained run records; defaults to 256. */
  readonly capacity?: number;
  /** Age in ms after which settled runs are pruned; `null` keeps them. */
  readonly retentionMs?: number | null;
  /** Clock returning epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Longest wait for the ledger lock in ms; defaults to the shared budget. */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover ledger lock is reclaimed in ms. */
  readonly lockStaleMs?: number;
}

interface LedgerState {
  readonly nextSequence: number;
  readonly runs: readonly SnapshotScheduleRunRecord[];
}

interface LedgerMutation<T> {
  readonly next: LedgerState | null;
  readonly result: T;
}

const EMPTY_STATE: LedgerState = Object.freeze({
  nextSequence: 1,
  runs: Object.freeze([] as SnapshotScheduleRunRecord[]),
});

const RUN_STATUS_SET: ReadonlySet<string> = new Set(SNAPSHOT_SCHEDULE_RUN_STATUSES);
const RUN_TRIGGER_SET: ReadonlySet<string> = new Set(SNAPSHOT_SCHEDULE_JOB_TRIGGERS);

let ledgerWriteSequence = 0;

function runSequence(runId: string): number {
  return Number(runId.slice(1));
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

function isoTimestamp(ms: number, label: string): string {
  if (!Number.isFinite(ms)) {
    throw new NovaError('E_VALIDATION_FAILED', `${label} must be a finite millisecond value`);
  }
  return new Date(ms).toISOString();
}

function parseStoredRun(value: unknown, schema: number): SnapshotScheduleRunRecord | null {
  if (!isPlainObject(value)) return null;
  const runId = value['runId'];
  const tenant = value['tenant'];
  const scheduleId = value['scheduleId'];
  const table = value['table'];
  const trigger = value['trigger'];
  const retryOf = value['retryOf'];
  const scheduledFor = value['scheduledFor'];
  const holderId = value['holderId'];
  const startedAt = value['startedAt'];
  const finishedAt = value['finishedAt'];
  const abandonedAt = value['abandonedAt'];
  const status = value['status'];
  const snapshotId = value['snapshotId'];
  const error = value['error'];
  const jobId = value['jobId'];
  const reason = value['reason'];
  if (typeof runId !== 'string' || !SNAPSHOT_SCHEDULE_RUN_ID_PATTERN.test(runId)) return null;
  if (typeof tenant !== 'string' || tenant.length === 0) return null;
  if (typeof scheduleId !== 'string' || !SNAPSHOT_SCHEDULE_ID_PATTERN.test(scheduleId)) return null;
  if (typeof table !== 'string' || table.length === 0) return null;
  if (typeof trigger !== 'string' || !RUN_TRIGGER_SET.has(trigger)) return null;
  if (
    retryOf !== null &&
    (typeof retryOf !== 'string' || !SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(retryOf))
  ) {
    return null;
  }
  if (scheduledFor !== null && !isTimestamp(scheduledFor)) return null;
  if (typeof holderId !== 'string' || holderId.length === 0) return null;
  if (!isTimestamp(startedAt)) return null;
  if (finishedAt !== null && !isTimestamp(finishedAt)) return null;
  if (abandonedAt !== null && !isTimestamp(abandonedAt)) return null;
  if (typeof status !== 'string' || !RUN_STATUS_SET.has(status)) return null;
  if (snapshotId !== null && (typeof snapshotId !== 'string' || snapshotId.length === 0)) {
    return null;
  }
  if (error !== null && (typeof error !== 'string' || error.length === 0)) return null;
  if (jobId !== null && (typeof jobId !== 'string' || !SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(jobId))) {
    return null;
  }
  let normalizedReason: string | null = null;
  if (schema >= 2) {
    if (reason === undefined) return null;
    if (reason !== null) {
      if (
        typeof reason !== 'string' ||
        reason.length === 0 ||
        reason.length > SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH
      ) {
        return null;
      }
      normalizedReason = reason;
    }
  }
  if (status === 'running' && normalizedReason !== null) return null;
  if (status === 'cancelled' && (schema < 3 || normalizedReason === null)) return null;
  return Object.freeze({
    runId,
    tenant,
    scheduleId,
    table,
    trigger: trigger as SnapshotScheduleJobTrigger,
    retryOf: retryOf as string | null,
    scheduledFor: scheduledFor as string | null,
    holderId,
    startedAt,
    finishedAt: finishedAt as string | null,
    abandonedAt: abandonedAt as string | null,
    status: status as SnapshotScheduleRunStatus,
    reason: normalizedReason,
    snapshotId: snapshotId as string | null,
    error: error as string | null,
    jobId: jobId as string | null,
  });
}

function parseLedgerDocument(raw: unknown): LedgerState | null {
  if (!isPlainObject(raw)) return null;
  const schema = raw['schema'];
  if (
    typeof schema !== 'number' ||
    !(SNAPSHOT_SCHEDULE_RUN_LEDGER_READABLE_SCHEMAS as readonly number[]).includes(schema)
  ) {
    return null;
  }
  const rawRuns = raw['runs'];
  if (!Array.isArray(rawRuns)) return null;
  const runs: SnapshotScheduleRunRecord[] = [];
  const seen = new Set<string>();
  for (const entry of rawRuns) {
    const record = parseStoredRun(entry, schema);
    if (record === null || seen.has(record.runId)) continue;
    seen.add(record.runId);
    runs.push(record);
  }
  let nextSequence = 1;
  const rawNext = raw['nextSequence'];
  if (typeof rawNext === 'number' && Number.isSafeInteger(rawNext) && rawNext >= 1) {
    nextSequence = rawNext;
  }
  for (const record of runs) {
    const numeric = runSequence(record.runId) + 1;
    if (numeric > nextSequence) nextSequence = numeric;
  }
  return Object.freeze({ nextSequence, runs: Object.freeze(runs) });
}

/**
 * Drop the oldest terminal records until the ledger fits its capacity.
 * Running records are lifted while a terminal record can be evicted instead;
 * when every record is still running the ledger may exceed its capacity.
 */
function trimLedgerRuns(
  runs: readonly SnapshotScheduleRunRecord[],
  capacity: number,
): readonly SnapshotScheduleRunRecord[] {
  if (runs.length <= capacity) return Object.freeze([...runs]);
  const ordered = [...runs].sort(
    (left, right) => runSequence(left.runId) - runSequence(right.runId),
  );
  const excess = ordered.length - capacity;
  const evicted = new Set<string>();
  for (const record of ordered) {
    if (evicted.size >= excess) break;
    if (record.status !== 'running') evicted.add(record.runId);
  }
  return Object.freeze(ordered.filter((record) => !evicted.has(record.runId)));
}

function isValidRetentionMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS &&
    value <= MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS
  );
}

/**
 * Drop settled records whose settlement instant (`finishedAt`, or
 * `abandonedAt` for abandoned runs) falls at or before `nowMs - retentionMs`.
 * Running records and records of other tenants (when `tenant` is set) always
 * stay; records without a settlement instant are never expired.
 */
function trimLedgerByRetention(
  runs: readonly SnapshotScheduleRunRecord[],
  nowMs: number,
  retentionMs: number | null,
  tenant?: string,
): readonly SnapshotScheduleRunRecord[] {
  if (retentionMs === null) return runs;
  const cutoffMs = nowMs - retentionMs;
  return runs.filter((record) => {
    if (record.status === 'running') return true;
    if (tenant !== undefined && record.tenant !== tenant) return true;
    const settled = record.finishedAt ?? record.abandonedAt;
    if (settled === null) return true;
    return Date.parse(settled) > cutoffMs;
  });
}

/** Apply age retention first, then capacity eviction, and keep the sequence. */
function trimLedgerState(
  state: LedgerState,
  capacity: number,
  retentionMs: number | null,
  nowMs: number,
  tenant?: string,
): LedgerState {
  const retained = trimLedgerByRetention(state.runs, nowMs, retentionMs, tenant);
  return Object.freeze({
    nextSequence: state.nextSequence,
    runs: trimLedgerRuns(retained, capacity),
  });
}

function serializeLedgerDocument(state: LedgerState): string {
  const runs = [...state.runs].sort(
    (left, right) => runSequence(left.runId) - runSequence(right.runId),
  );
  return canonicalJson({
    schema: SNAPSHOT_SCHEDULE_RUN_LEDGER_SCHEMA,
    nextSequence: state.nextSequence,
    runs,
  });
}

/** Validate `snapshotScheduleRunLedger` and resolve its defaults. */
export function parseSnapshotScheduleRunLedgerOptions(
  value: unknown,
): ResolvedSnapshotScheduleRunLedgerOptions {
  if (value === undefined) {
    return Object.freeze({
      stateFile: null,
      capacity: DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
      retentionMs: null,
    });
  }
  if (!isPlainObject(value)) {
    throw new ConfigError('snapshotScheduleRunLedger', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!(SNAPSHOT_SCHEDULE_RUN_LEDGER_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`snapshotScheduleRunLedger.${key}`, 'is not a supported option');
    }
  }
  const rawStateFile = value['stateFile'];
  let stateFile: string | null = null;
  if (rawStateFile !== undefined && rawStateFile !== null) {
    if (typeof rawStateFile !== 'string' || rawStateFile.length === 0) {
      throw new ConfigError(
        'snapshotScheduleRunLedger.stateFile',
        'must be a non-empty string or null',
      );
    }
    stateFile = rawStateFile;
  }
  let capacity = DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY;
  const rawCapacity = value['capacity'];
  if (rawCapacity !== undefined) {
    if (
      typeof rawCapacity !== 'number' ||
      !Number.isInteger(rawCapacity) ||
      rawCapacity < MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY ||
      rawCapacity > MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY
    ) {
      throw new ConfigError(
        'snapshotScheduleRunLedger.capacity',
        `must be an integer in [${MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY}, ${MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY}]`,
      );
    }
    capacity = rawCapacity;
  }
  let retentionMs: number | null = null;
  const rawRetentionMs = value['retentionMs'];
  if (rawRetentionMs !== undefined && rawRetentionMs !== null) {
    if (!isValidRetentionMs(rawRetentionMs)) {
      throw new ConfigError(
        'snapshotScheduleRunLedger.retentionMs',
        `must be null or an integer in [${MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS}, ${MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS}]`,
      );
    }
    retentionMs = rawRetentionMs;
  }
  return Object.freeze({ stateFile, capacity, retentionMs });
}

/** Parse the query of `GET /snapshots/schedules/runs`. */
export function parseSnapshotScheduleRunLedgerQuery(
  url: URL,
): SnapshotScheduleRunLedgerQuery {
  for (const key of url.searchParams.keys()) {
    if (!(SNAPSHOT_SCHEDULE_RUN_LEDGER_QUERY_KEYS as ReadonlySet<string>).has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT;
  if (rawLimit !== null) {
    const numeric = Number(rawLimit);
    if (
      !/^[0-9]+$/.test(rawLimit) ||
      !Number.isSafeInteger(numeric) ||
      numeric < 1 ||
      numeric > MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query limit must be an integer in [1, ${MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT}]`,
      );
    }
    limit = numeric;
  }
  const rawBefore = url.searchParams.get('before');
  if (rawBefore !== null && !SNAPSHOT_SCHEDULE_RUN_ID_PATTERN.test(rawBefore)) {
    throw new NovaError('E_VALIDATION_FAILED', 'query before must be a schedule run identifier');
  }
  const rawScheduleId = url.searchParams.get('scheduleId');
  if (rawScheduleId !== null && !SNAPSHOT_SCHEDULE_ID_PATTERN.test(rawScheduleId)) {
    throw new NovaError('E_VALIDATION_FAILED', 'query scheduleId must be a schedule id');
  }
  const rawStatus = url.searchParams.get('status');
  let status: SnapshotScheduleRunStatus | null = null;
  if (rawStatus !== null) {
    if (!(SNAPSHOT_SCHEDULE_RUN_STATUSES as readonly string[]).includes(rawStatus)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `unknown schedule run status ${JSON.stringify(rawStatus)}`,
      );
    }
    status = rawStatus as SnapshotScheduleRunStatus;
  }
  return Object.freeze({ limit, before: rawBefore, scheduleId: rawScheduleId, status });
}

/** Parse the query of `GET /snapshots/schedules/runs/summary`. */
export function parseSnapshotScheduleRunLedgerSummaryQuery(url: URL): string | null {
  for (const key of url.searchParams.keys()) {
    if (!(SNAPSHOT_SCHEDULE_RUN_LEDGER_SUMMARY_QUERY_KEYS as ReadonlySet<string>).has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawScheduleId = url.searchParams.get('scheduleId');
  if (rawScheduleId !== null && !SNAPSHOT_SCHEDULE_ID_PATTERN.test(rawScheduleId)) {
    throw new NovaError('E_VALIDATION_FAILED', 'query scheduleId must be a schedule id');
  }
  return rawScheduleId;
}

/** Parse the query of `POST /snapshots/schedules/runs/:runId/cancel`. */
export function parseSnapshotScheduleRunCancelQuery(url: URL): string {
  for (const key of url.searchParams.keys()) {
    if (!(SNAPSHOT_SCHEDULE_RUN_CANCEL_QUERY_KEYS as ReadonlySet<string>).has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawReason = url.searchParams.get('reason');
  if (rawReason === null) return SNAPSHOT_SCHEDULE_RUN_CANCEL_DEFAULT_REASON;
  if (rawReason.length === 0 || rawReason.length > SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query reason must be a non-empty string of at most ${SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH} characters`,
    );
  }
  return rawReason;
}

/** Parse the query of `POST /snapshots/schedules/runs/compact`. */
export function parseSnapshotScheduleRunCompactQuery(url: URL): number | null {
  for (const key of url.searchParams.keys()) {
    if (!(SNAPSHOT_SCHEDULE_RUN_COMPACT_QUERY_KEYS as ReadonlySet<string>).has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawRetention = url.searchParams.get('retentionMs');
  if (rawRetention === null) return null;
  const numeric = Number(rawRetention);
  if (!/^[0-9]+$/.test(rawRetention) || !isValidRetentionMs(numeric)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query retentionMs must be an integer in [${MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS}, ${MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS}]`,
    );
  }
  return numeric;
}

function normalizeRunReason(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (value.length === 0 || value.length > SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'schedule run reason must be a non-empty bounded string or null',
    );
  }
  return value;
}

interface MutableStatusCounts {
  running: number;
  captured: number;
  failed: number;
  replaced: number;
  lease_lost: number;
  cancelled: number;
  abandoned: number;
}

function emptyStatusCounts(): MutableStatusCounts {
  return {
    running: 0,
    captured: 0,
    failed: 0,
    replaced: 0,
    lease_lost: 0,
    cancelled: 0,
    abandoned: 0,
  };
}

function countRun(counts: MutableStatusCounts, status: SnapshotScheduleRunStatus): void {
  counts[status] += 1;
}

function finalizeStatusCounts(counts: MutableStatusCounts): SnapshotScheduleRunStatusCounts {
  const total =
    counts.running +
    counts.captured +
    counts.failed +
    counts.replaced +
    counts.lease_lost +
    counts.cancelled +
    counts.abandoned;
  return Object.freeze({
    total,
    running: counts.running,
    captured: counts.captured,
    failed: counts.failed,
    replaced: counts.replaced,
    lease_lost: counts.lease_lost,
    cancelled: counts.cancelled,
    abandoned: counts.abandoned,
    unsuccessful:
      counts.failed + counts.replaced + counts.lease_lost + counts.cancelled + counts.abandoned,
  });
}

/**
 * Durable ledger of in-flight and finished snapshot schedule runs.
 *
 * Mutations reload the document under the shared ledger lock, apply one
 * transition and write the document atomically. Reads return a consistent
 * snapshot of the last atomically renamed document.
 */
export class SnapshotScheduleRunLedger {
  readonly #file: string | null;
  readonly #capacity: number;
  readonly #retentionMs: number | null;
  readonly #now: () => number;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;
  #memory: LedgerState = EMPTY_STATE;

  constructor(options: SnapshotScheduleRunLedgerStoreOptions = {}) {
    this.#file = options.file ?? null;
    this.#capacity = options.capacity ?? DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY;
    this.#retentionMs = options.retentionMs ?? null;
    this.#now = options.now ?? Date.now;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;
    this.#lockStaleMs = options.lockStaleMs ?? DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS;
  }

  /** Open a `running` record for one schedule run and return it. */
  startRun(input: SnapshotScheduleRunStartInput): SnapshotScheduleRunRecord {
    return this.#mutate((state) => {
      const runId = `r${state.nextSequence}`;
      const startedMs = input.startedAtMs ?? this.#now();
      const record: SnapshotScheduleRunRecord = Object.freeze({
        runId,
        tenant: input.tenant,
        scheduleId: input.scheduleId,
        table: input.table,
        trigger: input.trigger,
        retryOf: input.retryOf,
        scheduledFor:
          input.scheduledForMs === undefined || input.scheduledForMs === null
            ? null
            : isoTimestamp(input.scheduledForMs, 'schedule run scheduledFor'),
        holderId: input.holderId,
        startedAt: isoTimestamp(startedMs, 'schedule run start'),
        finishedAt: null,
        abandonedAt: null,
        status: 'running' as const,
        reason: null,
        snapshotId: null,
        error: null,
        jobId: null,
      });
      return {
        next: trimLedgerState(
          { nextSequence: state.nextSequence + 1, runs: [...state.runs, record] },
          this.#capacity,
          this.#retentionMs,
          startedMs,
        ),
        result: record,
      };
    });
  }

  /**
   * Close a running record with a terminal status. Unknown identifiers answer
   * `null`; records that already settled are returned unchanged so a late
   * completion never overwrites an earlier outcome or a recovery.
   */
  completeRun(
    runId: string,
    completion: SnapshotScheduleRunCompletion,
  ): SnapshotScheduleRunRecord | null {
    return this.#mutate((state) => {
      const index = state.runs.findIndex((record) => record.runId === runId);
      if (index < 0) return { next: null, result: null };
      const existing = state.runs[index]!;
      if (existing.status !== 'running') return { next: null, result: existing };
      const reason = normalizeRunReason(completion.reason);
      if (completion.status === 'captured' && reason !== null) {
        throw new NovaError('E_VALIDATION_FAILED', 'captured schedule runs carry no reason');
      }
      if (completion.status === 'cancelled' && reason === null) {
        throw new NovaError('E_VALIDATION_FAILED', 'cancelled schedule runs require a reason');
      }
      const finishedMs = completion.finishedAtMs ?? this.#now();
      const updated: SnapshotScheduleRunRecord = Object.freeze({
        ...existing,
        status: completion.status,
        reason,
        finishedAt: isoTimestamp(finishedMs, 'schedule run finish'),
        snapshotId: completion.snapshotId ?? null,
        error: completion.error ?? null,
        jobId: completion.jobId ?? null,
      });
      const runs = [...state.runs];
      runs[index] = updated;
      return {
        next: trimLedgerState(
          { nextSequence: state.nextSequence, runs },
          this.#capacity,
          this.#retentionMs,
          finishedMs,
        ),
        result: updated,
      };
    });
  }

  /**
   * Mark unprotected `running` records as `abandoned` with one recovery
   * instant and return them. Records of other tenants, settled records and
   * records accepted by `isProtected` stay untouched; without any abandoned
   * record the document is not rewritten and the recovery instant is never
   * read, so a no-op recovery tolerates an unavailable clock.
   */
  recoverAbandoned(
    isProtected: (record: SnapshotScheduleRunRecord) => boolean,
    nowMs?: number,
    tenant?: string,
  ): readonly SnapshotScheduleRunRecord[] {
    return this.#mutate((state) => {
      const recoverable: number[] = [];
      for (let index = 0; index < state.runs.length; index += 1) {
        const record = state.runs[index]!;
        if (record.status !== 'running') continue;
        if (tenant !== undefined && record.tenant !== tenant) continue;
        if (isProtected(record)) continue;
        recoverable.push(index);
      }
      if (recoverable.length === 0) return { next: null, result: Object.freeze([]) };
      const abandonedAtMs = nowMs ?? this.#now();
      const abandonedAt = isoTimestamp(abandonedAtMs, 'schedule run recovery');
      const runs = [...state.runs];
      const abandoned = recoverable.map((index) => {
        const updated: SnapshotScheduleRunRecord = Object.freeze({
          ...runs[index]!,
          status: 'abandoned' as const,
          reason: SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON,
          abandonedAt,
        });
        runs[index] = updated;
        return updated;
      });
      return {
        next: trimLedgerState(
          { nextSequence: state.nextSequence, runs },
          this.#capacity,
          this.#retentionMs,
          abandonedAtMs,
        ),
        result: Object.freeze(abandoned),
      };
    });
  }

  /**
   * One cursor page of run records visible to `tenant`, newest identifier
   * first. `before` is an exclusive upper run identifier cursor.
   */
  list(
    tenant: string,
    options: SnapshotScheduleRunLedgerListOptions = {},
  ): SnapshotScheduleRunLedgerPage {
    const state = this.#currentState();
    const limit = options.limit ?? DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT;
    const before = options.before ?? null;
    const scheduleId = options.scheduleId ?? null;
    const status = options.status ?? null;
    const matched = state.runs.filter((record) => {
      if (record.tenant !== tenant) return false;
      if (scheduleId !== null && record.scheduleId !== scheduleId) return false;
      if (status !== null && record.status !== status) return false;
      if (before !== null && runSequence(record.runId) >= runSequence(before)) return false;
      return true;
    });
    matched.sort((left, right) => runSequence(right.runId) - runSequence(left.runId));
    const runs = Object.freeze(matched.slice(0, limit));
    const nextBefore = matched.length > limit ? runs[runs.length - 1]!.runId : null;
    return Object.freeze({ runs, nextBefore });
  }

  /**
   * Aggregate run metrics of `tenant`, optionally narrowed to one schedule:
   * counts per lifecycle state, unsuccessful and reason breakdowns, per
   * schedule rows sorted by identifier and the wall time of captured runs.
   */
  summary(
    tenant: string,
    options: SnapshotScheduleRunLedgerSummaryOptions = {},
  ): SnapshotScheduleRunLedgerSummary {
    const state = this.#currentState();
    const scheduleId = options.scheduleId ?? null;
    const counts = emptyStatusCounts();
    const perSchedule = new Map<string, MutableStatusCounts>();
    const reasons = new Map<string, number>();
    let capturedSamples = 0;
    let capturedTotal = 0;
    let capturedMax = 0;
    for (const record of state.runs) {
      if (record.tenant !== tenant) continue;
      if (scheduleId !== null && record.scheduleId !== scheduleId) continue;
      countRun(counts, record.status);
      let scheduleCounts = perSchedule.get(record.scheduleId);
      if (scheduleCounts === undefined) {
        scheduleCounts = emptyStatusCounts();
        perSchedule.set(record.scheduleId, scheduleCounts);
      }
      countRun(scheduleCounts, record.status);
      if (record.reason !== null) {
        reasons.set(record.reason, (reasons.get(record.reason) ?? 0) + 1);
      }
      if (record.status === 'captured' && record.finishedAt !== null) {
        const duration = Date.parse(record.finishedAt) - Date.parse(record.startedAt);
        capturedSamples += 1;
        capturedTotal += duration;
        if (duration > capturedMax) capturedMax = duration;
      }
    }
    const schedules = [...perSchedule.entries()]
      .sort((left, right) => left[0].localeCompare(right[0], 'en'))
      .map(([entryId, entryCounts]) =>
        Object.freeze({ scheduleId: entryId, ...finalizeStatusCounts(entryCounts) }),
      );
    const reasonCounts = [...reasons.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], 'en'))
      .map(([reason, count]) => Object.freeze({ reason, count }));
    return Object.freeze({
      ...finalizeStatusCounts(counts),
      schedules: Object.freeze(schedules),
      reasons: Object.freeze(reasonCounts),
      capturedDurationMs:
        capturedSamples === 0
          ? null
          : Object.freeze({
              average: Math.round(capturedTotal / capturedSamples),
              max: capturedMax,
            }),
    });
  }

  /**
   * Compact the ledger: drop settled records past the retention window,
   * enforce capacity and rewrite the stored document canonically when its
   * bytes differ. Running records are never pruned. With `tenant`, age
   * pruning only considers that tenant's runs; capacity and the canonical
   * rewrite stay document-wide.
   */
  compact(
    options: SnapshotScheduleRunLedgerCompactOptions = {},
  ): SnapshotScheduleRunLedgerCompactionResult {
    const retentionMs = options.retentionMs === undefined ? this.#retentionMs : options.retentionMs;
    if (retentionMs !== null && !isValidRetentionMs(retentionMs)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `schedule run ledger retentionMs must be null or an integer in [${MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS}, ${MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS}]`,
      );
    }
    const nowMs = options.nowMs ?? this.#now();
    if (!Number.isFinite(nowMs)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'schedule run ledger compaction clock must be a finite millisecond value',
      );
    }
    const tenant = options.tenant ?? undefined;
    const file = this.#file;
    if (file === null) {
      const next = trimLedgerState(this.#memory, this.#capacity, retentionMs, nowMs, tenant);
      const keptIds = new Set(next.runs.map((record) => record.runId));
      const removed = Object.freeze(
        this.#memory.runs
          .filter((record) => !keptIds.has(record.runId))
          .map((record) => record.runId),
      );
      const rewritten = next.runs.length !== this.#memory.runs.length;
      if (rewritten) this.#memory = next;
      return Object.freeze({ kept: next.runs.length, removed, rewritten });
    }
    return withExtensionLedgerLock(
      {
        file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: RUN_LEDGER_ERROR_CODE,
        label: RUN_LEDGER_LABEL,
      },
      () => {
        if (!existsSync(file)) {
          return Object.freeze({
            kept: 0,
            removed: Object.freeze([] as string[]),
            rewritten: false,
          });
        }
        const state = this.#readState(file);
        const next = trimLedgerState(state, this.#capacity, retentionMs, nowMs, tenant);
        const keptIds = new Set(next.runs.map((record) => record.runId));
        const removed = Object.freeze(
          state.runs
            .filter((record) => !keptIds.has(record.runId))
            .map((record) => record.runId),
        );
        const rewritten = readFileSync(file, 'utf8') !== serializeLedgerDocument(next);
        if (rewritten) this.#writeState(file, next);
        return Object.freeze({ kept: next.runs.length, removed, rewritten });
      },
    );
  }

  #currentState(): LedgerState {
    const file = this.#file;
    if (file === null) return this.#memory;
    return this.#readState(file);
  }

  #readState(file: string): LedgerState {
    if (!existsSync(file)) return EMPTY_STATE;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return EMPTY_STATE;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return EMPTY_STATE;
    }
    return parseLedgerDocument(parsed) ?? EMPTY_STATE;
  }

  #writeState(file: string, state: LedgerState): void {
    ledgerWriteSequence += 1;
    const temporary = `${file}.${process.pid}.${ledgerWriteSequence}.tmp`;
    const text = serializeLedgerDocument(state);
    try {
      writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw new NovaError(
        RUN_LEDGER_ERROR_CODE,
        `snapshot schedule run ledger could not be persisted: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { file },
      );
    }
  }

  #mutate<T>(action: (state: LedgerState) => LedgerMutation<T>): T {
    const file = this.#file;
    if (file === null) {
      const mutation = action(this.#memory);
      if (mutation.next !== null) this.#memory = mutation.next;
      return mutation.result;
    }
    return withExtensionLedgerLock(
      {
        file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: RUN_LEDGER_ERROR_CODE,
        label: RUN_LEDGER_LABEL,
      },
      () => {
        const mutation = action(this.#readState(file));
        if (mutation.next !== null) this.#writeState(file, mutation.next);
        return mutation.result;
      },
    );
  }
}
