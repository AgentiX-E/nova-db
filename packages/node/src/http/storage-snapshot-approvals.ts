/**
 * Human-in-the-loop approval gates for destructive snapshot operations.
 *
 * A deployment can require a second actor to approve snapshot restores,
 * deletions and recycles before they touch data. The gate is configured on
 * `createNovaServer` through `snapshotApprovals.operations`; when an operation
 * is gated, the HTTP route validates the request as usual, opens a pending
 * approval record and answers `202` with that record instead of executing.
 * Approving the record executes the original operation once with the bound
 * request parameters and settles the record as `completed` or `failed`;
 * rejecting it settles the record as `rejected` and leaves the snapshot
 * untouched.
 *
 * Pending records expire after a bounded TTL and project as `expired`, so an
 * approver cannot execute an operation that waited past its change window.
 * A decision is single-use: only a pending, unexpired record can be approved
 * or rejected, and a decision that already settled answers
 * `E_SNAPSHOT_APPROVAL_STATE`. An optional approver allowlist and a
 * self-approval ban keep the requester from approving its own request.
 *
 * The ledger keeps insertion order by identifier sequence. When it reaches
 * its record cap the oldest already-settled or expired record is evicted; a
 * ledger full of pending records refuses a new request with
 * `E_SNAPSHOT_APPROVAL_LIMIT`. When a ledger file is configured, every
 * mutation is written through an atomically replaced JSON document (mode
 * `0600`) before memory changes, so a restart keeps pending requests and the
 * decision history. A missing file starts an empty ledger; a malformed or
 * unreadable file fails construction instead of silently forgetting which
 * operations were approved.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import { SNAPSHOT_ID_PATTERN } from './storage-snapshots.ts';

/** Metadata file written under the data directory. */
export const SNAPSHOT_APPROVALS_FILE = 'snapshot-approvals.json';

/** Schema version written to the approval ledger document. */
export const SNAPSHOT_APPROVALS_SCHEMA = 1;

/** Schema versions accepted when loading an existing approval ledger. */
export const SNAPSHOT_APPROVALS_READABLE_SCHEMAS = Object.freeze([1] as const);

/** Upper bound on approval records kept in one ledger. */
export const MAX_SNAPSHOT_APPROVALS = 128;

/** Operations that can require human approval before execution. */
export const SNAPSHOT_APPROVAL_OPERATIONS = Object.freeze([
  'restore',
  'delete',
  'recycle',
] as const);

/** Projected approval states, including the derived `expired` state. */
export const SNAPSHOT_APPROVAL_STATES = Object.freeze([
  'pending',
  'completed',
  'failed',
  'rejected',
  'expired',
] as const);

/** States stored in the ledger document (`expired` is always derived). */
export const SNAPSHOT_APPROVAL_PERSISTED_STATES = Object.freeze([
  'pending',
  'completed',
  'failed',
  'rejected',
] as const);

/** Approval identifiers are sequential `a<number>` values. */
export const SNAPSHOT_APPROVAL_ID_PATTERN = /^a[1-9][0-9]{0,11}$/;

/** Default pending lifetime in milliseconds (24 hours). */
export const DEFAULT_SNAPSHOT_APPROVAL_TTL_MS = 86_400_000;

/** Smallest accepted pending lifetime in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_TTL_MS = 1_000;

/** Largest accepted pending lifetime in milliseconds (30 days). */
export const MAX_SNAPSHOT_APPROVAL_TTL_MS = 2_592_000_000;

/** Closed key set of an approve or reject request body. */
export const SNAPSHOT_APPROVAL_DECIDE_BODY_KEYS = Object.freeze(['reason'] as const);

/** Largest accepted decision reason length. */
export const SNAPSHOT_APPROVAL_REASON_MAX_LENGTH = 512;

/** State filters accepted by the approval listing route. */
export const SNAPSHOT_APPROVAL_LIST_STATES = Object.freeze([
  'all',
  'pending',
  'completed',
  'failed',
  'rejected',
  'expired',
] as const);

const RECORD_KEYS: readonly string[] = Object.freeze([
  'approvalId',
  'tenant',
  'operation',
  'snapshotId',
  'targetLsn',
  'requestDigest',
  'requestedBy',
  'state',
  'createdAt',
  'expiresAt',
  'decidedAt',
  'decidedBy',
  'reason',
  'error',
  'result',
]);
const STATE_KEYS: readonly string[] = Object.freeze(['schema', 'nextSequence', 'approvals']);
const FAILURE_KEYS: readonly string[] = Object.freeze(['code', 'message']);
const RESTORE_OUTCOME_KEYS: readonly string[] = Object.freeze([
  'applied',
  'restoredTier',
  'targetLsn',
  'replayedRecords',
]);
const DELETE_OUTCOME_KEYS: readonly string[] = Object.freeze(['applied', 'physicalRecycle']);
const RECYCLE_OUTCOME_KEYS: readonly string[] = Object.freeze(['recycled', 'failed']);
const RECYCLE_FAILURE_KEYS: readonly string[] = Object.freeze(['snapshotId', 'code', 'message']);
const MAX_TENANT_LENGTH = 64;
const MAX_ACTOR_LENGTH = 256;
const MAX_CODE_LENGTH = 128;
const MAX_MESSAGE_LENGTH = 1024;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** Operation that requires human approval. */
export type SnapshotApprovalOperation = 'restore' | 'delete' | 'recycle';

/** State of an approval record as projected for readers. */
export type SnapshotApprovalState =
  | 'pending'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'expired';

/** Structured failure attached to a failed approval execution. */
export interface SnapshotApprovalFailure {
  readonly code: string;
  readonly message: string;
}

/** One failed snapshot recycle entry carried by a recycle outcome. */
export interface SnapshotRecycleFailure {
  readonly snapshotId: string;
  readonly code: string;
  readonly message: string;
}

/** Execution outcome recorded when an approval settles as completed. */
export type SnapshotApprovalOutcome =
  | {
      readonly applied: number;
      readonly restoredTier: 'hot';
      readonly targetLsn: number;
      readonly replayedRecords: number;
    }
  | {
      readonly applied: number;
      readonly physicalRecycle: false;
    }
  | {
      readonly recycled: readonly string[];
      readonly failed: readonly SnapshotRecycleFailure[];
    };

/** Persisted snapshot approval record. */
export interface SnapshotApprovalRecord {
  readonly approvalId: string;
  readonly tenant: string;
  readonly operation: SnapshotApprovalOperation;
  readonly snapshotId: string | null;
  readonly targetLsn: number | null;
  readonly requestDigest: string;
  readonly requestedBy: string;
  readonly state: SnapshotApprovalState;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
  readonly reason: string | null;
  readonly error: SnapshotApprovalFailure | null;
  readonly result: SnapshotApprovalOutcome | null;
}

/** Approval options accepted by `createNovaServer`. */
export interface SnapshotApprovalsOptions {
  /** Operations that require approval; omitted gates nothing. */
  readonly operations?: readonly SnapshotApprovalOperation[];
  /** Pending lifetime in milliseconds, or `null` to disable expiry. */
  readonly ttlMs?: number | null;
  /** Optional actor allowlist; omitted lets any actor decide. */
  readonly approvers?: readonly string[];
  /** Refuse a decision by the actor that requested the approval. */
  readonly forbidSelfApproval?: boolean;
  /** Clock returning epoch milliseconds, injectable for deterministic tests. */
  readonly now?: () => number;
}

/** Validated approval options with defaults resolved. */
export interface ResolvedSnapshotApprovalsOptions {
  readonly operations: ReadonlySet<SnapshotApprovalOperation>;
  readonly ttlMs: number | null;
  readonly approvers: ReadonlySet<string> | null;
  readonly forbidSelfApproval: boolean;
  readonly nowMs: () => number;
}

/** Options accepted by `SnapshotApprovalCatalog`. */
export interface SnapshotApprovalCatalogOptions {
  /** Path of the ledger file; omitted keeps the catalog in memory. */
  readonly file?: string | null;
  /** Clock used for creation, expiry projection and decisions. */
  readonly nowMs?: () => number;
}

/** Validated `POST /snapshots/approvals/:id/{approve,reject}` request body. */
export interface SnapshotApprovalDecisionBody {
  readonly reason: string | null;
}

/** Input for opening one pending approval record. */
export interface SnapshotApprovalCreateInput {
  readonly tenant: string;
  readonly operation: SnapshotApprovalOperation;
  readonly snapshotId: string | null;
  readonly targetLsn: number | null;
  readonly requestedBy: string;
  readonly ttlMs: number | null;
}

/** Terminal settlement of an approval decision. */
export type SnapshotApprovalSettlement =
  | { readonly decision: 'approve'; readonly result: SnapshotApprovalOutcome }
  | { readonly decision: 'approve'; readonly failure: SnapshotApprovalFailure }
  | { readonly decision: 'reject' };

/** Input for settling a pending approval record. */
export interface SnapshotApprovalDecideInput {
  readonly tenant: string;
  readonly approvalId: string;
  readonly actor: string;
  readonly reason: string | null;
  readonly settlement: SnapshotApprovalSettlement;
}

/** Filter accepted by `SnapshotApprovalCatalog.list`. */
export interface SnapshotApprovalListQuery {
  readonly state?: SnapshotApprovalState | 'all';
  readonly limit?: number;
}

interface ParsedApprovalState {
  readonly nextSequence: number;
  readonly approvals: readonly SnapshotApprovalRecord[];
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function stateCorrupt(detail: string): never {
  throw new NovaError('E_SNAPSHOT_APPROVAL_STORE_CORRUPT', detail);
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function rejectUnknownFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
  fail: (detail: string) => never,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(`${what}.${key} is not a supported field`);
  }
}

function requireAllFields(
  record: Record<string, unknown>,
  required: readonly string[],
  what: string,
  fail: (detail: string) => never,
): void {
  for (const key of required) {
    if (!(key in record)) fail(`${what}.${key} is required`);
  }
}

function parseFailure(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): SnapshotApprovalFailure {
  if (!isPlainObject(raw)) fail(`${path} must be an object`);
  rejectUnknownFields(raw, FAILURE_KEYS, path, fail);
  requireAllFields(raw, FAILURE_KEYS, path, fail);
  const code = raw['code'];
  if (!isBoundedString(code, MAX_CODE_LENGTH)) {
    fail(`${path}.code must be a non-empty string`);
  }
  const message = raw['message'];
  if (!isBoundedString(message, MAX_MESSAGE_LENGTH)) {
    fail(`${path}.message must be a non-empty string`);
  }
  return Object.freeze({ code, message });
}

function parseRecycleFailures(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): readonly SnapshotRecycleFailure[] {
  if (!Array.isArray(raw)) fail(`${path} must be an array`);
  const parsed: SnapshotRecycleFailure[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    const entryPath = `${path}[${index}]`;
    if (!isPlainObject(entry)) fail(`${entryPath} must be an object`);
    rejectUnknownFields(entry, RECYCLE_FAILURE_KEYS, entryPath, fail);
    requireAllFields(entry, RECYCLE_FAILURE_KEYS, entryPath, fail);
    const snapshotId = entry['snapshotId'];
    if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) {
      fail(`${entryPath}.snapshotId must be a snapshot identifier`);
    }
    const code = entry['code'];
    if (!isBoundedString(code, MAX_CODE_LENGTH)) {
      fail(`${entryPath}.code must be a non-empty string`);
    }
    const message = entry['message'];
    if (!isBoundedString(message, MAX_MESSAGE_LENGTH)) {
      fail(`${entryPath}.message must be a non-empty string`);
    }
    parsed.push(Object.freeze({ snapshotId, code, message }));
  }
  return Object.freeze(parsed);
}

function parseOutcome(
  raw: unknown,
  operation: SnapshotApprovalOperation,
  path: string,
  fail: (detail: string) => never,
): SnapshotApprovalOutcome {
  if (!isPlainObject(raw)) fail(`${path} must be an object`);
  if (operation === 'restore') {
    rejectUnknownFields(raw, RESTORE_OUTCOME_KEYS, path, fail);
    requireAllFields(raw, RESTORE_OUTCOME_KEYS, path, fail);
    const applied = raw['applied'];
    if (!isNonNegativeSafeInteger(applied)) fail(`${path}.applied must be a non-negative integer`);
    if (raw['restoredTier'] !== 'hot') fail(`${path}.restoredTier must be hot`);
    const targetLsn = raw['targetLsn'];
    if (!isNonNegativeSafeInteger(targetLsn)) {
      fail(`${path}.targetLsn must be a non-negative integer`);
    }
    const replayedRecords = raw['replayedRecords'];
    if (!isNonNegativeSafeInteger(replayedRecords)) {
      fail(`${path}.replayedRecords must be a non-negative integer`);
    }
    return Object.freeze({ applied, restoredTier: 'hot', targetLsn, replayedRecords });
  }
  if (operation === 'delete') {
    rejectUnknownFields(raw, DELETE_OUTCOME_KEYS, path, fail);
    requireAllFields(raw, DELETE_OUTCOME_KEYS, path, fail);
    const applied = raw['applied'];
    if (!isNonNegativeSafeInteger(applied)) fail(`${path}.applied must be a non-negative integer`);
    if (raw['physicalRecycle'] !== false) fail(`${path}.physicalRecycle must be false`);
    return Object.freeze({ applied, physicalRecycle: false });
  }
  rejectUnknownFields(raw, RECYCLE_OUTCOME_KEYS, path, fail);
  requireAllFields(raw, RECYCLE_OUTCOME_KEYS, path, fail);
  const recycledRaw = raw['recycled'];
  if (!Array.isArray(recycledRaw)) fail(`${path}.recycled must be an array`);
  const recycled: string[] = [];
  for (let index = 0; index < recycledRaw.length; index += 1) {
    const entry = recycledRaw[index];
    if (typeof entry !== 'string' || !SNAPSHOT_ID_PATTERN.test(entry)) {
      fail(`${path}.recycled[${index}] must be a snapshot identifier`);
    }
    recycled.push(entry);
  }
  const failed = parseRecycleFailures(raw['failed'], `${path}.failed`, fail);
  return Object.freeze({
    recycled: Object.freeze(recycled),
    failed,
  });
}

function matchesOperationShape(
  operation: SnapshotApprovalOperation,
  snapshotId: unknown,
  targetLsn: unknown,
): boolean {
  if (operation === 'recycle') return snapshotId === null && targetLsn === null;
  if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) return false;
  if (operation === 'delete') return targetLsn === null;
  return targetLsn === null || isNonNegativeSafeInteger(targetLsn);
}

function parsePersistedRecord(
  raw: unknown,
  position: number,
  nextSequence: number,
): SnapshotApprovalRecord {
  const path = `approvals[${position}]`;
  if (!isPlainObject(raw)) stateCorrupt(`${path} must be an object`);
  rejectUnknownFields(raw, RECORD_KEYS, path, stateCorrupt);
  requireAllFields(raw, RECORD_KEYS, path, stateCorrupt);
  const approvalId = raw['approvalId'];
  if (
    typeof approvalId !== 'string' ||
    !SNAPSHOT_APPROVAL_ID_PATTERN.test(approvalId) ||
    Number(approvalId.slice(1)) >= nextSequence
  ) {
    stateCorrupt(`${path}.approvalId is not a valid approval identifier`);
  }
  const tenant = raw['tenant'];
  if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
    stateCorrupt(`${path}.tenant must be a non-empty string`);
  }
  const operation = raw['operation'];
  if (
    typeof operation !== 'string' ||
    !(SNAPSHOT_APPROVAL_OPERATIONS as readonly string[]).includes(operation)
  ) {
    stateCorrupt(`${path}.operation is not a supported operation`);
  }
  const snapshotId = raw['snapshotId'];
  const targetLsn = raw['targetLsn'];
  if (!matchesOperationShape(operation as SnapshotApprovalOperation, snapshotId, targetLsn)) {
    stateCorrupt(`${path} identifiers do not match operation ${operation}`);
  }
  const requestDigest = raw['requestDigest'];
  if (typeof requestDigest !== 'string' || !DIGEST_PATTERN.test(requestDigest)) {
    stateCorrupt(`${path}.requestDigest must be a SHA-256 hex digest`);
  }
  const requestedBy = raw['requestedBy'];
  if (!isBoundedString(requestedBy, MAX_ACTOR_LENGTH)) {
    stateCorrupt(`${path}.requestedBy must be a non-empty string`);
  }
  const state = raw['state'];
  if (
    typeof state !== 'string' ||
    !(SNAPSHOT_APPROVAL_PERSISTED_STATES as readonly string[]).includes(state)
  ) {
    stateCorrupt(`${path}.state is not a supported state`);
  }
  const createdAt = raw['createdAt'];
  if (!isIsoTimestamp(createdAt)) stateCorrupt(`${path}.createdAt must be an ISO timestamp`);
  const expiresAt = raw['expiresAt'];
  if (expiresAt !== null) {
    if (!isIsoTimestamp(expiresAt) || Date.parse(expiresAt) <= Date.parse(createdAt)) {
      stateCorrupt(`${path}.expiresAt must be an ISO timestamp after createdAt`);
    }
  }
  const decidedAt = raw['decidedAt'];
  if (decidedAt !== null) {
    if (!isIsoTimestamp(decidedAt) || Date.parse(decidedAt) < Date.parse(createdAt)) {
      stateCorrupt(`${path}.decidedAt must be an ISO timestamp at or after createdAt`);
    }
  }
  const decidedBy = raw['decidedBy'];
  if (decidedBy !== null && !isBoundedString(decidedBy, MAX_ACTOR_LENGTH)) {
    stateCorrupt(`${path}.decidedBy must be a non-empty string or null`);
  }
  const reason = raw['reason'];
  if (reason !== null && !isBoundedString(reason, SNAPSHOT_APPROVAL_REASON_MAX_LENGTH)) {
    stateCorrupt(`${path}.reason must be a non-empty bounded string or null`);
  }
  const error = raw['error'] === null ? null : parseFailure(raw['error'], `${path}.error`, stateCorrupt);
  const result =
    raw['result'] === null
      ? null
      : parseOutcome(raw['result'], operation as SnapshotApprovalOperation, `${path}.result`, stateCorrupt);
  if (state === 'pending') {
    if (decidedAt !== null || decidedBy !== null || reason !== null || error !== null || result !== null) {
      stateCorrupt(`${path} pending approval must not carry a decision`);
    }
  } else if (state === 'completed') {
    if (decidedAt === null || decidedBy === null) {
      stateCorrupt(`${path} completed approval requires a decider`);
    }
    if (result === null || error !== null) {
      stateCorrupt(`${path} completed approval requires a result and no error`);
    }
  } else if (state === 'failed') {
    if (decidedAt === null || decidedBy === null) {
      stateCorrupt(`${path} failed approval requires a decider`);
    }
    if (error === null || result !== null) {
      stateCorrupt(`${path} failed approval requires an error and no result`);
    }
  } else {
    if (decidedAt === null || decidedBy === null) {
      stateCorrupt(`${path} rejected approval requires a decider`);
    }
    if (error !== null || result !== null) {
      stateCorrupt(`${path} rejected approval must not carry a result`);
    }
  }
  return Object.freeze({
    approvalId,
    tenant,
    operation: operation as SnapshotApprovalOperation,
    snapshotId: snapshotId as string | null,
    targetLsn: targetLsn as number | null,
    requestDigest,
    requestedBy,
    state: state as SnapshotApprovalState,
    createdAt,
    expiresAt,
    decidedAt,
    decidedBy,
    reason,
    error,
    result,
  });
}

function parseApprovalStateDocument(raw: unknown): ParsedApprovalState {
  if (!isPlainObject(raw)) stateCorrupt('approval state must be an object');
  rejectUnknownFields(raw, STATE_KEYS, 'approval state', stateCorrupt);
  const schema = raw['schema'];
  if (
    typeof schema !== 'number' ||
    !(SNAPSHOT_APPROVALS_READABLE_SCHEMAS as readonly number[]).includes(schema)
  ) {
    stateCorrupt('approval state schema is not supported');
  }
  const nextSequence = raw['nextSequence'];
  if (
    typeof nextSequence !== 'number' ||
    !Number.isSafeInteger(nextSequence) ||
    nextSequence < 1
  ) {
    stateCorrupt('approval state nextSequence must be a positive safe integer');
  }
  const approvals = raw['approvals'];
  if (!Array.isArray(approvals)) stateCorrupt('approval state approvals must be an array');
  if (approvals.length > MAX_SNAPSHOT_APPROVALS) {
    stateCorrupt('approval state exceeds the approval limit');
  }
  const parsed: SnapshotApprovalRecord[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < approvals.length; index += 1) {
    const approval = parsePersistedRecord(approvals[index], index, nextSequence);
    if (identities.has(approval.approvalId)) {
      stateCorrupt(`approval state contains duplicate ${approval.approvalId}`);
    }
    identities.add(approval.approvalId);
    parsed.push(approval);
  }
  return { nextSequence, approvals: Object.freeze(parsed) };
}

/** Validate the closed approve or reject request body. */
export function parseSnapshotApprovalDecideBody(body: unknown): SnapshotApprovalDecisionBody {
  if (body === undefined) return Object.freeze({ reason: null });
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  rejectUnknownFields(body, SNAPSHOT_APPROVAL_DECIDE_BODY_KEYS, 'body', invalid);
  const reason = body['reason'];
  if (reason === undefined || reason === null) return Object.freeze({ reason: null });
  if (!isBoundedString(reason, SNAPSHOT_APPROVAL_REASON_MAX_LENGTH)) {
    invalid('body.reason must be a non-empty string or null');
  }
  return Object.freeze({ reason });
}

/** Validate server approval options and resolve defaults. */
export function parseSnapshotApprovalsOptions(value: unknown): ResolvedSnapshotApprovalsOptions {
  if (value === undefined) {
    return Object.freeze({
      operations: new Set<SnapshotApprovalOperation>(),
      ttlMs: DEFAULT_SNAPSHOT_APPROVAL_TTL_MS,
      approvers: null,
      forbidSelfApproval: false,
      nowMs: () => Date.now(),
    });
  }
  if (!isPlainObject(value)) throw new ConfigError('snapshotApprovals', 'must be an object');
  const allowed = ['operations', 'ttlMs', 'approvers', 'forbidSelfApproval', 'now'];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new ConfigError('snapshotApprovals', `option ${key} is not supported`);
    }
  }
  const operations = new Set<SnapshotApprovalOperation>();
  const rawOperations = value['operations'];
  if (rawOperations !== undefined) {
    if (!Array.isArray(rawOperations)) {
      throw new ConfigError('snapshotApprovals.operations', 'must be an array');
    }
    for (const entry of rawOperations) {
      if (
        typeof entry !== 'string' ||
        !(SNAPSHOT_APPROVAL_OPERATIONS as readonly string[]).includes(entry)
      ) {
        throw new ConfigError(
          'snapshotApprovals.operations',
          'entries must be restore, delete or recycle',
        );
      }
      operations.add(entry as SnapshotApprovalOperation);
    }
  }
  let ttlMs: number | null = DEFAULT_SNAPSHOT_APPROVAL_TTL_MS;
  const rawTtl = value['ttlMs'];
  if (rawTtl === null) {
    ttlMs = null;
  } else if (rawTtl !== undefined) {
    if (
      !isIntegerInRange(
        rawTtl,
        MIN_SNAPSHOT_APPROVAL_TTL_MS,
        MAX_SNAPSHOT_APPROVAL_TTL_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.ttlMs',
        `must be null or an integer in [${MIN_SNAPSHOT_APPROVAL_TTL_MS}, ${MAX_SNAPSHOT_APPROVAL_TTL_MS}]`,
      );
    }
    ttlMs = rawTtl;
  }
  let approvers: Set<string> | null = null;
  const rawApprovers = value['approvers'];
  if (rawApprovers !== undefined) {
    if (!Array.isArray(rawApprovers) || rawApprovers.length === 0) {
      throw new ConfigError('snapshotApprovals.approvers', 'must be a non-empty array');
    }
    approvers = new Set<string>();
    for (const entry of rawApprovers) {
      if (!isBoundedString(entry, MAX_ACTOR_LENGTH)) {
        throw new ConfigError(
          'snapshotApprovals.approvers',
          'entries must be non-empty strings',
        );
      }
      approvers.add(entry);
    }
  }
  let forbidSelfApproval = false;
  const rawForbid = value['forbidSelfApproval'];
  if (rawForbid !== undefined) {
    if (typeof rawForbid !== 'boolean') {
      throw new ConfigError('snapshotApprovals.forbidSelfApproval', 'must be a boolean');
    }
    forbidSelfApproval = rawForbid;
  }
  let nowMs: () => number = () => Date.now();
  const rawNow = value['now'];
  if (rawNow !== undefined) {
    if (typeof rawNow !== 'function') {
      throw new ConfigError('snapshotApprovals.now', 'must be a function');
    }
    nowMs = rawNow as () => number;
  }
  return Object.freeze({ operations, ttlMs, approvers, forbidSelfApproval, nowMs });
}

/** Stable SHA-256 digest binding an approval to its exact request parameters. */
export function snapshotApprovalRequestDigest(
  operation: SnapshotApprovalOperation,
  tenant: string,
  snapshotId: string | null,
  targetLsn: number | null,
): string {
  return createHash('sha256')
    .update(canonicalJson({ operation, tenant, snapshotId, targetLsn }), 'utf8')
    .digest('hex');
}

/** Project the derived `expired` state for a pending record past its TTL. */
export function projectSnapshotApproval(
  record: SnapshotApprovalRecord,
  nowMs: number,
): SnapshotApprovalRecord {
  if (record.state !== 'pending' || record.expiresAt === null) return record;
  if (!Number.isFinite(nowMs)) return record;
  if (Date.parse(record.expiresAt) > nowMs) return record;
  return Object.freeze({ ...record, state: 'expired' });
}

/** Enforce the configured approver allowlist and self-approval ban. */
export function assertSnapshotApprovalDecider(
  record: SnapshotApprovalRecord,
  actor: string,
  options: ResolvedSnapshotApprovalsOptions,
): void {
  if (options.approvers !== null && !options.approvers.has(actor)) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_FORBIDDEN',
      `actor ${actor} is not in the approver allowlist`,
      { approvalId: record.approvalId, actor },
    );
  }
  if (options.forbidSelfApproval && record.requestedBy === actor) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_FORBIDDEN',
      `actor ${actor} requested this approval and self-approval is forbidden`,
      { approvalId: record.approvalId, actor },
    );
  }
}

/**
 * Persistent ledger of snapshot operation approvals. Metadata is written
 * atomically with mode `0600`; malformed state is refused at construction.
 */
export class SnapshotApprovalCatalog {
  readonly #approvals = new Map<string, SnapshotApprovalRecord>();
  readonly #file: string | null;
  readonly #nowMs: () => number;
  #nextSequence = 1;

  constructor(options: SnapshotApprovalCatalogOptions = {}) {
    this.#file = options.file ?? null;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    if (this.#file !== null) this.#load(this.#file);
  }

  /** Reserve the next sequential approval identifier. */
  nextApprovalId(): { readonly approvalId: string; readonly sequence: number } {
    const sequence = this.#nextSequence;
    this.#nextSequence = sequence + 1;
    return Object.freeze({ approvalId: `a${sequence}`, sequence });
  }

  /** Open a pending approval record for one destructive operation. */
  create(input: SnapshotApprovalCreateInput): SnapshotApprovalRecord {
    if (!isBoundedString(input.tenant, MAX_TENANT_LENGTH)) {
      invalid('approval tenant must be a non-empty string');
    }
    if (
      !(SNAPSHOT_APPROVAL_OPERATIONS as readonly string[]).includes(input.operation)
    ) {
      invalid(`approval operation ${String(input.operation)} is not supported`);
    }
    if (!matchesOperationShape(input.operation, input.snapshotId, input.targetLsn)) {
      invalid(`approval identifiers do not match operation ${input.operation}`);
    }
    if (!isBoundedString(input.requestedBy, MAX_ACTOR_LENGTH)) {
      invalid('approval requestedBy must be a non-empty string');
    }
    if (
      input.ttlMs !== null &&
      !isIntegerInRange(input.ttlMs, MIN_SNAPSHOT_APPROVAL_TTL_MS, MAX_SNAPSHOT_APPROVAL_TTL_MS)
    ) {
      invalid('approval ttlMs is out of range');
    }
    const nowMs = this.#nowMs();
    if (!Number.isFinite(nowMs)) invalid('approval clock must be a finite millisecond value');
    const evicted = this.#evict(nowMs);
    if (this.#approvals.size >= MAX_SNAPSHOT_APPROVALS) {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_LIMIT',
        'snapshot approval catalog is full of pending requests',
      );
    }
    const { approvalId, sequence } = this.nextApprovalId();
    const createdAt = new Date(nowMs).toISOString();
    const record: SnapshotApprovalRecord = Object.freeze({
      approvalId,
      tenant: input.tenant,
      operation: input.operation,
      snapshotId: input.snapshotId,
      targetLsn: input.targetLsn,
      requestDigest: snapshotApprovalRequestDigest(
        input.operation,
        input.tenant,
        input.snapshotId,
        input.targetLsn,
      ),
      requestedBy: input.requestedBy,
      state: 'pending',
      createdAt,
      expiresAt: input.ttlMs === null ? null : new Date(nowMs + input.ttlMs).toISOString(),
      decidedAt: null,
      decidedBy: null,
      reason: null,
      error: null,
      result: null,
    });
    this.#approvals.set(approvalId, record);
    try {
      this.#persist();
    } catch (error) {
      this.#approvals.delete(approvalId);
      this.#nextSequence = sequence;
      if (evicted !== null) this.#approvals.set(evicted.approvalId, evicted);
      throw error;
    }
    return record;
  }

  /** Approvals of one tenant ordered by identifier sequence. */
  list(
    tenant: string,
    query: SnapshotApprovalListQuery = {},
  ): readonly SnapshotApprovalRecord[] {
    const state = query.state ?? 'all';
    if (!(SNAPSHOT_APPROVAL_LIST_STATES as readonly string[]).includes(state)) {
      invalid(`approval state filter ${String(state)} is not supported`);
    }
    const limit = query.limit;
    if (limit !== undefined && !isIntegerInRange(limit, 1, MAX_SNAPSHOT_APPROVALS)) {
      invalid(`approval list limit must be an integer in [1, ${MAX_SNAPSHOT_APPROVALS}]`);
    }
    const nowMs = this.#nowMs();
    const records: SnapshotApprovalRecord[] = [];
    for (const record of this.#approvals.values()) {
      if (record.tenant !== tenant) continue;
      const projected = projectSnapshotApproval(record, nowMs);
      if (state !== 'all' && projected.state !== state) continue;
      records.push(projected);
    }
    records.sort(
      (left, right) =>
        Number(left.approvalId.slice(1)) - Number(right.approvalId.slice(1)),
    );
    const sliced = limit === undefined ? records : records.slice(Math.max(0, records.length - limit));
    return Object.freeze(sliced);
  }

  /** One approval visible to `tenant`, or `null`. */
  get(tenant: string, approvalId: string): SnapshotApprovalRecord | null {
    if (!SNAPSHOT_APPROVAL_ID_PATTERN.test(approvalId)) return null;
    const record = this.#approvals.get(approvalId);
    if (record === undefined) return null;
    if (record.tenant !== tenant) return null;
    return projectSnapshotApproval(record, this.#nowMs());
  }

  /**
   * Settle a pending approval exactly once. A missing or foreign approval
   * answers `E_NOT_FOUND`; an expired or already-decided one answers
   * `E_SNAPSHOT_APPROVAL_STATE` with the projected state in context.
   */
  decide(input: SnapshotApprovalDecideInput): SnapshotApprovalRecord {
    if (!isBoundedString(input.actor, MAX_ACTOR_LENGTH)) {
      invalid('approval actor must be a non-empty string');
    }
    if (
      input.reason !== null &&
      !isBoundedString(input.reason, SNAPSHOT_APPROVAL_REASON_MAX_LENGTH)
    ) {
      invalid('approval reason must be a non-empty bounded string or null');
    }
    const record = this.get(input.tenant, input.approvalId);
    if (record === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot approval ${input.approvalId} not found`, {
        approvalId: input.approvalId,
      });
    }
    if (record.state !== 'pending') {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_STATE',
        `snapshot approval ${input.approvalId} is ${record.state}`,
        { approvalId: input.approvalId, state: record.state },
      );
    }
    const nowMs = this.#nowMs();
    if (!Number.isFinite(nowMs)) invalid('approval clock must be a finite millisecond value');
    let state: SnapshotApprovalState;
    let error: SnapshotApprovalFailure | null = null;
    let result: SnapshotApprovalOutcome | null = null;
    if (input.settlement.decision === 'reject') {
      state = 'rejected';
    } else if ('failure' in input.settlement) {
      state = 'failed';
      error = parseFailure(input.settlement.failure, 'failure', invalid);
    } else {
      state = 'completed';
      result = parseOutcome(input.settlement.result, record.operation, 'result', invalid);
    }
    const updated: SnapshotApprovalRecord = Object.freeze({
      ...record,
      state,
      decidedAt: new Date(nowMs).toISOString(),
      decidedBy: input.actor,
      reason: input.reason,
      error,
      result,
    });
    const previous = this.#approvals.get(input.approvalId)!;
    this.#approvals.set(input.approvalId, updated);
    try {
      this.#persist();
    } catch (thrown) {
      this.#approvals.set(input.approvalId, previous);
      throw thrown;
    }
    return updated;
  }

  #evict(nowMs: number): SnapshotApprovalRecord | null {
    if (this.#approvals.size < MAX_SNAPSHOT_APPROVALS) return null;
    const ordered = [...this.#approvals.values()].sort(
      (left, right) =>
        Number(left.approvalId.slice(1)) - Number(right.approvalId.slice(1)),
    );
    for (const record of ordered) {
      if (projectSnapshotApproval(record, nowMs).state === 'pending') continue;
      this.#approvals.delete(record.approvalId);
      return record;
    }
    return null;
  }

  #load(file: string): void {
    if (!existsSync(file)) return;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_STORE_FAILED',
        `snapshot approval state could not be read: ${snapshotApprovalFailure(error).message}`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return stateCorrupt('snapshot approval state is not valid JSON');
    }
    const parsed = parseApprovalStateDocument(raw);
    this.#nextSequence = parsed.nextSequence;
    for (const approval of parsed.approvals) {
      this.#approvals.set(approval.approvalId, approval);
    }
  }

  #persist(): void {
    if (this.#file === null) return;
    const approvals = [...this.#approvals.values()].sort(
      (left, right) =>
        Number(left.approvalId.slice(1)) - Number(right.approvalId.slice(1)),
    );
    const text = canonicalJson({
      schema: SNAPSHOT_APPROVALS_SCHEMA,
      nextSequence: this.#nextSequence,
      approvals,
    });
    const temporary = `${this.#file}.tmp`;
    try {
      writeFileSync(temporary, text, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.#file);
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_STORE_FAILED',
        `snapshot approval state could not be persisted: ${snapshotApprovalFailure(error).message}`,
      );
    }
  }
}

/** Normalize an approval execution failure into a structured error record. */
export function snapshotApprovalFailure(error: unknown): SnapshotApprovalFailure {
  if (error instanceof NovaError) {
    return Object.freeze({ code: error.code, message: error.message });
  }
  return Object.freeze({
    code: 'E_INTERNAL',
    message: error instanceof Error ? error.message : String(error),
  });
}
