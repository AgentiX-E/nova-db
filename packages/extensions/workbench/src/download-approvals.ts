/**
 * Human-in-the-loop approvals for Workbench downloads.
 *
 * A Workbench deployment can require a second person to approve every file a
 * caller downloads: overview history exports, extension alarm activity exports
 * and transcript exports. Instead of the file the gateway answers `202` with
 * one pending approval whose fingerprint binds it to the exact download (its
 * kind and canonical query). An approval is decided once per distinct
 * approver, expires after a bounded lifetime, may be withdrawn by its
 * requester while still pending and is redeemed exactly once by the download
 * it was requested for. A node can require up to five distinct approvals
 * before a download is released, and each guarded download kind may carry its
 * own resolved policy overriding the node-wide lifetime, quorum, self-approval
 * rule and approver roles.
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
  'download-approval-export',
] as const);

/** One guarded download endpoint. */
export type WorkbenchDownloadApprovalKind = (typeof WORKBENCH_DOWNLOAD_APPROVAL_KINDS)[number];

/** Every projected approval state, including the derived `expired` state. */
export const WORKBENCH_DOWNLOAD_APPROVAL_STATES = Object.freeze([
  'pending',
  'approved',
  'rejected',
  'withdrawn',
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
  'withdrawn',
  'consumed',
] as const);

/** One state stored in the approval ledger. */
export type WorkbenchDownloadApprovalPersistedState =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_PERSISTED_STATES)[number];

/** Human decision recorded on a pending approval. */
export type WorkbenchDownloadApprovalDecision = 'approve' | 'reject';

/** One recorded approve or reject decision of a distinct approver. */
export interface WorkbenchDownloadApprovalDecisionEntry {
  readonly actor: string;
  readonly decision: WorkbenchDownloadApprovalDecision;
  readonly reason: string | null;
  /** Epoch milliseconds at which the approver recorded the decision. */
  readonly at: number;
}

/** Header carrying the approval identifier redeeming one download. */
export const WORKBENCH_DOWNLOAD_APPROVAL_HEADER = 'x-novadb-download-approval';

/** Default lifetime of a pending approval in milliseconds. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS = 600_000;

/** Smallest accepted approval lifetime in milliseconds. */
export const MIN_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS = 1_000;

/** Largest accepted approval lifetime in milliseconds. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS = 86_400_000;

/** Default number of distinct approvals required before a download is released. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_QUORUM = 1;

/** Largest accepted number of distinct approvals required. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_QUORUM = 5;

/** Largest number of per-kind approval policies one node accepts. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_POLICIES = 4;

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

/** Default page size of the approval listing. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_LIST_LIMIT = 50;

/** Largest accepted page size of the approval listing. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_LIST_LIMIT = 200;

const APPROVAL_ID_PATTERN = /^dlv-[0-9a-f]{16}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{24}$/;
const POSITIVE_INTEGER_PATTERN = /^[0-9]+$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const NON_PRINTABLE_PATTERN = /[^\u0020-\u007e]/g;
const DECISION_INPUT_KEYS: ReadonlySet<string> = new Set(['decision', 'reason']);
const WITHDRAWAL_INPUT_KEYS: ReadonlySet<string> = new Set(['reason']);
const DECISION_ENTRY_KEYS: ReadonlySet<string> = new Set(['actor', 'decision', 'reason', 'at']);
const RECORD_KEYS: ReadonlySet<string> = new Set([
  'approvalId',
  'kind',
  'fingerprint',
  'subject',
  'requestedBy',
  'requestedAt',
  'expiresAt',
  'requiredApprovals',
  'state',
  'decidedBy',
  'decidedAt',
  'reason',
  'decisions',
  'consumedAt',
]);
const LIST_QUERY_KEYS: ReadonlySet<string> = new Set([
  'state',
  'kind',
  'requestedBy',
  'limit',
  'offset',
]);
const NO_DECISIONS: readonly WorkbenchDownloadApprovalDecisionEntry[] = Object.freeze([]);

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
  /** Number of distinct approvals the approval needs before it is approved. */
  readonly requiredApprovals: number;
  readonly state: WorkbenchDownloadApprovalPersistedState;
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly reason: string | null;
  /** Distinct decisions in recording order, one per approver. */
  readonly decisions: readonly WorkbenchDownloadApprovalDecisionEntry[];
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

/** Validated body of a withdraw route; the reason is optional. */
export interface WorkbenchDownloadApprovalWithdrawalInput {
  readonly reason: string | null;
}

/** Resolved approval policy of one guarded download kind. */
export interface WorkbenchDownloadApprovalPolicy {
  readonly kind: WorkbenchDownloadApprovalKind;
  /** Approval lifetime in milliseconds (1000..86400000). */
  readonly ttlMs: number;
  /** Distinct approvals required before the download is released (1..5). */
  readonly requiredApprovals: number;
  /** Whether the requester may decide their own approval of this kind. */
  readonly allowSelfApproval: boolean;
  /** Roles permitted to decide approvals of this kind; empty permits any caller. */
  readonly approverRoles: readonly string[];
}

/** Validated filters and window of the approval listing. */
export interface WorkbenchDownloadApprovalListQuery {
  readonly state: WorkbenchDownloadApprovalState | null;
  readonly kind: WorkbenchDownloadApprovalKind | null;
  readonly requestedBy: string | null;
  readonly limit: number;
  readonly offset: number;
}

/** Raw untrusted listing query values. */
export interface WorkbenchDownloadApprovalListQueryInput {
  readonly state?: string | null;
  readonly kind?: string | null;
  readonly requestedBy?: string | null;
  readonly limit?: string | number | null;
  readonly offset?: string | number | null;
}

/** One newest-first page of matching approvals. */
export interface WorkbenchDownloadApprovalListPage {
  readonly approvals: readonly WorkbenchDownloadApproval[];
  /** Number of retained approvals matching the filters before paging. */
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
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

function isQuorum(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_WORKBENCH_DOWNLOAD_APPROVAL_QUORUM
  );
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

/**
 * Pick the resolved policy of `kind` from `policies`, or `null` when the kind
 * falls back to the node-wide approval settings.
 */
export function workbenchDownloadApprovalPolicyFor(
  policies: readonly WorkbenchDownloadApprovalPolicy[],
  kind: WorkbenchDownloadApprovalKind,
): WorkbenchDownloadApprovalPolicy | null {
  return policies.find((policy) => policy.kind === kind) ?? null;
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
 * Validate the untrusted body of a withdraw request. An absent body
 * (`undefined`) and an empty object both represent a reasonless withdrawal;
 * any other value must be a JSON object whose only supported field is an
 * optional printable `reason` of 1..{@link MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH}
 * characters. Unknown fields and malformed reasons are rejected with 422
 * `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDownloadApprovalWithdrawal(
  value: unknown,
): WorkbenchDownloadApprovalWithdrawalInput {
  if (value === undefined) return Object.freeze({ reason: null });
  if (!isRecord(value)) reject('download approval withdrawal body must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!WITHDRAWAL_INPUT_KEYS.has(key)) {
      reject(`download approval withdrawal.${key} is not a supported field`);
    }
  }
  const rawReason = value['reason'];
  let reason: string | null = null;
  if (rawReason !== undefined && rawReason !== null) {
    if (!isPrintable(rawReason, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH)) {
      reject(
        `download approval withdrawal.reason must be 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH} printable characters`,
      );
    }
    reason = rawReason;
  }
  return Object.freeze({ reason });
}

/**
 * Validate one untrusted persisted decision entry. Every entry names a
 * distinct approver, carries an `approve` or `reject` decision and an optional
 * reason, and is stamped inside the approval lifetime.
 */
function parseWorkbenchDownloadApprovalDecisionEntry(
  value: unknown,
  previousAt: number,
  requestedAt: number,
  expiresAt: number,
  path: string,
  seen: Set<string>,
): WorkbenchDownloadApprovalDecisionEntry {
  if (!isRecord(value)) reject(`${path} must be a JSON object`);
  for (const key of Object.keys(value)) {
    if (!DECISION_ENTRY_KEYS.has(key)) reject(`${path}.${key} is not a supported field`);
  }
  const actor = value['actor'];
  if (!isPrintable(actor, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH)) {
    reject(
      `${path}.actor must be 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH} printable characters`,
    );
  }
  const decision = value['decision'];
  if (decision !== 'approve' && decision !== 'reject') {
    reject(`${path}.decision must be approve or reject`);
  }
  const rawReason = value['reason'];
  if (
    rawReason !== null &&
    !isPrintable(rawReason, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH)
  ) {
    reject(
      `${path}.reason must be null or 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_REASON_LENGTH} printable characters`,
    );
  }
  const at = value['at'];
  if (!isTimestamp(at)) reject(`${path}.at must be a non-negative safe integer`);
  if (at < requestedAt || at >= expiresAt) {
    reject(`${path}.at must fall inside the approval lifetime`);
  }
  if (at < previousAt) {
    reject(`${path}.at must not precede the previous decision`);
  }
  if (seen.has(actor)) reject(`${path}.actor duplicates an earlier approver`);
  seen.add(actor);
  return Object.freeze({ actor, decision, reason: rawReason, at });
}

function parseWorkbenchDownloadApprovalDecisions(
  value: unknown,
  requiredApprovals: number,
  requestedAt: number,
  expiresAt: number,
  path: string,
): readonly WorkbenchDownloadApprovalDecisionEntry[] {
  if (!Array.isArray(value)) reject(`${path}.decisions must be an array`);
  if (value.length > requiredApprovals) {
    reject(`${path}.decisions must hold at most ${requiredApprovals} entries`);
  }
  const seen = new Set<string>();
  const decisions: WorkbenchDownloadApprovalDecisionEntry[] = [];
  let previousAt = requestedAt;
  for (let index = 0; index < value.length; index += 1) {
    const entry = parseWorkbenchDownloadApprovalDecisionEntry(
      value[index],
      previousAt,
      requestedAt,
      expiresAt,
      `${path}.decisions[${index}]`,
      seen,
    );
    previousAt = entry.at;
    decisions.push(entry);
  }
  return Object.freeze(decisions);
}

/**
 * Validate one untrusted persisted approval. Beyond field shapes the record
 * must agree with its request and its own state: a pending approval collects
 * fewer than `requiredApprovals` approvals and no rejection, an approved
 * approval collected exactly the required number of approvals, a rejected
 * approval ends with one rejection, and the final decision (`decidedBy`,
 * `decidedAt`, `reason`) mirrors the last recorded decision. A consumed
 * approval was redeemed after it was approved and before it expired. Schema 1
 * records that predate quorums omit `requiredApprovals` and `decisions`; they
 * load as one-approver records whose single decision is derived from the final
 * decision fields.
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
  const rawRequired = value['requiredApprovals'];
  const rawDecisions = value['decisions'];
  if ((rawRequired === undefined) !== (rawDecisions === undefined)) {
    reject(`${path} must carry both requiredApprovals and decisions or neither`);
  }
  let requiredApprovals: number;
  let decisions: readonly WorkbenchDownloadApprovalDecisionEntry[];
  if (rawRequired === undefined) {
    if (state === 'withdrawn') {
      reject(`${path} must carry requiredApprovals and decisions when withdrawn`);
    }
    requiredApprovals = 1;
    if (state === 'pending') {
      decisions = NO_DECISIONS;
    } else if (decidedBy === null || decidedAt === null) {
      reject(`${path} must record the decider and decision time when ${state}`);
    } else {
      decisions = Object.freeze([
        Object.freeze({
          actor: decidedBy,
          decision: state === 'rejected' ? 'reject' : 'approve',
          reason,
          at: decidedAt,
        }),
      ]);
    }
  } else {
    if (!isQuorum(rawRequired)) {
      reject(
        `${path}.requiredApprovals must be an integer between 1 and ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_QUORUM}`,
      );
    }
    requiredApprovals = rawRequired;
    decisions = parseWorkbenchDownloadApprovalDecisions(
      rawDecisions,
      requiredApprovals,
      requestedAt,
      expiresAt,
      path,
    );
  }
  if (state === 'pending') {
    if (decidedBy !== null || decidedAt !== null || reason !== null || consumedAt !== null) {
      reject(`${path} must not record a decision while pending`);
    }
    if (decisions.some((entry) => entry.decision === 'reject')) {
      reject(`${path}.decisions must not contain a rejection while pending`);
    }
    if (decisions.length >= requiredApprovals) {
      reject(`${path}.decisions reached ${requiredApprovals} approvals while pending`);
    }
  } else if (state === 'withdrawn') {
    if (decidedBy === null || decidedAt === null) {
      reject(`${path} must record the withdrawer and withdrawal time when withdrawn`);
    }
    if (decidedBy !== requestedBy) {
      reject(`${path}.decidedBy must name the requester when withdrawn`);
    }
    if (decidedAt < requestedAt || decidedAt >= expiresAt) {
      reject(`${path}.decidedAt must fall inside the approval lifetime`);
    }
    const lastDecision = decisions[decisions.length - 1];
    if (lastDecision !== undefined && decidedAt < lastDecision.at) {
      reject(`${path}.decidedAt must not precede the last decision`);
    }
    if (decisions.some((entry) => entry.decision === 'reject')) {
      reject(`${path}.decisions must not contain a rejection when withdrawn`);
    }
    if (decisions.length >= requiredApprovals) {
      reject(`${path}.decisions reached ${requiredApprovals} approvals while withdrawn`);
    }
    if (consumedAt !== null) {
      reject(`${path}.consumedAt must be null when withdrawn`);
    }
  } else {
    if (decidedBy === null || decidedAt === null) {
      reject(`${path} must record the decider and decision time when ${state}`);
    }
    if (decidedAt < requestedAt || decidedAt >= expiresAt) {
      reject(`${path}.decidedAt must fall inside the approval lifetime`);
    }
    if (decisions.length === 0) {
      reject(`${path}.decisions must record at least one decision when ${state}`);
    }
    const last = decisions[decisions.length - 1]!;
    if (state === 'rejected') {
      if (last.decision !== 'reject') {
        reject(`${path}.decisions must end with a rejection when rejected`);
      }
      if (decisions.slice(0, -1).some((entry) => entry.decision === 'reject')) {
        reject(`${path}.decisions must not record decisions after a rejection`);
      }
    } else {
      if (last.decision !== 'approve' || decisions.some((entry) => entry.decision === 'reject')) {
        reject(`${path}.decisions must record only approvals when ${state}`);
      }
      if (decisions.length !== requiredApprovals) {
        reject(`${path}.decisions must record ${requiredApprovals} approvals when ${state}`);
      }
    }
    if (decidedBy !== last.actor) reject(`${path}.decidedBy must match the last decision`);
    if (decidedAt !== last.at) reject(`${path}.decidedAt must match the last decision`);
    if (reason !== last.reason) reject(`${path}.reason must match the last decision`);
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
    requiredApprovals,
    state,
    decidedBy,
    decidedAt,
    reason,
    decisions,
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
 * Validate raw approval listing query values. Absent values resolve to the
 * defaults documented on {@link WorkbenchDownloadApprovalListQuery};
 * malformed filters, non-integer or out-of-range window values and unknown
 * query keys are rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDownloadApprovalListQuery(
  input: WorkbenchDownloadApprovalListQueryInput,
): WorkbenchDownloadApprovalListQuery {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    reject('query must be a JSON object');
  }
  for (const key of Object.keys(input)) {
    if (!LIST_QUERY_KEYS.has(key)) reject(`query.${key} is not a supported filter`);
  }
  const rawState = input.state;
  let state: WorkbenchDownloadApprovalState | null = null;
  if (rawState !== undefined && rawState !== null) {
    if (!isWorkbenchDownloadApprovalState(rawState)) {
      reject(`query.state must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_STATES.join(', ')}`);
    }
    state = rawState;
  }
  const rawKind = input.kind;
  let kind: WorkbenchDownloadApprovalKind | null = null;
  if (rawKind !== undefined && rawKind !== null) {
    if (!isWorkbenchDownloadApprovalKind(rawKind)) {
      reject(`query.kind must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_KINDS.join(', ')}`);
    }
    kind = rawKind;
  }
  const rawRequestedBy = input.requestedBy;
  let requestedBy: string | null = null;
  if (rawRequestedBy !== undefined && rawRequestedBy !== null) {
    if (!isPrintable(rawRequestedBy, 1, MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH)) {
      reject(
        `query.requestedBy must be 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH} printable characters`,
      );
    }
    requestedBy = rawRequestedBy;
  }
  const limit = parseListInteger(
    input.limit,
    'query.limit',
    1,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_LIST_LIMIT,
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_LIST_LIMIT,
  );
  const offset = parseListInteger(
    input.offset,
    'query.offset',
    0,
    Number.MAX_SAFE_INTEGER,
    0,
  );
  return Object.freeze({ state, kind, requestedBy, limit, offset });
}

/**
 * Filter a newest-first listing by exact projected state, kind and requester
 * and return the requested window. `total` counts every retained approval
 * matching the filters before the window is applied.
 */
export function filterWorkbenchDownloadApprovals(
  approvals: readonly WorkbenchDownloadApproval[],
  query: WorkbenchDownloadApprovalListQuery,
): WorkbenchDownloadApprovalListPage {
  const matching = approvals.filter(
    (entry) =>
      (query.state === null || entry.state === query.state) &&
      (query.kind === null || entry.kind === query.kind) &&
      (query.requestedBy === null || entry.requestedBy === query.requestedBy),
  );
  const page = matching.slice(query.offset, query.offset + query.limit);
  return Object.freeze({
    approvals: Object.freeze(page),
    total: matching.length,
    limit: query.limit,
    offset: query.offset,
  });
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
