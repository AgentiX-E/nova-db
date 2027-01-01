/**
 * Human-in-the-loop approvals for Workbench downloads.
 *
 * A Workbench deployment can require a second person to approve every file a
 * caller downloads: overview history exports, extension alarm activity exports
 * and transcript exports. Instead of the file the gateway answers `202` with
 * one pending approval whose fingerprint binds it to the exact download (its
 * kind and canonical query). An approval is decided once, expires after a
 * bounded lifetime and is redeemed exactly once by the download it was
 * requested for.
 *
 * Everything in this module is pure and shared by the persisted store, the
 * gateway and the reference page.
 */
import { createHash } from 'node:crypto';
import { NovaError } from './errors.ts';

/** Download endpoints that can be guarded by an approval. */
export const WORKBENCH_DOWNLOAD_APPROVAL_KINDS = Object.freeze([
  'overview-history-export',
  'alarm-activity-export',
  'transcript-export',
] as const);

/** One guarded download endpoint. */
export type WorkbenchDownloadApprovalKind = (typeof WORKBENCH_DOWNLOAD_APPROVAL_KINDS)[number];

/** Every projected approval state, including the derived `expired` state. */
export const WORKBENCH_DOWNLOAD_APPROVAL_STATES = Object.freeze([
  'pending',
  'approved',
  'rejected',
  'consumed',
  'expired',
] as const);

/** One projected approval state. */
export type WorkbenchDownloadApprovalState =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_STATES)[number];

/** States persisted in the approval ledger; `expired` is derived from the clock. */
export const WORKBENCH_DOWNLOAD_APPROVAL_PERSISTED_STATES = Object.freeze([
  'pending',
  'approved',
  'rejected',
  'consumed',
] as const);

/** One state stored in the approval ledger. */
export type WorkbenchDownloadApprovalPersistedState =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_PERSISTED_STATES)[number];

/** Human decision recorded on a pending approval. */
export type WorkbenchDownloadApprovalDecision = 'approve' | 'reject';

/** Header carrying the approval identifier redeeming one download. */
export const WORKBENCH_DOWNLOAD_APPROVAL_HEADER = 'x-novadb-download-approval';

/** Default lifetime of a pending approval in milliseconds. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS = 600_000;

/** Smallest accepted approval lifetime in milliseconds. */
export const MIN_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS = 1_000;

/** Largest accepted approval lifetime in milliseconds. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS = 86_400_000;

/** Largest number of approvals retained on one node. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS = 500;

/** Largest accepted download subject length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_SUBJECT_LENGTH = 160;

/** Largest accepted actor identifier length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH = 128;

/** Largest accepted decision reason length. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH = 200;

/** Number of hexadecimal characters kept from the download fingerprint digest. */
export const WORKBENCH_DOWNLOAD_APPROVAL_FINGERPRINT_LENGTH = 24;

const APPROVAL_ID_PATTERN = /^dlv-[0-9a-f]{16}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{24}$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const NON_PRINTABLE_PATTERN = /[^\u0020-\u007e]/g;
const DECISION_INPUT_KEYS: ReadonlySet<string> = new Set(['decision', 'reason']);
const RECORD_KEYS: ReadonlySet<string> = new Set([
  'approvalId',
  'kind',
  'fingerprint',
  'subject',
  'requestedBy',
  'requestedAt',
  'expiresAt',
  'state',
  'decidedBy',
  'decidedAt',
  'reason',
  'consumedAt',
]);

/** Stored approval before the `expired` state is derived from the clock. */
export interface WorkbenchDownloadApprovalRecord {
  readonly approvalId: string;
  readonly kind: WorkbenchDownloadApprovalKind;
  /** Digest of the download kind and its canonical query. */
  readonly fingerprint: string;
  /** Human-readable description of the download for approval lists. */
  readonly subject: string;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly state: WorkbenchDownloadApprovalPersistedState;
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly reason: string | null;
  readonly consumedAt: number | null;
}

/** Projected approval returned by the store and the routes. */
export interface WorkbenchDownloadApproval extends Omit<WorkbenchDownloadApprovalRecord, 'state'> {
  readonly state: WorkbenchDownloadApprovalState;
}

/** Validated decision body of an approve or reject route. */
export interface WorkbenchDownloadApprovalDecisionInput {
  readonly decision: WorkbenchDownloadApprovalDecision;
  readonly reason: string | null;
}

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPrintable(value: unknown, minLength: number, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= minLength &&
    value.length <= maxLength &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Whether `value` names one guarded download endpoint. */
export function isWorkbenchDownloadApprovalKind(
  value: unknown,
): value is WorkbenchDownloadApprovalKind {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_KINDS as readonly string[]).includes(value)
  );
}

/** Whether `value` is a well-formed download approval identifier. */
export function isWorkbenchDownloadApprovalId(value: unknown): value is string {
  return typeof value === 'string' && APPROVAL_ID_PATTERN.test(value);
}

/** Whether `value` is one projected approval state. */
export function isWorkbenchDownloadApprovalState(
  value: unknown,
): value is WorkbenchDownloadApprovalState {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_STATES as readonly string[]).includes(value)
  );
}

/** Whether `value` is one persisted approval state. */
export function isWorkbenchDownloadApprovalPersistedState(
  value: unknown,
): value is WorkbenchDownloadApprovalPersistedState {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_PERSISTED_STATES as readonly string[]).includes(value)
  );
}

/**
 * Canonical query pairs bound to an approval: names and values sorted so that
 * `?a=1&b=2` and `?b=2&a=1` fingerprint identically while any different value
 * produces a different fingerprint.
 */
export function canonicalWorkbenchDownloadQuery(
  query: string | URLSearchParams,
): readonly (readonly [string, string])[] {
  const params = typeof query === 'string' ? new URLSearchParams(query) : query;
  const entries: [string, string][] = [];
  for (const [name, value] of params) entries.push([name, value]);
  entries.sort((left, right) => {
    if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
    if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
    return 0;
  });
  return Object.freeze(
    entries.map((entry) => Object.freeze([entry[0], entry[1]]) as readonly [string, string]),
  );
}

/**
 * Fingerprint binding an approval to one download: the truncated SHA-256
 * digest of the kind and the canonical query pairs. Two requests with the same
 * kind and the same effective query share one fingerprint.
 */
export function workbenchDownloadApprovalFingerprint(
  kind: WorkbenchDownloadApprovalKind,
  query: string | URLSearchParams,
): string {
  if (!isWorkbenchDownloadApprovalKind(kind)) {
    throw new RangeError(`unknown download approval kind ${String(kind)}`);
  }
  const canonical = canonicalWorkbenchDownloadQuery(query);
  return createHash('sha256')
    .update(JSON.stringify([kind, canonical]))
    .digest('hex')
    .slice(0, WORKBENCH_DOWNLOAD_APPROVAL_FINGERPRINT_LENGTH);
}

/**
 * Printable subject shown in approval lists: the kind followed by the
 * canonical query pairs, with non-printable characters replaced by `?` and
 * over-long subjects truncated with a trailing `...`.
 */
export function workbenchDownloadApprovalSubject(
  kind: WorkbenchDownloadApprovalKind,
  query: string | URLSearchParams,
): string {
  const canonical = canonicalWorkbenchDownloadQuery(query);
  const label =
    canonical.length === 0
      ? kind
      : `${kind} ${canonical.map(([name, value]) => `${name}=${value}`).join(' ')}`;
  const printable = label.replace(NON_PRINTABLE_PATTERN, '?');
  if (printable.length <= MAX_WORKBENCH_DOWNLOAD_APPROVAL_SUBJECT_LENGTH) return printable;
  return `${printable.slice(0, MAX_WORKBENCH_DOWNLOAD_APPROVAL_SUBJECT_LENGTH - 3)}...`;
}

/**
 * Validate the untrusted body of an approve or reject request. `expected`
 * names the decision of the route so that a body asking for the other decision
 * is rejected as malformed. An absent or `null` reason becomes `null`.
 */
export function parseWorkbenchDownloadApprovalDecision(
  value: unknown,
  expected?: WorkbenchDownloadApprovalDecision,
): WorkbenchDownloadApprovalDecisionInput {
  if (!isRecord(value)) reject('download approval decision body must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!DECISION_INPUT_KEYS.has(key)) {
      reject(`download approval decision.${key} is not a supported field`);
    }
  }
  const decision = value['decision'];
  if (decision !== 'approve' && decision !== 'reject') {
    reject('download approval decision.decision must be approve or reject');
  }
  if (expected !== undefined && decision !== expected) {
    reject(`download approval decision.decision must be ${expected} for this route`);
  }
  const rawReason = value['reason'];
  let reason: string | null = null;
  if (rawReason !== undefined && rawReason !== null) {
    if (!isPrintable(rawReason, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH)) {
      reject(
        `download approval decision.reason must be 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH} printable characters`,
      );
    }
    reason = rawReason;
  }
  return Object.freeze({ decision, reason });
}

/**
 * Validate one untrusted persisted approval. Beyond field shapes the record
 * must agree with its own state: a pending approval has no decision, an
 * approved or rejected approval has a decision inside its lifetime, and a
 * consumed approval was redeemed after it was approved and before it expired.
 */
export function parseWorkbenchDownloadApprovalRecord(
  value: unknown,
  path: string = 'approval',
): WorkbenchDownloadApprovalRecord {
  if (!isRecord(value)) reject(`${path} must be a JSON object`);
  for (const key of Object.keys(value)) {
    if (!RECORD_KEYS.has(key)) reject(`${path}.${key} is not a supported field`);
  }
  const approvalId = value['approvalId'];
  if (!isWorkbenchDownloadApprovalId(approvalId)) {
    reject(`${path}.approvalId must be a download approval identifier`);
  }
  const kind = value['kind'];
  if (!isWorkbenchDownloadApprovalKind(kind)) {
    reject(`${path}.kind must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_KINDS.join(', ')}`);
  }
  const fingerprint = value['fingerprint'];
  if (typeof fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(fingerprint)) {
    reject(`${path}.fingerprint must be ${WORKBENCH_DOWNLOAD_APPROVAL_FINGERPRINT_LENGTH} lowercase hexadecimal characters`);
  }
  const subject = value['subject'];
  if (!isPrintable(subject, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_SUBJECT_LENGTH)) {
    reject(
      `${path}.subject must be 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_SUBJECT_LENGTH} printable characters`,
    );
  }
  const requestedBy = value['requestedBy'];
  if (!isPrintable(requestedBy, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH)) {
    reject(
      `${path}.requestedBy must be 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH} printable characters`,
    );
  }
  const requestedAt = value['requestedAt'];
  if (!isTimestamp(requestedAt)) {
    reject(`${path}.requestedAt must be a non-negative safe integer`);
  }
  const expiresAt = value['expiresAt'];
  if (!isTimestamp(expiresAt) || expiresAt <= requestedAt) {
    reject(`${path}.expiresAt must be a safe integer after requestedAt`);
  }
  const state = value['state'];
  if (!isWorkbenchDownloadApprovalPersistedState(state)) {
    reject(
      `${path}.state must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_PERSISTED_STATES.join(', ')}`,
    );
  }
  const decidedBy = value['decidedBy'];
  if (decidedBy !== null && !isPrintable(decidedBy, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH)) {
    reject(
      `${path}.decidedBy must be null or 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH} printable characters`,
    );
  }
  const decidedAt = value['decidedAt'];
  if (decidedAt !== null && !isTimestamp(decidedAt)) {
    reject(`${path}.decidedAt must be null or a non-negative safe integer`);
  }
  const reason = value['reason'];
  if (reason !== null && !isPrintable(reason, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH)) {
    reject(
      `${path}.reason must be null or 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH} printable characters`,
    );
  }
  const consumedAt = value['consumedAt'];
  if (consumedAt !== null && !isTimestamp(consumedAt)) {
    reject(`${path}.consumedAt must be null or a non-negative safe integer`);
  }
  if (state === 'pending') {
    if (decidedBy !== null || decidedAt !== null || reason !== null || consumedAt !== null) {
      reject(`${path} must not record a decision while pending`);
    }
  } else {
    if (decidedBy === null || decidedAt === null) {
      reject(`${path} must record the decider and decision time when ${state}`);
    }
    if (decidedAt < requestedAt || decidedAt >= expiresAt) {
      reject(`${path}.decidedAt must fall inside the approval lifetime`);
    }
    if (consumedAt !== null && consumedAt < decidedAt) {
      reject(`${path}.consumedAt must not precede decidedAt`);
    }
    if (consumedAt !== null && consumedAt >= expiresAt) {
      reject(`${path}.consumedAt must precede expiresAt`);
    }
    if (state === 'consumed' && consumedAt === null) {
      reject(`${path}.consumedAt is required when consumed`);
    }
    if (state !== 'consumed' && consumedAt !== null) {
      reject(`${path}.consumedAt must be null when ${state}`);
    }
  }
  return Object.freeze({
    approvalId,
    kind,
    fingerprint,
    subject,
    requestedBy,
    requestedAt,
    expiresAt,
    state,
    decidedBy,
    decidedAt,
    reason,
    consumedAt,
  });
}

/**
 * Validate a persisted approval table. The table may hold at most
 * {@link MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS} records with unique
 * identifiers.
 */
export function parseWorkbenchDownloadApprovalRecords(
  value: unknown,
): readonly WorkbenchDownloadApprovalRecord[] {
  if (!Array.isArray(value)) reject('approvals must be an array');
  if (value.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS) {
    reject(`at most ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS} approvals are supported`);
  }
  const seen = new Set<string>();
  const records: WorkbenchDownloadApprovalRecord[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const record = parseWorkbenchDownloadApprovalRecord(value[index], `approvals[${index}]`);
    if (seen.has(record.approvalId)) {
      reject(`approvals[${index}].approvalId duplicates an earlier approval`);
    }
    seen.add(record.approvalId);
    records.push(record);
  }
  return Object.freeze(records);
}

/**
 * Project the state of an approval at `now`: a pending or approved approval
 * past its expiry is `expired`, every other state is permanent.
 */
export function resolveWorkbenchDownloadApprovalState(
  record: Pick<WorkbenchDownloadApprovalRecord, 'state' | 'expiresAt'>,
  now: number,
): WorkbenchDownloadApprovalState {
  if (
    (record.state === 'pending' || record.state === 'approved') &&
    now >= record.expiresAt
  ) {
    return 'expired';
  }
  return record.state;
}

/** Project one stored approval at `now`. */
export function formatWorkbenchDownloadApproval(
  record: WorkbenchDownloadApprovalRecord,
  now: number,
): WorkbenchDownloadApproval {
  return Object.freeze({ ...record, state: resolveWorkbenchDownloadApprovalState(record, now) });
}
