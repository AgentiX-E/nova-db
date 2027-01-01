import { AWS_CONNECTOR_KINDS, type AwsConnectorKind } from './credentials.ts';
import { AWS_CONNECTOR_ID_PATTERN } from './connectors.ts';
import { NovaError } from './errors.ts';

export const AWS_PUSH_APPROVAL_STATES = ['pending', 'approved', 'completed', 'failed', 'rejected'] as const;
export type AwsPushApprovalState = (typeof AWS_PUSH_APPROVAL_STATES)[number];

export const MAX_AWS_PUSH_APPROVALS = 128;
export const MAX_AWS_PUSH_APPROVAL_ITEMS = 100;
export const MAX_AWS_PUSH_APPROVAL_REASON = 512;
export const MAX_AWS_PUSH_APPROVAL_ACTOR = 256;
export const DEFAULT_AWS_PUSH_APPROVAL_LIMIT = 50;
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

export interface AwsPushApprovalRecord {
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: AwsConnectorKind;
  readonly state: AwsPushApprovalState;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly reason: string | null;
  readonly decisionReason: string | null;
  readonly items: readonly unknown[];
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly result: AwsPushApprovalResult | null;
  readonly error: AwsPushApprovalFailure | null;
}

/** Public projection: the stored items stay private and only their count is exposed. */
export interface AwsPushApprovalView {
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: AwsConnectorKind;
  readonly state: AwsPushApprovalState;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly reason: string | null;
  readonly decisionReason: string | null;
  readonly itemCount: number;
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly result: AwsPushApprovalResult | null;
  readonly error: AwsPushApprovalFailure | null;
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
  readonly schema: 1;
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
  readonly snapshot?: unknown;
  readonly onChange?: (snapshot: AwsPushApprovalSnapshot) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isState(value: unknown): value is AwsPushApprovalState {
  return typeof value === 'string' && (AWS_PUSH_APPROVAL_STATES as readonly string[]).includes(value);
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

function parseStoredRecord(value: unknown): AwsPushApprovalRecord | null {
  if (!isRecord(value)) return null;
  const approvalId = value['approvalId'];
  if (typeof approvalId !== 'string' || !AWS_PUSH_APPROVAL_ID_PATTERN.test(approvalId)) return null;
  const connectorId = value['connectorId'];
  if (typeof connectorId !== 'string' || !AWS_CONNECTOR_ID_PATTERN.test(connectorId)) return null;
  const connectorKind = value['connectorKind'];
  if (!isKind(connectorKind)) return null;
  const state = value['state'];
  if (!isState(state)) return null;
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
  const normalizedState = state === 'approved' ? 'failed' : state;
  const normalizedError = state === 'approved' ? APPROVED_INTERRUPTED : error;
  return Object.freeze({
    approvalId,
    connectorId,
    connectorKind,
    state: normalizedState,
    requestedBy,
    requestedAt,
    reason,
    decisionReason,
    items: Object.freeze([...items]),
    decidedBy,
    decidedAt,
    result,
    error: normalizedError === null ? null : Object.freeze(normalizedError),
  });
}

function sequenceOf(approvalId: string): number {
  return Number(approvalId.slice('awspush-'.length));
}

/**
 * Decode a persisted snapshot tolerantly: malformed records are skipped and an
 * approval interrupted between claim and completion settles as failed.
 */
export function parseAwsPushApprovalSnapshot(snapshot: unknown): AwsPushApprovalSnapshot {
  if (!isRecord(snapshot) || snapshot['schema'] !== 1) {
    return Object.freeze({ schema: 1, nextSeq: 1, approvals: Object.freeze([]) });
  }
  const rawRecords = Array.isArray(snapshot['approvals']) ? snapshot['approvals'] : [];
  const approvals: AwsPushApprovalRecord[] = [];
  const seen = new Set<string>();
  let highest = 0;
  for (const raw of rawRecords) {
    const record = parseStoredRecord(raw);
    if (record === null || seen.has(record.approvalId)) continue;
    seen.add(record.approvalId);
    approvals.push(record);
    highest = Math.max(highest, sequenceOf(record.approvalId));
  }
  const storedNext = snapshot['nextSeq'];
  const nextSeq =
    isTimestamp(storedNext) && storedNext > highest ? Math.max(storedNext, 1) : highest + 1;
  return Object.freeze({ schema: 1, nextSeq, approvals: Object.freeze(approvals) });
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
    reason: record.reason,
    decisionReason: record.decisionReason,
    itemCount: record.items.length,
    decidedBy: record.decidedBy,
    decidedAt: record.decidedAt,
    result: record.result,
    error: record.error,
  });
}

/**
 * Bounded push-approval ledger: requested pushes wait as pending until a
 * different principal approves them, then settle as completed or failed.
 */
export function createAwsPushApprovals(options: CreateAwsPushApprovalsOptions = {}): AwsPushApprovalLedger {
  const now = options.now ?? (() => Date.now());
  const onChange = options.onChange;
  const restored = parseAwsPushApprovalSnapshot(options.snapshot);
  let nextSeq = restored.nextSeq;
  let records: AwsPushApprovalRecord[] = [...restored.approvals];

  const snapshot = (): AwsPushApprovalSnapshot => {
    return Object.freeze({ schema: 1, nextSeq, approvals: Object.freeze([...records]) });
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
    const record = find(approvalId);
    if (record.state !== 'pending') {
      throw new NovaError('E_AWS_APPROVAL_CONFLICT', `AWS push approval ${approvalId} is ${record.state}`, {
        approvalId,
        state: record.state,
      });
    }
    const checkedActor = validateActor(actor);
    if (decision === 'approve' && checkedActor === record.requestedBy) {
      throw new NovaError(
        'E_AWS_APPROVAL_FORBIDDEN',
        `AWS push approval ${approvalId} must be approved by a different principal`,
        { approvalId, actor: checkedActor },
      );
    }
    const updated = Object.freeze({
      ...record,
      state: decision === 'approve' ? 'approved' : 'rejected',
      decisionReason,
      decidedBy: checkedActor,
      decidedAt: now(),
    } satisfies AwsPushApprovalRecord);
    replace(updated);
    publish();
    return updated;
  };

  const settle = (approvalId: string, patch: Partial<AwsPushApprovalRecord>): AwsPushApprovalView => {
    const record = find(approvalId);
    if (record.state !== 'approved') {
      throw new NovaError('E_AWS_APPROVAL_CONFLICT', `AWS push approval ${approvalId} is ${record.state}`, {
        approvalId,
        state: record.state,
      });
    }
    const updated = Object.freeze({ ...record, ...patch } satisfies AwsPushApprovalRecord);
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
        requestedAt: now(),
        reason: input.reason,
        decisionReason: null,
        items: Object.freeze([...input.items]),
        decidedBy: null,
        decidedAt: null,
        result: null,
        error: null,
      });
      records.push(record);
      publish();
      return record;
    },
    list(query = {}) {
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
      return settle(approvalId, { state: 'completed', result: Object.freeze({ ...result }) });
    },
    fail(approvalId, error) {
      return settle(approvalId, { state: 'failed', error: Object.freeze({ ...error }) });
    },
    snapshot,
  };
}
