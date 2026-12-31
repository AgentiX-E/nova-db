/**
 * Prometheus metrics for extension lifecycle slots and lifecycle approvals.
 *
 * The exporter only reads committed lifecycle state: it lists the slot
 * snapshots the node knows about and aggregates the approval ledger counters
 * at the current instant. It never transitions a slot, never sweeps an
 * approval and never contacts a registry. Slots are sorted by id so repeated
 * scrapes stay comparable.
 */
import type { ExtensionApprovalMetrics } from './extension-approvals.ts';
import type { ExtensionLifecycleStatus } from './extension-lifecycle.ts';
import { escapePrometheusLabelValue } from './prometheus.ts';

/** One extension slot summary exposed by the metrics snapshot. */
export interface ExtensionSlotMetric {
  readonly slotId: string;
  readonly state: string;
  readonly version: string | null;
  readonly installedVersions: number;
  readonly busy: boolean;
}

/** Frozen extension metrics collected from one lifecycle surface. */
export interface ExtensionMetricsSnapshot {
  readonly slots: readonly ExtensionSlotMetric[];
  readonly approvals: ExtensionApprovalMetrics;
}

/** Read-only lifecycle surface the extension metrics exporter reads. */
export interface ExtensionMetricsSource {
  status(): ExtensionLifecycleStatus;
  approvalMetrics(): ExtensionApprovalMetrics;
}

/** Numeric approval counter fields paired with their stable `state` label. */
type ApprovalCounterField =
  | 'total'
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'failed'
  | 'expired'
  | 'nearDue'
  | 'nearDueAcknowledged'
  | 'nearDueSnoozed'
  | 'expiredAcknowledged'
  | 'expiredSnoozed';

const APPROVAL_COUNTERS: readonly (readonly [string, ApprovalCounterField])[] =
  Object.freeze([
    ['total', 'total'],
    ['pending', 'pending'],
    ['approved', 'approved'],
    ['rejected', 'rejected'],
    ['failed', 'failed'],
    ['expired', 'expired'],
    ['near_due', 'nearDue'],
    ['near_due_acknowledged', 'nearDueAcknowledged'],
    ['near_due_snoozed', 'nearDueSnoozed'],
    ['expired_acknowledged', 'expiredAcknowledged'],
    ['expired_snoozed', 'expiredSnoozed'],
  ]);

/** Collect one frozen snapshot from a lifecycle surface without mutating it. */
export function collectExtensionMetrics(source: ExtensionMetricsSource): ExtensionMetricsSnapshot {
  const lifecycle = source.status();
  const slots = [...lifecycle.slots]
    .sort((left, right) => left.slotId.localeCompare(right.slotId))
    .map((slot) =>
      Object.freeze({
        slotId: slot.slotId,
        state: slot.state,
        version: slot.version ?? null,
        installedVersions: slot.installedVersions.length,
        busy: slot.busy,
      }),
    );
  return Object.freeze({
    slots: Object.freeze(slots),
    approvals: source.approvalMetrics(),
  });
}

function secondsFromMs(value: number): number {
  return Math.floor(value / 1000);
}

/**
 * Render an extension metrics snapshot in the Prometheus text exposition
 * format. Every family emits its headers even before any slot is recorded;
 * the document ends with a newline as required by the format.
 */
export function formatExtensionMetricsPrometheus(snapshot: ExtensionMetricsSnapshot): string {
  const lines = [
    '# HELP novadb_extension_slot_info Extension slot lifecycle state; the value is always 1.',
    '# TYPE novadb_extension_slot_info gauge',
  ];
  for (const slot of snapshot.slots) {
    lines.push(
      `novadb_extension_slot_info{slot="${escapePrometheusLabelValue(slot.slotId)}",state="${escapePrometheusLabelValue(slot.state)}",version="${escapePrometheusLabelValue(slot.version ?? '')}"} 1`,
    );
  }
  lines.push(
    '# HELP novadb_extension_slot_installed_versions Number of installed versions of one extension slot.',
    '# TYPE novadb_extension_slot_installed_versions gauge',
  );
  for (const slot of snapshot.slots) {
    lines.push(
      `novadb_extension_slot_installed_versions{slot="${escapePrometheusLabelValue(slot.slotId)}"} ${slot.installedVersions}`,
    );
  }
  lines.push(
    '# HELP novadb_extension_slot_busy Whether one extension slot is busy with a lifecycle transition.',
    '# TYPE novadb_extension_slot_busy gauge',
  );
  for (const slot of snapshot.slots) {
    lines.push(
      `novadb_extension_slot_busy{slot="${escapePrometheusLabelValue(slot.slotId)}"} ${slot.busy ? 1 : 0}`,
    );
  }
  lines.push(
    '# HELP novadb_extension_approvals Extension lifecycle approval records by state.',
    '# TYPE novadb_extension_approvals gauge',
  );
  for (const [label, field] of APPROVAL_COUNTERS) {
    lines.push(`novadb_extension_approvals{state="${label}"} ${snapshot.approvals[field]}`);
  }
  lines.push(
    '# HELP novadb_extension_approvals_next_deadline_timestamp_seconds Unix time of the earliest pending approval deadline, 0 when none is pending.',
    '# TYPE novadb_extension_approvals_next_deadline_timestamp_seconds gauge',
  );
  lines.push(
    `novadb_extension_approvals_next_deadline_timestamp_seconds ${
      snapshot.approvals.nextDeadlineAt === null
        ? 0
        : secondsFromMs(snapshot.approvals.nextDeadlineAt)
    }`,
  );
  return `${lines.join('\n')}\n`;
}
