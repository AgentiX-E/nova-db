import { AWS_CONNECTOR_KINDS, type AwsConnectorKind } from './credentials.ts';
import { AWS_CONNECTOR_ID_PATTERN } from './connectors.ts';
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

export interface AwsPushApprovalRecord {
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
}

export interface AwsPushApprovalQuery {
  readonly state?: AwsPushApprovalState;
  readonly connectorId?: string;
  readonly limit?: number;
}

export interface AwsPushApprovalSnapshot {
  readonly schema: 3;
  readonly nextSeq: number;
  readonly approvals: readonly AwsPushApprovalRecord[];
}

export interface AwsPushApprovalLedger {
  request(input: AwsPushApprovalCreateInput): AwsPushApprovalRecord;
  list(query?: AwsPushApprovalQuery): readonly AwsPushApprovalView[];
  get(approvalId: string): AwsPushApprovalView | null;
  claim(approvalId: string, actor: string, decisionReason: string | null): AwsPushApprovalRecord;
  reject(approvalId: string, actor: string, decisionReason: string | null): AwsPushApprovalView;
  complete(approvalId: string, result: AwsPushApprovalResult): AwsPushApprovalView;
  fail(approvalId: string, error: AwsPushApprovalFailure): AwsPushApprovalView;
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

function parseStoredRecord(value: unknown, schema: 1 | 2 | 3): AwsPushApprovalRecord | null {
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
    if (schema === 3) {
      const storedQuorum = value['quorum'];
      if (!isQuorum(storedQuorum)) return null;
      const storedGrants = parseStoredGrants(value['approvals'], storedQuorum);
      if (storedGrants === null) return null;
      quorum = storedQuorum;
      approvals = storedGrants;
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
  const normalizedState = state === 'approved' ? 'failed' : state;
  const normalizedError = state === 'approved' ? APPROVED_INTERRUPTED : error;
  if (state === 'approved' && schema !== 1) {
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
 * Decode a persisted snapshot tolerantly: schema 1 snapshots are upgraded with
 * a default expiry and a rebuilt history, malformed records are skipped and an
 * approval interrupted between claim and completion settles as failed.
 */
export function parseAwsPushApprovalSnapshot(snapshot: unknown): AwsPushApprovalSnapshot {
  if (
    !isRecord(snapshot) ||
    (snapshot['schema'] !== 1 && snapshot['schema'] !== 2 && snapshot['schema'] !== 3)
  ) {
    return Object.freeze({ schema: 3, nextSeq: 1, approvals: Object.freeze([]) });
  }
  const schema = snapshot['schema'];
  const rawRecords = Array.isArray(snapshot['approvals']) ? snapshot['approvals'] : [];
  const approvals: AwsPushApprovalRecord[] = [];
  const seen = new Set<string>();
  let highest = 0;
  for (const raw of rawRecords) {
    const record = parseStoredRecord(raw, schema);
    if (record === null || seen.has(record.approvalId)) continue;
    seen.add(record.approvalId);
    approvals.push(record);
    highest = Math.max(highest, sequenceOf(record.approvalId));
  }
  const storedNext = snapshot['nextSeq'];
  const nextSeq =
    isTimestamp(storedNext) && storedNext > highest ? Math.max(storedNext, 1) : highest + 1;
  return Object.freeze({ schema: 3, nextSeq, approvals: Object.freeze(approvals) });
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

/**
 * Bounded push-approval ledger: requested pushes wait as pending until enough
 * distinct principals approve them, expire after the configured TTL, then
 * settle as completed or failed. Every transition is recorded in a timeline.
 */
export function createAwsPushApprovals(options: CreateAwsPushApprovalsOptions = {}): AwsPushApprovalLedger {
  const now = options.now ?? (() => Date.now());
  const onChange = options.onChange;
  const ttlMs = options.ttlMs ?? DEFAULT_AWS_PUSH_APPROVAL_TTL_MS;
  if (
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < MIN_AWS_PUSH_APPROVAL_TTL_MS ||
    ttlMs > MAX_AWS_PUSH_APPROVAL_TTL_MS
  ) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `ttlMs must be an integer between ${MIN_AWS_PUSH_APPROVAL_TTL_MS} and ${MAX_AWS_PUSH_APPROVAL_TTL_MS}`,
      { field: 'ttlMs' },
    );
  }
  const quorum = options.quorum ?? MIN_AWS_PUSH_APPROVAL_QUORUM;
  if (
    !Number.isSafeInteger(quorum) ||
    quorum < MIN_AWS_PUSH_APPROVAL_QUORUM ||
    quorum > MAX_AWS_PUSH_APPROVAL_QUORUM
  ) {
    throw new NovaError(
      'E_AWS_BAD_APPROVAL',
      `quorum must be an integer between ${MIN_AWS_PUSH_APPROVAL_QUORUM} and ${MAX_AWS_PUSH_APPROVAL_QUORUM}`,
      { field: 'quorum' },
    );
  }
  const approvers = normalizeApprovers(options.approvers);
  const restored = parseAwsPushApprovalSnapshot(options.snapshot);
  let nextSeq = restored.nextSeq;
  let records: AwsPushApprovalRecord[] = [...restored.approvals];

  const snapshot = (): AwsPushApprovalSnapshot => {
    return Object.freeze({ schema: 3, nextSeq, approvals: Object.freeze([...records]) });
  };

  const publish = (): void => {
    if (onChange !== undefined) onChange(snapshot());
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
    if (approvers.length > 0 && !approvers.includes(checkedActor)) {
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
        expiresAt: current + ttlMs,
        quorum,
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
    snapshot,
  };
}
