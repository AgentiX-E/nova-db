/**
 * Declarative release manifest approval gate.
 *
 * A manifest change that matches a configured policy must not apply silently.
 * The release surface records one pending approval per target slot version and
 * entry, reports the slot as failed with `E_EXTENSION_RELEASE_APPROVAL_REQUIRED`
 * while the record stays pending, and applies the target only once the policy
 * quorum of distinct operator sign-offs is reached. Each sign-off is recorded
 * on the pending record, so a partially approved target survives restarts and
 * keeps refusing duplicate sign-offs from the same actor. Declarative rules
 * widen the base gate or raise its quorum for matching changes, for example a
 * major-version jump, an entry path matched by `entryPatterns` (target) or
 * `fromEntryPatterns` (previous entry), or a declarative CEL-style `condition`
 * evaluated over the change facts; the highest quorum among all matching rules
 * wins.
 * An optional `ttlMs` bounds how long a pending record stays signable; once
 * its captured `expiresAt` passes the record becomes `expired`, refuses
 * sign-offs and is reopened as a fresh pending record on the next refresh.
 * Optional weekly `freezeWindows` (evaluated in UTC unless the window names an
 * IANA `timezone`) and one-off dated windows hold back manifest-driven
 * application: inside a freeze window an approvable change keeps collecting
 * sign-offs, but a change that would apply (un-gated or already approved) is
 * refused as `frozen` until the window ends.
 * Optional `escalations` notify the host in ordered levels as a pending
 * record approaches its deadline: once the clock enters a level's lead time
 * before `expiresAt`, the highest reached level is delivered once and recorded
 * as `escalatedLevel`/`escalatedAt`, skipping levels that were missed while
 * the clock jumped ahead.
 * An outbound webhook delivery timestamp (`webhookAt`) records that a newly
 * opened pending record was announced to an external approval system, and
 * `callbackReceipts` keep the idempotency keys and decisions of authenticated
 * callbacks from that system so a replayed callback answers its stored
 * receipt instead of applying the decision twice.
 * Approvals live in an atomically replaced JSON checkpoint scoped to the
 * manifest path and bounded to the newest records.
 *
 * Reads are tolerant: a missing, malformed or foreign checkpoint answers an
 * empty approval list and malformed entries are skipped. Writes are best
 * effort: a checkpoint that cannot be written is reported as `false` and never
 * fails the manifest refresh it describes.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError, NovaError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';
import {
  evaluateReleaseGateCondition,
  parseReleaseGateCondition,
  type ReleaseGateCondition,
  type ReleaseGateConditionFacts,
} from './release-gate-condition.ts';
import type { ExtensionLedgerQuorumSummary } from './extension-ledger-quorum.ts';
import type {
  ExtensionReleaseFreezeWindowArchiveRecord,
  ExtensionReleaseFreezeWindowRecord,
} from './release-freeze-windows.ts';

/** File inside `dataDir` holding release manifest approval records. */
export const EXTENSION_RELEASE_GATE_FILE = 'extension-release-gate.json';

/** Checkpoint schema version written to disk. */
export const EXTENSION_RELEASE_GATE_SCHEMA = 1;

/** Default longest wait for a held cross-node release gate ledger lock. */
export const DEFAULT_EXTENSION_RELEASE_GATE_LOCK_TIMEOUT_MS =
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;

/** Largest lock wait a release gate store may configure. */
export const MAX_EXTENSION_RELEASE_GATE_LOCK_TIMEOUT_MS =
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;

/** Default age after which a leftover cross-node release gate lock is reclaimed. */
export const DEFAULT_EXTENSION_RELEASE_GATE_LOCK_STALE_MS =
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS;

/** Oldest lock age a release gate store may configure before reclaiming it. */
export const MAX_EXTENSION_RELEASE_GATE_LOCK_STALE_MS = MAX_EXTENSION_LEDGER_LOCK_STALE_MS;

/** Newest approval records kept in memory and on disk. */
export const MAX_EXTENSION_RELEASE_GATE_RECORDS = 200;

/** Largest number of distinct sign-offs one approval policy can require. */
export const MAX_EXTENSION_RELEASE_GATE_QUORUM = 10;

/** Largest number of conditional quorum rules one approval policy may declare. */
export const MAX_EXTENSION_RELEASE_GATE_RULES = 16;

/** Largest number of freeze windows one approval policy or rule may declare. */
export const MAX_EXTENSION_RELEASE_GATE_FREEZE_WINDOWS = 16;

/** Longest IANA time zone identifier a weekly freeze window may name. */
const MAX_FREEZE_TIMEZONE_LENGTH = 64;

/** Largest number of entry path patterns one conditional rule may declare. */
export const MAX_EXTENSION_RELEASE_GATE_ENTRY_PATTERNS = 16;

/** Longest entry path pattern a conditional rule may declare. */
const MAX_ENTRY_PATTERN_LENGTH = 256;

/** Largest number of ordered escalation steps one approval policy may declare. */
export const MAX_EXTENSION_RELEASE_GATE_ESCALATIONS = 8;

/** Largest number of external callback receipts kept on one approval record. */
export const MAX_EXTENSION_RELEASE_GATE_CALLBACK_RECEIPTS = 10;

/** Largest number of outbound webhook recipients a release gate may broadcast to. */
export const MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS = 8;

/** Largest number of callback tokens accepted at once for zero-downtime rotation. */
export const MAX_EXTENSION_RELEASE_GATE_CALLBACK_TOKENS = 8;

/** Largest number of HMAC signing keys kept at once for webhook key rotation. */
export const MAX_EXTENSION_RELEASE_GATE_SIGNING_KEYS = 8;

/** Longest webhook signing key id a signing key may declare. */
export const MAX_EXTENSION_RELEASE_GATE_SIGNING_KEY_ID_LENGTH = 64;

/** Longest webhook signing secret a signing key may declare. */
export const MAX_EXTENSION_RELEASE_GATE_SIGNING_SECRET_LENGTH = 256;

/** Key id assigned to a bare-secret or unnamed webhook signing key. */
export const DEFAULT_EXTENSION_RELEASE_GATE_SIGNING_KEY_ID = 'default';

/** Largest number of dead-lettered webhook recipients kept on one approval record. */
export const MAX_EXTENSION_RELEASE_GATE_DEAD_LETTERS = MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS;

/** Default delay before an automatically redriven dead letter is retried, in ms. */
export const DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS = 60_000;

/** Largest dead-letter redrive delay a gate policy may configure, in ms. */
export const MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS = 3_600_000;

/** Default number of automatic redrives one dead-lettered recipient may spend. */
export const DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES = 3;

/** Largest number of automatic redrives one dead-lettered recipient may spend. */
export const MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES = 10;

/** Default multiplier applied to the redrive delay after each spent redrive. */
export const DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_MULTIPLIER = 2;

/** Largest multiplier a dead-letter redrive policy may configure. */
export const MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_MULTIPLIER = 10;

/** Default ceiling of one exponentially backed-off redrive delay, in ms. */
export const DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_MAX_DELAY_MS =
  MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS;

/** Largest number of additional escalation dead letters kept on one approval record. */
export const MAX_EXTENSION_RELEASE_GATE_ESCALATION_DEAD_LETTERS =
  MAX_EXTENSION_RELEASE_GATE_ESCALATIONS;

/** Longest webhook broadcast message template a recipient may declare. */
export const MAX_EXTENSION_RELEASE_GATE_WEBHOOK_TEMPLATE_LENGTH = 1024;

/** Closed placeholder names a webhook broadcast template may reference. */
export const EXTENSION_RELEASE_GATE_WEBHOOK_TEMPLATE_PLACEHOLDERS = Object.freeze([
  'approvalId',
  'slotId',
  'action',
  'fromVersion',
  'fromEntry',
  'toVersion',
  'toEntry',
  'requestedAt',
  'expiresAt',
  'quorum',
  'signoffs',
] as const);

export type ExtensionReleaseGateWebhookTemplatePlaceholder =
  (typeof EXTENSION_RELEASE_GATE_WEBHOOK_TEMPLATE_PLACEHOLDERS)[number];

/** Closed pattern for webhook recipient identifiers. */
const WEBHOOK_RECIPIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Default recipient id assigned to a bare callback without an explicit id. */
const DEFAULT_WEBHOOK_RECIPIENT_ID_PREFIX = 'recipient-';

/** Default tolerated clock skew between a webhook signature timestamp and now, in ms. */
export const DEFAULT_EXTENSION_RELEASE_GATE_SIGNATURE_TOLERANCE_MS = 300_000;

/** Largest signature timestamp tolerance a verification policy may configure, in ms. */
export const MAX_EXTENSION_RELEASE_GATE_SIGNATURE_TOLERANCE_MS = 3_600_000;

/** Newest signing key revocations kept in memory and on disk. */
export const MAX_EXTENSION_RELEASE_GATE_SIGNING_REVOCATIONS = 32;

/** Longest human-readable reason attached to one signing key revocation. */
export const MAX_EXTENSION_RELEASE_GATE_SIGNING_REVOCATION_REASON_LENGTH = 256;

/** Closed pattern for webhook signing key identifiers. */
const SIGNING_KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Default attempts one failing release gate delivery callback may spend. */
export const DEFAULT_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS = 3;

/** Largest attempts a release gate delivery callback may configure. */
export const MAX_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS = 10;

/** Default base backoff between failed release gate deliveries, in ms. */
export const DEFAULT_EXTENSION_RELEASE_GATE_RETRY_BACKOFF_MS = 1_000;

/** Largest backoff base a release gate delivery retry may configure, in ms. */
export const MAX_EXTENSION_RELEASE_GATE_RETRY_BACKOFF_MS = 3_600_000;

/** UTC minutes in one day; freeze window bounds are minute offsets into a UTC day. */
const MINUTES_PER_DAY = 1_440;

/** Milliseconds in one minute. */
const MS_PER_MINUTE = 60_000;

/** Largest major version or major-version distance a rule condition may test. */
export const MAX_EXTENSION_RELEASE_GATE_MAJOR = 1000;

/** Smallest approval time-to-live a policy or rule may declare, in ms. */
export const MIN_EXTENSION_RELEASE_GATE_TTL_MS = 1_000;

/** Largest approval time-to-live a policy or rule may declare, in ms (7 days). */
export const MAX_EXTENSION_RELEASE_GATE_TTL_MS = 604_800_000;

/** Closed set of manifest change kinds an approval policy may gate. */
export const EXTENSION_RELEASE_GATE_ACTIONS = Object.freeze([
  'added',
  'removed',
  'updated',
] as const);

export type ExtensionReleaseGateAction = (typeof EXTENSION_RELEASE_GATE_ACTIONS)[number];

/** Closed set of persisted approval states. */
export const EXTENSION_RELEASE_GATE_STATES = Object.freeze([
  'pending',
  'approved',
  'rejected',
  'applied',
  'failed',
  'expired',
] as const);

export type ExtensionReleaseGateState = (typeof EXTENSION_RELEASE_GATE_STATES)[number];

/** Closed set of decisions an external approval system may callback with. */
export const EXTENSION_RELEASE_GATE_CALLBACK_DECISIONS = Object.freeze([
  'approve',
  'reject',
] as const);

export type ExtensionReleaseGateCallbackDecision =
  (typeof EXTENSION_RELEASE_GATE_CALLBACK_DECISIONS)[number];

const MAX_DECIDED_BY_LENGTH = 64;
const MAX_REASON_LENGTH = 512;
const MAX_APPROVAL_ID_LENGTH = 256;
const MAX_ERROR_LENGTH = 1024;
const MAX_SLOT_ID_LENGTH = 64;
const MAX_VERSION_LENGTH = 64;
const MAX_ENTRY_LENGTH = 4096;
const MAX_ID_LENGTH = 128;

const POLICY_KEYS = new Set([
  'actions',
  'slots',
  'quorum',
  'rules',
  'ttlMs',
  'remindBeforeMs',
  'escalations',
  'freezeWindows',
]);
const RULE_KEYS = new Set([
  'actions',
  'slots',
  'minMajorDelta',
  'toMajorAtLeast',
  'entryPatterns',
  'fromEntryPatterns',
  'condition',
  'quorum',
  'ttlMs',
  'freezeWindows',
]);
const FREEZE_WINDOW_KEYS = new Set([
  'days',
  'startMinute',
  'endMinute',
  'startAt',
  'endAt',
  'timezone',
  'slots',
]);
const ESCALATION_STEP_KEYS = new Set(['beforeMs']);
const DECISION_BODY_KEYS = new Set(['decidedBy', 'reason']);
const QUORUM_DECISION_BODY_KEYS = new Set(['approvalId', 'decision', 'decidedBy', 'reason']);
const QUORUM_VOTE_BODY_KEYS = new Set(['decision', 'reason']);
const CALLBACK_BODY_KEYS = new Set(['callbackId', 'decision', 'decidedBy', 'reason']);
const RETRY_KEYS = new Set(['maxAttempts', 'backoffMs']);
const CALLBACK_RECEIPT_KEYS = new Set([
  'callbackId',
  'decision',
  'receivedAt',
  'decidedBy',
  'reason',
]);

/** Strict semantic version; only `major.minor.patch[-prerelease][+build]` parses a major. */
const RELEASE_GATE_SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Configured retry budget for release gate delivery callbacks. */
export interface ExtensionReleaseGateRetryPolicy {
  /** Attempts one due delivery may spend before it is exhausted; defaults to 3. */
  readonly maxAttempts?: number;
  /** Base backoff in ms, doubled per failed attempt; defaults to 1000. */
  readonly backoffMs?: number;
}

/** Normalized retry budget with defaults materialized. */
export interface ResolvedExtensionReleaseGateRetryPolicy {
  readonly maxAttempts: number;
  readonly backoffMs: number;
}

/** Automatic redrive policy for dead-lettered webhook and callback deliveries. */
export interface ExtensionReleaseGateDeadLetterRedrivePolicy {
  /** Delay in ms after parking before one automatic redrive; defaults to 60000. */
  readonly delayMs?: number;
  /** Maximum automatic redrives per recipient; defaults to 3. */
  readonly maxRedrives?: number;
  /** Multiplier applied to the delay after each spent redrive; defaults to 2. */
  readonly backoffMultiplier?: number;
  /** Ceiling of one exponentially backed-off redrive delay in ms; defaults to 3600000. */
  readonly maxDelayMs?: number;
}

/** Normalized dead-letter redrive policy with defaults materialized. */
export interface ResolvedExtensionReleaseGateDeadLetterRedrivePolicy {
  readonly delayMs: number;
  readonly maxRedrives: number;
  readonly backoffMultiplier: number;
  readonly maxDelayMs: number;
}

/** One reminder callback parked in the dead-letter queue after exhausting retries. */
export interface ExtensionReleaseGateReminderDeadLetter {
  /** Failed reminder attempts spent before the reminder was parked. */
  readonly attempts: number;
  /** Epoch ms when the final reminder attempt failed. */
  readonly failedAt: number;
  /** Epoch ms when the next automatic redrive may run; omitted without a budget or policy. */
  readonly nextRedriveAt?: number;
}

/** One escalation level parked in the dead-letter queue after exhausting retries. */
export interface ExtensionReleaseGateEscalationDeadLetter {
  /** One-based escalation level whose attempts were exhausted. */
  readonly level: number;
  /** Failed escalation attempts spent before the level was parked. */
  readonly attempts: number;
  /** Epoch ms when the final escalation attempt failed. */
  readonly failedAt: number;
  /** Epoch ms when the next automatic redrive may run; omitted without a budget or policy. */
  readonly nextRedriveAt?: number;
}

/** Failed attempts of one reminder delivery and the next allowed retry instant. */
export interface ExtensionReleaseGateDeliveryRetry {
  /** Failed attempts recorded so far. */
  readonly attempts: number;
  /** Epoch ms when the next attempt may run; omitted once attempts are exhausted. */
  readonly nextAttemptAt?: number;
}

/** Failed attempts against one reached escalation level. */
export interface ExtensionReleaseGateEscalationRetry {
  /** One-based escalation level the failed attempts belong to. */
  readonly level: number;
  /** Failed attempts recorded for that level. */
  readonly attempts: number;
  /** Epoch ms when the next attempt may run; omitted once attempts are exhausted. */
  readonly nextAttemptAt?: number;
}

/** Delivery progress of one outbound webhook recipient. */
export interface ExtensionReleaseGateWebhookDelivery {
  /** Zero-based index of the recipient callback. */
  readonly recipient: number;
  /** Failed attempts recorded so far. */
  readonly attempts: number;
  /** Epoch ms when the next attempt may run; omitted after delivery or exhaustion. */
  readonly nextAttemptAt?: number;
  /** Epoch ms when this recipient accepted the webhook. */
  readonly deliveredAt?: number;
  /** Automatic redrives already spent on this recipient. */
  readonly redrives?: number;
}

/** One ordered escalation step of the release approval policy. */
export interface ExtensionReleaseGateEscalationStep {
  /** Lead time in ms before `expiresAt` at which the step becomes due. */
  readonly beforeMs: number;
}

/**
 * Weekly change-freeze window. A change is frozen from `startMinute` up to but
 * not including `endMinute` on each listed week day, evaluated in UTC unless
 * the window names an IANA `timezone`, in which case week days, minutes and
 * the end instant follow that zone's local wall clock (including its daylight
 * saving transitions). Optional `slots` narrows the window to the listed slots.
 */
export interface ExtensionReleaseGateWeeklyFreezeWindow {
  /** Week days `0` (Sunday) through `6` (Saturday) in the window's zone. */
  readonly days: readonly number[];
  /** Inclusive minute of day the window starts in the window's zone, `0` through `1439`. */
  readonly startMinute: number;
  /** Exclusive minute of day the window ends in the window's zone, `1` through `1440`. */
  readonly endMinute: number;
  /** IANA time zone identifier the weekly window is evaluated in; omitted means UTC. */
  readonly timezone?: string;
  /** Slot ids the window covers; omitted covers every slot. */
  readonly slots?: readonly string[];
}

/**
 * One-off dated change-freeze window. A change is frozen from `startAt` up to
 * but not including `endAt`, both epoch milliseconds.
 */
export interface ExtensionReleaseGateDatedFreezeWindow {
  /** Inclusive epoch ms when the window starts. */
  readonly startAt: number;
  /** Exclusive epoch ms when the window ends; greater than `startAt`. */
  readonly endAt: number;
  /** Slot ids the window covers; omitted covers every slot. */
  readonly slots?: readonly string[];
}

/** Weekly (UTC or zoned) or one-off dated change-freeze window. */
export type ExtensionReleaseGateFreezeWindow =
  | ExtensionReleaseGateWeeklyFreezeWindow
  | ExtensionReleaseGateDatedFreezeWindow;

/**
 * Declarative quorum rule. Every declared predicate must hold for the rule to
 * match a manifest change; a rule with only `quorum` is refused because the
 * base `quorum` already covers unconditional requirements.
 */
export interface ExtensionReleaseGateRule {
  /** Manifest change kinds the rule applies to; omitted applies to all three. */
  readonly actions?: readonly ExtensionReleaseGateAction[];
  /** Slot ids the rule applies to; omitted or empty applies to every slot. */
  readonly slots?: readonly string[];
  /** Minimum `toMajor - fromMajor`; requires semantic versions on both sides. */
  readonly minMajorDelta?: number;
  /** Minimum semantic major version of the target; non-semantic targets do not match. */
  readonly toMajorAtLeast?: number;
  /** Glob patterns matched against the target entry path; any pattern may match. */
  readonly entryPatterns?: readonly string[];
  /** Glob patterns matched against the previous entry path; any pattern may match. */
  readonly fromEntryPatterns?: readonly string[];
  /** Declarative boolean expression over the change facts; must evaluate to `true`. */
  readonly condition?: string;
  /** Distinct sign-offs the rule requires; defaults to 1. */
  readonly quorum?: number;
  /** Time-to-live in ms for records the rule gates; the shortest matching TTL wins. */
  readonly ttlMs?: number;
  /** Freeze windows that apply only to changes this rule matches. */
  readonly freezeWindows?: readonly ExtensionReleaseGateFreezeWindow[];
}

/** Normalized rule with frozen closed lists and captured optional predicates. */
export interface ResolvedExtensionReleaseGateRule {
  readonly actions: readonly ExtensionReleaseGateAction[];
  readonly slots: readonly string[];
  readonly minMajorDelta?: number;
  readonly toMajorAtLeast?: number;
  /** Glob patterns the target entry path must match, when declared. */
  readonly entryPatterns?: readonly string[];
  /** Glob patterns the previous entry path must match, when declared. */
  readonly fromEntryPatterns?: readonly string[];
  /** Compiled condition expression the change facts must satisfy, when declared. */
  readonly condition?: ReleaseGateCondition;
  readonly quorum: number;
  /** Time-to-live in ms for records the rule gates, when declared. */
  readonly ttlMs?: number;
  /** Freeze windows scoped to changes this rule matches, when declared. */
  readonly freezeWindows?: readonly ExtensionReleaseGateFreezeWindow[];
}

/** Configured shape of the release approval gate. */
export interface ExtensionReleaseGatePolicy {
  /** Manifest change kinds that need approval; omitted gates all three. */
  readonly actions?: readonly ExtensionReleaseGateAction[];
  /** Slot ids whose changes need approval; omitted or empty gates every slot. */
  readonly slots?: readonly string[];
  /** Distinct sign-offs required before a gated target applies; defaults to 1. */
  readonly quorum?: number;
  /** Time-to-live in ms for pending records; omitted leaves them signable indefinitely. */
  readonly ttlMs?: number;
  /**
   * How long before `expiresAt` a still-pending record is reminded of; an
   * integer in `[MIN_EXTENSION_RELEASE_GATE_TTL_MS, MAX_EXTENSION_RELEASE_GATE_TTL_MS]`.
   * Omitted disables reminders; records without a deadline are never reminded.
   */
  readonly remindBeforeMs?: number;
  /**
   * Ordered escalation steps that notify higher levels as the deadline nears;
   * each step declares its lead time before `expiresAt`, and the parser orders
   * them from the earliest threshold (level 1) to the latest.
   */
  readonly escalations?: readonly ExtensionReleaseGateEscalationStep[];
  /** Weekly UTC or dated windows that hold back manifest-driven application; omitted never freezes. */
  readonly freezeWindows?: readonly ExtensionReleaseGateFreezeWindow[];
  /** Conditional quorum rules; each matching rule can widen the gate or raise the quorum. */
  readonly rules?: readonly ExtensionReleaseGateRule[];
}

/** Normalized policy with frozen closed lists, a captured quorum and resolved rules. */
export interface ResolvedExtensionReleaseGatePolicy {
  readonly actions: readonly ExtensionReleaseGateAction[];
  readonly slots: readonly string[];
  readonly quorum: number;
  /** Time-to-live in ms for pending records, when declared. */
  readonly ttlMs?: number;
  /** Reminder lead time in ms before `expiresAt`, when declared. */
  readonly remindBeforeMs?: number;
  /** Ordered escalation steps from earliest threshold (level 1) to latest. */
  readonly escalations: readonly ExtensionReleaseGateEscalationStep[];
  /** Weekly UTC or dated windows that hold back manifest-driven application. */
  readonly freezeWindows: readonly ExtensionReleaseGateFreezeWindow[];
  readonly rules: readonly ResolvedExtensionReleaseGateRule[];
}

/** Manifest change of one slot relative to the previously accepted declaration. */
export interface ExtensionReleaseGateChange {
  readonly action: ExtensionReleaseGateAction;
  readonly fromVersion: string | null;
  readonly fromEntry: string | null;
}

/** One recorded sign-off for a pending approval. */
export interface ExtensionReleaseGateSignoff {
  /** Actor that signed off; omitted for the anonymous local operator. */
  readonly decidedBy?: string;
  /** Epoch ms of the sign-off. */
  readonly decidedAt: number;
  readonly reason?: string;
}

/** Receipt persisted for one accepted external approval callback. */
export interface ExtensionReleaseGateCallbackReceipt {
  /** Caller-supplied idempotency key of the callback. */
  readonly callbackId: string;
  /** Decision requested by the external approval system. */
  readonly decision: ExtensionReleaseGateCallbackDecision;
  /** Epoch ms when the callback was received. */
  readonly receivedAt: number;
  /** External actor that decided, when named by the callback. */
  readonly decidedBy?: string;
  /** Optional external comment carried by the callback. */
  readonly reason?: string;
}

/** Validated body of an external release approval callback. */
export interface ExtensionReleaseGateCallbackBody {
  /** Caller-supplied idempotency key; a replay returns the stored receipt. */
  readonly callbackId: string;
  readonly decision: ExtensionReleaseGateCallbackDecision;
  readonly decidedBy?: string;
  readonly reason?: string;
}

/** One HMAC signing key that signs outbound release approval webhooks. */
export interface ExtensionReleaseGateWebhookSigningKey {
  /** Identifier published as `keyId` beside each signature. */
  readonly id: string;
  /** Shared secret used as the HMAC key; never exposed by summaries. */
  readonly secret: string;
  /** Epoch ms when the key stops signing and verifying; omitted when it never expires. */
  readonly expiresAt?: number;
}

/** Input form of one webhook signing key; the id defaults to `default`. */
export interface ExtensionReleaseGateWebhookSigningKeyInput {
  readonly id?: string;
  readonly secret: string;
  /** Epoch ms when the key stops signing and verifying; omitted when it never expires. */
  readonly expiresAt?: number;
}

/** Accepted webhook signing option: bare secret, single key, or rotation list. */
export type ExtensionReleaseGateWebhookSigningOption =
  | string
  | ExtensionReleaseGateWebhookSigningKeyInput
  | readonly ExtensionReleaseGateWebhookSigningKeyInput[];

/** Normalized webhook signing keys with the active signer first. */
export interface ResolvedExtensionReleaseGateWebhookSigning {
  readonly activeKeyId: string;
  readonly keys: readonly ExtensionReleaseGateWebhookSigningKey[];
}

/** Signature metadata delivered beside an outbound webhook payload. */
export interface ExtensionReleaseGateWebhookSignature {
  readonly algorithm: 'hmac-sha256';
  readonly keyId: string;
  /** Epoch ms mixed into the signed string. */
  readonly timestamp: number;
  /** Hex HMAC-SHA256 of the timestamp, a dot, and the JSON payload. */
  readonly signature: string;
}

/** Delivery context passed as the second argument of a webhook recipient. */
export interface ExtensionReleaseGateWebhookDeliveryContext {
  /** Zero-based recipient index. */
  readonly recipient: number;
  /** Configured recipient id, `recipient-<index>` for bare callbacks. */
  readonly recipientId: string;
  /** One-based delivery attempt for this recipient. */
  readonly attempt: number;
  /** Signature computed with the active key, when signing is configured. */
  readonly signature?: ExtensionReleaseGateWebhookSignature;
  /** Rendered broadcast message of the recipient template, when declared. */
  readonly message?: string;
}

/** One webhook recipient parked in the dead-letter queue after exhausting retries. */
export interface ExtensionReleaseGateWebhookDeadLetter {
  /** Zero-based recipient index that exhausted its attempts. */
  readonly recipient: number;
  /** Attempts spent before the recipient was dead-lettered. */
  readonly attempts: number;
  /** Epoch ms when the final attempt failed. */
  readonly failedAt: number;
  /** Epoch ms when the next automatic redrive may run; omitted without a budget or policy. */
  readonly nextRedriveAt?: number;
}

/** Public summary of one configured webhook recipient without its callback. */
export interface ExtensionReleaseGateWebhookRecipientSummary {
  /** Configured recipient id, `recipient-<index>` for bare callbacks. */
  readonly id: string;
  /** Declared route condition source, when the recipient filters records. */
  readonly when?: string;
  /** Declared broadcast message template, when the recipient renders one. */
  readonly template?: string;
}

/** Public summary of configured webhook signing keys (never exposes secrets). */
export interface ExtensionReleaseGateWebhookSigningSummary {
  /** Key id of the active signer, or `null` when signing is off. */
  readonly activeKeyId: string | null;
  /** Ordered key ids, active first. */
  readonly keyIds: readonly string[];
}

/** Effective lifecycle state of one configured webhook signing key. */
export type ExtensionReleaseGateSigningKeyStatus = 'active' | 'standby' | 'expired' | 'revoked';

/** Public summary of one configured webhook signing key at the current clock. */
export interface ExtensionReleaseGateSigningKeySummary {
  /** Key id published beside signatures this key produces. */
  readonly id: string;
  /** Effective state: the first usable key is active, other usable keys standby. */
  readonly status: ExtensionReleaseGateSigningKeyStatus;
  /** Epoch ms when the key expires, or `null` when it never expires. */
  readonly expiresAt: number | null;
}

/** One durable revocation of a webhook signing key, kept as an audit record. */
export interface ExtensionReleaseSigningKeyRevocation {
  /** Key id that must no longer sign deliveries or verify signatures. */
  readonly keyId: string;
  /** Epoch ms when the revocation was recorded. */
  readonly revokedAt: number;
  /** Optional human-readable reason for the revocation. */
  readonly reason?: string;
}

/** Why a webhook signature was rejected; `null` means the signature is valid. */
export type ExtensionReleaseGateSignatureRejectionReason =
  | 'unsupported-algorithm'
  | 'unknown-key'
  | 'key-revoked'
  | 'key-expired'
  | 'future-timestamp'
  | 'stale-timestamp'
  | 'invalid-signature';

/** Result of verifying one webhook delivery against configured keys and policy. */
export interface ExtensionReleaseGateSignatureVerification {
  /** `true` only when every check passes. */
  readonly ok: boolean;
  /** First failing check, or `null` when the signature is valid. */
  readonly reason: ExtensionReleaseGateSignatureRejectionReason | null;
}

/** Accepted signature timestamp tolerance: a number of ms, `{ toleranceMs? }`, or `null`. */
export type ExtensionReleaseGateSignatureToleranceOption =
  | number
  | { readonly toleranceMs?: number }
  | null;

/** Input of the full webhook verification helper. */
export interface ExtensionReleaseGateWebhookVerificationInput {
  /** Signature metadata delivered beside the payload. */
  readonly signature: ExtensionReleaseGateWebhookSignature;
  /** JSON payload the signature must cover. */
  readonly payload: object;
  /** Configured signing keys of the sender, in rotation order. */
  readonly signing: ResolvedExtensionReleaseGateWebhookSigning;
  /** Current epoch ms of the verifier, checked against the timestamp tolerance. */
  readonly now: number;
  /** Tolerated clock skew in ms; defaults to 300000 and is capped at 3600000. */
  readonly toleranceMs?: number;
  /** Revoked key ids that must be refused even while still configured. */
  readonly revokedKeyIds?: readonly string[];
}

/** Validated body of the dead-letter replay control route. */
export interface ExtensionReleaseGateDeadLetterReplayBody {
  /** Zero-based recipient index to replay. */
  readonly recipient: number;
}

/** Outcome of one operator dead-letter replay. */
export interface ExtensionReleaseGateDeadLetterReplayResult {
  /** Approval record after the replay attempt was dispatched. */
  readonly approval: ExtensionReleaseGateRecord;
  /** Number of recipient deliveries completed during the immediate dispatch. */
  readonly delivered: number;
}

/** One durable approval record for a manifest-driven upgrade target. */
export interface ExtensionReleaseGateRecord {
  readonly id: string;
  readonly slotId: string;
  readonly action: ExtensionReleaseGateAction;
  readonly fromVersion: string | null;
  readonly fromEntry: string | null;
  readonly toVersion: string;
  readonly toEntry: string;
  /** Epoch ms when the change was first held for approval. */
  readonly requestedAt: number;
  readonly state: ExtensionReleaseGateState;
  /** Distinct sign-offs required to approve; captured when the record opens. */
  readonly quorum: number;
  /** Epoch ms when a pending record expires, captured when the record opens. */
  readonly expiresAt?: number;
  /** Epoch ms when the pre-expiry reminder for a pending record was delivered. */
  readonly remindedAt?: number;
  /** Highest escalation level delivered for a pending record. */
  readonly escalatedLevel?: number;
  /** Epoch ms when the highest escalation level was delivered. */
  readonly escalatedAt?: number;
  /** Epoch ms when the outbound webhook was delivered to every recipient. */
  readonly webhookAt?: number;
  /** Failed reminder attempts and the next allowed retry instant. */
  readonly reminderRetry?: ExtensionReleaseGateDeliveryRetry;
  /** Failed escalation attempts for the current target level. */
  readonly escalationRetry?: ExtensionReleaseGateEscalationRetry;
  /** Automatic redrives already spent on the reminder callback of this record. */
  readonly reminderRedrives?: number;
  /** Automatic redrives already started for escalation callbacks of this record. */
  readonly escalationRedrives?: number;
  /** Reminder callback parked in the dead-letter queue after exhausting retries. */
  readonly reminderDeadLetter?: ExtensionReleaseGateReminderDeadLetter;
  /** Escalation levels parked in the dead-letter queue, ordered by level. */
  readonly escalationDeadLetters?: readonly ExtensionReleaseGateEscalationDeadLetter[];
  /** Per-recipient delivery progress of the outbound webhook, ordered by recipient. */
  readonly webhookDeliveries?: readonly ExtensionReleaseGateWebhookDelivery[];
  /** Dead-lettered webhook recipients waiting for an operator replay, ordered by recipient. */
  readonly webhookDeadLetters?: readonly ExtensionReleaseGateWebhookDeadLetter[];
  /** Receipts of external approval callbacks accepted for this record, oldest first. */
  readonly callbackReceipts?: readonly ExtensionReleaseGateCallbackReceipt[];
  /** Sign-offs recorded so far, oldest first. */
  readonly signoffs: readonly ExtensionReleaseGateSignoff[];
  readonly decidedAt?: number;
  readonly decidedBy?: string;
  readonly reason?: string;
  /** Failure detail when an approved target could not be applied. */
  readonly error?: string;
}

/** On-disk document persisting approval records of one manifest. */
export interface ExtensionReleaseGateDocument {
  readonly schema: number;
  /** Manifest path the records were requested from. */
  readonly manifest: string;
  /** Approval records, oldest first. */
  readonly records: readonly ExtensionReleaseGateRecord[];
}

export interface ExtensionReleaseGateStoreOptions {
  /** Path of the JSON checkpoint file. */
  readonly file: string;
  /** Longest wait for the cross-node ledger lock, in ms (default 2000). */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover ledger lock is reclaimed, in ms (default 10000). */
  readonly lockStaleMs?: number;
}

/** Outcome of one locked read-modify-write of the release gate ledger. */
export interface ExtensionReleaseGateStoreUpdate<T> {
  /** New records, or `null` to leave the checkpoint unchanged. */
  readonly records: readonly ExtensionReleaseGateRecord[] | null;
  /** Value returned to the caller. */
  readonly result: T;
}

let releaseGateTemporarySequence = 0;

/** Validated optional decision body of an approve or reject call. */
export interface ExtensionReleaseGateDecisionBody {
  readonly decidedBy?: string;
  readonly reason?: string;
}

/** Input of the pure release gate decision. */
export interface ExtensionReleaseGateDecisionInput {
  readonly slotId: string;
  readonly version: string;
  /** Manifest entry of the target; `undefined` matches the empty string. */
  readonly entry?: string | undefined;
  readonly change: ExtensionReleaseGateChange | null;
  /** Clock value recorded on a newly opened pending record. */
  readonly now: number;
  /** Identifier assigned to a newly opened pending record. */
  readonly id: string;
}

/** Outcome of evaluating the release gate for one upgrade target. */
export type ExtensionReleaseGateDecision =
  | { readonly kind: 'skip' }
  | { readonly kind: 'allow'; readonly record: ExtensionReleaseGateRecord }
  | { readonly kind: 'required'; readonly record: ExtensionReleaseGateRecord }
  | { readonly kind: 'rejected'; readonly record: ExtensionReleaseGateRecord }
  | { readonly kind: 'expired'; readonly record: ExtensionReleaseGateRecord }
  /** A change that would apply is held back by a weekly freeze window until `until`. */
  | { readonly kind: 'frozen'; readonly until: number };

/** Serialized view of one conditional rule carried by the release gate summary. */
export interface ExtensionReleaseGateRuleSummary {
  readonly actions: readonly ExtensionReleaseGateAction[];
  readonly slots: readonly string[];
  readonly minMajorDelta?: number;
  readonly toMajorAtLeast?: number;
  readonly entryPatterns?: readonly string[];
  readonly fromEntryPatterns?: readonly string[];
  /** Declared condition expression source, when the rule has one. */
  readonly condition?: string;
  readonly quorum: number;
  readonly ttlMs?: number;
  readonly freezeWindows?: readonly ExtensionReleaseGateFreezeWindow[];
}

/** Configured built-in notification transport of release gate events, or `null` when off. */
export interface ExtensionReleaseGateNotifySummary {
  /** Transport id: `smtp`, `http` or a custom transport id. */
  readonly transport: string;
  /** Redacted destination without credentials, query strings or secrets. */
  readonly target: string;
}

/** Approval policy view paired with the durable approval records. */
/** Cross-host lease state of the release gate ledger, or `null` when off. */
export interface ExtensionReleaseGateLeaseSummary {
  /** Holder id this node competes with. */
  readonly localHolderId: string;
  /** Configured lease lifetime in ms. */
  readonly leaseMs: number;
  /** Holder currently stored in the lease document, or `null` when released. */
  readonly holderId: string | null;
  /** Highest fencing token issued for the gate ledger. */
  readonly token: number;
  /** Instant the stored holder's claim lapses, or `null` when released. */
  readonly expiresAt: number | null;
  /** Remaining ms of the live claim, or `0` when released or expired. */
  readonly remainingMs: number;
  /** Whether the stored holder's claim already lapsed at the current clock. */
  readonly expired: boolean;
  /** Whether this node currently holds a live lease. */
  readonly held: boolean;
}

/** Multi-writer quorum ledger state of the release gate, or `null` when off. */
export interface ExtensionReleaseGateQuorumSummary extends ExtensionLedgerQuorumSummary {
  /** Writer id this node votes and proposes as. */
  readonly localWriterId: string;
  /** Distinct approving writers required before a proposal commits. */
  readonly quorum: number;
  /** Configured writer roster, or `null` when any valid writer may vote. */
  readonly writers: readonly string[] | null;
  /** Proposal lifetime in ms. */
  readonly ttlMs: number;
}

/** Request body proposing one release gate decision under quorum voting. */
export interface ExtensionReleaseGateQuorumDecisionBody {
  readonly approvalId: string;
  readonly decision: 'approve' | 'reject';
  readonly decidedBy?: string;
  readonly reason?: string;
}

/** Request body casting one writer vote on a quorum proposal. */
export interface ExtensionReleaseGateQuorumVoteBody {
  readonly decision: 'approve' | 'reject';
  readonly reason?: string;
}

/** Origin counts of the aggregated effective release policy. */
export interface ExtensionReleasePolicySources {
  /** Freeze windows declared statically on the policy. */
  readonly policyWindows: number;
  /** Freeze windows declared on conditional rules. */
  readonly ruleWindows: number;
  /** Operator-managed freeze windows present in the ledger. */
  readonly managedWindows: number;
  /** Operator-managed freeze windows currently enabled. */
  readonly enabledManagedWindows: number;
  /** Archived managed freeze windows retained in the ledger. */
  readonly archivedWindows: number;
  /** Conditional rules declared on the policy. */
  readonly rules: number;
}

/**
 * Effective release policy aggregated from every source: the static policy
 * (base fields, freeze windows, conditional rules) and the enabled managed
 * freeze windows from the shared control-plane ledger. `frozenUntil` is the
 * latest end among policy and managed freeze windows active at the summary
 * clock regardless of their slot scope, or `null` when none is active;
 * rule-scoped windows are listed per rule and evaluated per change.
 */
export interface ExtensionReleaseGateEffectivePolicy {
  readonly actions: readonly ExtensionReleaseGateAction[];
  readonly slots: readonly string[];
  readonly quorum: number;
  readonly ttlMs: number | null;
  readonly remindBeforeMs: number | null;
  readonly escalations: readonly ExtensionReleaseGateEscalationStep[];
  readonly freezeWindows: readonly ExtensionReleaseGateFreezeWindow[];
  readonly rules: readonly ExtensionReleaseGateRuleSummary[];
  readonly sources: ExtensionReleasePolicySources;
  readonly frozenUntil: number | null;
}

export interface ExtensionReleaseGateSummary {
  readonly actions: readonly ExtensionReleaseGateAction[];
  readonly slots: readonly string[];
  /** Distinct sign-offs the configured policy requires for a gated target. */
  readonly quorum: number;
  /** Configured pending-approval time-to-live in ms, or `null` when records do not expire. */
  readonly ttlMs: number | null;
  /** Weekly UTC or dated freeze windows that hold back manifest-driven application. */
  readonly freezeWindows: readonly ExtensionReleaseGateFreezeWindow[];
  /** Reminder lead time in ms before `expiresAt`, or `null` when reminders are off. */
  readonly remindBeforeMs: number | null;
  /** Ordered escalation steps from earliest threshold (level 1) to latest. */
  readonly escalations: readonly ExtensionReleaseGateEscalationStep[];
  /** Retry budget applied to reminder, escalation and webhook deliveries. */
  readonly retry: ResolvedExtensionReleaseGateRetryPolicy;
  /** Configured outbound webhook signing keys, without secrets. */
  readonly webhookSigning: ExtensionReleaseGateWebhookSigningSummary;
  /** Effective state of each configured signing key at the current clock. */
  readonly signingKeys: readonly ExtensionReleaseGateSigningKeySummary[];
  /** Durable signing key revocations, oldest first. */
  readonly signingRevocations: readonly ExtensionReleaseSigningKeyRevocation[];
  /** Tolerated signature timestamp skew in ms exposed to webhook receivers. */
  readonly signatureToleranceMs: number;
  /** Configured automatic redrive policy for dead-lettered deliveries, or `null` when off. */
  readonly deadLetterRedrive: ResolvedExtensionReleaseGateDeadLetterRedrivePolicy | null;
  /** Configured outbound webhook recipients without callbacks, in dispatch order. */
  readonly webhooks: readonly ExtensionReleaseGateWebhookRecipientSummary[];
  /** Cross-host sweep-leader lease state, or `null` when no lease is configured. */
  readonly lease: ExtensionReleaseGateLeaseSummary | null;
  /** Built-in notification transport state, or `null` when none is configured. */
  readonly notify: ExtensionReleaseGateNotifySummary | null;
  /** Multi-writer quorum ledger state, or `null` when quorum commits are off. */
  readonly quorumLedger: ExtensionReleaseGateQuorumSummary | null;
  /** Operator-managed freeze windows stored in the shared control-plane ledger. */
  readonly managedFreezeWindows: readonly ExtensionReleaseFreezeWindowRecord[];
  /** Archived managed freeze windows retained by the shared ledger, oldest first. */
  readonly archivedFreezeWindows: readonly ExtensionReleaseFreezeWindowArchiveRecord[];
  /** Aggregated effective policy across static, rule and managed sources. */
  readonly effectivePolicy: ExtensionReleaseGateEffectivePolicy;
  /** Conditional rules that can widen the gate or raise its quorum. */
  readonly rules: readonly ExtensionReleaseGateRuleSummary[];
  readonly approvals: readonly ExtensionReleaseGateRecord[];
}

function invalid(message: string): never {
  throw new NovaError('E_VALIDATION_FAILED', message);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isGateAction(value: unknown): value is ExtensionReleaseGateAction {
  return typeof value === 'string' && (EXTENSION_RELEASE_GATE_ACTIONS as readonly string[]).includes(value);
}

function isGateState(value: unknown): value is ExtensionReleaseGateState {
  return typeof value === 'string' && (EXTENSION_RELEASE_GATE_STATES as readonly string[]).includes(value);
}

function parseGateActions(
  raw: unknown,
  path: string,
): readonly ExtensionReleaseGateAction[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigError(path, 'must be a non-empty array of added, removed or updated');
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isGateAction(item)) {
      throw new ConfigError(path, 'must contain only added, removed or updated');
    }
    if (seen.has(item)) {
      throw new ConfigError(path, `must not repeat ${item}`);
    }
    seen.add(item);
  }
  return Object.freeze([...(raw as readonly ExtensionReleaseGateAction[])]);
}

function parseGateSlots(
  raw: unknown,
  path: string,
  allowEmpty: boolean,
): readonly string[] {
  if (!Array.isArray(raw) || (!allowEmpty && raw.length === 0)) {
    throw new ConfigError(path, 'must be a non-empty array of slot ids');
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isNonEmptyString(item) || item.length > MAX_SLOT_ID_LENGTH) {
      throw new ConfigError(
        path,
        `must contain non-empty slot ids of at most ${MAX_SLOT_ID_LENGTH} characters`,
      );
    }
    if (seen.has(item)) {
      throw new ConfigError(path, `must not repeat ${item}`);
    }
    seen.add(item);
  }
  return Object.freeze([...(raw as readonly string[])]);
}

/** One compiled token of an entry path glob pattern. */
type EntryGlobToken =
  | { readonly kind: 'literal'; readonly char: string }
  | { readonly kind: 'question' }
  | { readonly kind: 'star' }
  | { readonly kind: 'globstar' }
  | { readonly kind: 'globstarDir' };

/** Compiled entry path globs keyed by their validated pattern text. */
const entryGlobTokenCache = new Map<string, readonly EntryGlobToken[]>();

function compileEntryGlob(pattern: string): readonly EntryGlobToken[] {
  let tokens = entryGlobTokenCache.get(pattern);
  if (tokens !== undefined) return tokens;
  const compiled: EntryGlobToken[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (char === '*') {
      if (pattern.charAt(index + 1) === '*') {
        if (pattern.charAt(index + 2) === '/') {
          compiled.push({ kind: 'globstarDir' });
          index += 2;
        } else {
          compiled.push({ kind: 'globstar' });
          index += 1;
        }
      } else {
        compiled.push({ kind: 'star' });
      }
    } else if (char === '?') {
      compiled.push({ kind: 'question' });
    } else {
      compiled.push({ kind: 'literal', char });
    }
  }
  tokens = Object.freeze(compiled);
  entryGlobTokenCache.set(pattern, tokens);
  return tokens;
}

/**
 * Epsilon closure of a set of glob states. A state is `tokenIndex * 2` plus
 * one when a `**\/` token is inside a segment that has not reached its slash.
 */
function entryGlobClosure(
  tokens: readonly EntryGlobToken[],
  seeds: readonly number[],
): number[] {
  const seen = new Set<number>();
  const stack = [...seeds];
  const closed: number[] = [];
  while (stack.length > 0) {
    const state = stack.pop()!;
    if (seen.has(state)) continue;
    seen.add(state);
    closed.push(state);
    const tokenIndex = state >> 1;
    const token = tokens[tokenIndex];
    if (token === undefined) continue;
    const inside = (state & 1) === 1;
    if (token.kind === 'star' || token.kind === 'globstar') {
      stack.push((tokenIndex + 1) * 2);
    } else if (token.kind === 'globstarDir' && !inside) {
      stack.push((tokenIndex + 1) * 2);
    }
  }
  return closed;
}

/** Target states of one glob state after consuming one path code unit. */
function entryGlobStep(
  tokens: readonly EntryGlobToken[],
  state: number,
  char: string,
): readonly number[] {
  const tokenIndex = state >> 1;
  const token = tokens[tokenIndex];
  if (token === undefined) return [];
  const inside = (state & 1) === 1;
  const advance = (tokenIndex + 1) * 2;
  switch (token.kind) {
    case 'literal':
      return token.char === char ? [advance] : [];
    case 'question':
      return char === '/' ? [] : [advance];
    case 'star':
      return char === '/' ? [] : [state];
    case 'globstar':
      return [state];
    case 'globstarDir':
      if (inside) return char === '/' ? [tokenIndex * 2] : [state];
      return char === '/' ? [state] : [tokenIndex * 2 + 1];
  }
}

/**
 * Match one entry path against a bounded glob pattern. `*` matches any run of
 * characters except `/`, `**` matches any run including `/`, a leading or
 * inner `**\/` matches zero or more whole path segments, `?` matches one
 * character except `/`, and every other character is literal. Matching runs a
 * finite-state walk over code units, so it is linear in path length times
 * pattern length and free of regular-expression backtracking.
 */
function matchEntryGlob(pattern: string, path: string): boolean {
  const tokens = compileEntryGlob(pattern);
  const accept = tokens.length * 2;
  let states = entryGlobClosure(tokens, [0]);
  for (let index = 0; index < path.length; index += 1) {
    const char = path.charAt(index);
    const next: number[] = [];
    for (const state of states) next.push(...entryGlobStep(tokens, state, char));
    if (next.length === 0) return false;
    states = entryGlobClosure(tokens, next);
  }
  return states.includes(accept);
}

function entryMatchesPatterns(patterns: readonly string[], entry: string | null): boolean {
  if (entry === null || entry.length === 0) return false;
  return patterns.some((pattern) => matchEntryGlob(pattern, entry));
}

function parseGateEntryPatterns(raw: unknown, path: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigError(path, 'must be a non-empty array of entry path patterns');
  }
  if (raw.length > MAX_EXTENSION_RELEASE_GATE_ENTRY_PATTERNS) {
    throw new ConfigError(
      path,
      `must contain at most ${MAX_EXTENSION_RELEASE_GATE_ENTRY_PATTERNS} patterns`,
    );
  }
  const patterns: string[] = [];
  const seen = new Set<string>();
  for (const [index, item] of raw.entries()) {
    const itemPath = `${path}[${index}]`;
    if (!isNonEmptyString(item)) {
      throw new ConfigError(itemPath, 'must be a non-empty string');
    }
    if (item.length > MAX_ENTRY_PATTERN_LENGTH) {
      throw new ConfigError(itemPath, `must be at most ${MAX_ENTRY_PATTERN_LENGTH} characters`);
    }
    if (item.trim() !== item) {
      throw new ConfigError(itemPath, 'must not have leading or trailing whitespace');
    }
    if (/[\u0000-\u001f\u007f]/.test(item)) {
      throw new ConfigError(itemPath, 'must not contain control characters');
    }
    if (seen.has(item)) {
      throw new ConfigError(itemPath, `must not repeat ${item}`);
    }
    seen.add(item);
    patterns.push(item);
  }
  return Object.freeze(patterns);
}

function parseGateQuorum(raw: unknown, path: string): number {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw < 1 ||
    raw > MAX_EXTENSION_RELEASE_GATE_QUORUM
  ) {
    throw new ConfigError(
      path,
      `must be an integer between 1 and ${MAX_EXTENSION_RELEASE_GATE_QUORUM}`,
    );
  }
  return raw;
}

function parseGateTtl(raw: unknown, path: string): number {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw < MIN_EXTENSION_RELEASE_GATE_TTL_MS ||
    raw > MAX_EXTENSION_RELEASE_GATE_TTL_MS
  ) {
    throw new ConfigError(
      path,
      `must be an integer between ${MIN_EXTENSION_RELEASE_GATE_TTL_MS} and ${MAX_EXTENSION_RELEASE_GATE_TTL_MS}`,
    );
  }
  return raw;
}

export function parseExtensionReleaseGateFreezeWindow(
  value: unknown,
  path: string,
): ExtensionReleaseGateFreezeWindow {
  if (!isPlainObject(value)) {
    throw new ConfigError(
      path,
      'must be an object with either "days", "startMinute" and "endMinute" or "startAt" and "endAt"',
    );
  }
  for (const key of Object.keys(value)) {
    if (!FREEZE_WINDOW_KEYS.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported freeze window field');
    }
  }
  const hasWeekly =
    value['days'] !== undefined ||
    value['startMinute'] !== undefined ||
    value['endMinute'] !== undefined;
  const hasDated = value['startAt'] !== undefined || value['endAt'] !== undefined;
  if (hasWeekly && hasDated) {
    throw new ConfigError(path, 'must be either a weekly window or a dated window, not both');
  }
  if (!hasWeekly && !hasDated) {
    throw new ConfigError(
      path,
      'must constrain either days/startMinute/endMinute or startAt/endAt',
    );
  }
  let slots: readonly string[] | undefined;
  if (value['slots'] !== undefined) {
    slots = parseGateSlots(value['slots'], `${path}.slots`, false);
  }
  if (hasDated) {
    if (value['timezone'] !== undefined) {
      throw new ConfigError(
        `${path}.timezone`,
        'is only supported on weekly freeze windows',
      );
    }
    const startAt = value['startAt'];
    const endAt = value['endAt'];
    if (!isSafeNonNegativeInteger(startAt)) {
      throw new ConfigError(`${path}.startAt`, 'must be a non-negative safe integer epoch in ms');
    }
    if (!isSafeNonNegativeInteger(endAt)) {
      throw new ConfigError(`${path}.endAt`, 'must be a non-negative safe integer epoch in ms');
    }
    if (endAt <= startAt) {
      throw new ConfigError(`${path}.endAt`, 'must be greater than startAt');
    }
    return Object.freeze({ startAt, endAt, ...(slots === undefined ? {} : { slots }) });
  }
  let timezone: string | undefined;
  if (value['timezone'] !== undefined) {
    const rawZone = value['timezone'];
    if (
      typeof rawZone !== 'string' ||
      rawZone.length === 0 ||
      rawZone.length > MAX_FREEZE_TIMEZONE_LENGTH ||
      rawZone !== rawZone.trim() ||
      !isSupportedFreezeTimezone(rawZone)
    ) {
      throw new ConfigError(
        `${path}.timezone`,
        'must be a supported IANA time zone identifier of at most 64 characters',
      );
    }
    timezone = rawZone;
  }
  const daysRaw = value['days'];
  if (!Array.isArray(daysRaw) || daysRaw.length === 0) {
    throw new ConfigError(
      `${path}.days`,
      'must be a non-empty array of week days 0 (Sunday) through 6 (Saturday)',
    );
  }
  const days: number[] = [];
  for (const item of daysRaw) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0 || item > 6) {
      throw new ConfigError(`${path}.days`, 'must contain only integers between 0 and 6');
    }
    if (days.includes(item)) throw new ConfigError(`${path}.days`, `must not repeat ${item}`);
    days.push(item);
  }
  const startRaw = value['startMinute'];
  const endRaw = value['endMinute'];
  if (
    typeof startRaw !== 'number' ||
    !Number.isSafeInteger(startRaw) ||
    startRaw < 0 ||
    startRaw >= MINUTES_PER_DAY
  ) {
    throw new ConfigError(
      `${path}.startMinute`,
      `must be an integer between 0 and ${MINUTES_PER_DAY - 1}`,
    );
  }
  if (
    typeof endRaw !== 'number' ||
    !Number.isSafeInteger(endRaw) ||
    endRaw < 1 ||
    endRaw > MINUTES_PER_DAY
  ) {
    throw new ConfigError(`${path}.endMinute`, `must be an integer between 1 and ${MINUTES_PER_DAY}`);
  }
  if (endRaw <= startRaw) {
    throw new ConfigError(`${path}.endMinute`, 'must be greater than startMinute');
  }
  return Object.freeze({
    days: Object.freeze(days),
    startMinute: startRaw,
    endMinute: endRaw,
    ...(timezone === undefined ? {} : { timezone }),
    ...(slots === undefined ? {} : { slots }),
  });
}

function parseGateFreezeWindows(
  raw: unknown,
  path: string,
): readonly ExtensionReleaseGateFreezeWindow[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigError(path, 'must be a non-empty array of freeze windows');
  }
  if (raw.length > MAX_EXTENSION_RELEASE_GATE_FREEZE_WINDOWS) {
    throw new ConfigError(
      path,
      `must contain at most ${MAX_EXTENSION_RELEASE_GATE_FREEZE_WINDOWS} freeze windows`,
    );
  }
  return Object.freeze(
    raw.map((entry, index) => parseExtensionReleaseGateFreezeWindow(entry, `${path}[${index}]`)),
  );
}

/** Deep-clone one frozen freeze window shape for summaries and checkpoints. */
export function cloneExtensionReleaseGateFreezeWindow(
  window: ExtensionReleaseGateFreezeWindow,
): ExtensionReleaseGateFreezeWindow {
  return 'startAt' in window
    ? {
        startAt: window.startAt,
        endAt: window.endAt,
        ...(window.slots === undefined ? {} : { slots: [...window.slots] }),
      }
    : {
        days: [...window.days],
        startMinute: window.startMinute,
        endMinute: window.endMinute,
        ...(window.timezone === undefined ? {} : { timezone: window.timezone }),
        ...(window.slots === undefined ? {} : { slots: [...window.slots] }),
      };
}

function parseGateEscalations(
  raw: unknown,
  path: string,
): readonly ExtensionReleaseGateEscalationStep[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigError(path, 'must be a non-empty array of escalation steps');
  }
  if (raw.length > MAX_EXTENSION_RELEASE_GATE_ESCALATIONS) {
    throw new ConfigError(
      path,
      `must contain at most ${MAX_EXTENSION_RELEASE_GATE_ESCALATIONS} escalation steps`,
    );
  }
  const steps: ExtensionReleaseGateEscalationStep[] = [];
  const seen = new Set<number>();
  for (const [index, entry] of raw.entries()) {
    const itemPath = `${path}[${index}]`;
    if (!isPlainObject(entry)) {
      throw new ConfigError(itemPath, 'must be an object with a "beforeMs" field');
    }
    for (const key of Object.keys(entry)) {
      if (!ESCALATION_STEP_KEYS.has(key)) {
        throw new ConfigError(`${itemPath}.${key}`, 'is not a supported escalation step field');
      }
    }
    const beforeMs = parseGateTtl(entry['beforeMs'], `${itemPath}.beforeMs`);
    if (seen.has(beforeMs)) {
      throw new ConfigError(`${itemPath}.beforeMs`, `must not repeat ${beforeMs}`);
    }
    seen.add(beforeMs);
    steps.push(Object.freeze({ beforeMs }));
  }
  steps.sort((left, right) => right.beforeMs - left.beforeMs);
  return Object.freeze(steps);
}

/** Cached `Intl.DateTimeFormat` per validated IANA time zone. */
const freezeZoneFormatters = new Map<string, Intl.DateTimeFormat>();

function freezeZoneFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = freezeZoneFormatters.get(timezone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    freezeZoneFormatters.set(timezone, formatter);
  }
  return formatter;
}

function isSupportedFreezeTimezone(timezone: string): boolean {
  try {
    freezeZoneFormatter(timezone);
    return true;
  } catch {
    return false;
  }
}

/** Local wall clock of one epoch instant inside a time zone. */
interface ZonedFreezeClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly minuteOfDay: number;
  /** Offset in ms such that `local wall clock as UTC - offset = epoch instant`. */
  readonly offsetMs: number;
}

function zonedFreezeClockAt(timezone: string, epochMs: number): ZonedFreezeClock {
  const parts = freezeZoneFormatter(timezone).formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value);
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  const wholeSeconds = Math.floor(epochMs / 1000) * 1000;
  const offsetMs = Date.UTC(year, month - 1, day, hour, minute, second) - wholeSeconds;
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, weekday, minuteOfDay: hour * 60 + minute, offsetMs };
}

/** Local wall-clock date plus minute of day resolved to its epoch instant. */
function zoneOffsetMsAt(timezone: string, epochMs: number): number {
  return zonedFreezeClockAt(timezone, epochMs).offsetMs;
}

/**
 * Epoch ms of a local wall-clock minute of day. Resolving the offset twice
 * settles the end across a daylight saving transition: the first pass reads
 * the offset at the wall time and the second re-reads it at the candidate.
 */
function zonedFreezeWindowEnd(
  timezone: string,
  clock: ZonedFreezeClock,
  endMinute: number,
): number {
  const wall = Date.UTC(clock.year, clock.month - 1, clock.day) + endMinute * MS_PER_MINUTE;
  const candidate = wall - zoneOffsetMsAt(timezone, wall);
  return wall - zoneOffsetMsAt(timezone, candidate);
}

/**
 * Epoch ms at which the freeze window covering `now` ends, or `null` when no
 * window covers that instant. Weekly windows are evaluated against the week
 * day and minute of day of the instant, in UTC or in the window's IANA time
 * zone; dated windows compare epoch ms directly. Overlapping windows report the
 * latest end.
 */
export function extensionReleaseGateFrozenUntil(
  windows: readonly ExtensionReleaseGateFreezeWindow[],
  now: number,
  slotId?: string,
): number | null {
  if (windows.length === 0) return null;
  const instant = new Date(now);
  const day = instant.getUTCDay();
  const minuteOfDay = instant.getUTCHours() * 60 + instant.getUTCMinutes();
  const dayStart = Date.UTC(
    instant.getUTCFullYear(),
    instant.getUTCMonth(),
    instant.getUTCDate(),
  );
  let until: number | null = null;
  for (const window of windows) {
    if (slotId !== undefined && window.slots !== undefined && !window.slots.includes(slotId)) {
      continue;
    }
    let end: number;
    if ('startAt' in window) {
      if (now < window.startAt || now >= window.endAt) continue;
      end = window.endAt;
    } else if (window.timezone === undefined) {
      if (!window.days.includes(day)) continue;
      if (minuteOfDay < window.startMinute || minuteOfDay >= window.endMinute) continue;
      end = dayStart + window.endMinute * MS_PER_MINUTE;
    } else {
      const clock = zonedFreezeClockAt(window.timezone, now);
      if (!window.days.includes(clock.weekday)) continue;
      if (clock.minuteOfDay < window.startMinute || clock.minuteOfDay >= window.endMinute) {
        continue;
      }
      end = zonedFreezeWindowEnd(window.timezone, clock, window.endMinute);
    }
    if (until === null || end > until) until = end;
  }
  return until;
}

/** Serialize one resolved conditional rule into its summary view. */
export function summarizeExtensionReleaseGateRule(
  rule: ResolvedExtensionReleaseGateRule,
): ExtensionReleaseGateRuleSummary {
  return {
    actions: [...rule.actions],
    slots: [...rule.slots],
    ...(rule.minMajorDelta === undefined ? {} : { minMajorDelta: rule.minMajorDelta }),
    ...(rule.toMajorAtLeast === undefined ? {} : { toMajorAtLeast: rule.toMajorAtLeast }),
    ...(rule.entryPatterns === undefined ? {} : { entryPatterns: [...rule.entryPatterns] }),
    ...(rule.fromEntryPatterns === undefined
      ? {}
      : { fromEntryPatterns: [...rule.fromEntryPatterns] }),
    ...(rule.condition === undefined ? {} : { condition: rule.condition.source }),
    quorum: rule.quorum,
    ...(rule.ttlMs === undefined ? {} : { ttlMs: rule.ttlMs }),
    ...(rule.freezeWindows === undefined
      ? {}
      : { freezeWindows: rule.freezeWindows.map(cloneExtensionReleaseGateFreezeWindow) }),
  };
}

/**
 * Merge the enabled managed freeze windows of the shared ledger into the
 * static policy. Disabled managed windows and archived windows never
 * participate. The input policy is returned unchanged when no managed window
 * is enabled.
 */
export function applyExtensionReleaseGateManagedWindows(
  policy: ResolvedExtensionReleaseGatePolicy,
  managed: readonly {
    readonly enabled: boolean;
    readonly window: ExtensionReleaseGateFreezeWindow;
  }[],
): ResolvedExtensionReleaseGatePolicy {
  const enabled = managed
    .filter((record) => record.enabled)
    .map((record) => cloneExtensionReleaseGateFreezeWindow(record.window));
  if (enabled.length === 0) return policy;
  return { ...policy, freezeWindows: [...policy.freezeWindows, ...enabled] };
}

/**
 * Aggregate the static policy, its conditional rules and the shared managed
 * freeze window ledger into one effective policy view. `archivedCount` is the
 * number of archived managed windows retained by the ledger at `now`.
 */
export function summarizeExtensionReleaseGateEffectivePolicy(
  policy: ResolvedExtensionReleaseGatePolicy,
  managed: readonly {
    readonly enabled: boolean;
    readonly window: ExtensionReleaseGateFreezeWindow;
  }[],
  archivedCount: number,
  now: number,
): ExtensionReleaseGateEffectivePolicy {
  const effective = applyExtensionReleaseGateManagedWindows(policy, managed);
  let ruleWindows = 0;
  for (const rule of policy.rules) ruleWindows += rule.freezeWindows?.length ?? 0;
  return {
    actions: [...effective.actions],
    slots: [...effective.slots],
    quorum: effective.quorum,
    ttlMs: effective.ttlMs ?? null,
    remindBeforeMs: effective.remindBeforeMs ?? null,
    escalations: effective.escalations.map((step) => ({ beforeMs: step.beforeMs })),
    freezeWindows: effective.freezeWindows.map(cloneExtensionReleaseGateFreezeWindow),
    rules: effective.rules.map(summarizeExtensionReleaseGateRule),
    sources: {
      policyWindows: policy.freezeWindows.length,
      ruleWindows,
      managedWindows: managed.length,
      enabledManagedWindows: managed.filter((record) => record.enabled).length,
      archivedWindows: archivedCount,
      rules: policy.rules.length,
    },
    frozenUntil: extensionReleaseGateFrozenUntil(effective.freezeWindows, now),
  };
}

function parseGateRule(value: unknown, path: string): ResolvedExtensionReleaseGateRule {
  if (!isPlainObject(value)) {
    throw new ConfigError(
      path,
      'must be an object with optional "actions", "slots", "minMajorDelta", "toMajorAtLeast", "entryPatterns", "fromEntryPatterns", "condition", "quorum", "ttlMs" and "freezeWindows" fields',
    );
  }
  for (const key of Object.keys(value)) {
    if (!RULE_KEYS.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported release gate rule field');
    }
  }
  if (
    value['actions'] === undefined &&
    value['slots'] === undefined &&
    value['minMajorDelta'] === undefined &&
    value['toMajorAtLeast'] === undefined &&
    value['entryPatterns'] === undefined &&
    value['fromEntryPatterns'] === undefined &&
    value['condition'] === undefined
  ) {
    throw new ConfigError(
      path,
      'must constrain at least one of actions, slots, minMajorDelta, toMajorAtLeast, entryPatterns, fromEntryPatterns or condition',
    );
  }
  const actions =
    value['actions'] === undefined
      ? EXTENSION_RELEASE_GATE_ACTIONS
      : parseGateActions(value['actions'], `${path}.actions`);
  const slots =
    value['slots'] === undefined
      ? Object.freeze([])
      : parseGateSlots(value['slots'], `${path}.slots`, true);
  let minMajorDelta: number | undefined;
  if (value['minMajorDelta'] !== undefined) {
    const raw = value['minMajorDelta'];
    if (
      typeof raw !== 'number' ||
      !Number.isSafeInteger(raw) ||
      raw < 1 ||
      raw > MAX_EXTENSION_RELEASE_GATE_MAJOR
    ) {
      throw new ConfigError(
        `${path}.minMajorDelta`,
        `must be an integer between 1 and ${MAX_EXTENSION_RELEASE_GATE_MAJOR}`,
      );
    }
    minMajorDelta = raw;
  }
  let toMajorAtLeast: number | undefined;
  if (value['toMajorAtLeast'] !== undefined) {
    const raw = value['toMajorAtLeast'];
    if (
      typeof raw !== 'number' ||
      !Number.isSafeInteger(raw) ||
      raw < 0 ||
      raw > MAX_EXTENSION_RELEASE_GATE_MAJOR
    ) {
      throw new ConfigError(
        `${path}.toMajorAtLeast`,
        `must be an integer between 0 and ${MAX_EXTENSION_RELEASE_GATE_MAJOR}`,
      );
    }
    toMajorAtLeast = raw;
  }
  const entryPatterns =
    value['entryPatterns'] === undefined
      ? undefined
      : parseGateEntryPatterns(value['entryPatterns'], `${path}.entryPatterns`);
  const fromEntryPatterns =
    value['fromEntryPatterns'] === undefined
      ? undefined
      : parseGateEntryPatterns(value['fromEntryPatterns'], `${path}.fromEntryPatterns`);
  const condition =
    value['condition'] === undefined
      ? undefined
      : parseReleaseGateCondition(value['condition'], `${path}.condition`);
  const quorum =
    value['quorum'] === undefined ? 1 : parseGateQuorum(value['quorum'], `${path}.quorum`);
  const ttlMs =
    value['ttlMs'] === undefined ? undefined : parseGateTtl(value['ttlMs'], `${path}.ttlMs`);
  const freezeWindows =
    value['freezeWindows'] === undefined
      ? undefined
      : parseGateFreezeWindows(value['freezeWindows'], `${path}.freezeWindows`);
  return Object.freeze({
    actions,
    slots,
    ...(minMajorDelta === undefined ? {} : { minMajorDelta }),
    ...(toMajorAtLeast === undefined ? {} : { toMajorAtLeast }),
    ...(entryPatterns === undefined ? {} : { entryPatterns }),
    ...(fromEntryPatterns === undefined ? {} : { fromEntryPatterns }),
    ...(condition === undefined ? {} : { condition }),
    quorum,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(freezeWindows === undefined ? {} : { freezeWindows }),
  });
}

/**
 * Validate and normalize one release gate policy. Unknown keys, empty lists,
 * repeated entries and foreign action names are refused with `ConfigError` at
 * the supplied field path instead of being silently dropped. Conditional
 * rules validate the same way under `rules[i]`.
 */
export function parseExtensionReleaseGatePolicy(
  value: unknown,
  field = 'extensionReleases.gate',
): ResolvedExtensionReleaseGatePolicy {
  if (!isPlainObject(value)) {
    throw new ConfigError(
      field,
      'must be an object with optional "actions", "slots", "quorum", "ttlMs", "remindBeforeMs", "escalations", "freezeWindows" and "rules" fields',
    );
  }
  for (const key of Object.keys(value)) {
    if (!POLICY_KEYS.has(key)) {
      throw new ConfigError(`${field}.${key}`, 'is not a supported release gate field');
    }
  }
  const actions =
    value['actions'] === undefined
      ? EXTENSION_RELEASE_GATE_ACTIONS
      : parseGateActions(value['actions'], `${field}.actions`);
  const slots =
    value['slots'] === undefined
      ? Object.freeze([])
      : parseGateSlots(value['slots'], `${field}.slots`, false);
  const quorum =
    value['quorum'] === undefined ? 1 : parseGateQuorum(value['quorum'], `${field}.quorum`);
  const ttlMs =
    value['ttlMs'] === undefined ? undefined : parseGateTtl(value['ttlMs'], `${field}.ttlMs`);
  const remindBeforeMs =
    value['remindBeforeMs'] === undefined
      ? undefined
      : parseGateTtl(value['remindBeforeMs'], `${field}.remindBeforeMs`);
  const escalations =
    value['escalations'] === undefined
      ? Object.freeze([])
      : parseGateEscalations(value['escalations'], `${field}.escalations`);
  const freezeWindows =
    value['freezeWindows'] === undefined
      ? Object.freeze([])
      : parseGateFreezeWindows(value['freezeWindows'], `${field}.freezeWindows`);
  let rules: readonly ResolvedExtensionReleaseGateRule[] = Object.freeze([]);
  if (value['rules'] !== undefined) {
    const raw = value['rules'];
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new ConfigError(`${field}.rules`, 'must be a non-empty array of rules');
    }
    if (raw.length > MAX_EXTENSION_RELEASE_GATE_RULES) {
      throw new ConfigError(
        `${field}.rules`,
        `must contain at most ${MAX_EXTENSION_RELEASE_GATE_RULES} rules`,
      );
    }
    rules = Object.freeze(
      raw.map((entry, index) => parseGateRule(entry, `${field}.rules[${index}]`)),
    );
  }
  return Object.freeze({
    actions,
    slots,
    quorum,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(remindBeforeMs === undefined ? {} : { remindBeforeMs }),
    escalations,
    freezeWindows,
    rules,
  });
}

/** Validate the optional `retry` budget, materializing its defaults. */
export function parseExtensionReleaseGateRetryPolicy(
  value: unknown,
  path: string,
): ResolvedExtensionReleaseGateRetryPolicy {
  if (value === undefined || value === null) {
    return Object.freeze({
      maxAttempts: DEFAULT_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS,
      backoffMs: DEFAULT_EXTENSION_RELEASE_GATE_RETRY_BACKOFF_MS,
    });
  }
  if (!isPlainObject(value)) {
    throw new ConfigError(
      path,
      'must be an object with optional "maxAttempts" and "backoffMs" fields',
    );
  }
  for (const key of Object.keys(value)) {
    if (!RETRY_KEYS.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported retry field');
    }
  }
  const rawAttempts = value['maxAttempts'];
  let maxAttempts = DEFAULT_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS;
  if (rawAttempts !== undefined) {
    if (
      typeof rawAttempts !== 'number' ||
      !Number.isInteger(rawAttempts) ||
      rawAttempts < 1 ||
      rawAttempts > MAX_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS
    ) {
      throw new ConfigError(
        `${path}.maxAttempts`,
        `must be an integer in [1, ${MAX_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS}]`,
      );
    }
    maxAttempts = rawAttempts;
  }
  const rawBackoff = value['backoffMs'];
  let backoffMs = DEFAULT_EXTENSION_RELEASE_GATE_RETRY_BACKOFF_MS;
  if (rawBackoff !== undefined) {
    if (
      typeof rawBackoff !== 'number' ||
      !Number.isInteger(rawBackoff) ||
      rawBackoff < 0 ||
      rawBackoff > MAX_EXTENSION_RELEASE_GATE_RETRY_BACKOFF_MS
    ) {
      throw new ConfigError(
        `${path}.backoffMs`,
        `must be an integer in [0, ${MAX_EXTENSION_RELEASE_GATE_RETRY_BACKOFF_MS}]`,
      );
    }
    backoffMs = rawBackoff;
  }
  return Object.freeze({ maxAttempts, backoffMs });
}

/** Validate the optional dead-letter automatic redrive policy, materializing defaults. */
export function parseExtensionReleaseGateDeadLetterRedrivePolicy(
  value: unknown,
  path: string,
): ResolvedExtensionReleaseGateDeadLetterRedrivePolicy | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw new ConfigError(
      path,
      'must be an object with optional "delayMs", "maxRedrives", "backoffMultiplier" and "maxDelayMs" fields',
    );
  }
  for (const key of Object.keys(value)) {
    if (
      key !== 'delayMs' &&
      key !== 'maxRedrives' &&
      key !== 'backoffMultiplier' &&
      key !== 'maxDelayMs'
    ) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported dead-letter redrive field');
    }
  }
  const rawDelay = value['delayMs'];
  let delayMs = DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS;
  if (rawDelay !== undefined) {
    if (
      typeof rawDelay !== 'number' ||
      !Number.isInteger(rawDelay) ||
      rawDelay < 0 ||
      rawDelay > MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS
    ) {
      throw new ConfigError(
        `${path}.delayMs`,
        `must be an integer in [0, ${MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS}]`,
      );
    }
    delayMs = rawDelay;
  }
  const rawMax = value['maxRedrives'];
  let maxRedrives = DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES;
  if (rawMax !== undefined) {
    if (
      typeof rawMax !== 'number' ||
      !Number.isInteger(rawMax) ||
      rawMax < 1 ||
      rawMax > MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES
    ) {
      throw new ConfigError(
        `${path}.maxRedrives`,
        `must be an integer in [1, ${MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES}]`,
      );
    }
    maxRedrives = rawMax;
  }
  const rawMultiplier = value['backoffMultiplier'];
  let backoffMultiplier = DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_MULTIPLIER;
  if (rawMultiplier !== undefined) {
    if (
      typeof rawMultiplier !== 'number' ||
      !Number.isInteger(rawMultiplier) ||
      rawMultiplier < 1 ||
      rawMultiplier > MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_MULTIPLIER
    ) {
      throw new ConfigError(
        `${path}.backoffMultiplier`,
        `must be an integer in [1, ${MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_MULTIPLIER}]`,
      );
    }
    backoffMultiplier = rawMultiplier;
  }
  const rawMaxDelay = value['maxDelayMs'];
  let maxDelayMs = DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_MAX_DELAY_MS;
  if (rawMaxDelay !== undefined) {
    if (
      typeof rawMaxDelay !== 'number' ||
      !Number.isInteger(rawMaxDelay) ||
      rawMaxDelay < 0 ||
      rawMaxDelay > MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS
    ) {
      throw new ConfigError(
        `${path}.maxDelayMs`,
        `must be an integer in [0, ${MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS}]`,
      );
    }
    maxDelayMs = rawMaxDelay;
  }
  return Object.freeze({ delayMs, maxRedrives, backoffMultiplier, maxDelayMs });
}

/**
 * Delay in ms before the next automatic redrive after `spentRedrives` already
 * spent: `delayMs * backoffMultiplier ** spentRedrives`, capped at `maxDelayMs`.
 * Iterative clamping keeps the result exact and overflow-free for every
 * allowed policy and budget.
 */
export function extensionReleaseGateRedriveDelay(
  policy: ResolvedExtensionReleaseGateDeadLetterRedrivePolicy,
  spentRedrives: number,
): number {
  let delay = Math.min(policy.delayMs, policy.maxDelayMs);
  for (let index = 0; index < spentRedrives; index += 1) {
    delay = Math.min(delay * policy.backoffMultiplier, policy.maxDelayMs);
  }
  return delay;
}

/** Validate one webhook broadcast message template at configuration time. */
export function parseExtensionReleaseGateWebhookTemplate(
  value: unknown,
  path: string,
): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_EXTENSION_RELEASE_GATE_WEBHOOK_TEMPLATE_LENGTH
  ) {
    throw new ConfigError(
      path,
      `must be a non-empty string of at most ${MAX_EXTENSION_RELEASE_GATE_WEBHOOK_TEMPLATE_LENGTH} characters`,
    );
  }
  let cursor = 0;
  const placeholderPattern = /\{\{([A-Za-z][A-Za-z0-9]*)\}\}/g;
  let match: RegExpExecArray | null = placeholderPattern.exec(value);
  while (match !== null) {
    const between = value.slice(cursor, match.index);
    if (between.includes('{{') || between.includes('}}')) {
      throw new ConfigError(path, `has a malformed placeholder near index ${cursor}`);
    }
    const name = match[1]!;
    if (!(EXTENSION_RELEASE_GATE_WEBHOOK_TEMPLATE_PLACEHOLDERS as readonly string[]).includes(name)) {
      throw new ConfigError(`${path}`, `references unknown placeholder ${name}`);
    }
    cursor = match.index + match[0].length;
    match = placeholderPattern.exec(value);
  }
  const rest = value.slice(cursor);
  if (rest.includes('{{') || rest.includes('}}')) {
    throw new ConfigError(path, `has a malformed placeholder near index ${cursor}`);
  }
  return value;
}

/** Webhook fields a broadcast message template may interpolate. */
export interface ExtensionReleaseGateWebhookTemplateData {
  readonly approvalId: string;
  readonly slotId: string;
  readonly action: ExtensionReleaseGateAction;
  readonly fromVersion: string | null;
  readonly fromEntry: string | null;
  readonly toVersion: string;
  readonly toEntry: string;
  readonly requestedAt: number;
  readonly expiresAt: number | null;
  readonly quorum: number;
  readonly signoffs: number;
}

/** Render a validated webhook broadcast template against one webhook payload. */
export function renderExtensionReleaseGateWebhookTemplate(
  template: string,
  webhook: ExtensionReleaseGateWebhookTemplateData,
): string {
  return template.replace(/\{\{([A-Za-z][A-Za-z0-9]*)\}\}/g, (_match, name: string) => {
    const values: Readonly<Record<string, string | number | null>> = {
      approvalId: webhook.approvalId,
      slotId: webhook.slotId,
      action: webhook.action,
      fromVersion: webhook.fromVersion,
      fromEntry: webhook.fromEntry,
      toVersion: webhook.toVersion,
      toEntry: webhook.toEntry,
      requestedAt: webhook.requestedAt,
      expiresAt: webhook.expiresAt,
      quorum: webhook.quorum,
      signoffs: webhook.signoffs,
    };
    const value = values[name];
    return value === null ? '' : String(value);
  });
}

/** Hex HMAC-SHA256 of the timestamp, a dot, and the JSON webhook payload. */
export function signExtensionReleaseGateWebhook(
  secret: string,
  timestamp: number,
  payload: object,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${JSON.stringify(payload)}`)
    .digest('hex');
}

/** Constant-time verification of one outbound webhook signature. */
export function verifyExtensionReleaseGateWebhookSignature(
  secret: string,
  timestamp: number,
  payload: object,
  signature: string,
): boolean {
  const expected = createHash('sha256')
    .update(signExtensionReleaseGateWebhook(secret, timestamp, payload))
    .digest();
  const presented = createHash('sha256').update(signature).digest();
  return timingSafeEqual(expected, presented);
}

/** Deep-clone one durable signing key revocation record. */
export function cloneExtensionReleaseSigningKeyRevocation(
  record: ExtensionReleaseSigningKeyRevocation,
): ExtensionReleaseSigningKeyRevocation {
  return {
    keyId: record.keyId,
    revokedAt: record.revokedAt,
    ...(record.reason === undefined ? {} : { reason: record.reason }),
  };
}

function validateSignatureToleranceMs(value: unknown, path: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_EXTENSION_RELEASE_GATE_SIGNATURE_TOLERANCE_MS
  ) {
    throw new ConfigError(
      path,
      `must be an integer in [0, ${MAX_EXTENSION_RELEASE_GATE_SIGNATURE_TOLERANCE_MS}]`,
    );
  }
  return value;
}

/**
 * Validate the optional signature timestamp tolerance: a number of ms, an
 * object `{ toleranceMs? }`, or `null`/`undefined` for the default 300000 ms.
 */
export function parseExtensionReleaseGateSignatureTolerancePolicy(
  value: unknown,
  path: string,
): number {
  if (value === undefined || value === null) {
    return DEFAULT_EXTENSION_RELEASE_GATE_SIGNATURE_TOLERANCE_MS;
  }
  if (typeof value === 'number') return validateSignatureToleranceMs(value, path);
  if (!isPlainObject(value)) {
    throw new ConfigError(
      path,
      'must be a number, an object with optional "toleranceMs", or null',
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== 'toleranceMs') {
      throw new ConfigError(`${path}.${key}`, 'is not a supported signature tolerance field');
    }
  }
  const raw = value['toleranceMs'];
  return raw === undefined
    ? DEFAULT_EXTENSION_RELEASE_GATE_SIGNATURE_TOLERANCE_MS
    : validateSignatureToleranceMs(raw, `${path}.toleranceMs`);
}

function isSigningKeyExpired(key: ExtensionReleaseGateWebhookSigningKey, now: number): boolean {
  return key.expiresAt !== undefined && now >= key.expiresAt;
}

/**
 * Pick the first configured signing key that is neither revoked nor expired at
 * `now`. Rotation lists are ordered, so an expired or revoked active key falls
 * through to the next usable key; `null` means no key may sign right now.
 */
export function selectExtensionReleaseGateSigningKey(
  signing: ResolvedExtensionReleaseGateWebhookSigning,
  now: number,
  revokedKeyIds: readonly string[] = [],
): ExtensionReleaseGateWebhookSigningKey | null {
  for (const key of signing.keys) {
    if (revokedKeyIds.includes(key.id)) continue;
    if (isSigningKeyExpired(key, now)) continue;
    return key;
  }
  return null;
}

/**
 * Summarize configured signing keys at `now`: revoked keys are `revoked`,
 * expired keys are `expired`, the first remaining usable key is `active` and
 * the other usable keys stay `standby` for receiver-side rotation.
 */
export function summarizeExtensionReleaseGateSigningKeys(
  signing: ResolvedExtensionReleaseGateWebhookSigning | null,
  now: number,
  revokedKeyIds: readonly string[] = [],
): readonly ExtensionReleaseGateSigningKeySummary[] {
  if (signing === null) return [];
  let activeSeen = false;
  const summaries: ExtensionReleaseGateSigningKeySummary[] = [];
  for (const key of signing.keys) {
    let status: ExtensionReleaseGateSigningKeyStatus;
    if (revokedKeyIds.includes(key.id)) {
      status = 'revoked';
    } else if (isSigningKeyExpired(key, now)) {
      status = 'expired';
    } else if (!activeSeen) {
      status = 'active';
      activeSeen = true;
    } else {
      status = 'standby';
    }
    summaries.push({ id: key.id, status, expiresAt: key.expiresAt ?? null });
  }
  return summaries;
}

/**
 * Verify one outbound webhook delivery against configured keys, revocations,
 * per-key expiry and a timestamp tolerance window. Checks run in a fixed order
 * so callers receive the first failing reason: algorithm, timestamp shape, key
 * lookup, revocation, expiry, clock skew, then the constant-time HMAC check.
 */
export function verifyExtensionReleaseGateWebhook(
  input: ExtensionReleaseGateWebhookVerificationInput,
): ExtensionReleaseGateSignatureVerification {
  const toleranceMs = validateSignatureToleranceMs(
    input.toleranceMs ?? DEFAULT_EXTENSION_RELEASE_GATE_SIGNATURE_TOLERANCE_MS,
    'verification.toleranceMs',
  );
  const { signature, payload } = input;
  if ((signature.algorithm as string) !== 'hmac-sha256') {
    return { ok: false, reason: 'unsupported-algorithm' };
  }
  if (!Number.isSafeInteger(signature.timestamp)) {
    return { ok: false, reason: 'invalid-signature' };
  }
  const key = input.signing.keys.find((candidate) => candidate.id === signature.keyId);
  if (key === undefined) return { ok: false, reason: 'unknown-key' };
  if ((input.revokedKeyIds ?? []).includes(key.id)) {
    return { ok: false, reason: 'key-revoked' };
  }
  if (isSigningKeyExpired(key, input.now)) {
    return { ok: false, reason: 'key-expired' };
  }
  if (signature.timestamp > input.now + toleranceMs) {
    return { ok: false, reason: 'future-timestamp' };
  }
  if (input.now - signature.timestamp > toleranceMs) {
    return { ok: false, reason: 'stale-timestamp' };
  }
  if (
    !verifyExtensionReleaseGateWebhookSignature(
      key.secret,
      signature.timestamp,
      payload,
      signature.signature,
    )
  ) {
    return { ok: false, reason: 'invalid-signature' };
  }
  return { ok: true, reason: null };
}

/**
 * Validate the optional outbound webhook signing option: a bare secret, one
 * `{ id?, secret }` key, or a rotation list of at most 8 distinct keys. The
 * first key is the active signer; the remaining keys stay accepted by external
 * receivers during a rotation grace period.
 */
export function parseExtensionReleaseGateWebhookSigning(
  value: unknown,
  path: string,
): ResolvedExtensionReleaseGateWebhookSigning | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    if (value.length === 0 || value.length > MAX_EXTENSION_RELEASE_GATE_SIGNING_SECRET_LENGTH) {
      throw new ConfigError(
        path,
        `must be a non-empty string of at most ${MAX_EXTENSION_RELEASE_GATE_SIGNING_SECRET_LENGTH} characters`,
      );
    }
    const key = Object.freeze({
      id: DEFAULT_EXTENSION_RELEASE_GATE_SIGNING_KEY_ID,
      secret: value,
    });
    return Object.freeze({ activeKeyId: key.id, keys: Object.freeze([key]) });
  }
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0 || list.length > MAX_EXTENSION_RELEASE_GATE_SIGNING_KEYS) {
    throw new ConfigError(
      path,
      `must be a string, a signing key object, or a non-empty array of at most ${MAX_EXTENSION_RELEASE_GATE_SIGNING_KEYS} keys`,
    );
  }
  const keys: ExtensionReleaseGateWebhookSigningKey[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of list.entries()) {
    const entryPath = Array.isArray(value) ? `${path}[${index}]` : path;
    if (!isPlainObject(entry)) {
      throw new ConfigError(
        entryPath,
        'must be an object with "secret" and optional "id" and "expiresAt" fields',
      );
    }
    for (const field of Object.keys(entry)) {
      if (field !== 'id' && field !== 'secret' && field !== 'expiresAt') {
        throw new ConfigError(`${entryPath}.${field}`, 'is not a supported signing key field');
      }
    }
    const secret = entry['secret'];
    if (
      !isNonEmptyString(secret) ||
      secret.length > MAX_EXTENSION_RELEASE_GATE_SIGNING_SECRET_LENGTH
    ) {
      throw new ConfigError(
        `${entryPath}.secret`,
        `must be a non-empty string of at most ${MAX_EXTENSION_RELEASE_GATE_SIGNING_SECRET_LENGTH} characters`,
      );
    }
    const rawExpiresAt = entry['expiresAt'];
    let expiresAt: number | undefined;
    if (rawExpiresAt !== undefined) {
      if (!isSafeNonNegativeInteger(rawExpiresAt)) {
        throw new ConfigError(
          `${entryPath}.expiresAt`,
          'must be a non-negative integer epoch time in ms',
        );
      }
      expiresAt = rawExpiresAt;
    }
    const rawId = entry['id'];
    let id = DEFAULT_EXTENSION_RELEASE_GATE_SIGNING_KEY_ID;
    if (rawId !== undefined) {
      if (typeof rawId !== 'string' || !SIGNING_KEY_ID_PATTERN.test(rawId)) {
        throw new ConfigError(`${entryPath}.id`, `must match ${SIGNING_KEY_ID_PATTERN.source}`);
      }
      id = rawId;
    }
    if (seen.has(id)) {
      throw new ConfigError(`${entryPath}.id`, `must not repeat key id ${id}`);
    }
    seen.add(id);
    keys.push(Object.freeze({ id, secret, ...(expiresAt === undefined ? {} : { expiresAt }) }));
  }
  return Object.freeze({ activeKeyId: keys[0]!.id, keys: Object.freeze(keys) });
}

const DEAD_LETTER_REPLAY_KEYS = new Set(['recipient']);

/** Validate the required `{ recipient }` body of a dead-letter replay request. */
export function parseExtensionReleaseGateDeadLetterReplayBody(
  body: unknown,
): ExtensionReleaseGateDeadLetterReplayBody {
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!DEAD_LETTER_REPLAY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const recipient = body['recipient'];
  if (
    typeof recipient !== 'number' ||
    !Number.isSafeInteger(recipient) ||
    recipient < 0 ||
    recipient >= MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS
  ) {
    invalid(
      `body.recipient must be an integer in [0, ${MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS - 1}]`,
    );
  }
  return { recipient };
}

/** Validate the optional `{ decidedBy, reason }` body of an approval decision. */
export function parseExtensionReleaseGateDecisionBody(
  body: unknown,
): ExtensionReleaseGateDecisionBody {
  if (body === undefined) return {};
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!DECISION_BODY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const decidedBy = parseOptionalDecidedBy(body['decidedBy']);
  const reason = parseOptionalReason(body['reason']);
  return {
    ...(decidedBy === undefined ? {} : { decidedBy }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function parseQuorumDecisionValue(value: unknown): 'approve' | 'reject' {
  if (value !== 'approve' && value !== 'reject') {
    invalid('body.decision must be approve or reject');
  }
  return value;
}

/** Validate the closed `{ approvalId, decision, decidedBy?, reason? }` body of a quorum proposal. */
export function parseExtensionReleaseGateQuorumDecisionBody(
  body: unknown,
): ExtensionReleaseGateQuorumDecisionBody {
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!QUORUM_DECISION_BODY_KEYS.has(key)) {
      invalid(`body.${key} is not a supported field`);
    }
  }
  const approvalId = body['approvalId'];
  if (!isNonEmptyString(approvalId) || approvalId.length > MAX_APPROVAL_ID_LENGTH) {
    invalid(
      `body.approvalId must be a non-empty string of at most ${MAX_APPROVAL_ID_LENGTH} characters`,
    );
  }
  const decision = parseQuorumDecisionValue(body['decision']);
  const decidedBy = parseOptionalDecidedBy(body['decidedBy']);
  const reason = parseOptionalReason(body['reason']);
  return {
    approvalId,
    decision,
    ...(decidedBy === undefined ? {} : { decidedBy }),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** Validate the closed `{ decision, reason? }` body of one quorum vote. */
export function parseExtensionReleaseGateQuorumVoteBody(
  body: unknown,
): ExtensionReleaseGateQuorumVoteBody {
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!QUORUM_VOTE_BODY_KEYS.has(key)) {
      invalid(`body.${key} is not a supported field`);
    }
  }
  const decision = parseQuorumDecisionValue(body['decision']);
  const reason = parseOptionalReason(body['reason']);
  return {
    decision,
    ...(reason === undefined ? {} : { reason }),
  };
}

/** Decode and validate the JSON payload carried by a committed quorum proposal. */
export function parseExtensionReleaseGateQuorumProposalPayload(
  payload: string,
): ExtensionReleaseGateQuorumDecisionBody {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    invalid('quorum proposal payload must be valid JSON');
  }
  return parseExtensionReleaseGateQuorumDecisionBody(parsed);
}

function isCallbackDecision(value: unknown): value is ExtensionReleaseGateCallbackDecision {
  return (
    typeof value === 'string' &&
    (EXTENSION_RELEASE_GATE_CALLBACK_DECISIONS as readonly string[]).includes(value)
  );
}

function parseOptionalDecidedBy(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isNonEmptyString(value) || value.length > MAX_DECIDED_BY_LENGTH) {
    invalid(
      `body.decidedBy must be a non-empty string of at most ${MAX_DECIDED_BY_LENGTH} characters`,
    );
  }
  return value;
}

function parseOptionalReason(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isNonEmptyString(value) || value.length > MAX_REASON_LENGTH) {
    invalid(`body.reason must be a non-empty string of at most ${MAX_REASON_LENGTH} characters`);
  }
  return value;
}

/** Validate the required `{ callbackId, decision }` body of an external approval callback. */
export function parseExtensionReleaseGateCallbackBody(
  body: unknown,
): ExtensionReleaseGateCallbackBody {
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!CALLBACK_BODY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const callbackId = body['callbackId'];
  if (!isNonEmptyString(callbackId) || callbackId.length > MAX_ID_LENGTH) {
    invalid(
      `body.callbackId must be a non-empty string of at most ${MAX_ID_LENGTH} characters`,
    );
  }
  const decision = body['decision'];
  if (!isCallbackDecision(decision)) invalid('body.decision must be approve or reject');
  const decidedBy = parseOptionalDecidedBy(body['decidedBy']);
  const reason = parseOptionalReason(body['reason']);
  return {
    callbackId,
    decision,
    ...(decidedBy === undefined ? {} : { decidedBy }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function cloneCallbackReceipt(
  receipt: ExtensionReleaseGateCallbackReceipt,
): ExtensionReleaseGateCallbackReceipt {
  return {
    callbackId: receipt.callbackId,
    decision: receipt.decision,
    receivedAt: receipt.receivedAt,
    ...(receipt.decidedBy === undefined ? {} : { decidedBy: receipt.decidedBy }),
    ...(receipt.reason === undefined ? {} : { reason: receipt.reason }),
  };
}

function cloneSignoff(signoff: ExtensionReleaseGateSignoff): ExtensionReleaseGateSignoff {
  return {
    ...(signoff.decidedBy === undefined ? {} : { decidedBy: signoff.decidedBy }),
    decidedAt: signoff.decidedAt,
    ...(signoff.reason === undefined ? {} : { reason: signoff.reason }),
  };
}

function cloneWebhookDelivery(
  delivery: ExtensionReleaseGateWebhookDelivery,
): ExtensionReleaseGateWebhookDelivery {
  return {
    recipient: delivery.recipient,
    attempts: delivery.attempts,
    ...(delivery.nextAttemptAt === undefined ? {} : { nextAttemptAt: delivery.nextAttemptAt }),
    ...(delivery.deliveredAt === undefined ? {} : { deliveredAt: delivery.deliveredAt }),
    ...(delivery.redrives === undefined ? {} : { redrives: delivery.redrives }),
  };
}

function cloneWebhookDeadLetter(
  letter: ExtensionReleaseGateWebhookDeadLetter,
): ExtensionReleaseGateWebhookDeadLetter {
  return {
    recipient: letter.recipient,
    attempts: letter.attempts,
    failedAt: letter.failedAt,
    ...(letter.nextRedriveAt === undefined ? {} : { nextRedriveAt: letter.nextRedriveAt }),
  };
}

function cloneEscalationRetry(
  retry: ExtensionReleaseGateEscalationRetry,
): ExtensionReleaseGateEscalationRetry {
  return {
    level: retry.level,
    attempts: retry.attempts,
    ...(retry.nextAttemptAt === undefined ? {} : { nextAttemptAt: retry.nextAttemptAt }),
  };
}

function cloneReminderDeadLetter(
  letter: ExtensionReleaseGateReminderDeadLetter,
): ExtensionReleaseGateReminderDeadLetter {
  return {
    attempts: letter.attempts,
    failedAt: letter.failedAt,
    ...(letter.nextRedriveAt === undefined ? {} : { nextRedriveAt: letter.nextRedriveAt }),
  };
}

function cloneEscalationDeadLetter(
  letter: ExtensionReleaseGateEscalationDeadLetter,
): ExtensionReleaseGateEscalationDeadLetter {
  return {
    level: letter.level,
    attempts: letter.attempts,
    failedAt: letter.failedAt,
    ...(letter.nextRedriveAt === undefined ? {} : { nextRedriveAt: letter.nextRedriveAt }),
  };
}

function cloneGateRecord(record: ExtensionReleaseGateRecord): ExtensionReleaseGateRecord {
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
    signoffs: record.signoffs.map(cloneSignoff),
    ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
    ...(record.remindedAt === undefined ? {} : { remindedAt: record.remindedAt }),
    ...(record.escalatedLevel === undefined
      ? {}
      : { escalatedLevel: record.escalatedLevel }),
    ...(record.escalatedAt === undefined ? {} : { escalatedAt: record.escalatedAt }),
    ...(record.webhookAt === undefined ? {} : { webhookAt: record.webhookAt }),
    ...(record.reminderRetry === undefined
      ? {}
      : {
          reminderRetry: {
            attempts: record.reminderRetry.attempts,
            ...(record.reminderRetry.nextAttemptAt === undefined
              ? {}
              : { nextAttemptAt: record.reminderRetry.nextAttemptAt }),
          },
        }),
    ...(record.escalationRetry === undefined
      ? {}
      : { escalationRetry: cloneEscalationRetry(record.escalationRetry) }),
    ...(record.reminderRedrives === undefined ? {} : { reminderRedrives: record.reminderRedrives }),
    ...(record.escalationRedrives === undefined
      ? {}
      : { escalationRedrives: record.escalationRedrives }),
    ...(record.reminderDeadLetter === undefined
      ? {}
      : { reminderDeadLetter: cloneReminderDeadLetter(record.reminderDeadLetter) }),
    ...(record.escalationDeadLetters === undefined
      ? {}
      : {
          escalationDeadLetters: record.escalationDeadLetters.map(cloneEscalationDeadLetter),
        }),
    ...(record.webhookDeliveries === undefined
      ? {}
      : { webhookDeliveries: record.webhookDeliveries.map(cloneWebhookDelivery) }),
    ...(record.webhookDeadLetters === undefined
      ? {}
      : { webhookDeadLetters: record.webhookDeadLetters.map(cloneWebhookDeadLetter) }),
    ...(record.callbackReceipts === undefined
      ? {}
      : { callbackReceipts: record.callbackReceipts.map(cloneCallbackReceipt) }),
    ...(record.decidedAt === undefined ? {} : { decidedAt: record.decidedAt }),
    ...(record.decidedBy === undefined ? {} : { decidedBy: record.decidedBy }),
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.error === undefined ? {} : { error: record.error }),
  };
}

function parseGateSignoff(value: unknown): ExtensionReleaseGateSignoff | null {
  if (!isPlainObject(value)) return null;
  const decidedBy = value['decidedBy'];
  const decidedAt = value['decidedAt'];
  const reason = value['reason'];
  if (!isSafeNonNegativeInteger(decidedAt)) return null;
  if (
    decidedBy !== undefined &&
    (!isNonEmptyString(decidedBy) || decidedBy.length > MAX_DECIDED_BY_LENGTH)
  ) {
    return null;
  }
  if (reason !== undefined && (!isNonEmptyString(reason) || reason.length > MAX_REASON_LENGTH)) {
    return null;
  }
  return {
    ...(decidedBy === undefined ? {} : { decidedBy }),
    decidedAt,
    ...(reason === undefined ? {} : { reason }),
  };
}

function parseGateSignoffs(value: unknown): ExtensionReleaseGateSignoff[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const signoffs: ExtensionReleaseGateSignoff[] = [];
  for (const raw of value) {
    const signoff = parseGateSignoff(raw);
    if (signoff === null) return null;
    signoffs.push(signoff);
  }
  return signoffs;
}

function parseGateCallbackReceipt(value: unknown): ExtensionReleaseGateCallbackReceipt | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!CALLBACK_RECEIPT_KEYS.has(key)) return null;
  }
  const callbackId = value['callbackId'];
  const decision = value['decision'];
  const receivedAt = value['receivedAt'];
  const decidedBy = value['decidedBy'];
  const reason = value['reason'];
  if (!isNonEmptyString(callbackId) || callbackId.length > MAX_ID_LENGTH) return null;
  if (!isCallbackDecision(decision)) return null;
  if (!isSafeNonNegativeInteger(receivedAt)) return null;
  if (
    decidedBy !== undefined &&
    (!isNonEmptyString(decidedBy) || decidedBy.length > MAX_DECIDED_BY_LENGTH)
  ) {
    return null;
  }
  if (reason !== undefined && (!isNonEmptyString(reason) || reason.length > MAX_REASON_LENGTH)) {
    return null;
  }
  return {
    callbackId,
    decision,
    receivedAt,
    ...(decidedBy === undefined ? {} : { decidedBy }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function parseGateCallbackReceipts(
  value: unknown,
): ExtensionReleaseGateCallbackReceipt[] | null | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_EXTENSION_RELEASE_GATE_CALLBACK_RECEIPTS
  ) {
    return null;
  }
  const receipts: ExtensionReleaseGateCallbackReceipt[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const receipt = parseGateCallbackReceipt(raw);
    if (receipt === null || seen.has(receipt.callbackId)) return null;
    seen.add(receipt.callbackId);
    receipts.push(receipt);
  }
  return receipts;
}

function parseGateDeliveryRetry(
  value: unknown,
  requestedAt: number,
): ExtensionReleaseGateDeliveryRetry | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (key !== 'attempts' && key !== 'nextAttemptAt') return null;
  }
  const attempts = value['attempts'];
  const nextAttemptAt = value['nextAttemptAt'];
  if (
    typeof attempts !== 'number' ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    attempts > MAX_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS
  ) {
    return null;
  }
  if (
    nextAttemptAt !== undefined &&
    (!isSafeNonNegativeInteger(nextAttemptAt) || nextAttemptAt < requestedAt)
  ) {
    return null;
  }
  return {
    attempts,
    ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
  };
}

function parseGateEscalationRetry(
  value: unknown,
  requestedAt: number,
): ExtensionReleaseGateEscalationRetry | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (key !== 'level' && key !== 'attempts' && key !== 'nextAttemptAt') return null;
  }
  const level = value['level'];
  const attempts = value['attempts'];
  const nextAttemptAt = value['nextAttemptAt'];
  if (
    typeof level !== 'number' ||
    !Number.isSafeInteger(level) ||
    level < 1 ||
    level > MAX_EXTENSION_RELEASE_GATE_ESCALATIONS
  ) {
    return null;
  }
  if (
    typeof attempts !== 'number' ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    attempts > MAX_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS
  ) {
    return null;
  }
  if (
    nextAttemptAt !== undefined &&
    (!isSafeNonNegativeInteger(nextAttemptAt) || nextAttemptAt < requestedAt)
  ) {
    return null;
  }
  return {
    level,
    attempts,
    ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
  };
}

function parseGateWebhookDelivery(
  value: unknown,
  requestedAt: number,
  expiresAt: number | undefined,
): ExtensionReleaseGateWebhookDelivery | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (
      key !== 'recipient' &&
      key !== 'attempts' &&
      key !== 'nextAttemptAt' &&
      key !== 'deliveredAt' &&
      key !== 'redrives'
    ) {
      return null;
    }
  }
  const recipient = value['recipient'];
  const attempts = value['attempts'];
  const nextAttemptAt = value['nextAttemptAt'];
  const deliveredAt = value['deliveredAt'];
  const redrives = value['redrives'];
  if (
    typeof recipient !== 'number' ||
    !Number.isSafeInteger(recipient) ||
    recipient < 0 ||
    recipient >= MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS
  ) {
    return null;
  }
  if (
    typeof attempts !== 'number' ||
    !Number.isSafeInteger(attempts) ||
    attempts < 0 ||
    attempts > MAX_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS
  ) {
    return null;
  }
  if (
    nextAttemptAt !== undefined &&
    (!isSafeNonNegativeInteger(nextAttemptAt) || nextAttemptAt < requestedAt)
  ) {
    return null;
  }
  if (
    deliveredAt !== undefined &&
    (!isSafeNonNegativeInteger(deliveredAt) ||
      deliveredAt < requestedAt ||
      (expiresAt !== undefined && deliveredAt > expiresAt))
  ) {
    return null;
  }
  if (nextAttemptAt !== undefined && deliveredAt !== undefined) return null;
  if (
    redrives !== undefined &&
    (typeof redrives !== 'number' ||
      !Number.isSafeInteger(redrives) ||
      redrives < 0 ||
      redrives > MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES)
  ) {
    return null;
  }
  return {
    recipient,
    attempts,
    ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
    ...(deliveredAt === undefined ? {} : { deliveredAt }),
    ...(redrives === undefined ? {} : { redrives }),
  };
}

function parseGateWebhookDeliveries(
  value: unknown,
  requestedAt: number,
  expiresAt: number | undefined,
): ExtensionReleaseGateWebhookDelivery[] | null | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS
  ) {
    return null;
  }
  const deliveries: ExtensionReleaseGateWebhookDelivery[] = [];
  const seen = new Set<number>();
  for (const raw of value) {
    const delivery = parseGateWebhookDelivery(raw, requestedAt, expiresAt);
    if (delivery === null || seen.has(delivery.recipient)) return null;
    seen.add(delivery.recipient);
    deliveries.push(delivery);
  }
  return deliveries;
}

function parseGateWebhookDeadLetter(
  value: unknown,
  requestedAt: number,
  expiresAt: number | undefined,
): ExtensionReleaseGateWebhookDeadLetter | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (
      key !== 'recipient' &&
      key !== 'attempts' &&
      key !== 'failedAt' &&
      key !== 'nextRedriveAt'
    ) {
      return null;
    }
  }
  const recipient = value['recipient'];
  const attempts = value['attempts'];
  const failedAt = value['failedAt'];
  const nextRedriveAt = value['nextRedriveAt'];
  if (
    typeof recipient !== 'number' ||
    !Number.isSafeInteger(recipient) ||
    recipient < 0 ||
    recipient >= MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS
  ) {
    return null;
  }
  if (
    typeof attempts !== 'number' ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    attempts > MAX_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS
  ) {
    return null;
  }
  if (
    !isSafeNonNegativeInteger(failedAt) ||
    failedAt < requestedAt ||
    (expiresAt !== undefined && failedAt > expiresAt)
  ) {
    return null;
  }
  if (
    nextRedriveAt !== undefined &&
    (!isSafeNonNegativeInteger(nextRedriveAt) ||
      nextRedriveAt < failedAt ||
      (expiresAt !== undefined && nextRedriveAt > expiresAt))
  ) {
    return null;
  }
  return {
    recipient,
    attempts,
    failedAt,
    ...(nextRedriveAt === undefined ? {} : { nextRedriveAt }),
  };
}

function parseGateWebhookDeadLetters(
  value: unknown,
  requestedAt: number,
  expiresAt: number | undefined,
): ExtensionReleaseGateWebhookDeadLetter[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_EXTENSION_RELEASE_GATE_DEAD_LETTERS) return null;
  const deadLetters: ExtensionReleaseGateWebhookDeadLetter[] = [];
  const seen = new Set<number>();
  for (const raw of value) {
    const letter = parseGateWebhookDeadLetter(raw, requestedAt, expiresAt);
    if (letter === null || seen.has(letter.recipient)) return null;
    seen.add(letter.recipient);
    deadLetters.push(letter);
  }
  return deadLetters;
}

function parseGateReminderDeadLetter(
  value: unknown,
  requestedAt: number,
  expiresAt: number | undefined,
): ExtensionReleaseGateReminderDeadLetter | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (key !== 'attempts' && key !== 'failedAt' && key !== 'nextRedriveAt') return null;
  }
  const attempts = value['attempts'];
  const failedAt = value['failedAt'];
  const nextRedriveAt = value['nextRedriveAt'];
  if (
    typeof attempts !== 'number' ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    attempts > MAX_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS
  ) {
    return null;
  }
  if (
    !isSafeNonNegativeInteger(failedAt) ||
    failedAt < requestedAt ||
    (expiresAt !== undefined && failedAt > expiresAt)
  ) {
    return null;
  }
  if (
    nextRedriveAt !== undefined &&
    (!isSafeNonNegativeInteger(nextRedriveAt) ||
      nextRedriveAt < failedAt ||
      (expiresAt !== undefined && nextRedriveAt > expiresAt))
  ) {
    return null;
  }
  return {
    attempts,
    failedAt,
    ...(nextRedriveAt === undefined ? {} : { nextRedriveAt }),
  };
}

function parseGateEscalationDeadLetter(
  value: unknown,
  requestedAt: number,
  expiresAt: number | undefined,
): ExtensionReleaseGateEscalationDeadLetter | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (key !== 'level' && key !== 'attempts' && key !== 'failedAt' && key !== 'nextRedriveAt') {
      return null;
    }
  }
  const level = value['level'];
  const attempts = value['attempts'];
  const failedAt = value['failedAt'];
  const nextRedriveAt = value['nextRedriveAt'];
  if (
    typeof level !== 'number' ||
    !Number.isSafeInteger(level) ||
    level < 1 ||
    level > MAX_EXTENSION_RELEASE_GATE_ESCALATIONS
  ) {
    return null;
  }
  if (
    typeof attempts !== 'number' ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    attempts > MAX_EXTENSION_RELEASE_GATE_RETRY_ATTEMPTS
  ) {
    return null;
  }
  if (
    !isSafeNonNegativeInteger(failedAt) ||
    failedAt < requestedAt ||
    (expiresAt !== undefined && failedAt > expiresAt)
  ) {
    return null;
  }
  if (
    nextRedriveAt !== undefined &&
    (!isSafeNonNegativeInteger(nextRedriveAt) ||
      nextRedriveAt < failedAt ||
      (expiresAt !== undefined && nextRedriveAt > expiresAt))
  ) {
    return null;
  }
  return {
    level,
    attempts,
    failedAt,
    ...(nextRedriveAt === undefined ? {} : { nextRedriveAt }),
  };
}

function parseGateEscalationDeadLetters(
  value: unknown,
  requestedAt: number,
  expiresAt: number | undefined,
): ExtensionReleaseGateEscalationDeadLetter[] | null {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_EXTENSION_RELEASE_GATE_ESCALATION_DEAD_LETTERS
  ) {
    return null;
  }
  const letters: ExtensionReleaseGateEscalationDeadLetter[] = [];
  const seen = new Set<number>();
  let previous = 0;
  for (const raw of value) {
    const letter = parseGateEscalationDeadLetter(raw, requestedAt, expiresAt);
    if (letter === null || seen.has(letter.level) || letter.level <= previous) return null;
    seen.add(letter.level);
    previous = letter.level;
    letters.push(letter);
  }
  return letters;
}

function parseGateRecord(value: unknown): ExtensionReleaseGateRecord | null {
  if (!isPlainObject(value)) return null;
  const id = value['id'];
  const slotId = value['slotId'];
  const action = value['action'];
  const fromVersion = value['fromVersion'];
  const fromEntry = value['fromEntry'];
  const toVersion = value['toVersion'];
  const toEntry = value['toEntry'];
  const requestedAt = value['requestedAt'];
  const state = value['state'];
  const quorum = value['quorum'];
  const expiresAt = value['expiresAt'];
  const remindedAt = value['remindedAt'];
  const escalatedLevel = value['escalatedLevel'];
  const escalatedAt = value['escalatedAt'];
  const webhookAt = value['webhookAt'];
  const reminderRetryRaw = value['reminderRetry'];
  const escalationRetryRaw = value['escalationRetry'];
  const reminderRedrivesRaw = value['reminderRedrives'];
  const escalationRedrivesRaw = value['escalationRedrives'];
  const webhookDeliveriesRaw = value['webhookDeliveries'];
  const decidedAt = value['decidedAt'];
  const decidedBy = value['decidedBy'];
  const reason = value['reason'];
  const error = value['error'];
  const validNullable = (item: unknown, max: number): item is string | null =>
    item === null || (isNonEmptyString(item) && item.length <= max);
  if (
    !isNonEmptyString(id) ||
    id.length > MAX_ID_LENGTH ||
    !isNonEmptyString(slotId) ||
    slotId.length > MAX_SLOT_ID_LENGTH ||
    !isGateAction(action) ||
    !validNullable(fromVersion, MAX_VERSION_LENGTH) ||
    !validNullable(fromEntry, MAX_ENTRY_LENGTH) ||
    !isNonEmptyString(toVersion) ||
    toVersion.length > MAX_VERSION_LENGTH ||
    !isNonEmptyString(toEntry) ||
    toEntry.length > MAX_ENTRY_LENGTH ||
    !isSafeNonNegativeInteger(requestedAt) ||
    !isGateState(state)
  ) {
    return null;
  }
  if (
    (quorum !== undefined &&
      (typeof quorum !== 'number' ||
        !Number.isSafeInteger(quorum) ||
        quorum < 1 ||
        quorum > MAX_EXTENSION_RELEASE_GATE_QUORUM)) ||
    (expiresAt !== undefined &&
      (!isSafeNonNegativeInteger(expiresAt) || expiresAt < requestedAt)) ||
    (remindedAt !== undefined &&
      (!isSafeNonNegativeInteger(remindedAt) ||
        remindedAt < requestedAt ||
        expiresAt === undefined ||
        remindedAt > expiresAt)) ||
    (escalatedLevel !== undefined &&
      (typeof escalatedLevel !== 'number' ||
        !Number.isSafeInteger(escalatedLevel) ||
        escalatedLevel < 1 ||
        escalatedLevel > MAX_EXTENSION_RELEASE_GATE_ESCALATIONS)) ||
    (escalatedAt !== undefined &&
      (!isSafeNonNegativeInteger(escalatedAt) ||
        escalatedLevel === undefined ||
        expiresAt === undefined ||
        escalatedAt < requestedAt ||
        escalatedAt > expiresAt)) ||
    (escalatedLevel === undefined) !== (escalatedAt === undefined) ||
    (webhookAt !== undefined &&
      (!isSafeNonNegativeInteger(webhookAt) ||
        webhookAt < requestedAt ||
        (expiresAt !== undefined && webhookAt > expiresAt))) ||
    (reminderRetryRaw !== undefined &&
      (expiresAt === undefined ||
        remindedAt !== undefined ||
        parseGateDeliveryRetry(reminderRetryRaw, requestedAt) === null)) ||
    (escalationRetryRaw !== undefined &&
      (expiresAt === undefined ||
        parseGateEscalationRetry(escalationRetryRaw, requestedAt) === null)) ||
    (reminderRedrivesRaw !== undefined &&
      (typeof reminderRedrivesRaw !== 'number' ||
        !Number.isSafeInteger(reminderRedrivesRaw) ||
        reminderRedrivesRaw < 0 ||
        reminderRedrivesRaw > MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES)) ||
    (escalationRedrivesRaw !== undefined &&
      (typeof escalationRedrivesRaw !== 'number' ||
        !Number.isSafeInteger(escalationRedrivesRaw) ||
        escalationRedrivesRaw < 0 ||
        escalationRedrivesRaw > MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES)) ||
    (value['reminderDeadLetter'] !== undefined &&
      (expiresAt === undefined ||
        remindedAt !== undefined ||
        reminderRetryRaw === undefined ||
        parseGateReminderDeadLetter(value['reminderDeadLetter'], requestedAt, expiresAt) ===
          null)) ||
    (value['escalationDeadLetters'] !== undefined &&
      (expiresAt === undefined ||
        parseGateEscalationDeadLetters(
          value['escalationDeadLetters'],
          requestedAt,
          expiresAt,
        ) === null)) ||
    (decidedAt !== undefined && !isSafeNonNegativeInteger(decidedAt)) ||
    (decidedBy !== undefined &&
      (!isNonEmptyString(decidedBy) || decidedBy.length > MAX_DECIDED_BY_LENGTH)) ||
    (reason !== undefined && (!isNonEmptyString(reason) || reason.length > MAX_REASON_LENGTH)) ||
    (error !== undefined && (!isNonEmptyString(error) || error.length > MAX_ERROR_LENGTH))
  ) {
    return null;
  }
  const reminderRetry =
    reminderRetryRaw === undefined
      ? undefined
      : parseGateDeliveryRetry(reminderRetryRaw, requestedAt)!;
  const escalationRetry =
    escalationRetryRaw === undefined
      ? undefined
      : parseGateEscalationRetry(escalationRetryRaw, requestedAt)!;
  if (
    escalationRetry !== undefined &&
    escalatedLevel !== undefined &&
    escalationRetry.level <= (escalatedLevel as number)
  ) {
    return null;
  }
  const webhookDeliveries = parseGateWebhookDeliveries(
    webhookDeliveriesRaw,
    requestedAt,
    expiresAt as number | undefined,
  );
  if (webhookDeliveries === null) return null;
  const webhookDeadLetters = parseGateWebhookDeadLetters(
    value['webhookDeadLetters'],
    requestedAt,
    expiresAt as number | undefined,
  );
  if (webhookDeadLetters === null) return null;
  const reminderRedrives =
    reminderRedrivesRaw === undefined ? undefined : (reminderRedrivesRaw as number);
  const escalationRedrives =
    escalationRedrivesRaw === undefined ? undefined : (escalationRedrivesRaw as number);
  const reminderDeadLetter =
    value['reminderDeadLetter'] === undefined
      ? undefined
      : parseGateReminderDeadLetter(
          value['reminderDeadLetter'],
          requestedAt,
          expiresAt as number,
        )!;
  if (
    reminderDeadLetter !== undefined &&
    (reminderRetry === undefined ||
      reminderRetry.attempts !== reminderDeadLetter.attempts ||
      reminderRetry.nextAttemptAt !== undefined ||
      (reminderDeadLetter.nextRedriveAt !== undefined &&
        (reminderRedrives ?? 0) >= MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES))
  ) {
    return null;
  }
  const escalationDeadLetters =
    value['escalationDeadLetters'] === undefined
      ? undefined
      : parseGateEscalationDeadLetters(
          value['escalationDeadLetters'],
          requestedAt,
          expiresAt as number,
        )!;
  if (
    escalationDeadLetters !== undefined &&
    escalationDeadLetters.some((letter) => {
      if (letter.level <= (escalatedLevel as number | undefined ?? 0)) return true;
      if (
        letter.nextRedriveAt !== undefined &&
        (escalationRedrives ?? 0) >= MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES
      ) {
        return true;
      }
      if (escalationRetry === undefined || escalationRetry.level !== letter.level) return false;
      return (
        escalationRetry.attempts !== letter.attempts ||
        escalationRetry.nextAttemptAt !== undefined
      );
    })
  ) {
    return null;
  }
  if (
    webhookDeadLetters !== undefined &&
    webhookDeadLetters.some((letter) => {
      const delivery = webhookDeliveries?.find((entry) => entry.recipient === letter.recipient);
      return (
        delivery === undefined ||
        delivery.attempts !== letter.attempts ||
        delivery.deliveredAt !== undefined ||
        delivery.nextAttemptAt !== undefined ||
        (letter.nextRedriveAt !== undefined &&
          (delivery.redrives ?? 0) >= MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES)
      );
    })
  ) {
    return null;
  }
  const signoffs = parseGateSignoffs(value['signoffs']);
  if (signoffs === null) return null;
  const callbackReceipts = parseGateCallbackReceipts(value['callbackReceipts']);
  if (
    callbackReceipts === null ||
    callbackReceipts?.some((receipt) => receipt.receivedAt < requestedAt) === true
  ) {
    return null;
  }
  return {
    id,
    slotId,
    action,
    fromVersion: fromVersion as string | null,
    fromEntry: fromEntry as string | null,
    toVersion,
    toEntry,
    requestedAt,
    state,
    quorum: quorum === undefined ? 1 : (quorum as number),
    signoffs,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(remindedAt === undefined ? {} : { remindedAt }),
    ...(escalatedLevel === undefined ? {} : { escalatedLevel }),
    ...(escalatedAt === undefined ? {} : { escalatedAt }),
    ...(webhookAt === undefined ? {} : { webhookAt }),
    ...(reminderRetry === undefined ? {} : { reminderRetry }),
    ...(escalationRetry === undefined ? {} : { escalationRetry }),
    ...(reminderRedrives === undefined ? {} : { reminderRedrives }),
    ...(escalationRedrives === undefined ? {} : { escalationRedrives }),
    ...(reminderDeadLetter === undefined ? {} : { reminderDeadLetter }),
    ...(escalationDeadLetters === undefined ? {} : { escalationDeadLetters }),
    ...(webhookDeliveries === undefined ? {} : { webhookDeliveries }),
    ...(webhookDeadLetters === undefined ? {} : { webhookDeadLetters }),
    ...(callbackReceipts === undefined ? {} : { callbackReceipts }),
    ...(decidedAt === undefined ? {} : { decidedAt }),
    ...(decidedBy === undefined ? {} : { decidedBy }),
    ...(reason === undefined ? {} : { reason }),
    ...(error === undefined ? {} : { error }),
  };
}

/** Strict semantic major version of a release version, or `null` when it does not parse. */
function releaseGateMajorVersion(version: string | null): number | null {
  if (version === null) return null;
  const match = RELEASE_GATE_SEMVER_PATTERN.exec(version);
  if (match === null) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) ? major : null;
}

/** Facts one compiled rule condition reads for a manifest change of one slot. */
export function releaseGateConditionFacts(
  slotId: string,
  version: string,
  change: ExtensionReleaseGateChange,
  entry: string,
): ReleaseGateConditionFacts {
  const fromMajor = releaseGateMajorVersion(change.fromVersion);
  const major = releaseGateMajorVersion(version);
  return {
    action: change.action,
    slot: slotId,
    version,
    fromVersion: change.fromVersion,
    entry,
    fromEntry: change.fromEntry,
    major,
    fromMajor,
    majorDelta: fromMajor === null || major === null ? null : major - fromMajor,
  };
}

/** Whether one declarative rule matches a manifest change of one slot. */
function releaseGateRuleMatches(
  rule: ResolvedExtensionReleaseGateRule,
  slotId: string,
  version: string,
  change: ExtensionReleaseGateChange,
  entry: string,
): boolean {
  if (!rule.actions.includes(change.action)) return false;
  if (rule.slots.length > 0 && !rule.slots.includes(slotId)) return false;
  if (rule.minMajorDelta !== undefined) {
    const fromMajor = releaseGateMajorVersion(change.fromVersion);
    const toMajor = releaseGateMajorVersion(version);
    if (fromMajor === null || toMajor === null || toMajor - fromMajor < rule.minMajorDelta) {
      return false;
    }
  }
  if (rule.toMajorAtLeast !== undefined) {
    const toMajor = releaseGateMajorVersion(version);
    if (toMajor === null || toMajor < rule.toMajorAtLeast) return false;
  }
  if (rule.entryPatterns !== undefined && !entryMatchesPatterns(rule.entryPatterns, entry)) {
    return false;
  }
  if (
    rule.fromEntryPatterns !== undefined &&
    !entryMatchesPatterns(rule.fromEntryPatterns, change.fromEntry)
  ) {
    return false;
  }
  if (rule.condition !== undefined) {
    return evaluateReleaseGateCondition(
      rule.condition,
      releaseGateConditionFacts(slotId, version, change, entry),
    );
  }
  return true;
}

/**
 * Latest end of any freeze window that applies to a recorded change, or `null`
 * when none covers `now`. Policy-level windows are filtered by the record's
 * slot; rule-level windows additionally require the rule to match the change.
 */
export function extensionReleaseGateRecordFrozenUntil(
  policy: ResolvedExtensionReleaseGatePolicy,
  record: Pick<
    ExtensionReleaseGateRecord,
    'slotId' | 'action' | 'fromVersion' | 'fromEntry' | 'toVersion'
  > & { readonly toEntry?: string },
  now: number,
): number | null {
  let until = extensionReleaseGateFrozenUntil(policy.freezeWindows, now, record.slotId);
  const change: ExtensionReleaseGateChange = {
    action: record.action,
    fromVersion: record.fromVersion,
    fromEntry: record.fromEntry,
  };
  for (const rule of policy.rules) {
    if (rule.freezeWindows === undefined) continue;
    if (!releaseGateRuleMatches(rule, record.slotId, record.toVersion, change, record.toEntry ?? '')) {
      continue;
    }
    const ruleUntil = extensionReleaseGateFrozenUntil(rule.freezeWindows, now, record.slotId);
    if (ruleUntil !== null && (until === null || ruleUntil > until)) until = ruleUntil;
  }
  return until;
}

/**
 * Evaluate the gate for one manifest-declared upgrade target. Pure: the caller
 * persists a newly opened record and translates the returned decision. `skip`
 * means no gate applies (no policy match, or a target without an approved
 * record); `required` rejects an unapproved pending target, reusing an existing
 * pending record for the same target instead of opening a duplicate;
 * `rejected` refuses a target an operator already declined; `frozen` refuses a
 * change that would otherwise apply because a weekly freeze window covers
 * `now`, reporting the window end as `until` without touching its records;
 * `allow` lets an approved, applied or previously failed record proceed,
 * including an approved target whose manifest change is no longer visible in
 * the current diff. A freeze window never blocks approval itself: a gated
 * target that still needs sign-offs keeps answering `required`.
 */
export function decideExtensionReleaseGate(
  policy: ResolvedExtensionReleaseGatePolicy,
  records: readonly ExtensionReleaseGateRecord[],
  input: ExtensionReleaseGateDecisionInput,
): ExtensionReleaseGateDecision {
  const change = input.change;
  const entry = input.entry ?? '';
  let latest: ExtensionReleaseGateRecord | undefined;
  for (const record of records) {
    if (
      record.slotId === input.slotId &&
      record.toVersion === input.version &&
      record.toEntry === entry
    ) {
      latest = record;
    }
  }
  let gated =
    change !== null &&
    policy.actions.includes(change.action) &&
    (policy.slots.length === 0 || policy.slots.includes(input.slotId));
  let quorum = gated ? policy.quorum : 1;
  let ttlMs = gated ? policy.ttlMs : undefined;
  let frozenUntil = extensionReleaseGateFrozenUntil(
    policy.freezeWindows,
    input.now,
    input.slotId,
  );
  if (change !== null) {
    for (const rule of policy.rules) {
      if (!releaseGateRuleMatches(rule, input.slotId, input.version, change, entry)) continue;
      gated = true;
      quorum = Math.max(quorum, rule.quorum);
      if (rule.ttlMs !== undefined && (ttlMs === undefined || rule.ttlMs < ttlMs)) {
        ttlMs = rule.ttlMs;
      }
      if (rule.freezeWindows !== undefined) {
        const ruleUntil = extensionReleaseGateFrozenUntil(
          rule.freezeWindows,
          input.now,
          input.slotId,
        );
        if (ruleUntil !== null && (frozenUntil === null || ruleUntil > frozenUntil)) {
          frozenUntil = ruleUntil;
        }
      }
    }
  }
  if (!gated) {
    if (frozenUntil !== null) return { kind: 'frozen', until: frozenUntil };
    return latest !== undefined && latest.state === 'approved'
      ? { kind: 'allow', record: latest }
      : { kind: 'skip' };
  }
  if (
    latest !== undefined &&
    latest.state === 'pending' &&
    latest.expiresAt !== undefined &&
    input.now >= latest.expiresAt
  ) {
    return { kind: 'expired', record: latest };
  }
  if (latest === undefined || latest.state === 'expired') {
    const opened: ExtensionReleaseGateRecord = {
      id: input.id,
      slotId: input.slotId,
      action: change!.action,
      fromVersion: change!.fromVersion,
      fromEntry: change!.fromEntry,
      toVersion: input.version,
      toEntry: entry,
      requestedAt: input.now,
      state: 'pending',
      quorum,
      ...(ttlMs === undefined ? {} : { expiresAt: input.now + ttlMs }),
      signoffs: [],
    };
    return { kind: 'required', record: opened };
  }
  if (latest.state === 'pending') return { kind: 'required', record: latest };
  if (latest.state === 'rejected') return { kind: 'rejected', record: latest };
  if (frozenUntil !== null) return { kind: 'frozen', until: frozenUntil };
  return { kind: 'allow', record: latest };
}

/** Append one record, keeping the newest `MAX_EXTENSION_RELEASE_GATE_RECORDS`. */
export function appendExtensionReleaseGateRecord(
  records: readonly ExtensionReleaseGateRecord[],
  record: ExtensionReleaseGateRecord,
): ExtensionReleaseGateRecord[] {
  return [...records, record].slice(-MAX_EXTENSION_RELEASE_GATE_RECORDS);
}

/** Replace one record by id, leaving the list untouched when the id is unknown. */
export function replaceExtensionReleaseGateRecord(
  records: readonly ExtensionReleaseGateRecord[],
  next: ExtensionReleaseGateRecord,
): ExtensionReleaseGateRecord[] {
  if (!records.some((record) => record.id === next.id)) return [...records];
  return records.map((record) => (record.id === next.id ? next : record));
}

/** Find one record by id, or `undefined` when the id is unknown. */
export function findExtensionReleaseGateRecord(
  records: readonly ExtensionReleaseGateRecord[],
  approvalId: string,
): ExtensionReleaseGateRecord | undefined {
  return records.find((record) => record.id === approvalId);
}

/**
 * Persist the release approval records of one manifest path.
 *
 * The checkpoint lives in a single atomically replaced JSON file. The store
 * validates every record while reading so a partially written or hand-edited
 * file degrades to the valid subset instead of failing startup.
 */
export class ExtensionReleaseGateStore {
  readonly #file: string;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;

  constructor(options: ExtensionReleaseGateStoreOptions) {
    if (!isPlainObject(options) || !isNonEmptyString(options.file)) {
      throw new ConfigError('extensionReleases.gateFile', 'must be a non-empty string');
    }
    this.#file = options.file;
    this.#lockTimeoutMs = parseExtensionLedgerLockBudget(
      options.lockTimeoutMs,
      'extensionReleases.gateLockTimeoutMs',
      DEFAULT_EXTENSION_RELEASE_GATE_LOCK_TIMEOUT_MS,
      MAX_EXTENSION_RELEASE_GATE_LOCK_TIMEOUT_MS,
    );
    this.#lockStaleMs = parseExtensionLedgerLockBudget(
      options.lockStaleMs,
      'extensionReleases.gateLockStaleMs',
      DEFAULT_EXTENSION_RELEASE_GATE_LOCK_STALE_MS,
      MAX_EXTENSION_RELEASE_GATE_LOCK_STALE_MS,
    );
  }

  /**
   * Read approval records for one manifest path, oldest first. Returns an
   * empty list for a missing, malformed or foreign checkpoint.
   */
  read(manifest: string): readonly ExtensionReleaseGateRecord[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      return [];
    }
    if (!isPlainObject(parsed)) return [];
    if (parsed['schema'] !== EXTENSION_RELEASE_GATE_SCHEMA) return [];
    if (parsed['manifest'] !== manifest) return [];
    const records = parsed['records'];
    if (!Array.isArray(records)) return [];
    const kept: ExtensionReleaseGateRecord[] = [];
    const seen = new Set<string>();
    for (const rawRecord of records) {
      const record = parseGateRecord(rawRecord);
      if (record === null || seen.has(record.id)) continue;
      seen.add(record.id);
      kept.push(record);
    }
    return kept.slice(-MAX_EXTENSION_RELEASE_GATE_RECORDS).map(cloneGateRecord);
  }

  /**
   * Atomically replace the checkpoint with the given records, oldest first.
   * Returns `false` instead of throwing when the destination cannot be written.
   */
  write(manifest: string, records: readonly ExtensionReleaseGateRecord[]): boolean {
    const document: ExtensionReleaseGateDocument = {
      schema: EXTENSION_RELEASE_GATE_SCHEMA,
      manifest,
      records: records.slice(-MAX_EXTENSION_RELEASE_GATE_RECORDS).map(cloneGateRecord),
    };
    const directory = dirname(this.#file);
    releaseGateTemporarySequence += 1;
    const temporary = `${this.#file}.${process.pid}.${releaseGateTemporarySequence}.tmp`;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporary, this.#file);
      return true;
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created or already moved.
      }
      return false;
    }
  }

  /**
   * Run one read-modify-write cycle against the shared checkpoint under a
   * cross-process lock. The callback sees the latest records any node wrote;
   * returning `null` records skips the write, otherwise the checkpoint is
   * atomically replaced before the result is returned. A lock that cannot be
   * acquired or a checkpoint that cannot be written fails with the retryable
   * `E_EXTENSION_RELEASE_STORE_FAILED` code instead of silently dropping the
   * mutation.
   */
  update<T>(
    manifest: string,
    mutate: (
      records: readonly ExtensionReleaseGateRecord[],
    ) => ExtensionReleaseGateStoreUpdate<T>,
  ): T {
    return withExtensionLedgerLock(
      {
        file: this.#file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: 'E_EXTENSION_RELEASE_STORE_FAILED',
        label: 'extension release gate ledger',
      },
      () => {
        const outcome = mutate(this.read(manifest));
        if (outcome.records !== null && !this.write(manifest, outcome.records)) {
          throw new NovaError(
            'E_EXTENSION_RELEASE_STORE_FAILED',
            `extension release gate ledger ${this.#file} could not be written`,
            { file: this.#file, manifest },
          );
        }
        return outcome.result;
      },
    );
  }
}
