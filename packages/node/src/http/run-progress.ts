/**
 * Durable run progress journal: step-level progress, replayable events and
 * Prometheus metrics for multi-step runtimes.
 *
 * A run opens with a named, ordered list of steps that all start `pending`.
 * Each step then records one meaningful transition at a time (`running`, then
 * one terminal status `succeeded`, `failed`, `skipped` or `cancelled`) and the
 * run itself settles with `succeeded`, `failed` or `cancelled`. Completing a
 * run closes every step that is still open as `skipped` before recording the
 * terminal run event, so a settled run never shows pending work.
 *
 * Failure and cancellation carry a closed, typed reason in addition to an
 * optional human readable detail. Terminal steps and runs are immutable:
 * replaying the identical transition answers the current snapshot without
 * writing, any other change answers `E_RUN_PROGRESS_TRANSITION`. Events carry
 * a globally monotonic sequence number, so clients replay incrementally with
 * `afterSeq` and resume after reconnects or process restarts.
 *
 * The journal is bounded by run capacity: when a new run overflows it evicts
 * the oldest settled runs first and only touches active runs when settled
 * runs cannot satisfy the bound. Every mutation reloads the document under
 * the shared cross-process ledger lock and writes it back atomically through
 * a temporary sibling file and rename. Missing, damaged or foreign documents
 * load as an empty journal; a write failure answers
 * `E_RUN_PROGRESS_STATE_FAILED` and leaves the stored document untouched.
 */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { ConfigError, NovaError } from '../errors.ts';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';

/** Default file name of the progress journal under `dataDir`. */
export const RUN_PROGRESS_FILE = 'run-progress.json';

/** Schema version written to the progress journal document. */
export const RUN_PROGRESS_SCHEMA = 1;

/** Schema versions accepted when loading an existing progress document. */
export const RUN_PROGRESS_READABLE_SCHEMAS = Object.freeze([1] as const);

/** Options accepted by `runProgress`. */
export const RUN_PROGRESS_OPTION_KEYS = Object.freeze([
  'stateFile',
  'capacity',
  'now',
  'lockTimeoutMs',
  'lockStaleMs',
] as const);

/** Body keys accepted by `POST /snapshots/runs/progress`. */
export const RUN_PROGRESS_BEGIN_BODY_KEYS: ReadonlySet<string> = new Set(['runId', 'steps']);

/** Body keys accepted by `POST /snapshots/runs/progress/:runId/steps`. */
export const RUN_PROGRESS_STEP_BODY_KEYS: ReadonlySet<string> = new Set([
  'step',
  'status',
  'reason',
  'detail',
]);

/** Body keys accepted by `POST /snapshots/runs/progress/:runId/complete`. */
export const RUN_PROGRESS_COMPLETE_BODY_KEYS: ReadonlySet<string> = new Set([
  'status',
  'reason',
  'detail',
]);

/** Query parameters accepted by `GET /snapshots/runs/progress/:runId`. */
export const RUN_PROGRESS_QUERY_KEYS: ReadonlySet<string> = new Set(['afterSeq']);

/** Query parameters accepted by `GET /snapshots/runs/progress/metrics`. */
export const RUN_PROGRESS_METRICS_QUERY_KEYS: ReadonlySet<string> = new Set(['format']);

/** Run identifier and step name pattern. */
export const RUN_PROGRESS_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Closed set of step states. */
export const RUN_PROGRESS_STEP_STATUSES = Object.freeze([
  'pending',
  'running',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
] as const);

/** Closed set of run states. */
export const RUN_PROGRESS_RUN_STATUSES = Object.freeze([
  'running',
  'succeeded',
  'failed',
  'cancelled',
] as const);

/** Step states that cannot transition any further. */
export const RUN_PROGRESS_TERMINAL_STEP_STATUSES = Object.freeze([
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
] as const);

/** Step states accepted by a step update request. */
export const RUN_PROGRESS_STEP_UPDATE_STATUSES = Object.freeze([
  'running',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
] as const);

/** Run states accepted by a run completion request. */
export const RUN_PROGRESS_COMPLETE_STATUSES = Object.freeze([
  'succeeded',
  'failed',
  'cancelled',
] as const);

/** Closed, typed set of failure and cancellation reasons. */
export const RUN_PROGRESS_REASONS = Object.freeze([
  'timeout',
  'cancelled',
  'lease-lost',
  'backend-error',
  'validation-error',
  'precondition-failed',
  'not-found',
  'unknown',
] as const);

/** Closed set of journal event types. */
export const RUN_PROGRESS_EVENT_TYPES = Object.freeze([
  'run.started',
  'step.updated',
  'run.completed',
] as const);

/** Supported metrics formats of `GET /snapshots/runs/progress/metrics`. */
export const RUN_PROGRESS_METRICS_FORMATS = Object.freeze(['json', 'prometheus'] as const);

/** Largest number of steps one run may declare. */
export const MAX_RUN_PROGRESS_STEPS = 32;

/** Longest accepted human readable detail, in characters. */
export const RUN_PROGRESS_DETAIL_MAX_LENGTH = 240;

/** Smallest retained run capacity accepted, in runs. */
export const MIN_RUN_PROGRESS_CAPACITY = 4;

/** Largest retained run capacity accepted, in runs. */
export const MAX_RUN_PROGRESS_CAPACITY = 1024;

/** Default retained run capacity, in runs. */
export const DEFAULT_RUN_PROGRESS_CAPACITY = 64;

const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const UNSAFE_DETAIL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const RUN_PROGRESS_ERROR_CODE = 'E_RUN_PROGRESS_STATE_FAILED';
const RUN_PROGRESS_LABEL = 'run progress journal';

let runProgressSequence = 0;

/** State of one step inside a run. */
export interface RunProgressStep {
  /** Declared step name. */
  readonly name: string;
  readonly status: RunProgressStepStatus;
  /** Typed reason; required for `failed` and `cancelled` steps. */
  readonly reason: RunProgressReason | null;
  /** Optional human readable detail. */
  readonly detail: string | null;
  /** First instant the step left `pending`, or `null` while pending. */
  readonly startedAt: string | null;
  /** Instant the step reached a terminal status, or `null`. */
  readonly finishedAt: string | null;
}

/** One journal event, ordered by the global monotonic `seq`. */
export interface RunProgressEvent {
  readonly seq: number;
  readonly runId: string;
  readonly type: RunProgressEventType;
  readonly step: string | null;
  readonly stepStatus: RunProgressStepStatus | null;
  readonly runStatus: RunProgressRunStatus | null;
  readonly reason: RunProgressReason | null;
  readonly detail: string | null;
  readonly at: string;
}

/** Public view of one tracked run. */
export interface RunProgressRun {
  readonly runId: string;
  readonly status: RunProgressRunStatus;
  readonly reason: RunProgressReason | null;
  readonly detail: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly steps: readonly RunProgressStep[];
}

/** Run view plus the replayable events of that run. */
export interface RunProgressSnapshot {
  readonly run: RunProgressRun;
  readonly events: readonly RunProgressEvent[];
}

/** Parsed begin request. */
export interface RunProgressBeginRequest {
  readonly runId: string;
  readonly steps: readonly string[];
}

/** Parsed step update request. */
export interface RunProgressStepRequest {
  readonly step: string;
  readonly status: Exclude<RunProgressStepStatus, 'pending'>;
  readonly reason: RunProgressReason | null;
  readonly detail: string | null;
}

/** Parsed completion request. */
export interface RunProgressCompleteRequest {
  readonly status: Exclude<RunProgressRunStatus, 'running'>;
  readonly reason: RunProgressReason | null;
  readonly detail: string | null;
}

/** Aggregated metrics over the retained runs. */
export interface RunProgressMetrics {
  readonly runs: Readonly<Record<RunProgressRunStatus, number>>;
  readonly steps: Readonly<Record<RunProgressStepStatus, number>>;
  readonly failures: Readonly<Record<RunProgressReason, number>>;
  readonly events: number;
}

/** Raw `runProgress` server option. */
export interface RunProgressOptions {
  /** Persistent document path; defaults to `run-progress.json` under `dataDir`. */
  readonly stateFile?: string | null;
  readonly capacity?: number;
  readonly now?: (() => number) | null;
  readonly lockTimeoutMs?: number;
  readonly lockStaleMs?: number;
}

/** Resolved configuration of the progress journal. */
export interface ResolvedRunProgressOptions {
  readonly stateFile: string | null;
  readonly capacity: number;
  readonly now: (() => number) | null;
  readonly lockTimeoutMs: number;
  readonly lockStaleMs: number;
}

/** Listener notified with the events appended by one successful mutation. */
export type RunProgressEventListener = (events: readonly RunProgressEvent[]) => void;

/** Options of `RunProgressJournal`. */
export interface RunProgressJournalOptions {
  readonly file?: string | null;
  readonly capacity?: number;
  readonly now?: () => number;
  readonly lockTimeoutMs?: number;
  readonly lockStaleMs?: number;
}

type RunProgressStepStatus = (typeof RUN_PROGRESS_STEP_STATUSES)[number];
type RunProgressRunStatus = (typeof RUN_PROGRESS_RUN_STATUSES)[number];
type RunProgressReason = (typeof RUN_PROGRESS_REASONS)[number];
type RunProgressEventType = (typeof RUN_PROGRESS_EVENT_TYPES)[number];
type RunProgressMetricsFormat = (typeof RUN_PROGRESS_METRICS_FORMATS)[number];

interface RunProgressStoredRun extends RunProgressRun {
  readonly events: readonly RunProgressEvent[];
}

interface RunProgressState {
  readonly nextSeq: number;
  readonly runs: readonly RunProgressStoredRun[];
}

const EMPTY_STATE: RunProgressState = Object.freeze({
  nextSeq: 1,
  runs: Object.freeze([]),
});

function isStepStatus(value: unknown): value is RunProgressStepStatus {
  return (
    typeof value === 'string' && (RUN_PROGRESS_STEP_STATUSES as readonly string[]).includes(value)
  );
}

function isRunStatus(value: unknown): value is RunProgressRunStatus {
  return (
    typeof value === 'string' && (RUN_PROGRESS_RUN_STATUSES as readonly string[]).includes(value)
  );
}

function isStepStatusOrNull(value: unknown): value is RunProgressStepStatus | null {
  return value === null || isStepStatus(value);
}

function isRunStatusOrNull(value: unknown): value is RunProgressRunStatus | null {
  return value === null || isRunStatus(value);
}

function isReason(value: unknown): value is RunProgressReason {
  return (
    typeof value === 'string' && (RUN_PROGRESS_REASONS as readonly string[]).includes(value)
  );
}

function isReasonOrNull(value: unknown): value is RunProgressReason | null {
  return value === null || isReason(value);
}

function isEventType(value: unknown): value is RunProgressEventType {
  return (
    typeof value === 'string' && (RUN_PROGRESS_EVENT_TYPES as readonly string[]).includes(value)
  );
}

function isStepTerminal(status: RunProgressStepStatus): boolean {
  return (RUN_PROGRESS_TERMINAL_STEP_STATUSES as readonly string[]).includes(status);
}

function isIsoInstant(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ISO_INSTANT_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isDetailOrNull(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === 'string' &&
      value.length > 0 &&
      value.length <= RUN_PROGRESS_DETAIL_MAX_LENGTH &&
      !UNSAFE_DETAIL_CHARACTERS.test(value))
  );
}

function isStepOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && RUN_PROGRESS_ID_PATTERN.test(value));
}

function isoSpan(ms: number, label: string): string {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${label} clock must be a finite non-negative millisecond value`,
    );
  }
  return new Date(Math.floor(ms)).toISOString();
}

function freezeStep(step: RunProgressStep): RunProgressStep {
  return Object.freeze({
    name: step.name,
    status: step.status,
    reason: step.reason,
    detail: step.detail,
    startedAt: step.startedAt,
    finishedAt: step.finishedAt,
  });
}

function freezeRun(run: RunProgressStoredRun): RunProgressStoredRun {
  return Object.freeze({
    runId: run.runId,
    status: run.status,
    reason: run.reason,
    detail: run.detail,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    steps: Object.freeze(run.steps.map(freezeStep)),
    events: Object.freeze(run.events.map((event) => Object.freeze({ ...event }))),
  });
}

function viewOf(run: RunProgressStoredRun): RunProgressRun {
  return Object.freeze({
    runId: run.runId,
    status: run.status,
    reason: run.reason,
    detail: run.detail,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    steps: run.steps,
  });
}

function snapshotOf(run: RunProgressStoredRun, afterSeq: number): RunProgressSnapshot {
  return Object.freeze({
    run: viewOf(run),
    events: Object.freeze(run.events.filter((event) => event.seq > afterSeq)),
  });
}

function trimRuns(
  runs: readonly RunProgressStoredRun[],
  capacity: number,
): readonly RunProgressStoredRun[] {
  if (runs.length <= capacity) return runs;
  const settled = runs
    .filter((run) => run.status !== 'running')
    .sort((left, right) => {
      const leftAt = left.finishedAt ?? '';
      const rightAt = right.finishedAt ?? '';
      if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1;
      return left.runId < right.runId ? -1 : 1;
    });
  const active = runs
    .filter((run) => run.status === 'running')
    .sort((left, right) => {
      if (left.startedAt !== right.startedAt) return left.startedAt < right.startedAt ? -1 : 1;
      return left.runId < right.runId ? -1 : 1;
    });
  const settledKeep = Math.max(0, capacity - active.length);
  const keptSettled = settled.slice(Math.max(0, settled.length - settledKeep));
  const activeKeep = capacity - keptSettled.length;
  const keptActive = activeKeep >= active.length ? active : active.slice(active.length - activeKeep);
  return Object.freeze([...keptSettled, ...keptActive]);
}

function serializeRunProgressDocument(state: RunProgressState): string {
  const runs = [...state.runs]
    .sort((left, right) => {
      if (left.startedAt !== right.startedAt) return left.startedAt < right.startedAt ? -1 : 1;
      return left.runId < right.runId ? -1 : 1;
    })
    .map((run) => ({
      runId: run.runId,
      status: run.status,
      reason: run.reason,
      detail: run.detail,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      steps: run.steps.map((step) => ({
        name: step.name,
        status: step.status,
        reason: step.reason,
        detail: step.detail,
        startedAt: step.startedAt,
        finishedAt: step.finishedAt,
      })),
      events: run.events.map((event) => ({
        seq: event.seq,
        runId: event.runId,
        type: event.type,
        step: event.step,
        stepStatus: event.stepStatus,
        runStatus: event.runStatus,
        reason: event.reason,
        detail: event.detail,
        at: event.at,
      })),
    }));
  return canonicalJson({ schema: RUN_PROGRESS_SCHEMA, nextSeq: state.nextSeq, runs });
}

function parseRunProgressDocument(parsed: unknown): RunProgressState | null {
  if (!isPlainObject(parsed)) return null;
  if (parsed['schema'] !== RUN_PROGRESS_SCHEMA) return null;
  const nextSeq = parsed['nextSeq'];
  if (typeof nextSeq !== 'number' || !Number.isSafeInteger(nextSeq) || nextSeq < 1) return null;
  const rawRuns = parsed['runs'];
  if (!Array.isArray(rawRuns)) return null;
  const runIds = new Set<string>();
  const seqs = new Set<number>();
  const runs: RunProgressStoredRun[] = [];
  for (const rawRun of rawRuns) {
    if (!isPlainObject(rawRun)) return null;
    const runId = rawRun['runId'];
    if (typeof runId !== 'string' || !RUN_PROGRESS_ID_PATTERN.test(runId)) return null;
    if (runIds.has(runId)) return null;
    runIds.add(runId);
    if (!isRunStatus(rawRun['status'])) return null;
    if (!isReasonOrNull(rawRun['reason'])) return null;
    if (!isDetailOrNull(rawRun['detail'])) return null;
    if (!isIsoInstant(rawRun['startedAt'])) return null;
    const finishedAt = rawRun['finishedAt'];
    if (finishedAt !== null && !isIsoInstant(finishedAt)) return null;
    const rawSteps = rawRun['steps'];
    if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > MAX_RUN_PROGRESS_STEPS) {
      return null;
    }
    const stepNames = new Set<string>();
    const steps: RunProgressStep[] = [];
    for (const rawStep of rawSteps) {
      if (!isPlainObject(rawStep)) return null;
      const name = rawStep['name'];
      if (typeof name !== 'string' || !RUN_PROGRESS_ID_PATTERN.test(name)) return null;
      if (stepNames.has(name)) return null;
      stepNames.add(name);
      if (!isStepStatus(rawStep['status'])) return null;
      if (!isReasonOrNull(rawStep['reason'])) return null;
      if (!isDetailOrNull(rawStep['detail'])) return null;
      const startedAt = rawStep['startedAt'];
      if (startedAt !== null && !isIsoInstant(startedAt)) return null;
      const stepFinishedAt = rawStep['finishedAt'];
      if (stepFinishedAt !== null && !isIsoInstant(stepFinishedAt)) return null;
      steps.push(
        freezeStep({
          name,
          status: rawStep['status'],
          reason: rawStep['reason'],
          detail: rawStep['detail'],
          startedAt,
          finishedAt: stepFinishedAt,
        }),
      );
    }
    const rawEvents = rawRun['events'];
    if (!Array.isArray(rawEvents)) return null;
    const events: RunProgressEvent[] = [];
    for (const rawEvent of rawEvents) {
      if (!isPlainObject(rawEvent)) return null;
      const seq = rawEvent['seq'];
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return null;
      if (seqs.has(seq)) return null;
      seqs.add(seq);
      if (rawEvent['runId'] !== runId) return null;
      if (!isEventType(rawEvent['type'])) return null;
      if (!isStepOrNull(rawEvent['step'])) return null;
      const step = rawEvent['step'];
      if (step !== null && !stepNames.has(step)) return null;
      if (!isStepStatusOrNull(rawEvent['stepStatus'])) return null;
      if (!isRunStatusOrNull(rawEvent['runStatus'])) return null;
      if (!isReasonOrNull(rawEvent['reason'])) return null;
      if (!isDetailOrNull(rawEvent['detail'])) return null;
      if (!isIsoInstant(rawEvent['at'])) return null;
      events.push(
        Object.freeze({
          seq,
          runId,
          type: rawEvent['type'],
          step,
          stepStatus: rawEvent['stepStatus'],
          runStatus: rawEvent['runStatus'],
          reason: rawEvent['reason'],
          detail: rawEvent['detail'],
          at: rawEvent['at'],
        }),
      );
    }
    runs.push(
      freezeRun({
        runId,
        status: rawRun['status'],
        reason: rawRun['reason'],
        detail: rawRun['detail'],
        startedAt: rawRun['startedAt'],
        finishedAt,
        steps: Object.freeze(steps),
        events: Object.freeze(events),
      }),
    );
  }
  return Object.freeze({ nextSeq, runs: Object.freeze(runs) });
}

/** Validate the `runProgress` server option and resolve defaults. */
export function parseRunProgressOptions(value: unknown): ResolvedRunProgressOptions | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw new ConfigError('runProgress', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!(RUN_PROGRESS_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`runProgress.${key}`, 'is not a supported option');
    }
  }
  const rawStateFile = value['stateFile'];
  let stateFile: string | null = null;
  if (rawStateFile !== undefined && rawStateFile !== null) {
    if (typeof rawStateFile !== 'string' || rawStateFile.length === 0) {
      throw new ConfigError('runProgress.stateFile', 'must be a non-empty string or null');
    }
    stateFile = rawStateFile;
  }
  let capacity = DEFAULT_RUN_PROGRESS_CAPACITY;
  const rawCapacity = value['capacity'];
  if (rawCapacity !== undefined) {
    if (
      typeof rawCapacity !== 'number' ||
      !Number.isInteger(rawCapacity) ||
      rawCapacity < MIN_RUN_PROGRESS_CAPACITY ||
      rawCapacity > MAX_RUN_PROGRESS_CAPACITY
    ) {
      throw new ConfigError(
        'runProgress.capacity',
        `must be an integer in [${MIN_RUN_PROGRESS_CAPACITY}, ${MAX_RUN_PROGRESS_CAPACITY}]`,
      );
    }
    capacity = rawCapacity;
  }
  let now: (() => number) | null = null;
  const rawNow = value['now'];
  if (rawNow !== undefined && rawNow !== null) {
    if (typeof rawNow !== 'function') {
      throw new ConfigError('runProgress.now', 'must be a function or null');
    }
    now = rawNow as () => number;
  }
  const lockTimeoutMs = parseExtensionLedgerLockBudget(
    value['lockTimeoutMs'],
    'runProgress.lockTimeoutMs',
    DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
    MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  );
  const lockStaleMs = parseExtensionLedgerLockBudget(
    value['lockStaleMs'],
    'runProgress.lockStaleMs',
    DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
    MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  );
  return Object.freeze({ stateFile, capacity, now, lockTimeoutMs, lockStaleMs });
}

function parseDetailField(where: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > RUN_PROGRESS_DETAIL_MAX_LENGTH) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${where} must be 1 to ${RUN_PROGRESS_DETAIL_MAX_LENGTH} characters`,
    );
  }
  if (UNSAFE_DETAIL_CHARACTERS.test(value)) {
    throw new NovaError('E_VALIDATION_FAILED', `${where} contains a forbidden character`);
  }
  return value;
}

function parseReasonField(where: string, value: unknown): RunProgressReason | null {
  if (value === undefined || value === null) return null;
  if (!isReason(value)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${where} must be one of ${RUN_PROGRESS_REASONS.join(', ')}`,
    );
  }
  return value;
}

function rejectUnsupportedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  where: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `${where}.${key} is not supported here`);
    }
  }
}

/** Parse the body of `POST /snapshots/runs/progress`. */
export function parseRunProgressBeginBody(body: unknown): RunProgressBeginRequest {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body must be a JSON object');
  }
  rejectUnsupportedKeys(body, RUN_PROGRESS_BEGIN_BODY_KEYS, 'body');
  const runId = body['runId'];
  if (typeof runId !== 'string' || !RUN_PROGRESS_ID_PATTERN.test(runId)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.runId must be a run identifier');
  }
  const rawSteps = body['steps'];
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > MAX_RUN_PROGRESS_STEPS) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `body.steps must be an array of 1 to ${MAX_RUN_PROGRESS_STEPS} step names`,
    );
  }
  const seen = new Set<string>();
  const steps: string[] = [];
  rawSteps.forEach((raw, index) => {
    if (typeof raw !== 'string' || !RUN_PROGRESS_ID_PATTERN.test(raw)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `body.steps[${index}] must be a step identifier`,
      );
    }
    if (seen.has(raw)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.steps[${index}] duplicates ${raw}`);
    }
    seen.add(raw);
    steps.push(raw);
  });
  return Object.freeze({ runId, steps: Object.freeze(steps) });
}

/** Parse the body of `POST /snapshots/runs/progress/:runId/steps`. */
export function parseRunProgressStepBody(body: unknown): RunProgressStepRequest {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body must be a JSON object');
  }
  rejectUnsupportedKeys(body, RUN_PROGRESS_STEP_BODY_KEYS, 'body');
  const step = body['step'];
  if (typeof step !== 'string' || !RUN_PROGRESS_ID_PATTERN.test(step)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.step must be a step identifier');
  }
  const status = body['status'];
  if (
    typeof status !== 'string' ||
    !(RUN_PROGRESS_STEP_UPDATE_STATUSES as readonly string[]).includes(status)
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `body.status must be one of ${RUN_PROGRESS_STEP_UPDATE_STATUSES.join(', ')}`,
    );
  }
  const reason = parseReasonField('body.reason', body['reason']);
  const detail = parseDetailField('body.detail', body['detail']);
  const needsReason = status === 'failed' || status === 'cancelled';
  if (needsReason && reason === null) {
    throw new NovaError('E_VALIDATION_FAILED', `body.reason is required when status is ${status}`);
  }
  if (!needsReason && reason !== null) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `body.reason is not allowed when status is ${status}`,
    );
  }
  return Object.freeze({
    step,
    status: status as Exclude<RunProgressStepStatus, 'pending'>,
    reason,
    detail,
  });
}

/** Parse the body of `POST /snapshots/runs/progress/:runId/complete`. */
export function parseRunProgressCompleteBody(body: unknown): RunProgressCompleteRequest {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body must be a JSON object');
  }
  rejectUnsupportedKeys(body, RUN_PROGRESS_COMPLETE_BODY_KEYS, 'body');
  const status = body['status'];
  if (
    typeof status !== 'string' ||
    !(RUN_PROGRESS_COMPLETE_STATUSES as readonly string[]).includes(status)
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `body.status must be one of ${RUN_PROGRESS_COMPLETE_STATUSES.join(', ')}`,
    );
  }
  const reason = parseReasonField('body.reason', body['reason']);
  const detail = parseDetailField('body.detail', body['detail']);
  const needsReason = status === 'failed' || status === 'cancelled';
  if (needsReason && reason === null) {
    throw new NovaError('E_VALIDATION_FAILED', `body.reason is required when status is ${status}`);
  }
  if (!needsReason && reason !== null) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `body.reason is not allowed when status is ${status}`,
    );
  }
  return Object.freeze({
    status: status as Exclude<RunProgressRunStatus, 'running'>,
    reason,
    detail,
  });
}

/** Parse the query of `GET /snapshots/runs/progress/:runId`. */
export function parseRunProgressQuery(url: URL): { afterSeq: number } {
  for (const key of url.searchParams.keys()) {
    if (!(RUN_PROGRESS_QUERY_KEYS as ReadonlySet<string>).has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const raw = url.searchParams.get('afterSeq');
  if (raw === null) return Object.freeze({ afterSeq: 0 });
  const numeric = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(numeric)) {
    throw new NovaError('E_VALIDATION_FAILED', 'query afterSeq must be a non-negative integer');
  }
  return Object.freeze({ afterSeq: numeric });
}

/** Parse the query of `GET /snapshots/runs/progress/metrics`. */
export function parseRunProgressMetricsQuery(url: URL): RunProgressMetricsFormat {
  for (const key of url.searchParams.keys()) {
    if (!(RUN_PROGRESS_METRICS_QUERY_KEYS as ReadonlySet<string>).has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const raw = url.searchParams.get('format');
  if (raw === null || raw === 'json') return 'json';
  if (raw === 'prometheus') return 'prometheus';
  throw new NovaError('E_VALIDATION_FAILED', 'query format must be "json" or "prometheus"');
}

/**
 * Render run progress metrics in the Prometheus text exposition format. Every
 * status and reason series is always emitted so dashboards keep a stable set
 * of series when a count drops to zero. The document ends with a newline.
 */
export function formatRunProgressMetricsPrometheus(metrics: RunProgressMetrics): string {
  const lines = [
    '# HELP novadb_run_progress_runs Runs retained by the progress journal, by run status.',
    '# TYPE novadb_run_progress_runs gauge',
    ...RUN_PROGRESS_RUN_STATUSES.map(
      (status) => `novadb_run_progress_runs{status="${status}"} ${metrics.runs[status]}`,
    ),
    '# HELP novadb_run_progress_steps Steps of retained runs, by step status.',
    '# TYPE novadb_run_progress_steps gauge',
    ...RUN_PROGRESS_STEP_STATUSES.map(
      (status) => `novadb_run_progress_steps{status="${status}"} ${metrics.steps[status]}`,
    ),
    '# HELP novadb_run_progress_step_failures Failed or cancelled steps of retained runs, by reason.',
    '# TYPE novadb_run_progress_step_failures gauge',
    ...RUN_PROGRESS_REASONS.map(
      (reason) => `novadb_run_progress_step_failures{reason="${reason}"} ${metrics.failures[reason]}`,
    ),
    '# HELP novadb_run_progress_events_total Journal events recorded since creation.',
    '# TYPE novadb_run_progress_events_total counter',
    `novadb_run_progress_events_total ${metrics.events}`,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Durable step-level progress journal. Reads reload the document from disk;
 * mutations run under the cross-process lock and commit atomically.
 */
export class RunProgressJournal {
  readonly #file: string | null;
  readonly #capacity: number;
  readonly #now: () => number;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;
  readonly #listeners = new Set<RunProgressEventListener>();
  #memory: RunProgressState = EMPTY_STATE;

  constructor(options: RunProgressJournalOptions = {}) {
    this.#file = options.file ?? null;
    this.#capacity = options.capacity ?? DEFAULT_RUN_PROGRESS_CAPACITY;
    this.#now = options.now ?? Date.now;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;
    this.#lockStaleMs = options.lockStaleMs ?? DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS;
  }

  /**
   * Open a run with every declared step pending and record `run.started`.
   * A run identifier already present answers `E_PRECONDITION_FAILED`.
   */
  begin(request: RunProgressBeginRequest, nowMs?: number): RunProgressSnapshot {
    return this.#mutate((state) => {
      if (state.runs.some((run) => run.runId === request.runId)) {
        throw new NovaError(
          'E_PRECONDITION_FAILED',
          `run progress ${request.runId} already exists`,
        );
      }
      const at = isoSpan(nowMs ?? this.#now(), 'run progress');
      const steps: RunProgressStep[] = request.steps.map((name) =>
        freezeStep({
          name,
          status: 'pending',
          reason: null,
          detail: null,
          startedAt: null,
          finishedAt: null,
        }),
      );
      const event: RunProgressEvent = Object.freeze({
        seq: state.nextSeq,
        runId: request.runId,
        type: 'run.started',
        step: null,
        stepStatus: null,
        runStatus: 'running',
        reason: null,
        detail: null,
        at,
      });
      const run: RunProgressStoredRun = freezeRun({
        runId: request.runId,
        status: 'running',
        reason: null,
        detail: null,
        startedAt: at,
        finishedAt: null,
        steps: Object.freeze(steps),
        events: Object.freeze([event]),
      });
      const next: RunProgressState = Object.freeze({
        nextSeq: state.nextSeq + 1,
        runs: trimRuns([...state.runs, run], this.#capacity),
      });
      return { next, result: snapshotOf(run, 0), events: Object.freeze([event]) };
    });
  }

  /**
   * Record one step transition. Replaying the identical transition on a
   * terminal step is a no-op that answers the current snapshot; any other
   * change to a terminal step or run answers `E_RUN_PROGRESS_TRANSITION`.
   */
  updateStep(
    runId: string,
    request: RunProgressStepRequest,
    nowMs?: number,
  ): RunProgressSnapshot {
    return this.#mutate((state) => {
      const index = state.runs.findIndex((run) => run.runId === runId);
      if (index < 0) {
        throw new NovaError('E_NOT_FOUND', `run progress ${runId} not found`);
      }
      const run = state.runs[index]!;
      if (run.status !== 'running') {
        throw new NovaError(
          'E_RUN_PROGRESS_TRANSITION',
          `run ${runId} is already ${run.status}`,
        );
      }
      const stepIndex = run.steps.findIndex((step) => step.name === request.step);
      if (stepIndex < 0) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `step ${request.step} is not tracked by run ${runId}`,
        );
      }
      const step = run.steps[stepIndex]!;
      const identical =
        step.status === request.status &&
        step.reason === request.reason &&
        step.detail === request.detail;
      if (isStepTerminal(step.status)) {
        if (identical) return { next: null, result: snapshotOf(run, 0), events: [] };
        throw new NovaError(
          'E_RUN_PROGRESS_TRANSITION',
          `step ${request.step} is already ${step.status}`,
        );
      }
      const at = isoSpan(nowMs ?? this.#now(), 'run progress');
      const updatedStep: RunProgressStep = freezeStep({
        name: step.name,
        status: request.status,
        reason: request.reason,
        detail: request.detail,
        startedAt: step.startedAt ?? at,
        finishedAt: isStepTerminal(request.status) ? at : null,
      });
      const steps = [...run.steps];
      steps[stepIndex] = updatedStep;
      const event: RunProgressEvent = Object.freeze({
        seq: state.nextSeq,
        runId,
        type: 'step.updated',
        step: request.step,
        stepStatus: request.status,
        runStatus: null,
        reason: request.reason,
        detail: request.detail,
        at,
      });
      const updatedRun: RunProgressStoredRun = freezeRun({
        ...run,
        steps: Object.freeze(steps),
        events: Object.freeze([...run.events, event]),
      });
      const runs = [...state.runs];
      runs[index] = updatedRun;
      const next: RunProgressState = Object.freeze({
        nextSeq: state.nextSeq + 1,
        runs: Object.freeze(runs),
      });
      return { next, result: snapshotOf(updatedRun, 0), events: Object.freeze([event]) };
    });
  }

  /**
   * Settle a run. Open steps close as `skipped` at the completion instant
   * before `run.completed` is recorded. Replaying the identical completion
   * is a no-op; any other completion of a settled run answers
   * `E_RUN_PROGRESS_TRANSITION`.
   */
  complete(
    runId: string,
    request: RunProgressCompleteRequest,
    nowMs?: number,
  ): RunProgressSnapshot {
    return this.#mutate((state) => {
      const index = state.runs.findIndex((run) => run.runId === runId);
      if (index < 0) {
        throw new NovaError('E_NOT_FOUND', `run progress ${runId} not found`);
      }
      const run = state.runs[index]!;
      if (run.status !== 'running') {
        const identical =
          run.status === request.status &&
          run.reason === request.reason &&
          run.detail === request.detail;
        if (identical) return { next: null, result: snapshotOf(run, 0), events: [] };
        throw new NovaError(
          'E_RUN_PROGRESS_TRANSITION',
          `run ${runId} is already ${run.status}`,
        );
      }
      const at = isoSpan(nowMs ?? this.#now(), 'run progress');
      let seq = state.nextSeq;
      const events: RunProgressEvent[] = [...run.events];
      const steps: RunProgressStep[] = [];
      for (const step of run.steps) {
        if (isStepTerminal(step.status)) {
          steps.push(step);
          continue;
        }
        const closed: RunProgressStep = freezeStep({
          ...step,
          status: 'skipped',
          reason: null,
          detail: null,
          startedAt: step.startedAt ?? at,
          finishedAt: at,
        });
        steps.push(closed);
        events.push(
          Object.freeze({
            seq,
            runId,
            type: 'step.updated' as const,
            step: step.name,
            stepStatus: 'skipped' as const,
            runStatus: null,
            reason: null,
            detail: null,
            at,
          }),
        );
        seq += 1;
      }
      events.push(
        Object.freeze({
          seq,
          runId,
          type: 'run.completed' as const,
          step: null,
          stepStatus: null,
          runStatus: request.status,
          reason: request.reason,
          detail: request.detail,
          at,
        }),
      );
      seq += 1;
      const updatedRun: RunProgressStoredRun = freezeRun({
        ...run,
        status: request.status,
        reason: request.reason,
        detail: request.detail,
        finishedAt: at,
        steps: Object.freeze(steps),
        events: Object.freeze(events),
      });
      const runs = [...state.runs];
      runs[index] = updatedRun;
      const next: RunProgressState = Object.freeze({
        nextSeq: seq,
        runs: Object.freeze(runs),
      });
      return {
        next,
        result: snapshotOf(updatedRun, 0),
        events: Object.freeze(events.slice(run.events.length)),
      };
    });
  }

  /**
   * Return events after `afterSeq` (exclusive), optionally narrowed to one
   * run, ordered by the journal sequence number.
   */
  events(afterSeq = 0, runId: string | null = null): readonly RunProgressEvent[] {
    const state = this.#currentState();
    const events: RunProgressEvent[] = [];
    for (const run of state.runs) {
      if (runId !== null && run.runId !== runId) continue;
      for (const event of run.events) {
        if (event.seq > afterSeq) events.push(event);
      }
    }
    events.sort((left, right) => (left.seq < right.seq ? -1 : 1));
    return Object.freeze(events);
  }

  /**
   * Subscribe to events appended by successful mutations in this process.
   * Returns the unsubscribe callback.
   */
  subscribe(listener: RunProgressEventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Return the run view plus events after `afterSeq` (exclusive), or `null`
   * when the run identifier is unknown.
   */
  snapshot(runId: string, afterSeq = 0): RunProgressSnapshot | null {
    const run = this.#currentState().runs.find((candidate) => candidate.runId === runId);
    if (run === undefined) return null;
    return snapshotOf(run, afterSeq);
  }

  /** Aggregate metrics over the retained runs and lifetime event count. */
  metrics(): RunProgressMetrics {
    const state = this.#currentState();
    const runs: Record<RunProgressRunStatus, number> = {
      running: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
    };
    const steps: Record<RunProgressStepStatus, number> = {
      pending: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      cancelled: 0,
    };
    const failures: Record<RunProgressReason, number> = {
      timeout: 0,
      cancelled: 0,
      'lease-lost': 0,
      'backend-error': 0,
      'validation-error': 0,
      'precondition-failed': 0,
      'not-found': 0,
      unknown: 0,
    };
    for (const run of state.runs) {
      runs[run.status] += 1;
      for (const step of run.steps) {
        steps[step.status] += 1;
        if (step.reason !== null) failures[step.reason] += 1;
      }
    }
    return Object.freeze({
      runs: Object.freeze(runs),
      steps: Object.freeze(steps),
      failures: Object.freeze(failures),
      events: state.nextSeq - 1,
    });
  }

  /**
   * List every retained run without per-run events, newest first by
   * `startedAt` and then `runId`.
   */
  list(): readonly RunProgressRun[] {
    const runs = this.#currentState()
      .runs.slice()
      .sort((left, right) => {
        if (left.startedAt !== right.startedAt) {
          return left.startedAt < right.startedAt ? 1 : -1;
        }
        return left.runId < right.runId ? 1 : -1;
      });
    return Object.freeze(runs.map(viewOf));
  }

  #currentState(): RunProgressState {
    const file = this.#file;
    if (file === null) return this.#memory;
    return this.#readState(file);
  }

  #readState(file: string): RunProgressState {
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
    return parseRunProgressDocument(parsed) ?? EMPTY_STATE;
  }

  #writeState(file: string, state: RunProgressState): void {
    runProgressSequence += 1;
    const temporary = `${file}.${process.pid}.${runProgressSequence}.tmp`;
    const text = serializeRunProgressDocument(state);
    try {
      writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw new NovaError(
        RUN_PROGRESS_ERROR_CODE,
        `run progress journal could not be persisted: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { file },
      );
    }
  }

  #mutate<T>(
    action: (state: RunProgressState) => {
      next: RunProgressState | null;
      result: T;
      readonly events: readonly RunProgressEvent[];
    },
  ): T {
    const notify = (events: readonly RunProgressEvent[]): void => {
      for (const listener of [...this.#listeners]) {
        try {
          listener(events);
        } catch {
          // A listener failure never rolls back or fails a persisted mutation.
        }
      }
    };
    const file = this.#file;
    if (file === null) {
      const mutation = action(this.#memory);
      if (mutation.next !== null) this.#memory = mutation.next;
      if (mutation.events.length > 0) notify(mutation.events);
      return mutation.result;
    }
    let recorded: readonly RunProgressEvent[] = [];
    const result = withExtensionLedgerLock(
      {
        file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: RUN_PROGRESS_ERROR_CODE,
        label: RUN_PROGRESS_LABEL,
      },
      () => {
        const mutation = action(this.#readState(file));
        if (mutation.next !== null) this.#writeState(file, mutation.next);
        recorded = mutation.events;
        return mutation.result;
      },
    );
    if (recorded.length > 0) notify(recorded);
    return result;
  }
}
