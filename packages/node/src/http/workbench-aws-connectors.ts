/**
 * Projects the node's AWS connector registry and push-approval ledger into the
 * neutral Workbench observation shape.
 *
 * The Workbench extension package never imports the AWS extension package, so
 * this composition-root module is the only place that sees both. The projection
 * is read-only and bounded; approvals carry their public projection only, so
 * stored write payloads stay inside the ledger.
 */
import { readFileSync } from 'node:fs';
import type {
  WorkbenchAwsConnectorAuditEntryObservation,
  WorkbenchAwsConnectorAuditObservation,
  WorkbenchAwsConnectorObservation,
  WorkbenchAwsConnectorPlaneObservation,
  WorkbenchAwsPushApprovalAuditObservation,
  WorkbenchAwsPushApprovalObservation,
} from '@agentix-e/novadb-extension-workbench';
import {
  createAwsConnectorRegistry,
  observeAwsPushApprovalSnapshot,
  type AwsConnectorAuditEntry,
  type AwsConnectorAuditVerification,
  type AwsConnectorListEntry,
  type AwsConnectorRegistry,
  type AwsPushApprovalLedger,
  type AwsPushApprovalView,
} from '@agentix-e/novadb-extension-aws';

/**
 * Most push approvals projected per Workbench read. Matches the bounded ledger
 * capacity, so the Workbench sees every approval the ledger retains.
 */
export const WORKBENCH_AWS_APPROVAL_PROJECTION_LIMIT = 128;

/** The node AWS surfaces an observation reads from. */
export interface AwsConnectorPlaneInputs {
  readonly registry: AwsConnectorRegistry | null;
  readonly approvals: AwsPushApprovalLedger | null;
}

function projectConnector(entry: AwsConnectorListEntry): WorkbenchAwsConnectorObservation {
  return {
    id: entry.id,
    kind: entry.kind,
    location: entry.location,
    credentialsRef: entry.credentialsRef,
    priority: entry.priority,
    approval: entry.approval,
    approvalQuorum: entry.approvalQuorum,
    approvalApprovers: entry.approvalApprovers === null ? null : [...entry.approvalApprovers],
    approvalGroups: entry.approvalGroups === null ? null : [...entry.approvalGroups],
    approvalTtlMs: entry.approvalTtlMs,
    capabilities: [...entry.capabilities],
  };
}

function projectApproval(view: AwsPushApprovalView): WorkbenchAwsPushApprovalObservation {
  return {
    approvalId: view.approvalId,
    connectorId: view.connectorId,
    connectorKind: view.connectorKind,
    state: view.state,
    requestedBy: view.requestedBy,
    requestedAt: view.requestedAt,
    expiresAt: view.expiresAt,
    quorum: view.quorum,
    reason: view.reason,
    decisionReason: view.decisionReason,
    itemCount: view.itemCount,
    groups: view.groups === null ? null : [...view.groups],
    approvals: view.approvals.map((grant) => ({
      actor: grant.actor,
      at: grant.at,
      reason: grant.reason,
    })),
    decidedBy: view.decidedBy,
    decidedAt: view.decidedAt,
    result: view.result === null ? null : { applied: view.result.applied, degraded: view.result.degraded },
    error: view.error === null ? null : { code: view.error.code, detail: view.error.detail },
    history: view.history.map((entry) => ({
      event: entry.event,
      at: entry.at,
      actor: entry.actor,
      reason: entry.reason,
    })),
  };
}

function projectAudit(
  approvals: AwsPushApprovalLedger | null,
): WorkbenchAwsPushApprovalAuditObservation {
  if (approvals === null) {
    return { entries: 0, head: null, anchor: null, valid: true };
  }
  const verification = approvals.verifyAudit();
  return {
    entries: verification.checked,
    head: verification.head,
    anchor: verification.anchor,
    valid: verification.valid,
  };
}

function projectConnectorAudit(
  verification: AwsConnectorAuditVerification,
): WorkbenchAwsConnectorAuditObservation {
  return {
    entries: verification.checked,
    head:
      verification.head === null
        ? null
        : { seq: verification.head.seq, hash: verification.head.hash },
    anchor:
      verification.anchor === null
        ? null
        : { seq: verification.anchor.seq, hash: verification.anchor.hash },
    valid: verification.valid,
  };
}

function projectConnectorAuditEntry(
  entry: AwsConnectorAuditEntry,
): WorkbenchAwsConnectorAuditEntryObservation {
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

/**
 * Project one live registry and one live approval ledger into the neutral
 * bounded observation shape. Both surfaces may be absent when only one side is
 * configured.
 */
function projectAwsConnectorPlane(
  registry: AwsConnectorRegistry | null,
  approvals: AwsPushApprovalLedger | null,
): WorkbenchAwsConnectorPlaneObservation {
  return {
    connectors: registry === null ? [] : registry.list().map(projectConnector),
    approvals:
      approvals === null
        ? []
        : approvals
            .list({ limit: WORKBENCH_AWS_APPROVAL_PROJECTION_LIMIT })
            .map(projectApproval),
    audit: projectAudit(approvals),
    connectorAudit:
      registry === null
        ? { entries: 0, head: null, anchor: null, valid: true }
        : projectConnectorAudit(registry.verifyAudit()),
    connectorEntries:
      registry === null ? [] : registry.snapshot().audit.entries.map(projectConnectorAuditEntry),
  };
}

/**
 * Project the configured AWS surfaces. Answers `null` when neither surface
 * exists so the Workbench reports `available: false` instead of inventing
 * empty live state; a connector-only or approval-only surface still reports
 * what it has.
 */
export function observeAwsConnectorPlane(
  inputs: AwsConnectorPlaneInputs,
): WorkbenchAwsConnectorPlaneObservation | null {
  const { registry, approvals } = inputs;
  if (registry === null && approvals === null) return null;
  return projectAwsConnectorPlane(registry, approvals);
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

/** Files that define the shared AWS connector plane. */
export interface AwsConnectorPlaneFileInputs {
  readonly registryFile: string;
  readonly approvalFile: string;
  /** Clock used to report due pending approvals as expired; defaults to the wall clock. */
  readonly now?: () => number;
}

/**
 * Observe the shared AWS connector plane from its durable files instead of one
 * process's in-memory copies. Every node process pointing at the same data
 * directory therefore observes the same connectors, approvals and audit chain,
 * including changes committed by another process, and a missing, unreadable or
 * malformed file reads as an empty surface. Approvals are projected read-only:
 * an approval stored as claimed-but-unfinished stays approved (it is only
 * settled as interrupted when the owning process restores its ledger), and a
 * pending approval whose lifetime elapsed is reported as expired.
 */
export function observeAwsConnectorPlaneFiles(
  inputs: AwsConnectorPlaneFileInputs,
): WorkbenchAwsConnectorPlaneObservation {
  const registry = createAwsConnectorRegistry({
    snapshot: readJsonSnapshot(inputs.registryFile),
  });
  const approvals = observeAwsPushApprovalSnapshot(readJsonSnapshot(inputs.approvalFile), {
    ...(inputs.now === undefined ? {} : { now: inputs.now }),
  });
  return {
    connectors: registry.list().map(projectConnector),
    approvals: approvals.approvals
      .slice(0, WORKBENCH_AWS_APPROVAL_PROJECTION_LIMIT)
      .map(projectApproval),
    audit: {
      entries: approvals.audit.checked,
      head: approvals.audit.head,
      anchor: approvals.audit.anchor,
      valid: approvals.audit.valid,
    },
    connectorAudit: projectConnectorAudit(registry.verifyAudit()),
    connectorEntries: registry.snapshot().audit.entries.map(projectConnectorAuditEntry),
  };
}
