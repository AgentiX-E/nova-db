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
import { createHash } from 'node:crypto';
import { NovaError } from './errors.ts';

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
  'expired',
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
  /** True when the slot was restored from the lifecycle checkpoint instead of live process state. */
  readonly restored: boolean;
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

/** One collected signature of an approval record. */
export interface WorkbenchExtensionApprovalSignatureObservation {
  readonly approver: string | null;
  readonly decidedAt: number;
  readonly reason: string | null;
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
  /**
   * Epoch ms when the active approval window ends: escalation (or request)
   * time plus the effective TTL. A pending record expires at this instant.
   */
  readonly deadlineAt: number;
  readonly requestReason: string | null;
  readonly requestedBy: string | null;
  readonly requiredApprovals: number;
  readonly signatures: readonly WorkbenchExtensionApprovalSignatureObservation[];
  readonly decidedAt: number | null;
  readonly decidedBy: string | null;
  readonly reason: string | null;
  readonly executedAt: number | null;
  readonly failureCode: string | null;
  readonly expiredAt: number | null;
  /** How many reminder deliveries this request has had. */
  readonly reminders: number;
  /** Epoch ms of the most recent reminder delivery, or `null` when never reminded. */
  readonly lastRemindedAt: number | null;
  /** Epoch ms when the request escalated to another approval template, or `null` when never escalated. */
  readonly escalatedAt: number | null;
  /** Approval template the request escalated to, or `null` when never escalated. */
  readonly escalatedTemplate: string | null;
  /** How many escalation levels have been applied; zero when never escalated. */
  readonly escalationCount: number;
  /** Deadline window for which a near-due alarm was delivered, or `null` when never alarmed. */
  readonly nearDueAlarmDeadlineAt: number | null;
  /** Expiry instant for which an expired alarm was delivered, or `null` when never alarmed. */
  readonly expiredAlarmDeadlineAt: number | null;
  /** Failed near-due alarm attempts for the active deadline window; zero when not retrying. */
  readonly nearDueAlarmAttempts: number;
  /** Epoch ms when the next near-due alarm retry may run, or `null` when not retrying. */
  readonly nearDueAlarmRetryAt: number | null;
  /** Failed expired alarm attempts for the active expiry window; zero when not retrying. */
  readonly expiredAlarmAttempts: number;
  /** Epoch ms when the next expired alarm retry may run, or `null` when not retrying. */
  readonly expiredAlarmRetryAt: number | null;
  /** Epoch ms when the delivered near-due alarm was acknowledged for the active deadline window, or `null`. */
  readonly nearDueAlarmAcknowledgedAt: number | null;
  /** Epoch ms until which the near-due alarm is snoozed for the active deadline window, or `null`. */
  readonly nearDueAlarmSnoozedUntil: number | null;
  /** Epoch ms when the delivered expired alarm was acknowledged for the active expiry window, or `null`. */
  readonly expiredAlarmAcknowledgedAt: number | null;
  /** Epoch ms until which the expired alarm is snoozed for the active expiry window, or `null`. */
  readonly expiredAlarmSnoozedUntil: number | null;
}

/** Aggregate approval counts and deadline positions observed at one instant. */
export interface WorkbenchExtensionApprovalMetricsObservation {
  readonly total: number;
  readonly pending: number;
  readonly approved: number;
  readonly rejected: number;
  readonly failed: number;
  readonly expired: number;
  /** Pending approvals whose deadline is at most `nearDueMs` away. */
  readonly nearDue: number;
  /** Earliest pending deadline, or `null` when no approval is pending. */
  readonly nextDeadlineAt: number | null;
  /** Earliest pending request time, or `null` when no approval is pending. */
  readonly oldestPendingAt: number | null;
  /** Lead time used to classify `nearDue`. */
  readonly nearDueMs: number;
  /** Pending approvals whose active near-due window has been acknowledged. */
  readonly nearDueAcknowledged: number;
  /** Pending approvals whose active near-due window has an unelapsed snooze. */
  readonly nearDueSnoozed: number;
  /** Expired approvals whose expiry window has been acknowledged. */
  readonly expiredAcknowledged: number;
  /** Expired approvals whose expiry window has an unelapsed snooze. */
  readonly expiredSnoozed: number;
}

/** One retained alarm acknowledgement or snooze on the activity timeline. */
export interface WorkbenchExtensionAlarmActivityObservation {
  /** Monotonic ledger-wide sequence number; newer entries have larger values. */
  readonly sequence: number;
  /** Operator action recorded by this entry: `acknowledged` or `snoozed`. */
  readonly activity: string;
  /** Alarm kind the operator acted on: `near-due` or `expired`. */
  readonly kind: string;
  readonly approvalId: string;
  readonly slotId: string;
  /** Deadline window the operator acted on. */
  readonly deadlineAt: number;
  /** Epoch ms when the operator action happened. */
  readonly at: number;
  /** Actor that acted, or `null` when the action was recorded without a name. */
  readonly actor: string | null;
  /** Epoch ms the alarm is suppressed until on snoozes, or `null` on acknowledgements. */
  readonly snoozedUntil: number | null;
}

/** Per-actor counts of alarm acknowledgements and snoozes. */
export interface WorkbenchExtensionAlarmActorObservation {
  /** Actor name, or `null` for actions recorded without one. */
  readonly actor: string | null;
  readonly acknowledgements: number;
  readonly snoozes: number;
  /** Sum of acknowledgements and snoozes for this actor. */
  readonly total: number;
}

/** Alarm activity totals and their per-actor breakdown, or `null` without a lifecycle surface. */
export interface WorkbenchExtensionAlarmMetricsObservation {
  readonly acknowledgements: number;
  readonly snoozes: number;
  /** Per-actor counts ordered by total descending, then actor ascending with `null` last. */
  readonly actors: readonly WorkbenchExtensionAlarmActorObservation[];
}

/** Operator actions an alarm activity entry or filter may carry. */
export const WORKBENCH_EXTENSION_ALARM_ACTIVITY_ACTIONS = Object.freeze([
  'acknowledged',
  'snoozed',
] as const);

/** Alarm kinds an alarm activity entry or filter may carry. */
export const WORKBENCH_EXTENSION_ALARM_ACTIVITY_KINDS = Object.freeze([
  'near-due',
  'expired',
] as const);

/** Filter fields shared by Workbench alarm activity pages and exports. */
export interface WorkbenchExtensionAlarmActivityFilter {
  readonly activity?: string;
  readonly kind?: string;
  readonly slotId?: string;
  readonly approvalId?: string;
  readonly actor?: string;
  readonly window?: WorkbenchExtensionTimeWindow;
}

/** Query for one cursor page of alarm activity, ordered by sequence ascending. */
export interface WorkbenchExtensionAlarmActivityPageQuery
  extends WorkbenchExtensionAlarmActivityFilter {
  readonly limit: number;
  /** Exclusive positive sequence bound for older pages. */
  readonly before?: number;
  /** Exclusive non-negative sequence bound for newer pages. */
  readonly after?: number;
}

/** One cursor page of alarm activity with exclusive sequence cursors. */
export interface WorkbenchExtensionAlarmActivityPage {
  readonly activity: readonly WorkbenchExtensionAlarmActivityObservation[];
  readonly limit: number;
  readonly total: number;
  readonly before: number | null;
  readonly after: number | null;
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
  readonly olderCursor: number | null;
  readonly newerCursor: number | null;
}

/** Serialisation formats accepted by Workbench alarm activity exports. */
export const WORKBENCH_EXTENSION_ALARM_ACTIVITY_EXPORT_FORMATS = Object.freeze([
  'csv',
  'ndjson',
] as const);

/** One serialisation format for a Workbench alarm activity export. */
export type WorkbenchExtensionAlarmActivityExportFormat =
  (typeof WORKBENCH_EXTENSION_ALARM_ACTIVITY_EXPORT_FORMATS)[number];

/** Closed set of alarm lifecycle event names forwarded to the Workbench stream. */
export const WORKBENCH_EXTENSION_ALARM_EVENT_TYPES = Object.freeze([
  'alarm.enqueued',
  'alarm.delivered',
  'alarm.failed',
  'alarm.dead',
  'alarm.cancelled',
  'alarm.acknowledged',
  'alarm.snoozed',
] as const);

/** One alarm lifecycle event name. */
export type WorkbenchExtensionAlarmEventType =
  (typeof WORKBENCH_EXTENSION_ALARM_EVENT_TYPES)[number];

/**
 * One sequenced alarm lifecycle event pushed by the host lifecycle surface.
 * The node alarm stream publishes these synchronously; the Workbench gateway
 * forwards them unchanged apart from a closed-field projection.
 */
export interface WorkbenchExtensionAlarmEvent {
  readonly seq: number;
  readonly type: WorkbenchExtensionAlarmEventType;
  readonly at: number;
  readonly approvalId: string;
  readonly kind: 'near-due' | 'expired';
  readonly deadlineAt: number;
  readonly attempts?: number;
  readonly retryAt?: number;
  readonly snoozedUntil?: number;
  readonly actor?: string;
}

/**
 * Host push source for alarm lifecycle events. The node alarm stream
 * implements this through `subscribe`; the gateway detaches on close.
 */
export interface WorkbenchExtensionAlarmEventSource {
  subscribe(listener: (event: WorkbenchExtensionAlarmEvent) => void): () => void;
}

/** Stored consumption lease of one named alarm subscriber. */
export interface WorkbenchExtensionAlarmSubscriberLeaseObservation {
  /** Consumer name the lease was granted to. */
  readonly owner: string;
  /** Epoch ms when the stored lease lapses unless renewed or released first. */
  readonly expiresAt: number;
}

/**
 * One named approval alarm subscriber with its durable cursor, optional type
 * filter, stored consumption lease and fencing epoch.
 */
export interface WorkbenchExtensionAlarmSubscriberObservation {
  /** Tenant that owns the subscription and its quota. */
  readonly tenant: string;
  /** Name unique within the tenant. */
  readonly name: string;
  /** Last sequence acknowledged; zero before the first acknowledgement. */
  readonly cursor: number;
  /** Closed set of accepted alarm event types, or `null` when all types are accepted. */
  readonly types: readonly WorkbenchExtensionAlarmEventType[] | null;
  /** Epoch ms when the subscription was created. */
  readonly createdAt: number;
  /** Epoch ms of the latest cursor or filter change. */
  readonly updatedAt: number;
  /** Stored consumption lease, or `null` when unclaimed. */
  readonly lease: WorkbenchExtensionAlarmSubscriberLeaseObservation | null;
  /** Fencing epoch advanced on every takeover or release and never reused. */
  readonly leaseEpoch: number;
}

/** Effective subscriber quota and rolling-window usage of one tenant. */
export interface WorkbenchExtensionAlarmSubscriberQuotaObservation {
  readonly tenant: string;
  /** Maximum number of named subscribers the tenant may declare. */
  readonly subscribers: number;
  /** Maximum events the tenant may read from subscriber pages per minute. */
  readonly eventsPerMinute: number;
  /** Number of named subscribers the tenant currently holds. */
  readonly subscriberCount: number;
  /** Events charged inside the rolling minute window. */
  readonly eventsUsed: number;
  /** Epoch ms when the oldest active usage batch lapses, or `null` when idle. */
  readonly windowResetAt: number | null;
  /** Token-bucket burst capacity; present only when the bucket limiter is enabled. */
  readonly burstEvents?: number;
  /** Tokens available in the bucket at observation time; present only when enabled. */
  readonly bucketTokens?: number;
}

function alarmEventInteger(value: unknown, field: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `extension alarm event ${field} must be an integer >= ${min}`,
    );
  }
  return value;
}

/**
 * Validate one host alarm event and project it onto the closed frame shape.
 * Unknown keys are dropped and malformed input throws `E_VIEW_BAD_INPUT`, so
 * the stream never forwards an unvalidated payload to the browser.
 */
export function projectExtensionAlarmEvent(
  input: WorkbenchExtensionAlarmEvent,
): WorkbenchExtensionAlarmEvent {
  if (typeof input !== 'object' || input === null) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'extension alarm event must be an object');
  }
  const seq = alarmEventInteger(input.seq, 'seq', 1);
  const type = input.type;
  if (
    typeof type !== 'string' ||
    !(WORKBENCH_EXTENSION_ALARM_EVENT_TYPES as readonly string[]).includes(type)
  ) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'extension alarm event type is not supported');
  }
  const kind = input.kind;
  if (kind !== 'near-due' && kind !== 'expired') {
    throw new NovaError('E_VIEW_BAD_INPUT', "extension alarm event kind must be 'near-due' or 'expired'");
  }
  const approvalId = input.approvalId;
  if (typeof approvalId !== 'string' || approvalId.length === 0) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      'extension alarm event approvalId must be a non-empty string',
    );
  }
  const at = alarmEventInteger(input.at, 'at', 0);
  const deadlineAt = alarmEventInteger(input.deadlineAt, 'deadlineAt', 0);
  const attempts =
    input.attempts === undefined ? undefined : alarmEventInteger(input.attempts, 'attempts', 0);
  const retryAt =
    input.retryAt === undefined ? undefined : alarmEventInteger(input.retryAt, 'retryAt', 0);
  const snoozedUntil =
    input.snoozedUntil === undefined
      ? undefined
      : alarmEventInteger(input.snoozedUntil, 'snoozedUntil', 0);
  const actor = input.actor;
  if (actor !== undefined && (typeof actor !== 'string' || actor.length === 0)) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'extension alarm event actor must be a non-empty string');
  }
  return Object.freeze({
    seq,
    type: type as WorkbenchExtensionAlarmEventType,
    at,
    approvalId,
    kind,
    deadlineAt,
    ...(attempts === undefined ? {} : { attempts }),
    ...(retryAt === undefined ? {} : { retryAt }),
    ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
    ...(actor === undefined ? {} : { actor }),
  });
}

/** One version that previously held the two-version lease of a slot. */
export interface WorkbenchExtensionLeaseHistoryObservation {
  readonly version: string;
  /** Why the version left the lease: `replaced` or `retired`. */
  readonly outcome: string;
  /** Epoch ms when the version took its lease, or `null` when never observed. */
  readonly since: number | null;
  /** Epoch ms when the version left the lease. */
  readonly until: number;
}

/** Current two-version upgrade lease of one slot. */
export interface WorkbenchExtensionLeaseObservation {
  readonly slotId: string;
  readonly active: string | null;
  readonly retiring: string | null;
  readonly revoked: readonly string[];
  /** Epoch ms when the active version took the lease, or `null` when unknown. */
  readonly activeSince: number | null;
  /** Epoch ms when the retiring version began draining, or `null` when unknown. */
  readonly retiringSince: number | null;
  /** Versions that previously held the lease, oldest first. */
  readonly history: readonly WorkbenchExtensionLeaseHistoryObservation[];
}

/** One event recorded inside an extension upgrade audit entry. */
export interface WorkbenchExtensionAuditEventObservation {
  readonly type: string;
  readonly timestamp: number;
  readonly version: string | null;
}

/** One durable extension upgrade control operation as observed by Workbench. */
export interface WorkbenchExtensionAuditObservation {
  readonly seq: number;
  readonly slotId: string;
  readonly action: string;
  readonly timestamp: number;
  readonly ok: boolean;
  readonly errorCode: string | null;
  readonly events: readonly WorkbenchExtensionAuditEventObservation[];
}

/** Cursor query for one page of durable upgrade audits. */
export interface WorkbenchExtensionAuditPageQuery {
  readonly limit: number;
  /** Restrict to one slot when supplied; any slot string answers an empty page if unobserved. */
  readonly slotId?: string;
  /** Inclusive timestamp window applied before counting and paging. */
  readonly window?: WorkbenchExtensionTimeWindow;
  /** Exclusive positive sequence bound for older pages. */
  readonly before?: number;
  /** Exclusive non-negative sequence bound for newer pages. */
  readonly after?: number;
}

/** One page of upgrade audits with exclusive sequence cursors. */
export interface WorkbenchExtensionAuditPage {
  readonly audits: readonly WorkbenchExtensionAuditObservation[];
  readonly limit: number;
  readonly total: number;
  readonly before: number | null;
  readonly after: number | null;
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
  readonly olderCursor: number | null;
  readonly newerCursor: number | null;
}

/** Host-supplied reader for one durable audit page, or `null` to fall back. */
export type WorkbenchExtensionAuditPageSource = (
  query: WorkbenchExtensionAuditPageQuery,
) => WorkbenchExtensionAuditPage | null;

/** One event of the declarative release watcher. */
export interface WorkbenchExtensionReleaseEventObservation {
  readonly type: string;
  readonly timestamp: number;
  readonly slotId: string | null;
  readonly version: string | null;
}

/** One slot's release declared by the watched manifest and its live version. */
export interface WorkbenchExtensionReleaseTargetObservation {
  readonly slotId: string;
  /** Version the manifest declares the slot should run. */
  readonly version: string;
  /** Entry file resolved against the manifest directory. */
  readonly entry: string;
  /** Version currently active for the slot, or `null` when none is active. */
  readonly currentVersion: string | null;
}

/** Comparison of a declared release target with the slot's active version. */
export const WORKBENCH_EXTENSION_RELEASE_TARGET_STATES = Object.freeze([
  'satisfied',
  'out-of-sync',
  'not-installed',
] as const);

export type WorkbenchExtensionReleaseTargetState =
  (typeof WORKBENCH_EXTENSION_RELEASE_TARGET_STATES)[number];

/** One slot declaration accepted from the watched release manifest. */
export interface WorkbenchExtensionReleaseDeclarationObservation {
  readonly slotId: string;
  /** Version the accepted manifest declares the slot should run. */
  readonly version: string;
  /** Entry file resolved against the manifest directory. */
  readonly entry: string;
}

/** One accepted manifest declaration retained in the release history. */
export interface WorkbenchExtensionReleaseHistoryEntryObservation {
  /** Epoch ms when the declaration was accepted. */
  readonly acceptedAt: number;
  /** Slots declared by the accepted manifest, sorted by slot id. */
  readonly slots: readonly WorkbenchExtensionReleaseDeclarationObservation[];
}

/** One slot whose declaration changed between two accepted manifests. */
export interface WorkbenchExtensionReleaseUpdatedObservation {
  readonly slotId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly fromEntry: string;
  readonly toEntry: string;
  readonly versionChanged: boolean;
  readonly entryChanged: boolean;
}

/** Structured difference between the last two accepted release manifest declarations. */
export interface WorkbenchExtensionReleaseDiffObservation {
  readonly manifest: string;
  /** Epoch ms when the newer declaration was first accepted. */
  readonly acceptedAt: number;
  /** Whether any slot was added, removed or updated by the newer declaration. */
  readonly changed: boolean;
  /** Slots declared by the newer manifest only, sorted by slot id. */
  readonly added: readonly WorkbenchExtensionReleaseDeclarationObservation[];
  /** Slots declared by the previous manifest only, sorted by slot id. */
  readonly removed: readonly WorkbenchExtensionReleaseDeclarationObservation[];
  /** Slots declared by both manifests with a different version or entry, sorted by slot id. */
  readonly updated: readonly WorkbenchExtensionReleaseUpdatedObservation[];
  /** Slots declared identically by both accepted manifests. */
  readonly unchanged: number;
}

/** Manifest change kinds a release approval policy can gate. */
export const WORKBENCH_EXTENSION_RELEASE_APPROVAL_ACTIONS = Object.freeze([
  'added',
  'removed',
  'updated',
] as const);

export type WorkbenchExtensionReleaseApprovalAction =
  (typeof WORKBENCH_EXTENSION_RELEASE_APPROVAL_ACTIONS)[number];

/** Lifecycle states of one release approval record. */
export const WORKBENCH_EXTENSION_RELEASE_APPROVAL_STATES = Object.freeze([
  'pending',
  'approved',
  'rejected',
  'applied',
  'failed',
  'expired',
] as const);

export type WorkbenchExtensionReleaseApprovalState =
  (typeof WORKBENCH_EXTENSION_RELEASE_APPROVAL_STATES)[number];

/** One recorded sign-off for a pending release approval. */
export interface WorkbenchExtensionReleaseSignoffObservation {
  /** Actor that signed off, or `null` for the anonymous local operator. */
  readonly decidedBy: string | null;
  /** Epoch ms of the sign-off. */
  readonly decidedAt: number;
  /** Reviewer comment captured with the sign-off. */
  readonly reason: string | null;
}

/** Decision requested by one external approval callback. */
export type WorkbenchExtensionReleaseCallbackDecision = 'approve' | 'reject';

/** Receipt persisted for one accepted external approval callback. */
export interface WorkbenchExtensionReleaseCallbackReceiptObservation {
  /** Caller-supplied idempotency key of the callback. */
  readonly callbackId: string;
  readonly decision: WorkbenchExtensionReleaseCallbackDecision;
  /** Epoch ms when the callback was received. */
  readonly receivedAt: number;
  /** External actor that decided, or `null` when unnamed. */
  readonly decidedBy: string | null;
  /** External comment carried by the callback, or `null` when none. */
  readonly reason: string | null;
}

/** One webhook recipient parked in the dead-letter queue after exhausting retries. */
export interface WorkbenchExtensionReleaseWebhookDeadLetterObservation {
  /** Zero-based recipient index that exhausted its attempts. */
  readonly recipient: number;
  /** Attempts spent before the recipient was dead-lettered. */
  readonly attempts: number;
  /** Epoch ms when the final attempt failed. */
  readonly failedAt: number;
  /** Epoch ms when the next automatic redrive is due, or `null` when none is scheduled. */
  readonly nextRedriveAt: number | null;
}

/** One reminder callback parked in the dead-letter queue after exhausting retries. */
export interface WorkbenchExtensionReleaseReminderDeadLetterObservation {
  /** Failed reminder attempts spent before the reminder was parked. */
  readonly attempts: number;
  /** Epoch ms when the final reminder attempt failed. */
  readonly failedAt: number;
  /** Epoch ms when the next automatic redrive is due, or `null` when none is scheduled. */
  readonly nextRedriveAt: number | null;
}

/** One escalation level parked in the dead-letter queue after exhausting retries. */
export interface WorkbenchExtensionReleaseEscalationDeadLetterObservation {
  /** One-based escalation level whose attempts were exhausted. */
  readonly level: number;
  /** Failed escalation attempts spent before the level was parked. */
  readonly attempts: number;
  /** Epoch ms when the final escalation attempt failed. */
  readonly failedAt: number;
  /** Epoch ms when the next automatic redrive is due, or `null` when none is scheduled. */
  readonly nextRedriveAt: number | null;
}

/** One configured outbound webhook recipient without its callback. */
export interface WorkbenchExtensionReleaseGateWebhookRecipientObservation {
  /** Configured recipient id, `recipient-<index>` for bare callbacks. */
  readonly id: string;
  /** Declared route condition source, or `null` when the recipient receives every record. */
  readonly when: string | null;
  /** Declared broadcast message template, or `null` when the recipient renders none. */
  readonly template: string | null;
}

/** Public webhook signing configuration without secrets. */
export interface WorkbenchExtensionReleaseGateWebhookSigningObservation {
  /** Key id of the active signer, or `null` when signing is off. */
  readonly activeKeyId: string | null;
  /** Ordered key ids, active first. */
  readonly keyIds: readonly string[];
}

/** Effective lifecycle state of one configured webhook signing key. */
export type WorkbenchExtensionReleaseGateSigningKeyStatus =
  | 'active'
  | 'standby'
  | 'expired'
  | 'revoked';

/** Public state of one configured webhook signing key at the current clock. */
export interface WorkbenchExtensionReleaseGateSigningKeyObservation {
  /** Key id published beside signatures this key produces. */
  readonly id: string;
  /** Effective state: the first usable key is active, other usable keys standby. */
  readonly status: WorkbenchExtensionReleaseGateSigningKeyStatus;
  /** Epoch ms when the key expires, or `null` when it never expires. */
  readonly expiresAt: number | null;
}

/** One durable revocation of a webhook signing key. */
export interface WorkbenchExtensionReleaseSigningKeyRevocationObservation {
  /** Key id that must no longer sign deliveries or verify signatures. */
  readonly keyId: string;
  /** Epoch ms when the revocation was recorded. */
  readonly revokedAt: number;
  /** Human-readable reason recorded beside the revocation, or `null` when unnamed. */
  readonly reason: string | null;
}

/** One manifest-driven upgrade target held for operator approval. */
export interface WorkbenchExtensionReleaseApprovalObservation {
  readonly id: string;
  readonly slotId: string;
  readonly action: WorkbenchExtensionReleaseApprovalAction;
  readonly fromVersion: string | null;
  readonly fromEntry: string | null;
  readonly toVersion: string;
  readonly toEntry: string;
  readonly requestedAt: number;
  readonly state: WorkbenchExtensionReleaseApprovalState;
  /** Distinct sign-offs required before the target applies. */
  readonly quorum: number;
  /** Epoch ms when a pending approval expires, or `null` when it does not expire. */
  readonly expiresAt: number | null;
  /** Epoch ms when the pre-expiry reminder was delivered, or `null` when not yet. */
  readonly remindedAt: number | null;
  /** Highest escalation level delivered, or `null` when no escalation was delivered. */
  readonly escalatedLevel: number | null;
  /** Epoch ms when the highest escalation level was delivered, or `null` when none. */
  readonly escalatedAt: number | null;
  /** Epoch ms when the outbound approval webhook was delivered, or `null` when not yet. */
  readonly webhookAt: number | null;
  /** Webhook recipients parked for manual replay, ordered by recipient. */
  readonly webhookDeadLetters: readonly WorkbenchExtensionReleaseWebhookDeadLetterObservation[];
  /** Automatic redrives already spent on the reminder callback of this record. */
  readonly reminderRedrives: number;
  /** Automatic redrives already started for escalation callbacks of this record. */
  readonly escalationRedrives: number;
  /** Reminder callback parked in the dead-letter queue, or `null` when none is parked. */
  readonly reminderDeadLetter: WorkbenchExtensionReleaseReminderDeadLetterObservation | null;
  /** Escalation levels parked in the dead-letter queue, ordered by level. */
  readonly escalationDeadLetters: readonly WorkbenchExtensionReleaseEscalationDeadLetterObservation[];
  /** Receipts of external approval callbacks accepted for this record, oldest first. */
  readonly callbackReceipts: readonly WorkbenchExtensionReleaseCallbackReceiptObservation[];
  /** Sign-offs recorded so far, oldest first. */
  readonly signoffs: readonly WorkbenchExtensionReleaseSignoffObservation[];
  readonly decidedAt: number | null;
  readonly decidedBy: string | null;
  readonly reason: string | null;
  /** Failure detail when an approved target did not apply. */
  readonly error: string | null;
}

/** One conditional quorum rule of the release approval policy. */
export interface WorkbenchExtensionReleaseGateRuleObservation {
  readonly actions: readonly WorkbenchExtensionReleaseApprovalAction[];
  readonly slots: readonly string[];
  /** Minimum source-to-target major-version distance, or `null` when unconstrained. */
  readonly minMajorDelta: number | null;
  /** Minimum semantic major target version, or `null` when unconstrained. */
  readonly toMajorAtLeast: number | null;
  /** Glob patterns the target entry path must match; empty when unconstrained. */
  readonly entryPatterns: readonly string[];
  /** Glob patterns the previous entry path must match; empty when unconstrained. */
  readonly fromEntryPatterns: readonly string[];
  /** Declarative condition expression the rule requires, or `null` when unconstrained. */
  readonly condition: string | null;
  /** Distinct sign-offs the rule requires. */
  readonly quorum: number;
  /** Time-to-live in ms for records the rule gates, or `null` when unconstrained. */
  readonly ttlMs: number | null;
  /** Freeze windows scoped to changes the rule matches. */
  readonly freezeWindows: readonly WorkbenchExtensionReleaseGateFreezeWindowObservation[];
}

/** One ordered escalation step of the release approval policy. */
export interface WorkbenchExtensionReleaseGateEscalationObservation {
  /** Lead time in ms before expiry at which the step becomes due. */
  readonly beforeMs: number;
}

/** Weekly (UTC or zoned) or one-off dated change-freeze window of the release approval policy. */
export interface WorkbenchExtensionReleaseGateFreezeWindowObservation {
  /** Week days `0` (Sunday) through `6` (Saturday) in the window's zone, or `null` for a dated window. */
  readonly days: readonly number[] | null;
  /** Inclusive minute of day the window starts in the window's zone, or `null` for a dated window. */
  readonly startMinute: number | null;
  /** Exclusive minute of day the window ends in the window's zone, or `null` for a dated window. */
  readonly endMinute: number | null;
  /** IANA time zone the weekly window is evaluated in, or `null` for UTC or a dated window. */
  readonly timezone: string | null;
  /** Inclusive epoch ms when a dated window starts, or `null` for a weekly window. */
  readonly startAt: number | null;
  /** Exclusive epoch ms when a dated window ends, or `null` for a weekly window. */
  readonly endAt: number | null;
  /** Slot ids the window covers; empty covers every slot. */
  readonly slots: readonly string[];
}

/** Retry budget applied to release approval delivery callbacks. */
export interface WorkbenchExtensionReleaseGateRetryObservation {
  /** Attempts one due delivery may spend before it is exhausted. */
  readonly maxAttempts: number;
  /** Base backoff in ms, doubled per failed attempt. */
  readonly backoffMs: number;
}

/** One operator-managed release freeze window stored in the control-plane ledger. */
export interface WorkbenchExtensionReleaseManagedFreezeWindowObservation {
  /** Operator-supplied identifier unique inside the manifest scope. */
  readonly id: string;
  /** Optional human-readable label, or `null` when unnamed. */
  readonly label: string | null;
  /** Whether the window currently participates in gate evaluations. */
  readonly enabled: boolean;
  /** Epoch ms when the window was created. */
  readonly createdAt: number;
  /** Actor that created the window, or `null` when unnamed. */
  readonly createdBy: string | null;
  /** Epoch ms of the most recent enable/disable toggle, or `null` when never toggled. */
  readonly updatedAt: number | null;
  /** Actor of the most recent toggle, or `null` when unnamed or never toggled. */
  readonly updatedBy: string | null;
  /** Weekly (UTC or zoned) or one-off dated freeze window this record covers. */
  readonly window: WorkbenchExtensionReleaseGateFreezeWindowObservation;
}

/** One archived operator-managed release freeze window retained in the ledger. */
export interface WorkbenchExtensionReleaseArchivedFreezeWindowObservation {
  readonly id: string;
  readonly label: string | null;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly createdBy: string | null;
  readonly updatedAt: number | null;
  readonly updatedBy: string | null;
  /** Epoch ms when the window was archived. */
  readonly archivedAt: number;
  /** Actor that archived the window, or `null` when unnamed. */
  readonly archivedBy: string | null;
  /** Operator-supplied archive reason, or `null` when none was given. */
  readonly reason: string | null;
  readonly window: WorkbenchExtensionReleaseGateFreezeWindowObservation;
}

/** Origin counts of the aggregated effective release policy. */
export interface WorkbenchExtensionReleasePolicySourceObservation {
  readonly policyWindows: number;
  readonly ruleWindows: number;
  readonly managedWindows: number;
  readonly enabledManagedWindows: number;
  readonly archivedWindows: number;
  readonly rules: number;
}

/** Effective release policy aggregated across static, rule and managed sources. */
export interface WorkbenchExtensionReleaseEffectivePolicyObservation {
  readonly actions: readonly WorkbenchExtensionReleaseApprovalAction[];
  readonly slots: readonly string[];
  readonly quorum: number;
  readonly ttlMs: number | null;
  readonly remindBeforeMs: number | null;
  readonly escalations: readonly WorkbenchExtensionReleaseGateEscalationObservation[];
  readonly freezeWindows: readonly WorkbenchExtensionReleaseGateFreezeWindowObservation[];
  readonly rules: readonly WorkbenchExtensionReleaseGateRuleObservation[];
  readonly sources: WorkbenchExtensionReleasePolicySourceObservation;
  readonly frozenUntil: number | null;
}

/** Automatic redrive policy for dead-lettered deliveries. */
export interface WorkbenchExtensionReleaseGateDeadLetterRedriveObservation {
  readonly delayMs: number;
  readonly maxRedrives: number;
  readonly backoffMultiplier: number;
  readonly maxDelayMs: number;
}

/** Cross-host release-gate sweep lease state, or `null` when no lease is configured. */
export interface WorkbenchExtensionReleaseGateLeaseObservation {
  /** Holder id this node competes with. */
  readonly localHolderId: string;
  /** Configured lease lifetime in ms. */
  readonly leaseMs: number;
  /** Holder stored in the lease document, or `null` when released. */
  readonly holderId: string | null;
  /** Highest fencing token issued for the gate ledger. */
  readonly token: number;
  /** Instant the stored holder's claim lapses, or `null` when released. */
  readonly expiresAt: number | null;
  /** Remaining ms of the live claim, or `0` when released or expired. */
  readonly remainingMs: number;
  /** Whether the stored holder's claim already lapsed at the current clock. */
  readonly expired: boolean;
  /** Whether the current node holds a live lease. */
  readonly held: boolean;
}

/** Built-in notification transport state of the release gate, or `null` when off. */
export interface WorkbenchExtensionReleaseGateNotifyObservation {
  /** Transport id: `smtp`, `http` or a custom transport id. */
  readonly transport: string;
  /** Redacted destination without credentials, query strings or secrets. */
  readonly target: string;
}

/** One vote in the multi-writer release quorum ledger. */
export interface WorkbenchExtensionReleaseGateQuorumVoteObservation {
  readonly writerId: string;
  readonly decision: 'approve' | 'reject';
  readonly at: number;
}

/** One proposal in the multi-writer release quorum ledger. */
export interface WorkbenchExtensionReleaseGateQuorumProposalObservation {
  readonly id: string;
  readonly kind: string;
  readonly state: 'pending' | 'committed' | 'rejected' | 'expired' | 'stale';
  readonly proposer: string;
  readonly baseRevision: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly approvals: number;
  readonly rejections: number;
  readonly votes: readonly WorkbenchExtensionReleaseGateQuorumVoteObservation[];
  readonly decidedAt: number | null;
  readonly commitRevision: number | null;
}

/** Multi-writer quorum ledger state of the release gate, or `null` when off. */
export interface WorkbenchExtensionReleaseGateQuorumObservation {
  readonly localWriterId: string;
  readonly quorum: number;
  readonly writers: readonly string[] | null;
  readonly ttlMs: number;
  readonly revision: number;
  readonly pending: number;
  readonly committed: number;
  readonly rejected: number;
  readonly expired: number;
  readonly stale: number;
  readonly proposals: readonly WorkbenchExtensionReleaseGateQuorumProposalObservation[];
}

/** Release approval policy and records, or `null` when no gate is configured. */
export interface WorkbenchExtensionReleaseGateObservation {
  readonly actions: readonly WorkbenchExtensionReleaseApprovalAction[];
  readonly slots: readonly string[];
  /** Distinct sign-offs the configured policy requires for a gated target. */
  readonly quorum: number;
  /** Configured pending-approval time-to-live in ms, or `null` when records do not expire. */
  readonly ttlMs: number | null;
  /** Reminder lead time in ms before expiry, or `null` when reminders are off. */
  readonly remindBeforeMs: number | null;
  /** Ordered escalation steps from earliest threshold (level 1) to latest. */
  readonly escalations: readonly WorkbenchExtensionReleaseGateEscalationObservation[];
  /** Retry budget applied to reminder, escalation and webhook deliveries. */
  readonly retry: WorkbenchExtensionReleaseGateRetryObservation;
  /** Configured outbound webhook signing keys, without secrets. */
  readonly webhookSigning: WorkbenchExtensionReleaseGateWebhookSigningObservation;
  /** Effective state of each configured signing key at the current clock. */
  readonly signingKeys: readonly WorkbenchExtensionReleaseGateSigningKeyObservation[];
  /** Durable signing key revocations, oldest first. */
  readonly signingRevocations: readonly WorkbenchExtensionReleaseSigningKeyRevocationObservation[];
  /** Tolerated signature timestamp skew in ms exposed to webhook receivers. */
  readonly signatureToleranceMs: number;
  /** Configured automatic redrive policy for dead-lettered recipients, or `null` when off. */
  readonly deadLetterRedrive: WorkbenchExtensionReleaseGateDeadLetterRedriveObservation | null;
  /** Configured outbound webhook recipients without callbacks, in dispatch order. */
  readonly webhooks: readonly WorkbenchExtensionReleaseGateWebhookRecipientObservation[];
  /** Cross-host sweep-leader lease state, or `null` when no lease is configured. */
  readonly lease: WorkbenchExtensionReleaseGateLeaseObservation | null;
  /** Built-in notification transport state, or `null` when none is configured. */
  readonly notify: WorkbenchExtensionReleaseGateNotifyObservation | null;
  /** Multi-writer quorum ledger state, or `null` when quorum commits are off. */
  readonly quorumLedger: WorkbenchExtensionReleaseGateQuorumObservation | null;
  /** Weekly UTC or dated windows that hold back manifest-driven application. */
  readonly freezeWindows: readonly WorkbenchExtensionReleaseGateFreezeWindowObservation[];
  /** Operator-managed freeze windows stored in the shared control-plane ledger. */
  readonly managedFreezeWindows: readonly WorkbenchExtensionReleaseManagedFreezeWindowObservation[];
  /** Archived managed freeze windows retained by the shared ledger, oldest first. */
  readonly archivedFreezeWindows: readonly WorkbenchExtensionReleaseArchivedFreezeWindowObservation[];
  /** Aggregated effective policy across static, rule and managed sources. */
  readonly effectivePolicy: WorkbenchExtensionReleaseEffectivePolicyObservation;
  /** Conditional rules that can widen the gate or raise its quorum. */
  readonly rules: readonly WorkbenchExtensionReleaseGateRuleObservation[];
  readonly approvals: readonly WorkbenchExtensionReleaseApprovalObservation[];
}

/** Current state of the declarative release watcher. */
export interface WorkbenchExtensionReleaseObservation {
  readonly manifest: string;
  readonly running: boolean;
  readonly events: readonly WorkbenchExtensionReleaseEventObservation[];
  /** Text of the configured release manifest, or `null` when it could not be read. */
  readonly manifestBody: string | null;
  /** Whether `manifestBody` was cut at the observation's bounded read window. */
  readonly manifestTruncated: boolean;
  /** Declared slot targets parsed from the manifest, sorted by slot id. */
  readonly targets: readonly WorkbenchExtensionReleaseTargetObservation[];
  /** Whether `targets` came from a readable manifest with a valid slot declaration. */
  readonly targetsValid: boolean;
  /** Difference between the last two accepted manifest declarations, or `null` before the first acceptance. */
  readonly diff: WorkbenchExtensionReleaseDiffObservation | null;
  /** Accepted manifest declarations, newest first. */
  readonly history: readonly WorkbenchExtensionReleaseHistoryEntryObservation[];
  /** Release approval policy and records, or `null` when no approval gate is configured. */
  readonly gate: WorkbenchExtensionReleaseGateObservation | null;
}

/** Everything the Workbench extension observes about extension state on a node. */
export interface WorkbenchExtensionObservation {
  readonly nodeId: string | null;
  /** Aggregate approval counts and deadline positions, or `null` when no lifecycle surface is configured. */
  readonly approvalMetrics: WorkbenchExtensionApprovalMetricsObservation | null;
  /** Alarm activity totals and per-actor counts, or `null` when no lifecycle surface is configured. */
  readonly alarmMetrics: WorkbenchExtensionAlarmMetricsObservation | null;
  /** Retained alarm acknowledgement and snooze timeline, oldest first. */
  readonly alarmActivity: readonly WorkbenchExtensionAlarmActivityObservation[];
  /** Named alarm subscribers ordered by tenant then name. */
  readonly alarmSubscribers: readonly WorkbenchExtensionAlarmSubscriberObservation[];
  /** Subscriber quotas of tenants holding subscribers, overrides or usage, ordered by tenant. */
  readonly alarmSubscriberQuotas: readonly WorkbenchExtensionAlarmSubscriberQuotaObservation[];
  readonly slots: readonly WorkbenchExtensionSlotObservation[];
  readonly rollouts: readonly WorkbenchExtensionRolloutObservation[];
  readonly events: readonly WorkbenchExtensionEventObservation[];
  readonly approvals: readonly WorkbenchExtensionApprovalObservation[];
  readonly leases: readonly WorkbenchExtensionLeaseObservation[];
  readonly releases: WorkbenchExtensionReleaseObservation | null;
  readonly audits: readonly WorkbenchExtensionAuditObservation[];
}

/** Host-supplied reader returning the current observation, or `null` when unconfigured. */
export type WorkbenchExtensionObservationSource = () => WorkbenchExtensionObservation | null;

/** Default poll cadence of the extension observation stream. */
export const DEFAULT_EXTENSION_STREAM_INTERVAL_MS = 1000;

/** Fastest poll cadence the extension observation stream accepts. */
export const MIN_EXTENSION_STREAM_INTERVAL_MS = 50;

/** Slowest poll cadence the extension observation stream accepts. */
export const MAX_EXTENSION_STREAM_INTERVAL_MS = 60000;

/** Default lifetime of one extension observation stream. */
export const DEFAULT_EXTENSION_STREAM_TIMEOUT_MS = 30000;

/** Shortest lifetime the extension observation stream accepts. */
export const MIN_EXTENSION_STREAM_TIMEOUT_MS = 1;

/** Longest lifetime the extension observation stream accepts. */
export const MAX_EXTENSION_STREAM_TIMEOUT_MS = 120000;

/** Default number of snapshots one extension observation stream emits. */
export const DEFAULT_EXTENSION_STREAM_MAX_EVENTS = 10;

/** Largest number of snapshots one extension observation stream emits. */
export const MAX_EXTENSION_STREAM_MAX_EVENTS = 100;

/** Default idle interval after which the extension stream writes an SSE heartbeat comment. */
export const DEFAULT_EXTENSION_STREAM_HEARTBEAT_MS = 15000;

/** Fastest heartbeat cadence the extension observation stream accepts. */
export const MIN_EXTENSION_STREAM_HEARTBEAT_MS = 50;

/** Slowest heartbeat cadence the extension observation stream accepts. */
export const MAX_EXTENSION_STREAM_HEARTBEAT_MS = 60000;

/** Observations kept by default for `Last-Event-ID` replay on the extension stream. */
export const DEFAULT_EXTENSION_REPLAY_CAPACITY = 16;

/** Largest number of observations a replay log retains. */
export const MAX_EXTENSION_REPLAY_CAPACITY = 64;

/** Alarm push frames kept by default for `Last-Event-ID` replay on the extension stream. */
export const DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY = 32;

/** Largest number of alarm push frames a replay log retains. */
export const MAX_EXTENSION_ALARM_REPLAY_CAPACITY = 128;

/** Prefix of SSE event ids assigned to replayed alarm push frames. */
export const EXTENSION_ALARM_EVENT_ID_PREFIX = 'alarm-';

/** SSE event id pattern for a replayed alarm push frame: `alarm-<sequence>`. */
export const EXTENSION_ALARM_EVENT_ID_PATTERN = /^alarm-[1-9][0-9]*$/;

/** Top-level overview fields a delta frame may replace, in fixed order. */
export const EXTENSION_OBSERVATION_FIELDS = Object.freeze([
  'available',
  'summary',
  'approvalMetrics',
  'alarmMetrics',
  'alarmActivity',
  'alarmSubscribers',
  'alarmSubscriberQuotas',
  'slots',
  'rollouts',
  'events',
  'approvals',
  'leases',
  'releases',
  'audits',
] as const);

export type WorkbenchExtensionObservationField = (typeof EXTENSION_OBSERVATION_FIELDS)[number];

/** Content-addressed SSE event id: the SHA-256 hex digest of an observation. */
export const EXTENSION_OBSERVATION_EVENT_ID_PATTERN = /^[0-9a-f]{64}$/;

/** Longest approver name a Workbench approval decision accepts. */
export const MAX_EXTENSION_APPROVAL_DECIDER_LENGTH = 128;

/** Longest approval reason a Workbench approval decision accepts. */
export const MAX_EXTENSION_APPROVAL_REASON_LENGTH = 1024;

/** Operator decision carried by the Workbench approval routes. */
export interface WorkbenchExtensionApprovalDecision {
  readonly decidedBy?: string;
  readonly reason?: string;
}

/**
 * Host-supplied approval control the Workbench extension calls from its
 * approval routes. The node composition root wires it to the lifecycle
 * surface, so the Workbench extension still never imports the node package.
 */
export interface WorkbenchExtensionApprovalControl {
  approve(
    approvalId: string,
    decision: WorkbenchExtensionApprovalDecision,
    actor?: string,
  ): unknown | Promise<unknown>;
  reject(
    approvalId: string,
    decision: WorkbenchExtensionApprovalDecision,
    actor?: string,
  ): unknown | Promise<unknown>;
}

/** Overview payload shared by the observation route and the stream snapshots. */
export interface WorkbenchExtensionOverview {
  readonly available: boolean;
  readonly summary: WorkbenchExtensionObservationSummary;
  readonly approvalMetrics: WorkbenchExtensionApprovalMetricsObservation | null;
  readonly alarmMetrics: WorkbenchExtensionAlarmMetricsObservation | null;
  readonly alarmActivity: readonly WorkbenchExtensionAlarmActivityObservation[];
  readonly alarmSubscribers: readonly WorkbenchExtensionAlarmSubscriberObservation[];
  readonly alarmSubscriberQuotas: readonly WorkbenchExtensionAlarmSubscriberQuotaObservation[];
  readonly slots: readonly WorkbenchExtensionSlotObservation[];
  readonly rollouts: readonly WorkbenchExtensionRolloutObservation[];
  readonly events: readonly WorkbenchExtensionEventObservation[];
  readonly approvals: readonly WorkbenchExtensionApprovalObservation[];
  readonly leases: readonly WorkbenchExtensionLeaseObservation[];
  readonly releases: WorkbenchExtensionReleaseObservation | null;
  readonly audits: readonly WorkbenchExtensionAuditObservation[];
}

/** One snapshot emitted by the extension observation stream. */
export interface WorkbenchExtensionStreamSnapshot {
  readonly digest: string;
  readonly overview: WorkbenchExtensionOverview;
}

/**
 * One field-level delta emitted after the first snapshot when the stream runs
 * with `delta=true`. `patch` carries only the top-level overview fields named
 * by `changed`, so assigning it over the overview whose digest is `from`
 * reproduces the snapshot with digest `digest`.
 */
export interface WorkbenchExtensionStreamDelta {
  readonly from: string;
  readonly digest: string;
  readonly changed: readonly WorkbenchExtensionObservationField[];
  readonly patch: Partial<WorkbenchExtensionOverview>;
}

const APPROVAL_DECISION_KEYS: ReadonlySet<string> = new Set(['decidedBy', 'reason']);

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate the closed approval decision body accepted by the Workbench routes. */
export function parseWorkbenchExtensionApprovalDecision(body: unknown): WorkbenchExtensionApprovalDecision {
  if (body === undefined) return {};
  if (!isPlainRecord(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (!APPROVAL_DECISION_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
    }
  }
  const decidedByValue = body['decidedBy'];
  let decidedBy: string | undefined;
  if (decidedByValue !== undefined) {
    if (
      typeof decidedByValue !== 'string' ||
      decidedByValue.length === 0 ||
      decidedByValue.length > MAX_EXTENSION_APPROVAL_DECIDER_LENGTH
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `body.decidedBy must be a non-empty string of at most ${MAX_EXTENSION_APPROVAL_DECIDER_LENGTH} characters`,
      );
    }
    decidedBy = decidedByValue;
  }
  const reasonValue = body['reason'];
  let reason: string | undefined;
  if (reasonValue !== undefined) {
    if (
      typeof reasonValue !== 'string' ||
      reasonValue.length === 0 ||
      reasonValue.length > MAX_EXTENSION_APPROVAL_REASON_LENGTH
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `body.reason must be a non-empty string of at most ${MAX_EXTENSION_APPROVAL_REASON_LENGTH} characters`,
      );
    }
    reason = reasonValue;
  }
  return Object.freeze({
    ...(decidedBy === undefined ? {} : { decidedBy }),
    ...(reason === undefined ? {} : { reason }),
  });
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isPlainRecord(value)) {
    const ordered: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) ordered[key] = canonicalValue(entry);
    }
    return ordered;
  }
  return value;
}

/** Canonical JSON form of an observation with object keys sorted recursively. */
export function canonicalExtensionObservation(observation: WorkbenchExtensionObservation | null): string {
  return JSON.stringify(canonicalValue(observation));
}

/** Deterministic digest of an observation; stable across key ordering. */
export function extensionObservationDigest(observation: WorkbenchExtensionObservation | null): string {
  return createHash('sha256').update(canonicalExtensionObservation(observation), 'utf8').digest('hex');
}

/** The overview payload served by the observation route and every stream snapshot. */
export function extensionObservationOverview(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
  window?: WorkbenchExtensionTimeWindow,
): WorkbenchExtensionOverview {
  return {
    available: observation !== null,
    summary: summarizeExtensionObservation(observation),
    approvalMetrics: observation === null ? null : observation.approvalMetrics,
    alarmMetrics: observation === null ? null : observation.alarmMetrics,
    alarmActivity: sliceExtensionAlarmActivity(observation, limit, window),
    alarmSubscribers: sliceExtensionAlarmSubscribers(observation, limit),
    alarmSubscriberQuotas: sliceExtensionAlarmSubscriberQuotas(observation, limit),
    slots: observation === null ? [] : observation.slots,
    rollouts: observation === null ? [] : observation.rollouts,
    events: sliceExtensionEvents(observation, limit, window),
    approvals: sliceExtensionApprovals(observation, limit, undefined, window),
    leases: observation === null ? [] : observation.leases,
    releases: observation === null ? null : observation.releases,
    audits: sliceExtensionAudits(observation, limit, undefined, window),
  };
}

/** Overview paired with its digest for change detection on the stream. */
export function extensionObservationStreamSnapshot(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
): WorkbenchExtensionStreamSnapshot {
  return {
    digest: extensionObservationDigest(observation),
    overview: extensionObservationOverview(observation, limit),
  };
}

/** Whether a value is a well-formed content-addressed observation event id. */
export function isExtensionObservationEventId(value: string): boolean {
  return EXTENSION_OBSERVATION_EVENT_ID_PATTERN.test(value);
}

/** One observation retained for replay under its content-addressed digest. */
export interface WorkbenchExtensionReplayRecord {
  readonly digest: string;
  readonly observation: WorkbenchExtensionObservation | null;
}

/** Persisted observation replay window: retained records, oldest first. */
export interface ExtensionObservationReplayState {
  readonly records: readonly WorkbenchExtensionReplayRecord[];
}

/**
 * Bounded, deduplicated history of observations a gateway sampled. Stream
 * connections share one log so a client that reconnects with `Last-Event-ID`
 * receives the deltas it missed between its digest and the current state
 * instead of a fresh snapshot. Consecutive identical digests collapse into one
 * record; the oldest record is dropped once `capacity` is reached, after which
 * a resume marker for that digest falls back to a snapshot.
 */
export class ExtensionObservationReplayLog {
  readonly #capacity: number;
  readonly #records: WorkbenchExtensionReplayRecord[] = [];

  constructor(capacity: number = DEFAULT_EXTENSION_REPLAY_CAPACITY) {
    if (
      typeof capacity !== 'number' ||
      !Number.isInteger(capacity) ||
      capacity < 1 ||
      capacity > MAX_EXTENSION_REPLAY_CAPACITY
    ) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `extension replay capacity must be an integer between 1 and ${MAX_EXTENSION_REPLAY_CAPACITY}`,
      );
    }
    this.#capacity = capacity;
  }

  /** Largest number of records this log retains. */
  get capacity(): number {
    return this.#capacity;
  }

  /** Records currently retained, newest last. */
  get size(): number {
    return this.#records.length;
  }

  /**
   * Record an observation when its digest differs from the newest record.
   * Returns the observation's content-addressed digest.
   */
  record(observation: WorkbenchExtensionObservation | null): string {
    const digest = extensionObservationDigest(observation);
    const newest = this.#records[this.#records.length - 1];
    if (newest !== undefined && newest.digest === digest) return digest;
    this.#records.push(Object.freeze({ digest, observation }));
    if (this.#records.length > this.#capacity) this.#records.shift();
    return digest;
  }

  /**
   * Retained records starting at the record with `digest`, oldest first, so
   * the first entry reconstructs the client's last known overview. Returns
   * `null` when the digest is unknown or was evicted.
   */
  since(digest: string): readonly WorkbenchExtensionReplayRecord[] | null {
    const index = this.#records.findIndex((record) => record.digest === digest);
    if (index < 0) return null;
    return this.#records.slice(index);
  }

  /** Copy the retained window so a store can persist it. */
  exportState(): ExtensionObservationReplayState {
    return { records: [...this.#records] };
  }

  /**
   * Replace the retained window with persisted records, oldest first. A
   * record is accepted only when its digest is a well-formed content address
   * that still matches its observation and it differs from the newest
   * accepted record; accepted records beyond `capacity` evict the oldest.
   */
  restore(state: ExtensionObservationReplayState): void {
    this.#records.length = 0;
    for (const record of state.records) {
      const digest = record.digest;
      if (typeof digest !== 'string' || !EXTENSION_OBSERVATION_EVENT_ID_PATTERN.test(digest)) {
        continue;
      }
      const observation = record.observation;
      if (observation !== null && !isPlainRecord(observation)) continue;
      if (extensionObservationDigest(observation) !== digest) continue;
      const newest = this.#records[this.#records.length - 1];
      if (newest !== undefined && newest.digest === digest) continue;
      this.#records.push(Object.freeze({ digest, observation }));
      if (this.#records.length > this.#capacity) this.#records.shift();
    }
  }
}

/** Format the SSE event id of an alarm push frame sequence. */
export function formatExtensionAlarmEventId(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'alarm event sequence must be a positive safe integer');
  }
  return `${EXTENSION_ALARM_EVENT_ID_PREFIX}${sequence}`;
}

/** Whether a value has the shape of an alarm push frame SSE event id. */
export function isExtensionAlarmEventId(value: string): boolean {
  return EXTENSION_ALARM_EVENT_ID_PATTERN.test(value);
}

/** Parse an alarm push frame SSE event id to its sequence, or `null` when invalid. */
export function parseExtensionAlarmEventId(value: string): number | null {
  if (!isExtensionAlarmEventId(value)) return null;
  const sequence = Number(value.slice(EXTENSION_ALARM_EVENT_ID_PREFIX.length));
  return Number.isSafeInteger(sequence) && sequence >= 1 ? sequence : null;
}

/** One alarm push frame retained for replay under its monotonic sequence. */
export interface WorkbenchExtensionAlarmReplayRecord {
  readonly sequence: number;
  readonly event: WorkbenchExtensionAlarmEvent;
}

/** Persisted alarm replay window: retained records and the assigned sequence counter. */
export interface ExtensionAlarmReplayState {
  readonly latestSequence: number;
  readonly records: readonly WorkbenchExtensionAlarmReplayRecord[];
}

/**
 * Bounded history of alarm push frames a gateway forwarded. Sequence numbers
 * start at 1, increase monotonically across evictions, and are exposed to
 * stream clients as `alarm-<sequence>` SSE event ids. Reconnecting with
 * `Last-Event-ID: alarm-<n>` replays every retained frame pushed after `n`;
 * when a frame after the marker was already evicted the gap cannot be replayed
 * and the caller falls back to a fresh snapshot.
 */
export class ExtensionAlarmReplayLog {
  readonly #capacity: number;
  readonly #records: WorkbenchExtensionAlarmReplayRecord[] = [];
  #latest = 0;

  constructor(capacity: number = DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY) {
    if (
      typeof capacity !== 'number' ||
      !Number.isInteger(capacity) ||
      capacity < 1 ||
      capacity > MAX_EXTENSION_ALARM_REPLAY_CAPACITY
    ) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `extension alarm replay capacity must be an integer between 1 and ${MAX_EXTENSION_ALARM_REPLAY_CAPACITY}`,
      );
    }
    this.#capacity = capacity;
  }

  /** Largest number of records this log retains. */
  get capacity(): number {
    return this.#capacity;
  }

  /** Records currently retained, oldest first. */
  get size(): number {
    return this.#records.length;
  }

  /** Sequence assigned to the most recent frame, 0 before the first push. */
  get latestSequence(): number {
    return this.#latest;
  }

  /**
   * Retain a projected alarm push frame under the next monotonic sequence and
   * return its frozen record. The oldest record is dropped once `capacity` is
   * reached; retained sequence numbers keep increasing.
   */
  push(event: WorkbenchExtensionAlarmEvent): WorkbenchExtensionAlarmReplayRecord {
    this.#latest += 1;
    const record: WorkbenchExtensionAlarmReplayRecord = Object.freeze({
      sequence: this.#latest,
      event,
    });
    this.#records.push(record);
    if (this.#records.length > this.#capacity) this.#records.shift();
    return record;
  }

  /**
   * Retained records pushed strictly after `sequence`, oldest first. Returns
   * `null` when `sequence` was never assigned or is older than the retained
   * window by more than one frame, because the gap cannot be replayed.
   */
  since(sequence: number): readonly WorkbenchExtensionAlarmReplayRecord[] | null {
    if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > this.#latest) return null;
    const oldest = this.#records[0]!;
    if (sequence < oldest.sequence - 1) return null;
    return this.#records.filter((record) => record.sequence > sequence);
  }

  /** Copy the retained window and the sequence counter so a store can persist it. */
  exportState(): ExtensionAlarmReplayState {
    return { latestSequence: this.#latest, records: [...this.#records] };
  }

  /**
   * Replace the retained window and sequence counter with persisted state.
   * A record is accepted only when its sequence is a positive safe integer
   * strictly above every accepted sequence and its event projects onto the
   * closed frame shape; accepted records beyond `capacity` evict the oldest.
   * The counter never falls below the highest accepted sequence, so restored
   * frames keep the monotonic `alarm-<sequence>` contract.
   */
  restore(state: ExtensionAlarmReplayState): void {
    this.#records.length = 0;
    let highest = 0;
    for (const record of state.records) {
      const sequence = record.sequence;
      if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence <= highest) continue;
      let event: WorkbenchExtensionAlarmEvent;
      try {
        event = projectExtensionAlarmEvent(record.event);
      } catch {
        continue;
      }
      highest = sequence;
      this.#records.push(Object.freeze({ sequence, event }));
      if (this.#records.length > this.#capacity) this.#records.shift();
    }
    this.#latest =
      Number.isSafeInteger(state.latestSequence) && state.latestSequence >= highest
        ? state.latestSequence
        : highest;
  }
}

function canonicalFieldValue(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

/**
 * Field-level difference between two stream snapshots, or `null` when every
 * visible overview field is unchanged. The comparison is canonical, so object
 * key order never produces a spurious delta.
 */
export function extensionObservationDelta(
  previous: WorkbenchExtensionStreamSnapshot,
  next: WorkbenchExtensionStreamSnapshot,
): WorkbenchExtensionStreamDelta | null {
  const changed: WorkbenchExtensionObservationField[] = [];
  const patch: Record<string, unknown> = {};
  for (const field of EXTENSION_OBSERVATION_FIELDS) {
    if (canonicalFieldValue(previous.overview[field]) === canonicalFieldValue(next.overview[field])) {
      continue;
    }
    changed.push(field);
    patch[field] = next.overview[field];
  }
  if (changed.length === 0) return null;
  return Object.freeze({
    from: previous.digest,
    digest: next.digest,
    changed: Object.freeze(changed),
    patch: Object.freeze(patch) as Partial<WorkbenchExtensionOverview>,
  });
}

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
  readonly expiredApprovals: number;
  /** Pending approvals within the configured near-due window. */
  readonly nearDueApprovals: number;
  /** Earliest pending approval deadline, or `null` when none is pending. */
  readonly nextApprovalDeadlineAt: number | null;
  /** Earliest pending approval request time, or `null` when none is pending. */
  readonly oldestPendingApprovalAt: number | null;
  /** Approval windows whose acknowledgement is active for the current deadline or expiry. */
  readonly acknowledgedApprovals: number;
  /** Approval windows whose snooze is still unelapsed for the current deadline or expiry. */
  readonly snoozedApprovals: number;
  /** Retained alarm acknowledgements across the whole activity timeline. */
  readonly alarmAcknowledgements: number;
  /** Retained alarm snoozes across the whole activity timeline. */
  readonly alarmSnoozes: number;
  /** Distinct named and unnamed actors present in the alarm activity timeline. */
  readonly alarmActors: number;
  /** Named alarm subscribers stored across every tenant. */
  readonly alarmSubscribers: number;
  /** Named alarm subscribers carrying a stored lease, whether live or lapsed. */
  readonly leasedAlarmSubscribers: number;
  /** Distinct tenants holding at least one named alarm subscriber. */
  readonly alarmSubscriberTenants: number;
  readonly rollouts: number;
  readonly readyRollouts: number;
  readonly events: number;
  readonly leases: number;
  readonly releaseRunning: boolean | null;
  readonly releaseTargets: number;
  readonly releaseDrift: number;
  /** Slots added, removed or updated by the last two accepted manifest declarations. */
  readonly releaseChanges: number;
  /** Accepted manifest declarations retained in the release history. */
  readonly releaseHistory: number;
  /** Release manifest approval records retained by the configured gate. */
  readonly releaseApprovals: number;
  /** Release manifest approval records still waiting for a decision. */
  readonly pendingReleaseApprovals: number;
  readonly audits: number;
  readonly failedAudits: number;
}

/** One slot narrowed with the events, approvals, lease and rollout naming it. */
export interface WorkbenchExtensionSlotDetail {
  readonly slot: WorkbenchExtensionSlotObservation | null;
  readonly events: readonly WorkbenchExtensionEventObservation[];
  readonly approvals: readonly WorkbenchExtensionApprovalObservation[];
  readonly lease: WorkbenchExtensionLeaseObservation | null;
  readonly rollout: WorkbenchExtensionRolloutObservation | null;
  readonly audits: readonly WorkbenchExtensionAuditObservation[];
}

/** Narrow a raw query string to the closed approval-state set. */
export function isWorkbenchExtensionApprovalState(value: string): value is WorkbenchExtensionApprovalState {
  return (WORKBENCH_EXTENSION_APPROVAL_STATES as readonly string[]).includes(value);
}

/**
 * Compare one declared release target with the version currently active on the
 * node. A slot with no active version has not installed the target yet, a
 * matching active version satisfies it, and any other active version drifts.
 */
export function extensionReleaseTargetState(
  target: WorkbenchExtensionReleaseTargetObservation,
): WorkbenchExtensionReleaseTargetState {
  if (target.currentVersion === null) return 'not-installed';
  return target.currentVersion === target.version ? 'satisfied' : 'out-of-sync';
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
      expiredApprovals: 0,
      nearDueApprovals: 0,
      nextApprovalDeadlineAt: null,
      oldestPendingApprovalAt: null,
      acknowledgedApprovals: 0,
      snoozedApprovals: 0,
      alarmAcknowledgements: 0,
      alarmSnoozes: 0,
      alarmActors: 0,
      alarmSubscribers: 0,
      leasedAlarmSubscribers: 0,
      alarmSubscriberTenants: 0,
      rollouts: 0,
      readyRollouts: 0,
      events: 0,
      leases: 0,
      releaseRunning: null,
      releaseTargets: 0,
      releaseDrift: 0,
      releaseChanges: 0,
      releaseHistory: 0,
      releaseApprovals: 0,
      pendingReleaseApprovals: 0,
      audits: 0,
      failedAudits: 0,
    };
  }
  const stateCounts: Record<string, number> = {};
  let busy = 0;
  for (const slot of observation.slots) {
    if (slot.busy) busy += 1;
    stateCounts[slot.state] = (stateCounts[slot.state] ?? 0) + 1;
  }
  let pendingApprovals = 0;
  let expiredApprovals = 0;
  for (const approval of observation.approvals) {
    if (approval.state === 'pending') pendingApprovals += 1;
    if (approval.state === 'expired') expiredApprovals += 1;
  }
  const nearDueApprovals = observation.approvalMetrics?.nearDue ?? 0;
  const nextApprovalDeadlineAt = observation.approvalMetrics?.nextDeadlineAt ?? null;
  const oldestPendingApprovalAt = observation.approvalMetrics?.oldestPendingAt ?? null;
  const acknowledgedApprovals =
    (observation.approvalMetrics?.nearDueAcknowledged ?? 0) +
    (observation.approvalMetrics?.expiredAcknowledged ?? 0);
  const snoozedApprovals =
    (observation.approvalMetrics?.nearDueSnoozed ?? 0) +
    (observation.approvalMetrics?.expiredSnoozed ?? 0);
  const alarmAcknowledgements = observation.alarmMetrics?.acknowledgements ?? 0;
  const alarmSnoozes = observation.alarmMetrics?.snoozes ?? 0;
  const alarmActors = observation.alarmMetrics?.actors.length ?? 0;
  const alarmSubscribers = observation.alarmSubscribers ?? [];
  let leasedAlarmSubscribers = 0;
  const alarmSubscriberTenants = new Set<string>();
  for (const subscriber of alarmSubscribers) {
    if (subscriber.lease !== null) leasedAlarmSubscribers += 1;
    alarmSubscriberTenants.add(subscriber.tenant);
  }
  let readyRollouts = 0;
  for (const rollout of observation.rollouts) {
    if (rollout.ready) readyRollouts += 1;
  }
  let failedAudits = 0;
  for (const audit of observation.audits) {
    if (!audit.ok) failedAudits += 1;
  }
  const releaseTargets = observation.releases === null ? [] : observation.releases.targets;
  let releaseDrift = 0;
  for (const target of releaseTargets) {
    if (extensionReleaseTargetState(target) !== 'satisfied') releaseDrift += 1;
  }
  const releaseDiff = observation.releases?.diff ?? null;
  const releaseChanges =
    releaseDiff === null
      ? 0
      : releaseDiff.added.length + releaseDiff.removed.length + releaseDiff.updated.length;
  const releaseApprovals = observation.releases?.gate?.approvals ?? [];
  const pendingReleaseApprovals = releaseApprovals.filter(
    (approval) => approval.state === 'pending',
  ).length;
  return {
    available: true,
    nodeId: observation.nodeId,
    slots: { total: observation.slots.length, busy, stateCounts },
    approvals: observation.approvals.length,
    pendingApprovals,
    expiredApprovals,
    nearDueApprovals,
    nextApprovalDeadlineAt,
    oldestPendingApprovalAt,
    acknowledgedApprovals,
    snoozedApprovals,
    alarmAcknowledgements,
    alarmSnoozes,
    alarmActors,
    alarmSubscribers: alarmSubscribers.length,
    leasedAlarmSubscribers,
    alarmSubscriberTenants: alarmSubscriberTenants.size,
    rollouts: observation.rollouts.length,
    readyRollouts,
    events: observation.events.length,
    leases: observation.leases.length,
    releaseRunning: observation.releases === null ? null : observation.releases.running,
    releaseTargets: releaseTargets.length,
    releaseDrift,
    releaseChanges,
    releaseHistory: observation.releases === null ? 0 : observation.releases.history.length,
    releaseApprovals: releaseApprovals.length,
    pendingReleaseApprovals,
    audits: observation.audits.length,
    failedAudits,
  };
}

/**
 * Inclusive epoch-millisecond window narrowing timestamped observation
 * entries. A `null` bound leaves that side open; omitting the window keeps
 * every entry.
 */
export interface WorkbenchExtensionTimeWindow {
  readonly since: number | null;
  readonly until: number | null;
}

/**
 * Whether a timestamp falls inside an optional inclusive time window. Both
 * bounds are inclusive so a zero-width window selects entries stamped exactly
 * at that instant.
 */
export function extensionWithinTimeWindow(
  timestamp: number,
  window: WorkbenchExtensionTimeWindow | undefined,
): boolean {
  if (window === undefined) return true;
  if (window.since !== null && timestamp < window.since) return false;
  if (window.until !== null && timestamp > window.until) return false;
  return true;
}

/** Default bucket width of the extension activity histogram, in ms. */
export const DEFAULT_EXTENSION_HISTOGRAM_BUCKET_MS = 60_000;

/** Narrowest bucket width the histogram accepts. */
export const MIN_EXTENSION_HISTOGRAM_BUCKET_MS = 1;

/** Widest bucket width the histogram accepts (one day). */
export const MAX_EXTENSION_HISTOGRAM_BUCKET_MS = 86_400_000;

/** Most buckets one histogram response may contain. */
export const MAX_EXTENSION_HISTOGRAM_BUCKETS = 240;

/** Closed query accepted by the extension activity histogram projection. */
export interface WorkbenchExtensionHistogramQuery {
  /** Bucket width in ms, an integer in `[1, 86_400_000]`. */
  readonly bucketMs: number;
  /** Inclusive lower timestamp bound; defaults to the earliest matched entry. */
  readonly since?: number;
  /** Inclusive upper timestamp bound; defaults to the latest matched entry. */
  readonly until?: number;
  /** Restrict counts to one slot id when supplied. */
  readonly slotId?: string;
}

/** Counts of one contiguous time bucket across every observation source. */
export interface WorkbenchExtensionHistogramBucket {
  /** Inclusive bucket start aligned to a multiple of `bucketMs`. */
  readonly start: number;
  /** Exclusive bucket end: `start + bucketMs`. */
  readonly end: number;
  readonly events: number;
  readonly audits: number;
  readonly failedAudits: number;
  readonly approvals: number;
  readonly releaseEvents: number;
  /** Sum of the five source counts. */
  readonly total: number;
}

/** Server-side time-bucket aggregation of every timestamped observation entry. */
export interface WorkbenchExtensionHistogram {
  readonly available: boolean;
  readonly bucketMs: number;
  readonly since: number | null;
  readonly until: number | null;
  readonly buckets: readonly WorkbenchExtensionHistogramBucket[];
  readonly total: number;
}

/**
 * Aggregate the timestamped entries of an observation into contiguous,
 * epoch-aligned time buckets. Events, upgrade audits, approvals and release
 * watcher events are counted per source, narrowed by an optional slot id and
 * inclusive time bounds. Buckets cover every bucket between the resolved
 * bounds, so gaps answer zero counts instead of disappearing; a window that
 * would need more than `MAX_EXTENSION_HISTOGRAM_BUCKETS` buckets is refused
 * with `E_VIEW_BAD_INPUT` instead of returning an unbounded payload.
 */
export function extensionObservationHistogram(
  observation: WorkbenchExtensionObservation | null,
  query: WorkbenchExtensionHistogramQuery,
): WorkbenchExtensionHistogram {
  if (
    !Number.isSafeInteger(query.bucketMs) ||
    query.bucketMs < MIN_EXTENSION_HISTOGRAM_BUCKET_MS ||
    query.bucketMs > MAX_EXTENSION_HISTOGRAM_BUCKET_MS
  ) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `bucketMs must be an integer between ${MIN_EXTENSION_HISTOGRAM_BUCKET_MS} and ${MAX_EXTENSION_HISTOGRAM_BUCKET_MS}`,
    );
  }
  for (const [name, value] of [
    ['since', query.since],
    ['until', query.until],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be a non-negative integer`);
    }
  }
  if (query.since !== undefined && query.until !== undefined && query.since > query.until) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'since must not be after until');
  }
  if (query.slotId === '') {
    throw new NovaError('E_VIEW_BAD_INPUT', 'slotId must be a non-empty string');
  }
  const since = query.since ?? null;
  const until = query.until ?? null;
  if (observation === null) {
    return {
      available: false,
      bucketMs: query.bucketMs,
      since,
      until,
      buckets: [],
      total: 0,
    };
  }
  const window: WorkbenchExtensionTimeWindow | undefined =
    since === null && until === null ? undefined : { since, until };
  const matchesSlot = (slotId: string | null): boolean =>
    query.slotId === undefined || slotId === query.slotId;
  const events: number[] = [];
  for (const event of observation.events) {
    if (matchesSlot(event.slotId) && extensionWithinTimeWindow(event.timestamp, window)) {
      events.push(event.timestamp);
    }
  }
  const audits: Array<{ readonly timestamp: number; readonly ok: boolean }> = [];
  for (const audit of observation.audits) {
    if (matchesSlot(audit.slotId) && extensionWithinTimeWindow(audit.timestamp, window)) {
      audits.push({ timestamp: audit.timestamp, ok: audit.ok });
    }
  }
  const approvals: number[] = [];
  for (const approval of observation.approvals) {
    if (matchesSlot(approval.slotId) && extensionWithinTimeWindow(approval.requestedAt, window)) {
      approvals.push(approval.requestedAt);
    }
  }
  const releaseEvents: number[] = [];
  const releaseSource = observation.releases === null ? [] : observation.releases.events;
  for (const event of releaseSource) {
    if (matchesSlot(event.slotId) && extensionWithinTimeWindow(event.timestamp, window)) {
      releaseEvents.push(event.timestamp);
    }
  }
  let minTimestamp = Number.POSITIVE_INFINITY;
  let maxTimestamp = Number.NEGATIVE_INFINITY;
  const observeTimestamp = (timestamp: number): void => {
    if (timestamp < minTimestamp) minTimestamp = timestamp;
    if (timestamp > maxTimestamp) maxTimestamp = timestamp;
  };
  for (const timestamp of events) observeTimestamp(timestamp);
  for (const audit of audits) observeTimestamp(audit.timestamp);
  for (const timestamp of approvals) observeTimestamp(timestamp);
  for (const timestamp of releaseEvents) observeTimestamp(timestamp);
  const total = events.length + audits.length + approvals.length + releaseEvents.length;
  if (total === 0) {
    return {
      available: true,
      bucketMs: query.bucketMs,
      since,
      until,
      buckets: [],
      total: 0,
    };
  }
  const resolvedSince = since ?? minTimestamp;
  const resolvedUntil = until ?? maxTimestamp;
  const firstStart = Math.floor(resolvedSince / query.bucketMs) * query.bucketMs;
  const lastStart = Math.floor(resolvedUntil / query.bucketMs) * query.bucketMs;
  const bucketCount = Math.floor((lastStart - firstStart) / query.bucketMs) + 1;
  if (bucketCount > MAX_EXTENSION_HISTOGRAM_BUCKETS) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `histogram spans ${bucketCount} buckets, at most ${MAX_EXTENSION_HISTOGRAM_BUCKETS} are supported`,
    );
  }
  const buckets = Array.from({ length: bucketCount }, (_, index) => {
    const start = firstStart + index * query.bucketMs;
    return {
      start,
      end: start + query.bucketMs,
      events: 0,
      audits: 0,
      failedAudits: 0,
      approvals: 0,
      releaseEvents: 0,
      total: 0,
    };
  });
  const bucketOf = (timestamp: number) =>
    buckets[Math.floor((timestamp - firstStart) / query.bucketMs)]!;
  for (const timestamp of events) {
    const bucket = bucketOf(timestamp);
    bucket.events += 1;
    bucket.total += 1;
  }
  for (const audit of audits) {
    const bucket = bucketOf(audit.timestamp);
    bucket.audits += 1;
    if (!audit.ok) bucket.failedAudits += 1;
    bucket.total += 1;
  }
  for (const timestamp of approvals) {
    const bucket = bucketOf(timestamp);
    bucket.approvals += 1;
    bucket.total += 1;
  }
  for (const timestamp of releaseEvents) {
    const bucket = bucketOf(timestamp);
    bucket.releaseEvents += 1;
    bucket.total += 1;
  }
  return {
    available: true,
    bucketMs: query.bucketMs,
    since: resolvedSince,
    until: resolvedUntil,
    buckets,
    total,
  };
}

/**
 * The newest `limit` alarm activity entries, oldest first, optionally narrowed
 * to an inclusive time window on the action timestamp. An unconfigured
 * observation yields an empty list.
 */
export function sliceExtensionAlarmActivity(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
  window?: WorkbenchExtensionTimeWindow,
): readonly WorkbenchExtensionAlarmActivityObservation[] {
  if (observation === null) return [];
  return observation.alarmActivity
    .filter((entry) => extensionWithinTimeWindow(entry.at, window))
    .slice(-limit);
}

/**
 * The first `limit` named alarm subscribers in observation order, which the
 * node projection sorts by tenant then name. An unconfigured observation
 * yields an empty list, and a legacy restored observation without subscriber
 * fields is treated as empty instead of failing the overview.
 */
export function sliceExtensionAlarmSubscribers(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
): readonly WorkbenchExtensionAlarmSubscriberObservation[] {
  if (observation === null) return [];
  return (observation.alarmSubscribers ?? []).slice(0, limit);
}

/**
 * The first `limit` tenant subscriber quota rows in observation order, which
 * the node projection sorts by tenant. An unconfigured observation yields an
 * empty list, and a legacy restored observation without quota fields is
 * treated as empty instead of failing the overview.
 */
export function sliceExtensionAlarmSubscriberQuotas(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
): readonly WorkbenchExtensionAlarmSubscriberQuotaObservation[] {
  if (observation === null) return [];
  return (observation.alarmSubscriberQuotas ?? []).slice(0, limit);
}

/**
 * Filter alarm activity entries without paging. The result keeps observation
 * order (oldest first) and is empty for an unconfigured observation.
 */
export function filterExtensionAlarmActivity(
  observation: WorkbenchExtensionObservation | null,
  filter: WorkbenchExtensionAlarmActivityFilter = {},
): readonly WorkbenchExtensionAlarmActivityObservation[] {
  if (observation === null) return [];
  return observation.alarmActivity.filter(
    (entry) =>
      (filter.activity === undefined || entry.activity === filter.activity) &&
      (filter.kind === undefined || entry.kind === filter.kind) &&
      (filter.slotId === undefined || entry.slotId === filter.slotId) &&
      (filter.approvalId === undefined || entry.approvalId === filter.approvalId) &&
      (filter.actor === undefined || entry.actor === filter.actor) &&
      extensionWithinTimeWindow(entry.at, filter.window),
  );
}

/**
 * One cursor page of alarm activity. Entries are ordered by sequence number.
 * Without `after`, pages walk backward from the newest matched entry toward
 * older ones (bounded above by `before` when supplied); with `after`, pages
 * walk forward oldest first. `limit`, `before` and `after` are validated
 * against the same closed bounds the observation routes accept.
 */
export function pageExtensionAlarmActivity(
  observation: WorkbenchExtensionObservation | null,
  query: WorkbenchExtensionAlarmActivityPageQuery,
): WorkbenchExtensionAlarmActivityPage {
  if (
    !Number.isSafeInteger(query.limit) ||
    query.limit < 1 ||
    query.limit > MAX_EXTENSION_OBSERVATION_LIMIT
  ) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `limit must be an integer between 1 and ${MAX_EXTENSION_OBSERVATION_LIMIT}`,
    );
  }
  if (query.before !== undefined && (!Number.isSafeInteger(query.before) || query.before < 1)) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'before must be a positive integer');
  }
  if (query.after !== undefined && (!Number.isSafeInteger(query.after) || query.after < 0)) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'after must be a non-negative integer');
  }
  if (query.before !== undefined && query.after !== undefined && query.after >= query.before) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'after must be less than before');
  }
  if (
    query.activity !== undefined &&
    !(WORKBENCH_EXTENSION_ALARM_ACTIVITY_ACTIONS as readonly string[]).includes(query.activity)
  ) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `activity must be one of ${WORKBENCH_EXTENSION_ALARM_ACTIVITY_ACTIONS.join(', ')}`,
    );
  }
  if (
    query.kind !== undefined &&
    !(WORKBENCH_EXTENSION_ALARM_ACTIVITY_KINDS as readonly string[]).includes(query.kind)
  ) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `kind must be one of ${WORKBENCH_EXTENSION_ALARM_ACTIVITY_KINDS.join(', ')}`,
    );
  }
  for (const [name, value] of [
    ['slotId', query.slotId],
    ['approvalId', query.approvalId],
    ['actor', query.actor],
  ] as const) {
    if (value !== undefined && value.length === 0) {
      throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be a non-empty string`);
    }
  }
  if (observation === null) {
    return {
      activity: [],
      limit: query.limit,
      total: 0,
      before: query.before ?? null,
      after: query.after ?? null,
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    };
  }
  const matched = [...filterExtensionAlarmActivity(observation, query)].sort(
    (left, right) => left.sequence - right.sequence,
  );
  const bounded =
    query.after === undefined
      ? query.before === undefined
        ? matched
        : matched.filter((entry) => entry.sequence < query.before!)
      : matched.filter(
          (entry) =>
            entry.sequence > query.after! &&
            (query.before === undefined || entry.sequence < query.before),
        );
  const activity =
    query.after === undefined
      ? bounded.slice(Math.max(0, bounded.length - query.limit))
      : bounded.slice(0, query.limit);
  const first = activity[0];
  const last = activity[activity.length - 1];
  const hasOlder =
    first !== undefined && matched.some((entry) => entry.sequence < first.sequence);
  const hasNewer =
    last !== undefined && matched.some((entry) => entry.sequence > last.sequence);
  return {
    activity,
    limit: query.limit,
    total: matched.length,
    before: query.before ?? null,
    after: query.after ?? null,
    hasOlder,
    hasNewer,
    olderCursor: hasOlder && first !== undefined ? first.sequence : null,
    newerCursor: hasNewer && last !== undefined ? last.sequence : null,
  };
}

/** Render one alarm activity CSV or NDJSON export with stable column order. */
function workbenchAlarmActivityCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * Render alarm activity entries for download. CSV always carries its header
 * row; NDJSON emits one JSON object per line and is empty without entries.
 */
export function renderWorkbenchExtensionAlarmActivityExport(
  entries: readonly WorkbenchExtensionAlarmActivityObservation[],
  format: WorkbenchExtensionAlarmActivityExportFormat,
): string {
  if (format === 'ndjson') {
    return entries.length === 0 ? '' : `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
  }
  const lines = ['sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil'];
  for (const entry of entries) {
    lines.push(
      [
        workbenchAlarmActivityCsvCell(entry.sequence),
        workbenchAlarmActivityCsvCell(entry.at),
        workbenchAlarmActivityCsvCell(entry.activity),
        workbenchAlarmActivityCsvCell(entry.kind),
        workbenchAlarmActivityCsvCell(entry.slotId),
        workbenchAlarmActivityCsvCell(entry.approvalId),
        workbenchAlarmActivityCsvCell(entry.deadlineAt),
        workbenchAlarmActivityCsvCell(entry.actor),
        workbenchAlarmActivityCsvCell(entry.snoozedUntil),
      ].join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** The newest `limit` lifecycle events, oldest first, or none when unconfigured. */
export function sliceExtensionEvents(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
  window?: WorkbenchExtensionTimeWindow,
): readonly WorkbenchExtensionEventObservation[] {
  if (observation === null) return [];
  return observation.events
    .filter((event) => extensionWithinTimeWindow(event.timestamp, window))
    .slice(-limit);
}

/**
 * The newest `limit` approvals, oldest first. `state` narrows the result to one
 * lifecycle state when supplied; an unknown state yields an empty list. An
 * optional time window selects approvals whose request time falls inside it.
 */
export function sliceExtensionApprovals(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
  state?: string,
  window?: WorkbenchExtensionTimeWindow,
): readonly WorkbenchExtensionApprovalObservation[] {
  if (observation === null) return [];
  const matched =
    state === undefined
      ? observation.approvals
      : observation.approvals.filter((approval) => approval.state === state);
  return matched
    .filter((approval) => extensionWithinTimeWindow(approval.requestedAt, window))
    .slice(-limit);
}

/**
 * The newest `limit` upgrade audit entries, oldest first, optionally narrowed
 * to one slot and to an inclusive time window on the audit timestamp. An
 * unconfigured observation yields an empty list.
 */
export function sliceExtensionAudits(
  observation: WorkbenchExtensionObservation | null,
  limit: number,
  slotId?: string,
  window?: WorkbenchExtensionTimeWindow,
): readonly WorkbenchExtensionAuditObservation[] {
  if (observation === null) return [];
  const matched =
    slotId === undefined
      ? observation.audits
      : observation.audits.filter((audit) => audit.slotId === slotId);
  return matched
    .filter((audit) => extensionWithinTimeWindow(audit.timestamp, window))
    .slice(-limit);
}

function auditWindowOf(query: WorkbenchExtensionAuditPageQuery): {
  readonly since: number | null;
  readonly until: number | null;
} {
  return { since: query.window?.since ?? null, until: query.window?.until ?? null };
}

/**
 * One cursor page of upgrade audits. Entries are ordered by sequence number.
 * Without `after`, pages walk backward from the newest entry toward older ones
 * (bounded above by `before` when supplied); with `after`, pages walk forward
 * oldest first. `limit`, `before` and `after` are validated against the same
 * closed bounds the observation routes accept.
 */
export function pageExtensionAudits(
  observation: WorkbenchExtensionObservation | null,
  query: WorkbenchExtensionAuditPageQuery,
): WorkbenchExtensionAuditPage {
  if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > MAX_EXTENSION_OBSERVATION_LIMIT) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `limit must be an integer between 1 and ${MAX_EXTENSION_OBSERVATION_LIMIT}`,
    );
  }
  if (query.before !== undefined && (!Number.isSafeInteger(query.before) || query.before < 1)) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'before must be a positive integer');
  }
  if (query.after !== undefined && (!Number.isSafeInteger(query.after) || query.after < 0)) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'after must be a non-negative integer');
  }
  if (query.before !== undefined && query.after !== undefined && query.after >= query.before) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'after must be less than before');
  }
  if (observation === null) {
    return {
      audits: [],
      limit: query.limit,
      total: 0,
      before: query.before ?? null,
      after: query.after ?? null,
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    };
  }
  const window = auditWindowOf(query);
  const matched = observation.audits
    .filter((audit) => query.slotId === undefined || audit.slotId === query.slotId)
    .filter((audit) =>
      extensionWithinTimeWindow(audit.timestamp, {
        since: window.since,
        until: window.until,
      }),
    )
    .sort((left, right) => left.seq - right.seq);
  const bounded =
    query.after === undefined
      ? query.before === undefined
        ? matched
        : matched.filter((audit) => audit.seq < query.before!)
      : matched.filter(
          (audit) =>
            audit.seq > query.after! &&
            (query.before === undefined || audit.seq < query.before),
        );
  const audits =
    query.after === undefined
      ? bounded.slice(Math.max(0, bounded.length - query.limit))
      : bounded.slice(0, query.limit);
  const first = audits[0];
  const last = audits[audits.length - 1];
  const hasOlder =
    first !== undefined && matched.some((audit) => audit.seq < first.seq);
  const hasNewer =
    last !== undefined && matched.some((audit) => audit.seq > last.seq);
  return {
    audits,
    limit: query.limit,
    total: matched.length,
    before: query.before ?? null,
    after: query.after ?? null,
    hasOlder,
    hasNewer,
    olderCursor: hasOlder && first !== undefined ? first.seq : null,
    newerCursor: hasNewer && last !== undefined ? last.seq : null,
  };
}

/**
 * One slot narrowed with the events, approvals, lease, last recorded rollout
 * and audit entries that name it. An unconfigured observation or an unknown
 * slot answers a null slot and empty collections; callers decide whether that
 * is a 404.
 */
export function extensionSlotDetail(
  observation: WorkbenchExtensionObservation | null,
  slotId: string,
): WorkbenchExtensionSlotDetail {
  const slot = observation?.slots.find((entry) => entry.slotId === slotId) ?? null;
  if (observation === null || slot === null) {
    return { slot: null, events: [], approvals: [], lease: null, rollout: null, audits: [] };
  }
  const rollout = [...observation.rollouts].reverse().find((entry) => entry.slotId === slotId) ?? null;
  return {
    slot,
    events: observation.events.filter((event) => event.slotId === slotId),
    approvals: observation.approvals.filter((approval) => approval.slotId === slotId),
    lease: observation.leases.find((entry) => entry.slotId === slotId) ?? null,
    rollout,
    audits: observation.audits.filter((audit) => audit.slotId === slotId),
  };
}
