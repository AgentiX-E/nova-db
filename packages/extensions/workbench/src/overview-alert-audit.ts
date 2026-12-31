/**
 * Workbench overview alert receiver audit trail and signing-secret rotation.
 *
 * Every runtime receiver mutation (create, replace, remove and signing-secret
 * rotation) produces one bounded audit event naming the action, the receiver,
 * its format, the acting principal and the sanitized receiver field names that
 * changed. Events never carry secret, token or password values. Rotating a
 * signing secret keeps the replaced secret acceptable for a bounded window so
 * downstream webhook consumers can migrate to the new signature without
 * dropping deliveries. Everything in this module is pure and shared by the
 * persisted stores, the outbox signer and the HTTP routes.
 */
import { NovaError } from './errors.ts';
import { WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS } from './overview-alert-chat.ts';
import { isWorkbenchOverviewAlertReceiverName } from './overview-alert-routing.ts';

/** Receiver mutations recorded in the audit trail. */
export const WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTIONS = Object.freeze([
  'receiver.created',
  'receiver.replaced',
  'receiver.deleted',
  'receiver.secret-rotated',
] as const);

/** One recognised audit action. */
export type WorkbenchOverviewAlertAuditAction =
  (typeof WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTIONS)[number];

/**
 * Receiver field names that may appear in `changedFields`, in the canonical
 * order used by {@link workbenchOverviewAlertReceiverChangedFields}.
 */
export const WORKBENCH_OVERVIEW_ALERT_AUDIT_RECEIVER_FIELDS = Object.freeze([
  'format',
  'url',
  'token',
  'secret',
  'email',
  'timeoutMs',
  'maxAttempts',
  'baseDelayMs',
  'retryJitterMs',
  'repeatIntervalMs',
] as const);

/** One recognised changed-field name. */
export type WorkbenchOverviewAlertAuditReceiverField =
  (typeof WORKBENCH_OVERVIEW_ALERT_AUDIT_RECEIVER_FIELDS)[number];

/** Largest number of audit events kept on one node. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS = 200;

/** Default number of audit events returned by a listing without `limit`. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT = 50;

/** Largest actor identifier length accepted in one audit event. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTOR_LENGTH = 128;

/** Smallest accepted signing-secret rotation window in ms. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS = 60_000;

/** Largest accepted signing-secret rotation window in ms (seven days). */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS = 604_800_000;

/** Default signing-secret rotation window in ms (one day). */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS = 86_400_000;

/** One sanitized receiver mutation event. */
export interface WorkbenchOverviewAlertAuditEvent {
  readonly sequence: number;
  /** ISO 8601 UTC timestamp of the mutation. */
  readonly at: string;
  readonly action: WorkbenchOverviewAlertAuditAction;
  readonly receiver: string;
  readonly format: string;
  /** Principal that requested the mutation; empty when unknown. */
  readonly actor: string;
  /** Receiver field names that changed, never their values. */
  readonly changedFields: readonly WorkbenchOverviewAlertAuditReceiverField[];
  /** ISO 8601 UTC end of the previous-secret window, or `null`. */
  readonly expiresAt: string | null;
}

/** Receiver fields compared by {@link workbenchOverviewAlertReceiverChangedFields}. */
export interface WorkbenchOverviewAlertReceiverAuditShape {
  readonly format: string;
  readonly url: string | null;
  readonly token: string | null;
  readonly secret: string | null;
  readonly email: unknown;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly retryJitterMs: number;
  readonly repeatIntervalMs: number;
}

const AUDIT_EVENT_KEYS: ReadonlySet<string> = new Set([
  'sequence',
  'at',
  'action',
  'receiver',
  'format',
  'actor',
  'changedFields',
  'expiresAt',
]);
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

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

/** Whether `value` is one of the recorded audit actions. */
export function isWorkbenchOverviewAlertAuditAction(
  value: unknown,
): value is WorkbenchOverviewAlertAuditAction {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTIONS as readonly string[]).includes(value)
  );
}

function isAuditReceiverField(value: unknown): value is WorkbenchOverviewAlertAuditReceiverField {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_ALERT_AUDIT_RECEIVER_FIELDS as readonly string[]).includes(value)
  );
}

function parseChangedFields(
  value: unknown,
  path: string,
): readonly WorkbenchOverviewAlertAuditReceiverField[] {
  if (!Array.isArray(value)) reject(`${path} must be an array of receiver field names`);
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isAuditReceiverField(entry)) {
      reject(`${path} must only name receiver fields: ${WORKBENCH_OVERVIEW_ALERT_AUDIT_RECEIVER_FIELDS.join(', ')}`);
    }
    if (seen.has(entry)) reject(`${path} must not repeat ${entry}`);
    seen.add(entry);
  }
  return Object.freeze([...value] as WorkbenchOverviewAlertAuditReceiverField[]);
}

/**
 * Validate one untrusted audit event and return a frozen copy. Unknown keys,
 * malformed identifiers, non-ISO timestamps, unknown actions or formats and
 * field names outside the receiver field set are rejected with 422
 * `E_VIEW_BAD_INPUT`. `expiresAt` must be set exactly for
 * `receiver.secret-rotated` events.
 */
export function parseWorkbenchOverviewAlertAuditEvent(
  value: unknown,
  path: string = 'event',
): WorkbenchOverviewAlertAuditEvent {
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
  if (!isWorkbenchOverviewAlertAuditAction(action)) {
    reject(`${path}.action must be one of ${WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTIONS.join(', ')}`);
  }
  const receiver = value['receiver'];
  if (!isWorkbenchOverviewAlertReceiverName(receiver)) {
    reject(`${path}.receiver must be a lowercase receiver name of at most 32 characters`);
  }
  const format = value['format'];
  if (
    typeof format !== 'string' ||
    !(WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS as readonly string[]).includes(format)
  ) {
    reject(`${path}.format must be one of ${WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS.join(', ')}`);
  }
  const actor = value['actor'];
  if (
    typeof actor !== 'string' ||
    actor.length > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTOR_LENGTH ||
    CONTROL_CHARACTER_PATTERN.test(actor)
  ) {
    reject(
      `${path}.actor must be a string of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTOR_LENGTH} printable characters`,
    );
  }
  const changedFields = parseChangedFields(value['changedFields'], `${path}.changedFields`);
  const expiresAt = value['expiresAt'];
  if (expiresAt !== null && !isIsoTimestamp(expiresAt)) {
    reject(`${path}.expiresAt must be null or an ISO 8601 UTC timestamp`);
  }
  if (action === 'receiver.secret-rotated' && expiresAt === null) {
    reject(`${path}.expiresAt must be set for receiver.secret-rotated events`);
  }
  if (action !== 'receiver.secret-rotated' && expiresAt !== null) {
    reject(`${path}.expiresAt must be null for ${action} events`);
  }
  return Object.freeze({
    sequence,
    at,
    action,
    receiver,
    format,
    actor,
    changedFields,
    expiresAt,
  });
}

/**
 * Validate a persisted or untrusted list of audit events. The list must be an
 * array of at most {@link MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS} events.
 */
export function parseWorkbenchOverviewAlertAuditEvents(
  value: unknown,
): readonly WorkbenchOverviewAlertAuditEvent[] {
  if (!Array.isArray(value)) reject('audit events must be an array');
  if (value.length > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS) {
    reject(`at most ${MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS} audit events are supported`);
  }
  const events = value.map((entry, index) =>
    parseWorkbenchOverviewAlertAuditEvent(entry, `events[${index}]`),
  );
  return Object.freeze(events);
}

/**
 * Resolve the optional `windowMs` rotation-window request field: absent
 * yields the default window, anything but a safe integer between the minimum
 * and maximum window is rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewAlertSecretRotationWindowMs(value: unknown): number {
  if (value === undefined) return DEFAULT_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS ||
    value > MAX_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS
  ) {
    reject(
      `windowMs must be an integer between ${MIN_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS} and ${MAX_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS}`,
    );
  }
  return value;
}

/**
 * Sanitized receiver field names that differ between two receiver snapshots,
 * in the canonical order of {@link WORKBENCH_OVERVIEW_ALERT_AUDIT_RECEIVER_FIELDS}.
 * Values are compared for equality only and never returned.
 */
export function workbenchOverviewAlertReceiverChangedFields(
  before: WorkbenchOverviewAlertReceiverAuditShape,
  after: WorkbenchOverviewAlertReceiverAuditShape,
): readonly WorkbenchOverviewAlertAuditReceiverField[] {
  const changed: WorkbenchOverviewAlertAuditReceiverField[] = [];
  if (before.format !== after.format) changed.push('format');
  if (before.url !== after.url) changed.push('url');
  if (before.token !== after.token) changed.push('token');
  if (before.secret !== after.secret) changed.push('secret');
  if (JSON.stringify(before.email) !== JSON.stringify(after.email)) changed.push('email');
  if (before.timeoutMs !== after.timeoutMs) changed.push('timeoutMs');
  if (before.maxAttempts !== after.maxAttempts) changed.push('maxAttempts');
  if (before.baseDelayMs !== after.baseDelayMs) changed.push('baseDelayMs');
  if (before.retryJitterMs !== after.retryJitterMs) changed.push('retryJitterMs');
  if (before.repeatIntervalMs !== after.repeatIntervalMs) changed.push('repeatIntervalMs');
  return Object.freeze(changed);
}
