/**
 * Projects NovaDB node extension state into the neutral Workbench observation
 * shape.
 *
 * The Workbench extension package never imports the node package. This module
 * is the composition-root side of that boundary: it reads whichever extension
 * surfaces the node configured (the lifecycle surface and the upgrade surface)
 * and maps them onto the plain observation structure the Workbench routes
 * serve. With no surface configured it answers `null` so the Workbench reports
 * `available: false` instead of inventing empty live state. Every closed slot
 * is listed, so a slot the node never touched appears as `absent` rather than
 * disappearing from the panel.
 */
import { readFileSync } from 'node:fs';
import type {
  WorkbenchExtensionApprovalObservation,
  WorkbenchExtensionAuditObservation,
  WorkbenchExtensionEventObservation,
  WorkbenchExtensionLeaseObservation,
  WorkbenchExtensionObservation,
  WorkbenchExtensionReleaseObservation,
  WorkbenchExtensionRolloutObservation,
  WorkbenchExtensionSlotObservation,
} from '@agentix-e/novadb-extension-workbench';
import type { ExtensionLifecycleEvent, ExtensionLifecycleSnapshot } from '@agentix-e/db-node/extension';
import {
  MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT,
  type ExtensionLifecycleSurface,
  type ExtensionRolloutVerdict,
} from './extension-lifecycle.ts';
import type { ExtensionApprovalRecord } from './extension-approvals.ts';
import {
  EXTENSION_SLOT_IDS,
  type ExtensionLeaseView,
  type ExtensionReleaseStatus,
  type ExtensionUpgradeSurface,
} from './extension-upgrades.ts';
import type { ExtensionUpgradeAuditEntry } from './upgrade-audit.ts';

/**
 * Most upgrade audit entries the observation reads per slot. The audit log
 * itself is durable and unbounded by slot; the observation keeps a bounded
 * recent window so every stream poll stays cheap.
 */
export const EXTENSION_OBSERVATION_AUDIT_LIMIT = 20;

/**
 * Longest release manifest body the observation projects, in characters. The
 * manifest watcher already parsed the file; the observation exposes a bounded
 * preview so a large manifest cannot inflate every stream frame.
 */
export const EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT = 4096;

/**
 * Read the release manifest text bounded to the observation window. Returns a
 * null body when the file cannot be read so the panel reports an absent body
 * instead of failing the observation.
 */
export function readExtensionReleaseManifest(path: string): {
  readonly manifestBody: string | null;
  readonly manifestTruncated: boolean;
} {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { manifestBody: null, manifestTruncated: false };
  }
  if (text.length > EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT) {
    return {
      manifestBody: text.slice(0, EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT),
      manifestTruncated: true,
    };
  }
  return { manifestBody: text, manifestTruncated: false };
}

/** The node extension surfaces an observation reads from. */
export interface ExtensionObservationInputs {
  readonly lifecycle: ExtensionLifecycleSurface | null;
  readonly upgrades: ExtensionUpgradeSurface | null;
}

function projectSlot(snapshot: ExtensionLifecycleSnapshot): WorkbenchExtensionSlotObservation {
  return {
    slotId: snapshot.slotId,
    state: snapshot.state,
    version: snapshot.version ?? null,
    activeVersion: snapshot.activeVersion ?? null,
    standbyVersion: snapshot.standbyVersion ?? null,
    installedVersions: [...snapshot.installedVersions],
    busy: snapshot.busy,
    resources: snapshot.resources.map((resource) => ({
      name: resource.name,
      kind: resource.kind,
      phase: resource.phase,
      version: resource.version,
    })),
  };
}

function absentSlot(slotId: string): WorkbenchExtensionSlotObservation {
  return {
    slotId,
    state: 'absent',
    version: null,
    activeVersion: null,
    standbyVersion: null,
    installedVersions: [],
    busy: false,
    resources: [],
  };
}

function projectRollout(verdict: ExtensionRolloutVerdict): WorkbenchExtensionRolloutObservation {
  return {
    slotId: verdict.slotId,
    version: verdict.version,
    policy: verdict.policy,
    phase: verdict.phase,
    nodes: [...verdict.nodes],
    confirmed: [...verdict.confirmed],
    failed: verdict.failed.map((failure) => ({ nodeId: failure.nodeId, reason: failure.reason ?? null })),
    missing: [...verdict.missing],
    ready: verdict.ready,
    reason: verdict.reason ?? null,
  };
}

function projectEvent(event: ExtensionLifecycleEvent): WorkbenchExtensionEventObservation {
  return {
    type: event.type,
    timestamp: event.timestamp,
    slotId: event.slotId,
    nodeId: event.nodeId,
    version: event.version,
  };
}

function projectApproval(record: ExtensionApprovalRecord): WorkbenchExtensionApprovalObservation {
  return {
    id: record.id,
    slotId: record.slotId,
    action: record.action,
    version: record.version,
    nodeId: record.nodeId,
    state: record.state,
    requestedAt: record.requestedAt,
    requestReason: record.requestReason ?? null,
    requestedBy: record.requestedBy ?? null,
    requiredApprovals: record.requiredApprovals,
    signatures: record.signatures.map((signature) => ({
      approver: signature.approver ?? null,
      decidedAt: signature.decidedAt,
      reason: signature.reason ?? null,
    })),
    decidedAt: record.decidedAt ?? null,
    decidedBy: record.decidedBy ?? null,
    reason: record.reason ?? null,
    executedAt: record.executedAt ?? null,
    failureCode: record.failureCode ?? null,
    expiredAt: record.expiredAt ?? null,
  };
}

function projectLease(view: ExtensionLeaseView): WorkbenchExtensionLeaseObservation {
  return {
    slotId: view.slotId,
    active: view.active,
    retiring: view.retiring,
    revoked: [...view.revoked],
  };
}

function projectReleases(view: ExtensionReleaseStatus | null): WorkbenchExtensionReleaseObservation | null {
  if (view === null) return null;
  const body = readExtensionReleaseManifest(view.manifest);
  return {
    manifest: view.manifest,
    running: view.running,
    events: view.events.map((event) => ({
      type: event.type,
      timestamp: event.timestamp,
      slotId: event.slotId ?? null,
      version: event.version ?? null,
    })),
    manifestBody: body.manifestBody,
    manifestTruncated: body.manifestTruncated,
  };
}

function projectAudit(entry: ExtensionUpgradeAuditEntry): WorkbenchExtensionAuditObservation {
  return {
    seq: entry.seq,
    slotId: entry.slotId,
    action: entry.action,
    timestamp: entry.timestamp,
    ok: entry.ok,
    errorCode: entry.error?.code ?? null,
    events: entry.events.map((event) => ({
      type: event.type,
      timestamp: event.timestamp,
      version: event.version ?? null,
    })),
  };
}

/**
 * Build the Workbench observation from whichever extension surfaces this node
 * configured. Returns `null` when neither surface exists so the Workbench
 * reports `available: false` instead of inventing empty live state.
 */
export function observeExtensionLifecycle(
  inputs: ExtensionObservationInputs,
): WorkbenchExtensionObservation | null {
  const { lifecycle, upgrades } = inputs;
  if (lifecycle === null && upgrades === null) return null;
  let nodeId: string | null = null;
  const slots: WorkbenchExtensionSlotObservation[] = [];
  const rollouts: WorkbenchExtensionRolloutObservation[] = [];
  const events: WorkbenchExtensionEventObservation[] = [];
  const approvals: WorkbenchExtensionApprovalObservation[] = [];
  if (lifecycle !== null) {
    const status = lifecycle.status();
    nodeId = status.nodeId;
    const observed = new Map(status.slots.map((slot) => [slot.slotId, slot]));
    for (const slotId of EXTENSION_SLOT_IDS) {
      const slot = observed.get(slotId);
      slots.push(slot === undefined ? absentSlot(slotId) : projectSlot(slot));
    }
    rollouts.push(...status.rollouts.map(projectRollout));
    events.push(...lifecycle.events(MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT).map(projectEvent));
    approvals.push(...lifecycle.approvals().map(projectApproval));
  }
  const leases =
    upgrades === null ? [] : EXTENSION_SLOT_IDS.map((slotId) => projectLease(upgrades.lease(slotId)));
  const audits: WorkbenchExtensionAuditObservation[] = [];
  if (upgrades !== null) {
    for (const slotId of EXTENSION_SLOT_IDS) {
      const page = upgrades.audit(slotId, EXTENSION_OBSERVATION_AUDIT_LIMIT);
      audits.push(...page.entries.map(projectAudit));
    }
    audits.sort((left, right) => left.seq - right.seq);
  }
  return {
    nodeId,
    slots,
    rollouts,
    events,
    approvals,
    leases,
    releases: upgrades === null ? null : projectReleases(upgrades.releases()),
    audits,
  };
}
