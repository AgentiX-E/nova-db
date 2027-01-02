/**
 * Read-only Workbench projection of the DVS connector plane and its pull
 * approvals.
 *
 * The Workbench extension never imports the DVS extension package. The node
 * composition root reads the connector registry snapshot and the pull approval
 * ledger snapshot and hands a plain observation to the gateway through
 * `dvsConnectorPlane`; these modules validate the closed query surface and
 * narrow that observation for the two monitoring routes. Connector locations
 * and credential references arrive already redacted so the Workbench observes
 * exactly what the DVS control API lists.
 */
import { NovaError } from './errors.ts';

/** Pull approval policies a registered DVS connector can declare. */
export const WORKBENCH_DVS_CONNECTOR_PULL_APPROVAL_POLICIES = ['none', 'required'] as const;

/** Connector pull approval policy as observed by the Workbench. */
export type WorkbenchDvsConnectorPullApprovalPolicy =
  (typeof WORKBENCH_DVS_CONNECTOR_PULL_APPROVAL_POLICIES)[number];

/** Pull approval states the Workbench can filter and count. */
export const WORKBENCH_DVS_PULL_APPROVAL_STATES = [
  'pending',
  'approved',
  'rejected',
  'withdrawn',
  'consumed',
  'expired',
] as const;

/** One pull approval state observed by the Workbench. */
export type WorkbenchDvsPullApprovalState =
  (typeof WORKBENCH_DVS_PULL_APPROVAL_STATES)[number];

/** Most DVS connectors projected from the node per Workbench read. */
export const MAX_WORKBENCH_DVS_CONNECTORS = 64;

/** Default number of pull approvals a Workbench read returns. */
export const DEFAULT_WORKBENCH_DVS_PULL_APPROVAL_LIMIT = 50;

/** Largest number of pull approvals a Workbench read returns. */
export const MAX_WORKBENCH_DVS_PULL_APPROVAL_LIMIT = 128;

/** Longest connector id the Workbench accepts as a filter bound. */
export const MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH = 64;

/** Connector lifecycle actions recorded by the DVS connector audit chain. */
export const WORKBENCH_DVS_CONNECTOR_ACTIONS = ['register', 'update', 'remove'] as const;

/** Connector lifecycle action observed by the Workbench. */
export type WorkbenchDvsConnectorAction = (typeof WORKBENCH_DVS_CONNECTOR_ACTIONS)[number];

/** Default number of connector audit entries a Workbench read returns. */
export const DEFAULT_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT = 50;

/** Largest number of connector audit entries a Workbench read returns. */
export const MAX_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT = 128;

/** Most DVS data-plane usage counters the Workbench projects per read. */
export const MAX_WORKBENCH_DVS_USAGE = 64;

/** Default number of DVS pull decisions a Workbench read returns. */
export const DEFAULT_WORKBENCH_DVS_DECISION_LIMIT = 50;

/** Largest number of DVS pull decisions a Workbench read returns. */
export const MAX_WORKBENCH_DVS_DECISION_LIMIT = 128;

/** Longest table name the Workbench accepts as a filter bound. */
export const MAX_WORKBENCH_DVS_TABLE_LENGTH = 128;

/** Largest decision note accepted on an inline pull approval decision. */
export const MAX_WORKBENCH_DVS_PULL_APPROVAL_REASON_LENGTH = 512;

/** Decisions the Workbench can apply to a pending pull approval. */
export const WORKBENCH_DVS_PULL_APPROVAL_DECISIONS = ['approve', 'reject'] as const;

/** One inline decision accepted by the Workbench DVS approval routes. */
export type WorkbenchDvsPullApprovalDecision =
  (typeof WORKBENCH_DVS_PULL_APPROVAL_DECISIONS)[number];

/** One registered DVS connector as observed by the Workbench. */
export interface WorkbenchDvsConnectorObservation {
  readonly id: string;
  readonly kind: string;
  /** Connector location; redacted to `[redacted]` by the node projection. */
  readonly location: string;
  /** Credential reference; redacted to `[redacted]` (or null) by the node projection. */
  readonly credentialsRef: string | null;
  readonly priority: number;
  readonly pullApproval: WorkbenchDvsConnectorPullApprovalPolicy;
  /** Connector-level pull approval quorum override; null uses the node setting. */
  readonly pullApprovalQuorum: number | null;
  /** Connector-level pull approval allowlist override; null uses the node allowlist. */
  readonly pullApprovalApprovers: readonly string[] | null;
  /** Connector-level pull approval lifetime override; null uses the node TTL. */
  readonly pullApprovalTtlMs: number | null;
  readonly capabilities: readonly string[];
}

/** One distinct approver's grant towards a pull approval's quorum. */
export interface WorkbenchDvsPullApprovalGrantObservation {
  readonly actor: string;
  readonly at: number;
  readonly reason: string | null;
}

/** One recorded step of a pull approval's lifecycle as observed by the Workbench. */
export interface WorkbenchDvsPullApprovalHistoryObservation {
  readonly event: string;
  readonly at: number;
  readonly actor: string | null;
  readonly reason: string | null;
}

/** One pull approval in its public projection. */
export interface WorkbenchDvsPullApprovalObservation {
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly table: string;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly quorum: number;
  /** Per-approval approver allowlist override; null inherits the node allowlist. */
  readonly approvers: readonly string[] | null;
  readonly reason: string | null;
  readonly decisionReason: string | null;
  readonly state: WorkbenchDvsPullApprovalState;
  readonly approvals: readonly WorkbenchDvsPullApprovalGrantObservation[];
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly consumedAt: number | null;
  readonly history: readonly WorkbenchDvsPullApprovalHistoryObservation[];
}

/** Per-state pull approval counts, plus the total of the counted scope. */
export interface WorkbenchDvsPullApprovalCounts {
  readonly pending: number;
  readonly approved: number;
  readonly rejected: number;
  readonly withdrawn: number;
  readonly consumed: number;
  readonly expired: number;
  readonly total: number;
}

/** Continuity link of a DVS hash-chained audit trail as observed by the Workbench. */
export interface WorkbenchDvsAuditAnchorObservation {
  readonly seq: number;
  readonly hash: string;
}

/** Summary of one DVS audit chain observed by the Workbench. */
export interface WorkbenchDvsAuditObservation {
  readonly entries: number;
  readonly head: WorkbenchDvsAuditAnchorObservation | null;
  readonly anchor: WorkbenchDvsAuditAnchorObservation | null;
  readonly valid: boolean;
}

/** One hash-chained DVS connector mutation as observed by the Workbench. */
export interface WorkbenchDvsConnectorAuditEntryObservation {
  readonly seq: number;
  readonly at: number;
  readonly action: WorkbenchDvsConnectorAction;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly digest: string;
  readonly hash: string;
}

/** Validated query for the DVS connector audit history route. */
export interface WorkbenchDvsConnectorAuditQuery {
  readonly action?: WorkbenchDvsConnectorAction;
  readonly connectorId?: string;
  readonly after?: number;
  readonly limit: number;
}

/** One page of DVS connector audit history answered to the Workbench. */
export interface WorkbenchDvsConnectorAuditPage {
  readonly entries: readonly WorkbenchDvsConnectorAuditEntryObservation[];
  /** Entries past the cursor matching the action and connector filters. */
  readonly matched: number;
  readonly nextAfter: number | null;
}

/** Per-connector data-plane counters as observed by the Workbench. */
export interface WorkbenchDvsConnectorUsageObservation {
  readonly connectorId: string;
  readonly pull: number;
  readonly refusals: number;
  readonly lastDecisionId: string | null;
}

/** One deterministic DVS pull decision as observed by the Workbench. */
export interface WorkbenchDvsDecisionObservation {
  readonly decisionId: string;
  readonly operation: 'pull';
  readonly connectorId: string;
  readonly kind: string;
  readonly table: string;
  readonly priority: number;
}

/** Validated query for the DVS pull decision listing route. */
export interface WorkbenchDvsDecisionQuery {
  readonly connectorId?: string;
  readonly limit: number;
}

/** One page of DVS pull decisions answered to the Workbench. */
export interface WorkbenchDvsDecisionPage {
  readonly decisions: readonly WorkbenchDvsDecisionObservation[];
  /** Decisions matching the connector filter before the limit is applied. */
  readonly matched: number;
}

/** Complete connector-plane snapshot a host source answers for one read. */
export interface WorkbenchDvsConnectorPlaneObservation {
  readonly connectors: readonly WorkbenchDvsConnectorObservation[];
  /** Hash-chain summary of connector registry mutations. */
  readonly connectorAudit: WorkbenchDvsAuditObservation;
  /** Retained connector mutation audit entries in ascending sequence order. */
  readonly connectorEntries: readonly WorkbenchDvsConnectorAuditEntryObservation[];
  readonly approvals: readonly WorkbenchDvsPullApprovalObservation[];
  /** Hash-chain summary of pull approval lifecycle transitions. */
  readonly audit: WorkbenchDvsAuditObservation;
  /** Per-connector data-plane counters sorted by connector id; bounded by `MAX_WORKBENCH_DVS_USAGE`. */
  readonly usage: readonly WorkbenchDvsConnectorUsageObservation[];
  /** Retained pull decisions in newest-first order; bounded by the data-plane retention cap. */
  readonly decisions: readonly WorkbenchDvsDecisionObservation[];
}

/** Host reader projecting live DVS connector state into Workbench observations. */
export type WorkbenchDvsConnectorPlaneSource = () => WorkbenchDvsConnectorPlaneObservation | null;

/** Host writer applying one decision to a pending DVS pull approval. */
export type WorkbenchDvsPullApprovalWriter = (
  approvalId: string,
  reason: string | null,
  actor: string,
) => WorkbenchDvsPullApprovalObservation | Promise<WorkbenchDvsPullApprovalObservation>;

/**
 * Optional host control for the inline DVS pull approval routes. The Workbench
 * extension never imports the DVS extension; the composition root wires these
 * callbacks to the live pull approval ledger. Without it both decision routes
 * answer `503 E_VIEW_BACKEND_UNAVAILABLE`.
 */
export interface WorkbenchDvsPullApprovalControl {
  readonly approve: WorkbenchDvsPullApprovalWriter;
  readonly reject: WorkbenchDvsPullApprovalWriter;
}

/** Validated query for the pull approval listing route. */
export interface WorkbenchDvsPullApprovalQuery {
  readonly state?: WorkbenchDvsPullApprovalState;
  readonly connectorId?: string;
  readonly table?: string;
  readonly limit: number;
}

/** Scope counts narrow to a connector, a table or both. */
export interface WorkbenchDvsPullApprovalScope {
  readonly connectorId?: string;
  readonly table?: string;
}

/** Narrow a string to the closed pull approval state set. */
export function isWorkbenchDvsPullApprovalState(
  value: string,
): value is WorkbenchDvsPullApprovalState {
  return (WORKBENCH_DVS_PULL_APPROVAL_STATES as readonly string[]).includes(value);
}

/** Narrow a string to the closed DVS connector action set. */
export function isWorkbenchDvsConnectorAction(
  value: string,
): value is WorkbenchDvsConnectorAction {
  return (WORKBENCH_DVS_CONNECTOR_ACTIONS as readonly string[]).includes(value);
}

/**
 * Validate the connector listing query. The route takes no parameters, so any
 * query key answers `400 E_VALIDATION_FAILED` rather than being ignored.
 */
export function parseWorkbenchDvsConnectorListQuery(url: URL): void {
  const keys = [...url.searchParams.keys()];
  if (keys.length > 0) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query parameters are not supported here: ${keys.join(', ')}`,
    );
  }
}

/**
 * Validate the connector audit history query: closed keys `action`,
 * `connectorId`, `after` and `limit`. Unknown keys answer `400
 * E_VALIDATION_FAILED`; malformed values answer `422 E_VIEW_BAD_INPUT`. The
 * cursor `after` selects entries strictly newer than the given sequence.
 */
export function parseWorkbenchDvsConnectorAuditQuery(url: URL): WorkbenchDvsConnectorAuditQuery {
  for (const name of url.searchParams.keys()) {
    if (name !== 'action' && name !== 'connectorId' && name !== 'after' && name !== 'limit') {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  const action = url.searchParams.get('action');
  if (action !== null && !isWorkbenchDvsConnectorAction(action)) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `action must be one of ${WORKBENCH_DVS_CONNECTOR_ACTIONS.join(', ')}`,
    );
  }
  const connectorId = url.searchParams.get('connectorId');
  if (
    connectorId !== null &&
    (connectorId.length === 0 || connectorId.length > MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH)
  ) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `connectorId must be a non-empty string of at most ${MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH} characters`,
    );
  }
  const rawAfter = url.searchParams.get('after');
  let after: number | undefined;
  if (rawAfter !== null) {
    if (!/^[0-9]+$/.test(rawAfter)) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'after must be a non-negative integer');
    }
    const value = Number(rawAfter);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'after must be a non-negative integer');
    }
    after = value;
  }
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT;
  if (rawLimit !== null) {
    if (!/^[0-9]+$/.test(rawLimit)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT}`,
      );
    }
    const value = Number(rawLimit);
    if (value < 1 || value > MAX_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT}`,
      );
    }
    limit = value;
  }
  return {
    ...(action === null ? {} : { action }),
    ...(connectorId === null ? {} : { connectorId }),
    ...(after === undefined ? {} : { after }),
    limit,
  };
}

/**
 * Apply the validated action, connector, cursor and limit bounds to one
 * snapshot. Entries stay in ascending sequence order; `nextAfter` names the
 * last returned sequence when more matches remain so the caller can page.
 */
export function filterWorkbenchDvsConnectorAudit(
  entries: readonly WorkbenchDvsConnectorAuditEntryObservation[],
  query: WorkbenchDvsConnectorAuditQuery,
): WorkbenchDvsConnectorAuditPage {
  const after = query.after ?? 0;
  const matched = entries.filter(
    (entry) =>
      entry.seq > after &&
      (query.action === undefined || entry.action === query.action) &&
      (query.connectorId === undefined || entry.connectorId === query.connectorId),
  );
  const page = matched.slice(0, query.limit);
  const nextAfter = matched.length > page.length ? page[page.length - 1]!.seq : null;
  return { entries: page, matched: matched.length, nextAfter };
}

/**
 * Validate the DVS pull decision listing query: closed keys `connectorId` and
 * `limit`. Unknown keys answer `400 E_VALIDATION_FAILED`; malformed values
 * answer `422 E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchDvsDecisionQuery(url: URL): WorkbenchDvsDecisionQuery {
  for (const name of url.searchParams.keys()) {
    if (name !== 'connectorId' && name !== 'limit') {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  const connectorId = url.searchParams.get('connectorId');
  if (
    connectorId !== null &&
    (connectorId.length === 0 || connectorId.length > MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH)
  ) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `connectorId must be a non-empty string of at most ${MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH} characters`,
    );
  }
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_WORKBENCH_DVS_DECISION_LIMIT;
  if (rawLimit !== null) {
    if (!/^[0-9]+$/.test(rawLimit)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_DVS_DECISION_LIMIT}`,
      );
    }
    const value = Number(rawLimit);
    if (value < 1 || value > MAX_WORKBENCH_DVS_DECISION_LIMIT) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_DVS_DECISION_LIMIT}`,
      );
    }
    limit = value;
  }
  return {
    ...(connectorId === null ? {} : { connectorId }),
    limit,
  };
}

/**
 * Apply the validated connector filter and limit to one newest-first decision
 * snapshot. `matched` counts every matching decision before the limit applies.
 */
export function filterWorkbenchDvsDecisions(
  decisions: readonly WorkbenchDvsDecisionObservation[],
  query: WorkbenchDvsDecisionQuery,
): WorkbenchDvsDecisionPage {
  const matched =
    query.connectorId === undefined
      ? decisions
      : decisions.filter((decision) => decision.connectorId === query.connectorId);
  return { decisions: matched.slice(0, query.limit), matched: matched.length };
}

/**
 * Validate the pull approval listing query: closed keys `state`, `connectorId`,
 * `table` and `limit`, with bounded non-empty string filters and a bounded
 * positive integer limit. Unknown keys and malformed values reject the whole
 * read.
 */
export function parseWorkbenchDvsPullApprovalQuery(url: URL): WorkbenchDvsPullApprovalQuery {
  for (const name of url.searchParams.keys()) {
    if (name !== 'state' && name !== 'connectorId' && name !== 'table' && name !== 'limit') {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  const state = url.searchParams.get('state');
  if (state !== null && !isWorkbenchDvsPullApprovalState(state)) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `state must be one of ${WORKBENCH_DVS_PULL_APPROVAL_STATES.join(', ')}`,
    );
  }
  const connectorId = url.searchParams.get('connectorId');
  if (
    connectorId !== null &&
    (connectorId.length === 0 || connectorId.length > MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH)
  ) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `connectorId must be a non-empty string of at most ${MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH} characters`,
    );
  }
  const table = url.searchParams.get('table');
  if (table !== null && (table.length === 0 || table.length > MAX_WORKBENCH_DVS_TABLE_LENGTH)) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `table must be a non-empty string of at most ${MAX_WORKBENCH_DVS_TABLE_LENGTH} characters`,
    );
  }
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_WORKBENCH_DVS_PULL_APPROVAL_LIMIT;
  if (rawLimit !== null) {
    if (!/^[0-9]+$/.test(rawLimit)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_DVS_PULL_APPROVAL_LIMIT}`,
      );
    }
    const value = Number(rawLimit);
    if (value < 1 || value > MAX_WORKBENCH_DVS_PULL_APPROVAL_LIMIT) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_DVS_PULL_APPROVAL_LIMIT}`,
      );
    }
    limit = value;
  }
  return {
    ...(state === null ? {} : { state }),
    ...(connectorId === null ? {} : { connectorId }),
    ...(table === null ? {} : { table }),
    limit,
  };
}

/** Apply the validated state, connector, table and limit bounds to one snapshot. */
export function filterWorkbenchDvsPullApprovals(
  approvals: readonly WorkbenchDvsPullApprovalObservation[],
  query: WorkbenchDvsPullApprovalQuery,
): readonly WorkbenchDvsPullApprovalObservation[] {
  const byConnector =
    query.connectorId === undefined
      ? approvals
      : approvals.filter((approval) => approval.connectorId === query.connectorId);
  const byTable =
    query.table === undefined
      ? byConnector
      : byConnector.filter((approval) => approval.table === query.table);
  const matched =
    query.state === undefined
      ? byTable
      : byTable.filter((approval) => approval.state === query.state);
  return matched.slice(0, query.limit);
}

/**
 * Count approvals per state inside the connector and table scope, ignoring the
 * state filter so a filtered read still reports the state distribution of its
 * scope.
 */
export function summarizeWorkbenchDvsPullApprovals(
  approvals: readonly WorkbenchDvsPullApprovalObservation[],
  scope: WorkbenchDvsPullApprovalScope = {},
): WorkbenchDvsPullApprovalCounts {
  const counts = {
    pending: 0,
    approved: 0,
    rejected: 0,
    withdrawn: 0,
    consumed: 0,
    expired: 0,
    total: 0,
  };
  for (const approval of approvals) {
    if (scope.connectorId !== undefined && approval.connectorId !== scope.connectorId) continue;
    if (scope.table !== undefined && approval.table !== scope.table) continue;
    counts[approval.state] += 1;
    counts.total += 1;
  }
  return counts;
}

/**
 * Validate the closed body of an inline DVS pull approval decision. An absent
 * or null body means no note; otherwise the only supported field is an optional
 * string `reason` of at most {@link MAX_WORKBENCH_DVS_PULL_APPROVAL_REASON_LENGTH}
 * characters. Reasons are trimmed and an empty result becomes `null`.
 */
export function parseWorkbenchDvsPullApprovalDecisionBody(body: unknown): string | null {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'DVS pull approval decision body must be a JSON object');
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'reason') {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `DVS pull approval decision.${key} is not a supported field`,
      );
    }
  }
  const raw = record['reason'];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new NovaError('E_VIEW_BAD_INPUT', 'DVS pull approval decision.reason must be a string');
  }
  const reason = raw.trim();
  if (reason.length === 0) return null;
  if (reason.length > MAX_WORKBENCH_DVS_PULL_APPROVAL_REASON_LENGTH) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `DVS pull approval decision.reason must be at most ${MAX_WORKBENCH_DVS_PULL_APPROVAL_REASON_LENGTH} characters`,
    );
  }
  return reason;
}
