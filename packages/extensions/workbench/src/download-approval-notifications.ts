/**
 * Workbench download approval notifications: event payloads, delivery
 * entries, listing queries and bounded filtering.
 *
 * Everything in this module is pure. Requesting, deciding or withdrawing a
 * download approval turns into one notification payload carrying the approval
 * snapshot and the acting principal. Delivery entries record the outbox state
 * of one payload (pending, delivered, dead or cancelled) and an optional
 * signed inbound receipt (`acknowledged` or `rejected`) posted back by the
 * target, and callers can filter the newest-first delivery listing by delivery
 * state, approval identifier and event and download kind. Outbound signatures
 * cover a canonical string of the signed timestamp, delivery identifier, event
 * and exact body so receivers can reject replays outside the skew window, and
 * receipt signatures reuse the same canonical-string and skew-window
 * discipline as the alert receipts. Signing secrets rotate at runtime inside a
 * bounded window during which the replaced secret is still co-signed and
 * accepted, and the rotation-window validator lives here as pure logic.
 * Persistence, HTTP delivery and retries live in the node package.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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

/** Header carrying the `sha256=<hex>` signature of one outbound delivery. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER =
  'x-nova-download-approval-signature';

/** Header carrying the previous `sha256=<hex>` signature during secret rotation. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER =
  'x-nova-download-approval-signature-previous';

/** Header carrying the signed millisecond instant of an outbound delivery. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER =
  'x-nova-download-approval-signature-timestamp';

/** Largest accepted difference between an outbound signature timestamp and receiver time. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS = 300_000;

/** States a receiver can report for one delivered notification. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_STATUSES = Object.freeze([
  'acknowledged',
  'rejected',
] as const);

/** One receipt state accepted from an authenticated receiver. */
export type WorkbenchDownloadApprovalNotificationReceiptStatus =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_STATUSES)[number];

/** Largest accepted actor identifier length on a notification receipt. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_ACTOR_LENGTH = 128;

/** Largest accepted free-form note length on a notification receipt. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_NOTE_LENGTH = 200;

/** Largest accepted difference between the receipt timestamp and node time. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS = 300_000;

/** Header carrying the signed millisecond instant of a receipt request. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER =
  'x-nova-download-approval-receipt-timestamp';

/** Header carrying the `sha256=<hex>` receipt signature. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER =
  'x-nova-download-approval-receipt-signature';

/** Smallest accepted signing-secret rotation window in ms. */
export const MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS = 60_000;

/** Largest accepted signing-secret rotation window in ms (seven days). */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS = 604_800_000;

/** Default signing-secret rotation window in ms (one day). */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS =
  86_400_000;

/** Smallest accepted operator-supplied signing secret length. */
export const MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_OPERATOR_SECRET_LENGTH = 32;

/** Prefix of signing secrets generated by a runtime rotation. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_PREFIX = 'dlsec_';

/** Prefix of non-reversible signing-secret fingerprints recorded in audits. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_FINGERPRINT_PREFIX = 'sha256:';

/** Number of hexadecimal digest digits kept in one signing-secret fingerprint. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_FINGERPRINT_LENGTH = 16;

/** Webhook payload formats a notification target can be configured with. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMATS = Object.freeze([
  'generic',
  'slack',
  'pagerduty',
] as const);

/** One recognised webhook payload format. */
export type WorkbenchDownloadApprovalNotificationFormat =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMATS)[number];

/** Payload format used when a target configures none. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMAT: WorkbenchDownloadApprovalNotificationFormat =
  'generic';

/**
 * Whether `value` is a recognised webhook payload format.
 */
export function isWorkbenchDownloadApprovalNotificationFormat(
  value: unknown,
): value is WorkbenchDownloadApprovalNotificationFormat {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMATS as readonly string[]).includes(value)
  );
}

/** Largest accepted Slack channel override length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_CHANNEL_LENGTH = 80;

/** Largest accepted Slack username override length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_USERNAME_LENGTH = 80;

/** Largest accepted Slack icon emoji shortcode length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_ICON_EMOJI_LENGTH = 64;

/** Smallest accepted PagerDuty Events API v2 routing key length. */
export const MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_PAGERDUTY_ROUTING_KEY_LENGTH = 16;

/** Largest accepted PagerDuty Events API v2 routing key length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_PAGERDUTY_ROUTING_KEY_LENGTH = 64;

/** Optional presentation overrides of a Slack-format webhook target. */
export interface WorkbenchDownloadApprovalNotificationSlackSettings {
  readonly channel: string | null;
  readonly username: string | null;
  readonly iconEmoji: string | null;
}

/** Delivery settings of a PagerDuty-format webhook target. */
export interface WorkbenchDownloadApprovalNotificationPagerDutySettings {
  readonly routingKey: string;
}

const DELIVERY_ID_PATTERN = /^dln-[0-9a-f]{16}$/;
const TARGET_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const POSITIVE_INTEGER_PATTERN = /^[0-9]+$/;
const HMAC_SIGNATURE_PATTERN = /^sha256=[0-9a-f]{64}$/;
const SIGNED_TIMESTAMP_PATTERN = /^[1-9][0-9]{0,15}$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const VISIBLE_ASCII_PATTERN = /^[\x21-\x7e]+$/;
const SECRET_FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{16}$/;
const RECEIPT_INPUT_KEYS: ReadonlySet<string> = new Set([
  'deliveryId',
  'status',
  'actor',
  'note',
]);
const RECEIPT_KEYS: ReadonlySet<string> = new Set([
  'deliveryId',
  'status',
  'actor',
  'note',
  'receivedAt',
]);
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
  /** Signed inbound receipt reported by the target, or `null` until one arrives. */
  readonly receipt: WorkbenchDownloadApprovalNotificationReceipt | null;
}

/** Validated receipt request fields before authentication and persistence. */
export interface WorkbenchDownloadApprovalNotificationReceiptInput {
  readonly deliveryId: string;
  readonly status: WorkbenchDownloadApprovalNotificationReceiptStatus;
  readonly actor: string;
  readonly note: string;
}

/** Fields covered by an outbound delivery signature beside the signed timestamp. */
export interface WorkbenchDownloadApprovalNotificationSignatureInput {
  readonly deliveryId: string;
  readonly event: WorkbenchDownloadApprovalNotificationEvent;
  readonly body: string;
}

/** One receipt recorded on a delivered notification entry. */
export interface WorkbenchDownloadApprovalNotificationReceipt
  extends WorkbenchDownloadApprovalNotificationReceiptInput {
  /** ISO 8601 UTC instant at which the node accepted the receipt. */
  readonly receivedAt: string;
}

/** Outcome of applying one receipt against the delivery's existing receipt. */
export type WorkbenchDownloadApprovalNotificationReceiptResolution =
  | {
      readonly kind: 'accepted';
      readonly receipt: WorkbenchDownloadApprovalNotificationReceipt;
    }
  | {
      readonly kind: 'duplicate';
      readonly receipt: WorkbenchDownloadApprovalNotificationReceipt;
    }
  | {
      readonly kind: 'conflict';
      readonly existing: WorkbenchDownloadApprovalNotificationReceipt;
    };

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

/** Whether `value` names one recognised notification receipt state. */
export function isWorkbenchDownloadApprovalNotificationReceiptStatus(
  value: unknown,
): value is WorkbenchDownloadApprovalNotificationReceiptStatus {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_STATUSES as readonly string[]).includes(
      value,
    )
  );
}

function isPrintableReceiptString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maxLength &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

/**
 * Validate the untrusted receipt request body. Unknown keys, malformed
 * delivery identifiers, unknown states, over-long actors or notes and control
 * characters are rejected with 422 `E_VIEW_BAD_INPUT`. `actor` and `note`
 * default to the empty string when omitted.
 */
export function parseWorkbenchDownloadApprovalNotificationReceiptInput(
  value: unknown,
): WorkbenchDownloadApprovalNotificationReceiptInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    reject('receipt body must be a JSON object');
  }
  for (const key of Object.keys(value)) {
    if (!RECEIPT_INPUT_KEYS.has(key)) reject(`receipt.${key} is not a supported field`);
  }
  const record = value as Record<string, unknown>;
  const deliveryId = record['deliveryId'];
  if (!isWorkbenchDownloadApprovalNotificationDeliveryId(deliveryId)) {
    reject('receipt.deliveryId must be a valid download approval notification delivery identifier');
  }
  const status = record['status'];
  if (!isWorkbenchDownloadApprovalNotificationReceiptStatus(status)) {
    reject(
      `receipt.status must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_STATUSES.join(', ')}`,
    );
  }
  const rawActor = record['actor'];
  const actor = rawActor === undefined ? '' : rawActor;
  if (
    !isPrintableReceiptString(
      actor,
      MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_ACTOR_LENGTH,
    )
  ) {
    reject(
      `receipt.actor must be a string of at most ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_ACTOR_LENGTH} printable characters`,
    );
  }
  const rawNote = record['note'];
  const note = rawNote === undefined ? '' : rawNote;
  if (
    !isPrintableReceiptString(note, MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_NOTE_LENGTH)
  ) {
    reject(
      `receipt.note must be a string of at most ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_NOTE_LENGTH} printable characters`,
    );
  }
  return Object.freeze({ deliveryId, status, actor, note });
}

/**
 * Validate one untrusted persisted receipt and return a frozen copy. Unknown
 * keys, malformed fields and non-ISO receive timestamps are rejected with 422
 * `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDownloadApprovalNotificationReceipt(
  value: unknown,
  path: string = 'receipt',
): WorkbenchDownloadApprovalNotificationReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    reject(`${path} must be a JSON object`);
  }
  for (const key of Object.keys(value)) {
    if (!RECEIPT_KEYS.has(key)) reject(`${path}.${key} is not a supported field`);
  }
  const record = value as Record<string, unknown>;
  const input = parseWorkbenchDownloadApprovalNotificationReceiptInput({
    deliveryId: record['deliveryId'],
    status: record['status'],
    actor: record['actor'],
    note: record['note'],
  });
  const receivedAt = record['receivedAt'];
  if (
    typeof receivedAt !== 'string' ||
    receivedAt.length > 32 ||
    !ISO_TIMESTAMP_PATTERN.test(receivedAt) ||
    !Number.isFinite(Date.parse(receivedAt))
  ) {
    reject(`${path}.receivedAt must be an ISO 8601 UTC timestamp`);
  }
  return Object.freeze({
    deliveryId: input.deliveryId,
    status: input.status,
    actor: input.actor,
    note: input.note,
    receivedAt,
  });
}

/**
 * Canonical string covered by a receipt signature. Fields are joined with
 * newlines; printable-field validation guarantees no field can contain a
 * newline, so the encoding is unambiguous.
 */
export function workbenchDownloadApprovalNotificationReceiptSignatureInput(
  input: WorkbenchDownloadApprovalNotificationReceiptInput,
  timestampMs: number,
): string {
  return [
    'receipt.v1',
    String(timestampMs),
    input.deliveryId,
    input.status,
    input.actor,
    input.note,
  ].join('\n');
}

/** Compute the `sha256=<hex>` HMAC-SHA256 signature of one receipt. */
export function workbenchDownloadApprovalNotificationReceiptSignature(
  secret: string,
  input: WorkbenchDownloadApprovalNotificationReceiptInput,
  timestampMs: number,
): string {
  const digest = createHmac('sha256', secret)
    .update(workbenchDownloadApprovalNotificationReceiptSignatureInput(input, timestampMs))
    .digest('hex');
  return `sha256=${digest}`;
}

/**
 * Constant-time verification of a receipt signature against one candidate
 * secret. A malformed signature header returns `false` without throwing.
 */
export function verifyWorkbenchDownloadApprovalNotificationReceiptSignature(
  secret: string,
  input: WorkbenchDownloadApprovalNotificationReceiptInput,
  timestampMs: number,
  signature: string,
): boolean {
  if (!HMAC_SIGNATURE_PATTERN.test(signature)) return false;
  const expected = Buffer.from(
    workbenchDownloadApprovalNotificationReceiptSignature(secret, input, timestampMs),
    'utf8',
  );
  const provided = Buffer.from(signature, 'utf8');
  return timingSafeEqual(expected, provided);
}

/**
 * Canonical string covered by an outbound delivery signature. The signed
 * timestamp, delivery identifier and event are joined with the exact body
 * using newlines; binding all four lets a receiver reject a replay of an old
 * delivery, of another delivery's body or of a body re-labelled under another
 * event.
 */
export function workbenchDownloadApprovalNotificationSignatureInput(
  input: WorkbenchDownloadApprovalNotificationSignatureInput,
  timestampMs: number,
): string {
  return [
    'notification.v1',
    String(timestampMs),
    input.deliveryId,
    input.event,
    input.body,
  ].join('\n');
}

/** Compute the `sha256=<hex>` HMAC-SHA256 signature of one outbound delivery. */
export function workbenchDownloadApprovalNotificationSignature(
  secret: string,
  input: WorkbenchDownloadApprovalNotificationSignatureInput,
  timestampMs: number,
): string {
  const digest = createHmac('sha256', secret)
    .update(workbenchDownloadApprovalNotificationSignatureInput(input, timestampMs))
    .digest('hex');
  return `sha256=${digest}`;
}

/**
 * Constant-time verification of an outbound delivery signature against one
 * candidate secret. A malformed signature header returns `false` without
 * throwing.
 */
export function verifyWorkbenchDownloadApprovalNotificationSignature(
  secret: string,
  input: WorkbenchDownloadApprovalNotificationSignatureInput,
  timestampMs: number,
  signature: string,
): boolean {
  if (!HMAC_SIGNATURE_PATTERN.test(signature)) return false;
  const expected = Buffer.from(
    workbenchDownloadApprovalNotificationSignature(secret, input, timestampMs),
    'utf8',
  );
  const provided = Buffer.from(signature, 'utf8');
  return timingSafeEqual(expected, provided);
}

/**
 * Validate the outbound signature timestamp header against receiver time. A
 * missing or malformed header and an instant outside the accepted skew window
 * raise 401 `E_UNAUTHORIZED`.
 */
export function parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(
  raw: unknown,
  now: number,
): number {
  if (typeof raw !== 'string' || !SIGNED_TIMESTAMP_PATTERN.test(raw)) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER} must carry a positive integer millisecond instant`,
    );
  }
  const timestamp = Number(raw);
  if (!Number.isSafeInteger(timestamp)) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER} is outside the supported range`,
    );
  }
  if (Math.abs(now - timestamp) > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER} is outside the accepted clock skew window`,
    );
  }
  return timestamp;
}

/**
 * Validate the signed receipt timestamp header against the node clock. A
 * missing or malformed header and an instant outside the accepted clock skew
 * window raise 401 `E_UNAUTHORIZED`.
 */
export function parseWorkbenchDownloadApprovalNotificationReceiptTimestamp(
  raw: unknown,
  now: number,
): number {
  if (typeof raw !== 'string' || !SIGNED_TIMESTAMP_PATTERN.test(raw)) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER} must carry a positive integer millisecond instant`,
    );
  }
  const timestamp = Number(raw);
  if (!Number.isSafeInteger(timestamp)) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER} is outside the supported range`,
    );
  }
  if (Math.abs(now - timestamp) > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS) {
    throw new NovaError(
      'E_UNAUTHORIZED',
      `${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER} is outside the accepted clock skew window`,
    );
  }
  return timestamp;
}

/**
 * Resolve one validated receipt against the delivery's existing receipt. A
 * missing receipt accepts the receipt stamped at `now`. Repeating the recorded
 * state is an idempotent duplicate that keeps the recorded receipt. A
 * different state conflicts so a recorded receipt can never be rewritten.
 */
export function resolveWorkbenchDownloadApprovalNotificationReceipt(
  existing: WorkbenchDownloadApprovalNotificationReceipt | null,
  input: WorkbenchDownloadApprovalNotificationReceiptInput,
  now: number,
): WorkbenchDownloadApprovalNotificationReceiptResolution {
  if (existing !== null) {
    if (existing.status === input.status) {
      return Object.freeze({ kind: 'duplicate', receipt: existing });
    }
    return Object.freeze({ kind: 'conflict', existing });
  }
  return Object.freeze({
    kind: 'accepted',
    receipt: Object.freeze({
      deliveryId: input.deliveryId,
      status: input.status,
      actor: input.actor,
      note: input.note,
      receivedAt: new Date(now).toISOString(),
    }),
  });
}

/**
 * Resolve the optional `windowMs` rotation-window request field: absent
 * yields the default window, anything but a safe integer between the minimum
 * and maximum window is rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDownloadApprovalNotificationSecretRotationWindowMs(
  value: unknown,
): number {
  if (value === undefined) {
    return DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS;
  }
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS ||
    value > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS
  ) {
    reject(
      `windowMs must be an integer between ${MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS} and ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS}`,
    );
  }
  return value;
}

/**
 * Resolve the optional `secret` field of a signing-secret rotation request.
 * Absent yields `null` so the node generates a fresh secret; a supplied value
 * must be a visible ASCII string of between the minimum operator-secret
 * length and the maximum signing-secret length. Anything else is rejected
 * with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDownloadApprovalNotificationOperatorSecret(
  value: unknown,
): string | null {
  if (value === undefined) return null;
  if (
    typeof value !== 'string' ||
    value.length < MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_OPERATOR_SECRET_LENGTH ||
    value.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_LENGTH ||
    !VISIBLE_ASCII_PATTERN.test(value)
  ) {
    reject(
      `secret must be a visible ASCII string of ${MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_OPERATOR_SECRET_LENGTH} to ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_LENGTH} characters`,
    );
  }
  return value;
}

/**
 * Generate one fresh signing secret carrying the generated-secret prefix and
 * 192 bits of randomness encoded as lowercase hexadecimal.
 */
export function generateWorkbenchDownloadApprovalNotificationSecret(): string {
  return `${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_PREFIX}${randomBytes(24).toString('hex')}`;
}

/**
 * Non-reversible fingerprint of one signing secret recorded in rotation audit
 * events: the fingerprint prefix followed by 16 hexadecimal digits of the
 * SHA-256 digest of the secret. Equal secrets map to equal fingerprints
 * without exposing the secret itself.
 */
export function workbenchDownloadApprovalNotificationSecretFingerprint(secret: string): string {
  const digest = createHash('sha256').update(secret).digest('hex');
  return `${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_FINGERPRINT_PREFIX}${digest.slice(0, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_FINGERPRINT_LENGTH)}`;
}

/** Whether `value` is a well-formed signing-secret fingerprint. */
export function isWorkbenchDownloadApprovalNotificationSecretFingerprint(
  value: unknown,
): value is string {
  return typeof value === 'string' && SECRET_FINGERPRINT_PATTERN.test(value);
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

const SLACK_EVENT_HEADLINES: Readonly<
  Record<WorkbenchDownloadApprovalNotificationEvent, string>
> = Object.freeze({
  requested: 'Download approval requested',
  approved: 'Download approval approved',
  rejected: 'Download approval rejected',
  withdrawn: 'Download approval withdrawn',
});

/** Escape the three characters Slack mrkdwn reserves. */
function escapeSlackText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Build the Slack Block Kit payload of one approval event: a header naming the
 * event, one section of approval fields, an optional reason section and a
 * context line, plus the plain-text fallback Slack shows in notifications.
 * Configured channel, username and icon emoji overrides are copied into the
 * payload only when present.
 */
export function buildWorkbenchDownloadApprovalNotificationSlackPayload(
  notification: WorkbenchDownloadApprovalNotification,
  slack: WorkbenchDownloadApprovalNotificationSlackSettings | null,
): Record<string, unknown> {
  const headline = SLACK_EVENT_HEADLINES[notification.event];
  const fields = [
    ['Approval', `\`${notification.approvalId}\``],
    ['Kind', notification.kind],
    ['State', notification.state],
    ['Subject', escapeSlackText(notification.subject)],
    ['Requested by', escapeSlackText(notification.requestedBy)],
    ['Actor', escapeSlackText(notification.actor)],
    ['Expires', new Date(notification.expiresAt).toISOString()],
    ['Decisions', `${notification.decisions.length}/${notification.requiredApprovals}`],
  ].map(([label, value]) => ({ type: 'mrkdwn', text: `*${label}*\n${value}` }));
  const blocks: Record<string, unknown>[] = [
    { type: 'header', text: { type: 'plain_text', text: headline, emoji: true } },
    { type: 'section', fields },
  ];
  if (notification.reason !== null) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Reason*\n${escapeSlackText(notification.reason)}` },
    });
  }
  blocks.push({
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: `NovaDB Workbench | ${notification.event} | ${new Date(notification.occurredAt).toISOString()}`,
      },
    ],
  });
  const payload: Record<string, unknown> = {
    text: `${headline}: ${notification.approvalId} (${notification.kind})`,
    blocks,
  };
  if (slack !== null) {
    if (slack.channel !== null) payload['channel'] = slack.channel;
    if (slack.username !== null) payload['username'] = slack.username;
    if (slack.iconEmoji !== null) payload['icon_emoji'] = slack.iconEmoji;
  }
  return payload;
}

/**
 * Build the PagerDuty Events API v2 envelope of one approval event without
 * its routing key. A `requested` event triggers a warning incident whose
 * `dedup_key` is scoped to the approval and carries the full notification as
 * `custom_details`; every later event resolves the same `dedup_key` with no
 * payload. The routing key is injected at delivery time by
 * {@link attachWorkbenchDownloadApprovalNotificationPagerDutyRoutingKey} so it
 * never lands in the stored delivery body.
 */
export function buildWorkbenchDownloadApprovalNotificationPagerDutyPayload(
  notification: WorkbenchDownloadApprovalNotification,
): Record<string, unknown> {
  const action = notification.event === 'requested' ? 'trigger' : 'resolve';
  const envelope: Record<string, unknown> = {
    event_action: action,
    dedup_key: `novadb-download-approval:${notification.approvalId}`,
  };
  if (action === 'trigger') {
    envelope['payload'] = {
      summary: `Download approval requested: ${notification.kind} ${notification.approvalId}`,
      source: 'novadb-workbench',
      severity: 'warning',
      timestamp: new Date(notification.occurredAt).toISOString(),
      custom_details: {
        event: notification.event,
        approvalId: notification.approvalId,
        kind: notification.kind,
        state: notification.state,
        subject: notification.subject,
        fingerprint: notification.fingerprint,
        requestedBy: notification.requestedBy,
        requestedAt: new Date(notification.requestedAt).toISOString(),
        expiresAt: new Date(notification.expiresAt).toISOString(),
        requiredApprovals: notification.requiredApprovals,
        decisions: notification.decisions,
        actor: notification.actor,
        reason: notification.reason,
        occurredAt: new Date(notification.occurredAt).toISOString(),
      },
    };
  }
  return envelope;
}

/**
 * Serialize the stored webhook body of one approval notification in the
 * requested payload format. `generic` serializes the notification itself,
 * `slack` serializes its Block Kit payload and `pagerduty` serializes its
 * Events API v2 envelope without a routing key.
 */
export function renderWorkbenchDownloadApprovalNotificationBody(
  notification: WorkbenchDownloadApprovalNotification,
  format: WorkbenchDownloadApprovalNotificationFormat,
  slack: WorkbenchDownloadApprovalNotificationSlackSettings | null,
): string {
  if (format === 'slack') {
    return JSON.stringify(
      buildWorkbenchDownloadApprovalNotificationSlackPayload(notification, slack),
    );
  }
  if (format === 'pagerduty') {
    return JSON.stringify(buildWorkbenchDownloadApprovalNotificationPagerDutyPayload(notification));
  }
  return JSON.stringify(notification);
}

/**
 * Inject the PagerDuty Events API v2 routing key into a stored PagerDuty
 * envelope at delivery time. The routing key wins over a same-named property
 * of the envelope, which is always rendered without one.
 */
export function attachWorkbenchDownloadApprovalNotificationPagerDutyRoutingKey(
  body: string,
  routingKey: string,
): string {
  return JSON.stringify({
    ...(JSON.parse(body) as Record<string, unknown>),
    routing_key: routingKey,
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
      (entry.receipt !== null &&
        (entry.receipt.status.toLowerCase().includes(needle) ||
          entry.receipt.actor.toLowerCase().includes(needle) ||
          entry.receipt.note.toLowerCase().includes(needle) ||
          entry.receipt.receivedAt.toLowerCase().includes(needle))) ||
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
