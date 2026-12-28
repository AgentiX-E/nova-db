/**
 * Extension-upgrade control for a NovaDB single-node server.
 *
 * The upstream `ExtensionRegistry` owns a two-version lease per slot and
 * `ExtensionUpgradeOrchestrator` turns register, load, drain and retire into one
 * call. What those primitives cannot know is which extension families this
 * server ships, which version each slot is configured to run, how a version is
 * loaded and whether old references are still live. Those are the
 * `ExtensionUpgradePorts` callbacks supplied with the server options, mirroring
 * the way a cluster node takes its rolling-upgrade probe ports.
 *
 * Slot ids are a closed set: the seven extension families the node server can
 * advertise. The config-source wrapper refuses a slot outside that set, so a
 * host callback cannot create lease state by answering a version for a typo,
 * and a request for an unknown or unconfigured slot is answered as absent.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile as readFileText } from 'node:fs/promises';
import {
  extensionUpgradesPort,
  type ExtensionRollbackOutcome,
  type ExtensionUpgradeOutcome,
} from '@agentix-e/db-node/control';
import {
  ExtensionRegistry,
  ExtensionReleaseManifestError,
  ExtensionReleaseWatcher,
  ExtensionUpgradeError,
  ExtensionUpgradeOrchestrator,
  parseExtensionReleaseManifest,
  type ExtensionReleaseApplyResult,
  type ExtensionReleaseEvent,
  type ExtensionReleaseManifest,
  type ExtensionRetireResult,
  type ExtensionUpgradeCallOptions,
  type ExtensionUpgradeLoadOptions,
  type ExtensionUpgradePlan,
  type ExtensionUpgradeStats,
} from '@agentix-e/db-node/extension';
export type {
  ExtensionReleaseApplyResult,
  ExtensionReleaseEvent,
  ExtensionReleaseSlotOutcome,
  ExtensionUpgradeLoadOptions,
} from '@agentix-e/db-node/extension';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  DEFAULT_EXTENSION_AUDIT_LIMIT,
  EXTENSION_UPGRADE_AUDIT_FILE,
  ExtensionUpgradeAuditLog,
  MAX_EXTENSION_AUDIT_LIMIT,
  resolveExtensionUpgradeAuditCursorQuery,
  type ExtensionUpgradeAuditAction,
  type ExtensionUpgradeAuditCursorPage,
  type ExtensionUpgradeAuditCursorQuery,
  type ExtensionUpgradeAuditError,
  type ExtensionUpgradeAuditPage,
  type ExtensionUpgradeAuditRecord,
} from './upgrade-audit.ts';
import {
  EXTENSION_LEASE_HISTORY_OUTCOMES,
  EXTENSION_UPGRADE_LEASE_FILE,
  EXTENSION_UPGRADE_LEASE_SCHEMA,
  EXTENSION_VERSION_PATTERN,
  MAX_EXTENSION_LEASE_HISTORY,
  ExtensionUpgradeLeaseStore,
  type ExtensionLeaseHistoryEntry,
  type ExtensionLeaseHistoryOutcome,
  type ExtensionSlotLease,
} from './upgrade-lease.ts';
import {
  EXTENSION_RELEASE_HISTORY_FILE,
  ExtensionReleaseHistoryStore,
  MAX_EXTENSION_RELEASE_HISTORY,
  type ExtensionReleaseHistoryEntry,
  type ExtensionReleaseHistorySlot,
} from './release-history.ts';
import {
  EXTENSION_RELEASE_GATE_ACTIONS,
  EXTENSION_RELEASE_GATE_FILE,
  EXTENSION_RELEASE_GATE_SCHEMA,
  EXTENSION_RELEASE_GATE_STATES,
  MAX_EXTENSION_RELEASE_GATE_CALLBACK_TOKENS,
  MAX_EXTENSION_RELEASE_GATE_MAJOR,
  MAX_EXTENSION_RELEASE_GATE_QUORUM,
  MAX_EXTENSION_RELEASE_GATE_RECORDS,
  MAX_EXTENSION_RELEASE_GATE_RETRY_BACKOFF_MS,
  MAX_EXTENSION_RELEASE_GATE_RULES,
  MAX_EXTENSION_RELEASE_GATE_TTL_MS,
  MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS,
  MIN_EXTENSION_RELEASE_GATE_TTL_MS,
  ExtensionReleaseGateStore,
  appendExtensionReleaseGateRecord,
  applyExtensionReleaseGateManagedWindows,
  cloneExtensionReleaseGateFreezeWindow,
  cloneExtensionReleaseSigningKeyRevocation,
  decideExtensionReleaseGate,
  extensionReleaseGateRecordFrozenUntil,
  extensionReleaseGateRedriveDelay,
  findExtensionReleaseGateRecord,
  parseExtensionReleaseGateCallbackBody,
  parseExtensionReleaseGateDeadLetterReplayBody,
  parseExtensionReleaseGateDeadLetterRedrivePolicy,
  parseExtensionReleaseGateDecisionBody,
  parseExtensionReleaseGatePolicy,
  parseExtensionReleaseGateQuorumDecisionBody,
  parseExtensionReleaseGateQuorumProposalPayload,
  parseExtensionReleaseGateQuorumVoteBody,
  parseExtensionReleaseGateRetryPolicy,
  parseExtensionReleaseGateSignatureTolerancePolicy,
  parseExtensionReleaseGateWebhookSigning,
  parseExtensionReleaseGateWebhookTemplate,
  releaseGateConditionFacts,
  renderExtensionReleaseGateWebhookTemplate,
  replaceExtensionReleaseGateRecord,
  selectExtensionReleaseGateSigningKey,
  signExtensionReleaseGateWebhook,
  summarizeExtensionReleaseGateEffectivePolicy,
  summarizeExtensionReleaseGateRule,
  summarizeExtensionReleaseGateSigningKeys,
  type ExtensionReleaseGateAction,
  type ExtensionReleaseGateCallbackBody,
  type ExtensionReleaseGateCallbackReceipt,
  type ExtensionReleaseGateChange,
  type ExtensionReleaseGateDecisionBody,
  type ExtensionReleaseGateDeadLetterReplayResult,
  type ExtensionReleaseGateDocument,
  type ExtensionReleaseGateEffectivePolicy,
  type ExtensionReleaseGateLeaseSummary,
  type ExtensionReleaseGateNotifySummary,
  type ExtensionReleaseGateQuorumSummary,
  type ExtensionReleaseGatePolicy,
  type ExtensionReleaseGateRecord,
  type ExtensionReleaseGateRetryPolicy,
  type ExtensionReleaseGateRule,
  type ExtensionReleaseGateRuleSummary,
  type ExtensionReleaseGateSigningKeySummary,
  type ExtensionReleaseGateSignoff,
  type ExtensionReleaseGateSignatureToleranceOption,
  type ExtensionReleaseGateState,
  type ExtensionReleaseGateStoreOptions,
  type ExtensionReleaseGateSummary,
  type ExtensionReleaseGateWebhookDeadLetter,
  type ExtensionReleaseGateWebhookDelivery,
  type ExtensionReleaseGateWebhookDeliveryContext,
  type ExtensionReleaseGateWebhookRecipientSummary,
  type ExtensionReleaseGateWebhookSigningOption,
  type ExtensionReleaseGateDeadLetterRedrivePolicy,
  type ExtensionReleaseSigningKeyRevocation,
  type ResolvedExtensionReleaseGateDeadLetterRedrivePolicy,
  type ResolvedExtensionReleaseGatePolicy,
  type ResolvedExtensionReleaseGateRetryPolicy,
  type ResolvedExtensionReleaseGateRule,
  type ResolvedExtensionReleaseGateWebhookSigning,
} from './release-gate.ts';
import {
  evaluateReleaseGateCondition,
  parseReleaseGateCondition,
  type ReleaseGateCondition,
} from './release-gate-condition.ts';
import {
  ExtensionReleaseFreezeWindowStore,
  MAX_EXTENSION_RELEASE_FREEZE_WINDOWS,
  appendExtensionReleaseFreezeWindowArchive,
  cloneExtensionReleaseFreezeWindowArchiveRecord,
  cloneExtensionReleaseFreezeWindowRecord,
  parseExtensionReleaseFreezeWindowArchiveBody,
  parseExtensionReleaseFreezeWindowCreateBody,
  parseExtensionReleaseFreezeWindowToggleBody,
  type ExtensionReleaseFreezeWindowArchiveRecord,
  type ExtensionReleaseFreezeWindowRecord,
} from './release-freeze-windows.ts';
import {
  ExtensionReleaseSigningKeyRevocationStore,
  MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS,
  parseExtensionReleaseSigningKeyRevocationBody,
} from './release-signing-keys.ts';
import {
  createExtensionNotificationCallbacks,
  parseExtensionNotificationTransport,
  type ExtensionNotificationCallbacks,
  type ExtensionNotificationOption,
  type ResolvedExtensionNotificationTransport,
} from './extension-notify.ts';
import {
  EXTENSION_LEDGER_QUORUM_SUFFIX,
  parseExtensionLedgerQuorumOption,
  proposeExtensionLedgerProposal,
  summarizeExtensionLedgerQuorum,
  voteExtensionLedgerProposal,
  type ExtensionLedgerQuorumProposal,
  type ExtensionLedgerQuorumVoteOutcomeKind,
  type ResolvedExtensionLedgerQuorum,
} from './extension-ledger-quorum.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LEASE_MS,
  EXTENSION_LEDGER_LEASE_SUFFIX,
  acquireExtensionLedgerLease,
  describeExtensionLedgerLease,
  parseExtensionLedgerLeaseHolderId,
  parseExtensionLedgerLeaseMs,
  renewExtensionLedgerLease,
  type ExtensionLedgerLeaseGrant,
} from './extension-ledger-lease.ts';

/** The extension families a NovaDB node server can run, in capability order. */
export const EXTENSION_SLOT_IDS: readonly string[] = Object.freeze([
  'workbench',
  'ai',
  'monitor',
  'aws',
  'gcp',
  'mqs',
  'virtualization',
]);

/** Proposal kind used by release-gate quorum decision proposals. */
export const EXTENSION_RELEASE_GATE_QUORUM_KIND = 'release-gate-decision';

const PORT_KEYS = new Set([
  'configuredVersion',
  'load',
  'inUse',
  'sleep',
  'retireTimeoutMs',
  'retirePollMs',
]);
const BODY_KEYS = new Set(['version', 'retireTimeoutMs']);
const RELEASE_OPTION_KEYS = new Set([
  'manifest',
  'pollMs',
  'gate',
  'reminder',
  'escalation',
  'webhook',
  'callbackToken',
  'retry',
  'webhookSigning',
  'deadLetterRedrive',
  'signatureTolerance',
  'lease',
  'notify',
  'quorum',
]);
const MAX_CALLBACK_TOKEN_LENGTH = 256;
const RELEASE_REFRESH_KEYS = new Set(['force']);
const MAX_TIMEOUT_MS = 600_000;
const MAX_POLL_MS = 60_000;

/**
 * Host callbacks that make extension-upgrade orchestration real.
 *
 * `configuredVersion` names the version a slot is configured to run, or
 * `undefined` when this deployment does not run the slot; `load` activates one
 * version. `inUse` reports whether live references to a slot version remain, so
 * the orchestrator can wait for a retiring version to drain; without it a retire
 * poll succeeds immediately. `sleep` is injectable for deterministic retire
 * windows and defaults to a real timer.
 */
export interface ExtensionUpgradePorts {
  readonly configuredVersion: (slotId: string) => string | undefined;
  /**
   * Load and activate one version. The optional third argument carries the
   * release `entry` when the upgrade came from a release manifest.
   */
  readonly load: (
    slotId: string,
    version: string,
    options?: ExtensionUpgradeLoadOptions,
  ) => Promise<void> | void;
  readonly inUse?: (slotId: string, version: string) => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly retireTimeoutMs?: number;
  readonly retirePollMs?: number;
}

/** One validated `POST /control/extensions/{slotId}/upgrade` request body. */
export interface ExtensionUpgradeBody {
  readonly version: string;
  readonly retireTimeoutMs?: number;
}

/** Optional durable destinations for an extension-upgrade surface. */
export interface ExtensionUpgradeSurfaceOptions {
  /**
   * JSON-lines audit file. Omitted or `null` disables persistence while the
   * control routes still work in memory.
   */
  readonly auditFile?: string | null;
  /** Rotate the audit file before an append would push it past this size. */
  readonly auditMaxBytes?: number;
  /** Number of gzipped audit archives kept beside the active file. */
  readonly auditKeepArchives?: number;
  /**
   * Committed lease checkpoint file. Omitted or `null` keeps leases in memory
   * only, while the control routes keep working.
   */
  readonly leaseFile?: string | null;
  /**
   * JSON release manifest watched for declarative upgrades. Omitted or `null`
   * leaves the release routes answering `404` while HTTP upgrade control stays
   * available.
   */
  readonly releaseManifest?: string | null;
  /** Poll interval of the release manifest in ms, an integer in `[1, 60000]`. */
  readonly releasePollMs?: number;
  /**
   * Durable release declaration history checkpoint. Omitted or `null` keeps
   * the accepted declaration history in memory only, while the release routes
   * keep working.
   */
  readonly releaseHistoryFile?: string | null;
  /**
   * Optional approval policy for manifest changes. Omitted or `null` lets every
   * manifest change apply without approval.
   */
  readonly releaseGate?: ExtensionReleaseGatePolicy | null;
  /**
   * Durable release approval checkpoint. Omitted or `null` keeps approvals in
   * memory only.
   */
  readonly releaseGateFile?: string | null;
  /**
   * Durable checkpoint of operator-managed freeze windows. Omitted or `null`
   * keeps managed freeze windows in memory only.
   */
  readonly releaseFreezeWindowsFile?: string | null;
  /**
   * Durable checkpoint of signing key revocations. Omitted or `null` keeps
   * revocations in memory only.
   */
  readonly releaseSigningRevocationsFile?: string | null;
  /**
   * Signature timestamp tolerance in ms a webhook receiver should accept.
   * Omitted or `null` applies the default 300000 ms.
   */
  readonly releaseGateSignatureTolerance?: ExtensionReleaseGateSignatureToleranceOption;
  /**
   * Optional cross-host lease electing the node that runs release-gate
   * sweeps. Omitted or `null` runs sweeps on every node. Requires
   * `releaseGate` and `releaseGateFile`.
   */
  readonly releaseGateLease?: ExtensionReleaseGateLeaseOptions | null;
  /**
   * Optional built-in notification transport (SMTP, HTTP chat webhook or a
   * host-injected transport) that delivers release gate reminders, escalations
   * and webhooks in addition to host callbacks. Requires `releaseGate`.
   */
  readonly releaseGateNotify?: ExtensionNotificationOption | null;
  /**
   * Optional multi-writer quorum ledger. While configured, operator approve
   * and reject routes answer `E_EXTENSION_RELEASE_QUORUM_REQUIRED` and
   * decisions commit only through quorum proposals. Requires `releaseGate` and
   * `releaseGateFile`.
   */
  readonly releaseGateQuorum?: ExtensionReleaseGateQuorumOptions | null;
  /**
   * Callback invoked once per pending approval when its deadline enters the
   * policy's `remindBeforeMs` lead time. Omitted or `null` disables reminders.
   */
  readonly releaseGateReminder?: ReleaseGateReminderCallback | null;
  /**
   * Callback invoked when a pending approval reaches a configured escalation
   * step. Omitted or `null` disables escalations.
   */
  readonly releaseGateEscalation?: ReleaseGateEscalationCallback | null;
  /**
   * Callback (or ordered list of recipient callbacks) invoked when a pending
   * approval opens, so external approval systems can be notified. Omitted or
   * `null` disables webhooks.
   */
  readonly releaseGateWebhook?: ExtensionReleaseGateWebhookInput | null;
  /**
   * Optional automatic redrive policy for dead-lettered webhook recipients.
   */
  readonly releaseGateDeadLetterRedrive?: ExtensionReleaseGateDeadLetterRedrivePolicy | null;
  /**
   * Outbound webhook signing option: a bare secret, one `{ id?, secret }` key,
   * or a rotation list of at most 8 keys whose first key signs. Omitted or
   * `null` delivers webhooks without a signature.
   */
  readonly releaseGateWebhookSigning?: ExtensionReleaseGateWebhookSigningOption | null;
  /**
   * Retry budget for reminder, escalation and webhook deliveries. Omitted or
   * `null` applies the defaults (3 attempts, 1000 ms base backoff).
   */
  readonly releaseGateRetry?: ExtensionReleaseGateRetryPolicy | null;
  /**
   * Shared bearer secret (or rotation list of secrets) accepted by the inbound
   * approval callback route. Omitted or `null` keeps the callback route
   * unavailable.
   */
  readonly releaseGateCallbackToken?: string | readonly string[] | null;
  /** Clock used for audit timestamps and lease transitions; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Pre-expiry reminder delivered for one still-pending release approval. */
export interface ExtensionReleaseGateReminder {
  /** Identifier of the pending approval record the reminder refers to. */
  readonly approvalId: string;
  readonly slotId: string;
  readonly action: ExtensionReleaseGateAction;
  readonly toVersion: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  /** Epoch ms at which the reminder became due (`expiresAt - remindBeforeMs`). */
  readonly remindAt: number;
  /** Distinct sign-offs the record requires before it approves. */
  readonly quorum: number;
  /** Distinct sign-offs recorded when the reminder was delivered. */
  readonly signoffs: number;
}

/** Host callback that delivers one pre-expiry release approval reminder. */
export type ReleaseGateReminderCallback = (
  reminder: ExtensionReleaseGateReminder,
) => void | Promise<void>;

/** Escalation notification delivered for one still-pending release approval. */
export interface ExtensionReleaseGateEscalation {
  /** Identifier of the pending approval record the escalation refers to. */
  readonly approvalId: string;
  readonly slotId: string;
  readonly action: ExtensionReleaseGateAction;
  readonly toVersion: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  /** Distinct sign-offs the record requires before it approves. */
  readonly quorum: number;
  /** Distinct sign-offs recorded when the escalation was delivered. */
  readonly signoffs: number;
  /** One-based level of the triggered escalation step. */
  readonly level: number;
  /** Epoch ms at which the triggered step became due (`expiresAt - beforeMs`). */
  readonly escalateAt: number;
  /** Total number of configured escalation steps. */
  readonly totalLevels: number;
}

/** Host callback that delivers one release approval escalation. */
export type ReleaseGateEscalationCallback = (
  escalation: ExtensionReleaseGateEscalation,
) => void | Promise<void>;

/** Outbound webhook event announcing one opened pending release approval. */
export interface ExtensionReleaseGateWebhook {
  /** Identifier of the pending approval record the webhook refers to. */
  readonly approvalId: string;
  readonly slotId: string;
  readonly action: ExtensionReleaseGateAction;
  readonly fromVersion: string | null;
  readonly fromEntry: string | null;
  readonly toVersion: string;
  readonly toEntry: string;
  readonly requestedAt: number;
  /** Captured deadline, or `null` when the record does not expire. */
  readonly expiresAt: number | null;
  /** Distinct sign-offs the record requires before it approves. */
  readonly quorum: number;
  /** Distinct sign-offs recorded when the webhook was delivered. */
  readonly signoffs: number;
}

/** Host callback that delivers one outbound release approval webhook. */
export type ReleaseGateWebhookCallback = (
  webhook: ExtensionReleaseGateWebhook,
  delivery: ExtensionReleaseGateWebhookDeliveryContext,
) => void | Promise<void>;

/** Routing and broadcast options of one webhook recipient descriptor. */
export interface ExtensionReleaseGateWebhookRecipientOptions {
  /** Identifier unique among the configured recipients; defaults to `recipient-<index>`. */
  readonly id?: string;
  /** Callback that delivers matching webhooks to this recipient. */
  readonly callback: ReleaseGateWebhookCallback;
  /** Declarative condition over the approval record facts; omitted matches every record. */
  readonly when?: string;
  /** Broadcast message template rendered into `delivery.message`; omitted sends no message. */
  readonly template?: string;
}

/** Accepted webhook recipient input: a bare callback or a routing/template descriptor. */
export type ExtensionReleaseGateWebhookRecipientInput =
  | ReleaseGateWebhookCallback
  | ExtensionReleaseGateWebhookRecipientOptions;

/** Accepted webhook option: one recipient, an ordered list of recipients, or off. */
export type ExtensionReleaseGateWebhookInput =
  | ExtensionReleaseGateWebhookRecipientInput
  | readonly ExtensionReleaseGateWebhookRecipientInput[];

/** Normalized webhook recipient with its compiled route condition. */
export interface ResolvedExtensionReleaseGateWebhookRecipient {
  readonly id: string;
  readonly callback: ReleaseGateWebhookCallback;
  readonly when?: ReleaseGateCondition;
  readonly template?: string;
}

/** Result of one authenticated inbound approval callback. */
export interface ExtensionReleaseGateCallbackResult {
  /** Approval record after the callback was applied or replayed. */
  readonly approval: ExtensionReleaseGateRecord;
  /** Receipt persisted for the callback idempotency key. */
  readonly receipt: ExtensionReleaseGateCallbackReceipt;
  /** `true` when the receipt already existed and nothing was applied again. */
  readonly replayed: boolean;
}

/** Cross-host lease options electing one release-gate sweep leader. */
/** Multi-writer quorum settings accepted by `extensionReleases.quorum`. */
export interface ExtensionReleaseGateQuorumSettings {
  /** Stable id of this node, matching `[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}`. */
  readonly writerId: string;
  /** Distinct approving writers required before a proposal commits, `[2, 10]`; defaults to 2. */
  readonly quorum?: number;
  /** Optional closed writer roster; when set it must list this node's writer id. */
  readonly writers?: readonly string[];
  /** Proposal lifetime in ms, an integer in `[1000, 604800000]`; defaults to 300000. */
  readonly ttlMs?: number;
}

/** Surface-level quorum option that can also override the derived ledger path. */
export interface ExtensionReleaseGateQuorumOptions extends ExtensionReleaseGateQuorumSettings {
  /** Proposal ledger path; defaults to `<releaseGateFile>.quorum`. */
  readonly file?: string;
}

export interface ExtensionReleaseGateLeaseOptions {
  /** Stable id of this node, matching `[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}`. */
  readonly holderId: string;
  /** Lease lifetime in ms, an integer in `[1, 600000]`; defaults to 15000. */
  readonly leaseMs?: number;
  /** Lease document path; defaults to `<releaseGateFile>.lease`. */
  readonly file?: string;
}

/** Declarative release settings accepted by a server for its extension slots. */
export interface ExtensionReleaseOptions {
  /** Path of the JSON release manifest watched for slot declarations. */
  readonly manifest: string;
  /** Poll interval in ms, an integer in `[1, 60000]`; defaults to the upstream 500 ms. */
  readonly pollMs?: number;
  /** Optional approval policy gating manifest changes by kind and slot. */
  readonly gate?: ExtensionReleaseGatePolicy;
  /** Optional pre-expiry reminder callback for pending approvals. */
  readonly reminder?: ReleaseGateReminderCallback | null;
  /** Optional escalation callback for pending approvals nearing their deadline. */
  readonly escalation?: ReleaseGateEscalationCallback | null;
  /** Optional outbound webhook callback or recipient list for newly opened pending approvals. */
  readonly webhook?: ExtensionReleaseGateWebhookInput | null;
  /** Optional outbound webhook signing secret or key rotation list. */
  readonly webhookSigning?: ExtensionReleaseGateWebhookSigningOption | null;
  /** Optional shared secret or rotation list authenticating inbound approval callbacks. */
  readonly callbackToken?: string | readonly string[] | null;
  /** Optional retry budget for reminder, escalation and webhook deliveries. */
  readonly retry?: ExtensionReleaseGateRetryPolicy | null;
  /** Optional automatic redrive policy for dead-lettered webhook recipients. */
  readonly deadLetterRedrive?: ExtensionReleaseGateDeadLetterRedrivePolicy | null;
  /** Optional signature timestamp tolerance in ms receivers should accept. */
  readonly signatureTolerance?: ExtensionReleaseGateSignatureToleranceOption;
  /**
   * Optional cross-host lease electing the node that runs release-gate
   * sweeps; requires a durable gate checkpoint.
   */
  readonly lease?: ExtensionReleaseGateLeaseOptions | null;
  /** Optional built-in notification transport for reminders, escalations and webhooks. */
  readonly notify?: ExtensionNotificationOption | null;
  /** Optional multi-writer quorum ledger gating operator decisions on this release gate. */
  readonly quorum?: ExtensionReleaseGateQuorumSettings | null;
}

/** Result of one vote on a release-gate quorum proposal. */
export interface ExtensionReleaseGateQuorumVoteResult {
  readonly proposal: ExtensionLedgerQuorumProposal;
  readonly approval: ExtensionReleaseGateRecord | null;
  readonly outcome: ExtensionLedgerQuorumVoteOutcomeKind;
}

/** Parsed `POST /control/extensions/releases/refresh` request body. */
export interface ExtensionReleaseRefreshBody {
  /** Re-apply a manifest whose text was already processed. */
  readonly force: boolean;
}

/** One slot declaration accepted from a release manifest. */
export interface ExtensionReleaseDeclaration {
  readonly slotId: string;
  /** Version the accepted manifest declares the slot should run. */
  readonly version: string;
  /** Entry file resolved against the manifest directory. */
  readonly entry: string;
}

/** One slot whose declaration changed between two accepted manifests. */
export interface ExtensionReleaseUpdatedSlot {
  readonly slotId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly fromEntry: string;
  readonly toEntry: string;
  readonly versionChanged: boolean;
  readonly entryChanged: boolean;
}

/**
 * Structured difference between the two most recently accepted release
 * manifest declarations. The comparison is semantic: a manifest rewrite that
 * only changes whitespace, key order or formatting yields `changed: false`
 * with every slot counted as unchanged instead of an empty-looking diff.
 */
export interface ExtensionReleaseManifestDiff {
  readonly manifest: string;
  /** Epoch ms when the newer declaration was first accepted. */
  readonly acceptedAt: number;
  /** Whether any slot was added, removed or updated by the newer declaration. */
  readonly changed: boolean;
  /** Slots declared by the newer manifest only, sorted by slot id. */
  readonly added: readonly ExtensionReleaseDeclaration[];
  /** Slots declared by the previous manifest only, sorted by slot id. */
  readonly removed: readonly ExtensionReleaseDeclaration[];
  /** Slots declared by both manifests with a different version or entry, sorted by slot id. */
  readonly updated: readonly ExtensionReleaseUpdatedSlot[];
  /** Slots declared identically by both manifests. */
  readonly unchanged: number;
}

/** Difference between a previous and a current accepted release declaration. */
export function diffReleaseDeclarations(
  manifest: string,
  previous: ReadonlyMap<string, ExtensionReleaseDeclaration> | null,
  current: ReadonlyMap<string, ExtensionReleaseDeclaration>,
  acceptedAt: number,
): ExtensionReleaseManifestDiff {
  const before = previous ?? new Map<string, ExtensionReleaseDeclaration>();
  const removed: ExtensionReleaseDeclaration[] = [];
  const updated: ExtensionReleaseUpdatedSlot[] = [];
  let unchanged = 0;
  for (const [slotId, beforeEntry] of before) {
    const afterEntry = current.get(slotId);
    if (afterEntry === undefined) {
      removed.push(beforeEntry);
      continue;
    }
    const versionChanged = beforeEntry.version !== afterEntry.version;
    const entryChanged = beforeEntry.entry !== afterEntry.entry;
    if (!versionChanged && !entryChanged) {
      unchanged += 1;
      continue;
    }
    updated.push({
      slotId,
      fromVersion: beforeEntry.version,
      toVersion: afterEntry.version,
      fromEntry: beforeEntry.entry,
      toEntry: afterEntry.entry,
      versionChanged,
      entryChanged,
    });
  }
  const added = [...current.values()].filter((entry) => !before.has(entry.slotId));
  const bySlotId = (left: { readonly slotId: string }, right: { readonly slotId: string }): number =>
    left.slotId.localeCompare(right.slotId);
  removed.sort(bySlotId);
  updated.sort(bySlotId);
  added.sort(bySlotId);
  return {
    manifest,
    acceptedAt,
    changed: added.length > 0 || removed.length > 0 || updated.length > 0,
    added,
    removed,
    updated,
    unchanged,
  };
}

/** One accepted manifest declaration retained in memory and on disk. */
interface ExtensionReleaseJournalEntry {
  /** Exact manifest text last observed, or `null` when restored from disk. */
  readonly text: string | null;
  readonly declarations: ReadonlyMap<string, ExtensionReleaseDeclaration>;
  readonly acceptedAt: number;
}

/** Declaration snapshot retained for one watched release manifest. */
interface ExtensionReleaseJournal {
  current: ExtensionReleaseJournalEntry | null;
  previous: ReadonlyMap<string, ExtensionReleaseDeclaration> | null;
  /** Accepted declarations, newest first. */
  readonly history: ExtensionReleaseHistoryEntry[];
  /** Manifest path the journal belongs to. */
  readonly manifest: string;
  /** Durable checkpoint, or `null` when history stays in memory only. */
  readonly store: ExtensionReleaseHistoryStore | null;
}

/** Resolved cross-host lease settings attached to a release gate runtime. */
interface ResolvedExtensionReleaseGateLease {
  readonly file: string;
  readonly holderId: string;
  readonly leaseMs: number;
}

/** Approval gate runtime retained for one watched release manifest. */
interface ExtensionReleaseGateRuntime {
  readonly policy: ResolvedExtensionReleaseGatePolicy;
  readonly store: ExtensionReleaseGateStore | null;
  readonly windowStore: ExtensionReleaseFreezeWindowStore | null;
  readonly revocationStore: ExtensionReleaseSigningKeyRevocationStore | null;
  readonly lease: ResolvedExtensionReleaseGateLease | null;
  readonly retry: ResolvedExtensionReleaseGateRetryPolicy;
  readonly manifest: string;
  records: ExtensionReleaseGateRecord[];
  windows: ExtensionReleaseFreezeWindowRecord[];
  archive: ExtensionReleaseFreezeWindowArchiveRecord[];
  revocations: ExtensionReleaseSigningKeyRevocation[];
}

/** Result of applying one operator decision to the shared release gate ledger. */
type ReleaseGateDecisionOutcome =
  | { readonly kind: 'error'; readonly error: NovaError }
  | { readonly kind: 'record'; readonly record: ExtensionReleaseGateRecord }
  | { readonly kind: 'approved'; readonly record: ExtensionReleaseGateRecord }
  | { readonly kind: 'rejected'; readonly record: ExtensionReleaseGateRecord };

/** Public audit view of configured webhook signing keys and revocations. */
export interface ExtensionReleaseSigningKeyAudit {
  /** Signature timestamp tolerance in ms exposed to webhook receivers. */
  readonly toleranceMs: number;
  /** Effective state of each configured key at the current clock. */
  readonly keys: readonly ExtensionReleaseGateSigningKeySummary[];
  /** Durable revocations, oldest first. */
  readonly revocations: readonly ExtensionReleaseSigningKeyRevocation[];
}

function declarationMap(
  slots: readonly ExtensionReleaseHistorySlot[],
): ReadonlyMap<string, ExtensionReleaseDeclaration> {
  const declarations = new Map<string, ExtensionReleaseDeclaration>();
  for (const slot of slots) {
    declarations.set(slot.slotId, {
      slotId: slot.slotId,
      version: slot.version,
      entry: slot.entry,
    });
  }
  return declarations;
}

function declarationSlots(
  declarations: ReadonlyMap<string, ExtensionReleaseDeclaration>,
): ExtensionReleaseHistorySlot[] {
  return [...declarations.values()]
    .map((entry) => ({ slotId: entry.slotId, version: entry.version, entry: entry.entry }))
    .sort((left, right) => left.slotId.localeCompare(right.slotId));
}

function sameDeclarations(
  left: ReadonlyMap<string, ExtensionReleaseDeclaration>,
  right: ReadonlyMap<string, ExtensionReleaseDeclaration>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [slotId, entry] of left) {
    const other = right.get(slotId);
    if (other === undefined || other.version !== entry.version || other.entry !== entry.entry) {
      return false;
    }
  }
  return true;
}

/**
 * Track the declaration of every manifest text the watcher reads. Invalid
 * text is ignored here because the watcher reports the same rejection and
 * keeps the previously accepted declaration; identical text is a no-op. With
 * a durable checkpoint every observation runs as a locked read-modify-write of
 * the shared ledger, so a text another node already accepted (matched by its
 * SHA-256 digest) or a legacy entry reconciled on the first read after a
 * restart is neither appended twice nor moves its accepted timestamp.
 */
function releaseGateExpiredError(record: ExtensionReleaseGateRecord): NovaError {
  return new NovaError(
    'E_EXTENSION_RELEASE_APPROVAL_EXPIRED',
    `extension release approval ${record.id} expired at ${record.expiresAt!}`,
    { approvalId: record.id, expiresAt: record.expiresAt! },
  );
}

function historyEntryView(entry: ExtensionReleaseHistoryEntry): ExtensionReleaseHistoryEntry {
  return {
    acceptedAt: entry.acceptedAt,
    slots: entry.slots.map((slot) => ({
      slotId: slot.slotId,
      version: slot.version,
      entry: slot.entry,
    })),
  };
}

/**
 * Refresh the in-memory declaration journal from the shared history ledger so
 * a node sees declarations accepted by any other node. Only the shared
 * checkpoint carries accepted timestamps; a node with an in-memory journal
 * keeps its local state untouched.
 */
function syncReleaseJournal(release: {
  readonly manifest: string;
  readonly journal: ExtensionReleaseJournal;
}): void {
  const journal = release.journal;
  if (journal.store === null) return;
  const stored = journal.store.read(journal.manifest);
  if (stored.length === 0) return;
  const newest = stored[stored.length - 1]!;
  const newestDeclarations = declarationMap(newest.slots);
  if (
    journal.current === null ||
    journal.current.acceptedAt !== newest.acceptedAt ||
    !sameDeclarations(journal.current.declarations, newestDeclarations)
  ) {
    const previousEntry = stored.length >= 2 ? stored[stored.length - 2] : undefined;
    journal.current = {
      text: null,
      declarations: newestDeclarations,
      acceptedAt: newest.acceptedAt,
    };
    journal.previous = previousEntry === undefined ? null : declarationMap(previousEntry.slots);
  }
  journal.history.length = 0;
  journal.history.push(...[...stored].reverse().map(historyEntryView));
}

function observeReleaseDeclaration(
  journal: ExtensionReleaseJournal,
  text: string,
  now: () => number,
): void {
  if (journal.current?.text === text) return;
  let parsed: ExtensionReleaseManifest;
  try {
    parsed = parseExtensionReleaseManifest(text, journal.manifest);
  } catch {
    return;
  }
  const declarations = new Map<string, ExtensionReleaseDeclaration>();
  for (const [slotId, release] of Object.entries(parsed.slots)) {
    declarations.set(slotId, { slotId, version: release.version, entry: release.entry });
  }
  if (journal.store !== null) {
    const textDigest = createHash('sha256').update(text).digest('hex');
    const freshObservation = journal.current === null || journal.current.text === null;
    const outcome = journal.store.update<{
      readonly acceptedAt: number;
      readonly previous: ReadonlyMap<string, ExtensionReleaseDeclaration> | null;
      readonly entries: readonly ExtensionReleaseHistoryEntry[] | null;
    }>(journal.manifest, (entries) => {
      const latest = entries[entries.length - 1];
      const latestDeclarations = latest === undefined ? null : declarationMap(latest.slots);
      const sameText = latest !== undefined && latest.textDigest === textDigest;
      const legacySame =
        latest !== undefined &&
        latest.textDigest === undefined &&
        freshObservation &&
        latestDeclarations !== null &&
        sameDeclarations(latestDeclarations, declarations);
      if (sameText || legacySame) {
        const previousEntry = entries.length >= 2 ? entries[entries.length - 2] : undefined;
        return {
          declarations: null,
          result: {
            acceptedAt: latest.acceptedAt,
            previous:
              previousEntry === undefined ? null : declarationMap(previousEntry.slots),
            entries: null,
          },
        };
      }
      const acceptedAt = now();
      const next = [
        ...entries,
        { acceptedAt, slots: declarationSlots(declarations), textDigest },
      ].slice(-MAX_EXTENSION_RELEASE_HISTORY);
      return {
        declarations: next,
        result: { acceptedAt, previous: latestDeclarations, entries: next },
      };
    });
    journal.previous = outcome.previous;
    journal.current = { text, declarations, acceptedAt: outcome.acceptedAt };
    if (outcome.entries !== null) {
      journal.history.length = 0;
      journal.history.push(...[...outcome.entries].reverse().map(historyEntryView));
    }
    return;
  }
  journal.previous = journal.current === null ? null : journal.current.declarations;
  const acceptedAt = now();
  journal.current = { text, declarations, acceptedAt };
  journal.history.unshift({ acceptedAt, slots: declarationSlots(declarations) });
  if (journal.history.length > MAX_EXTENSION_RELEASE_HISTORY) {
    journal.history.length = MAX_EXTENSION_RELEASE_HISTORY;
  }
}

/** Current state of the declarative release watcher. */
export interface ExtensionReleaseStatus {
  readonly manifest: string;
  readonly running: boolean;
  readonly events: readonly ExtensionReleaseEvent[];
  /** Structured difference between the last two accepted manifest declarations, or `null` before the first. */
  readonly diff: ExtensionReleaseManifestDiff | null;
  /** Accepted manifest declarations, newest first. */
  readonly history: readonly ExtensionReleaseHistoryEntry[];
  /** Configured release approval policy and its records, or `null` when no gate is configured. */
  readonly gate: ExtensionReleaseGateSummary | null;
}

/**
 * Manifest change of one slot derived from a structured declaration diff.
 * Only slots present in the newer declaration have a change that can gate an
 * upgrade, so added and updated slots answer their kind and removed or
 * unchanged slots answer `null`.
 */
export function releaseChangeOf(
  diff: ExtensionReleaseManifestDiff | null,
  slotId: string,
): ExtensionReleaseGateChange | null {
  if (diff === null) return null;
  if (diff.added.some((slot) => slot.slotId === slotId)) {
    return { action: 'added', fromVersion: null, fromEntry: null };
  }
  const updated = diff.updated.find((slot) => slot.slotId === slotId);
  if (updated !== undefined) {
    return { action: 'updated', fromVersion: updated.fromVersion, fromEntry: updated.fromEntry };
  }
  return null;
}

/** Current two-version lease observed for one extension slot. */
export interface ExtensionLeaseView {
  readonly slotId: string;
  readonly active: string | null;
  readonly retiring: string | null;
  readonly revoked: readonly string[];
  /** Epoch ms when the active version took the lease, or `null` when unknown. */
  readonly activeSince: number | null;
  /** Epoch ms when the retiring version began draining, or `null` when unknown. */
  readonly retiringSince: number | null;
  /** Most recent versions that left the lease, oldest first. */
  readonly history: readonly ExtensionLeaseHistoryEntry[];
}

/** Closed query-parameter set accepted by `GET /control/extensions/{slotId}/audit`. */
export const EXTENSION_AUDIT_QUERY_KEYS: ReadonlySet<string> = new Set(['limit', 'before', 'after']);
export {
  EXTENSION_LEASE_HISTORY_OUTCOMES,
  EXTENSION_RELEASE_HISTORY_FILE,
  EXTENSION_UPGRADE_AUDIT_FILE,
  EXTENSION_UPGRADE_LEASE_FILE,
  EXTENSION_UPGRADE_LEASE_SCHEMA,
  EXTENSION_VERSION_PATTERN,
  MAX_EXTENSION_LEASE_HISTORY,
  type ExtensionLeaseHistoryEntry,
  type ExtensionLeaseHistoryOutcome,
  type ExtensionReleaseHistoryEntry,
  type ExtensionReleaseHistorySlot,
};
export {
  EXTENSION_RELEASE_GATE_ACTIONS,
  EXTENSION_RELEASE_GATE_FILE,
  EXTENSION_RELEASE_GATE_SCHEMA,
  EXTENSION_RELEASE_GATE_STATES,
  MAX_EXTENSION_RELEASE_GATE_MAJOR,
  MAX_EXTENSION_RELEASE_GATE_QUORUM,
  MAX_EXTENSION_RELEASE_GATE_RECORDS,
  MAX_EXTENSION_RELEASE_GATE_RULES,
  MAX_EXTENSION_RELEASE_GATE_TTL_MS,
  MIN_EXTENSION_RELEASE_GATE_TTL_MS,
  ExtensionReleaseGateStore,
  parseExtensionReleaseGateDecisionBody,
  parseExtensionReleaseGatePolicy,
  type ExtensionReleaseGateAction,
  type ExtensionReleaseGateChange,
  type ExtensionReleaseGateDecisionBody,
  type ExtensionReleaseGateDocument,
  type ExtensionReleaseGateEffectivePolicy,
  type ExtensionReleaseGateLeaseSummary,
  type ExtensionReleaseGateNotifySummary,
  type ExtensionReleaseGatePolicy,
  type ExtensionReleaseGateRecord,
  type ExtensionReleaseGateRule,
  type ExtensionReleaseGateRuleSummary,
  type ExtensionReleaseGateSignoff,
  type ExtensionReleaseGateState,
  type ExtensionReleaseGateStoreOptions,
  type ExtensionReleaseGateSummary,
  type ResolvedExtensionReleaseGatePolicy,
  type ResolvedExtensionReleaseGateRule,
};

/**
 * Parse the `limit` query parameter of an audit read: an integer in
 * `[1, MAX_EXTENSION_AUDIT_LIMIT]`, defaulting to the page size when absent.
 */
export function parseExtensionAuditLimit(url: URL): number {
  const raw = url.searchParams.get('limit');
  if (raw === null) return DEFAULT_EXTENSION_AUDIT_LIMIT;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_AUDIT_LIMIT}]`,
    );
  }
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXTENSION_AUDIT_LIMIT) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_AUDIT_LIMIT}]`,
    );
  }
  return limit;
}

/**
 * Parse one optional exclusive audit sequence cursor: `before` must be a
 * positive safe integer, `after` a non-negative safe integer. Returns
 * `undefined` when the parameter is absent.
 */
export function parseExtensionAuditCursor(
  url: URL,
  name: 'before' | 'after',
): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const label = name === 'before' ? 'a positive integer' : 'a non-negative integer';
  if (!/^\d+$/.test(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', `${name} must be ${label}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || (name === 'before' && value < 1)) {
    throw new NovaError('E_VALIDATION_FAILED', `${name} must be ${label}`);
  }
  return value;
}

function describeAuditError(error: unknown): ExtensionUpgradeAuditError {
  if (error instanceof Error) {
    const coded = error as Error & { readonly code?: unknown; readonly context?: unknown };
    const details = isPlainObject(coded.context) ? coded.context : undefined;
    return {
      code: typeof coded.code === 'string' ? coded.code : 'E_INTERNAL',
      message: error.message,
      ...(details === undefined ? {} : { details }),
    };
  }
  return { code: 'E_INTERNAL', message: String(error) };
}

function expectFunction(
  record: Record<string, unknown>,
  key: string,
): ((...args: never[]) => unknown) | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'function') {
    throw new ConfigError(`extensionUpgrades.${key}`, 'must be a function');
  }
  return value as (...args: never[]) => unknown;
}

function expectIntegerInRange(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(path, `must be an integer in [${min}, ${max}]`);
  }
  return value;
}

/** Validate and freeze the host extension-upgrade ports; `load` and config are mandatory. */
export function parseExtensionUpgradePorts(value: unknown): ExtensionUpgradePorts {
  if (!isPlainObject(value)) throw new ConfigError('extensionUpgrades', 'must be an object');
  for (const key of Object.keys(value)) {
    if (!PORT_KEYS.has(key)) {
      throw new ConfigError(`extensionUpgrades.${key}`, 'is not a supported field');
    }
  }
  const configuredVersion = expectFunction(value, 'configuredVersion');
  if (configuredVersion === undefined) {
    throw new ConfigError('extensionUpgrades.configuredVersion', 'must be a function');
  }
  const load = expectFunction(value, 'load');
  if (load === undefined) {
    throw new ConfigError('extensionUpgrades.load', 'must be a function');
  }
  const inUse = expectFunction(value, 'inUse');
  const sleep = expectFunction(value, 'sleep');
  const retireTimeoutMs = value['retireTimeoutMs'];
  const retirePollMs = value['retirePollMs'];
  return Object.freeze({
    configuredVersion: configuredVersion as ExtensionUpgradePorts['configuredVersion'],
    load: load as ExtensionUpgradePorts['load'],
    ...(inUse === undefined
      ? {}
      : { inUse: inUse as NonNullable<ExtensionUpgradePorts['inUse']> }),
    ...(sleep === undefined
      ? {}
      : { sleep: sleep as NonNullable<ExtensionUpgradePorts['sleep']> }),
    ...(retireTimeoutMs === undefined
      ? {}
      : {
          retireTimeoutMs: expectIntegerInRange(
            retireTimeoutMs,
            'extensionUpgrades.retireTimeoutMs',
            0,
            MAX_TIMEOUT_MS,
          ),
        }),
    ...(retirePollMs === undefined
      ? {}
      : {
          retirePollMs: expectIntegerInRange(
            retirePollMs,
            'extensionUpgrades.retirePollMs',
            1,
            MAX_POLL_MS,
          ),
        }),
  });
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

/** Validate an upgrade request body against the closed request shape. */
export function parseExtensionUpgradeBody(body: unknown): ExtensionUpgradeBody {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!BODY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const version = body['version'];
  if (typeof version !== 'string' || !EXTENSION_VERSION_PATTERN.test(version)) {
    invalid('body.version must match [A-Za-z0-9][A-Za-z0-9._+-]{0,63}');
  }
  const retireTimeoutMs = body['retireTimeoutMs'];
  if (
    retireTimeoutMs !== undefined &&
    (typeof retireTimeoutMs !== 'number' ||
      !Number.isInteger(retireTimeoutMs) ||
      retireTimeoutMs < 0 ||
      retireTimeoutMs > MAX_TIMEOUT_MS)
  ) {
    invalid(`body.retireTimeoutMs must be an integer in [0, ${MAX_TIMEOUT_MS}]`);
  }
  return {
    version,
    ...(retireTimeoutMs === undefined ? {} : { retireTimeoutMs: retireTimeoutMs as number }),
  };
}

/**
 * Normalise a refusal raised by the upstream orchestrator: a failed load
 * becomes the catalogue's `E_EXTENSION_LOAD_FAILED` with the slot and version
 * it named, a concurrent upgrade for the same slot answers the catalogue's
 * `409 E_UPGRADE_IN_PROGRESS`, and anything else is passed through unchanged
 * so an unexpected failure is never disguised as a load failure.
 */
export function translateExtensionUpgradeError(error: unknown): unknown {
  if (error instanceof ExtensionUpgradeError) {
    if (error.code === 'E_EXTENSION_UPGRADE_IN_PROGRESS') {
      return new NovaError('E_UPGRADE_IN_PROGRESS', error.message, {
        slotId: error.slotId,
        version: error.version,
      });
    }
    return new NovaError('E_EXTENSION_LOAD_FAILED', error.message, {
      slotId: error.slotId,
      version: error.version,
    });
  }
  return error;
}

/**
 * Normalise a release-manifest refusal: an unreadable or invalid manifest
 * becomes the catalogue's `E_EXTENSION_MANIFEST_INVALID` with the manifest
 * path and upstream error code, anything else passes through unchanged.
 */
export function translateExtensionReleaseError(error: unknown): unknown {
  if (error instanceof ExtensionReleaseManifestError) {
    return new NovaError('E_EXTENSION_MANIFEST_INVALID', error.message, {
      path: error.path,
      manifestError: error.code,
    });
  }
  return error;
}

/** Closed pattern for webhook recipient identifiers. */
const WEBHOOK_RECIPIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Validate and normalize one webhook recipient descriptor. */
function parseReleaseWebhookRecipient(
  value: unknown,
  path: string,
  index: number,
): ResolvedExtensionReleaseGateWebhookRecipient {
  if (typeof value === 'function') {
    return Object.freeze({
      id: `recipient-${index}`,
      callback: value as ReleaseGateWebhookCallback,
    });
  }
  if (!isPlainObject(value)) {
    throw new ConfigError(path, 'must be a function or a recipient object');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'id' && key !== 'callback' && key !== 'when' && key !== 'template') {
      throw new ConfigError(`${path}.${key}`, 'is not a supported webhook recipient field');
    }
  }
  const callback = value['callback'];
  if (typeof callback !== 'function') {
    throw new ConfigError(`${path}.callback`, 'must be a function');
  }
  const rawId = value['id'];
  let id = `recipient-${index}`;
  if (rawId !== undefined) {
    if (typeof rawId !== 'string' || !WEBHOOK_RECIPIENT_ID_PATTERN.test(rawId)) {
      throw new ConfigError(
        `${path}.id`,
        'must match [A-Za-z0-9][A-Za-z0-9._:-]{0,63}',
      );
    }
    id = rawId;
  }
  const when =
    value['when'] === undefined
      ? undefined
      : parseReleaseGateCondition(value['when'], `${path}.when`);
  const template =
    value['template'] === undefined
      ? undefined
      : parseExtensionReleaseGateWebhookTemplate(value['template'], `${path}.template`);
  return Object.freeze({
    id,
    callback: callback as ReleaseGateWebhookCallback,
    ...(when === undefined ? {} : { when }),
    ...(template === undefined ? {} : { template }),
  });
}

/**
 * Validate an outbound webhook option: a single callback or recipient
 * descriptor, a non-empty ordered list of recipients, or absent. Returns
 * frozen normalized recipients, or `null` when the option is off.
 */
export function parseExtensionReleaseGateWebhookRecipients(
  value: unknown,
  path: string,
): readonly ResolvedExtensionReleaseGateWebhookRecipient[] | null {
  if (value === undefined || value === null) return null;
  const single = typeof value === 'function' || isPlainObject(value);
  const list = single ? [value] : value;
  if (!Array.isArray(list) || list.length === 0) {
    throw new ConfigError(
      path,
      'must be a function, a recipient object, a non-empty array of recipients, or null',
    );
  }
  if (list.length > MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS) {
    throw new ConfigError(
      path,
      `must contain at most ${MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS} recipients`,
    );
  }
  const recipients: ResolvedExtensionReleaseGateWebhookRecipient[] = [];
  const ids = new Set<string>();
  for (const [index, entry] of list.entries()) {
    const entryPath = single ? path : `${path}[${index}]`;
    const recipient = parseReleaseWebhookRecipient(entry, entryPath, index);
    if (ids.has(recipient.id)) {
      throw new ConfigError(entryPath, `must not repeat recipient id ${recipient.id}`);
    }
    ids.add(recipient.id);
    recipients.push(recipient);
  }
  return Object.freeze(recipients);
}

/** Validate the server-level webhook option while preserving its declared shape. */
function parseReleaseWebhookOption(
  value: unknown,
  path: string,
): ExtensionReleaseGateWebhookInput | undefined {
  if (value === undefined || value === null) return undefined;
  parseExtensionReleaseGateWebhookRecipients(value, path);
  if (typeof value === 'function') return value as ReleaseGateWebhookCallback;
  if (Array.isArray(value)) {
    return Object.freeze([...(value as readonly ExtensionReleaseGateWebhookRecipientInput[])]);
  }
  return value as ExtensionReleaseGateWebhookRecipientOptions;
}

/**
 * Validate an inbound callback secret option: one non-empty token or a
 * rotation list of distinct tokens of at most 256 characters and 8 entries.
 */
function parseReleaseCallbackTokenList(
  value: unknown,
  path: string,
): readonly string[] | null {
  if (value === undefined || value === null) return null;
  const raw = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigError(path, 'must be a non-empty string, a non-empty array of strings, or null');
  }
  if (raw.length > MAX_EXTENSION_RELEASE_GATE_CALLBACK_TOKENS) {
    throw new ConfigError(
      path,
      `must contain at most ${MAX_EXTENSION_RELEASE_GATE_CALLBACK_TOKENS} tokens`,
    );
  }
  const tokens: string[] = [];
  for (const [index, entry] of raw.entries()) {
    const entryPath = typeof value === 'string' ? path : `${path}[${index}]`;
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > MAX_CALLBACK_TOKEN_LENGTH
    ) {
      throw new ConfigError(
        entryPath,
        `must be a non-empty string of at most ${MAX_CALLBACK_TOKEN_LENGTH} characters`,
      );
    }
    if (tokens.includes(entry)) {
      throw new ConfigError(entryPath, 'must not repeat tokens');
    }
    tokens.push(entry);
  }
  return Object.freeze(tokens);
}

/**
 * Validate one lease option object. `fields` is the closed set of accepted
 * keys so the server-level `extensionReleases.lease` cannot name a file path
 * while the surface-level option can override the derived lease document.
 */
function parseReleaseGateLeaseOption(
  value: unknown,
  path: string,
  fields: readonly string[],
): ExtensionReleaseGateLeaseOptions {
  if (!isPlainObject(value)) throw new ConfigError(path, 'must be an object or null');
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported field');
    }
  }
  const holderId = parseExtensionLedgerLeaseHolderId(value['holderId'], `${path}.holderId`);
  const rawLeaseMs = value['leaseMs'];
  const leaseMs =
    rawLeaseMs === undefined ? undefined : parseExtensionLedgerLeaseMs(rawLeaseMs, `${path}.leaseMs`);
  const rawFile = value['file'];
  if (rawFile !== undefined && (typeof rawFile !== 'string' || rawFile.length === 0)) {
    throw new ConfigError(`${path}.file`, 'must be a non-empty string');
  }
  return {
    holderId,
    ...(leaseMs === undefined ? {} : { leaseMs }),
    ...(rawFile === undefined ? {} : { file: rawFile as string }),
  };
}

/** Validate and freeze the server-level `extensionReleases` option. */
export function parseExtensionReleaseOptions(value: unknown): ExtensionReleaseOptions | null {
  if (value === undefined) return null;
  if (!isPlainObject(value)) throw new ConfigError('extensionReleases', 'must be an object');
  for (const key of Object.keys(value)) {
    if (!RELEASE_OPTION_KEYS.has(key)) {
      throw new ConfigError(`extensionReleases.${key}`, 'is not a supported field');
    }
  }
  const manifest = value['manifest'];
  if (typeof manifest !== 'string' || manifest.length === 0) {
    throw new ConfigError('extensionReleases.manifest', 'must be a non-empty string');
  }
  const pollMs = value['pollMs'];
  const parsedPollMs =
    pollMs === undefined
      ? undefined
      : expectIntegerInRange(pollMs, 'extensionReleases.pollMs', 1, MAX_POLL_MS);
  const gateValue = value['gate'];
  let gate: ExtensionReleaseGatePolicy | undefined;
  if (gateValue !== undefined) {
    const parsedGate = parseExtensionReleaseGatePolicy(gateValue, 'extensionReleases.gate');
    const raw = gateValue as Record<string, unknown>;
    gate = Object.freeze({
      ...(raw['actions'] === undefined ? {} : { actions: parsedGate.actions }),
      ...(raw['slots'] === undefined ? {} : { slots: parsedGate.slots }),
      ...(raw['quorum'] === undefined ? {} : { quorum: parsedGate.quorum }),
      ...(raw['ttlMs'] === undefined ? {} : { ttlMs: parsedGate.ttlMs }),
      ...(raw['remindBeforeMs'] === undefined
        ? {}
        : { remindBeforeMs: parsedGate.remindBeforeMs }),
      ...(raw['escalations'] === undefined ? {} : { escalations: parsedGate.escalations }),
      ...(raw['freezeWindows'] === undefined ? {} : { freezeWindows: parsedGate.freezeWindows }),
      ...(raw['rules'] === undefined
        ? {}
        : {
            rules: parsedGate.rules.map((rule) => ({
              actions: [...rule.actions],
              slots: [...rule.slots],
              ...(rule.minMajorDelta === undefined ? {} : { minMajorDelta: rule.minMajorDelta }),
              ...(rule.toMajorAtLeast === undefined ? {} : { toMajorAtLeast: rule.toMajorAtLeast }),
              ...(rule.entryPatterns === undefined
                ? {}
                : { entryPatterns: [...rule.entryPatterns] }),
              ...(rule.fromEntryPatterns === undefined
                ? {}
                : { fromEntryPatterns: [...rule.fromEntryPatterns] }),
              ...(rule.condition === undefined ? {} : { condition: rule.condition.source }),
              quorum: rule.quorum,
              ...(rule.ttlMs === undefined ? {} : { ttlMs: rule.ttlMs }),
              ...(rule.freezeWindows === undefined ? {} : { freezeWindows: rule.freezeWindows }),
            })),
          }),
    });
  }
  const rawReminder = value['reminder'];
  let reminder: ReleaseGateReminderCallback | undefined;
  if (rawReminder !== undefined && rawReminder !== null) {
    if (typeof rawReminder !== 'function') {
      throw new ConfigError('extensionReleases.reminder', 'must be a function or null');
    }
    reminder = rawReminder as ReleaseGateReminderCallback;
  }
  const rawEscalation = value['escalation'];
  let escalation: ReleaseGateEscalationCallback | undefined;
  if (rawEscalation !== undefined && rawEscalation !== null) {
    if (typeof rawEscalation !== 'function') {
      throw new ConfigError('extensionReleases.escalation', 'must be a function or null');
    }
    escalation = rawEscalation as ReleaseGateEscalationCallback;
  }
  const rawWebhook = value['webhook'];
  const webhook = parseReleaseWebhookOption(rawWebhook, 'extensionReleases.webhook');
  const rawSigning = value['webhookSigning'];
  let webhookSigning: ExtensionReleaseGateWebhookSigningOption | undefined;
  if (rawSigning !== undefined && rawSigning !== null) {
    const resolvedSigning = parseExtensionReleaseGateWebhookSigning(
      rawSigning,
      'extensionReleases.webhookSigning',
    )!;
    webhookSigning = resolvedSigning.keys.map((key) => ({
      id: key.id,
      secret: key.secret,
      ...(key.expiresAt === undefined ? {} : { expiresAt: key.expiresAt }),
    }));
  }
  const rawCallbackToken = value['callbackToken'];
  let callbackToken: string | readonly string[] | undefined;
  if (rawCallbackToken !== undefined && rawCallbackToken !== null) {
    const tokens = parseReleaseCallbackTokenList(
      rawCallbackToken,
      'extensionReleases.callbackToken',
    )!;
    callbackToken = typeof rawCallbackToken === 'string' ? rawCallbackToken : tokens;
  }
  const rawRetry = value['retry'];
  const retry =
    rawRetry === undefined || rawRetry === null
      ? undefined
      : parseExtensionReleaseGateRetryPolicy(rawRetry, 'extensionReleases.retry');
  const rawDeadLetterRedrive = value['deadLetterRedrive'];
  const deadLetterRedrive =
    rawDeadLetterRedrive === undefined || rawDeadLetterRedrive === null
      ? undefined
      : parseExtensionReleaseGateDeadLetterRedrivePolicy(
          rawDeadLetterRedrive,
          'extensionReleases.deadLetterRedrive',
        )!;
  const rawSignatureTolerance = value['signatureTolerance'];
  const signatureTolerance =
    rawSignatureTolerance === undefined
      ? undefined
      : parseExtensionReleaseGateSignatureTolerancePolicy(
          rawSignatureTolerance,
          'extensionReleases.signatureTolerance',
        );
  const rawLease = value['lease'];
  const lease =
    rawLease === undefined || rawLease === null
      ? undefined
      : parseReleaseGateLeaseOption(rawLease, 'extensionReleases.lease', ['holderId', 'leaseMs']);
  const rawNotify = value['notify'];
  let notify: ExtensionNotificationOption | undefined;
  if (rawNotify !== undefined && rawNotify !== null) {
    parseExtensionNotificationTransport(rawNotify, 'extensionReleases.notify');
    notify = rawNotify as ExtensionNotificationOption;
  }
  const rawQuorum = value['quorum'];
  let quorum: ExtensionReleaseGateQuorumSettings | undefined;
  if (rawQuorum !== undefined && rawQuorum !== null) {
    const parsedQuorum = parseExtensionLedgerQuorumOption(
      rawQuorum,
      'extensionReleases.quorum',
      false,
    );
    quorum = {
      writerId: parsedQuorum.writerId,
      quorum: parsedQuorum.quorum,
      ...(parsedQuorum.writers === null ? {} : { writers: [...parsedQuorum.writers] }),
      ttlMs: parsedQuorum.ttlMs,
    };
  }
  return Object.freeze({
    manifest,
    ...(parsedPollMs === undefined ? {} : { pollMs: parsedPollMs }),
    ...(gate === undefined ? {} : { gate }),
    ...(reminder === undefined ? {} : { reminder }),
    ...(escalation === undefined ? {} : { escalation }),
    ...(webhook === undefined ? {} : { webhook }),
    ...(webhookSigning === undefined ? {} : { webhookSigning }),
    ...(callbackToken === undefined ? {} : { callbackToken }),
    ...(retry === undefined ? {} : { retry }),
    ...(deadLetterRedrive === undefined ? {} : { deadLetterRedrive }),
    ...(signatureTolerance === undefined ? {} : { signatureTolerance }),
    ...(lease === undefined ? {} : { lease }),
    ...(notify === undefined ? {} : { notify }),
    ...(quorum === undefined ? {} : { quorum }),
  });
}

/** Validate a `POST /control/extensions/releases/refresh` body; an empty body means no force. */
export function parseExtensionReleaseRefreshBody(body: unknown): ExtensionReleaseRefreshBody {
  if (body === undefined) return { force: false };
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!RELEASE_REFRESH_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const force = body['force'];
  if (force !== undefined && typeof force !== 'boolean') {
    invalid('body.force must be a boolean');
  }
  return { force: force === true };
}

function parseSurfaceReleaseOptions(options: ExtensionUpgradeSurfaceOptions): {
  readonly manifest: string | null;
  readonly pollMs: number | undefined;
  readonly historyFile: string | null;
  readonly gate: ResolvedExtensionReleaseGatePolicy | null;
  readonly gateFile: string | null;
  readonly freezeWindowsFile: string | null;
  readonly signingRevocationsFile: string | null;
  readonly signatureTolerance: number;
  readonly reminder: ReleaseGateReminderCallback | null;
  readonly escalation: ReleaseGateEscalationCallback | null;
  readonly webhooks: readonly ResolvedExtensionReleaseGateWebhookRecipient[];
  readonly signing: ResolvedExtensionReleaseGateWebhookSigning | null;
  readonly retry: ResolvedExtensionReleaseGateRetryPolicy;
  readonly deadLetterRedrive: ResolvedExtensionReleaseGateDeadLetterRedrivePolicy | null;
  readonly lease: ResolvedExtensionReleaseGateLease | null;
  readonly notify: ResolvedExtensionNotificationTransport | null;
  readonly quorum: ResolvedExtensionLedgerQuorum | null;
  readonly tokens: readonly string[];
} {
  const manifest = options.releaseManifest;
  if (
    manifest !== undefined &&
    manifest !== null &&
    (typeof manifest !== 'string' || manifest.length === 0)
  ) {
    throw new ConfigError('extensionUpgrades.releaseManifest', 'must be a non-empty string or null');
  }
  const historyFile = options.releaseHistoryFile;
  if (
    historyFile !== undefined &&
    historyFile !== null &&
    (typeof historyFile !== 'string' || historyFile.length === 0)
  ) {
    throw new ConfigError(
      'extensionUpgrades.releaseHistoryFile',
      'must be a non-empty string or null',
    );
  }
  let pollMs: number | undefined;
  if (options.releasePollMs !== undefined) {
    if (
      typeof options.releasePollMs !== 'number' ||
      !Number.isInteger(options.releasePollMs) ||
      options.releasePollMs < 1 ||
      options.releasePollMs > MAX_POLL_MS
    ) {
      throw new ConfigError(
        'extensionUpgrades.releasePollMs',
        `must be an integer in [1, ${MAX_POLL_MS}]`,
      );
    }
    pollMs = options.releasePollMs;
  }
  const gate =
    options.releaseGate === undefined || options.releaseGate === null
      ? null
      : parseExtensionReleaseGatePolicy(options.releaseGate, 'extensionUpgrades.releaseGate');
  const gateFile = options.releaseGateFile;
  if (
    gateFile !== undefined &&
    gateFile !== null &&
    (typeof gateFile !== 'string' || gateFile.length === 0)
  ) {
    throw new ConfigError(
      'extensionUpgrades.releaseGateFile',
      'must be a non-empty string or null',
    );
  }
  const freezeWindowsFile = options.releaseFreezeWindowsFile;
  if (
    freezeWindowsFile !== undefined &&
    freezeWindowsFile !== null &&
    (typeof freezeWindowsFile !== 'string' || freezeWindowsFile.length === 0)
  ) {
    throw new ConfigError(
      'extensionUpgrades.releaseFreezeWindowsFile',
      'must be a non-empty string or null',
    );
  }
  const signingRevocationsFile = options.releaseSigningRevocationsFile;
  if (
    signingRevocationsFile !== undefined &&
    signingRevocationsFile !== null &&
    (typeof signingRevocationsFile !== 'string' || signingRevocationsFile.length === 0)
  ) {
    throw new ConfigError(
      'extensionUpgrades.releaseSigningRevocationsFile',
      'must be a non-empty string or null',
    );
  }
  const signatureTolerance = parseExtensionReleaseGateSignatureTolerancePolicy(
    options.releaseGateSignatureTolerance,
    'extensionUpgrades.releaseGateSignatureTolerance',
  );
  const explicitReminder = options.releaseGateReminder;
  if (
    explicitReminder !== undefined &&
    explicitReminder !== null &&
    typeof explicitReminder !== 'function'
  ) {
    throw new ConfigError('extensionUpgrades.releaseGateReminder', 'must be a function or null');
  }
  const explicitEscalation = options.releaseGateEscalation;
  if (
    explicitEscalation !== undefined &&
    explicitEscalation !== null &&
    typeof explicitEscalation !== 'function'
  ) {
    throw new ConfigError(
      'extensionUpgrades.releaseGateEscalation',
      'must be a function or null',
    );
  }
  let webhooks =
    parseExtensionReleaseGateWebhookRecipients(
      options.releaseGateWebhook,
      'extensionUpgrades.releaseGateWebhook',
    ) ?? [];
  const signing = parseExtensionReleaseGateWebhookSigning(
    options.releaseGateWebhookSigning,
    'extensionUpgrades.releaseGateWebhookSigning',
  );
  const retry = parseExtensionReleaseGateRetryPolicy(
    options.releaseGateRetry,
    'extensionUpgrades.releaseGateRetry',
  );
  const deadLetterRedrive = parseExtensionReleaseGateDeadLetterRedrivePolicy(
    options.releaseGateDeadLetterRedrive,
    'extensionUpgrades.releaseGateDeadLetterRedrive',
  );
  const tokens =
    parseReleaseCallbackTokenList(
      options.releaseGateCallbackToken,
      'extensionUpgrades.releaseGateCallbackToken',
    ) ?? [];
  let lease: ResolvedExtensionReleaseGateLease | null = null;
  if (options.releaseGateLease !== undefined && options.releaseGateLease !== null) {
    const parsedLease = parseReleaseGateLeaseOption(
      options.releaseGateLease,
      'extensionUpgrades.releaseGateLease',
      ['holderId', 'leaseMs', 'file'],
    );
    if (gate === null || gateFile === undefined || gateFile === null) {
      throw new ConfigError(
        'extensionUpgrades.releaseGateLease',
        'requires releaseGate and releaseGateFile',
      );
    }
    lease = {
      file: parsedLease.file ?? `${gateFile}${EXTENSION_LEDGER_LEASE_SUFFIX}`,
      holderId: parsedLease.holderId,
      leaseMs: parsedLease.leaseMs ?? DEFAULT_EXTENSION_LEDGER_LEASE_MS,
    };
  }
  let notify: ResolvedExtensionNotificationTransport | null = null;
  if (options.releaseGateNotify !== undefined && options.releaseGateNotify !== null) {
    if (gate === null) {
      throw new ConfigError('extensionUpgrades.releaseGateNotify', 'requires releaseGate');
    }
    notify = parseExtensionNotificationTransport(
      options.releaseGateNotify,
      'extensionUpgrades.releaseGateNotify',
    );
  }
  let quorum: ResolvedExtensionLedgerQuorum | null = null;
  if (options.releaseGateQuorum !== undefined && options.releaseGateQuorum !== null) {
    if (gate === null || gateFile === undefined || gateFile === null) {
      throw new ConfigError(
        'extensionUpgrades.releaseGateQuorum',
        'requires releaseGate and releaseGateFile',
      );
    }
    const parsedQuorum = parseExtensionLedgerQuorumOption(
      options.releaseGateQuorum,
      'extensionUpgrades.releaseGateQuorum',
      true,
    );
    quorum = {
      file: parsedQuorum.file ?? `${gateFile}${EXTENSION_LEDGER_QUORUM_SUFFIX}`,
      writerId: parsedQuorum.writerId,
      quorum: parsedQuorum.quorum,
      writers: parsedQuorum.writers,
      ttlMs: parsedQuorum.ttlMs,
    };
  }
  const notifyCallbacks: ExtensionNotificationCallbacks | null =
    notify === null ? null : createExtensionNotificationCallbacks(notify);
  if (notifyCallbacks !== null) {
    let recipientId = 'notify';
    let suffix = 1;
    while (webhooks.some((recipient) => recipient.id === recipientId)) {
      suffix += 1;
      recipientId = `notify-${suffix}`;
    }
    webhooks = [...webhooks, { id: recipientId, callback: notifyCallbacks.webhook }];
  }
  return {
    manifest: manifest ?? null,
    pollMs,
    historyFile: historyFile ?? null,
    gate,
    gateFile: gateFile ?? null,
    freezeWindowsFile: freezeWindowsFile ?? null,
    signingRevocationsFile: signingRevocationsFile ?? null,
    signatureTolerance,
    reminder: combineReleaseGateCallbacks(
      explicitReminder ?? null,
      notifyCallbacks === null ? null : notifyCallbacks.reminder,
    ),
    escalation: combineReleaseGateCallbacks(
      explicitEscalation ?? null,
      notifyCallbacks === null ? null : notifyCallbacks.escalation,
    ),
    webhooks,
    signing,
    retry,
    deadLetterRedrive,
    lease,
    notify,
    quorum,
    tokens,
  };
}

/**
 * Compose an optional host callback with the built-in notification transport
 * callback. A single callback keeps its exact function identity so synchronous
 * throws stay synchronous; when both are configured the host callback runs
 * first and the built-in transport second.
 */
function combineReleaseGateCallbacks<Args extends readonly unknown[]>(
  first: ((...args: Args) => void | Promise<void>) | null,
  second: ((...args: Args) => void | Promise<void>) | null,
): ((...args: Args) => void | Promise<void>) | null {
  if (first === null) return second;
  if (second === null) return first;
  return async (...args: Args): Promise<void> => {
    await first(...args);
    await second(...args);
  };
}

/** Deep-clone the mutable lists of one release approval record for callers. */
function cloneReleaseGateRecordView(
  record: ExtensionReleaseGateRecord,
): ExtensionReleaseGateRecord {
  return {
    ...record,
    signoffs: record.signoffs.map((entry) => ({ ...entry })),
    ...(record.callbackReceipts === undefined
      ? {}
      : { callbackReceipts: record.callbackReceipts.map((entry) => ({ ...entry })) }),
    ...(record.webhookDeadLetters === undefined
      ? {}
      : { webhookDeadLetters: record.webhookDeadLetters.map((entry) => ({ ...entry })) }),
  };
}

/** Exponential backoff instant after `attempts` failed delivery attempts. */
function releaseGateRetryAt(
  retry: ResolvedExtensionReleaseGateRetryPolicy,
  now: number,
  attempts: number,
): number {
  const delay = Math.min(
    retry.backoffMs * 2 ** (attempts - 1),
    MAX_EXTENSION_RELEASE_GATE_RETRY_BACKOFF_MS,
  );
  return now + delay;
}

/** Replace or append one recipient's webhook delivery, ordered by recipient. */
function mergeWebhookDeliveries(
  existing: readonly ExtensionReleaseGateWebhookDelivery[] | undefined,
  entry: ExtensionReleaseGateWebhookDelivery,
): ExtensionReleaseGateWebhookDelivery[] {
  const merged = (existing ?? []).filter((item) => item.recipient !== entry.recipient);
  merged.push(entry);
  merged.sort((left, right) => left.recipient - right.recipient);
  return merged;
}

/** Replace or append one dead-lettered recipient, ordered by recipient. */
function mergeWebhookDeadLetters(
  existing: readonly ExtensionReleaseGateWebhookDeadLetter[] | undefined,
  entry: ExtensionReleaseGateWebhookDeadLetter,
): ExtensionReleaseGateWebhookDeadLetter[] {
  const merged = (existing ?? []).filter((item) => item.recipient !== entry.recipient);
  merged.push(entry);
  merged.sort((left, right) => left.recipient - right.recipient);
  return merged;
}

/** Constant-time comparison of one presented token with the configured callback secret. */
function releaseGateCallbackTokenMatches(expected: string, presented: string): boolean {
  const expectedDigest = createHash('sha256').update(expected).digest();
  const presentedDigest = createHash('sha256').update(presented).digest();
  return timingSafeEqual(expectedDigest, presentedDigest);
}

/** Project orchestrator stats onto the compact outcome shape stored in the audit trail. */
function releaseOutcomeOf(stats: ExtensionUpgradeStats): Readonly<Record<string, unknown>> {
  return {
    slotId: stats.slotId,
    ...(stats.fromVersion === undefined ? {} : { fromVersion: stats.fromVersion }),
    toVersion: stats.toVersion,
    loaded: stats.loaded,
    retired: stats.retired,
    phase: stats.phase === 'retiring' ? 'retiring' : 'completed',
    ...(stats.pendingVersion === undefined ? {} : { pendingVersion: stats.pendingVersion }),
    ...(stats.reason === undefined ? {} : { reason: stats.reason }),
  };
}

/**
 * One extension-slot lifecycle exposed to the control routes. The surface owns
 * the upstream registry, orchestrator and control port adapter, validates each
 * request before the lease moves and serialises mutations per slot so two
 * concurrent upgrades of the same slot cannot interleave their two-version
 * leases.
 *
 * When a lease checkpoint is configured, the surface restores committed leases
 * on startup (for slots whose configured version still matches the checkpoint
 * active version) and checkpoints every committed mutation, so an idempotent
 * replay, rollback or retire survives a restart.
 */
export class ExtensionUpgradeSurface {
  readonly #registry: ExtensionRegistry;
  readonly #orchestrator: ExtensionUpgradeOrchestrator;
  readonly #upgrade: NonNullable<ReturnType<typeof extensionUpgradesPort>['upgrade']>;
  readonly #rollback: NonNullable<ReturnType<typeof extensionUpgradesPort>['rollback']>;
  readonly #inFlight = new Set<string>();
  readonly #audit: ExtensionUpgradeAuditLog | null;
  readonly #leases: ExtensionUpgradeLeaseStore | null;
  readonly #release: {
    readonly manifest: string;
    readonly journal: ExtensionReleaseJournal;
    readonly watcher: ExtensionReleaseWatcher;
    readonly pollMs: number | undefined;
  } | null;
  readonly #releaseGate: ExtensionReleaseGateRuntime | null;
  readonly #releaseGateReminder: ReleaseGateReminderCallback | null;
  readonly #releaseGateEscalation: ReleaseGateEscalationCallback | null;
  readonly #releaseGateWebhooks: readonly ResolvedExtensionReleaseGateWebhookRecipient[];
  readonly #releaseGateWebhookSigning: ResolvedExtensionReleaseGateWebhookSigning | null;
  readonly #releaseGateDeadLetterRedrive: ResolvedExtensionReleaseGateDeadLetterRedrivePolicy | null;
  readonly #releaseGateSignatureTolerance: number;
  readonly #releaseGateNotify: ResolvedExtensionNotificationTransport | null;
  readonly #releaseGateQuorum: ResolvedExtensionLedgerQuorum | null;
  #releaseGateLeaseGrant: ExtensionLedgerLeaseGrant | null = null;
  readonly #releaseGateCallbackTokens: readonly string[];
  #reminderRun: Promise<number> | null = null;
  #escalationRun: Promise<number> | null = null;
  #webhookRun: Promise<number> | null = null;
  readonly #releaseGateCallbackRuns = new Map<string, Promise<ExtensionReleaseGateCallbackResult>>();
  #notifyingReminder = false;
  #notifyingEscalation = false;
  #notifyingWebhook = false;
  #releaseExpiryTimer: ReturnType<typeof setInterval> | null = null;
  readonly #now: () => number;
  readonly #leaseTimes = new Map<
    string,
    {
      active: string;
      activeSince: number | null;
      retiring: string | null;
      retiringSince: number | null;
      history: ExtensionLeaseHistoryEntry[];
    }
  >();

  constructor(ports: ExtensionUpgradePorts, options: ExtensionUpgradeSurfaceOptions = {}) {
    const parsed = parseExtensionUpgradePorts(ports);
    const release = parseSurfaceReleaseOptions(options);
    this.#releaseGateReminder = release.reminder;
    this.#releaseGateEscalation = release.escalation;
    this.#releaseGateWebhooks = release.webhooks;
    this.#releaseGateNotify = release.notify;
    this.#releaseGateQuorum = release.quorum;
    this.#releaseGateWebhookSigning = release.signing;
    this.#releaseGateDeadLetterRedrive = release.deadLetterRedrive;
    this.#releaseGateSignatureTolerance = release.signatureTolerance;
    this.#releaseGateCallbackTokens = release.tokens;
    this.#now = options.now ?? Date.now;
    this.#audit =
      options.auditFile === undefined || options.auditFile === null
        ? null
        : new ExtensionUpgradeAuditLog({
            file: options.auditFile,
            ...(options.auditMaxBytes === undefined ? {} : { maxBytes: options.auditMaxBytes }),
            ...(options.auditKeepArchives === undefined
              ? {}
              : { keepArchives: options.auditKeepArchives }),
          });
    this.#leases =
      options.leaseFile === undefined || options.leaseFile === null
        ? null
        : new ExtensionUpgradeLeaseStore({ file: options.leaseFile });
    const restored = this.#leases === null ? {} : this.#leases.read();
    const restoreActive = new Map<string, string>();
    const restorePrevious = new Map<string, string>();
    for (const slotId of EXTENSION_SLOT_IDS) {
      const lease = restored[slotId];
      if (lease === undefined) continue;
      let configured: string | undefined;
      try {
        configured = parsed.configuredVersion(slotId);
      } catch {
        // A host that cannot name its configured version has no lease to restore;
        // the next control call reports the same failure to its caller.
        continue;
      }
      if (configured !== lease.active) continue;
      restoreActive.set(slotId, lease.active);
      restorePrevious.set(slotId, lease.retiring ?? lease.active);
      this.#leaseTimes.set(slotId, {
        active: lease.active,
        activeSince: lease.activeSince ?? null,
        retiring: lease.retiring ?? null,
        retiringSince: lease.retiring === undefined ? null : (lease.retiringSince ?? null),
        history: (lease.history ?? []).map((entry) => ({ ...entry })),
      });
    }
    this.#registry = new ExtensionRegistry(
      {
        version: (slotId) => {
          if (!EXTENSION_SLOT_IDS.includes(slotId)) return undefined;
          const previous = restorePrevious.get(slotId);
          if (previous !== undefined) {
            restorePrevious.delete(slotId);
            return previous;
          }
          const version = parsed.configuredVersion(slotId);
          if (version === undefined) return undefined;
          if (typeof version !== 'string' || !EXTENSION_VERSION_PATTERN.test(version)) {
            throw new NovaError(
              'E_INTERNAL',
              'extensionUpgrades.configuredVersion must return a version string or undefined',
              { slotId },
            );
          }
          return version;
        },
      },
      { inUse: (slotId, version) => parsed.inUse?.(slotId, version) ?? false },
    );
    for (const [slotId, active] of restoreActive) {
      this.#registry.register(slotId, active);
    }
    this.#orchestrator = new ExtensionUpgradeOrchestrator({
      registry: this.#registry,
      load: async (slotId, version, loadOptions) => {
        await parsed.load(slotId, version, loadOptions);
      },
      ...(parsed.retireTimeoutMs === undefined ? {} : { retireTimeoutMs: parsed.retireTimeoutMs }),
      ...(parsed.retirePollMs === undefined ? {} : { retirePollMs: parsed.retirePollMs }),
      ...(parsed.sleep === undefined ? {} : { sleep: parsed.sleep }),
    });
    const port = extensionUpgradesPort({ registry: this.#registry, orchestrator: this.#orchestrator });
    this.#upgrade = port.upgrade!;
    this.#rollback = port.rollback!;
    const manifest = release.manifest;
    const historyStore =
      manifest === null || release.historyFile === null
        ? null
        : new ExtensionReleaseHistoryStore({ file: release.historyFile });
    const journal: ExtensionReleaseJournal = {
      current: null,
      previous: null,
      history: [],
      manifest: manifest ?? '',
      store: historyStore,
    };
    if (manifest !== null && historyStore !== null) {
      const stored = historyStore.read(manifest);
      if (stored.length > 0) {
        const newest = stored[stored.length - 1]!;
        const previousEntry = stored.length >= 2 ? stored[stored.length - 2] : undefined;
        journal.current = {
          text: null,
          declarations: declarationMap(newest.slots),
          acceptedAt: newest.acceptedAt,
        };
        journal.previous =
          previousEntry === undefined ? null : declarationMap(previousEntry.slots);
        journal.history.push(
          ...[...stored].reverse().map((entry) => ({
            acceptedAt: entry.acceptedAt,
            slots: entry.slots.map((slot) => ({
              slotId: slot.slotId,
              version: slot.version,
              entry: slot.entry,
            })),
          })),
        );
      }
    }
    const gateStore =
      manifest === null || release.gate === null || release.gateFile === null
        ? null
        : new ExtensionReleaseGateStore({ file: release.gateFile });
    const windowStore =
      manifest === null || release.gate === null || release.freezeWindowsFile === null
        ? null
        : new ExtensionReleaseFreezeWindowStore({ file: release.freezeWindowsFile });
    const revocationStore =
      manifest === null || release.gate === null || release.signingRevocationsFile === null
        ? null
        : new ExtensionReleaseSigningKeyRevocationStore({ file: release.signingRevocationsFile });
    this.#releaseGate =
      manifest === null || release.gate === null
        ? null
        : {
            policy: release.gate,
            store: gateStore,
            windowStore,
            revocationStore,
            lease: release.lease,
            retry: release.retry,
            manifest,
            records: gateStore === null ? [] : [...gateStore.read(manifest)],
            windows: windowStore === null ? [] : [...windowStore.read(manifest)],
            archive: windowStore === null ? [] : [...windowStore.readArchive(manifest)],
            revocations: revocationStore === null ? [] : [...revocationStore.read(manifest)],
          };
    this.#release =
      manifest === null
        ? null
        : {
            manifest,
            journal,
            pollMs: release.pollMs,
            watcher: new ExtensionReleaseWatcher({
              manifest,
              registry: this.#registry,
              // The watcher only calls `upgrade`; routing it through the surface keeps
              // manifest-driven upgrades inside the per-slot guard, audit trail and
              // lease checkpoint instead of bypassing them.
              orchestrator: {
                upgrade: (plan: ExtensionUpgradePlan, callOptions?: ExtensionUpgradeCallOptions) =>
                  this.#applyRelease(plan, callOptions),
              } as unknown as ExtensionUpgradeOrchestrator,
              // Intercept the exact text the watcher reads so the accepted declaration
              // journal follows the same parse rule as the watcher itself.
              readFile: async (path: string) => {
                const text = await readFileText(path, 'utf8');
                observeReleaseDeclaration(journal, text, this.#now);
                return text;
              },
              ...(release.pollMs === undefined ? {} : { intervalMs: release.pollMs }),
            }),
          };
  }

  /**
   * Apply one release-manifest slot declaration through the same guard, audit
   * and lease checkpoint as an HTTP upgrade. Unknown or unconfigured slots and
   * malformed versions are refused before any lease moves.
   */
  async #applyRelease(
    plan: ExtensionUpgradePlan,
    options?: ExtensionUpgradeCallOptions,
  ): Promise<ExtensionUpgradeStats> {
    const { slotId, version } = plan;
    if (!EXTENSION_SLOT_IDS.includes(slotId)) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} is not a known slot`, { slotId });
    }
    if (!EXTENSION_VERSION_PATTERN.test(version)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'release version must match [A-Za-z0-9][A-Za-z0-9._+-]{0,63}',
        { slotId },
      );
    }
    const known =
      this.#registry.resolve(slotId) !== undefined ||
      this.#registry.configuredVersion(slotId) !== undefined;
    if (!known) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} is not configured`, { slotId });
    }
    this.#assertIdle(slotId);
    const gateRecordId = this.#evaluateReleaseGate(slotId, version, options?.entry);
    this.#inFlight.add(slotId);
    try {
      const stats = await this.#orchestrator.upgrade({ slotId, version }, options);
      this.#inFlight.delete(slotId);
      this.#commitLease();
      this.#completeReleaseGate(gateRecordId, 'applied');
      this.#record('upgrade', slotId, true, releaseOutcomeOf(stats));
      return stats;
    } catch (error) {
      this.#inFlight.delete(slotId);
      const translated = translateExtensionUpgradeError(error);
      const failure = describeAuditError(translated);
      this.#completeReleaseGate(gateRecordId, 'failed', failure.message);
      this.#record('upgrade', slotId, false, {}, failure);
      throw translated;
    }
  }

  /**
   * Evaluate the release approval gate for one manifest-driven upgrade. An
   * unapproved change opens or reuses one pending record and refuses with
   * `E_EXTENSION_RELEASE_APPROVAL_REQUIRED`; a pending record past its captured
   * deadline is marked `expired` and refuses with
   * `E_EXTENSION_RELEASE_APPROVAL_EXPIRED` while the next refresh opens a fresh
   * pending record; a rejected target refuses with
   * `E_EXTENSION_RELEASE_APPROVAL_REJECTED`; a change that would apply inside a
   * weekly freeze window refuses with `E_EXTENSION_RELEASE_FROZEN` and the
   * window end; an approved or previously failed target returns its record id
   * so the upgrade outcome can complete it.
   */
  #evaluateReleaseGate(slotId: string, version: string, entry?: string): string | null {
    const gate = this.#releaseGate;
    if (gate === null) return null;
    const release = this.#release!;
    syncReleaseJournal(release);
    const outcome = this.#gateTransaction<
      | { readonly kind: 'skip' }
      | { readonly kind: 'allow'; readonly recordId: string }
      | { readonly kind: 'error'; readonly error: NovaError }
    >(gate, (records) => {
      const current = release.journal.current!;
      const diff = diffReleaseDeclarations(
        release.manifest,
        release.journal.previous,
        current.declarations,
        current.acceptedAt,
      );
      const decision = decideExtensionReleaseGate(this.#effectiveGatePolicy(gate), records, {
        slotId,
        version,
        entry,
        change: releaseChangeOf(diff, slotId),
        now: this.#now(),
        id: randomUUID(),
      });
      if (decision.kind === 'skip') return { records: null, result: { kind: 'skip' } };
      if (decision.kind === 'allow') {
        return { records: null, result: { kind: 'allow', recordId: decision.record.id } };
      }
      if (decision.kind === 'expired') {
        const expired: ExtensionReleaseGateRecord = { ...decision.record, state: 'expired' };
        return {
          records: replaceExtensionReleaseGateRecord(records, expired),
          result: {
            kind: 'error',
            error: new NovaError(
              'E_EXTENSION_RELEASE_APPROVAL_EXPIRED',
              `extension release approval ${decision.record.id} expired at ${decision.record.expiresAt!}`,
              { approvalId: decision.record.id, expiresAt: decision.record.expiresAt! },
            ),
          },
        };
      }
      if (
        decision.kind === 'required' &&
        findExtensionReleaseGateRecord(records, decision.record.id) === undefined
      ) {
        return {
          records: appendExtensionReleaseGateRecord(records, decision.record),
          result: {
            kind: 'error',
            error: new NovaError(
              'E_EXTENSION_RELEASE_APPROVAL_REQUIRED',
              `release change for slot ${slotId} version ${version} requires approval`,
              { slotId, version, approvalId: decision.record.id },
            ),
          },
        };
      }
      if (decision.kind === 'required') {
        return {
          records: null,
          result: {
            kind: 'error',
            error: new NovaError(
              'E_EXTENSION_RELEASE_APPROVAL_REQUIRED',
              `release change for slot ${slotId} version ${version} awaits approval`,
              { slotId, version, approvalId: decision.record.id },
            ),
          },
        };
      }
      if (decision.kind === 'frozen') {
        return {
          records: null,
          result: {
            kind: 'error',
            error: new NovaError(
              'E_EXTENSION_RELEASE_FROZEN',
              `release change for slot ${slotId} version ${version} is frozen until ${new Date(decision.until).toISOString()}`,
              { slotId, version, frozenUntil: decision.until },
            ),
          },
        };
      }
      return {
        records: null,
        result: {
          kind: 'error',
          error: new NovaError(
            'E_EXTENSION_RELEASE_APPROVAL_REJECTED',
            `release change for slot ${slotId} version ${version} was rejected`,
            { slotId, version, approvalId: decision.record.id },
          ),
        },
      };
    });
    if (outcome.kind === 'skip') return null;
    if (outcome.kind === 'allow') return outcome.recordId;
    throw outcome.error;
  }

  /** Mark the gate record that allowed one upgrade as applied or failed. */
  #completeReleaseGate(
    recordId: string | null,
    state: 'applied' | 'failed',
    error?: string,
  ): void {
    const gate = this.#releaseGate;
    if (gate === null || recordId === null) return;
    this.#gateTransaction<void>(gate, (records) => {
      const record = findExtensionReleaseGateRecord(records, recordId);
      if (record === undefined) return { records: null, result: undefined };
      const { error: _previousError, ...base } = record;
      const next: ExtensionReleaseGateRecord = {
        ...base,
        state,
        ...(state === 'failed' && error !== undefined ? { error } : {}),
      };
      return {
        records: replaceExtensionReleaseGateRecord(records, next),
        result: undefined,
      };
    });
  }

  /** Reload gate records from the shared checkpoint when one is configured. */
  #syncReleaseGate(gate: ExtensionReleaseGateRuntime): void {
    if (gate.store === null) return;
    gate.records = [...gate.store.read(gate.manifest)];
  }

  /**
   * Ensure this node holds the cross-host sweep lease when one is configured.
   * Answers `true` immediately without a lease, when the held grant still has
   * more than half its lifetime left, or after a successful renewal or
   * acquisition; answers `false` when another host holds the live lease or a
   * renewal lost the claim, so the caller skips its sweep instead of repeating
   * deliveries another node owns.
   */
  #leaseReleaseGateSweep(gate: ExtensionReleaseGateRuntime): boolean {
    const lease = gate.lease;
    if (lease === null) return true;
    const now = this.#now();
    const grant = this.#releaseGateLeaseGrant;
    if (grant !== null && now < grant.expiresAt) {
      if (grant.expiresAt - now > Math.floor(lease.leaseMs / 2)) return true;
      const renewed = renewExtensionLedgerLease({
        file: lease.file,
        holderId: lease.holderId,
        token: grant.token,
        leaseMs: lease.leaseMs,
        now: () => now,
      });
      if (renewed === null) {
        this.#releaseGateLeaseGrant = null;
        return false;
      }
      this.#releaseGateLeaseGrant = renewed;
      return true;
    }
    this.#releaseGateLeaseGrant = null;
    const acquired = acquireExtensionLedgerLease({
      file: lease.file,
      holderId: lease.holderId,
      leaseMs: lease.leaseMs,
      now: () => now,
    });
    if (!acquired.acquired) return false;
    this.#releaseGateLeaseGrant = acquired.grant;
    return true;
  }

  /** Summarize the cross-host lease state of the release gate, or `null` when off. */
  #releaseGateLeaseSummary(
    gate: ExtensionReleaseGateRuntime,
  ): ExtensionReleaseGateLeaseSummary | null {
    const lease = gate.lease;
    if (lease === null) return null;
    const now = this.#now();
    const state = describeExtensionLedgerLease(lease.file, now);
    const grant = this.#releaseGateLeaseGrant;
    const held =
      grant !== null &&
      state.holder !== null &&
      !state.expired &&
      state.holder.id === lease.holderId &&
      state.token === grant.token;
    return {
      localHolderId: lease.holderId,
      leaseMs: lease.leaseMs,
      holderId: state.holder?.id ?? null,
      token: state.token,
      expiresAt: state.holder?.expiresAt ?? null,
      remainingMs: state.remainingMs,
      expired: state.expired,
      held,
    };
  }

  /** Summarize the multi-writer quorum ledger state, or `null` when off. */
  #releaseGateQuorumSummary(): ExtensionReleaseGateQuorumSummary | null {
    const config = this.#releaseGateQuorum;
    if (config === null) return null;
    const summary = summarizeExtensionLedgerQuorum(config.file, this.#now());
    return {
      localWriterId: config.writerId,
      quorum: config.quorum,
      writers: config.writers === null ? null : [...config.writers],
      ttlMs: config.ttlMs,
      ...summary,
    };
  }

  /** Require a configured quorum ledger for a quorum route. */
  #requireGateQuorum(): ResolvedExtensionLedgerQuorum {
    const config = this.#releaseGateQuorum;
    if (config === null) {
      throw new NovaError('E_NOT_FOUND', 'extension release quorum ledger is not configured');
    }
    return config;
  }

  /** Reload managed freeze windows and their archive from the shared checkpoint when configured. */
  #syncReleaseWindows(gate: ExtensionReleaseGateRuntime): void {
    if (gate.windowStore === null) return;
    gate.windows = [...gate.windowStore.read(gate.manifest)];
    gate.archive = [...gate.windowStore.readArchive(gate.manifest)];
  }

  /** Reload signing key revocations from the shared checkpoint when configured. */
  #syncSigningRevocations(gate: ExtensionReleaseGateRuntime): void {
    if (gate.revocationStore === null) return;
    gate.revocations = [...gate.revocationStore.read(gate.manifest)];
  }

  /**
   * Run one signing key revocation mutation against a fresh view of the shared
   * checkpoint. With a checkpoint configured the callback runs under the
   * cross-process ledger lock and its replacement revocations are written
   * atomically; without one the mutation stays in memory.
   */
  #revocationTransaction<T>(
    gate: ExtensionReleaseGateRuntime,
    mutate: (revocations: readonly ExtensionReleaseSigningKeyRevocation[]) => {
      readonly revocations: readonly ExtensionReleaseSigningKeyRevocation[] | null;
      readonly result: T;
    },
  ): T {
    if (gate.revocationStore === null) {
      const outcome = mutate(gate.revocations);
      if (outcome.revocations !== null) gate.revocations = [...outcome.revocations];
      return outcome.result;
    }
    return gate.revocationStore.update(gate.manifest, (current) => {
      gate.revocations = [...current];
      const outcome = mutate(current);
      if (outcome.revocations !== null) gate.revocations = [...outcome.revocations];
      return outcome;
    });
  }

  /** Effective gate policy with enabled managed freeze windows merged in. */
  #effectiveGatePolicy(gate: ExtensionReleaseGateRuntime): ResolvedExtensionReleaseGatePolicy {
    return applyExtensionReleaseGateManagedWindows(gate.policy, gate.windows);
  }

  /**
   * Run one gate mutation against a fresh view of the shared checkpoint. With
   * a checkpoint configured the callback runs under the cross-process ledger
   * lock and its replacement records are written atomically; without one the
   * mutation stays in memory. A callback that returns `null` records skips the
   * write while keeping the freshly loaded view in memory.
   */
  #gateTransaction<T>(
    gate: ExtensionReleaseGateRuntime,
    mutate: (records: readonly ExtensionReleaseGateRecord[]) => {
      readonly records: readonly ExtensionReleaseGateRecord[] | null;
      readonly result: T;
    },
  ): T {
    if (gate.store === null) {
      const outcome = mutate(gate.records);
      if (outcome.records !== null) gate.records = [...outcome.records];
      return outcome.result;
    }
    return gate.store.update(gate.manifest, (current) => {
      gate.records = [...current];
      this.#syncReleaseWindows(gate);
      const outcome = mutate(current);
      if (outcome.records !== null) gate.records = [...outcome.records];
      return outcome;
    });
  }

  /**
   * Run one managed freeze window mutation against a fresh view of the shared
   * checkpoint. With a checkpoint configured the callback runs under the
   * cross-process ledger lock and its replacement windows are written
   * atomically; without one the mutation stays in memory.
   */
  #windowTransaction<T>(
    gate: ExtensionReleaseGateRuntime,
    mutate: (
      windows: readonly ExtensionReleaseFreezeWindowRecord[],
      archive: readonly ExtensionReleaseFreezeWindowArchiveRecord[],
    ) => {
      readonly windows: readonly ExtensionReleaseFreezeWindowRecord[] | null;
      readonly archive?: readonly ExtensionReleaseFreezeWindowArchiveRecord[] | null;
      readonly result: T;
    },
  ): T {
    if (gate.windowStore === null) {
      const outcome = mutate(gate.windows, gate.archive);
      if (outcome.windows !== null) gate.windows = [...outcome.windows];
      if (outcome.archive !== undefined && outcome.archive !== null) {
        gate.archive = [...outcome.archive];
      }
      return outcome.result;
    }
    return gate.windowStore.update(gate.manifest, (current, archive) => {
      gate.windows = [...current];
      gate.archive = [...archive];
      const outcome = mutate(current, archive);
      if (outcome.windows !== null) gate.windows = [...outcome.windows];
      if (outcome.archive !== undefined && outcome.archive !== null) {
        gate.archive = [...outcome.archive];
      }
      return {
        windows: outcome.windows,
        archive: outcome.archive ?? null,
        result: outcome.result,
      };
    });
  }

  #requireReleaseGate(): ExtensionReleaseGateRuntime {
    const gate = this.#releaseGate;
    if (gate === null) {
      throw new NovaError('E_NOT_FOUND', 'extension release approval gate is not configured');
    }
    return gate;
  }

  #record(
    action: ExtensionUpgradeAuditAction,
    slotId: string,
    ok: boolean,
    outcome: Readonly<Record<string, unknown>>,
    error?: ExtensionUpgradeAuditError,
  ): void {
    const audit = this.#audit;
    if (audit === null) return;
    const record: ExtensionUpgradeAuditRecord = {
      action,
      slotId,
      timestamp: this.#now(),
      ok,
      outcome,
      ...(error === undefined ? {} : { error }),
      events: this.#orchestrator.getEvents(),
    };
    audit.append(record);
  }

  /**
   * Write the committed two-version lease of every known slot to the
   * checkpoint. Only successful operations call this, so a failed load cannot
   * make a never-loaded version look active after a restart. `outcome` labels
   * the history entry recorded for a version that leaves the active/retiring
   * pair during this commit.
   */
  #commitLease(outcome: ExtensionLeaseHistoryOutcome = 'replaced'): void {
    this.#refreshLeaseTimes(outcome);
    const leases = this.#leases;
    if (leases === null) return;
    const slots: Record<string, ExtensionSlotLease> = {};
    const draining = new Map<string, string>();
    for (const info of this.#registry.list()) {
      if (info.state === 'retiring') draining.set(info.slotId, info.version);
    }
    for (const info of this.#registry.list()) {
      if (info.state !== 'active') continue;
      const retiring = draining.get(info.slotId);
      const times = this.#leaseTimes.get(info.slotId)!;
      const activeSince = times.activeSince;
      const retiringSince = retiring === undefined ? null : times.retiringSince;
      slots[info.slotId] = {
        active: info.version,
        ...(retiring === undefined ? {} : { retiring }),
        ...(activeSince === null ? {} : { activeSince }),
        ...(retiringSince === null ? {} : { retiringSince }),
        ...(times.history.length === 0
          ? {}
          : { history: times.history.map((entry) => ({ ...entry })) }),
      };
    }
    leases.write(slots);
  }

  /**
   * Update the observed activation and retirement timestamps from the current
   * registry state. A version that kept its lease keeps its timestamp; a newly
   * observed version records the clock value of the committing operation. A
   * previously leased version that no longer appears as active or retiring is
   * closed into the bounded history with `outcome`, so a restart can still
   * render the period it served.
   */
  #refreshLeaseTimes(outcome: ExtensionLeaseHistoryOutcome = 'replaced'): void {
    const now = this.#now();
    const observed = new Map<string, { active: string; retiring: string | null }>();
    for (const info of this.#registry.list()) {
      const entry = observed.get(info.slotId) ?? { active: '', retiring: null };
      if (info.state === 'active') entry.active = info.version;
      else if (info.state === 'retiring') entry.retiring = info.version;
      observed.set(info.slotId, entry);
    }
    for (const [slotId, previous] of this.#leaseTimes) {
      // The registry keeps every slot it ever registered, so a slot that held
      // a lease is always still listed; a missing entry is impossible here.
      const current = observed.get(slotId)!;
      const presentActive = current.active;
      const presentRetiring = current.retiring;
      const leaving: Array<{ version: string; since: number | null }> = [];
      if (previous.active !== presentActive && previous.active !== presentRetiring) {
        leaving.push({ version: previous.active, since: previous.activeSince });
      }
      if (
        previous.retiring !== null &&
        previous.retiring !== presentRetiring &&
        previous.retiring !== presentActive
      ) {
        leaving.push({ version: previous.retiring, since: previous.retiringSince });
      }
      if (leaving.length === 0) continue;
      const history = [...previous.history];
      for (const entry of leaving) {
        history.push({ version: entry.version, outcome, since: entry.since, until: now });
      }
      previous.history = history.slice(-MAX_EXTENSION_LEASE_HISTORY);
    }
    for (const [slotId, current] of observed) {
      const previous = this.#leaseTimes.get(slotId);
      const activeSince =
        previous !== undefined && previous.active === current.active ? previous.activeSince : now;
      const retiringSince =
        current.retiring === null
          ? null
          : previous !== undefined && previous.retiring === current.retiring
            ? previous.retiringSince
            : now;
      this.#leaseTimes.set(slotId, {
        active: current.active,
        activeSince,
        retiring: current.retiring,
        retiringSince,
        history: previous?.history ?? [],
      });
    }
  }

  #assertIdle(slotId: string): void {
    if (this.#inFlight.has(slotId)) {
      throw new NovaError(
        'E_UPGRADE_IN_PROGRESS',
        `extension slot ${slotId} already has an upgrade in flight`,
        { slotId },
      );
    }
  }

  /**
   * Register, load and drain one slot onto the requested version. Returns
   * `null` when this server neither configures nor leases the slot.
   */
  async upgrade(slotId: string, body: unknown): Promise<ExtensionUpgradeOutcome | null> {
    const request = parseExtensionUpgradeBody(body);
    this.#assertIdle(slotId);
    this.#inFlight.add(slotId);
    let outcome: ExtensionUpgradeOutcome | null;
    try {
      outcome = await this.#upgrade(slotId, request);
    } catch (error) {
      this.#inFlight.delete(slotId);
      const translated = translateExtensionUpgradeError(error);
      this.#record('upgrade', slotId, false, {}, describeAuditError(translated));
      throw translated;
    }
    this.#inFlight.delete(slotId);
    if (outcome !== null) {
      this.#commitLease();
      this.#record('upgrade', slotId, true, outcome as unknown as Record<string, unknown>);
    }
    return outcome;
  }

  /** Swap the active lease back to the retiring version, if one exists. */
  async rollback(slotId: string): Promise<ExtensionRollbackOutcome | null> {
    this.#assertIdle(slotId);
    const outcome = await this.#rollback(slotId);
    if (outcome !== null) {
      this.#commitLease();
      this.#record('rollback', slotId, true, outcome as unknown as Record<string, unknown>);
    }
    return outcome;
  }

  /** Finalize a timed-out retirement once the reference guard reports it drained. */
  retire(slotId: string): ExtensionRetireResult | null {
    this.#assertIdle(slotId);
    if (
      this.#registry.resolve(slotId) === undefined &&
      this.#registry.configuredVersion(slotId) === undefined
    ) {
      return null;
    }
    const result = this.#orchestrator.retire(slotId);
    this.#commitLease('retired');
    this.#record('retire', slotId, true, result as unknown as Record<string, unknown>);
    return result;
  }

  /**
   * Read the current two-version lease for one slot, including versions
   * revoked in this process. Known slots answer even when no lease exists.
   */
  lease(slotId: string): ExtensionLeaseView {
    if (!EXTENSION_SLOT_IDS.includes(slotId)) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} is not a known slot`, {
        slotId,
      });
    }
    let active: string | null = null;
    let retiring: string | null = null;
    const revoked: string[] = [];
    for (const info of this.#registry.list()) {
      if (info.slotId !== slotId) continue;
      if (info.state === 'active') active = info.version;
      else if (info.state === 'retiring') retiring = info.version;
      else revoked.push(info.version);
    }
    const times = this.#leaseTimes.get(slotId);
    const activeSince =
      active !== null && times !== undefined && times.active === active ? times.activeSince : null;
    const retiringSince =
      retiring !== null && times !== undefined && times.retiring === retiring
        ? times.retiringSince
        : null;
    const history =
      times === undefined ? [] : times.history.map((entry) => ({ ...entry }));
    return { slotId, active, retiring, revoked, activeSince, retiringSince, history };
  }

  /**
   * Read the durable audit history for one slot. Any slot in the closed
   * extension set answers even when this deployment no longer configures it,
   * because history outlives the configuration that produced it.
   */
  audit(slotId: string, limit = DEFAULT_EXTENSION_AUDIT_LIMIT): ExtensionUpgradeAuditPage {
    if (!EXTENSION_SLOT_IDS.includes(slotId)) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} is not a known slot`, {
        slotId,
      });
    }
    if (this.#audit === null) return { slotId, total: 0, entries: [] };
    return this.#audit.read(slotId, limit);
  }

  /**
   * Read one cursor page of durable audit history for one slot, or for every
   * slot when `slotId` is `null`. Known slots and the combined view answer
   * even without an audit file; an unknown slot fails with `E_NOT_FOUND`.
   */
  auditPage(
    slotId: string | null,
    query: ExtensionUpgradeAuditCursorQuery = {},
  ): ExtensionUpgradeAuditCursorPage {
    if (slotId !== null && !EXTENSION_SLOT_IDS.includes(slotId)) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} is not a known slot`, {
        slotId,
      });
    }
    if (this.#audit !== null) return this.#audit.page(slotId, query);
    const resolved = resolveExtensionUpgradeAuditCursorQuery(query);
    return {
      slotId,
      total: 0,
      limit: resolved.limit,
      before: resolved.before,
      after: resolved.after,
      entries: [],
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    };
  }

  /**
   * Current release-manifest watcher state, or `null` when no manifest is
   * configured for this surface.
   */
  releases(): ExtensionReleaseStatus | null {
    const release = this.#release;
    if (release === null) return null;
    syncReleaseJournal(release);
    if (this.#releaseGate !== null) {
      this.#syncReleaseGate(this.#releaseGate);
      this.#syncSigningRevocations(this.#releaseGate);
    }
    const { current, previous, history } = release.journal;
    return {
      manifest: release.manifest,
      running: release.watcher.isRunning(),
      events: release.watcher.getEvents(),
      diff:
        current === null
          ? null
          : diffReleaseDeclarations(release.manifest, previous, current.declarations, current.acceptedAt),
      history: history.map((entry) => ({
        acceptedAt: entry.acceptedAt,
        slots: entry.slots.map((slot) => ({
          slotId: slot.slotId,
          version: slot.version,
          entry: slot.entry,
        })),
      })),
      gate:
        this.#releaseGate === null
          ? null
          : {
              actions: [...this.#releaseGate.policy.actions],
              slots: [...this.#releaseGate.policy.slots],
              quorum: this.#releaseGate.policy.quorum,
              ttlMs: this.#releaseGate.policy.ttlMs ?? null,
              remindBeforeMs: this.#releaseGate.policy.remindBeforeMs ?? null,
              escalations: this.#releaseGate.policy.escalations.map((step) => ({
                beforeMs: step.beforeMs,
              })),
              retry: {
                maxAttempts: this.#releaseGate.retry.maxAttempts,
                backoffMs: this.#releaseGate.retry.backoffMs,
              },
              webhookSigning: {
                activeKeyId: this.#releaseGateWebhookSigning?.activeKeyId ?? null,
                keyIds: (this.#releaseGateWebhookSigning?.keys ?? []).map((key) => key.id),
              },
              signingKeys:
                this.#releaseGateWebhookSigning === null
                  ? []
                  : summarizeExtensionReleaseGateSigningKeys(
                      this.#releaseGateWebhookSigning,
                      this.#now(),
                      this.#releaseGate.revocations.map((entry) => entry.keyId),
                    ),
              signingRevocations: this.#releaseGate.revocations.map(
                cloneExtensionReleaseSigningKeyRevocation,
              ),
              signatureToleranceMs: this.#releaseGateSignatureTolerance,
              deadLetterRedrive: this.#releaseGateDeadLetterRedrive,
              webhooks: this.#releaseGateWebhooks.map((recipient) => ({
                id: recipient.id,
                ...(recipient.when === undefined ? {} : { when: recipient.when.source }),
                ...(recipient.template === undefined ? {} : { template: recipient.template }),
              })),
              lease: this.#releaseGateLeaseSummary(this.#releaseGate),
              notify:
                this.#releaseGateNotify === null
                  ? null
                  : {
                      transport: this.#releaseGateNotify.id,
                      target: this.#releaseGateNotify.target,
                    },
              quorumLedger: this.#releaseGateQuorumSummary(),
              freezeWindows: this.#releaseGate.policy.freezeWindows.map(
                cloneExtensionReleaseGateFreezeWindow,
              ),
              managedFreezeWindows: this.#releaseGate.windows.map(
                cloneExtensionReleaseFreezeWindowRecord,
              ),
              archivedFreezeWindows: this.#releaseGate.archive.map(
                cloneExtensionReleaseFreezeWindowArchiveRecord,
              ),
              effectivePolicy: summarizeExtensionReleaseGateEffectivePolicy(
                this.#releaseGate.policy,
                this.#releaseGate.windows,
                this.#releaseGate.archive.length,
                this.#now(),
              ),
              rules: this.#releaseGate.policy.rules.map(summarizeExtensionReleaseGateRule),
              approvals: this.#releaseGate.records.map(cloneReleaseGateRecordView),
            },
    };
  }

  /**
   * List operator-managed release freeze windows, oldest first. Returns an
   * empty list when no approval gate is configured for this surface.
   */
  managedReleaseFreezeWindows(): readonly ExtensionReleaseFreezeWindowRecord[] {
    const gate = this.#releaseGate;
    if (gate === null) return [];
    this.#syncReleaseWindows(gate);
    return gate.windows.map(cloneExtensionReleaseFreezeWindowRecord);
  }

  /**
   * List archived managed release freeze windows, oldest first. Returns an
   * empty list when no approval gate is configured for this surface.
   */
  archivedReleaseFreezeWindows(): readonly ExtensionReleaseFreezeWindowArchiveRecord[] {
    const gate = this.#releaseGate;
    if (gate === null) return [];
    this.#syncReleaseWindows(gate);
    return gate.archive.map(cloneExtensionReleaseFreezeWindowArchiveRecord);
  }

  /**
   * Aggregated effective release policy across the static policy, its
   * conditional rules and the enabled managed freeze windows, or `null` when
   * no approval gate is configured for this surface.
   */
  releasePolicy(): ExtensionReleaseGateEffectivePolicy | null {
    const gate = this.#releaseGate;
    if (gate === null) return null;
    this.#syncReleaseWindows(gate);
    return summarizeExtensionReleaseGateEffectivePolicy(
      gate.policy,
      gate.windows,
      gate.archive.length,
      this.#now(),
    );
  }

  /**
   * Audit view of webhook signing keys: configured key states at the current
   * clock, the exposed signature timestamp tolerance and durable revocations.
   */
  releaseSigningKeys(): ExtensionReleaseSigningKeyAudit {
    const gate = this.#releaseGate;
    if (gate === null) {
      return { toleranceMs: this.#releaseGateSignatureTolerance, keys: [], revocations: [] };
    }
    this.#syncSigningRevocations(gate);
    return {
      toleranceMs: this.#releaseGateSignatureTolerance,
      keys: summarizeExtensionReleaseGateSigningKeys(
        this.#releaseGateWebhookSigning,
        this.#now(),
        gate.revocations.map((entry) => entry.keyId),
      ),
      revocations: gate.revocations.map(cloneExtensionReleaseSigningKeyRevocation),
    };
  }

  /**
   * Permanently revoke one configured webhook signing key on the shared
   * control-plane ledger. Revocation is idempotent: repeating it answers the
   * existing record. An unknown key or a node without webhook signing answers
   * `E_NOT_FOUND`; exceeding the retained revocation limit answers
   * `E_VALIDATION_FAILED`.
   */
  revokeReleaseSigningKey(body: unknown): ExtensionReleaseSigningKeyRevocation {
    const gate = this.#requireReleaseGate();
    const signing = this.#releaseGateWebhookSigning;
    if (signing === null) {
      throw new NovaError('E_NOT_FOUND', 'webhook signing is not configured on this node');
    }
    const parsed = parseExtensionReleaseSigningKeyRevocationBody(body);
    if (!signing.keys.some((key) => key.id === parsed.keyId)) {
      throw new NovaError(
        'E_NOT_FOUND',
        `webhook signing key ${parsed.keyId} is not configured`,
        { keyId: parsed.keyId },
      );
    }
    const now = this.#now();
    return this.#revocationTransaction<ExtensionReleaseSigningKeyRevocation>(gate, (revocations) => {
      const existing = revocations.find((entry) => entry.keyId === parsed.keyId);
      if (existing !== undefined) {
        return {
          revocations: null,
          result: cloneExtensionReleaseSigningKeyRevocation(existing),
        };
      }
      if (revocations.length >= MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `at most ${MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS} signing key revocations are retained`,
        );
      }
      const record: ExtensionReleaseSigningKeyRevocation = {
        keyId: parsed.keyId,
        revokedAt: now,
        ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
      };
      return {
        revocations: [...revocations, record],
        result: cloneExtensionReleaseSigningKeyRevocation(record),
      };
    });
  }

  /**
   * Open one operator-managed freeze window on the shared control-plane
   * ledger. The identifier must be unique inside the manifest scope; repeating
   * it answers `E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS`, exceeding the
   * retained window limit answers `E_VALIDATION_FAILED`, and a missing gate
   * answers `E_NOT_FOUND`. The new window starts enabled and persists its
   * creation clock and optional label/actor.
   */
  createReleaseFreezeWindow(body: unknown): ExtensionReleaseFreezeWindowRecord {
    const gate = this.#requireReleaseGate();
    const parsed = parseExtensionReleaseFreezeWindowCreateBody(body);
    const now = this.#now();
    return this.#windowTransaction<ExtensionReleaseFreezeWindowRecord>(gate, (windows) => {
      if (windows.some((entry) => entry.id === parsed.id)) {
        throw new NovaError(
          'E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS',
          `extension release freeze window ${parsed.id} already exists`,
          { windowId: parsed.id },
        );
      }
      if (windows.length >= MAX_EXTENSION_RELEASE_FREEZE_WINDOWS) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `at most ${MAX_EXTENSION_RELEASE_FREEZE_WINDOWS} managed release freeze windows are retained`,
        );
      }
      const record: ExtensionReleaseFreezeWindowRecord = {
        id: parsed.id,
        window: parsed.window,
        enabled: true,
        createdAt: now,
        ...(parsed.label === undefined ? {} : { label: parsed.label }),
        ...(parsed.createdBy === undefined ? {} : { createdBy: parsed.createdBy }),
      };
      return {
        windows: [...windows, record],
        result: cloneExtensionReleaseFreezeWindowRecord(record),
      };
    });
  }

  /**
   * Enable or disable one operator-managed freeze window without losing its
   * definition. The toggle records `updatedAt` and an optional `updatedBy`
   * actor; an unknown identifier answers `E_NOT_FOUND`.
   */
  setReleaseFreezeWindowEnabled(
    windowId: string,
    body: unknown,
  ): ExtensionReleaseFreezeWindowRecord {
    const gate = this.#requireReleaseGate();
    const parsed = parseExtensionReleaseFreezeWindowToggleBody(body);
    const now = this.#now();
    return this.#windowTransaction<ExtensionReleaseFreezeWindowRecord>(gate, (windows) => {
      const index = windows.findIndex((entry) => entry.id === windowId);
      if (index === -1) {
        throw new NovaError(
          'E_NOT_FOUND',
          `extension release freeze window ${windowId} is not known`,
          { windowId },
        );
      }
      const current = windows[index]!;
      const { updatedAt: _updatedAt, updatedBy: _updatedBy, ...base } = current;
      void _updatedAt;
      void _updatedBy;
      const updated: ExtensionReleaseFreezeWindowRecord = {
        ...base,
        enabled: parsed.enabled,
        updatedAt: now,
        ...(parsed.updatedBy === undefined ? {} : { updatedBy: parsed.updatedBy }),
      };
      return {
        windows: windows.map((entry, entryIndex) => (entryIndex === index ? updated : entry)),
        result: cloneExtensionReleaseFreezeWindowRecord(updated),
      };
    });
  }

  /**
   * Delete one operator-managed freeze window and return the removed record.
   * The removed window is appended to the bounded archive together with the
   * archive clock and optional actor/reason metadata; an unknown identifier
   * answers `E_NOT_FOUND`.
   */
  deleteReleaseFreezeWindow(
    windowId: string,
    body?: unknown,
  ): ExtensionReleaseFreezeWindowRecord {
    const gate = this.#requireReleaseGate();
    const metadata = parseExtensionReleaseFreezeWindowArchiveBody(body);
    const now = this.#now();
    return this.#windowTransaction<ExtensionReleaseFreezeWindowRecord>(
      gate,
      (windows, archive) => {
        const current = windows.find((entry) => entry.id === windowId);
        if (current === undefined) {
          throw new NovaError(
            'E_NOT_FOUND',
            `extension release freeze window ${windowId} is not known`,
            { windowId },
          );
        }
        const archived: ExtensionReleaseFreezeWindowArchiveRecord = {
          ...cloneExtensionReleaseFreezeWindowRecord(current),
          archivedAt: now,
          ...(metadata.archivedBy === undefined ? {} : { archivedBy: metadata.archivedBy }),
          ...(metadata.reason === undefined ? {} : { reason: metadata.reason }),
        };
        return {
          windows: windows.filter((entry) => entry.id !== windowId),
          archive: appendExtensionReleaseFreezeWindowArchive(archive, archived),
          result: cloneExtensionReleaseFreezeWindowRecord(current),
        };
      },
    );
  }

  /**
   * Apply one operator decision to a fresh view of the shared gate ledger.
   * Approval records the actor's distinct sign-off and marks the record
   * approved once its policy quorum is reached; rejection parks the pending
   * record immediately. Expired pending records are marked expired and return
   * the catalogue error so the caller reports it after the write.
   */
  #applyReleaseGateDecisionNow(
    gate: ExtensionReleaseGateRuntime,
    approvalId: string,
    decision: 'approve' | 'reject',
    decisionBody: ExtensionReleaseGateDecisionBody,
    now: number,
  ): ReleaseGateDecisionOutcome {
    const actor = decisionBody.decidedBy ?? '';
    return this.#gateTransaction<ReleaseGateDecisionOutcome>(gate, (records) => {
      const record = findExtensionReleaseGateRecord(records, approvalId);
      if (record === undefined) {
        throw new NovaError('E_NOT_FOUND', `extension release approval ${approvalId} is not known`, {
          approvalId,
        });
      }
      if (record.state !== 'pending') {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension release approval ${approvalId} is already ${record.state}`,
          { approvalId, state: record.state },
        );
      }
      if (record.expiresAt !== undefined && now >= record.expiresAt) {
        return {
          records: replaceExtensionReleaseGateRecord(records, { ...record, state: 'expired' }),
          result: { kind: 'error', error: releaseGateExpiredError(record) },
        };
      }
      if (decision === 'reject') {
        const rejected: ExtensionReleaseGateRecord = {
          ...record,
          state: 'rejected',
          decidedAt: now,
          ...(decisionBody.decidedBy === undefined ? {} : { decidedBy: decisionBody.decidedBy }),
          ...(decisionBody.reason === undefined ? {} : { reason: decisionBody.reason }),
        };
        return {
          records: replaceExtensionReleaseGateRecord(records, rejected),
          result: { kind: 'rejected', record: rejected },
        };
      }
      if (record.signoffs.some((signoff) => (signoff.decidedBy ?? '') === actor)) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_DUPLICATE',
          decisionBody.decidedBy === undefined
            ? `extension release approval ${approvalId} was already signed by the anonymous operator`
            : `extension release approval ${approvalId} was already signed by ${decisionBody.decidedBy}`,
          { approvalId, quorum: record.quorum },
        );
      }
      const signoff: ExtensionReleaseGateSignoff = {
        ...(decisionBody.decidedBy === undefined ? {} : { decidedBy: decisionBody.decidedBy }),
        decidedAt: now,
        ...(decisionBody.reason === undefined ? {} : { reason: decisionBody.reason }),
      };
      const signoffs = [...record.signoffs, signoff];
      if (signoffs.length < record.quorum) {
        const signed: ExtensionReleaseGateRecord = { ...record, signoffs };
        return {
          records: replaceExtensionReleaseGateRecord(records, signed),
          result: { kind: 'record', record: signed },
        };
      }
      const approved: ExtensionReleaseGateRecord = {
        ...record,
        signoffs,
        state: 'approved',
        decidedAt: now,
        ...(decisionBody.decidedBy === undefined ? {} : { decidedBy: decisionBody.decidedBy }),
        ...(decisionBody.reason === undefined ? {} : { reason: decisionBody.reason }),
      };
      return {
        records: replaceExtensionReleaseGateRecord(records, approved),
        result: { kind: 'approved', record: approved },
      };
    });
  }

  /**
   * Apply an approved gate record unless a freeze window defers it, then
   * reload the shared checkpoint and answer the stored record view.
   */
  async #finishApprovedReleaseGate(
    gate: ExtensionReleaseGateRuntime,
    record: ExtensionReleaseGateRecord,
    now: number,
  ): Promise<ExtensionReleaseGateRecord> {
    // A freeze window holds the application back, not the sign-off: the
    // approved record waits and the next refresh outside the window applies it.
    if (
      extensionReleaseGateRecordFrozenUntil(this.#effectiveGatePolicy(gate), record, now) === null
    ) {
      await this.#applyRelease(
        { slotId: record.slotId, version: record.toVersion },
        { entry: record.toEntry },
      );
    }
    this.#syncReleaseGate(gate);
    const stored = findExtensionReleaseGateRecord(gate.records, record.id);
    return cloneReleaseGateRecordView(stored ?? record);
  }

  /**
   * Sign off one pending manifest change. Each distinct actor may sign once;
   * a duplicate sign-off answers `E_EXTENSION_APPROVAL_DUPLICATE`. Until the
   * record quorum is reached the record stays pending with the sign-off
   * preserved. The sign-off that reaches the quorum approves the record and
   * applies its declared target through the same per-slot guard, audit trail
   * and lease checkpoint as a direct upgrade. An unknown id answers
   * `E_NOT_FOUND`; a record that is not pending answers
   * `E_EXTENSION_APPROVAL_STATE`; a pending record past its captured deadline
   * is marked `expired` and answers `E_EXTENSION_RELEASE_APPROVAL_EXPIRED`.
   * Inside a weekly freeze window the final sign-off still approves the record
   * but defers its application to the next refresh after the window ends.
   * While the multi-writer quorum ledger is configured this direct route
   * answers `E_EXTENSION_RELEASE_QUORUM_REQUIRED` instead.
   */
  async approveReleaseGate(
    approvalId: string,
    body: unknown,
  ): Promise<ExtensionReleaseGateRecord> {
    const gate = this.#requireReleaseGate();
    if (this.#releaseGateQuorum !== null) {
      throw new NovaError(
        'E_EXTENSION_RELEASE_QUORUM_REQUIRED',
        'release gate decisions require quorum proposals while the quorum ledger is enabled',
        { approvalId },
      );
    }
    const decision = parseExtensionReleaseGateDecisionBody(body);
    const now = this.#now();
    const outcome = this.#applyReleaseGateDecisionNow(gate, approvalId, 'approve', decision, now);
    if (outcome.kind === 'error') throw outcome.error;
    if (outcome.kind !== 'approved') return cloneReleaseGateRecordView(outcome.record);
    return this.#finishApprovedReleaseGate(gate, outcome.record, now);
  }

  /**
   * Reject one pending manifest change; the slot keeps serving its active
   * version and later refreshes keep reporting the target as rejected. An
   * unknown id answers `E_NOT_FOUND`; a record that is not pending answers
   * `E_EXTENSION_APPROVAL_STATE`; a pending record past its captured deadline
   * is marked `expired` and answers `E_EXTENSION_RELEASE_APPROVAL_EXPIRED`.
   * While the multi-writer quorum ledger is configured this direct route
   * answers `E_EXTENSION_RELEASE_QUORUM_REQUIRED` instead.
   */
  rejectReleaseGate(approvalId: string, body: unknown): ExtensionReleaseGateRecord {
    const gate = this.#requireReleaseGate();
    if (this.#releaseGateQuorum !== null) {
      throw new NovaError(
        'E_EXTENSION_RELEASE_QUORUM_REQUIRED',
        'release gate decisions require quorum proposals while the quorum ledger is enabled',
        { approvalId },
      );
    }
    const decision = parseExtensionReleaseGateDecisionBody(body);
    const now = this.#now();
    const outcome = this.#applyReleaseGateDecisionNow(gate, approvalId, 'reject', decision, now);
    if (outcome.kind === 'error') throw outcome.error;
    return cloneReleaseGateRecordView(outcome.record);
  }

  /** Current multi-writer quorum ledger summary, or `null` when not configured. */
  releaseQuorum(): ExtensionReleaseGateQuorumSummary | null {
    if (this.#releaseGate === null) return null;
    return this.#releaseGateQuorumSummary();
  }

  /**
   * Open one quorum proposal carrying an approve or reject decision for a
   * pending release approval. The proposer's approving vote is recorded with
   * the proposal; the approval must exist and still be pending.
   */
  proposeReleaseGateDecision(body: unknown): ExtensionLedgerQuorumProposal {
    const gate = this.#requireReleaseGate();
    const quorum = this.#requireGateQuorum();
    const decision = parseExtensionReleaseGateQuorumDecisionBody(body);
    this.#syncReleaseGate(gate);
    const record = findExtensionReleaseGateRecord(gate.records, decision.approvalId);
    if (record === undefined) {
      throw new NovaError(
        'E_NOT_FOUND',
        `extension release approval ${decision.approvalId} is not known`,
        { approvalId: decision.approvalId },
      );
    }
    if (record.state !== 'pending') {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STATE',
        `extension release approval ${decision.approvalId} is already ${record.state}`,
        { approvalId: decision.approvalId, state: record.state },
      );
    }
    return proposeExtensionLedgerProposal({
      file: quorum.file,
      settings: quorum,
      kind: EXTENSION_RELEASE_GATE_QUORUM_KIND,
      payload: JSON.stringify(decision),
      now: () => this.#now(),
    });
  }

  /**
   * Cast one writer's vote on a quorum proposal. When the approving votes reach
   * the configured quorum the proposal commits and its gate decision is
   * applied exactly like the corresponding direct route, including deferred
   * application inside a freeze window.
   */
  async voteReleaseGateDecision(
    proposalId: string,
    body: unknown,
  ): Promise<ExtensionReleaseGateQuorumVoteResult> {
    const gate = this.#requireReleaseGate();
    const quorum = this.#requireGateQuorum();
    const vote = parseExtensionReleaseGateQuorumVoteBody(body);
    const now = this.#now();
    const outcome = voteExtensionLedgerProposal({
      file: quorum.file,
      settings: quorum,
      proposalId,
      decision: vote.decision,
      ...(vote.reason === undefined ? {} : { reason: vote.reason }),
      now: () => now,
      commit: (proposal) => {
        const decision = parseExtensionReleaseGateQuorumProposalPayload(proposal.payload);
        const result = this.#applyReleaseGateDecisionNow(
          gate,
          decision.approvalId,
          decision.decision,
          decision,
          now,
        );
        if (result.kind === 'error') throw result.error;
        return result;
      },
    });
    if (outcome.outcome !== 'committed' || outcome.commitResult === undefined) {
      return { proposal: outcome.proposal, approval: null, outcome: outcome.outcome };
    }
    const committed = outcome.commitResult;
    const approval =
      committed.kind === 'approved'
        ? await this.#finishApprovedReleaseGate(gate, committed.record, now)
        : cloneReleaseGateRecordView(committed.record);
    return { proposal: outcome.proposal, approval, outcome: outcome.outcome };
  }

  /**
   * Run one release-manifest pass now. Returns `null` when no manifest is
   * configured; an unreadable or invalid manifest answers the catalogue's
   * `E_EXTENSION_MANIFEST_INVALID`. Individual slot failures do not throw:
   * they are reported as `failed` outcomes and the previous active version
   * keeps serving.
   */
  async refreshReleases(force = false): Promise<ExtensionReleaseApplyResult | null> {
    const release = this.#release;
    if (release === null) return null;
    try {
      return await release.watcher.refresh(force);
    } catch (error) {
      throw translateExtensionReleaseError(error);
    }
  }

  /**
   * Deliver due pre-expiry reminders for pending release approvals. A pending
   * record is due when it carries a captured deadline, the current clock has
   * reached `expiresAt - remindBeforeMs` without reaching `expiresAt`, and no
   * reminder was delivered yet. The configured reminder callback receives one
   * payload per due record; a successful delivery records `remindedAt` on the
   * record and persists the checkpoint, while a throwing or rejecting callback
   * leaves the record unreminded so a later sweep retries it. Returns the
   * number of delivered reminders. Concurrent calls share one in-flight sweep.
   */
  async remindReleaseGate(): Promise<number> {
    if (this.#notifyingReminder) return 0;
    if (this.#reminderRun !== null) return this.#reminderRun;
    const run = this.#remindReleaseGateNow();
    this.#reminderRun = run;
    try {
      return await run;
    } finally {
      this.#reminderRun = null;
    }
  }

  /** Deliver all due reminders for the current clock value. */
  async #remindReleaseGateNow(): Promise<number> {
    const gate = this.#releaseGate;
    const reminder = this.#releaseGateReminder;
    const remindBeforeMs = gate?.policy.remindBeforeMs;
    if (gate === null || reminder === null || remindBeforeMs === undefined) return 0;
    if (!this.#leaseReleaseGateSweep(gate)) return 0;
    const now = this.#now();
    this.#syncReleaseGate(gate);
    this.#redriveDueCallbackDeadLetters(gate, now);
    let delivered = 0;
    for (const record of [...gate.records]) {
      if (record.state !== 'pending' || record.expiresAt === undefined) continue;
      if (record.remindedAt !== undefined || now < record.requestedAt) continue;
      if (now < record.expiresAt - remindBeforeMs || now >= record.expiresAt) continue;
      const retry = record.reminderRetry;
      if (retry !== undefined) {
        if (retry.nextAttemptAt === undefined || retry.attempts >= gate.retry.maxAttempts) continue;
        if (now < retry.nextAttemptAt) continue;
      }
      const payload: ExtensionReleaseGateReminder = {
        approvalId: record.id,
        slotId: record.slotId,
        action: record.action,
        toVersion: record.toVersion,
        requestedAt: record.requestedAt,
        expiresAt: record.expiresAt,
        remindAt: record.expiresAt - remindBeforeMs,
        quorum: record.quorum,
        signoffs: record.signoffs.length,
      };
      let pending: void | Promise<void>;
      this.#notifyingReminder = true;
      try {
        pending = reminder(payload);
      } catch {
        this.#recordReminderFailure(gate, record.id, now);
        continue;
      } finally {
        this.#notifyingReminder = false;
      }
      try {
        await pending;
      } catch {
        this.#recordReminderFailure(gate, record.id, now);
        continue;
      }
      const updated = this.#gateTransaction<boolean>(gate, (records) => {
        const current = findExtensionReleaseGateRecord(records, record.id);
        if (
          current === undefined ||
          current.state !== 'pending' ||
          current.remindedAt !== undefined
        ) {
          return { records: null, result: false };
        }
        const {
          reminderRetry: _reminderRetry,
          reminderDeadLetter: _reminderDeadLetter,
          ...base
        } = current;
        void _reminderRetry;
        void _reminderDeadLetter;
        return {
          records: replaceExtensionReleaseGateRecord(records, { ...base, remindedAt: now }),
          result: true,
        };
      });
      if (updated) delivered += 1;
    }
    return delivered;
  }

  /** Plan the next automatic redrive instant, honoring budget, ceiling and deadline. */
  #scheduleDeadLetterRedrive(
    spentRedrives: number,
    now: number,
    expiresAt: number,
  ): number | undefined {
    const policy = this.#releaseGateDeadLetterRedrive;
    if (policy === null || spentRedrives >= policy.maxRedrives) return undefined;
    const at = now + extensionReleaseGateRedriveDelay(policy, spentRedrives);
    if (at >= expiresAt) return undefined;
    return at;
  }

  /** Persist one failed reminder attempt, its backoff or its dead letter. */
  #recordReminderFailure(gate: ExtensionReleaseGateRuntime, recordId: string, now: number): void {
    this.#gateTransaction<void>(gate, (records) => {
      const current = findExtensionReleaseGateRecord(records, recordId);
      if (
        current === undefined ||
        current.state !== 'pending' ||
        current.expiresAt === undefined ||
        current.remindedAt !== undefined
      ) {
        return { records: null, result: undefined };
      }
      const attempts = (current.reminderRetry?.attempts ?? 0) + 1;
      if (attempts < gate.retry.maxAttempts) {
        const retry = { attempts, nextAttemptAt: releaseGateRetryAt(gate.retry, now, attempts) };
        return {
          records: replaceExtensionReleaseGateRecord(records, { ...current, reminderRetry: retry }),
          result: undefined,
        };
      }
      const nextRedriveAt = this.#scheduleDeadLetterRedrive(
        current.reminderRedrives ?? 0,
        now,
        current.expiresAt,
      );
      return {
        records: replaceExtensionReleaseGateRecord(records, {
          ...current,
          reminderRetry: { attempts },
          reminderDeadLetter: {
            attempts,
            failedAt: now,
            ...(nextRedriveAt === undefined ? {} : { nextRedriveAt }),
          },
        }),
        result: undefined,
      };
    });
  }

  /**
   * Redrive due reminder and escalation dead letters of pending approval
   * records: clear the parked dead letter and exhausted retry state, then
   * spend one bounded automatic redrive unit so the next sweep retries.
   */
  #redriveDueCallbackDeadLetters(gate: ExtensionReleaseGateRuntime, now: number): void {
    if (this.#releaseGateDeadLetterRedrive === null) return;
    this.#gateTransaction<void>(gate, (records) => {
      let changed = false;
      const next = records.map((record) => {
        if (record.state !== 'pending') return record;
        if (record.expiresAt !== undefined && now >= record.expiresAt) return record;
        let updated = record;
        const reminderLetter = record.reminderDeadLetter;
        if (
          reminderLetter?.nextRedriveAt !== undefined &&
          reminderLetter.nextRedriveAt <= now
        ) {
          const { reminderRetry: _retry, reminderDeadLetter: _letter, ...base } = updated;
          void _retry;
          void _letter;
          updated = {
            ...base,
            reminderRedrives: (updated.reminderRedrives ?? 0) + 1,
          };
          changed = true;
        }
        const escalationLetters = updated.escalationDeadLetters;
        if (escalationLetters !== undefined) {
          const due = escalationLetters.filter(
            (letter) => letter.nextRedriveAt !== undefined && letter.nextRedriveAt <= now,
          );
          if (due.length > 0) {
            const dueLevels = new Set(due.map((letter) => letter.level));
            const remaining = escalationLetters.filter((letter) => !dueLevels.has(letter.level));
            const {
              escalationRetry: retry,
              escalationDeadLetters: _letters,
              ...base
            } = updated;
            void _letters;
            const keepRetry =
              retry !== undefined && !dueLevels.has(retry.level)
                ? { escalationRetry: retry }
                : {};
            updated = {
              ...base,
              ...keepRetry,
              ...(remaining.length === 0 ? {} : { escalationDeadLetters: remaining }),
              escalationRedrives: (updated.escalationRedrives ?? 0) + due.length,
            };
            changed = true;
          }
        }
        return updated;
      });
      return { records: changed ? next : null, result: undefined };
    });
  }

  /**
   * Deliver due escalation notifications for pending release approvals where
   * the current clock has reached an escalation threshold past the record's
   * last delivered level. Concurrent calls share one in-flight sweep.
   */
  async escalateReleaseGate(): Promise<number> {
    if (this.#notifyingEscalation) return 0;
    if (this.#escalationRun !== null) return this.#escalationRun;
    const run = this.#escalateReleaseGateNow();
    this.#escalationRun = run;
    try {
      return await run;
    } finally {
      this.#escalationRun = null;
    }
  }

  /** Deliver all due escalations for the current clock value. */
  async #escalateReleaseGateNow(): Promise<number> {
    const gate = this.#releaseGate;
    const escalation = this.#releaseGateEscalation;
    const steps = gate?.policy.escalations;
    if (gate === null || escalation === null || steps === undefined || steps.length === 0) {
      return 0;
    }
    if (!this.#leaseReleaseGateSweep(gate)) return 0;
    const now = this.#now();
    this.#syncReleaseGate(gate);
    this.#redriveDueCallbackDeadLetters(gate, now);
    let delivered = 0;
    for (const record of [...gate.records]) {
      if (record.state !== 'pending' || record.expiresAt === undefined) continue;
      if (now < record.requestedAt || now >= record.expiresAt) continue;
      let reached = 0;
      for (let index = 0; index < steps.length; index += 1) {
        if (now >= record.expiresAt - steps[index]!.beforeMs) reached = index + 1;
      }
      if (reached <= (record.escalatedLevel ?? 0)) continue;
      const retry = record.escalationRetry;
      if (retry !== undefined && retry.level === reached) {
        if (retry.nextAttemptAt === undefined || retry.attempts >= gate.retry.maxAttempts) continue;
        if (now < retry.nextAttemptAt) continue;
      }
      const step = steps[reached - 1]!;
      const payload: ExtensionReleaseGateEscalation = {
        approvalId: record.id,
        slotId: record.slotId,
        action: record.action,
        toVersion: record.toVersion,
        requestedAt: record.requestedAt,
        expiresAt: record.expiresAt,
        quorum: record.quorum,
        signoffs: record.signoffs.length,
        level: reached,
        escalateAt: record.expiresAt - step.beforeMs,
        totalLevels: steps.length,
      };
      let pending: void | Promise<void>;
      this.#notifyingEscalation = true;
      try {
        pending = escalation(payload);
      } catch {
        this.#recordEscalationFailure(gate, record.id, reached, now);
        continue;
      } finally {
        this.#notifyingEscalation = false;
      }
      try {
        await pending;
      } catch {
        this.#recordEscalationFailure(gate, record.id, reached, now);
        continue;
      }
      const updated = this.#gateTransaction<boolean>(gate, (records) => {
        const current = findExtensionReleaseGateRecord(records, record.id);
        if (
          current === undefined ||
          current.state !== 'pending' ||
          reached <= (current.escalatedLevel ?? 0)
        ) {
          return { records: null, result: false };
        }
        const {
          escalationRetry: _escalationRetry,
          escalationDeadLetters,
          ...base
        } = current;
        void _escalationRetry;
        const remaining = (escalationDeadLetters ?? []).filter(
          (letter) => letter.level > reached,
        );
        return {
          records: replaceExtensionReleaseGateRecord(records, {
            ...base,
            escalatedLevel: reached,
            escalatedAt: now,
            ...(remaining.length === 0 ? {} : { escalationDeadLetters: remaining }),
          }),
          result: true,
        };
      });
      if (updated) delivered += 1;
    }
    return delivered;
  }

  /** Persist one failed escalation attempt, its backoff or its dead letter. */
  #recordEscalationFailure(
    gate: ExtensionReleaseGateRuntime,
    recordId: string,
    level: number,
    now: number,
  ): void {
    this.#gateTransaction<void>(gate, (records) => {
      const current = findExtensionReleaseGateRecord(records, recordId);
      if (
        current === undefined ||
        current.state !== 'pending' ||
        current.expiresAt === undefined ||
        level <= (current.escalatedLevel ?? 0)
      ) {
        return { records: null, result: undefined };
      }
      const previous = current.escalationRetry;
      const attempts =
        (previous !== undefined && previous.level === level ? previous.attempts : 0) + 1;
      if (attempts < gate.retry.maxAttempts) {
        const retry = {
          level,
          attempts,
          nextAttemptAt: releaseGateRetryAt(gate.retry, now, attempts),
        };
        return {
          records: replaceExtensionReleaseGateRecord(records, {
            ...current,
            escalationRetry: retry,
          }),
          result: undefined,
        };
      }
      const nextRedriveAt = this.#scheduleDeadLetterRedrive(
        current.escalationRedrives ?? 0,
        now,
        current.expiresAt,
      );
      const existing = (current.escalationDeadLetters ?? []).filter(
        (letter) => letter.level !== level,
      );
      existing.push({
        level,
        attempts,
        failedAt: now,
        ...(nextRedriveAt === undefined ? {} : { nextRedriveAt }),
      });
      existing.sort((left, right) => left.level - right.level);
      return {
        records: replaceExtensionReleaseGateRecord(records, {
          ...current,
          escalationRetry: { level, attempts },
          escalationDeadLetters: existing,
        }),
        result: undefined,
      };
    });
  }

  /**
   * Deliver due outbound webhooks for pending release approvals that have not
   * yet been delivered to every configured recipient. Concurrent calls share
   * one in-flight sweep.
   */
  async dispatchReleaseGateWebhooks(): Promise<number> {
    if (this.#notifyingWebhook) return 0;
    if (this.#webhookRun !== null) return this.#webhookRun;
    const run = this.#dispatchReleaseGateWebhooksNow();
    this.#webhookRun = run;
    try {
      return await run;
    } finally {
      this.#webhookRun = null;
    }
  }

  /** Deliver all due outbound webhooks for the current clock value. */
  async #dispatchReleaseGateWebhooksNow(): Promise<number> {
    const gate = this.#releaseGate;
    const webhooks = this.#releaseGateWebhooks;
    if (gate === null || webhooks.length === 0) return 0;
    if (!this.#leaseReleaseGateSweep(gate)) return 0;
    const now = this.#now();
    this.#syncReleaseGate(gate);
    this.#syncSigningRevocations(gate);
    this.#redriveDueWebhookDeadLetters(gate, now);
    const signing = this.#releaseGateWebhookSigning;
    const activeSigningKey =
      signing === null
        ? null
        : selectExtensionReleaseGateSigningKey(
            signing,
            now,
            gate.revocations.map((entry) => entry.keyId),
          );
    if (signing !== null && activeSigningKey === null) return 0;
    let delivered = 0;
    for (const record of [...gate.records]) {
      if (record.state !== 'pending' || record.webhookAt !== undefined) continue;
      if (now < record.requestedAt) continue;
      if (record.expiresAt !== undefined && now >= record.expiresAt) continue;
      const payload: ExtensionReleaseGateWebhook = {
        approvalId: record.id,
        slotId: record.slotId,
        action: record.action,
        fromVersion: record.fromVersion,
        fromEntry: record.fromEntry,
        toVersion: record.toVersion,
        toEntry: record.toEntry,
        requestedAt: record.requestedAt,
        expiresAt: record.expiresAt ?? null,
        quorum: record.quorum,
        signoffs: record.signoffs.length,
      };
      const signature =
        signing === null
          ? undefined
          : {
              algorithm: 'hmac-sha256' as const,
              keyId: activeSigningKey!.id,
              timestamp: now,
              signature: signExtensionReleaseGateWebhook(activeSigningKey!.secret, now, payload),
            };
      const applicable = this.#applicableWebhookRecipients(record);
      if (applicable.length === 0) {
        this.#gateTransaction<boolean>(gate, (records) => {
          const current = findExtensionReleaseGateRecord(records, record.id);
          if (
            current === undefined ||
            current.state !== 'pending' ||
            current.webhookAt !== undefined
          ) {
            return { records: null, result: false };
          }
          return {
            records: replaceExtensionReleaseGateRecord(records, {
              ...current,
              webhookAt: now,
            }),
            result: true,
          };
        });
        continue;
      }
      for (const recipient of applicable) {
        const previous = record.webhookDeliveries?.find((entry) => entry.recipient === recipient);
        if (previous?.deliveredAt !== undefined) continue;
        if (previous !== undefined && previous.attempts > 0) {
          if (
            previous.nextAttemptAt === undefined ||
            previous.attempts >= gate.retry.maxAttempts
          ) {
            continue;
          }
          if (now < previous.nextAttemptAt) continue;
        }
        const target = webhooks[recipient]!;
        const context: ExtensionReleaseGateWebhookDeliveryContext = {
          recipient,
          recipientId: target.id,
          attempt: (previous?.attempts ?? 0) + 1,
          ...(signature === undefined ? {} : { signature }),
          ...(target.template === undefined
            ? {}
            : {
                message: renderExtensionReleaseGateWebhookTemplate(target.template, payload),
              }),
        };
        let pending: void | Promise<void>;
        this.#notifyingWebhook = true;
        try {
          pending = target.callback(payload, context);
        } catch {
          this.#recordWebhookFailure(gate, record.id, recipient, now);
          continue;
        } finally {
          this.#notifyingWebhook = false;
        }
        try {
          await pending;
        } catch {
          this.#recordWebhookFailure(gate, record.id, recipient, now);
          continue;
        }
        const updated = this.#gateTransaction<boolean>(gate, (records) => {
          const current = findExtensionReleaseGateRecord(records, record.id);
          if (
            current === undefined ||
            current.state !== 'pending' ||
            current.webhookAt !== undefined
          ) {
            return { records: null, result: false };
          }
          const existing = current.webhookDeliveries?.find(
            (entry) => entry.recipient === recipient,
          );
          if (existing?.deliveredAt !== undefined) return { records: null, result: false };
          const deliveries = mergeWebhookDeliveries(current.webhookDeliveries, {
            recipient,
            attempts: existing?.attempts ?? 0,
            deliveredAt: now,
            ...(existing?.redrives === undefined ? {} : { redrives: existing.redrives }),
          });
          const complete = applicable.every((index) =>
            deliveries.some(
              (entry) => entry.recipient === index && entry.deliveredAt !== undefined,
            ),
          );
          return {
            records: replaceExtensionReleaseGateRecord(records, {
              ...current,
              ...(complete ? { webhookAt: now } : {}),
              webhookDeliveries: deliveries,
            }),
            result: true,
          };
        });
        if (!updated) break;
        delivered += 1;
      }
    }
    return delivered;
  }

  /** Indices of configured recipients whose route condition matches one record. */
  #applicableWebhookRecipients(record: ExtensionReleaseGateRecord): number[] {
    const indexes: number[] = [];
    for (const [index, recipient] of this.#releaseGateWebhooks.entries()) {
      if (recipient.when === undefined) {
        indexes.push(index);
        continue;
      }
      const matches = evaluateReleaseGateCondition(
        recipient.when,
        releaseGateConditionFacts(
          record.slotId,
          record.toVersion,
          {
            action: record.action,
            fromVersion: record.fromVersion,
            fromEntry: record.fromEntry,
          },
          record.toEntry,
        ),
      );
      if (matches) indexes.push(index);
    }
    return indexes;
  }

  /**
   * Redrive dead-lettered recipients whose scheduled redrive instant has
   * arrived: reset those recipients to a fresh attempt cycle and count one
   * automatic redrive against the bounded budget. Manual replays clear that
   * budget because they reset the whole delivery entry.
   */
  #redriveDueWebhookDeadLetters(gate: ExtensionReleaseGateRuntime, now: number): void {
    if (this.#releaseGateDeadLetterRedrive === null) return;
    this.#gateTransaction<void>(gate, (records) => {
      let changed = false;
      const next = records.map((record) => {
        if (
          record.state !== 'pending' ||
          record.webhookAt !== undefined ||
          record.webhookDeadLetters === undefined ||
          record.webhookDeliveries === undefined
        ) {
          return record;
        }
        if (record.expiresAt !== undefined && now >= record.expiresAt) return record;
        const due = record.webhookDeadLetters.filter(
          (letter) => letter.nextRedriveAt !== undefined && letter.nextRedriveAt <= now,
        );
        if (due.length === 0) return record;
        const dueRecipients = new Set(due.map((letter) => letter.recipient));
        const deliveries = record.webhookDeliveries.map((entry) =>
          dueRecipients.has(entry.recipient)
            ? { recipient: entry.recipient, attempts: 0, redrives: (entry.redrives ?? 0) + 1 }
            : entry,
        );
        const deadLetters = record.webhookDeadLetters.filter(
          (letter) => !dueRecipients.has(letter.recipient),
        );
        changed = true;
        return { ...record, webhookDeliveries: deliveries, webhookDeadLetters: deadLetters };
      });
      return { records: changed ? next : null, result: undefined };
    });
  }

  /** Persist one failed webhook attempt for one recipient with backoff. */
  #recordWebhookFailure(
    gate: ExtensionReleaseGateRuntime,
    recordId: string,
    recipient: number,
    now: number,
  ): void {
    this.#gateTransaction<void>(gate, (records) => {
      const current = findExtensionReleaseGateRecord(records, recordId);
      if (
        current === undefined ||
        current.state !== 'pending' ||
        current.webhookAt !== undefined
      ) {
        return { records: null, result: undefined };
      }
      const existing = current.webhookDeliveries?.find((entry) => entry.recipient === recipient);
      if (existing?.deliveredAt !== undefined) return { records: null, result: undefined };
      const attempts = (existing?.attempts ?? 0) + 1;
      const exhausted = attempts >= gate.retry.maxAttempts;
      const redrives = existing?.redrives;
      const deliveries = mergeWebhookDeliveries(current.webhookDeliveries, {
        recipient,
        attempts,
        ...(exhausted ? {} : { nextAttemptAt: releaseGateRetryAt(gate.retry, now, attempts) }),
        ...(redrives === undefined ? {} : { redrives }),
      });
      const redrive = this.#releaseGateDeadLetterRedrive;
      const scheduledRedriveAt =
        exhausted && redrive !== null && (redrives ?? 0) < redrive.maxRedrives
          ? now + extensionReleaseGateRedriveDelay(redrive, redrives ?? 0)
          : undefined;
      const nextRedriveAt =
        scheduledRedriveAt !== undefined &&
        (current.expiresAt === undefined || scheduledRedriveAt <= current.expiresAt)
          ? scheduledRedriveAt
          : undefined;
      return {
        records: replaceExtensionReleaseGateRecord(records, {
          ...current,
          webhookDeliveries: deliveries,
          ...(exhausted
            ? {
                webhookDeadLetters: mergeWebhookDeadLetters(current.webhookDeadLetters, {
                  recipient,
                  attempts,
                  failedAt: now,
                  ...(nextRedriveAt === undefined ? {} : { nextRedriveAt }),
                }),
              }
            : {}),
        }),
        result: undefined,
      };
    });
  }

  /**
   * Replay one dead-lettered webhook recipient: clear its dead letter, reset
   * that recipient's delivery progress and immediately dispatch due webhooks.
   */
  async replayReleaseGateDeadLetter(
    approvalId: string,
    body: unknown,
  ): Promise<ExtensionReleaseGateDeadLetterReplayResult> {
    const gate = this.#requireReleaseGate();
    const { recipient } = parseExtensionReleaseGateDeadLetterReplayBody(body);
    this.#syncReleaseGate(gate);
    const replayed = this.#gateTransaction<boolean>(gate, (records) => {
      const current = findExtensionReleaseGateRecord(records, approvalId);
      if (current === undefined || current.state !== 'pending') {
        return { records: null, result: false };
      }
      const dead = current.webhookDeadLetters;
      if (dead === undefined || !dead.some((entry) => entry.recipient === recipient)) {
        return { records: null, result: false };
      }
      const deliveries = current.webhookDeliveries!.map((entry) =>
        entry.recipient === recipient ? { recipient, attempts: 0 } : entry,
      );
      const deadLetters = dead.filter((entry) => entry.recipient !== recipient);
      return {
        records: replaceExtensionReleaseGateRecord(records, {
          ...current,
          webhookDeliveries: deliveries,
          webhookDeadLetters: deadLetters,
        }),
        result: true,
      };
    });
    if (!replayed) {
      throw new NovaError(
        'E_NOT_FOUND',
        `extension release approval ${approvalId} has no dead letter for recipient ${recipient}`,
        { approvalId, recipient },
      );
    }
    const delivered = await this.dispatchReleaseGateWebhooks();
    this.#syncReleaseGate(gate);
    const record = findExtensionReleaseGateRecord(gate.records, approvalId);
    if (record === undefined) {
      throw new NovaError('E_NOT_FOUND', `extension release approval ${approvalId} is not known`, {
        approvalId,
      });
    }
    return { approval: cloneReleaseGateRecordView(record), delivered };
  }

  /**
   * Apply one authenticated decision from an external approval system through
   * the same approve/reject path as local sign-offs. The callback carries a
   * caller-supplied `callbackId`; a replay of the same id answers the stored
   * receipt without applying the decision twice. A configured callback token
   * is required and compared in constant time; without one, the callback
   * endpoint stays unavailable. Each accepted callback persists a receipt so
   * an at-least-once external delivery can be answered idempotently.
   */
  async callbackReleaseGate(
    approvalId: string,
    body: unknown,
    token: string | null,
  ): Promise<ExtensionReleaseGateCallbackResult> {
    const gate = this.#requireReleaseGate();
    const expected = this.#releaseGateCallbackTokens;
    if (expected.length === 0) {
      throw new NovaError(
        'E_EXTENSION_RELEASE_CALLBACK_UNAVAILABLE',
        'extension release approval callbacks require a callback token on this node',
      );
    }
    if (token === null || token.length === 0) {
      throw new NovaError('E_UNAUTHORIZED', 'extension release approval callback token is required');
    }
    let matched = false;
    for (const candidate of expected) {
      matched = releaseGateCallbackTokenMatches(candidate, token) || matched;
    }
    if (!matched) {
      throw new NovaError(
        'E_UNAUTHORIZED',
        'extension release approval callback token is not recognized',
      );
    }
    const callback: ExtensionReleaseGateCallbackBody =
      parseExtensionReleaseGateCallbackBody(body);
    this.#syncReleaseGate(gate);
    if (findExtensionReleaseGateRecord(gate.records, approvalId) === undefined) {
      throw new NovaError('E_NOT_FOUND', `extension release approval ${approvalId} is not known`, {
        approvalId,
      });
    }
    // Concurrent deliveries of the same external callback id share one
    // in-flight decision pass: the follower answers the leader's stored
    // receipt as a replay instead of signing or applying a second time.
    const runKey = `${approvalId}\u0000${callback.callbackId}`;
    const inflight = this.#releaseGateCallbackRuns.get(runKey);
    if (inflight !== undefined) {
      const shared = await inflight;
      return { ...shared, replayed: true };
    }
    const run = this.#runReleaseGateCallback(gate, approvalId, callback);
    this.#releaseGateCallbackRuns.set(runKey, run);
    try {
      return await run;
    } finally {
      this.#releaseGateCallbackRuns.delete(runKey);
    }
  }

  /** Apply one authenticated callback exactly once and persist its receipt. */
  async #runReleaseGateCallback(
    gate: ExtensionReleaseGateRuntime,
    approvalId: string,
    callback: ExtensionReleaseGateCallbackBody,
  ): Promise<ExtensionReleaseGateCallbackResult> {
    this.#syncReleaseGate(gate);
    const replay = (): ExtensionReleaseGateCallbackResult | null => {
      const current = findExtensionReleaseGateRecord(gate.records, approvalId);
      const receipt = current?.callbackReceipts?.find(
        (entry) => entry.callbackId === callback.callbackId,
      );
      if (current === undefined || receipt === undefined) return null;
      return {
        approval: cloneReleaseGateRecordView(current),
        receipt: { ...receipt },
        replayed: true,
      };
    };
    const existing = replay();
    if (existing !== null) return existing;
    const record = findExtensionReleaseGateRecord(gate.records, approvalId)!;
    if (record.state !== 'pending') {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STATE',
        `extension release approval ${approvalId} is already ${record.state}`,
        { approvalId, state: record.state },
      );
    }
    const decidedBody: ExtensionReleaseGateDecisionBody = {
      ...(callback.decidedBy === undefined ? {} : { decidedBy: callback.decidedBy }),
      ...(callback.reason === undefined ? {} : { reason: callback.reason }),
    };
    const now = this.#now();
    if (callback.decision === 'approve') {
      await this.approveReleaseGate(approvalId, decidedBody);
    } else {
      this.rejectReleaseGate(approvalId, decidedBody);
    }
    const receipt: ExtensionReleaseGateCallbackReceipt = {
      callbackId: callback.callbackId,
      decision: callback.decision,
      receivedAt: now,
      ...(callback.decidedBy === undefined ? {} : { decidedBy: callback.decidedBy }),
      ...(callback.reason === undefined ? {} : { reason: callback.reason }),
    };
    const stored = this.#gateTransaction<ExtensionReleaseGateRecord>(gate, (records) => {
      const current = findExtensionReleaseGateRecord(records, approvalId)!;
      const callbackReceipts = [...(current.callbackReceipts ?? []), receipt];
      const next: ExtensionReleaseGateRecord = { ...current, callbackReceipts };
      return {
        records: replaceExtensionReleaseGateRecord(records, next),
        result: next,
      };
    });
    return { approval: cloneReleaseGateRecordView(stored), receipt: { ...receipt }, replayed: false };
  }

  /**
   * Mark pending release approvals whose captured deadline has passed as
   * `expired` and persist the checkpoint. Runs on the polling interval while
   * the release watcher is started, so a deadline does not wait for the next
   * manual refresh or decision request to be reflected in the approval list.
   */
  #sweepExpiredReleaseGate(gate: ExtensionReleaseGateRuntime): void {
    if (!this.#leaseReleaseGateSweep(gate)) return;
    const now = this.#now();
    this.#gateTransaction<void>(gate, (records) => {
      let changed = false;
      const next = records.map((record) => {
        if (record.state !== 'pending' || record.expiresAt === undefined || now < record.expiresAt) {
          return record;
        }
        changed = true;
        return { ...record, state: 'expired' as const };
      });
      return changed ? { records: next, result: undefined } : { records: null, result: undefined };
    });
  }

  /** Begin sweeping release approval deadlines on the manifest polling interval. */
  #startReleaseExpiryTimer(
    gate: ExtensionReleaseGateRuntime,
    pollMs: number | undefined,
  ): void {
    if (this.#releaseExpiryTimer !== null) return;
    const hasTtl =
      gate.policy.ttlMs !== undefined ||
      gate.policy.rules.some((rule) => rule.ttlMs !== undefined);
    if (!hasTtl && this.#releaseGateWebhooks.length === 0) return;
    const timer = setInterval(() => {
      this.#sweepExpiredReleaseGate(gate);
      void this.remindReleaseGate();
      void this.escalateReleaseGate();
      void this.dispatchReleaseGateWebhooks();
    }, pollMs ?? 500);
    timer.unref();
    this.#releaseExpiryTimer = timer;
  }

  /** Stop the deadline sweep timer; safe when it was never started. */
  #stopReleaseExpiryTimer(): void {
    if (this.#releaseExpiryTimer === null) return;
    clearInterval(this.#releaseExpiryTimer);
    this.#releaseExpiryTimer = null;
  }

  /**
   * Apply the current manifest and begin polling on the configured interval.
   * Returns `null` when no manifest is configured. When the gate declares a
   * time-to-live, the same interval also sweeps due pending approvals into
   * their terminal `expired` state and delivers due pre-expiry reminders.
   */
  async startReleases(): Promise<ExtensionReleaseApplyResult | null> {
    const release = this.#release;
    if (release === null) return null;
    try {
      const result = await release.watcher.start();
      const gate = this.#releaseGate;
      if (gate !== null) this.#startReleaseExpiryTimer(gate, release.pollMs);
      return result;
    } catch (error) {
      throw translateExtensionReleaseError(error);
    }
  }

  /** Stop polling the release manifest and the approval deadline sweep. */
  stopReleases(): void {
    this.#release?.watcher.stop();
    this.#stopReleaseExpiryTimer();
  }

  /** Stop background polling when the owning server closes. */
  close(): void {
    this.stopReleases();
  }
}
