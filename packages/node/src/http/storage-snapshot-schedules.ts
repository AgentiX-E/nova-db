/**
 * Scheduled archive snapshot capture and retention policies.
 *
 * A schedule binds one table to a fixed capture interval and a retention
 * policy. Each due schedule captures a full snapshot at the currently applied
 * LSN and then tombstones snapshots that fall outside the policy. Logical
 * deletion keeps the existing recycle semantics intact: tombstoned snapshots
 * still occupy object-store space until `POST /snapshots/recycle` runs.
 *
 * Retention keeps the newest `keepLast` active snapshots regardless of age,
 * never tombstones a snapshot whose immutability lock is still active, and
 * removes older snapshots once they exceed `maxAgeSeconds` when one is
 * declared. Schedules and their run history persist under `dataDir` with mode
 * `0600`; a malformed state file is refused at construction instead of being
 * silently discarded.
 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import {
  ConfigError,
  NovaError,
  isNovaErrorCode,
  isRetryableNovaErrorCode,
} from '../errors.ts';
import { isSnapshotLocked } from './storage-snapshot-lock.ts';
import { SNAPSHOT_ID_PATTERN, type SnapshotCatalog } from './storage-snapshots.ts';
import {
  parseSnapshotScheduleRunLeaseOptions,
  type ResolvedSnapshotScheduleRunLeaseOptions,
  type SnapshotScheduleRunLeaseOptions,
} from './snapshot-schedule-runs.ts';

/** Metadata file written under the data directory. */
export const SNAPSHOT_SCHEDULES_FILE = 'snapshot-schedules.json';

/** Schema version written to the schedule metadata document. */
export const SNAPSHOT_SCHEDULES_SCHEMA = 13;

/** Schema versions accepted when loading an existing schedule document. */
export const SNAPSHOT_SCHEDULES_READABLE_SCHEMAS = Object.freeze([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
] as const);

/** Schedule job identifiers are sequential `j<number>` values. */
export const SNAPSHOT_SCHEDULE_JOB_ID_PATTERN = /^j[1-9][0-9]{0,11}$/;

/** Global upper bound on schedule jobs retained in the ledger. */
export const MAX_SNAPSHOT_SCHEDULE_JOBS = 256;

/** Legacy per-schedule job cap; schema 6 replaces it with per-status quotas. */
export const MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE = 20;

/** Smallest accepted per-status job history quota. */
export const MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT = 0;

/** Largest accepted per-status job history quota. */
export const MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT = 20;

/** Default number of successful jobs retained per schedule. */
export const DEFAULT_SNAPSHOT_SCHEDULE_SUCCESSFUL_HISTORY_LIMIT = 20;

/** Default number of failed jobs retained per schedule. */
export const DEFAULT_SNAPSHOT_SCHEDULE_FAILED_HISTORY_LIMIT = 20;

/** Closed set of concurrency policies for overlapping schedule runs. */
export const SNAPSHOT_SCHEDULE_CONCURRENCY_POLICIES = Object.freeze([
  'allow',
  'forbid',
  'replace',
] as const);

/** Default concurrency policy when a schedule does not declare one. */
export const DEFAULT_SNAPSHOT_SCHEDULE_CONCURRENCY_POLICY = 'allow' as const;

/** Smallest accepted starting deadline for a late scheduled run, in seconds. */
export const MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS = 1;

/** Largest accepted starting deadline for a late scheduled run, in seconds (one day). */
export const MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS = 86_400;

/** Default starting deadline when a schedule does not declare one (`null` waits indefinitely). */
export const DEFAULT_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS: number | null = null;

/** Smallest accepted active deadline of a schedule run, in seconds. */
export const MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS = 1;

/** Largest accepted active deadline of a schedule run, in seconds (one day). */
export const MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS = 86_400;

/** Default active deadline when a schedule does not declare one (`null` waits indefinitely). */
export const DEFAULT_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS: number | null = null;

/** Closed set of policies applied to a schedule tick that missed its starting deadline. */
export const SNAPSHOT_SCHEDULE_MISFIRE_POLICIES = Object.freeze([
  'skip',
  'fire-once',
  'catchup',
] as const);

/** Default misfire policy: a tick that missed its starting deadline is skipped. */
export const DEFAULT_SNAPSHOT_SCHEDULE_MISFIRE_POLICY = 'skip' as const;

/** Largest cumulative missed-run counter kept for one schedule. */
export const MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS = Number.MAX_SAFE_INTEGER;

/**
 * Largest number of missed grid points one `catchup` tick backfills. Grid
 * points past the cap stay due and are backfilled by later ticks, so a long
 * outage never holds the tick loop or floods the object store in one burst.
 */
export const MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS = 10;

/** Closed set of reasons recorded when a schedule is paused. */
export const SNAPSHOT_SCHEDULE_PAUSE_REASONS = Object.freeze([
  'manual',
  'missed-run-threshold',
] as const);

/** Largest retry attempt accepted for a schedule job chain. */
export const MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS = 10;

/** Default number of schedule jobs returned by the jobs endpoint. */
export const DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT = 20;

/** Largest number of schedule jobs returned by the jobs endpoint. */
export const MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT = 100;

/** Closed set of triggers that create a schedule job. */
export const SNAPSHOT_SCHEDULE_JOB_TRIGGERS = Object.freeze([
  'schedule',
  'manual',
  'retry',
  'auto',
  'catchup',
] as const);

/** Smallest accepted number of automatic retries after a failed job. */
export const MIN_SNAPSHOT_SCHEDULE_RETRY_MAX_RETRIES = 1;

/** Largest accepted number of automatic retries after a failed job. */
export const MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_RETRIES = 9;

/** Smallest accepted base delay of the automatic retry backoff, in seconds. */
export const MIN_SNAPSHOT_SCHEDULE_RETRY_BASE_DELAY_SECONDS = 1;

/** Largest accepted base delay of the automatic retry backoff, in seconds. */
export const MAX_SNAPSHOT_SCHEDULE_RETRY_BASE_DELAY_SECONDS = 3600;

/** Smallest accepted maximum delay of the automatic retry backoff, in seconds. */
export const MIN_SNAPSHOT_SCHEDULE_RETRY_MAX_DELAY_SECONDS = 1;

/** Largest accepted maximum delay of the automatic retry backoff, in seconds. */
export const MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_DELAY_SECONDS = 86_400;

/** Smallest accepted retry jitter percentage. */
export const MIN_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT = 0;

/** Largest accepted retry jitter percentage (at most half of the base delay). */
export const MAX_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT = 50;

/** Default retry jitter percentage: deterministic exponential backoff. */
export const DEFAULT_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT = 0;

/** Largest number of caller-supplied non-retryable error codes per policy. */
export const MAX_SNAPSHOT_SCHEDULE_NON_RETRYABLE_ERROR_CODES = 32;

/** Pattern of an error code accepted in `nonRetryableErrorCodes`. */
export const SNAPSHOT_SCHEDULE_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;

/** Closed key set of a `GET /snapshots/schedules/:id/jobs` query string. */
export const SNAPSHOT_SCHEDULE_JOBS_QUERY_KEYS = Object.freeze(['limit', 'before'] as const);

/** Longest cancellation reason accepted on a job or run record, in characters. */
export const SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH = 200;

/** Query parameters accepted by `DELETE /snapshots/schedules/:id/jobs/:jobId/retry`. */
export const SNAPSHOT_SCHEDULE_RETRY_CANCEL_QUERY_KEYS: ReadonlySet<string> = new Set(['reason']);

/** Reason stamped when a retry-policy edit retires a pending or legacy retry. */
export const SNAPSHOT_SCHEDULE_POLICY_CANCEL_REASON = 'retry policy changed';

/** Upper bound on capture schedules kept in one catalog. */
export const MAX_SNAPSHOT_SCHEDULES = 64;

/** Smallest accepted capture interval, in seconds. */
export const MIN_SNAPSHOT_INTERVAL_SECONDS = 1;

/** Largest accepted capture interval, in seconds (one year). */
export const MAX_SNAPSHOT_INTERVAL_SECONDS = 31_536_000;

/** Smallest accepted newest-snapshot retention count. */
export const MIN_SNAPSHOT_KEEP_LAST = 1;

/** Largest accepted newest-snapshot retention count. */
export const MAX_SNAPSHOT_KEEP_LAST = 256;

/** Smallest accepted age bound of a retention policy, in seconds. */
export const MIN_SNAPSHOT_MAX_AGE_SECONDS = 1;

/** Largest accepted age bound of a retention policy, in seconds (ten years). */
export const MAX_SNAPSHOT_MAX_AGE_SECONDS = 315_360_000;

/** Schedule identifiers are sequential `c<number>` values. */
export const SNAPSHOT_SCHEDULE_ID_PATTERN = /^c[1-9][0-9]{0,11}$/;

/** Smallest accepted background tick interval, in milliseconds. */
export const MIN_SNAPSHOT_TICK_INTERVAL_MS = 50;

/** Largest accepted background tick interval, in milliseconds (one hour). */
export const MAX_SNAPSHOT_TICK_INTERVAL_MS = 3_600_000;

/** Default background tick interval, in milliseconds (30 seconds). */
export const DEFAULT_SNAPSHOT_TICK_INTERVAL_MS = 30_000;

/** Closed key set of a `POST /snapshots/schedules` request body. */
export const SNAPSHOT_SCHEDULE_CREATE_BODY_KEYS = Object.freeze([
  'table',
  'intervalSeconds',
  'retention',
  'retryPolicy',
  'paused',
  'successfulJobsHistoryLimit',
  'failedJobsHistoryLimit',
  'concurrencyPolicy',
  'startingDeadlineSeconds',
  'activeDeadlineSeconds',
  'misfirePolicy',
  'missedRunThreshold',
] as const);

/** Closed key set of a `PATCH /snapshots/schedules/{id}` request body. */
export const SNAPSHOT_SCHEDULE_PATCH_BODY_KEYS = Object.freeze([
  'intervalSeconds',
  'retention',
  'retryPolicy',
  'successfulJobsHistoryLimit',
  'failedJobsHistoryLimit',
  'concurrencyPolicy',
  'startingDeadlineSeconds',
  'activeDeadlineSeconds',
  'misfirePolicy',
  'missedRunThreshold',
] as const);

/** Closed key set of a `POST /snapshots/retention` request body. */
export const SNAPSHOT_RETENTION_BODY_KEYS = Object.freeze(['table', 'retention'] as const);

const RETENTION_POLICY_KEYS: readonly string[] = Object.freeze(['keepLast', 'maxAgeSeconds']);
const RETRY_POLICY_KEYS: readonly string[] = Object.freeze([
  'maxRetries',
  'baseDelaySeconds',
  'maxDelaySeconds',
]);
const RETRY_POLICY_KEYS_V11: readonly string[] = Object.freeze([
  'maxRetries',
  'baseDelaySeconds',
  'maxDelaySeconds',
  'jitterPercent',
  'nonRetryableErrorCodes',
]);
const STATE_KEYS_V1: readonly string[] = Object.freeze(['schema', 'nextSequence', 'schedules']);
const STATE_KEYS_V2: readonly string[] = Object.freeze([
  'schema',
  'nextSequence',
  'schedules',
  'nextJobSequence',
  'jobs',
]);
const STATE_KEYS: readonly string[] = Object.freeze([
  'schema',
  'nextSequence',
  'nextJobSequence',
  'schedules',
  'jobs',
]);
const JOB_KEYS_V2: readonly string[] = Object.freeze([
  'jobId',
  'scheduleId',
  'tenant',
  'table',
  'trigger',
  'attempt',
  'retryOf',
  'status',
  'snapshotId',
  'error',
  'startedAt',
  'finishedAt',
]);
const JOB_KEYS_V3: readonly string[] = Object.freeze([
  'jobId',
  'scheduleId',
  'tenant',
  'table',
  'trigger',
  'attempt',
  'retryOf',
  'status',
  'snapshotId',
  'error',
  'startedAt',
  'finishedAt',
  'nextRetryAt',
]);
const JOB_KEYS: readonly string[] = Object.freeze([
  'jobId',
  'scheduleId',
  'tenant',
  'table',
  'trigger',
  'attempt',
  'retryOf',
  'status',
  'snapshotId',
  'error',
  'startedAt',
  'finishedAt',
  'nextRetryAt',
  'retryCancelledAt',
]);
const JOB_KEYS_V11: readonly string[] = Object.freeze([
  ...JOB_KEYS,
  'retrySuppressed',
]);
const JOB_KEYS_V12: readonly string[] = Object.freeze([
  ...JOB_KEYS_V11,
  'scheduledFor',
]);
const JOB_KEYS_V13: readonly string[] = Object.freeze([
  ...JOB_KEYS_V12,
  'retryCancelledReason',
]);
const JOB_STATUSES: readonly string[] = Object.freeze(['captured', 'failed']);
const SCHEDULE_KEYS_V2: readonly string[] = Object.freeze([
  'scheduleId',
  'tenant',
  'table',
  'intervalSeconds',
  'retention',
  'createdAt',
  'nextRunAt',
  'lastRunAt',
  'lastSnapshotId',
  'lastStatus',
  'lastError',
]);
const SCHEDULE_KEYS_V4: readonly string[] = Object.freeze([
  'scheduleId',
  'tenant',
  'table',
  'intervalSeconds',
  'retention',
  'retryPolicy',
  'createdAt',
  'nextRunAt',
  'lastRunAt',
  'lastSnapshotId',
  'lastStatus',
  'lastError',
]);
const SCHEDULE_KEYS_V5: readonly string[] = Object.freeze([
  'scheduleId',
  'tenant',
  'table',
  'intervalSeconds',
  'retention',
  'retryPolicy',
  'createdAt',
  'nextRunAt',
  'lastRunAt',
  'lastSnapshotId',
  'lastStatus',
  'lastError',
  'paused',
]);
const SCHEDULE_KEYS_V6: readonly string[] = Object.freeze([
  'scheduleId',
  'tenant',
  'table',
  'intervalSeconds',
  'retention',
  'retryPolicy',
  'createdAt',
  'nextRunAt',
  'lastRunAt',
  'lastSnapshotId',
  'lastStatus',
  'lastError',
  'paused',
  'successfulJobsHistoryLimit',
  'failedJobsHistoryLimit',
]);
const SCHEDULE_KEYS_V7: readonly string[] = Object.freeze([
  'scheduleId',
  'tenant',
  'table',
  'intervalSeconds',
  'retention',
  'retryPolicy',
  'createdAt',
  'nextRunAt',
  'lastRunAt',
  'lastSnapshotId',
  'lastStatus',
  'lastError',
  'paused',
  'successfulJobsHistoryLimit',
  'failedJobsHistoryLimit',
  'concurrencyPolicy',
]);
const SCHEDULE_KEYS_V8: readonly string[] = Object.freeze([
  'scheduleId',
  'tenant',
  'table',
  'intervalSeconds',
  'retention',
  'retryPolicy',
  'createdAt',
  'nextRunAt',
  'lastRunAt',
  'lastSnapshotId',
  'lastStatus',
  'lastError',
  'paused',
  'successfulJobsHistoryLimit',
  'failedJobsHistoryLimit',
  'concurrencyPolicy',
  'startingDeadlineSeconds',
]);
const SCHEDULE_KEYS_V9: readonly string[] = Object.freeze([
  'scheduleId',
  'tenant',
  'table',
  'intervalSeconds',
  'retention',
  'retryPolicy',
  'createdAt',
  'nextRunAt',
  'lastRunAt',
  'lastSnapshotId',
  'lastStatus',
  'lastError',
  'paused',
  'successfulJobsHistoryLimit',
  'failedJobsHistoryLimit',
  'concurrencyPolicy',
  'startingDeadlineSeconds',
  'activeDeadlineSeconds',
]);
const SCHEDULE_KEYS: readonly string[] = Object.freeze([
  'scheduleId',
  'tenant',
  'table',
  'intervalSeconds',
  'retention',
  'retryPolicy',
  'createdAt',
  'nextRunAt',
  'lastRunAt',
  'lastSnapshotId',
  'lastStatus',
  'lastError',
  'paused',
  'successfulJobsHistoryLimit',
  'failedJobsHistoryLimit',
  'concurrencyPolicy',
  'startingDeadlineSeconds',
  'activeDeadlineSeconds',
  'misfirePolicy',
  'missedRunCount',
  'lastMissedAt',
]);
const SCHEDULE_KEYS_V12: readonly string[] = Object.freeze([
  ...SCHEDULE_KEYS,
  'missedRunThreshold',
  'pauseReason',
]);
const SCHEDULE_STATUSES: readonly string[] = Object.freeze(['pending', 'captured', 'failed']);
const MAX_NAME_LENGTH = 256;
const MAX_TENANT_LENGTH = 64;
const MAX_SCHEDULE_ERROR_LENGTH = 1024;

/** Retention policy applied after each scheduled capture. */
export interface SnapshotRetentionPolicy {
  /** Newest active snapshots that are always retained. */
  readonly keepLast: number;
  /** Maximum age in seconds of non-newest snapshots, or `null` for no age bound. */
  readonly maxAgeSeconds: number | null;
}

/** Lifecycle status of the latest schedule run. */
export type SnapshotScheduleStatus = 'pending' | 'captured' | 'failed';

/** Behaviour when a trigger arrives while a run of the same schedule is in flight. */
export type SnapshotScheduleConcurrencyPolicy =
  (typeof SNAPSHOT_SCHEDULE_CONCURRENCY_POLICIES)[number];

/** What happens to a due scheduled tick that arrives past its starting deadline. */
export type SnapshotScheduleMisfirePolicy =
  (typeof SNAPSHOT_SCHEDULE_MISFIRE_POLICIES)[number];

/** Why a schedule is paused: an operator call or the missed-run threshold. */
export type SnapshotSchedulePauseReason =
  (typeof SNAPSHOT_SCHEDULE_PAUSE_REASONS)[number];

/** Trigger that started one schedule job. */
export type SnapshotScheduleJobTrigger = (typeof SNAPSHOT_SCHEDULE_JOB_TRIGGERS)[number];

/** Terminal status of one schedule job. */
export type SnapshotScheduleJobStatus = 'captured' | 'failed';

/** One durable schedule job record kept in the retry timeline. */
export interface SnapshotScheduleJob {
  readonly jobId: string;
  readonly scheduleId: string;
  readonly tenant: string;
  readonly table: string;
  readonly trigger: SnapshotScheduleJobTrigger;
  readonly attempt: number;
  readonly retryOf: string | null;
  readonly status: SnapshotScheduleJobStatus;
  readonly snapshotId: string | null;
  readonly error: string | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  /**
   * Grid instant a `schedule` or `catchup` job was due for; `null` for
   * `manual`, `retry` and `auto` jobs. Catch-up jobs carry the missed grid
   * point they backfill, which precedes `startedAt`.
   */
  readonly scheduledFor: string | null;
  /** When the next automatic retry is due, or `null` when none is pending. */
  readonly nextRetryAt: string | null;
  /**
   * When the automatic retry was cancelled, either by `DELETE .../retry` or by
   * a retry-policy edit that forbids or retires it, or `null` while never
   * cancelled.
   */
  readonly retryCancelledAt: string | null;
  /** Why the pending retry was cancelled, or `null` without a cancellation. */
  readonly retryCancelledReason: string | null;
  /**
   * True when the failure was classified as non-retryable at recording time
   * (by the product error catalog or the schedule's `nonRetryableErrorCodes`),
   * so no automatic retry was scheduled; manual retry stays available.
   */
  readonly retrySuppressed: boolean;
}

/** Retry policy for automatic backoff retries of failed jobs. */
export interface SnapshotScheduleRetryPolicy {
  /** Maximum automatic retries after the first failure (1..9). */
  readonly maxRetries: number;
  /** First backoff delay in seconds (1..3600). */
  readonly baseDelaySeconds: number;
  /** Cap on the exponential backoff delay in seconds (>= base, <= 86400). */
  readonly maxDelaySeconds: number;
  /** Maximum additive jitter percentage of the base delay (0..50). */
  readonly jitterPercent: number;
  /** Additional error codes whose failures never schedule an automatic retry. */
  readonly nonRetryableErrorCodes: readonly string[];
}

/** A schedule paired with a job whose automatic retry is due. */
export interface SnapshotScheduleDueRetry {
  readonly schedule: SnapshotSchedule;
  readonly job: SnapshotScheduleJob;
}

/** Execution metadata recorded with one schedule job. */
export interface SnapshotScheduleJobMeta {
  readonly trigger: SnapshotScheduleJobTrigger;
  /** Job being retried; required for `retry` jobs and rejected otherwise. */
  readonly retryOf?: string | null;
  /** Completion instant in epoch milliseconds; defaults to the run instant. */
  readonly finishedAtMs?: number;
  /**
   * Due grid instant in epoch milliseconds for `schedule` and `catchup` jobs;
   * defaults to the run instant and must not follow it. A `catchup` job
   * advances `nextRunAt` one interval past this grid point instead of past
   * the run instant.
   */
  readonly scheduledForMs?: number;
}

/** Recorded schedule job paired with the schedule it belongs to. */
export interface SnapshotScheduleJobRecordResult {
  readonly schedule: SnapshotSchedule | null;
  readonly job: SnapshotScheduleJob | null;
}

/** Options accepted when listing schedule jobs. */
export interface SnapshotScheduleJobsListOptions {
  /** Maximum jobs to return, newest first; defaults to 20. */
  readonly limit?: number;
  /** Exclusive upper job identifier cursor; omitted starts at the newest job. */
  readonly before?: string | null;
}

/** Parsed query string of `GET /snapshots/schedules/:id/jobs`. */
export interface SnapshotScheduleJobsQuery {
  readonly limit: number;
  /** Exclusive upper job identifier cursor, or `null` to start at the newest job. */
  readonly before: string | null;
}

/** One cursor page of a schedule job timeline. */
export interface SnapshotScheduleJobsPage {
  /** Jobs in descending identifier order, at most `limit` entries. */
  readonly jobs: readonly SnapshotScheduleJob[];
  /** Cursor for the next older page, or `null` when this page is the last. */
  readonly nextBefore: string | null;
}

/** Persisted capture schedule and its latest run outcome. */
export interface SnapshotSchedule {
  readonly scheduleId: string;
  readonly tenant: string;
  readonly table: string;
  readonly intervalSeconds: number;
  readonly retention: SnapshotRetentionPolicy;
  readonly retryPolicy: SnapshotScheduleRetryPolicy | null;
  readonly createdAt: string;
  readonly nextRunAt: string;
  readonly lastRunAt: string | null;
  readonly lastSnapshotId: string | null;
  readonly lastStatus: SnapshotScheduleStatus;
  readonly lastError: string | null;
  /** When true, due ticks skip this schedule and its automatic retries. */
  readonly paused: boolean;
  /** Successful jobs retained for this schedule (0..20). */
  readonly successfulJobsHistoryLimit: number;
  /** Failed jobs retained for this schedule (0..20); pending retries are protected. */
  readonly failedJobsHistoryLimit: number;
  /** How a trigger behaves while another run of this schedule is still in flight. */
  readonly concurrencyPolicy: SnapshotScheduleConcurrencyPolicy;
  /**
   * Seconds a due scheduled tick may start after `nextRunAt`; a later tick is
   * recorded as missed and rescheduled. `null` waits indefinitely.
   */
  readonly startingDeadlineSeconds: number | null;
  /**
   * Seconds a capture run may stay active before it is aborted and recorded
   * as failed; `null` lets a run finish regardless of duration.
   */
  readonly activeDeadlineSeconds: number | null;
  /** Whether a tick that missed its starting deadline is skipped, fired once late or caught up. */
  readonly misfirePolicy: SnapshotScheduleMisfirePolicy;
  /** Cumulative scheduled runs discarded or fired late past the starting deadline. */
  readonly missedRunCount: number;
  /** When the latest missed run was recorded, or `null` before the first miss. */
  readonly lastMissedAt: string | null;
  /**
   * Cumulative missed runs that automatically pause the schedule, or `null`
   * when missed runs never pause it. Evaluated whenever a misfire is recorded.
   */
  readonly missedRunThreshold: number | null;
  /** Why the schedule is paused, or `null` while it is active. */
  readonly pauseReason: SnapshotSchedulePauseReason | null;
}

/** Validated `POST /snapshots/schedules` request body. */
export interface SnapshotScheduleCreateRequest {
  readonly table: string;
  readonly intervalSeconds: number;
  readonly retention: SnapshotRetentionPolicy;
  readonly retryPolicy: SnapshotScheduleRetryPolicy | null;
  readonly paused: boolean;
  readonly successfulJobsHistoryLimit: number;
  readonly failedJobsHistoryLimit: number;
  readonly concurrencyPolicy: SnapshotScheduleConcurrencyPolicy;
  readonly startingDeadlineSeconds: number | null;
  readonly activeDeadlineSeconds: number | null;
  readonly misfirePolicy: SnapshotScheduleMisfirePolicy;
  readonly missedRunThreshold: number | null;
}

/** Validated `PATCH /snapshots/schedules/{id}` request body; absent fields stay unchanged. */
export interface SnapshotSchedulePatchRequest {
  readonly intervalSeconds?: number;
  readonly retention?: SnapshotRetentionPolicy;
  readonly retryPolicy?: SnapshotScheduleRetryPolicy | null;
  readonly successfulJobsHistoryLimit?: number;
  readonly failedJobsHistoryLimit?: number;
  readonly concurrencyPolicy?: SnapshotScheduleConcurrencyPolicy;
  readonly startingDeadlineSeconds?: number | null;
  readonly activeDeadlineSeconds?: number | null;
  readonly misfirePolicy?: SnapshotScheduleMisfirePolicy;
  readonly missedRunThreshold?: number | null;
}

/** Validated `POST /snapshots/retention` request body. */
export interface SnapshotRetentionRequest {
  readonly table: string;
  readonly policy: SnapshotRetentionPolicy;
}

/** Outcome of one schedule run used to update its persisted record. */
export type SnapshotScheduleRunOutcome =
  | { readonly snapshotId: string }
  | { readonly error: string };

/** Scheduling options accepted by `createNovaServer`. */
export interface SnapshotSchedulesOptions {
  /** Clock returning epoch milliseconds, injectable for deterministic tests. */
  readonly now?: () => number;
  /** Background tick interval in milliseconds, or `null` to disable the timer. */
  readonly autoTickMs?: number | null;
  /** Random source in `[0, 1)` for retry jitter; defaults to `Math.random`. */
  readonly random?: () => number;
  /** Cross-process run lease settings for scheduled captures. */
  readonly runLease?: SnapshotScheduleRunLeaseOptions;
}

/** Validated scheduling options with defaults resolved. */
export interface ResolvedSnapshotSchedulesOptions {
  readonly nowMs: () => number;
  readonly autoTickMs: number | null;
  readonly random: () => number;
  readonly runLease: ResolvedSnapshotScheduleRunLeaseOptions;
}

/** Options accepted by `SnapshotScheduleCatalog`. */
export interface SnapshotScheduleCatalogOptions {
  /** Path of the metadata file; omitted keeps the catalog in memory. */
  readonly file?: string | null;
  /** Random source in `[0, 1)` for retry jitter; defaults to `Math.random`. */
  readonly random?: () => number;
}

/** Snapshot fields needed to evaluate a retention policy. */
export interface SnapshotRetentionTarget {
  readonly snapshotId: string;
  readonly table: string;
  readonly createdAt: string;
  readonly lockedUntil: string | null;
}

/** Snapshot identifiers tombstoned or protected by a retention pass. */
export interface SnapshotRetentionResult {
  readonly deleted: readonly string[];
  readonly skippedLocked: readonly string[];
}

/** Structured failure reported for one scheduled capture attempt. */
export interface SnapshotScheduleRunError {
  readonly code: string;
  readonly message: string;
}

/** Result of one scheduled capture attempt reported by tick and run routes. */
export interface SnapshotScheduleRunResult {
  readonly scheduleId: string;
  readonly table: string;
  readonly status: 'captured' | 'failed';
  readonly snapshotId: string | null;
  readonly retention: SnapshotRetentionResult | null;
  readonly error: SnapshotScheduleRunError | null;
  readonly nextRunAt: string;
  readonly jobId: string;
  readonly attempt: number;
  readonly trigger: SnapshotScheduleJobTrigger;
  readonly retryOf: string | null;
  readonly scheduledFor: string | null;
  readonly nextRetryAt: string | null;
  readonly retrySuppressed: boolean;
}

interface ParsedScheduleState {
  readonly nextSequence: number;
  readonly nextJobSequence: number;
  readonly schedules: readonly SnapshotSchedule[];
  readonly jobs: readonly SnapshotScheduleJob[];
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function stateCorrupt(detail: string): never {
  throw new NovaError('E_SNAPSHOT_SCHEDULE_STATE_CORRUPT', detail);
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function rejectUnknownFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
  fail: (detail: string) => never,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(`${what}.${key} is not a supported field`);
  }
}

function parseRetentionPolicy(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): SnapshotRetentionPolicy {
  if (!isPlainObject(raw)) fail(`${path} must be an object`);
  rejectUnknownFields(raw, RETENTION_POLICY_KEYS, path, fail);
  const keepLast = raw['keepLast'];
  if (!isIntegerInRange(keepLast, MIN_SNAPSHOT_KEEP_LAST, MAX_SNAPSHOT_KEEP_LAST)) {
    fail(
      `${path}.keepLast must be an integer in [${MIN_SNAPSHOT_KEEP_LAST}, ${MAX_SNAPSHOT_KEEP_LAST}]`,
    );
  }
  const rawMaxAge = raw['maxAgeSeconds'];
  let maxAgeSeconds: number | null = null;
  if (rawMaxAge !== undefined && rawMaxAge !== null) {
    if (
      !isIntegerInRange(
        rawMaxAge,
        MIN_SNAPSHOT_MAX_AGE_SECONDS,
        MAX_SNAPSHOT_MAX_AGE_SECONDS,
      )
    ) {
      fail(
        `${path}.maxAgeSeconds must be an integer in [${MIN_SNAPSHOT_MAX_AGE_SECONDS}, ${MAX_SNAPSHOT_MAX_AGE_SECONDS}]`,
      );
    }
    maxAgeSeconds = rawMaxAge;
  }
  return Object.freeze({ keepLast, maxAgeSeconds });
}

function parseRetryPolicy(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
  schema?: number,
): SnapshotScheduleRetryPolicy {
  if (!isPlainObject(raw)) fail(`${path} must be an object`);
  const persisted = schema !== undefined;
  const extended = !persisted || schema >= 11;
  rejectUnknownFields(raw, extended ? RETRY_POLICY_KEYS_V11 : RETRY_POLICY_KEYS, path, fail);
  const maxRetries = raw['maxRetries'];
  if (
    !isIntegerInRange(
      maxRetries,
      MIN_SNAPSHOT_SCHEDULE_RETRY_MAX_RETRIES,
      MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_RETRIES,
    )
  ) {
    fail(
      `${path}.maxRetries must be an integer in [${MIN_SNAPSHOT_SCHEDULE_RETRY_MAX_RETRIES}, ${MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_RETRIES}]`,
    );
  }
  const baseDelaySeconds = raw['baseDelaySeconds'];
  if (
    !isIntegerInRange(
      baseDelaySeconds,
      MIN_SNAPSHOT_SCHEDULE_RETRY_BASE_DELAY_SECONDS,
      MAX_SNAPSHOT_SCHEDULE_RETRY_BASE_DELAY_SECONDS,
    )
  ) {
    fail(
      `${path}.baseDelaySeconds must be an integer in [${MIN_SNAPSHOT_SCHEDULE_RETRY_BASE_DELAY_SECONDS}, ${MAX_SNAPSHOT_SCHEDULE_RETRY_BASE_DELAY_SECONDS}]`,
    );
  }
  const maxDelaySeconds = raw['maxDelaySeconds'];
  if (
    !isIntegerInRange(
      maxDelaySeconds,
      MIN_SNAPSHOT_SCHEDULE_RETRY_MAX_DELAY_SECONDS,
      MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_DELAY_SECONDS,
    )
  ) {
    fail(
      `${path}.maxDelaySeconds must be an integer in [${MIN_SNAPSHOT_SCHEDULE_RETRY_MAX_DELAY_SECONDS}, ${MAX_SNAPSHOT_SCHEDULE_RETRY_MAX_DELAY_SECONDS}]`,
    );
  }
  if (maxDelaySeconds < baseDelaySeconds) {
    fail(`${path}.maxDelaySeconds must not be smaller than baseDelaySeconds`);
  }
  let jitterPercent = DEFAULT_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT;
  if (extended && schema !== undefined && !('jitterPercent' in raw)) {
    fail(`${path}.jitterPercent is required by schema ${schema}`);
  }
  const rawJitterPercent = raw['jitterPercent'];
  if (extended && rawJitterPercent !== undefined) {
    if (
      !isIntegerInRange(
        rawJitterPercent,
        MIN_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT,
        MAX_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT,
      )
    ) {
      fail(
        `${path}.jitterPercent must be an integer in [${MIN_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT}, ${MAX_SNAPSHOT_SCHEDULE_RETRY_JITTER_PERCENT}]`,
      );
    }
    jitterPercent = rawJitterPercent;
  }
  const nonRetryableErrorCodes: string[] = [];
  if (extended && schema !== undefined && !('nonRetryableErrorCodes' in raw)) {
    fail(`${path}.nonRetryableErrorCodes is required by schema ${schema}`);
  }
  const rawCodes = raw['nonRetryableErrorCodes'];
  if (extended && rawCodes !== undefined) {
    if (!Array.isArray(rawCodes)) {
      fail(`${path}.nonRetryableErrorCodes must be an array of error codes`);
    }
    if (rawCodes.length > MAX_SNAPSHOT_SCHEDULE_NON_RETRYABLE_ERROR_CODES) {
      fail(
        `${path}.nonRetryableErrorCodes must contain at most ${MAX_SNAPSHOT_SCHEDULE_NON_RETRYABLE_ERROR_CODES} codes`,
      );
    }
    const seen = new Set<string>();
    for (const code of rawCodes) {
      if (typeof code !== 'string' || !SNAPSHOT_SCHEDULE_ERROR_CODE_PATTERN.test(code)) {
        fail(`${path}.nonRetryableErrorCodes must contain valid error codes`);
      }
      if (seen.has(code)) {
        fail(`${path}.nonRetryableErrorCodes must not contain duplicate codes`);
      }
      seen.add(code);
      nonRetryableErrorCodes.push(code);
    }
    nonRetryableErrorCodes.sort();
  }
  return Object.freeze({
    maxRetries,
    baseDelaySeconds,
    maxDelaySeconds,
    jitterPercent,
    nonRetryableErrorCodes: Object.freeze(nonRetryableErrorCodes),
  });
}

/**
 * Exponential backoff delay before the next automatic retry. A failed job at
 * attempt `n` waits `baseDelaySeconds * 2^(n-1)` seconds, capped by
 * `maxDelaySeconds`, plus a bounded additive jitter of
 * `jitterPercent` percent of that base delay.
 */
export function snapshotScheduleRetryDelayMs(
  policy: SnapshotScheduleRetryPolicy,
  attempt: number,
  jitterSample = 0,
): number {
  if (!isIntegerInRange(attempt, 1, MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS)) {
    invalid(
      `schedule retry attempt must be an integer in [1, ${MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS}]`,
    );
  }
  if (!Number.isFinite(jitterSample) || jitterSample < 0 || jitterSample >= 1) {
    invalid('schedule retry jitter sample must be a number in [0, 1)');
  }
  const cap = policy.maxDelaySeconds * 1000;
  const base = Math.min(cap, policy.baseDelaySeconds * 1000 * 2 ** (attempt - 1));
  const jitter = Math.floor((base * policy.jitterPercent * jitterSample) / 100);
  return Math.min(cap, base + jitter);
}

/**
 * Classify one recorded schedule failure. A caller-supplied
 * `nonRetryableErrorCodes` entry always suppresses retries; otherwise codes
 * present in the product error catalog follow its `retryable` flag and
 * unknown or unprefixed failures stay retryable.
 */
export function isSnapshotScheduleRetryableFailure(
  error: string,
  policy: SnapshotScheduleRetryPolicy | null,
): boolean {
  const colon = error.indexOf(':');
  const code = colon === -1 ? error : error.slice(0, colon);
  if (!SNAPSHOT_SCHEDULE_ERROR_CODE_PATTERN.test(code)) return true;
  if (policy !== null && policy.nonRetryableErrorCodes.includes(code)) return false;
  if (isNovaErrorCode(code)) return isRetryableNovaErrorCode(code);
  return true;
}

function sameRetryPolicy(
  left: SnapshotScheduleRetryPolicy | null,
  right: SnapshotScheduleRetryPolicy | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.maxRetries === right.maxRetries &&
    left.baseDelaySeconds === right.baseDelaySeconds &&
    left.maxDelaySeconds === right.maxDelaySeconds &&
    left.jitterPercent === right.jitterPercent &&
    left.nonRetryableErrorCodes.length === right.nonRetryableErrorCodes.length &&
    left.nonRetryableErrorCodes.every((code, index) => code === right.nonRetryableErrorCodes[index])
  );
}

/**
 * Re-evaluate the job timeline of one schedule after its retry policy changed.
 * Pending retries are rescheduled from the job `finishedAt` under the new
 * policy; pending retries the new policy does not allow, as well as failed
 * jobs that were never pending and never cancelled, are stamped with
 * `retryCancelledAt` at `max(nowMs, finishedAt)` so they stay terminal under
 * any later policy. Failures classified as non-retryable by the new policy
 * are marked `retrySuppressed` instead. Already cancelled, suppressed, retried
 * parent and captured jobs are never revived.
 */
function retimeScheduleJobsOnPolicyEdit(
  jobs: readonly SnapshotScheduleJob[],
  scheduleId: string,
  policy: SnapshotScheduleRetryPolicy | null,
  nowMs: number,
  sampleRandom: () => number,
): readonly SnapshotScheduleJob[] {
  const retriedParents = new Set<string>();
  for (const job of jobs) {
    if (job.retryOf !== null) retriedParents.add(job.retryOf);
  }
  return jobs.map((job) => {
    if (job.scheduleId !== scheduleId || job.status !== 'failed') return job;
    if (job.retrySuppressed) return job;
    if (job.nextRetryAt !== null) {
      if (policy === null || job.attempt > policy.maxRetries) {
        return Object.freeze({
          ...job,
          nextRetryAt: null,
          retryCancelledAt: new Date(Math.max(nowMs, Date.parse(job.finishedAt))).toISOString(),
          retryCancelledReason: SNAPSHOT_SCHEDULE_POLICY_CANCEL_REASON,
        });
      }
      if (!isSnapshotScheduleRetryableFailure(job.error!, policy)) {
        return Object.freeze({
          ...job,
          nextRetryAt: null,
          retryCancelledAt: null,
          retrySuppressed: true,
        });
      }
      const sample = policy.jitterPercent === 0 ? 0 : sampleRandom();
      return Object.freeze({
        ...job,
        nextRetryAt: new Date(
          Date.parse(job.finishedAt) +
            snapshotScheduleRetryDelayMs(policy, job.attempt, sample),
        ).toISOString(),
      });
    }
    if (job.retryCancelledAt !== null || retriedParents.has(job.jobId)) return job;
    if (!isSnapshotScheduleRetryableFailure(job.error!, policy)) {
      return Object.freeze({ ...job, retrySuppressed: true });
    }
    return Object.freeze({
      ...job,
      retryCancelledAt: new Date(Math.max(nowMs, Date.parse(job.finishedAt))).toISOString(),
      retryCancelledReason: SNAPSHOT_SCHEDULE_POLICY_CANCEL_REASON,
    });
  });
}

function parseHistoryLimit(
  raw: unknown,
  path: string,
  fallback: number,
  fail: (detail: string) => never,
): number {
  if (raw === undefined) return fallback;
  if (
    !isIntegerInRange(
      raw,
      MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
      MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT,
    )
  ) {
    fail(
      `${path} must be an integer in [${MIN_SNAPSHOT_SCHEDULE_HISTORY_LIMIT}, ${MAX_SNAPSHOT_SCHEDULE_HISTORY_LIMIT}]`,
    );
  }
  return raw;
}

function parseConcurrencyPolicy(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): SnapshotScheduleConcurrencyPolicy {
  if (
    typeof raw !== 'string' ||
    !(SNAPSHOT_SCHEDULE_CONCURRENCY_POLICIES as readonly string[]).includes(raw)
  ) {
    fail(
      `${path} must be one of ${SNAPSHOT_SCHEDULE_CONCURRENCY_POLICIES.join(', ')}`,
    );
  }
  return raw as SnapshotScheduleConcurrencyPolicy;
}

function parseStartingDeadlineSeconds(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): number | null {
  if (raw === null) return null;
  if (
    !isIntegerInRange(
      raw,
      MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
      MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
    )
  ) {
    fail(
      `${path} must be null or an integer in [${MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS}, ${MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS}]`,
    );
  }
  return raw;
}

function parseActiveDeadlineSeconds(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): number | null {
  if (raw === null) return null;
  if (
    !isIntegerInRange(
      raw,
      MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
      MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
    )
  ) {
    fail(
      `${path} must be null or an integer in [${MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS}, ${MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS}]`,
    );
  }
  return raw;
}

function parseMisfirePolicy(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): SnapshotScheduleMisfirePolicy {
  if (
    typeof raw !== 'string' ||
    !(SNAPSHOT_SCHEDULE_MISFIRE_POLICIES as readonly string[]).includes(raw)
  ) {
    fail(`${path} must be one of ${SNAPSHOT_SCHEDULE_MISFIRE_POLICIES.join(', ')}`);
  }
  return raw as SnapshotScheduleMisfirePolicy;
}

function parseMissedRunThreshold(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): number | null {
  if (raw === null) return null;
  if (!isIntegerInRange(raw, 1, MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS)) {
    fail(`${path} must be null or an integer in [1, ${MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS}]`);
  }
  return raw;
}

function parsePauseReason(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): SnapshotSchedulePauseReason | null {
  if (raw === null) return null;
  if (
    typeof raw !== 'string' ||
    !(SNAPSHOT_SCHEDULE_PAUSE_REASONS as readonly string[]).includes(raw)
  ) {
    fail(`${path} must be null or one of ${SNAPSHOT_SCHEDULE_PAUSE_REASONS.join(', ')}`);
  }
  return raw as SnapshotSchedulePauseReason;
}

/** Validate the closed `POST /snapshots/schedules` request body. */
export function parseSnapshotScheduleCreateBody(body: unknown): SnapshotScheduleCreateRequest {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  rejectUnknownFields(body, SNAPSHOT_SCHEDULE_CREATE_BODY_KEYS, 'body', invalid);
  const table = body['table'];
  if (!isBoundedString(table, MAX_NAME_LENGTH)) {
    invalid('body.table must be a non-empty string');
  }
  const intervalSeconds = body['intervalSeconds'];
  if (
    !isIntegerInRange(
      intervalSeconds,
      MIN_SNAPSHOT_INTERVAL_SECONDS,
      MAX_SNAPSHOT_INTERVAL_SECONDS,
    )
  ) {
    invalid(
      `body.intervalSeconds must be an integer in [${MIN_SNAPSHOT_INTERVAL_SECONDS}, ${MAX_SNAPSHOT_INTERVAL_SECONDS}]`,
    );
  }
  const retention = parseRetentionPolicy(body['retention'], 'body.retention', invalid);
  const rawRetryPolicy = body['retryPolicy'];
  const retryPolicy =
    rawRetryPolicy === undefined || rawRetryPolicy === null
      ? null
      : parseRetryPolicy(rawRetryPolicy, 'body.retryPolicy', invalid);
  const rawPaused = body['paused'];
  if (rawPaused !== undefined && typeof rawPaused !== 'boolean') {
    invalid('body.paused must be a boolean');
  }
  const paused = rawPaused === true;
  const successfulJobsHistoryLimit = parseHistoryLimit(
    body['successfulJobsHistoryLimit'],
    'body.successfulJobsHistoryLimit',
    DEFAULT_SNAPSHOT_SCHEDULE_SUCCESSFUL_HISTORY_LIMIT,
    invalid,
  );
  const failedJobsHistoryLimit = parseHistoryLimit(
    body['failedJobsHistoryLimit'],
    'body.failedJobsHistoryLimit',
    DEFAULT_SNAPSHOT_SCHEDULE_FAILED_HISTORY_LIMIT,
    invalid,
  );
  const rawConcurrencyPolicy = body['concurrencyPolicy'];
  const concurrencyPolicy =
    rawConcurrencyPolicy === undefined
      ? DEFAULT_SNAPSHOT_SCHEDULE_CONCURRENCY_POLICY
      : parseConcurrencyPolicy(rawConcurrencyPolicy, 'body.concurrencyPolicy', invalid);
  const rawStartingDeadline = body['startingDeadlineSeconds'];
  const startingDeadlineSeconds =
    rawStartingDeadline === undefined
      ? DEFAULT_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS
      : parseStartingDeadlineSeconds(
          rawStartingDeadline,
          'body.startingDeadlineSeconds',
          invalid,
        );
  const rawActiveDeadline = body['activeDeadlineSeconds'];
  const activeDeadlineSeconds =
    rawActiveDeadline === undefined
      ? DEFAULT_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS
      : parseActiveDeadlineSeconds(rawActiveDeadline, 'body.activeDeadlineSeconds', invalid);
  const rawMisfirePolicy = body['misfirePolicy'];
  const misfirePolicy =
    rawMisfirePolicy === undefined
      ? DEFAULT_SNAPSHOT_SCHEDULE_MISFIRE_POLICY
      : parseMisfirePolicy(rawMisfirePolicy, 'body.misfirePolicy', invalid);
  const rawMissedRunThreshold = body['missedRunThreshold'];
  const missedRunThreshold =
    rawMissedRunThreshold === undefined
      ? null
      : parseMissedRunThreshold(rawMissedRunThreshold, 'body.missedRunThreshold', invalid);
  return Object.freeze({
    table,
    intervalSeconds,
    retention,
    retryPolicy,
    paused,
    successfulJobsHistoryLimit,
    failedJobsHistoryLimit,
    concurrencyPolicy,
    startingDeadlineSeconds,
    activeDeadlineSeconds,
    misfirePolicy,
    missedRunThreshold,
  });
}

/**
 * Validate the closed `PATCH /snapshots/schedules/{id}` request body. Only
 * mutable schedule fields are accepted and at least one must be present;
 * `table`, identifiers, pause state and run outcomes are rejected as
 * unsupported fields.
 */
export function parseSnapshotSchedulePatchBody(body: unknown): SnapshotSchedulePatchRequest {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  rejectUnknownFields(body, SNAPSHOT_SCHEDULE_PATCH_BODY_KEYS, 'body', invalid);
  const patch: {
    -readonly [K in keyof SnapshotSchedulePatchRequest]: SnapshotSchedulePatchRequest[K];
  } = {};
  let fields = 0;
  if ('intervalSeconds' in body) {
    const intervalSeconds = body['intervalSeconds'];
    if (
      !isIntegerInRange(
        intervalSeconds,
        MIN_SNAPSHOT_INTERVAL_SECONDS,
        MAX_SNAPSHOT_INTERVAL_SECONDS,
      )
    ) {
      invalid(
        `body.intervalSeconds must be an integer in [${MIN_SNAPSHOT_INTERVAL_SECONDS}, ${MAX_SNAPSHOT_INTERVAL_SECONDS}]`,
      );
    }
    patch.intervalSeconds = intervalSeconds;
    fields += 1;
  }
  if ('retention' in body) {
    patch.retention = parseRetentionPolicy(body['retention'], 'body.retention', invalid);
    fields += 1;
  }
  if ('retryPolicy' in body) {
    const rawRetryPolicy = body['retryPolicy'];
    patch.retryPolicy =
      rawRetryPolicy === null
        ? null
        : parseRetryPolicy(rawRetryPolicy, 'body.retryPolicy', invalid);
    fields += 1;
  }
  if ('successfulJobsHistoryLimit' in body) {
    patch.successfulJobsHistoryLimit = parseHistoryLimit(
      body['successfulJobsHistoryLimit'],
      'body.successfulJobsHistoryLimit',
      DEFAULT_SNAPSHOT_SCHEDULE_SUCCESSFUL_HISTORY_LIMIT,
      invalid,
    );
    fields += 1;
  }
  if ('failedJobsHistoryLimit' in body) {
    patch.failedJobsHistoryLimit = parseHistoryLimit(
      body['failedJobsHistoryLimit'],
      'body.failedJobsHistoryLimit',
      DEFAULT_SNAPSHOT_SCHEDULE_FAILED_HISTORY_LIMIT,
      invalid,
    );
    fields += 1;
  }
  if ('concurrencyPolicy' in body) {
    patch.concurrencyPolicy = parseConcurrencyPolicy(
      body['concurrencyPolicy'],
      'body.concurrencyPolicy',
      invalid,
    );
    fields += 1;
  }
  if ('startingDeadlineSeconds' in body) {
    patch.startingDeadlineSeconds = parseStartingDeadlineSeconds(
      body['startingDeadlineSeconds'],
      'body.startingDeadlineSeconds',
      invalid,
    );
    fields += 1;
  }
  if ('activeDeadlineSeconds' in body) {
    patch.activeDeadlineSeconds = parseActiveDeadlineSeconds(
      body['activeDeadlineSeconds'],
      'body.activeDeadlineSeconds',
      invalid,
    );
    fields += 1;
  }
  if ('misfirePolicy' in body) {
    patch.misfirePolicy = parseMisfirePolicy(body['misfirePolicy'], 'body.misfirePolicy', invalid);
    fields += 1;
  }
  if ('missedRunThreshold' in body) {
    patch.missedRunThreshold = parseMissedRunThreshold(
      body['missedRunThreshold'],
      'body.missedRunThreshold',
      invalid,
    );
    fields += 1;
  }
  if (fields === 0) invalid('body must include at least one editable schedule field');
  return Object.freeze(patch);
}

/** Validate the closed `POST /snapshots/retention` request body. */
export function parseSnapshotRetentionBody(body: unknown): SnapshotRetentionRequest {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  rejectUnknownFields(body, SNAPSHOT_RETENTION_BODY_KEYS, 'body', invalid);
  const table = body['table'];
  if (!isBoundedString(table, MAX_NAME_LENGTH)) {
    invalid('body.table must be a non-empty string');
  }
  const policy = parseRetentionPolicy(body['retention'], 'body.retention', invalid);
  return Object.freeze({ table, policy });
}

/** Validate server scheduling options and resolve defaults. */
export function parseSnapshotSchedulesOptions(value: unknown): ResolvedSnapshotSchedulesOptions {
  if (value === undefined) {
    return Object.freeze({
      nowMs: () => Date.now(),
      autoTickMs: DEFAULT_SNAPSHOT_TICK_INTERVAL_MS,
      random: Math.random,
      runLease: parseSnapshotScheduleRunLeaseOptions(undefined),
    });
  }
  if (!isPlainObject(value)) throw new ConfigError('snapshotSchedules', 'must be an object');
  for (const key of Object.keys(value)) {
    if (
      key !== 'now' &&
      key !== 'autoTickMs' &&
      key !== 'random' &&
      key !== 'runLease'
    ) {
      throw new ConfigError('snapshotSchedules', `option ${key} is not supported`);
    }
  }
  let nowMs: () => number = () => Date.now();
  const rawNow = value['now'];
  if (rawNow !== undefined) {
    if (typeof rawNow !== 'function') {
      throw new ConfigError('snapshotSchedules.now', 'must be a function');
    }
    nowMs = rawNow as () => number;
  }
  let random: () => number = Math.random;
  const rawRandom = value['random'];
  if (rawRandom !== undefined) {
    if (typeof rawRandom !== 'function') {
      throw new ConfigError('snapshotSchedules.random', 'must be a function');
    }
    random = rawRandom as () => number;
  }
  let autoTickMs: number | null = DEFAULT_SNAPSHOT_TICK_INTERVAL_MS;
  const rawTick = value['autoTickMs'];
  if (rawTick === null) {
    autoTickMs = null;
  } else if (rawTick !== undefined) {
    if (
      !isIntegerInRange(rawTick, MIN_SNAPSHOT_TICK_INTERVAL_MS, MAX_SNAPSHOT_TICK_INTERVAL_MS)
    ) {
      throw new ConfigError(
        'snapshotSchedules.autoTickMs',
        `must be null or an integer in [${MIN_SNAPSHOT_TICK_INTERVAL_MS}, ${MAX_SNAPSHOT_TICK_INTERVAL_MS}]`,
      );
    }
    autoTickMs = rawTick;
  }
  return Object.freeze({
    nowMs,
    autoTickMs,
    random,
    runLease: parseSnapshotScheduleRunLeaseOptions(value['runLease']),
  });
}

/**
 * Select snapshots to tombstone under a retention policy. Snapshots are
 * ordered newest first; the first `keepLast` are retained regardless of age.
 * Older snapshots are skipped while locked, retained while inside the age
 * bound when one is declared, and otherwise marked for deletion.
 */
export function selectSnapshotRetention(
  snapshots: readonly SnapshotRetentionTarget[],
  table: string,
  policy: SnapshotRetentionPolicy,
  nowMs: number,
): SnapshotRetentionResult {
  if (!Number.isFinite(nowMs)) invalid('retention clock must be a finite millisecond value');
  const ordered = snapshots
    .filter((snapshot) => snapshot.table === table)
    .sort(
      (left, right) =>
        Number(right.snapshotId.slice(1)) - Number(left.snapshotId.slice(1)),
    );
  const deleted: string[] = [];
  const skippedLocked: string[] = [];
  for (let index = policy.keepLast; index < ordered.length; index += 1) {
    const snapshot = ordered[index]!;
    if (
      policy.maxAgeSeconds !== null &&
      Date.parse(snapshot.createdAt) + policy.maxAgeSeconds * 1000 > nowMs
    ) {
      continue;
    }
    if (snapshot.lockedUntil !== null && isSnapshotLocked(snapshot.lockedUntil, nowMs)) {
      skippedLocked.push(snapshot.snapshotId);
      continue;
    }
    deleted.push(snapshot.snapshotId);
  }
  return Object.freeze({
    deleted: Object.freeze(deleted),
    skippedLocked: Object.freeze(skippedLocked),
  });
}

/** Tombstone every snapshot selected by a retention policy. */
export function applySnapshotRetention(
  catalog: SnapshotCatalog,
  tenant: string,
  table: string,
  policy: SnapshotRetentionPolicy,
  nowMs: number,
): SnapshotRetentionResult {
  const selection = selectSnapshotRetention(catalog.list(tenant), table, policy, nowMs);
  for (const snapshotId of selection.deleted) {
    catalog.tombstone(tenant, snapshotId);
  }
  return selection;
}

function parsePersistedSchedule(
  raw: unknown,
  position: number,
  nextSequence: number,
  schema: number,
): SnapshotSchedule {
  const path = `schedules[${position}]`;
  if (!isPlainObject(raw)) stateCorrupt(`${path} must be an object`);
  rejectUnknownFields(
    raw,
    schema >= 12
      ? SCHEDULE_KEYS_V12
      : schema >= 10
        ? SCHEDULE_KEYS
        : schema >= 9
          ? SCHEDULE_KEYS_V9
          : schema >= 8
            ? SCHEDULE_KEYS_V8
            : schema >= 7
              ? SCHEDULE_KEYS_V7
              : schema >= 6
                ? SCHEDULE_KEYS_V6
                : schema >= 5
                  ? SCHEDULE_KEYS_V5
                  : schema >= 3
                    ? SCHEDULE_KEYS_V4
                    : SCHEDULE_KEYS_V2,
    path,
    stateCorrupt,
  );
  const scheduleId = raw['scheduleId'];
  if (
    typeof scheduleId !== 'string' ||
    !SNAPSHOT_SCHEDULE_ID_PATTERN.test(scheduleId) ||
    Number(scheduleId.slice(1)) >= nextSequence
  ) {
    stateCorrupt(`${path}.scheduleId is not a valid schedule identifier`);
  }
  const tenant = raw['tenant'];
  if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
    stateCorrupt(`${path}.tenant must be a non-empty string`);
  }
  const table = raw['table'];
  if (!isBoundedString(table, MAX_NAME_LENGTH)) {
    stateCorrupt(`${path}.table must be a non-empty string`);
  }
  const intervalSeconds = raw['intervalSeconds'];
  if (
    !isIntegerInRange(
      intervalSeconds,
      MIN_SNAPSHOT_INTERVAL_SECONDS,
      MAX_SNAPSHOT_INTERVAL_SECONDS,
    )
  ) {
    stateCorrupt(`${path}.intervalSeconds is out of range`);
  }
  const retention = parseRetentionPolicy(raw['retention'], `${path}.retention`, stateCorrupt);
  let retryPolicy: SnapshotScheduleRetryPolicy | null = null;
  if (schema >= 3) {
    if (!('retryPolicy' in raw)) {
      stateCorrupt(`${path}.retryPolicy is required by schema ${schema}`);
    }
    const rawRetryPolicy = raw['retryPolicy'];
    if (rawRetryPolicy !== null) {
      retryPolicy = parseRetryPolicy(
        rawRetryPolicy,
        `${path}.retryPolicy`,
        stateCorrupt,
        schema,
      );
    }
  }
  const createdAt = raw['createdAt'];
  if (!isIsoTimestamp(createdAt)) stateCorrupt(`${path}.createdAt must be an ISO timestamp`);
  const nextRunAt = raw['nextRunAt'];
  if (!isIsoTimestamp(nextRunAt)) stateCorrupt(`${path}.nextRunAt must be an ISO timestamp`);
  if (Date.parse(nextRunAt) < Date.parse(createdAt)) {
    stateCorrupt(`${path}.nextRunAt must not precede createdAt`);
  }
  const lastStatus = raw['lastStatus'];
  if (typeof lastStatus !== 'string' || !SCHEDULE_STATUSES.includes(lastStatus)) {
    stateCorrupt(`${path}.lastStatus is not a supported status`);
  }
  const lastRunAt = raw['lastRunAt'];
  if (lastRunAt !== null && !isIsoTimestamp(lastRunAt)) {
    stateCorrupt(`${path}.lastRunAt must be an ISO timestamp or null`);
  }
  const lastSnapshotId = raw['lastSnapshotId'];
  if (
    lastSnapshotId !== null &&
    (typeof lastSnapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(lastSnapshotId))
  ) {
    stateCorrupt(`${path}.lastSnapshotId must be a snapshot identifier or null`);
  }
  const lastError = raw['lastError'];
  if (lastError !== null && !isBoundedString(lastError, MAX_SCHEDULE_ERROR_LENGTH)) {
    stateCorrupt(`${path}.lastError must be a non-empty bounded string or null`);
  }
  let paused = false;
  if (schema >= 5) {
    if (!('paused' in raw)) {
      stateCorrupt(`${path}.paused is required by schema ${schema}`);
    }
    const rawPaused = raw['paused'];
    if (typeof rawPaused !== 'boolean') {
      stateCorrupt(`${path}.paused must be a boolean`);
    }
    paused = rawPaused;
  }
  let successfulJobsHistoryLimit = DEFAULT_SNAPSHOT_SCHEDULE_SUCCESSFUL_HISTORY_LIMIT;
  let failedJobsHistoryLimit = DEFAULT_SNAPSHOT_SCHEDULE_FAILED_HISTORY_LIMIT;
  if (schema >= 6) {
    if (!('successfulJobsHistoryLimit' in raw)) {
      stateCorrupt(`${path}.successfulJobsHistoryLimit is required by schema ${schema}`);
    }
    if (!('failedJobsHistoryLimit' in raw)) {
      stateCorrupt(`${path}.failedJobsHistoryLimit is required by schema ${schema}`);
    }
    successfulJobsHistoryLimit = parseHistoryLimit(
      raw['successfulJobsHistoryLimit'],
      `${path}.successfulJobsHistoryLimit`,
      0,
      stateCorrupt,
    );
    failedJobsHistoryLimit = parseHistoryLimit(
      raw['failedJobsHistoryLimit'],
      `${path}.failedJobsHistoryLimit`,
      0,
      stateCorrupt,
    );
  }
  let concurrencyPolicy: SnapshotScheduleConcurrencyPolicy =
    DEFAULT_SNAPSHOT_SCHEDULE_CONCURRENCY_POLICY;
  if (schema >= 7) {
    if (!('concurrencyPolicy' in raw)) {
      stateCorrupt(`${path}.concurrencyPolicy is required by schema ${schema}`);
    }
    concurrencyPolicy = parseConcurrencyPolicy(
      raw['concurrencyPolicy'],
      `${path}.concurrencyPolicy`,
      stateCorrupt,
    );
  }
  let startingDeadlineSeconds: number | null =
    DEFAULT_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS;
  if (schema >= 8) {
    if (!('startingDeadlineSeconds' in raw)) {
      stateCorrupt(`${path}.startingDeadlineSeconds is required by schema ${schema}`);
    }
    startingDeadlineSeconds = parseStartingDeadlineSeconds(
      raw['startingDeadlineSeconds'],
      `${path}.startingDeadlineSeconds`,
      stateCorrupt,
    );
  }
  let activeDeadlineSeconds: number | null =
    DEFAULT_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS;
  if (schema >= 9) {
    if (!('activeDeadlineSeconds' in raw)) {
      stateCorrupt(`${path}.activeDeadlineSeconds is required by schema ${schema}`);
    }
    activeDeadlineSeconds = parseActiveDeadlineSeconds(
      raw['activeDeadlineSeconds'],
      `${path}.activeDeadlineSeconds`,
      stateCorrupt,
    );
  }
  let misfirePolicy: SnapshotScheduleMisfirePolicy = DEFAULT_SNAPSHOT_SCHEDULE_MISFIRE_POLICY;
  let missedRunCount = 0;
  let lastMissedAt: string | null = null;
  if (schema >= 10) {
    if (!('misfirePolicy' in raw)) {
      stateCorrupt(`${path}.misfirePolicy is required by schema ${schema}`);
    }
    misfirePolicy = parseMisfirePolicy(
      raw['misfirePolicy'],
      `${path}.misfirePolicy`,
      stateCorrupt,
    );
    if (!('missedRunCount' in raw)) {
      stateCorrupt(`${path}.missedRunCount is required by schema ${schema}`);
    }
    if (!isIntegerInRange(raw['missedRunCount'], 0, MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS)) {
      stateCorrupt(`${path}.missedRunCount must be a non-negative safe integer`);
    }
    missedRunCount = raw['missedRunCount'] as number;
    if (!('lastMissedAt' in raw)) {
      stateCorrupt(`${path}.lastMissedAt is required by schema ${schema}`);
    }
    const rawLastMissedAt = raw['lastMissedAt'];
    if (rawLastMissedAt !== null) {
      if (!isIsoTimestamp(rawLastMissedAt)) {
        stateCorrupt(`${path}.lastMissedAt must be an ISO timestamp or null`);
      }
      lastMissedAt = rawLastMissedAt;
    }
    if ((missedRunCount === 0) !== (lastMissedAt === null)) {
      stateCorrupt(`${path} missedRunCount and lastMissedAt must agree`);
    }
    if (lastMissedAt !== null && Date.parse(lastMissedAt) < Date.parse(createdAt)) {
      stateCorrupt(`${path}.lastMissedAt must not precede createdAt`);
    }
  }
  let missedRunThreshold: number | null = null;
  let pauseReason: SnapshotSchedulePauseReason | null = paused ? 'manual' : null;
  if (schema >= 12) {
    if (!('missedRunThreshold' in raw)) {
      stateCorrupt(`${path}.missedRunThreshold is required by schema ${schema}`);
    }
    missedRunThreshold = parseMissedRunThreshold(
      raw['missedRunThreshold'],
      `${path}.missedRunThreshold`,
      stateCorrupt,
    );
    if (!('pauseReason' in raw)) {
      stateCorrupt(`${path}.pauseReason is required by schema ${schema}`);
    }
    pauseReason = parsePauseReason(raw['pauseReason'], `${path}.pauseReason`, stateCorrupt);
    if (paused !== (pauseReason !== null)) {
      stateCorrupt(`${path}.pauseReason must be set exactly when the schedule is paused`);
    }
  }
  if (lastStatus === 'pending') {
    if (lastRunAt !== null || lastSnapshotId !== null || lastError !== null) {
      stateCorrupt(`${path} pending schedule must not carry a run outcome`);
    }
  } else {
    if (lastRunAt === null) stateCorrupt(`${path}.lastRunAt is required after a run`);
    if (lastError !== null && lastStatus === 'captured') {
      stateCorrupt(`${path}.lastError must be null after a captured run`);
    }
    if (lastSnapshotId === null && lastStatus === 'captured') {
      stateCorrupt(`${path}.lastSnapshotId is required after a captured run`);
    }
    if (lastError === null && lastStatus === 'failed') {
      stateCorrupt(`${path}.lastError is required after a failed run`);
    }
    if (lastSnapshotId !== null && lastStatus === 'failed') {
      stateCorrupt(`${path}.lastSnapshotId must be null after a failed run`);
    }
    if (Date.parse(lastRunAt) < Date.parse(createdAt)) {
      stateCorrupt(`${path}.lastRunAt must not precede createdAt`);
    }
    if (misfirePolicy !== 'catchup' && Date.parse(nextRunAt) <= Date.parse(lastRunAt)) {
      stateCorrupt(`${path}.nextRunAt must follow lastRunAt`);
    }
  }
  return Object.freeze({
    scheduleId,
    tenant,
    table,
    intervalSeconds,
    retention,
    retryPolicy,
    createdAt,
    nextRunAt,
    lastRunAt,
    lastSnapshotId,
    lastStatus: lastStatus as SnapshotScheduleStatus,
    lastError,
    paused,
    successfulJobsHistoryLimit,
    failedJobsHistoryLimit,
    concurrencyPolicy,
    startingDeadlineSeconds,
    activeDeadlineSeconds,
    misfirePolicy,
    missedRunCount,
    lastMissedAt,
    missedRunThreshold,
    pauseReason,
  });
}

function parsePersistedJob(
  raw: unknown,
  position: number,
  nextJobSequence: number,
  schedules: ReadonlyMap<string, SnapshotSchedule>,
  schema: number,
): SnapshotScheduleJob {
  const path = `jobs[${position}]`;
  if (!isPlainObject(raw)) stateCorrupt(`${path} must be an object`);
  rejectUnknownFields(
    raw,
    schema >= 13
      ? JOB_KEYS_V13
      : schema >= 12
        ? JOB_KEYS_V12
        : schema >= 11
          ? JOB_KEYS_V11
          : schema >= 4
            ? JOB_KEYS
            : schema >= 3
              ? JOB_KEYS_V3
              : JOB_KEYS_V2,
    path,
    stateCorrupt,
  );
  const jobId = raw['jobId'];
  if (
    typeof jobId !== 'string' ||
    !SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(jobId) ||
    Number(jobId.slice(1)) >= nextJobSequence
  ) {
    stateCorrupt(`${path}.jobId is not a valid job identifier`);
  }
  const scheduleId = raw['scheduleId'];
  if (typeof scheduleId !== 'string' || !SNAPSHOT_SCHEDULE_ID_PATTERN.test(scheduleId)) {
    stateCorrupt(`${path}.scheduleId is not a valid schedule identifier`);
  }
  const schedule = schedules.get(scheduleId);
  if (schedule === undefined) {
    stateCorrupt(`${path}.scheduleId references a missing schedule`);
  }
  const tenant = raw['tenant'];
  if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
    stateCorrupt(`${path}.tenant must be a non-empty string`);
  }
  if (tenant !== schedule.tenant) {
    stateCorrupt(`${path}.tenant must match the schedule tenant`);
  }
  const table = raw['table'];
  if (!isBoundedString(table, MAX_NAME_LENGTH)) {
    stateCorrupt(`${path}.table must be a non-empty string`);
  }
  if (table !== schedule.table) {
    stateCorrupt(`${path}.table must match the schedule table`);
  }
  const trigger = raw['trigger'];
  if (
    typeof trigger !== 'string' ||
    !(SNAPSHOT_SCHEDULE_JOB_TRIGGERS as readonly string[]).includes(trigger)
  ) {
    stateCorrupt(`${path}.trigger is not a supported trigger`);
  }
  const attempt = raw['attempt'];
  if (!isIntegerInRange(attempt, 1, MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS)) {
    stateCorrupt(`${path}.attempt is out of range`);
  }
  const retryOf = raw['retryOf'];
  if (
    retryOf !== null &&
    (typeof retryOf !== 'string' || !SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(retryOf))
  ) {
    stateCorrupt(`${path}.retryOf must be a job identifier or null`);
  }
  if (trigger === 'retry' || trigger === 'auto') {
    if (typeof retryOf !== 'string' || retryOf === jobId || attempt < 2) {
      stateCorrupt(`${path} retry job must reference a different parent and start at attempt 2`);
    }
  } else if (retryOf !== null || attempt !== 1) {
    stateCorrupt(`${path} non-retry job must not carry retryOf and must start at attempt 1`);
  }
  const status = raw['status'];
  if (typeof status !== 'string' || !JOB_STATUSES.includes(status)) {
    stateCorrupt(`${path}.status is not a supported status`);
  }
  const snapshotId = raw['snapshotId'];
  if (
    snapshotId !== null &&
    (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId))
  ) {
    stateCorrupt(`${path}.snapshotId must be a snapshot identifier or null`);
  }
  const error = raw['error'];
  if (error !== null && !isBoundedString(error, MAX_SCHEDULE_ERROR_LENGTH)) {
    stateCorrupt(`${path}.error must be a non-empty bounded string or null`);
  }
  if (status === 'captured') {
    if (snapshotId === null || error !== null) {
      stateCorrupt(`${path} captured job must carry a snapshot identifier and no error`);
    }
  } else if (snapshotId !== null || error === null) {
    stateCorrupt(`${path} failed job must carry an error and no snapshot identifier`);
  }
  const startedAt = raw['startedAt'];
  if (!isIsoTimestamp(startedAt)) stateCorrupt(`${path}.startedAt must be an ISO timestamp`);
  const finishedAt = raw['finishedAt'];
  if (!isIsoTimestamp(finishedAt)) stateCorrupt(`${path}.finishedAt must be an ISO timestamp`);
  if (Date.parse(startedAt) < Date.parse(schedule.createdAt)) {
    stateCorrupt(`${path}.startedAt must not precede the schedule creation`);
  }
  if (Date.parse(finishedAt) < Date.parse(startedAt)) {
    stateCorrupt(`${path}.finishedAt must not precede startedAt`);
  }
  let nextRetryAt: string | null = null;
  if (schema >= 3) {
    if (!('nextRetryAt' in raw)) {
      stateCorrupt(`${path}.nextRetryAt is required by schema ${schema}`);
    }
    const rawNextRetryAt = raw['nextRetryAt'];
    if (rawNextRetryAt !== null) {
      if (!isIsoTimestamp(rawNextRetryAt)) {
        stateCorrupt(`${path}.nextRetryAt must be an ISO timestamp or null`);
      }
      nextRetryAt = rawNextRetryAt;
    }
  }
  let retryCancelledAt: string | null = null;
  if (schema >= 4) {
    if (!('retryCancelledAt' in raw)) {
      stateCorrupt(`${path}.retryCancelledAt is required by schema ${schema}`);
    }
    const rawCancelledAt = raw['retryCancelledAt'];
    if (rawCancelledAt !== null) {
      if (!isIsoTimestamp(rawCancelledAt)) {
        stateCorrupt(`${path}.retryCancelledAt must be an ISO timestamp or null`);
      }
      retryCancelledAt = rawCancelledAt;
    }
  }
  let retrySuppressed = false;
  if (schema >= 11) {
    if (!('retrySuppressed' in raw)) {
      stateCorrupt(`${path}.retrySuppressed is required by schema ${schema}`);
    }
    if (typeof raw['retrySuppressed'] !== 'boolean') {
      stateCorrupt(`${path}.retrySuppressed must be a boolean`);
    }
    retrySuppressed = raw['retrySuppressed'];
  }
  if (retryCancelledAt !== null) {
    if (status !== 'failed') {
      stateCorrupt(`${path} job with a cancelled retry must be failed`);
    }
    if (nextRetryAt !== null) {
      stateCorrupt(`${path} job with a cancelled retry must not keep a pending retry`);
    }
    if (retrySuppressed) {
      stateCorrupt(`${path} job cannot be both cancelled and non-retryable`);
    }
    if (Date.parse(retryCancelledAt) < Date.parse(finishedAt)) {
      stateCorrupt(`${path}.retryCancelledAt must not precede finishedAt`);
    }
  }
  if (retrySuppressed) {
    if (status !== 'failed') {
      stateCorrupt(`${path} non-retryable job must be failed`);
    }
    if (nextRetryAt !== null) {
      stateCorrupt(`${path} non-retryable job must not keep a pending retry`);
    }
  }
  let scheduledFor: string | null = null;
  const scheduledTrigger = trigger === 'schedule' || trigger === 'catchup';
  if (schema >= 12) {
    if (!('scheduledFor' in raw)) {
      stateCorrupt(`${path}.scheduledFor is required by schema ${schema}`);
    }
    const rawScheduledFor = raw['scheduledFor'];
    if (rawScheduledFor !== null) {
      if (!isIsoTimestamp(rawScheduledFor)) {
        stateCorrupt(`${path}.scheduledFor must be an ISO timestamp or null`);
      }
      scheduledFor = rawScheduledFor;
    }
    if (scheduledTrigger !== (scheduledFor !== null)) {
      stateCorrupt(
        `${path}.scheduledFor must be set exactly for schedule and catchup jobs`,
      );
    }
    if (scheduledFor !== null) {
      if (Date.parse(scheduledFor) < Date.parse(schedule.createdAt)) {
        stateCorrupt(`${path}.scheduledFor must not precede the schedule creation`);
      }
      if (Date.parse(scheduledFor) > Date.parse(startedAt)) {
        stateCorrupt(`${path}.scheduledFor must not follow startedAt`);
      }
    }
  } else if (scheduledTrigger) {
    // Older ledgers recorded no grid instant; the run start is the closest
    // equivalent and keeps migrated jobs valid for schema 13 reloads.
    scheduledFor = startedAt;
  }
  let retryCancelledReason: string | null = null;
  if (schema >= 13) {
    if (!('retryCancelledReason' in raw)) {
      stateCorrupt(`${path}.retryCancelledReason is required by schema ${schema}`);
    }
    const rawReason = raw['retryCancelledReason'];
    if (rawReason !== null) {
      if (!isBoundedString(rawReason, SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH)) {
        stateCorrupt(`${path}.retryCancelledReason must be a non-empty bounded string or null`);
      }
      retryCancelledReason = rawReason;
    }
  }
  if (retryCancelledReason !== null && retryCancelledAt === null) {
    stateCorrupt(`${path} job with a cancellation reason must have a cancelled retry`);
  }
  return Object.freeze({
    jobId,
    scheduleId,
    tenant,
    table,
    trigger: trigger as SnapshotScheduleJobTrigger,
    attempt,
    retryOf: retryOf as string | null,
    status: status as SnapshotScheduleJobStatus,
    snapshotId: snapshotId as string | null,
    error: error as string | null,
    startedAt,
    finishedAt,
    scheduledFor,
    nextRetryAt,
    retryCancelledAt,
    retryCancelledReason,
    retrySuppressed,
  });
}

function parseScheduleStateDocument(raw: unknown): ParsedScheduleState {
  if (!isPlainObject(raw)) stateCorrupt('schedule state must be an object');
  const schema = raw['schema'];
  if (
    typeof schema !== 'number' ||
    !(SNAPSHOT_SCHEDULES_READABLE_SCHEMAS as readonly number[]).includes(schema)
  ) {
    stateCorrupt('schedule state schema is not supported');
  }
  rejectUnknownFields(
    raw,
    schema === 1 ? STATE_KEYS_V1 : schema === 2 ? STATE_KEYS_V2 : STATE_KEYS,
    'schedule state',
    stateCorrupt,
  );
  const nextSequence = raw['nextSequence'];
  if (
    typeof nextSequence !== 'number' ||
    !Number.isSafeInteger(nextSequence) ||
    nextSequence < 1
  ) {
    stateCorrupt('schedule state nextSequence must be a positive safe integer');
  }
  const schedules = raw['schedules'];
  if (!Array.isArray(schedules)) stateCorrupt('schedule state schedules must be an array');
  if (schedules.length > MAX_SNAPSHOT_SCHEDULES) {
    stateCorrupt('schedule state exceeds the schedule limit');
  }
  const parsed: SnapshotSchedule[] = [];
  const identities = new Set<string>();
  const scheduleById = new Map<string, SnapshotSchedule>();
  for (let index = 0; index < schedules.length; index += 1) {
    const schedule = parsePersistedSchedule(schedules[index], index, nextSequence, schema);
    if (identities.has(schedule.scheduleId)) {
      stateCorrupt(`schedule state contains duplicate ${schedule.scheduleId}`);
    }
    identities.add(schedule.scheduleId);
    scheduleById.set(schedule.scheduleId, schedule);
    parsed.push(schedule);
  }
  let nextJobSequence = 1;
  let jobs: SnapshotScheduleJob[] = [];
  if (schema >= 2) {
    const rawNextJobSequence = raw['nextJobSequence'];
    if (
      typeof rawNextJobSequence !== 'number' ||
      !Number.isSafeInteger(rawNextJobSequence) ||
      rawNextJobSequence < 1
    ) {
      stateCorrupt('schedule state nextJobSequence must be a positive safe integer');
    }
    nextJobSequence = rawNextJobSequence;
    const rawJobs = raw['jobs'];
    if (!Array.isArray(rawJobs)) stateCorrupt('schedule state jobs must be an array');
    if (rawJobs.length > MAX_SNAPSHOT_SCHEDULE_JOBS) {
      stateCorrupt('schedule state exceeds the schedule job limit');
    }
    const jobIds = new Set<string>();
    const perSchedule = new Map<string, number>();
    const perScheduleCaptured = new Map<string, number>();
    const perScheduleFailed = new Map<string, number>();
    const parsedJobs: SnapshotScheduleJob[] = [];
    for (let index = 0; index < rawJobs.length; index += 1) {
      const job = parsePersistedJob(rawJobs[index], index, nextJobSequence, scheduleById, schema);
      if (jobIds.has(job.jobId)) stateCorrupt(`schedule state contains duplicate ${job.jobId}`);
      jobIds.add(job.jobId);
      const count = (perSchedule.get(job.scheduleId) ?? 0) + 1;
      if (schema < 6 && count > MAX_SNAPSHOT_SCHEDULE_JOBS_PER_SCHEDULE) {
        stateCorrupt(`schedule state exceeds the job limit for ${job.scheduleId}`);
      }
      perSchedule.set(job.scheduleId, count);
      if (schema >= 6) {
        const schedule = scheduleById.get(job.scheduleId)!;
        if (job.status === 'captured') {
          const captured = (perScheduleCaptured.get(job.scheduleId) ?? 0) + 1;
          if (captured > schedule.successfulJobsHistoryLimit) {
            stateCorrupt(
              `schedule state exceeds the successful job history limit for ${job.scheduleId}`,
            );
          }
          perScheduleCaptured.set(job.scheduleId, captured);
        } else if (job.nextRetryAt === null) {
          const failed = (perScheduleFailed.get(job.scheduleId) ?? 0) + 1;
          if (failed > schedule.failedJobsHistoryLimit) {
            stateCorrupt(
              `schedule state exceeds the failed job history limit for ${job.scheduleId}`,
            );
          }
          perScheduleFailed.set(job.scheduleId, failed);
        }
      }
      parsedJobs.push(job);
    }
    parsedJobs.sort((left, right) => Number(left.jobId.slice(1)) - Number(right.jobId.slice(1)));
    const retriedParents = new Set<string>();
    for (const job of parsedJobs) {
      if (job.retryOf !== null) retriedParents.add(job.retryOf);
    }
    for (const job of parsedJobs) {
      const schedule = scheduleById.get(job.scheduleId)!;
      const policy = schedule.retryPolicy;
      if (job.nextRetryAt !== null) {
        if (job.status !== 'failed') {
          stateCorrupt(`schedule job ${job.jobId} with a pending retry must be failed`);
        }
        if (policy === null || job.attempt > policy.maxRetries) {
          stateCorrupt(`schedule job ${job.jobId} cannot schedule a retry under its policy`);
        }
        if (retriedParents.has(job.jobId)) {
          stateCorrupt(`schedule job ${job.jobId} already retried cannot keep a pending retry`);
        }
        const baseDelayMs = snapshotScheduleRetryDelayMs(policy, job.attempt);
        const maxDelayMs = Math.min(
          policy.maxDelaySeconds * 1000,
          baseDelayMs + Math.floor((baseDelayMs * policy.jitterPercent) / 100),
        );
        const actualDelayMs = Date.parse(job.nextRetryAt) - Date.parse(job.finishedAt);
        if (actualDelayMs < baseDelayMs || actualDelayMs > maxDelayMs) {
          stateCorrupt(`schedule job ${job.jobId} nextRetryAt does not match the retry backoff`);
        }
      } else if (
        job.status === 'failed' &&
        !job.retrySuppressed &&
        !retriedParents.has(job.jobId) &&
        job.retryCancelledAt === null &&
        policy !== null &&
        job.attempt <= policy.maxRetries
      ) {
        stateCorrupt(`schedule job ${job.jobId} is missing its pending retry`);
      }
    }
    jobs = parsedJobs;
  }
  return {
    nextSequence,
    nextJobSequence,
    schedules: Object.freeze(parsed),
    jobs: Object.freeze(jobs),
  };
}

/**
 * Decide how a trigger behaves while `activeRuns` runs of the same schedule
 * are still in flight: `allow` always starts, `forbid` skips when a run is
 * active, and `replace` terminates active runs and starts the new one.
 */
export function evaluateSnapshotScheduleConcurrency(
  policy: SnapshotScheduleConcurrencyPolicy,
  activeRuns: number,
):
  | 'start'
  | 'skip'
  | 'replace' {
  if (policy === 'allow') return 'start';
  if (activeRuns <= 0) return 'start';
  return policy === 'forbid' ? 'skip' : 'replace';
}

/**
 * Decide whether a due scheduled tick arrived too late to start its run.
 * A `null` deadline waits indefinitely and never misses; otherwise the run is
 * missed once `nowMs` is later than `scheduledAtMs + deadlineSeconds * 1000`,
 * while a tick exactly on the deadline still starts.
 */
export function evaluateSnapshotScheduleStartingDeadline(
  deadlineSeconds: number | null,
  scheduledAtMs: number,
  nowMs: number,
): boolean {
  if (!Number.isFinite(scheduledAtMs) || !Number.isFinite(nowMs)) {
    invalid('schedule starting deadline clock must be a finite millisecond value');
  }
  if (deadlineSeconds === null) return false;
  if (
    !isIntegerInRange(
      deadlineSeconds,
      MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
      MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS,
    )
  ) {
    invalid(
      `schedule starting deadline must be null or an integer in [${MIN_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS}, ${MAX_SNAPSHOT_SCHEDULE_STARTING_DEADLINE_SECONDS}]`,
    );
  }
  return nowMs > scheduledAtMs + deadlineSeconds * 1000;
}

/**
 * Report whether an in-flight schedule run has exceeded its active deadline.
 * A deadline exactly at the boundary still allows the run to finish; `null`
 * lets a run stay active indefinitely.
 */
export function evaluateSnapshotScheduleActiveDeadline(
  deadlineSeconds: number | null,
  startedAtMs: number,
  nowMs: number,
): boolean {
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(nowMs)) {
    invalid('schedule active deadline clock must be a finite millisecond value');
  }
  if (deadlineSeconds === null) return false;
  if (
    !isIntegerInRange(
      deadlineSeconds,
      MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
      MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS,
    )
  ) {
    invalid(
      `schedule active deadline must be null or an integer in [${MIN_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS}, ${MAX_SNAPSHOT_SCHEDULE_ACTIVE_DEADLINE_SECONDS}]`,
    );
  }
  return nowMs > startedAtMs + deadlineSeconds * 1000;
}

/**
 * Count the scheduled grid points that a misfired run covers: every whole
 * interval that elapsed since `scheduledAtMs`, at least one because the tick
 * already started late. A tick at or before `scheduledAtMs` missed nothing.
 */
export function evaluateSnapshotScheduleMissedRuns(
  intervalSeconds: number,
  scheduledAtMs: number,
  nowMs: number,
): number {
  if (!Number.isFinite(scheduledAtMs) || !Number.isFinite(nowMs)) {
    invalid('schedule missed-run clock must be a finite millisecond value');
  }
  if (
    !isIntegerInRange(
      intervalSeconds,
      MIN_SNAPSHOT_INTERVAL_SECONDS,
      MAX_SNAPSHOT_INTERVAL_SECONDS,
    )
  ) {
    invalid(
      `schedule intervalSeconds must be an integer in [${MIN_SNAPSHOT_INTERVAL_SECONDS}, ${MAX_SNAPSHOT_INTERVAL_SECONDS}]`,
    );
  }
  if (nowMs <= scheduledAtMs) return 0;
  return Math.min(
    MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS,
    Math.ceil((nowMs - scheduledAtMs) / (intervalSeconds * 1000)),
  );
}

/** Validate the query string of `GET /snapshots/schedules/:id/jobs`. */
export function parseSnapshotScheduleJobsQuery(url: URL): SnapshotScheduleJobsQuery {
  for (const key of url.searchParams.keys()) {
    if (!(SNAPSHOT_SCHEDULE_JOBS_QUERY_KEYS as readonly string[]).includes(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT;
  if (rawLimit !== null) {
    limit = Number(rawLimit);
    if (
      !/^[0-9]+$/.test(rawLimit) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query limit must be an integer in [1, ${MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT}]`,
      );
    }
  }
  const rawBefore = url.searchParams.get('before');
  if (rawBefore !== null && !SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(rawBefore)) {
    throw new NovaError('E_VALIDATION_FAILED', 'query before must be a schedule job identifier');
  }
  return Object.freeze({ limit, before: rawBefore });
}

/** Parse the query of `DELETE /snapshots/schedules/:id/jobs/:jobId/retry`. */
export function parseSnapshotScheduleRetryCancelQuery(url: URL): string | null {
  for (const key of url.searchParams.keys()) {
    if (!(SNAPSHOT_SCHEDULE_RETRY_CANCEL_QUERY_KEYS as ReadonlySet<string>).has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const reason = url.searchParams.get('reason');
  if (reason === null) return null;
  if (!isBoundedString(reason, SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query reason must be a non-empty string of at most ${SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH} characters`,
    );
  }
  return reason;
}

/**
 * Drop jobs until every per-status quota and the global cap hold. Jobs are
 * ordered oldest first: each status keeps its newest quota entries, except
 * that failed jobs with a pending automatic retry are protected. Only the
 * global cap may evict a protected job.
 */
function trimScheduleJobs(
  jobs: readonly SnapshotScheduleJob[],
  schedules: ReadonlyMap<string, SnapshotSchedule>,
): readonly SnapshotScheduleJob[] {
  const keptNewestFirst: SnapshotScheduleJob[] = [];
  const counts = new Map<string, number>();
  for (let index = jobs.length - 1; index >= 0; index -= 1) {
    const job = jobs[index]!;
    if (job.status === 'failed' && job.nextRetryAt !== null) {
      keptNewestFirst.push(job);
      continue;
    }
    const schedule = schedules.get(job.scheduleId)!;
    const limit =
      job.status === 'captured'
        ? schedule.successfulJobsHistoryLimit
        : schedule.failedJobsHistoryLimit;
    const key = `${job.scheduleId}\0${job.status}`;
    const count = counts.get(key) ?? 0;
    if (count >= limit) continue;
    counts.set(key, count + 1);
    keptNewestFirst.push(job);
  }
  const kept = keptNewestFirst.reverse();
  return kept.slice(Math.max(0, kept.length - MAX_SNAPSHOT_SCHEDULE_JOBS));
}

function jobNotRetryable(detail: string): never {
  throw new NovaError('E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE', detail);
}

/**
 * Persistent catalog of capture schedules and their job ledger. Metadata is
 * written atomically with mode `0600`; malformed state is refused at
 * construction.
 */
export class SnapshotScheduleCatalog {
  readonly #schedules = new Map<string, SnapshotSchedule>();
  readonly #file: string | null;
  readonly #random: () => number;
  #jobs: readonly SnapshotScheduleJob[] = [];
  #nextSequence = 1;
  #nextJobSequence = 1;

  constructor(options: SnapshotScheduleCatalogOptions = {}) {
    if (options.random !== undefined && typeof options.random !== 'function') {
      invalid('schedule random source must be a function');
    }
    this.#file = options.file ?? null;
    this.#random = options.random ?? Math.random;
    if (this.#file !== null) this.#load(this.#file);
  }

  /** Reserve the next sequential schedule identifier. */
  nextScheduleId(): { readonly scheduleId: string; readonly sequence: number } {
    const sequence = this.#nextSequence;
    this.#nextSequence = sequence + 1;
    return Object.freeze({ scheduleId: `c${sequence}`, sequence });
  }

  /** Record a newly created schedule. */
  add(schedule: SnapshotSchedule): SnapshotSchedule {
    if (this.#schedules.size >= MAX_SNAPSHOT_SCHEDULES) {
      throw new NovaError('E_SNAPSHOT_SCHEDULE_LIMIT', 'snapshot schedule catalog is full');
    }
    if (!SNAPSHOT_SCHEDULE_ID_PATTERN.test(schedule.scheduleId)) {
      invalid(`schedule ${schedule.scheduleId} is not a valid schedule identifier`);
    }
    if (this.#schedules.has(schedule.scheduleId)) {
      invalid(`schedule ${schedule.scheduleId} already exists`);
    }
    this.#schedules.set(schedule.scheduleId, schedule);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.delete(schedule.scheduleId);
      throw error;
    }
    return schedule;
  }

  /** Schedules of one tenant ordered by identifier sequence. */
  list(tenant: string): readonly SnapshotSchedule[] {
    const schedules: SnapshotSchedule[] = [];
    for (const schedule of this.#schedules.values()) {
      if (schedule.tenant === tenant) schedules.push(schedule);
    }
    schedules.sort(
      (left, right) =>
        Number(left.scheduleId.slice(1)) - Number(right.scheduleId.slice(1)),
    );
    return Object.freeze(schedules);
  }

  /** One schedule visible to `tenant`, or `null`. */
  get(tenant: string, scheduleId: string): SnapshotSchedule | null {
    if (!SNAPSHOT_SCHEDULE_ID_PATTERN.test(scheduleId)) return null;
    const schedule = this.#schedules.get(scheduleId);
    if (schedule === undefined) return null;
    if (schedule.tenant !== tenant) return null;
    return schedule;
  }

  /** Every schedule whose next run is due at `nowMs`, optionally tenant scoped. */
  due(nowMs: number, tenant?: string): readonly SnapshotSchedule[] {
    if (!Number.isFinite(nowMs)) invalid('schedule clock must be a finite millisecond value');
    const schedules: SnapshotSchedule[] = [];
    for (const schedule of this.#schedules.values()) {
      if (schedule.paused) continue;
      if (tenant !== undefined && schedule.tenant !== tenant) continue;
      if (Date.parse(schedule.nextRunAt) > nowMs) continue;
      schedules.push(schedule);
    }
    schedules.sort(
      (left, right) =>
        Number(left.scheduleId.slice(1)) - Number(right.scheduleId.slice(1)),
    );
    return Object.freeze(schedules);
  }

  /** Jobs whose automatic retry is due at `nowMs`, oldest due first. */
  dueRetries(nowMs: number, tenant?: string): readonly SnapshotScheduleDueRetry[] {
    if (!Number.isFinite(nowMs)) invalid('schedule clock must be a finite millisecond value');
    const due: SnapshotScheduleDueRetry[] = [];
    for (const job of this.#jobs) {
      const nextRetryAt = job.nextRetryAt;
      if (nextRetryAt === null || Date.parse(nextRetryAt) > nowMs) continue;
      if (tenant !== undefined && job.tenant !== tenant) continue;
      const schedule = this.#schedules.get(job.scheduleId)!;
      if (schedule.paused) continue;
      due.push(Object.freeze({ schedule, job }));
    }
    due.sort(
      (left, right) =>
        Date.parse(left.job.nextRetryAt!) - Date.parse(right.job.nextRetryAt!) ||
        Number(left.job.jobId.slice(1)) - Number(right.job.jobId.slice(1)),
    );
    return Object.freeze(due);
  }

  /** Delete a schedule and its job history, or `null` when it is not visible. */
  remove(tenant: string, scheduleId: string): SnapshotSchedule | null {
    const schedule = this.get(tenant, scheduleId);
    if (schedule === null) return null;
    const previousJobs = this.#jobs;
    this.#schedules.delete(scheduleId);
    this.#jobs = previousJobs.filter((job) => job.scheduleId !== scheduleId);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, schedule);
      this.#jobs = previousJobs;
      throw error;
    }
    return schedule;
  }

  /** One schedule job visible to `tenant`, or `null`. */
  getJob(tenant: string, jobId: string): SnapshotScheduleJob | null {
    if (!SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(jobId)) return null;
    for (const job of this.#jobs) {
      if (job.jobId === jobId && job.tenant === tenant) return job;
    }
    return null;
  }

  /** One cursor page of a schedule job timeline, newest first. */
  listJobsPage(
    tenant: string,
    scheduleId: string,
    options: SnapshotScheduleJobsListOptions = {},
  ): SnapshotScheduleJobsPage {
    const limit = options.limit ?? DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT;
    if (
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT
    ) {
      invalid(
        `schedule job limit must be an integer in [1, ${MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT}]`,
      );
    }
    const before = options.before ?? null;
    if (
      before !== null &&
      (typeof before !== 'string' || !SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(before))
    ) {
      invalid('schedule job cursor must be a schedule job identifier');
    }
    const matched = this.#jobs.filter(
      (job) =>
        job.tenant === tenant &&
        job.scheduleId === scheduleId &&
        (before === null || Number(job.jobId.slice(1)) < Number(before.slice(1))),
    );
    matched.sort((left, right) => Number(right.jobId.slice(1)) - Number(left.jobId.slice(1)));
    const jobs = Object.freeze(matched.slice(0, limit));
    const nextBefore =
      matched.length > limit ? jobs[jobs.length - 1]!.jobId : null;
    return Object.freeze({ jobs, nextBefore });
  }

  /** Jobs of one schedule visible to `tenant`, newest first. */
  listJobs(
    tenant: string,
    scheduleId: string,
    options: SnapshotScheduleJobsListOptions = {},
  ): readonly SnapshotScheduleJob[] {
    return this.listJobsPage(tenant, scheduleId, options).jobs;
  }

  /**
   * Resolve a job eligible for retry, or throw the matching refusal:
   * `E_NOT_FOUND` when the schedule or job is missing, and
   * `E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE` when the job did not fail, was
   * already retried, or reached the attempt limit.
   */
  requireRetryableJob(
    tenant: string,
    scheduleId: string,
    jobId: string,
  ): SnapshotScheduleJob {
    if (this.get(tenant, scheduleId) === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    const job = this.getJob(tenant, jobId);
    if (job === null || job.scheduleId !== scheduleId) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule job ${jobId} not found`);
    }
    if (job.status !== 'failed') jobNotRetryable(`schedule job ${jobId} did not fail`);
    if (this.#jobs.some((child) => child.retryOf === jobId)) {
      jobNotRetryable(`schedule job ${jobId} was already retried`);
    }
    if (job.attempt >= MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS) {
      jobNotRetryable(`schedule job ${jobId} reached the retry attempt limit`);
    }
    return job;
  }

  /**
   * Pause automatic runs of one schedule with reason `manual`. Pausing is
   * idempotent: pausing an already paused schedule returns it unchanged and
   * writes nothing, so an automatic missed-run suspension keeps its reason.
   */
  pause(tenant: string, scheduleId: string): SnapshotSchedule {
    const schedule = this.get(tenant, scheduleId);
    if (schedule === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    if (schedule.paused) return schedule;
    const updated: SnapshotSchedule = Object.freeze({
      ...schedule,
      paused: true,
      pauseReason: 'manual',
    });
    const previous = this.#schedules.get(scheduleId)!;
    this.#schedules.set(scheduleId, updated);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, previous);
      throw error;
    }
    return updated;
  }

  /**
   * Resume automatic runs of one schedule. A schedule whose next run fell due
   * while paused skips the missed interval instead of catching up: its next
   * run becomes one full interval after `resumedAtMs`. A schedule whose next
   * run is still in the future keeps it. Resuming also clears the pause
   * reason and restarts the cumulative missed-run counter, so a schedule that
   * was auto-paused by its missed-run threshold gets a fresh budget. Resuming
   * an active schedule is a no-op.
   */
  resume(tenant: string, scheduleId: string, resumedAtMs: number): SnapshotSchedule {
    if (!Number.isFinite(resumedAtMs)) {
      invalid('schedule resume clock must be a finite millisecond value');
    }
    const schedule = this.get(tenant, scheduleId);
    if (schedule === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    if (!schedule.paused) return schedule;
    const nextRunAt =
      Date.parse(schedule.nextRunAt) <= resumedAtMs
        ? new Date(resumedAtMs + schedule.intervalSeconds * 1000).toISOString()
        : schedule.nextRunAt;
    const updated: SnapshotSchedule = Object.freeze({
      ...schedule,
      paused: false,
      pauseReason: null,
      missedRunCount: 0,
      lastMissedAt: null,
      nextRunAt,
    });
    const previous = this.#schedules.get(scheduleId)!;
    this.#schedules.set(scheduleId, updated);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, previous);
      throw error;
    }
    return updated;
  }

  /**
   * Edit an existing schedule in place. Mutable fields are `intervalSeconds`,
   * `retention`, `retryPolicy`, `successfulJobsHistoryLimit`,
   * `failedJobsHistoryLimit`, `concurrencyPolicy`, `startingDeadlineSeconds`,
   * `activeDeadlineSeconds`, `misfirePolicy` and `missedRunThreshold`; table,
   * identifiers and pause state are not editable here (use pause and resume).
   * Changing `intervalSeconds` recomputes `nextRunAt` as one full new interval
   * after `nowMs`; every other edit keeps the existing `nextRunAt`, except
   * that a lagging catch-up cursor cannot outlive catch-up mode: when the
   * resulting `nextRunAt` does not follow `lastRunAt` and the resulting
   * misfire policy is not `catchup`, `nextRunAt` becomes one full interval
   * after `nowMs` so the intercepted grid points are not replayed. Shrinking
   * a history limit trims that schedule's existing jobs immediately while
   * pending retries stay protected. Changing `retryPolicy` re-evaluates that
   * schedule's job timeline in the same persisted mutation: pending retries
   * are rescheduled from each job `finishedAt` under the new policy, pending
   * retries the new policy forbids are cancelled at `max(nowMs, finishedAt)`,
   * and failed jobs that were never pending are stamped as cancelled so later
   * policy changes cannot revive them. Cancelled jobs, already retried parents
   * and captured jobs stay terminal; a failed write rolls back both the
   * schedule and the timeline.
   */
  update(
    tenant: string,
    scheduleId: string,
    patch: SnapshotSchedulePatchRequest,
    nowMs: number,
  ): SnapshotSchedule {
    if (!Number.isFinite(nowMs)) {
      invalid('schedule edit clock must be a finite millisecond value');
    }
    const schedule = this.get(tenant, scheduleId);
    if (schedule === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    const intervalSeconds = patch.intervalSeconds ?? schedule.intervalSeconds;
    const retryPolicy =
      patch.retryPolicy === undefined ? schedule.retryPolicy : patch.retryPolicy;
    const misfirePolicy = patch.misfirePolicy ?? schedule.misfirePolicy;
    const lagging =
      misfirePolicy !== 'catchup' &&
      schedule.lastRunAt !== null &&
      Date.parse(schedule.nextRunAt) <= Date.parse(schedule.lastRunAt);
    const nextRunAt =
      intervalSeconds !== schedule.intervalSeconds || lagging
        ? new Date(nowMs + intervalSeconds * 1000).toISOString()
        : schedule.nextRunAt;
    const updated: SnapshotSchedule = Object.freeze({
      ...schedule,
      intervalSeconds,
      retention: patch.retention ?? schedule.retention,
      retryPolicy,
      successfulJobsHistoryLimit:
        patch.successfulJobsHistoryLimit ?? schedule.successfulJobsHistoryLimit,
      failedJobsHistoryLimit: patch.failedJobsHistoryLimit ?? schedule.failedJobsHistoryLimit,
      concurrencyPolicy: patch.concurrencyPolicy ?? schedule.concurrencyPolicy,
      startingDeadlineSeconds:
        patch.startingDeadlineSeconds === undefined
          ? schedule.startingDeadlineSeconds
          : patch.startingDeadlineSeconds,
      activeDeadlineSeconds:
        patch.activeDeadlineSeconds === undefined
          ? schedule.activeDeadlineSeconds
          : patch.activeDeadlineSeconds,
      misfirePolicy,
      missedRunThreshold:
        patch.missedRunThreshold === undefined
          ? schedule.missedRunThreshold
          : patch.missedRunThreshold,
      nextRunAt,
    });
    const previousJobs = this.#jobs;
    const nextJobs = sameRetryPolicy(schedule.retryPolicy, retryPolicy)
      ? this.#jobs
      : retimeScheduleJobsOnPolicyEdit(
          this.#jobs,
          scheduleId,
          retryPolicy,
          nowMs,
          () => this.#sampleRandom(),
        );
    this.#schedules.set(scheduleId, updated);
    this.#jobs = trimScheduleJobs(nextJobs, this.#schedules);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, schedule);
      this.#jobs = previousJobs;
      throw error;
    }
    return updated;
  }

  /**
   * Advance a due schedule past an interval after a skipped or missed run:
   * `nextRunAt` becomes one full interval after `nowMs`, while `lastRunAt`
   * and the last outcome stay untouched.
   */
  rescheduleSkippedRun(
    tenant: string,
    scheduleId: string,
    nowMs: number,
  ): SnapshotSchedule | null {
    if (!Number.isFinite(nowMs)) {
      invalid('schedule skip clock must be a finite millisecond value');
    }
    const schedule = this.get(tenant, scheduleId);
    if (schedule === null) return null;
    const updated: SnapshotSchedule = Object.freeze({
      ...schedule,
      nextRunAt: new Date(nowMs + schedule.intervalSeconds * 1000).toISOString(),
    });
    this.#schedules.set(scheduleId, updated);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, schedule);
      throw error;
    }
    return updated;
  }

  /**
   * Re-arm an active schedule whose automatic run was recovered as abandoned.
   * When `nextRunAt` is due at or before `requeueAtMs`, it moves to
   * `requeueAtMs` (never at or before `lastRunAt`, so the persisted document
   * stays valid) so the next tick treats the retry as a fresh on-time grid
   * point instead of a misfire. Returns the updated schedule, or `null` when
   * the schedule is not visible, is paused or is already scheduled after
   * `requeueAtMs`; nothing is written in those cases.
   */
  requeueAbandonedRun(
    tenant: string,
    scheduleId: string,
    requeueAtMs: number,
  ): SnapshotSchedule | null {
    if (!Number.isFinite(requeueAtMs)) {
      invalid('schedule requeue clock must be a finite millisecond value');
    }
    const schedule = this.get(tenant, scheduleId);
    if (schedule === null || schedule.paused) return null;
    if (Date.parse(schedule.nextRunAt) > requeueAtMs) return null;
    const floor =
      schedule.lastRunAt === null ? requeueAtMs : Date.parse(schedule.lastRunAt) + 1;
    const updated: SnapshotSchedule = Object.freeze({
      ...schedule,
      nextRunAt: new Date(Math.max(requeueAtMs, floor)).toISOString(),
    });
    this.#schedules.set(scheduleId, updated);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, schedule);
      throw error;
    }
    return updated;
  }

  /**
   * Record a scheduled tick that missed its starting deadline. `missedRuns`
   * grid points are added to the cumulative counter, `lastMissedAt` becomes
   * `missedAtMs`, and when `reschedule` is true `nextRunAt` advances one full
   * interval past `missedAtMs` (skip policy). When false the due time stays
   * in place for a late run (fire-once policy or one catch-up grid point).
   * When the cumulative counter reaches the schedule's `missedRunThreshold`,
   * the schedule is paused with reason `missed-run-threshold` in the same
   * persisted mutation. Returns the updated schedule, or `null` when it is
   * not visible to `tenant`.
   */
  recordMisfire(
    tenant: string,
    scheduleId: string,
    missedRuns: number,
    missedAtMs: number,
    reschedule: boolean,
  ): SnapshotSchedule | null {
    if (!Number.isFinite(missedAtMs)) {
      invalid('schedule misfire clock must be a finite millisecond value');
    }
    if (!isIntegerInRange(missedRuns, 1, MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS)) {
      invalid(
        `schedule missed runs must be an integer in [1, ${MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS}]`,
      );
    }
    const schedule = this.get(tenant, scheduleId);
    if (schedule === null) return null;
    const missedRunCount = Math.min(
      MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS,
      schedule.missedRunCount + missedRuns,
    );
    const suspended =
      schedule.missedRunThreshold !== null &&
      missedRunCount >= schedule.missedRunThreshold;
    const updated: SnapshotSchedule = Object.freeze({
      ...schedule,
      nextRunAt: reschedule
        ? new Date(missedAtMs + schedule.intervalSeconds * 1000).toISOString()
        : schedule.nextRunAt,
      missedRunCount,
      lastMissedAt: new Date(missedAtMs).toISOString(),
      paused: suspended ? true : schedule.paused,
      pauseReason: suspended ? 'missed-run-threshold' : schedule.pauseReason,
    });
    this.#schedules.set(scheduleId, updated);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, schedule);
      throw error;
    }
    return updated;
  }

  /**
   * Cancel the pending automatic retry of one failed job. The job itself stays
   * failed and remains manually retryable; the cancellation timestamp is
   * persisted so the timeline shows why no automatic retry will run.
   */
  cancelPendingRetry(
    tenant: string,
    scheduleId: string,
    jobId: string,
    cancelledAtMs: number,
    reason: string | null = null,
  ): SnapshotScheduleJob {
    if (this.get(tenant, scheduleId) === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    const job = this.getJob(tenant, jobId);
    if (job === null || job.scheduleId !== scheduleId) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule job ${jobId} not found`);
    }
    if (job.nextRetryAt === null) {
      throw new NovaError(
        'E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING',
        `snapshot schedule job ${jobId} has no pending retry`,
      );
    }
    if (!Number.isFinite(cancelledAtMs) || cancelledAtMs < Date.parse(job.finishedAt)) {
      invalid('schedule retry cancellation must be at or after the job finished');
    }
    if (reason !== null && !isBoundedString(reason, SNAPSHOT_SCHEDULE_CANCEL_REASON_MAX_LENGTH)) {
      invalid('schedule retry cancellation reason must be a non-empty bounded string or null');
    }
    const cancelled: SnapshotScheduleJob = Object.freeze({
      ...job,
      nextRetryAt: null,
      retryCancelledAt: new Date(cancelledAtMs).toISOString(),
      retryCancelledReason: reason,
    });
    const previousJobs = this.#jobs;
    const updatedJobs = previousJobs.map((existing) =>
      existing.jobId === jobId ? cancelled : existing,
    );
    this.#jobs = trimScheduleJobs(updatedJobs, this.#schedules);
    try {
      this.#persist();
    } catch (error) {
      this.#jobs = previousJobs;
      throw error;
    }
    return cancelled;
  }

  /**
   * Record the outcome of one run and advance `nextRunAt` one interval past
   * `runAtMs`. Returns the updated schedule, or `null` when it was removed
   * while the capture was in flight. Each run also appends a durable job to
   * the retry timeline.
   */
  recordRun(
    tenant: string,
    scheduleId: string,
    runAtMs: number,
    outcome: SnapshotScheduleRunOutcome,
  ): SnapshotSchedule | null {
    return this.recordJobRun(tenant, scheduleId, runAtMs, outcome, { trigger: 'schedule' })
      .schedule;
  }

  /**
   * Record one schedule job. Scheduled and manual jobs advance `nextRunAt`;
   * retry jobs leave the schedule untouched and link to a failed parent job.
   * Returns the updated job and schedule, or two `null` values when the
   * schedule was removed while the capture was in flight.
   */
  recordJobRun(
    tenant: string,
    scheduleId: string,
    runAtMs: number,
    outcome: SnapshotScheduleRunOutcome,
    meta: SnapshotScheduleJobMeta,
  ): SnapshotScheduleJobRecordResult {
    if (!Number.isFinite(runAtMs)) invalid('schedule clock must be a finite millisecond value');
    const previous = this.get(tenant, scheduleId);
    if (previous === null) return Object.freeze({ schedule: null, job: null });
    const trigger = meta.trigger;
    if (!(SNAPSHOT_SCHEDULE_JOB_TRIGGERS as readonly string[]).includes(trigger)) {
      invalid(
        `schedule job trigger must be one of ${SNAPSHOT_SCHEDULE_JOB_TRIGGERS.join(', ')}`,
      );
    }
    const finishedAtMs = meta.finishedAtMs ?? runAtMs;
    if (!Number.isFinite(finishedAtMs) || finishedAtMs < runAtMs) {
      invalid('schedule job finishedAtMs must be a finite timestamp at or after the run start');
    }
    let retryParent: SnapshotScheduleJob | null = null;
    const rawRetryOf = meta.retryOf ?? null;
    if (trigger === 'retry' || trigger === 'auto') {
      if (
        typeof rawRetryOf !== 'string' ||
        !SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(rawRetryOf)
      ) {
        invalid('retry schedule jobs require a retryOf job identifier');
      }
      retryParent = this.requireRetryableJob(tenant, scheduleId, rawRetryOf);
    } else if (rawRetryOf !== null) {
      invalid('only retry schedule jobs may carry retryOf');
    }
    let snapshotId: string | null = null;
    let lastError: string | null = null;
    if ('snapshotId' in outcome) {
      if (!SNAPSHOT_ID_PATTERN.test(outcome.snapshotId)) {
        invalid('schedule outcome snapshotId must be a snapshot identifier');
      }
      snapshotId = outcome.snapshotId;
    } else {
      if (!isBoundedString(outcome.error, MAX_SCHEDULE_ERROR_LENGTH)) {
        invalid('schedule outcome error must be a non-empty bounded string');
      }
      lastError = outcome.error;
    }
    const jobId = `j${this.#nextJobSequence}`;
    const attempt = retryParent === null ? 1 : retryParent.attempt + 1;
    const policy = previous.retryPolicy;
    const scheduled = trigger === 'schedule' || trigger === 'catchup';
    if (!scheduled && meta.scheduledForMs !== undefined) {
      invalid('only schedule and catchup jobs may carry scheduledForMs');
    }
    const scheduledForMs = meta.scheduledForMs ?? runAtMs;
    if (
      !Number.isFinite(scheduledForMs) ||
      scheduledForMs > runAtMs ||
      scheduledForMs < Date.parse(previous.createdAt)
    ) {
      invalid(
        'schedule job scheduledForMs must be a finite timestamp at or after the schedule creation and at or before the run start',
      );
    }
    const retrySuppressed =
      snapshotId === null &&
      !isSnapshotScheduleRetryableFailure(lastError!, policy);
    let nextRetryAt: string | null = null;
    if (
      snapshotId === null &&
      !retrySuppressed &&
      policy !== null &&
      attempt <= policy.maxRetries &&
      attempt < MAX_SNAPSHOT_SCHEDULE_JOB_ATTEMPTS
    ) {
      const sample = policy.jitterPercent === 0 ? 0 : this.#sampleRandom();
      nextRetryAt = new Date(
        finishedAtMs + snapshotScheduleRetryDelayMs(policy, attempt, sample),
      ).toISOString();
    }
    const job: SnapshotScheduleJob = Object.freeze({
      jobId,
      scheduleId: previous.scheduleId,
      tenant: previous.tenant,
      table: previous.table,
      trigger,
      attempt,
      retryOf: retryParent === null ? null : retryParent.jobId,
      status: snapshotId !== null ? 'captured' : 'failed',
      snapshotId,
      error: lastError,
      startedAt: new Date(runAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      scheduledFor: scheduled ? new Date(scheduledForMs).toISOString() : null,
      nextRetryAt,
      retryCancelledAt: null,
      retryCancelledReason: null,
      retrySuppressed,
    });
    let updated: SnapshotSchedule = previous;
    if (trigger !== 'retry' && trigger !== 'auto') {
      updated = Object.freeze({
        scheduleId: previous.scheduleId,
        tenant: previous.tenant,
        table: previous.table,
        intervalSeconds: previous.intervalSeconds,
        retention: previous.retention,
        retryPolicy: previous.retryPolicy,
        createdAt: previous.createdAt,
        nextRunAt: new Date(
          (trigger === 'catchup' ? scheduledForMs : runAtMs) +
            previous.intervalSeconds * 1000,
        ).toISOString(),
        lastRunAt: new Date(runAtMs).toISOString(),
        lastSnapshotId: snapshotId,
        lastStatus: snapshotId !== null ? 'captured' : 'failed',
        lastError,
        paused: previous.paused,
        successfulJobsHistoryLimit: previous.successfulJobsHistoryLimit,
        failedJobsHistoryLimit: previous.failedJobsHistoryLimit,
        concurrencyPolicy: previous.concurrencyPolicy,
        startingDeadlineSeconds: previous.startingDeadlineSeconds,
        activeDeadlineSeconds: previous.activeDeadlineSeconds,
        misfirePolicy: previous.misfirePolicy,
        missedRunCount: previous.missedRunCount,
        lastMissedAt: previous.lastMissedAt,
        missedRunThreshold: previous.missedRunThreshold,
        pauseReason: previous.pauseReason,
      });
    }
    const previousJobs = this.#jobs;
    const previousNextJobSequence = this.#nextJobSequence;
    const retainedJobs =
      retryParent === null
        ? previousJobs
        : previousJobs.map((existing) =>
            existing.jobId === retryParent.jobId
              ? Object.freeze({ ...existing, nextRetryAt: null })
              : existing,
          );
    this.#schedules.set(scheduleId, updated);
    this.#jobs = trimScheduleJobs([...retainedJobs, job], this.#schedules);
    this.#nextJobSequence = previousNextJobSequence + 1;
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, previous);
      this.#jobs = previousJobs;
      this.#nextJobSequence = previousNextJobSequence;
      throw error;
    }
    return Object.freeze({ schedule: updated, job });
  }

  #sampleRandom(): number {
    const sample = this.#random();
    if (!Number.isFinite(sample) || sample < 0 || sample >= 1) {
      invalid('schedule random source must return a number in [0, 1)');
    }
    return sample;
  }

  #load(file: string): void {
    if (!existsSync(file)) return;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
        `snapshot schedule state could not be read: ${describeSnapshotScheduleFailure(error).message}`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return stateCorrupt('snapshot schedule state is not valid JSON');
    }
    const parsed = parseScheduleStateDocument(raw);
    this.#nextSequence = parsed.nextSequence;
    this.#nextJobSequence = parsed.nextJobSequence;
    this.#jobs = parsed.jobs;
    for (const schedule of parsed.schedules) {
      this.#schedules.set(schedule.scheduleId, schedule);
    }
  }

  #persist(): void {
    if (this.#file === null) return;
    const schedules = [...this.#schedules.values()].sort((left, right) =>
      left.scheduleId.localeCompare(right.scheduleId, 'en'),
    );
    const jobs = [...this.#jobs].sort(
      (left, right) => Number(left.jobId.slice(1)) - Number(right.jobId.slice(1)),
    );
    const text = canonicalJson({
      schema: SNAPSHOT_SCHEDULES_SCHEMA,
      nextSequence: this.#nextSequence,
      nextJobSequence: this.#nextJobSequence,
      schedules,
      jobs,
    });
    const temporary = `${this.#file}.tmp`;
    try {
      writeFileSync(temporary, text, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.#file);
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
        `snapshot schedule state could not be persisted: ${describeSnapshotScheduleFailure(error).message}`,
      );
    }
  }
}

/** Normalize a capture or retention failure into a structured run error. */
export function describeSnapshotScheduleFailure(error: unknown): SnapshotScheduleRunError {
  if (error instanceof NovaError) {
    return Object.freeze({ code: error.code, message: error.message });
  }
  return Object.freeze({
    code: 'E_INTERNAL',
    message: error instanceof Error ? error.message : String(error),
  });
}
