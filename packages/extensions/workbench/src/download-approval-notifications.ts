/**
 * Workbench download approval notifications: event payloads, delivery
 * entries, listing queries and bounded filtering.
 *
 * Everything in this module is pure. Requesting, deciding or withdrawing a
 * download approval turns into one notification payload carrying the approval
 * snapshot and the acting principal. Delivery entries record the outbox state
 * of one payload (pending, delivered or dead), and callers can filter the
 * newest-first delivery listing by delivery state, approval identifier and
 * event and download kind. Persistence, HTTP delivery and retries live in the
 * node package.
 */
import { NovaError } from './errors.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_KINDS,
  isWorkbenchDownloadApprovalId,
  isWorkbenchDownloadApprovalKind,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalDecisionEntry,
  type WorkbenchDownloadApprovalKind,
  type WorkbenchDownloadApprovalState,
} from './download-approvals.ts';

/** Events a download approval notification can announce. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENTS = Object.freeze([
  'requested',
  'approved',
  'rejected',
  'withdrawn',
] as const);

/** One recognised download approval notification event. */
export type WorkbenchDownloadApprovalNotificationEvent =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENTS)[number];

/** Lifecycle states of one notification delivery entry. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_STATES = Object.freeze([
  'pending',
  'delivered',
  'dead',
  'cancelled',
] as const);

/** Delivery state of one notification entry. */
export type WorkbenchDownloadApprovalNotificationDeliveryState =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_STATES)[number];

/** Largest number of notification delivery entries kept on one node. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS = 128;

/** Largest accepted serialized notification body length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_BODY_LENGTH = 16_384;

/** Largest accepted delivery error message length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_ERROR_LENGTH = 512;

/** Largest accepted webhook URL length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_URL_LENGTH = 2_048;

/** Largest accepted webhook bearer token length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TOKEN_LENGTH = 512;

/** Largest accepted webhook HMAC signing secret length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_LENGTH = 512;

/** Largest number of outbound notification targets configurable on one node. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGETS = 8;

/** Identifier of the single implicit webhook target used without `targets`. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID = 'default';

/** Largest accepted notification target identifier length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID_LENGTH = 32;

/** Default attempts before one notification becomes a dead letter. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_MAX_ATTEMPTS = 5;

/** Largest accepted notification attempt budget. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_MAX_ATTEMPTS = 10;

/** Default first retry delay in milliseconds. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_BASE_DELAY_MS = 1_000;

/** Smallest accepted retry base delay in milliseconds. */
export const MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_BASE_DELAY_MS = 10;

/** Largest accepted retry base delay in milliseconds. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_BASE_DELAY_MS = 60_000;

/** Upper bound of a retry delay in milliseconds. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_RETRY_DELAY_MS = 3_600_000;

/** Default timeout of one webhook attempt in milliseconds. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TIMEOUT_MS = 5_000;

/** Smallest accepted webhook timeout in milliseconds. */
export const MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TIMEOUT_MS = 100;

/** Largest accepted webhook timeout in milliseconds. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TIMEOUT_MS = 30_000;

/** Largest accepted search term length of the notification delivery listing. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SEARCH_LENGTH = 128;

/** Default page size of the notification delivery listing. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_LIST_LIMIT = 50;

/** Largest accepted page size of the notification delivery listing. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_LIST_LIMIT = 200;

/** Smallest accepted delivery scheduler interval in milliseconds. */
export const MIN_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS = 10;

/** Largest accepted delivery scheduler interval in milliseconds. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS = 3_600_000;

/** Default delivery scheduler interval in milliseconds. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS = 5_000;

/** Header carrying the stable notification delivery identifier. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER =
  'x-nova-download-approval-delivery';

/** Header carrying the announced notification event. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER =
  'x-nova-download-approval-event';

/** Header carrying the delivery target identifier. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER =
  'x-nova-download-approval-target';

/** Header carrying the optional HMAC-SHA256 body signature. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER =
  'x-nova-download-approval-signature';

/** Header carrying the previous HMAC-SHA256 body signature during secret rotation. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER =
  'x-nova-download-approval-signature-previous';

const DELIVERY_ID_PATTERN = /^dln-[0-9a-f]{16}$/;
const TARGET_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const POSITIVE_INTEGER_PATTERN = /^[0-9]+$/;
const LIST_QUERY_KEYS: ReadonlySet<string> = new Set([
  'state',
  'approvalId',
  'event',
  'kind',
  'target',
  'q',
  'limit',
  'offset',
]);

/** JSON payload delivered for one download approval notification. */
export interface WorkbenchDownloadApprovalNotification {
  readonly event: WorkbenchDownloadApprovalNotificationEvent;
  readonly approvalId: string;
  readonly kind: WorkbenchDownloadApprovalKind;
  readonly state: WorkbenchDownloadApprovalState;
  readonly subject: string;
  readonly fingerprint: string;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly requiredApprovals: number;
  readonly decisions: readonly WorkbenchDownloadApprovalDecisionEntry[];
  /** Principal that caused the event (requester, decider or withdrawer). */
  readonly actor: string;
  readonly reason: string | null;
  /** Epoch ms at which the event was recorded. */
  readonly occurredAt: number;
}

/** Persisted state of one notification delivery. */
export interface WorkbenchDownloadApprovalNotificationEntry {
  readonly deliveryId: string;
  /** Identifier of the configured notification target this delivery is for. */
  readonly targetId: string;
  readonly approvalId: string;
  readonly kind: WorkbenchDownloadApprovalKind;
  readonly event: WorkbenchDownloadApprovalNotificationEvent;
  readonly state: WorkbenchDownloadApprovalNotificationDeliveryState;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly createdAt: number;
  readonly nextAttemptAt: number | null;
  readonly lastAttemptAt: number | null;
  readonly deliveredAt: number | null;
  readonly lastStatusCode: number | null;
  readonly lastError: string | null;
  /** Serialized {@link WorkbenchDownloadApprovalNotification} body. */
  readonly body: string;
}

/** Validated filters and window of the notification delivery listing. */
export interface WorkbenchDownloadApprovalNotificationListQuery {
  readonly state: WorkbenchDownloadApprovalNotificationDeliveryState | null;
  readonly approvalId: string | null;
  readonly event: WorkbenchDownloadApprovalNotificationEvent | null;
  readonly kind: WorkbenchDownloadApprovalKind | null;
  readonly target: string | null;
  /** Case-insensitive substring matched against delivery metadata and payload. */
  readonly q: string | null;
  readonly limit: number;
  readonly offset: number;
}

/** Raw untrusted notification listing query values. */
export interface WorkbenchDownloadApprovalNotificationListQueryInput {
  readonly state?: string | null;
  readonly approvalId?: string | null;
  readonly event?: string | null;
  readonly kind?: string | null;
  readonly target?: string | null;
  readonly q?: string | null;
  readonly limit?: string | number | null;
  readonly offset?: string | number | null;
}

/** Per-target counts over every retained notification delivery. */
export interface WorkbenchDownloadApprovalNotificationTargetSummary {
  readonly targetId: string;
  readonly total: number;
  readonly pending: number;
  readonly delivered: number;
  readonly dead: number;
  readonly cancelled: number;
}

/** One newest-first page of matching notification deliveries. */
export interface WorkbenchDownloadApprovalNotificationListPage {
  readonly notifications: readonly WorkbenchDownloadApprovalNotificationEntry[];
  /** Number of retained deliveries matching the filters before paging. */
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  /**
   * Configured delivery target identifiers, sorted and unique. Supplied by
   * the durable outbox so callers can offer target filters.
   */
  readonly targets?: readonly string[];
  /**
   * Per-target delivery counts across every retained entry regardless of the
   * listing filters, covering configured targets and targets still present in
   * retained entries. Supplied by the durable outbox.
   */
  readonly summaries?: readonly WorkbenchDownloadApprovalNotificationTargetSummary[];
}

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

/** Whether `value` names one recognised notification event. */
export function isWorkbenchDownloadApprovalNotificationEvent(
  value: unknown,
): value is WorkbenchDownloadApprovalNotificationEvent {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENTS as readonly string[]).includes(value)
  );
}

/** Whether `value` names one recognised delivery state. */
export function isWorkbenchDownloadApprovalNotificationDeliveryState(
  value: unknown,
): value is WorkbenchDownloadApprovalNotificationDeliveryState {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_STATES as readonly string[]).includes(value)
  );
}

/** Whether `value` is a well-formed notification delivery identifier. */
export function isWorkbenchDownloadApprovalNotificationDeliveryId(
  value: unknown,
): value is string {
  return typeof value === 'string' && DELIVERY_ID_PATTERN.test(value);
}

/** Whether `value` is a well-formed notification target identifier. */
export function isWorkbenchDownloadApprovalNotificationTargetId(
  value: unknown,
): value is string {
  return typeof value === 'string' && TARGET_ID_PATTERN.test(value);
}

/**
 * Build the frozen notification payload of one approval event. Decisions are
 * copied so later store mutations never change an enqueued payload.
 */
export function buildWorkbenchDownloadApprovalNotification(
  approval: WorkbenchDownloadApproval,
  event: WorkbenchDownloadApprovalNotificationEvent,
  actor: string,
  reason: string | null,
  occurredAt: number,
): WorkbenchDownloadApprovalNotification {
  return Object.freeze({
    event,
    approvalId: approval.approvalId,
    kind: approval.kind,
    state: approval.state,
    subject: approval.subject,
    fingerprint: approval.fingerprint,
    requestedBy: approval.requestedBy,
    requestedAt: approval.requestedAt,
    expiresAt: approval.expiresAt,
    requiredApprovals: approval.requiredApprovals,
    decisions: Object.freeze(approval.decisions.map((entry) => Object.freeze({ ...entry }))),
    actor,
    reason,
    occurredAt,
  });
}

function parseListInteger(
  raw: string | number | null | undefined,
  name: string,
  minimum: number,
  maximum: number,
  fallback: number,
): number {
  if (raw === undefined || raw === null) return fallback;
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string' && POSITIVE_INTEGER_PATTERN.test(raw)) {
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
 * Validate raw notification listing query values. Absent values resolve to
 * the defaults documented on
 * {@link WorkbenchDownloadApprovalNotificationListQuery}; malformed filters,
 * non-integer or out-of-range window values and unknown query keys are
 * rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDownloadApprovalNotificationListQuery(
  input: WorkbenchDownloadApprovalNotificationListQueryInput,
): WorkbenchDownloadApprovalNotificationListQuery {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    reject('query must be a JSON object');
  }
  for (const key of Object.keys(input)) {
    if (!LIST_QUERY_KEYS.has(key)) reject(`query.${key} is not a supported filter`);
  }
  const rawState = input.state;
  let state: WorkbenchDownloadApprovalNotificationDeliveryState | null = null;
  if (rawState !== undefined && rawState !== null) {
    if (!isWorkbenchDownloadApprovalNotificationDeliveryState(rawState)) {
      reject(
        `query.state must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_STATES.join(', ')}`,
      );
    }
    state = rawState;
  }
  const rawApprovalId = input.approvalId;
  let approvalId: string | null = null;
  if (rawApprovalId !== undefined && rawApprovalId !== null) {
    if (!isWorkbenchDownloadApprovalId(rawApprovalId)) {
      reject('query.approvalId must be a well-formed download approval identifier');
    }
    approvalId = rawApprovalId;
  }
  const rawEvent = input.event;
  let event: WorkbenchDownloadApprovalNotificationEvent | null = null;
  if (rawEvent !== undefined && rawEvent !== null) {
    if (!isWorkbenchDownloadApprovalNotificationEvent(rawEvent)) {
      reject(
        `query.event must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENTS.join(', ')}`,
      );
    }
    event = rawEvent;
  }
  const rawKind = input.kind;
  let kind: WorkbenchDownloadApprovalKind | null = null;
  if (rawKind !== undefined && rawKind !== null) {
    if (!isWorkbenchDownloadApprovalKind(rawKind)) {
      reject(
        `query.kind must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_KINDS.join(', ')}`,
      );
    }
    kind = rawKind;
  }
  const rawTarget = input.target;
  let target: string | null = null;
  if (rawTarget !== undefined && rawTarget !== null) {
    if (!isWorkbenchDownloadApprovalNotificationTargetId(rawTarget)) {
      reject(
        `query.target must be a lower-case notification target identifier of 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID_LENGTH} characters`,
      );
    }
    target = rawTarget;
  }
  const rawQ = input.q;
  let q: string | null = null;
  if (rawQ !== undefined && rawQ !== null) {
    if (
      typeof rawQ !== 'string' ||
      rawQ.length === 0 ||
      rawQ.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SEARCH_LENGTH
    ) {
      reject(
        `query.q must be a non-empty string of at most ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SEARCH_LENGTH} characters`,
      );
    }
    q = rawQ;
  }
  const limit = parseListInteger(
    input.limit,
    'query.limit',
    1,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_LIST_LIMIT,
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_LIST_LIMIT,
  );
  const offset = parseListInteger(input.offset, 'query.offset', 0, Number.MAX_SAFE_INTEGER, 0);
  return Object.freeze({ state, approvalId, event, kind, target, q, limit, offset });
}

/**
 * Filter a newest-first delivery listing by exact delivery state, approval
 * identifier, event, download kind and delivery target, plus an optional
 * case-insensitive free-text search that matches the delivery, target and
 * approval identifiers, event, kind, state, last error and serialized payload
 * body, and return the requested window. `total` counts every retained
 * delivery matching the filters before the window is applied.
 */
export function filterWorkbenchDownloadApprovalNotifications(
  notifications: readonly WorkbenchDownloadApprovalNotificationEntry[],
  query: WorkbenchDownloadApprovalNotificationListQuery,
): WorkbenchDownloadApprovalNotificationListPage {
  const needle = query.q === null ? null : query.q.toLowerCase();
  const matching = notifications.filter((entry) => {
    if (
      (query.state !== null && entry.state !== query.state) ||
      (query.approvalId !== null && entry.approvalId !== query.approvalId) ||
      (query.event !== null && entry.event !== query.event) ||
      (query.kind !== null && entry.kind !== query.kind) ||
      (query.target !== null && entry.targetId !== query.target)
    ) {
      return false;
    }
    if (needle === null) return true;
    return (
      entry.deliveryId.toLowerCase().includes(needle) ||
      entry.targetId.toLowerCase().includes(needle) ||
      entry.approvalId.toLowerCase().includes(needle) ||
      entry.kind.toLowerCase().includes(needle) ||
      entry.event.toLowerCase().includes(needle) ||
      entry.state.toLowerCase().includes(needle) ||
      (entry.lastError !== null && entry.lastError.toLowerCase().includes(needle)) ||
      entry.body.toLowerCase().includes(needle)
    );
  });
  const page = matching.slice(query.offset, query.offset + query.limit);
  return Object.freeze({
    notifications: Object.freeze(page),
    total: matching.length,
    limit: query.limit,
    offset: query.offset,
  });
}

/**
 * Count retained notification deliveries per target identifier across every
 * state. Every supplied target identifier appears in the result even when it
 * has no retained entries, and targets observed in entries but absent from
 * `targetIds` (for example a target removed from configuration while its
 * deliveries are still retained) are reported too. Summaries are sorted by
 * target identifier and frozen.
 */
export function summarizeWorkbenchDownloadApprovalNotifications(
  notifications: readonly WorkbenchDownloadApprovalNotificationEntry[],
  targetIds: readonly string[],
): readonly WorkbenchDownloadApprovalNotificationTargetSummary[] {
  const counts = new Map<
    string,
    { pending: number; delivered: number; dead: number; cancelled: number }
  >();
  const slot = (targetId: string) => {
    let current = counts.get(targetId);
    if (current === undefined) {
      current = { pending: 0, delivered: 0, dead: 0, cancelled: 0 };
      counts.set(targetId, current);
    }
    return current;
  };
  for (const targetId of targetIds) slot(targetId);
  for (const entry of notifications) {
    const current = slot(entry.targetId);
    if (entry.state === 'pending') current.pending += 1;
    else if (entry.state === 'delivered') current.delivered += 1;
    else if (entry.state === 'dead') current.dead += 1;
    else current.cancelled += 1;
  }
  return Object.freeze(
    [...counts.keys()].sort().map((targetId) => {
      const count = counts.get(targetId)!;
      return Object.freeze({
        targetId,
        total: count.pending + count.delivered + count.dead + count.cancelled,
        pending: count.pending,
        delivered: count.delivered,
        dead: count.dead,
        cancelled: count.cancelled,
      });
    }),
  );
}
