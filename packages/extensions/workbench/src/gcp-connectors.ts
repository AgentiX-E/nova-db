/**
 * Read-only Workbench projection of the GCP connector plane.
 *
 * The Workbench extension never imports the GCP extension package. The node
 * composition root reads the durable GCP connector registry snapshot and hands
 * a plain projection to the gateway through `gcpConnectorPlane`; these modules
 * validate the closed query surface and narrow that projection for the two
 * observation routes. Locations and credential references stay redacted so the
 * Workbench never exposes more than the control plane already does.
 */
import { NovaError } from './errors.ts';

/** Connector lifecycle actions recorded by the GCP connector audit chain. */
export const WORKBENCH_GCP_CONNECTOR_ACTIONS = ['register', 'update', 'remove'] as const;

/** Connector lifecycle action observed by the Workbench. */
export type WorkbenchGcpConnectorAction = (typeof WORKBENCH_GCP_CONNECTOR_ACTIONS)[number];

/** Most GCP connectors projected from the node per Workbench read. */
export const MAX_WORKBENCH_GCP_CONNECTORS = 64;

/** Default number of connector audit entries a Workbench read returns. */
export const DEFAULT_WORKBENCH_GCP_AUDIT_LIMIT = 50;

/** Largest number of connector audit entries a Workbench read returns. */
export const MAX_WORKBENCH_GCP_AUDIT_LIMIT = 128;

/** Longest GCP connector id the Workbench accepts as a filter bound. */
export const MAX_WORKBENCH_GCP_CONNECTOR_ID_LENGTH = 64;

/** Default number of health probe records a Workbench read returns. */
export const DEFAULT_WORKBENCH_GCP_HEALTH_PROBE_LIMIT = 20;

/** Largest number of health probe records a Workbench read returns. */
export const MAX_WORKBENCH_GCP_HEALTH_PROBE_LIMIT = 128;

const GCP_CONNECTOR_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/** One registered GCP connector as observed by the Workbench. */
export interface WorkbenchGcpConnectorObservation {
  readonly id: string;
  readonly kind: string;
  readonly location: string;
  readonly credentialsRef: string;
  readonly priority: number;
  readonly capabilities: readonly string[];
}

/** Continuity link of the GCP connector audit chain as observed by the Workbench. */
export interface WorkbenchGcpAuditAnchorObservation {
  readonly seq: number;
  readonly hash: string;
}

/** Summary of the GCP connector audit chain observed by the Workbench. */
export interface WorkbenchGcpAuditObservation {
  readonly entries: number;
  readonly head: WorkbenchGcpAuditAnchorObservation | null;
  readonly anchor: WorkbenchGcpAuditAnchorObservation | null;
  readonly valid: boolean;
}

/** One hash-chained GCP connector mutation as observed by the Workbench. */
export interface WorkbenchGcpConnectorAuditEntryObservation {
  readonly seq: number;
  readonly at: number;
  readonly action: WorkbenchGcpConnectorAction;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly digest: string;
  readonly hash: string;
}

/** Read-only GCP credential chain descriptor as observed by the Workbench. */
export interface WorkbenchGcpCredentialDescriptorObservation {
  readonly chain: readonly string[];
  readonly provider: string;
  readonly source: 'default-chain' | 'configured';
  readonly expireAfterMs: number;
  readonly secretsInConfig: false;
}

/** Health probe answer for one GCP connector as observed by the Workbench. */
export interface WorkbenchGcpConnectorHealthObservation {
  readonly ok: boolean;
  readonly message: string | null;
  readonly capabilities: readonly string[];
}

/** One credential reference bound to a set of GCP connectors. */
export interface WorkbenchGcpCredentialBindingObservation {
  /** Opaque binding label: `default` or `named-<n>` in lexicographic reference order. */
  readonly binding: string;
  readonly kind: 'default' | 'named';
  readonly connectors: readonly string[];
  readonly provider: string;
  readonly source: 'default-chain' | 'configured';
}

/** One recorded GCP connector health probe as observed by the Workbench. */
export interface WorkbenchGcpHealthProbeObservation {
  readonly at: number;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly message: string | null;
}

/** Validated query for the connector health probe history route. */
export interface WorkbenchGcpHealthProbeQuery {
  readonly connectorId?: string;
  readonly limit: number;
}

/** One page of connector health probe history answered to the Workbench. */
export interface WorkbenchGcpHealthProbePage {
  readonly probes: readonly WorkbenchGcpHealthProbeObservation[];
  /** Retained probes matching the connector filter before the limit. */
  readonly matched: number;
}

/** Host control probing one GCP connector through its live driver. */
export type WorkbenchGcpConnectorHealthProbe = (
  id: string,
) => Promise<WorkbenchGcpConnectorHealthObservation> | WorkbenchGcpConnectorHealthObservation;

/** Complete connector-plane snapshot a host source answers for one read. */
export interface WorkbenchGcpConnectorPlaneObservation {
  readonly connectors: readonly WorkbenchGcpConnectorObservation[];
  /** Hash-chain summary of connector registry mutations. */
  readonly audit: WorkbenchGcpAuditObservation;
  /** Retained connector mutation audit entries in ascending sequence order. */
  readonly entries: readonly WorkbenchGcpConnectorAuditEntryObservation[];
  /** Credential chain descriptor; never carries secrets. */
  readonly credentials: WorkbenchGcpCredentialDescriptorObservation;
  /** Credential reference bindings derived from the registered connectors. */
  readonly bindings: readonly WorkbenchGcpCredentialBindingObservation[];
  /** Retained health probe records in ascending time order. */
  readonly probes: readonly WorkbenchGcpHealthProbeObservation[];
}

/** Host reader projecting live GCP connector state into Workbench observations. */
export type WorkbenchGcpConnectorPlaneSource = () => WorkbenchGcpConnectorPlaneObservation | null;

/** Validated query for the connector audit history route. */
export interface WorkbenchGcpConnectorAuditQuery {
  readonly action?: WorkbenchGcpConnectorAction;
  readonly connectorId?: string;
  readonly after?: number;
  readonly limit: number;
}

/** One page of connector audit history answered to the Workbench. */
export interface WorkbenchGcpConnectorAuditPage {
  readonly entries: readonly WorkbenchGcpConnectorAuditEntryObservation[];
  /** Entries past the cursor matching the action and connector filters. */
  readonly matched: number;
  readonly nextAfter: number | null;
}

/** Narrow a string to the GCP connector id grammar. */
export function isWorkbenchGcpConnectorId(value: string): boolean {
  return GCP_CONNECTOR_ID_PATTERN.test(value);
}

/** Narrow a string to the closed GCP connector action set. */
export function isWorkbenchGcpConnectorAction(
  value: string,
): value is WorkbenchGcpConnectorAction {
  return (WORKBENCH_GCP_CONNECTOR_ACTIONS as readonly string[]).includes(value);
}

/**
 * Validate the connector listing query. The route takes no parameters, so any
 * query key answers `400 E_VALIDATION_FAILED` rather than being ignored.
 */
export function parseWorkbenchGcpConnectorListQuery(url: URL): void {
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
export function parseWorkbenchGcpConnectorAuditQuery(url: URL): WorkbenchGcpConnectorAuditQuery {
  for (const name of url.searchParams.keys()) {
    if (name !== 'action' && name !== 'connectorId' && name !== 'after' && name !== 'limit') {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  const action = url.searchParams.get('action');
  if (action !== null && !isWorkbenchGcpConnectorAction(action)) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `action must be one of ${WORKBENCH_GCP_CONNECTOR_ACTIONS.join(', ')}`,
    );
  }
  const connectorId = url.searchParams.get('connectorId');
  if (connectorId !== null && !GCP_CONNECTOR_ID_PATTERN.test(connectorId)) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `connectorId must match the GCP connector id grammar and hold at most ${MAX_WORKBENCH_GCP_CONNECTOR_ID_LENGTH} characters`,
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
  let limit = DEFAULT_WORKBENCH_GCP_AUDIT_LIMIT;
  if (rawLimit !== null) {
    if (!/^[0-9]+$/.test(rawLimit)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_GCP_AUDIT_LIMIT}`,
      );
    }
    const value = Number(rawLimit);
    if (value < 1 || value > MAX_WORKBENCH_GCP_AUDIT_LIMIT) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_GCP_AUDIT_LIMIT}`,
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
export function filterWorkbenchGcpConnectorAudit(
  entries: readonly WorkbenchGcpConnectorAuditEntryObservation[],
  query: WorkbenchGcpConnectorAuditQuery,
): WorkbenchGcpConnectorAuditPage {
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
 * Validate the connector health probe history query: closed keys `connectorId`
 * and `limit`. Unknown keys answer `400 E_VALIDATION_FAILED`; malformed values
 * answer `422 E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchGcpHealthProbeQuery(url: URL): WorkbenchGcpHealthProbeQuery {
  for (const name of url.searchParams.keys()) {
    if (name !== 'connectorId' && name !== 'limit') {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
  const connectorId = url.searchParams.get('connectorId');
  if (connectorId !== null && !GCP_CONNECTOR_ID_PATTERN.test(connectorId)) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `connectorId must match the GCP connector id grammar and hold at most ${MAX_WORKBENCH_GCP_CONNECTOR_ID_LENGTH} characters`,
    );
  }
  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_WORKBENCH_GCP_HEALTH_PROBE_LIMIT;
  if (rawLimit !== null) {
    if (!/^[0-9]+$/.test(rawLimit)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_GCP_HEALTH_PROBE_LIMIT}`,
      );
    }
    const value = Number(rawLimit);
    if (value < 1 || value > MAX_WORKBENCH_GCP_HEALTH_PROBE_LIMIT) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `limit must be an integer between 1 and ${MAX_WORKBENCH_GCP_HEALTH_PROBE_LIMIT}`,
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
 * Apply the validated connector filter and limit to the retained probe
 * history. Probes stay newest first in the answer and `matched` counts every
 * matching retained probe before the limit.
 */
export function filterWorkbenchGcpHealthProbes(
  probes: readonly WorkbenchGcpHealthProbeObservation[],
  query: WorkbenchGcpHealthProbeQuery,
): WorkbenchGcpHealthProbePage {
  const matched = probes.filter(
    (probe) => query.connectorId === undefined || probe.connectorId === query.connectorId,
  );
  const page = matched.slice(-query.limit).reverse();
  return { probes: page, matched: matched.length };
}
