/**
 * Workbench overview history view audit trail.
 *
 * Every saved view mutation (save and remove) produces one bounded audit
 * event naming the action, the view, its visibility, its owner and the acting
 * principal. Events carry no query payload, only attribution metadata, so the
 * trail stays small and free of user-provided labels. Everything in this
 * module is pure and shared by the persisted store and the HTTP routes.
 */
import { NovaError } from './errors.ts';
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_OWNER_LENGTH,
  WORKBENCH_OVERVIEW_HISTORY_VIEW_VISIBILITIES,
  isWorkbenchOverviewHistoryViewName,
  isWorkbenchOverviewHistoryViewOwner,
  isWorkbenchOverviewHistoryViewVisibility,
  type WorkbenchOverviewHistoryViewVisibility,
} from './overview-history-views.ts';

/** View mutations recorded in the audit trail. */
export const WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_ACTIONS = Object.freeze([
  'view.saved',
  'view.removed',
] as const);

/** One recognised view audit action. */
export type WorkbenchOverviewHistoryViewAuditAction =
  (typeof WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_ACTIONS)[number];

/** Largest number of view audit events kept on one node. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS = 500;

/** Default number of view audit events returned by a listing without `limit`. */
export const DEFAULT_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_LIMIT = 50;

/** Largest accepted view audit listing page size. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_LIMIT = 200;

/** One sanitized saved view mutation event. */
export interface WorkbenchOverviewHistoryViewAuditEvent {
  readonly sequence: number;
  /** ISO 8601 UTC timestamp of the mutation. */
  readonly at: string;
  readonly action: WorkbenchOverviewHistoryViewAuditAction;
  readonly name: string;
  readonly visibility: WorkbenchOverviewHistoryViewVisibility;
  /** Principal that created the view, or `''` for attribution-free views. */
  readonly owner: string;
  /** Principal that performed the mutation; empty when unknown. */
  readonly actor: string;
}

/** One validated view audit listing query. */
export interface WorkbenchOverviewHistoryViewAuditQuery {
  /** Maximum number of events returned on this page. */
  readonly limit: number;
  /** Exclusive sequence cursor: only events with a smaller sequence match. */
  readonly before: number | null;
}

/** Untrusted raw query values accepted by {@link parseWorkbenchOverviewHistoryViewAuditQuery}. */
export interface WorkbenchOverviewHistoryViewAuditQueryInput {
  readonly limit?: string | number | null;
  readonly before?: string | number | null;
}

/** One page of view audit events, newest first. */
export interface WorkbenchOverviewHistoryViewAuditPage {
  readonly events: readonly WorkbenchOverviewHistoryViewAuditEvent[];
  /** Retained events before pagination. */
  readonly total: number;
  /** Sequence cursor for the next page, or `null` when this page is the last. */
  readonly nextBefore: number | null;
}

const AUDIT_EVENT_KEYS: ReadonlySet<string> = new Set([
  'sequence',
  'at',
  'action',
  'name',
  'visibility',
  'owner',
  'actor',
]);
const AUDIT_QUERY_KEYS: ReadonlySet<string> = new Set(['limit', 'before']);
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;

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

/** Whether `value` is one of the recorded view audit actions. */
export function isWorkbenchOverviewHistoryViewAuditAction(
  value: unknown,
): value is WorkbenchOverviewHistoryViewAuditAction {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_ACTIONS as readonly string[]).includes(value)
  );
}

/**
 * Validate one untrusted view audit event and return a frozen copy. Unknown
 * keys, malformed identifiers, non-ISO timestamps, unknown actions, malformed
 * view names, visibilities outside the closed set, owners that are invalid or
 * missing on private views, and actors with control characters are rejected
 * with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewHistoryViewAuditEvent(
  value: unknown,
  path: string = 'event',
): WorkbenchOverviewHistoryViewAuditEvent {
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
  if (!isWorkbenchOverviewHistoryViewAuditAction(action)) {
    reject(
      `${path}.action must be one of ${WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_ACTIONS.join(', ')}`,
    );
  }
  const name = value['name'];
  if (!isWorkbenchOverviewHistoryViewName(name)) {
    reject(`${path}.name must be a valid overview history view name`);
  }
  const visibility = value['visibility'];
  if (!isWorkbenchOverviewHistoryViewVisibility(visibility)) {
    reject(
      `${path}.visibility must be one of ${WORKBENCH_OVERVIEW_HISTORY_VIEW_VISIBILITIES.join(', ')}`,
    );
  }
  const owner = value['owner'];
  if (!isWorkbenchOverviewHistoryViewOwner(owner)) {
    reject(
      `${path}.owner must be a string of at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_OWNER_LENGTH} printable characters without surrounding whitespace`,
    );
  }
  if (visibility === 'private' && owner === '') {
    reject(`${path}.owner is required for private views`);
  }
  const actor = value['actor'];
  if (!isWorkbenchOverviewHistoryViewOwner(actor)) {
    reject(
      `${path}.actor must be a string of at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_OWNER_LENGTH} printable characters without surrounding whitespace`,
    );
  }
  return Object.freeze({ sequence, at, action, name, visibility, owner, actor });
}

/**
 * Validate a persisted or untrusted list of view audit events. The list must
 * be an array of at most {@link MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS}
 * events.
 */
export function parseWorkbenchOverviewHistoryViewAuditEvents(
  value: unknown,
): readonly WorkbenchOverviewHistoryViewAuditEvent[] {
  if (!Array.isArray(value)) reject('audit events must be an array');
  if (value.length > MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS) {
    reject(
      `at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_EVENTS} audit events are supported`,
    );
  }
  return Object.freeze(
    value.map((entry, index) =>
      parseWorkbenchOverviewHistoryViewAuditEvent(entry, `events[${index}]`),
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
 * Validate raw view audit listing query values. Absent values resolve to the
 * defaults documented on {@link WorkbenchOverviewHistoryViewAuditQuery};
 * malformed integers and unknown query keys are rejected with 422
 * `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewHistoryViewAuditQuery(
  input: WorkbenchOverviewHistoryViewAuditQueryInput,
): WorkbenchOverviewHistoryViewAuditQuery {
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
    MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_LIMIT,
    DEFAULT_WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_LIMIT,
  )!;
  const before = parseAuditQueryInteger(
    input.before,
    'before',
    1,
    Number.MAX_SAFE_INTEGER,
    null,
  );
  return Object.freeze({ limit, before });
}

/**
 * Page a most-recent-first view audit trail. The sequence cursor `before` is
 * exclusive so a client can walk older pages without re-reading newer events.
 * `nextBefore` carries the sequence of the oldest event on this page while
 * older events remain.
 */
export function filterWorkbenchOverviewHistoryViewAuditEvents(
  events: readonly WorkbenchOverviewHistoryViewAuditEvent[],
  query: WorkbenchOverviewHistoryViewAuditQuery,
): WorkbenchOverviewHistoryViewAuditPage {
  const eligible =
    query.before === null
      ? events
      : events.filter((event) => event.sequence < query.before!);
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
