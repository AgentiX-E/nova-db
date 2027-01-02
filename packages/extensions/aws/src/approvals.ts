import { createHash } from 'node:crypto';
import { AWS_CONNECTOR_KINDS, type AwsConnectorKind } from './credentials.ts';
import {
  AWS_CONNECTOR_ID_PATTERN,
  AWS_PUSH_APPROVAL_GROUP_PATTERN,
  MAX_AWS_PUSH_APPROVAL_GROUP_MEMBERS,
  MAX_AWS_PUSH_APPROVAL_GROUPS,
} from './connectors.ts';
import { NovaError } from './errors.ts';

export const AWS_PUSH_APPROVAL_STATES = [
  'pending',
  'approved',
  'completed',
  'failed',
  'rejected',
  'expired',
] as const;
export type AwsPushApprovalState = (typeof AWS_PUSH_APPROVAL_STATES)[number];

export const AWS_PUSH_APPROVAL_EVENTS = [
  'requested',
  'approved',
  'rejected',
  'completed',
  'failed',
  'expired',
] as const;
export type AwsPushApprovalEvent = (typeof AWS_PUSH_APPROVAL_EVENTS)[number];

export const MAX_AWS_PUSH_APPROVALS = 128;
export const MAX_AWS_PUSH_APPROVAL_ITEMS = 100;
export const MAX_AWS_PUSH_APPROVAL_REASON = 512;
export const MAX_AWS_PUSH_APPROVAL_ACTOR = 256;
export const MAX_AWS_PUSH_APPROVAL_HISTORY = 8;
export const DEFAULT_AWS_PUSH_APPROVAL_LIMIT = 50;
export const DEFAULT_AWS_PUSH_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_AWS_PUSH_APPROVAL_TTL_MS = 1000;
export const MAX_AWS_PUSH_APPROVAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MIN_AWS_PUSH_APPROVAL_QUORUM = 1;
export const MAX_AWS_PUSH_APPROVAL_QUORUM = 5;
export const MAX_AWS_PUSH_APPROVERS = 64;
export const MAX_AWS_PUSH_APPROVAL_AUDIT = 512;
export const DEFAULT_AWS_PUSH_APPROVAL_AUDIT_LIMIT = 100;
export const MAX_AWS_PUSH_APPROVAL_AUDIT_LIMIT = 200;
export const AWS_PUSH_APPROVAL_AUDIT_GENESIS = '0'.repeat(64);
export const AWS_PUSH_APPROVAL_AUDIT_FORMATS = ['json', 'jsonl', 'csv'] as const;
export type AwsPushApprovalAuditFormat = (typeof AWS_PUSH_APPROVAL_AUDIT_FORMATS)[number];
export const AWS_PUSH_APPROVAL_AUDIT_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
export const AWS_PUSH_APPROVAL_ID_PATTERN = /^awspush-[1-9][0-9]{0,9}$/;

const APPROVED_INTERRUPTED: AwsPushApprovalFailure = Object.freeze({
  code: 'E_AWS_CONNECTOR_FAILED',
  detail: 'approved push did not complete before the process stopped',
});

export interface AwsPushApprovalResult {
  readonly applied: number;
  readonly degraded: boolean;
}

export interface AwsPushApprovalFailure {
  readonly code: string;
  readonly detail: string;
}

/** One named approval group: a reusable pool of principals. */
export interface AwsPushApprovalGroup {
  readonly name: string;
  readonly members: readonly string[];
}

/** One recorded step of an approval's lifecycle. */
export interface AwsPushApprovalHistoryEntry {
  readonly event: AwsPushApprovalEvent;
  readonly at: number;
  readonly actor: string | null;
  readonly reason: string | null;
}

/** One distinct principal's grant towards a push approval's quorum. */
export interface AwsPushApprovalGrant {
  readonly actor: string;
  readonly at: number;
  readonly reason: string | null;
}

/** Chain link identifying the newest audit entry, including trimmed entries. */
export interface AwsPushApprovalAuditAnchor {
  readonly seq: number;
  readonly digest: string;
}

/** One hash-chained lifecycle event recorded for a push approval. */
export interface AwsPushApprovalAuditEntry {
  readonly seq: number;
  readonly at: number;
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: AwsConnectorKind;
  readonly event: AwsPushApprovalEvent;
  readonly state: AwsPushApprovalState;
  readonly actor: string | null;
  readonly reason: string | null;
  readonly prev: string;
  readonly digest: string;
}

/**
 * Persisted audit chain: the retained entries plus the anchor of the trimmed
 * prefix so verification can resume at the first retained entry.
 */
export interface AwsPushApprovalAuditLog {
  readonly anchor: AwsPushApprovalAuditAnchor | null;
  readonly entries: readonly AwsPushApprovalAuditEntry[];
  /** False when a schema 4 or 5 snapshot carried no usable audit log. */
  readonly intact: boolean;
}

/** Closed query for the audit trail listing route. */
export interface AwsPushApprovalAuditQuery {
  readonly approvalId?: string;
  readonly event?: AwsPushApprovalEvent;
  readonly after?: number;
  readonly limit?: number;
}

/** One page of audit entries; `matched` counts entries past the cursor. */
export interface AwsPushApprovalAuditPage {
  readonly entries: readonly AwsPushApprovalAuditEntry[];
  readonly nextAfter: number | null;
  readonly matched: number;
  readonly head: AwsPushApprovalAuditAnchor | null;
  readonly anchor: AwsPushApprovalAuditAnchor | null;
  readonly intact: boolean;
}

/** Result of recomputing one audit chain segment from its anchor. */
export interface AwsPushApprovalAuditVerification {
  readonly valid: boolean;
  readonly checked: number;
  readonly head: AwsPushApprovalAuditAnchor | null;
  readonly anchor: AwsPushApprovalAuditAnchor | null;
  readonly brokenAt: number | null;
  readonly reason: string | null;
}

export interface AwsPushApprovalRecord {
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: AwsConnectorKind;
  readonly state: AwsPushApprovalState;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly quorum: number;
  /** Per-approval approver allowlist override; null inherits the ledger allowlist. */
  readonly approvers: readonly string[] | null;
  /** Named approval groups expanded from the ledger registry; null when none apply. */
  readonly groups: readonly string[] | null;
  readonly reason: string | null;
  readonly decisionReason: string | null;
  readonly items: readonly unknown[];
  readonly approvals: readonly AwsPushApprovalGrant[];
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly result: AwsPushApprovalResult | null;
  readonly error: AwsPushApprovalFailure | null;
  readonly history: readonly AwsPushApprovalHistoryEntry[];
}

/** Public projection: the stored items stay private and only their count is exposed. */
export interface AwsPushApprovalView {
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: AwsConnectorKind;
  readonly state: AwsPushApprovalState;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly quorum: number;
  readonly reason: string | null;
  readonly decisionReason: string | null;
  readonly itemCount: number;
  readonly groups: readonly string[] | null;
  readonly approvals: readonly AwsPushApprovalGrant[];
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly result: AwsPushApprovalResult | null;
  readonly error: AwsPushApprovalFailure | null;
  readonly history: readonly AwsPushApprovalHistoryEntry[];
}

export interface AwsPushApprovalCreateInput {
  readonly connectorId: string;
  readonly connectorKind: AwsConnectorKind;
  readonly requestedBy: string;
  readonly reason: string | null;
  readonly items: readonly unknown[];
  /** Per-approval quorum override (1-5); defaults to the ledger quorum. */
  readonly quorum?: number;
  /** Per-approval approver allowlist override; omitted inherits the ledger allowlist. */
  readonly approvers?: readonly string[];
  /** Per-approval approval group names from the ledger registry; omitted applies none. */
  readonly groups?: readonly string[];
  /** Per-approval lifetime override in milliseconds; defaults to the ledger TTL. */
  readonly ttlMs?: number;
}

export interface AwsPushApprovalQuery {
  readonly state?: AwsPushApprovalState;
  readonly connectorId?: string;
  readonly limit?: number;
}

export interface AwsPushApprovalSnapshot {
  readonly schema: 6;
  readonly nextSeq: number;
  readonly approvals: readonly AwsPushApprovalRecord[];
  readonly audit: AwsPushApprovalAuditLog;
}

export interface AwsPushApprovalLedger {
  request(input: AwsPushApprovalCreateInput): AwsPushApprovalRecord;
  list(query?: AwsPushApprovalQuery): readonly AwsPushApprovalView[];
  get(approvalId: string): AwsPushApprovalView | null;
  claim(approvalId: string, actor: string, decisionReason: string | null): AwsPushApprovalRecord;
  reject(approvalId: string, actor: string, decisionReason: string | null): AwsPushApprovalView;
  complete(approvalId: string, result: AwsPushApprovalResult): AwsPushApprovalView;
  fail(approvalId: string, error: AwsPushApprovalFailure): AwsPushApprovalView;
  audit(query?: AwsPushApprovalAuditQuery): AwsPushApprovalAuditPage;
  verifyAudit(): AwsPushApprovalAuditVerification;
  snapshot(): AwsPushApprovalSnapshot;
}

export interface CreateAwsPushApprovalsOptions {
  readonly now?: () => number;
  /** Lifetime of one pending approval; defaults to 24 hours. */
  readonly ttlMs?: number;
  /** Distinct approvers one approval requires; defaults to 1. */
  readonly quorum?: number;
  /** Optional approver allowlist; empty or omitted accepts every principal. */
  readonly approvers?: readonly string[];
  /** Named approval groups connectors may reference by name. */
  readonly groups?: readonly AwsPushApprovalGroup[];
  readonly snapshot?: unknown;
  readonly onChange?: (snapshot: AwsPushApprovalSnapshot) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isState(value: unknown): value is AwsPushApprovalState {
  return typeof value === 'string' && (AWS_PUSH_APPROVAL_STATES as readonly string[]).includes(value);
}

function isEvent(value: unknown): value is AwsPushApprovalEvent {
  return typeof value === 'string' && (AWS_PUSH_APPROVAL_EVENTS as readonly string[]).includes(value);
}

function isKind(value: unknown): value is AwsConnectorKind {
  return typeof value === 'string' && (AWS_CONNECTOR_KINDS as readonly string[]).includes(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseResult(value: unknown): AwsPushApprovalResult | null {
  if (value === null) return null;
  if (!isRecord(value)) return null;
  const applied = value['applied'];
  const degraded = value['degraded'];
  if (typeof applied !== 'number' || !Number.isSafeInteger(applied) || applied < 0) return null;
  if (typeof degraded !== 'boolean') return null;
  return Object.freeze({ applied, degraded });
}

function parseFailure(value: unknown): AwsPushApprovalFailure | null {
  if (value === null) return null;
  if (!isRecord(value)) return null;
  const code = value['code'];
  const detail = value['detail'];
  if (typeof code !== 'string' || code.length === 0 || code.length > 64) return null;
  if (typeof detail !== 'string' || detail.length > 1024) return null;
  return Object.freeze({ code, detail });
}

function parseStoredString(value: unknown, maxLength: number): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return undefined;
  return value;
}

function entry(
  event: AwsPushApprovalEvent,
  at: number,
  actor: string | null,
  reason: string | null,
): AwsPushApprovalHistoryEntry {
  return Object.freeze({ event, at, actor, reason });
}

function appendHistory(
  history: readonly AwsPushApprovalHistoryEntry[],
  next: AwsPushApprovalHistoryEntry,
): readonly AwsPushApprovalHistoryEntry[] {
  const combined = [...history, next];
  const bounded =
    combined.length > MAX_AWS_PUSH_APPROVAL_HISTORY
      ? combined.slice(combined.length - MAX_AWS_PUSH_APPROVAL_HISTORY)
      : combined;
  return Object.freeze(bounded);
}

function parseHistoryEntry(value: unknown): AwsPushApprovalHistoryEntry | null {
  if (!isRecord(value)) return null;
  const event = value['event'];
  if (!isEvent(event)) return null;
  const at = value['at'];
  if (!isTimestamp(at)) return null;
  const actor = parseStoredString(value['actor'], MAX_AWS_PUSH_APPROVAL_ACTOR);
  if (actor === undefined) return null;
  const reason = parseStoredString(value['reason'], MAX_AWS_PUSH_APPROVAL_REASON);
  if (reason === undefined) return null;
  return Object.freeze({ event, at, actor, reason });
}

function parseStoredHistory(value: unknown): readonly AwsPushApprovalHistoryEntry[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_AWS_PUSH_APPROVAL_HISTORY) {
    return null;
  }
  const entries: AwsPushApprovalHistoryEntry[] = [];
  for (const raw of value) {
    const parsed = parseHistoryEntry(raw);
    if (parsed === null) return null;
    entries.push(parsed);
  }
  return Object.freeze(entries);
}

function isQuorum(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_AWS_PUSH_APPROVAL_QUORUM &&
    value <= MAX_AWS_PUSH_APPROVAL_QUORUM
  );
}

function parseGrant(value: unknown): AwsPushApprovalGrant | null {
  if (!isRecord(value)) return null;
  const actor = parseStoredString(value['actor'], MAX_AWS_PUSH_APPROVAL_ACTOR);
  if (actor === null || actor === undefined) return null;
  const at = value['at'];
  if (!isTimestamp(at)) return null;
  const reason = parseStoredString(value['reason'], MAX_AWS_PUSH_APPROVAL_REASON);
  if (reason === undefined) return null;
  return Object.freeze({ actor, at, reason });
}

/** Validate a stored quorum grant list; every grant needs a distinct actor. */
function parseStoredGrants(value: unknown, quorum: number): readonly AwsPushApprovalGrant[] | null {
  if (!Array.isArray(value) || value.length > quorum) return null;
  const grants: AwsPushApprovalGrant[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const grant = parseGrant(raw);
    if (grant === null || seen.has(grant.actor)) return null;
    seen.add(grant.actor);
    grants.push(grant);
  }
  return Object.freeze(grants);
}

interface LegacyFields {
  readonly state: AwsPushApprovalState;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly reason: string | null;
  readonly decisionReason: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
}

/** Rebuild a decision history for schema 1 records written before history existed. */
function legacyHistory(fields: LegacyFields): readonly AwsPushApprovalHistoryEntry[] {
  const history = [entry('requested', fields.requestedAt, fields.requestedBy, fields.reason)];
  if (fields.state === 'pending') return Object.freeze(history);
  const decidedAt = fields.decidedAt!;
  if (fields.state === 'rejected') {
    history.push(entry('rejected', decidedAt, fields.decidedBy, fields.decisionReason));
    return Object.freeze(history);
  }
  history.push(entry('approved', decidedAt, fields.decidedBy, fields.decisionReason));
  if (fields.state === 'completed') {
    history.push(entry('completed', decidedAt, fields.decidedBy, null));
  } else if (fields.state === 'failed' || fields.state === 'approved') {
    history.push(entry('failed', decidedAt, fields.decidedBy, null));
  }
  return Object.freeze(history);
}

function parseStoredApprovers(value: unknown): readonly string[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_AWS_PUSH_APPROVERS) return undefined;
  const approvers: string[] = [];
  for (const raw of value) {
    if (
      typeof raw !== 'string' ||
      raw.trim().length === 0 ||
      raw.length > MAX_AWS_PUSH_APPROVAL_ACTOR
    ) {
      return undefined;
    }
    if (approvers.includes(raw)) return undefined;
    approvers.push(raw);
  }
  return Object.freeze(approvers);
}

function isGroupName(value: unknown): value is string {
  return typeof value === 'string' && AWS_PUSH_APPROVAL_GROUP_PATTERN.test(value);
}

/** Validate the ledger's named approval group registry; groups are frozen in place. */
function normalizeApprovalGroups(value: unknown): readonly AwsPushApprovalGroup[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > MAX_AWS_PUSH_APPROVAL_GROUPS) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `groups must be an array of at most ${MAX_AWS_PUSH_APPROVAL_GROUPS} approval groups`,
      { field: 'groups' },
    );
  }
  const groups: AwsPushApprovalGroup[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) {
      throw new NovaError(
        'E_AWS_BAD_APPROVAL',
        'each approval group must be an object with name and members',
        { field: 'groups' },
      );
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'name' && key !== 'members') {
        throw new NovaError('E_AWS_BAD_APPROVAL', `approval group field ${key} is not declared`, {
          field: 'groups',
          group: key,
        });
      }
    }
    const name = raw['name'];
    if (!isGroupName(name)) {
      throw new NovaError(
        'E_AWS_BAD_APPROVAL',
        'approval group name must match [a-z][a-z0-9-]{0,31}',
        { field: 'groups' },
      );
    }
    if (groups.some((group) => group.name === name)) {
      throw new NovaError('E_AWS_BAD_APPROVAL', `approval group ${name} is duplicated`, {
        field: 'groups',
        group: name,
      });
    }
    const membersRaw = raw['members'];
    if (
      !Array.isArray(membersRaw) ||
      membersRaw.length === 0 ||
      membersRaw.length > MAX_AWS_PUSH_APPROVAL_GROUP_MEMBERS
    ) {
      throw new NovaError(
        'E_AWS_BAD_APPROVAL',
        `approval group ${name} members must be an array of between 1 and ${MAX_AWS_PUSH_APPROVAL_GROUP_MEMBERS} principals`,
        { field: 'groups', group: name },
      );
    }
    const members: string[] = [];
    for (const member of membersRaw) {
      if (
        typeof member !== 'string' ||
        member.trim().length === 0 ||
        member.length > MAX_AWS_PUSH_APPROVAL_ACTOR
      ) {
        throw new NovaError(
          'E_AWS_BAD_APPROVAL',
          `approval group ${name} members must be non-empty strings of at most ${MAX_AWS_PUSH_APPROVAL_ACTOR} characters`,
          { field: 'groups', group: name },
        );
      }
      if (members.includes(member)) {
        throw new NovaError(
          'E_AWS_BAD_APPROVAL',
          `approval group ${name} members must not contain duplicates`,
          { field: 'groups', group: name },
        );
      }
      members.push(member);
    }
    groups.push(Object.freeze({ name, members: Object.freeze(members) }));
  }
  return Object.freeze(groups);
}

/** Validate named groups requested for one approval against the ledger registry. */
function normalizeRequestGroups(
  value: unknown,
  registry: readonly AwsPushApprovalGroup[],
): readonly string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_AWS_PUSH_APPROVAL_GROUPS) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `groups must be an array of between 1 and ${MAX_AWS_PUSH_APPROVAL_GROUPS} approval group names`,
      { field: 'groups' },
    );
  }
  const names: string[] = [];
  for (const raw of value) {
    if (!isGroupName(raw)) {
      throw new NovaError(
        'E_AWS_BAD_APPROVAL',
        'approval group names must match [a-z][a-z0-9-]{0,31}',
        { field: 'groups' },
      );
    }
    if (names.includes(raw)) {
      throw new NovaError(
        'E_AWS_BAD_APPROVAL',
        `approval group ${raw} is listed more than once`,
        { field: 'groups', group: raw },
      );
    }
    if (!registry.some((group) => group.name === raw)) {
      throw new NovaError('E_AWS_BAD_APPROVAL', `approval group ${raw} is not defined`, {
        field: 'groups',
        group: raw,
      });
    }
    names.push(raw);
  }
  return Object.freeze(names);
}

function parseStoredGroups(value: unknown): readonly string[] | null | undefined {
  if (value === null) return null;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_AWS_PUSH_APPROVAL_GROUPS
  ) {
    return undefined;
  }
  const names: string[] = [];
  for (const raw of value) {
    if (!isGroupName(raw)) return undefined;
    if (names.includes(raw)) return undefined;
    names.push(raw);
  }
  return Object.freeze(names);
}

/**
 * Expand explicit approver principals and named groups into one allowlist. A
 * stored group whose definition was removed from the registry contributes no
 * members instead of invalidating the approval.
 */
function expandAllowlist(
  explicit: readonly string[],
  names: readonly string[] | null,
  registry: readonly AwsPushApprovalGroup[],
): readonly string[] {
  if (names === null) return explicit;
  const allowlist = [...explicit];
  for (const name of names) {
    const group = registry.find((entry) => entry.name === name);
    if (group === undefined) continue;
    for (const member of group.members) {
      if (!allowlist.includes(member)) allowlist.push(member);
    }
  }
  return allowlist;
}

function parseStoredRecord(
  value: unknown,
  schema: 1 | 2 | 3 | 4 | 5 | 6,
  settleInterrupted: boolean,
): AwsPushApprovalRecord | null {
  if (!isRecord(value)) return null;
  const approvalId = value['approvalId'];
  if (typeof approvalId !== 'string' || !AWS_PUSH_APPROVAL_ID_PATTERN.test(approvalId)) return null;
  const connectorId = value['connectorId'];
  if (typeof connectorId !== 'string' || !AWS_CONNECTOR_ID_PATTERN.test(connectorId)) return null;
  const connectorKind = value['connectorKind'];
  if (!isKind(connectorKind)) return null;
  const state = value['state'];
  if (!isState(state)) return null;
  if (schema === 1 && state === 'expired') return null;
  const requestedBy = parseStoredString(value['requestedBy'], MAX_AWS_PUSH_APPROVAL_ACTOR);
  if (requestedBy === null || requestedBy === undefined) return null;
  const requestedAt = value['requestedAt'];
  if (!isTimestamp(requestedAt)) return null;
  const reason = parseStoredString(value['reason'], MAX_AWS_PUSH_APPROVAL_REASON);
  if (reason === undefined) return null;
  const decisionReason = parseStoredString(value['decisionReason'], MAX_AWS_PUSH_APPROVAL_REASON);
  if (decisionReason === undefined) return null;
  const items = value['items'];
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_AWS_PUSH_APPROVAL_ITEMS) return null;
  const decidedBy = parseStoredString(value['decidedBy'], MAX_AWS_PUSH_APPROVAL_ACTOR);
  if (decidedBy === undefined) return null;
  const decidedAt = value['decidedAt'];
  if (decidedAt !== null && !isTimestamp(decidedAt)) return null;
  const result = parseResult(value['result']);
  const error = parseFailure(value['error']);
  if ((value['result'] !== null && result === null) || (value['error'] !== null && error === null)) return null;
  if (state === 'pending') {
    if (decidedBy !== null || decidedAt !== null || result !== null || error !== null) return null;
  } else if (state === 'expired') {
    if (decidedBy !== null || decidedAt === null || result !== null || error !== null) return null;
  } else {
    if (decidedBy === null || decidedAt === null) return null;
    if (state === 'approved') {
      if (result !== null || error !== null) return null;
    } else if (state === 'completed') {
      if (result === null || error !== null) return null;
    } else if (state === 'failed') {
      if (error === null || result !== null) return null;
    } else if (result !== null || error !== null) {
      return null;
    }
  }
  let expiresAt: number;
  let history: readonly AwsPushApprovalHistoryEntry[];
  let quorum = 1;
  let recordApprovers: readonly string[] | null = null;
  let recordGroups: readonly string[] | null = null;
  let approvals: readonly AwsPushApprovalGrant[] | undefined;
  if (schema === 1) {
    expiresAt = requestedAt + DEFAULT_AWS_PUSH_APPROVAL_TTL_MS;
    history = legacyHistory({
      state,
      requestedBy,
      requestedAt,
      reason,
      decisionReason,
      decidedBy,
      decidedAt,
    });
  } else {
    const storedExpiresAt = value['expiresAt'];
    if (!isTimestamp(storedExpiresAt)) return null;
    const storedHistory = parseStoredHistory(value['history']);
    if (storedHistory === null) return null;
    expiresAt = storedExpiresAt;
    history = storedHistory;
    if (schema >= 3) {
      const storedQuorum = value['quorum'];
      if (!isQuorum(storedQuorum)) return null;
      const storedGrants = parseStoredGrants(value['approvals'], storedQuorum);
      if (storedGrants === null) return null;
      quorum = storedQuorum;
      approvals = storedGrants;
    }
    if (schema >= 5) {
      const storedApprovers = parseStoredApprovers(value['approvers']);
      if (storedApprovers === undefined) return null;
      recordApprovers = storedApprovers;
    }
    if (schema === 6) {
      const storedGroups = parseStoredGroups(value['groups']);
      if (storedGroups === undefined) return null;
      recordGroups = storedGroups;
    }
  }
  if (approvals === undefined) {
    const approved =
      decidedBy !== null &&
      decidedAt !== null &&
      (state === 'approved' || state === 'completed' || state === 'failed');
    approvals = approved
      ? Object.freeze([Object.freeze({ actor: decidedBy, at: decidedAt, reason: decisionReason })])
      : Object.freeze([]);
  }
  const decided = state === 'approved' || state === 'completed' || state === 'failed';
  if (decided) {
    if (approvals.length !== quorum) return null;
    if (!approvals.some((grant) => grant.actor === decidedBy)) return null;
  } else if (approvals.length >= quorum) {
    return null;
  }
  if (recordApprovers !== null) {
    if (quorum > recordApprovers.length) return null;
    if (approvals.some((grant) => !recordApprovers.includes(grant.actor))) return null;
  }
  const interrupted = settleInterrupted && state === 'approved';
  const normalizedState = interrupted ? 'failed' : state;
  const normalizedError = interrupted ? APPROVED_INTERRUPTED : error;
  if (interrupted && schema !== 1) {
    history = appendHistory(history, entry('failed', decidedAt!, decidedBy, null));
  }
  return Object.freeze({
    approvalId,
    connectorId,
    connectorKind,
    state: normalizedState,
    requestedBy,
    requestedAt,
    expiresAt,
    quorum,
    approvers: recordApprovers,
    groups: recordGroups,
    reason,
    decisionReason,
    items: Object.freeze([...items]),
    approvals,
    decidedBy,
    decidedAt,
    result,
    error: normalizedError === null ? null : Object.freeze(normalizedError),
    history,
  });
}

function sequenceOf(approvalId: string): number {
  return Number(approvalId.slice('awspush-'.length));
}

/**
 * Canonical SHA-256 digest of one audit entry. The preimage is a JSON array
 * with a fixed field order so external verifiers can recompute it without
 * depending on object key order:
 * `[prev, seq, at, approvalId, connectorId, connectorKind, event, state, actor, reason]`.
 */
export function awsPushApprovalAuditDigest(
  entry: Omit<AwsPushApprovalAuditEntry, 'digest'>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        entry.prev,
        entry.seq,
        entry.at,
        entry.approvalId,
        entry.connectorId,
        entry.connectorKind,
        entry.event,
        entry.state,
        entry.actor,
        entry.reason,
      ]),
    )
    .digest('hex');
}

function auditFailure(
  checked: number,
  head: AwsPushApprovalAuditAnchor | null,
  anchor: AwsPushApprovalAuditAnchor | null,
  brokenAt: number,
  reason: string,
): AwsPushApprovalAuditVerification {
  return Object.freeze({ valid: false, checked, head, anchor, brokenAt, reason });
}

/**
 * Verify one audit chain segment against its optional trimmed-prefix anchor.
 * The first checked entry must continue at anchor.seq + 1 and chain from
 * anchor.digest (or from the genesis digest when no anchor exists).
 */
export function verifyAwsPushApprovalAudit(
  entries: readonly AwsPushApprovalAuditEntry[],
  anchor: AwsPushApprovalAuditAnchor | null = null,
): AwsPushApprovalAuditVerification {
  let previous = anchor === null ? AWS_PUSH_APPROVAL_AUDIT_GENESIS : anchor.digest;
  let expectedSeq = anchor === null ? 1 : anchor.seq + 1;
  let head: AwsPushApprovalAuditAnchor | null = anchor;
  let checked = 0;
  for (const entry of entries) {
    if (entry.seq !== expectedSeq) {
      return auditFailure(checked, head, anchor, entry.seq, 'audit sequence gap');
    }
    if (entry.prev !== previous) {
      return auditFailure(checked, head, anchor, entry.seq, 'previous digest mismatch');
    }
    if (awsPushApprovalAuditDigest(entry) !== entry.digest) {
      return auditFailure(checked, head, anchor, entry.seq, 'digest mismatch');
    }
    previous = entry.digest;
    head = Object.freeze({ seq: entry.seq, digest: entry.digest });
    expectedSeq += 1;
    checked += 1;
  }
  return Object.freeze({ valid: true, checked, head, anchor, brokenAt: null, reason: null });
}

function csvField(value: string | number | null): string {
  if (value === null) return '';
  const text = String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

const AUDIT_CSV_COLUMNS = [
  'seq',
  'at',
  'approvalId',
  'connectorId',
  'connectorKind',
  'event',
  'state',
  'actor',
  'reason',
  'prev',
  'digest',
] as const;

/** Render audit entries as newline-delimited JSON, one complete entry per line. */
export function formatAwsPushApprovalAuditJsonl(
  entries: readonly AwsPushApprovalAuditEntry[],
): string {
  if (entries.length === 0) return '';
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

/** Render audit entries as RFC 4180 CSV with a header row. */
export function formatAwsPushApprovalAuditCsv(
  entries: readonly AwsPushApprovalAuditEntry[],
): string {
  const lines: string[] = [AUDIT_CSV_COLUMNS.join(',')];
  for (const entry of entries) {
    lines.push(
      [
        csvField(entry.seq),
        csvField(entry.at),
        csvField(entry.approvalId),
        csvField(entry.connectorId),
        csvField(entry.connectorKind),
        csvField(entry.event),
        csvField(entry.state),
        csvField(entry.actor),
        csvField(entry.reason),
        csvField(entry.prev),
        csvField(entry.digest),
      ].join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

function parseStoredAuditAnchor(value: unknown): AwsPushApprovalAuditAnchor | null | undefined {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return undefined;
  const seq = value['seq'];
  const digest = value['digest'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return undefined;
  if (typeof digest !== 'string' || !AWS_PUSH_APPROVAL_AUDIT_DIGEST_PATTERN.test(digest)) {
    return undefined;
  }
  return Object.freeze({ seq, digest });
}

function parseStoredAuditEntry(value: unknown): AwsPushApprovalAuditEntry | null {
  if (!isRecord(value)) return null;
  const seq = value['seq'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return null;
  const at = value['at'];
  if (!isTimestamp(at)) return null;
  const approvalId = value['approvalId'];
  if (typeof approvalId !== 'string' || !AWS_PUSH_APPROVAL_ID_PATTERN.test(approvalId)) return null;
  const connectorId = value['connectorId'];
  if (typeof connectorId !== 'string' || !AWS_CONNECTOR_ID_PATTERN.test(connectorId)) return null;
  const connectorKind = value['connectorKind'];
  if (!isKind(connectorKind)) return null;
  const event = value['event'];
  if (!isEvent(event)) return null;
  const state = value['state'];
  if (!isState(state)) return null;
  const actor = parseStoredString(value['actor'], MAX_AWS_PUSH_APPROVAL_ACTOR);
  if (actor === undefined) return null;
  const reason = parseStoredString(value['reason'], MAX_AWS_PUSH_APPROVAL_REASON);
  if (reason === undefined) return null;
  const prev = value['prev'];
  if (typeof prev !== 'string' || !AWS_PUSH_APPROVAL_AUDIT_DIGEST_PATTERN.test(prev)) return null;
  const digest = value['digest'];
  if (typeof digest !== 'string' || !AWS_PUSH_APPROVAL_AUDIT_DIGEST_PATTERN.test(digest)) {
    return null;
  }
  return Object.freeze({
    seq,
    at,
    approvalId,
    connectorId,
    connectorKind,
    event,
    state,
    actor,
    reason,
    prev,
    digest,
  });
}

function parseStoredAuditLog(value: unknown): AwsPushApprovalAuditLog {
  const broken = (): AwsPushApprovalAuditLog =>
    Object.freeze({ anchor: null, entries: Object.freeze([]), intact: false });
  if (!isRecord(value)) return broken();
  const anchor = parseStoredAuditAnchor(value['anchor']);
  if (anchor === undefined) return broken();
  const rawEntries = value['entries'];
  if (!Array.isArray(rawEntries)) return broken();
  const entries: AwsPushApprovalAuditEntry[] = [];
  const seen = new Set<number>();
  let intact = true;
  for (const raw of rawEntries) {
    const entry = parseStoredAuditEntry(raw);
    if (entry === null || seen.has(entry.seq)) {
      intact = false;
      continue;
    }
    seen.add(entry.seq);
    entries.push(entry);
  }
  return Object.freeze({ anchor, entries: Object.freeze(entries), intact });
}

interface SynthesizedAuditStep {
  readonly at: number;
  readonly order: number;
  readonly index: number;
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: AwsConnectorKind;
  readonly event: AwsPushApprovalEvent;
  readonly state: AwsPushApprovalState;
  readonly actor: string | null;
  readonly reason: string | null;
}

/**
 * Rebuild a hash-chained audit log for snapshots written before schema 4 by
 * replaying each record's history timeline in chronological order.
 */
function synthesizeAuditLog(records: readonly AwsPushApprovalRecord[]): AwsPushApprovalAuditLog {
  const steps: SynthesizedAuditStep[] = [];
  for (const record of records) {
    let grants = 0;
    let state: AwsPushApprovalState = 'pending';
    let index = 0;
    for (const step of record.history) {
      if (step.event === 'requested') {
        state = 'pending';
        grants = 0;
      } else if (step.event === 'approved') {
        grants += 1;
        state = grants >= record.quorum ? 'approved' : 'pending';
      } else if (step.event === 'rejected') {
        state = 'rejected';
      } else if (step.event === 'completed') {
        state = 'completed';
      } else if (step.event === 'failed') {
        state = 'failed';
      } else {
        state = 'expired';
      }
      steps.push({
        at: step.at,
        order: sequenceOf(record.approvalId),
        index,
        approvalId: record.approvalId,
        connectorId: record.connectorId,
        connectorKind: record.connectorKind,
        event: step.event,
        state,
        actor: step.actor,
        reason: step.reason,
      });
      index += 1;
    }
  }
  steps.sort((left, right) => {
    if (left.at !== right.at) return left.at - right.at;
    if (left.order !== right.order) return left.order - right.order;
    return left.index - right.index;
  });
  const entries: AwsPushApprovalAuditEntry[] = [];
  let previous = AWS_PUSH_APPROVAL_AUDIT_GENESIS;
  let seq = 1;
  for (const step of steps) {
    const base = {
      seq,
      at: step.at,
      approvalId: step.approvalId,
      connectorId: step.connectorId,
      connectorKind: step.connectorKind,
      event: step.event,
      state: step.state,
      actor: step.actor,
      reason: step.reason,
      prev: previous,
    } satisfies Omit<AwsPushApprovalAuditEntry, 'digest'>;
    const entry = Object.freeze({ ...base, digest: awsPushApprovalAuditDigest(base) });
    entries.push(entry);
    previous = entry.digest;
    seq += 1;
  }
  return Object.freeze({ anchor: null, entries: Object.freeze(entries), intact: true });
}

function emptyAuditLog(): AwsPushApprovalAuditLog {
  return Object.freeze({ anchor: null, entries: Object.freeze([]), intact: true });
}

/** Options of {@link parseAwsPushApprovalSnapshot}. */
export interface AwsPushApprovalSnapshotParseOptions {
  /**
   * When true (the default) an approval left in the stored `approved` state,
   * claimed but not completed before the snapshot was written, restores as
   * failed with an interrupted marker. Set false for a read-only projection
   * that must report the stored state verbatim.
   */
  readonly settleInterrupted?: boolean;
}

/**
 * Decode a persisted snapshot tolerantly: schema 1 snapshots are upgraded with
 * a default expiry and a rebuilt history, schema 1 to 3 snapshots gain an
 * audit chain synthesized from their histories, schema 4 and later keep their
 * stored audit log, malformed records are skipped and an approval interrupted
 * between claim and completion settles as failed unless the caller asks to keep
 * the stored state for a read-only projection. Schema 5 adds the per-approval
 * approver allowlist override and schema 6 adds the per-approval approval group
 * names; older schemas load either field as null.
 */
export function parseAwsPushApprovalSnapshot(
  snapshot: unknown,
  options: AwsPushApprovalSnapshotParseOptions = {},
): AwsPushApprovalSnapshot {
  const settleInterrupted = options.settleInterrupted ?? true;
  if (
    !isRecord(snapshot) ||
    (snapshot['schema'] !== 1 &&
      snapshot['schema'] !== 2 &&
      snapshot['schema'] !== 3 &&
      snapshot['schema'] !== 4 &&
      snapshot['schema'] !== 5 &&
      snapshot['schema'] !== 6)
  ) {
    return Object.freeze({
      schema: 6,
      nextSeq: 1,
      approvals: Object.freeze([]),
      audit: emptyAuditLog(),
    });
  }
  const schema = snapshot['schema'];
  const rawRecords = Array.isArray(snapshot['approvals']) ? snapshot['approvals'] : [];
  const approvals: AwsPushApprovalRecord[] = [];
  const seen = new Set<string>();
  let highest = 0;
  for (const raw of rawRecords) {
    const record = parseStoredRecord(raw, schema, settleInterrupted);
    if (record === null || seen.has(record.approvalId)) continue;
    seen.add(record.approvalId);
    approvals.push(record);
    highest = Math.max(highest, sequenceOf(record.approvalId));
  }
  const storedNext = snapshot['nextSeq'];
  const nextSeq =
    isTimestamp(storedNext) && storedNext > highest ? Math.max(storedNext, 1) : highest + 1;
  const audit =
    schema >= 4
      ? parseStoredAuditLog(snapshot['audit'])
      : synthesizeAuditLog(approvals);
  return Object.freeze({ schema: 6, nextSeq, approvals: Object.freeze(approvals), audit });
}

/** Normalise an optional reason field, rejecting non-strings and overlong text. */
export function parseAwsPushApprovalReason(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new NovaError('E_AWS_BAD_APPROVAL', `${field} must be a string`, { field });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_AWS_PUSH_APPROVAL_REASON) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `${field} must be at most ${MAX_AWS_PUSH_APPROVAL_REASON} characters`,
      { field },
    );
  }
  return trimmed;
}

export function formatAwsPushApproval(record: AwsPushApprovalRecord): AwsPushApprovalView {
  return Object.freeze({
    approvalId: record.approvalId,
    connectorId: record.connectorId,
    connectorKind: record.connectorKind,
    state: record.state,
    requestedBy: record.requestedBy,
    requestedAt: record.requestedAt,
    expiresAt: record.expiresAt,
    quorum: record.quorum,
    reason: record.reason,
    decisionReason: record.decisionReason,
    itemCount: record.items.length,
    groups: record.groups,
    approvals: record.approvals,
    decidedBy: record.decidedBy,
    decidedAt: record.decidedAt,
    result: record.result,
    error: record.error,
    history: record.history,
  });
}

function normalizeApprovers(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > MAX_AWS_PUSH_APPROVERS) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `approvers must be an array of at most ${MAX_AWS_PUSH_APPROVERS} principals`,
      { field: 'approvers' },
    );
  }
  const approvers: string[] = [];
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      item.trim().length === 0 ||
      item.length > MAX_AWS_PUSH_APPROVAL_ACTOR
    ) {
      throw new NovaError(
        'E_AWS_BAD_APPROVAL',
        `approvers must contain non-empty strings of at most ${MAX_AWS_PUSH_APPROVAL_ACTOR} characters`,
        { field: 'approvers' },
      );
    }
    if (approvers.includes(item)) {
      throw new NovaError('E_AWS_BAD_APPROVAL', 'approvers must not contain duplicates', {
        field: 'approvers',
      });
    }
    approvers.push(item);
  }
  return Object.freeze(approvers);
}

function normalizeApproverOverride(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `approvers must be an array of between 1 and ${MAX_AWS_PUSH_APPROVERS} principals`,
      { field: 'approvers' },
    );
  }
  return normalizeApprovers(value);
}

function validateQuorum(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < MIN_AWS_PUSH_APPROVAL_QUORUM ||
    (value as number) > MAX_AWS_PUSH_APPROVAL_QUORUM
  ) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `quorum must be an integer between ${MIN_AWS_PUSH_APPROVAL_QUORUM} and ${MAX_AWS_PUSH_APPROVAL_QUORUM}`,
      { field: 'quorum' },
    );
  }
  return value as number;
}

function validateTtlMs(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < MIN_AWS_PUSH_APPROVAL_TTL_MS ||
    (value as number) > MAX_AWS_PUSH_APPROVAL_TTL_MS
  ) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `ttlMs must be an integer between ${MIN_AWS_PUSH_APPROVAL_TTL_MS} and ${MAX_AWS_PUSH_APPROVAL_TTL_MS}`,
      { field: 'ttlMs' },
    );
  }
  return value as number;
}

/**
 * Bounded push-approval ledger: requested pushes wait as pending until enough
 * distinct principals approve them, expire after the configured TTL, then
 * settle as completed or failed. Every transition is recorded in a timeline.
 */
export function createAwsPushApprovals(options: CreateAwsPushApprovalsOptions = {}): AwsPushApprovalLedger {
  const now = options.now ?? (() => Date.now());
  const onChange = options.onChange;
  const ttlMs = validateTtlMs(options.ttlMs ?? DEFAULT_AWS_PUSH_APPROVAL_TTL_MS);
  const quorum = validateQuorum(options.quorum ?? MIN_AWS_PUSH_APPROVAL_QUORUM);
  const approvers = normalizeApprovers(options.approvers);
  const groups = normalizeApprovalGroups(options.groups);
  const restored = parseAwsPushApprovalSnapshot(options.snapshot);
  let nextSeq = restored.nextSeq;
  let records: AwsPushApprovalRecord[] = [...restored.approvals];
  let auditAnchor: AwsPushApprovalAuditAnchor | null = restored.audit.anchor;
  const auditEntries: AwsPushApprovalAuditEntry[] = [...restored.audit.entries];
  const auditIntact = restored.audit.intact;
  let nextAuditSeq =
    auditEntries.reduce(
      (highest, entry) => Math.max(highest, entry.seq),
      auditAnchor === null ? 0 : auditAnchor.seq,
    ) + 1;

  const auditLog = (): AwsPushApprovalAuditLog =>
    Object.freeze({
      anchor: auditAnchor,
      entries: Object.freeze([...auditEntries]),
      intact: auditIntact,
    });

  const snapshot = (): AwsPushApprovalSnapshot => {
    return Object.freeze({
      schema: 6,
      nextSeq,
      approvals: Object.freeze([...records]),
      audit: auditLog(),
    });
  };

  const publish = (): void => {
    if (onChange !== undefined) onChange(snapshot());
  };

  const appendAudit = (fields: Omit<AwsPushApprovalAuditEntry, 'seq' | 'prev' | 'digest'>): void => {
    const last = auditEntries.length === 0 ? null : auditEntries[auditEntries.length - 1]!;
    const prev =
      last !== null
        ? last.digest
        : auditAnchor !== null
          ? auditAnchor.digest
          : AWS_PUSH_APPROVAL_AUDIT_GENESIS;
    const seq = nextAuditSeq;
    nextAuditSeq += 1;
    const base = {
      seq,
      at: fields.at,
      approvalId: fields.approvalId,
      connectorId: fields.connectorId,
      connectorKind: fields.connectorKind,
      event: fields.event,
      state: fields.state,
      actor: fields.actor,
      reason: fields.reason,
      prev,
    } satisfies Omit<AwsPushApprovalAuditEntry, 'digest'>;
    auditEntries.push(Object.freeze({ ...base, digest: awsPushApprovalAuditDigest(base) }));
    while (auditEntries.length > MAX_AWS_PUSH_APPROVAL_AUDIT) {
      const dropped = auditEntries.shift()!;
      auditAnchor = Object.freeze({ seq: dropped.seq, digest: dropped.digest });
    }
  };

  const find = (approvalId: string): AwsPushApprovalRecord => {
    const record = records.find((entry) => entry.approvalId === approvalId);
    if (record === undefined) {
      throw new NovaError('E_AWS_APPROVAL_NOT_FOUND', `AWS push approval ${approvalId} is not recorded`, {
        approvalId,
      });
    }
    return record;
  };

  const replace = (updated: AwsPushApprovalRecord): AwsPushApprovalRecord => {
    records = records.map((entry) => (entry.approvalId === updated.approvalId ? updated : entry));
    return updated;
  };

  const expiredRecord = (record: AwsPushApprovalRecord): AwsPushApprovalRecord => {
    return Object.freeze({
      ...record,
      state: 'expired',
      decidedAt: record.expiresAt,
      history: appendHistory(record.history, entry('expired', record.expiresAt, null, null)),
    } satisfies AwsPushApprovalRecord);
  };

  /** Settle every pending approval whose expiry lies at or before `current`. */
  const expireDue = (current: number): boolean => {
    let changed = false;
    const next: AwsPushApprovalRecord[] = [];
    for (const record of records) {
      if (record.state === 'pending' && record.expiresAt <= current) {
        next.push(expiredRecord(record));
        appendAudit({
          at: record.expiresAt,
          approvalId: record.approvalId,
          connectorId: record.connectorId,
          connectorKind: record.connectorKind,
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

  const sorted = (): AwsPushApprovalRecord[] => {
    return [...records].sort((left, right) => {
      if (left.requestedAt !== right.requestedAt) return right.requestedAt - left.requestedAt;
      return sequenceOf(right.approvalId) - sequenceOf(left.approvalId);
    });
  };

  const validateActor = (actor: string): string => {
    if (typeof actor !== 'string' || actor.trim().length === 0 || actor.length > MAX_AWS_PUSH_APPROVAL_ACTOR) {
      throw new NovaError('E_AWS_BAD_APPROVAL', 'approval actor must be a non-empty string', { field: 'actor' });
    }
    return actor;
  };

  const transition = (
    approvalId: string,
    actor: string,
    decisionReason: string | null,
    decision: 'approve' | 'reject',
  ): AwsPushApprovalRecord => {
    const current = now();
    if (expireDue(current)) publish();
    const record = find(approvalId);
    if (record.state === 'expired') {
      throw new NovaError(
        'E_AWS_APPROVAL_EXPIRED',
        `AWS push approval ${approvalId} expired at ${record.expiresAt}`,
        { approvalId, expiresAt: record.expiresAt },
      );
    }
    if (record.state !== 'pending') {
      throw new NovaError('E_AWS_APPROVAL_CONFLICT', `AWS push approval ${approvalId} is ${record.state}`, {
        approvalId,
        state: record.state,
      });
    }
    const checkedActor = validateActor(actor);
    const allowlist = expandAllowlist(record.approvers ?? approvers, record.groups, groups);
    if (allowlist.length > 0 && !allowlist.includes(checkedActor)) {
      throw new NovaError(
        'E_AWS_APPROVAL_FORBIDDEN',
        `AWS push approval ${approvalId} requires an approver from the allowlist`,
        { approvalId, actor: checkedActor },
      );
    }
    if (decision === 'reject') {
      const rejected = Object.freeze({
        ...record,
        state: 'rejected',
        decisionReason,
        decidedBy: checkedActor,
        decidedAt: current,
        history: appendHistory(
          record.history,
          entry('rejected', current, checkedActor, decisionReason),
        ),
      } satisfies AwsPushApprovalRecord);
      appendAudit({
        at: current,
        approvalId: record.approvalId,
        connectorId: record.connectorId,
        connectorKind: record.connectorKind,
        event: 'rejected',
        state: 'rejected',
        actor: checkedActor,
        reason: decisionReason,
      });
      replace(rejected);
      publish();
      return rejected;
    }
    if (checkedActor === record.requestedBy) {
      throw new NovaError(
        'E_AWS_APPROVAL_FORBIDDEN',
        `AWS push approval ${approvalId} must be approved by a different principal`,
        { approvalId, actor: checkedActor },
      );
    }
    if (record.approvals.some((grant) => grant.actor === checkedActor)) {
      throw new NovaError(
        'E_AWS_APPROVAL_CONFLICT',
        `AWS push approval ${approvalId} was already approved by ${checkedActor}`,
        { approvalId, actor: checkedActor },
      );
    }
    const grants = Object.freeze([
      ...record.approvals,
      Object.freeze({ actor: checkedActor, at: current, reason: decisionReason }),
    ]);
    const reached = grants.length >= record.quorum;
    const updated = Object.freeze({
      ...record,
      state: reached ? 'approved' : 'pending',
      decisionReason: reached ? decisionReason : record.decisionReason,
      approvals: grants,
      decidedBy: reached ? checkedActor : record.decidedBy,
      decidedAt: reached ? current : record.decidedAt,
      history: appendHistory(
        record.history,
        entry('approved', current, checkedActor, decisionReason),
      ),
    } satisfies AwsPushApprovalRecord);
    appendAudit({
      at: current,
      approvalId: record.approvalId,
      connectorId: record.connectorId,
      connectorKind: record.connectorKind,
      event: 'approved',
      state: reached ? 'approved' : 'pending',
      actor: checkedActor,
      reason: decisionReason,
    });
    replace(updated);
    publish();
    return updated;
  };

  const settle = (
    approvalId: string,
    event: 'completed' | 'failed',
    patch: Partial<AwsPushApprovalRecord>,
    historyReason: string | null,
  ): AwsPushApprovalView => {
    const record = find(approvalId);
    if (record.state !== 'approved') {
      throw new NovaError('E_AWS_APPROVAL_CONFLICT', `AWS push approval ${approvalId} is ${record.state}`, {
        approvalId,
        state: record.state,
      });
    }
    const at = now();
    const updated = Object.freeze({
      ...record,
      ...patch,
      history: appendHistory(record.history, entry(event, at, record.decidedBy, historyReason)),
    } satisfies AwsPushApprovalRecord);
    appendAudit({
      at,
      approvalId: record.approvalId,
      connectorId: record.connectorId,
      connectorKind: record.connectorKind,
      event,
      state: event,
      actor: record.decidedBy,
      reason: historyReason,
    });
    replace(updated);
    publish();
    return formatAwsPushApproval(updated);
  };

  return {
    request(input) {
      if (typeof input.connectorId !== 'string' || !AWS_CONNECTOR_ID_PATTERN.test(input.connectorId)) {
        throw new NovaError('E_AWS_BAD_APPROVAL', 'connectorId must be a registered connector identifier', {
          field: 'connectorId',
        });
      }
      if (!isKind(input.connectorKind)) {
        throw new NovaError('E_AWS_BAD_APPROVAL', 'connectorKind must be an AWS connector kind', {
          field: 'connectorKind',
        });
      }
      const requestedBy = validateActor(input.requestedBy);
      if (
        !Array.isArray(input.items) ||
        input.items.length === 0 ||
        input.items.length > MAX_AWS_PUSH_APPROVAL_ITEMS
      ) {
        throw new NovaError(
          'E_AWS_BAD_APPROVAL',
          `items must contain between 1 and ${MAX_AWS_PUSH_APPROVAL_ITEMS} entries`,
          { field: 'items' },
        );
      }
      const requestedQuorum =
        input.quorum === undefined ? quorum : validateQuorum(input.quorum);
      const requestedApprovers =
        input.approvers === undefined ? null : normalizeApproverOverride(input.approvers);
      const requestedGroups = normalizeRequestGroups(input.groups, groups);
      const effectiveApprovers = expandAllowlist(
        requestedApprovers ?? approvers,
        requestedGroups,
        groups,
      );
      if (effectiveApprovers.length > 0 && requestedQuorum > effectiveApprovers.length) {
        throw new NovaError(
          'E_AWS_BAD_APPROVAL',
          'quorum cannot exceed the number of allowed approvers',
          { field: 'quorum' },
        );
      }
      const requestedTtlMs =
        input.ttlMs === undefined ? ttlMs : validateTtlMs(input.ttlMs);
      const current = now();
      if (expireDue(current)) publish();
      if (records.length >= MAX_AWS_PUSH_APPROVALS) {
        const evictable = records.findIndex((entry) => entry.state !== 'pending' && entry.state !== 'approved');
        if (evictable >= 0) records.splice(evictable, 1);
        else {
          throw new NovaError(
            'E_AWS_APPROVAL_LIMIT',
            `AWS push approval ledger holds at most ${MAX_AWS_PUSH_APPROVALS} approvals`,
          );
        }
      }
      const seq = nextSeq;
      nextSeq += 1;
      const record: AwsPushApprovalRecord = Object.freeze({
        approvalId: `awspush-${seq}`,
        connectorId: input.connectorId,
        connectorKind: input.connectorKind,
        state: 'pending',
        requestedBy,
        requestedAt: current,
        expiresAt: current + requestedTtlMs,
        quorum: requestedQuorum,
        approvers: requestedApprovers,
        groups: requestedGroups,
        reason: input.reason,
        decisionReason: null,
        items: Object.freeze([...input.items]),
        approvals: Object.freeze([]),
        decidedBy: null,
        decidedAt: null,
        result: null,
        error: null,
        history: Object.freeze([entry('requested', current, requestedBy, input.reason)]),
      });
      records.push(record);
      appendAudit({
        at: current,
        approvalId: record.approvalId,
        connectorId: record.connectorId,
        connectorKind: record.connectorKind,
        event: 'requested',
        state: 'pending',
        actor: requestedBy,
        reason: input.reason,
      });
      publish();
      return record;
    },
    list(query = {}) {
      if (expireDue(now())) publish();
      const limit = query.limit ?? DEFAULT_AWS_PUSH_APPROVAL_LIMIT;
      return Object.freeze(
        sorted()
          .filter((record) => query.state === undefined || record.state === query.state)
          .filter((record) => query.connectorId === undefined || record.connectorId === query.connectorId)
          .slice(0, limit)
          .map(formatAwsPushApproval),
      );
    },
    get(approvalId) {
      if (expireDue(now())) publish();
      const record = records.find((entry) => entry.approvalId === approvalId);
      return record === undefined ? null : formatAwsPushApproval(record);
    },
    claim(approvalId, actor, decisionReason) {
      return transition(approvalId, actor, decisionReason, 'approve');
    },
    reject(approvalId, actor, decisionReason) {
      return formatAwsPushApproval(transition(approvalId, actor, decisionReason, 'reject'));
    },
    complete(approvalId, result) {
      return settle(approvalId, 'completed', { state: 'completed', result: Object.freeze({ ...result }) }, null);
    },
    fail(approvalId, error) {
      return settle(
        approvalId,
        'failed',
        { state: 'failed', error: Object.freeze({ ...error }) },
        error.code,
      );
    },
    audit(query = {}) {
      const after = query.after ?? 0;
      if (!Number.isSafeInteger(after) || after < 0) {
        throw new NovaError('E_AWS_BAD_APPROVAL', 'after must be a non-negative integer', {
          field: 'after',
        });
      }
      const limit = query.limit ?? DEFAULT_AWS_PUSH_APPROVAL_AUDIT_LIMIT;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_AWS_PUSH_APPROVAL_AUDIT_LIMIT) {
        throw new NovaError(
          'E_AWS_BAD_APPROVAL',
          `limit must be an integer between 1 and ${MAX_AWS_PUSH_APPROVAL_AUDIT_LIMIT}`,
          { field: 'limit' },
        );
      }
      if (query.event !== undefined && !isEvent(query.event)) {
        throw new NovaError(
          'E_AWS_BAD_APPROVAL',
          `event must be one of ${AWS_PUSH_APPROVAL_EVENTS.join(', ')}`,
          { field: 'event' },
        );
      }
      if (query.approvalId !== undefined && !AWS_PUSH_APPROVAL_ID_PATTERN.test(query.approvalId)) {
        throw new NovaError(
          'E_AWS_BAD_APPROVAL',
          'approvalId must match an approval identifier',
          { field: 'approvalId' },
        );
      }
      const matched = auditEntries.filter(
        (entry) =>
          entry.seq > after &&
          (query.approvalId === undefined || entry.approvalId === query.approvalId) &&
          (query.event === undefined || entry.event === query.event),
      );
      const entries = matched.slice(0, limit);
      const last = auditEntries.length === 0 ? null : auditEntries[auditEntries.length - 1]!;
      const head: AwsPushApprovalAuditAnchor | null =
        last === null ? auditAnchor : Object.freeze({ seq: last.seq, digest: last.digest });
      return Object.freeze({
        entries: Object.freeze(entries),
        nextAfter: matched.length > entries.length ? entries[entries.length - 1]!.seq : null,
        matched: matched.length,
        head,
        anchor: auditAnchor,
        intact: auditIntact,
      });
    },
    verifyAudit() {
      const verification = verifyAwsPushApprovalAudit(auditEntries, auditAnchor);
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

/** Options of {@link observeAwsPushApprovalSnapshot}. */
export interface AwsPushApprovalSnapshotObservationOptions {
  /** Clock used to report due pending approvals as expired; defaults to the wall clock. */
  readonly now?: () => number;
}

/** Read-only projection of one persisted push-approval snapshot. */
export interface AwsPushApprovalSnapshotObservation {
  /** Newest-first public approval views. */
  readonly approvals: readonly AwsPushApprovalView[];
  /** Verification of the persisted audit chain. */
  readonly audit: AwsPushApprovalAuditVerification;
}

/**
 * Project one persisted push-approval snapshot for a read-only observer such
 * as another process's Workbench, without mutating or settling anything. An
 * approval stored in the transient `approved` state stays approved instead of
 * being settled as interrupted, a pending approval whose lifetime elapsed is
 * reported as expired, approvals are returned newest first, and the stored
 * audit chain is verified against its anchor.
 */
export function observeAwsPushApprovalSnapshot(
  snapshot: unknown,
  options: AwsPushApprovalSnapshotObservationOptions = {},
): AwsPushApprovalSnapshotObservation {
  const now = options.now ?? ((): number => Date.now());
  const current = now();
  const restored = parseAwsPushApprovalSnapshot(snapshot, { settleInterrupted: false });
  const approvals = [...restored.approvals]
    .sort((left, right) => {
      if (left.requestedAt !== right.requestedAt) return right.requestedAt - left.requestedAt;
      return sequenceOf(right.approvalId) - sequenceOf(left.approvalId);
    })
    .map((record) =>
      formatAwsPushApproval(
        record.state === 'pending' && record.expiresAt <= current
          ? {
              ...record,
              state: 'expired',
              decidedAt: record.expiresAt,
              history: appendHistory(record.history, entry('expired', record.expiresAt, null, null)),
            }
          : record,
      ),
    );
  const verification = verifyAwsPushApprovalAudit(restored.audit.entries, restored.audit.anchor);
  const audit = restored.audit.intact
    ? verification
    : Object.freeze({
        ...verification,
        valid: false,
        reason: 'audit log was missing or malformed in the stored snapshot',
      });
  return Object.freeze({ approvals: Object.freeze(approvals), audit });
}
