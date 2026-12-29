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
import { ConfigError, NovaError } from '../errors.ts';
import { isSnapshotLocked } from './storage-snapshot-lock.ts';
import { SNAPSHOT_ID_PATTERN, type SnapshotCatalog } from './storage-snapshots.ts';

/** Metadata file written under the data directory. */
export const SNAPSHOT_SCHEDULES_FILE = 'snapshot-schedules.json';

/** Schema version written to the schedule metadata document. */
export const SNAPSHOT_SCHEDULES_SCHEMA = 1;

/** Schema versions accepted when loading an existing schedule document. */
export const SNAPSHOT_SCHEDULES_READABLE_SCHEMAS = Object.freeze([1] as const);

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
] as const);

/** Closed key set of a `POST /snapshots/retention` request body. */
export const SNAPSHOT_RETENTION_BODY_KEYS = Object.freeze(['table', 'retention'] as const);

const RETENTION_POLICY_KEYS: readonly string[] = Object.freeze(['keepLast', 'maxAgeSeconds']);
const STATE_KEYS: readonly string[] = Object.freeze(['schema', 'nextSequence', 'schedules']);
const SCHEDULE_KEYS: readonly string[] = Object.freeze([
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

/** Persisted capture schedule and its latest run outcome. */
export interface SnapshotSchedule {
  readonly scheduleId: string;
  readonly tenant: string;
  readonly table: string;
  readonly intervalSeconds: number;
  readonly retention: SnapshotRetentionPolicy;
  readonly createdAt: string;
  readonly nextRunAt: string;
  readonly lastRunAt: string | null;
  readonly lastSnapshotId: string | null;
  readonly lastStatus: SnapshotScheduleStatus;
  readonly lastError: string | null;
}

/** Validated `POST /snapshots/schedules` request body. */
export interface SnapshotScheduleCreateRequest {
  readonly table: string;
  readonly intervalSeconds: number;
  readonly retention: SnapshotRetentionPolicy;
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
}

/** Validated scheduling options with defaults resolved. */
export interface ResolvedSnapshotSchedulesOptions {
  readonly nowMs: () => number;
  readonly autoTickMs: number | null;
}

/** Options accepted by `SnapshotScheduleCatalog`. */
export interface SnapshotScheduleCatalogOptions {
  /** Path of the metadata file; omitted keeps the catalog in memory. */
  readonly file?: string | null;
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
}

interface ParsedScheduleState {
  readonly nextSequence: number;
  readonly schedules: readonly SnapshotSchedule[];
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
  return Object.freeze({ table, intervalSeconds, retention });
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
    });
  }
  if (!isPlainObject(value)) throw new ConfigError('snapshotSchedules', 'must be an object');
  for (const key of Object.keys(value)) {
    if (key !== 'now' && key !== 'autoTickMs') {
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
  return Object.freeze({ nowMs, autoTickMs });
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
): SnapshotSchedule {
  const path = `schedules[${position}]`;
  if (!isPlainObject(raw)) stateCorrupt(`${path} must be an object`);
  rejectUnknownFields(raw, SCHEDULE_KEYS, path, stateCorrupt);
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
    if (Date.parse(nextRunAt) <= Date.parse(lastRunAt)) {
      stateCorrupt(`${path}.nextRunAt must follow lastRunAt`);
    }
  }
  return Object.freeze({
    scheduleId,
    tenant,
    table,
    intervalSeconds,
    retention,
    createdAt,
    nextRunAt,
    lastRunAt,
    lastSnapshotId,
    lastStatus: lastStatus as SnapshotScheduleStatus,
    lastError,
  });
}

function parseScheduleStateDocument(raw: unknown): ParsedScheduleState {
  if (!isPlainObject(raw)) stateCorrupt('schedule state must be an object');
  rejectUnknownFields(raw, STATE_KEYS, 'schedule state', stateCorrupt);
  const schema = raw['schema'];
  if (
    typeof schema !== 'number' ||
    !(SNAPSHOT_SCHEDULES_READABLE_SCHEMAS as readonly number[]).includes(schema)
  ) {
    stateCorrupt('schedule state schema is not supported');
  }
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
  for (let index = 0; index < schedules.length; index += 1) {
    const schedule = parsePersistedSchedule(schedules[index], index, nextSequence);
    if (identities.has(schedule.scheduleId)) {
      stateCorrupt(`schedule state contains duplicate ${schedule.scheduleId}`);
    }
    identities.add(schedule.scheduleId);
    parsed.push(schedule);
  }
  return { nextSequence, schedules: Object.freeze(parsed) };
}

/**
 * Persistent catalog of capture schedules. Metadata is written atomically
 * with mode `0600`; malformed state is refused at construction.
 */
export class SnapshotScheduleCatalog {
  readonly #schedules = new Map<string, SnapshotSchedule>();
  readonly #file: string | null;
  #nextSequence = 1;

  constructor(options: SnapshotScheduleCatalogOptions = {}) {
    this.#file = options.file ?? null;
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

  /** Delete a schedule, returning it or `null` when it is not visible. */
  remove(tenant: string, scheduleId: string): SnapshotSchedule | null {
    const schedule = this.get(tenant, scheduleId);
    if (schedule === null) return null;
    this.#schedules.delete(scheduleId);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, schedule);
      throw error;
    }
    return schedule;
  }

  /**
   * Record the outcome of one run and advance `nextRunAt` one interval past
   * `runAtMs`. Returns the updated schedule, or `null` when it was removed
   * while the capture was in flight.
   */
  recordRun(
    tenant: string,
    scheduleId: string,
    runAtMs: number,
    outcome: SnapshotScheduleRunOutcome,
  ): SnapshotSchedule | null {
    if (!Number.isFinite(runAtMs)) invalid('schedule clock must be a finite millisecond value');
    const previous = this.get(tenant, scheduleId);
    if (previous === null) return null;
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
    const updated: SnapshotSchedule = Object.freeze({
      scheduleId: previous.scheduleId,
      tenant: previous.tenant,
      table: previous.table,
      intervalSeconds: previous.intervalSeconds,
      retention: previous.retention,
      createdAt: previous.createdAt,
      nextRunAt: new Date(runAtMs + previous.intervalSeconds * 1000).toISOString(),
      lastRunAt: new Date(runAtMs).toISOString(),
      lastSnapshotId: snapshotId,
      lastStatus: snapshotId !== null ? 'captured' : 'failed',
      lastError,
    });
    this.#schedules.set(scheduleId, updated);
    try {
      this.#persist();
    } catch (error) {
      this.#schedules.set(scheduleId, previous);
      throw error;
    }
    return updated;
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
    for (const schedule of parsed.schedules) {
      this.#schedules.set(schedule.scheduleId, schedule);
    }
  }

  #persist(): void {
    if (this.#file === null) return;
    const schedules = [...this.#schedules.values()].sort((left, right) =>
      left.scheduleId.localeCompare(right.scheduleId, 'en'),
    );
    const text = canonicalJson({
      schema: SNAPSHOT_SCHEDULES_SCHEMA,
      nextSequence: this.#nextSequence,
      schedules,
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
