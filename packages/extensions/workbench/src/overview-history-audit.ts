/**
 * Workbench overview history deletion audit trail.
 *
 * Every accepted range deletion and every range deletion dry run produces one
 * bounded audit event naming the action, the acting principal, the inclusive
 * window and the number of samples involved. Events carry attribution
 * metadata only, never sample payloads, so the trail stays small. Everything
 * in this module is pure and shared by the persisted store and the HTTP
 * routes.
 */
import { NovaError } from './errors.ts';
import type { WorkbenchOverviewHistoryRange } from './overview-history-retention.ts';

/** History retention mutations recorded in the audit trail. */
export const WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTIONS = Object.freeze([
  'history.previewed',
  'history.deleted',
] as const);

/** One recognised history retention audit action. */
export type WorkbenchOverviewHistoryAuditAction =
  (typeof WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTIONS)[number];

/** Largest number of history retention audit events kept on one node. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_EVENTS = 500;

/** Default number of history audit events returned by a listing without `limit`. */
export const DEFAULT_WORKBENCH_OVERVIEW_HISTORY_AUDIT_LIMIT = 50;

/** Largest accepted history audit listing page size. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_LIMIT = 200;

/** Largest accepted acting principal length recorded on one event. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTOR_LENGTH = 128;

/** Largest representable epoch millisecond bound. */
const MAX_AUDIT_BOUND_MS = 8_640_000_000_000_000;

/** One sanitized history retention audit event. */
export interface WorkbenchOverviewHistoryAuditEvent {
  readonly sequence: number;
  /** ISO 8601 UTC timestamp of the recorded action. */
  readonly at: string;
  readonly action: WorkbenchOverviewHistoryAuditAction;
  /** Principal that performed the action; empty when unknown. */
  readonly actor: string;
  /** Inclusive lower bound of the window, or `null` when open. */
  readonly since: number | null;
  /** Inclusive upper bound of the window, or `null` when open. */
  readonly until: number | null;
  /** Samples the window matched, or `0` when nothing matched. */
  readonly removed: number;
}

/** Inputs of one recorded history retention audit event. */
export interface WorkbenchOverviewHistoryAuditRecordInput {
  readonly action: WorkbenchOverviewHistoryAuditAction;
  readonly actor: string;
  readonly range: WorkbenchOverviewHistoryRange;
  readonly removed: number;
}

/** One validated history audit listing query. */
export interface WorkbenchOverviewHistoryAuditQuery {
  /** Maximum number of events returned on this page. */
  readonly limit: number;
  /** Exclusive sequence cursor: only events with a smaller sequence match. */
  readonly before: number | null;
}

/** Untrusted raw query values accepted by {@link parseWorkbenchOverviewHistoryAuditQuery}. */
export interface WorkbenchOverviewHistoryAuditQueryInput {
  readonly limit?: string | number | null;
  readonly before?: string | number | null;
}

/** One page of history retention audit events, newest first. */
export interface WorkbenchOverviewHistoryAuditPage {
  readonly events: readonly WorkbenchOverviewHistoryAuditEvent[];
  /** Retained events before pagination. */
  readonly total: number;
  /** Sequence cursor for the next page, or `null` when this page is the last. */
  readonly nextBefore: number | null;
}

const AUDIT_EVENT_KEYS: ReadonlySet<string> = new Set([
  'sequence',
  'at',
  'action',
  'actor',
  'since',
  'until',
  'removed',
]);
const AUDIT_QUERY_KEYS: ReadonlySet<string> = new Set(['limit', 'before']);
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 32 &&
    ISO_TIMESTAMP_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isAuditBound(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= MAX_AUDIT_BOUND_MS)
  );
}

/** Whether `value` is one of the recorded history retention audit actions. */
export function isWorkbenchOverviewHistoryAuditAction(
  value: unknown,
): value is WorkbenchOverviewHistoryAuditAction {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTIONS as readonly string[]).includes(value)
  );
}

/**
 * Whether `value` is a valid acting principal: a string of at most
 * {@link MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTOR_LENGTH} characters without
 * surrounding whitespace or control characters. The empty string records an
 * anonymous caller.
 */
export function isWorkbenchOverviewHistoryAuditActor(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTOR_LENGTH &&
    value === value.trim() &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

/**
 * Validate one untrusted history audit event and return a frozen copy. Unknown
 * keys, malformed sequence numbers or timestamps, unknown actions, invalid
 * actors, out-of-range or inverted windows, windows without any bound and
 * negative removed counts are rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewHistoryAuditEvent(
  value: unknown,
  path: string = 'event',
): WorkbenchOverviewHistoryAuditEvent {
  if (!isRecord(value)) reject(`${path} must be a JSON object`);
  for (const key of Object.keys(value)) {
    if (!AUDIT_EVENT_KEYS.has(key)) reject(`${path}.${key} is not a supported field`);
  }
  const sequence = value['sequence'];
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
    reject(`${path}.sequence must be a positive integer`);
  }
  const at = value['at'];
  if (!isIsoTimestamp(at)) reject(`${path}.at must be an ISO 8601 UTC timestamp`);
  const action = value['action'];
  if (!isWorkbenchOverviewHistoryAuditAction(action)) {
    reject(
      `${path}.action must be one of ${WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTIONS.join(', ')}`,
    );
  }
  const actor = value['actor'];
  if (!isWorkbenchOverviewHistoryAuditActor(actor)) {
    reject(
      `${path}.actor must be a string of at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_ACTOR_LENGTH} printable characters without surrounding whitespace`,
    );
  }
  const since = value['since'];
  if (!isAuditBound(since)) {
    reject(`${path}.since must be null or a non-negative integer epoch millisecond bound`);
  }
  const until = value['until'];
  if (!isAuditBound(until)) {
    reject(`${path}.until must be null or a non-negative integer epoch millisecond bound`);
  }
  if (since === null && until === null) {
    reject(`${path} must carry at least one window bound`);
  }
  if (since !== null && until !== null && since > until) {
    reject(`${path}.since must not be greater than ${path}.until`);
  }
  const removed = value['removed'];
  if (typeof removed !== 'number' || !Number.isSafeInteger(removed) || removed < 0) {
    reject(`${path}.removed must be a non-negative integer`);
  }
  return Object.freeze({ sequence, at, action, actor, since, until, removed });
}

/**
 * Validate a persisted or untrusted list of history audit events. The list
 * must be an array of at most {@link MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_EVENTS}
 * events.
 */
export function parseWorkbenchOverviewHistoryAuditEvents(
  value: unknown,
): readonly WorkbenchOverviewHistoryAuditEvent[] {
  if (!Array.isArray(value)) reject('audit events must be an array');
  if (value.length > MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_EVENTS) {
    reject(`at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_EVENTS} audit events are supported`);
  }
  return Object.freeze(
    value.map((entry, index) =>
      parseWorkbenchOverviewHistoryAuditEvent(entry, `events[${index}]`),
    ),
  );
}

function parseAuditQueryInteger(
  raw: string | number | null | undefined,
  name: string,
  minimum: number,
  maximum: number,
  fallback: number | null,
): number | null {
  if (raw === undefined || raw === null) return fallback;
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (POSITIVE_INTEGER_PATTERN.test(raw)) {
    value = Number(raw);
  } else {
    reject(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    reject(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

/**
 * Validate raw history audit listing query values. Absent values resolve to
 * the defaults documented on {@link WorkbenchOverviewHistoryAuditQuery};
 * malformed integers and unknown query keys are rejected with 422
 * `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewHistoryAuditQuery(
  input: WorkbenchOverviewHistoryAuditQueryInput,
): WorkbenchOverviewHistoryAuditQuery {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    reject('query must be a JSON object');
  }
  for (const key of Object.keys(input)) {
    if (!AUDIT_QUERY_KEYS.has(key)) reject(`query.${key} is not a supported filter`);
  }
  const limit = parseAuditQueryInteger(
    input.limit,
    'limit',
    1,
    MAX_WORKBENCH_OVERVIEW_HISTORY_AUDIT_LIMIT,
    DEFAULT_WORKBENCH_OVERVIEW_HISTORY_AUDIT_LIMIT,
  )!;
  const before = parseAuditQueryInteger(input.before, 'before', 1, Number.MAX_SAFE_INTEGER, null);
  return Object.freeze({ limit, before });
}

/**
 * Page a most-recent-first history audit trail. The sequence cursor `before`
 * is exclusive so a client can walk older pages without re-reading newer
 * events. `nextBefore` carries the sequence of the oldest event on this page
 * while older events remain.
 */
export function filterWorkbenchOverviewHistoryAuditEvents(
  events: readonly WorkbenchOverviewHistoryAuditEvent[],
  query: WorkbenchOverviewHistoryAuditQuery,
): WorkbenchOverviewHistoryAuditPage {
  const eligible =
    query.before === null ? events : events.filter((event) => event.sequence < query.before!);
  const page = eligible.slice(0, query.limit);
  const last = page[page.length - 1];
  let nextBefore: number | null = null;
  if (last !== undefined && page.length < eligible.length) nextBefore = last.sequence;
  return Object.freeze({
    events: Object.freeze(page),
    total: events.length,
    nextBefore,
  });
}
