/**
 * Workbench download approval decision ledger.
 *
 * Every download approval record implies a small deterministic event history:
 * one `requested` event when the approval was opened, one `approved` or
 * `rejected` event for each distinct decision it collected and one `withdrawn`
 * event when its requester withdrew it while pending. This module
 * derives that chronological ledger from the retained approval records,
 * validates closed ledger queries, pages matching events newest first with an
 * exclusive sequence cursor and renders the portable schema 1 export document
 * that the approval-gated download route attaches. Everything in this module
 * is pure: the gateway parses, filters and renders, the store owns the
 * approval records and no evaluation or transport logic lives here.
 */
import { NovaError } from './errors.ts';
import {
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH,
  WORKBENCH_DOWNLOAD_APPROVAL_KINDS,
  isWorkbenchDownloadApprovalId,
  isWorkbenchDownloadApprovalKind,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalKind,
} from './download-approvals.ts';

/** Approval lifecycle events recorded in the decision ledger. */
export const WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_ACTIONS = Object.freeze([
  'requested',
  'approved',
  'rejected',
  'withdrawn',
] as const);

/** One recognised decision ledger action. */
export type WorkbenchDownloadApprovalLedgerAction =
  (typeof WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_ACTIONS)[number];

/** Schema version written to exported decision ledger documents. */
export const WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_SCHEMA = 1;

/** Prefix of the attachment filename offered for an exported ledger. */
export const WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_PREFIX = 'download-approval-decisions-';

/** Content type of an exported decision ledger document. */
export const WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_CONTENT_TYPE =
  'application/json; charset=utf-8';

/** Default number of ledger events returned by a listing without `limit`. */
export const DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_LIMIT = 50;

/** Largest accepted ledger listing page size. */
export const MAX_WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_LIMIT = 200;

/** Largest representable export timestamp. */
const MAX_LEDGER_EXPORT_TIMESTAMP_MS = 8_640_000_000_000_000;

const LEDGER_QUERY_KEYS: ReadonlySet<string> = new Set([
  'action',
  'actor',
  'kind',
  'approvalId',
  'limit',
  'before',
]);
const LEDGER_EXPORT_FILTER_KEYS: ReadonlySet<string> = new Set([
  'action',
  'actor',
  'kind',
  'approvalId',
]);
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const POSITIVE_INTEGER_PATTERN = /^[0-9]+$/;

/** One derived approval lifecycle event. */
export interface WorkbenchDownloadApprovalLedgerEntry {
  /** Position in the chronological ledger, starting at 1. */
  readonly sequence: number;
  /** Epoch milliseconds at which the event happened. */
  readonly at: number;
  readonly action: WorkbenchDownloadApprovalLedgerAction;
  /** Requester of the approval or actor of the recorded decision. */
  readonly actor: string;
  readonly approvalId: string;
  readonly kind: WorkbenchDownloadApprovalKind;
  readonly subject: string;
  /** Recorded decision reason, or `null` for requests and reasonless decisions. */
  readonly reason: string | null;
  /** Number of distinct approvals the approval needed. */
  readonly requiredApprovals: number;
}

/** Validated ledger filters shared by listings and exports. */
export interface WorkbenchDownloadApprovalLedgerFilters {
  readonly action: WorkbenchDownloadApprovalLedgerAction | null;
  readonly actor: string | null;
  readonly kind: WorkbenchDownloadApprovalKind | null;
  readonly approvalId: string | null;
}

/** One validated ledger listing query. */
export interface WorkbenchDownloadApprovalLedgerQuery
  extends WorkbenchDownloadApprovalLedgerFilters {
  /** Maximum number of events returned on this page. */
  readonly limit: number;
  /** Exclusive sequence cursor: only events with a smaller sequence match. */
  readonly before: number | null;
}

/** Raw untrusted ledger query values. */
export interface WorkbenchDownloadApprovalLedgerQueryInput {
  readonly action?: string | null;
  readonly actor?: string | null;
  readonly kind?: string | null;
  readonly approvalId?: string | null;
  readonly limit?: string | number | null;
  readonly before?: string | number | null;
}

/** One newest-first page of matching ledger events. */
export interface WorkbenchDownloadApprovalLedgerPage {
  readonly entries: readonly WorkbenchDownloadApprovalLedgerEntry[];
  /** Matching events before the cursor and page window are applied. */
  readonly total: number;
  /** Sequence cursor for the next older page, or `null` on the last page. */
  readonly nextBefore: number | null;
}

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPrintableActor(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

/** Whether `value` is one of the recorded decision ledger actions. */
export function isWorkbenchDownloadApprovalLedgerAction(
  value: unknown,
): value is WorkbenchDownloadApprovalLedgerAction {
  return (
    typeof value === 'string' &&
    (WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_ACTIONS as readonly string[]).includes(value)
  );
}

interface RawLedgerEvent {
  readonly at: number;
  readonly action: WorkbenchDownloadApprovalLedgerAction;
  readonly actor: string;
  readonly approvalId: string;
  readonly kind: WorkbenchDownloadApprovalKind;
  readonly subject: string;
  readonly reason: string | null;
  readonly requiredApprovals: number;
  /** Event kind rank: requests (0), decisions (1) and withdrawals (2) order at the same millisecond. */
  readonly rank: number;
  /** Position inside one approval record, preserving decision recording order. */
  readonly ordinal: number;
}
function compareLedgerEvents(left: RawLedgerEvent, right: RawLedgerEvent): number {
  if (left.at !== right.at) return left.at - right.at;
  if (left.approvalId !== right.approvalId) {
    return left.approvalId < right.approvalId ? -1 : 1;
  }
  if (left.rank !== right.rank) return left.rank - right.rank;
  return left.ordinal - right.ordinal;
}

/**
 * Derive the chronological decision ledger from retained approval records.
 * Every record contributes one `requested` event, one `approved` or
 * `rejected` event per recorded decision and, when its requester withdrew it,
 * one trailing `withdrawn` event. Events are ordered by timestamp, then by
 * approval identifier, then with requests before decisions and decisions
 * before withdrawals recorded at the same millisecond, and decisions keep
 * their recording order; sequences number the ordered events from 1. The
 * derivation is deterministic: shuffling the input records yields the same
 * ledger.
 */
export function buildWorkbenchDownloadApprovalLedger(
  approvals: readonly WorkbenchDownloadApproval[],
): readonly WorkbenchDownloadApprovalLedgerEntry[] {
  const events: RawLedgerEvent[] = [];
  for (const approval of approvals) {
    events.push({
      at: approval.requestedAt,
      action: 'requested',
      actor: approval.requestedBy,
      approvalId: approval.approvalId,
      kind: approval.kind,
      subject: approval.subject,
      reason: null,
      requiredApprovals: approval.requiredApprovals,
      rank: 0,
      ordinal: 0,
    });
    approval.decisions.forEach((decision, index) => {
      events.push({
        at: decision.at,
        action: decision.decision === 'approve' ? 'approved' : 'rejected',
        actor: decision.actor,
        approvalId: approval.approvalId,
        kind: approval.kind,
        subject: approval.subject,
        reason: decision.reason,
        requiredApprovals: approval.requiredApprovals,
        rank: 1,
        ordinal: index + 1,
      });
    });
    if (approval.state === 'withdrawn') {
      events.push({
        at: approval.decidedAt!,
        action: 'withdrawn',
        actor: approval.decidedBy!,
        approvalId: approval.approvalId,
        kind: approval.kind,
        subject: approval.subject,
        reason: approval.reason,
        requiredApprovals: approval.requiredApprovals,
        rank: 2,
        ordinal: 0,
      });
    }
  }
  events.sort(compareLedgerEvents);
  return Object.freeze(
    events.map((event, index) =>
      Object.freeze({
        sequence: index + 1,
        at: event.at,
        action: event.action,
        actor: event.actor,
        approvalId: event.approvalId,
        kind: event.kind,
        subject: event.subject,
        reason: event.reason,
        requiredApprovals: event.requiredApprovals,
      }),
    ),
  );
}

function parseLedgerInteger(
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

function readLedgerFilters(
  value: WorkbenchDownloadApprovalLedgerQueryInput,
): WorkbenchDownloadApprovalLedgerFilters {
  let action: WorkbenchDownloadApprovalLedgerAction | null = null;
  const rawAction = value.action;
  if (rawAction !== undefined && rawAction !== null) {
    if (!isWorkbenchDownloadApprovalLedgerAction(rawAction)) {
      reject(
        `query.action must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_ACTIONS.join(', ')}`,
      );
    }
    action = rawAction;
  }
  let actor: string | null = null;
  const rawActor = value.actor;
  if (rawActor !== undefined && rawActor !== null) {
    if (!isPrintableActor(rawActor)) {
      reject(
        `query.actor must be 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_ACTOR_LENGTH} printable characters`,
      );
    }
    actor = rawActor;
  }
  let kind: WorkbenchDownloadApprovalKind | null = null;
  const rawKind = value.kind;
  if (rawKind !== undefined && rawKind !== null) {
    if (!isWorkbenchDownloadApprovalKind(rawKind)) {
      reject(`query.kind must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_KINDS.join(', ')}`);
    }
    kind = rawKind;
  }
  let approvalId: string | null = null;
  const rawApprovalId = value.approvalId;
  if (rawApprovalId !== undefined && rawApprovalId !== null) {
    if (!isWorkbenchDownloadApprovalId(rawApprovalId)) {
      reject('query.approvalId must be a download approval identifier');
    }
    approvalId = rawApprovalId;
  }
  return Object.freeze({ action, actor, kind, approvalId });
}

function requireQueryRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) reject('query must be a JSON object');
  return value;
}

function requireLedgerKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) reject(`query.${key} is not a supported filter`);
  }
}

/**
 * Validate the filters of one ledger export. Unknown query keys and malformed
 * values are rejected with 422 `E_VIEW_BAD_INPUT`; absent filters match every
 * event.
 */
export function parseWorkbenchDownloadApprovalLedgerFilters(
  value: WorkbenchDownloadApprovalLedgerQueryInput,
): WorkbenchDownloadApprovalLedgerFilters {
  requireLedgerKeys(requireQueryRecord(value), LEDGER_EXPORT_FILTER_KEYS);
  return readLedgerFilters(value);
}

/**
 * Validate raw ledger listing query values. Absent values resolve to the
 * defaults documented on {@link WorkbenchDownloadApprovalLedgerQuery};
 * malformed filters, non-integer or out-of-range window values and unknown
 * query keys are rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDownloadApprovalLedgerQuery(
  value: WorkbenchDownloadApprovalLedgerQueryInput,
): WorkbenchDownloadApprovalLedgerQuery {
  requireLedgerKeys(requireQueryRecord(value), LEDGER_QUERY_KEYS);
  const filters = readLedgerFilters(value);
  const limit = parseLedgerInteger(
    value.limit,
    'query.limit',
    1,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_LIMIT,
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_LIMIT,
  );
  const rawBefore = value.before;
  const before =
    rawBefore === undefined || rawBefore === null
      ? null
      : parseLedgerInteger(rawBefore, 'query.before', 1, Number.MAX_SAFE_INTEGER, 0);
  return Object.freeze({ ...filters, limit, before });
}

function matchesLedgerFilters(
  entry: WorkbenchDownloadApprovalLedgerEntry,
  filters: WorkbenchDownloadApprovalLedgerFilters,
): boolean {
  return (
    (filters.action === null || entry.action === filters.action) &&
    (filters.actor === null || entry.actor === filters.actor) &&
    (filters.kind === null || entry.kind === filters.kind) &&
    (filters.approvalId === null || entry.approvalId === filters.approvalId)
  );
}

/**
 * Select every ledger event matching the filters, newest first. The export
 * route uses this selector so a filtered export mirrors the filtered listing
 * without being capped by a page size.
 */
export function selectWorkbenchDownloadApprovalLedger(
  entries: readonly WorkbenchDownloadApprovalLedgerEntry[],
  filters: WorkbenchDownloadApprovalLedgerFilters,
): readonly WorkbenchDownloadApprovalLedgerEntry[] {
  const matching = entries.filter((entry) => matchesLedgerFilters(entry, filters));
  matching.sort((left, right) => right.sequence - left.sequence);
  return Object.freeze(matching);
}

/**
 * Filter and page a decision ledger newest first. The sequence cursor
 * `before` is exclusive so a client can walk older pages without re-reading
 * newer events. `total` counts every event matching the filters before the
 * cursor and page window are applied, and `nextBefore` carries the sequence of
 * the oldest event on this page while older matching events remain.
 */
export function filterWorkbenchDownloadApprovalLedger(
  entries: readonly WorkbenchDownloadApprovalLedgerEntry[],
  query: WorkbenchDownloadApprovalLedgerQuery,
): WorkbenchDownloadApprovalLedgerPage {
  const selected = selectWorkbenchDownloadApprovalLedger(entries, query);
  const eligible =
    query.before === null ? selected : selected.filter((entry) => entry.sequence < query.before!);
  const page = eligible.slice(0, query.limit);
  const last = page[page.length - 1];
  let nextBefore: number | null = null;
  if (last !== undefined && page.length < eligible.length) nextBefore = last.sequence;
  return Object.freeze({
    entries: Object.freeze(page),
    total: selected.length,
    nextBefore,
  });
}

/**
 * Render the portable schema 1 decision ledger document. The document carries
 * the export timestamp and the matching events newest first; the rendering is
 * deterministic for a given timestamp and event list.
 */
export function buildWorkbenchDownloadApprovalLedgerExport(
  entries: readonly WorkbenchDownloadApprovalLedgerEntry[],
  exportedAt: number,
): string {
  if (
    !Number.isSafeInteger(exportedAt) ||
    exportedAt < 0 ||
    exportedAt > MAX_LEDGER_EXPORT_TIMESTAMP_MS
  ) {
    throw new RangeError('exportedAt must be a valid epoch millisecond timestamp');
  }
  return JSON.stringify({
    schema: WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_SCHEMA,
    exportedAt: new Date(exportedAt).toISOString(),
    count: entries.length,
    entries,
  });
}

/**
 * Derive the attachment filename for one ledger export timestamp:
 * `download-approval-decisions-<compact ISO timestamp>.json`. Colon and dot
 * characters are replaced with dashes so the name is portable across file
 * systems.
 */
export function workbenchDownloadApprovalLedgerExportFilename(exportedAt: number): string {
  if (
    !Number.isSafeInteger(exportedAt) ||
    exportedAt < 0 ||
    exportedAt > MAX_LEDGER_EXPORT_TIMESTAMP_MS
  ) {
    throw new RangeError('exportedAt must be a valid epoch millisecond timestamp');
  }
  const compact = new Date(exportedAt).toISOString().replace(/[:.]/g, '-');
  return `${WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_PREFIX}${compact}.json`;
}
