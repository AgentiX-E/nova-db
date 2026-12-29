/**
 * Human-in-the-loop approval gates for destructive snapshot operations.
 *
 * A deployment can require a second actor to approve snapshot restores,
 * deletions and recycles before they touch data. The gate is configured on
 * `createNovaServer` through `snapshotApprovals.operations`; when an operation
 * is gated, the HTTP route validates the request as usual, opens a pending
 * approval record and answers `202` with that record instead of executing.
 * Approving the record executes the original operation once with the bound
 * request parameters and settles the record as `completed` or `failed`;
 * rejecting it settles the record as `rejected` and leaves the snapshot
 * untouched.
 *
 * Pending records expire after a bounded TTL and project as `expired`, so an
 * approver cannot execute an operation that waited past its change window.
 * A decision is single-use: only a pending, unexpired record can be approved
 * or rejected, and a decision that already settled answers
 * `E_SNAPSHOT_APPROVAL_STATE`. An optional approver allowlist and a
 * self-approval ban keep the requester from approving its own request.
 *
 * When `snapshotApprovals.requiredApprovals` is greater than one, a record
 * collects distinct approver votes until it reaches that quorum. Each partial
 * vote is persisted and counted once; the vote that reaches the quorum
 * executes the operation and settles the record in the same atomic write, so
 * a crash never leaves a pending record at or above its quorum. A rejection
 * settles immediately regardless of the votes already cast.
 *
 * A deployment can also register a signed webhook to mirror approval events
 * (`requested`, `voted`, `completed`, `failed`, `rejected`, `reminder`,
 * `expired`) into ticketing or paging systems. Each delivery carries canonical
 * JSON, a SHA-256 delivery digest and an optional HMAC-SHA256 signature over
 * the body; delivery is best-effort with bounded attempts and never changes
 * the recorded outcome. Adding `snapshotApprovals.outbox` on top of `notify`
 * routes every event through a durable outbox instead: the event is persisted
 * with its exact payload and delivery digest before the first attempt, failed
 * attempts are retried on an exponential schedule until the outbox attempt
 * budget is spent, and a delivery that exhausts the budget becomes a dead
 * letter that an operator can replay with the same digest.
 *
 * Expiry is derived lazily for readers, and `sweep` makes it durable: a sweep
 * stamps every pending record of one tenant that is past `expiresAt` as
 * `expired` in a single atomic write so capacity and audit history reflect the
 * outcome without waiting for a reader. When `remindBeforeMs` is configured,
 * the same sweep marks pending records that enter the reminder window once
 * (`remindedAt`) so callers can page approvers before the change window
 * closes. Both transitions are returned so the caller can mirror them.
 *
 * The ledger keeps insertion order by identifier sequence. When it reaches
 * its record cap the oldest already-settled or expired record is evicted; a
 * ledger full of pending records refuses a new request with
 * `E_SNAPSHOT_APPROVAL_LIMIT`. When a ledger file is configured, every
 * mutation is written through an atomically replaced JSON document (mode
 * `0600`) before memory changes, so a restart keeps pending requests and the
 * decision history. A missing file starts an empty ledger; a malformed or
 * unreadable file fails construction instead of silently forgetting which
 * operations were approved.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import { SNAPSHOT_ID_PATTERN } from './storage-snapshots.ts';

/** Metadata file written under the data directory. */
export const SNAPSHOT_APPROVALS_FILE = 'snapshot-approvals.json';

/** Schema version written to the approval ledger document. */
export const SNAPSHOT_APPROVALS_SCHEMA = 3;

/** Schema versions accepted when loading an existing approval ledger. */
export const SNAPSHOT_APPROVALS_READABLE_SCHEMAS = Object.freeze([1, 2, 3] as const);

/** Upper bound on approval records kept in one ledger. */
export const MAX_SNAPSHOT_APPROVALS = 128;

/** Default number of distinct approvals required to execute a gated operation. */
export const DEFAULT_SNAPSHOT_APPROVAL_QUORUM = 1;

/** Largest accepted quorum of distinct approvers. */
export const MAX_SNAPSHOT_APPROVAL_QUORUM = 8;

/** Largest accepted webhook signing secret length. */
export const SNAPSHOT_APPROVAL_NOTIFY_SECRET_MAX_LENGTH = 256;

/** Default per-attempt webhook timeout in milliseconds. */
export const DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS = 2_000;

/** Smallest accepted per-attempt webhook timeout in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS = 10;

/** Largest accepted per-attempt webhook timeout in milliseconds. */
export const MAX_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS = 30_000;

/** Default number of webhook delivery attempts. */
export const DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS = 3;

/** Largest accepted number of webhook delivery attempts. */
export const MAX_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS = 5;

/** Schema version of the signed webhook payload. */
export const SNAPSHOT_APPROVAL_NOTIFY_SCHEMA = 1;

/** Default number of delivery attempts an outbox entry may spend. */
export const DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS = 5;

/** Smallest accepted outbox attempt budget. */
export const MIN_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS = 1;

/** Largest accepted outbox attempt budget. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS = 10;

/** Default first retry delay of an outbox entry in milliseconds. */
export const DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS = 1_000;

/** Smallest accepted first retry delay in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS = 10;

/** Largest accepted first retry delay in milliseconds. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS = 300_000;

/** Default upper bound on the exponential retry delay in milliseconds. */
export const DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_RETRY_MAX_DELAY_MS = 60_000;

/** Largest accepted upper bound on the exponential retry delay in milliseconds. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_MAX_DELAY_MS = 3_600_000;

/** Default ratio of the retry delay added as random jitter, in percent. */
export const DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT = 0;

/** Smallest accepted retry jitter ratio, in percent. */
export const MIN_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT = 0;

/** Largest accepted retry jitter ratio, in percent. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT = 50;

/** Smallest accepted automatic outbox flush interval in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS = 50;

/** Largest accepted automatic outbox flush interval in milliseconds. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS = 3_600_000;

/** Largest accepted number of webhook endpoints receiving approval events. */
export const MAX_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINTS = 8;

/** Identifier assigned to a single-endpoint webhook configuration. */
export const DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID = 'default';

/** Endpoint identifiers are lowercase slugs beginning with a letter. */
export const SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Default consecutive endpoint failures that open its circuit breaker. */
export const DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD = 3;

/** Smallest accepted circuit-breaker failure threshold. */
export const MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD = 1;

/** Largest accepted circuit-breaker failure threshold. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD = 10;

/** Default circuit-breaker cooldown in milliseconds. */
export const DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS = 30_000;

/** Smallest accepted circuit-breaker cooldown in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS = 100;

/** Largest accepted circuit-breaker cooldown in milliseconds. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS = 3_600_000;

/** Header carrying the approval event name. */
/** Default maximum concurrent in-flight deliveries per webhook endpoint. */
export const DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT = 4;

/** Smallest accepted per-endpoint in-flight delivery limit. */
export const MIN_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT = 1;

/** Largest accepted per-endpoint in-flight delivery limit. */
export const MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT = 32;

/** Default lease duration of an in-flight approval delivery claim in milliseconds. */
export const DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS = 60_000;

/** Smallest accepted claim lease duration in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS = 1_000;

/** Largest accepted claim lease duration in milliseconds. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS = 3_600_000;

/** Delivery priorities of outbox entries, ordered from lowest to highest. */
export const SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES = Object.freeze([
  'low',
  'normal',
  'high',
] as const);

/** Priority assigned to outbox entries whose event has no configured priority. */
export const DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY = 'normal';

/** Smallest accepted delivery time-to-live of an outbox entry in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS = 1_000;

/** Largest accepted delivery time-to-live of an outbox entry in milliseconds. */
export const MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS = 86_400_000;

/** Smallest accepted inbound callback signing secret length. */
export const SNAPSHOT_APPROVAL_CALLBACK_SECRET_MIN_LENGTH = 16;

/** Largest accepted inbound callback signing secret length. */
export const SNAPSHOT_APPROVAL_CALLBACK_SECRET_MAX_LENGTH = 256;

/** Default accepted clock skew for signed inbound callback timestamps. */
export const DEFAULT_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS = 300_000;

/** Smallest accepted inbound callback clock skew in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS = 1_000;

/** Largest accepted inbound callback clock skew in milliseconds. */
export const MAX_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS = 3_600_000;

/** Header carrying the epoch-millisecond timestamp of a signed callback. */
export const SNAPSHOT_APPROVAL_CALLBACK_TIMESTAMP_HEADER = 'x-nova-callback-timestamp';

/** Header carrying the HMAC-SHA256 signature of a signed callback. */
export const SNAPSHOT_APPROVAL_CALLBACK_SIGNATURE_HEADER = 'x-nova-callback-signature';

/** Accepted format of a signed callback timestamp string. */
export const SNAPSHOT_APPROVAL_CALLBACK_TIMESTAMP_PATTERN = /^[0-9]{1,16}$/;

/** Accepted format of a signed callback signature header value. */
export const SNAPSHOT_APPROVAL_CALLBACK_SIGNATURE_PATTERN = /^sha256=[0-9a-f]{64}$/;

/** Header carrying the rotation key id of a signed callback. */
export const SNAPSHOT_APPROVAL_CALLBACK_KEY_ID_HEADER = 'x-nova-callback-key-id';

/** Header carrying the single-use nonce of a signed callback. */
export const SNAPSHOT_APPROVAL_CALLBACK_NONCE_HEADER = 'x-nova-callback-nonce';

/** Accepted format of a signed callback key id. */
export const SNAPSHOT_APPROVAL_CALLBACK_KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Accepted format of a signed callback nonce. */
export const SNAPSHOT_APPROVAL_CALLBACK_NONCE_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

/** Largest accepted number of rotated-out callback keys. */
export const MAX_SNAPSHOT_APPROVAL_CALLBACK_PREVIOUS_KEYS = 8;

/** Smallest accepted callback nonce replay window in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS = 1_000;

/** Largest accepted callback nonce replay window in milliseconds. */
export const MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS = 86_400_000;

/** Largest number of consumed callback nonces retained by one verifier. */
export const MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_CACHE = 10_000;

export const SNAPSHOT_APPROVAL_NOTIFY_EVENT_HEADER = 'x-nova-event';

/** Header carrying the stable delivery digest of one event payload. */
export const SNAPSHOT_APPROVAL_NOTIFY_DELIVERY_HEADER = 'x-nova-delivery';

/** Header carrying the optional HMAC-SHA256 body signature. */
export const SNAPSHOT_APPROVAL_NOTIFY_SIGNATURE_HEADER = 'x-nova-signature';

/** Approval events mirrored to a configured webhook. */
export const SNAPSHOT_APPROVAL_NOTIFY_EVENTS = Object.freeze([
  'requested',
  'voted',
  'completed',
  'failed',
  'rejected',
  'reminder',
  'expired',
] as const);

/** Operations that can require human approval before execution. */
export const SNAPSHOT_APPROVAL_OPERATIONS = Object.freeze([
  'restore',
  'delete',
  'recycle',
] as const);

/** Projected approval states, including the derived `expired` state. */
export const SNAPSHOT_APPROVAL_STATES = Object.freeze([
  'pending',
  'completed',
  'failed',
  'rejected',
  'expired',
] as const);

/** States stored in the ledger document. */
export const SNAPSHOT_APPROVAL_PERSISTED_STATES = Object.freeze([
  'pending',
  'completed',
  'failed',
  'rejected',
  'expired',
] as const);

/** Persisted states of schema 1 and schema 2 ledgers (`expired` was derived). */
const LEGACY_PERSISTED_STATES: readonly string[] = Object.freeze([
  'pending',
  'completed',
  'failed',
  'rejected',
]);

/** Approval identifiers are sequential `a<number>` values. */
export const SNAPSHOT_APPROVAL_ID_PATTERN = /^a[1-9][0-9]{0,11}$/;

/** Default pending lifetime in milliseconds (24 hours). */
export const DEFAULT_SNAPSHOT_APPROVAL_TTL_MS = 86_400_000;

/** Smallest accepted pending lifetime in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_TTL_MS = 1_000;

/** Largest accepted pending lifetime in milliseconds (30 days). */
export const MAX_SNAPSHOT_APPROVAL_TTL_MS = 2_592_000_000;

/** Closed key set of an approve or reject request body. */
export const SNAPSHOT_APPROVAL_DECIDE_BODY_KEYS = Object.freeze(['reason'] as const);

/** Largest accepted decision reason length. */
export const SNAPSHOT_APPROVAL_REASON_MAX_LENGTH = 512;

/** Smallest accepted reminder lead time in milliseconds. */
export const MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS = 1_000;

/** Largest accepted reminder lead time in milliseconds (7 days). */
export const MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS = 604_800_000;

/** Largest accepted approval search term length. */
export const SNAPSHOT_APPROVAL_SEARCH_MAX_LENGTH = 128;

/** State filters accepted by the approval listing route. */
export const SNAPSHOT_APPROVAL_LIST_STATES = Object.freeze([
  'all',
  'pending',
  'completed',
  'failed',
  'rejected',
  'expired',
] as const);

const LEGACY_RECORD_KEYS: readonly string[] = Object.freeze([
  'approvalId',
  'tenant',
  'operation',
  'snapshotId',
  'targetLsn',
  'requestDigest',
  'requestedBy',
  'state',
  'createdAt',
  'expiresAt',
  'decidedAt',
  'decidedBy',
  'reason',
  'error',
  'result',
]);
const RECORD_KEYS_V2: readonly string[] = Object.freeze([
  ...LEGACY_RECORD_KEYS,
  'requiredApprovals',
  'votes',
]);
const RECORD_KEYS: readonly string[] = Object.freeze([
  ...RECORD_KEYS_V2,
  'remindedAt',
]);
const VOTE_KEYS: readonly string[] = Object.freeze(['principal', 'reason', 'decidedAt']);
const NOTIFY_KEYS: readonly string[] = Object.freeze([
  'url',
  'secret',
  'timeoutMs',
  'maxConcurrent',
  'maxAttempts',
  'endpoints',
]);
const NOTIFY_ENDPOINT_KEYS: readonly string[] = Object.freeze([
  'id',
  'url',
  'secret',
  'events',
  'timeoutMs',
  'maxConcurrent',
]);
const OUTBOX_KEYS: readonly string[] = Object.freeze([
  'maxAttempts',
  'retryBaseMs',
  'retryMaxDelayMs',
  'autoFlushMs',
  'retryJitterPercent',
  'breakerFailureThreshold',
  'breakerCooldownMs',
  'claimLeaseMs',
  'deliveryTtlMs',
  'eventPriorities',
]);
const STATE_KEYS: readonly string[] = Object.freeze(['schema', 'nextSequence', 'approvals']);
const FAILURE_KEYS: readonly string[] = Object.freeze(['code', 'message']);
const RESTORE_OUTCOME_KEYS: readonly string[] = Object.freeze([
  'applied',
  'restoredTier',
  'targetLsn',
  'replayedRecords',
]);
const DELETE_OUTCOME_KEYS: readonly string[] = Object.freeze(['applied', 'physicalRecycle']);
const RECYCLE_OUTCOME_KEYS: readonly string[] = Object.freeze(['recycled', 'failed']);
const RECYCLE_FAILURE_KEYS: readonly string[] = Object.freeze(['snapshotId', 'code', 'message']);
const MAX_TENANT_LENGTH = 64;
const MAX_ACTOR_LENGTH = 256;
const MAX_CODE_LENGTH = 128;
const MAX_MESSAGE_LENGTH = 1024;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** Decision action accepted by the approve and reject routes. */
export type SnapshotApprovalDecisionAction = 'approve' | 'reject';

/** Rotated-out signing key still accepted while callers migrate. */
export interface SnapshotApprovalCallbackPreviousKey {
  /** Identifier carried by callers that still sign with this key. */
  readonly keyId: string;
  /** HMAC-SHA256 secret shared with those callers. */
  readonly secret: string;
}

/** Shared secret, rotation keys and skew window for signed inbound approval callbacks. */
export interface SnapshotApprovalCallbackOptions {
  /** HMAC-SHA256 secret shared with systems that call the decision routes. */
  readonly secret: string;
  /** Optional identifier of the primary signing key. */
  readonly keyId?: string | null;
  /** Rotated-out signing keys still accepted during the migration window. */
  readonly previousKeys?: readonly SnapshotApprovalCallbackPreviousKey[];
  /** Accepted clock skew between the signed timestamp and server time, in milliseconds. */
  readonly maxSkewMs?: number;
  /** Replay window for single-use callback nonces; `null` disables nonce replay protection. */
  readonly nonceTtlMs?: number | null;
}

/** Validated inbound callback options with defaults resolved. */
export interface ResolvedSnapshotApprovalCallbackOptions {
  readonly secret: string;
  readonly keyId: string | null;
  readonly previousKeys: readonly SnapshotApprovalCallbackPreviousKey[];
  readonly maxSkewMs: number;
  readonly nonceTtlMs: number | null;
}

/** Public view of the active inbound callback verification policy. */
export interface SnapshotApprovalCallbackPolicy {
  readonly enabled: true;
  readonly maxSkewMs: number;
  readonly keyId: string | null;
  readonly previousKeyIds: readonly string[];
  readonly nonceTtlMs: number | null;
}

/** Canonical fields covered by an inbound approval callback signature. */
export interface SnapshotApprovalCallbackSignatureInput {
  readonly action: SnapshotApprovalDecisionAction;
  readonly approvalId: string;
  readonly tenant: string;
  readonly principal: string;
  readonly reason: string | null;
  readonly timestamp: string;
  /** Signing key id; omitted from the canonical payload when null or absent. */
  readonly keyId?: string | null;
  /** Single-use nonce; omitted from the canonical payload when null or absent. */
  readonly nonce?: string | null;
}

/** Input accepted when verifying a signed inbound approval callback. */
export interface SnapshotApprovalCallbackVerificationInput {
  readonly action: SnapshotApprovalDecisionAction;
  readonly approvalId: string;
  readonly tenant: string;
  readonly principal: string;
  readonly reason: string | null;
  readonly timestamp: string | null;
  readonly signature: string | null;
  /** Rotation key id header value, when supplied. */
  readonly keyId?: string | null;
  /** Single-use nonce header value, when supplied. */
  readonly nonce?: string | null;
  readonly nowMs: number;
}

/** Operation that requires human approval. */
export type SnapshotApprovalOperation = 'restore' | 'delete' | 'recycle';

/** State of an approval record as projected for readers. */
export type SnapshotApprovalState =
  | 'pending'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'expired';

/** Structured failure attached to a failed approval execution. */
export interface SnapshotApprovalFailure {
  readonly code: string;
  readonly message: string;
}

/** One failed snapshot recycle entry carried by a recycle outcome. */
export interface SnapshotRecycleFailure {
  readonly snapshotId: string;
  readonly code: string;
  readonly message: string;
}

/** Execution outcome recorded when an approval settles as completed. */
export type SnapshotApprovalOutcome =
  | {
      readonly applied: number;
      readonly restoredTier: 'hot';
      readonly targetLsn: number;
      readonly replayedRecords: number;
    }
  | {
      readonly applied: number;
      readonly physicalRecycle: false;
    }
  | {
      readonly recycled: readonly string[];
      readonly failed: readonly SnapshotRecycleFailure[];
    };

/** One persisted approver vote on a pending approval. */
export interface SnapshotApprovalVote {
  readonly principal: string;
  readonly reason: string | null;
  readonly decidedAt: string;
}

/** Persisted snapshot approval record. */
export interface SnapshotApprovalRecord {
  readonly approvalId: string;
  readonly tenant: string;
  readonly operation: SnapshotApprovalOperation;
  readonly snapshotId: string | null;
  readonly targetLsn: number | null;
  readonly requestDigest: string;
  readonly requestedBy: string;
  readonly state: SnapshotApprovalState;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
  readonly reason: string | null;
  readonly error: SnapshotApprovalFailure | null;
  readonly result: SnapshotApprovalOutcome | null;
  readonly requiredApprovals: number;
  readonly votes: readonly SnapshotApprovalVote[];
  readonly remindedAt: string | null;
}

/** One webhook endpoint receiving a subset of approval lifecycle events. */
export interface SnapshotApprovalNotifyEndpointOptions {
  /** Stable lowercase slug identifying the endpoint. */
  readonly id: string;
  /** HTTP or HTTPS endpoint that receives canonical JSON event payloads. */
  readonly url: string;
  /** Optional HMAC-SHA256 signing secret for `x-nova-signature`. */
  readonly secret?: string | null;
  /** Approval events routed to this endpoint; omitted routes every event. */
  readonly events?: readonly SnapshotApprovalNotifyEvent[];
  /** Per-attempt timeout in milliseconds; defaults to the notify timeout. */
  readonly timeoutMs?: number;
  /** Maximum concurrent in-flight deliveries to this endpoint; defaults to the notify limit. */
  readonly maxConcurrent?: number;
}

/** Validated webhook endpoint with defaults resolved. */
export interface ResolvedSnapshotApprovalNotifyEndpoint {
  readonly id: string;
  readonly url: string;
  readonly secret: string | null;
  readonly timeoutMs: number;
  readonly maxConcurrent: number;
  readonly events: readonly SnapshotApprovalNotifyEvent[];
}

/** Signed webhook options for approval lifecycle notifications. */
export interface SnapshotApprovalNotifyOptions {
  /** HTTP or HTTPS endpoint that receives canonical JSON event payloads. */
  readonly url?: string;
  /** Optional HMAC-SHA256 signing secret for `x-nova-signature`. */
  readonly secret?: string | null;
  /** Per-attempt timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Default maximum concurrent in-flight deliveries per endpoint. */
  readonly maxConcurrent?: number;
  /** Total delivery attempts before giving up. */
  readonly maxAttempts?: number;
  /** Event-routed webhook endpoints; replaces `url` and `secret`. */
  readonly endpoints?: readonly SnapshotApprovalNotifyEndpointOptions[];
}

/** Validated webhook options with defaults resolved. */
export interface ResolvedSnapshotApprovalNotifyOptions {
  readonly url: string;
  readonly secret: string | null;
  readonly timeoutMs: number;
  readonly maxConcurrent: number;
  readonly maxAttempts: number;
  readonly endpoints: readonly ResolvedSnapshotApprovalNotifyEndpoint[];
}

/** Approval events mirrored to a configured webhook. */
export type SnapshotApprovalNotifyEvent = (typeof SNAPSHOT_APPROVAL_NOTIFY_EVENTS)[number];

/** Delivery priority of one outbox entry. */
export type SnapshotApprovalOutboxPriority = (typeof SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES)[number];

/** Event-to-priority mapping applied when no explicit priority is configured. */
export const DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES: Readonly<
  Record<SnapshotApprovalNotifyEvent, SnapshotApprovalOutboxPriority>
> = Object.freeze({
  requested: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY,
  voted: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY,
  completed: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY,
  failed: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY,
  rejected: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY,
  reminder: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY,
  expired: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY,
});

/** Outcome of one webhook event delivery. */
export interface SnapshotApprovalNotification {
  readonly event: SnapshotApprovalNotifyEvent;
  readonly delivered: boolean;
  readonly attempts: number;
  readonly status: number | null;
  readonly error: string | null;
}

/** Canonical webhook body and stable delivery digest of one approval event. */
export interface SnapshotApprovalWebhookPayload {
  readonly body: string;
  readonly digest: string;
}

/** Durable outbox policy for approval webhook events. */
export interface SnapshotApprovalOutboxOptions {
  /** Total delivery attempts before an entry becomes a dead letter. */
  readonly maxAttempts?: number;
  /** First retry delay in milliseconds; doubles after each failed attempt. */
  readonly retryBaseMs?: number;
  /** Upper bound on the exponential retry delay in milliseconds. */
  readonly retryMaxDelayMs?: number;
  /** Automatic due-flush interval in milliseconds, or `null` to flush only on demand. */
  readonly autoFlushMs?: number | null;
  /** Percentage of the computed retry delay added as random jitter (0 disables jitter). */
  readonly retryJitterPercent?: number;
  /** Consecutive failed attempts of one endpoint that open its circuit breaker. */
  readonly breakerFailureThreshold?: number;
  /** Time an open endpoint circuit breaker stays open before probing, in milliseconds. */
  readonly breakerCooldownMs?: number;
  /** Lease duration of an in-flight delivery claim in milliseconds. */
  readonly claimLeaseMs?: number;
  /** Lifetime of a delivery in milliseconds before it expires undelivered, or `null` for no expiry. */
  readonly deliveryTtlMs?: number | null;
  /** Per-event delivery priorities; omitted events default to `normal`. */
  readonly eventPriorities?: Partial<
    Record<SnapshotApprovalNotifyEvent, SnapshotApprovalOutboxPriority>
  >;
}

/** Validated outbox policy with defaults resolved. */
export interface ResolvedSnapshotApprovalOutboxOptions {
  readonly maxAttempts: number;
  readonly retryBaseMs: number;
  readonly retryMaxDelayMs: number;
  readonly autoFlushMs: number | null;
  readonly retryJitterPercent: number;
  readonly breakerFailureThreshold: number;
  readonly breakerCooldownMs: number;
  readonly claimLeaseMs: number;
  readonly deliveryTtlMs: number | null;
  readonly eventPriorities: Readonly<
    Record<SnapshotApprovalNotifyEvent, SnapshotApprovalOutboxPriority>
  >;
}

/** Approval options accepted by `createNovaServer`. */
export interface SnapshotApprovalsOptions {
  /** Operations that require approval; omitted gates nothing. */
  readonly operations?: readonly SnapshotApprovalOperation[];
  /** Pending lifetime in milliseconds, or `null` to disable expiry. */
  readonly ttlMs?: number | null;
  /** Optional actor allowlist; omitted lets any actor decide. */
  readonly approvers?: readonly string[];
  /** Refuse a decision by the actor that requested the approval. */
  readonly forbidSelfApproval?: boolean;
  /** Distinct approvals required to execute a gated operation. */
  readonly requiredApprovals?: number;
  /** Lead time before expiry at which a pending approval is reminded once, or `null` to disable reminders. */
  readonly remindBeforeMs?: number | null;
  /** Optional webhook mirrored for approval lifecycle events. */
  readonly notify?: SnapshotApprovalNotifyOptions | null;
  /** Durable retry and dead-letter policy for the configured webhook. */
  readonly outbox?: SnapshotApprovalOutboxOptions | null;
  /** Require signed callback headers on approve and reject requests. */
  readonly callback?: SnapshotApprovalCallbackOptions | null;
  /** Clock returning epoch milliseconds, injectable for deterministic tests. */
  readonly now?: () => number;
}

/** Validated approval options with defaults resolved. */
export interface ResolvedSnapshotApprovalsOptions {
  readonly operations: ReadonlySet<SnapshotApprovalOperation>;
  readonly ttlMs: number | null;
  readonly approvers: ReadonlySet<string> | null;
  readonly forbidSelfApproval: boolean;
  readonly requiredApprovals: number;
  readonly remindBeforeMs: number | null;
  readonly notify: ResolvedSnapshotApprovalNotifyOptions | null;
  readonly outbox: ResolvedSnapshotApprovalOutboxOptions | null;
  readonly callback: ResolvedSnapshotApprovalCallbackOptions | null;
  readonly nowMs: () => number;
}

/** Options accepted by `SnapshotApprovalCatalog`. */
export interface SnapshotApprovalCatalogOptions {
  /** Path of the ledger file; omitted keeps the catalog in memory. */
  readonly file?: string | null;
  /** Clock used for creation, expiry projection and decisions. */
  readonly nowMs?: () => number;
  /** Distinct approvals required before an approval can settle. */
  readonly requiredApprovals?: number;
  /** Lead time before expiry at which a pending approval is reminded once. */
  readonly reminderLeadMs?: number | null;
}

/** Validated `POST /snapshots/approvals/:id/{approve,reject}` request body. */
export interface SnapshotApprovalDecisionBody {
  readonly reason: string | null;
}

/** Input for opening one pending approval record. */
export interface SnapshotApprovalCreateInput {
  readonly tenant: string;
  readonly operation: SnapshotApprovalOperation;
  readonly snapshotId: string | null;
  readonly targetLsn: number | null;
  readonly requestedBy: string;
  readonly ttlMs: number | null;
}

/** Terminal settlement of an approval decision. */
export type SnapshotApprovalSettlement =
  | { readonly decision: 'approve'; readonly result: SnapshotApprovalOutcome }
  | { readonly decision: 'approve'; readonly failure: SnapshotApprovalFailure }
  | { readonly decision: 'reject' };

/** Input for settling a pending approval record. */
export interface SnapshotApprovalDecideInput {
  readonly tenant: string;
  readonly approvalId: string;
  readonly actor: string;
  readonly reason: string | null;
  readonly settlement: SnapshotApprovalSettlement;
}

/** Input for recording one partial approver vote below the quorum. */
export interface SnapshotApprovalVoteInput {
  readonly tenant: string;
  readonly approvalId: string;
  readonly actor: string;
  readonly reason: string | null;
}

/** Filter accepted by `SnapshotApprovalCatalog.list`. */
export interface SnapshotApprovalListQuery {
  readonly state?: SnapshotApprovalState | 'all';
  readonly limit?: number;
}

/** Filter and cursor accepted by `SnapshotApprovalCatalog.page`. */
export interface SnapshotApprovalPageQuery extends SnapshotApprovalListQuery {
  readonly operation?: SnapshotApprovalOperation;
  readonly q?: string;
  readonly before?: string;
}

/** One page of approvals in identifier order plus the cursor for older records. */
export interface SnapshotApprovalPage {
  readonly approvals: readonly SnapshotApprovalRecord[];
  readonly nextBefore: string | null;
}

/** Pending approvals transitioned by one tenant-scoped sweep. */
export interface SnapshotApprovalSweepResult {
  readonly expired: readonly SnapshotApprovalRecord[];
  readonly reminders: readonly SnapshotApprovalRecord[];
}

interface ParsedApprovalState {
  readonly nextSequence: number;
  readonly approvals: readonly SnapshotApprovalRecord[];
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function stateCorrupt(detail: string): never {
  throw new NovaError('E_SNAPSHOT_APPROVAL_STORE_CORRUPT', detail);
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function rejectUnknownFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
  fail: (detail: string) => never,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(`${what}.${key} is not a supported field`);
  }
}

function requireAllFields(
  record: Record<string, unknown>,
  required: readonly string[],
  what: string,
  fail: (detail: string) => never,
): void {
  for (const key of required) {
    if (!(key in record)) fail(`${what}.${key} is required`);
  }
}

function parseFailure(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): SnapshotApprovalFailure {
  if (!isPlainObject(raw)) fail(`${path} must be an object`);
  rejectUnknownFields(raw, FAILURE_KEYS, path, fail);
  requireAllFields(raw, FAILURE_KEYS, path, fail);
  const code = raw['code'];
  if (!isBoundedString(code, MAX_CODE_LENGTH)) {
    fail(`${path}.code must be a non-empty string`);
  }
  const message = raw['message'];
  if (!isBoundedString(message, MAX_MESSAGE_LENGTH)) {
    fail(`${path}.message must be a non-empty string`);
  }
  return Object.freeze({ code, message });
}

function parseRecycleFailures(
  raw: unknown,
  path: string,
  fail: (detail: string) => never,
): readonly SnapshotRecycleFailure[] {
  if (!Array.isArray(raw)) fail(`${path} must be an array`);
  const parsed: SnapshotRecycleFailure[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    const entryPath = `${path}[${index}]`;
    if (!isPlainObject(entry)) fail(`${entryPath} must be an object`);
    rejectUnknownFields(entry, RECYCLE_FAILURE_KEYS, entryPath, fail);
    requireAllFields(entry, RECYCLE_FAILURE_KEYS, entryPath, fail);
    const snapshotId = entry['snapshotId'];
    if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) {
      fail(`${entryPath}.snapshotId must be a snapshot identifier`);
    }
    const code = entry['code'];
    if (!isBoundedString(code, MAX_CODE_LENGTH)) {
      fail(`${entryPath}.code must be a non-empty string`);
    }
    const message = entry['message'];
    if (!isBoundedString(message, MAX_MESSAGE_LENGTH)) {
      fail(`${entryPath}.message must be a non-empty string`);
    }
    parsed.push(Object.freeze({ snapshotId, code, message }));
  }
  return Object.freeze(parsed);
}

function parseOutcome(
  raw: unknown,
  operation: SnapshotApprovalOperation,
  path: string,
  fail: (detail: string) => never,
): SnapshotApprovalOutcome {
  if (!isPlainObject(raw)) fail(`${path} must be an object`);
  if (operation === 'restore') {
    rejectUnknownFields(raw, RESTORE_OUTCOME_KEYS, path, fail);
    requireAllFields(raw, RESTORE_OUTCOME_KEYS, path, fail);
    const applied = raw['applied'];
    if (!isNonNegativeSafeInteger(applied)) fail(`${path}.applied must be a non-negative integer`);
    if (raw['restoredTier'] !== 'hot') fail(`${path}.restoredTier must be hot`);
    const targetLsn = raw['targetLsn'];
    if (!isNonNegativeSafeInteger(targetLsn)) {
      fail(`${path}.targetLsn must be a non-negative integer`);
    }
    const replayedRecords = raw['replayedRecords'];
    if (!isNonNegativeSafeInteger(replayedRecords)) {
      fail(`${path}.replayedRecords must be a non-negative integer`);
    }
    return Object.freeze({ applied, restoredTier: 'hot', targetLsn, replayedRecords });
  }
  if (operation === 'delete') {
    rejectUnknownFields(raw, DELETE_OUTCOME_KEYS, path, fail);
    requireAllFields(raw, DELETE_OUTCOME_KEYS, path, fail);
    const applied = raw['applied'];
    if (!isNonNegativeSafeInteger(applied)) fail(`${path}.applied must be a non-negative integer`);
    if (raw['physicalRecycle'] !== false) fail(`${path}.physicalRecycle must be false`);
    return Object.freeze({ applied, physicalRecycle: false });
  }
  rejectUnknownFields(raw, RECYCLE_OUTCOME_KEYS, path, fail);
  requireAllFields(raw, RECYCLE_OUTCOME_KEYS, path, fail);
  const recycledRaw = raw['recycled'];
  if (!Array.isArray(recycledRaw)) fail(`${path}.recycled must be an array`);
  const recycled: string[] = [];
  for (let index = 0; index < recycledRaw.length; index += 1) {
    const entry = recycledRaw[index];
    if (typeof entry !== 'string' || !SNAPSHOT_ID_PATTERN.test(entry)) {
      fail(`${path}.recycled[${index}] must be a snapshot identifier`);
    }
    recycled.push(entry);
  }
  const failed = parseRecycleFailures(raw['failed'], `${path}.failed`, fail);
  return Object.freeze({
    recycled: Object.freeze(recycled),
    failed,
  });
}

function matchesOperationShape(
  operation: SnapshotApprovalOperation,
  snapshotId: unknown,
  targetLsn: unknown,
): boolean {
  if (operation === 'recycle') return snapshotId === null && targetLsn === null;
  if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) return false;
  if (operation === 'delete') return targetLsn === null;
  return targetLsn === null || isNonNegativeSafeInteger(targetLsn);
}

function parsePersistedVote(
  raw: unknown,
  path: string,
  createdAt: string,
  fail: (detail: string) => never,
): SnapshotApprovalVote {
  if (!isPlainObject(raw)) fail(`${path} must be an object`);
  rejectUnknownFields(raw, VOTE_KEYS, path, fail);
  requireAllFields(raw, VOTE_KEYS, path, fail);
  const principal = raw['principal'];
  if (!isBoundedString(principal, MAX_ACTOR_LENGTH)) {
    fail(`${path}.principal must be a non-empty string`);
  }
  const reason = raw['reason'];
  if (reason !== null && !isBoundedString(reason, SNAPSHOT_APPROVAL_REASON_MAX_LENGTH)) {
    fail(`${path}.reason must be a non-empty bounded string or null`);
  }
  const decidedAt = raw['decidedAt'];
  if (!isIsoTimestamp(decidedAt) || Date.parse(decidedAt) < Date.parse(createdAt)) {
    fail(`${path}.decidedAt must be an ISO timestamp at or after createdAt`);
  }
  return Object.freeze({ principal, reason, decidedAt });
}

function parsePersistedVotes(
  raw: unknown,
  path: string,
  createdAt: string,
  requiredApprovals: number,
  fail: (detail: string) => never,
): readonly SnapshotApprovalVote[] {
  if (!Array.isArray(raw)) fail(`${path} must be an array`);
  if (raw.length > requiredApprovals) fail(`${path} must not exceed the required quorum`);
  const votes: SnapshotApprovalVote[] = [];
  const principals = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const vote = parsePersistedVote(raw[index], `${path}[${index}]`, createdAt, fail);
    if (principals.has(vote.principal)) {
      fail(`${path} contains a duplicate vote from ${vote.principal}`);
    }
    principals.add(vote.principal);
    votes.push(vote);
  }
  return Object.freeze(votes);
}

function parsePersistedRecord(
  raw: unknown,
  position: number,
  nextSequence: number,
  schema: number,
): SnapshotApprovalRecord {
  const path = `approvals[${position}]`;
  if (!isPlainObject(raw)) stateCorrupt(`${path} must be an object`);
  const recordKeys =
    schema === 1 ? LEGACY_RECORD_KEYS : schema === 2 ? RECORD_KEYS_V2 : RECORD_KEYS;
  rejectUnknownFields(raw, recordKeys, path, stateCorrupt);
  requireAllFields(raw, recordKeys, path, stateCorrupt);
  const approvalId = raw['approvalId'];
  if (
    typeof approvalId !== 'string' ||
    !SNAPSHOT_APPROVAL_ID_PATTERN.test(approvalId) ||
    Number(approvalId.slice(1)) >= nextSequence
  ) {
    stateCorrupt(`${path}.approvalId is not a valid approval identifier`);
  }
  const tenant = raw['tenant'];
  if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
    stateCorrupt(`${path}.tenant must be a non-empty string`);
  }
  const operation = raw['operation'];
  if (
    typeof operation !== 'string' ||
    !(SNAPSHOT_APPROVAL_OPERATIONS as readonly string[]).includes(operation)
  ) {
    stateCorrupt(`${path}.operation is not a supported operation`);
  }
  const snapshotId = raw['snapshotId'];
  const targetLsn = raw['targetLsn'];
  if (!matchesOperationShape(operation as SnapshotApprovalOperation, snapshotId, targetLsn)) {
    stateCorrupt(`${path} identifiers do not match operation ${operation}`);
  }
  const requestDigest = raw['requestDigest'];
  if (typeof requestDigest !== 'string' || !DIGEST_PATTERN.test(requestDigest)) {
    stateCorrupt(`${path}.requestDigest must be a SHA-256 hex digest`);
  }
  const requestedBy = raw['requestedBy'];
  if (!isBoundedString(requestedBy, MAX_ACTOR_LENGTH)) {
    stateCorrupt(`${path}.requestedBy must be a non-empty string`);
  }
  const state = raw['state'];
  const persistedStates =
    schema >= 3 ? SNAPSHOT_APPROVAL_PERSISTED_STATES : LEGACY_PERSISTED_STATES;
  if (
    typeof state !== 'string' ||
    !(persistedStates as readonly string[]).includes(state)
  ) {
    stateCorrupt(`${path}.state is not a supported state`);
  }
  const createdAt = raw['createdAt'];
  if (!isIsoTimestamp(createdAt)) stateCorrupt(`${path}.createdAt must be an ISO timestamp`);
  const expiresAt = raw['expiresAt'];
  if (expiresAt !== null) {
    if (!isIsoTimestamp(expiresAt) || Date.parse(expiresAt) <= Date.parse(createdAt)) {
      stateCorrupt(`${path}.expiresAt must be an ISO timestamp after createdAt`);
    }
  }
  const decidedAt = raw['decidedAt'];
  if (decidedAt !== null) {
    if (!isIsoTimestamp(decidedAt) || Date.parse(decidedAt) < Date.parse(createdAt)) {
      stateCorrupt(`${path}.decidedAt must be an ISO timestamp at or after createdAt`);
    }
  }
  const decidedBy = raw['decidedBy'];
  if (decidedBy !== null && !isBoundedString(decidedBy, MAX_ACTOR_LENGTH)) {
    stateCorrupt(`${path}.decidedBy must be a non-empty string or null`);
  }
  const reason = raw['reason'];
  if (reason !== null && !isBoundedString(reason, SNAPSHOT_APPROVAL_REASON_MAX_LENGTH)) {
    stateCorrupt(`${path}.reason must be a non-empty bounded string or null`);
  }
  const error = raw['error'] === null ? null : parseFailure(raw['error'], `${path}.error`, stateCorrupt);
  const result =
    raw['result'] === null
      ? null
      : parseOutcome(raw['result'], operation as SnapshotApprovalOperation, `${path}.result`, stateCorrupt);
  if (state === 'pending') {
    if (decidedAt !== null || decidedBy !== null || reason !== null || error !== null || result !== null) {
      stateCorrupt(`${path} pending approval must not carry a decision`);
    }
  } else if (state === 'completed') {
    if (decidedAt === null || decidedBy === null) {
      stateCorrupt(`${path} completed approval requires a decider`);
    }
    if (result === null || error !== null) {
      stateCorrupt(`${path} completed approval requires a result and no error`);
    }
  } else if (state === 'failed') {
    if (decidedAt === null || decidedBy === null) {
      stateCorrupt(`${path} failed approval requires a decider`);
    }
    if (error === null || result !== null) {
      stateCorrupt(`${path} failed approval requires an error and no result`);
    }
  } else if (state === 'rejected') {
    if (decidedAt === null || decidedBy === null) {
      stateCorrupt(`${path} rejected approval requires a decider`);
    }
    if (error !== null || result !== null) {
      stateCorrupt(`${path} rejected approval must not carry a result`);
    }
  } else {
    if (expiresAt === null) {
      stateCorrupt(`${path} expired approval requires expiresAt`);
    }
    if (decidedAt !== null || decidedBy !== null || reason !== null) {
      stateCorrupt(`${path} expired approval must not carry a decision`);
    }
    if (error !== null || result !== null) {
      stateCorrupt(`${path} expired approval must not carry a result`);
    }
  }
  let requiredApprovals = DEFAULT_SNAPSHOT_APPROVAL_QUORUM;
  let votes: readonly SnapshotApprovalVote[] = [];
  if (schema >= 2) {
    const rawRequired = raw['requiredApprovals'];
    if (!isIntegerInRange(rawRequired, 1, MAX_SNAPSHOT_APPROVAL_QUORUM)) {
      stateCorrupt(
        `${path}.requiredApprovals must be an integer in [1, ${MAX_SNAPSHOT_APPROVAL_QUORUM}]`,
      );
    }
    requiredApprovals = rawRequired;
    votes = parsePersistedVotes(
      raw['votes'],
      `${path}.votes`,
      createdAt,
      requiredApprovals,
      stateCorrupt,
    );
  } else if (state === 'completed' || state === 'failed') {
    votes = Object.freeze([
      Object.freeze({ principal: decidedBy!, reason, decidedAt: decidedAt! }),
    ]);
  }
  let remindedAt: string | null = null;
  if (schema >= 3) {
    const rawReminded = raw['remindedAt'];
    if (rawReminded !== null) {
      if (!isIsoTimestamp(rawReminded)) {
        stateCorrupt(`${path}.remindedAt must be an ISO timestamp or null`);
      }
      if (Date.parse(rawReminded) < Date.parse(createdAt)) {
        stateCorrupt(`${path}.remindedAt must be at or after createdAt`);
      }
      if (expiresAt === null) stateCorrupt(`${path}.remindedAt requires expiresAt`);
      if (Date.parse(rawReminded) > Date.parse(expiresAt)) {
        stateCorrupt(`${path}.remindedAt must not exceed expiresAt`);
      }
      remindedAt = rawReminded;
    }
  }
  if (state === 'pending' || state === 'expired') {
    if (votes.length >= requiredApprovals) {
      stateCorrupt(`${path} ${state} approval must be below its quorum`);
    }
  }
  if ((state === 'completed' || state === 'failed') && votes.length !== requiredApprovals) {
    stateCorrupt(`${path} ${state} approval requires a full quorum of votes`);
  }
  return Object.freeze({
    approvalId,
    tenant,
    operation: operation as SnapshotApprovalOperation,
    snapshotId: snapshotId as string | null,
    targetLsn: targetLsn as number | null,
    requestDigest,
    requestedBy,
    state: state as SnapshotApprovalState,
    createdAt,
    expiresAt,
    decidedAt,
    decidedBy,
    reason,
    error,
    result,
    requiredApprovals,
    votes,
    remindedAt,
  });
}

function parseApprovalStateDocument(raw: unknown): ParsedApprovalState {
  if (!isPlainObject(raw)) stateCorrupt('approval state must be an object');
  rejectUnknownFields(raw, STATE_KEYS, 'approval state', stateCorrupt);
  const schema = raw['schema'];
  if (
    typeof schema !== 'number' ||
    !(SNAPSHOT_APPROVALS_READABLE_SCHEMAS as readonly number[]).includes(schema)
  ) {
    stateCorrupt('approval state schema is not supported');
  }
  const nextSequence = raw['nextSequence'];
  if (
    typeof nextSequence !== 'number' ||
    !Number.isSafeInteger(nextSequence) ||
    nextSequence < 1
  ) {
    stateCorrupt('approval state nextSequence must be a positive safe integer');
  }
  const approvals = raw['approvals'];
  if (!Array.isArray(approvals)) stateCorrupt('approval state approvals must be an array');
  if (approvals.length > MAX_SNAPSHOT_APPROVALS) {
    stateCorrupt('approval state exceeds the approval limit');
  }
  const parsed: SnapshotApprovalRecord[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < approvals.length; index += 1) {
    const approval = parsePersistedRecord(approvals[index], index, nextSequence, schema);
    if (identities.has(approval.approvalId)) {
      stateCorrupt(`approval state contains duplicate ${approval.approvalId}`);
    }
    identities.add(approval.approvalId);
    parsed.push(approval);
  }
  return { nextSequence, approvals: Object.freeze(parsed) };
}

/** Validate the closed approve or reject request body. */
export function parseSnapshotApprovalDecideBody(body: unknown): SnapshotApprovalDecisionBody {
  if (body === undefined) return Object.freeze({ reason: null });
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  rejectUnknownFields(body, SNAPSHOT_APPROVAL_DECIDE_BODY_KEYS, 'body', invalid);
  const reason = body['reason'];
  if (reason === undefined || reason === null) return Object.freeze({ reason: null });
  if (!isBoundedString(reason, SNAPSHOT_APPROVAL_REASON_MAX_LENGTH)) {
    invalid('body.reason must be a non-empty string or null');
  }
  return Object.freeze({ reason });
}

function parseNotifyUrl(raw: unknown, path: string): string {
  let protocol = '';
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      protocol = new URL(raw).protocol;
    } catch {
      protocol = '';
    }
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new ConfigError(path, 'must be an http or https URL');
  }
  return raw as string;
}

function parseNotifySecret(raw: unknown, path: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (!isBoundedString(raw, SNAPSHOT_APPROVAL_NOTIFY_SECRET_MAX_LENGTH)) {
    throw new ConfigError(path, 'must be null or a non-empty bounded string');
  }
  return raw;
}

function parseNotifyTimeoutMs(raw: unknown, path: string, fallback: number): number {
  if (raw === undefined) return fallback;
  if (
    !isIntegerInRange(
      raw,
      MIN_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
      MAX_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
    )
  ) {
    throw new ConfigError(
      path,
      `must be an integer in [${MIN_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS}, ${MAX_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS}]`,
    );
  }
  return raw;
}

function parseNotifyEndpointEvents(raw: unknown, path: string): readonly SnapshotApprovalNotifyEvent[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigError(path, 'must be a non-empty array of approval events');
  }
  const events: SnapshotApprovalNotifyEvent[] = [];
  for (const entry of raw) {
    if (
      typeof entry !== 'string' ||
      !(SNAPSHOT_APPROVAL_NOTIFY_EVENTS as readonly string[]).includes(entry)
    ) {
      throw new ConfigError(path, 'entries must be supported approval events');
    }
    if (events.includes(entry as SnapshotApprovalNotifyEvent)) {
      throw new ConfigError(path, 'entries must not repeat an approval event');
    }
    events.push(entry as SnapshotApprovalNotifyEvent);
  }
  return Object.freeze(events);
}

function parseNotifyMaxConcurrent(raw: unknown, path: string): number {
  if (raw === undefined) return DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT;
  if (
    !isIntegerInRange(
      raw,
      MIN_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
      MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
    )
  ) {
    throw new ConfigError(
      path,
      `must be an integer in [${MIN_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT}, ${MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT}]`,
    );
  }
  return raw;
}

function parseNotifyEndpoint(
  raw: unknown,
  defaultTimeoutMs: number,
  defaultMaxConcurrent: number,
  seen: Set<string>,
): ResolvedSnapshotApprovalNotifyEndpoint {
  const path = 'snapshotApprovals.notify.endpoints';
  if (!isPlainObject(raw)) throw new ConfigError(path, 'entries must be objects');
  for (const key of Object.keys(raw)) {
    if (!NOTIFY_ENDPOINT_KEYS.includes(key)) {
      throw new ConfigError(path, `option ${key} is not supported`);
    }
  }
  const id = raw['id'];
  if (typeof id !== 'string' || !SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID_PATTERN.test(id)) {
    throw new ConfigError(path, 'endpoint id must be a lowercase slug starting with a letter');
  }
  if (seen.has(id)) throw new ConfigError(path, `endpoint id ${id} is duplicated`);
  seen.add(id);
  const url = parseNotifyUrl(raw['url'], `${path}.url`);
  const secret = parseNotifySecret(raw['secret'], `${path}.secret`);
  const timeoutMs = parseNotifyTimeoutMs(raw['timeoutMs'], `${path}.timeoutMs`, defaultTimeoutMs);
  const rawMaxConcurrent = raw['maxConcurrent'];
  const maxConcurrent =
    rawMaxConcurrent === undefined
      ? defaultMaxConcurrent
      : parseNotifyMaxConcurrent(rawMaxConcurrent, `${path}.maxConcurrent`);
  const rawEvents = raw['events'];
  const events =
    rawEvents === undefined
      ? SNAPSHOT_APPROVAL_NOTIFY_EVENTS
      : parseNotifyEndpointEvents(rawEvents, `${path}.events`);
  return Object.freeze({ id, url, secret, timeoutMs, maxConcurrent, events });
}

function parseSnapshotApprovalNotifyOptions(
  raw: unknown,
): ResolvedSnapshotApprovalNotifyOptions | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) throw new ConfigError('snapshotApprovals.notify', 'must be an object');
  for (const key of Object.keys(raw)) {
    if (!NOTIFY_KEYS.includes(key)) {
      throw new ConfigError('snapshotApprovals.notify', `option ${key} is not supported`);
    }
  }
  const timeoutMs = parseNotifyTimeoutMs(
    raw['timeoutMs'],
    'snapshotApprovals.notify.timeoutMs',
    DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
  );
  const maxConcurrent = parseNotifyMaxConcurrent(
    raw['maxConcurrent'],
    'snapshotApprovals.notify.maxConcurrent',
  );
  let maxAttempts = DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS;
  const rawAttempts = raw['maxAttempts'];
  if (rawAttempts !== undefined) {
    if (!isIntegerInRange(rawAttempts, 1, MAX_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS)) {
      throw new ConfigError(
        'snapshotApprovals.notify.maxAttempts',
        `must be an integer in [1, ${MAX_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS}]`,
      );
    }
    maxAttempts = rawAttempts;
  }
  const rawEndpoints = raw['endpoints'];
  if (rawEndpoints !== undefined) {
    if (raw['url'] !== undefined) {
      throw new ConfigError(
        'snapshotApprovals.notify.endpoints',
        'must not be combined with snapshotApprovals.notify.url',
      );
    }
    if (raw['secret'] !== undefined) {
      throw new ConfigError(
        'snapshotApprovals.notify.endpoints',
        'must not be combined with snapshotApprovals.notify.secret',
      );
    }
    if (
      !Array.isArray(rawEndpoints) ||
      rawEndpoints.length === 0 ||
      rawEndpoints.length > MAX_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINTS
    ) {
      throw new ConfigError(
        'snapshotApprovals.notify.endpoints',
        `must be an array of 1 to ${MAX_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINTS} endpoints`,
      );
    }
    const seen = new Set<string>();
    const endpoints = rawEndpoints.map((entry) =>
      parseNotifyEndpoint(entry, timeoutMs, maxConcurrent, seen),
    );
    const first = endpoints[0]!;
    return Object.freeze({
      url: first.url,
      secret: first.secret,
      timeoutMs: first.timeoutMs,
      maxConcurrent: first.maxConcurrent,
      maxAttempts,
      endpoints: Object.freeze(endpoints),
    });
  }
  const url = parseNotifyUrl(raw['url'], 'snapshotApprovals.notify.url');
  const secret = parseNotifySecret(raw['secret'], 'snapshotApprovals.notify.secret');
  const endpoint: ResolvedSnapshotApprovalNotifyEndpoint = Object.freeze({
    id: DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID,
    url,
    secret,
    timeoutMs,
    maxConcurrent,
    events: SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
  });
  return Object.freeze({
    url,
    secret,
    timeoutMs,
    maxConcurrent,
    maxAttempts,
    endpoints: Object.freeze([endpoint]),
  });
}

/** Validate the durable outbox policy; requires a configured webhook. */
function parseSnapshotApprovalOutboxOptions(
  raw: unknown,
  notify: ResolvedSnapshotApprovalNotifyOptions | null,
): ResolvedSnapshotApprovalOutboxOptions | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) throw new ConfigError('snapshotApprovals.outbox', 'must be an object');
  for (const key of Object.keys(raw)) {
    if (!OUTBOX_KEYS.includes(key)) {
      throw new ConfigError('snapshotApprovals.outbox', `option ${key} is not supported`);
    }
  }
  if (notify === null) {
    throw new ConfigError(
      'snapshotApprovals.outbox',
      'requires snapshotApprovals.notify',
    );
  }
  let maxAttempts = DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS;
  const rawAttempts = raw['maxAttempts'];
  if (rawAttempts !== undefined) {
    if (
      !isIntegerInRange(
        rawAttempts,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.outbox.maxAttempts',
        `must be an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS}]`,
      );
    }
    maxAttempts = rawAttempts;
  }
  let retryBaseMs = DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS;
  const rawBase = raw['retryBaseMs'];
  if (rawBase !== undefined) {
    if (
      !isIntegerInRange(
        rawBase,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.outbox.retryBaseMs',
        `must be an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS}]`,
      );
    }
    retryBaseMs = rawBase;
  }
  let retryMaxDelayMs = DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_RETRY_MAX_DELAY_MS;
  const rawMaxDelay = raw['retryMaxDelayMs'];
  if (rawMaxDelay !== undefined) {
    if (
      !isIntegerInRange(
        rawMaxDelay,
        retryBaseMs,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_MAX_DELAY_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.outbox.retryMaxDelayMs',
        `must be an integer in [${retryBaseMs}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_MAX_DELAY_MS}]`,
      );
    }
    retryMaxDelayMs = rawMaxDelay;
  }
  let autoFlushMs: number | null = null;
  const rawAutoFlush = raw['autoFlushMs'];
  if (rawAutoFlush !== undefined && rawAutoFlush !== null) {
    if (
      !isIntegerInRange(
        rawAutoFlush,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.outbox.autoFlushMs',
        `must be null or an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS}]`,
      );
    }
    autoFlushMs = rawAutoFlush;
  }
  let retryJitterPercent = DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT;
  const rawJitter = raw['retryJitterPercent'];
  if (rawJitter !== undefined) {
    if (
      !isIntegerInRange(
        rawJitter,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.outbox.retryJitterPercent',
        `must be an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT}]`,
      );
    }
    retryJitterPercent = rawJitter;
  }
  let breakerFailureThreshold = DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD;
  const rawThreshold = raw['breakerFailureThreshold'];
  if (rawThreshold !== undefined) {
    if (
      !isIntegerInRange(
        rawThreshold,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.outbox.breakerFailureThreshold',
        `must be an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD}]`,
      );
    }
    breakerFailureThreshold = rawThreshold;
  }
  let breakerCooldownMs = DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS;
  const rawCooldown = raw['breakerCooldownMs'];
  if (rawCooldown !== undefined) {
    if (
      !isIntegerInRange(
        rawCooldown,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.outbox.breakerCooldownMs',
        `must be an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS}]`,
      );
    }
    breakerCooldownMs = rawCooldown;
  }
  let claimLeaseMs = DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS;
  const rawLease = raw['claimLeaseMs'];
  if (rawLease !== undefined) {
    if (
      !isIntegerInRange(
        rawLease,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.outbox.claimLeaseMs',
        `must be an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS}]`,
      );
    }
    claimLeaseMs = rawLease;
  }
  let deliveryTtlMs: number | null = null;
  const rawTtl = raw['deliveryTtlMs'];
  if (rawTtl !== undefined && rawTtl !== null) {
    if (
      !isIntegerInRange(
        rawTtl,
        MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
        MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.outbox.deliveryTtlMs',
        `must be null or an integer in [${MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS}, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS}]`,
      );
    }
    deliveryTtlMs = rawTtl;
  }
  const eventPriorities: Record<SnapshotApprovalNotifyEvent, SnapshotApprovalOutboxPriority> = {
    ...DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  };
  const rawPriorities = raw['eventPriorities'];
  if (rawPriorities !== undefined) {
    if (!isPlainObject(rawPriorities)) {
      throw new ConfigError('snapshotApprovals.outbox.eventPriorities', 'must be an object');
    }
    for (const [event, priority] of Object.entries(rawPriorities)) {
      if (!(SNAPSHOT_APPROVAL_NOTIFY_EVENTS as readonly string[]).includes(event)) {
        throw new ConfigError(
          'snapshotApprovals.outbox.eventPriorities',
          `event ${event} is not supported`,
        );
      }
      if (
        typeof priority !== 'string' ||
        !(SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES as readonly string[]).includes(priority)
      ) {
        throw new ConfigError(
          `snapshotApprovals.outbox.eventPriorities.${event}`,
          `must be one of ${SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES.join(', ')}`,
        );
      }
      eventPriorities[event as SnapshotApprovalNotifyEvent] =
        priority as SnapshotApprovalOutboxPriority;
    }
  }
  return Object.freeze({
    maxAttempts,
    retryBaseMs,
    retryMaxDelayMs,
    autoFlushMs,
    retryJitterPercent,
    breakerFailureThreshold,
    breakerCooldownMs,
    claimLeaseMs,
    deliveryTtlMs,
    eventPriorities: Object.freeze(eventPriorities),
  });
}

/** Validate server approval options and resolve defaults. */
export function parseSnapshotApprovalsOptions(value: unknown): ResolvedSnapshotApprovalsOptions {
  if (value === undefined) {
    return Object.freeze({
      operations: new Set<SnapshotApprovalOperation>(),
      ttlMs: DEFAULT_SNAPSHOT_APPROVAL_TTL_MS,
      approvers: null,
      forbidSelfApproval: false,
      requiredApprovals: DEFAULT_SNAPSHOT_APPROVAL_QUORUM,
      remindBeforeMs: null,
      notify: null,
      outbox: null,
      callback: null,
      nowMs: () => Date.now(),
    });
  }
  if (!isPlainObject(value)) throw new ConfigError('snapshotApprovals', 'must be an object');
  const allowed = [
    'operations',
    'ttlMs',
    'approvers',
    'forbidSelfApproval',
    'requiredApprovals',
    'remindBeforeMs',
    'notify',
    'outbox',
    'callback',
    'now',
  ];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new ConfigError('snapshotApprovals', `option ${key} is not supported`);
    }
  }
  const operations = new Set<SnapshotApprovalOperation>();
  const rawOperations = value['operations'];
  if (rawOperations !== undefined) {
    if (!Array.isArray(rawOperations)) {
      throw new ConfigError('snapshotApprovals.operations', 'must be an array');
    }
    for (const entry of rawOperations) {
      if (
        typeof entry !== 'string' ||
        !(SNAPSHOT_APPROVAL_OPERATIONS as readonly string[]).includes(entry)
      ) {
        throw new ConfigError(
          'snapshotApprovals.operations',
          'entries must be restore, delete or recycle',
        );
      }
      operations.add(entry as SnapshotApprovalOperation);
    }
  }
  let ttlMs: number | null = DEFAULT_SNAPSHOT_APPROVAL_TTL_MS;
  const rawTtl = value['ttlMs'];
  if (rawTtl === null) {
    ttlMs = null;
  } else if (rawTtl !== undefined) {
    if (
      !isIntegerInRange(
        rawTtl,
        MIN_SNAPSHOT_APPROVAL_TTL_MS,
        MAX_SNAPSHOT_APPROVAL_TTL_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.ttlMs',
        `must be null or an integer in [${MIN_SNAPSHOT_APPROVAL_TTL_MS}, ${MAX_SNAPSHOT_APPROVAL_TTL_MS}]`,
      );
    }
    ttlMs = rawTtl;
  }
  let approvers: Set<string> | null = null;
  const rawApprovers = value['approvers'];
  if (rawApprovers !== undefined) {
    if (!Array.isArray(rawApprovers) || rawApprovers.length === 0) {
      throw new ConfigError('snapshotApprovals.approvers', 'must be a non-empty array');
    }
    approvers = new Set<string>();
    for (const entry of rawApprovers) {
      if (!isBoundedString(entry, MAX_ACTOR_LENGTH)) {
        throw new ConfigError(
          'snapshotApprovals.approvers',
          'entries must be non-empty strings',
        );
      }
      approvers.add(entry);
    }
  }
  let forbidSelfApproval = false;
  const rawForbid = value['forbidSelfApproval'];
  if (rawForbid !== undefined) {
    if (typeof rawForbid !== 'boolean') {
      throw new ConfigError('snapshotApprovals.forbidSelfApproval', 'must be a boolean');
    }
    forbidSelfApproval = rawForbid;
  }
  let nowMs: () => number = () => Date.now();
  const rawNow = value['now'];
  if (rawNow !== undefined) {
    if (typeof rawNow !== 'function') {
      throw new ConfigError('snapshotApprovals.now', 'must be a function');
    }
    nowMs = rawNow as () => number;
  }
  let requiredApprovals = DEFAULT_SNAPSHOT_APPROVAL_QUORUM;
  const rawRequired = value['requiredApprovals'];
  if (rawRequired !== undefined) {
    if (!isIntegerInRange(rawRequired, 1, MAX_SNAPSHOT_APPROVAL_QUORUM)) {
      throw new ConfigError(
        'snapshotApprovals.requiredApprovals',
        `must be an integer in [1, ${MAX_SNAPSHOT_APPROVAL_QUORUM}]`,
      );
    }
    requiredApprovals = rawRequired;
  }
  if (approvers !== null && requiredApprovals > approvers.size) {
    throw new ConfigError(
      'snapshotApprovals.requiredApprovals',
      'must not exceed the approver allowlist size',
    );
  }
  let remindBeforeMs: number | null = null;
  const rawRemindBefore = value['remindBeforeMs'];
  if (rawRemindBefore !== undefined && rawRemindBefore !== null) {
    if (
      !isIntegerInRange(
        rawRemindBefore,
        MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
        MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.remindBeforeMs',
        `must be null or an integer in [${MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS}, ${MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS}]`,
      );
    }
    if (ttlMs === null) {
      throw new ConfigError(
        'snapshotApprovals.remindBeforeMs',
        'requires a bounded snapshotApprovals.ttlMs',
      );
    }
    if (rawRemindBefore > ttlMs) {
      throw new ConfigError(
        'snapshotApprovals.remindBeforeMs',
        'must not exceed snapshotApprovals.ttlMs',
      );
    }
    remindBeforeMs = rawRemindBefore;
  }
  const notify = parseSnapshotApprovalNotifyOptions(value['notify']);
  const outbox = parseSnapshotApprovalOutboxOptions(value['outbox'], notify);
  const callback = parseSnapshotApprovalCallbackOptions(value['callback']);
  return Object.freeze({
    operations,
    ttlMs,
    approvers,
    forbidSelfApproval,
    requiredApprovals,
    remindBeforeMs,
    notify,
    outbox,
    callback,
    nowMs,
  });
}

function parseSnapshotApprovalCallbackOptions(
  raw: unknown,
): ResolvedSnapshotApprovalCallbackOptions | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    throw new ConfigError('snapshotApprovals.callback', 'must be an object or null');
  }
  for (const key of Object.keys(raw)) {
    if (
      key !== 'secret' &&
      key !== 'keyId' &&
      key !== 'previousKeys' &&
      key !== 'maxSkewMs' &&
      key !== 'nonceTtlMs'
    ) {
      throw new ConfigError('snapshotApprovals.callback', `option ${key} is not supported`);
    }
  }
  const secret = raw['secret'];
  if (
    typeof secret !== 'string' ||
    secret.length < SNAPSHOT_APPROVAL_CALLBACK_SECRET_MIN_LENGTH ||
    secret.length > SNAPSHOT_APPROVAL_CALLBACK_SECRET_MAX_LENGTH
  ) {
    throw new ConfigError(
      'snapshotApprovals.callback.secret',
      `must be a string of ${SNAPSHOT_APPROVAL_CALLBACK_SECRET_MIN_LENGTH}..${SNAPSHOT_APPROVAL_CALLBACK_SECRET_MAX_LENGTH} characters`,
    );
  }
  let keyId: string | null = null;
  const rawKeyId = raw['keyId'];
  if (rawKeyId !== undefined && rawKeyId !== null) {
    if (
      typeof rawKeyId !== 'string' ||
      !SNAPSHOT_APPROVAL_CALLBACK_KEY_ID_PATTERN.test(rawKeyId)
    ) {
      throw new ConfigError(
        'snapshotApprovals.callback.keyId',
        'must match [A-Za-z0-9._-]{1,64}',
      );
    }
    keyId = rawKeyId;
  }
  const previousKeys: SnapshotApprovalCallbackPreviousKey[] = [];
  const rawPrevious = raw['previousKeys'];
  if (rawPrevious !== undefined) {
    if (!Array.isArray(rawPrevious)) {
      throw new ConfigError('snapshotApprovals.callback.previousKeys', 'must be an array');
    }
    if (rawPrevious.length > MAX_SNAPSHOT_APPROVAL_CALLBACK_PREVIOUS_KEYS) {
      throw new ConfigError(
        'snapshotApprovals.callback.previousKeys',
        `must contain at most ${MAX_SNAPSHOT_APPROVAL_CALLBACK_PREVIOUS_KEYS} keys`,
      );
    }
    const seen = new Set<string>();
    for (let index = 0; index < rawPrevious.length; index += 1) {
      const entry: unknown = rawPrevious[index];
      const path = `snapshotApprovals.callback.previousKeys[${index}]`;
      if (!isPlainObject(entry)) {
        throw new ConfigError(path, 'must be an object');
      }
      for (const key of Object.keys(entry)) {
        if (key !== 'keyId' && key !== 'secret') {
          throw new ConfigError(path, `option ${key} is not supported`);
        }
      }
      const entryKeyId = entry['keyId'];
      if (
        typeof entryKeyId !== 'string' ||
        !SNAPSHOT_APPROVAL_CALLBACK_KEY_ID_PATTERN.test(entryKeyId)
      ) {
        throw new ConfigError(`${path}.keyId`, 'must match [A-Za-z0-9._-]{1,64}');
      }
      if (seen.has(entryKeyId) || entryKeyId === keyId) {
        throw new ConfigError(`${path}.keyId`, 'must be unique across callback keys');
      }
      const entrySecret = entry['secret'];
      if (
        typeof entrySecret !== 'string' ||
        entrySecret.length < SNAPSHOT_APPROVAL_CALLBACK_SECRET_MIN_LENGTH ||
        entrySecret.length > SNAPSHOT_APPROVAL_CALLBACK_SECRET_MAX_LENGTH
      ) {
        throw new ConfigError(
          `${path}.secret`,
          `must be a string of ${SNAPSHOT_APPROVAL_CALLBACK_SECRET_MIN_LENGTH}..${SNAPSHOT_APPROVAL_CALLBACK_SECRET_MAX_LENGTH} characters`,
        );
      }
      seen.add(entryKeyId);
      previousKeys.push(Object.freeze({ keyId: entryKeyId, secret: entrySecret }));
    }
  }
  let maxSkewMs = DEFAULT_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS;
  const rawMaxSkew = raw['maxSkewMs'];
  if (rawMaxSkew !== undefined) {
    if (
      !isIntegerInRange(
        rawMaxSkew,
        MIN_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
        MAX_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.callback.maxSkewMs',
        `must be an integer in [${MIN_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS}, ${MAX_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS}]`,
      );
    }
    maxSkewMs = rawMaxSkew;
  }
  let nonceTtlMs: number | null = null;
  const rawNonceTtl = raw['nonceTtlMs'];
  if (rawNonceTtl !== undefined && rawNonceTtl !== null) {
    if (
      !isIntegerInRange(
        rawNonceTtl,
        MIN_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS,
        MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovals.callback.nonceTtlMs',
        `must be null or an integer in [${MIN_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS}, ${MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS}]`,
      );
    }
    nonceTtlMs = rawNonceTtl;
  }
  return Object.freeze({
    secret,
    keyId,
    previousKeys: Object.freeze(previousKeys),
    maxSkewMs,
    nonceTtlMs,
  });
}

/** Resolve the signing secret selected by an optional callback key id. */
function resolveSnapshotApprovalCallbackSecret(
  options: ResolvedSnapshotApprovalCallbackOptions,
  keyId: string | null,
): string {
  if (keyId === null) return options.secret;
  if (!SNAPSHOT_APPROVAL_CALLBACK_KEY_ID_PATTERN.test(keyId)) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      `signed approval callback has a malformed ${SNAPSHOT_APPROVAL_CALLBACK_KEY_ID_HEADER} header`,
    );
  }
  if (options.keyId === keyId) return options.secret;
  const previous = options.previousKeys.find((entry) => entry.keyId === keyId);
  if (previous !== undefined) return previous.secret;
  throw new NovaError(
    'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
    `signed approval callback key id ${keyId} is not recognised`,
    { keyId },
  );
}

/** Build the canonical HMAC-SHA256 signature for a signed approval callback. */
export function signSnapshotApprovalCallback(
  secret: string,
  input: SnapshotApprovalCallbackSignatureInput,
): string {
  const keyId = input.keyId ?? null;
  const nonce = input.nonce ?? null;
  const payload = canonicalJson({
    ...(keyId === null ? {} : { keyId }),
    ...(nonce === null ? {} : { nonce }),
    action: input.action,
    approvalId: input.approvalId,
    principal: input.principal,
    reason: input.reason,
    tenant: input.tenant,
    timestamp: input.timestamp,
  });
  return `sha256=${createHmac('sha256', secret).update(payload, 'utf8').digest('hex')}`;
}

/** Verify timestamp freshness, key selection and signature of a signed inbound approval callback. */
export function verifySnapshotApprovalCallback(
  options: ResolvedSnapshotApprovalCallbackOptions,
  input: SnapshotApprovalCallbackVerificationInput,
): void {
  if (
    input.timestamp === null ||
    !SNAPSHOT_APPROVAL_CALLBACK_TIMESTAMP_PATTERN.test(input.timestamp)
  ) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      `signed approval callback requires a numeric ${SNAPSHOT_APPROVAL_CALLBACK_TIMESTAMP_HEADER} header`,
    );
  }
  const timestamp = input.timestamp;
  const timestampMs = Number(timestamp);
  if (Math.abs(input.nowMs - timestampMs) > options.maxSkewMs) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_CALLBACK_EXPIRED',
      `signed approval callback timestamp is outside the ${options.maxSkewMs} ms window`,
      { timestamp, now: input.nowMs, maxSkewMs: options.maxSkewMs },
    );
  }
  const keyId = input.keyId ?? null;
  const nonce = input.nonce ?? null;
  if (options.nonceTtlMs !== null && nonce === null) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      `signed approval callback requires a ${SNAPSHOT_APPROVAL_CALLBACK_NONCE_HEADER} header when nonce replay protection is enabled`,
    );
  }
  if (nonce !== null && !SNAPSHOT_APPROVAL_CALLBACK_NONCE_PATTERN.test(nonce)) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      `signed approval callback has a malformed ${SNAPSHOT_APPROVAL_CALLBACK_NONCE_HEADER} header`,
    );
  }
  if (
    input.signature === null ||
    !SNAPSHOT_APPROVAL_CALLBACK_SIGNATURE_PATTERN.test(input.signature)
  ) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      `signed approval callback requires a sha256=<hex> ${SNAPSHOT_APPROVAL_CALLBACK_SIGNATURE_HEADER} header`,
    );
  }
  const secret = resolveSnapshotApprovalCallbackSecret(options, keyId);
  const expected = signSnapshotApprovalCallback(secret, {
    action: input.action,
    approvalId: input.approvalId,
    tenant: input.tenant,
    principal: input.principal,
    reason: input.reason,
    timestamp,
    keyId,
    nonce,
  });
  const provided = Buffer.from(input.signature, 'utf8');
  const canonical = Buffer.from(expected, 'utf8');
  if (provided.length !== canonical.length || !timingSafeEqual(provided, canonical)) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      'signed approval callback signature does not match the request',
    );
  }
}

/**
 * Stateful inbound callback guard: verifies signatures against the primary or
 * rotated-out keys and consumes single-use nonces when replay protection is on.
 */
export class SnapshotApprovalCallbackVerifier {
  readonly #options: ResolvedSnapshotApprovalCallbackOptions;
  readonly #nonces = new Map<string, number>();

  constructor(options: ResolvedSnapshotApprovalCallbackOptions) {
    this.#options = options;
  }

  /** Public policy projection served by the callback status route. */
  policy(): SnapshotApprovalCallbackPolicy {
    return Object.freeze({
      enabled: true,
      maxSkewMs: this.#options.maxSkewMs,
      keyId: this.#options.keyId,
      previousKeyIds: Object.freeze(this.#options.previousKeys.map((entry) => entry.keyId)),
      nonceTtlMs: this.#options.nonceTtlMs,
    });
  }

  /** Verify the callback and consume its nonce when replay protection is enabled. */
  verify(input: SnapshotApprovalCallbackVerificationInput): void {
    verifySnapshotApprovalCallback(this.#options, input);
    const ttlMs = this.#options.nonceTtlMs;
    if (ttlMs === null) return;
    const nonce = input.nonce as string;
    for (const [key, expiresAt] of this.#nonces) {
      if (expiresAt <= input.nowMs) this.#nonces.delete(key);
    }
    const keyId = input.keyId ?? null;
    const cacheKey = `${keyId ?? ''}\u0000${nonce}`;
    if (this.#nonces.has(cacheKey)) {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_CALLBACK_REPLAYED',
        `signed approval callback nonce ${nonce} was already used`,
        keyId === null ? { nonce } : { nonce, keyId },
      );
    }
    if (this.#nonces.size >= MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_CACHE) {
      let oldestKey = '';
      let oldestExpiry = Number.POSITIVE_INFINITY;
      for (const [key, expiresAt] of this.#nonces) {
        if (expiresAt < oldestExpiry) {
          oldestExpiry = expiresAt;
          oldestKey = key;
        }
      }
      this.#nonces.delete(oldestKey);
    }
    this.#nonces.set(cacheKey, input.nowMs + ttlMs);
  }
}

export function snapshotApprovalRequestDigest(
  operation: SnapshotApprovalOperation,
  tenant: string,
  snapshotId: string | null,
  targetLsn: number | null,
): string {
  return createHash('sha256')
    .update(canonicalJson({ operation, tenant, snapshotId, targetLsn }), 'utf8')
    .digest('hex');
}

/** Project the derived `expired` state for a pending record past its TTL. */
export function projectSnapshotApproval(
  record: SnapshotApprovalRecord,
  nowMs: number,
): SnapshotApprovalRecord {
  if (record.state !== 'pending' || record.expiresAt === null) return record;
  if (!Number.isFinite(nowMs)) return record;
  if (Date.parse(record.expiresAt) > nowMs) return record;
  return Object.freeze({ ...record, state: 'expired' });
}

/** Enforce the configured approver allowlist and self-approval ban. */
export function assertSnapshotApprovalDecider(
  record: SnapshotApprovalRecord,
  actor: string,
  options: ResolvedSnapshotApprovalsOptions,
): void {
  if (options.approvers !== null && !options.approvers.has(actor)) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_FORBIDDEN',
      `actor ${actor} is not in the approver allowlist`,
      { approvalId: record.approvalId, actor },
    );
  }
  if (options.forbidSelfApproval && record.requestedBy === actor) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_FORBIDDEN',
      `actor ${actor} requested this approval and self-approval is forbidden`,
      { approvalId: record.approvalId, actor },
    );
  }
}

function matchesApprovalSearch(record: SnapshotApprovalRecord, needle: string): boolean {
  const fields: (string | null)[] = [
    record.approvalId,
    record.operation,
    record.snapshotId,
    record.requestedBy,
    record.decidedBy,
    record.reason,
  ];
  for (const vote of record.votes) fields.push(vote.principal, vote.reason);
  return fields.some((field) => field !== null && field.toLowerCase().includes(needle));
}

function assertSnapshotVoteAllowed(record: SnapshotApprovalRecord, actor: string): void {
  if (record.votes.some((vote) => vote.principal === actor)) {
    throw new NovaError(
      'E_SNAPSHOT_APPROVAL_STATE',
      `snapshot approval ${record.approvalId} was already approved by ${actor}`,
      { approvalId: record.approvalId, state: record.state, actor },
    );
  }
}

/**
 * Persistent ledger of snapshot operation approvals. Metadata is written
 * atomically with mode `0600`; malformed state is refused at construction.
 */
export class SnapshotApprovalCatalog {
  readonly #approvals = new Map<string, SnapshotApprovalRecord>();
  readonly #file: string | null;
  readonly #nowMs: () => number;
  readonly #requiredApprovals: number;
  readonly #reminderLeadMs: number | null;
  #nextSequence = 1;

  constructor(options: SnapshotApprovalCatalogOptions = {}) {
    this.#file = options.file ?? null;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    const requiredApprovals = options.requiredApprovals ?? DEFAULT_SNAPSHOT_APPROVAL_QUORUM;
    if (!isIntegerInRange(requiredApprovals, 1, MAX_SNAPSHOT_APPROVAL_QUORUM)) {
      throw new ConfigError(
        'snapshotApprovalCatalog.requiredApprovals',
        `must be an integer in [1, ${MAX_SNAPSHOT_APPROVAL_QUORUM}]`,
      );
    }
    this.#requiredApprovals = requiredApprovals;
    const reminderLeadMs = options.reminderLeadMs ?? null;
    if (
      reminderLeadMs !== null &&
      !isIntegerInRange(
        reminderLeadMs,
        MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
        MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
      )
    ) {
      throw new ConfigError(
        'snapshotApprovalCatalog.reminderLeadMs',
        `must be null or an integer in [${MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS}, ${MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS}]`,
      );
    }
    this.#reminderLeadMs = reminderLeadMs;
    if (this.#file !== null) this.#load(this.#file);
  }

  /** Reserve the next sequential approval identifier. */
  nextApprovalId(): { readonly approvalId: string; readonly sequence: number } {
    const sequence = this.#nextSequence;
    this.#nextSequence = sequence + 1;
    return Object.freeze({ approvalId: `a${sequence}`, sequence });
  }

  /** Open a pending approval record for one destructive operation. */
  create(input: SnapshotApprovalCreateInput): SnapshotApprovalRecord {
    if (!isBoundedString(input.tenant, MAX_TENANT_LENGTH)) {
      invalid('approval tenant must be a non-empty string');
    }
    if (
      !(SNAPSHOT_APPROVAL_OPERATIONS as readonly string[]).includes(input.operation)
    ) {
      invalid(`approval operation ${String(input.operation)} is not supported`);
    }
    if (!matchesOperationShape(input.operation, input.snapshotId, input.targetLsn)) {
      invalid(`approval identifiers do not match operation ${input.operation}`);
    }
    if (!isBoundedString(input.requestedBy, MAX_ACTOR_LENGTH)) {
      invalid('approval requestedBy must be a non-empty string');
    }
    if (
      input.ttlMs !== null &&
      !isIntegerInRange(input.ttlMs, MIN_SNAPSHOT_APPROVAL_TTL_MS, MAX_SNAPSHOT_APPROVAL_TTL_MS)
    ) {
      invalid('approval ttlMs is out of range');
    }
    const nowMs = this.#nowMs();
    if (!Number.isFinite(nowMs)) invalid('approval clock must be a finite millisecond value');
    const evicted = this.#evict(nowMs);
    if (this.#approvals.size >= MAX_SNAPSHOT_APPROVALS) {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_LIMIT',
        'snapshot approval catalog is full of pending requests',
      );
    }
    const { approvalId, sequence } = this.nextApprovalId();
    const createdAt = new Date(nowMs).toISOString();
    const record: SnapshotApprovalRecord = Object.freeze({
      approvalId,
      tenant: input.tenant,
      operation: input.operation,
      snapshotId: input.snapshotId,
      targetLsn: input.targetLsn,
      requestDigest: snapshotApprovalRequestDigest(
        input.operation,
        input.tenant,
        input.snapshotId,
        input.targetLsn,
      ),
      requestedBy: input.requestedBy,
      state: 'pending',
      createdAt,
      expiresAt: input.ttlMs === null ? null : new Date(nowMs + input.ttlMs).toISOString(),
      decidedAt: null,
      decidedBy: null,
      reason: null,
      error: null,
      result: null,
      requiredApprovals: this.#requiredApprovals,
      votes: Object.freeze([]),
      remindedAt: null,
    });
    this.#approvals.set(approvalId, record);
    try {
      this.#persist();
    } catch (error) {
      this.#approvals.delete(approvalId);
      this.#nextSequence = sequence;
      if (evicted !== null) this.#approvals.set(evicted.approvalId, evicted);
      throw error;
    }
    return record;
  }

  /** Approvals of one tenant ordered by identifier sequence. */
  list(
    tenant: string,
    query: SnapshotApprovalListQuery = {},
  ): readonly SnapshotApprovalRecord[] {
    return this.page(tenant, query).approvals;
  }

  /**
   * One page of approvals of one tenant in ascending identifier order,
   * filtered by state, operation and a case-insensitive substring search over
   * the approval identifier, operation, snapshot, requester, decider, reason
   * and the approver votes. `limit` keeps the most recent N matched records,
   * `before` (an approval identifier) only considers older records, and
   * `nextBefore` is the cursor for the next older page or `null` when the
   * returned page reaches the oldest match.
   */
  page(tenant: string, query: SnapshotApprovalPageQuery = {}): SnapshotApprovalPage {
    if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
      invalid('approval tenant must be a non-empty string');
    }
    const state = query.state ?? 'all';
    if (!(SNAPSHOT_APPROVAL_LIST_STATES as readonly string[]).includes(state)) {
      invalid(`approval state filter ${String(state)} is not supported`);
    }
    const operation = query.operation;
    if (
      operation !== undefined &&
      !(SNAPSHOT_APPROVAL_OPERATIONS as readonly string[]).includes(operation)
    ) {
      invalid(`approval operation filter ${String(operation)} is not supported`);
    }
    const limit = query.limit;
    if (limit !== undefined && !isIntegerInRange(limit, 1, MAX_SNAPSHOT_APPROVALS)) {
      invalid(`approval list limit must be an integer in [1, ${MAX_SNAPSHOT_APPROVALS}]`);
    }
    const search = query.q;
    if (
      search !== undefined &&
      !isBoundedString(search, SNAPSHOT_APPROVAL_SEARCH_MAX_LENGTH)
    ) {
      invalid(
        `approval search must be a non-empty string of at most ${SNAPSHOT_APPROVAL_SEARCH_MAX_LENGTH} characters`,
      );
    }
    const needle = search === undefined ? null : search.toLowerCase();
    const before = query.before;
    let beforeSequence: number | null = null;
    if (before !== undefined) {
      if (!SNAPSHOT_APPROVAL_ID_PATTERN.test(before)) {
        invalid('approval before cursor must be an approval identifier');
      }
      beforeSequence = Number(before.slice(1));
    }
    const nowMs = this.#nowMs();
    const records: SnapshotApprovalRecord[] = [];
    for (const record of this.#approvals.values()) {
      if (record.tenant !== tenant) continue;
      if (beforeSequence !== null && Number(record.approvalId.slice(1)) >= beforeSequence) {
        continue;
      }
      if (operation !== undefined && record.operation !== operation) continue;
      const projected = projectSnapshotApproval(record, nowMs);
      if (state !== 'all' && projected.state !== state) continue;
      if (needle !== null && !matchesApprovalSearch(projected, needle)) continue;
      records.push(projected);
    }
    records.sort(
      (left, right) =>
        Number(left.approvalId.slice(1)) - Number(right.approvalId.slice(1)),
    );
    const sliced = limit === undefined ? records : records.slice(Math.max(0, records.length - limit));
    const nextBefore =
      sliced.length > 0 && sliced.length < records.length ? sliced[0]!.approvalId : null;
    return Object.freeze({ approvals: Object.freeze(sliced), nextBefore });
  }

  /**
   * Make expiry durable for one tenant: every pending approval past
   * `expiresAt` becomes `expired`, and pending approvals that entered the
   * configured reminder lead window are stamped with `remindedAt` once. Both
   * transitions share one atomic write; nothing changes and nothing is written
   * when no record transitions.
   */
  sweep(tenant: string): SnapshotApprovalSweepResult {
    if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
      invalid('approval tenant must be a non-empty string');
    }
    const nowMs = this.#nowMs();
    if (!Number.isFinite(nowMs)) invalid('approval clock must be a finite millisecond value');
    const ordered = [...this.#approvals.values()]
      .filter((record) => record.tenant === tenant)
      .sort(
        (left, right) =>
          Number(left.approvalId.slice(1)) - Number(right.approvalId.slice(1)),
      );
    const previous: SnapshotApprovalRecord[] = [];
    const expired: SnapshotApprovalRecord[] = [];
    const reminders: SnapshotApprovalRecord[] = [];
    for (const record of ordered) {
      if (record.state !== 'pending' || record.expiresAt === null) continue;
      const expiresMs = Date.parse(record.expiresAt);
      if (expiresMs <= nowMs) {
        const next: SnapshotApprovalRecord = Object.freeze({ ...record, state: 'expired' });
        previous.push(record);
        expired.push(next);
        this.#approvals.set(record.approvalId, next);
        continue;
      }
      if (
        this.#reminderLeadMs !== null &&
        record.remindedAt === null &&
        expiresMs - nowMs <= this.#reminderLeadMs
      ) {
        const next: SnapshotApprovalRecord = Object.freeze({
          ...record,
          remindedAt: new Date(nowMs).toISOString(),
        });
        previous.push(record);
        reminders.push(next);
        this.#approvals.set(record.approvalId, next);
      }
    }
    if (expired.length === 0 && reminders.length === 0) {
      return Object.freeze({
        expired: Object.freeze([]),
        reminders: Object.freeze([]),
      });
    }
    try {
      this.#persist();
    } catch (thrown) {
      for (const record of previous) this.#approvals.set(record.approvalId, record);
      throw thrown;
    }
    return Object.freeze({
      expired: Object.freeze(expired),
      reminders: Object.freeze(reminders),
    });
  }

  /** One approval visible to `tenant`, or `null`. */
  get(tenant: string, approvalId: string): SnapshotApprovalRecord | null {
    if (!SNAPSHOT_APPROVAL_ID_PATTERN.test(approvalId)) return null;
    const record = this.#approvals.get(approvalId);
    if (record === undefined) return null;
    if (record.tenant !== tenant) return null;
    return projectSnapshotApproval(record, this.#nowMs());
  }

  /**
   * Record one approver vote below the quorum. The vote is persisted before
   * memory changes; callers must use `decide` for the vote that reaches the
   * quorum so the vote and the settlement share one atomic write.
   */
  vote(input: SnapshotApprovalVoteInput): SnapshotApprovalRecord {
    if (!isBoundedString(input.actor, MAX_ACTOR_LENGTH)) {
      invalid('approval actor must be a non-empty string');
    }
    if (
      input.reason !== null &&
      !isBoundedString(input.reason, SNAPSHOT_APPROVAL_REASON_MAX_LENGTH)
    ) {
      invalid('approval reason must be a non-empty bounded string or null');
    }
    const record = this.#requirePending(input.tenant, input.approvalId);
    assertSnapshotVoteAllowed(record, input.actor);
    if (record.votes.length + 1 >= record.requiredApprovals) {
      invalid('approval vote reaches the quorum and must be settled with decide');
    }
    const nowMs = this.#nowMs();
    if (!Number.isFinite(nowMs)) invalid('approval clock must be a finite millisecond value');
    const updated: SnapshotApprovalRecord = Object.freeze({
      ...record,
      votes: Object.freeze([
        ...record.votes,
        Object.freeze({
          principal: input.actor,
          reason: input.reason,
          decidedAt: new Date(nowMs).toISOString(),
        }),
      ]),
    });
    this.#approvals.set(input.approvalId, updated);
    try {
      this.#persist();
    } catch (thrown) {
      this.#approvals.set(input.approvalId, record);
      throw thrown;
    }
    return updated;
  }

  #requirePending(tenant: string, approvalId: string): SnapshotApprovalRecord {
    const record = this.get(tenant, approvalId);
    if (record === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot approval ${approvalId} not found`, {
        approvalId,
      });
    }
    if (record.state !== 'pending') {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_STATE',
        `snapshot approval ${approvalId} is ${record.state}`,
        { approvalId, state: record.state },
      );
    }
    return record;
  }

  /**
   * Settle a pending approval exactly once. A missing or foreign approval
   * answers `E_NOT_FOUND`; an expired, already-decided or off-quorum one
   * answers `E_SNAPSHOT_APPROVAL_STATE` with the projected state in context.
   * An approval settlement records the deciding actor's vote and requires the
   * full quorum of distinct approvers; a rejection settles immediately.
   */
  decide(input: SnapshotApprovalDecideInput): SnapshotApprovalRecord {
    if (!isBoundedString(input.actor, MAX_ACTOR_LENGTH)) {
      invalid('approval actor must be a non-empty string');
    }
    if (
      input.reason !== null &&
      !isBoundedString(input.reason, SNAPSHOT_APPROVAL_REASON_MAX_LENGTH)
    ) {
      invalid('approval reason must be a non-empty bounded string or null');
    }
    const record = this.#requirePending(input.tenant, input.approvalId);
    const nowMs = this.#nowMs();
    if (!Number.isFinite(nowMs)) invalid('approval clock must be a finite millisecond value');
    let state: SnapshotApprovalState;
    let error: SnapshotApprovalFailure | null = null;
    let result: SnapshotApprovalOutcome | null = null;
    let votes = record.votes;
    if (input.settlement.decision === 'reject') {
      state = 'rejected';
    } else {
      assertSnapshotVoteAllowed(record, input.actor);
      if (record.votes.length + 1 < record.requiredApprovals) {
        invalid('approval quorum is not reached');
      }
      votes = Object.freeze([
        ...record.votes,
        Object.freeze({
          principal: input.actor,
          reason: input.reason,
          decidedAt: new Date(nowMs).toISOString(),
        }),
      ]);
      if ('failure' in input.settlement) {
        state = 'failed';
        error = parseFailure(input.settlement.failure, 'failure', invalid);
      } else {
        state = 'completed';
        result = parseOutcome(input.settlement.result, record.operation, 'result', invalid);
      }
    }
    const updated: SnapshotApprovalRecord = Object.freeze({
      ...record,
      state,
      decidedAt: new Date(nowMs).toISOString(),
      decidedBy: input.actor,
      reason: input.reason,
      error,
      result,
      votes,
    });
    const previous = this.#approvals.get(input.approvalId)!;
    this.#approvals.set(input.approvalId, updated);
    try {
      this.#persist();
    } catch (thrown) {
      this.#approvals.set(input.approvalId, previous);
      throw thrown;
    }
    return updated;
  }

  #evict(nowMs: number): SnapshotApprovalRecord | null {
    if (this.#approvals.size < MAX_SNAPSHOT_APPROVALS) return null;
    const ordered = [...this.#approvals.values()].sort(
      (left, right) =>
        Number(left.approvalId.slice(1)) - Number(right.approvalId.slice(1)),
    );
    for (const record of ordered) {
      if (projectSnapshotApproval(record, nowMs).state === 'pending') continue;
      this.#approvals.delete(record.approvalId);
      return record;
    }
    return null;
  }

  #load(file: string): void {
    if (!existsSync(file)) return;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_STORE_FAILED',
        `snapshot approval state could not be read: ${snapshotApprovalFailure(error).message}`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return stateCorrupt('snapshot approval state is not valid JSON');
    }
    const parsed = parseApprovalStateDocument(raw);
    this.#nextSequence = parsed.nextSequence;
    for (const approval of parsed.approvals) {
      this.#approvals.set(approval.approvalId, approval);
    }
  }

  #persist(): void {
    if (this.#file === null) return;
    const approvals = [...this.#approvals.values()].sort(
      (left, right) =>
        Number(left.approvalId.slice(1)) - Number(right.approvalId.slice(1)),
    );
    const text = canonicalJson({
      schema: SNAPSHOT_APPROVALS_SCHEMA,
      nextSequence: this.#nextSequence,
      approvals,
    });
    const temporary = `${this.#file}.tmp`;
    try {
      writeFileSync(temporary, text, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.#file);
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_STORE_FAILED',
        `snapshot approval state could not be persisted: ${snapshotApprovalFailure(error).message}`,
      );
    }
  }
}

/** Normalize an approval execution failure into a structured error record. */
export function snapshotApprovalFailure(error: unknown): SnapshotApprovalFailure {
  if (error instanceof NovaError) {
    return Object.freeze({ code: error.code, message: error.message });
  }
  return Object.freeze({
    code: 'E_INTERNAL',
    message: error instanceof Error ? error.message : String(error),
  });
}

/**
 * Canonical webhook body and stable SHA-256 delivery digest for one approval
 * event. The digest binds the event name and the exact body bytes, so retries
 * and outbox replays keep the same `x-nova-delivery` identity.
 */
export function buildSnapshotApprovalWebhookPayload(
  event: SnapshotApprovalNotifyEvent,
  record: SnapshotApprovalRecord,
): SnapshotApprovalWebhookPayload {
  const body = canonicalJson({
    schema: SNAPSHOT_APPROVAL_NOTIFY_SCHEMA,
    event,
    approval: record,
  });
  return Object.freeze({
    body,
    digest: createHash('sha256').update(`${event}\n${body}`, 'utf8').digest('hex'),
  });
}

async function sendSnapshotApprovalNotificationToEndpoint(
  endpoint: ResolvedSnapshotApprovalNotifyEndpoint,
  maxAttempts: number,
  event: SnapshotApprovalNotifyEvent,
  body: string,
  digest: string,
): Promise<SnapshotApprovalNotification> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [SNAPSHOT_APPROVAL_NOTIFY_EVENT_HEADER]: event,
    [SNAPSHOT_APPROVAL_NOTIFY_DELIVERY_HEADER]: digest,
  };
  if (endpoint.secret !== null) {
    headers[SNAPSHOT_APPROVAL_NOTIFY_SIGNATURE_HEADER] = `sha256=${createHmac(
      'sha256',
      endpoint.secret,
    )
      .update(body, 'utf8')
      .digest('hex')}`;
  }
  let status: number | null = null;
  let error: string | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    status = null;
    error = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs);
    try {
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      status = response.status;
      await response.text();
      if (response.ok) {
        return Object.freeze({ event, delivered: true, attempts: attempt, status, error: null });
      }
      error = `HTTP ${response.status}`;
    } catch (thrown) {
      error = snapshotApprovalFailure(thrown).message;
    } finally {
      clearTimeout(timer);
    }
  }
  return Object.freeze({
    event,
    delivered: false,
    attempts: maxAttempts,
    status,
    error,
  });
}

/**
 * Deliver one approval lifecycle event to every subscribed webhook endpoint.
 * The body is canonical JSON, each attempt repeats the same delivery digest
 * and optional HMAC-SHA256 signature, and failures after the configured
 * attempts resolve to an undelivered notification instead of throwing. The
 * returned notification reflects the first subscribed endpoint, or `null`
 * when no endpoint subscribes to the event.
 */
export async function dispatchSnapshotApprovalNotification(
  notify: ResolvedSnapshotApprovalNotifyOptions | null,
  event: SnapshotApprovalNotifyEvent,
  record: SnapshotApprovalRecord,
): Promise<SnapshotApprovalNotification | null> {
  if (notify === null) return null;
  const { body, digest } = buildSnapshotApprovalWebhookPayload(event, record);
  const matched = notify.endpoints.filter((endpoint) => endpoint.events.includes(event));
  if (matched.length === 0) return null;
  let first: SnapshotApprovalNotification | null = null;
  for (const endpoint of matched) {
    const notification = await sendSnapshotApprovalNotificationToEndpoint(
      endpoint,
      notify.maxAttempts,
      event,
      body,
      digest,
    );
    if (first === null) first = notification;
  }
  return first;
}
