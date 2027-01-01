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

/** One registered AWS connector as observed by the Workbench. */
export interface WorkbenchAwsConnectorObservation {
  readonly id: string;
  readonly kind: string;
  readonly location: string;
  readonly credentialsRef: string;
  readonly priority: number;
  readonly approval: WorkbenchAwsConnectorApprovalPolicy;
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

/** One push approval in its public projection (payload items stay private). */
export interface WorkbenchAwsPushApprovalObservation {
  readonly approvalId: string;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly state: WorkbenchAwsPushApprovalState;
  readonly requestedBy: string;
  readonly requestedAt: number;
  readonly reason: string | null;
  readonly decisionReason: string | null;
  readonly itemCount: number;
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly result: WorkbenchAwsPushApprovalResultObservation | null;
  readonly error: WorkbenchAwsPushApprovalErrorObservation | null;
}

/** Per-state approval counts, plus the total of the counted scope. */
export interface WorkbenchAwsPushApprovalCounts {
  readonly pending: number;
  readonly approved: number;
  readonly completed: number;
  readonly failed: number;
  readonly rejected: number;
  readonly total: number;
}

/** Complete connector-plane snapshot a host source answers for one read. */
export interface WorkbenchAwsConnectorPlaneObservation {
  readonly connectors: readonly WorkbenchAwsConnectorObservation[];
  readonly approvals: readonly WorkbenchAwsPushApprovalObservation[];
}

/** Host reader projecting live AWS connector state into Workbench observations. */
export type WorkbenchAwsConnectorPlaneSource = () => WorkbenchAwsConnectorPlaneObservation | null;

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

/**
 * Validate the connector listing query. The route takes no parameters, so any
 * query key answers `422 E_VALIDATION_FAILED` rather than being ignored.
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

/** Count approvals per state inside the connector scope, ignoring state filters. */
export function summarizeWorkbenchAwsPushApprovals(
  approvals: readonly WorkbenchAwsPushApprovalObservation[],
  connectorId?: string,
): WorkbenchAwsPushApprovalCounts {
  const counts = { pending: 0, approved: 0, completed: 0, failed: 0, rejected: 0, total: 0 };
  for (const approval of approvals) {
    if (connectorId !== undefined && approval.connectorId !== connectorId) continue;
    counts[approval.state] += 1;
    counts.total += 1;
  }
  return counts;
}
