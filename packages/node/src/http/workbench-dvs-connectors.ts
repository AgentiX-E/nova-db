/**
 * Projects the node's DVS connector registry and pull approval ledger into the
 * neutral Workbench observation shape.
 *
 * The Workbench extension package never imports the DVS extension package, so
 * this composition-root module is the only place that sees both. The
 * projection is read-only and bounded; connector locations and credential
 * references are redacted exactly like the DVS control listing, so the
 * Workbench never exposes more than the extension HTTP surface already does.
 */
import { readFileSync } from 'node:fs';
import {
  MAX_WORKBENCH_DVS_CONNECTORS,
  MAX_WORKBENCH_DVS_USAGE,
  type WorkbenchDvsAuditAnchorObservation,
  type WorkbenchDvsAuditObservation,
  type WorkbenchDvsConnectorAuditEntryObservation,
  type WorkbenchDvsConnectorObservation,
  type WorkbenchDvsConnectorPlaneObservation,
  type WorkbenchDvsConnectorUsageObservation,
  type WorkbenchDvsDecisionObservation,
  type WorkbenchDvsPullApprovalObservation,
} from '@agentix-e/novadb-extension-workbench';
import {
  MAX_DVS_PULL_APPROVALS,
  createConnectorRegistry,
  createDvsPullApprovals,
  parseDvsDataPlaneSnapshot,
  type ConnectorListEntry,
  type DvsConnectorAuditEntry,
  type DvsConnectorAuditVerification,
  type DvsConnectorUsage,
  type DvsDecision,
  type DvsPullApproval,
  type DvsPullApprovalAuditVerification,
} from '@agentix-e/novadb-extension-dvs';

/**
 * Most pull approvals projected per Workbench read. Matches the bounded ledger
 * capacity, so the Workbench sees every approval the ledger retains.
 */
export const WORKBENCH_DVS_APPROVAL_PROJECTION_LIMIT = MAX_DVS_PULL_APPROVALS;

/** Files that define the shared DVS connector plane. */
export interface DvsConnectorPlaneFileInputs {
  readonly registryFile: string;
  readonly approvalFile: string;
  /** Durable data-plane snapshot file; omitted or null observes empty usage and decisions. */
  readonly dataPlaneFile?: string | null;
  /** Clock used to report due pending approvals as expired; defaults to the wall clock. */
  readonly now?: () => number;
}

function projectConnector(entry: ConnectorListEntry): WorkbenchDvsConnectorObservation {
  return {
    id: entry.id,
    kind: entry.kind,
    location: '[redacted]',
    credentialsRef: entry.credentialsRef === null ? null : '[redacted]',
    priority: entry.priority,
    pullApproval: entry.pullApproval,
    pullApprovalQuorum: entry.pullApprovalQuorum,
    pullApprovalApprovers:
      entry.pullApprovalApprovers === null ? null : [...entry.pullApprovalApprovers],
    pullApprovalTtlMs: entry.pullApprovalTtlMs,
    capabilities: [...entry.capabilities],
  };
}

/** Project one pull approval record into its bounded Workbench observation. */
export function projectDvsPullApproval(
  view: DvsPullApproval,
): WorkbenchDvsPullApprovalObservation {
  return {
    approvalId: view.approvalId,
    connectorId: view.connectorId,
    connectorKind: view.connectorKind,
    table: view.table,
    requestedBy: view.requestedBy,
    requestedAt: view.requestedAt,
    expiresAt: view.expiresAt,
    quorum: view.quorum,
    approvers: view.approvers === null ? null : [...view.approvers],
    reason: view.reason,
    decisionReason: view.decisionReason,
    state: view.state,
    approvals: view.approvals.map((grant) => ({
      actor: grant.actor,
      at: grant.at,
      reason: grant.reason,
    })),
    decidedBy: view.decidedBy,
    decidedAt: view.decidedAt,
    consumedAt: view.consumedAt,
    history: view.history.map((entry) => ({
      event: entry.event,
      at: entry.at,
      actor: entry.actor,
      reason: entry.reason,
    })),
  };
}

function projectAuditAnchor(
  anchor: { readonly seq: number; readonly hash: string } | null,
): WorkbenchDvsAuditAnchorObservation | null {
  return anchor === null ? null : { seq: anchor.seq, hash: anchor.hash };
}

function projectConnectorAudit(
  verification: DvsConnectorAuditVerification,
): WorkbenchDvsAuditObservation {
  return {
    entries: verification.checked,
    head: projectAuditAnchor(verification.head),
    anchor: projectAuditAnchor(verification.anchor),
    valid: verification.valid,
  };
}

function projectConnectorAuditEntry(
  entry: DvsConnectorAuditEntry,
): WorkbenchDvsConnectorAuditEntryObservation {
  return {
    seq: entry.seq,
    at: entry.at,
    action: entry.action,
    connectorId: entry.connectorId,
    connectorKind: entry.connectorKind,
    digest: entry.digest,
    hash: entry.hash,
  };
}

function projectPullApprovalAudit(
  verification: DvsPullApprovalAuditVerification,
): WorkbenchDvsAuditObservation {
  return {
    entries: verification.checked,
    head: projectAuditAnchor(verification.head),
    anchor: projectAuditAnchor(verification.anchor),
    valid: verification.valid,
  };
}

function projectUsage(entry: DvsConnectorUsage): WorkbenchDvsConnectorUsageObservation {
  return {
    connectorId: entry.connectorId,
    pull: entry.pull,
    refusals: entry.refusals,
    lastDecisionId: entry.lastDecisionId,
  };
}

function projectDecision(entry: DvsDecision): WorkbenchDvsDecisionObservation {
  return {
    decisionId: entry.decisionId,
    operation: entry.operation,
    connectorId: entry.connectorId,
    kind: entry.kind,
    table: entry.table,
    priority: entry.priority,
  };
}

function readJsonSnapshot(filePath: string): unknown {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Observe the shared DVS connector plane from its durable files instead of one
 * process's in-memory copies. Every node process pointing at the same data
 * directory therefore observes the same connectors, pull approvals and audit
 * chains, including changes committed by another process, and a missing,
 * unreadable or malformed file reads as an empty surface. A pending approval
 * whose lifetime elapsed is reported as expired.
 */
export function observeDvsConnectorPlaneFiles(
  inputs: DvsConnectorPlaneFileInputs,
): WorkbenchDvsConnectorPlaneObservation {
  const registry = createConnectorRegistry({
    snapshot: readJsonSnapshot(inputs.registryFile),
  });
  const approvals = createDvsPullApprovals({
    snapshot: readJsonSnapshot(inputs.approvalFile),
    ...(inputs.now === undefined ? {} : { now: inputs.now }),
  });
  const dataPlane = parseDvsDataPlaneSnapshot(
    typeof inputs.dataPlaneFile === 'string' ? readJsonSnapshot(inputs.dataPlaneFile) : null,
  );
  return {
    connectors: registry
      .list(undefined)
      .slice(0, MAX_WORKBENCH_DVS_CONNECTORS)
      .map(projectConnector),
    connectorAudit: projectConnectorAudit(registry.verifyAudit()),
    connectorEntries: registry.snapshot().audit.entries.map(projectConnectorAuditEntry),
    approvals: approvals
      .list({ limit: WORKBENCH_DVS_APPROVAL_PROJECTION_LIMIT })
      .approvals.map(projectDvsPullApproval),
    audit: projectPullApprovalAudit(approvals.verifyAudit()),
    usage: dataPlane.usage.slice(0, MAX_WORKBENCH_DVS_USAGE).map(projectUsage),
    decisions: dataPlane.decisions.map(projectDecision),
  };
}
