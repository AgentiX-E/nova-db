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
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIPT_STATUSES,
  isWorkbenchOverviewAlertReceiptStatus,
  type WorkbenchOverviewAlertReceiptStatus,
} from './overview-alert-receipts.ts';

/** Receiver mutations recorded in the audit trail. */
export const WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTIONS = Object.freeze([
  'receiver.created',
  'receiver.replaced',
  'receiver.deleted',
  'receiver.secret-rotated',
  'delivery.replayed',
  'receipt.recorded',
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
  /**
   * Receipt state carried by `receipt.recorded` events; `null` for every
   * other action and for events persisted before receipts existed.
   */
  readonly receiptStatus: WorkbenchOverviewAlertReceiptStatus | null;
}

/** One validated audit listing query. */
export interface WorkbenchOverviewAlertAuditQuery {
  /** Maximum number of events returned on this page. */
  readonly limit: number;
  /** Exclusive sequence cursor: only events with a smaller sequence match. */
  readonly before: number | null;
  /** Exact action filter, or `null` for every action. */
  readonly action: WorkbenchOverviewAlertAuditAction | null;
  /** Exact receiver name filter, or `null` for every receiver. */
  readonly receiver: string | null;
  /** Exact acting principal filter, or `null` for every actor. */
  readonly actor: string | null;
  /** Inclusive ISO 8601 lower bound, or `null`. */
  readonly since: string | null;
  /** Inclusive ISO 8601 upper bound, or `null`. */
  readonly until: string | null;
}

/** Untrusted raw query values accepted by {@link parseWorkbenchOverviewAlertAuditQuery}. */
export interface WorkbenchOverviewAlertAuditQueryInput {
  readonly limit?: string | number | null;
  readonly before?: string | number | null;
  readonly action?: string | null;
  readonly receiver?: string | null;
  readonly actor?: string | null;
  readonly since?: string | null;
  readonly until?: string | null;
}

/** One filtered page of audit events, newest first. */
export interface WorkbenchOverviewAlertAuditPage {
  readonly events: readonly WorkbenchOverviewAlertAuditEvent[];
  /** Retained events matching the filters, across every page. */
  readonly matched: number;
  /** Retained events before filtering. */
  readonly total: number;
  /** Sequence cursor for the next page, or `null` when this page is the last. */
  readonly nextBefore: number | null;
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
  'receiptStatus',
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
  const rawReceiptStatus = value['receiptStatus'] ?? null;
  if (rawReceiptStatus !== null && !isWorkbenchOverviewAlertReceiptStatus(rawReceiptStatus)) {
    reject(
      `${path}.receiptStatus must be null or one of ${WORKBENCH_OVERVIEW_ALERT_RECEIPT_STATUSES.join(', ')}`,
    );
  }
  if (action === 'receipt.recorded' && rawReceiptStatus === null) {
    reject(`${path}.receiptStatus must be set for receipt.recorded events`);
  }
  if (action !== 'receipt.recorded' && rawReceiptStatus !== null) {
    reject(`${path}.receiptStatus must be null for ${action} events`);
  }
  if (action === 'receipt.recorded' && changedFields.length > 0) {
    reject(`${path}.changedFields must be empty for receipt.recorded events`);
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
    receiptStatus: rawReceiptStatus as WorkbenchOverviewAlertReceiptStatus | null,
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

const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;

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
 * Validate raw audit listing query values. Absent values resolve to the
 * defaults documented on {@link WorkbenchOverviewAlertAuditQuery}; malformed
 * integers, unknown actions, invalid receiver names, actors with control
 * characters, non-ISO bounds and inverted bounds are rejected with 422
 * `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewAlertAuditQuery(
  input: WorkbenchOverviewAlertAuditQueryInput,
): WorkbenchOverviewAlertAuditQuery {
  const limit = parseAuditQueryInteger(
    input.limit,
    'limit',
    1,
    MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS,
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT,
  )!;
  const before = parseAuditQueryInteger(
    input.before,
    'before',
    1,
    Number.MAX_SAFE_INTEGER,
    null,
  );
  const rawAction = input.action ?? null;
  if (rawAction !== null && !isWorkbenchOverviewAlertAuditAction(rawAction)) {
    reject(
      `action must be one of ${WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTIONS.join(', ')}`,
    );
  }
  const rawReceiver = input.receiver ?? null;
  if (rawReceiver !== null && !isWorkbenchOverviewAlertReceiverName(rawReceiver)) {
    reject('receiver must be a lowercase receiver name of at most 32 characters');
  }
  const rawActor = input.actor ?? null;
  if (
    rawActor !== null &&
    (rawActor.length === 0 ||
      rawActor.length > MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTOR_LENGTH ||
      CONTROL_CHARACTER_PATTERN.test(rawActor))
  ) {
    reject(
      `actor must be a non-empty string of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTOR_LENGTH} printable characters`,
    );
  }
  const since = input.since ?? null;
  if (since !== null && !isIsoTimestamp(since)) {
    reject('since must be an ISO 8601 UTC timestamp');
  }
  const until = input.until ?? null;
  if (until !== null && !isIsoTimestamp(until)) {
    reject('until must be an ISO 8601 UTC timestamp');
  }
  if (since !== null && until !== null && Date.parse(since) > Date.parse(until)) {
    reject('since must not be after until');
  }
  return Object.freeze({
    limit,
    before,
    action: rawAction as WorkbenchOverviewAlertAuditAction | null,
    receiver: rawReceiver,
    actor: rawActor,
    since,
    until,
  });
}

/**
 * Filter and page a most-recent-first audit trail. Events must match every
 * supplied filter; the sequence cursor `before` is exclusive so a client can
 * walk older pages without re-reading newer events. `nextBefore` carries the
 * sequence of the oldest event on this page while more matching events remain.
 */
export function filterWorkbenchOverviewAlertAuditEvents(
  events: readonly WorkbenchOverviewAlertAuditEvent[],
  query: WorkbenchOverviewAlertAuditQuery,
): WorkbenchOverviewAlertAuditPage {
  const sinceMs = query.since === null ? null : Date.parse(query.since);
  const untilMs = query.until === null ? null : Date.parse(query.until);
  const filtered = events.filter((event) => {
    if (query.action !== null && event.action !== query.action) return false;
    if (query.receiver !== null && event.receiver !== query.receiver) return false;
    if (query.actor !== null && event.actor !== query.actor) return false;
    if (sinceMs !== null && Date.parse(event.at) < sinceMs) return false;
    if (untilMs !== null && Date.parse(event.at) > untilMs) return false;
    return true;
  });
  const eligible =
    query.before === null
      ? filtered
      : filtered.filter((event) => event.sequence < query.before!);
  const page = eligible.slice(0, query.limit);
  const last = page[page.length - 1];
  let nextBefore: number | null = null;
  if (last !== undefined && page.length < eligible.length) nextBefore = last.sequence;
  return Object.freeze({
    events: Object.freeze(page),
    matched: filtered.length,
    total: events.length,
    nextBefore,
  });
}

/** Sanitized receiver-tracking fields available after a delivery replay. */
export interface WorkbenchOverviewAlertReplayAuditReceiver {
  readonly name: string;
  readonly format: string;
}

/**
 * Build the audit record input for a replayed dead delivery. The receiver is
 * looked up to recover its format; when the receiver has since been removed
 * the record falls back to the `json` format so the replay stays auditable.
 */
export function workbenchOverviewAlertReplayAuditInput(
  delivery: { readonly receiver: string },
  receivers: readonly WorkbenchOverviewAlertReplayAuditReceiver[],
  actor: string,
): {
  readonly action: 'delivery.replayed';
  readonly receiver: string;
  readonly format: string;
  readonly actor: string;
  readonly changedFields: readonly WorkbenchOverviewAlertAuditReceiverField[];
  readonly expiresAt: null;
} {
  const receiver = receivers.find((entry) => entry.name === delivery.receiver);
  return Object.freeze({
    action: 'delivery.replayed' as const,
    receiver: delivery.receiver,
    format: receiver === undefined ? 'json' : receiver.format,
    actor,
    changedFields: Object.freeze([]),
    expiresAt: null,
  });
}

/** Sanitized fields of a recorded receipt that the audit trail needs. */
export interface WorkbenchOverviewAlertReceiptAuditReceipt {
  readonly receiver: string;
  readonly status: WorkbenchOverviewAlertReceiptStatus;
  readonly actor: string;
}

/**
 * Build the audit record input for one recorded alert delivery receipt. The
 * receiver is looked up to recover its format, falling back to `json` when
 * the receiver was removed after the receipt. An absent receipt actor is
 * recorded as `receipt:<receiver>` so every receipt stays attributable to
 * the signing receiver without carrying any secret value.
 */
export function workbenchOverviewAlertReceiptAuditInput(
  receipt: WorkbenchOverviewAlertReceiptAuditReceipt,
  receivers: readonly WorkbenchOverviewAlertReplayAuditReceiver[],
): {
  readonly action: 'receipt.recorded';
  readonly receiver: string;
  readonly format: string;
  readonly actor: string;
  readonly changedFields: readonly WorkbenchOverviewAlertAuditReceiverField[];
  readonly expiresAt: null;
  readonly receiptStatus: WorkbenchOverviewAlertReceiptStatus;
} {
  const receiver = receivers.find((entry) => entry.name === receipt.receiver);
  return Object.freeze({
    action: 'receipt.recorded' as const,
    receiver: receipt.receiver,
    format: receiver === undefined ? 'json' : receiver.format,
    actor: receipt.actor.length === 0 ? `receipt:${receipt.receiver}` : receipt.actor,
    changedFields: Object.freeze([]),
    expiresAt: null,
    receiptStatus: receipt.status,
  });
}
