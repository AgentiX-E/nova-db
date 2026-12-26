/**
 * Extension observability projection for the Workbench extension.
 *
 * The node composition root owns extension lifecycle, approval, rollout,
 * lease and release-watcher state; the Workbench extension never imports the
 * node package. This module owns the neutral observation shape the host
 * injects through a source function and the pure projections the Workbench
 * observation routes serve from it. An absent source is a valid state: the
 * routes answer `available: false` instead of failing, so a deployment without
 * an extension lifecycle still renders the Workbench cleanly.
 */

/** Recent events and approvals carried when a request omits `limit`. */
export const DEFAULT_EXTENSION_OBSERVATION_LIMIT = 50;

/** Largest `limit` the observation routes accept. */
export const MAX_EXTENSION_OBSERVATION_LIMIT = 200;

/** Approval states the observation routes accept as a `state` filter. */
export const WORKBENCH_EXTENSION_APPROVAL_STATES = Object.freeze([
  'pending',
  'approved',
  'rejected',
  'failed',
] as const);

export type WorkbenchExtensionApprovalState = (typeof WORKBENCH_EXTENSION_APPROVAL_STATES)[number];

/** One resource a lifecycle phase currently holds for a slot version. */
export interface WorkbenchExtensionResourceObservation {
  readonly name: string;
  readonly kind: string;
  readonly phase: string;
  readonly version: string;
}

/** Current lifecycle state of one extension slot. */
export interface WorkbenchExtensionSlotObservation {
  readonly slotId: string;
  readonly state: string;
  readonly version: string | null;
  readonly activeVersion: string | null;
  readonly standbyVersion: string | null;
  readonly installedVersions: readonly string[];
  readonly busy: boolean;
  readonly resources: readonly WorkbenchExtensionResourceObservation[];
}

/** One node that reported the target version could not load. */
export interface WorkbenchExtensionRolloutFailureObservation {
  readonly nodeId: string;
  readonly reason: string | null;
}

/** Cross-node confirmation verdict for one slot version. */
export interface WorkbenchExtensionRolloutObservation {
  readonly slotId: string;
  readonly version: string;
  readonly policy: string;
  readonly phase: string;
  readonly nodes: readonly string[];
  readonly confirmed: readonly string[];
  readonly failed: readonly WorkbenchExtensionRolloutFailureObservation[];
  readonly missing: readonly string[];
  readonly ready: boolean;
  readonly reason: string | null;
}

/** One entry of the node's lifecycle event trail. */
export interface WorkbenchExtensionEventObservation {
  readonly type: string;
  readonly timestamp: number;
  readonly slotId: string;
  readonly nodeId: string;
  readonly version: string;
}

/** One approval record held by the node's approval ledger. */
export interface WorkbenchExtensionApprovalObservation {
  readonly id: string;
  readonly slotId: string;
  readonly action: string;
  readonly version: string;
  readonly nodeId: string;
  readonly state: string;
  readonly requestedAt: number;
  readonly requestReason: string | null;
  readonly decidedAt: number | null;
  readonly decidedBy: string | null;
  readonly reason: string | null;
  readonly executedAt: number | null;
  readonly failureCode: string | null;
}

/** Current two-version upgrade lease of one slot. */
export interface WorkbenchExtensionLeaseObservation {
  readonly slotId: string;
  readonly active: string | null;
  readonly retiring: string | null;
  readonly revoked: readonly string[];
}

/** One event of the declarative release watcher. */
export interface WorkbenchExtensionReleaseEventObservation {
  readonly type: string;
  readonly timestamp: number;
  readonly slotId: string | null;
  readonly version: string | null;
}

/** Current state of the declarative release watcher. */
export interface WorkbenchExtensionReleaseObservation {
  readonly manifest: string;
  readonly running: boolean;
  readonly events: readonly WorkbenchExtensionReleaseEventObservation[];
}

/** Everything the Workbench extension observes about extension state on a node. */
export interface WorkbenchExtensionObservation {
  readonly nodeId: string | null;
  readonly slots: readonly WorkbenchExtensionSlotObservation[];
  readonly rollouts: readonly WorkbenchExtensionRolloutObservation[];
  readonly events: readonly WorkbenchExtensionEventObservation[];
  readonly approvals: readonly WorkbenchExtensionApprovalObservation[];
  readonly leases: readonly WorkbenchExtensionLeaseObservation[];
  readonly releases: WorkbenchExtensionReleaseObservation | null;
}

/** Host-supplied reader returning the current observation, or `null` when unconfigured. */
export type WorkbenchExtensionObservationSource = () => WorkbenchExtensionObservation | null;

/** Slot counts derived from an observation. */
export interface WorkbenchExtensionSlotSummary {
  readonly total: number;
  readonly busy: number;
  readonly stateCounts: Readonly<Record<string, number>>;
}

/** Aggregate counts rendered at the top of the Workbench extension panel. */
export interface WorkbenchExtensionObservationSummary {
  readonly available: boolean;
  readonly nodeId: string | null;
  readonly slots: WorkbenchExtensionSlotSummary;
  readonly approvals: number;
  readonly pendingApprovals: number;
  readonly rollouts: number;
  readonly readyRollouts: number;
  readonly events: number;
  readonly leases: number;
  readonly releaseRunning: boolean | null;
}

/** One slot narrowed with the events, approvals, lease and rollout naming it. */
export interface WorkbenchExtensionSlotDetail {
  readonly slot: WorkbenchExtensionSlotObservation | null;
  readonly events: readonly WorkbenchExtensionEventObservation[];
  readonly approvals: readonly WorkbenchExtensionApprovalObservation[];
  readonly lease: WorkbenchExtensionLeaseObservation | null;
  readonly rollout: WorkbenchExtensionRolloutObservation | null;
}

/** Narrow a raw query string to the closed approval-state set. */
export function isWorkbenchExtensionApprovalState(value: string): value is WorkbenchExtensionApprovalState {
  return (WORKBENCH_EXTENSION_APPROVAL_STATES as readonly string[]).includes(value);
}

/** Aggregate slot, approval, rollout, event, lease and release counts. */
export function summarizeExtensionObservation(
  observation: WorkbenchExtensionObservation | null,
): WorkbenchExtensionObservationSummary {
  if (observation === null) {
    return {
      available: false,
      nodeId: null,
      slots: { total: 0, busy: 0, stateCounts: {} },
      approvals: 0,
      pendingApprovals: 0,
      rollouts: 0,
      readyRollouts: 0,
      events: 0,
      leases: 0,
      releaseRunning: null,
    };
  }
  const stateCounts: Record<string, number> = {};
  let busy = 0;
  for (const slot of observation.slots) {
    if (slot.busy) busy += 1;
    stateCounts[slot.state] = (stateCounts[slot.state] ?? 0) + 1;
  }
  let pendingApprovals = 0;
  for (const approval of observation.approvals) {
    if (approval.state === 'pending') pendingApprovals += 1;
  }
  let readyRollouts = 0;
  for (const rollout of observation.rollouts) {
    if (rollout.ready) readyRollouts += 1;
  }
  return {
    available: true,
    nodeId: observation.nodeId,
    slots: { total: observation.slots.length, busy, stateCounts },
    approvals: observation.approvals.length,
    pendingApprovals,
    rollouts: observation.rollouts.length,
    readyRollouts,
    events: observation.events.length,
    leases: observation.leases.length,
    releaseRunning: observation.releases === null ? null : observation.releases.running,
  };
}

/** The newest `limit` lifecycle events, oldest first, or none when unconfigured. */
export function sliceExtensionEvents(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
): readonly WorkbenchExtensionEventObservation[] {
  if (observation === null) return [];
  return observation.events.slice(-limit);
}

/**
 * The newest `limit` approvals, oldest first. `state` narrows the result to one
 * lifecycle state when supplied; an unknown state yields an empty list.
 */
export function sliceExtensionApprovals(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
  state?: string,
): readonly WorkbenchExtensionApprovalObservation[] {
  if (observation === null) return [];
  const matched =
    state === undefined
      ? observation.approvals
      : observation.approvals.filter((approval) => approval.state === state);
  return matched.slice(-limit);
}

/**
 * One slot narrowed with the events, approvals, lease and last recorded
 * rollout that name it. An unconfigured observation or an unknown slot answers
 * a null slot and empty collections; callers decide whether that is a 404.
 */
export function extensionSlotDetail(
  observation: WorkbenchExtensionObservation | null,
  slotId: string,
): WorkbenchExtensionSlotDetail {
  const slot = observation?.slots.find((entry) => entry.slotId === slotId) ?? null;
  if (observation === null || slot === null) {
    return { slot: null, events: [], approvals: [], lease: null, rollout: null };
  }
  const rollout = [...observation.rollouts].reverse().find((entry) => entry.slotId === slotId) ?? null;
  return {
    slot,
    events: observation.events.filter((event) => event.slotId === slotId),
    approvals: observation.approvals.filter((approval) => approval.slotId === slotId),
    lease: observation.leases.find((entry) => entry.slotId === slotId) ?? null,
    rollout,
  };
}
