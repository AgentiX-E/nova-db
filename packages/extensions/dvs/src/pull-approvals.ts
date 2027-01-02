import { createHash } from 'node:crypto';
import { canonicalJson } from './connector-audit.ts';
import { NovaError } from './errors.ts';

/** Every projected DVS pull approval state. */
export const DVS_PULL_APPROVAL_STATES = [
  'pending',
  'approved',
  'rejected',
  'withdrawn',
  'consumed',
  'expired',
] as const;
export type DvsPullApprovalState = (typeof DVS_PULL_APPROVAL_STATES)[number];

/** Every recorded lifecycle step of a DVS pull approval. */
export const DVS_PULL_APPROVAL_EVENTS = [
  'requested',
  'approved',
  'rejected',
  'withdrawn',
  'consumed',
  'expired',
] as const;
export type DvsPullApprovalEvent = (typeof DVS_PULL_APPROVAL_EVENTS)[number];

/** Header carrying the approval identifier that releases one pull. */
export const DVS_PULL_APPROVAL_HEADER = 'x-novadb-dvs-pull-approval';
export const DVS_PULL_APPROVAL_ID_PATTERN = /^dvspull-[1-9][0-9]{0,9}$/;

export const DEFAULT_DVS_PULL_APPROVAL_TTL_MS = 600_000;
export const MIN_DVS_PULL_APPROVAL_TTL_MS = 1_000;
export const MAX_DVS_PULL_APPROVAL_TTL_MS = 86_400_000;
export const DEFAULT_DVS_PULL_APPROVAL_QUORUM = 1;
export const MIN_DVS_PULL_APPROVAL_QUORUM = 1;
export const MAX_DVS_PULL_APPROVAL_QUORUM = 5;
export const MAX_DVS_PULL_APPROVERS = 64;
export const MAX_DVS_PULL_APPROVER_LENGTH = 128;
export const MAX_DVS_PULL_APPROVAL_ACTOR = 256;
export const MAX_DVS_PULL_APPROVAL_REASON = 512;
export const MAX_DVS_PULL_APPROVALS = 128;
export const MAX_DVS_PULL_APPROVAL_HISTORY = 8;
export const DEFAULT_DVS_PULL_APPROVAL_LIST_LIMIT = 50;
export const MAX_DVS_PULL_APPROVAL_LIST_LIMIT = 200;
export const MAX_DVS_PULL_APPROVAL_AUDIT = 512;
export const DEFAULT_DVS_PULL_APPROVAL_AUDIT_LIMIT = 100;
export const MAX_DVS_PULL_APPROVAL_AUDIT_LIMIT = 200;
export const DVS_PULL_APPROVAL_AUDIT_GENESIS = '0'.repeat(64);
export const DVS_PULL_APPROVAL_AUDIT_FORMATS = ['json', 'jsonl'] as const;
export type DvsPullApprovalAuditFormat = (typeof DVS_PULL_APPROVAL_AUDIT_FORMATS)[number];
export const DVS_PULL_APPROVAL_SNAPSHOT_SCHEMA = 1;

/** One recorded lifecycle step, kept on the record for presentation. */
export interface DvsPullApprovalHistoryEntry {
  readonly event: DvsPullApprovalEvent;
  readonly at: number;
  readonly actor: string | null;
  readonly reason: string | null;
}

/** One distinct principal's grant towards a pull approval quorum. */
export interface DvsPullApprovalGrant {
  readonly actor: string;
  readonly at: number;
  readonly reason: string | null;
}

/** Persisted and publicly projected approval record. */
export interface DvsPullApproval {
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly table: string;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly quorum: number;
  /** Per-approval approver allowlist override; null inherits the ledger allowlist. */
  readonly approvers: readonly string[] | null;
  readonly reason: string | null;
  readonly decisionReason: string | null;
  readonly state: DvsPullApprovalState;
  readonly approvals: readonly DvsPullApprovalGrant[];
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly consumedAt: number | null;
  readonly history: readonly DvsPullApprovalHistoryEntry[];
}

/** Chain link identifying the newest audit entry, including trimmed entries. */
export interface DvsPullApprovalAuditAnchor {
  readonly seq: number;
  readonly hash: string;
}

/** One hash-chained pull approval lifecycle event. */
export interface DvsPullApprovalAuditEntry {
  readonly seq: number;
  readonly at: number;
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly table: string;
  readonly event: DvsPullApprovalEvent;
  readonly state: DvsPullApprovalState;
  readonly actor: string | null;
  readonly reason: string | null;
  readonly prev: string;
  readonly hash: string;
}

/** Persisted audit chain with the anchor of its trimmed prefix. */
export interface DvsPullApprovalAuditLog {
  readonly anchor: DvsPullApprovalAuditAnchor | null;
  readonly entries: readonly DvsPullApprovalAuditEntry[];
  /** False when a stored snapshot carried no usable audit log. */
  readonly intact: boolean;
}

/** Closed query for the audit trail listing route. */
export interface DvsPullApprovalAuditQuery {
  readonly approvalId?: string;
  readonly event?: DvsPullApprovalEvent;
  readonly connectorId?: string;
  readonly after?: number;
  readonly limit?: number;
}

/** One page of pull approval audit entries. */
export interface DvsPullApprovalAuditPage {
  readonly entries: readonly DvsPullApprovalAuditEntry[];
  readonly nextAfter: number | null;
  readonly matched: number;
  readonly head: DvsPullApprovalAuditAnchor | null;
  readonly anchor: DvsPullApprovalAuditAnchor | null;
  readonly intact: boolean;
}

/** Result of recomputing one audit chain segment from its optional anchor. */
export interface DvsPullApprovalAuditVerification {
  readonly valid: boolean;
  readonly checked: number;
  readonly head: DvsPullApprovalAuditAnchor | null;
  readonly anchor: DvsPullApprovalAuditAnchor | null;
  readonly brokenAt: number | null;
  readonly reason: string | null;
}

/** Validated filters and window of the pull approval listing. */
export interface DvsPullApprovalQuery {
  readonly state?: DvsPullApprovalState;
  readonly connectorId?: string;
  readonly table?: string;
  readonly limit?: number;
  readonly offset?: number;
}

/** One newest-first page of pull approvals. */
export interface DvsPullApprovalPage {
  readonly approvals: readonly DvsPullApproval[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

/** Input to open a new pull approval. */
export interface DvsPullApprovalCreateInput {
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly table: string;
  readonly requestedBy: string;
  readonly reason?: string | null;
  /** Per-approval quorum override (1..5); defaults to the ledger quorum. */
  readonly quorum?: number;
  /** Per-approval approver allowlist override; omitted inherits the ledger allowlist. */
  readonly approvers?: readonly string[];
  /** Per-approval lifetime override in milliseconds; defaults to the ledger TTL. */
  readonly ttlMs?: number;
}

/** Persisted DVS pull approval ledger snapshot. */
export interface DvsPullApprovalSnapshot {
  readonly schema: typeof DVS_PULL_APPROVAL_SNAPSHOT_SCHEMA;
  readonly nextSeq: number;
  readonly approvals: readonly DvsPullApproval[];
  readonly audit: DvsPullApprovalAuditLog;
}

export interface DvsPullApprovalLedger {
  request(input: DvsPullApprovalCreateInput): DvsPullApproval;
  list(query?: DvsPullApprovalQuery): DvsPullApprovalPage;
  get(approvalId: string): DvsPullApproval | null;
  approve(approvalId: string, actor: string, reason?: string | null): DvsPullApproval;
  reject(approvalId: string, actor: string, reason?: string | null): DvsPullApproval;
  withdraw(approvalId: string, actor: string, reason?: string | null): DvsPullApproval;
  authorize(
    approvalId: string,
    connectorId: string,
    table: string,
    actor: string,
  ): DvsPullApproval;
  audit(query?: DvsPullApprovalAuditQuery): DvsPullApprovalAuditPage;
  verifyAudit(): DvsPullApprovalAuditVerification;
  snapshot(): DvsPullApprovalSnapshot;
}

export interface CreateDvsPullApprovalsOptions {
  /** Clock used to stamp requests, decisions and expiry; defaults to the wall clock. */
  readonly now?: () => number;
  /** Default approval lifetime in milliseconds (1000..86400000). */
  readonly ttlMs?: number;
  /** Default distinct approvals required before a pull is released (1..5). */
  readonly quorum?: number;
  /** Default approver allowlist; empty or omitted accepts every principal. */
  readonly approvers?: readonly string[];
  /** Stored snapshot restored before any approval is requested. */
  readonly snapshot?: unknown;
  /** Called with the full snapshot after every accepted transition. */
  readonly onChange?: (snapshot: DvsPullApprovalSnapshot) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isActorToken(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function isReasonValue(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_DVS_PULL_APPROVAL_REASON);
}

function isState(value: unknown): value is DvsPullApprovalState {
  return typeof value === 'string' && (DVS_PULL_APPROVAL_STATES as readonly string[]).includes(value);
}

function isEvent(value: unknown): value is DvsPullApprovalEvent {
  return typeof value === 'string' && (DVS_PULL_APPROVAL_EVENTS as readonly string[]).includes(value);
}

function isApprovalId(value: unknown): value is string {
  return typeof value === 'string' && DVS_PULL_APPROVAL_ID_PATTERN.test(value);
}

function badApproval(detail: string, field: string): NovaError {
  return new NovaError('E_DVS_BAD_APPROVAL', detail, { field });
}

function validateActor(value: unknown): string {
  if (!isActorToken(value, MAX_DVS_PULL_APPROVAL_ACTOR)) {
    throw badApproval(
      `principal must be a non-empty string of at most ${MAX_DVS_PULL_APPROVAL_ACTOR} characters`,
      'actor',
    );
  }
  return value;
}

function normalizeReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (!isReasonValue(value)) {
    throw badApproval(
      `reason must be a non-empty string of at most ${MAX_DVS_PULL_APPROVAL_REASON} characters`,
      'reason',
    );
  }
  return value;
}

function validateQuorum(value: unknown, field = 'quorum'): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_DVS_PULL_APPROVAL_QUORUM ||
    value > MAX_DVS_PULL_APPROVAL_QUORUM
  ) {
    throw badApproval(
      `${field} must be an integer between ${MIN_DVS_PULL_APPROVAL_QUORUM} and ${MAX_DVS_PULL_APPROVAL_QUORUM}`,
      field,
    );
  }
  return value;
}

function validateTtl(value: unknown, field = 'ttlMs'): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_DVS_PULL_APPROVAL_TTL_MS ||
    value > MAX_DVS_PULL_APPROVAL_TTL_MS
  ) {
    throw badApproval(
      `${field} must be an integer between ${MIN_DVS_PULL_APPROVAL_TTL_MS} and ${MAX_DVS_PULL_APPROVAL_TTL_MS}`,
      field,
    );
  }
  return value;
}

function validateApprovers(value: unknown, allowEmpty: boolean, field = 'approvers'): readonly string[] {
  if (!Array.isArray(value)) {
    throw badApproval(`${field} must be an array of principal identifiers`, field);
  }
  if ((!allowEmpty && value.length === 0) || value.length > MAX_DVS_PULL_APPROVERS) {
    throw badApproval(
      `${field} must contain ${allowEmpty ? 'at most' : 'between 1 and'} ${MAX_DVS_PULL_APPROVERS} principals`,
      field,
    );
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isActorToken(entry, MAX_DVS_PULL_APPROVER_LENGTH)) {
      throw badApproval(
        `${field} entries must be non-empty strings of at most ${MAX_DVS_PULL_APPROVER_LENGTH} characters`,
        field,
      );
    }
    if (seen.has(entry)) {
      throw badApproval(`${field} must not contain duplicates`, field);
    }
    seen.add(entry);
  }
  return Object.freeze([...value] as string[]);
}

function sequenceOf(approvalId: string): number {
  return Number(approvalId.slice('dvspull-'.length));
}

function cloneHistory(history: readonly DvsPullApprovalHistoryEntry[]): readonly DvsPullApprovalHistoryEntry[] {
  return Object.freeze(history.map((entry) => Object.freeze({ ...entry })));
}

function cloneGrants(grants: readonly DvsPullApprovalGrant[]): readonly DvsPullApprovalGrant[] {
  return Object.freeze(grants.map((grant) => Object.freeze({ ...grant })));
}

function cloneRecord(record: DvsPullApproval): DvsPullApproval {
  return Object.freeze({
    ...record,
    approvers: record.approvers === null ? null : Object.freeze([...record.approvers]),
    approvals: cloneGrants(record.approvals),
    history: cloneHistory(record.history),
  });
}

function cloneAnchor(anchor: DvsPullApprovalAuditAnchor | null): DvsPullApprovalAuditAnchor | null {
  return anchor === null ? null : Object.freeze({ ...anchor });
}

function cloneAuditEntry(entry: DvsPullApprovalAuditEntry): DvsPullApprovalAuditEntry {
  return Object.freeze({ ...entry });
}

function historyEntry(
  event: DvsPullApprovalEvent,
  at: number,
  actor: string | null,
  reason: string | null,
): DvsPullApprovalHistoryEntry {
  return Object.freeze({ event, at, actor, reason });
}

function appendHistory(
  history: readonly DvsPullApprovalHistoryEntry[],
  entry: DvsPullApprovalHistoryEntry,
): readonly DvsPullApprovalHistoryEntry[] {
  return Object.freeze([...history, entry].slice(-MAX_DVS_PULL_APPROVAL_HISTORY));
}

export function dvsPullApprovalAuditEntryHash(entry: Omit<DvsPullApprovalAuditEntry, 'hash'>): string {
  return createHash('sha256').update(canonicalJson(entry)).digest('hex');
}

function auditFailure(
  checked: number,
  head: DvsPullApprovalAuditAnchor | null,
  anchor: DvsPullApprovalAuditAnchor | null,
  brokenAt: number,
  reason: string,
): DvsPullApprovalAuditVerification {
  return Object.freeze({ valid: false, checked, head, anchor, brokenAt, reason });
}

/** Verify one audit chain segment against its optional trimmed-prefix anchor. */
export function verifyDvsPullApprovalAudit(
  entries: readonly DvsPullApprovalAuditEntry[],
  anchor: DvsPullApprovalAuditAnchor | null = null,
): DvsPullApprovalAuditVerification {
  let previous = anchor === null ? DVS_PULL_APPROVAL_AUDIT_GENESIS : anchor.hash;
  let expectedSeq = anchor === null ? 1 : anchor.seq + 1;
  let head: DvsPullApprovalAuditAnchor | null = cloneAnchor(anchor);
  let checked = 0;
  for (const entry of entries) {
    checked += 1;
    if (entry.seq !== expectedSeq) {
      return auditFailure(checked, head, anchor, entry.seq, 'audit sequence gap');
    }
    if (entry.prev !== previous) {
      return auditFailure(checked, head, anchor, entry.seq, 'previous digest mismatch');
    }
    if (
      dvsPullApprovalAuditEntryHash({
        seq: entry.seq,
        at: entry.at,
        approvalId: entry.approvalId,
        connectorId: entry.connectorId,
        connectorKind: entry.connectorKind,
        table: entry.table,
        event: entry.event,
        state: entry.state,
        actor: entry.actor,
        reason: entry.reason,
        prev: entry.prev,
      }) !== entry.hash
    ) {
      return auditFailure(checked, head, anchor, entry.seq, 'digest mismatch');
    }
    previous = entry.hash;
    expectedSeq += 1;
    head = Object.freeze({ seq: entry.seq, hash: entry.hash });
  }
  return Object.freeze({ valid: true, checked, head, anchor, brokenAt: null, reason: null });
}

/** Render audit entries as newline-delimited JSON, one complete entry per line. */
export function formatDvsPullApprovalAuditJsonl(entries: readonly DvsPullApprovalAuditEntry[]): string {
  if (entries.length === 0) return '';
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

function parseStoredAnchor(value: unknown): DvsPullApprovalAuditAnchor | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if (!isPositiveInteger(value['seq']) || !isHash(value['hash'])) return undefined;
  return Object.freeze({ seq: value['seq'], hash: value['hash'] });
}

function parseStoredAuditEntry(value: unknown): DvsPullApprovalAuditEntry | null {
  if (!isRecord(value)) return null;
  const seq = value['seq'];
  const at = value['at'];
  const approvalId = value['approvalId'];
  const connectorId = value['connectorId'];
  const connectorKind = value['connectorKind'];
  const table = value['table'];
  const event = value['event'];
  const state = value['state'];
  const actor = value['actor'];
  const reason = value['reason'];
  const prev = value['prev'];
  const hash = value['hash'];
  if (!isPositiveInteger(seq) || !isTimestamp(at) || !isApprovalId(approvalId)) return null;
  if (
    !isActorToken(connectorId, 256) ||
    !isActorToken(connectorKind, 256) ||
    !isActorToken(table, 256) ||
    !isEvent(event) ||
    !isState(state)
  ) {
    return null;
  }
  if (actor !== null && !isActorToken(actor, MAX_DVS_PULL_APPROVAL_ACTOR)) return null;
  if (!isReasonValue(reason) || !isHash(prev) || !isHash(hash)) return null;
  return Object.freeze({
    seq,
    at,
    approvalId,
    connectorId,
    connectorKind,
    table,
    event,
    state,
    actor,
    reason,
    prev,
    hash,
  });
}

function parseStoredAudit(value: unknown): DvsPullApprovalAuditLog {
  const broken = (): DvsPullApprovalAuditLog =>
    Object.freeze({ anchor: null, entries: Object.freeze([]), intact: false });
  if (!isRecord(value)) return broken();
  const anchor = parseStoredAnchor(value['anchor']);
  if (anchor === undefined) return broken();
  const raw = value['entries'];
  if (!Array.isArray(raw) || raw.length > MAX_DVS_PULL_APPROVAL_AUDIT) return broken();
  const entries: DvsPullApprovalAuditEntry[] = [];
  for (const item of raw) {
    const entry = parseStoredAuditEntry(item);
    if (entry === null) return broken();
    entries.push(entry);
  }
  return Object.freeze({
    anchor,
    entries: Object.freeze(entries),
    intact: value['intact'] !== false,
  });
}

function parseStoredApprovers(value: unknown): readonly string[] | null | undefined {
  if (value === null) return null;
  try {
    return validateApprovers(value, false);
  } catch {
    return undefined;
  }
}

function parseStoredGrant(value: unknown): DvsPullApprovalGrant | null {
  if (!isRecord(value)) return null;
  const actor = value['actor'];
  const at = value['at'];
  const reason = value['reason'];
  if (!isActorToken(actor, MAX_DVS_PULL_APPROVAL_ACTOR) || !isTimestamp(at) || !isReasonValue(reason)) {
    return null;
  }
  return Object.freeze({ actor, at, reason });
}

function parseStoredHistoryEntry(value: unknown): DvsPullApprovalHistoryEntry | null {
  if (!isRecord(value)) return null;
  const event = value['event'];
  const at = value['at'];
  const actor = value['actor'];
  const reason = value['reason'];
  if (!isEvent(event) || !isTimestamp(at) || !isReasonValue(reason)) return null;
  if (actor !== null && !isActorToken(actor, MAX_DVS_PULL_APPROVAL_ACTOR)) return null;
  return Object.freeze({ event, at, actor, reason });
}

function parseStoredRecord(value: unknown): DvsPullApproval | null {
  if (!isRecord(value)) return null;
  const approvalId = value['approvalId'];
  const connectorId = value['connectorId'];
  const connectorKind = value['connectorKind'];
  const table = value['table'];
  const requestedBy = value['requestedBy'];
  const requestedAt = value['requestedAt'];
  const expiresAt = value['expiresAt'];
  const quorum = value['quorum'];
  const approvers = parseStoredApprovers(value['approvers']);
  const reason = value['reason'];
  const decisionReason = value['decisionReason'];
  const state = value['state'];
  const decidedBy = value['decidedBy'];
  const decidedAt = value['decidedAt'];
  const consumedAt = value['consumedAt'];
  if (
    !isApprovalId(approvalId) ||
    !isActorToken(connectorId, 256) ||
    !isActorToken(connectorKind, 256) ||
    !isActorToken(table, 256) ||
    !isActorToken(requestedBy, MAX_DVS_PULL_APPROVAL_ACTOR) ||
    !isTimestamp(requestedAt) ||
    !isTimestamp(expiresAt) ||
    expiresAt <= requestedAt ||
    typeof quorum !== 'number' ||
    !Number.isInteger(quorum) ||
    quorum < MIN_DVS_PULL_APPROVAL_QUORUM ||
    quorum > MAX_DVS_PULL_APPROVAL_QUORUM ||
    approvers === undefined ||
    !isReasonValue(reason) ||
    !isReasonValue(decisionReason) ||
    !isState(state)
  ) {
    return null;
  }
  if (decidedBy !== null && !isActorToken(decidedBy, MAX_DVS_PULL_APPROVAL_ACTOR)) return null;
  if (decidedAt !== null && !isTimestamp(decidedAt)) return null;
  if (consumedAt !== null && !isTimestamp(consumedAt)) return null;
  const rawGrants = value['approvals'];
  const rawHistory = value['history'];
  if (
    !Array.isArray(rawGrants) ||
    rawGrants.length > MAX_DVS_PULL_APPROVAL_QUORUM ||
    !Array.isArray(rawHistory) ||
    rawHistory.length === 0 ||
    rawHistory.length > MAX_DVS_PULL_APPROVAL_HISTORY
  ) {
    return null;
  }
  const grants: DvsPullApprovalGrant[] = [];
  for (const item of rawGrants) {
    const grant = parseStoredGrant(item);
    if (grant === null) return null;
    grants.push(grant);
  }
  const history: DvsPullApprovalHistoryEntry[] = [];
  for (const item of rawHistory) {
    const entry = parseStoredHistoryEntry(item);
    if (entry === null) return null;
    history.push(entry);
  }
  return Object.freeze({
    approvalId,
    connectorId,
    connectorKind,
    table,
    requestedBy,
    requestedAt,
    expiresAt,
    quorum,
    approvers,
    reason,
    decisionReason,
    state,
    approvals: Object.freeze(grants),
    decidedBy,
    decidedAt,
    consumedAt,
    history: Object.freeze(history),
  });
}

interface RestoredState {
  readonly nextSeq: number;
  readonly approvals: readonly DvsPullApproval[];
  readonly audit: DvsPullApprovalAuditLog;
}

function restoredFresh(): RestoredState {
  return {
    nextSeq: 1,
    approvals: Object.freeze([]),
    audit: Object.freeze({ anchor: null, entries: Object.freeze([]), intact: true }),
  };
}

function parseStoredSnapshot(snapshot: unknown): RestoredState {
  if (snapshot === undefined || snapshot === null) return restoredFresh();
  const broken = (): RestoredState => ({
    nextSeq: 1,
    approvals: Object.freeze([]),
    audit: Object.freeze({ anchor: null, entries: Object.freeze([]), intact: false }),
  });
  if (
    !isRecord(snapshot) ||
    snapshot['schema'] !== DVS_PULL_APPROVAL_SNAPSHOT_SCHEMA ||
    !isPositiveInteger(snapshot['nextSeq']) ||
    !Array.isArray(snapshot['approvals']) ||
    snapshot['approvals'].length > MAX_DVS_PULL_APPROVALS
  ) {
    return broken();
  }
  const nextSeq = snapshot['nextSeq'];
  const approvals: DvsPullApproval[] = [];
  const seenIds = new Set<string>();
  for (const raw of snapshot['approvals']) {
    const record = parseStoredRecord(raw);
    if (record === null || seenIds.has(record.approvalId) || sequenceOf(record.approvalId) >= nextSeq) {
      return broken();
    }
    seenIds.add(record.approvalId);
    approvals.push(record);
  }
  return {
    nextSeq,
    approvals: Object.freeze(approvals),
    audit: parseStoredAudit(snapshot['audit']),
  };
}

function normalizeListLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_DVS_PULL_APPROVAL_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DVS_PULL_APPROVAL_LIST_LIMIT) {
    return DEFAULT_DVS_PULL_APPROVAL_LIST_LIMIT;
  }
  return limit;
}

function normalizeOffset(offset: number | undefined): number {
  if (offset === undefined) return 0;
  if (!Number.isInteger(offset) || offset < 0 || offset > 9_999_999_999) return 0;
  return offset;
}

function normalizeAuditLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_DVS_PULL_APPROVAL_AUDIT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DVS_PULL_APPROVAL_AUDIT_LIMIT) {
    return DEFAULT_DVS_PULL_APPROVAL_AUDIT_LIMIT;
  }
  return limit;
}

/**
 * Human-in-the-loop pull approvals. A connector with `pullApproval: 'required'`
 * answers `202` with a pending approval instead of touching its driver; the
 * approval is decided by distinct principals until the quorum is reached and
 * is then redeemed exactly once by the requester for the exact connector and
 * table it was requested for. Every transition is recorded in a hash-chained
 * audit trail with a bounded retained window and a trimmed-prefix anchor.
 */
export function createDvsPullApprovals(
  options: CreateDvsPullApprovalsOptions = {},
): DvsPullApprovalLedger {
  const now = options.now ?? ((): number => Date.now());
  const onChange = options.onChange;
  const ttlMs = validateTtl(options.ttlMs ?? DEFAULT_DVS_PULL_APPROVAL_TTL_MS, 'ttlMs');
  const quorum = validateQuorum(options.quorum ?? DEFAULT_DVS_PULL_APPROVAL_QUORUM, 'quorum');
  const approvers =
    options.approvers === undefined
      ? Object.freeze([])
      : validateApprovers(options.approvers, true, 'approvers');
  const restored = parseStoredSnapshot(options.snapshot);
  let nextSeq = restored.nextSeq;
  let records: DvsPullApproval[] = [...restored.approvals];
  let auditAnchor: DvsPullApprovalAuditAnchor | null = cloneAnchor(restored.audit.anchor);
  const auditEntries: DvsPullApprovalAuditEntry[] = [...restored.audit.entries];
  const auditIntact = restored.audit.intact;
  let nextAuditSeq =
    auditEntries.reduce(
      (highest, entry) => Math.max(highest, entry.seq),
      auditAnchor === null ? 0 : auditAnchor.seq,
    ) + 1;

  const auditLog = (): DvsPullApprovalAuditLog =>
    Object.freeze({
      anchor: cloneAnchor(auditAnchor),
      entries: Object.freeze(auditEntries.map(cloneAuditEntry)),
      intact: auditIntact,
    });

  const snapshot = (): DvsPullApprovalSnapshot =>
    Object.freeze({
      schema: DVS_PULL_APPROVAL_SNAPSHOT_SCHEMA,
      nextSeq,
      approvals: Object.freeze(records.map(cloneRecord)),
      audit: auditLog(),
    });

  const publish = (): void => {
    if (onChange !== undefined) onChange(snapshot());
  };

  const head = (): DvsPullApprovalAuditAnchor | null => {
    const last = auditEntries[auditEntries.length - 1];
    if (last !== undefined) return Object.freeze({ seq: last.seq, hash: last.hash });
    return cloneAnchor(auditAnchor);
  };

  const appendAudit = (
    fields: Omit<DvsPullApprovalAuditEntry, 'seq' | 'prev' | 'hash'>,
  ): void => {
    const last = auditEntries[auditEntries.length - 1];
    const prev =
      last !== undefined
        ? last.hash
        : auditAnchor === null
          ? DVS_PULL_APPROVAL_AUDIT_GENESIS
          : auditAnchor.hash;
    const seq = nextAuditSeq;
    nextAuditSeq += 1;
    const body: Omit<DvsPullApprovalAuditEntry, 'hash'> = {
      seq,
      at: fields.at,
      approvalId: fields.approvalId,
      connectorId: fields.connectorId,
      connectorKind: fields.connectorKind,
      table: fields.table,
      event: fields.event,
      state: fields.state,
      actor: fields.actor,
      reason: fields.reason,
      prev,
    };
    auditEntries.push(Object.freeze({ ...body, hash: dvsPullApprovalAuditEntryHash(body) }));
    while (auditEntries.length > MAX_DVS_PULL_APPROVAL_AUDIT) {
      const dropped = auditEntries.shift()!;
      auditAnchor = Object.freeze({ seq: dropped.seq, hash: dropped.hash });
    }
  };

  const find = (approvalId: string): DvsPullApproval => {
    const record = records.find((entry) => entry.approvalId === approvalId);
    if (record === undefined) {
      throw new NovaError(
        'E_DVS_PULL_APPROVAL_NOT_FOUND',
        `DVS pull approval ${approvalId} is not recorded`,
        { approvalId },
      );
    }
    return record;
  };

  const replace = (updated: DvsPullApproval): void => {
    records = records.map((entry) => (entry.approvalId === updated.approvalId ? updated : entry));
  };

  const expireDue = (current: number): boolean => {
    let changed = false;
    const next: DvsPullApproval[] = [];
    for (const record of records) {
      if ((record.state === 'pending' || record.state === 'approved') && record.expiresAt <= current) {
        const expired = Object.freeze({
          ...record,
          state: 'expired',
          ...(record.state === 'pending' ? { decidedAt: record.expiresAt } : {}),
          history: appendHistory(record.history, historyEntry('expired', record.expiresAt, null, null)),
        }) satisfies DvsPullApproval;
        next.push(expired);
        appendAudit({
          at: record.expiresAt,
          approvalId: record.approvalId,
          connectorId: record.connectorId,
          connectorKind: record.connectorKind,
          table: record.table,
          event: 'expired',
          state: 'expired',
          actor: null,
          reason: null,
        });
        changed = true;
      } else {
        next.push(record);
      }
    }
    if (changed) records = next;
    return changed;
  };

  const refresh = (): number => {
    const current = now();
    if (expireDue(current)) publish();
    return current;
  };

  const sorted = (): DvsPullApproval[] =>
    [...records].sort((left, right) => {
      if (left.requestedAt !== right.requestedAt) return right.requestedAt - left.requestedAt;
      return sequenceOf(right.approvalId) - sequenceOf(left.approvalId);
    });

  const expiredError = (record: DvsPullApproval): NovaError =>
    new NovaError(
      'E_DVS_PULL_APPROVAL_EXPIRED',
      `DVS pull approval ${record.approvalId} expired at ${record.expiresAt}`,
      { approvalId: record.approvalId, expiresAt: record.expiresAt },
    );

  const conflictError = (record: DvsPullApproval): NovaError =>
    new NovaError(
      'E_DVS_PULL_APPROVAL_CONFLICT',
      `DVS pull approval ${record.approvalId} is ${record.state}`,
      { approvalId: record.approvalId, state: record.state },
    );

  const allowedActor = (record: DvsPullApproval, actor: string): void => {
    const allowlist = record.approvers ?? approvers;
    if (allowlist.length > 0 && !allowlist.includes(actor)) {
      throw new NovaError(
        'E_DVS_PULL_APPROVAL_FORBIDDEN',
        `DVS pull approval ${record.approvalId} requires an approver from the allowlist`,
        { approvalId: record.approvalId, actor },
      );
    }
  };

  return {
    request(input) {
      const requestedBy = validateActor(input.requestedBy);
      if (!isActorToken(input.connectorId, 256)) {
        throw badApproval('connectorId must be a non-empty string of at most 256 characters', 'connectorId');
      }
      if (!isActorToken(input.connectorKind, 256)) {
        throw badApproval('connectorKind must be a non-empty string of at most 256 characters', 'connectorKind');
      }
      if (!isActorToken(input.table, 256)) {
        throw badApproval('table must be a non-empty string of at most 256 characters', 'table');
      }
      const reason = normalizeReason(input.reason);
      const requestedQuorum =
        input.quorum === undefined ? quorum : validateQuorum(input.quorum);
      const requestedApprovers =
        input.approvers === undefined ? null : validateApprovers(input.approvers, false);
      const effectiveApprovers = requestedApprovers ?? approvers;
      if (effectiveApprovers.length > 0 && requestedQuorum > effectiveApprovers.length) {
        throw badApproval('quorum cannot exceed the number of allowed approvers', 'quorum');
      }
      const requestedTtl = input.ttlMs === undefined ? ttlMs : validateTtl(input.ttlMs);
      const current = refresh();
      if (records.length >= MAX_DVS_PULL_APPROVALS) {
        const evictable = records.findIndex(
          (entry) => entry.state !== 'pending' && entry.state !== 'approved',
        );
        if (evictable < 0) {
          throw new NovaError(
            'E_DVS_PULL_APPROVAL_LIMIT',
            `DVS pull approval ledger holds at most ${MAX_DVS_PULL_APPROVALS} approvals`,
          );
        }
        records.splice(evictable, 1);
      }
      const seq = nextSeq;
      nextSeq += 1;
      const approvalId = `dvspull-${seq}`;
      const record: DvsPullApproval = Object.freeze({
        approvalId,
        connectorId: input.connectorId,
        connectorKind: input.connectorKind,
        table: input.table,
        requestedBy,
        requestedAt: current,
        expiresAt: current + requestedTtl,
        quorum: requestedQuorum,
        approvers: requestedApprovers,
        reason,
        decisionReason: null,
        state: 'pending',
        approvals: Object.freeze([]),
        decidedBy: null,
        decidedAt: null,
        consumedAt: null,
        history: Object.freeze([historyEntry('requested', current, requestedBy, reason)]),
      });
      records.push(record);
      appendAudit({
        at: current,
        approvalId,
        connectorId: record.connectorId,
        connectorKind: record.connectorKind,
        table: record.table,
        event: 'requested',
        state: 'pending',
        actor: requestedBy,
        reason,
      });
      publish();
      return cloneRecord(record);
    },

    list(query = {}) {
      refresh();
      const limit = normalizeListLimit(query.limit);
      const offset = normalizeOffset(query.offset);
      const matched = sorted().filter(
        (entry) =>
          (query.state === undefined || entry.state === query.state) &&
          (query.connectorId === undefined || entry.connectorId === query.connectorId) &&
          (query.table === undefined || entry.table === query.table),
      );
      const approvals = matched.slice(offset, offset + limit).map(cloneRecord);
      return Object.freeze({
        approvals: Object.freeze(approvals),
        total: matched.length,
        limit,
        offset,
      });
    },

    get(approvalId) {
      refresh();
      const record = records.find((entry) => entry.approvalId === approvalId);
      return record === undefined ? null : cloneRecord(record);
    },

    approve(approvalId, actor, reason) {
      const current = refresh();
      const record = find(approvalId);
      if (record.state === 'expired') throw expiredError(record);
      if (record.state !== 'pending') throw conflictError(record);
      const checkedActor = validateActor(actor);
      const checkedReason = normalizeReason(reason);
      allowedActor(record, checkedActor);
      if (checkedActor === record.requestedBy) {
        throw new NovaError(
          'E_DVS_PULL_APPROVAL_FORBIDDEN',
          `DVS pull approval ${approvalId} must be approved by a different principal`,
          { approvalId, actor: checkedActor },
        );
      }
      if (record.approvals.some((grant) => grant.actor === checkedActor)) {
        throw new NovaError(
          'E_DVS_PULL_APPROVAL_CONFLICT',
          `DVS pull approval ${approvalId} was already approved by ${checkedActor}`,
          { approvalId, actor: checkedActor },
        );
      }
      const grants = Object.freeze([
        ...record.approvals,
        Object.freeze({ actor: checkedActor, at: current, reason: checkedReason }),
      ]);
      const reached = grants.length >= record.quorum;
      const state: DvsPullApprovalState = reached ? 'approved' : 'pending';
      const updated = Object.freeze({
        ...record,
        state,
        approvals: grants,
        decisionReason: reached ? checkedReason : record.decisionReason,
        decidedBy: reached ? checkedActor : record.decidedBy,
        decidedAt: reached ? current : record.decidedAt,
        history: appendHistory(
          record.history,
          historyEntry('approved', current, checkedActor, checkedReason),
        ),
      }) satisfies DvsPullApproval;
      replace(updated);
      appendAudit({
        at: current,
        approvalId: record.approvalId,
        connectorId: record.connectorId,
        connectorKind: record.connectorKind,
        table: record.table,
        event: 'approved',
        state,
        actor: checkedActor,
        reason: checkedReason,
      });
      publish();
      return cloneRecord(updated);
    },

    reject(approvalId, actor, reason) {
      const current = refresh();
      const record = find(approvalId);
      if (record.state === 'expired') throw expiredError(record);
      if (record.state !== 'pending') throw conflictError(record);
      const checkedActor = validateActor(actor);
      const checkedReason = normalizeReason(reason);
      allowedActor(record, checkedActor);
      if (record.approvals.some((grant) => grant.actor === checkedActor)) {
        throw new NovaError(
          'E_DVS_PULL_APPROVAL_CONFLICT',
          `DVS pull approval ${approvalId} was already approved by ${checkedActor}`,
          { approvalId, actor: checkedActor },
        );
      }
      const updated = Object.freeze({
        ...record,
        state: 'rejected',
        decisionReason: checkedReason,
        decidedBy: checkedActor,
        decidedAt: current,
        history: appendHistory(
          record.history,
          historyEntry('rejected', current, checkedActor, checkedReason),
        ),
      }) satisfies DvsPullApproval;
      replace(updated);
      appendAudit({
        at: current,
        approvalId: record.approvalId,
        connectorId: record.connectorId,
        connectorKind: record.connectorKind,
        table: record.table,
        event: 'rejected',
        state: 'rejected',
        actor: checkedActor,
        reason: checkedReason,
      });
      publish();
      return cloneRecord(updated);
    },

    withdraw(approvalId, actor, reason) {
      const current = refresh();
      const record = find(approvalId);
      if (record.state === 'expired') throw expiredError(record);
      if (record.state !== 'pending') throw conflictError(record);
      const checkedActor = validateActor(actor);
      const checkedReason = normalizeReason(reason);
      if (checkedActor !== record.requestedBy) {
        throw new NovaError(
          'E_DVS_PULL_APPROVAL_FORBIDDEN',
          `DVS pull approval ${approvalId} may only be withdrawn by its requester`,
          { approvalId, actor: checkedActor },
        );
      }
      const updated = Object.freeze({
        ...record,
        state: 'withdrawn',
        decisionReason: checkedReason,
        decidedBy: checkedActor,
        decidedAt: current,
        history: appendHistory(
          record.history,
          historyEntry('withdrawn', current, checkedActor, checkedReason),
        ),
      }) satisfies DvsPullApproval;
      replace(updated);
      appendAudit({
        at: current,
        approvalId: record.approvalId,
        connectorId: record.connectorId,
        connectorKind: record.connectorKind,
        table: record.table,
        event: 'withdrawn',
        state: 'withdrawn',
        actor: checkedActor,
        reason: checkedReason,
      });
      publish();
      return cloneRecord(updated);
    },

    authorize(approvalId, connectorId, table, actor) {
      const current = refresh();
      const record = find(approvalId);
      if (record.state === 'expired') throw expiredError(record);
      if (record.state !== 'approved') throw conflictError(record);
      const checkedActor = validateActor(actor);
      if (checkedActor !== record.requestedBy) {
        throw new NovaError(
          'E_DVS_PULL_APPROVAL_FORBIDDEN',
          `DVS pull approval ${approvalId} must be redeemed by its requester`,
          { approvalId, actor: checkedActor },
        );
      }
      if (record.connectorId !== connectorId || record.table !== table) {
        throw new NovaError(
          'E_DVS_PULL_APPROVAL_CONFLICT',
          `DVS pull approval ${approvalId} does not authorize connector ${connectorId} table ${table}`,
          { approvalId, connectorId, table },
        );
      }
      const updated = Object.freeze({
        ...record,
        state: 'consumed',
        consumedAt: current,
        history: appendHistory(
          record.history,
          historyEntry('consumed', current, checkedActor, null),
        ),
      }) satisfies DvsPullApproval;
      replace(updated);
      appendAudit({
        at: current,
        approvalId: record.approvalId,
        connectorId: record.connectorId,
        connectorKind: record.connectorKind,
        table: record.table,
        event: 'consumed',
        state: 'consumed',
        actor: checkedActor,
        reason: null,
      });
      publish();
      return cloneRecord(updated);
    },

    audit(query = {}) {
      refresh();
      const after = query.after ?? 0;
      const limit = normalizeAuditLimit(query.limit);
      const matched = auditEntries.filter(
        (entry) =>
          entry.seq > after &&
          (query.approvalId === undefined || entry.approvalId === query.approvalId) &&
          (query.event === undefined || entry.event === query.event) &&
          (query.connectorId === undefined || entry.connectorId === query.connectorId),
      );
      const pageEntries = matched.slice(0, limit);
      return Object.freeze({
        entries: Object.freeze(pageEntries.map(cloneAuditEntry)),
        nextAfter:
          matched.length > pageEntries.length
            ? pageEntries[pageEntries.length - 1]!.seq
            : null,
        matched: matched.length,
        head: head(),
        anchor: cloneAnchor(auditAnchor),
        intact: auditIntact,
      });
    },

    verifyAudit() {
      const verification = verifyDvsPullApprovalAudit(auditEntries, auditAnchor);
      if (auditIntact) return verification;
      return Object.freeze({
        ...verification,
        valid: false,
        reason: 'audit log was missing or malformed in the stored snapshot',
      });
    },

    snapshot,
  };
}
