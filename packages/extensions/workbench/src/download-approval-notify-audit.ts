/**
 * Workbench download approval notification signing-secret rotation audit.
 *
 * Every runtime rotation of a notification target signing secret appends one
 * bounded audit event naming the target, the acting principal, whether the
 * node generated the new secret or an operator supplied it, the accepted
 * rotation window, the non-reversible fingerprint of the new and replaced
 * secrets and the ISO end of the window in which the replaced secret is
 * still co-signed and accepted. Events never carry secret values. Callers
 * can filter the newest-first listing by target, actor and source and walk
 * older pages with the exclusive sequence cursor. Everything in this module
 * is pure and shared by the persisted store and the HTTP routes.
 */
import { NovaError } from './errors.ts';
import {
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  isWorkbenchDownloadApprovalNotificationSecretFingerprint,
  isWorkbenchDownloadApprovalNotificationTargetId,
} from './download-approval-notifications.ts';

/** Mutations recorded in the rotation audit trail. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTIONS = Object.freeze([
  'secret.rotated',
] as const);

/** One recognised rotation audit action. */
export type WorkbenchDownloadApprovalNotifyAuditAction =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTIONS)[number];

/** Origins of a rotated notification signing secret. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_SOURCES = Object.freeze([
  'generated',
  'operator',
] as const);

/** One recognised origin of a rotated notification signing secret. */
export type WorkbenchDownloadApprovalNotifySecretSource =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_SOURCES)[number];

/** Largest number of rotation audit events kept on one node. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS = 200;

/** Default number of rotation audit events returned by a listing without `limit`. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_LIMIT = 50;

/** Largest actor identifier length accepted in one rotation audit event. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTOR_LENGTH = 128;

/** One sanitized signing-secret rotation event. */
export interface WorkbenchDownloadApprovalNotifyAuditEvent {
  readonly sequence: number;
  /** ISO 8601 UTC timestamp of the rotation. */
  readonly at: string;
  readonly action: WorkbenchDownloadApprovalNotifyAuditAction;
  /** Identifier of the notification target whose secret rotated. */
  readonly target: string;
  /** Principal that requested the rotation; empty when unknown. */
  readonly actor: string;
  /** Whether the node generated the new secret or an operator supplied it. */
  readonly source: WorkbenchDownloadApprovalNotifySecretSource;
  /** Accepted rotation window in milliseconds. */
  readonly windowMs: number;
  /** Non-reversible fingerprint of the new signing secret. */
  readonly fingerprint: string;
  /** Non-reversible fingerprint of the replaced signing secret. */
  readonly previousFingerprint: string;
  /** ISO 8601 UTC end of the window in which the replaced secret is accepted. */
  readonly expiresAt: string;
}

/** One validated rotation audit listing query. */
export interface WorkbenchDownloadApprovalNotifyAuditQuery {
  /** Maximum number of events returned on this page. */
  readonly limit: number;
  /** Exclusive sequence cursor: only events with a smaller sequence match. */
  readonly before: number | null;
  /** Exact target identifier filter, or `null` for every target. */
  readonly target: string | null;
  /** Exact acting principal filter, or `null` for every actor. */
  readonly actor: string | null;
  /** Exact secret-source filter, or `null` for every source. */
  readonly source: WorkbenchDownloadApprovalNotifySecretSource | null;
}

/** Untrusted raw query values accepted by the rotation audit query parser. */
export interface WorkbenchDownloadApprovalNotifyAuditQueryInput {
  readonly limit?: string | number | null;
  readonly before?: string | number | null;
  readonly target?: string | null;
  readonly actor?: string | null;
  readonly source?: string | null;
}

/** One filtered page of rotation audit events, newest first. */
export interface WorkbenchDownloadApprovalNotifyAuditPage {
  readonly events: readonly WorkbenchDownloadApprovalNotifyAuditEvent[];
  /** Retained events matching the filters, across every page. */
  readonly matched: number;
  /** Retained events before filtering. */
  readonly total: number;
  /** Sequence cursor for the next page, or `null` when this page is the last. */
  readonly nextBefore: number | null;
}

const AUDIT_EVENT_KEYS: ReadonlySet<string> = new Set([
  'sequence',
  'at',
  'action',
  'target',
  'actor',
  'source',
  'windowMs',
  'fingerprint',
  'previousFingerprint',
  'expiresAt',
]);
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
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

/** Whether `value` names one recorded rotation audit action. */
export function isWorkbenchDownloadApprovalNotifyAuditAction(
  value: unknown,
): value is WorkbenchDownloadApprovalNotifyAuditAction {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTIONS as readonly string[]).includes(value)
  );
}

/** Whether `value` names one recognised origin of a rotated signing secret. */
export function isWorkbenchDownloadApprovalNotifySecretSource(
  value: unknown,
): value is WorkbenchDownloadApprovalNotifySecretSource {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_SOURCES as readonly string[]).includes(value)
  );
}

/**
 * Validate one untrusted rotation audit event and return a frozen copy.
 * Unknown keys, malformed identifiers or timestamps, unknown actions or
 * sources, a window outside the accepted rotation bounds and malformed
 * secret fingerprints are rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDownloadApprovalNotifyAuditEvent(
  value: unknown,
  path: string = 'event',
): WorkbenchDownloadApprovalNotifyAuditEvent {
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
  if (!isWorkbenchDownloadApprovalNotifyAuditAction(action)) {
    reject(
      `${path}.action must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTIONS.join(', ')}`,
    );
  }
  const target = value['target'];
  if (!isWorkbenchDownloadApprovalNotificationTargetId(target)) {
    reject(`${path}.target must be a lower-case notification target identifier`);
  }
  const actor = value['actor'];
  if (
    typeof actor !== 'string' ||
    actor.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTOR_LENGTH ||
    CONTROL_CHARACTER_PATTERN.test(actor)
  ) {
    reject(
      `${path}.actor must be a string of at most ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTOR_LENGTH} printable characters`,
    );
  }
  const source = value['source'];
  if (!isWorkbenchDownloadApprovalNotifySecretSource(source)) {
    reject(
      `${path}.source must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_SOURCES.join(', ')}`,
    );
  }
  const windowMs = value['windowMs'];
  if (
    typeof windowMs !== 'number' ||
    !Number.isSafeInteger(windowMs) ||
    windowMs < MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS ||
    windowMs > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS
  ) {
    reject(
      `${path}.windowMs must be an integer between ${MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS} and ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS}`,
    );
  }
  const fingerprint = value['fingerprint'];
  if (!isWorkbenchDownloadApprovalNotificationSecretFingerprint(fingerprint)) {
    reject(`${path}.fingerprint must be a sha256 secret fingerprint`);
  }
  const previousFingerprint = value['previousFingerprint'];
  if (!isWorkbenchDownloadApprovalNotificationSecretFingerprint(previousFingerprint)) {
    reject(`${path}.previousFingerprint must be a sha256 secret fingerprint`);
  }
  const expiresAt = value['expiresAt'];
  if (!isIsoTimestamp(expiresAt)) {
    reject(`${path}.expiresAt must be an ISO 8601 UTC timestamp`);
  }
  return Object.freeze({
    sequence,
    at,
    action,
    target,
    actor,
    source,
    windowMs,
    fingerprint,
    previousFingerprint,
    expiresAt,
  });
}

/**
 * Validate a persisted or untrusted list of rotation audit events. The list
 * must be an array of at most
 * {@link MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS} events.
 */
export function parseWorkbenchDownloadApprovalNotifyAuditEvents(
  value: unknown,
): readonly WorkbenchDownloadApprovalNotifyAuditEvent[] {
  if (!Array.isArray(value)) reject('rotation audit events must be an array');
  if (value.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS) {
    reject(
      `at most ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS} rotation audit events are supported`,
    );
  }
  const events = value.map((entry, index) =>
    parseWorkbenchDownloadApprovalNotifyAuditEvent(entry, `events[${index}]`),
  );
  return Object.freeze(events);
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
 * Validate raw rotation audit listing query values. Absent values resolve to
 * the defaults documented on {@link WorkbenchDownloadApprovalNotifyAuditQuery};
 * malformed integers, unknown sources or actors with control characters and
 * invalid target identifiers are rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDownloadApprovalNotifyAuditQuery(
  input: WorkbenchDownloadApprovalNotifyAuditQueryInput,
): WorkbenchDownloadApprovalNotifyAuditQuery {
  const limit = parseAuditQueryInteger(
    input.limit,
    'limit',
    1,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS,
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_LIMIT,
  )!;
  const before = parseAuditQueryInteger(input.before, 'before', 1, Number.MAX_SAFE_INTEGER, null);
  const rawTarget = input.target ?? null;
  if (rawTarget !== null && !isWorkbenchDownloadApprovalNotificationTargetId(rawTarget)) {
    reject('target must be a lower-case notification target identifier');
  }
  const rawActor = input.actor ?? null;
  if (
    rawActor !== null &&
    (rawActor.length === 0 ||
      rawActor.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTOR_LENGTH ||
      CONTROL_CHARACTER_PATTERN.test(rawActor))
  ) {
    reject(
      `actor must be a non-empty string of at most ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTOR_LENGTH} printable characters`,
    );
  }
  const rawSource = input.source ?? null;
  if (rawSource !== null && !isWorkbenchDownloadApprovalNotifySecretSource(rawSource)) {
    reject(
      `source must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_SOURCES.join(', ')}`,
    );
  }
  return Object.freeze({
    limit,
    before,
    target: rawTarget,
    actor: rawActor,
    source: rawSource as WorkbenchDownloadApprovalNotifySecretSource | null,
  });
}

/**
 * Filter and page a most-recent-first rotation audit trail. Events must match
 * every supplied filter; the sequence cursor `before` is exclusive so a
 * client can walk older pages without re-reading newer events. `nextBefore`
 * carries the sequence of the oldest event on this page while more matching
 * events remain.
 */
export function filterWorkbenchDownloadApprovalNotifyAuditEvents(
  events: readonly WorkbenchDownloadApprovalNotifyAuditEvent[],
  query: WorkbenchDownloadApprovalNotifyAuditQuery,
): WorkbenchDownloadApprovalNotifyAuditPage {
  const filtered = events.filter((event) => {
    if (query.target !== null && event.target !== query.target) return false;
    if (query.actor !== null && event.actor !== query.actor) return false;
    if (query.source !== null && event.source !== query.source) return false;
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
