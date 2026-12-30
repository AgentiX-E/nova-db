/**
 * Cross-node replication of the storage activity journal and the snapshot
 * schedule job ledger.
 *
 * One node may follow any number of peer nodes over HTTP and merge their
 * retained storage activity records (`GET /snapshots/events/history`) and
 * snapshot schedule job records (`GET /snapshots/schedules` plus
 * `GET /snapshots/schedules/:id/jobs`) into one local read-only fleet ledger.
 * Records are keyed by source id and their native identifiers, so the merge
 * is idempotent across repeated pulls and restarts, and every source keeps an
 * independent cursor so a slow or broken peer never blocks the remaining
 * sources.
 *
 * Activity paging is forward-only on the remote `after` marker. The first
 * sync of a source (or a source whose cursor fell out of the remote retention
 * window and answered HTTP 409) bootstraps from the newest retained page and
 * walks older pages with `before` for at most `maxPages` pages. Schedule jobs
 * are read newest page first per schedule and stop as soon as one page is
 * already fully known locally, bounded by `maxPages` pages per schedule.
 *
 * The merged ledger and its cursors persist best effort to one JSON document;
 * a missing, damaged or foreign document is ignored and replication simply
 * starts again from the remote window. Persistence failures never fail a
 * replication round.
 *
 * Every source carries its own health: a failed round increments its failure
 * streak and pushes the next attempt out with exponential backoff bounded by
 * `backoffBaseMs` and `backoffMaxMs`, while a successful round or a push
 * ingestion resets the streak. Sources still inside their backoff window are
 * skipped by background pulls until `force` is requested. Peers may also push
 * their records in through `POST /snapshots/fleet/ingest`, and every newly
 * ingested activity record receives a durable local sequence that
 * `GET /snapshots/fleet/stream` fans out as an incremental SSE subscription
 * with `Last-Event-ID` resume.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import { parseClusterClockStamp } from './cluster-clock.ts';
import {
  DEFAULT_STORAGE_EVENT_REPLAY_LIMIT,
  MAX_STORAGE_EVENT_REPLAY_LIMIT,
  STORAGE_EVENT_ID_PATTERN,
  STORAGE_EVENT_TYPES,
  formatStorageEventId,
  type StorageEvent,
  type StorageEventType,
} from './storage-events.ts';
import {
  DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT,
  MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT,
  SNAPSHOT_SCHEDULE_ID_PATTERN,
  SNAPSHOT_SCHEDULE_JOB_ID_PATTERN,
  type SnapshotScheduleJob,
} from './storage-snapshot-schedules.ts';

/** Default state document name under `dataDir`. */
export const STORAGE_FLEET_REPLICATION_FILE = 'storage-fleet-replication.json';

/** Schema version written into every replication state document. */
export const STORAGE_FLEET_REPLICATION_SCHEMA = 2;

/** State document schemas this node can load; older schemas upgrade on the next write. */
export const STORAGE_FLEET_REPLICATION_READABLE_SCHEMAS: readonly number[] = Object.freeze([1, 2]);

/** Largest number of peer nodes one replicator may follow. */
export const MAX_STORAGE_FLEET_REPLICATION_SOURCES = 16;

/** Default base delay before retrying a failed source in milliseconds. */
export const DEFAULT_STORAGE_FLEET_BACKOFF_BASE_MS = 1_000;

/** Shortest configurable source retry base delay in milliseconds. */
export const MIN_STORAGE_FLEET_BACKOFF_BASE_MS = 100;

/** Longest configurable source retry base delay in milliseconds. */
export const MAX_STORAGE_FLEET_BACKOFF_BASE_MS = 60_000;

/** Default ceiling of the exponential source retry backoff in milliseconds. */
export const DEFAULT_STORAGE_FLEET_BACKOFF_MAX_MS = 30_000;

/** Shortest configurable source retry backoff ceiling in milliseconds. */
export const MIN_STORAGE_FLEET_BACKOFF_MAX_MS = 100;

/** Longest configurable source retry backoff ceiling in milliseconds. */
export const MAX_STORAGE_FLEET_BACKOFF_MAX_MS = 600_000;

/** Consecutive failures after which a source health state becomes `down`. */
export const STORAGE_FLEET_SOURCE_DOWN_FAILURES = 3;

/** Closed set of source health states reported by `StorageFleetReplicator.status`. */
export const STORAGE_FLEET_SOURCE_HEALTH_STATES = Object.freeze([
  'healthy',
  'degraded',
  'down',
] as const);

/** Default heartbeat interval of a fleet activity SSE stream in milliseconds. */
export const DEFAULT_STORAGE_FLEET_STREAM_HEARTBEAT_MS = 15_000;

/** Shortest configurable fleet activity SSE heartbeat in milliseconds. */
export const MIN_STORAGE_FLEET_STREAM_HEARTBEAT_MS = 100;

/** Longest configurable fleet activity SSE heartbeat in milliseconds. */
export const MAX_STORAGE_FLEET_STREAM_HEARTBEAT_MS = 60_000;

/** Default maximum number of fleet records one SSE stream emits before closing. */
export const DEFAULT_STORAGE_FLEET_STREAM_MAX_EVENTS = 100;

/** Largest configurable number of fleet records one SSE stream emits. */
export const MAX_STORAGE_FLEET_STREAM_MAX_EVENTS = 1_000;

/** Largest number of records accepted by one push ingestion request. */
export const MAX_STORAGE_FLEET_INGEST_RECORDS = 500;

/** Pattern of a fleet activity sequence id used as an SSE resume marker. */
export const STORAGE_FLEET_SEQUENCE_ID_PATTERN = /^f[1-9][0-9]{0,15}$/;

/** Format a fleet activity sequence as its SSE event id (`f<n>`). */
export function formatStorageFleetSequenceId(sequence: number): string {
  return `f${sequence}`;
}

/** Parse a fleet SSE event id (`f<n>`) into its sequence, or `null` when invalid. */
export function parseStorageFleetSequenceId(value: string): number | null {
  if (!STORAGE_FLEET_SEQUENCE_ID_PATTERN.test(value)) return null;
  const sequence = Number(value.slice(1));
  return Number.isSafeInteger(sequence) ? sequence : null;
}

/** Default background pull interval in milliseconds. */
export const DEFAULT_STORAGE_FLEET_REPLICATION_INTERVAL_MS = 2_000;

/** Shortest background pull interval a node may configure. */
export const MIN_STORAGE_FLEET_REPLICATION_INTERVAL_MS = 100;

/** Longest background pull interval a node may configure. */
export const MAX_STORAGE_FLEET_REPLICATION_INTERVAL_MS = 60_000;

/** Default number of pages read per source, activity window or schedule. */
export const DEFAULT_STORAGE_FLEET_REPLICATION_MAX_PAGES = 10;

/** Largest number of pages one pull may read per source, activity window or schedule. */
export const MAX_STORAGE_FLEET_REPLICATION_MAX_PAGES = 100;

/** Default retained replicated activity records across every source. */
export const DEFAULT_STORAGE_FLEET_ACTIVITY_CAPACITY = 1_000;

/** Smallest retained replicated activity window. */
export const MIN_STORAGE_FLEET_ACTIVITY_CAPACITY = 1;

/** Largest retained replicated activity window. */
export const MAX_STORAGE_FLEET_ACTIVITY_CAPACITY = 10_000;

/** Default retained replicated schedule job records. */
export const DEFAULT_STORAGE_FLEET_JOB_CAPACITY = 1_000;

/** Closed set of supported `storageFleetReplication` option names. */
export const STORAGE_FLEET_REPLICATION_OPTION_KEYS: ReadonlySet<string> = new Set([
  'sources',
  'stateFile',
  'intervalMs',
  'activityLimit',
  'jobLimit',
  'maxPages',
  'activityCapacity',
  'jobCapacity',
  'backoffBaseMs',
  'backoffMaxMs',
  'fetch',
  'now',
  'onRemoteClock',
]);

/** Query parameters accepted by `GET /snapshots/fleet/activity`. */
export const STORAGE_FLEET_ACTIVITY_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'source',
  'type',
]);

/** Query parameters accepted by `GET /snapshots/fleet/jobs`. */
export const STORAGE_FLEET_JOBS_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'source',
  'scheduleId',
  'status',
]);

/** Query parameters accepted by `POST /snapshots/fleet/replication/tick`. */
export const STORAGE_FLEET_TICK_QUERY_KEYS: ReadonlySet<string> = new Set(['force']);

/** Closed set of fields accepted by `POST /snapshots/fleet/ingest`. */
export const STORAGE_FLEET_INGEST_BODY_KEYS: ReadonlySet<string> = new Set([
  'source',
  'activity',
  'jobs',
  'clock',
]);

/** Query parameters accepted by `GET /snapshots/fleet/stream`. */
export const STORAGE_FLEET_STREAM_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'source',
  'type',
  'after',
  'heartbeatMs',
  'maxEvents',
]);

/** Identifier pattern a replication source id must match. */
export const STORAGE_FLEET_REPLICATION_SOURCE_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

/** One peer node whose storage ledgers are replicated locally. */
export interface StorageFleetReplicationSource {
  /** Stable source identifier. */
  readonly id: string;
  /** Base URL of the peer node, for example `http://127.0.0.1:8080`. */
  readonly baseUrl: string;
  /** Extra request headers sent with every request, such as a tenant header. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Replication settings accepted by server options. */
export interface StorageFleetReplicationOptions {
  /** Peer nodes pulled in order on every replication round. */
  readonly sources: readonly StorageFleetReplicationSource[];
  /** JSON file persisting cursors and merged records; `null` keeps memory only. */
  readonly stateFile?: string | null;
  /** Background pull interval in milliseconds, or `null` to disable the timer. */
  readonly intervalMs?: number | null;
  /** Activity records requested per remote page; defaults to 50, at most 200. */
  readonly activityLimit?: number;
  /** Schedule jobs requested per remote page; defaults to 20, at most 100. */
  readonly jobLimit?: number;
  /** Pages read per source window or schedule; defaults to 10, at most 100. */
  readonly maxPages?: number;
  /** Retained replicated activity records; defaults to 1000, at most 10000. */
  readonly activityCapacity?: number;
  /** Retained replicated schedule job records; defaults to 1000, at most 10000. */
  readonly jobCapacity?: number;
  /** Base delay before retrying a failed source in milliseconds; defaults to 1000. */
  readonly backoffBaseMs?: number;
  /** Ceiling of the exponential source retry backoff in milliseconds; defaults to 30000. */
  readonly backoffMaxMs?: number;
  /** Request implementation; defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Clock returning epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Observer called with every peer clock learned by pull or push replication. */
  readonly onRemoteClock?: (sourceId: string, clock: string) => void;
}

/** Validated replication settings with every default resolved. */
export interface ResolvedStorageFleetReplicationOptions {
  readonly sources: readonly StorageFleetReplicationSource[];
  readonly stateFile: string | null;
  readonly intervalMs: number | null;
  readonly activityLimit: number;
  readonly jobLimit: number;
  readonly maxPages: number;
  readonly activityCapacity: number;
  readonly jobCapacity: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  readonly fetch: typeof fetch | undefined;
  readonly now: () => number;
  readonly onRemoteClock: ((sourceId: string, clock: string) => void) | null;
}

/** Observed health of one followed source. */
export interface StorageFleetSourceHealth {
  readonly sourceId: string;
  readonly state: StorageFleetSourceHealthState;
  readonly consecutiveFailures: number;
  readonly lastAttemptAt: number | null;
  readonly lastSuccessAt: number | null;
  readonly nextAttemptAt: number | null;
  readonly lastError: string | null;
}

/** Coarse health classification of a replicated source. */
export type StorageFleetSourceHealthState = 'healthy' | 'degraded' | 'down';

/** One replicated storage activity record tagged with its source node. */
export interface StorageFleetActivityRecord {
  readonly sequence: number;
  readonly source: string;
  readonly event: StorageEvent;
}

/** One replicated snapshot schedule job record tagged with its source node. */
export interface StorageFleetJobRecord {
  readonly source: string;
  readonly scheduleId: string;
  readonly job: SnapshotScheduleJob;
}

/** Filters accepted when reading the replicated activity ledger. */
export interface StorageFleetActivityOptions {
  /** Maximum records returned, newest kept; defaults to 50 and at most 200. */
  readonly limit?: number;
  /** Only records replicated from this source id, or `null` for every source. */
  readonly source?: string | null;
  /** Only records of this activity type, or `null` for every type. */
  readonly type?: StorageEventType | null;
}

/** Filters accepted when reading the replicated schedule job ledger. */
export interface StorageFleetJobOptions {
  /** Maximum records returned, newest kept; defaults to 20 and at most 100. */
  readonly limit?: number;
  /** Only records replicated from this source id, or `null` for every source. */
  readonly source?: string | null;
  /** Only jobs of this schedule id, or `null` for every schedule. */
  readonly scheduleId?: string | null;
  /** Only jobs in this status, or `null` for every status. */
  readonly status?: 'captured' | 'failed' | null;
}

/** Outcome of replicating storage activity from one source during one round. */
export interface StorageFleetActivityReplicationResult {
  readonly ok: boolean;
  /** True when the source was inside its backoff window and was not contacted. */
  readonly skipped: boolean;
  readonly cursor: number;
  readonly ingested: number;
  readonly pages: number;
  /** True when an incremental cursor was refused and the window was re-bootstrapped. */
  readonly reset: boolean;
  readonly error?: string;
}

/** Outcome of replicating schedule jobs from one source during one round. */
export interface StorageFleetJobsReplicationResult {
  readonly ok: boolean;
  /** True when the source was inside its backoff window and was not contacted. */
  readonly skipped: boolean;
  readonly cursor: number;
  readonly ingested: number;
  readonly pages: number;
  /** Schedules listed by the source during this round. */
  readonly schedules: number;
  readonly error?: string;
}

/** Outcome of replicating one source during one round. */
export interface StorageFleetReplicationSourceResult {
  readonly sourceId: string;
  /** True when the whole source was skipped because its backoff had not elapsed. */
  readonly skipped: boolean;
  readonly activity: StorageFleetActivityReplicationResult;
  readonly jobs: StorageFleetJobsReplicationResult;
}

/** Options of one replication round. */
export interface StorageFleetPullOptions {
  /** Contact every source even when it is still inside its backoff window. */
  readonly force?: boolean;
}

/** Outcome of one replication round over every configured source. */
export interface StorageFleetReplicationReport {
  readonly at: number;
  readonly activity: number;
  readonly jobs: number;
  readonly sources: readonly StorageFleetReplicationSourceResult[];
}

/** Durable cursor pair of one source. */
export interface StorageFleetReplicationCursor {
  readonly sourceId: string;
  readonly activityCursor: number;
  readonly jobsCursor: number;
}

/** Observed replication state: followed sources, cursors, ledger sizes and last round. */
export interface StorageFleetReplicatorStatus {
  readonly sources: readonly string[];
  readonly cursors: readonly StorageFleetReplicationCursor[];
  readonly health: readonly StorageFleetSourceHealth[];
  readonly activityCount: number;
  readonly jobCount: number;
  readonly lastReport: StorageFleetReplicationReport | null;
}

/** One schedule job pushed by a peer together with its schedule id. */
export interface StorageFleetIngestJob {
  readonly scheduleId: string;
  readonly job: SnapshotScheduleJob;
}

/** Validated push ingestion request accepted by `StorageFleetReplicator.ingest`. */
export interface StorageFleetIngestRequest {
  readonly source: string;
  readonly activity: readonly StorageEvent[];
  readonly jobs: readonly StorageFleetIngestJob[];
  /** Optional hybrid logical clock stamp of the pushing peer. */
  readonly clock?: string | null;
}

/** Accepted and duplicate counts of one pushed record family. */
export interface StorageFleetIngestCounts {
  readonly accepted: number;
  readonly duplicates: number;
}

/** Outcome of one push ingestion request. */
export interface StorageFleetIngestResult {
  readonly source: string;
  readonly activity: StorageFleetIngestCounts;
  readonly jobs: StorageFleetIngestCounts;
}

/** Parsed request of `GET /snapshots/fleet/stream`. */
export interface StorageFleetStreamRequest {
  readonly limit: number;
  readonly source: string | null;
  readonly type: StorageEventType | null;
  readonly after: number | null;
  readonly heartbeatMs: number;
  readonly maxEvents: number;
}

/** Filters and cursor accepted when reading the replicated activity backlog. */
export interface StorageFleetActivityBacklogOptions extends StorageFleetActivityOptions {
  /** Only records with a local sequence above this cursor, or `null` for the newest records. */
  readonly after?: number | null;
}

/** Minimal response surface `pipeStorageFleetStream` writes SSE frames to. */
export interface StorageFleetStreamResponse {
  writeHead(status: number, headers: Record<string, string>): unknown;
  flushHeaders?: () => void;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', listener: () => void): unknown;
}

interface SourceCursorState {
  activity: number;
  jobs: number;
  consecutiveFailures: number;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  nextAttemptAt: number | null;
  lastError: string | null;
}

interface HistoryPage {
  readonly events: readonly StorageEvent[];
  readonly nextBefore: string | null;
  readonly nextAfter: string | null;
}

type HistoryPageResult =
  | { readonly kind: 'page'; readonly page: HistoryPage }
  | { readonly kind: 'unavailable' };

interface JobsPage {
  readonly jobs: readonly SnapshotScheduleJob[];
  readonly nextBefore: string | null;
}

function boundedOption(
  value: unknown,
  path: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(path, `must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function parseReplicationSources(value: unknown): readonly StorageFleetReplicationSource[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_STORAGE_FLEET_REPLICATION_SOURCES
  ) {
    throw new ConfigError(
      'storageFleetReplication.sources',
      `must be an array of 1..${MAX_STORAGE_FLEET_REPLICATION_SOURCES} replication sources`,
    );
  }
  const seen = new Set<string>();
  const sources: StorageFleetReplicationSource[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index] as unknown;
    const itemPath = `storageFleetReplication.sources[${index}]`;
    if (!isPlainObject(raw)) throw new ConfigError(itemPath, 'must be an object');
    for (const key of Object.keys(raw)) {
      if (key !== 'id' && key !== 'baseUrl' && key !== 'headers') {
        throw new ConfigError(`${itemPath}.${key}`, 'is not a supported field');
      }
    }
    const id = raw['id'];
    if (typeof id !== 'string' || !STORAGE_FLEET_REPLICATION_SOURCE_ID_PATTERN.test(id)) {
      throw new ConfigError(
        `${itemPath}.id`,
        'must match [A-Za-z0-9][A-Za-z0-9._:@-]{0,127}',
      );
    }
    if (seen.has(id)) throw new ConfigError(`${itemPath}.id`, 'must not repeat source ids');
    seen.add(id);
    const baseUrl = raw['baseUrl'];
    if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
      throw new ConfigError(`${itemPath}.baseUrl`, 'must be an http(s) URL');
    }
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new ConfigError(`${itemPath}.baseUrl`, 'must be an http(s) URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ConfigError(`${itemPath}.baseUrl`, 'must be an http(s) URL');
    }
    let headers: Readonly<Record<string, string>> | undefined;
    const rawHeaders = raw['headers'];
    if (rawHeaders !== undefined) {
      if (!isPlainObject(rawHeaders)) {
        throw new ConfigError(`${itemPath}.headers`, 'must be an object of string header values');
      }
      const parsedHeaders: Record<string, string> = {};
      for (const [name, entry] of Object.entries(rawHeaders)) {
        if (typeof entry !== 'string') {
          throw new ConfigError(`${itemPath}.headers.${name}`, 'must be a string');
        }
        parsedHeaders[name] = entry;
      }
      headers = Object.freeze(parsedHeaders);
    }
    sources.push(
      Object.freeze({
        id,
        baseUrl: baseUrl.replace(/\/+$/, ''),
        ...(headers === undefined ? {} : { headers }),
      }),
    );
  }
  return Object.freeze(sources);
}

/**
 * Validate `storageFleetReplication` server options. `undefined` disables
 * cross-node replication; any other value must be a closed option object with
 * at least one source and resolves every default.
 */
export function parseStorageFleetReplicationOptions(
  value: unknown,
): ResolvedStorageFleetReplicationOptions | null {
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    throw new ConfigError('storageFleetReplication', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!STORAGE_FLEET_REPLICATION_OPTION_KEYS.has(key)) {
      throw new ConfigError(
        `storageFleetReplication.${key}`,
        'is not a supported option',
      );
    }
  }
  const sources = parseReplicationSources(value['sources']);
  const rawStateFile = value['stateFile'];
  let stateFile: string | null = null;
  if (rawStateFile !== undefined && rawStateFile !== null) {
    if (typeof rawStateFile !== 'string' || rawStateFile.length === 0) {
      throw new ConfigError(
        'storageFleetReplication.stateFile',
        'must be a non-empty string or null',
      );
    }
    stateFile = rawStateFile;
  }
  const rawInterval = value['intervalMs'];
  let intervalMs: number | null = DEFAULT_STORAGE_FLEET_REPLICATION_INTERVAL_MS;
  if (rawInterval === null) {
    intervalMs = null;
  } else if (rawInterval !== undefined) {
    intervalMs = boundedOption(
      rawInterval,
      'storageFleetReplication.intervalMs',
      DEFAULT_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
      MIN_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
      MAX_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
    );
  }
  const activityLimit = boundedOption(
    value['activityLimit'],
    'storageFleetReplication.activityLimit',
    DEFAULT_STORAGE_EVENT_REPLAY_LIMIT,
    1,
    MAX_STORAGE_EVENT_REPLAY_LIMIT,
  );
  const jobLimit = boundedOption(
    value['jobLimit'],
    'storageFleetReplication.jobLimit',
    DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT,
    1,
    MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT,
  );
  const maxPages = boundedOption(
    value['maxPages'],
    'storageFleetReplication.maxPages',
    DEFAULT_STORAGE_FLEET_REPLICATION_MAX_PAGES,
    1,
    MAX_STORAGE_FLEET_REPLICATION_MAX_PAGES,
  );
  const activityCapacity = boundedOption(
    value['activityCapacity'],
    'storageFleetReplication.activityCapacity',
    DEFAULT_STORAGE_FLEET_ACTIVITY_CAPACITY,
    MIN_STORAGE_FLEET_ACTIVITY_CAPACITY,
    MAX_STORAGE_FLEET_ACTIVITY_CAPACITY,
  );
  const jobCapacity = boundedOption(
    value['jobCapacity'],
    'storageFleetReplication.jobCapacity',
    DEFAULT_STORAGE_FLEET_JOB_CAPACITY,
    MIN_STORAGE_FLEET_ACTIVITY_CAPACITY,
    MAX_STORAGE_FLEET_ACTIVITY_CAPACITY,
  );
  const backoffBaseMs = boundedOption(
    value['backoffBaseMs'],
    'storageFleetReplication.backoffBaseMs',
    DEFAULT_STORAGE_FLEET_BACKOFF_BASE_MS,
    MIN_STORAGE_FLEET_BACKOFF_BASE_MS,
    MAX_STORAGE_FLEET_BACKOFF_BASE_MS,
  );
  const backoffMaxMs = boundedOption(
    value['backoffMaxMs'],
    'storageFleetReplication.backoffMaxMs',
    DEFAULT_STORAGE_FLEET_BACKOFF_MAX_MS,
    MIN_STORAGE_FLEET_BACKOFF_MAX_MS,
    MAX_STORAGE_FLEET_BACKOFF_MAX_MS,
  );
  if (backoffMaxMs < backoffBaseMs) {
    throw new ConfigError(
      'storageFleetReplication.backoffMaxMs',
      'must be greater than or equal to backoffBaseMs',
    );
  }
  const rawFetch = value['fetch'];
  if (rawFetch !== undefined && typeof rawFetch !== 'function') {
    throw new ConfigError('storageFleetReplication.fetch', 'must be a function');
  }
  const rawNow = value['now'];
  if (rawNow !== undefined && typeof rawNow !== 'function') {
    throw new ConfigError('storageFleetReplication.now', 'must be a function');
  }
  const rawOnRemoteClock = value['onRemoteClock'];
  if (rawOnRemoteClock !== undefined && typeof rawOnRemoteClock !== 'function') {
    throw new ConfigError('storageFleetReplication.onRemoteClock', 'must be a function');
  }
  return Object.freeze({
    sources,
    stateFile,
    intervalMs,
    activityLimit,
    jobLimit,
    maxPages,
    activityCapacity,
    jobCapacity,
    backoffBaseMs,
    backoffMaxMs,
    fetch: rawFetch as typeof fetch | undefined,
    now: (rawNow as (() => number) | undefined) ?? Date.now,
    onRemoteClock:
      (rawOnRemoteClock as ((sourceId: string, clock: string) => void) | undefined) ?? null,
  });
}

function activityRecordKey(source: string, eventId: string): string {
  return `${source}\0${eventId}`;
}

function jobRecordKey(source: string, jobId: string): string {
  return `${source}\0${jobId}`;
}

function describeFailure(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

function invalidPage(detail: string): NovaError {
  return new NovaError('E_VALIDATION_FAILED', `remote fleet ledger page is invalid: ${detail}`);
}

function parseFleetActivityEvent(raw: unknown): StorageEvent | null {
  if (!isPlainObject(raw)) return null;
  const eventId = raw['eventId'];
  const sequence = raw['sequence'];
  const type = raw['type'];
  const tenant = raw['tenant'];
  const at = raw['at'];
  const subjectId = raw['subjectId'];
  const summary = raw['summary'];
  if (typeof eventId !== 'string' || !STORAGE_EVENT_ID_PATTERN.test(eventId)) return null;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) return null;
  if (typeof type !== 'string' || !(STORAGE_EVENT_TYPES as readonly string[]).includes(type)) {
    return null;
  }
  if (typeof tenant !== 'string' || tenant.length === 0) return null;
  if (typeof at !== 'string' || at.length === 0) return null;
  if (subjectId !== null && typeof subjectId !== 'string') return null;
  if (typeof summary !== 'string' || summary.length === 0) return null;
  return Object.freeze({
    eventId,
    sequence,
    type: type as StorageEventType,
    tenant,
    at,
    subjectId,
    summary,
  });
}

function parseFleetScheduleJob(raw: unknown, scheduleId: string): SnapshotScheduleJob | null {
  if (!isPlainObject(raw)) return null;
  const jobId = raw['jobId'];
  if (typeof jobId !== 'string' || !SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(jobId)) return null;
  if (raw['scheduleId'] !== scheduleId) return null;
  const tenant = raw['tenant'];
  if (typeof tenant !== 'string' || tenant.length === 0) return null;
  const status = raw['status'];
  if (status !== 'captured' && status !== 'failed') return null;
  const startedAt = raw['startedAt'];
  if (typeof startedAt !== 'string' || startedAt.length === 0) return null;
  return Object.freeze({ ...raw, jobId, scheduleId, tenant, status, startedAt }) as unknown as SnapshotScheduleJob;
}

function parseOptionalEventId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !STORAGE_EVENT_ID_PATTERN.test(value)) {
    throw invalidPage('activity cursor is not a storage event id');
  }
  return value;
}

function parseHistoryPage(raw: unknown): HistoryPage {
  if (!isPlainObject(raw)) throw invalidPage('document must be an object');
  const results = raw['results'];
  if (!isPlainObject(results)) throw invalidPage('document has no results object');
  const rawEvents = results['events'];
  if (!Array.isArray(rawEvents)) throw invalidPage('events must be an array');
  const events: StorageEvent[] = [];
  for (const item of rawEvents) {
    const event = parseFleetActivityEvent(item);
    if (event !== null) events.push(event);
  }
  return Object.freeze({
    events: Object.freeze(events),
    nextBefore: parseOptionalEventId(results['nextBefore']),
    nextAfter: parseOptionalEventId(results['nextAfter']),
  });
}

function parseScheduleIdList(raw: unknown): readonly string[] {
  if (!isPlainObject(raw)) throw invalidPage('schedule document must be an object');
  const results = raw['results'];
  if (!isPlainObject(results)) throw invalidPage('schedule document has no results object');
  const schedules = results['schedules'];
  if (!Array.isArray(schedules)) throw invalidPage('schedules must be an array');
  const ids: string[] = [];
  for (const entry of schedules) {
    const scheduleId = isPlainObject(entry) ? entry['scheduleId'] : undefined;
    if (typeof scheduleId !== 'string' || !SNAPSHOT_SCHEDULE_ID_PATTERN.test(scheduleId)) {
      throw invalidPage('schedule entry has no valid scheduleId');
    }
    ids.push(scheduleId);
  }
  return Object.freeze(ids);
}

function parseJobsPage(raw: unknown, scheduleId: string): JobsPage {
  if (!isPlainObject(raw)) throw invalidPage('jobs document must be an object');
  const results = raw['results'];
  if (!isPlainObject(results)) throw invalidPage('jobs document has no results object');
  const rawJobs = results['jobs'];
  if (!Array.isArray(rawJobs)) throw invalidPage('jobs must be an array');
  const jobs: SnapshotScheduleJob[] = [];
  for (const item of rawJobs) {
    const job = parseFleetScheduleJob(item, scheduleId);
    if (job !== null) jobs.push(job);
  }
  const rawNext = results['nextBefore'];
  const nextBefore = rawNext === null || rawNext === undefined ? null : rawNext;
  if (
    nextBefore !== null &&
    (typeof nextBefore !== 'string' || !SNAPSHOT_SCHEDULE_JOB_ID_PATTERN.test(nextBefore))
  ) {
    throw invalidPage('jobs cursor is not a schedule job id');
  }
  return Object.freeze({ jobs: Object.freeze(jobs), nextBefore });
}

interface StoredActivityRecord {
  readonly sequence: number | null;
  readonly source: string;
  readonly event: StorageEvent;
}

function parseStoredActivityRecord(raw: unknown): StoredActivityRecord | null {
  if (!isPlainObject(raw)) return null;
  const source = raw['source'];
  if (typeof source !== 'string' || source.length === 0) return null;
  const event = parseFleetActivityEvent(raw['event']);
  if (event === null) return null;
  const rawSequence = raw['sequence'];
  let sequence: number | null = null;
  if (rawSequence !== undefined) {
    if (typeof rawSequence !== 'number' || !Number.isSafeInteger(rawSequence) || rawSequence < 1) {
      return null;
    }
    sequence = rawSequence;
  }
  return { sequence, source, event };
}

function parseStoredJobRecord(raw: unknown): StorageFleetJobRecord | null {
  if (!isPlainObject(raw)) return null;
  const source = raw['source'];
  if (typeof source !== 'string' || source.length === 0) return null;
  const scheduleId = raw['scheduleId'];
  if (typeof scheduleId !== 'string' || !SNAPSHOT_SCHEDULE_ID_PATTERN.test(scheduleId)) {
    return null;
  }
  const job = parseFleetScheduleJob(raw['job'], scheduleId);
  if (job === null) return null;
  return Object.freeze({ source, scheduleId, job });
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sourceHealthState(failures: number): StorageFleetSourceHealthState {
  if (failures === 0) return 'healthy';
  return failures >= STORAGE_FLEET_SOURCE_DOWN_FAILURES ? 'down' : 'degraded';
}

function sourceBackoffMs(baseMs: number, maxMs: number, failures: number): number {
  const exponent = Math.min(failures - 1, 30);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

function storedTimestamp(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

/**
 * Pulls the storage activity journal and the snapshot schedule job ledger
 * from peer nodes, merging them into one deduplicated local fleet ledger
 * with a durable cursor per source.
 */
export class StorageFleetReplicator {
  readonly #sources: readonly StorageFleetReplicationSource[];
  readonly #stateFile: string | null;
  readonly #intervalMs: number | null;
  readonly #activityLimit: number;
  readonly #jobLimit: number;
  readonly #maxPages: number;
  readonly #activityCapacity: number;
  readonly #jobCapacity: number;
  readonly #backoffBaseMs: number;
  readonly #backoffMaxMs: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #onRemoteClock: ((sourceId: string, clock: string) => void) | null;
  readonly #activity: StorageFleetActivityRecord[] = [];
  readonly #jobs: StorageFleetJobRecord[] = [];
  readonly #activityKeys = new Set<string>();
  readonly #jobKeys = new Set<string>();
  readonly #cursors = new Map<string, SourceCursorState>();
  readonly #subscribers = new Set<(record: StorageFleetActivityRecord) => void>();
  #nextSequence = 0;
  #writeSequence = 0;
  #lastReport: StorageFleetReplicationReport | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #disposed = false;

  constructor(options: ResolvedStorageFleetReplicationOptions) {
    this.#sources = options.sources;
    this.#stateFile = options.stateFile;
    this.#intervalMs = options.intervalMs;
    this.#activityLimit = options.activityLimit;
    this.#jobLimit = options.jobLimit;
    this.#maxPages = options.maxPages;
    this.#activityCapacity = options.activityCapacity;
    this.#jobCapacity = options.jobCapacity;
    this.#backoffBaseMs = options.backoffBaseMs;
    this.#backoffMaxMs = options.backoffMaxMs;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now;
    this.#onRemoteClock = options.onRemoteClock;
    for (const source of this.#sources) {
      this.#cursors.set(source.id, {
        activity: 0,
        jobs: 0,
        consecutiveFailures: 0,
        lastAttemptAt: null,
        lastSuccessAt: null,
        nextAttemptAt: null,
        lastError: null,
      });
    }
    this.#load();
    if (this.#intervalMs !== null) {
      this.#timer = setInterval(() => {
        void this.pullOnce();
      }, this.#intervalMs);
      this.#timer.unref?.();
    }
  }

  /** Followed sources, cursors, source health, ledger sizes and the last round report. */
  status(): StorageFleetReplicatorStatus {
    return Object.freeze({
      sources: Object.freeze(this.#sources.map((source) => source.id)),
      cursors: Object.freeze(
        this.#sources.map((source) => {
          const state = this.#cursors.get(source.id)!;
          return Object.freeze({
            sourceId: source.id,
            activityCursor: state.activity,
            jobsCursor: state.jobs,
          });
        }),
      ),
      health: Object.freeze(
        this.#sources.map((source) => this.#healthOf(source.id)),
      ),
      activityCount: this.#activity.length,
      jobCount: this.#jobs.length,
      lastReport: this.#lastReport,
    });
  }

  /** Replicated activity records, oldest first, keeping the newest `limit` matches. */
  activity(options: StorageFleetActivityOptions = {}): readonly StorageFleetActivityRecord[] {
    const { limit, source, type } = this.#normalizeActivityFilter(options);
    const matched = this.#activity.filter(
      (record) =>
        (source === null || record.source === source) &&
        (type === null || record.event.type === type),
    );
    matched.sort(
      (left, right) =>
        Date.parse(left.event.at) - Date.parse(right.event.at) ||
        compareText(left.source, right.source) ||
        left.event.sequence - right.event.sequence,
    );
    return Object.freeze(matched.slice(-limit));
  }

  /**
   * Replicated activity records in local ingestion order. With `after` the
   * oldest matching records above that local sequence are returned, otherwise
   * the newest `limit` matches; `sequence` always ascends so callers can resume
   * from the last sequence they saw.
   */
  activityBacklog(
    options: StorageFleetActivityBacklogOptions = {},
  ): readonly StorageFleetActivityRecord[] {
    const { limit, source, type } = this.#normalizeActivityFilter(options);
    const after = options.after ?? null;
    if (after !== null && (!Number.isSafeInteger(after) || after < 0)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'fleet activity backlog cursor must be a non-negative integer',
      );
    }
    const matched = this.#activity.filter(
      (record) =>
        (source === null || record.source === source) &&
        (type === null || record.event.type === type) &&
        (after === null || record.sequence > after),
    );
    return Object.freeze(after === null ? matched.slice(-limit) : matched.slice(0, limit));
  }

  /** Subscribe to live ingestion of new activity records; returns the unsubscribe callback. */
  subscribe(listener: (record: StorageFleetActivityRecord) => void): () => void {
    this.#subscribers.add(listener);
    return () => {
      this.#subscribers.delete(listener);
    };
  }

  /** Replicated schedule jobs, oldest first, keeping the newest `limit` matches. */
  jobs(options: StorageFleetJobOptions = {}): readonly StorageFleetJobRecord[] {
    const limit = options.limit ?? DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `fleet job limit must be an integer in [1, ${MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT}]`,
      );
    }
    const source = options.source ?? null;
    const scheduleId = options.scheduleId ?? null;
    if (scheduleId !== null && !SNAPSHOT_SCHEDULE_ID_PATTERN.test(scheduleId)) {
      throw new NovaError('E_VALIDATION_FAILED', 'fleet job schedule filter is not a schedule id');
    }
    const status = options.status ?? null;
    if (status !== null && status !== 'captured' && status !== 'failed') {
      throw new NovaError('E_VALIDATION_FAILED', `unknown schedule job status ${String(status)}`);
    }
    const matched = this.#jobs.filter(
      (record) =>
        (source === null || record.source === source) &&
        (scheduleId === null || record.scheduleId === scheduleId) &&
        (status === null || record.job.status === status),
    );
    matched.sort(
      (left, right) =>
        Date.parse(left.job.startedAt) - Date.parse(right.job.startedAt) ||
        compareText(left.source, right.source) ||
        Number(left.job.jobId.slice(1)) - Number(right.job.jobId.slice(1)),
    );
    return Object.freeze(matched.slice(-limit));
  }

  /**
   * Pull every configured source once and answer the round report. Sources
   * still inside their failure backoff window are skipped unless `force` is
   * set. Source failures are recorded on the report and on source health
   * instead of thrown, so one broken peer never blocks replication from the
   * remaining sources.
   */
  async pullOnce(options: StorageFleetPullOptions = {}): Promise<StorageFleetReplicationReport> {
    const force = options.force ?? false;
    const results: StorageFleetReplicationSourceResult[] = [];
    let activity = 0;
    let jobs = 0;
    for (const source of this.#sources) {
      const state = this.#cursors.get(source.id)!;
      const now = this.#now();
      if (!force && state.nextAttemptAt !== null && now < state.nextAttemptAt) {
        results.push(
          Object.freeze({
            sourceId: source.id,
            skipped: true,
            activity: Object.freeze({
              ok: true,
              skipped: true,
              cursor: state.activity,
              ingested: 0,
              pages: 0,
              reset: false,
            }),
            jobs: Object.freeze({
              ok: true,
              skipped: true,
              cursor: state.jobs,
              ingested: 0,
              pages: 0,
              schedules: 0,
            }),
          }),
        );
        continue;
      }
      const result = await this.#pullSource(source);
      activity += result.activity.ingested;
      jobs += result.jobs.ingested;
      results.push(result);
      this.#recordSourceOutcome(source.id, result, now);
      this.#persist();
    }
    const report: StorageFleetReplicationReport = Object.freeze({
      at: this.#now(),
      activity,
      jobs,
      sources: Object.freeze(results),
    });
    this.#lastReport = report;
    return report;
  }

  /**
   * Merge records pushed by a peer. Every record is already validated by
   * `parseStorageFleetIngestBody`, so the merge is a pure idempotent upsert:
   * unknown records are appended, already-known records are counted as
   * duplicates, and the source is marked healthy because it just proved
   * liveness. Throws `E_VALIDATION_FAILED` for a source id that is not
   * configured on this replicator.
   */
  ingest(request: StorageFleetIngestRequest): StorageFleetIngestResult {
    const state = this.#cursors.get(request.source);
    if (state === undefined) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `unknown replication source ${request.source}`,
      );
    }
    let acceptedActivity = 0;
    let duplicateActivity = 0;
    for (const event of request.activity) {
      if (this.#ingestActivity(request.source, event)) acceptedActivity += 1;
      else duplicateActivity += 1;
    }
    let acceptedJobs = 0;
    let duplicateJobs = 0;
    for (const entry of request.jobs) {
      const number = Number(entry.job.jobId.slice(1));
      if (number > state.jobs) state.jobs = number;
      if (this.#jobKeys.has(jobRecordKey(request.source, entry.job.jobId))) {
        duplicateJobs += 1;
        continue;
      }
      this.#ingestJob(request.source, entry.scheduleId, entry.job);
      acceptedJobs += 1;
    }
    const now = this.#now();
    state.consecutiveFailures = 0;
    state.nextAttemptAt = null;
    state.lastError = null;
    state.lastSuccessAt = now;
    state.lastAttemptAt = now;
    this.#persist();
    if (this.#onRemoteClock !== null && typeof request.clock === 'string') {
      try {
        this.#onRemoteClock(request.source, request.clock);
      } catch {
        // A failing clock observer must never turn a successful merge into an error.
      }
    }
    return Object.freeze({
      source: request.source,
      activity: Object.freeze({ accepted: acceptedActivity, duplicates: duplicateActivity }),
      jobs: Object.freeze({ accepted: acceptedJobs, duplicates: duplicateJobs }),
    });
  }

  /** Stop the background timer; `pullOnce` stays usable and the ledger stays readable. */
  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** Whether background replication still runs. */
  get disposed(): boolean {
    return this.#disposed;
  }

  async #pullSource(source: StorageFleetReplicationSource): Promise<StorageFleetReplicationSourceResult> {
    const activity = await this.#pullActivity(source);
    const jobs = await this.#pullJobs(source);
    if (this.#onRemoteClock !== null) {
      const clock = await this.#pullClock(source);
      if (clock !== null) {
        try {
          this.#onRemoteClock(source.id, clock);
        } catch {
          // A failing clock observer must never turn a successful pull into an error.
        }
      }
    }
    return Object.freeze({ sourceId: source.id, skipped: false, activity, jobs });
  }

  async #pullClock(source: StorageFleetReplicationSource): Promise<string | null> {
    try {
      const response = await this.#fetch(`${source.baseUrl}/cluster/clock`, {
        headers: { accept: 'application/json', ...source.headers },
      });
      if (!response.ok) return null;
      const payload = (await response.json()) as unknown;
      if (!isPlainObject(payload)) return null;
      const results = payload['results'];
      if (!isPlainObject(results)) return null;
      const clock = results['clock'];
      if (typeof clock !== 'string' || parseClusterClockStamp(clock) === null) return null;
      return clock;
    } catch {
      return null;
    }
  }

  #healthOf(sourceId: string): StorageFleetSourceHealth {
    const state = this.#cursors.get(sourceId)!;
    return Object.freeze({
      sourceId,
      state: sourceHealthState(state.consecutiveFailures),
      consecutiveFailures: state.consecutiveFailures,
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      nextAttemptAt: state.nextAttemptAt,
      lastError: state.lastError,
    });
  }

  #recordSourceOutcome(
    sourceId: string,
    result: StorageFleetReplicationSourceResult,
    now: number,
  ): void {
    const state = this.#cursors.get(sourceId)!;
    state.lastAttemptAt = now;
    if (result.activity.ok && result.jobs.ok) {
      state.consecutiveFailures = 0;
      state.nextAttemptAt = null;
      state.lastError = null;
      state.lastSuccessAt = now;
      return;
    }
    state.consecutiveFailures += 1;
    state.lastError = result.activity.ok
      ? (result.jobs.error as string)
      : (result.activity.error as string);
    state.nextAttemptAt =
      now + sourceBackoffMs(this.#backoffBaseMs, this.#backoffMaxMs, state.consecutiveFailures);
  }

  #normalizeActivityFilter(options: StorageFleetActivityOptions): {
    readonly limit: number;
    readonly source: string | null;
    readonly type: StorageEventType | null;
  } {
    const limit = options.limit ?? DEFAULT_STORAGE_EVENT_REPLAY_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STORAGE_EVENT_REPLAY_LIMIT) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `fleet activity limit must be an integer in [1, ${MAX_STORAGE_EVENT_REPLAY_LIMIT}]`,
      );
    }
    const source = options.source ?? null;
    const type = options.type ?? null;
    if (type !== null && !(STORAGE_EVENT_TYPES as readonly string[]).includes(type)) {
      throw new NovaError('E_VALIDATION_FAILED', `unknown storage event type ${String(type)}`);
    }
    return { limit, source, type };
  }

  async #pullActivity(
    source: StorageFleetReplicationSource,
  ): Promise<StorageFleetActivityReplicationResult> {
    const state = this.#cursors.get(source.id)!;
    const headers: Record<string, string> = { accept: 'application/json', ...source.headers };
    let cursor = state.activity;
    let ingested = 0;
    let pages = 0;
    let reset = false;
    let error: string | null = null;
    try {
      if (cursor > 0) {
        while (pages < this.#maxPages) {
          const outcome = await this.#fetchHistoryPage(
            source,
            headers,
            `after=${formatStorageEventId(cursor)}&limit=${this.#activityLimit}`,
          );
          pages += 1;
          if (outcome.kind === 'unavailable') {
            reset = true;
            cursor = 0;
            state.activity = 0;
            break;
          }
          const events = outcome.page.events;
          for (const event of events) {
            if (this.#ingestActivity(source.id, event)) ingested += 1;
          }
          if (events.length > 0) {
            cursor = events[events.length - 1]!.sequence;
            state.activity = cursor;
          }
          if (outcome.page.nextAfter === null || events.length === 0) break;
        }
      }
      if (cursor === 0) {
        let before: string | null = null;
        let highest = 0;
        while (pages < this.#maxPages) {
          const query =
            before === null
              ? `limit=${this.#activityLimit}`
              : `before=${before}&limit=${this.#activityLimit}`;
          const outcome = await this.#fetchHistoryPage(source, headers, query);
          pages += 1;
          if (outcome.kind === 'unavailable') {
            throw new Error('remote storage activity history is unavailable');
          }
          for (const event of outcome.page.events) {
            if (event.sequence > highest) highest = event.sequence;
            if (this.#ingestActivity(source.id, event)) ingested += 1;
          }
          if (outcome.page.nextBefore === null || outcome.page.events.length === 0) break;
          before = outcome.page.nextBefore;
        }
        if (highest > 0) {
          cursor = highest;
          state.activity = highest;
        }
      }
    } catch (failure) {
      error = describeFailure(failure);
    }
    return Object.freeze({
      ok: error === null,
      skipped: false,
      cursor: state.activity,
      ingested,
      pages,
      reset,
      ...(error === null ? {} : { error }),
    });
  }

  async #fetchHistoryPage(
    source: StorageFleetReplicationSource,
    headers: Readonly<Record<string, string>>,
    query: string,
  ): Promise<HistoryPageResult> {
    const response = await this.#fetch(`${source.baseUrl}/snapshots/events/history?${query}`, {
      headers,
    });
    if (response.status === 409) return { kind: 'unavailable' };
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { kind: 'page', page: parseHistoryPage(await response.json()) };
  }

  async #pullJobs(
    source: StorageFleetReplicationSource,
  ): Promise<StorageFleetJobsReplicationResult> {
    const state = this.#cursors.get(source.id)!;
    const headers: Record<string, string> = { accept: 'application/json', ...source.headers };
    let ingested = 0;
    let pages = 0;
    let schedules = 0;
    let error: string | null = null;
    try {
      const listed = await this.#fetch(`${source.baseUrl}/snapshots/schedules`, { headers });
      if (!listed.ok) throw new Error(`HTTP ${listed.status}`);
      const ids = parseScheduleIdList(await listed.json());
      schedules = ids.length;
      for (const scheduleId of ids) {
        let before: string | null = null;
        for (let index = 0; index < this.#maxPages; index += 1) {
          const query =
            before === null
              ? `limit=${this.#jobLimit}`
              : `before=${before}&limit=${this.#jobLimit}`;
          const response = await this.#fetch(
            `${source.baseUrl}/snapshots/schedules/${encodeURIComponent(scheduleId)}/jobs?${query}`,
            { headers },
          );
          if (response.status === 404) break;
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const page = parseJobsPage(await response.json(), scheduleId);
          pages += 1;
          let allSeen = page.jobs.length > 0;
          for (const job of page.jobs) {
            const number = Number(job.jobId.slice(1));
            if (number > state.jobs) state.jobs = number;
            if (this.#jobKeys.has(jobRecordKey(source.id, job.jobId))) continue;
            allSeen = false;
            this.#ingestJob(source.id, scheduleId, job);
            ingested += 1;
          }
          if (allSeen || page.nextBefore === null || page.jobs.length === 0) break;
          before = page.nextBefore;
        }
      }
    } catch (failure) {
      error = describeFailure(failure);
    }
    return Object.freeze({
      ok: error === null,
      skipped: false,
      cursor: state.jobs,
      ingested,
      pages,
      schedules,
      ...(error === null ? {} : { error }),
    });
  }

  #ingestActivity(source: string, event: StorageEvent, sequence?: number): boolean {
    const key = activityRecordKey(source, event.eventId);
    if (this.#activityKeys.has(key)) return false;
    this.#activityKeys.add(key);
    const assigned = sequence ?? this.#nextSequence + 1;
    if (assigned > this.#nextSequence) this.#nextSequence = assigned;
    const record = Object.freeze({ sequence: assigned, source, event });
    this.#activity.push(record);
    while (this.#activity.length > this.#activityCapacity) {
      const removed = this.#activity.shift()!;
      this.#activityKeys.delete(activityRecordKey(removed.source, removed.event.eventId));
    }
    this.#notify(record);
    return true;
  }

  #notify(record: StorageFleetActivityRecord): void {
    for (const listener of [...this.#subscribers]) {
      try {
        listener(record);
      } catch {
        // A broken subscriber must never fail the replication that produced the record.
      }
    }
  }

  #ingestJob(source: string, scheduleId: string, job: SnapshotScheduleJob): void {
    this.#jobKeys.add(jobRecordKey(source, job.jobId));
    this.#jobs.push(Object.freeze({ source, scheduleId, job }));
    while (this.#jobs.length > this.#jobCapacity) {
      let oldest = 0;
      let oldestAt = Date.parse(this.#jobs[0]!.job.startedAt);
      for (let index = 1; index < this.#jobs.length; index += 1) {
        const startedAt = Date.parse(this.#jobs[index]!.job.startedAt);
        if (startedAt < oldestAt) {
          oldest = index;
          oldestAt = startedAt;
        }
      }
      const [removed] = this.#jobs.splice(oldest, 1);
      this.#jobKeys.delete(jobRecordKey(removed!.source, removed!.job.jobId));
    }
  }

  #load(): void {
    const file = this.#stateFile;
    if (file === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    const schema = parsed['schema'];
    if (
      typeof schema !== 'number' ||
      !STORAGE_FLEET_REPLICATION_READABLE_SCHEMAS.includes(schema)
    ) {
      return;
    }
    if (nonNegativeInteger(parsed['nextSequence'])) {
      this.#nextSequence = parsed['nextSequence'];
    }
    const cursors = isPlainObject(parsed['cursors']) ? parsed['cursors'] : {};
    const health = isPlainObject(parsed['health']) ? parsed['health'] : {};
    for (const source of this.#sources) {
      const rawEntry = cursors[source.id];
      const entry: Record<string, unknown> = isPlainObject(rawEntry) ? rawEntry : {};
      const state = this.#cursors.get(source.id)!;
      if (nonNegativeInteger(entry['activity'])) state.activity = entry['activity'];
      if (nonNegativeInteger(entry['jobs'])) state.jobs = entry['jobs'];
      const rawHealth = health[source.id];
      if (!isPlainObject(rawHealth)) continue;
      if (nonNegativeInteger(rawHealth['consecutiveFailures'])) {
        state.consecutiveFailures = rawHealth['consecutiveFailures'];
      }
      const lastAttemptAt = storedTimestamp(rawHealth['lastAttemptAt']);
      if (lastAttemptAt !== undefined) state.lastAttemptAt = lastAttemptAt;
      const lastSuccessAt = storedTimestamp(rawHealth['lastSuccessAt']);
      if (lastSuccessAt !== undefined) state.lastSuccessAt = lastSuccessAt;
      const nextAttemptAt = storedTimestamp(rawHealth['nextAttemptAt']);
      if (nextAttemptAt !== undefined) state.nextAttemptAt = nextAttemptAt;
      if (typeof rawHealth['lastError'] === 'string') state.lastError = rawHealth['lastError'];
    }
    const storedActivity = Array.isArray(parsed['activity']) ? parsed['activity'] : [];
    for (const item of storedActivity) {
      const record = parseStoredActivityRecord(item);
      if (record === null) continue;
      if (this.#activityKeys.has(activityRecordKey(record.source, record.event.eventId))) continue;
      this.#ingestActivity(record.source, record.event, record.sequence ?? undefined);
    }
    const storedJobs = Array.isArray(parsed['jobs']) ? parsed['jobs'] : [];
    for (const item of storedJobs) {
      const record = parseStoredJobRecord(item);
      if (record === null) continue;
      if (this.#jobKeys.has(jobRecordKey(record.source, record.job.jobId))) continue;
      this.#ingestJob(record.source, record.scheduleId, record.job);
    }
  }

  #persist(): void {
    const file = this.#stateFile;
    if (file === null) return;
    this.#writeSequence += 1;
    const temporary = `${file}.${process.pid}.${this.#writeSequence}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const cursors: Record<string, { activity: number; jobs: number }> = {};
      const health: Record<
        string,
        {
          consecutiveFailures: number;
          lastAttemptAt: number | null;
          lastSuccessAt: number | null;
          nextAttemptAt: number | null;
          lastError: string | null;
        }
      > = {};
      for (const [sourceId, state] of this.#cursors) {
        cursors[sourceId] = { activity: state.activity, jobs: state.jobs };
        health[sourceId] = {
          consecutiveFailures: state.consecutiveFailures,
          lastAttemptAt: state.lastAttemptAt,
          lastSuccessAt: state.lastSuccessAt,
          nextAttemptAt: state.nextAttemptAt,
          lastError: state.lastError,
        };
      }
      const document = {
        schema: STORAGE_FLEET_REPLICATION_SCHEMA,
        nextSequence: this.#nextSequence,
        cursors,
        health,
        activity: this.#activity,
        jobs: this.#jobs,
      };
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, file);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created, was already moved or cannot be removed.
      }
    }
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Parse the query of `GET /snapshots/fleet/activity`.
 */
export function parseStorageFleetActivityQuery(url: URL): StorageFleetActivityOptions {
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_STORAGE_EVENT_REPLAY_LIMIT;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      throw new NovaError('E_VALIDATION_FAILED', 'limit must be a positive integer');
    }
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STORAGE_EVENT_REPLAY_LIMIT) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query limit must be an integer in [1, ${MAX_STORAGE_EVENT_REPLAY_LIMIT}]`,
      );
    }
  }
  const rawSource = url.searchParams.get('source');
  const source = rawSource === null || rawSource.length === 0 ? null : rawSource;
  if (rawSource !== null && rawSource.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'query source must be a non-empty source id');
  }
  const rawType = url.searchParams.get('type');
  let type: StorageEventType | null = null;
  if (rawType !== null) {
    if (!(STORAGE_EVENT_TYPES as readonly string[]).includes(rawType)) {
      throw new NovaError('E_VALIDATION_FAILED', `unknown storage event type ${JSON.stringify(rawType)}`);
    }
    type = rawType as StorageEventType;
  }
  return Object.freeze({ limit, source, type });
}

/**
 * Parse the query of `GET /snapshots/fleet/jobs`.
 */
export function parseStorageFleetJobsQuery(url: URL): StorageFleetJobOptions {
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_SNAPSHOT_SCHEDULE_JOB_LIMIT;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      throw new NovaError('E_VALIDATION_FAILED', 'limit must be a positive integer');
    }
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query limit must be an integer in [1, ${MAX_SNAPSHOT_SCHEDULE_JOB_LIMIT}]`,
      );
    }
  }
  const rawSource = url.searchParams.get('source');
  if (rawSource !== null && rawSource.length === 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'query source must be a non-empty source id');
  }
  const rawSchedule = url.searchParams.get('scheduleId');
  let scheduleId: string | null = null;
  if (rawSchedule !== null) {
    if (!SNAPSHOT_SCHEDULE_ID_PATTERN.test(rawSchedule)) {
      throw new NovaError('E_VALIDATION_FAILED', 'query scheduleId must be a schedule id');
    }
    scheduleId = rawSchedule;
  }
  const rawStatus = url.searchParams.get('status');
  let status: 'captured' | 'failed' | null = null;
  if (rawStatus !== null) {
    if (rawStatus !== 'captured' && rawStatus !== 'failed') {
      throw new NovaError('E_VALIDATION_FAILED', 'query status must be captured or failed');
    }
    status = rawStatus;
  }
  return Object.freeze({ limit, source: rawSource, scheduleId, status });
}

function parseFleetQueryInteger(
  url: URL,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query ${name} must be an integer in [${min}, ${max}]`,
    );
  }
  return value;
}

/**
 * Parse the query of `POST /snapshots/fleet/replication/tick`.
 */
export function parseStorageFleetTickQuery(url: URL): StorageFleetPullOptions {
  const raw = url.searchParams.get('force');
  if (raw === null) return Object.freeze({ force: false });
  if (raw === 'true') return Object.freeze({ force: true });
  if (raw === 'false') return Object.freeze({ force: false });
  throw new NovaError('E_VALIDATION_FAILED', 'query force must be true or false');
}

/**
 * Parse the query and `Last-Event-ID` header of `GET /snapshots/fleet/stream`.
 */
export function parseStorageFleetStreamQuery(
  url: URL,
  lastEventId?: string,
): StorageFleetStreamRequest {
  const limit = parseFleetQueryInteger(
    url,
    'limit',
    DEFAULT_STORAGE_EVENT_REPLAY_LIMIT,
    1,
    MAX_STORAGE_EVENT_REPLAY_LIMIT,
  );
  const heartbeatMs = parseFleetQueryInteger(
    url,
    'heartbeatMs',
    DEFAULT_STORAGE_FLEET_STREAM_HEARTBEAT_MS,
    MIN_STORAGE_FLEET_STREAM_HEARTBEAT_MS,
    MAX_STORAGE_FLEET_STREAM_HEARTBEAT_MS,
  );
  const maxEvents = parseFleetQueryInteger(
    url,
    'maxEvents',
    DEFAULT_STORAGE_FLEET_STREAM_MAX_EVENTS,
    1,
    MAX_STORAGE_FLEET_STREAM_MAX_EVENTS,
  );
  const rawSource = url.searchParams.get('source');
  let source: string | null = null;
  if (rawSource !== null) {
    if (!STORAGE_FLEET_REPLICATION_SOURCE_ID_PATTERN.test(rawSource)) {
      throw new NovaError('E_VALIDATION_FAILED', 'query source must be a replication source id');
    }
    source = rawSource;
  }
  const rawType = url.searchParams.get('type');
  let type: StorageEventType | null = null;
  if (rawType !== null) {
    if (!(STORAGE_EVENT_TYPES as readonly string[]).includes(rawType)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `unknown storage event type ${JSON.stringify(rawType)}`,
      );
    }
    type = rawType as StorageEventType;
  }
  let after: number | null = null;
  const rawAfter = url.searchParams.get('after');
  if (rawAfter !== null) {
    const parsed = parseStorageFleetSequenceId(rawAfter);
    if (parsed === null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query after ${JSON.stringify(rawAfter)} is not a fleet sequence id`,
      );
    }
    after = parsed;
  }
  if (lastEventId !== undefined) {
    const parsed = parseStorageFleetSequenceId(lastEventId);
    if (parsed === null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `Last-Event-ID ${JSON.stringify(lastEventId)} is not a fleet sequence id`,
        { lastEventId },
      );
    }
    if (after !== null && after !== parsed) {
      throw new NovaError('E_VALIDATION_FAILED', 'query after and Last-Event-ID disagree');
    }
    after = parsed;
  }
  return Object.freeze({ limit, source, type, after, heartbeatMs, maxEvents });
}

/**
 * Parse and validate the closed JSON body of `POST /snapshots/fleet/ingest`.
 * Every record is validated before the caller mutates any ledger state.
 */
export function parseStorageFleetIngestBody(body: unknown): StorageFleetIngestRequest {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (!STORAGE_FLEET_INGEST_BODY_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
    }
  }
  const source = body['source'];
  if (typeof source !== 'string' || !STORAGE_FLEET_REPLICATION_SOURCE_ID_PATTERN.test(source)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.source must be a replication source id');
  }
  const activity: StorageEvent[] = [];
  const rawActivity = body['activity'];
  if (rawActivity !== undefined) {
    if (!Array.isArray(rawActivity) || rawActivity.length > MAX_STORAGE_FLEET_INGEST_RECORDS) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `body.activity must be an array of at most ${MAX_STORAGE_FLEET_INGEST_RECORDS} records`,
      );
    }
    for (let index = 0; index < rawActivity.length; index += 1) {
      const event = parseFleetActivityEvent(rawActivity[index]);
      if (event === null) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `body.activity[${index}] is not a storage activity event`,
        );
      }
      activity.push(event);
    }
  }
  const jobs: StorageFleetIngestJob[] = [];
  const rawJobs = body['jobs'];
  if (rawJobs !== undefined) {
    if (!Array.isArray(rawJobs) || rawJobs.length > MAX_STORAGE_FLEET_INGEST_RECORDS) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `body.jobs must be an array of at most ${MAX_STORAGE_FLEET_INGEST_RECORDS} records`,
      );
    }
    for (let index = 0; index < rawJobs.length; index += 1) {
      const rawJob = rawJobs[index];
      if (!isPlainObject(rawJob)) {
        throw new NovaError('E_VALIDATION_FAILED', `body.jobs[${index}] must be an object`);
      }
      for (const key of Object.keys(rawJob)) {
        if (key !== 'scheduleId' && key !== 'job') {
          throw new NovaError(
            'E_VALIDATION_FAILED',
            `body.jobs[${index}].${key} is not a supported field`,
          );
        }
      }
      const scheduleId = rawJob['scheduleId'];
      if (typeof scheduleId !== 'string' || !SNAPSHOT_SCHEDULE_ID_PATTERN.test(scheduleId)) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `body.jobs[${index}].scheduleId must be a schedule id`,
        );
      }
      const job = parseFleetScheduleJob(rawJob['job'], scheduleId);
      if (job === null) {
        throw new NovaError('E_VALIDATION_FAILED', `body.jobs[${index}].job is not a schedule job`);
      }
      jobs.push(Object.freeze({ scheduleId, job }));
    }
  }
  const rawClock = body['clock'];
  let clock: string | null = null;
  if (rawClock !== undefined && rawClock !== null) {
    if (typeof rawClock !== 'string' || parseClusterClockStamp(rawClock) === null) {
      throw new NovaError('E_VALIDATION_FAILED', 'body.clock must be a cluster clock stamp');
    }
    clock = rawClock;
  }
  return Object.freeze({
    source,
    activity: Object.freeze(activity),
    jobs: Object.freeze(jobs),
    clock,
  });
}

/**
 * Stream replicated fleet activity records as SSE. The subscription is opened
 * before the backlog is read so no record ingested during connection setup is
 * lost; `lastWritten` deduplicates records that appear in both the backlog and
 * the live subscription. The stream ends after `maxEvents` records with a
 * `closed` frame and cleans up its subscription on client disconnect.
 */
export function pipeStorageFleetStream(
  replicator: StorageFleetReplicator,
  request: StorageFleetStreamRequest,
  res: StorageFleetStreamResponse,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-nova-storage-fleet-stream': 'sse',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();
  let closed = false;
  let emitted = 0;
  let lastWritten = request.after ?? 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: () => void;
  function matches(record: StorageFleetActivityRecord): boolean {
    return (
      (request.source === null || record.source === request.source) &&
      (request.type === null || record.event.type === request.type)
    );
  }
  function stop(): void {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    unsubscribe();
  }
  function finishStream(): void {
    stop();
    res.write(`event: closed\ndata: ${JSON.stringify({ reason: 'max_events' })}\n\n`);
    res.end();
  }
  function writeRecord(record: StorageFleetActivityRecord): void {
    lastWritten = record.sequence;
    res.write(
      `id: ${formatStorageFleetSequenceId(record.sequence)}\nevent: fleet\ndata: ${JSON.stringify(record)}\n\n`,
    );
    emitted += 1;
    if (emitted >= request.maxEvents) {
      closed = true;
      finishStream();
    }
  }
  unsubscribe = replicator.subscribe((record) => {
    if (record.sequence <= lastWritten || !matches(record)) return;
    writeRecord(record);
  });
  res.on('close', () => {
    if (closed) return;
    closed = true;
    stop();
  });
  const initial = replicator.activityBacklog({
    limit: request.limit,
    source: request.source,
    type: request.type,
    after: request.after,
  });
  for (const record of initial) {
    if (closed) break;
    writeRecord(record);
  }
  if (closed) return;
  heartbeatTimer = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, request.heartbeatMs);
  heartbeatTimer.unref?.();
}
