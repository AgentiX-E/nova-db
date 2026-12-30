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
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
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
export const STORAGE_FLEET_REPLICATION_SCHEMA = 1;

/** Largest number of peer nodes one replicator may follow. */
export const MAX_STORAGE_FLEET_REPLICATION_SOURCES = 16;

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
  'fetch',
  'now',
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
  /** Request implementation; defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Clock returning epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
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
  readonly fetch: typeof fetch | undefined;
  readonly now: () => number;
}

/** One replicated storage activity record tagged with its source node. */
export interface StorageFleetActivityRecord {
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
  readonly activity: StorageFleetActivityReplicationResult;
  readonly jobs: StorageFleetJobsReplicationResult;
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
  readonly activityCount: number;
  readonly jobCount: number;
  readonly lastReport: StorageFleetReplicationReport | null;
}

interface SourceCursorState {
  activity: number;
  jobs: number;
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
  const rawFetch = value['fetch'];
  if (rawFetch !== undefined && typeof rawFetch !== 'function') {
    throw new ConfigError('storageFleetReplication.fetch', 'must be a function');
  }
  const rawNow = value['now'];
  if (rawNow !== undefined && typeof rawNow !== 'function') {
    throw new ConfigError('storageFleetReplication.now', 'must be a function');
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
    fetch: rawFetch as typeof fetch | undefined,
    now: (rawNow as (() => number) | undefined) ?? Date.now,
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

function parseStoredActivityRecord(raw: unknown): StorageFleetActivityRecord | null {
  if (!isPlainObject(raw)) return null;
  const source = raw['source'];
  if (typeof source !== 'string' || source.length === 0) return null;
  const event = parseFleetActivityEvent(raw['event']);
  if (event === null) return null;
  return Object.freeze({ source, event });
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
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #activity: StorageFleetActivityRecord[] = [];
  readonly #jobs: StorageFleetJobRecord[] = [];
  readonly #activityKeys = new Set<string>();
  readonly #jobKeys = new Set<string>();
  readonly #cursors = new Map<string, SourceCursorState>();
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
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now;
    for (const source of this.#sources) {
      this.#cursors.set(source.id, { activity: 0, jobs: 0 });
    }
    this.#load();
    if (this.#intervalMs !== null) {
      this.#timer = setInterval(() => {
        void this.pullOnce();
      }, this.#intervalMs);
      this.#timer.unref?.();
    }
  }

  /** Followed sources, cursors, ledger sizes and the last round report. */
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
      activityCount: this.#activity.length,
      jobCount: this.#jobs.length,
      lastReport: this.#lastReport,
    });
  }

  /** Replicated activity records, oldest first, keeping the newest `limit` matches. */
  activity(options: StorageFleetActivityOptions = {}): readonly StorageFleetActivityRecord[] {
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
   * Pull every configured source once and answer the round report. Source
   * failures are recorded on the report instead of thrown, so one broken peer
   * never blocks replication from the remaining sources.
   */
  async pullOnce(): Promise<StorageFleetReplicationReport> {
    const results: StorageFleetReplicationSourceResult[] = [];
    let activity = 0;
    let jobs = 0;
    for (const source of this.#sources) {
      const result = await this.#pullSource(source);
      activity += result.activity.ingested;
      jobs += result.jobs.ingested;
      results.push(result);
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
    return Object.freeze({ sourceId: source.id, activity, jobs });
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
      cursor: state.jobs,
      ingested,
      pages,
      schedules,
      ...(error === null ? {} : { error }),
    });
  }

  #ingestActivity(source: string, event: StorageEvent): boolean {
    const key = activityRecordKey(source, event.eventId);
    if (this.#activityKeys.has(key)) return false;
    this.#activityKeys.add(key);
    this.#activity.push(Object.freeze({ source, event }));
    while (this.#activity.length > this.#activityCapacity) {
      const removed = this.#activity.shift()!;
      this.#activityKeys.delete(activityRecordKey(removed.source, removed.event.eventId));
    }
    return true;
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
    if (!isPlainObject(parsed) || parsed['schema'] !== STORAGE_FLEET_REPLICATION_SCHEMA) return;
    const cursors = isPlainObject(parsed['cursors']) ? parsed['cursors'] : {};
    for (const source of this.#sources) {
      const rawEntry = cursors[source.id];
      const entry: Record<string, unknown> = isPlainObject(rawEntry) ? rawEntry : {};
      const state = this.#cursors.get(source.id)!;
      if (nonNegativeInteger(entry['activity'])) state.activity = entry['activity'];
      if (nonNegativeInteger(entry['jobs'])) state.jobs = entry['jobs'];
    }
    const storedActivity = Array.isArray(parsed['activity']) ? parsed['activity'] : [];
    for (const item of storedActivity) {
      const record = parseStoredActivityRecord(item);
      if (record === null) continue;
      if (this.#activityKeys.has(activityRecordKey(record.source, record.event.eventId))) continue;
      this.#ingestActivity(record.source, record.event);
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
      for (const [sourceId, state] of this.#cursors) {
        cursors[sourceId] = { activity: state.activity, jobs: state.jobs };
      }
      const document = {
        schema: STORAGE_FLEET_REPLICATION_SCHEMA,
        cursors,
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
