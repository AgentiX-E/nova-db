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
  WorkbenchExtensionAlarmActivityObservation,
  WorkbenchExtensionAlarmMetricsObservation,
  WorkbenchExtensionAlarmSubscriberObservation,
  WorkbenchExtensionAlarmSubscriberQuotaObservation,
  WorkbenchExtensionApprovalMetricsObservation,
  WorkbenchExtensionApprovalObservation,
  WorkbenchExtensionAuditObservation,
  WorkbenchExtensionAuditPage,
  WorkbenchExtensionAuditPageQuery,
  WorkbenchExtensionEventObservation,
  WorkbenchExtensionLeaseObservation,
  WorkbenchExtensionObservation,
  WorkbenchExtensionReleaseApprovalObservation,
  WorkbenchExtensionReleaseDeclarationObservation,
  WorkbenchExtensionReleaseDiffObservation,
  WorkbenchExtensionReleaseArchivedFreezeWindowObservation,
  WorkbenchExtensionReleaseEffectivePolicyObservation,
  WorkbenchExtensionReleaseGateFreezeWindowObservation,
  WorkbenchExtensionReleaseGateLeaseObservation,
  WorkbenchExtensionReleaseGateNotifyObservation,
  WorkbenchExtensionReleaseGateObservation,
  WorkbenchExtensionReleaseGateQuorumObservation,
  WorkbenchExtensionReleaseGateRuleObservation,
  WorkbenchExtensionReleaseGateSigningKeyObservation,
  WorkbenchExtensionReleaseGateWebhookRecipientObservation,
  WorkbenchExtensionReleaseGateWebhookSigningObservation,
  WorkbenchExtensionReleaseReminderDeadLetterObservation,
  WorkbenchExtensionReleaseEscalationDeadLetterObservation,
  WorkbenchExtensionReleaseHistoryEntryObservation,
  WorkbenchExtensionReleaseObservation,
  WorkbenchExtensionReleaseSigningKeyRevocationObservation,
  WorkbenchExtensionReleaseTargetObservation,
  WorkbenchExtensionRolloutObservation,
  WorkbenchExtensionSlotObservation,
} from '@agentix-e/novadb-extension-workbench';
import {
  parseExtensionReleaseManifest,
  type ExtensionReleaseManifest,
} from '@agentix-e/db-node/extension';
import type { ExtensionLifecycleEvent } from '@agentix-e/db-node/extension';
import {
  MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT,
  type ExtensionLifecycleSlotStatus,
  type ExtensionLifecycleSurface,
  type ExtensionRolloutVerdict,
} from './extension-lifecycle.ts';
import type {
  ExtensionApprovalAlarmActivity,
  ExtensionApprovalAlarmMetrics,
  ExtensionApprovalMetrics,
  ExtensionApprovalRecord,
} from './extension-approvals.ts';
import type {
  ExtensionApprovalAlarmSubscriberQuotaStatus,
  ExtensionApprovalAlarmSubscriberRecord,
} from './extension-alarm-subscribers.ts';
import {
  EXTENSION_SLOT_IDS,
  type ExtensionLeaseView,
  type ExtensionReleaseDeclaration,
  type ExtensionReleaseGateRecord,
  type ExtensionReleaseGateRuleSummary,
  type ExtensionReleaseGateSummary,
  type ExtensionReleaseHistoryEntry,
  type ExtensionReleaseManifestDiff,
  type ExtensionReleaseStatus,
  type ExtensionUpgradeSurface,
} from './extension-upgrades.ts';
import type {
  ExtensionReleaseGateFreezeWindow,
  ExtensionReleaseGateSigningKeySummary,
  ExtensionReleaseSigningKeyRevocation,
} from './release-gate.ts';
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
 * Longest release manifest text, in characters, parsed into structured slot
 * targets. A manifest over this window still projects its bounded body preview
 * but reports targets as unavailable so one declaration cannot inflate frames.
 */
export const EXTENSION_OBSERVATION_MANIFEST_PARSE_LIMIT = 65536;

/**
 * Read the release manifest text. Returns `null` when the file cannot be read
 * so the observation reports an absent body instead of failing the projection.
 */
function readReleaseManifestText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Bound already-read manifest text to the observation's preview window. */
function boundReleaseManifestBody(text: string | null): {
  readonly manifestBody: string | null;
  readonly manifestTruncated: boolean;
} {
  if (text === null) return { manifestBody: null, manifestTruncated: false };
  if (text.length > EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT) {
    return {
      manifestBody: text.slice(0, EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT),
      manifestTruncated: true,
    };
  }
  return { manifestBody: text, manifestTruncated: false };
}

/**
 * Read the release manifest text bounded to the observation window. Returns a
 * null body when the file cannot be read so the panel reports an absent body
 * instead of failing the observation.
 */
export function readExtensionReleaseManifest(path: string): {
  readonly manifestBody: string | null;
  readonly manifestTruncated: boolean;
} {
  return boundReleaseManifestBody(readReleaseManifestText(path));
}

/** Structured release targets parsed from one manifest, or refusals. */
export interface ExtensionReleaseTargets {
  readonly targets: readonly WorkbenchExtensionReleaseTargetObservation[];
  readonly valid: boolean;
}

/**
 * Parse release manifest text into declared slot targets sorted by slot id,
 * pairing each target with the slot's currently active version. Text that is
 * absent, above the parse limit or rejected by the same parser the release
 * watcher uses answers `valid: false` with no targets, so the observation
 * reports an unparsed manifest rather than guessing at its shape.
 */
export function parseExtensionReleaseTargets(
  text: string | null,
  path: string,
  currentVersion: (slotId: string) => string | null,
): ExtensionReleaseTargets {
  if (text === null || text.length > EXTENSION_OBSERVATION_MANIFEST_PARSE_LIMIT) {
    return { targets: [], valid: false };
  }
  let manifest: ExtensionReleaseManifest;
  try {
    manifest = parseExtensionReleaseManifest(text, path);
  } catch {
    return { targets: [], valid: false };
  }
  const targets = Object.keys(manifest.slots)
    .sort()
    .map((slotId) => {
      const release = manifest.slots[slotId]!;
      return {
        slotId,
        version: release.version,
        entry: release.entry,
        currentVersion: currentVersion(slotId),
      };
    });
  return { targets, valid: true };
}

/** The node extension surfaces an observation reads from. */
export interface ExtensionObservationInputs {
  readonly lifecycle: ExtensionLifecycleSurface | null;
  readonly upgrades: ExtensionUpgradeSurface | null;
}

function projectSlot(snapshot: ExtensionLifecycleSlotStatus): WorkbenchExtensionSlotObservation {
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
    restored: snapshot.restored,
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
    restored: false,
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

function projectAlarmActivity(
  entry: ExtensionApprovalAlarmActivity,
): WorkbenchExtensionAlarmActivityObservation {
  return {
    sequence: entry.sequence,
    activity: entry.activity,
    kind: entry.kind,
    approvalId: entry.approvalId,
    slotId: entry.slotId,
    deadlineAt: entry.deadlineAt,
    at: entry.at,
    actor: entry.actor ?? null,
    snoozedUntil: entry.snoozedUntil ?? null,
  };
}

function projectAlarmMetrics(
  metrics: ExtensionApprovalAlarmMetrics,
): WorkbenchExtensionAlarmMetricsObservation {
  return {
    acknowledgements: metrics.acknowledgements,
    snoozes: metrics.snoozes,
    actors: metrics.actors.map((entry) => ({
      actor: entry.actor,
      acknowledgements: entry.acknowledgements,
      snoozes: entry.snoozes,
      total: entry.total,
    })),
  };
}

function projectApprovalMetrics(
  metrics: ExtensionApprovalMetrics,
): WorkbenchExtensionApprovalMetricsObservation {
  return {
    total: metrics.total,
    pending: metrics.pending,
    approved: metrics.approved,
    rejected: metrics.rejected,
    failed: metrics.failed,
    expired: metrics.expired,
    nearDue: metrics.nearDue,
    nextDeadlineAt: metrics.nextDeadlineAt,
    oldestPendingAt: metrics.oldestPendingAt,
    nearDueMs: metrics.nearDueMs,
    nearDueAcknowledged: metrics.nearDueAcknowledged,
    nearDueSnoozed: metrics.nearDueSnoozed,
    expiredAcknowledged: metrics.expiredAcknowledged,
    expiredSnoozed: metrics.expiredSnoozed,
  };
}

function projectApproval(
  record: ExtensionApprovalRecord,
  deadlineAt: number,
): WorkbenchExtensionApprovalObservation {
  const nearDueRetry =
    record.nearDueAlarmRetry !== undefined && record.nearDueAlarmRetry.deadlineAt === deadlineAt
      ? record.nearDueAlarmRetry
      : null;
  const expiredRetry =
    record.expiredAlarmRetry !== undefined && record.expiredAlarmRetry.deadlineAt === deadlineAt
      ? record.expiredAlarmRetry
      : null;
  const nearDueAck =
    record.nearDueAlarmAck !== undefined && record.nearDueAlarmAck.deadlineAt === deadlineAt
      ? record.nearDueAlarmAck
      : null;
  const expiredAck =
    record.expiredAlarmAck !== undefined && record.expiredAlarmAck.deadlineAt === deadlineAt
      ? record.expiredAlarmAck
      : null;
  const nearDueSnooze =
    record.nearDueAlarmSnooze !== undefined && record.nearDueAlarmSnooze.deadlineAt === deadlineAt
      ? record.nearDueAlarmSnooze
      : null;
  const expiredSnooze =
    record.expiredAlarmSnooze !== undefined &&
    record.expiredAlarmSnooze.deadlineAt === deadlineAt
      ? record.expiredAlarmSnooze
      : null;
  return {
    id: record.id,
    slotId: record.slotId,
    action: record.action,
    version: record.version,
    nodeId: record.nodeId,
    state: record.state,
    requestedAt: record.requestedAt,
    deadlineAt,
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
    reminders: record.reminders ?? 0,
    lastRemindedAt: record.lastRemindedAt ?? null,
    escalatedAt: record.escalatedAt ?? null,
    escalatedTemplate: record.escalatedTemplate ?? null,
    escalationCount: record.escalationCount ?? 0,
    nearDueAlarmDeadlineAt: record.nearDueAlarmDeadlineAt ?? null,
    expiredAlarmDeadlineAt: record.expiredAlarmDeadlineAt ?? null,
    nearDueAlarmAttempts: nearDueRetry?.attempts ?? 0,
    nearDueAlarmRetryAt: nearDueRetry?.retryAt ?? null,
    expiredAlarmAttempts: expiredRetry?.attempts ?? 0,
    expiredAlarmRetryAt: expiredRetry?.retryAt ?? null,
    nearDueAlarmAcknowledgedAt: nearDueAck?.acknowledgedAt ?? null,
    nearDueAlarmSnoozedUntil: nearDueSnooze?.snoozedUntil ?? null,
    expiredAlarmAcknowledgedAt: expiredAck?.acknowledgedAt ?? null,
    expiredAlarmSnoozedUntil: expiredSnooze?.snoozedUntil ?? null,
  };
}

function projectLease(view: ExtensionLeaseView): WorkbenchExtensionLeaseObservation {
  return {
    slotId: view.slotId,
    active: view.active,
    retiring: view.retiring,
    revoked: [...view.revoked],
    activeSince: view.activeSince ?? null,
    retiringSince: view.retiringSince ?? null,
    history: view.history.map((entry) => ({
      version: entry.version,
      outcome: entry.outcome,
      since: entry.since,
      until: entry.until,
    })),
  };
}

function projectReleaseDeclaration(
  entry: ExtensionReleaseDeclaration,
): WorkbenchExtensionReleaseDeclarationObservation {
  return { slotId: entry.slotId, version: entry.version, entry: entry.entry };
}

function projectReleaseDiff(
  diff: ExtensionReleaseManifestDiff | null,
): WorkbenchExtensionReleaseDiffObservation | null {
  if (diff === null) return null;
  return {
    manifest: diff.manifest,
    acceptedAt: diff.acceptedAt,
    changed: diff.changed,
    added: diff.added.map(projectReleaseDeclaration),
    removed: diff.removed.map(projectReleaseDeclaration),
    updated: diff.updated.map((entry) => ({
      slotId: entry.slotId,
      fromVersion: entry.fromVersion,
      toVersion: entry.toVersion,
      fromEntry: entry.fromEntry,
      toEntry: entry.toEntry,
      versionChanged: entry.versionChanged,
      entryChanged: entry.entryChanged,
    })),
    unchanged: diff.unchanged,
  };
}

function projectReleaseHistoryEntry(
  entry: ExtensionReleaseHistoryEntry,
): WorkbenchExtensionReleaseHistoryEntryObservation {
  return {
    acceptedAt: entry.acceptedAt,
    slots: entry.slots.map((slot) => ({
      slotId: slot.slotId,
      version: slot.version,
      entry: slot.entry,
    })),
  };
}

function projectReleaseApproval(
  record: ExtensionReleaseGateRecord,
): WorkbenchExtensionReleaseApprovalObservation {
  return {
    id: record.id,
    slotId: record.slotId,
    action: record.action,
    fromVersion: record.fromVersion,
    fromEntry: record.fromEntry,
    toVersion: record.toVersion,
    toEntry: record.toEntry,
    requestedAt: record.requestedAt,
    state: record.state,
    quorum: record.quorum,
    expiresAt: record.expiresAt ?? null,
    remindedAt: record.remindedAt ?? null,
    escalatedLevel: record.escalatedLevel ?? null,
    escalatedAt: record.escalatedAt ?? null,
    webhookAt: record.webhookAt ?? null,
    webhookDeadLetters: (record.webhookDeadLetters ?? []).map((letter) => ({
      recipient: letter.recipient,
      attempts: letter.attempts,
      failedAt: letter.failedAt,
      nextRedriveAt: letter.nextRedriveAt ?? null,
    })),
    reminderRedrives: record.reminderRedrives ?? 0,
    escalationRedrives: record.escalationRedrives ?? 0,
    reminderDeadLetter:
      record.reminderDeadLetter === undefined
        ? null
        : {
            attempts: record.reminderDeadLetter.attempts,
            failedAt: record.reminderDeadLetter.failedAt,
            nextRedriveAt: record.reminderDeadLetter.nextRedriveAt ?? null,
          },
    escalationDeadLetters: (record.escalationDeadLetters ?? []).map((letter) => ({
      level: letter.level,
      attempts: letter.attempts,
      failedAt: letter.failedAt,
      nextRedriveAt: letter.nextRedriveAt ?? null,
    })),
    callbackReceipts: (record.callbackReceipts ?? []).map((receipt) => ({
      callbackId: receipt.callbackId,
      decision: receipt.decision,
      receivedAt: receipt.receivedAt,
      decidedBy: receipt.decidedBy ?? null,
      reason: receipt.reason ?? null,
    })),
    signoffs: record.signoffs.map((signoff) => ({
      decidedBy: signoff.decidedBy ?? null,
      decidedAt: signoff.decidedAt,
      reason: signoff.reason ?? null,
    })),
    decidedAt: record.decidedAt ?? null,
    decidedBy: record.decidedBy ?? null,
    reason: record.reason ?? null,
    error: record.error ?? null,
  };
}

function projectReleaseGateWebhookSigning(
  signing: ExtensionReleaseGateSummary['webhookSigning'],
): WorkbenchExtensionReleaseGateWebhookSigningObservation {
  return {
    activeKeyId: signing.activeKeyId,
    keyIds: [...signing.keyIds],
  };
}

function projectReleaseGateSigningKey(
  key: ExtensionReleaseGateSigningKeySummary,
): WorkbenchExtensionReleaseGateSigningKeyObservation {
  return { id: key.id, status: key.status, expiresAt: key.expiresAt };
}

function projectReleaseSigningKeyRevocation(
  revocation: ExtensionReleaseSigningKeyRevocation,
): WorkbenchExtensionReleaseSigningKeyRevocationObservation {
  return {
    keyId: revocation.keyId,
    revokedAt: revocation.revokedAt,
    reason: revocation.reason ?? null,
  };
}

function projectReleaseGateFreezeWindow(
  window: ExtensionReleaseGateFreezeWindow,
): WorkbenchExtensionReleaseGateFreezeWindowObservation {
  if ('startAt' in window) {
    return {
      days: null,
      startMinute: null,
      endMinute: null,
      timezone: null,
      startAt: window.startAt,
      endAt: window.endAt,
      slots: [...(window.slots ?? [])],
    };
  }
  return {
    days: [...window.days],
    startMinute: window.startMinute,
    endMinute: window.endMinute,
    timezone: window.timezone ?? null,
    startAt: null,
    endAt: null,
    slots: [...(window.slots ?? [])],
  };
}

function projectReleaseGateRule(
  rule: ExtensionReleaseGateRuleSummary,
): WorkbenchExtensionReleaseGateRuleObservation {
  return {
    actions: [...rule.actions],
    slots: [...rule.slots],
    minMajorDelta: rule.minMajorDelta ?? null,
    toMajorAtLeast: rule.toMajorAtLeast ?? null,
    entryPatterns: [...(rule.entryPatterns ?? [])],
    fromEntryPatterns: [...(rule.fromEntryPatterns ?? [])],
    condition: rule.condition ?? null,
    quorum: rule.quorum,
    ttlMs: rule.ttlMs ?? null,
    freezeWindows: (rule.freezeWindows ?? []).map(projectReleaseGateFreezeWindow),
  };
}

function projectArchivedFreezeWindow(
  record: ExtensionReleaseGateSummary['archivedFreezeWindows'][number],
): WorkbenchExtensionReleaseArchivedFreezeWindowObservation {
  return {
    id: record.id,
    label: record.label ?? null,
    enabled: record.enabled,
    createdAt: record.createdAt,
    createdBy: record.createdBy ?? null,
    updatedAt: record.updatedAt ?? null,
    updatedBy: record.updatedBy ?? null,
    archivedAt: record.archivedAt,
    archivedBy: record.archivedBy ?? null,
    reason: record.reason ?? null,
    window: projectReleaseGateFreezeWindow(record.window),
  };
}

function projectEffectivePolicy(
  policy: ExtensionReleaseGateSummary['effectivePolicy'],
): WorkbenchExtensionReleaseEffectivePolicyObservation {
  return {
    actions: [...policy.actions],
    slots: [...policy.slots],
    quorum: policy.quorum,
    ttlMs: policy.ttlMs,
    remindBeforeMs: policy.remindBeforeMs,
    escalations: policy.escalations.map((step) => ({ beforeMs: step.beforeMs })),
    freezeWindows: policy.freezeWindows.map(projectReleaseGateFreezeWindow),
    rules: policy.rules.map(projectReleaseGateRule),
    sources: {
      policyWindows: policy.sources.policyWindows,
      ruleWindows: policy.sources.ruleWindows,
      managedWindows: policy.sources.managedWindows,
      enabledManagedWindows: policy.sources.enabledManagedWindows,
      archivedWindows: policy.sources.archivedWindows,
      rules: policy.sources.rules,
    },
    frozenUntil: policy.frozenUntil,
  };
}

function projectReleaseGate(
  gate: ExtensionReleaseGateSummary | null,
): WorkbenchExtensionReleaseGateObservation | null {
  if (gate === null) return null;
  return {
    actions: [...gate.actions],
    slots: [...gate.slots],
    quorum: gate.quorum,
    ttlMs: gate.ttlMs,
    remindBeforeMs: gate.remindBeforeMs,
    escalations: gate.escalations.map((step) => ({ beforeMs: step.beforeMs })),
    retry: { maxAttempts: gate.retry.maxAttempts, backoffMs: gate.retry.backoffMs },
    webhookSigning: projectReleaseGateWebhookSigning(gate.webhookSigning),
    signingKeys: gate.signingKeys.map(projectReleaseGateSigningKey),
    signingRevocations: gate.signingRevocations.map(projectReleaseSigningKeyRevocation),
    signatureToleranceMs: gate.signatureToleranceMs,
    deadLetterRedrive:
      gate.deadLetterRedrive === null
        ? null
        : {
            delayMs: gate.deadLetterRedrive.delayMs,
            maxRedrives: gate.deadLetterRedrive.maxRedrives,
            backoffMultiplier: gate.deadLetterRedrive.backoffMultiplier,
            maxDelayMs: gate.deadLetterRedrive.maxDelayMs,
          },
    webhooks: gate.webhooks.map(
      (recipient): WorkbenchExtensionReleaseGateWebhookRecipientObservation => ({
        id: recipient.id,
        when: recipient.when ?? null,
        template: recipient.template ?? null,
      }),
    ),
    lease:
      gate.lease === null
        ? null
        : ({
            localHolderId: gate.lease.localHolderId,
            leaseMs: gate.lease.leaseMs,
            holderId: gate.lease.holderId,
            token: gate.lease.token,
            expiresAt: gate.lease.expiresAt,
            remainingMs: gate.lease.remainingMs,
            expired: gate.lease.expired,
            held: gate.lease.held,
          } satisfies WorkbenchExtensionReleaseGateLeaseObservation),
    notify:
      gate.notify === null
        ? null
        : ({
            transport: gate.notify.transport,
            target: gate.notify.target,
          } satisfies WorkbenchExtensionReleaseGateNotifyObservation),
    quorumLedger:
      gate.quorumLedger === null
        ? null
        : ({
            localWriterId: gate.quorumLedger.localWriterId,
            quorum: gate.quorumLedger.quorum,
            writers:
              gate.quorumLedger.writers === null ? null : [...gate.quorumLedger.writers],
            ttlMs: gate.quorumLedger.ttlMs,
            revision: gate.quorumLedger.revision,
            pending: gate.quorumLedger.pending,
            committed: gate.quorumLedger.committed,
            rejected: gate.quorumLedger.rejected,
            expired: gate.quorumLedger.expired,
            stale: gate.quorumLedger.stale,
            proposals: gate.quorumLedger.proposals.map((proposal) => ({
              id: proposal.id,
              kind: proposal.kind,
              state: proposal.state,
              proposer: proposal.proposer,
              baseRevision: proposal.baseRevision,
              createdAt: proposal.createdAt,
              expiresAt: proposal.expiresAt,
              approvals: proposal.approvals,
              rejections: proposal.rejections,
              votes: proposal.votes.map((vote) => ({
                writerId: vote.writerId,
                decision: vote.decision,
                at: vote.at,
              })),
              decidedAt: proposal.decidedAt,
              commitRevision: proposal.commitRevision,
            })),
          } satisfies WorkbenchExtensionReleaseGateQuorumObservation),
    freezeWindows: gate.freezeWindows.map(projectReleaseGateFreezeWindow),
    managedFreezeWindows: gate.managedFreezeWindows.map((record) => ({
      id: record.id,
      label: record.label ?? null,
      enabled: record.enabled,
      createdAt: record.createdAt,
      createdBy: record.createdBy ?? null,
      updatedAt: record.updatedAt ?? null,
      updatedBy: record.updatedBy ?? null,
      window: projectReleaseGateFreezeWindow(record.window),
    })),
    archivedFreezeWindows: gate.archivedFreezeWindows.map(projectArchivedFreezeWindow),
    effectivePolicy: projectEffectivePolicy(gate.effectivePolicy),
    rules: gate.rules.map(projectReleaseGateRule),
    approvals: gate.approvals.map(projectReleaseApproval),
  };
}

function projectReleases(
  view: ExtensionReleaseStatus,
  text: string | null,
  currentVersion: (slotId: string) => string | null,
): WorkbenchExtensionReleaseObservation {
  const body = boundReleaseManifestBody(text);
  const targets = parseExtensionReleaseTargets(text, view.manifest, currentVersion);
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
    targets: targets.targets,
    targetsValid: targets.valid,
    diff: projectReleaseDiff(view.diff),
    history: view.history.map(projectReleaseHistoryEntry),
    gate: projectReleaseGate(view.gate),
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
 * Read one page of durable upgrade audit history for the Workbench audit
 * route. Unknown slots answer an empty page like the observation view; when no
 * upgrade surface exists it answers `null` so the route falls back to the
 * (also empty) observation projection.
 */
export function observeExtensionAuditPage(
  inputs: ExtensionObservationInputs,
  query: WorkbenchExtensionAuditPageQuery,
): WorkbenchExtensionAuditPage | null {
  const { upgrades } = inputs;
  if (upgrades === null) return null;
  const emptyPage = (): WorkbenchExtensionAuditPage => ({
    audits: [],
    limit: query.limit,
    total: 0,
    before: query.before ?? null,
    after: query.after ?? null,
    hasOlder: false,
    hasNewer: false,
    olderCursor: null,
    newerCursor: null,
  });
  if (query.slotId !== undefined && !EXTENSION_SLOT_IDS.includes(query.slotId)) return emptyPage();
  const windowQuery =
    query.window === undefined
      ? {}
      : {
          ...(query.window.since === null ? {} : { since: query.window.since }),
          ...(query.window.until === null ? {} : { until: query.window.until }),
        };
  const page = upgrades.auditPage(query.slotId ?? null, {
    limit: query.limit,
    ...(query.before === undefined ? {} : { before: query.before }),
    ...(query.after === undefined ? {} : { after: query.after }),
    ...windowQuery,
  });
  return {
    audits: page.entries.map(projectAudit),
    limit: page.limit,
    total: page.total,
    before: page.before,
    after: page.after,
    hasOlder: page.hasOlder,
    hasNewer: page.hasNewer,
    olderCursor: page.olderCursor,
    newerCursor: page.newerCursor,
  };
}

function projectAlarmSubscriber(
  record: ExtensionApprovalAlarmSubscriberRecord,
): WorkbenchExtensionAlarmSubscriberObservation {
  return {
    tenant: record.tenant,
    name: record.name,
    cursor: record.cursor,
    types: record.types === null ? null : [...record.types],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lease:
      record.lease === null
        ? null
        : { owner: record.lease.owner, expiresAt: record.lease.expiresAt },
    leaseEpoch: record.leaseEpoch,
  };
}

function projectAlarmSubscriberQuota(
  status: ExtensionApprovalAlarmSubscriberQuotaStatus,
): WorkbenchExtensionAlarmSubscriberQuotaObservation {
  const burstEvents = status.quota.burstEvents;
  const bucket = status.bucket;
  return {
    tenant: status.tenant,
    subscribers: status.quota.subscribers,
    eventsPerMinute: status.quota.eventsPerMinute,
    subscriberCount: status.usage.subscribers,
    eventsUsed: status.usage.eventsUsed,
    windowResetAt: status.usage.windowResetAt,
    ...(burstEvents === undefined ? {} : { burstEvents }),
    ...(bucket === undefined ? {} : { bucketTokens: bucket.tokens }),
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
  let approvalMetrics: WorkbenchExtensionApprovalMetricsObservation | null = null;
  let alarmMetrics: WorkbenchExtensionAlarmMetricsObservation | null = null;
  const alarmActivity: WorkbenchExtensionAlarmActivityObservation[] = [];
  const alarmSubscribers: WorkbenchExtensionAlarmSubscriberObservation[] = [];
  const alarmSubscriberQuotas: WorkbenchExtensionAlarmSubscriberQuotaObservation[] = [];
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
    approvals.push(
      ...lifecycle
        .approvals()
        .map((record) =>
          projectApproval(record, lifecycle.approvalDeadline(record.id) as number),
        ),
    );
    approvalMetrics = projectApprovalMetrics(lifecycle.approvalMetrics());
    const alarmReport = lifecycle.approvalAlarmActivity();
    alarmMetrics = projectAlarmMetrics(alarmReport.metrics);
    alarmActivity.push(...alarmReport.activity.map(projectAlarmActivity));
    alarmSubscribers.push(...lifecycle.approvalAlarmSubscribers().map(projectAlarmSubscriber));
    alarmSubscriberQuotas.push(
      ...lifecycle.approvalAlarmSubscriberQuotas().map(projectAlarmSubscriberQuota),
    );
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
  let releases: WorkbenchExtensionReleaseObservation | null = null;
  if (upgrades !== null) {
    const view = upgrades.releases();
    if (view !== null) {
      releases = projectReleases(view, readReleaseManifestText(view.manifest), (slotId) =>
        EXTENSION_SLOT_IDS.includes(slotId) ? upgrades.lease(slotId).active : null,
      );
    }
  }
  return {
    nodeId,
    approvalMetrics,
    alarmMetrics,
    alarmActivity,
    alarmSubscribers,
    alarmSubscriberQuotas,
    slots,
    rollouts,
    events,
    approvals,
    leases,
    releases,
    audits,
  };
}
