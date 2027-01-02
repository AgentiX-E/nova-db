/**
 * Read-only Workbench projection of the AWS connector plane.
 *
 * The Workbench extension never imports the AWS extension package. The node
 * composition root reads the connector registry and push-approval ledger and
 * hands a plain snapshot to the gateway through `awsConnectorPlane`; these
 * modules validate the closed query surface and narrow that snapshot for the
 * two observation routes. Approvals are already public projections, so the
 * stored write payloads never reach the Workbench.
 */
import { createHash } from 'node:crypto';
import { NovaError } from './errors.ts';

/** Approval policies a registered connector can declare. */
export const WORKBENCH_AWS_CONNECTOR_APPROVAL_POLICIES = ['none', 'required'] as const;

/** Connector approval policy as observed by the Workbench. */
export type WorkbenchAwsConnectorApprovalPolicy =
  (typeof WORKBENCH_AWS_CONNECTOR_APPROVAL_POLICIES)[number];

/** Push approval states the Workbench can filter and count. */
export const WORKBENCH_AWS_PUSH_APPROVAL_STATES = [
  'pending',
  'approved',
  'completed',
  'failed',
  'rejected',
  'expired',
] as const;

/** One push approval state observed by the Workbench. */
export type WorkbenchAwsPushApprovalState =
  (typeof WORKBENCH_AWS_PUSH_APPROVAL_STATES)[number];

/** Most push approvals projected from the node per Workbench read. */
export const MAX_WORKBENCH_AWS_CONNECTORS = 64;

/** Default number of push approvals a Workbench read returns. */
export const DEFAULT_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT = 50;

/** Largest number of push approvals a Workbench read returns. */
export const MAX_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT = 128;

/** Longest connector id the Workbench accepts as a filter bound. */
export const MAX_WORKBENCH_AWS_CONNECTOR_ID_LENGTH = 64;

/** Connector lifecycle actions recorded by the AWS connector audit chain. */
export const WORKBENCH_AWS_CONNECTOR_ACTIONS = ['register', 'update', 'remove'] as const;

/** Connector lifecycle action observed by the Workbench. */
export type WorkbenchAwsConnectorAction = (typeof WORKBENCH_AWS_CONNECTOR_ACTIONS)[number];

/** Default number of connector audit entries a Workbench read returns. */
export const DEFAULT_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT = 50;

/** Largest number of connector audit entries a Workbench read returns. */
export const MAX_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT = 128;

/** Largest decision note accepted on an inline push approval decision. */
export const MAX_WORKBENCH_AWS_PUSH_APPROVAL_REASON_LENGTH = 512;

/** Decisions the Workbench can apply to a pending push approval. */
export const WORKBENCH_AWS_PUSH_APPROVAL_DECISIONS = ['approve', 'reject'] as const;

/** One inline decision accepted by the Workbench AWS approval routes. */
export type WorkbenchAwsPushApprovalDecision =
  (typeof WORKBENCH_AWS_PUSH_APPROVAL_DECISIONS)[number];

/** One registered AWS connector as observed by the Workbench. */
export interface WorkbenchAwsConnectorObservation {
  readonly id: string;
  readonly kind: string;
  readonly location: string;
  readonly credentialsRef: string;
  readonly priority: number;
  readonly approval: WorkbenchAwsConnectorApprovalPolicy;
  /** Connector-level push approval quorum override; null uses the node setting. */
  readonly approvalQuorum: number | null;
  /** Connector-level push approval allowlist override; null uses the node allowlist. */
  readonly approvalApprovers: readonly string[] | null;
  /** Connector-level push approval groups; null uses none. */
  readonly approvalGroups: readonly string[] | null;
  /** Connector-level push approval lifetime override; null uses the node TTL. */
  readonly approvalTtlMs: number | null;
  readonly capabilities: readonly string[];
}

/** Settlement of an approved push, mirroring the driver push result. */
export interface WorkbenchAwsPushApprovalResultObservation {
  readonly applied: number;
  readonly degraded: boolean;
}

/** Failure recorded when an approved push could not reach its service. */
export interface WorkbenchAwsPushApprovalErrorObservation {
  readonly code: string;
  readonly detail: string;
}

/** One recorded step of a push approval's lifecycle as observed by the Workbench. */
export interface WorkbenchAwsPushApprovalHistoryObservation {
  readonly event: string;
  readonly at: number;
  readonly actor: string | null;
  readonly reason: string | null;
}

/** One distinct approver's grant towards a push approval's quorum. */
export interface WorkbenchAwsPushApprovalGrantObservation {
  readonly actor: string;
  readonly at: number;
  readonly reason: string | null;
}

/** One push approval in its public projection (payload items stay private). */
export interface WorkbenchAwsPushApprovalObservation {
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly state: WorkbenchAwsPushApprovalState;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly quorum: number;
  readonly reason: string | null;
  readonly decisionReason: string | null;
  readonly itemCount: number;
  readonly groups: readonly string[] | null;
  readonly approvals: readonly WorkbenchAwsPushApprovalGrantObservation[];
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly result: WorkbenchAwsPushApprovalResultObservation | null;
  readonly error: WorkbenchAwsPushApprovalErrorObservation | null;
  readonly history: readonly WorkbenchAwsPushApprovalHistoryObservation[];
}

/** Per-state approval counts, plus the total of the counted scope. */
export interface WorkbenchAwsPushApprovalCounts {
  readonly pending: number;
  readonly approved: number;
  readonly completed: number;
  readonly failed: number;
  readonly rejected: number;
  readonly expired: number;
  readonly total: number;
}

/** Continuity link of the push-approval audit chain as observed by the Workbench. */
export interface WorkbenchAwsPushApprovalAuditAnchorObservation {
  readonly seq: number;
  readonly digest: string;
}

/** Push-approval audit chain summary observed by the Workbench. */
export interface WorkbenchAwsPushApprovalAuditObservation {
  readonly entries: number;
  readonly head: WorkbenchAwsPushApprovalAuditAnchorObservation | null;
  readonly anchor: WorkbenchAwsPushApprovalAuditAnchorObservation | null;
  readonly valid: boolean;
}

/** Continuity link of the AWS connector audit chain as observed by the Workbench. */
export interface WorkbenchAwsConnectorAuditAnchorObservation {
  readonly seq: number;
  readonly hash: string;
}

/** Summary of the AWS connector audit chain observed by the Workbench. */
export interface WorkbenchAwsConnectorAuditObservation {
  readonly entries: number;
  readonly head: WorkbenchAwsConnectorAuditAnchorObservation | null;
  readonly anchor: WorkbenchAwsConnectorAuditAnchorObservation | null;
  readonly valid: boolean;
}

/** One hash-chained AWS connector mutation as observed by the Workbench. */
export interface WorkbenchAwsConnectorAuditEntryObservation {
  readonly seq: number;
  readonly at: number;
  readonly action: WorkbenchAwsConnectorAction;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly digest: string;
  readonly hash: string;
}

/** Validated query for the AWS connector audit history route. */
export interface WorkbenchAwsConnectorAuditQuery {
  readonly action?: WorkbenchAwsConnectorAction;
  readonly connectorId?: string;
  readonly after?: number;
  readonly limit: number;
}

/** One page of AWS connector audit history answered to the Workbench. */
export interface WorkbenchAwsConnectorAuditPage {
  readonly entries: readonly WorkbenchAwsConnectorAuditEntryObservation[];
  /** Entries past the cursor matching the action and connector filters. */
  readonly matched: number;
  readonly nextAfter: number | null;
}

/** Complete connector-plane snapshot a host source answers for one read. */
export interface WorkbenchAwsConnectorPlaneObservation {
  readonly connectors: readonly WorkbenchAwsConnectorObservation[];
  readonly approvals: readonly WorkbenchAwsPushApprovalObservation[];
  /** Hash-chain summary of push approval lifecycle transitions. */
  readonly audit: WorkbenchAwsPushApprovalAuditObservation;
  /** Hash-chain summary of connector registry mutations. */
  readonly connectorAudit: WorkbenchAwsConnectorAuditObservation;
  /** Retained connector mutation audit entries in ascending sequence order. */
  readonly connectorEntries: readonly WorkbenchAwsConnectorAuditEntryObservation[];
}

/** Host reader projecting live AWS connector state into Workbench observations. */
export type WorkbenchAwsConnectorPlaneSource = () => WorkbenchAwsConnectorPlaneObservation | null;

/** Frame events the AWS connector observation stream journals for replay. */
export const WORKBENCH_AWS_STREAM_JOURNAL_EVENTS = ['ready', 'change', 'resync'] as const;

/** Journaled frame event of the AWS connector observation stream. */
export type WorkbenchAwsStreamJournalEvent = (typeof WORKBENCH_AWS_STREAM_JOURNAL_EVENTS)[number];

/** One journaled frame of the AWS connector stream, addressed by its snapshot digest. */
export interface WorkbenchAwsStreamJournalEntry {
  readonly event: WorkbenchAwsStreamJournalEvent;
  readonly digest: string;
  readonly at: string;
}

/** Result of replaying journaled frames after a client-supplied resume marker. */
export interface WorkbenchAwsStreamReplay {
  readonly kind: 'replayed' | 'unknown';
  readonly entries: readonly WorkbenchAwsStreamJournalEntry[];
}

/**
 * Host journal for the AWS connector observation stream. The composition root
 * persists frames in the node data directory so a reconnecting client, even
 * one served by another process sharing that directory, resumes after its
 * `Last-Event-ID` digest instead of starting over. The Workbench extension
 * never writes files itself; it only calls this structural port.
 */
export interface WorkbenchAwsStreamJournal {
  append(event: WorkbenchAwsStreamJournalEvent, digest: string): void;
  replayAfter(digest: string): WorkbenchAwsStreamReplay;
}

/** Pattern of a valid AWS connector stream `Last-Event-ID` snapshot digest. */
export const WORKBENCH_AWS_STREAM_EVENT_ID_PATTERN = /^[0-9a-f]{16}$/;

/** Narrow a string to a valid AWS connector stream resume digest. */
export function isWorkbenchAwsStreamEventId(value: string): boolean {
  return WORKBENCH_AWS_STREAM_EVENT_ID_PATTERN.test(value);
}

/** Host writer applying one decision to a pending AWS push approval. */
export type WorkbenchAwsPushApprovalWriter = (
  approvalId: string,
  reason: string | null,
  actor: string,
) => WorkbenchAwsPushApprovalObservation | Promise<WorkbenchAwsPushApprovalObservation>;

/**
 * Optional host control for the inline AWS approval routes. The Workbench
 * extension never imports the AWS extension; the composition root wires these
 * callbacks to the live AWS gateway. Without it both decision routes answer
 * `503 E_VIEW_BACKEND_UNAVAILABLE`.
 */
export interface WorkbenchAwsPushApprovalControl {
  readonly approve: WorkbenchAwsPushApprovalWriter;
  readonly reject: WorkbenchAwsPushApprovalWriter;
}

/** Validated query for the push-approval listing route. */
export interface WorkbenchAwsPushApprovalQuery {
  readonly state?: WorkbenchAwsPushApprovalState;
  readonly connectorId?: string;
  readonly limit: number;
}

/** Narrow a string to the closed push approval state set. */
export function isWorkbenchAwsPushApprovalState(value: string): value is WorkbenchAwsPushApprovalState {
  return (WORKBENCH_AWS_PUSH_APPROVAL_STATES as readonly string[]).includes(value);
}

/** Narrow a string to the closed AWS connector action set. */
export function isWorkbenchAwsConnectorAction(
  value: string,
): value is WorkbenchAwsConnectorAction {
  return (WORKBENCH_AWS_CONNECTOR_ACTIONS as readonly string[]).includes(value);
}

/**
 * Validate the connector listing query. The route takes no parameters, so any
 * query key answers `400 E_VALIDATION_FAILED` rather than being ignored.
 */
export function parseWorkbenchAwsConnectorListQuery(url: URL): void {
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
export function parseWorkbenchAwsConnectorAuditQuery(url: URL): WorkbenchAwsConnectorAuditQuery {
  for (const name of url.searchParams.keys()) {
    if (name !== 'action' && name !== 'connectorId' && name !== 'after' && name !== 'limit') {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  const action = url.searchParams.get('action');
  if (action !== null && !isWorkbenchAwsConnectorAction(action)) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `action must be one of ${WORKBENCH_AWS_CONNECTOR_ACTIONS.join(', ')}`,
    );
  }
  const connectorId = url.searchParams.get('connectorId');
  if (
    connectorId !== null &&
    (connectorId.length === 0 || connectorId.length > MAX_WORKBENCH_AWS_CONNECTOR_ID_LENGTH)
  ) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `connectorId must be a non-empty string of at most ${MAX_WORKBENCH_AWS_CONNECTOR_ID_LENGTH} characters`,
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
  let limit = DEFAULT_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT;
  if (rawLimit !== null) {
    if (!/^[0-9]+$/.test(rawLimit)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT}`,
      );
    }
    const value = Number(rawLimit);
    if (value < 1 || value > MAX_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT}`,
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
export function filterWorkbenchAwsConnectorAudit(
  entries: readonly WorkbenchAwsConnectorAuditEntryObservation[],
  query: WorkbenchAwsConnectorAuditQuery,
): WorkbenchAwsConnectorAuditPage {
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
 * Validate the push-approval listing query: closed keys `state`, `connectorId`
 * and `limit`, with a bounded positive integer limit and a bounded connector
 * filter. Unknown keys and malformed values reject the whole read.
 */
export function parseWorkbenchAwsPushApprovalQuery(url: URL): WorkbenchAwsPushApprovalQuery {
  for (const name of url.searchParams.keys()) {
    if (name !== 'state' && name !== 'connectorId' && name !== 'limit') {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  const state = url.searchParams.get('state');
  if (state !== null && !isWorkbenchAwsPushApprovalState(state)) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `state must be one of ${WORKBENCH_AWS_PUSH_APPROVAL_STATES.join(', ')}`,
    );
  }
  const connectorId = url.searchParams.get('connectorId');
  if (
    connectorId !== null &&
    (connectorId.length === 0 || connectorId.length > MAX_WORKBENCH_AWS_CONNECTOR_ID_LENGTH)
  ) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `connectorId must be a non-empty string of at most ${MAX_WORKBENCH_AWS_CONNECTOR_ID_LENGTH} characters`,
    );
  }
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT;
  if (rawLimit !== null) {
    if (!/^[0-9]+$/.test(rawLimit)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT}`,
      );
    }
    const value = Number(rawLimit);
    if (value < 1 || value > MAX_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT}`,
      );
    }
    limit = value;
  }
  return {
    ...(state === null ? {} : { state }),
    ...(connectorId === null ? {} : { connectorId }),
    limit,
  };
}

/** Apply the validated state, connector and limit bounds to one snapshot. */
export function filterWorkbenchAwsPushApprovals(
  approvals: readonly WorkbenchAwsPushApprovalObservation[],
  query: WorkbenchAwsPushApprovalQuery,
): readonly WorkbenchAwsPushApprovalObservation[] {
  const scoped =
    query.connectorId === undefined
      ? approvals
      : approvals.filter((approval) => approval.connectorId === query.connectorId);
  const matched =
    query.state === undefined ? scoped : scoped.filter((approval) => approval.state === query.state);
  return matched.slice(0, query.limit);
}

/**
 * Short content digest of one connector-plane snapshot. The stream compares it
 * between polls so identical reads never emit a change frame.
 */
export function workbenchAwsConnectorPlaneDigest(
  plane: WorkbenchAwsConnectorPlaneObservation | null,
): string {
  return createHash('sha256').update(JSON.stringify(plane)).digest('hex').slice(0, 16);
}

/** Count approvals per state inside the connector scope, ignoring state filters. */
export function summarizeWorkbenchAwsPushApprovals(
  approvals: readonly WorkbenchAwsPushApprovalObservation[],
  connectorId?: string,
): WorkbenchAwsPushApprovalCounts {
  const counts = { pending: 0, approved: 0, completed: 0, failed: 0, rejected: 0, expired: 0, total: 0 };
  for (const approval of approvals) {
    if (connectorId !== undefined && approval.connectorId !== connectorId) continue;
    counts[approval.state] += 1;
    counts.total += 1;
  }
  return counts;
}

/**
 * Validate the closed body of an inline AWS push approval decision. An absent
 * or null body means no note; otherwise the only supported field is an optional
 * string `reason` of at most {@link MAX_WORKBENCH_AWS_PUSH_APPROVAL_REASON_LENGTH}
 * characters. Reasons are trimmed and an empty result becomes `null`.
 */
export function parseWorkbenchAwsPushApprovalDecisionBody(body: unknown): string | null {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'AWS push approval decision body must be a JSON object');
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'reason') {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `AWS push approval decision.${key} is not a supported field`,
      );
    }
  }
  const raw = record['reason'];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new NovaError('E_VIEW_BAD_INPUT', 'AWS push approval decision.reason must be a string');
  }
  const reason = raw.trim();
  if (reason.length === 0) return null;
  if (reason.length > MAX_WORKBENCH_AWS_PUSH_APPROVAL_REASON_LENGTH) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `AWS push approval decision.reason must be at most ${MAX_WORKBENCH_AWS_PUSH_APPROVAL_REASON_LENGTH} characters`,
    );
  }
  return reason;
}
